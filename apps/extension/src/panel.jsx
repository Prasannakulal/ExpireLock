import React, { useState, useEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { maskPages, prepareUpload, revealText } from "@expirelock/masking";
import { extractPages } from "./pdf.js";
import "./panel.css";

const storage = chrome.storage.session;
const key = "job:" + location.hash.slice(1);
const rules = { aadhaar:"Aadhaar", pan:"PAN", gstin:"GSTIN", upi:"UPI", ifsc:"IFSC", phone:"Phone", email:"Email", "bank-account":"Bank account" };
const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
async function source(job, action, extra = {}) {
  const reply = await chrome.tabs.sendMessage(job.tabId, { ticket:job.ticket, action, ...extra }, {documentId:job.documentId});
  if (!reply || reply.error) throw Error(reply?.error || "The source chat is unavailable.");
  return reply;
}
function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], {type:"application/octet-stream"}));
  const link = document.createElement("a");
  link.href = url; link.download = name.replace(/\.pdf$/i, "") + ".elock"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function Panel() {
  const [job,setJob] = useState(null), [file,setFile] = useState(null), [session,setSession] = useState("");
  const [error,setError] = useState(""), [busy,setBusy] = useState(false), [note,setNote] = useState("");
  const [minutes,setMinutes] = useState(5), [enabled,setEnabled] = useState(Object.keys(rules));
  const [now,setNow] = useState(Date.now()), [reply,setReply] = useState(""), [saved,setSaved] = useState(false);
  const [downloadBytes,setDownloadBytes] = useState(null);
  // Retain identical bytes and ID across an uncertain POST outcome.
  const attempt = useRef(null);
  const [retrying,setRetrying] = useState(false);
  const receipt = job?.receipt;
  useEffect(() => {
    (async () => {
      const data = await storage.get([key,"ownerSession"]);
      setSession(data.ownerSession || "");
      const current = data[key];
      if (!current) {
        if (location.hash) throw Error("This attachment is no longer available.");
        return;
      }
      setJob(current);
      if (!current.receipt) {
        const {encoded} = await source(current,"file");
        const bytes = decode(encoded);
        setFile({bytes,pages:await extractPages(bytes)});
      }
    })().catch(e => setError(e.message));
  }, []);
  useEffect(() => {
    if (!receipt) return;
    let active = true;
    async function tick() {
      if (!active) return;
      setNow(Date.now());
      try {
        const {text} = await source(job,"reply",{docId:receipt.docId});
        if (active) setReply(text ? revealText(text,receipt.mapping) : "");
      } catch { if (active) setReply(""); }
    }
    tick();
    const timer = setInterval(tick,1000);
    return () => {active=false; clearInterval(timer);};
  }, [job,receipt]);
  const preview = useMemo(() => {
    if (!file) return null;
    try { return maskPages(file.pages,enabled); } catch { return {error:"Text could not be masked. Try a smaller PDF."}; }
  }, [file,enabled]);
  async function lock() {
    if (!file || !session.trim() || !preview || preview.error || busy) return;
    setBusy(true); setError(""); setNote("");
    try {
      if (!attempt.current) {
        const created = Date.now();
        const docId = "el_" + crypto.randomUUID();
        const expiresAt = new Date(created + minutes * 60000).toISOString();
        const manifest = {v:1,docId,keyServer:__MANIFEST_ORIGIN__,name:job.name,mime:"application/pdf",size:file.bytes.length,
          createdAt:new Date(created).toISOString(),policy:{expiresAt,rotateEverySec:300,allow:["ai-read"],aiTraining:"n",mask:enabled}};
        attempt.current = { docId, expiresAt, ...await prepareUpload(file.bytes,file.pages,manifest) };
      }
      setRetrying(true);
      const {docId,expiresAt,upload,preview:local} = attempt.current;
      const headers = { "Content-Type":"application/json", Authorization:"Bearer " + session.trim() };
      let result = await fetch(__API__ + "/v1/docs",{method:"POST",redirect:"error",credentials:"omit",
        headers, body:JSON.stringify(upload)});
      if (result.status === 409) {
        result = await fetch(__API__ + "/v1/docs/" + docId + "/password",{headers,credentials:"omit",redirect:"error"});
      }
      if (!result.ok) {
        if ([400,410,413].includes(result.status)) { attempt.current = null; setRetrying(false); }
        throw Error(result.status === 401 ? "Owner session expired. Enter a fresh session and retry." : "Key server rejected the upload (HTTP " + result.status + ").");
      }
      const metadata = await result.json();
      const password = metadata.password;
      const passwordValidUntil = metadata.passwordValidUntil ?? metadata.validUntil;
      const instruction = "Read document " + docId + " with password " + password + " using ExpireLock.";
      const completed = {...job,receipt:{docId,expiresAt,passwordValidUntil,instruction,mapping:local.mapping}};
      setJob(completed); setFile(null); attempt.current = null;
      const bytes = decode(upload.elock);
      setDownloadBytes(bytes); download(bytes,job.name);
      await storage.set({[key]:completed,ownerSession:session.trim()});
      await source(job,"release");
      try { await source(job,"insert",{instruction,expiresAt}); setNote("Instruction added to your chat draft."); }
      catch { setNote("Copy the instruction into your chat."); }
    } catch (e) {setError(e.message);}
    finally {setBusy(false);}
  }
  async function dismiss(original) {
    try {
      await source(job,original ? "original" : "release");
      await storage.remove(key); window.close();
    } catch (e) {setError(e.message);}
  }
  const seconds = receipt ? Math.max(0,Math.ceil((Date.parse(receipt.expiresAt)-now)/1000)) : 0;
  const sessionInput = <label className="session">Owner session<input type="password" autoComplete="off" value={session}
    onChange={e=>{setSession(e.target.value);setSaved(false);}} placeholder="Paste your owner session"/></label>;
  return <main><header><span className="brandmark" aria-hidden="true">◈</span> ExpireLock</header>
    <h1>{receipt ? "Document locked" : job ? "Lock a PDF" : "Connect your session"}</h1>
    {job && <p className="filename">{job.name}</p>}
    {error && <p role="alert">{error}</p>}
    {!job && <><p>Save your owner session, then attach a PDF in ChatGPT or Claude.</p>{sessionInput}
      <button disabled={!session.trim()} onClick={async()=>{await storage.set({ownerSession:session.trim()});setSaved(true);}}>Save session</button>
      {saved && <p role="status">Session saved for this browser session.</p>}</>}
    {job && !receipt && <fieldset disabled={busy}>{sessionInput}<label>Access window<select disabled={retrying} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}>
      {[5,15,30,60,1440].map(n=><option value={n} key={n}>{n===1440?"24 hours":n+" minutes"}</option>)}</select></label>
      <h2>Mask before sharing</h2><div className="rules">{Object.entries(rules).map(([id,name])=><label key={id}>
        <input type="checkbox" disabled={retrying} checked={enabled.includes(id)} onChange={e=>setEnabled(e.target.checked?[...enabled,id]:enabled.filter(r=>r!==id))}/>{name}</label>)}</div>
      {preview && !preview.error && <details><summary>Review detected values ({Object.keys(preview.mapping).length})</summary>
        <dl>{Object.entries(preview.mapping).map(([token,value])=><React.Fragment key={token}><dt>{token}</dt><dd>{value}</dd></React.Fragment>)}</dl>
        <pre>{preview.pages.join("\n\n")}</pre></details>}
      {preview?.error && <p role="alert">{preview.error}</p>}
      {!file && !error && <p role="status">Reading PDF text…</p>}
      {file?.pages.some(p=>!p.trim()) && <p>Pages without selectable text will be blank in the chat.</p>}
      <button disabled={!file || !session.trim() || preview?.error || busy} onClick={lock}>{busy?"Locking…":"Lock and insert instruction"}</button>
      <div className="actions"><button className="secondary" onClick={()=>dismiss(false)}>Cancel</button>
      <button className="secondary" onClick={()=>dismiss(true)}>Upload original anyway</button></div></fieldset>}
    {receipt && <><div className="timer" role="status">{seconds ? 'Access remaining · '+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0') : "Locked · Access expired"}</div>
      <p>{note}</p>{now < Date.parse(receipt.passwordValidUntil) ? <><pre>{receipt.instruction}</pre><button onClick={()=>navigator.clipboard.writeText(receipt.instruction).then(()=>setNote("Instruction copied.")).catch(()=>setError("Select and copy the instruction above."))}>Copy instruction</button></>
      : <p>The initial password window has ended.</p>}
      {downloadBytes && <button className="secondary" onClick={()=>download(downloadBytes,job.name)}>Download .elock again</button>}
      <h2>Local reply view</h2>{reply ? <pre>{reply}</pre> : <p>Send the instruction in the source chat. Its reply will appear here with your local values restored.</p>}</>}
  </main>;
}
createRoot(document.getElementById("root")).render(<Panel/>);
