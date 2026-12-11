import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import request from "supertest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateDocumentKey, type Manifest } from "@expirelock/core";
import { prepareUpload } from "@expirelock/masking";
import { Documents } from "../src/documents.js";
import { createApp } from "../src/http.js";
import { database, startSweeper } from "../src/runtime.js";

const temp = mkdtempSync(join(tmpdir(), "expirelock-"));
const template = join(temp, "template.db");
const keyServer = "https://keys.example.test";
const origin = "https://dashboard.example.test";
const epoch = Date.parse("2026-12-08T10:00:00Z");
const kek = randomBytes(32);
let time: number, url: string, db: ReturnType<typeof database>, server: Server;
let http: ReturnType<typeof request>, stop: () => Promise<void>, owner: string, connector: string;

beforeAll(() => {
  const cli = fileURLToPath(new URL("../scripts/migrate.mjs", import.meta.url));
  execFileSync(process.execPath, [cli],
    { env: { ...process.env, DATABASE_URL: pathToFileURL(template).href }, stdio: "pipe" });
});

async function boot() {
  db = database(url);
  const docs = new Documents(db, kek, keyServer, () => new Date(time));
  stop = await startSweeper(docs);
  const app = createApp(docs, kek, origin, async token => {
    if (!["alice", "bob"].includes(token)) throw new Error();
    return { id: token, email: token + "@example.test" };
  });
  server = createServer(app);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  http = request(server);
}

async function close() {
  await new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close(error => error ? reject(error) : resolve());
  });
  await stop();
  await db.$disconnect();
}

async function login(name: string) {
  return (await http.post("/v1/auth/google").send({ idToken: name }).expect(200)).body.session as string;
}

beforeEach(async () => {
  time = epoch;
  const path = join(temp, randomUUID() + ".db");
  copyFileSync(template, path);
  url = pathToFileURL(path).href;
  await boot();
  owner = await login("alice");
  connector = (await http.post("/v1/connector-token").auth(owner, { type: "bearer" }).expect(200)).body.token;
});
afterEach(async () => { await close(); vi.useRealTimers(); });
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
async function bundle() {
  const raw = Buffer.from("%PDF-1.7\noriginal-private-text\n%%EOF");
  const docId = "el_" + randomUUID();
  const manifest: Manifest = { v: 1, docId, keyServer, name: "synthetic.pdf", mime: "application/pdf",
    size: raw.length, createdAt: new Date(time).toISOString(), policy: {
      expiresAt: new Date(time + 90000).toISOString(), rotateEverySec: 30, allow: ["ai-read"], aiTraining: "n", mask: ["pan"]
    } };
  return (await prepareUpload(raw, ["Owner ZZZPZ1386X", "Second page"], manifest)).upload;
}
async function create() {
  const body = await bundle();
  const result = await http.post("/v1/docs").auth(owner, { type: "bearer" }).send(body).expect(201);
  expect(result.body.elock).toBe(body.elock);
  expect(result.body).not.toHaveProperty("dek");
  return result.body as { docId: string; password: string };
}
function read(docId: string, password: string, token = connector) {
  return http.post("/v1/read").auth(token, { type: "bearer" }).send({ docId, password });
}
function current(id: string) {
  return http.get("/v1/docs/" + id + "/password").auth(owner, { type: "bearer" });
}

it("enforces the exact rotation and expiry boundaries during reads, before a sweep", async () => {
  const { docId, password } = await create();
  time += 29999;
  expect((await read(docId, password).expect(200)).body).toMatchObject({ text: "Owner <PAN_1>\n\nSecond page", pages: 2 });
  time++;
  await read(docId, password).expect(403);
  const replacement = (await current(docId).expect(200)).body;
  expect(replacement.password).not.toBe(password);
  expect(replacement.secondsLeft).toBe(30);
  await read(docId, replacement.password).expect(200);
  time = epoch + 90000;
  await read(docId, replacement.password).expect(410);
  expect(await db.material.count()).toBe(0);
  expect((await http.get("/v1/docs").auth(owner, { type: "bearer" })).body.documents[0].status).toBe("shredded");
  const { entries } = (await http.get("/v1/docs/" + docId + "/log").auth(owner, { type: "bearer" })).body;
  expect(entries.map(e => e.result)).toEqual(["expired", "shredded", "ok", "wrong", "rotated", "ok", "created"]);
  expect(JSON.stringify(entries)).not.toMatch(/<PAN_1>|original-private-text/);
});

