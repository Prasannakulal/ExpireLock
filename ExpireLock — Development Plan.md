# ExpireLock — Development Plan

Dec 8, 2026 · @Prasanna

## Overview

ExpireLock lets an AI chatbot read a document for a limited time, then makes it unreadable everywhere. The core rule: **the file travels, the key never does.** The PDF is encrypted into an `.elock` file that can go anywhere; its key lives on our key server and is destroyed on schedule.

Phase 1 ships in about 10 weeks as a working product for one developer: key server, AI connector, Chrome extension and dashboard, all in JavaScript.

### Goals

- An AI (ChatGPT or Claude) can read a locked PDF only with the current password.
- The password rotates every 5 minutes (configurable); old passwords stop working at once.
- At expiry the key is destroyed (crypto-shredding), so every copy of the file dies together.
- Indian PII (Aadhaar, PAN, GSTIN, UPI, phone) is masked before any text reaches the AI.
- Users never upload the real PDF to a chatbot; the extension does the swap for them.

### Non-goals for Phase 1

- Making a PDF lock itself. A file has no clock or processor, so this is not possible.
- Deleting what an AI already read during the access window. That needs AI provider cooperation (Phase 3).
- Stopping screenshots or photos taken while the document is open.
- Mobile apps.

### Honest limits

The AI keeps whatever it read inside that chat. ExpireLock stops it from reading the document again; masking keeps the leftover small. Users should also turn off model training or use a temporary chat for sensitive work.

## Architecture

The parts work together, and only the key server can unlock anything. The browser locks and masks; the key server keeps time and keys; the connector is the AI's only door in.

&#91;embedded content: ExpireLock architecture · 6 components, one read in 5 steps\]

The AI gets a chat message with a document ID and password (2), asks the connector (3), which checks the password with the key server (4) and returns masked text (5). After rotation or expiry, step 4 fails and the AI gets "Locked".

## Tech stack and repo structure

Everything is JavaScript or TypeScript so one developer can own every part.

| Part | Choice | Why |
| --- | --- | --- |
| Key server | Node.js 20+, Express, TypeScript | Matches existing skills; Node `crypto` has AES-256-GCM, scrypt and HKDF built in |
| Database | PostgreSQL (SQLite for local dev) via Prisma | Keys, policies and audit log need transactions |
| Job scheduling | In-process scheduler + a 1-second sweeper, BullMQ later | Rotation and expiry must fire even after a restart |
| AI connector | `@modelcontextprotocol/sdk`, Streamable HTTP transport | Works with Claude and ChatGPT connectors |
| PDF text | `pdfjs-dist` (or `unpdf`) | Pure JS, runs on server and in the extension |
| PII masking | `piilite` + custom rules | India-first, zero dependencies, checksum validation |
| Chrome extension | Manifest V3, React + Vite, `@crxjs/vite-plugin` | Current Chrome standard |
| Dashboard | React + Vite, Tailwind | Same component skills as the extension |
| Auth | Email magic link or Google sign-in, JWT sessions | No passwords to store for owners |
| Hosting | Render, Railway or a small VPS + Cloudflare | Cheap; HTTPS by default |

### Repo layout (monorepo, npm workspaces)

```
expirelock/
  packages/
    core/        # .elock format, crypto helpers, shared types
    masking/     # PII detection + reversible masking
  apps/
    key-server/  # Express API, rotation, expiry, audit log
    connector/   # MCP server (can run inside key-server)
    extension/   # Chrome MV3 extension
    dashboard/   # React web app
  docs/          # format spec, threat model, API reference
```

## The .elock file format

An `.elock` file is a readable manifest plus encrypted bytes; it never contains the key. Anyone can see what the file is and where to ask for access, but nobody can read the content without the key server.

### Layout

```
[ 8 bytes ]  magic "ELOCK\0v1"
[ 4 bytes ]  manifest length (uint32, big-endian)
[ N bytes ]  manifest (UTF-8 JSON)
[12 bytes ]  AES-GCM nonce
[16 bytes ]  AES-GCM auth tag
[ rest    ]  ciphertext of the original file
```

### Manifest

```json
{
  "v": 1,
  "docId": "el_7Kq2...",
  "keyServer": "https://keys.expirelock.app",
  "name": "report.pdf",
  "mime": "application/pdf",
  "size": 482113,
  "createdAt": "2026-12-08T17:20:00Z",
  "policy": {
    "expiresAt": "2026-12-08T17:25:00Z",
    "rotateEverySec": 300,
    "allow": ["ai-read"],
    "aiTraining": "n",
    "mask": ["aadhaar", "pan", "gstin", "upi", "phone", "email"]
  }
}
```

