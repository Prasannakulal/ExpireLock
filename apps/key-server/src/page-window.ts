export interface PageWindow {
  pages?: string;
  offset?: number;
}

const maxPages = 5;
const maxChars = 16000;
const range = (start: number, end: number) => start === end ? String(start) : start + "-" + end;
const marker = /<(AADHAAR|PAN|GSTIN|UPI|IFSC|PHONE|EMAIL|BANK_ACCOUNT)_\d+>/g;

export function selectPages(pages: string[], request: PageWindow) {
  const match = request.pages === undefined ? null : /^([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?$/.exec(request.pages);
  if (request.pages !== undefined && !match) return { error: "Use a one-based page number or range such as 1-5." };
  const start = match ? Number(match[1]) : 1;
  const end = match ? Number(match[2] ?? match[1]) : Math.min(pages.length, maxPages);
  if (start > end || end > pages.length || end - start >= maxPages) {
    return { error: "Choose up to five consecutive pages between 1 and " + pages.length + "." };
  }
  const selection = pages.slice(start - 1, end).join("\n\n");
  const offset = request.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset !== 0 && offset >= selection.length)) {
    return { error: "Invalid continuation offset." };
  }
  let stop = Math.min(selection.length, offset + maxChars);
  if (stop < selection.length) {
    // Leave a whole Unicode code point and a whole masking token for the next response.
    if (/[\uD800-\uDBFF]/.test(selection[stop - 1])) stop--;
    const opening = selection.lastIndexOf("<", stop - 1);
    if (opening > offset && stop - opening < 64) {
      const token = /^<[A-Z_]+_\d+>/.exec(selection.slice(opening, opening + 64));
      if (token && opening + token[0].length > stop) stop = opening;
    }
  }
  const text = selection.slice(offset, stop);
  const masked: Record<string, number> = {};
  for (const hit of text.matchAll(marker)) masked[hit[1]] = (masked[hit[1]] ?? 0) + 1;
  const selected = range(start, end);
  let next: PageWindow | undefined;
  if (stop < selection.length) next = { pages: selected, offset: stop };
  else if (end < pages.length) next = { pages: range(end + 1, Math.min(end + maxPages, pages.length)) };
  return { text, pages: pages.length, pageRange: selected, masked, next };
}
