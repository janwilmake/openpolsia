// How fast a page is in a real browser: your own Chrome, headless.
//
//   node scripts/pageload.mjs <url> [loads]
//
// The first load with an empty cache, then again with it. Per load: first
// byte, first and largest paint, requests and KB; of the first (ALL=1: of
// each) every request, with where its time went (Server-Timing of a preview).
// CHROME: where Chrome is, when not where macOS has it.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [url, n = "1"] = process.argv.slice(2);
if (!url) { console.error("node scripts/pageload.mjs <url> [loads]"); process.exit(1); }
const home = mkdtempSync(join(tmpdir(), "pageload-"));
const port = 9300 + Math.floor(Math.random() * 500);
const p = spawn(process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--use-mock-keychain", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${home}`, "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let t; for (let i = 0; i < 50 && !t; i++) { await sleep(200); t = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((x) => x.type === "page")).catch(() => null); }
if (!t) { p.kill(); throw new Error("Chrome did not start"); }
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
let id = 0; const wait = new Map(); let on = () => {};
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) wait.get(d.id)?.(d.result); else on(d); };
const cmd = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
await cmd("Network.enable"); await cmd("Page.enable"); await cmd("Runtime.enable");
await cmd("Page.addScriptToEvaluateOnNewDocument", { source: "new PerformanceObserver(l=>{for(const e of l.getEntries())window.__lcp=Math.round(e.startTime)}).observe({type:'largest-contentful-paint',buffered:true})" });
for (let k = 0; k < Number(n); k++) {
  const req = new Map(); let t0 = 0;
  on = (d) => {
    const q = d.params;
    if (d.method === "Network.requestWillBeSent") { t0 ||= q.timestamp; if (q.redirectResponse) return; req.set(q.requestId, { url: q.request.url, m: q.request.method, at: q.timestamp, type: q.type }); }
    const r = q && req.get(q.requestId); if (!r) return;
    if (d.method === "Network.responseReceived") { r.status = q.response.status; r.first = q.timestamp; r.cache = q.response.fromDiskCache || q.response.headers["cf-cache-status"] || ""; r.st = q.response.headers["server-timing"]; }
    if (d.method === "Network.loadingFinished") { r.end = q.timestamp; r.kb = Math.round(q.encodedDataLength / 1024); }
  };
  await cmd("Page.navigate", { url }); await sleep(9000);
  const v = (await cmd("Runtime.evaluate", { returnByValue: true, expression: "(()=>{const n=performance.getEntriesByType('navigation')[0],p=performance.getEntriesByName('first-contentful-paint')[0];return {title:document.title,ttfb:Math.round(n.responseStart),html:Math.round(n.responseEnd),fcp:p&&Math.round(p.startTime),lcp:window.__lcp,dcl:Math.round(n.domContentLoadedEventEnd),load:Math.round(n.loadEventEnd)}})()" })).result.value;
  const all = [...req.values()]; console.log(`\n#${k + 1}`, JSON.stringify(v), `${all.length} requests, ${all.reduce((a, r) => a + (r.kb || 0), 0)} KB`);
  if (k === 0 || process.env.ALL) for (const r of all.slice(0, 60)) console.log(`${String(Math.round((r.at - t0) * 1000)).padStart(5)} +${String(r.first ? Math.round((r.first - r.at) * 1000) : -1).padStart(5)}ms ${String(r.kb ?? "?").padStart(5)}KB ${r.status ?? "-"} ${String(r.cache).padEnd(7)} ${r.type} ${r.url.replace(new URL(url).origin, "").slice(0, 90)}${r.st ? " | " + r.st.slice(0, 200) : ""}`);
}
ws.close(); p.once("exit", () => rmSync(home, { recursive: true, force: true, maxRetries: 5 })); p.kill();
