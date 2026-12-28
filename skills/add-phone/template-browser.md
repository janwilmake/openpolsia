# Phone app: calls in the browser

Optional, only when the founder wants it: call and pick up on the company's number from a laptop or phone browser, without their own mobile. The founder's phone app gets a page, /call: a keypad, who is calling, Answer, Mute, Hang up. Customers see the company's number. Opening hours, voicemail, recordings, their text, the call log and its Delete button work as for every other call.

It costs what other calls cost, plus the browser's own side: Twilio's $0.004 a minute, +10%, from the wallet. One call at a time per person, at most 60 calls an hour for the company, and the daily cap and the countries of the number hold.

**Who can call:** whoever signs in (Google, Microsoft or an email link) as owner or admin of the company; others only when config.js names them. The secret call log link is not enough. Calls cost money: add someone only when the founder says so, and tell them that everyone who can call also sees the numbers of the last 30 calls on the page (with "team": every member).

The page links to the call log for the owner only: that secret link works for whoever has it, also after they left the team. Did someone leave who had it? Replace it: apps/phone/scripts/new-log-link.sql with `DELETE FROM meta WHERE key = 'page_token';`, `changeAppData script` (preview first, then production, with the founder's yes). The old link stops at once, and the owner's /call page has the new one.

## Add it to the phone app

1. Add browser.js (below) and browser-page.js (template-browser-page.md) to apps/phone/, copied exactly.
2. openpolsia.json: add `"auth": true`.
3. config.js, above the line with keepAudioDays:

```js
  // Calls in the browser (/call)
  browser: {
    // An incoming call: "together" rings the open pages and forwardTo at once, "first" the pages
    // and then forwardTo, "off" no pages: only calling out
    ring: "together",
    firstSeconds: 15, // with "first"
    people: [] // who else may call and pick up: emails, or "team" for every member of the company
  },
```

4. index.js: under the last import, and as the first line of `async fetch(request) {`:

```js
import { browser } from "./browser.js";
```

```js
    const inBrowser = await browser(this, request);
    if (inBrowser) return inBrowser;
```

5. Only when an AI answers the phone too (ai.js, in either order): the last line of index.js becomes this, so that the pages also ring when the AI puts a caller through or isn't available:

```js
export class App extends Ai(Phone, isOpen) {
  async fetch(request) {
    return (await browser(this, request)) || super.fetch(request);
  }
}
```

6. deployApp, promoteApp (the owner or an admin; a member's version gets no calls). Then the founder opens /call on the phone app's address, signs in, presses "Turn on calls" and allows the microphone. Test both ways with them: they call their own mobile from the page, and call the company's number from their mobile.

Tell them: the page must stay open to ring, and on a phone also on the screen (a browser in the background stops). So keep their mobile in config.js: it rings when no page is open.

## apps/phone/browser.js

```js
// Calls in the browser: the page /call (browser-page.js) for whoever may
// call, a short token for it from the platform, and what Twilio does with
// these calls. An incoming call rings the open pages with or before
// forwardTo; all the rest of it is index.js's.
import { getUser, handleAuth, phoneRequest, teamOf } from "./__openpolsia.js";
import CONFIG from "./config.js";
import { page, when, x } from "./log.js";
import { callPage } from "./browser-page.js";

const SET = { people: [], ...CONFIG.browser };
const E164 = /^\+[1-9][0-9]{6,14}$/;
const passed = new WeakSet(); // requests index.js answers itself
const twiml = (body) => new Response('<?xml version="1.0" encoding="UTF-8"?><Response>' + body + "</Response>", { headers: { "content-type": "text/xml; charset=utf-8" } });
const say = (text) => '<Say language="' + x(CONFIG.language) + '">' + x(text) + "</Say><Hangup/>";
const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

// Who may call and pick up: the owner, the admins and config.js people
function allowed(email, team) {
  if (team === "owner" || team === "admin") return true;
  if (SET.people === "team") return !!team;
  return Array.isArray(SET.people) && SET.people.some((e) => String(e).toLowerCase() === email.toLowerCase());
}
const stillAllowed = async (app, email) => allowed(email, null) || allowed(email, await teamOf(app.env, email));

// The answer to a request about calls in the browser; null: it is index.js's
export async function browser(app, request) {
  const path = new URL(request.url).pathname;
  if (passed.has(request)) return null;
  if ((path === "/phone/voice" || path === "/phone/ai-after") && SET.ring !== "off") return incoming(app, request, path);
  if (path.startsWith("/phone/browser")) return fromTwilio(app, request, path);
  if (path !== "/call" && !path.startsWith("/call/") && !path.startsWith("/auth/")) return null;
  const auth = await handleAuth(request, app.env, { name: CONFIG.company + " calls", allowed: async (email, { team }) => allowed(email, team) });
  if (auth) return auth;
  const user = await getUser(request, app.env);
  if (path === "/call" && !user) return Response.redirect(new URL("/auth/login?next=/call", request.url).href, 302);
  // (an AI signed in for the founder can't hold a call)
  if (!user || user.via === "agent" || !allowed(user.email, user.team)) return path === "/call" ? page("<p>" + x(user?.email) + ' can\'t call for this company.</p><form method="post" action="/auth/logout"><button>Use another account</button></form>', 403) : json({ error: "Please sign in again." }, 401);
  if (path === "/call") return callPage(app, user, SET, user.team === "owner" ? "/calls/" + app.pageToken() : "");
  if (path === "/call/recent") return json({ calls: recent(app) });
  if (path === "/call/token" && request.method === "POST") return token(app, user);
  return page("<p>Not found.</p>", 404);
}

// ---------- The page ----------

// One line per person; until_ms: their page's token ends then. waiting: an
// incoming call that rings the pages first, and what index.js wants after
function tables(app) {
  app.sql.exec("CREATE TABLE IF NOT EXISTS person (email TEXT PRIMARY KEY, id TEXT NOT NULL, identity TEXT, until_ms INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS waiting (call_sid TEXT PRIMARY KEY, dial TEXT NOT NULL, at_ms INTEGER NOT NULL)");
  // Forgotten 30 days after their page was last open
  app.sql.exec("DELETE FROM person WHERE until_ms < ?", Date.now() - 30 * 86400000);
}

// The platform signs it (this app never has the key that can), for this
// app's own number only. 15 minutes; the page asks a new one in time
async function token(app, user) {
  tables(app);
  const email = user.email.toLowerCase();
  app.sql.exec("INSERT INTO person (email, id, until_ms) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING", email, crypto.randomUUID().replace(/-/g, ""), Date.now());
  const { id } = app.sql.exec("SELECT id FROM person WHERE email = ?", email).toArray()[0];
  if (!app.env.TWILIO_API_KEY) return json({ error: "Phone isn't on for this version of the app: the owner or an admin deploys it." }, 503);
  let res, out;
  try {
    res = await fetch(app.env.PHONE_URL + "/_browser", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Basic " + btoa(app.env.TWILIO_API_KEY + ":" + app.env.TWILIO_API_SECRET) },
      body: JSON.stringify({ person: id, number: CONFIG.number, incoming: SET.ring !== "off" }),
      signal: AbortSignal.timeout(20000)
    });
    out = await res.json();
  } catch (e) {
    console.log("no token: " + (e?.message || e));
    return json({ error: "Calling isn't available just now. Try again in a minute." }, 503);
  }
  if (!res.ok || !out.token) return json({ error: String(out.error || "Calling isn't available just now.") }, res.ok ? 502 : res.status);
  app.sql.exec("UPDATE person SET identity = ?, until_ms = ? WHERE email = ?", out.identity, out.expires, email);
  return json({ token: out.token, expires: out.expires });
}

function recent(app) {
  return app.sql
    .exec("SELECT * FROM event WHERE state IS NOT 'delete' AND kind IN ('call', 'outbound', 'voicemail') ORDER BY at_ms DESC LIMIT 30")
    .toArray()
    .map((r) => ({ sid: r.call_sid, kind: r.kind, number: (r.kind === "outbound" ? r.to_number : r.from_number) || "", status: r.status || "", when: when(r.at_ms) }));
}

// ---------- Twilio's side ----------

// The open pages, of people who still may (asked now: someone taken off the
// team gets no more calls). No answer in 2 seconds: forwardTo rings alone
async function pages(app) {
  tables(app);
  const open = app.sql.exec("SELECT email, identity FROM person WHERE until_ms > ? ORDER BY until_ms DESC LIMIT 9", Date.now()).toArray();
  const ok = await Promise.all(open.map((p) => Promise.race([stillAllowed(app, p.email), new Promise((r) => setTimeout(r, 2000, false))]).catch(() => false)));
  return open.filter((_, i) => ok[i]).map((p) => "<Client>" + x(p.identity) + "</Client>").join("");
}

// index.js (or ai.js, once the AI is done) decides what an incoming call
// hears; where it dials forwardTo, the pages ring too, or first. Not where
// the AI talks (no TwiML), or puts them through to someone else
async function incoming(app, request, path) {
  const same = request.clone();
  passed.add(same);
  const p = await phoneRequest(request, app.env);
  const res = await app.fetch(same);
  const body = p && res.ok && /xml/.test(res.headers.get("content-type")) ? (await res.clone().text()).replace(/^[\s\S]*?<Response>|<\/Response>\s*$/g, "") : "";
  const at = body.indexOf("<Dial");
  const mine = path === "/phone/voice" || body.includes(">" + x(CONFIG.forwardTo) + "</Number>");
  const clients = at >= 0 && mine && body.includes("</Dial>") ? await pages(app) : "";
  if (!clients) return res;
  if (SET.ring !== "first") return twiml(body.replace("</Dial>", () => clients + "</Dial>"));
  app.sql.exec("DELETE FROM waiting WHERE at_ms < ?", Date.now() - 3600000);
  app.sql.exec("INSERT OR REPLACE INTO waiting (call_sid, dial, at_ms) VALUES (?, ?, ?)", p.CallSid || "", body.slice(at), Date.now());
  const open = /^<Dial[^>]*>/.exec(body.slice(at))[0].replace(/ (timeout|action)="[^"]*"/g, "").slice(0, -1);
  return twiml(body.slice(0, at) + open + ' timeout="' + (Number(SET.firstSeconds) || 15) + '" action="' + app.hook("/phone/browser-first") + '">' + clients + "</Dial>");
}

async function fromTwilio(app, request, path) {
  const p = await phoneRequest(request, app.env);
  if (!p) return new Response("Forbidden", { status: 403 });
  tables(app);
  const call = p.CallSid || "";
  // Someone calls from the page. The platform checked who, and how many calls
  if (path === "/phone/browser") {
    const person = app.sql.exec("SELECT email FROM person WHERE 'client:' || identity = ?", p.From || "").toArray()[0];
    if (!person || !(await stillAllowed(app, person.email))) return twiml(say("Sorry, you can't call for this company any more."));
    const to = String(p.To || "");
    if (!E164.test(to) || to === CONFIG.number) return twiml(say("That number can't be called."));
    if (!app.sql.exec("SELECT 1 FROM event WHERE call_sid = ? AND kind = 'outbound'", call).toArray().length) app.log("outbound", { CallSid: call, From: CONFIG.number, To: to }, { status: "calling" });
    // Only the customer hears the recording notice, when they pick up
    const notice = CONFIG.record && String(CONFIG.recordNotice ?? "This call may be recorded.").trim() ? ' url="' + app.hook("/phone/notice") + '"' : "";
    const record = CONFIG.record ? ' record="record-from-answer-dual" recordingStatusCallback="' + app.hook("/phone/recorded") + '"' : "";
    return twiml('<Dial answerOnBridge="true" callerId="' + x(CONFIG.number) + '" action="' + app.hook("/phone/browser-done") + '"' + record + '><Number statusCallback="' + app.hook("/phone/browser-done") + '"' + notice + ">" + x(to) + "</Number></Dial>");
  }
  // It ended. Told twice: by the call, and by the customer's side (also when the page was closed)
  if (path === "/phone/browser-done") {
    app.sql.exec("UPDATE event SET status = ? WHERE call_sid = ? AND kind = 'outbound'", p.DialCallStatus || p.CallStatus || null, p.ParentCallSid || call);
    return twiml("<Hangup/>");
  }
  // The pages rang first: answered there, or on to forwardTo
  if (path === "/phone/browser-first") {
    const answered = (p.DialCallStatus === "completed" || p.DialCallStatus === "answered") && p.DialBridged !== "false";
    const next = app.sql.exec("DELETE FROM waiting WHERE call_sid = ? RETURNING dial", call).toArray()[0];
    if (answered || !next || p.CallStatus === "completed") app.sql.exec("UPDATE event SET status = ? WHERE call_sid = ? AND kind = 'call'", answered ? "answered" : "missed", call);
    if (answered) return twiml("<Hangup/>");
    return next ? twiml(next.dial) : app.voicemail(CONFIG.voicemail);
  }
  return new Response("Not found", { status: 404 });
}
```
