# ExpireLock

ExpireLock is being built to give an AI connector time-limited access to masked PDF text. The core package implements the encrypted file format. The local key server controls passwords, enforces expiry, and serves the encrypted masked-text copy to an authenticated connector.

## Run locally

Use Node.js 24 LTS and npm. From the repository root, run:

```sh
npm ci
npm run build
npm test
```

The `@expirelock/core` workspace exports ES modules and TypeScript declarations. It uses the runtime's built-in Web Crypto implementation and has zero runtime package dependencies.

## Mask extracted text in the browser

Use `prepareUpload(pdfBytes, extractedPages, manifest)` from `@expirelock/masking`. The helper applies the manifest's masking rules and returns `upload` for the key server and `preview` for the browser. Keep the preview's placeholder mapping local. Use `revealText(reply, preview.mapping)` to render the owner's display as plain text.

Rules cover Aadhaar, PAN, GSTIN, UPI, IFSC, Indian phones, email and bank accounts. Identical text of the same type gets one token throughout a document. The package takes one string per page. PDF text extraction and OCR are outside this API.

Run `npm exec vitest -- run packages/masking/test/quality.test.ts --disableConsoleIntercept` for per-type exact-span counts on 200 synthetic documents, including 20 without labeled PII.

## Start the local key server

```sh
npm run dev:key-server
```

The launcher applies SQLite migrations, creates a development owner, and listens on `http://127.0.0.1:4380`. Check `/health` for readiness. Development credentials and the database live in the Git-ignored `.local/` directory. The owner's one-hour bearer session is saved to `.local/owner.session`. Run `npm run dev:session` to refresh it. Use synthetic content with this loopback-only HTTP configuration.

The [key server API guide](apps/key-server/README.md) includes an upload and read example, MCP connector setup for the local `/mcp` endpoint, and deployment settings.

## Load the Chrome extension

1. Run `npm run dev:key-server` from the repository root. This also builds the unpacked extension.
2. Open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `apps/extension/dist`.
3. Open the extension from the Chrome toolbar. Paste the contents of the local `.local/owner.session` file into **Owner session** and save. Use `npm run dev:session` to refresh an expired session.
4. Attach one text-based PDF in ChatGPT or Claude. A separate ExpireLock window lets you choose the access window and mask rules and review the extracted text. **Lock and insert instruction** saves the encrypted file and fills the chat draft. Send the draft in a chat with the ExpireLock MCP connector configured.

The panel displays the access countdown and restores placeholders in its local reply view. Reopen it from the toolbar in the source tab. Closing the source tab clears its stored mappings. Image-only PDFs require OCR before locking. **Upload original anyway** hands the original selection back to the site's upload handler.

The default build uses the local API on port 4380. For another deployment, set `EXPIRELOCK_API_ORIGIN` to its HTTPS origin when building and configure the key server's `EXTENSION_ORIGIN` with the installed extension's exact `chrome-extension://` origin. The development launcher configures the unpacked extension's stable ID automatically.

After building the workspaces, run `npx playwright install chromium` and `npm run test:browser -w @expirelock/extension` for the isolated browser tests. They use a real key server and PDF, with controlled chat pages served at the supported origins.

## Try a round trip

After building, start `node` in the repository root and enter:

```js
const { generateDocumentKey, encryptDocument, inspectManifest, decryptDocument } = await import("@expirelock/core");
const input = new TextEncoder().encode("%PDF-1.7\nSynthetic format example\n%%EOF");
const key = generateDocumentKey();
const created = Date.now();
const manifest = {
  v: 1,
  docId: "el_example",
  keyServer: "https://keys.example.test",
  name: "example.pdf",
  mime: "application/pdf",
  size: input.length,
  createdAt: new Date(created).toISOString(),
  policy: {
    expiresAt: new Date(created + 300_000).toISOString(),
    rotateEverySec: 30,
    allow: ["ai-read"],
    aiTraining: "n",
    mask: ["aadhaar", "pan"]
  }
};
const file = await encryptDocument(input, manifest, key);
const preview = inspectManifest(file);
const opened = await decryptDocument(file, key);
Buffer.from(opened.content).equals(Buffer.from(input))
```

The final expression returns `true`. The example keeps its key in process memory. The `file` value holds the bytes to save or share as an `.elock` file.

## File and trust boundaries

The v1 writer emits the eight magic bytes `ELOCK\0v1`, a four-byte big-endian manifest length, UTF-8 JSON, a fresh 12-byte nonce, a 16-byte authentication tag, and the AES-256-GCM ciphertext. The exact JSON bytes are authenticated as additional data. This implementation accepts manifests up to 64 KiB and checks that the ciphertext length matches the declared file size.

Anyone holding a file can see its name, ID, server URL and policy. Treat the preview from `inspectManifest` as untrusted input. Use a configured trusted server before sending credentials. Successful `decryptDocument` calls return authenticated metadata and the original bytes.

Possession of the raw document key allows offline decryption, including after the time in the manifest. The key server checks its live policy on every read and deletes the stored key, password and ciphertext together at expiry. Clients must discard their upload key after registering a document. Backups and copies of previously read text have their own retention lifetimes.

See the [development plan](./ExpireLock%20%E2%80%94%20Development%20Plan.md) for the remaining milestones.
