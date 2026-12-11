import { readFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { googleVerifier } from "./auth.js";
import { Documents } from "./documents.js";
import { createApp } from "./http.js";
import { database, startSweeper } from "./runtime.js";
import { decode64 } from "./secrets.js";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing configuration: " + name);
  return value;
}

const kek = decode64(required("EXPIRELOCK_KEK"));
if (kek.length !== 32) throw new Error("Expected a 32-byte KEK.");
const url = new URL(required("KEY_SERVER_URL"));
if (url.protocol !== "https:" || url.href !== url.origin + "/") throw new Error("Expected an HTTPS key server origin.");
const db = database(required("DATABASE_URL"));
const docs = new Documents(db, kek, url.origin);
const app = createApp(docs, kek, required("DASHBOARD_ORIGIN"),
  process.env.GOOGLE_CLIENT_ID ? googleVerifier(process.env.GOOGLE_CLIENT_ID) : undefined, process.env.EXTENSION_ORIGIN);
const local = process.env.EXPIRELOCK_LOCAL === "1" && process.env.NODE_ENV !== "production";
const server = local ? httpServer(app) : httpsServer({
  cert: readFileSync(required("TLS_CERT_FILE")), key: readFileSync(required("TLS_KEY_FILE"))
}, app);
const stop = await startSweeper(docs);
const port = Number(process.env.PORT ?? 4380);
const host = local ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1");
server.listen(port, host, () => console.info("ExpireLock key server listening on " + host + ":" + port));
function shutdown() {
  server.close(async () => { await stop(); await db.$disconnect(); });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