- `aiTraining: "n"` borrows the IETF AI-preferences idea, so a cooperating AI could honour it later.
- The manifest is bound to the ciphertext as AES-GCM additional data. Editing the manifest (for example, a later `expiresAt`) breaks decryption.

### Encryption

- A random 256-bit data key (DEK) per document; content encrypted with AES-256-GCM.
- The DEK is stored only on the key server, wrapped by a server master key (KEK) held in an environment secret or a cloud KMS.
- Passwords are access checks, not encryption keys. The server compares them in constant time and only then releases plaintext. This is what lets the server rotate passwords automatically.
- Expiry deletes the wrapped DEK; copies in database backups disappear when those backups expire (7 days). Without the DEK, every `.elock` copy is permanent noise.

## Key server

The key server is the only place the lock lives: it holds keys, keeps the clock, rotates passwords and destroys keys at expiry.

### Data model

| Table | Key fields |
| --- | --- |
| `users` | id, email, createdAt |
| `documents` | docId, ownerId, name, wrappedDek, status (active, expired, shredded), expiresAt, rotateEverySec, maskRules |
| `passwords` | docId, encryptedPassword, validFrom, validUntil (one active row per document) |
| `access_log` | docId, when, who (connector, extension, IP), result (ok, wrong, expired, rate-limited) |

The ciphertext itself is never required on the server. In Phase 1 the server also keeps a copy so the AI connector can read it without the user re-uploading.

### Password rotation

- Format: 12 characters from an alphabet without look-alikes, shown as `X7K9-P2M4-QR8T` (about 60 bits).
- On each tick a sweeper finds rows past `validUntil`, writes a new password and closes the old one in one transaction.
- Rotation never depends on a timer still being in memory, so a server restart cannot skip it.

### Expiry and crypto-shredding

1. At `expiresAt`, delete `wrappedDek` and the stored ciphertext, mark the document `shredded`.
2. Keep only metadata and the access log for the owner's records.
3. Database backups are kept for at most 7 days, so the last copy of a key is gone within a week. This window is stated plainly in the privacy policy.

### API

| Method | Path | Who | Does |
| --- | --- | --- | --- |
| POST | `/v1/docs` | Owner | Upload file + policy, returns `.elock`, docId, first password |
| GET | `/v1/docs` | Owner | List documents with status and countdown |
| GET | `/v1/docs/:id/password` | Owner | Current password and seconds left |
| POST | `/v1/docs/:id/rotate` | Owner | Rotate now |
| POST | `/v1/docs/:id/extend` | Owner | Push `expiresAt` later (only while active) |
| DELETE | `/v1/docs/:id` | Owner | Shred immediately |
| POST | `/v1/read` | Connector | docId + password, returns masked text |
| GET | `/v1/docs/:id/log` | Owner | Access history |

### Abuse protection

- 5 wrong passwords per document per window locks reads until the next rotation.
- Per-IP rate limit on `/v1/read` (for example, 30 a minute).
- Owner routes need a signed session; the connector route needs a per-user connector token.

## AI connector (MCP)

The connector is how a chatbot reads a locked document: one tool call with the current password returns masked text, and anything else returns a lock message.

### Tools

| Tool | Input | Returns |
| --- | --- | --- |
| `read_document` | `docId`, `password`, optional `pages` (e.g. "1-5") | Masked text, page count, seconds of access left |
| `document_status` | `docId` | Name, status (active or locked), time left; never content |

No tool lists documents, so an AI can only open what the user names.

### Responses

- Valid: `{ text, pages, expiresInSec, masked: { AADHAAR: 2, PAN: 1 } }`
- Old or wrong password: `Locked: this password has expired. Ask the owner for the current one.`
- Shredded: `Locked permanently: this document no longer exists.`
- Large PDFs are returned in page ranges so one call stays within the AI's context limit.

### PII masking

1. At lock time, the extension (or dashboard) extracts the text in the browser with `pdfjs-dist`.
2. It runs `piilite` plus our rules: Aadhaar (Verhoeff checksum), PAN, GSTIN (checksum), UPI IDs, IFSC, +91 phones, emails, bank account numbers.
3. Each value becomes a typed placeholder (`<AADHAAR_1>`, `<PAN_1>`); the same value always gets the same placeholder within a document.
4. Only the masked text is uploaded for the AI, encrypted with the document's key. The placeholder-to-value mapping never leaves the browser, so only the user's screen can show real values again.

### Connecting it

- Claude: add the connector URL as a custom connector.
- ChatGPT: add it as a connector in developer mode, where the account allows it.
- Local testing: run the server and expose it with a tunnel (ngrok or Cloudflare Tunnel).
- Check each platform's current connector rules before launch; they change often.

## Chrome extension

The extension makes the safe path the easy path: when a user attaches a PDF in a chatbot, it locks the PDF and hands the chatbot a read instruction instead of the file.

