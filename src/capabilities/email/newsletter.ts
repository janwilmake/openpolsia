// Newsletter / list (research/email-from-apps.md, phase 3; wave 7 in
// Firmkit company files: research/tools-roi.md): "launch to your list".
//
// The list is on once the company has a postal address (updateCompany
// postalAddress: every newsletter's footer needs it). Before that a ticked
// box is only kept with the sign-up, as it always was.
//
// Sign-ups: a form that posts to /signup with a newsletter checkbox
// (name="newsletter", and its wording in name="consent") asks for consent.
// The app's own /signup (the signup-form recipe) calls the runtime's
// verifyHuman(request, token) and subscribe(request, {email, consent, form,
// ref}) (app-runtime.ts; older apps: handleSignup), which go to AppGateway
// (apps.ts) at LIST_API_HOST. /verify checks Cloudflare Turnstile where our
// widget is (an apps domain, live: never the founder's own domain) and
// answers a pass for this app; /subscribe takes that pass or a token (only
// for a ticked box on an apps domain with our widget) and asks the company
// DO for a pending subscriber.
// OpenPolsia sends the confirmation itself, a fixed email from the company
// address through app email (app-mail.ts: its limits, suppression, pause
// and breaker; in a preview too, with the preview's cap), so no app can
// skip the double opt-in. A confirmation that can't go now (a limit) is
// tried again from the alarm. Each address gets at most 3 confirmations a
// day across all companies, and none in the week after it unsubscribed. The
// subscriber confirms on our page (LIST_CONFIRM_PATH: a signed link, valid
// confirmDays, a button so link scanners don't confirm). Only confirmed
// subscribers are on the list. Stored as proof, without IP addresses: when
// consent was asked and confirmed, its wording, the form (its form field,
// else the page) and the source (?ref). No imported lists.
//
// Sending: the AI drafts (draftNewsletter, Markdown only: no html can hide
// the footer), sends a test to the founder (sendToList test), then
// sendToList makes a card ("newsletter", payload._action
// NEWSLETTER_SEND_ACTION): nothing goes out before the founder approves it.
// Approving queues at most the card's count of confirmed, not unsubscribed,
// not suppressed subscribers (a company's first newsletter at most
// firstSendMax); the company DO's alarm sends them in Resend batches, one a
// minute (perMinute), within the company's daily limit (by plan, half in
// its first 7 days) and all companies' (accountDaily). Each send starts
// with a slice (10%, at most 200) and waits 30 minutes; the rest goes only
// while the send's bounce and complaint rates stay under NEWSLETTER_PAUSE
// (checked again before every batch). Over them the send stops and the
// founder gets a card; really bad rates also pause the company's app
// email. Every email has the company's postal address in its footer, an
// Unsubscribe link and List-Unsubscribe with one-click POST (RFC 8058).
// Bounces and complaints come back through Resend's webhook (tag op_kind
// "newsletter") into app email's suppression list, not into app email's
// own pause counts; the circuit breaker counts them. A pause, the breaker,
// APP_MAIL_OFF or sendToList stop ends a send mid-way (sendToList again
// sends the rest, after a new approval).

import { requireDpa, requireDpaStrict } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import type { AppEnv, Tier } from "../hosting/app-serve";
import { recordDomain, recordRefused, recordSent } from "./mail-record";
import { euSender } from "./eu-mail";
import { singleAddress, reserveDailyCount, releaseDailyCount, dailyCount, mailIdentity, verifiedMailDomain, shortHash, resendSend } from "./mail";
import { addressKey, appMailOff, globalMail, sendSlot, countMailStat, displayName, NEWSLETTER_KIND, type AppMailAnswer, type AppMailEvent, type AppEmail } from "./app-mail";
import { reserveDailyAmount, releaseDailyAmount, reserveDailyLimit, capDay } from "../../platform/caps";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { appsBrandOf, brandOf, companyBrand, DEFAULT_BRAND, type Brand } from "../../platform/brand";
import { appAuthDoor } from "../hosting/app-auth";
import { parseAppHost, parseTrialAppHost } from "../hosting/company-host";
import { siteLabel } from "../../platform/hosts";
import { isServable } from "../domains/hostname";
import type { CustomDomainRow } from "../domains/domains";
import { CONSENT_CHARS, listDoor, turnstileKeys, turnstileRequired, verifyTurnstile, type SubscribeAnswer, type SubscribeInput } from "./list-door";
import { wrapUntrusted, tagSiteLinks, createCard, CARD_REJECTED, type CardActions, type CardActionDone, type CardActionFailed, type SiteRef } from "../../platform/cards";

/** The host an app's handleSignup posts a newsletter sign-up to; only
 *  AppGateway answers it (a private name: never a real fetch). */
export const LIST_API_HOST = "list.openpolsia.internal";
export const LIST_CONFIRM_PATH = "/list/confirm";
export const LIST_UNSUBSCRIBE_PATH = "/list/unsubscribe";
/** A newsletter card's action (cards.ts payload._action) */
export const NEWSLETTER_SEND_ACTION = "newsletter_send";
/** Newsletter email's op_app tag, and its line in the usage (op_kind
 *  NEWSLETTER_KIND tells it apart from an app of that name) */
export const NEWSLETTER_APP = "newsletter";

export const NEWSLETTER_LIMITS = {
  /** Newsletter email per company and UTC day, by plan */
  daily: { free: 100, paid: 5000 } as Record<Tier, number>,
  /** A company's first days: this share of its daily limit */
  newCompanyDays: 7,
  newCompanyShare: 0.5,
  /** All companies' newsletter email a day (the shared Resend account) */
  accountDaily: 20_000,
  /** One Resend batch per tick: at most this many emails (Resend's batch
   *  takes 100); in the company's first 7 days the young value */
  perMinute: 100,
  perMinuteYoung: 50,
  /** A company's first newsletter (none sent to the end before) goes to at
   *  most this many; the rest wait for the next approved send */
  firstSendMax: 500,
  /** Every send starts with a slice: this share of its recipients (at
   *  least 1, at most sliceMax), then waits sliceWaitMs for their bounces
   *  and complaints (sendReason) before the rest */
  sliceShare: 0.1,
  sliceMax: 200,
  sliceWaitMs: 30 * 60_000,
  tickMs: 60_000,
  /** Failed batches in a row before the newsletter stops */
  failuresBeforeStop: 5,
  /** Test copies to the founder per company and day */
  testsPerDay: 10,
  /** A confirm link is valid this long */
  confirmDays: 7,
  /** One confirmation email per address in this time (a repeat sign-up
   *  within it sends none) */
  confirmAgainMs: 24 * 3600_000,
  /** Confirmation emails per company per hour (sign-up bombing; app
   *  email's per-recipient limits apply too) */
  pendingPerHour: 30,
  /** Confirmation emails to one address a day, all companies together */
  confirmsPerAddressDay: 3,
  /** No confirmation to an address this long after it unsubscribed */
  unsubscribedCooldownMs: 7 * 86400_000,
  /** A confirmation that couldn't go: tried again this often, this many
   *  times, within a day of the sign-up */
  confirmRetryMs: 5 * 60_000,
  confirmTries: 5,
  confirmsPerTick: 5,
  subjectChars: 150,
  /** The Markdown, and the whole email's html (Gmail clips at ~102 KB, and
   *  the footer is last) */
  bodyBytes: 60 * 1024,
  emailBytes: 90 * 1024,
  previewChars: 280,
  consentChars: CONSENT_CHARS,
  /** Drafts kept (the oldest unsent ones go) */
  drafts: 20,
  postalChars: 300,
  recent: 10
};

/** When a send stops (its own sends since its approval; webhook events),
 *  and when it also pauses the company's app email. Rates, so a big list's
 *  normal few bounces don't stop it; Resend's own limits are 4% bounces
 *  and 0.08% complaints for the whole account. */
export const NEWSLETTER_PAUSE = {
  complaintRate: 0.001,
  complaintsMin: 2,
  bounceRate: 0.05,
  bouncesMin: 3,
  /** Really bad: the company's app email pauses too */
  severeComplaintRate: 0.005,
  severeComplaintsMin: 5,
  severeBounceRate: 0.1,
  severeBouncesMin: 20
};

const DAY_MS = 86400_000;
/** Line breaks and other control characters */
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const plural = (k: number) => (k === 1 ? "" : "s");

// ---------- The gateway's part (AppGateway, apps.ts) ----------

