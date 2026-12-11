import { encryptDocument, encryptMaskedPages, generateDocumentKey, type Manifest } from "@expirelock/core";
import { Piilite, aadhaar, pan, type PiiPattern } from "piilite";

export type MaskRule = Manifest["policy"]["mask"][number];
const detectors = {
  aadhaar: "AADHAAR", pan: "PAN", gstin: "GSTIN", upi: "UPI_ID", ifsc: "IFSC",
  phone: "PHONE_IN", email: "EMAIL", "bank-account": "BANK_ACCOUNT"
} as const satisfies Record<MaskRule, string>;

const tokenPattern = /<[A-Z_]+_\d+>/g;

// A PDF text layer can put different separators between the two groups.
const groupedAadhaar: PiiPattern = {
  type: "AADHAAR", regex: /(?<!\w)[2-9]\d{3}[\s-]{0,3}\d{4}[\s-]{0,3}\d{4}(?!\w)/g,
  validator: aadhaar, priority: 93
};

// PAN remains sensitive inside a GSTIN when only the PAN rule is selected.
const embeddedPan: PiiPattern = {
  type: "PAN", regex: /(?<!\w)\d{2}([a-z]{5}\d{4}[a-z])[1-9a-z]z[\da-z](?!\w)/gi,
  group: 1, validator: pan, priority: 90
};

export function maskPages(pages: readonly string[], rules: readonly MaskRule[]) {
  if (!Array.isArray(pages) || !pages.length || !Array.from(pages).every(page => typeof page === "string")) {
    throw new TypeError("Expected one or more extracted text pages");
  }
  const labels = new Map<string, string>();
  for (const rule of rules) {
    if (!Object.hasOwn(detectors, rule)) throw new TypeError("Unknown masking rule");
    labels.set(detectors[rule], rule.toUpperCase().replace("-", "_"));
  }
  const mapping: Record<string, string> = {};
  const counts: Record<string, number> = {};
  if (!labels.size) return { pages: [...pages], mapping, counts };

  const detector = new Piilite({ types: [...labels.keys()], customPatterns: [groupedAadhaar, embeddedPan] });
  // Enforce the checksums even next to an explicit ID label.
  detector.patterns = detector.patterns.map(pattern => ({ ...pattern, lenient: false }));
  const reserved = new Set(pages.flatMap(page => [...page.matchAll(tokenPattern)].map(match => match[0])));
  const seen = new Map<string, string>();
  const counters = new Map<string, number>();
  const masked = detector.detectAll([...pages]).map(result => {
    let end = 0;
    let text = "";
    for (const hit of result.detections) {
      const label = labels.get(hit.type)!;
      const [start, next] = hit.position;
      const value = result.original.slice(start, next);
      const identity = label + "\0" + value;
      let token = seen.get(identity);
      if (!token) {
        let n = counters.get(label) ?? 0;
        do { token = "<" + label + "_" + ++n + ">"; } while (reserved.has(token));
        counters.set(label, n);
        seen.set(identity, token);
        mapping[token] = value;
      }
      counts[label] = (counts[label] ?? 0) + 1;
      text += result.original.slice(end, start) + token;
      end = next;
    }
    return text + result.original.slice(end);
  });
  return { pages: masked, mapping, counts };
}

/** Reveal as local display text. Substitution is exact and single-pass. */
export function revealText(text: string, mapping: Readonly<Record<string, string>>) {
  return text.replace(tokenPattern, token => Object.hasOwn(mapping, token) ? mapping[token] : token);
}

function base64(bytes: Uint8Array) {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x4000)));
  }
  return btoa(chunks.join(""));
}

/** Only the upload member belongs in POST /v1/docs. Keep the preview in the client. */
export async function prepareUpload(pdf: Uint8Array, pages: readonly string[], manifest: Manifest) {
  const preview = maskPages(pages, manifest.policy.mask);
  const key = generateDocumentKey();
  try {
    const elock = await encryptDocument(pdf, manifest, key);
    const masked = await encryptMaskedPages(manifest.docId, preview.pages, key);
    return { preview, upload: { elock: base64(elock), maskedPages: base64(masked), dek: base64(key) } };
  } finally {
    key.fill(0);
  }
}
