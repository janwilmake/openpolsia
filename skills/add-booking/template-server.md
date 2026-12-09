# Booking app: the server

Part of the booking app template (SKILL.md of this skill): apps/book/index.js, copied exactly.

## apps/book/index.js

```js
// A booking page: free slots from the weekly hours, a booking form, one
// booking per time (checked and saved in one transaction), .ics invites,
// a cancel link, paid bookings through Stripe Checkout (the time is held
// while the visitor pays, released when the payment expires), emails when
// env.RESEND_KEY is there, busy times from env.BUSY_ICAL_URL, and a video
// room per booking with config.js meet (env.MEET).
import { DurableObject } from "cloudflare:workers";
import CONFIG from "./config.js";
import { freeSlots, parseBusy, invite, feed, validZone, googleLink, stripeSigned, makeRoom, roomLink } from "./lib.js";
import { bookingPage, bookingView, message, when } from "./page.js";

const MIN = 60000;
const DAY = 86400000;
const PAY_MINUTES = 30; // Stripe's shortest Checkout; the hold lasts 2 minutes longer
const BUSY_EVERY = 10 * MIN; // how often the busy times are read again
const PER_VISITOR_DAY = 10;
// A booking that keeps its time
const ACTIVE = "(status IN ('confirmed', 'processing') OR (status = 'held' AND hold_until > ?))";

const json = (v, status = 200) => Response.json(v, { status });
const newId = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const b64 = (s) => btoa(Array.from(new TextEncoder().encode(s), (c) => String.fromCharCode(c)).join(""));
const same = (a, b) => typeof a === "string" && a.length === b.length && [...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS booking (id TEXT PRIMARY KEY, token TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  name TEXT NOT NULL, email TEXT NOT NULL, note TEXT, tz TEXT, status TEXT NOT NULL, hold_until INTEGER, amount INTEGER, currency TEXT,
  session_id TEXT, origin TEXT NOT NULL, reminded INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS booking_start ON booking (start_ms);
CREATE TABLE IF NOT EXISTS busy (start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS visitor_day (day TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, who))`);
    // Added later (older bookings keep theirs): a room, the ?ref=
    const cols = this.sql.exec("PRAGMA table_info(booking)").toArray().map((c) => c.name);
    for (const c of ["meeting_id", "ref"]) if (!cols.includes(c)) this.sql.exec(`ALTER TABLE booking ADD COLUMN ${c} TEXT`);
    this.feedToken();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    if (m === "GET" && p === "/") return bookingPage(CONFIG, this.paid());
    if (m === "GET" && p === "/api/slots") return json(await this.slots());
    if (m === "POST" && p === "/book") return this.book(request, url);
    if (m === "POST" && p === "/stripe/webhook") return this.webhook(request);
    let r = /^\/booking\/([a-z0-9]{12})(\/invite\.ics|\/cancel|\/release)?$/.exec(p);
    if (r) return this.booking(request, url, r[1], r[2] || "");
    r = /^\/calendar\/([a-z0-9]{32})\.ics$/.exec(p);
    if (m === "GET" && r && same(r[1], this.feedToken())) {
      const rows = this.sql.exec("SELECT * FROM booking WHERE status = 'confirmed' AND end_ms > ? ORDER BY start_ms", Date.now() - 30 * DAY).toArray();
      return new Response(feed(rows, CONFIG), { headers: { "content-type": "text/calendar;charset=utf-8", "cache-control": "no-store" } });
    }
    return message("Not found", "This page doesn't exist.", 404);
  }

  // Crons (openpolsia.json): release unpaid holds, read the busy times, send reminders
  async scheduled() {
    const now = Date.now();
    this.sql.exec("UPDATE booking SET status = 'expired', updated_ms = ? WHERE status = 'held' AND hold_until <= ?", now, now);
    await this.readBusy(true);
    const due = this.sql.exec("SELECT id FROM booking WHERE status = 'confirmed' AND reminded = 0 AND start_ms > ? AND start_ms <= ? AND start_ms - created_ms >= ?", now, now + DAY, DAY).toArray();
    for (const { id } of due) {
      this.sql.exec("UPDATE booking SET reminded = 1 WHERE id = ?", id);
      await this.notify(id, "reminder");
    }
    console.log(`${due.length} reminder(s) sent`);
  }

  paid() {
    return !!(CONFIG.price && CONFIG.price.amount > 0);
  }

  get(id) {
    return this.sql.exec("SELECT * FROM booking WHERE id = ?", id).toArray()[0];
  }

  setStatus(id, status) {
    this.sql.exec("UPDATE booking SET status = ?, hold_until = NULL, updated_ms = ? WHERE id = ?", status, Date.now(), id);
  }

  meta(key, value) {
    if (value !== undefined) this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  // The founder's private calendar feed: /calendar/<token>.ics
  feedToken() {
    return this.meta("feed_token") || this.meta("feed_token", newId(32));
  }

  // Times that are taken: bookings that keep their time, and busy times
  taken(now, except = "") {
    const rows = this.sql.exec(`SELECT start_ms, end_ms FROM booking WHERE ${ACTIVE} AND id != ? UNION ALL SELECT start_ms, end_ms FROM busy`, now, except).toArray();
    return rows.map((r) => [r.start_ms, r.end_ms]);
  }

  async slots() {
    await this.readBusy(false);
    const now = Date.now();
    const slots = freeSlots(CONFIG, this.taken(now), now).map((ms) => new Date(ms).toISOString());
    return { timeZone: CONFIG.timeZone, slotMinutes: CONFIG.slotMinutes, price: this.paid() ? CONFIG.price : null, slots };
  }

  // Busy times from the founder's secret iCal address, kept for BUSY_EVERY
  async readBusy(force) {
    const src = this.env.BUSY_ICAL_URL;
    if (!src || (!force && Date.now() - Number(this.meta("busy_at") || 0) < BUSY_EVERY)) return;
    const now = Date.now();
    try {
      const res = await fetch(src.replace(/^webcal:/i, "https:"), { headers: { accept: "text/calendar" } });
      if (!res.ok) throw new Error("the calendar answered " + res.status);
      const text = await res.text();
      if (!text.includes("BEGIN:VCALENDAR")) throw new Error("that address isn't an iCal feed");
      const busy = parseBusy(text, CONFIG.timeZone, now - DAY, now + (CONFIG.daysAhead + 2) * DAY);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM busy");
        for (const [a, z] of busy) this.sql.exec("INSERT INTO busy (start_ms, end_ms) VALUES (?, ?)", a, z);
        this.meta("busy_at", String(now));
      });
    } catch (e) {
      // Keep the last busy times; try again in a minute
      console.error("busy times not read: " + (e?.message || e));
      this.meta("busy_at", String(now - BUSY_EVERY + MIN));
    }
  }

  // At most PER_VISITOR_DAY bookings a day from one visitor (IP, hashed)
  async visitorAllowed(request) {
    const dayKey = new Date().toISOString().slice(0, 10);
    const salt = this.meta("salt") || this.meta("salt", newId(24));
    const ip = request.headers.get("cf-connecting-ip") || "";
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + dayKey + ip)))].slice(0, 12).join(".");
    this.sql.exec("DELETE FROM visitor_day WHERE day < ?", dayKey);
    this.sql.exec("INSERT INTO visitor_day (day, who, n) VALUES (?, ?, 0) ON CONFLICT DO NOTHING", dayKey, hash);
    return this.sql.exec("UPDATE visitor_day SET n = n + 1 WHERE day = ? AND who = ? AND n < ? RETURNING n", dayKey, hash, PER_VISITOR_DAY).toArray().length > 0;
  }

  // POST /book: JSON (the page) or a form; start is an ISO time from /api/slots
  async book(request, url) {
    const isJson = (request.headers.get("content-type") || "").includes("json");
    let f = {};
    try {
      f = isJson ? await request.json() : Object.fromEntries(await request.formData());
    } catch {}
    const fail = (text, status = 400) => (isJson ? json({ error: text }, status) : message("Booking", text, status));
    const start = Date.parse(String(f.start || ""));
    const name = String(f.name || "").trim().slice(0, 100);
    const email = String(f.email || "").trim().toLowerCase();
    const note = String(f.note || "").trim().slice(0, 1000);
    const tz = validZone(String(f.tz || "")) ? String(f.tz) : null;
    const ref = /^[\w-]{1,64}$/.test(String(f.ref || "")) ? String(f.ref) : null;
    if (!name) return fail("Please enter your name.");
    if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email)) return fail("Please enter a valid email address.");
    if (!Number.isFinite(start)) return fail("Please pick a time.");
    const paid = this.paid();
    if (paid && !this.env.STRIPE_KEY) {
      console.error('config.js has a price, but the app takes no payments: add "stripe" to openpolsia.json');
      return fail("Booking isn't open yet. Please try again later.", 503);
    }
    if (!(await this.visitorAllowed(request))) return fail("Too many bookings today. Please get in touch by email instead.", 429);
    await this.readBusy(false);
    const id = newId(12);
    const token = newId(24);
    // Checked and saved at once: no other booking can come in between
    const ok = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      if (!freeSlots(CONFIG, this.taken(now), now, start, start).includes(start)) return false;
      this.sql.exec(
        "INSERT INTO booking (id, token, start_ms, end_ms, name, email, note, tz, status, hold_until, amount, currency, origin, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, token, start, start + CONFIG.slotMinutes * MIN, name, email, note || null, tz,
        paid ? "held" : "confirmed", paid ? now + (PAY_MINUTES + 2) * MIN : null,
        paid ? CONFIG.price.amount : null, paid ? CONFIG.price.currency : null, url.origin, now, now
      );
      if (ref) this.sql.exec("UPDATE booking SET ref = ? WHERE id = ?", ref, id);
      return true;
    });
    if (!ok) return fail("Sorry, that time was just taken. Please pick another one.", 409);
    const link = `${url.origin}/booking/${id}?t=${token}`;
    if (!paid) {
      console.log(`booked ${id} at ${new Date(start).toISOString()}`);
      await this.room(id);
      await this.notify(id, "confirmed");
      return isJson ? json({ status: "confirmed", url: link }) : Response.redirect(link, 303);
    }
    const session = await this.stripe("POST", "/v1/checkout/sessions", {
      mode: "payment",
      customer_email: email,
      client_reference_id: id,
      "metadata[booking]": id,
      "payment_intent_data[metadata][booking]": id,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": CONFIG.price.currency,
      "line_items[0][price_data][unit_amount]": String(CONFIG.price.amount),
      "line_items[0][price_data][product_data][name]": `${CONFIG.title}, ${when(start, tz || CONFIG.timeZone)}`,
      expires_at: String(Math.floor(Date.now() / 1000) + PAY_MINUTES * 60 + 30),
      success_url: `${link}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${url.origin}/booking/${id}/release?t=${token}`
    });
    if (!session?.url) {
      this.setStatus(id, "expired");
      return fail("The payment couldn't start. Please try again in a minute.", 502);
    }
    this.sql.exec("UPDATE booking SET session_id = ? WHERE id = ?", session.id, id);
    console.log(`held ${id} at ${new Date(start).toISOString()} for payment`);
    return isJson ? json({ status: "held", checkout: session.url }) : Response.redirect(session.url, 303);
  }

  async stripe(method, path, params) {
    const res = await fetch(`https://${this.env.STRIPE_API_HOST}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.env.STRIPE_KEY}`, ...(params ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: params ? new URLSearchParams(params) : undefined
    });
    const out = await res.json().catch(() => null);
    if (!res.ok) console.error(`stripe ${method} ${path}: ${res.status} ${out?.error?.message || ""}`);
    return res.ok ? out : null;
  }

  // Stripe's events for the Checkout of a booking
  async webhook(request) {
    const body = await request.text();
    if (!(await stripeSigned(body, request.headers.get("stripe-signature"), this.env.STRIPE_WEBHOOK_SECRET))) return new Response("bad signature", { status: 400 });
    const event = JSON.parse(body);
    if (String(event.type).startsWith("checkout.session.")) await this.onCheckout(event.data?.object, event.type);
    return new Response("ok");
  }

  async onCheckout(s, type) {
    const b = this.get(s?.metadata?.booking || s?.client_reference_id || "");
    if (!b || (b.session_id && s.id !== b.session_id)) return;
    if (type === "checkout.session.expired" || type === "checkout.session.async_payment_failed") {
      if (b.status === "held" || b.status === "processing") this.setStatus(b.id, "expired");
      return;
    }
    const paid = type === "checkout.session.async_payment_succeeded" || s.payment_status === "paid";
    if (!paid) {
      // A bank payment that takes days: the time stays held
      if (b.status === "held" && s.status === "complete") this.setStatus(b.id, "processing");
      return;
    }
    if (!["held", "processing", "expired"].includes(b.status)) return;
    // Paid: confirmed, unless another booking took the time after the hold
    const ok = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const clash = this.sql.exec(`SELECT id FROM booking WHERE ${ACTIVE} AND id != ? AND start_ms < ? AND end_ms > ?`, now, b.id, b.end_ms, b.start_ms).toArray().length > 0;
      this.setStatus(b.id, clash ? "conflict" : "confirmed");
      return !clash;
    });
    if (!ok) console.error(`booking ${b.id} was paid after its time was taken: refund it or offer another time`);
    else await this.room(b.id);
    await this.notify(b.id, ok ? "confirmed" : "conflict");
  }

  // A confirmed booking's video room (config.js meet): kept on the booking
  async room(id) {
    const meetingId = await makeRoom(this.env, CONFIG, this.get(id));
    if (meetingId) this.sql.exec("UPDATE booking SET meeting_id = ? WHERE id = ? AND meeting_id IS NULL", meetingId, id);
  }

  // /booking/<id>?t=<token> and its .ics, cancel and release
  async booking(request, url, id, action) {
    const form = request.method === "POST" ? Object.fromEntries(await request.formData().catch(() => [])) : {};
    let b = this.get(id);
    const token = String(form.t || url.searchParams.get("t") || "");
    if (!b || !same(token, b.token)) return message("Not found", "This booking doesn't exist, or the link is incomplete.", 404);
    const base = `${url.origin}/booking/${id}`;
    if (action === "/invite.ics") {
      return new Response(invite(b, CONFIG), { headers: { "content-type": "text/calendar;charset=utf-8", "content-disposition": 'attachment; filename="booking.ics"' } });
    }
    if (action === "/release" && b.status === "held") {
      // Back from Checkout without paying: the time is free again
      await this.release(b);
      return Response.redirect(url.origin + "/", 303);
    }
    if (action === "/cancel" && request.method === "POST") {
      if (b.status === "held") await this.release(b);
      else if (this.cancellable(b)) {
        this.setStatus(id, "cancelled");
        console.log(`cancelled ${id}`);
        // Its room closes: the old invite can't reach the call any more
        if (b.meeting_id && this.env.MEET) await this.env.MEET.updateMeeting(b.meeting_id, { status: "INACTIVE" }).catch((e) => console.error(`room of ${id} stays open: ${e?.message || e}`));
        await this.notify(id, "cancelled");
      }
      return Response.redirect(`${base}?t=${b.token}`, 303);
    }
    // Back from Checkout: confirm now if the payment is through (the webhook may come later)
    if (b.status === "held" && b.session_id && url.searchParams.get("session_id") === b.session_id) {
      const s = await this.stripe("GET", `/v1/checkout/sessions/${b.session_id}`);
      if (s) await this.onCheckout(s, "checkout.session.completed");
      b = this.get(id);
    }
    return bookingView(b, CONFIG, base, this.cancellable(b));
  }

  cancellable(b) {
    return (b.status === "confirmed" || b.status === "processing") && b.start_ms - Date.now() > (CONFIG.cancelHours || 0) * 3600000;
  }

  // An unpaid hold ends: its Checkout is closed first, so it can't be paid later
  async release(b) {
    if (b.session_id && !(await this.stripe("POST", `/v1/checkout/sessions/${b.session_id}/expire`))) {
      const s = await this.stripe("GET", `/v1/checkout/sessions/${b.session_id}`);
      if (s?.status === "complete") return this.onCheckout(s, "checkout.session.completed");
      if (s?.status !== "expired") return;
    }
    if (this.get(b.id).status === "held") this.setStatus(b.id, "expired");
  }

  // Emails (env.RESEND_KEY): to the visitor, a copy to the founder
  async notify(id, kind) {
    const b = this.get(id);
    if (!this.env.RESEND_KEY || !b) return;
    const link = `${b.origin}/booking/${b.id}?t=${b.token}`;
    const room = kind === "confirmed" || kind === "reminder" ? roomLink(b, CONFIG) : null;
    const subject = { confirmed: "Booked", cancelled: "Cancelled", reminder: "Reminder", conflict: "Payment received, time taken" }[kind] + `: ${CONFIG.title}, ${when(b.start_ms, b.tz || CONFIG.timeZone)}`;
    const lines = [
      kind === "conflict" ? `Your payment came in after this time was taken. ${CONFIG.business} will contact you about another time or a refund.` : null,
      `${CONFIG.title} with ${CONFIG.business}`,
      when(b.start_ms, b.tz || CONFIG.timeZone),
      CONFIG.location,
      room ? `Join the call: ${room}` : null,
      "",
      kind === "cancelled" ? null : `Add it to your calendar: ${googleLink(b, CONFIG)}`,
      kind === "cancelled" ? null : `Or download the invite: ${b.origin}/booking/${b.id}/invite.ics?t=${b.token}`,
      `Your booking: ${link}`
    ];
    const attach = kind === "confirmed" || kind === "cancelled" ? invite(b, CONFIG) : null;
    await this.mail(b.email, subject, lines.filter((l) => l !== null).join("\n"), attach);
    if (CONFIG.ownerEmail && kind !== "reminder") {
      const who = `${b.name} <${b.email}>${b.note ? "\n\n" + b.note : ""}`;
      await this.mail(CONFIG.ownerEmail, `[${kind}] ${b.name}, ${when(b.start_ms, CONFIG.timeZone)}`, `${who}\n\n${when(b.start_ms, CONFIG.timeZone)}\n${room ? room + "\n" : ""}${link}`, attach, b.email);
    }
  }

  async mail(to, subject, text, ics, replyTo = CONFIG.ownerEmail) {
    const send = (withIcs) =>
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${this.env.RESEND_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: `${CONFIG.business} <onboarding@resend.dev>`,
          to: [to],
          subject,
          text,
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...(withIcs ? { attachments: [{ filename: "invite.ics", content: b64(ics), content_type: "text/calendar; method=REQUEST" }] } : {})
        })
      });
    try {
      let res = await send(!!ics);
      // No attachments taken: the links in the text have the invite
      if (ics && res.status === 422) res = await send(false);
      if (!res.ok) console.error(`email to ${to} not sent: ${res.status} ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      console.error(`email to ${to} not sent: ${e?.message || e}`);
    }
  }
}
```
