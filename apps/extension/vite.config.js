import { defineConfig } from "vite";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { cpSync, readFileSync } from "node:fs";

const api = new URL(process.env.EXPIRELOCK_API_ORIGIN || "http://127.0.0.1:4380");
const local = api.hostname === "127.0.0.1" && api.protocol === "http:";
if ((!local && api.protocol !== "https:") || api.href !== api.origin + "/") throw Error("Expected an HTTPS origin or loopback development origin");
const sites = ["https://chatgpt.com/*", "https://claude.ai/*"];
const { key } = JSON.parse(readFileSync(new URL("./identity.json", import.meta.url), "utf8"));
const manifest = {
  manifest_version: 3, name: "ExpireLock", version: "0.1.0", key,
  description: "Lock PDFs locally and share time-limited masked text with your chat.",
  permissions: ["storage"], host_permissions: [api.protocol + "//" + api.hostname + "/*"],
  action: { default_title: "Open ExpireLock" }, background: { service_worker: "background.js", type: "module" },
  content_scripts: [{ matches: sites, js: ["capture.js"], run_at: "document_start" }]
};
const pdfDir = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
export default defineConfig({
  base: "./",
  define: { __API__: JSON.stringify(api.origin), __MANIFEST_ORIGIN__: JSON.stringify(local ? "https://localhost:" + api.port : api.origin) },
  build: { target: "chrome120", rollupOptions: {
    input: { panel: "panel.html", background: "src/background.js", capture: "src/capture.js" },
    output: { entryFileNames: "[name].js" }
  } },
  plugins: [{ name: "extension-manifest", generateBundle(_, bundle) {
    const capture = bundle["capture.js"];
    if (!capture || capture.imports.length || capture.dynamicImports.length) throw Error("Capture must load synchronously at document_start");
    this.emitFile({ type: "asset", fileName: "manifest.json", source: JSON.stringify(manifest, null, 2) });
  }, writeBundle(options) { cpSync(join(pdfDir, "cmaps"), join(options.dir, "cmaps"), {recursive:true}); } }]
});
