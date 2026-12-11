import { Prisma, type Document, type PrismaClient } from "@prisma/client";
import { decryptDocument, decryptMaskedPages } from "@expirelock/core";
import { decode64, matches, password, unwrap, wrap } from "./secrets.js";

import { selectPages, type PageWindow } from "./page-window.js";

type Tx = Prisma.TransactionClient;
type Actor = "owner" | "connector" | "server";
export type Action = "password" | "rotate" | "extend" | "shred" | "log" | "read" | "status";
export type Reply = { status: number; body: object };
const ok = (body: object): Reply => ({ status: 200, body });
export const fail = (status: number, error: string): Reply => ({ status, body: { error } });
const locked = () => fail(403, "Locked: this password has expired. Ask the owner for the current one.");
const gone = () => fail(410, "Locked permanently: this document no longer exists.");
const limited = () => fail(429, "Locked until the next password rotation.");
const day = 86_400_000;

function log(tx: Tx, docId: string, at: Date, actor: Actor, result: string) {
  return tx.accessLog.create({ data: { docId, at, actor, result } });
}

async function shred(tx: Tx, doc: Document, at: Date, actor: Actor) {
  await tx.material.delete({ where: { docId: doc.id } });
  await log(tx, doc.id, at, actor, "shredded");
  return tx.document.update({ where: { id: doc.id }, data: { shredded: true, validUntil: null, failures: 0 } });
}

export class Documents {
  constructor(readonly db: PrismaClient, private kek: Buffer, private serverUrl: string, private now = () => new Date()) {}

  private async rotate(tx: Tx, doc: Document, at: Date, actor: Actor) {
    const interval = doc.rotateEverySec * 1000;
    // Keep the schedule anchored across downtime. A manual rotation starts a new window.
    const start = actor === "owner" ? +at : +at - ((+at - +doc.validUntil!) % interval);
    await tx.material.update({ where: { docId: doc.id }, data: {
      wrappedPassword: wrap(this.kek, "password:" + doc.id, Buffer.from(password()))
    } });
    await log(tx, doc.id, at, actor, "rotated");
    return tx.document.update({ where: { id: doc.id }, data: { validUntil: new Date(start + interval), failures: 0 } });
  }

  private async reconcile(tx: Tx, doc: Document, at: Date) {
    if (doc.shredded) return doc;
    if (doc.expiresAt <= at) return shred(tx, doc, at, "server");
    if (doc.validUntil! <= at) return this.rotate(tx, doc, at, "server");
    return doc;
  }

  async sweep() {
    const at = this.now();
    // Each transaction touches one document. Re-read its state after acquiring the SQLite transaction.
    const due = await this.db.document.findMany({ where: {
      shredded: false, OR: [{ expiresAt: { lte: at } }, { validUntil: { lte: at } }]
    }, select: { id: true } });
    for (const { id } of due) {
      await this.db.$transaction(async tx => {
        const doc = await tx.document.findUniqueOrThrow({ where: { id } });
        await this.reconcile(tx, doc, this.now());
      });
    }
  }

