// node prototypes/facet-check/ws-abort.mjs <base url>: what happens to a
// WebSocket accepted with the Hibernation API in a facet when the parent
// aborts the facet (facets.abort). Prints the events the client saw.
const base = process.argv[2];
if (!base) throw new Error("usage: node ws-abort.mjs https://openpolsia-proto-facets.<sub>.workers.dev");
const name = "wa-" + Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
const s = new WebSocket(base.replace(/^http/, "ws") + `/c/App/${name}/ws-hib`);
s.addEventListener("message", (e) => events.push({ t: "message", data: String(e.data) }));
s.addEventListener("close", (e) => events.push({ t: "close", code: e.code, reason: e.reason }));
s.addEventListener("error", (e) => events.push({ t: "error", message: String(e?.message || e?.type) }));
await new Promise((r) => s.addEventListener("open", r));
s.send("before");
await sleep(1500);
const aborted = await (await fetch(`${base}/c/App/${name}/abort`)).json();
events.push({ t: "abort", aborted });
await sleep(1500);
try {
  s.send("after-abort");
} catch (e) {
  events.push({ t: "send-failed", message: String(e) });
}
await sleep(3000);
const sockets = await (await fetch(`${base}/c/App/${name}/sockets`)).json();
console.log(JSON.stringify({ readyState: s.readyState, events, socketsAfter: sockets }, null, 1));
try { s.close(); } catch {}