### User flow

1. The user drops `report.pdf` into ChatGPT, Claude or Gemini.
2. The extension catches the file before upload and shows a small panel: "Lock with ExpireLock? Access for \[5 min\], mask \[Aadhaar, PAN, …\]". Found values are listed so the user can check them.
3. On "Lock", it masks the text locally, encrypts, uploads to the key server and saves the `.elock` file to Downloads.
4. It removes the attachment and types into the chat box: `Read document el_7Kq2 with password X7K9-P2M4-QR8T using ExpireLock.`
5. When the AI replies with placeholders like `<PAN_1>`, the extension shows the real value on the user's screen only.
6. A badge counts down the access time; at zero it shows "Locked".

### How it catches uploads

- A content script listens for `change` on file inputs and for `drop` and `paste` events on the chat page, in the capture phase, so it runs before the site's own handlers.
- Site-specific selectors live in one config file per site, because chat pages change their markup often. Expect to update these regularly.
- "Upload anyway" is always offered, so the extension never blocks the user.

### Permissions (Manifest V3)

- `host_permissions` only for chatgpt.com, claude.ai, gemini.google.com and the key server.
- `storage` for settings and the placeholder mappings (kept in `chrome.storage.session`, cleared when the browser closes).
- No `<all_urls>`, no analytics. This keeps Chrome Web Store review simple and is a selling point.

## Dashboard

The dashboard is the owner's control room: lock files, see live passwords and countdowns, and kill access at any time.

| Screen | What it does |
| --- | --- |
| Sign in | Email magic link or Google |
| Lock a file | Drag a PDF, pick access time (5 min to 24 h), rotation interval, mask rules; preview masked values before locking |
| My documents | Each document's status, current password with copy button, countdown ring, "Rotate now", "Extend", "Shred now" |
| Document detail | Access log (who read it, when, result), masked-value summary, policy |
| Connector setup | Personal connector URL + token, with copy-paste steps for Claude and ChatGPT |
| Settings | Default access time, default mask rules, delete account |

The countdown and password refresh on their own (polling every 5 seconds is enough for Phase 1).

## Roadmap

Phase 1 delivers a working product in 10 weeks for one developer working about 20 hours a week (estimate). Phase 2 removes the single point of failure; Phase 3 adds proof and pushes for an industry standard.

&#91;embedded content: ExpireLock roadmap · 3 phases, 2 gates\]

No public launch happens before the outside security review in Phase 2; Phase 1 runs as a private beta.

### Phase 1, week by week

| Weeks | Build | Done when |
| --- | --- | --- |
| 1 | Monorepo, CI, `packages/core`: `.elock` write and read, AES-256-GCM, manifest binding | Round-trip and tamper tests pass |
| 2–3 | Key server: upload, password rotation sweeper, expiry shredding, owner auth, access log | Fake-clock tests show rotation and shredding on time, also across a restart |
| 4 | `packages/masking`: piilite + Aadhaar, PAN, GSTIN, UPI, IFSC, phone rules; stable placeholders | Recall above 98% on the synthetic test set |
| 5 | MCP connector: `read_document`, `document_status`, page ranges, lock messages | Claude reads a test PDF, then gets "Locked" after rotation |
| 6–7 | Chrome extension: catch uploads on ChatGPT and Claude, lock panel, chat message, placeholder reveal | Playwright test passes on both sites |
| 8 | Dashboard: sign-in, lock a file, document list with countdown, rotate, extend, shred, log | A non-developer locks and shares a file without help |
| 9 | Hardening: rate limits, lockout, logging rules, privacy notice, load test | k6 target met; no secrets in logs |
| 10 | Private beta with 20 testers, Chrome Web Store unlisted | Beta gate criteria met |

### Phase 2 (weeks 11–16)

- Split each key with Shamir secret sharing into 3 shares on 3 independent servers; any 2 rebuild it. All 3 delete at expiry.
- Move the master key into a cloud KMS; add Gemini to the extension.
- Outside security review, then public launch.

### Phase 3 (week 17 onward)

- Run reads inside confidential computing so users can verify the server keeps no plaintext.
- Publish the `.elock` manifest as an open spec aligned with the IETF AI-preferences vocabulary.
- Approach AI companies to honour the label on direct uploads.

## Security and threat model

ExpireLock protects against reading after expiry; it does not protect against someone copying text during the window. Every feature should be judged against the table below.