/** An app's handleSignup asking for the list. */
export function isListApiRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname.toLowerCase() === LIST_API_HOST;
  } catch {
    return false;
  }
}

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** How long verifyHuman's pass lets subscribe skip the token (a token
 *  works once at Cloudflare, so a form checked by verifyHuman can't send it
 *  again). A pass is for one address (verifyHuman's email) and is taken
 *  once (the company DO, as sign-in's tokens). */
export const HUMAN_PASS_MS = 10 * 60_000;
type ListCaller = { companyId: string; app: string; env: AppEnv; tier?: Tier };
const passText = (p: ListCaller, exp: number, email: string) => `human-pass\n${p.companyId}\n${p.app}\n${p.env}\n${exp}\n${email}`;
async function humanPass(secret: string, p: ListCaller, email: string, now = Date.now()): Promise<string> {
  const exp = now + HUMAN_PASS_MS;
  return `${exp}.${await sign(secret, passText(p, exp, email))}`;
}
/** A pass of this app for this address, not used before (taken now). */
async function takePass(env: Env, p: ListCaller, pass: unknown, email: string, now = Date.now()): Promise<boolean> {
  const secret = env.BETTER_AUTH_SECRET || "";
  const m = typeof pass === "string" ? pass.match(/^(\d{13})\.([A-Za-z0-9_-]{16,64})$/) : null;
  if (!m || !secret || !email) return false;
  const exp = Number(m[1]);
  if (exp < now || exp > now + HUMAN_PASS_MS) return false;
  if (!timingSafeEqual(m[2], await sign(secret, passText(p, exp, email)))) return false;
  try {
    return await appAuthDoor(env, p.companyId).appAuthConsume(`human-pass|${m[2]}`, exp);
  } catch (e) {
    console.error("list: pass not taken", String(e).slice(0, 120));
    return false;
  }
}

/** Whether a form's host is this company's: its address on an apps domain
 *  (any app, either environment) or an own domain of it that serves. The
 *  host comes from the app, which could name any: never trusted as is. */
async function companyHost(env: Env, companyId: string, host: string): Promise<boolean> {
  const h = host.split(":")[0];
  if (!h || !env.DB) return false;
  const app = parseAppHost(h) || parseTrialAppHost(h);
  const slug = app ? app.slug : siteLabel(h);
  try {
    if (slug) return !!(await env.DB.prepare(`SELECT 1 AS ok FROM "company" WHERE id = ? AND slug = ?`).bind(companyId, slug).first());
    const row = await env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(h, companyId).first<CustomDomainRow>();
    return !!row && isServable(row);
  } catch (e) {
    console.error("list: host not checked", String(e).slice(0, 120));
    return false;
  }
}

/** The runtime's calls (app-runtime.ts):
 *  - POST /verify {host, token, email?}: verifyHuman. {human: "ok", pass}
 *    when the Turnstile token passed (the pass: for subscribe of that
 *    email, once), "off" where our widget isn't (an own domain, a
 *    preview, no keys), "failed" otherwise.
 *  - POST /subscribe {email, newsletter: true, form, page, ref, consent,
 *    host, token | pass}: subscribe (and older apps' handleSignup), for a
 *    ticked newsletter box. Answers {newsletter: "pending" | "confirmed" |
 *    "off" | "robot" | "no-check" | "unavailable"}; the sign-up itself is
 *    never refused here.
 *  The host must be this company's (companyHost). Without a saved card (the
 *  free worker apps of #704) a pass for that email or a token that passes,
 *  so only on our apps domains; while our widget has no keys ("no-check")
 *  nothing is asked of the list. With a card, as before the keys existed:
 *  no token asked (old forms and handleSignup don't show the widget; the
 *  list's own limits hold), so turning Turnstile on changes nothing there. */
export async function handleListApi(request: Request, env: Env, p: ListCaller): Promise<Response> {
  const u = new URL(request.url);
  if (request.method !== "POST" || (u.pathname !== "/subscribe" && u.pathname !== "/verify")) return Response.json({ error: "Only POST /verify and /subscribe (verifyHuman and subscribe do it)." }, { status: 404 });
  const raw = await request.text().catch(() => "");
  if (raw.length > 16_384) return Response.json({ error: "too large" }, { status: 413 });
  let b: Record<string, unknown> = {};
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && !Array.isArray(j)) b = j;
  } catch {}
  const free = p.tier !== "paid";
  const host = clean(b.host, 255).toLowerCase();
  const token = typeof b.token === "string" ? b.token.trim() : "";
  if (u.pathname === "/verify") {
    // As on a static site: the preview (testAppWrite) isn't asked
    if (p.env === "preview" || !turnstileRequired(env, host)) return Response.json({ human: "off" });
    if (!(await companyHost(env, p.companyId, host))) return Response.json({ human: "failed" });
    if ((await verifyTurnstile(env, token, host)) !== "ok") return Response.json({ human: "failed" });
    const email = singleAddress(clean(b.email, 254))?.toLowerCase() || "";
    return Response.json({ human: "ok", ...(email ? { pass: await humanPass(env.BETTER_AUTH_SECRET || "", p, email) } : {}) });
  }
  if (b.newsletter !== true) return Response.json({ newsletter: "off" });
  const email = singleAddress(clean(b.email, 254));
  if (!email) return Response.json({ error: "Not a valid email address." }, { status: 400 });
  if (!(await companyHost(env, p.companyId, host))) return Response.json({ newsletter: "robot" });
  // Without a card: always a person's check, so no free app makes us mail
  // whoever it likes; none possible yet (no keys): nothing asked
  if (free) {
    if (!turnstileKeys(env, appsBrandOf(host.split(":")[0]) || DEFAULT_BRAND)) return Response.json({ newsletter: "no-check" });
    if (!(await takePass(env, p, b.pass, email.toLowerCase())) && (await verifyTurnstile(env, token, host)) !== "ok") return Response.json({ newsletter: "robot" });
  }
  const ref = clean(b.ref, 40).toLowerCase();
  try {
    const out = await listDoor(env, p.companyId).listSubscribe(p.app, p.env, {
      email,
      form: clean(b.form, 60) || null,
      page: clean(b.page, 200) || null,
      ref: /^[a-z0-9][a-z0-9._-]{0,39}$/.test(ref) ? ref : null,
      consent: clean(b.consent, NEWSLETTER_LIMITS.consentChars) || null
    });
    return Response.json({ newsletter: out.ok ? out.status : "unavailable" });
  } catch (e) {
    console.error("list subscribe failed", String(e).slice(0, 200));
    return Response.json({ newsletter: "unavailable" });
  }
}

// ---------- Signed links (confirm, unsubscribe) ----------

async function sign(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)))).slice(0, 32);
}
const confirmText = (companyId: string, env: AppEnv, email: string, t: number) => `list-confirm\n${companyId}\n${env}\n${addressKey(email)}\n${t}`;
const unsubscribeText = (companyId: string, email: string) => `list-unsubscribe\n${companyId}\n${addressKey(email)}`;

/** The confirm link of one sign-up (askedAt: when it was asked, ms). */
export async function confirmUrl(secret: string, origin: string, companyId: string, env: AppEnv, email: string, askedAt: number): Promise<string> {
  const a = singleAddress(email) || email;
  const q = new URLSearchParams({ c: companyId, a: b64url(new TextEncoder().encode(a)), e: env === "preview" ? "t" : "p", t: String(askedAt), s: await sign(secret, confirmText(companyId, env, a, askedAt)) });
  return `${origin}${LIST_CONFIRM_PATH}?${q}`;
}

/** A subscriber's unsubscribe link (the footer and List-Unsubscribe). */
export async function listUnsubscribeUrl(secret: string, origin: string, companyId: string, email: string): Promise<string> {
  const a = singleAddress(email) || email;
  const q = new URLSearchParams({ c: companyId, a: b64url(new TextEncoder().encode(a)), s: await sign(secret, unsubscribeText(companyId, a)) });
  return `${origin}${LIST_UNSUBSCRIBE_PATH}?${q}`;
}

function listPage(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head>
<body><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" }
  });
}

/** GET (a page with a button: link scanners only GET) and POST on
 *  LIST_CONFIRM_PATH and LIST_UNSUBSCRIBE_PATH. Null: not one of them. */
export async function handleListPage(request: Request, env: Env, now = Date.now()): Promise<Response | null> {
  const url = new URL(request.url);
  const confirm = url.pathname === LIST_CONFIRM_PATH;
  if (!confirm && url.pathname !== LIST_UNSUBSCRIBE_PATH) return null;
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  const companyId = url.searchParams.get("c") || "";
  const sig = url.searchParams.get("s") || "";
  let email = "";
  try {
    email = singleAddress(new TextDecoder().decode(fromB64url(url.searchParams.get("a") || "")));
  } catch {}
  const listEnv: AppEnv = url.searchParams.get("e") === "t" ? "preview" : "production";
  const t = Number(url.searchParams.get("t"));
  const bad = () => listPage(400, "Link not valid", "<p>This link isn't complete. Use the link from the email itself.</p>");
  if (!email || !/^[A-Za-z0-9-]{1,64}$/.test(companyId) || !env.BETTER_AUTH_SECRET) return bad();
  if (confirm && !(Number.isSafeInteger(t) && t > 0)) return bad();
  const expected = await sign(env.BETTER_AUTH_SECRET, confirm ? confirmText(companyId, listEnv, email, t) : unsubscribeText(companyId, email));
  if (!timingSafeEqual(sig, expected)) return bad();
  const company = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(companyId).first<{ name: string }>().catch(() => null);
  const from = company?.name ? escapeHtml(company.name) : "this sender";
  const who = escapeHtml(email);
  if (confirm) {
    if (now - t > NEWSLETTER_LIMITS.confirmDays * DAY_MS) return listPage(410, "Link expired", `<p>This link is older than ${NEWSLETTER_LIMITS.confirmDays} days. Sign up again on the website to get a new one.</p>`);
    if (request.method === "GET") {
      return listPage(200, "Confirm your subscription", `<p>Get email from ${from} at ${who}?</p><form method="post"><button type="submit">Confirm</button></form>`);
    }
    let out: { ok: true; already?: boolean } | { error: string };
    try {
      out = await listDoor(env, companyId).listConfirm(listEnv, email, t);
    } catch (e) {
      console.log("list confirm failed", String(e).slice(0, 120));
      return listPage(503, "Try again", "<p>That didn't work just now. Please try again in a minute.</p>");
    }
    if ("error" in out) return listPage(400, "Not confirmed", `<p>${escapeHtml(out.error)}</p>`);
    return listPage(200, "Subscribed", `<p>${who} is on ${from}'s list${out.already ? " (it already was)" : ""}. Every email has an Unsubscribe link.</p>`);
  }
  if (request.method === "GET") {
    return listPage(200, "Unsubscribe", `<p>Stop ${from}'s newsletter to ${who}?</p><form method="post"><button type="submit">Unsubscribe</button></form>`);
  }
  try {
    await listDoor(env, companyId).listUnsubscribe(email);
  } catch (e) {
    console.log("list unsubscribe failed", String(e).slice(0, 120));
    return listPage(503, "Try again", "<p>That didn't work just now. Please try again in a minute.</p>");
  }
  return listPage(200, "Unsubscribed", `<p>${who} won't get ${from}'s newsletter again.</p>`);
}