  async create(ownerId: string, input: Record<string, unknown>): Promise<Reply> {
    let file, pages, dek, manifest;
    try {
      file = decode64(input.elock);
      pages = decode64(input.maskedPages);
      dek = decode64(input.dek);
      ({ manifest } = await decryptDocument(file, dek));
      if (manifest.keyServer !== this.serverUrl || !/^el_[A-Za-z0-9_-]{1,100}$/.test(manifest.docId)
          || manifest.policy.rotateEverySec > 86400) throw new Error();
      await decryptMaskedPages(manifest.docId, pages, dek);
    } catch {
      dek?.fill(0);
      return fail(400, "Invalid encrypted upload or manifest.");
    }

    const id = manifest.docId;
    const first = password();
    const wrappedDek = wrap(this.kek, "dek:" + id, dek);
    dek.fill(0);
    const expiresAt = new Date(manifest.policy.expiresAt);
    const { rotateEverySec, mask } = manifest.policy;
    const { name } = manifest;
    const data = { wrappedDek, wrappedPassword: wrap(this.kek, "password:" + id, Buffer.from(first)), file, maskedPages: pages };
    try {
      return await this.db.$transaction(async tx => {
        const at = this.now();
        if (expiresAt <= at || +expiresAt > +at + day) return fail(400, "Expiry must be within the next 24 hours.");
        const validUntil = new Date(+at + rotateEverySec * 1000);
        await tx.document.create({ data: { id, ownerId, name, expiresAt, rotateEverySec,
          mask: JSON.stringify(mask), createdAt: at, validUntil, material: { create: data } } });
        await log(tx, id, at, "owner", "created");
        return { status: 201, body: { docId: id, elock: input.elock, password: first, expiresAt,
          passwordValidUntil: new Date(Math.min(+validUntil, +expiresAt)) } };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return fail(409, "Document ID already registered.");
      throw error;
    }
  }

  list(ownerId: string) {
    return this.db.$transaction(async tx => {
      const docs = await tx.document.findMany({ where: { ownerId }, orderBy: { createdAt: "desc" } });
      const result = [];
      for (const entry of docs) {
        const at = this.now();
        const doc = await this.reconcile(tx, entry, at);
        result.push({ docId: doc.id, name: doc.name, status: doc.shredded ? "shredded" : "active",
          expiresAt: doc.expiresAt, expiresInSec: doc.shredded ? 0 : Math.ceil((+doc.expiresAt - +at) / 1000),
          rotateEverySec: doc.rotateEverySec, mask: JSON.parse(doc.mask) });
      }
      return ok({ documents: result });
    });
  }

  async action(ownerId: string, id: string, action: Action, input: Record<string, unknown> = {}, window?: PageWindow): Promise<Reply> {
    return this.db.$transaction(async tx => {
      const entry = await tx.document.findFirst({ where: { ownerId, id } });
      if (!entry) return fail(404, "Unknown document.");
      const at = this.now();
      let doc = await this.reconcile(tx, entry, at);
      if (action === "status") {
        return ok({ name: doc.name, status: doc.shredded || doc.failures >= 5 ? "locked" : "active",
          expiresInSec: doc.shredded ? 0 : Math.ceil((+doc.expiresAt - +at) / 1000) });
      }
      if (action === "log") {
        const entries = await tx.accessLog.findMany({ where: { docId: id }, orderBy: { id: "desc" },
          select: { at: true, actor: true, result: true } });
        return ok({ entries });
      }
      if (action === "shred") {
        if (!doc.shredded) await shred(tx, doc, at, "owner");
        return ok({ status: "shredded" });
      }
      if (doc.shredded) {
        if (action === "read") await log(tx, id, at, "connector", "expired");
        return gone();
      }
      if (action === "extend") {
        const expiresAt = typeof input.expiresAt === "string" ? new Date(input.expiresAt) : new Date(NaN);
        if (!(expiresAt > doc.expiresAt && +expiresAt <= +at + day)) return fail(400, "Specify a later expiry within 24 hours.");
        await tx.document.update({ where: { id }, data: { expiresAt } });
        await log(tx, id, at, "owner", "extended");
        return ok({ expiresAt });
      }
      if (action === "rotate") doc = await this.rotate(tx, doc, at, "owner");
      if (action === "read" && doc.failures >= 5) {
        await log(tx, id, at, "connector", "rate-limited");
        return limited();
      }
      const { wrappedPassword } = await tx.material.findUniqueOrThrow({ where: { docId: id }, select: { wrappedPassword: true } });
      const current = unwrap(this.kek, "password:" + id, wrappedPassword).toString();
      const deadline = Math.min(+doc.validUntil!, +doc.expiresAt);
      if (action !== "read") return ok({ password: current, validUntil: new Date(deadline), secondsLeft: Math.ceil((deadline - +at) / 1000) });
      if (typeof input.password !== "string" || !matches(current, input.password)) {
        await tx.document.update({ where: { id }, data: { failures: { increment: 1 } } });
        await log(tx, id, at, "connector", "wrong");
        return doc.failures + 1 >= 5 ? limited() : locked();
      }
      const { wrappedDek, maskedPages } = await tx.material.findUniqueOrThrow({ where: { docId: id }, select: { wrappedDek: true, maskedPages: true } });
      const key = unwrap(this.kek, "dek:" + id, wrappedDek);
      let pages: string[];
      try {
        pages = await decryptMaskedPages(id, maskedPages, key);
      } finally {
        key.fill(0);
      }
      const selection = window ? selectPages(pages, window) : { text: pages.join("\n\n"), pages: pages.length };
      const finished = this.now();
      if (+finished >= deadline) {
        doc = await this.reconcile(tx, doc, finished);
        await log(tx, id, finished, "connector", doc.shredded ? "expired" : "wrong");
        return doc.shredded ? gone() : locked();
      }
      if ("error" in selection && selection.error) return fail(400, selection.error);
      await log(tx, id, finished, "connector", "ok");
      return ok({ ...selection, expiresInSec: Math.ceil((+doc.expiresAt - +finished) / 1000) });
    });
  }
}
