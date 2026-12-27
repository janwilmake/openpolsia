# Phone app: the files

Part of the phone app template (SKILL.md of this skill). Each block is one file of apps/phone/, copied exactly; recordings.js is in template-recordings.md. config.js holds the founder's facts; change only that file.

## apps/phone/config.js

```js
// The phone line's settings. Change them with the founder, then deployApp.
export default {
  company: "Acme Studio", // the founder hears "Call for Acme Studio" when they pick up
  number: "+15005550006", // the company's number (buyPhoneNumber)
  forwardTo: "+31612345678", // the founder's mobile, with country code
  ownerEmail: "", // voicemails and texts are emailed here
  timeZone: "Europe/Amsterdam", // the founder's time zone (IANA name)
  // When calls ring through, in that time zone; a day left out goes to voicemail
  hours: {
    mon: ["09:00-17:00"],
    tue: ["09:00-17:00"],
    wed: ["09:00-17:00"],
    thu: ["09:00-17:00"],
    fri: ["09:00-17:00"]
  },
  ringSeconds: 20, // then voicemail
  language: "en-US", // the voice of the spoken texts (Twilio <Say> language)
  greeting: "Thanks for calling Acme Studio. One moment please.",
  closed: "Thanks for calling Acme Studio. We are closed right now. Please leave a message after the tone.",
  voicemail: "Sorry, we can't take your call right now. Please leave a message after the tone.",
  thanks: "Thank you. We'll call you back. Goodbye.",
  record: false, // record forwarded and "call me first" calls, and write them out
  // Spoken to everyone on a recorded call before it starts. Recommended: some
  // places require everyone's consent. Your choice and responsibility: change
  // the words, or "" for none (say, when they agreed in a form on your site)
  recordNotice: "This call may be recorded and written out by AI.",
  keepAudioDays: 30, // the sound of calls and voicemails is deleted after so many days; 0: never
  keepTextDays: 0 // the written text too; 0: never (you can delete each call on the call page)
};
```

## apps/phone/openpolsia.json

```json
{ "phone": true, "email": true, "ai": true }
```

## apps/phone/index.js

