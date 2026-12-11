import { expect, it } from "vitest";
import { verhoeffDigit, gstinChecksum } from "piilite";
import { maskPages, revealText, type MaskRule } from "../src/index.js";

type Field = { prefix: string; label: string; value: string };
const rules: MaskRule[] = ["aadhaar", "pan", "gstin", "upi", "phone", "email", "ifsc", "bank-account"];
const negatives = [
  "Invoice INV-2026-183. Total INR 14,203.50.",
  "Aadhaar checksum example (invalid): 2948 1073 5611.",
  "SKU ZZZXZ1386X; ref order-171-042.",
  "IFSC format example (invalid): TSTX1123456."
];

// Labels come from field placement in the synthetic source, independently of the scanner.
function documentFields(i: number): Field[] {
  const stem = String(29481073561 + i * 139);
  const digits = stem + verhoeffDigit(stem);
  const separators = ["", " ", "-", "\u00a0", "\n", "  "];
  const separated = digits.slice(0, 4) + separators[i % 6] + digits.slice(4, 8) + separators[(i + 2) % 6] + digits.slice(8);
  const aadhaar = i % 7 ? separated : separated.replace(/\d/g, d => String.fromCharCode(0x966 + Number(d)));
  const pan = "ZZZPZ" + (1386 + i) + "X";
  const gstStem = ["27", "29", "33", "07"][i % 4] + pan + "1Z";
  const gst = gstStem + gstinChecksum(gstStem);
  const fields = [
    { prefix: ["UID ", "आधार ", "Identity field "][i % 3], label: "AADHAAR", value: aadhaar },
    { prefix: ["PAN ", "Tax ID "][i % 2], label: "PAN", value: i % 3 ? pan : pan.toLowerCase() },
    { prefix: "GSTIN ", label: "GSTIN", value: i % 4 ? gst : gst.toLowerCase() },
    { prefix: "UPI ", label: "UPI", value: "fixture." + i + "@" + ["ybl", "okaxis", "examplepsp"][i % 3] },
    { prefix: "Phone ", label: "PHONE", value: "+91 81370 " + String(25000 + i) },
    { prefix: "Email ", label: "EMAIL", value: "case." + i + "@example.test" },
    { prefix: "IFSC ", label: "IFSC", value: "DEMO0" + (120000 + i) },
    { prefix: "A/c ", label: "BANK_ACCOUNT", value: String(31040000000001 + i * 17) }
  ];
  return [...fields.slice(i % 8), ...fields.slice(0, i % 8)];
}

it("exceeds 98% exact-span recall per target on 200 synthetic documents and tracks false positives", () => {
  const tally = new Map<string, { expected: number; matched: number; extra: number }>();
  function row(label: string) {
    if (!tally.has(label)) tally.set(label, { expected: 0, matched: 0, extra: 0 });
    return tally.get(label)!;
  }
  for (let i = 0; i < 200; i++) {
    const fields = i % 10 === 9 ? [] : documentFields(i);
    const pages = [negatives[i % 4], "", ""];
    const truth = new Set<string>();
    for (const [n, field] of fields.entries()) {
      const page = 1 + n % 2;
      pages[page] += (n % 3 ? "\n" : " | ") + field.prefix;
      const start = pages[page].length;
      pages[page] += field.value;
      truth.add([page, start, pages[page].length, field.label].join(":"));
      row(field.label).expected++;
    }
    const preview = maskPages(pages, rules);
    preview.pages.forEach((masked, page) => {
      expect(revealText(masked, preview.mapping)).toBe(pages[page]);
      let delta = 0;
      for (const m of masked.matchAll(/<([A-Z_]+)_\d+>/g)) {
        const start = m.index + delta;
        const length = preview.mapping[m[0]].length;
        const key = [page, start, start + length, m[1]].join(":");
        if (truth.delete(key)) row(m[1]).matched++;
        else row(m[1]).extra++;
        delta += length - m[0].length;
      }
    });
  }
  console.table(Object.fromEntries(tally));
  for (const label of ["AADHAAR", "PAN", "GSTIN", "UPI"]) {
    const result = row(label);
    expect(result.matched / result.expected, label).toBeGreaterThan(0.98);
  }
  for (const [label, result] of tally) expect(result.extra, label).toBe(0);
});