// ---------- Rendering ----------

function inline(s: string): string {
  // s is escaped already; links only to http(s) and mailto
  return s
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_m, text: string, href: string) => `<a href="${href}">${text}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** A small Markdown: headings, paragraphs, lists, bold, italic, code and
 *  links. Everything else is text (escaped): no html of the author's, so
 *  nothing can hide the footer. */
export function markdownToHtml(md: string): string {
  const out: string[] = [];
  for (const block of String(md).replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    const h = lines.length === 1 && lines[0].match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const n = h[1].length;
      out.push(`<h${n}>${inline(escapeHtml(h[2].trim()))}</h${n}>`);
    } else if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      out.push(`<ul>${lines.map((l) => `<li>${inline(escapeHtml(l.replace(/^\s*[-*]\s+/, "")))}</li>`).join("")}</ul>`);
    } else if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
      out.push(`<ol>${lines.map((l) => `<li>${inline(escapeHtml(l.replace(/^\s*\d+[.)]\s+/, "")))}</li>`).join("")}</ol>`);
    } else {
      out.push(`<p>${lines.map((l) => inline(escapeHtml(l.trim()))).join("<br>\n")}</p>`);
    }
  }
  return out.join("\n");
}

const markdownText = (md: string) => String(md).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)").replace(/\*\*([^*]+)\*\*/g, "$1").trim();

export interface Rendered {
  subject: string;
  html: string;
  text: string;
}

/** One newsletter email: the body (Markdown; links to the website tagged
 *  ?ref=newsletter), then the footer: why they get it, the company's name
 *  and postal address, and Unsubscribe (link text, never a raw URL in the
 *  html). */
export function renderNewsletter(n: { subject: string; body: string }, f: { name: string; postal: string; site: SiteRef; siteHost: string }, unsubscribe: string): Rendered {
  const tag = (s: string) => tagSiteLinks(s, f.site, "newsletter");
  const html =
    `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff"><div style="max-width:600px;margin:0 auto;padding:24px 16px;font:16px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111">\n` +
    tag(markdownToHtml(n.body)) +
    `\n<hr style="border:0;border-top:1px solid #ddd;margin:32px 0 12px">\n<p style="font-size:12px;line-height:1.5;color:#666">You get this email because you subscribed at ${escapeHtml(f.siteHost)}.<br>${escapeHtml(f.name)} · ${escapeHtml(f.postal)}<br><a href="${escapeHtml(unsubscribe)}" style="color:#666">Unsubscribe</a></p>\n</div></body></html>`;
  const text = `${tag(markdownText(n.body))}\n\n--\nYou get this email because you subscribed at ${f.siteHost}.\n${f.name} · ${f.postal}\nUnsubscribe: ${unsubscribe}\n`;
  return { subject: n.subject, html, text };
}

/** A clean postal address (one line), or why not. */
export function postalAddressOf(v: unknown): { address: string } | { error: string } {
  const s = String(v ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(", ")
    .replace(/\s+/g, " ")
    .trim();
  if (CONTROL.test(s)) return { error: "postalAddress: plain text, no control characters." };
  if (s.length < 10 || s.length > NEWSLETTER_LIMITS.postalChars || !/\d/.test(s) || !/[a-z]/i.test(s)) {
    return { error: `postalAddress: the company's full postal address (street and number, postcode, city, country), 10-${NEWSLETTER_LIMITS.postalChars} characters.` };
  }
  return { address: s };
}

// ---------- Resend batch ----------

type BatchAnswer = { ok: true; ids: string[] } | { ok: false; status: number; message: string };

/** One POST /emails/batch (up to 100 emails): the ids in order, or why not.
 *  Never throws: a network error is status 0. */
export async function resendBatch(apiKey: string, emails: Record<string, unknown>[], idempotencyKey: string): Promise<BatchAnswer> {
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey.slice(0, 256) },
      body: JSON.stringify(emails)
    });
  } catch (e) {
    return { ok: false, status: 0, message: String((e as Error)?.message || e).slice(0, 300) };
  }
  const text = await res.text().catch(() => "");
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (!res.ok) return { ok: false, status: res.status, message: String(j?.message || text || `HTTP ${res.status}`).slice(0, 500) };
  const data = Array.isArray(j?.data) ? j.data : [];
  return { ok: true, ids: emails.map((_e, i) => String(data[i]?.id || "")) };
}

/** A refusal about the emails themselves (an invalid address): not a
 *  busy, down or misconfigured service. */
const refusesEmails = (status: number) => status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 409 && status !== 429;

/** One email's outcome in a split batch: sent (its id), refused (Resend
 *  refused that email) or untried (the service failed before it). */
type EmailOutcome = { id: string } | "refused" | "untried";

/** A batch, split in halves while Resend refuses the emails themselves, so
 *  one bad address fails alone. { failed }: the service failed before
 *  anything went out. Each further request takes a sending slot. */
async function sendSplitting(apiKey: string, db: D1Database, emails: Record<string, unknown>[], key: string): Promise<{ outcomes: EmailOutcome[]; refused?: string } | { failed: string }> {
  const r = await resendBatch(apiKey, emails, key);
  if (r.ok) return { outcomes: r.ids.map((id) => ({ id })) };
  if (!refusesEmails(r.status)) return { failed: r.message };
  if (emails.length === 1) return { outcomes: ["refused"], refused: r.message };
  const half = Math.ceil(emails.length / 2);
  const parts: [Record<string, unknown>[], string][] = [
    [emails.slice(0, half), `${key}-a`],
    [emails.slice(half), `${key}-b`]
  ];
  const outcomes: EmailOutcome[] = [];
  let refused: string | undefined = r.message;
  for (const [part, k] of parts) {
    const sub = (await sendSlot(db)) ? await sendSplitting(apiKey, db, part, k) : { failed: "busy" };
    if ("failed" in sub) {
      // Nothing out yet: the whole batch is tried again; else the rest waits
      if (!outcomes.some((o) => typeof o === "object")) return sub;
      outcomes.push(...part.map(() => "untried" as const));
      continue;
    }
    outcomes.push(...sub.outcomes);
    if (sub.refused) refused = sub.refused;
  }
  return { outcomes, refused };
}

// ---------- The company DO's part ----------

export const LIST_SQL = `
  CREATE TABLE IF NOT EXISTS list_subscriber (
    env TEXT NOT NULL,
    address TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    app TEXT NOT NULL,
    form TEXT,
    page TEXT,
    source TEXT,
    consent TEXT,
    asked_at INTEGER NOT NULL,
    confirm_sent_at INTEGER,
    tries INTEGER NOT NULL DEFAULT 0,
    tried_at INTEGER,
    confirmed_at INTEGER,
    unsubscribed_at INTEGER,
    PRIMARY KEY (env, address)
  );
  CREATE INDEX IF NOT EXISTS list_subscriber_by_status ON list_subscriber (env, status);
  CREATE TABLE IF NOT EXISTS newsletter (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    format TEXT NOT NULL,
    body TEXT NOT NULL,
    hash TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    test_hash TEXT,
    test_at INTEGER,
    card_id TEXT,
    postal TEXT,
    approved_at INTEGER,
    finished_at INTEGER,
    total INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    next_at INTEGER,
    slice INTEGER NOT NULL DEFAULT 0,
    run_sent INTEGER NOT NULL DEFAULT 0,
    slice_at INTEGER,
    completed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS newsletter_send (
    newsletter TEXT NOT NULL,
    address TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL,
    resend_id TEXT,
    at INTEGER,
    PRIMARY KEY (newsletter, address)
  );
  CREATE INDEX IF NOT EXISTS newsletter_send_by_status ON newsletter_send (newsletter, status);
  CREATE INDEX IF NOT EXISTS newsletter_send_by_resend ON newsletter_send (resend_id);
`;

/** What the list needs from the company DO (CompanyApps). Suppression is
 *  read from app email's table (app_mail_suppression, same database). */
export interface ListHost {
  sql: any;
  env: Env;
  companyId: () => Promise<string>;
  tier: () => Promise<Tier>;
  evalCompany?: () => Promise<boolean>;
  /** App email's send (the confirmation goes through it, system: no
   *  "email": true needed) */
  sendMail: (app: string, env: AppEnv, email: AppEmail, idempotencyKey: string) => Promise<AppMailAnswer>;
  /** Live app email paused for this company (its reason) */
  paused: () => { reason: string } | null;
  /** Pause the company's live app email (a newsletter's really bad rates) */
  pauseAppMail: (reason: string) => void;
  /** Newsletter email sent, for the monthly budget */
  bill: (n: number) => void;
  /** Something waits for the alarm (a send, a confirmation to try again) */
  onQueued?: () => void;
  /** The website's address for links in the email (cards.ts SiteRef) */
  site: (slug: string) => SiteRef;
}