```js
// A phone line: calls ring the founder's mobile in opening hours ("Call for
// <company>, press 1"), otherwise or unanswered voicemail, written out and
// emailed; recorded calls (config.js record) and voicemails saved as files
// (recordings.js); texts emailed; a private call log with "call me first"
// (the founder's phone rings, then the customer is called from the company
// number). Every request from Twilio comes through the platform and is
// checked with phoneRequest.
import { phoneRequest } from "./__openpolsia.js";
import CONFIG from "./config.js";
import { Recordings } from "./recordings.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const E164 = /^\+[1-9][0-9]{6,14}$/;
const x = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const twiml = (body) => new Response('<?xml version="1.0" encoding="UTF-8"?><Response>' + body + "</Response>", { headers: { "content-type": "text/xml; charset=utf-8" } });
const say = (text) => '<Say language="' + x(CONFIG.language) + '">' + x(text) + "</Say>";
const page = (body, status = 200) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Calls</title><body style="font-family:system-ui,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;line-height:1.5">' + body + "</body>", { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
const newId = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[b % 62]).join("");
const same = (a, b) => typeof a === "string" && a.length === b.length && [...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

// Open now? The weekly hours in the founder's time zone
export function isOpen(now = Date.now(), cfg = CONFIG) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: cfg.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]));
  const day = DAYS.find((d) => parts.weekday.toLowerCase().startsWith(d));
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return (cfg.hours[day] || []).some((span) => {
    const [a, b] = span.split("-").map((t) => t.split(":").map(Number));
    return minutes >= a[0] * 60 + a[1] && minutes < b[0] * 60 + b[1];
  });
}

export class App extends Recordings {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS event (id TEXT PRIMARY KEY, kind TEXT NOT NULL, call_sid TEXT, from_number TEXT, to_number TEXT,
  status TEXT, transcript TEXT, recording_sid TEXT, body TEXT, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS event_at ON event (at_ms);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.columns();
    this.pageToken();
  }

  meta(key, value) {
    if (value !== undefined) this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  // The founder's private call log: /calls/<token> (lower and upper case
  // and digits, so the analytics never keep it)
  pageToken() {
    let t = this.meta("page_token");
    while (!t) {
      const n = newId(32);
      if (/[a-z]/.test(n) && /[A-Z]/.test(n) && /[0-9]/.test(n)) t = this.meta("page_token", n);
    }
    return t;
  }

  log(kind, p, extra = {}) {
    const id = newId(16);
    this.sql.exec(
      "INSERT INTO event (id, kind, call_sid, from_number, to_number, status, transcript, recording_sid, body, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, kind, p.CallSid || p.MessageSid || null, p.From || null, p.To || null, extra.status || null, extra.transcript || null, extra.recording || null, extra.body || null, Date.now()
    );
    return id;
  }

  async fetch(request) {
    await this.arm();
    const url = new URL(request.url);
    const path = url.pathname;
    let m = /^\/calls\/([A-Za-z0-9]{32})\/(audio|delete)\/([A-Za-z0-9]{16})$/.exec(path);
    if (m) {
      if (!same(m[1], this.pageToken())) return page("<p>Not found.</p>", 404);
      if (m[2] === "audio") {
        const sound = await this.audio(m[3]);
        return sound ? new Response(sound, { headers: { "content-type": "audio/mpeg", "cache-control": "private, no-store" } }) : page("<p>No such recording.</p>", 404);
      }
      if (request.method !== "POST") return page("<p>Not found.</p>", 404);
      await this.deleteCall(m[3]);
      return Response.redirect(url.origin + "/calls/" + m[1] + "?deleted=1", 303);
    }
    m = /^\/calls\/([A-Za-z0-9]{32})(\/dial)?$/.exec(path);
    if (m) {
      if (!same(m[1], this.pageToken())) return page("<p>Not found.</p>", 404);
      if (m[2] === "/dial" && request.method === "POST") return this.callMeFirst(request, url, m[1]);
      return this.callLog(m[1], url.searchParams.get("dialed"), url.searchParams.get("deleted"));
    }
    if (!path.startsWith("/phone/")) return page("<p>Not found.</p>", 404);
    const p = await phoneRequest(request, this.env);
    if (!p) return new Response("Forbidden", { status: 403 });
    // Heard first on a recorded call, unless the founder turned it off: by
    // the caller or customer (notice) and by whoever answers the founder's
    // phone (spoken)
    const words = CONFIG.record ? String(CONFIG.recordNotice ?? "This call may be recorded.").trim() : "";
    const notice = words ? say(words) : "";
    const spoken = words ? words + " " : "";
    const record = CONFIG.record ? ' record="record-from-answer-dual" recordingStatusCallback="' + this.hook("/phone/recorded") + '"' : "";
    switch (path) {
      // A call comes in
      case "/phone/voice": {
        if (!isOpen()) {
          this.log("call", p, { status: "closed" });
          return this.voicemail(CONFIG.closed);
        }
        this.log("call", p, { status: "ringing" });
        return twiml(notice + say(CONFIG.greeting) + '<Dial timeout="' + Number(CONFIG.ringSeconds || 20) + '" callerId="' + x(p.From) + '" action="' + this.hook("/phone/after-dial") + '"' + record + '><Number url="' + this.hook("/phone/whisper") + '">' + x(CONFIG.forwardTo) + "</Number></Dial>");
      }
      // The founder picked up: they take it with 1 (their own voicemail can't)
      case "/phone/whisper":
        return twiml('<Gather numDigits="1" timeout="6" action="' + this.hook("/phone/whisper-ok") + '">' + say("Call for " + CONFIG.company + ". " + spoken + "Press 1 to answer.") + "</Gather><Hangup/>");
      case "/phone/whisper-ok":
        return twiml(p.Digits === "1" ? "" : "<Hangup/>");
      // The forwarded call ended or wasn't answered
      case "/phone/after-dial": {
        // (not when nobody pressed 1: Twilio then never connected the two)
        const answered = (p.DialCallStatus === "completed" || p.DialCallStatus === "answered") && p.DialBridged !== "false";
        this.sql.exec("UPDATE event SET status = ? WHERE call_sid = ? AND kind = 'call'", answered ? "answered" : "missed", p.CallSid || "");
        return answered ? twiml("<Hangup/>") : this.voicemail(CONFIG.voicemail);
      }
      // A voicemail was left. Its recording can take a moment: Twilio says
      // when it is there (voicemail-recorded), and the alarm tries anyway,
      // so it is emailed also when that word never comes
      case "/phone/voicemail-done":
        await this.voicemailLeft(p, 5000);
        return twiml(say(CONFIG.thanks) + "<Hangup/>");
      case "/phone/voicemail-recorded":
        await this.voicemailLeft(p, 0);
        return new Response(null, { status: 204 });
      // Twilio's own transcript, asked for by an older version of this app
      // just before it was updated: the voicemail is in the alarm's work
      case "/phone/transcript":
        return new Response(null, { status: 204 });
      // A recorded call ended (a moment later its status is known too)
      case "/phone/recorded": {
        if (!p.RecordingSid) return new Response(null, { status: 204 });
        const ids = this.sql.exec("UPDATE event SET recording_sid = ?, seconds = ? WHERE call_sid = ? AND kind IN ('call', 'outbound') AND written = 0 RETURNING id", p.RecordingSid, Number(p.RecordingDuration) || null, p.CallSid || "").toArray();
        if (ids.length) await this.queue(ids[0].id, 10000);
        else await this.unwanted(p);
        return new Response(null, { status: 204 });
      }
      // A text comes in: emailed to the founder
      case "/phone/sms":
        this.log("text", p, { body: p.Body || "" });
        await this.mail("Text from " + (p.From || "an unknown number"), "From: " + (p.From || "unknown") + "\n\n" + (p.Body || ""));
        return twiml("");
      // Call me first: the founder answered; with 1 (their own voicemail
      // can't) the customer is called from the company number
      case "/phone/bridge": {
        const to = url.searchParams.get("to") || "";
        if (!E164.test(to)) return twiml(say("That number can't be called.") + "<Hangup/>");
        return twiml('<Gather numDigits="1" timeout="8" action="' + this.hook("/phone/bridge-ok?to=" + encodeURIComponent(to)) + '">' + say(spoken + "Press 1 to call " + to.split("").join(" ") + " for " + CONFIG.company + ".") + "</Gather><Hangup/>");
      }
      case "/phone/bridge-ok": {
        const to = url.searchParams.get("to") || "";
        if (p.Digits !== "1" || !E164.test(to)) return twiml("<Hangup/>");
        return twiml('<Dial callerId="' + x(CONFIG.number) + '"' + record + ">" + (notice ? '<Number url="' + this.hook("/phone/notice") + '">' : "<Number>") + x(to) + "</Number></Dial>");
      }
      // The customer picked up: the recording notice first
      case "/phone/notice":
        return twiml(notice);
      case "/phone/status":
        this.sql.exec("UPDATE event SET status = ? WHERE call_sid = ? AND kind = 'outbound'", p.CallStatus || null, p.CallSid || "");
        return new Response(null, { status: 204 });
    }
    return new Response("Not found", { status: 404 });
  }

  // Where Twilio calls this app back: through the platform (env.PHONE_URL)
  hook(path) {
    return x(this.env.PHONE_URL + path);
  }

  voicemail(text) {
    return twiml(say(text) + '<Record maxLength="120" playBeep="true" recordingStatusCallback="' + this.hook("/phone/voicemail-recorded") + '" action="' + this.hook("/phone/voicemail-done") + '"/>' + say(CONFIG.thanks) + "<Hangup/>");
  }

  // Twilio's REST API with the company's key
  twilio(method, path, form) {
    const auth = "Basic " + btoa(this.env.TWILIO_API_KEY + ":" + this.env.TWILIO_API_SECRET);
    return fetch("https://api.twilio.com/2010-04-01/Accounts/" + this.env.TWILIO_ACCOUNT_SID + path, {
      method,
      headers: { authorization: auth, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: form ? new URLSearchParams(form) : undefined
    });
  }

  async callMeFirst(request, url, token) {
    const form = await request.formData();
    const to = String(form.get("to") || "").replace(/[\s()-]/g, "");
    if (!E164.test(to)) return page('<p>Give the number with its country code, like +14155550123.</p><p><a href="/calls/' + token + '">Back</a></p>', 400);
    if (!this.env.TWILIO_API_KEY) return page("<p>Phone isn't on yet.</p>", 503);
    const res = await this.twilio("POST", "/Calls.json", {
      To: CONFIG.forwardTo,
      From: CONFIG.number,
      Url: this.env.PHONE_URL + "/phone/bridge?to=" + encodeURIComponent(to),
      StatusCallback: this.env.PHONE_URL + "/phone/status",
      Timeout: "25"
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.log("call me first failed", res.status, out.message);
      return page("<p>The call didn't start: " + x(out.message || res.status) + '</p><p><a href="/calls/' + token + '">Back</a></p>', 502);
    }
    this.log("outbound", { CallSid: out.sid, From: CONFIG.number, To: to }, { status: "calling you" });
    return Response.redirect(url.origin + "/calls/" + token + "?dialed=1", 303);
  }

  callLog(token, dialed, deleted) {
    const rows = this.sql.exec("SELECT * FROM event WHERE state IS NOT 'delete' ORDER BY at_ms DESC LIMIT 100").toArray();
    const when = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" }).format(ms);
    const list = rows
      .map((r) => {
        const audio = r.audio || r.recording_sid ? '<br><audio controls preload="none" src="/calls/' + token + "/audio/" + r.id + '"></audio>' : "";
        const words = r.transcript || r.body || "";
        const long = words.length > 600;
        const text = (r.summary ? '<br><span style="white-space:pre-line">' + x(r.summary) + "</span>" : "") + (long ? "<details><summary>The text</summary>" : words ? "<br>" : "") + (words ? '<span style="color:#444;white-space:pre-line">' + x(words) + "</span>" : "") + (long ? "</details>" : "");
        const remove = r.kind.startsWith("text") ? "" : '<form method="post" action="/calls/' + token + "/delete/" + r.id + '" onsubmit="return confirm(\'Delete this call, its recording and its text for good?\')"><button>Delete</button></form>';
        const who = r.kind === "outbound" ? "to " + x(r.to_number) : "from " + x(r.from_number);
        return "<li><b>" + x(r.kind) + "</b> " + who + " · " + x(r.status || "") + ' · <span style="color:#888">' + when(r.at_ms) + "</span>" + text + audio + remove + "</li>";
      })
      .join("");
    return page(
      "<h1>" + x(CONFIG.company) + ": calls</h1>" +
        (dialed ? "<p><b>Your phone rings now. Pick up, and the customer is called.</b></p>" : "") +
        (deleted ? "<p><b>Deleted. The recording, its text and Twilio's copy go within a minute; if Twilio doesn't answer, it is tried again.</b></p>" : "") +
        '<form method="post" action="/calls/' + token + '/dial"><p>Call me first: <input name="to" placeholder="+14155550123" required inputmode="tel"> <button>Call</button></p></form>' +
        "<ul style=\"padding-left:18px\">" + (list || "<li>No calls yet.</li>") + "</ul>"
    );
  }

  // true: sent, or there is nobody to send it to. key: one email, also
  // when it is tried again
  async mail(subject, text, key) {
    if (!this.env.RESEND_KEY || !CONFIG.ownerEmail) return true;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + this.env.RESEND_KEY, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ from: CONFIG.company + " <calls@example.com>", to: [CONFIG.ownerEmail], subject, text })
    });
    if (!res.ok) console.log("email not sent", res.status);
    return res.ok;
  }
}

```
