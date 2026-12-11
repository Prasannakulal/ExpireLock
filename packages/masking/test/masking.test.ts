import { expect, it } from "vitest";
import { maskPages, revealText } from "../src/index.js";

it("keeps exact document-local aliases, skips literal tokens and reveals once", () => {
  const pages = ["PAN ZZZPZ1386X and <PAN_1>", "ZZZPZ1386X or ZZZPZ1387X."];
  const preview = maskPages(pages, ["pan"]);
  expect(preview.pages).toEqual(["PAN <PAN_2> and <PAN_1>", "<PAN_2> or <PAN_3>."]);
  expect(preview.counts).toEqual({ PAN: 3 });
  expect(preview.pages.map(p => revealText(p, preview.mapping))).toEqual(pages);
  expect(maskPages([pages[1]], ["pan"]).pages[0]).toBe("<PAN_1> or <PAN_2>.");
  expect(revealText("<PAN_2> <PAN_3>", { "<PAN_2>": "<PAN_3>" })).toBe("<PAN_3> <PAN_3>");
});

it("checks Aadhaar and GSTIN check digits and PAN holder type even beside labels", () => {
  const pages = ["Aadhaar 2948 1073-5610", "GSTIN 27ZZZPZ1386X1ZN", "PAN ZZZPZ1386X"];
  expect(maskPages(pages, ["aadhaar", "gstin", "pan"]).pages).toEqual(["Aadhaar <AADHAAR_1>", "GSTIN <GSTIN_1>", "PAN <PAN_1>"]);
  const invalid = ["Aadhaar 2948 1073 5611", "GSTIN 27ZZZPZ1386X1ZO", "PAN ZZZXZ1386X"];
  expect(maskPages(invalid, ["aadhaar", "gstin", "pan"]).pages[0]).toBe(invalid[0]);
  expect(maskPages(invalid, ["aadhaar", "gstin"]).pages).toEqual(invalid);
  expect(maskPages([invalid[2]], ["pan"]).mapping).toEqual({});
});

it("honours selected rules, including PAN inside a GSTIN", () => {
  const page = "27ZZZPZ1386X1ZN contact demo@example.test";
  expect(maskPages([page], ["pan"]).pages).toEqual(["27<PAN_1>1ZN contact demo@example.test"]);
  expect(maskPages([page], []).pages).toEqual([page]);
  expect(() => maskPages([], ["email"])).toThrow();
});

it("masks a repeated account even where it precedes its label on another page", () => {
  const result = maskPages(["Reference 31234568012345", "Bank account 31234568012345"], ["bank-account"]);
  expect(result.pages).toEqual(["Reference <BANK_ACCOUNT_1>", "Bank account <BANK_ACCOUNT_1>"]);
});