it("catches up missed windows and shreds overdue material on startup without a read", async () => {
  const first = await create();
  await close();
  time += 65000;
  await boot();
  expect((await current(first.docId)).body.secondsLeft).toBe(25);
  await read(first.docId, first.password).expect(403);
  await close();
  time += 30000;
  await boot();
  expect(await db.material.count()).toBe(0);
  expect((await db.document.findUniqueOrThrow({ where: { id: first.docId } })).shredded).toBe(true);
  await current(first.docId).expect(410);
});

it("runs the one-second sweeper for idle documents", async () => {
  const { docId } = await create();
  await stop();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  stop = await startSweeper(new Documents(db, kek, keyServer, () => new Date(time)));
  time += 30000;
  await vi.advanceTimersByTimeAsync(1000);
  await stop();
  expect(+(await db.document.findUniqueOrThrow({ where: { id: docId } })).validUntil!).toBe(epoch + 60000);
  stop = await startSweeper(new Documents(db, kek, keyServer, () => new Date(time)));
  time += 60000;
  await vi.advanceTimersByTimeAsync(1000);
  await stop();
  expect(await db.material.count()).toBe(0);
});

it("supports manual rotation, extension and idempotent shredding", async () => {
  const { docId, password } = await create();
  const path = "/v1/docs/" + docId;
  const newPass = (await http.post(path + "/rotate").auth(owner, { type: "bearer" }).expect(200)).body.password;
  await read(docId, password).expect(403);
  await read(docId, newPass).expect(200);
  const expiresAt = new Date(epoch + 180000).toISOString();
  await http.post(path + "/extend").auth(owner, { type: "bearer" }).send({ expiresAt }).expect(200);
  time += 90000;
  await current(docId).expect(200);
  await http.delete(path).auth(owner, { type: "bearer" }).expect(200);
  await http.delete(path).auth(owner, { type: "bearer" }).expect(200);
  await http.post(path + "/extend").auth(owner, { type: "bearer" }).send({ expiresAt }).expect(410);
  expect(await db.material.count()).toBe(0);
});

it("persists the five-attempt lockout across restart and resets it on rotation", async () => {
  const { docId, password } = await create();
  await Promise.all(Array.from({ length: 4 }, () => read(docId, "incorrect").expect(403)));
  await read(docId, "incorrect").expect(429);
  await close();
  await boot();
  await read(docId, password).expect(429);
  time += 30000;
  const { body } = await current(docId).expect(200);
  await read(docId, body.password).expect(200);
});

it("scopes owner and connector credentials, supports token replacement and enforces CORS", async () => {
  const { docId, password } = await create();
  const bob = await login("bob");
  const bobToken = (await http.post("/v1/connector-token").auth(bob, { type: "bearer" })).body.token;
  await http.get("/v1/docs/" + docId + "/password").auth(bob, { type: "bearer" }).expect(404);
  await read(docId, password, bobToken).expect(404);
  await read(docId, password, owner).expect(401);
  await http.get("/v1/docs").auth(connector, { type: "bearer" }).expect(401);
  await http.get("/v1/docs").expect(401);
  await http.get("/v1/docs").set("Origin", "https://other.example.test").expect(403);
  await http.options("/v1/docs").set("Origin", origin).expect("Access-Control-Allow-Origin", origin).expect(204);
  await http.post("/v1/connector-token").auth(owner, { type: "bearer" }).expect(200);
  await read(docId, password).expect(401);
  await http.post("/v1/auth/google").send({ idToken: "unverified" }).expect(401);
});

