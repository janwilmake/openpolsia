# Phone app: sending texts

Part of the phone app template (SKILL.md of this skill), beside the files of template.md. Copy it exactly; its settings are the lines about texts in config.js.

## apps/phone/texts.js

```js
// "Send a text" on the call log page: only to people who agreed. How and when
// is kept (proof for the carriers), and a US number first gets a text that
// confirms it. STOP and HELP are answered by Twilio itself, and after a STOP
// it refuses to send (21610).
import CONFIG from "./config.js";

// No answer from Twilio, and no word on the text since
export const UNSURE = "maybe sent: Twilio gave no answer. Ask them before you send it again";
// Why a text didn't arrive, by Twilio's error code
const NOT_SENT = {
  30034: "US carriers don't take texts from this number yet: the company must be registered first, or its registration isn't known to every carrier yet. Ask your AI: is texting US numbers on?",
  30032: "US carriers don't take texts from this toll-free number yet: its check isn't done. Ask your AI: is texting US numbers on?",
  21610: "This person replied STOP, so they get no texts from you. Only they can undo it, by texting START.",
  21408: "Texts to this country are off.",
  21614: "This number can't get texts.",
  30003: "The phone was off or out of reach.",
  30005: "This number doesn't exist (any more).",
  30006: "This number can't get texts (a landline?).",
  30007: "The carrier took it for spam."
};
// How someone agreed to get texts, as the log keeps it
const AGREED = { web: "in a form on our website", text: "they texted us first", verbal: "in person or on the phone", paper: "on paper" };
const E164 = /^\+[1-9][0-9]{6,14}$/;

export const textTable = "CREATE TABLE IF NOT EXISTS agreed (number TEXT PRIMARY KEY, how TEXT NOT NULL, at_ms INTEGER NOT NULL, confirmed_ms INTEGER)";

export const textForm = (token) =>
  '<form method="post" action="/calls/' + token + '/text"><p>Send a text: <input name="to" placeholder="+14155550123" required inputmode="tel"><br><textarea name="body" required maxlength="1000" rows="3" style="width:100%"></textarea><br>' +
  '<label><input type="checkbox" name="agreed" value="yes" required> This person agreed to get texts from us.</label><br><label>How, for their first text: <select name="how"><option value="">pick one</option>' +
  Object.entries(AGREED).map(([k, v]) => '<option value="' + k + '">' + v + "</option>").join("") +
  "</select></label> <button>Send</button><br><small>Each 160 characters is one paid text (70 with emoji or special characters). A US number first gets one that confirms they agreed.</small></p></form>";

// The form sent: null when the text went out, else why not. app: index.js
export async function sendText(app, form) {
  const no = (status, why) => ({ status, why });
  const to = String(form.get("to") || "").replace(/[\s()-]/g, "");
  const body = String(form.get("body") || "").trim().slice(0, 1000);
  if (!E164.test(to) || !body) return no(400, "Give the number with its country code, like +14155550123, and a text.");
  if (form.get("agreed") !== "yes") return no(400, "Text only people who agreed to get texts from you: tick the box if they did.");
  if (!app.env.TWILIO_API_KEY) return no(503, "Phone isn't on yet.");
  const known = app.sql.exec("SELECT number FROM agreed WHERE number = ?", to).toArray()[0];
  const how = AGREED[String(form.get("how") || "")];
  if (!known && !how) return no(400, "The first text to this number: pick how they agreed.");
  // Who has the page's secret link can send: so many a day, no more
  const today = app.sql.exec("SELECT COUNT(*) AS n FROM event WHERE kind = 'text out' AND status NOT LIKE 'not sent:%' AND at_ms > ?", Date.now() - 86400000).toArray()[0].n;
  // A US number that has no confirming text yet gets that one too: two texts
  const first = to.startsWith("+1") && !app.sql.exec("SELECT 1 FROM agreed WHERE number = ? AND confirmed_ms IS NOT NULL", to).toArray().length;
  if (today + (first ? 2 : 1) > Number(CONFIG.textsPerDay || 50)) return no(429, "That's the most texts for 24 hours. Ask your AI to raise textsPerDay in the phone app's settings.");
  if (!known) app.sql.exec("INSERT INTO agreed (number, how, at_ms) VALUES (?, ?, ?)", to, how, Date.now());
  if (to.startsWith("+1")) {
    // Claimed before it is sent, as minus the time: two at once send it once. A claim older than a minute died
    const now = Date.now();
    const mine = app.sql.exec("UPDATE agreed SET confirmed_ms = ? WHERE number = ? AND (confirmed_ms IS NULL OR (confirmed_ms < 0 AND confirmed_ms > ?)) RETURNING number", -now, to, 60000 - now).toArray().length;
    if (mine) {
      const why = await textOut(app, to, confirmText());
      const kept = app.sql.exec("UPDATE agreed SET confirmed_ms = ? WHERE number = ? AND confirmed_ms = ? RETURNING number", why ? null : now, to, -now).toArray().length;
      if (why === UNSURE) return no(502, "Your text wasn't sent. We don't know if the one that goes before it, to confirm, went out: Twilio gave no answer. Wait a few minutes and look at the call log. Once it says sent or delivered there, send yours.");
      if (why || !kept) return no(502, "The text wasn't sent: " + (why || "the one that confirms didn't arrive. The call log says why."));
    } else if (app.sql.exec("SELECT 1 FROM agreed WHERE number = ? AND confirmed_ms < 0", to).toArray().length) return no(409, "The first text to this number is going out right now. Look at the call log before you send it again.");
  }
  const why = await textOut(app, to, body);
  if (why === UNSURE) return no(502, "We don't know if your text went out: Twilio gave no answer. Don't send it again yet. Look at the call log in a few minutes: it says sent or delivered once Twilio tells us. If it doesn't, ask the person first.");
  return why ? no(502, "The text wasn't sent: " + why) : null;
}

const confirmText = () => CONFIG.textConfirm || CONFIG.company + ": you will get text messages from us. Message frequency varies. Message and data rates may apply. Reply HELP for help, STOP to opt out.";

// Twilio says how a text fared, maybe before it answered textOut: found by our
// id then, by Twilio's after. One that didn't arrive is emailed, once
export async function textStatus(app, p, id) {
  const failed = p.MessageStatus === "failed" || p.MessageStatus === "undelivered";
  const now = failed ? "not delivered: " + (NOT_SENT[p.ErrorCode] || "error " + (p.ErrorCode || "unknown")) : p.MessageStatus === "delivered" ? "delivered" : /^(accepted|queued|sending|sent)$/.test(p.MessageStatus) ? "sent" : null;
  if (!now || !p.MessageSid) return;
  const r = app.sql.exec("UPDATE event SET status = ?, call_sid = ? WHERE kind = 'text out' AND (call_sid = ? OR (call_sid IS NULL AND id = ?)) AND status IS NOT ? AND (? != 'sent' OR status IN ('sending', ?)) RETURNING id, to_number, body", now, p.MessageSid, p.MessageSid, id, now, now, UNSURE).toArray()[0];
  if (!r) return;
  const confirms = r.body === confirmText();
  if (!failed) {
    if (confirms) app.sql.exec("UPDATE agreed SET confirmed_ms = ? WHERE number = ? AND confirmed_ms IS NULL", Date.now(), r.to_number);
    return;
  }
  // The one that confirms goes again with the next text
  if (confirms || p.ErrorCode === "30034" || p.ErrorCode === "30032") app.sql.exec("UPDATE agreed SET confirmed_ms = NULL WHERE number = ?", r.to_number);
  app.notice("Your text to " + r.to_number + " didn't arrive", now.charAt(0).toUpperCase() + now.slice(1), r.id);
  await app.arm();
}

// One text through Twilio; null when it went out, else why not. Logged first:
// an answer can get lost, and Twilio's word on the text can be here before it.
// A line still "sending" after a minute was cut off: UNSURE (recordings.js)
async function textOut(app, to, body) {
  const from = CONFIG.textFrom || CONFIG.number;
  const id = app.log("text out", { From: from, To: to }, { status: "sending", body });
  const set = (status, sid) => app.sql.exec("UPDATE event SET status = CASE WHEN status IN ('sending', ?) THEN ? ELSE status END, call_sid = COALESCE(?, call_sid) WHERE id = ? RETURNING status", UNSURE, status, sid || null, id).toArray()[0].status;
  await app.arm();
  let res;
  try {
    res = await app.twilio("POST", "/Messages.json", { To: to, From: from, Body: body, StatusCallback: app.env.PHONE_URL + "/phone/text-status?id=" + id }, AbortSignal.timeout(10000));
  } catch (e) {
    console.log("text: no answer", e?.message || e);
  }
  if (!res || res.status >= 500) {
    const now = set(UNSURE);
    return now === "sent" || now === "delivered" ? null : now;
  }
  const out = await res.json().catch(() => ({}));
  if (res.ok) return set("sent", out.sid) && null;
  console.log("text not sent", res.status, out.code);
  const why = NOT_SENT[out.code] || out.message || String(res.status);
  set("not sent: " + why);
  return why;
}
```
