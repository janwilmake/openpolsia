# Booking app: settings and pages

Part of the booking app template (SKILL.md of this skill). Each block is one file of apps/book/, copied exactly. config.js holds the founder's facts; page.js holds every text a visitor reads (translate it there when the site isn't in English). The server is in template-server.md, the helpers in template-lib.md.

## apps/book/config.js

```js
// The booking page's settings. Change them with the founder, then deployApp.
export default {
  business: "Acme Studio", // shown on the page, in emails and invites
  // The emails' sender name is the company's name on the platform
  // The company's "Brand" document: its colors (hex), font stack and logo (https:// or /file); fontUrl: a web font's stylesheet, or ""
  brand: { ink: "#1d1d1f", paper: "#ffffff", primary: "#1d1d1f", accent: "#e8b04a", font: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif", logo: "", fontUrl: "" },
  title: "30-minute intro call",
  description: "A short call to see how we can help.",
  location: "Video call (the link follows by email)", // an address, a fixed meeting link, or a phone number
  ownerEmail: "", // the founder's address: organizer of the invites, gets a copy of every booking
  timeZone: "Europe/Amsterdam", // the founder's time zone (IANA name)
  slotMinutes: 30,
  bufferMinutes: 10, // kept free before and after every booking and busy time
  minNoticeHours: 12, // no bookings sooner than this
  daysAhead: 21,
  calendar: null, // true: the owner's own calendars (connected on their account page) block times and get each booking; someone else's: their email
  // Weekly hours in the founder's time zone; a day left out takes no bookings
  hours: {
    mon: ["09:00-12:00", "13:00-17:00"],
    tue: ["09:00-12:00", "13:00-17:00"],
    wed: ["09:00-12:00"],
    thu: ["09:00-12:00", "13:00-17:00"],
    fri: ["09:00-12:00"]
  },
  price: null, // paid bookings: { amount: 5000, currency: "eur" } (in cents)
  cancelHours: 24, // visitors can cancel online until this many hours before
  cancelNote: "", // the refund policy for paid bookings, in the founder's words
  meet: null // a video room per booking: { url: "<the meet app's address>" } and "meet": true in openpolsia.json
};
```

## apps/book/openpolsia.json

```json
{
  "stripe": { "webhook": "/stripe/webhook", "events": ["checkout.session.*"] },
  "crons": [{ "name": "bookings", "schedule": "0 * * * *" }]
}
```

## apps/book/page.js

