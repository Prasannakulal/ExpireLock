import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sessions } from "../dist/auth.js";
import { database } from "../dist/runtime.js";
import { migrate } from "./migrate.mjs";

if (process.env.NODE_ENV === "production") throw new Error("Local development only.");
process.umask(0o077);
const directory = new URL("../../../.local/", import.meta.url);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const secret = new URL("dev.kek", directory);
try {
  writeFileSync(secret, randomBytes(32), { flag: "wx", mode: 0o600 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
const kek = readFileSync(secret);
if (kek.length !== 32) throw new Error("Invalid local development KEK.");
const url = new URL("dev.db", directory).href;
const sessionOnly = process.argv.includes("--session-only");
const port = Number(process.env.PORT ?? 4380);
if (!sessionOnly) migrate(url);
const db = database(url);
try {
  const id = "local:developer";
  await db.user.upsert({ where: { id }, create: { id, email: "developer@example.test" }, update: {} });
  const session = new URL("owner.session", directory);
  writeFileSync(session, await sessions(kek).issue(id), { mode: 0o600 });
  console.info("Local owner session saved to " + fileURLToPath(session));
} finally {
  await db.$disconnect();
}
if (!sessionOnly) {
  Object.assign(process.env, { EXPIRELOCK_LOCAL: "1", EXPIRELOCK_KEK: kek.toString("base64"), DATABASE_URL: url,
    EXTENSION_ORIGIN: "chrome-extension://cmookionjfnclionfbiojjcjnnbddcji",
    KEY_SERVER_URL: "https://localhost:" + port, DASHBOARD_ORIGIN: "http://localhost:5173" });
  await import("../dist/main.js");
}
