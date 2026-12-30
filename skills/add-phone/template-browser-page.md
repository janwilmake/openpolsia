# Phone app: browser-page.js

Part of calls in the browser (template-browser.md of this skill): one more file of apps/phone/, copied exactly.

## apps/phone/browser-page.js

```js
// The page /call (browser.js): Twilio's Voice SDK, one fixed version, checked
// by its hash. The browser gets a token that ends in 15 minutes, no key.
import CONFIG from "./config.js";
import { x } from "./log.js";

const SDK = '<script defer crossorigin="anonymous" src="https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@2.19.2/dist/twilio.min.js" integrity="sha384-thJvJ82wD+DqPAmv2BEiCAf7BGrG2q+uaBP+MkzHGg0iTGaeR4SrAgEB+Z7xxds9"></script>';
const TWILIO = "https://media.twiliocdn.com https://sdk.twilio.com";

export function callPage(app, user, set, log) {
  const nonce = crypto.randomUUID();
  const words = String(CONFIG.recordNotice ?? "This call may be recorded.").trim();
  const recording = !CONFIG.record ? "" : "Calls are recorded and written out. " + (words ? "The other side hears: “" + words + "”" : "The other side is not told: tell them yourself where that is needed.");
  const keys = [..."123456789*0#"].map((k) => '<button type="button" class="key" data-key="' + k + '">' + k + "</button>").join("");
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Call · ' + x(CONFIG.company) + "</title><style>" + CSS + "</style>" +
    "<header><h1>" + x(CONFIG.company) + "</h1><p>" + x(CONFIG.number) + " · " + x(user.email) + '</p><nav>' + (log ? '<a href="' + log + '">Call log</a>' : "") + '<form method="post" action="/auth/logout"><button class="link">Sign out</button></form></nav></header>' +
    '<main><section><p id="state" role="status">Calls are off on this page.</p><button id="on" class="go">Turn on calls</button>' +
    '<div id="ring" hidden><p>Incoming call</p><b id="who"></b><p id="known"></p><button id="answer" class="go">Answer</button><button id="ignore">Ignore</button></div>' +
    '<form id="dial"><input id="to" type="tel" autocomplete="off" aria-label="Number to call" placeholder="+14155550123"><div class="keys">' + keys + '</div><button id="call" class="go" disabled>Call</button></form>' +
    '<div id="live" hidden><button id="mute" aria-pressed="false">Mute</button><button id="hang" class="stop">Hang up</button></div>' +
    '<p class="small">' + x(recording) + ' No emergency calls (112, 911) from here.</p></section><section><h2>Recent</h2><ul id="recent"></ul></section></main>' +
    SDK + '<script nonce="' + nonce + '">const RING = ' + JSON.stringify(set.ring !== "off") + ";(" + client + ")()</script></html>";
  const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "' https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@2.19.2/; connect-src 'self' https://eventgw.twilio.com https://eventgw.ie1.twilio.com wss://voice-js.roaming.twilio.com " + TWILIO + "; media-src mediastream: blob: " + TWILIO + "; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": csp } });
}

const CSS = ":root{color-scheme:light dark;--line:light-dark(#ddd,#444);--soft:light-dark(#f4f4f5,#26262a);--dim:light-dark(#666,#aaa)}*{box-sizing:border-box}[hidden]{display:none!important}body{font:16px/1.5 system-ui,sans-serif;max-width:820px;margin:0 auto;padding:20px 16px 40px}header{display:flex;flex-wrap:wrap;gap:0 16px;align-items:baseline}h1{font-size:20px;margin:0}h2{font-size:16px;margin:0 0 8px}header p{margin:0;color:var(--dim);overflow-wrap:anywhere}nav{display:flex;gap:16px;margin-left:auto}form{margin:0}main{display:grid;grid-template-columns:320px 1fr;gap:40px;margin-top:24px}button{font:inherit;min-height:44px;padding:8px 16px;border:1px solid var(--line);border-radius:10px;background:var(--soft);color:inherit;cursor:pointer}button:disabled{opacity:.45;cursor:default}.link{all:unset;cursor:pointer;color:LinkText;text-decoration:underline}.link:focus-visible{outline:2px solid}.go{background:#15803d;border-color:#15803d;color:#fff;width:100%}.stop{background:#b91c1c;border-color:#b91c1c;color:#fff}#state{margin:0 0 12px;min-height:24px}#to{font-size:22px;width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:inherit}.keys{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0}.key{font-size:20px;min-height:52px}#on,#ring{margin-bottom:16px}#ring{border:2px solid #15803d;border-radius:12px;padding:16px;display:grid;gap:8px}#ring p{margin:0;color:var(--dim)}#who{font-size:22px}#live{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}[aria-pressed=true]{outline:2px solid #b45309}.small{font-size:14px;color:var(--dim)}ul{list-style:none;margin:0;padding:0}li{border-top:1px solid var(--line);padding:8px 0;display:flex;gap:12px;align-items:center}li div{flex:1;min-width:0}li small{display:block;color:var(--dim)}@media(max-width:700px){main{grid-template-columns:1fr;gap:28px}nav{margin-left:0}}";

// Runs in the browser (sent as text: it uses nothing from above but RING)
function client() {
  const $ = (id) => document.getElementById(id);
  const title = document.title;
  const NO_MIC = "This page may not use the microphone. Allow it in your browser's settings for this site, then press Turn on calls.";
  let device, call, ringing, expires = 0, clock, log = [], wait = 0, failed = 0;
  const state = (text) => ($("state").textContent = text);
  const ready = () => state(RING ? "Ready. Keep this page open: incoming calls ring here." : "Ready to call.");
  const why = (e) => (e && (e.name === "NotAllowedError" || [31401, 31208].includes(e.code)) ? NO_MIC : e && (e.name === "NotFoundError" || e.code === 31402) ? "No microphone found." : "");

  async function token() {
    const res = await fetch("/call/token", { method: "POST" });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error || "Calling isn't available just now."), { stop: [401, 403, 409].includes(res.status) });
    expires = out.expires;
    return out.token;
  }
  // A new token in time; without an answer again after 30 seconds, then 1 and 2 minutes, but not when it is a no
  async function renew() {
    clearTimeout(wait);
    try {
      device.updateToken(await token());
      failed = 0;
      if (RING && device.state === "unregistered") await device.register();
      if (!call && !ringing) ready();
    } catch (e) {
      if (!call) state(e.message);
      if (e.stop) off();
      else wait = setTimeout(renew, Math.min(30000 * 2 ** failed++, 120000));
    }
  }
  function off() {
    if (call) return void (off.later = true);
    off.later = false;
    if (device) device.destroy();
    device = null;
    $("call").disabled = true;
    $("on").hidden = false;
  }

  async function recent() {
    const res = await fetch("/call/recent").catch(() => null);
    if (!res || !res.ok) return;
    log = (await res.json()).calls;
    $("recent").replaceChildren(...(log.length ? log : [{ none: true }]).map((r) => {
      const li = document.createElement("li"), div = document.createElement("div"), small = document.createElement("small");
      if (r.none) return li.append("No calls yet."), li;
      small.textContent = (r.kind === "outbound" ? "you called" : r.kind === "voicemail" ? "voicemail" : "they called") + " · " + r.status + " · " + r.when;
      div.append(r.number || "unknown number", small);
      li.append(div);
      if (/^\+\d+$/.test(r.number)) {
        const b = document.createElement("button");
        b.textContent = "Call";
        b.setAttribute("aria-label", "Call " + r.number);
        b.onclick = () => (($("to").value = r.number), dial());
        li.append(b);
      }
      return li;
    }));
  }

  function live(c, who) {
    call = c;
    const digits = $("to").value;
    $("live").hidden = false;
    $("call").hidden = true;
    $("mute").setAttribute("aria-pressed", "false");
    $("mute").textContent = "Mute";
    let done = false;
    const start = () => {
      const from = Date.now();
      clearInterval(clock);
      clock = setInterval(tick, 1000);
      function tick() {
        const s = Math.floor((Date.now() - from) / 1000);
        state("In a call with " + who + " · " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"));
      }
      $("to").value = "";
      tick();
    };
    const end = async (e) => {
      if (done) return;
      done = true;
      clearInterval(clock);
      call = null;
      $("live").hidden = true;
      $("call").hidden = false;
      if (!$("to").value) $("to").value = e ? digits : "";
      state(why(e) || (e ? "The call stopped: " + e.message : "The call ended."));
      if (off.later) off();
      const sid = c.parameters && c.parameters.CallSid;
      await new Promise((r) => setTimeout(r, 1500));
      await recent();
      const mine = log.find((r) => r.sid === sid && r.kind === "outbound");
      const said = mine && { busy: "They are in another call.", "no-answer": "They didn't pick up.", failed: "The call didn't go through. Check the number; calls to some countries are off." }[mine.status];
      if (said && !call && !ringing) state(said);
    };
    c.on("accept", start);
    c.on("ringing", () => state("Ringing " + who + "…"));
    c.on("reconnecting", () => state("The connection is weak. Trying again…"));
    c.on("reconnected", () => state("Connected again."));
    c.on("disconnect", () => end());
    c.on("cancel", () => end());
    c.on("reject", () => end());
    c.on("error", (e) => (c.status() === "open" ? state("Problem with the call: " + e.message) : end(e)));
    if (c.status() === "open") start();
  }

  async function dial() {
    if (!device || call || ringing || dial.busy) return;
    const to = $("to").value.replace(/[\s().-]/g, "").replace(/^00/, "+");
    if (!/^\+[1-9]\d{6,14}$/.test(to)) return state("Give the number with its country code, like +14155550123.");
    dial.busy = true;
    state("Calling " + to + "…");
    try {
      live(await device.connect({ params: { To: to } }), to);
    } catch (e) {
      state(why(e) || "The call didn't start: " + e.message);
    }
    dial.busy = false;
  }

  function incoming(c) {
    if (call || ringing || dial.busy) return c.ignore();
    const from = c.parameters.From || "";
    const who = /^\+\d+$/.test(from) ? from : "unknown number";
    ringing = c;
    $("who").textContent = who;
    const last = log.find((r) => r.number === from);
    $("known").textContent = last ? "Last contact: " + last.when : "Not in the recent calls";
    $("ring").hidden = false;
    document.title = "☎ " + who;
    state("");
    const over = (text) => {
      if (ringing !== c) return;
      ringing = null;
      $("ring").hidden = true;
      document.title = title;
      if (text) state(text);
    };
    $("answer").onclick = () => {
      over();
      state("Connecting…");
      live(c, who);
      c.accept();
    };
    // Silent here only: the founder's mobile goes on ringing
    $("ignore").onclick = () => (c.ignore(), over("Ignored here."));
    c.on("cancel", () => (over("They hung up, or someone else picked up."), setTimeout(recent, 1500)));
  }

  $("on").onclick = async () => {
    $("on").disabled = true;
    state("One moment…");
    try {
      if (!window.Twilio) throw new Error("The calling software didn't load. Reload the page.");
      if (!navigator.mediaDevices) throw new Error("This browser can't make calls. Use a recent Chrome, Safari, Edge or Firefox.");
      (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());
      device = new Twilio.Device(await token(), { codecPreferences: ["opus", "pcmu"], closeProtection: true, tokenRefreshMs: 60000 });
      device.on("tokenWillExpire", renew);
      device.on("incoming", incoming);
      device.on("error", (e) => {
        if (e.code === 20104) return void renew();
        if (!call) state(why(e) || "Not connected: " + e.message);
      });
      if (RING) await device.register();
      $("on").hidden = true;
      $("call").disabled = false;
      ready();
    } catch (e) {
      if (device) device.destroy();
      device = null;
      state(why(e) || e.message);
    }
    $("on").disabled = false;
  };
  $("dial").onsubmit = (e) => (e.preventDefault(), dial());
  document.querySelectorAll(".key").forEach((b) => (b.onclick = () => {
    if (call && call.status() === "open") call.sendDigits(b.dataset.key);
    $("to").value += b.dataset.key;
  }));
  $("hang").onclick = () => call && call.disconnect();
  $("mute").onclick = () => {
    if (!call) return;
    call.mute(!call.isMuted());
    $("mute").setAttribute("aria-pressed", String(call.isMuted()));
    $("mute").textContent = call.isMuted() ? "Muted" : "Mute";
  };
  // After sleep the token may be over
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && device && expires < Date.now() + 60000) renew();
  });
  recent();
}
```
