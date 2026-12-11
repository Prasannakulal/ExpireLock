import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export function password() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  return Array.from({ length: 3 }, () =>
    Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("")
  ).join("-");
}

export function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function matches(left: string, right: string) {
  return timingSafeEqual(digest(left), digest(right));
}

export function wrap(kek: Buffer, context: string, value: Uint8Array) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, iv);
  cipher.setAAD(Buffer.from(context));
  const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
}

export function unwrap(kek: Buffer, context: string, value: Uint8Array) {
  const cipher = createDecipheriv("aes-256-gcm", kek, value.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(value.subarray(12, 28));
  return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
}

export function decode64(input: unknown) {
  if (typeof input !== "string" || !input.length) throw new Error("Invalid binary field");
  const bytes = Buffer.from(input, "base64");
  if (bytes.toString("base64") !== input) throw new Error("Invalid base64");
  return bytes;
}
