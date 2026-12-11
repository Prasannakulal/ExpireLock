import { assertManifest, type Manifest } from "./manifest.js";
export type { Manifest } from "./manifest.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const magic = encoder.encode("ELOCK\0v1");
const headerSize = magic.length + 4;
const nonceSize = 12;
const tagSize = 16;
const maxManifestSize = 64 * 1024;

export function generateDocumentKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

function importKey(raw: Uint8Array, usage: "encrypt" | "decrypt") {
  if (raw.byteLength !== 32) throw new Error("Expected a 256-bit document key");
  return crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, [usage]);
}

function parseManifest(bytes: Uint8Array<ArrayBuffer>): Manifest {
  const manifest: unknown = JSON.parse(decoder.decode(bytes));
  assertManifest(manifest);
  return manifest;
}

function readHeader(file: Uint8Array) {
  if (file.length < headerSize || !magic.every((byte, index) => byte === file[index])) {
    throw new Error("Invalid .elock v1 header");
  }
  const view = new DataView(file.buffer, file.byteOffset, headerSize);
  const length = view.getUint32(magic.length, false);
  const nonceStart = headerSize + length;
  const contentStart = nonceStart + nonceSize + tagSize;
  if (length === 0 || length > maxManifestSize || contentStart > file.length) {
    throw new Error("Invalid .elock manifest length or truncated file");
  }
  const aad = new Uint8Array(file.subarray(headerSize, nonceStart));
  const manifest = parseManifest(aad);
  if (manifest.size !== file.length - contentStart) throw new Error("Document size mismatch");
  return { aad, manifest, nonceStart, contentStart };
}

/** Preview public, unauthenticated metadata. Only decryptDocument authenticates it. */
export function inspectManifest(file: Uint8Array): Manifest {
  return readHeader(file).manifest;
}

export async function encryptDocument(content: Uint8Array, manifest: Manifest, rawKey: Uint8Array) {
  const aad = encoder.encode(JSON.stringify(manifest));
  if (aad.length > maxManifestSize) throw new Error("Manifest exceeds 64 KiB");
  if (parseManifest(aad).size !== content.length) throw new Error("Document size mismatch");
  const plaintext = new Uint8Array(content);
  const key = await importKey(rawKey, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(nonceSize));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, plaintext
  ));

  // Web Crypto appends the tag. The v1 envelope places it before the ciphertext.
  const nonceStart = headerSize + aad.length;
  const tagStart = nonceStart + nonceSize;
  const file = new Uint8Array(tagStart + sealed.length);
  file.set(magic);
  new DataView(file.buffer).setUint32(magic.length, aad.length, false);
  file.set(aad, headerSize);
  file.set(iv, nonceStart);
  file.set(sealed.subarray(-tagSize), tagStart);
  file.set(sealed.subarray(0, -tagSize), tagStart + tagSize);
  return file;
}

export async function decryptDocument(file: Uint8Array, rawKey: Uint8Array) {
  const { aad, manifest, nonceStart, contentStart } = readHeader(file);
  const tagStart = nonceStart + nonceSize;
  const iv = new Uint8Array(file.subarray(nonceStart, tagStart));
  const sealed = new Uint8Array(manifest.size + tagSize);
  sealed.set(file.subarray(contentStart));
  sealed.set(file.subarray(tagStart, contentStart), manifest.size);
  const key = await importKey(rawKey, "decrypt");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, sealed
  );
  return { manifest, content: new Uint8Array(plaintext) };
}

function pagesAlgorithm(docId: string, iv: Uint8Array<ArrayBuffer>) {
  return { name: "AES-GCM", iv, additionalData: encoder.encode("ExpireLock masked pages v1\0" + docId), tagLength: 128 };
}

/** Encrypt the browser's already-masked text separately from the original PDF. */
export async function encryptMaskedPages(docId: string, pages: readonly string[], rawKey: Uint8Array) {
  if (!Array.isArray(pages) || !pages.length || !pages.every(page => typeof page === "string")) {
    throw new Error("Expected an array of masked page strings");
  }
  const encoded = encoder.encode(JSON.stringify(pages));
  const iv = crypto.getRandomValues(new Uint8Array(nonceSize));
  const key = await importKey(rawKey, "encrypt");
  const ciphertext = await crypto.subtle.encrypt(pagesAlgorithm(docId, iv), key, encoded);
  const result = new Uint8Array(nonceSize + ciphertext.byteLength);
  result.set(iv);
  result.set(new Uint8Array(ciphertext), nonceSize);
  return result;
}

export async function decryptMaskedPages(docId: string, bytes: Uint8Array, rawKey: Uint8Array): Promise<string[]> {
  if (bytes.length < nonceSize + tagSize) throw new Error("Invalid masked pages");
  const iv = new Uint8Array(bytes.subarray(0, nonceSize));
  const key = await importKey(rawKey, "decrypt");
  const plaintext = await crypto.subtle.decrypt(pagesAlgorithm(docId, iv), key, new Uint8Array(bytes.subarray(nonceSize)));
  const pages: unknown = JSON.parse(decoder.decode(plaintext));
  if (!Array.isArray(pages) || !pages.length || !pages.every(page => typeof page === "string")) {
    throw new Error("Invalid masked pages");
  }
  return pages;
}
