import { createCipheriv, createDecipheriv } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptDocument, encryptDocument, generateDocumentKey, inspectManifest, type Manifest } from "../src/index.js";

const content = new TextEncoder().encode("%PDF-1.7\nSynthetic test content\n%%EOF");
const manifest: Manifest = {
  v: 1, docId: "el_test", keyServer: "https://keys.example.test",
  name: "नमुना.pdf", mime: "application/pdf", size: content.length,
  createdAt: "2026-12-08T17:20:00Z",
  policy: {
    expiresAt: "2026-12-08T17:25:00Z", rotateEverySec: 30,
    allow: ["ai-read"], aiTraining: "n", mask: ["aadhaar", "pan"]
  }
};

async function fixture() {
  const key = generateDocumentKey();
  return { key, file: await encryptDocument(content, manifest, key) };
}

describe(".elock v1", () => {
  it("round-trips a document passed as a view into a larger buffer", async () => {
    const { file, key } = await fixture();
    const padded = new Uint8Array(file.length + 12);
    padded.set(file, 8);
    const view = padded.subarray(8, 8 + file.length);
    expect(inspectManifest(view)).toEqual(manifest);
    expect(await decryptDocument(view, key)).toEqual({ manifest, content });
  });

  it("authenticates an empty payload", async () => {
    const key = generateDocumentKey();
    const file = await encryptDocument(new Uint8Array(), { ...manifest, size: 0 }, key);
    expect((await decryptDocument(file, key)).content).toHaveLength(0);
  });

  it("emits the specified field order and interoperates with Node's AES-GCM reader", async () => {
    const { file, key } = await fixture();
    const wire = Buffer.from(file);
    expect(wire.subarray(0, 8)).toEqual(Buffer.from("ELOCK\0v1"));
    const end = 12 + wire.readUInt32BE(8);
    const aad = wire.subarray(12, end);
    expect(JSON.parse(aad.toString())).toEqual(manifest);
    expect(wire.length).toBe(end + 28 + content.length);
    const cipher = createDecipheriv("aes-256-gcm", key, wire.subarray(end, end + 12));
    cipher.setAAD(aad);
    cipher.setAuthTag(wire.subarray(end + 12, end + 28));
    expect(Buffer.concat([cipher.update(wire.subarray(end + 28)), cipher.final()])).toEqual(Buffer.from(content));
  });

  it("reads an independently encoded file using the exact original JSON bytes as AAD", async () => {
    const aad = Buffer.from(JSON.stringify(manifest, null, 2));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(aad.length);
    const key = Buffer.alloc(32, 1);
    const nonce = Buffer.alloc(12, 2);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
    const file = Buffer.concat([Buffer.from("ELOCK\0v1"), length, aad, nonce, cipher.getAuthTag(), ciphertext]);
    expect((await decryptDocument(file, key)).content).toEqual(content);
  });

  it("creates a fresh key per request and a fresh nonce per encryption", async () => {
    const { file, key } = await fixture();
    expect(key).toHaveLength(32);
    expect(generateDocumentKey()).not.toEqual(key);
    const second = await encryptDocument(content, manifest, key);
    const offset = 12 + Buffer.from(file).readUInt32BE(8);
    expect(second.slice(offset, offset + 12)).not.toEqual(file.slice(offset, offset + 12));
  });

  it("rejects an edited expiry even when the new manifest still parses", async () => {
    const { file, key } = await fixture();
    const expiry = Buffer.from(file).indexOf("17:25:00");
    expect(expiry).toBeGreaterThan(0);
    file.set(Buffer.from("18:25:00"), expiry);
    expect(inspectManifest(file).policy.expiresAt).toContain("18:25:00");
    await expect(decryptDocument(file, key)).rejects.toThrow();
  });

  it.each([["nonce", 0], ["tag", 12], ["ciphertext", 28]] as const)(
    "rejects an edited %s", async (_, offset) => {
      const { file, key } = await fixture();
      file[12 + Buffer.from(file).readUInt32BE(8) + offset] ^= 1;
      await expect(decryptDocument(file, key)).rejects.toThrow();
    }
  );

  it("rejects the wrong document key", async () => {
    const { file } = await fixture();
    await expect(decryptDocument(file, generateDocumentKey())).rejects.toThrow();
  });

  it("rejects malformed framing, truncation, trailing bytes and malformed text", async () => {
    const { file } = await fixture();
    const changed = (index: number, byte: number) => {
      const copy = file.slice();
      copy[index] = byte;
      return copy;
    };
    for (const invalid of [
      file.subarray(0, 7), file.subarray(0, 20), file.subarray(0, -1), Buffer.concat([file, Buffer.alloc(1)]),
      changed(0, 0), changed(7, 50), changed(8, 255), changed(12, 255), changed(12, 33)
    ]) {
      expect(() => inspectManifest(invalid)).toThrow();
    }
  });

  it("rejects incorrect sizes, unsupported policies, extra fields and short keys", async () => {
    const key = generateDocumentKey();
    for (const invalid of [
      { ...manifest, size: content.length + 1 },
      { ...manifest, keyServer: "http://keys.example.test" },
      { ...manifest, dek: "accidental metadata" },
      { ...manifest, policy: { ...manifest.policy, expiresAt: manifest.createdAt } },
      { ...manifest, policy: { ...manifest.policy, rotateEverySec: 0 } }
    ]) {
      await expect(encryptDocument(content, invalid, key)).rejects.toThrow();
    }
    await expect(encryptDocument(content, manifest, key.subarray(0, 16))).rejects.toThrow();
  });
});
