# Phone app: log.js

Part of the phone app template (SKILL.md of this skill): one more file of apps/phone/, copied exactly.

## apps/phone/log.js

```js
// What the phone app (index.js) keeps of its calls and texts: the table, the
// founder's private page with them, and the emails to the founder. An email
// waits in the outbox until it is sent: an app may send one address only so
// many (LIMIT), so on a busy day several go in one, texts first.
import { DurableObject } from "cloudflare:workers";
import CONFIG from "./config.js";
import { textForm, textTable } from "./texts.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const DAYS = { keepAudioDays: 30, keepTextDays: 0 }; // when config.js has none
// Minutes until a refused email is tried again, then every hour
const MAIL_WAIT = [1, 5, 20];
// Emails to one address an hour and a day (app email's limit, until an
// answer names the one for this address). Of a day's emails the first go
// at once, as long as voicemails take no more than 8 in 10 and texts no more
// than 9 in 10; the next ones wait a while after the last one
const LIMIT = [3, 10];
const AT_ONCE = { text: 0.9, rest: 0.8 };
const APART = 40 * HOUR; // divided by the day's limit
const MAIL_CHARS = 60000;
const PAGE = 100;
export const x = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const page = (body, status = 200) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Calls</title><body style="font-family:system-ui,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;line-height:1.5">' + body + "</body>", { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
const newId = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[b % 62]).join("");
// How long a recording is; null when Twilio didn't say
export const secondsOf = (p) => (/^\d+$/.test(p.RecordingDuration || "") ? Number(p.RecordingDuration) : null);
export const when = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" }).format(ms);

export class Log extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS event (id TEXT PRIMARY KEY, kind TEXT NOT NULL, call_sid TEXT, from_number TEXT, to_number TEXT,
  status TEXT, transcript TEXT, recording_sid TEXT, body TEXT, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS event_at ON event (at_ms);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT, subject TEXT, notice TEXT, from_ms INTEGER NOT NULL)`);
    this.sql.exec(textTable);
    this.columns();
    this.pageToken();
  }

  // What a recording needs, added to the table of an older phone app too.
  // file: where it is saved (+ .mp3, .md); audio: 1 while the sound is
  // there; written: 1 once the text is saved, 2 once it expired; state:
  // "delete" or "expire"; next_ms: when the alarm works on it (NULL: done)
  columns() {
    if (this.sql.exec("PRAGMA table_info(event)").toArray().some((c) => c.name === "next_ms")) return;
    for (const c of ["file TEXT", "audio INTEGER NOT NULL DEFAULT 0", "written INTEGER NOT NULL DEFAULT 0", "summary TEXT", "seconds INTEGER", "mailed INTEGER NOT NULL DEFAULT 0", "state TEXT", "tries INTEGER NOT NULL DEFAULT 0", "next_ms INTEGER"]) this.sql.exec("ALTER TABLE event ADD COLUMN " + c);
    this.sql.exec("CREATE INDEX IF NOT EXISTS event_next ON event (next_ms)");
    // The older app emailed a voicemail only once Twilio had written it out,
    // which it does in US English up to two minutes: last week's voicemails
    // that were never emailed go in one email, once they had time to be
    // written out
    const later = Date.now() + 15 * 60000;
    const lost = this.sql.exec("SELECT id, at_ms FROM event WHERE kind = 'voicemail' AND transcript IS NULL AND recording_sid IS NOT NULL AND at_ms > ? ORDER BY at_ms", Date.now() - 7 * DAY).toArray();
    for (const r of lost) {
      this.sql.exec("UPDATE event SET file = ?, next_ms = ? WHERE id = ?", this.fileOf(r.id, r.at_ms), Date.now(), r.id);
      this.tell(r.id, later);
    }
  }

  row(id) {
    return this.sql.exec("SELECT * FROM event WHERE id = ?", id).toArray()[0];
  }

  // calls/2026-12-27-1432-k3Jd82aP (no phone number in a file's name)
  fileOf(id, ms) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: CONFIG.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms).map((x) => [x.type, x.value]));
    return "calls/" + p.year + "-" + p.month + "-" + p.day + "-" + p.hour + p.minute + "-" + id.slice(0, 8);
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

  // The days in config.js (0: kept). Not a number: the days it has without
  // one, and the call log page says so
  days(key) {
    const set = CONFIG[key];
    const n = typeof set === "string" && set.trim() ? Number(set) : set;
    return typeof n === "number" && n >= 0 && n < 36500 ? n : DAYS[key];
  }
  settingErrors() {
    return Object.keys(DAYS)
      .filter((key) => CONFIG[key] !== undefined && this.days(key) !== Number(CONFIG[key]))
      .map((key) => "config.js: " + key + " isn't a number of days, so " + (DAYS[key] ? DAYS[key] + " days is used." : "it is kept."));
  }
  keepAudioMs() {
    return this.days("keepAudioDays") * DAY;
  }
  keepTextMs() {
    return this.days("keepTextDays") * DAY;
  }

  // ---------- Emails to the founder ----------

  // A voicemail or text to email, once; from: not before
  tell(id, from = Date.now()) {
    if (!this.sql.exec("UPDATE event SET mailed = 1 WHERE id = ? AND mailed = 0 RETURNING id", id).toArray().length) return;
    this.sql.exec("INSERT INTO outbox (event_id, from_ms) VALUES (?, ?)", id, from);
  }

  // Something else they must know. id: the call it is about, if it is named
  notice(subject, text, id = null) {
    this.sql.exec("INSERT INTO outbox (event_id, subject, notice, from_ms) VALUES (?, ?, ?, ?)", id, subject, text, Date.now());
  }

  // When the outbox is due (null: it is empty)
  mailAt() {
    const sent = this.sentToday();
    const [hour, day] = JSON.parse(this.meta("mail_limit") || "null") || LIMIT;
    const free = Math.max(Number(this.meta("mail_next") || 0), sent.length < hour ? 0 : sent.at(-hour) + HOUR, sent.length < day ? 0 : sent.at(-day) + DAY);
    const due = ["text", "rest"].map((what) => {
      const from = this.sql.exec("SELECT MIN(from_ms) AS t FROM outbox LEFT JOIN event ON event.id = event_id WHERE (notice IS NULL AND kind IS 'text') = ?", what === "text" ? 1 : 0).toArray()[0].t;
      return from === null ? Infinity : Math.max(from, free, sent.length < AT_ONCE[what] * day ? 0 : sent.at(-1) + APART / day);
    });
    const at = Math.min(...due);
    return at === Infinity ? null : at;
  }
  sentToday() {
    return JSON.parse(this.meta("mail_sent") || "[]").filter((t) => t > Date.now() - DAY);
  }

  // The outbox, when it is due. A text asks for it itself (index.js), so it
  // doesn't wait for a long call that the alarm writes out; one at a time
  // (a send counts as busy for a minute, so nothing can stay stuck)
  async sendDue() {
    if (this.sending > Date.now() - 60000) return;
    let mine;
    const due = () => this.mailAt() !== null && this.mailAt() <= Date.now();
    try {
      // (again for what came in meanwhile; a refused one isn't due any more)
      while (due()) {
        mine = this.sending = Date.now();
        await this.sendMail();
      }
    } catch (e) {
      console.log("email not sent: " + (e?.message || e));
    } finally {
      if (this.sending === mine) this.sending = 0;
    }
  }

  // Everything that waits, in one email. Nothing leaves the outbox before it
  // is sent; what is refused is tried again until it goes
  async sendMail() {
    const now = Date.now();
    const tries = Number(this.meta("mail_tries") || 0);
    this.meta("mail_tries", String(tries + 1));
    this.meta("mail_next", String(now + (MAIL_WAIT[tries] || 60) * 60000));
    // Without an answer to the last try, the same ones go under the same key,
    // so they are never emailed twice
    let batch = JSON.parse(this.meta("mail_batch") || "null");
    if (!batch) {
      batch = { key: "phone-" + newId(16), ids: [] };
      let chars = 0;
      for (const o of this.sql.exec("SELECT outbox.* FROM outbox LEFT JOIN event ON event.id = event_id WHERE from_ms <= ? ORDER BY kind IS 'text' DESC, outbox.id LIMIT 200", now).toArray()) {
        chars += this.entry(o)?.text.length || 0;
        if (batch.ids.length && chars > MAIL_CHARS) break;
        batch.ids.push(o.id);
      }
      this.meta("mail_batch", JSON.stringify(batch));
    }
    const entries = batch.ids.map((id) => this.sql.exec("SELECT * FROM outbox WHERE id = ?", id).toArray()[0]).map((o) => o && this.entry(o)).filter(Boolean);
    const n = (kind) => entries.filter((e) => e.kind === kind).length;
    const subject = entries.length === 1 ? entries[0].subject : CONFIG.company + ": " + [[n("text"), "text"], [n("voicemail"), "voicemail"], [n("notice"), "message"]].filter(([k]) => k).map(([k, word]) => k + " " + word + (k > 1 ? "s" : "")).join(", ");
    const text = entries.map((e) => (entries.length > 1 ? e.subject + "\n" : "") + e.text).join("\n\n----------\n\n");
    if (entries.length) {
      if (!(await this.mail(subject, text + "\n\nRecordings are on your call log page.", batch.key))) return;
      this.meta("mail_sent", JSON.stringify([...this.sentToday(), Date.now()]));
    }
    for (const id of batch.ids) this.sql.exec("DELETE FROM outbox WHERE id = ?", id);
    for (const [key, value] of [["mail_batch", "null"], ["mail_tries", "0"], ["mail_next", "0"], ["mail_error", ""]]) this.meta(key, value);
  }

  // One of them, as it is now: a text that came later is in it, a call that
  // was deleted isn't
  entry(o) {
    if (o.notice) return { kind: "notice", subject: o.subject, text: o.notice };
    const r = this.sql.exec("SELECT * FROM event WHERE id = ? AND state IS NOT 'delete'", o.event_id).toArray()[0];
    if (!r) return null;
    const voicemail = r.kind === "voicemail";
    const said = voicemail ? r.transcript || (r.written ? "(No text any more.)" : "(Not written out yet: listen to it on your call log page. The text follows there.)") : r.body || "";
    return { kind: voicemail ? "voicemail" : "text", subject: (voicemail ? "Voicemail" : "Text") + " from " + (r.from_number || "an unknown number"), text: "From: " + (r.from_number || "unknown") + "\nWhen: " + when(r.at_ms) + " (" + CONFIG.timeZone + ")\n\n" + said.slice(0, 20000) };
  }

  // true: sent, or there is nobody to send it to. key: one email, also
  // when it is tried again
  async mail(subject, text, key) {
    if (!this.env.RESEND_KEY || !CONFIG.ownerEmail) return true;
    let res;
    try {
      res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: "Bearer " + this.env.RESEND_KEY, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
        // (the sender's name: the company's name on the platform)
        body: JSON.stringify({ from: "calls@example.com", to: [CONFIG.ownerEmail], subject, text }),
        signal: AbortSignal.timeout(10000) // (Twilio waits 15 seconds for a text's answer)
      });
    } catch (e) {
      console.log("email not sent: " + (e?.message || e));
      return false;
    }
    const limit = /^(\d+) an hour, (\d+) a day$/.exec(res.headers.get("openpolsia-recipient-limit") || "");
    // (Not every answer names it, e.g. not a repeated key's: then it stays)
    if (limit) this.meta("mail_limit", JSON.stringify([Number(limit[1]), Number(limit[2])]));
    if (res.ok) return true;
    const why = String((await res.json().catch(() => ({}))).message || res.status);
    console.log("email not sent", res.status, why);
    this.meta("mail_error", why.slice(0, 300));
    // Refused, so surely not sent: the next try takes what came in meanwhile
    // too. Not on 409: the try before, with the same key, is still going out
    if (res.status < 500 && res.status !== 409) this.meta("mail_batch", "null");
    return false;
  }

  // ---------- The founder's page ----------

  // o: number (only calls and texts with it), before (older than this line),
  // dialed, texted, deleted. A number only comes in a form, never in an address
  callLog(token, o = {}) {
    const digits = String(o.number || "").replace(/\D/g, "").replace(/^0+/, "");
    const [ms, id] = /^\d+-\w+$/.test(o.before || "") ? o.before.split("-") : [Number.MAX_SAFE_INTEGER, ""];
    const rows = this.sql
      .exec("SELECT * FROM event WHERE state IS NOT 'delete' AND (at_ms, id) < (?, ?) AND (? = '' OR from_number LIKE '%' || ? || '%' OR to_number LIKE '%' || ? || '%') ORDER BY at_ms DESC, id DESC LIMIT ?", Number(ms), id, digits, digits, digits, PAGE + 1)
      .toArray();
    const last = rows.length > PAGE ? rows[PAGE - 1] : null;
    const list = rows
      .slice(0, PAGE)
      .map((r) => {
        const audio = r.audio || r.recording_sid ? '<br><audio controls preload="none" src="/calls/' + token + "/audio/" + r.id + '"></audio>' : "";
        const words = r.transcript || r.body || "";
        const long = words.length > 600;
        const text = (r.summary ? '<br><span style="white-space:pre-line">' + x(r.summary) + "</span>" : "") + (long ? "<details><summary>The text</summary>" : words ? "<br>" : "") + (words ? '<span style="color:#444;white-space:pre-line">' + x(words) + "</span>" : "") + (long ? "</details>" : "");
        const remove = r.kind.startsWith("text") ? "" : '<form method="post" action="/calls/' + token + "/delete/" + r.id + '" onsubmit="return confirm(\'Delete this call, its recording and its text for good?\')"><button>Delete</button></form>';
        const who = r.kind === "outbound" || r.kind === "text out" ? "to " + x(r.to_number) : "from " + x(r.from_number);
        return "<li><b>" + x(r.kind) + "</b> " + who + " · " + x(r.status || "") + ' · <span style="color:#888">' + when(r.at_ms) + "</span>" + text + audio + remove + "</li>";
      })
      .join("");
    const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM outbox").toArray()[0].n;
    const older = last && last.at_ms + "-" + last.id;
    return page(
      "<h1>" + x(CONFIG.company) + ": calls</h1>" +
        (o.dialed ? "<p><b>Your phone rings now. Pick up, and the customer is called.</b></p>" : "") +
        (o.texted ? "<p><b>Sent. If it doesn't arrive, the list below says why.</b></p>" : "") +
        (o.deleted ? "<p><b>Deleted. The recording, its text and Twilio's copy go within a minute; if Twilio doesn't answer, it is tried again.</b></p>" : "") +
        (waiting ? "<p><b>Not emailed to you yet: " + waiting + ". The next email goes " + (this.mailAt() > Date.now() + 60000 ? "around " + when(this.mailAt()) : "within a minute or so") + "." + (this.meta("mail_error") ? " The last try was refused: " + x(this.meta("mail_error")) : "") + "</b></p>" : "") +
        this.settingErrors().map((e) => "<p><b>" + x(e) + "</b></p>").join("") +
        '<form method="post" action="/calls/' + token + '/dial"><p>Call me first: <input name="to" placeholder="+14155550123" required inputmode="tel"> <button>Call</button></p></form>' +
        textForm(token) +
        '<form method="post" action="/calls/' + token + '"><p>Find a number: <input name="number" value="' + x(digits) + '" inputmode="tel"> <button>Find</button></p></form>' +
        '<ul style="padding-left:18px">' + (list || "<li>No calls" + (digits ? " with that number" : " yet") + ".</li>") + "</ul>" +
        (!last ? "" : digits ? '<form method="post" action="/calls/' + token + '"><input type="hidden" name="number" value="' + digits + '"><input type="hidden" name="before" value="' + older + '"><button>Older</button></form>' : '<p><a href="/calls/' + token + "?before=" + older + '">Older</a></p>') +
        (digits || o.before ? '<p><a href="/calls/' + token + '">The latest</a></p>' : "")
    );
  }
}
```
