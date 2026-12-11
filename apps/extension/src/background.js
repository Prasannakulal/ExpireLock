const store = chrome.storage.session;
function show(ticket = "") {
  return chrome.windows.create({ url: chrome.runtime.getURL("panel.html") + (ticket ? "#" + ticket : ""),
    type: "popup", width: 520, height: 740, focused: true });
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.action !== "open" || !sender.tab || sender.frameId !== 0 ||
      !["https://chatgpt.com", "https://claude.ai"].includes(sender.origin)) return;
  (async () => {
    const record = { ticket: message.ticket, tabId: sender.tab.id, documentId: sender.documentId,
      name: message.name, created: Date.now() };
    await store.set({ ["job:" + message.ticket]: record });
    const window = await show(message.ticket);
    await store.set({ ["window:" + window.id]: message.ticket });
  })().then(() => respond({}), () => respond({ error: "Could not open the lock panel." }));
  return true;
});
chrome.action.onClicked.addListener(async tab => {
  const data = await store.get(null);
  const jobs = Object.keys(data).filter(k => k.startsWith("job:")).map(k => data[k])
    .filter(job => job.tabId === tab.id).sort((a,b) => b.created - a.created);
  await show(jobs[0]?.ticket);
});
chrome.windows.onRemoved.addListener(async id => {
  const windowKey = "window:" + id;
  const ticket = (await store.get(windowKey))[windowKey];
  if (!ticket) return;
  await store.remove(windowKey);
  const key = "job:" + ticket;
  const job = (await store.get(key))[key];
  if (!job || job.receipt) return;
  await chrome.tabs.sendMessage(job.tabId, { action:"release", ticket }, {documentId:job.documentId}).catch(() => {});
  await store.remove(key);
});
chrome.tabs.onRemoved.addListener(async tabId => {
  const data = await store.get(null);
  const keys = Object.keys(data).filter(k => k.startsWith("job:") && data[k].tabId === tabId);
  if (keys.length) await store.remove(keys);
});
