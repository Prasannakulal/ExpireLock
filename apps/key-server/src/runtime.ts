import { PrismaClient } from "@prisma/client";
import { Documents } from "./documents.js";

export function database(url: string) {
  if (!url.startsWith("file:/")) throw new Error("Expected an absolute SQLite file URL.");
  const source = new URL(url);
  source.searchParams.set("connection_limit", "1");
  return new PrismaClient({ datasourceUrl: source.href });
}

export async function startSweeper(docs: Documents) {
  // Use one SQLite connection so secure_delete stays enabled for every transaction.
  await docs.db.$queryRawUnsafe("PRAGMA secure_delete = ON");
  await docs.sweep();
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!pending) pending = docs.sweep().catch(() => {
      console.error("Key server sweep failed. Retrying on the next tick.");
    }).finally(() => { pending = undefined; });
  }, 1000);
  timer.unref();
  return async () => { clearInterval(timer); await pending; };
}