it("rejects a damaged upload atomically and stores encrypted material only", async () => {
  const input = await bundle();
  const post = body => http.post("/v1/docs").auth(owner, { type: "bearer" }).send(body);
  await post({ ...input, maskedPages: (await bundle()).maskedPages }).expect(400);
  await post({ ...input, dek: b64(generateDocumentKey()) }).expect(400);
  expect(await db.document.count()).toBe(0);
  const result = await post(input).expect(201);
  await post(input).expect(409);
  const material = await db.material.findFirstOrThrow();
  expect(b64(material.wrappedDek)).not.toBe(input.dek);
  expect(Buffer.from(material.wrappedPassword).includes(result.body.password)).toBe(false);
  expect(Buffer.from(material.maskedPages).includes("Owner <PAN_1>")).toBe(false);
  expect(Buffer.from(material.file).includes("original-private-text")).toBe(false);
});

it("caps reads by source IP", async () => {
  for (let n = 0; n < 30; n++) await read("el_missing", "wrong").expect(404);
  await read("el_missing", "wrong").expect(429);
});

async function mcp(token: string) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  const client = new Client({ name: "expirelock-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + address.port + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } }
  }));
  return client;
}

it("serves exactly two MCP tools, paginates masked text, and rechecks rotation and expiry on every call", async () => {
  const { docId, password } = await create();
  const client = await mcp(connector);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { docId, ...args } });
  try {
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(["document_status", "read_document"]);
    const status = await call("document_status", {});
    expect(JSON.parse(status.content[0].text)).toEqual({ name: "synthetic.pdf", status: "active", expiresInSec: 90 });
    const first = await call("read_document", { password, pages: "1" });
    expect(JSON.parse(first.content[0].text)).toMatchObject({
      text: "Owner <PAN_1>", pages: 2, masked: { PAN: 1 }, pageRange: "1", next: { pages: "2" }
    });
    expect((await call("read_document", { password, pages: "2-1" })).isError).toBe(true);
    time += 30000;
    const stale = await call("read_document", { password, pages: "2" });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("Locked: this password has expired.");
    const replacement = (await current(docId)).body.password;
    expect(JSON.parse((await call("read_document", { password: replacement, pages: "2" })).content[0].text).text).toBe("Second page");
    time += 60000;
    expect((await call("read_document", { password: replacement })).content[0].text).toContain("Locked permanently:");
    expect(JSON.parse((await call("document_status", {})).content[0].text)).toEqual({ name: "synthetic.pdf", status: "locked", expiresInSec: 0 });
  } finally { await client.close(); }
});

it("enforces MCP bearer scope, token replacement, and shared REST/MCP read quotas", async () => {
  const { docId, password } = await create();
  await http.post("/mcp").send({}).expect(401);
  await http.post("/mcp").auth(owner, { type: "bearer" }).send({}).expect(401);
  const bob = await login("bob");
  const bobToken = (await http.post("/v1/connector-token").auth(bob, { type: "bearer" })).body.token;
  const client = await mcp(bobToken);
  try {
    for (const name of ["document_status", "read_document"]) {
      const denied = await client.callTool({ name, arguments: { docId, password } });
      expect(denied.content[0].text).toBe("Unknown document.");
    }
    for (let i = 0; i < 29; i++) await read("el_absent", "wrong").expect(404);
    await expect(client.callTool({ name: "read_document", arguments: { docId, password } })).rejects.toMatchObject({ code: 429 });
    await http.post("/v1/connector-token").auth(bob, { type: "bearer" }).expect(200);
    await http.post("/mcp").auth(bobToken, { type: "bearer" }).send({}).expect(401);
  } finally { await client.close(); }
});