interface Facts {
  slug: string;
  name: string;
  createdAt: string | null;
  founderEmail: string | null;
  postal: string | null;
  brand: Brand;
}

export interface NewsletterRow {
  id: string;
  subject: string;
  format: string;
  body: string;
  hash: string;
  status: string;
  created_at: number;
  updated_at: number;
  test_hash: string | null;
  test_at: number | null;
  card_id: string | null;
  postal: string | null;
  approved_at: number | null;
  finished_at: number | null;
  total: number;
  failures: number;
  note: string | null;
  next_at: number | null;
  /** This send's first slice (0: none, or checked) */
  slice: number;
  /** Sent since this send was approved */
  run_sent: number;
  /** When the slice was out (its check comes sliceWaitMs later) */
  slice_at: number | null;
  /** When a send of it last went out to the end (the company's first
   *  newsletter is the one before any) */
  completed_at: number | null;
}

const SEND_RANK: Record<string, number> = { queued: 0, skipped: 1, sent: 1, failed: 2, delivered: 2, bounced: 3, complained: 4 };
/** Not on app email's suppression list (by the same address key) */
const NOT_SUPPRESSED = "NOT EXISTS (SELECT 1 FROM app_mail_suppression m WHERE m.address = s.address)";

export class CompanyList {
  private factsCache: { at: number; value: Facts } | null = null;

  constructor(private h: ListHost) {}

  private get sql() {
    return this.h.sql;
  }

