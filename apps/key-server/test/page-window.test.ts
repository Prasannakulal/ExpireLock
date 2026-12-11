import { expect, it } from "vitest";
import { selectPages } from "../src/page-window.js";

it("continues through long pages without splitting a mask token or a Unicode character", () => {
  for (const tail of ["<AADHAAR_12>", "😀"]) {
    const pages = ["a".repeat(15999) + tail, "two", "three", "four", "five", "six"];
    const first = selectPages(pages, {});
    expect(first.text).toBe("a".repeat(15999));
    const second = selectPages(pages, first.next!);
    expect(first.text! + second.text!).toBe(pages.slice(0, 5).join("\n\n"));
    expect(selectPages(pages, second.next!).text).toBe("six");
  }
});

it("rejects invalid ranges and continuation offsets", () => {
  const pages = ["a", "b", "c", "d", "e", "f"];
  for (const range of ["0", "-1", "1-6", "1-7", "2-1", "1,2", ""]) {
    expect(selectPages(pages, { pages: range }).error).toBeTruthy();
  }
  expect(selectPages(pages, { pages: "1", offset: 2 }).error).toBeTruthy();
});
