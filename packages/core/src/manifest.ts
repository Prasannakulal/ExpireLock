const maskRules = ["aadhaar", "pan", "gstin", "upi", "ifsc", "phone", "email", "bank-account"] as const;
type MaskRule = (typeof maskRules)[number];

export interface Manifest {
  v: 1;
  docId: string;
  keyServer: string;
  name: string;
  mime: "application/pdf";
  size: number;
  createdAt: string;
  policy: {
    expiresAt: string;
    rotateEverySec: number;
    allow: ["ai-read"];
    aiTraining: "n";
    mask: MaskRule[];
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The manifest is public. Reject accidental extra fields such as a DEK or a PII mapping.
function hasOnlyFields(value: Record<string, unknown>, fields: string[]): boolean {
  return Object.keys(value).every(field => fields.includes(field));
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isHttpsUrl(value: unknown): boolean {
  if (!isText(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return NaN;
  }
  return Date.parse(value);
}

export function assertManifest(value: unknown): asserts value is Manifest {
  if (!isObject(value) || value.v !== 1 || !isText(value.docId) || !isText(value.name)
      || !hasOnlyFields(value, ["v", "docId", "keyServer", "name", "mime", "size", "createdAt", "policy"])
      || !isHttpsUrl(value.keyServer) || value.mime !== "application/pdf"
      || typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new Error("Invalid v1 document manifest");
  }
  const policy = value.policy;
  if (!isObject(policy) || !(timestamp(policy.expiresAt) > timestamp(value.createdAt))
      || !hasOnlyFields(policy, ["expiresAt", "rotateEverySec", "allow", "aiTraining", "mask"])
      || typeof policy.rotateEverySec !== "number" || !Number.isSafeInteger(policy.rotateEverySec)
      || policy.rotateEverySec < 1 || policy.aiTraining !== "n"
      || !Array.isArray(policy.allow) || policy.allow.length !== 1 || policy.allow[0] !== "ai-read"
      || !Array.isArray(policy.mask) || !policy.mask.every(rule => maskRules.some(known => known === rule))) {
    throw new Error("Invalid v1 document policy");
  }
}
