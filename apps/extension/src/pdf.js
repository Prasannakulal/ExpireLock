import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
GlobalWorkerOptions.workerSrc = workerUrl;

export async function extractPages(bytes) {
  const task = getDocument({ data: bytes.slice(), isEvalSupported: false, useSystemFonts: true,
    cMapUrl: chrome.runtime.getURL("cmaps/"), cMapPacked: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      pages.push(content.items.filter(item => "str" in item).map(item => item.str + (item.hasEOL ? "\n" : "")).join(""));
      page.cleanup();
    }
    if (!pages.some(p => p.trim())) throw Error("No selectable text found. This PDF needs OCR.");
    return pages;
  } finally { await task.destroy(); }
}