```js
// The pages visitors see. All text is here: translate it to the site's
// language when needed. Times show in the visitor's own time zone.
import CONFIG from "./config.js";
import { googleLink, roomLink } from "./lib.js";

export const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const money = (p) => new Intl.NumberFormat("en", { style: "currency", currency: p.currency }).format(p.amount / 100);

export function when(ms, tz) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(ms);
}

// The look: the company's brand (config.js), checked so a typo can't break the page
const B = CONFIG.brand || {};
const hex = (v, d) => (/^#[0-9a-f]{3,8}$/i.test(v || "") ? v : d);
const href = (v) => (/^(https:\/\/|\/(?!\/))[^\s"'<>()\\]*$/.test(v || "") ? v : "");
const FONT = href(/^https:/.test(B.fontUrl || "") ? B.fontUrl : "");
const LOGO = href(B.logo) ? `<img class="logo" src="${esc(B.logo)}" alt="${esc(CONFIG.business)}">` : "";
const CSS = `:root{--ink:${hex(B.ink, "#1d1d1f")};--paper:${hex(B.paper, "#ffffff")};--primary:${hex(B.primary, "#1d1d1f")};--line:color-mix(in srgb,var(--ink) 16%,transparent)}
body{font-family:${/^[\w\s,'"-]{1,200}$/.test(B.font || "") ? B.font : "system-ui, sans-serif"};max-width:560px;margin:40px auto;padding:0 20px;color:var(--ink);background:var(--paper);line-height:1.5}
.logo{display:block;max-height:32px;max-width:200px;margin-bottom:24px}h1{font-size:26px;margin:0 0 4px}.muted{opacity:.7}.days{display:flex;gap:8px;overflow-x:auto;padding:8px 0}a{color:var(--primary)}
button,.btn{font:inherit;border:1px solid var(--line);background:none;border-radius:10px;padding:8px 12px;cursor:pointer;color:inherit;text-decoration:none;display:inline-block}
button.on,.primary{background:var(--primary);color:var(--paper);border-color:var(--primary)}.times{display:grid;grid-template-columns:repeat(auto-fill,minmax(90px,1fr));gap:8px;margin:12px 0}
input,textarea{font:inherit;color:inherit;background:none;width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--line);border-radius:10px;margin:4px 0 12px}
.box{border:1px solid var(--line);border-radius:14px;padding:16px;margin:16px 0}.err{color:#b00020}`;

const shell = (title, body, status = 200) =>
  new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${FONT ? `<link rel="stylesheet" href="${esc(FONT)}">` : ""}<style>${CSS}</style><body>${LOGO}${body}</body></html>`, {
    status,
    headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" }
  });

export const message = (title, text, status = 200) => shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">Back</a></p>`, status);

export function bookingPage(cfg, paid) {
  const price = paid ? ` · ${esc(money(cfg.price))}` : "";
  return shell(cfg.title + " · " + cfg.business, `<p class="muted">${esc(cfg.business)}</p><h1>${esc(cfg.title)}</h1>
<p>${esc(cfg.description)}</p><p class="muted">${cfg.slotMinutes} minutes${price} · ${esc(cfg.location)}</p>
<noscript><p class="err">Turn on JavaScript to pick a time.</p></noscript>
<p class="muted" id="zone"></p><div class="days" id="days"></div><div class="times" id="times"></div>
<form id="form" class="box" hidden><p id="picked"></p>
<label>Name<input name="name" required maxlength="100" autocomplete="name"></label>
<label>Email<input name="email" type="email" required maxlength="254" autocomplete="email"></label>
<label>Anything we should know? (optional)<textarea name="note" rows="3" maxlength="1000"></textarea></label>
<button class="primary" type="submit">${paid ? "Continue to payment" : "Book"}</button> <span class="err" id="err"></span></form>
<script>
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const $ = (id) => document.getElementById(id);
const day = (d) => d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
const time = (d) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
let start = null;
$("zone").textContent = "Times in your time zone (" + tz + ").";
async function load() {
  const r = await fetch("/api/slots");
  const slots = (await r.json()).slots.map((s) => new Date(s));
  const byDay = new Map();
  for (const s of slots) (byDay.get(day(s)) || byDay.set(day(s), []).get(day(s))).push(s);
  $("days").innerHTML = ""; $("times").innerHTML = ""; $("form").hidden = true;
  if (!byDay.size) $("times").textContent = "No free times right now. Please check back later.";
  for (const [label, list] of byDay) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = () => {
      for (const x of $("days").children) x.classList.toggle("on", x === b);
      $("times").innerHTML = "";
      for (const s of list) {
        const t = document.createElement("button");
        t.textContent = time(s);
        t.onclick = () => { start = s.toISOString(); for (const x of $("times").children) x.classList.toggle("on", x === t); $("picked").textContent = day(s) + ", " + time(s); $("form").hidden = false; };
        $("times").appendChild(t);
      }
    };
    $("days").appendChild(b);
  }
  $("days").firstChild && $("days").firstChild.click();
}
$("form").onsubmit = async (e) => {
  e.preventDefault();
  $("err").textContent = "";
  const f = Object.fromEntries(new FormData($("form")));
  const r = await fetch("/book", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...f, start, tz, ref: new URLSearchParams(location.search).get("ref") || "" }) });
  const j = await r.json().catch(() => ({}));
  if (j.checkout || j.url) return (location.href = j.checkout || j.url);
  $("err").textContent = j.error || "Something went wrong. Please try again.";
  if (r.status === 409) load();
};
load();
</script>`);
}

// A booking's own page (the link in its emails): status, calendar links, cancel
export function bookingView(b, cfg, base, canCancel) {
  const tz = b.tz || cfg.timeZone;
  const head = {
    confirmed: "You're booked",
    held: "Waiting for your payment",
    processing: "Your payment is on its way",
    cancelled: "This booking is cancelled",
    expired: "This time was released",
    conflict: "This time was taken meanwhile"
  }[b.status];
  const text = {
    confirmed: "A confirmation is on its way to " + b.email + ".",
    held: "The time is held for you for a few minutes while you pay.",
    processing: "Your booking is confirmed by email once the payment is through.",
    cancelled: "",
    expired: "The payment wasn't finished in time. You can pick a time again.",
    conflict: "Your payment came in after the time was taken. " + cfg.business + " will contact you about another time or a refund."
  }[b.status];
  const ics = base + "/invite.ics?t=" + encodeURIComponent(b.token);
  const room = b.status === "confirmed" ? roomLink(b, cfg) : null;
  const add =
    b.status === "confirmed"
      ? `${room ? `<p><a class="btn primary" href="${esc(room)}">Join the call</a></p>` : ""}<p><a class="btn" href="${esc(googleLink(b, cfg))}" target="_blank" rel="noopener">Add to Google Calendar</a> <a class="btn" href="${esc(ics)}">Download invite (.ics)</a></p>`
      : "";
  const cancel = canCancel
    ? `<form method="post" action="${esc(base + "/cancel")}" onsubmit="return confirm('Cancel this booking?')"><input type="hidden" name="t" value="${esc(b.token)}"><button type="submit">Cancel booking</button></form>${cfg.cancelNote && b.amount ? `<p class="muted">${esc(cfg.cancelNote)}</p>` : ""}`
    : b.status === "confirmed"
      ? `<p class="muted">To change or cancel, reply to the confirmation email.</p>`
      : "";
  return shell(head, `<p class="muted">${esc(cfg.business)}</p><h1>${esc(head)}</h1><p>${esc(text)}</p>
<div class="box"><b>${esc(cfg.title)}</b><br>${esc(when(b.start_ms, tz))}<br>${esc(cfg.location)}<br><span class="muted">${esc(b.name)} · ${esc(b.email)}</span></div>
${add}${cancel}<p><a href="/">Book another time</a></p>`);
}
```
