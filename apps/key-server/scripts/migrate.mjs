import { execFileSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function migrate(url) {
  if (!url?.startsWith("file:/")) throw new Error("DATABASE_URL must be an absolute SQLite file URL.");
  // Prisma's SQLite deploy command requires the database file to exist on first run.
  closeSync(openSync(fileURLToPath(url), "a", 0o600));
  const prisma = dirname(createRequire(import.meta.url).resolve("prisma/package.json"));
  execFileSync(process.execPath, [join(prisma, "build/index.js"), "migrate", "deploy", "--schema",
    fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url))], {
    env: { ...process.env, DATABASE_URL: url }, stdio: "inherit"
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) migrate(process.env.DATABASE_URL);