  /** The company's name, slug, brand, age, postal address and the
   *  founder's address (D1, kept a minute). */
  async facts(fresh = false): Promise<Facts | null> {
    if (!fresh && this.factsCache && Date.now() - this.factsCache.at < 60_000) return this.factsCache.value;
    const id = await this.h.companyId();
    const row = await this.h.env.DB.prepare(`SELECT c.slug, c.name, c.created_at, c.postal_address, c.brand, u.email FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
      .bind(id)
      .first<{ slug: string; name: string; created_at: string | null; postal_address: string | null; brand: string | null; email: string | null }>();
    if (!row?.slug) return null;
    const value: Facts = {
      slug: row.slug,
      name: displayName(`${row.name || row.slug} <x@x.x>`) || row.slug,
      createdAt: row.created_at || null,
      founderEmail: singleAddress(String(row.email || "")) || null,
      postal: row.postal_address ? String(row.postal_address) : null,
      brand: brandOf(row.brand)
    };
    this.factsCache = { at: Date.now(), value };
    return value;
  }

  private origin(f: Facts) {
    return `https://${f.brand.siteDomain}`;
  }

  /** Today's limit for this company, and whether it is in its first days. */
  dailyLimit(tier: Tier, createdAt: string | null, now = Date.now()): { limit: number; young: boolean } {
    const L = NEWSLETTER_LIMITS;
    const base = L.daily[tier] ?? L.daily.free;
    const made = createdAt ? Date.parse(createdAt) : NaN;
    const young = Number.isFinite(made) && now - made < L.newCompanyDays * DAY_MS;
    return { limit: young ? Math.floor(base * L.newCompanyShare) : base, young };
  }

  /** Why no email may go now (APP_MAIL_OFF, the company's pause, the
   *  breaker), or null. Throws when the breaker can't be read. */
  private async blocked(now: number): Promise<string | null> {
    if (appMailOff(this.h.env)) return "email from apps is turned off on OpenPolsia for now";
    const p = this.h.paused();
    if (p) return `the company's email is paused (${p.reason})`;
    if ((await globalMail(this.h.env.DB, now)).breaker) return "email from apps is paused on OpenPolsia for all companies for now";
    return null;
  }

  // ----- Subscribers -----

  private subscriber(env: AppEnv, key: string): any {
    return [...this.sql.exec("SELECT * FROM list_subscriber WHERE env = ? AND address = ?", env, key)][0];
  }

  /** A sign-up asked for the newsletter: a pending subscriber, and its
   *  confirmation now or (a limit) from the alarm. Nothing when the list
   *  isn't on (no postal address), the address is confirmed already, a
   *  confirmation went out in the last confirmAgainMs, one waits to be
   *  tried again, or it unsubscribed in the last week. */
  async subscribe(app: string, env: AppEnv, input: SubscribeInput, now = Date.now()): Promise<SubscribeAnswer> {
    const email = singleAddress(String(input.email || ""));
    if (!email) return { ok: false, error: "Not a valid email address." };
    const facts = await this.facts().catch(() => null);
    if (!facts) return { ok: false, status: 503, error: "The list is unavailable right now." };
    if (!facts.postal) return { ok: true, status: "off" };
    const L = NEWSLETTER_LIMITS;
    const key = addressKey(email);
    const row = this.subscriber(env, key);
    if (row?.status === "confirmed") return { ok: true, status: "confirmed" };
    if (row?.status === "pending" && row.confirm_sent_at && now - Number(row.confirm_sent_at) < L.confirmAgainMs) return { ok: true, status: "pending" };
    if (row?.status === "pending" && !row.confirm_sent_at && Number(row.tries) < L.confirmTries && now - Number(row.asked_at) < DAY_MS) return { ok: true, status: "pending" };
    if (row?.status === "unsubscribed" && now - Number(row.unsubscribed_at || 0) < L.unsubscribedCooldownMs) return { ok: true, status: "pending" };
    this.sql.exec(
      `INSERT INTO list_subscriber (env, address, email, status, app, form, page, source, consent, asked_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(env, address) DO UPDATE SET email = excluded.email, status = 'pending', app = excluded.app, form = excluded.form, page = excluded.page, source = excluded.source, consent = excluded.consent,
         asked_at = excluded.asked_at, confirm_sent_at = NULL, tries = 0, tried_at = NULL, confirmed_at = NULL`,
      env,
      key,
      email,
      app,
      input.form || null,
      input.page || null,
      input.ref || null,
      input.consent || null,
      now
    );
    if ((await this.sendConfirmation(env, key, now)) === "later") this.h.onQueued?.();
    return { ok: true, status: "pending" };
  }

  /** One try of a pending sign-up's confirmation: sent, later (a limit; the
   *  alarm tries again) or given up (an address app email refuses). */
  private async sendConfirmation(env: AppEnv, key: string, now: number): Promise<"sent" | "later" | "gave-up"> {
    const L = NEWSLETTER_LIMITS;
    const row = this.subscriber(env, key);
    if (!row || row.status !== "pending" || row.confirm_sent_at) return "gave-up";
    const later = () => {
      this.sql.exec("UPDATE list_subscriber SET tries = tries + 1, tried_at = ? WHERE env = ? AND address = ?", now, env, key);
      return "later" as const;
    };
    const lastHour = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM list_subscriber WHERE confirm_sent_at > ?", now - 3600_000)][0] as any)?.n) || 0;
    if (lastHour >= L.pendingPerHour) return later();
    // One address, all companies: list bombing
    if (!(await reserveDailyLimit(this.h.env.DB, `list_confirm:${await shortHash(key)}`, L.confirmsPerAddressDay))) return later();
    const facts = await this.facts().catch(() => null);
    if (!facts) return later();
    const companyId = await this.h.companyId();
    const askedAt = Number(row.asked_at);
    const link = await confirmUrl(this.h.env.BETTER_AUTH_SECRET, this.origin(facts), companyId, env, row.email, askedAt);
    const name = facts.name;
    const answer = await this.h.sendMail(
      String(row.app),
      env,
      {
        to: row.email,
        subject: `Confirm your subscription to ${name}`,
        html:
          `<p>Please confirm that you want email from ${escapeHtml(name)} at this address.</p>` +
          `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;text-decoration:none;border-radius:6px">Confirm subscription</a></p>` +
          `<p style="color:#666;font-size:13px">If you didn't sign up, ignore this email: you won't hear from us. The link works for ${L.confirmDays} days.</p>`,
        text: `Please confirm that you want email from ${name} at this address:\n\n${link}\n\nIf you didn't sign up, ignore this email: you won't hear from us. The link works for ${L.confirmDays} days.\n`,
        fromName: name,
        rewritten: []
      },
      `list-confirm-${key}-${askedAt}`
    );
    if (answer.status === 200) {
      this.sql.exec("UPDATE list_subscriber SET confirm_sent_at = ?, tries = tries + 1, tried_at = ? WHERE env = ? AND address = ? AND asked_at = ?", now, now, env, key, askedAt);
      return "sent";
    }
    // Suppressed or not an address it takes: no use trying again
    if (answer.status === 422) {
      this.sql.exec("UPDATE list_subscriber SET tries = ?, tried_at = ? WHERE env = ? AND address = ?", L.confirmTries, now, env, key);
      return "gave-up";
    }
    return later();
  }

  /** Confirmations to try again: pending, none sent, tries left, asked in
   *  the last day, the last try confirmRetryMs ago. */
  private retryDue(now: number, limit: number): { env: AppEnv; address: string }[] {
    const L = NEWSLETTER_LIMITS;
    return [...this.sql.exec(
      "SELECT env, address FROM list_subscriber WHERE status = 'pending' AND confirm_sent_at IS NULL AND tries < ? AND asked_at > ? AND COALESCE(tried_at, 0) <= ? ORDER BY asked_at LIMIT ?",
      L.confirmTries,
      now - DAY_MS,
      now - L.confirmRetryMs,
      limit
    )] as { env: AppEnv; address: string }[];
  }

  /** The confirm link was used (its signature and age checked by the
   *  worker): only the latest link of a pending sign-up confirms; again is
   *  fine. */
  confirm(env: AppEnv, email: string, askedAt: number, now = Date.now()): { ok: true; already?: boolean } | { error: string } {
    const key = addressKey(singleAddress(email) || email);
    const row = this.subscriber(env, key);
    if (!row) return { error: "This sign-up isn't known (anymore). Sign up again on the website." };
    if (row.status === "confirmed") return { ok: true, already: true };
    if (Number(row.asked_at) !== Number(askedAt)) return { error: "A newer confirmation email replaced this one: use the link in the latest email." };
    if (row.status !== "pending") return { error: "You unsubscribed after this link was sent. Sign up again on the website to subscribe." };
    if (now - Number(askedAt) > NEWSLETTER_LIMITS.confirmDays * DAY_MS) return { error: "This link expired. Sign up again on the website." };
    this.sql.exec("UPDATE list_subscriber SET status = 'confirmed', confirmed_at = ? WHERE env = ? AND address = ? AND status = 'pending'", now, env, key);
    return { ok: true };
  }

  /** One click from the footer or the mail client: off the list (live). */
  unsubscribe(email: string, now = Date.now()): { ok: true } {
    const key = addressKey(singleAddress(email) || email);
    this.sql.exec("UPDATE list_subscriber SET status = 'unsubscribed', unsubscribed_at = ? WHERE env = 'production' AND address = ? AND status != 'unsubscribed'", now, key);
    return { ok: true };
  }

  /** Confirmed live subscribers a newsletter goes to: not unsubscribed,
   *  not suppressed, not sent this newsletter yet; the earliest first. */
  private recipients(newsletterId: string | null): { address: string; email: string }[] {
    return [...this.sql.exec(
      `SELECT s.address, s.email FROM list_subscriber s WHERE s.env = 'production' AND s.status = 'confirmed' AND ${NOT_SUPPRESSED}
         AND NOT EXISTS (SELECT 1 FROM newsletter_send n WHERE n.newsletter = ? AND n.address = s.address AND n.status != 'queued')
       ORDER BY s.confirmed_at, s.address`,
      newsletterId || ""
    )] as { address: string; email: string }[];
  }

  /** listSubscribers: counts by status and source, the newest (emails
   *  wrapped as untrusted), the newsletters, the setup. */
  async overview(host?: string): Promise<Record<string, unknown>> {
    const count = (env: string, status: string) => Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM list_subscriber WHERE env = ? AND status = ?", env, status)][0] as any)?.n) || 0;
    const confirmed = count("production", "confirmed");
    const sendable = Number(([...this.sql.exec(`SELECT COUNT(*) AS n FROM list_subscriber s WHERE s.env = 'production' AND s.status = 'confirmed' AND ${NOT_SUPPRESSED}`)][0] as any)?.n) || 0;
    const bySource = [...this.sql.exec(
      `SELECT COALESCE(source, '(none)') AS source, SUM(status = 'confirmed') AS confirmed, SUM(status = 'pending') AS pending, SUM(status = 'unsubscribed') AS unsubscribed
       FROM list_subscriber WHERE env = 'production' GROUP BY COALESCE(source, '(none)') ORDER BY confirmed DESC, pending DESC LIMIT 20`
    )].map((r: any) => ({ source: String(r.source), confirmed: Number(r.confirmed) || 0, pending: Number(r.pending) || 0, unsubscribed: Number(r.unsubscribed) || 0 }));
    const recent = [...this.sql.exec(
      "SELECT email, status, source, form, page, asked_at, confirmed_at FROM list_subscriber WHERE env = 'production' ORDER BY COALESCE(confirmed_at, asked_at) DESC LIMIT ?",
      NEWSLETTER_LIMITS.recent
    )] as any[];
    const lines = recent.map((r) =>
      [new Date(Number(r.confirmed_at || r.asked_at)).toISOString().slice(0, 16).replace("T", " "), String(r.status).padEnd(12), r.email, r.source ? `ref=${r.source}` : "", r.form ? `form=${r.form}` : r.page ? `page=${r.page}` : ""].filter(Boolean).join(" ")
    );
    const facts = await this.facts().catch(() => null);
    const brand = (host && appsBrandOf(host)) || facts?.brand || DEFAULT_BRAND;
    const keys = turnstileKeys(this.h.env, brand);
    const letters = [...this.sql.exec(
      `SELECT n.id, n.subject, n.status, n.total, n.test_at, n.note,
              (SELECT COUNT(*) FROM newsletter_send x WHERE x.newsletter = n.id AND x.status IN ('sent', 'delivered', 'bounced', 'complained')) AS sent,
              (SELECT COUNT(*) FROM newsletter_send x WHERE x.newsletter = n.id AND x.status = 'queued') AS queued
       FROM newsletter n ORDER BY n.updated_at DESC LIMIT 5`
    )].map((n: any) => ({
      id: n.id,
      subject: n.subject,
      status: n.status,
      ...(n.total ? { recipients: Number(n.total), sent: Number(n.sent) || 0, queued: n.status === "sending" ? Number(n.queued) || 0 : 0 } : {}),
      tested: !!n.test_at,
      ...(n.note ? { note: n.note } : {})
    }));
    return {
      list: { on: !!facts?.postal, confirmed, pending: count("production", "pending"), unsubscribed: count("production", "unsubscribed"), suppressed: confirmed - sendable, sendable },
      bySource,
      ...(lines.length ? { recent: wrapUntrusted("subscribers' addresses and form fields, newest first", lines.join("\n")) } : {}),
      previewTests: count("preview", "pending") + count("preview", "confirmed"),
      newsletters: letters,
      postalAddress: facts?.postal || null,
      turnstile: keys ? { siteKey: keys.siteKey, required: `for the newsletter checkbox on <slug>.${brand.appsDomain}` } : null,
      note:
        "Only people who ticked the newsletter box on a sign-up form and confirmed by email are on the list; there is no import." +
        (facts?.postal ? "" : " The list is off until the company's postal address is set (updateCompany postalAddress): until then a ticked box is only kept with the sign-up.")
    };
  }

  // ----- Drafts -----

  get(id: string): NewsletterRow | undefined {
    return [...this.sql.exec("SELECT * FROM newsletter WHERE id = ?", String(id))][0] as NewsletterRow | undefined;
  }

  /** draftNewsletter: a new draft, or a draft changed (its test counts no
   *  more). Markdown only. */
  async draft(input: { id?: string; subject?: string; markdown?: string }, now = Date.now()): Promise<{ newsletter: Record<string, unknown> } | { error: string }> {
    const L = NEWSLETTER_LIMITS;
    const subject = String(input.subject || "").trim();
    if (!subject) return { error: "subject is required." };
    if (CONTROL.test(subject) || subject.length > L.subjectChars) return { error: `subject: one line, at most ${L.subjectChars} characters.` };
    const body = typeof input.markdown === "string" ? input.markdown.trim() : "";
    if (!body) return { error: "markdown is required: the body, in Markdown." };
    if (new TextEncoder().encode(body).length > L.bodyBytes) return { error: `The body is at most ${L.bodyBytes / 1024} KB.` };
    if (/\{\{|\}\}/.test(subject + body)) return { error: "No {{placeholders}}: write the exact text (nothing is filled in per subscriber)." };
    // The whole email, footer included, stays under what Gmail shows unclipped
    const sample = renderNewsletter({ subject, body }, { name: "x".repeat(64), postal: "x".repeat(L.postalChars), site: "x".repeat(40), siteHost: "x".repeat(80) }, "https://x".padEnd(220, "x"));
    if (new TextEncoder().encode(sample.html).length > L.emailBytes) return { error: `The email would be over ${L.emailBytes / 1024} KB and get clipped (the Unsubscribe link is last): shorten it.` };
    const hash = await shortHash(`${subject}\nmarkdown\n${body}`);
    let id = input.id ? String(input.id) : "";
    if (id) {
      const n = this.get(id);
      if (!n) return { error: `No newsletter ${id} (listSubscribers shows them).` };
      if (n.status === "waiting") return { error: "A card for this newsletter waits for the founder: they reject it first, then it can change." };
      if (n.status === "sending" || n.status === "sent" || n.completed_at || n.total > 0) return { error: "This newsletter went out (or is going out): draft a new one." };
      this.sql.exec("UPDATE newsletter SET subject = ?, format = 'markdown', body = ?, hash = ?, updated_at = ? WHERE id = ?", subject, body, hash, now, id);
    } else {
      id = crypto.randomUUID();
      this.sql.exec("INSERT INTO newsletter (id, subject, format, body, hash, status, created_at, updated_at) VALUES (?, ?, 'markdown', ?, ?, 'draft', ?, ?)", id, subject, body, hash, now, now);
      this.sql.exec("DELETE FROM newsletter WHERE status = 'draft' AND id NOT IN (SELECT id FROM newsletter WHERE status = 'draft' ORDER BY updated_at DESC LIMIT ?)", L.drafts);
    }
    const n = this.get(id)!;
    return {
      newsletter: {
        id,
        subject,
        preview: this.preview(n),
        recipients: this.recipients(id).length,
        next: "sendNewsletter test {id} sends a test to the founder's own address; once they like it, sendNewsletter send {id} puts it in their approvals."
      }
    };
  }

  private preview(n: { body: string }): string {
    const t = markdownText(n.body).replace(/\s+/g, " ").trim();
    return t.length > NEWSLETTER_LIMITS.previewChars ? t.slice(0, NEWSLETTER_LIMITS.previewChars - 1) + "…" : t;
  }

  /** The email for one address, and its unsubscribe link. */
  private async renderFor(n: NewsletterRow, f: Facts, postal: string, email: string): Promise<Rendered & { unsubscribe: string }> {
    const companyId = await this.h.companyId();
    const site = this.h.site(f.slug);
    const siteHost = typeof site === "string" ? `${site}.${f.brand.appsDomain}` : site.domain || `${site.slug}.${site.sitesDomain || f.brand.appsDomain}`;
    const unsubscribe = await listUnsubscribeUrl(this.h.env.BETTER_AUTH_SECRET, this.origin(f), companyId, email);
    return { ...renderNewsletter(n, { name: f.name, postal, site, siteHost }, unsubscribe), unsubscribe };
  }

  private tags(companyId: string, env: AppEnv) {
    return [
      { name: "op_company", value: companyId },
      { name: "op_app", value: NEWSLETTER_APP },
      { name: "op_env", value: env },
      { name: "op_kind", value: NEWSLETTER_KIND }
    ];
  }

  /** sendToList test: one copy to the founder's own address, now. */
  async test(id: string, now = Date.now()): Promise<Record<string, unknown>> {
    const n = this.get(id);
    if (!n) return { error: `No newsletter ${id}.` };
    let why: string | null;
    try {
      why = await this.blocked(now);
    } catch {
      return { error: "Couldn't check the sending limits. Try again in a minute." };
    }
    if (why) return { error: `No test now: ${why}.` };
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Try again in a minute." };
    if (!f.founderEmail) return { error: "The founder's address isn't known." };
    if (!f.postal) return { error: "Every newsletter shows the company's postal address (the law asks for it): set it first with updateCompany postalAddress." };
    // A company that holds customer data: Resend only with a DPA (subprocessors.ts)
    const noDpa = await requireDpa(this.h.env.DB, await this.h.companyId(), "resend");
    if (noDpa) return { error: `No test: ${noDpa}` };
    if (!reserveDailyCount(this.sql, "newsletter_test", NEWSLETTER_LIMITS.testsPerDay)) return { error: `At most ${NEWSLETTER_LIMITS.testsPerDay} tests a day. Try again tomorrow.` };
    const r = await this.renderFor(n, f, f.postal, f.founderEmail);
    if (!(await this.h.evalCompany?.().catch(() => false))) {
      const companyId = await this.h.companyId();
      // An EU company's shared address: from its EU twin when that is on (eu-mail.ts)
      const identity = await euSender(this.h.env, companyId, f.slug, mailIdentity(f.slug, await verifiedMailDomain(this.h.env.DB, companyId), await companyBrand(this.h.env.DB, companyId)));
      const sent = await resendSend(this.h.env.RESEND_API_KEY, {
        from: `"${f.name}" <${identity.address}>`,
        to: [f.founderEmail],
        subject: `[Test] ${r.subject}`,
        html: r.html,
        text: r.text,
        ...(identity.replyTo ? { reply_to: identity.replyTo } : {}),
        tags: this.tags(companyId, "preview")
      });
      if (!sent.ok) {
        releaseDailyCount(this.sql, "newsletter_test");
        return { error: `The test wasn't sent: ${sent.message}` };
      }
      this.h.bill(1);
    }
    this.sql.exec("UPDATE newsletter SET test_hash = ?, test_at = ? WHERE id = ?", n.hash, now, id);
    return {
      tested: true,
      to: f.founderEmail,
      subject: `[Test] ${r.subject}`,
      recipients: this.recipients(id).length,
      next: "Ask the founder to read the test (links, the footer, how it looks on their phone). Then sendNewsletter send {id} puts it in their approvals; it goes out only when they approve it."
    };
  }

  /** Whether no newsletter of the company went out to the end yet. */
  private isFirst(): boolean {
    return ![...this.sql.exec("SELECT 1 FROM newsletter WHERE completed_at IS NOT NULL LIMIT 1")].length;
  }

  /** Who a send of this newsletter goes to now: the recipients (at most
   *  firstSendMax for a company's first newsletter, counting those it
   *  already reached; at most `max`), how many wait for a later send, and
   *  its first slice (0: one recipient, no wait). */
  private plan(id: string, max = Infinity): { list: { address: string; email: string }[]; all: number; count: number; later: number; slice: number } {
    const L = NEWSLETTER_LIMITS;
    const all = this.recipients(id);
    let cap = Math.min(all.length, max);
    if (this.isFirst()) {
      const reached = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status NOT IN ('queued', 'skipped')", id)][0] as any)?.n) || 0;
      cap = Math.max(0, Math.min(cap, L.firstSendMax - reached));
    }
    const list = all.slice(0, cap);
    const slice = Math.max(1, Math.min(Math.ceil(list.length * L.sliceShare), L.sliceMax));
    return { list, all: all.length, count: list.length, later: all.length - list.length, slice: slice < list.length ? slice : 0 };
  }

  /** sendToList: never sends. A card for the founder (made by makeCard),
   *  once a test of this exact version went to the founder. The checks and
   *  the card are one synchronous step (no await between): two calls can't
   *  both make one. */
  async requestCard(id: string, makeCard: (c: { title: string; body: string; payload: Record<string, unknown> }) => { card: { id: string } } | { error: string }): Promise<Record<string, unknown>> {
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Try again in a minute." };
    const tier = await this.h.tier();
    // From here on synchronous
    const n = this.get(id);
    if (!n) return { error: `No newsletter ${id} (listSubscribers shows them).` };
    if (n.status === "waiting") return { error: "Its card already waits for the founder (listApprovals)." };
    if (n.status === "sending") return { error: "It is being sent now (sendNewsletter stop {id} stops it)." };
    if (n.status === "sent" && !this.recipients(id).length) return { error: "It was sent to everyone on the list. Draft a new one for a next newsletter." };
    if (n.test_hash !== n.hash) return { error: "Send a test to the founder first: sendNewsletter test {id}. Then let them read it, and call sendNewsletter send {id} again." };
    if (!f.postal) return { error: "Every newsletter shows the company's postal address (the law asks for it): set it first with updateCompany postalAddress." };
    const p = this.h.paused();
    if (p) return { error: `The company's email is paused: ${p.reason}` };
    if ([...this.sql.exec("SELECT id FROM newsletter WHERE status IN ('waiting', 'sending') AND id != ?", id)].length) {
      return { error: "Another newsletter waits for the founder or is being sent: one at a time." };
    }
    const plan = this.plan(id);
    if (!plan.count) return { error: plan.all ? `A company's first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}, and this one did.` : "Nobody to send it to: the list has no confirmed subscribers (who haven't had it yet)." };
    const { count, later, slice } = plan;
    const { limit } = this.dailyLimit(tier, f.createdAt);
    const days = Math.ceil(count / limit);
    const wait = NEWSLETTER_LIMITS.sliceWaitMs / 60_000;
    const out = makeCard({
      title: `Newsletter: ${n.subject}`.slice(0, 120),
      body:
        `To ${count} confirmed subscriber${plural(count)} from ${f.name}'s address${days > 1 ? `, over ${days} days (${limit} a day)` : ""}. A test went to ${f.founderEmail}.` +
        (slice ? ` First ${slice}; the rest ${wait} minutes later, only if they don't bounce or complain.` : "") +
        (later ? ` A first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}: the other ${later} wait for the next approved send.` : ""),
      payload: { _action: NEWSLETTER_SEND_ACTION, newsletter: id, hash: n.hash, subject: n.subject, recipients: count, ...(later ? { later } : {}), preview: this.preview(n) }
    });
    if ("error" in out) return out;
    this.sql.exec("UPDATE newsletter SET status = 'waiting', card_id = ?, note = NULL, updated_at = ? WHERE id = ?", out.card.id, Date.now(), id);
    return {
      card: out.card.id,
      recipients: count,
      ...(slice ? { firstSlice: slice } : {}),
      ...(later ? { later, laterNote: `A company's first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}. The other ${later} wait: once this one is out, sendNewsletter send {id} again makes a card for them.` } : {}),
      waiting: true,
      note: `Nothing is sent yet: the card waits in the founder's approvals (listApprovals); it goes out once they approve it, there or by their yes to you (decideApproval approve).${slice ? ` Then ${slice} first, and the rest ${wait} minutes later if they don't bounce or complain.` : ""}`
    };
  }

  /** sendToList stop: the send in progress ends now; what went out stays
   *  out, the rest waits (sendToList again, after a new approval). */
  stopSend(id: string, now = Date.now()): Record<string, unknown> {
    const n = this.get(id);
    if (!n) return { error: `No newsletter ${id}.` };
    if (n.status === "waiting") return { error: "It isn't sending: its card waits for the founder (they reject it to drop it)." };
    if (n.status !== "sending") return { error: `It isn't being sent (it is ${n.status}).` };
    this.stop(id, `Stopped by the founder after ${n.run_sent} of this send.`, now);
    return { stopped: true, sent: Number(n.run_sent) || 0, note: "Nothing more goes out. sendNewsletter send {id} again makes a card for the rest." };
  }

  /** The founder-only card actions (decideCard's actions). */
  cardActions(): CardActions {
    return {
      [NEWSLETTER_SEND_ACTION]: (p) => this.approve(p),
      [NEWSLETTER_SEND_ACTION + CARD_REJECTED]: (p) => {
        // Back to what it was: sent to the end (nothing queued), stopped, or a draft
        this.sql.exec(
          `UPDATE newsletter SET status = CASE
             WHEN completed_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM newsletter_send s WHERE s.newsletter = newsletter.id AND s.status = 'queued') THEN 'sent'
             WHEN total > 0 THEN 'stopped' ELSE 'draft' END,
           card_id = NULL, note = 'The founder rejected the card.' WHERE id = ? AND status = 'waiting'`,
          String(p.newsletter || "")
        );
        return { result: "rejected" };
      }
    };
  }

  /** The founder approved: queue at most the card's count; the alarm sends. */
  private async approve(p: Record<string, unknown>, now = Date.now()): Promise<CardActionDone | CardActionFailed> {
    const id = String(p.newsletter || "");
    const n = this.get(id);
    if (!n || n.status !== "waiting") return { error: "This newsletter isn't waiting to be sent anymore.", close: true };
    if (n.hash !== p.hash) return { error: "The newsletter changed after this card was made: sendNewsletter send again.", close: true };
    let why: string | null;
    try {
      why = await this.blocked(now);
    } catch {
      return { error: "Couldn't check the sending limits. Approve again in a minute." };
    }
    if (why) return { error: `Not now: ${why}. Approve again later.` };
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Approve again in a minute." };
    if (!f.postal) return { error: "The company's postal address isn't set (updateCompany postalAddress): every newsletter shows it." };
    const tier = await this.h.tier();
    // From here on synchronous: the queue is this card's
    if (this.get(id)?.status !== "waiting") return { error: "This newsletter isn't waiting to be sent anymore.", close: true };
    const { list, all, slice } = this.plan(id, Math.max(0, Math.floor(Number(p.recipients) || 0)));
    if (!list.length) return { error: "Nobody left to send it to (no confirmed subscribers who haven't had it).", close: true };
    const later = all - list.length;
    // This send's queue only (what an earlier, stopped send left queued is redone)
    this.sql.exec("DELETE FROM newsletter_send WHERE newsletter = ? AND status = 'queued'", id);
    for (const r of list) this.sql.exec("INSERT INTO newsletter_send (newsletter, address, email, status) VALUES (?, ?, ?, 'queued') ON CONFLICT(newsletter, address) DO NOTHING", id, r.address, r.email);
    const total = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ?", id)][0] as any)?.n) || 0;
    this.sql.exec(
      "UPDATE newsletter SET status = 'sending', approved_at = ?, postal = ?, total = ?, failures = 0, note = NULL, next_at = ?, slice = ?, run_sent = 0, slice_at = NULL, updated_at = ? WHERE id = ?",
      now,
      f.postal,
      total,
      now,
      slice,
      now,
      id
    );
    this.h.onQueued?.();
    const { limit, young } = this.dailyLimit(tier, f.createdAt, now);
    const perMinute = young ? NEWSLETTER_LIMITS.perMinuteYoung : NEWSLETTER_LIMITS.perMinute;
    return {
      result:
        `Sending to ${list.length} subscriber${plural(list.length)}, ${perMinute} a minute${list.length > limit ? `, ${limit} a day` : ""}` +
        (slice ? `: first ${slice}, the rest ${NEWSLETTER_LIMITS.sliceWaitMs / 60_000} minutes later if they don't bounce or complain.` : ".") +
        (later ? ` ${later} more wait for the next approved send.` : "")
    };
  }

  /** Why a send should stop, from its own sends since `since` (the
   *  webhook's hard bounces and complaints), or null; severe: the
   *  company's app email pauses too (NEWSLETTER_PAUSE). */
  sendReason(id: string, since: number): { reason: string; severe: boolean } | null {
    const P = NEWSLETTER_PAUSE;
    const r = [...this.sql.exec(
      "SELECT COUNT(*) AS sent, SUM(status = 'bounced') AS bounced, SUM(status = 'complained') AS complained FROM newsletter_send WHERE newsletter = ? AND at >= ? AND status IN ('sent', 'delivered', 'bounced', 'complained', 'failed')",
      id,
      since
    )][0] as any;
    const sent = Number(r?.sent) || 0;
    const bounced = Number(r?.bounced) || 0;
    const complained = Number(r?.complained) || 0;
    if (!sent) return null;
    const pct = (k: number) => `${((100 * k) / sent).toFixed(1)}%`;
    const severe = (complained >= P.severeComplaintsMin && complained / sent >= P.severeComplaintRate) || (bounced >= P.severeBouncesMin && bounced / sent >= P.severeBounceRate);
    if (complained >= P.complaintsMin && complained / sent > P.complaintRate) {
      return { reason: `${complained} of ${sent} (${pct(complained)}) marked it as spam (the limit is ${P.complaintRate * 100}%).`, severe };
    }
    if (bounced >= P.bouncesMin && bounced / sent >= P.bounceRate) {
      return { reason: `${bounced} of ${sent} (${pct(bounced)}) bounced (the limit is ${P.bounceRate * 100}%).`, severe };
    }
    return null;
  }

  /** The send's rates are too high: stopped, and a card tells the founder
   *  why; really bad ones pause the company's app email too. */
  private async stopForRates(n: NewsletterRow, r: { reason: string; severe: boolean }, now: number) {
    this.stop(n.id, `Stopped after ${n.run_sent} of this send: ${r.reason} The rest didn't go out.`, now);
    if (r.severe) this.h.pauseAppMail(`a newsletter's ${r.reason}`);
    try {
      const f = await this.facts().catch(() => null);
      createCard(this.sql, this.h.site(f?.slug || ""), {
        kind: "other",
        title: `Newsletter stopped: ${n.subject}`.slice(0, 120),
        body: `It went to ${n.run_sent} subscribers only: ${r.reason} The rest didn't get it. Addresses that bounced or complained are off the list.${r.severe ? " Your apps' email is paused too." : ""} Check where the sign-ups come from (listSubscribers) before sending the rest (sendNewsletter send again, then your approval).`
      });
    } catch (e) {
      console.error("newsletter stop card failed", String(e).slice(0, 200));
    }
  }

  // ----- Sending (the company DO's alarm) -----

  /** When the alarm should come: the newsletter being sent, or a
   *  confirmation to try again; null when nothing waits. */
  nextAt(now = Date.now()): number | null {
    const r = [...this.sql.exec("SELECT next_at FROM newsletter WHERE status = 'sending' ORDER BY approved_at LIMIT 1")][0] as { next_at: number | null } | undefined;
    let at: number | null = r ? Number(r.next_at) || now : null;
    const L = NEWSLETTER_LIMITS;
    const c = [...this.sql.exec(
      "SELECT MIN(COALESCE(tried_at, 0)) AS t FROM list_subscriber WHERE status = 'pending' AND confirm_sent_at IS NULL AND tries < ? AND asked_at > ?",
      L.confirmTries,
      now - DAY_MS
    )][0] as { t: number | null } | undefined;
    if (c && c.t !== null && c.t !== undefined) {
      const due = Math.max(Number(c.t) + L.confirmRetryMs, now);
      at = at === null ? due : Math.min(at, due);
    }
    return at;
  }

  private stop(id: string, note: string, now: number) {
    this.sql.exec("UPDATE newsletter SET status = 'stopped', note = ?, next_at = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'", note, now, now, id);
  }
  private later(id: string, at: number, note: string | null, failures?: number) {
    this.sql.exec("UPDATE newsletter SET next_at = ?, note = ?, failures = COALESCE(?, failures) WHERE id = ?", at, note, failures ?? null, id);
  }

  /** The alarm: confirmations to try again, then one batch of the
   *  newsletter being sent when it is due. */
  async tick(now = Date.now()): Promise<void> {
    for (const r of this.retryDue(now, NEWSLETTER_LIMITS.confirmsPerTick)) {
      try {
        await this.sendConfirmation(r.env, r.address, now);
      } catch (e) {
        console.error("list confirmation retry failed", String(e).slice(0, 200));
      }
    }
    await this.sendBatch(now);
  }

  private async sendBatch(now: number): Promise<void> {
    const n = [...this.sql.exec("SELECT * FROM newsletter WHERE status = 'sending' ORDER BY approved_at LIMIT 1")][0] as NewsletterRow | undefined;
    if (!n || (n.next_at && n.next_at > now)) return;
    const L = NEWSLETTER_LIMITS;
    const id = n.id;
    const again = now + L.tickMs;
    // Claimed before any await: an alarm meanwhile finds it not due
    this.sql.exec("UPDATE newsletter SET next_at = ? WHERE id = ?", again, id);
    let why: string | null;
    try {
      why = await this.blocked(now);
    } catch {
      return this.later(id, again, "Waiting: the sending limits couldn't be checked.");
    }
    if (why) return this.stop(id, `Stopped: ${why}. sendNewsletter send again sends the rest, after a new approval.`, now);
    const f = await this.facts().catch(() => null);
    if (!f) return this.later(id, again, "Waiting: the company couldn't be read.");
    const postal = n.postal || f.postal;
    if (!postal) return this.stop(id, "Stopped: the company's postal address isn't set (updateCompany postalAddress).", now);
    // The first slice is out: the rest only after its window
    if (n.slice > 0 && n.run_sent >= n.slice) {
      const due = Number(n.slice_at || now) + L.sliceWaitMs;
      if (now < due) return this.later(id, due, n.note);
      this.sql.exec("UPDATE newsletter SET slice = 0, note = NULL WHERE id = ?", id);
      n.slice = 0;
    }
    // This send's bounces and complaints so far (the slice's, then every batch's)
    if (n.run_sent > 0) {
      const bad = this.sendReason(id, Number(n.approved_at) || 0);
      if (bad) return this.stopForRates(n, bad, now);
    }
    const tier = await this.h.tier();
    const { limit, young } = this.dailyLimit(tier, f.createdAt, now);
    const room = limit - dailyCount(this.sql, "newsletter");
    if (room <= 0) {
      const tomorrow = Date.parse(capDay(now + DAY_MS) + "T00:01:00Z");
      return this.later(id, tomorrow, `Waiting: today's limit of ${limit} newsletter emails is reached; the rest goes tomorrow.`);
    }
    const size = Math.min(room, young ? L.perMinuteYoung : L.perMinute, n.slice > 0 ? n.slice - n.run_sent : Infinity);
    // The next queued ones that are still on the list (and not suppressed)
    const picked = [...this.sql.exec(
      `SELECT q.address, q.email FROM newsletter_send q JOIN list_subscriber s ON s.env = 'production' AND s.address = q.address
       WHERE q.newsletter = ? AND q.status = 'queued' AND s.status = 'confirmed' AND ${NOT_SUPPRESSED} ORDER BY q.rowid LIMIT ?`,
      id,
      size
    )] as { address: string; email: string }[];
    // Queued ones that left the list meanwhile: skipped
    this.sql.exec(
      `UPDATE newsletter_send SET status = 'skipped', at = ? WHERE newsletter = ? AND status = 'queued'
         AND address NOT IN (SELECT s.address FROM list_subscriber s WHERE s.env = 'production' AND s.status = 'confirmed' AND ${NOT_SUPPRESSED})`,
      now,
      id
    );
    if (!picked.length) {
      const left = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status = 'queued'", id)][0] as any)?.n) || 0;
      if (!left) this.finish(id, now);
      else this.later(id, now, null);
      return;
    }
    // Places: all companies' newsletter email today, then this company's
    const day = capDay(now);
    if (!(await reserveDailyAmount(this.h.env.DB, "newsletter_all", picked.length, L.accountDaily, day))) {
      return this.later(id, now + 3600_000, "Waiting: OpenPolsia's newsletter sending for today is full; trying again in an hour.");
    }
    let taken = 0;
    while (taken < picked.length && reserveDailyCount(this.sql, "newsletter", limit)) taken++;
    const giveBack = async (k: number) => {
      for (let i = 0; i < Math.min(k, taken); i++) releaseDailyCount(this.sql, "newsletter");
      await releaseDailyAmount(this.h.env.DB, "newsletter_all", k, day);
    };
    if (taken < picked.length) {
      await giveBack(picked.length);
      return this.later(id, again, null);
    }
    const companyId = await this.h.companyId();
    // A company that holds customer data: Resend only with a DPA (subprocessors.ts)
    let noDpa: string | null;
    try {
      noDpa = await requireDpaStrict(this.h.env.DB, companyId, "resend");
    } catch {
      // Not read: tried again, never stopped on it
      await giveBack(picked.length);
      return this.later(id, again, "Waiting: the company's settings couldn't be read; trying again.");
    }
    if (noDpa) {
      await giveBack(picked.length);
      return this.stop(id, `Stopped: ${noDpa}`, now);
    }
    const dry = await this.h.evalCompany?.().catch(() => false);
    let outcomes: EmailOutcome[];
    let domain = "";
    if (dry) {
      outcomes = picked.map(() => ({ id: `dry-run-${crypto.randomUUID()}` }));
    } else {
      if (!(await sendSlot(this.h.env.DB))) {
        await giveBack(picked.length);
        return this.later(id, again, null);
      }
      // An EU company's shared address: from its EU twin when that is on (eu-mail.ts)
      const identity = await euSender(this.h.env, companyId, f.slug, mailIdentity(f.slug, await verifiedMailDomain(this.h.env.DB, companyId), await companyBrand(this.h.env.DB, companyId)));
      domain = recordDomain(f.slug, identity.address);
      const emails: Record<string, unknown>[] = [];
      for (const r of picked) {
        const out = await this.renderFor(n, f, postal, r.email);
        emails.push({
          from: `"${f.name}" <${identity.address}>`,
          to: [r.email],
          subject: out.subject,
          html: out.html,
          text: out.text,
          ...(identity.replyTo ? { reply_to: identity.replyTo } : {}),
          headers: { "List-Unsubscribe": `<${out.unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
          tags: this.tags(companyId, "production")
        });
      }
      // The same recipients give the same key (a retry after a lost answer
      // is sent once by Resend); other recipients never reuse it
      const key = `nl-${companyId}-${id}-${await shortHash(picked.map((r) => r.address).join("\n"))}`;
      const r = await sendSplitting(this.h.env.RESEND_API_KEY, this.h.env.DB, emails, key);
      if ("failed" in r) {
        await giveBack(picked.length);
        const failures = Number(n.failures || 0) + 1;
        console.log("newsletter batch refused", r.failed.slice(0, 200));
        if (failures >= L.failuresBeforeStop) return this.stop(id, `Stopped: the sending service refused ${failures} times (${r.failed.slice(0, 200)}). sendNewsletter send again sends the rest.`, now);
        return this.later(id, now + L.tickMs * failures, `Retrying: the sending service refused (${r.failed.slice(0, 200)}).`, failures);
      }
      outcomes = r.outcomes;
      if (r.refused) console.log("newsletter: resend refused an email", r.refused.slice(0, 200));
    }
    // Each one: sent with its id, failed (Resend refused that address), or
    // left queued (not tried: the service failed part-way)
    let ok = 0;
    picked.forEach((r, i) => {
      const o = outcomes[i] ?? "untried";
      if (typeof o === "object") {
        ok++;
        if (!dry) recordSent(this.sql, { resendId: o.id, kind: "newsletter", domain, to: r.email }, now);
        this.sql.exec("UPDATE newsletter_send SET status = 'sent', resend_id = ?, at = ? WHERE newsletter = ? AND address = ?", o.id || null, now, id, r.address);
      } else if (o === "refused") {
        this.sql.exec("UPDATE newsletter_send SET status = 'failed', at = ? WHERE newsletter = ? AND address = ?", now, id, r.address);
        recordRefused(this.sql, "newsletter", domain, now);
      }
    });
    if (picked.length - ok) await giveBack(picked.length - ok);
    if (!dry && ok) {
      this.h.bill(ok);
      await countMailStat(this.h.env.DB, "apps", "sent", now, ok, companyId).catch((e) => console.error("newsletter stat failed", String(e).slice(0, 200)));
    }
    const runSent = Number(n.run_sent || 0) + ok;
    this.sql.exec("UPDATE newsletter SET run_sent = ? WHERE id = ?", runSent, id);
    const left = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status = 'queued'", id)][0] as any)?.n) || 0;
    if (!left) return this.finish(id, now);
    if (n.slice > 0 && runSent >= n.slice) {
      this.sql.exec("UPDATE newsletter SET slice_at = ? WHERE id = ?", now, id);
      const at = new Date(now + L.sliceWaitMs).toISOString().slice(11, 16);
      return this.later(id, now + L.sliceWaitMs, `First ${runSent} sent; the other ${left} go at ${at} UTC if they don't bounce or complain.`, 0);
    }
    this.later(id, again, null, 0);
  }

  private finish(id: string, now: number) {
    this.sql.exec("UPDATE newsletter SET status = 'sent', next_at = NULL, finished_at = ?, completed_at = ?, note = NULL, updated_at = ? WHERE id = ? AND status = 'sending'", now, now, now, id);
  }

  /** Resend's webhook for a newsletter email: its status; a complaint
   *  also takes the subscriber off the list (app email suppresses it). */
  event(ev: AppMailEvent, now = Date.now()): void {
    if (!ev.newsletter || ev.env !== "production") return;
    const row = [...this.sql.exec("SELECT newsletter, address, status FROM newsletter_send WHERE resend_id = ?", String(ev.resendId))][0] as { newsletter: string; address: string; status: string } | undefined;
    const status = ev.type === "bounced" ? (ev.bounceType === "Permanent" ? "bounced" : "") : ev.type === "complained" ? "complained" : ev.type === "delivered" ? "delivered" : ev.type === "failed" ? "failed" : "";
    if (row && status && (SEND_RANK[status] || 0) > (SEND_RANK[row.status] || 0)) {
      this.sql.exec("UPDATE newsletter_send SET status = ? WHERE newsletter = ? AND address = ?", status, row.newsletter, row.address);
    }
    if (ev.type === "complained" && ev.to) this.unsubscribe(ev.to, now);
  }

  /** Company deleted. */
  destroy() {
    for (const t of ["list_subscriber", "newsletter", "newsletter_send"]) this.sql.exec(`DELETE FROM ${t}`);
  }
}
