import chatgpt from "./sites/chatgpt.js";
import claude from "./sites/claude.js";

const site = location.hostname === "chatgpt.com" ? chatgpt : claude;
const pending = new Map();
const replay = new WeakSet();
const clearedInputs = new WeakSet();
const pdf = file => file.type.toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name);
const transfer = files => {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  return data;
};

function intercept(event) {
  if (replay.has(event)) return;
  const input = event.target instanceof HTMLInputElement && event.target.type === "file" ? event.target : null;
  const source = input?.files ?? event.dataTransfer?.files ?? event.clipboardData?.files;
  if (!source) return;
  const files = Array.from(source);
  if (!files.some(pdf)) {
    if (input && clearedInputs.delete(input) && !files.length && event.type === "change") {
      event.stopImmediatePropagation();
    }
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  if (input) { input.value = ""; clearedInputs.add(input); }
  const ticket = crypto.randomUUID();
  pending.set(ticket, { files, input, target: event.target, type: event.type });
  chrome.runtime.sendMessage({ action: "open", ticket, name: files.find(pdf).name, count: files.length })
    .catch(() => pending.delete(ticket));
}
for (const type of ["input", "change", "drop", "paste"]) window.addEventListener(type, intercept, true);
window.addEventListener("dragover", event => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
}, true);

function dispatch(target, event) {
  replay.add(event);
  target.dispatchEvent(event);
}

function attachOriginal(item) {
  const data = transfer(item.files);
  if (item.input) {
    const input = item.input.isConnected ? item.input : document.querySelector('input[type="file"]');
    if (!input) throw Error("Reopen the file chooser to attach the original.");
    input.files = data.files;
    clearedInputs.delete(input);
    for (const type of ["input", "change"]) dispatch(input, new Event(type, {bubbles:true, composed:true}));
  } else {
    const options = { bubbles:true, cancelable:true, composed:true };
    const event = item.type === "paste" ? new ClipboardEvent("paste", { ...options, clipboardData:data })
      : new DragEvent("drop", { ...options, dataTransfer:data });
    dispatch(item.target?.isConnected ? item.target : document.querySelector(site.composer) ?? document.body, event);
  }
}

let badge, clock;
function showCountdown(expiresAt) {
  if (!badge?.isConnected) {
    badge = document.createElement("div");
    badge.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;pointer-events:none;padding:6px 12px;border-radius:20px;background:#075b4d;color:white;font:600 13px system-ui";
    document.documentElement.append(badge);
  }
  clearInterval(clock);
  const update = () => {
    const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
    badge.textContent = seconds ? "ExpireLock · " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2,"0") : "ExpireLock · Locked";
    if (!seconds) clearInterval(clock);
  };
  clock = setInterval(update,1000);
  update();
}

function insertInstruction(instruction) {
  const editor = document.querySelector(site.composer);
  if (!editor) throw Error("Chat composer unavailable. Copy the instruction from ExpireLock.");
  editor.focus();
  if (editor instanceof HTMLTextAreaElement) {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    set.call(editor, editor.value + (editor.value ? "\n" : "") + instruction);
    editor.dispatchEvent(new Event("input", {bubbles:true}));
  } else {
    const selection = getSelection();
    selection.selectAllChildren(editor);
    selection.collapseToEnd();
    if (!document.execCommand("insertText", false, (editor.textContent.trim() ? "\n" : "") + instruction)) {
      throw Error("Copy the instruction into the chat.");
    }
  }
}

function replyFor(id) {
  const turns = document.querySelectorAll(site.user + "," + site.assistant);
  let current = false, reply = "";
  for (const turn of turns) {
    if (turn.matches(site.user)) {
      // A new document instruction changes which mapping subsequent replies belong to.
      const ids = turn.textContent.match(/\bRead document (el_[\w-]+) with password /g);
      if (ids?.length) current = ids.at(-1) === "Read document " + id + " with password ";
    } else if (current) reply = turn.innerText;
  }
  return reply;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  (async () => {
    const item = pending.get(message.ticket);
    if (message.action === "release") { pending.delete(message.ticket); return {}; }
    if (message.action === "insert") { showCountdown(message.expiresAt); insertInstruction(message.instruction); return {}; }
    if (message.action === "reply") return { text: replyFor(message.docId) };
    if (!item) throw Error("The attachment is no longer available. Select the PDF again.");
    if (message.action === "original") { attachOriginal(item); pending.delete(message.ticket); return {}; }
    if (message.action === "file") {
      if (item.files.length !== 1) throw Error("Select one PDF at a time to lock it, or upload the original selection.");
      const file = item.files[0];
      if (file.size > 12 * 1024 * 1024) throw Error("This PDF exceeds the key server upload limit.");
      const encoded = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = () => reject(Error("Could not read the PDF."));
        reader.readAsDataURL(file);
      });
      return { encoded };
    }
    throw Error("Unknown attachment action.");
  })().then(respond, error => respond({ error: error.message }));
  return true;
});
