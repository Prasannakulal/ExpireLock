import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import { inspectManifest } from "@expirelock/core";
import { fixture } from "./fixture.mjs";
import { migrate } from "../../key-server/scripts/migrate.mjs";
import { database, startSweeper } from "../../key-server/dist/runtime.js";
import { Documents } from "../../key-server/dist/documents.js";
import { createApp } from "../../key-server/dist/http.js";
import { sessions } from "../../key-server/dist/auth.js";

const extensionId = "cmookionjfnclionfbiojjcjnnbddcji";
const root = fileURLToPath(new URL("../", import.meta.url));
const synthetic = "File for fixture@example.test";
const pdf = fixture(synthetic);
const file = { name:"sample.pdf", mimeType:"application/pdf", buffer:pdf };

function markup(site) {
  const editor = site === "claude.ai" ? '<div data-testid="chat-input" contenteditable="true"></div>' : '<textarea id="prompt-textarea"></textarea>';
  return '<!doctype html><input type="file">' + editor + '<script>window.attachments=[];for(const type of ["input","change","drop","paste"]) window.addEventListener(type,e=>{const files=e.target.files??e.dataTransfer?.files??e.clipboardData?.files;if(files?.length)attachments.push(files[0].name)},true)</script>';
}
async function attach(page, type) {
  if (type === "input") return page.locator('input[type=file]').setInputFiles(file);
  await page.evaluate(({type,bytes})=>{
    const data = new DataTransfer(); data.items.add(new File([new Uint8Array(bytes)], "sample.pdf", {type:"application/pdf"}));
    document.body.dispatchEvent(type === "drop" ? new DragEvent("drop",{dataTransfer:data,bubbles:true,cancelable:true}) :
      new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
  },{type,bytes:Array.from(pdf)});
}

test("unpacked extension protects ChatGPT and Claude attachment flows", {timeout:180000}, async t => {
  const temp = await mkdtemp(join(tmpdir(),"expirelock-extension-"));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const url = pathToFileURL(join(temp,"test.db")).href;
  migrate(url);
  const db = database(url);
  const kek = randomBytes(32);
  await db.user.create({data:{id:"fixture",email:"owner@example.test"}});
  const session = await sessions(kek).issue("fixture");
  // Acquire a free port before configuring the authenticated origin in manifests.
  const server = createServer();
  await new Promise((ok,fail)=>server.once("error",fail).listen(0,"127.0.0.1",ok));
  const port = server.address().port;
  const docs = new Documents(db,kek,"https://localhost:"+port);
  const stop = await startSweeper(docs);
  server.on("request",createApp(docs,kek,"https://dashboard.example.test",undefined,"chrome-extension://"+extensionId));
  const ext = join(temp,"extension");
  let browser;
  try {
    process.env.EXPIRELOCK_API_ORIGIN = "http://127.0.0.1:"+port;
    await build({root,configFile:join(root,"vite.config.js"),build:{outDir:ext},logLevel:"error"});
    browser = await chromium.launchPersistentContext(join(temp,"profile"),{channel:"chromium",headless:true,
      args:["--disable-extensions-except="+ext,"--load-extension="+ext]});
    browser.setDefaultTimeout(12000);
    for (const site of ["chatgpt.com","claude.ai"]) {
      await browser.route("https://"+site+"/**",route=>route.fulfill({contentType:"text/html",body:markup(site)}));
    }
    for (const [site,type] of [["chatgpt.com","input"],["claude.ai","drop"]]) {
      await t.test(site+" captures "+type+", locks, downloads, drafts and reveals locally",async()=>{
        const page = await browser.newPage(); await page.goto("https://"+site+"/");
        const opened = browser.waitForEvent("page");
        await attach(page,type);
        const panel = await opened;
        await panel.getByText("Review detected values",{exact:false}).click();
        await panel.getByText("fixture@example.test",{exact:true}).waitFor();
        assert.deepEqual(await page.evaluate(()=>attachments),[]);
        await panel.getByLabel("Owner session").fill(session);
        const downloaded = panel.waitForEvent("download");
        await panel.getByRole("button",{name:"Lock and insert instruction"}).click();
        const download = await downloaded;
        assert.equal(download.suggestedFilename(),"sample.elock");
        const manifest = inspectManifest(await readFile(await download.path()));
        const composer = page.locator("textarea,[contenteditable=true]");
        await page.waitForFunction(()=>/Read document/.test(document.querySelector("textarea,[contenteditable=true]").value || document.querySelector("textarea,[contenteditable=true]").textContent));
        const draft = await composer.evaluate(e=>e.value || e.textContent);
        const password = draft.match(/with password ([A-Z0-9-]+) using/)[1];
        assert.ok(draft.includes(manifest.docId));
        await page.getByText(/ExpireLock · [0-9]+:/).waitFor();
        const read = await docs.action("fixture",manifest.docId,"read",{password});
        assert.equal(read.body.text,"File for <EMAIL_1>");
        await page.evaluate(({site,draft,text})=>{
          const user = document.createElement("div"), assistant = document.createElement("div");
          if(site==="claude.ai"){user.dataset.testid="user-message";assistant.dataset.testid="assistant-message";}
          else {user.dataset.messageAuthorRole="user";assistant.dataset.messageAuthorRole="assistant";}
          user.textContent=draft; assistant.textContent=text; document.body.append(user,assistant);
        },{site,draft,text:read.body.text});
        await panel.getByText(synthetic,{exact:true}).waitFor();
        assert.ok(!(await page.locator("body").innerText()).includes("fixture@example.test"));
        assert.deepEqual(await page.evaluate(()=>attachments),[]);
        await panel.close(); await page.close();
      });
    }
    await t.test("a failed session leaves the file intercepted and can be cancelled",async()=>{
      const page = await browser.newPage(); await page.goto("https://chatgpt.com/");
      const opened = browser.waitForEvent("page"); await attach(page,"input"); const panel = await opened;
      await panel.getByLabel("Owner session").fill("expired");
      await panel.getByRole("button",{name:"Lock and insert instruction"}).click();
      await panel.getByRole("alert").filter({hasText:"Owner session expired"}).waitFor();
      await panel.getByRole("button",{name:"Cancel",exact:true}).click();
      assert.deepEqual(await page.evaluate(()=>attachments),[]);
      assert.equal(await page.locator("textarea").inputValue(),"");
      await page.close();
    });
    await t.test("paste waits for explicit Upload original anyway",async()=>{
      const page = await browser.newPage(); await page.goto("https://claude.ai/");
      const opened = browser.waitForEvent("page"); await attach(page,"paste"); const panel = await opened;
      assert.deepEqual(await page.evaluate(()=>attachments),[]);
      await panel.getByRole("button",{name:"Upload original anyway"}).click();
      await page.waitForFunction(()=>attachments.length===1);
      assert.deepEqual(await page.evaluate(()=>attachments),["sample.pdf"]);
    });
  } finally {
    await browser?.close();
    await new Promise(ok=>server.close(ok)); await stop(); await db.$disconnect();
  }
});
