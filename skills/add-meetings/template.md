# Meet app: settings and pages

Part of the meet app template (SKILL.md of this skill). Each block is one file of apps/meet/, copied exactly. config.js holds the founder's facts; page.js holds every text a visitor reads (translate it there when the site isn't in English). The server is in template-server.md.

## apps/meet/config.js

```js
// The call room's settings. Change them with the founder, then deployApp.
export default {
  business: "Acme Studio", // shown on the page and in the sign-in email
  title: "Call with Acme Studio", // the company room's name (also the title of its notes)
  hosts: [], // who may host (sign in, let guests in, record): the founder's address, lowercase
  hostName: "" // the name guests see for a host; empty: the host's Google name, else business
};
```

## apps/meet/openpolsia.json

```json
{ "meet": true, "email": true, "auth": true }
```

## apps/meet/page.js

```js
// The pages visitors see. All text is here: translate it to the site's
// language when needed. The call itself is Cloudflare RealtimeKit's UI kit.
export const TEXT = {
  join: "Join",
  joinHost: "Join as host",
  name: "Your name",
  email: "Email (optional, for the follow-up)",
  hostSignIn: "Host? Sign in",
  signedIn: "Signed in as",
  signOut: "Sign out",
  waiting: "Waiting for the host to let you in…",
  rejected: "The host didn't let you in.",
  left: "You left the call.",
  recording: "This call is being recorded and transcribed.",
  stop: "Stop recording",
  stopping: "Stopping the recording…",
  armed: "Recording starts when someone else is in the call.",
  cancel: "Cancel",
  record: "Record",
  recordAsk: "Record and transcribe this call? Everyone in it sees that, and anyone can stop it. It starts once someone else is in the call. The notes cover only what is said from then on.",
  recordNote: "If the host records the call, you see it here and can stop it.",
  stopped: "Recording stopped.",
  nameNeeded: "Please enter your name.",
  emailBad: "Please enter a valid email address, or leave it empty.",
  signInFirst: "Sign in as the host first.",
  hostOnly: "Only the host can start recording.",
  inCallOnly: "Only people in this call can stop the recording.",
  noCall: "This call link doesn't work. Please ask for a new one.",
  closedToday: "No more calls today: the daily limit is reached. Please try again tomorrow.",
  busy: "Calls are busy right now. Please try again in a minute.",
  failed: "The call couldn't start. Please try again in a minute.",
  tooMany: "Too many joins today. Please try again tomorrow.",
  error: "Something went wrong. Please try again."
};

// RealtimeKit's web UI kit and SDK, an exact version (a published version
// never changes; a newer one is taken only by changing it here)
const UI_KIT = "https://cdn.jsdelivr.net/npm/@cloudflare/realtimekit-ui@2.2.0/loader/index.es2017.js";
const SDK = "https://cdn.jsdelivr.net/npm/@cloudflare/realtimekit@2.2.0/dist/browser.js";

export const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `body{font-family:system-ui,sans-serif;margin:0;color:#1d1d1f;line-height:1.5}
main{max-width:420px;margin:48px auto;padding:0 20px}h1{font-size:26px;margin:0 0 16px}.muted{color:#6e6e73}
input{font:inherit;width:100%;box-sizing:border-box;padding:10px;border:1px solid #d2d2d7;border-radius:10px;margin:4px 0 12px}
button{font:inherit;border:1px solid #d2d2d7;background:#fff;border-radius:10px;padding:8px 14px;cursor:pointer;color:inherit}
.primary{background:#1d1d1f;color:#fff;border-color:#1d1d1f;width:100%;padding:12px}.link{border:0;padding:0;background:none;color:#6e6e73;text-decoration:underline}
.err{color:#b00020}#bar{position:fixed;top:0;left:0;right:0;z-index:10;display:flex;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap;padding:8px 12px;background:#f2f2f7;font-size:15px}
#bar.on{background:#c40000;color:#fff;font-weight:600}#bar.on button{background:#fff;color:#c40000;border-color:#fff;font-weight:600}
#call{position:fixed;top:0;left:0;right:0;bottom:0}#call rtk-meeting{display:flex;width:100%;height:100%}`;

const shell = (title, body, status = 200) =>
  new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style><body>${body}</body></html>`, {
    status,
    headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" }
  });

export const message = (title, text, status = 200) => shell(title, `<main><h1>${esc(title)}</h1><p>${esc(text)}</p></main>`, status);

// The room: the join form, then the call (o: { room, title, host, path })
export function roomPage(cfg, o) {
  const data = JSON.stringify({ room: o.room, host: !!o.host, ui: UI_KIT, sdk: SDK, t: TEXT }).replace(/</g, "\\u003c");
  const form = o.host
    ? `<p class="muted">${esc(TEXT.signedIn)} ${esc(o.host.email)}</p><button class="primary" type="submit">${esc(TEXT.joinHost)}</button>`
    : `<label>${esc(TEXT.name)}<input name="name" required maxlength="60" autocomplete="name"></label>
<label>${esc(TEXT.email)}<input name="email" type="email" maxlength="254" autocomplete="email"></label>
<button class="primary" type="submit">${esc(TEXT.join)}</button><p class="muted">${esc(TEXT.recordNote)}</p>`;
  const account = o.host
    ? `<form method="post" action="/auth/logout?next=${esc(encodeURIComponent(o.path))}"><button class="link" type="submit">${esc(TEXT.signOut)}</button></form>`
    : `<p><a class="muted" href="/auth/login?next=${esc(encodeURIComponent(o.path))}">${esc(TEXT.hostSignIn)}</a></p>`;
  return shell(o.title, `<div id="bar" hidden><span id="bartext"></span><button id="barbtn" type="button" hidden></button></div>
<main id="start"><p class="muted">${esc(cfg.business)}</p><h1>${esc(o.title)}</h1>
<noscript><p class="err">Turn on JavaScript to join the call.</p></noscript>
<form id="join">${form}</form><p class="err" id="err" role="alert"></p>${account}</main>
<div id="call" hidden><rtk-meeting id="meeting" mode="fill" show-setup-screen="true"></rtk-meeting></div>
<script type="application/json" id="data">${data}</script>
<script type="module">
const D = JSON.parse(document.getElementById("data").textContent);
const T = D.t;
const $ = (id) => document.getElementById(id);
let S = null; // this visit's place in the call: { meetingId, ticket, host }
let M = null; // the call (RealtimeKit's meeting)
let rec = "IDLE", joined = false, waiting = false, synced = false, busy = "", note = "";
let armed = false; // the host asked to record: it starts when someone else is in the call
let was = false; // the last stop found a recording to stop
let news = 0; // how often the call said something about recording
let ended = false; // stopped from this page, the call's own word for it is on its way
const recording = () => !ended && (rec === "RECORDING" || rec === "PAUSED" || rec === "STARTING");
const others = () => (M ? M.participants.joined.toArray() : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The bar: red for everyone while the call records, with the button that stops it
function bar() {
  const on = recording();
  let text = "", button = "";
  if (busy === "stop") text = T.stopping;
  else if (on && waiting) text = T.waiting + " " + T.recording; // only people in the call can stop it
  else if (on) (text = "\\u25CF " + T.recording + (note ? " " + note : "")), (button = T.stop);
  else if (waiting) text = T.waiting;
  else if (joined && armed) (text = T.armed), (button = T.cancel);
  else if (joined && S && S.host) (text = note), (button = "\\u25CF " + T.record);
  else if (joined) text = note;
  $("bar").className = on ? "on" : "";
  $("bar").hidden = !text && !button;
  $("bartext").textContent = text;
  $("barbtn").textContent = button;
  $("barbtn").hidden = !button;
  $("call").style.top = ($("bar").hidden ? 0 : $("bar").offsetHeight) + "px";
}

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || T.error), { login: j.login, status: r.status });
  return j;
}

async function setRecording(action, extra) {
  const s = S;
  busy = action;
  note = "";
  bar();
  let ok = false;
  try {
    const body = { meetingId: s.meetingId, ticket: s.ticket, action, people: others().map((p) => p.customParticipantId), ...extra };
    let j;
    for (let i = 0; !j; i++) {
      try {
        j = await post("/api/record", body);
      } catch (e) {
        // The server hears a few seconds late that someone came in: who just
        // joined can stop the recording too
        if (action !== "stop" || e.status !== 403 || i >= 10 || S !== s) throw e;
        await sleep(1000);
      }
    }
    synced = j.recording;
    if (!j.recording) {
      // (none was running: no word of its end will come)
      if (j.was) ended = rec !== "IDLE";
      else (rec = "IDLE"), (ended = false);
      note = j.was ? T.stopped : "";
    }
    was = !!j.was;
    ok = true;
  } catch (e) {
    note = e.message;
  } finally {
    busy = "";
    bar();
  }
  return ok && S === s;
}

$("barbtn").onclick = async () => {
  if (recording()) {
    armed = false;
    if (await setRecording("stop")) company();
  } else if (armed) {
    armed = false;
    bar();
  } else if (S && S.host && confirm(T.recordAsk)) {
    armed = true;
    company();
  }
};

// Nobody is recorded alone in the call. With someone else in it, what the host
// asked for starts; with nobody else, a recording stops (after a few seconds:
// the list isn't complete right after joining) and, on the host's page, starts
// again when someone is back.
let aloneTimer = 0;
function company() {
  clearTimeout(aloneTimer);
  bar();
  if (!S || !joined || busy) return;
  if (others().length) {
    if (armed && rec === "IDLE") {
      armed = false;
      return setRecording("start").then((ok) => ok && company());
    }
    // Started from the call's own controls: transcription goes on with it
    // (sync: only when the server knows it too, it never starts one)
    if (S.host && recording() && !synced) setRecording("start", { sync: true }).then((ok) => ok && company());
    return;
  }
  if (!recording()) return;
  const s = S;
  aloneTimer = setTimeout(async () => {
    if (S !== s || !recording() || others().length) return company();
    if ((await setRecording("stop", { alone: true })) && s.host && was) armed = true;
    if (S === s) company();
  }, 4000);
}

// Who comes in can be told of a recording that ended before (RealtimeKit keeps
// its state): the server knows. Red until it said twice that there is none.
async function check() {
  const s = S;
  const n = ++news;
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(5000);
    const here = () => S === s && news === n && recording() && !busy;
    if (!here()) return;
    const j = await post("/api/record", { meetingId: s.meetingId, ticket: s.ticket, action: "status" }).catch(() => null);
    if (!here() || !j || j.recording) return;
  }
  rec = "IDLE";
  company();
}

function load() {
  const sdk = window.RealtimeKitClient ? null : new Promise((ok, no) => {
    const s = document.createElement("script");
    s.src = D.sdk;
    s.onload = ok;
    s.onerror = () => no(new Error(T.failed));
    document.head.appendChild(s);
  });
  return Promise.all([import(D.ui).then((m) => m.defineCustomElements()), sdk]);
}

function watch(m) {
  m.self.on("waitlisted", () => ((waiting = true), bar(), check()));
  m.self.on("roomJoined", () => {
    waiting = false;
    joined = true;
    rec = m.recording.recordingState;
    bar();
    company();
    check();
  });
  m.participants.joined.on("participantJoined", company);
  m.participants.joined.on("participantLeft", company);
  m.self.on("roomLeft", (e) => {
    const state = e && e.state;
    if (state === "disconnected") return;
    waiting = joined = false;
    rec = "IDLE";
    armed = ended = synced = false;
    S = M = null;
    clearTimeout(aloneTimer);
    bar();
    $("call").hidden = true;
    $("start").hidden = false;
    $("err").textContent = state === "rejected" ? T.rejected : T.left;
    for (const b of $("join").querySelectorAll("button")) b.disabled = false;
  });
  m.recording.on("recordingUpdate", (state) => {
    if (state !== rec) note = "";
    rec = state;
    ended = false;
    news++;
    if (waiting) check();
    // The host's page keeps transcription in step with recording, also when
    // it was started or stopped from the call's own controls (company)
    if (S && S.host && !busy && state === "IDLE" && synced) setRecording("stop").then((ok) => ok && company());
    else company();
  });
}

$("join").onsubmit = async (e) => {
  e.preventDefault();
  $("err").textContent = "";
  const button = $("join").querySelector("button");
  button.disabled = true;
  try {
    const f = Object.fromEntries(new FormData($("join")));
    S = await post("/api/join", { room: D.room, as: D.host ? "host" : "guest", name: f.name || "", email: f.email || "" });
    await load();
    const meeting = await window.RealtimeKitClient.init({ authToken: S.token, defaults: { audio: true, video: true } });
    M = meeting;
    watch(meeting);
    $("start").hidden = true;
    $("call").hidden = false;
    $("meeting").meeting = meeting;
    bar();
  } catch (x) {
    S = M = null;
    if (x.login) return (location.href = x.login);
    $("err").textContent = x.message || T.error;
    button.disabled = false;
  }
};
addEventListener("resize", bar);
</script>`);
}
```
