# Key server MVP

Run `npm run dev:key-server` from the repository root. This starts the SQLite-backed Express server and a one-second lifecycle sweep. On startup it processes overdue documents before listening. Reads, password retrieval, rotation and extension also check the persisted deadlines inside a database transaction. Extending access changes the live server policy while the downloadable file retains its authenticated creation-time policy.

## Exercise the API locally

With the server running, start `node` from the repository root. The example creates a synthetic document with a two-minute lifetime and 30-second password windows. The masking package takes the original bytes and extracted page text. It encrypts both the file and the masked pages. Only its upload payload goes to the key server.

```js
const { readFile } = await import("node:fs/promises");
const { prepareUpload } = await import("@expirelock/masking");
const owner = await readFile(".local/owner.session", "utf8");
const api = "http://127.0.0.1:4380";
async function post(path, bearer, body) {
  const response = await fetch(api + path, { method: "POST",
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}
const { token } = await post("/v1/connector-token", owner, {});
const pdf = Buffer.from("%PDF-1.7\nSynthetic example\n%%EOF");
const docId = "el_" + crypto.randomUUID();
const now = Date.now();
const manifest = { v: 1, docId, keyServer: "https://localhost:4380", name: "example.pdf",
  mime: "application/pdf", size: pdf.length, createdAt: new Date(now).toISOString(),
  policy: { expiresAt: new Date(now + 120000).toISOString(), rotateEverySec: 30,
    allow: ["ai-read"], aiTraining: "n", mask: ["pan"] } };
const prepared = await prepareUpload(pdf, ["Account holder: ZZZPZ1386X"], manifest);
const upload = await post("/v1/docs", owner, prepared.upload);
const result = await post("/v1/read", token, { docId, password: upload.password });
result.text
```

The final expression returns `Account holder: <PAN_1>`. Each connector-token issuance replaces the owner's previous token.

## Connect an MCP client

The key server also serves a stateless Streamable HTTP endpoint at `http://127.0.0.1:4380/mcp` in development. Configure a client with the personal connector token issued above in its `Authorization: Bearer` header. The document password belongs in the read tool's arguments. A hosted client needs a reachable HTTPS endpoint and support for the connector's bearer-token authentication.

For local Claude Code, set `EXPIRELOCK_CONNECTOR_TOKEN` in the environment used to launch Claude Code. Register the server with the following command. The single quotes preserve the environment reference in the configuration. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

```sh
claude mcp add-json expirelock '{"type":"http","url":"http://127.0.0.1:4380/mcp","headers":{"Authorization":"Bearer ${EXPIRELOCK_CONNECTOR_TOKEN}"}}'
```

| Tool | Arguments | Successful response |
| --- | --- | --- |
| document_status | `docId` | Name, active or locked status, seconds until document expiry |
| read_document | `docId`, `password`, optional `pages` and continuation `offset` | Masked text, total pages, selected page range, remaining document lifetime, and counts of typed placeholder tokens in the returned text |

Reads default to the first five pages and return up to 16,000 UTF-16 code units of text. Pass the returned `next` fields with the document ID and current password to continue. Each call performs a fresh access check and shares the REST endpoint's per-IP quota. The server reports tool errors for wrong passwords, lockouts, shredded documents and invalid page ranges. A connector can query only documents belonging to its owner.

## Routes

Send credentials as an `Authorization: Bearer` header. All request and response bodies use JSON. The upload limit is 16 MiB for the entire encoded body.

| Method and path | Credential | Input or result |
| --- | --- | --- |
| POST /v1/auth/google | Google ID token in body | Supply `idToken` to obtain a one-hour signed owner session |
| POST /v1/connector-token | Owner | Issue a new personal connector token |
| POST /v1/docs | Owner | Supply base64 `elock`, `dek`, and `maskedPages`. Receive the file, ID, initial password and deadlines |
| GET /v1/docs | Owner | List owned documents, policy, status and countdown |
| GET /v1/docs/:id/password | Owner | Current password, valid-until time and seconds remaining |
| POST /v1/docs/:id/rotate | Owner | Start a new password window immediately |
| POST /v1/docs/:id/extend | Owner | Supply a later ISO `expiresAt` within 24 hours of the request |
| DELETE /v1/docs/:id | Owner | Shred immediately. Repeating the request is safe |
| GET /v1/docs/:id/log | Owner | Timestamp, actor and outcome, newest first |
| POST /v1/read | Connector | Supply `docId` and `password`. Receive masked text, page count and document lifetime remaining |

Five wrong passwords lock document reads until its next rotation. The IP read limit is 30 requests per minute per server process. A wrong password returns HTTP 403, a lockout returns 429, and a shredded document returns 410. A different owner's document returns 404. The server retains metadata and audit events after deleting the material row containing the wrapped key, encrypted password, file and masked pages.

## Run with configured credentials and HTTPS

Build the workspaces with `npm run build`. Configure the following environment variables before running `npm run db:migrate -w @expirelock/key-server` and `npm start -w @expirelock/key-server`.

| Variable | Value |
| --- | --- |
| DATABASE_URL | Absolute SQLite URL such as `file:/srv/expirelock/data.db` in an existing writable directory |
| EXPIRELOCK_KEK | Base64-encoded 32 random bytes. Keep this stable across restarts and separate from database backups |
| KEY_SERVER_URL | Public HTTPS origin used in document manifests |
| DASHBOARD_ORIGIN | Exact allowed browser origin |
| GOOGLE_CLIENT_ID | Google web client ID for owner sign-in |
| TLS_CERT_FILE, TLS_KEY_FILE | Server certificate chain and private key paths |
| HOST, PORT | Listener address and port, defaulting to loopback and 4380 |

The server verifies Google ID tokens against the configured client ID and identifies owners by Google subject. Local development provisions a separate owner using the filesystem. [Google backend authentication guide](https://developers.google.com/identity/sign-in/web/backend-auth)

This milestone uses SQLite with Prisma and enables SQLite secure deletion on its dedicated connection. Shredding removes material from the live database. Backup expiry, PostgreSQL deployment and live Google account testing are separate operational steps.