| Threat | Protected? | How |
| --- | --- | --- |
| Someone gets the `.elock` file after expiry | Yes | Key destroyed; file is noise |
| Someone guesses the password | Yes | \~60-bit passwords, 5-attempt lockout, rate limits |
| Someone edits the manifest to extend expiry | Yes | Manifest is authenticated data; edits break decryption |
| AI re-reads the document in a new chat after expiry | Yes | Connector returns "Locked" |
| AI keeps text it read during the window | No | Masking shrinks it; user deletes chat or uses temporary chat |
| User screenshots or copies text during the window | No | Out of scope; access log shows who read it |
| Key server database stolen | Partly | DEKs wrapped by a KEK kept outside the database |
| Key server operator (us) reads documents | No in Phase 1 | Phase 3 moves reads into confidential computing |
| Single key server goes down or is breached | Partly | Phase 2 splits keys across 3 servers |

### Rules for the code

- Use Node's built-in `crypto` only; never write custom cryptography.
- Never log passwords, plaintext or masked text.
- Compare passwords with `crypto.timingSafeEqual`.
- HTTPS everywhere, HSTS, strict CORS for the dashboard origin.
- Get an outside security review before any public launch.

## Testing plan

Every timing test runs with a 30-second rotation and a fake clock, so nothing waits 5 real minutes.

| Level | Tool | What it proves |
| --- | --- | --- |
| Unit | Vitest | `.elock` round-trip; tampered manifest fails; Verhoeff, PAN and GSTIN checks; placeholder mapping is stable |
| Integration | Vitest + Supertest, fake timers | Rotation fires on time; old password rejected at once; expiry shreds the key; restart mid-window still rotates and expires |
| Connector | MCP Inspector + scripted client | `read_document` works, then returns "Locked" after rotation and after expiry |
| Extension | Playwright with the unpacked extension | Upload is intercepted on each supported site; message is inserted; placeholders are shown as real values |
| Masking quality | 200 sample Indian documents (synthetic) | Recall above 98% for Aadhaar, PAN, GSTIN, UPI; false positives tracked |
| Load | k6 | 100 reads a second with p95 under 300 ms |
| Security | OWASP ZAP + manual review | No injection, auth bypass or secret leaks in logs |

Use only synthetic ID numbers in tests and demos; never real Aadhaar or PAN data.

## Deployment, risks and next steps

Phase 1 can run for roughly ₹1,500–4,000 a month (approximate): one small server, a managed Postgres and a domain.

### Deployment

- Key server + connector: one container on Render, Railway or a VPS in an Indian region (data stays in India, which helps with DPDP questions).
- Postgres: managed, encrypted at rest, daily backups kept 7 days.
- KEK: environment secret in Phase 1, cloud KMS in Phase 2.
- Dashboard: static hosting (Cloudflare Pages or Vercel).
- Extension: Chrome Web Store, unlisted first for testers.

### DPDP Act notes

- ExpireLock processes personal data on users' behalf, so it needs a clear privacy notice, a consent step and a way to delete everything.
- Masking and crypto-shredding are strong talking points for Indian companies preparing for DPDP compliance (full compliance is due May 2027, per [MaskFlow](https://maskflow.in/)).
- Get a lawyer's view before selling to businesses. This plan is not legal advice.

### Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Chatbot sites change their page markup | Extension stops catching uploads | Per-site selector configs, daily smoke test, fast updates |
| AI platforms limit or change connectors | Connector stops working on one platform | Support several platforms; keep the API independent of MCP |
| Masking misses an ID | Sensitive value reaches the AI | Checksums, user preview before locking, test corpus |
| Existing tools add timed access | Less differentiation | Lead on Indian PII + timed access + simple UX |
| Users expect "AI forgets everything" | Trust damage | State the limits plainly in the UI and docs |

### Open questions

- Who is the first user: individuals, or Indian companies (law firms, CA firms, HR teams)?
- Free tier limits: how many documents and what maximum access time?
- Open source the core and masking packages?

### Next steps

- [ ] Pick the first target user
- [x] Set up the monorepo and CI
- [x] Build `packages/core` and its tests (week 1 of Phase 1)
- [x] Build the key server MVP with 30-second test rotation
- [x] Verify the week-five connector gate with live Claude Code. A synthetic PDF read returned a masked email. After manual password rotation, a fresh Claude session received the lock message. The key server recorded both attempts.

### Sources

- [piilite: India-first PII masking for JavaScript](https://github.com/aman5062/Piilite)
- [MaskFlow: Indian PII masking for LLMs](https://maskflow.in/)
- [IETF AI preferences vocabulary draft](https://www.ietf.org/archive/id/draft-ietf-aipref-vocab-08.html)
- [Vanish: self-destructing data](https://homes.cs.washington.edu/~levy/vanish.pdf)
- [Defeating Vanish (Unvanish)](https://jhalderm.com/pub/papers/vanish-broken-20090928.pdf)
- [ChatGPT data controls](https://help.openai.com/en/articles/7730893-data-controls-faq)
- [ChatGPT chat and file retention](https://help.openai.com/en/articles/8983778)
