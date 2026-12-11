import express, { type ErrorRequestHandler, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { connectorToken, sessions, type VerifyGoogle } from "./auth.js";
import { Documents, type Action, type Reply } from "./documents.js";
import { digest } from "./secrets.js";

import { mcpHandler } from "./mcp.js";

export function createApp(docs: Documents, kek: Buffer, origin: string, verifyGoogle?: VerifyGoogle, extensionOrigin?: string) {
  const app = express();
  const auth = sessions(kek);
  const json = express.json({ limit: "16kb" });
  const send = (res: Response, reply: Reply) => res.status(reply.status).json(reply.body);
  if (extensionOrigin && !/^chrome-extension:\/\/[a-p]{32}$/.test(extensionOrigin)) throw Error("Invalid extension origin");
  app.disable("x-powered-by");
  app.disable("etag");
  app.use((req, res, next) => {
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Strict-Transport-Security": "max-age=31536000" });
    res.vary("Origin");
    if (req.get("Origin")) {
      const source = req.get("Origin")!;
      const extensionRoute = req.path === "/v1/docs" || /^\/v1\/docs\/el_[A-Za-z0-9_-]{1,100}\/password$/.test(req.path);
      if (source !== origin && !(source === extensionOrigin && extensionRoute)) return res.sendStatus(403);
      res.set({ "Access-Control-Allow-Origin": source, "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS" });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  const owner: RequestHandler = async (req, res, next) => {
    try {
      const header = req.get("Authorization") ?? "";
      if (!header.startsWith("Bearer ")) throw new Error();
      res.locals.owner = await auth.verify(header.slice(7));
    } catch {
      return res.sendStatus(401);
    }
    next();
  };
  const connector: RequestHandler = async (req, res, next) => {
    const header = req.get("Authorization") ?? "";
    if (!header.startsWith("Bearer elc_")) return res.sendStatus(401);
    const user = await docs.db.user.findUnique({ where: { connectorHash: digest(header.slice(7)).toString("hex") }, select: { id: true } });
    if (!user) return res.sendStatus(401);
    res.locals.owner = user.id;
    next();
  };
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.post("/v1/auth/google", rateLimit({ windowMs: 60000, limit: 30 }), json, async (req, res) => {
    if (!verifyGoogle) return res.sendStatus(503);
    if (typeof req.body?.idToken !== "string") return res.sendStatus(400);
    let identity;
    try { identity = await verifyGoogle(req.body.idToken); } catch { return res.sendStatus(401); }
    await docs.db.user.upsert({ where: { id: identity.id }, create: identity, update: { email: identity.email } });
    res.json({ session: await auth.issue(identity.id), expiresInSec: 3600 });
  });
  app.post("/v1/connector-token", owner, async (_req, res) => {
    res.json({ token: await connectorToken(docs.db, res.locals.owner) });
  });
  app.use("/v1/docs", owner);
  app.post("/v1/docs", express.json({ limit: "16mb" }), async (req, res) => {
    send(res, await docs.create(res.locals.owner, req.body ?? {}));
  });
  app.get("/v1/docs", async (_req, res) => { send(res, await docs.list(res.locals.owner)); });
  const action = (op: Action): RequestHandler<{ id: string }> => async (req, res) => {
    send(res, await docs.action(res.locals.owner, req.params.id, op, req.body ?? {}));
  };
  app.get("/v1/docs/:id/password", action("password"));
  app.post("/v1/docs/:id/rotate", action("rotate"));
  app.post("/v1/docs/:id/extend", json, action("extend"));
  app.delete("/v1/docs/:id", action("shred"));
  app.get("/v1/docs/:id/log", action("log"));
  const readLimit = rateLimit({ windowMs: 60000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false });
  app.post("/mcp", connector, json, (req, res, next) => {
    if (req.body?.method === "tools/call" && req.body.params?.name === "read_document") return readLimit(req, res, next);
    next();
  }, mcpHandler(docs));
  app.all("/mcp", (_req, res) => res.set("Allow", "POST, OPTIONS").sendStatus(405));
  app.post("/v1/read", readLimit,
    connector, json, async (req, res) => {
      if (typeof req.body?.docId !== "string" || typeof req.body.password !== "string") return res.sendStatus(400);
      send(res, await docs.action(res.locals.owner, req.body.docId, "read", req.body));
    });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    res.status(status).json({ error: status === 500 ? "Internal service error." : "Invalid request body." });
  };
  app.use(errors);
  return app;
}
