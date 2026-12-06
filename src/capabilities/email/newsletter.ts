// Newsletter / list (research/email-from-apps.md, phase 3; wave 7 in
// research/tools-roi.md): "launch to your list".
//
// Sign-ups: a form that posts to /signup (handleSignup, app-runtime.ts)
// with a newsletter checkbox (name="newsletter") asks for consent. The
// runtime hands the address to AppGateway (apps.ts) at LIST_API_HOST, which
// checks Cloudflare Turnstile (when set up for the form's host) and asks the
// company DO to add a pending subscriber. OpenPolsia sends the confirmation
// itself, a fixed email from the company address through app email
// (app-mail.ts: its limits, suppression, pause and breaker; a preview copy
// to the founder in preview), so no app can skip the double opt-in. The
// subscriber confirms on our page (LIST_CONFIRM_PATH: a signed link, valid
// confirmDays, a button so link scanners don't confirm). Only confirmed
// subscribers are on the list. Stored as proof, without IP addresses: when
// consent was asked and confirmed, the form (its form field, else the
// page) and the source (?ref). No imported lists.
//
// Sending: the AI drafts (draftNewsletter), sends a test to the founder
// (sendToList test), then sendToList makes a card ("newsletter",
// payload._action NEWSLETTER_SEND_ACTION): nothing goes out before the
// founder approves it. Approving queues the confirmed, not unsubscribed,
// not suppressed subscribers; the company DO's alarm sends them in Resend
// batches, one batch a minute (perMinute), within the company's daily limit
// (by plan, half in its first 7 days) and all companies' (accountDaily).
// Each send starts with a slice (10%, at most 200) and waits 30 minutes:
// the rest goes only if the slice stays under app email's bounce and
// complaint limits; otherwise it stops and the founder gets a card. A
// company's first newsletter goes to at most 500 (firstSendMax).
// Every email has the company's postal address in its footer (refused
// without one: updateCompany postalAddress), an Unsubscribe link and
// List-Unsubscribe with one-click POST (RFC 8058). Bounces and complaints
// come back through Resend's webhook (op_app "newsletter") into app email's
// suppression list and the company's auto-pause; a pause, the circuit
// breaker or APP_MAIL_OFF stops a newsletter mid-way (sendToList again
// sends the rest, after a new approval).

import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import type { AppEnv, Tier } from "../hosting/app-serve";
import { singleAddress, reserveDailyCount, releaseDailyCount, dailyCount, mailIdentity, verifiedMailDomain, shortHash, resendSend } from "./mail";
import { addressKey, appMailOff, globalMail, sendSlot, countMailStat, displayName, APP_MAIL_PAUSE, type AppMailAnswer, type AppMailEvent, type AppEmail } from "./app-mail";
import { reserveDailyAmount, releaseDailyAmount, capDay } from "../../platform/caps";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { appsBrandOf, brandOf, DEFAULT_BRAND, type Brand } from "../../platform/brand";
import { wrapUntrusted, tagSiteLinks, createCard, CARD_REJECTED, type CardActions, type CardActionDone, type CardActionFailed, type SiteRef } from "../../platform/cards";

/** The host an app's handleSignup posts a newsletter sign-up to; only
 *  AppGateway answers it (a private name: never a real fetch). */
export const LIST_API_HOST = "list.openpolsia.internal";
export const LIST_CONFIRM_PATH = "/list/confirm";
export const LIST_UNSUBSCRIBE_PATH = "/list/unsubscribe";
/** A newsletter card's action (cards.ts payload._action) */
export const NEWSLETTER_SEND_ACTION = "newsletter_send";
/** Newsletter email's op_app tag, and its line in the usage */
export const NEWSLETTER_APP = "newsletter";
const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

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
   *  and complaints (sliceReason) before the rest */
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
  subjectChars: 150,
  bodyBytes: 200 * 1024,
  previewChars: 280,
  /** Drafts kept (the oldest unsent ones go) */
  drafts: 20,
  postalChars: 300,
  recent: 10
};

const DAY_MS = 86400_000;
/** Line breaks and other control characters */
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

// ---------- Turnstile ----------

/** The Turnstile widget for a brand's apps domain: TURNSTILE_SITE_KEY_<BRAND>
 *  and TURNSTILE_SECRET_KEY_<BRAND> when set, else TURNSTILE_SITE_KEY and
 *  TURNSTILE_SECRET_KEY (one widget for both apps domains). Null: off. */
export function turnstileKeys(env: Partial<Env>, brand: Brand = DEFAULT_BRAND): { siteKey: string; secret: string } | null {
  const e = env as Record<string, unknown>;
  const id = brand.id.toUpperCase();
  const site = String(e[`TURNSTILE_SITE_KEY_${id}`] || e.TURNSTILE_SITE_KEY || "").trim();
  const secret = String(e[`TURNSTILE_SECRET_KEY_${id}`] || e.TURNSTILE_SECRET_KEY || "").trim();
  return site && secret ? { siteKey: site, secret } : null;
}

/** Whether a sign-up on this host must carry a Turnstile token for the
 *  newsletter: the host is on a brand's apps domain (the widget's
 *  hostnames) and that brand's keys are set. Own domains aren't in the
 *  widget, so they rely on the limits. */
export function turnstileRequired(env: Partial<Env>, host: string): boolean {
  const brand = appsBrandOf(String(host || "").split(":")[0]);
  return !!brand && !!turnstileKeys(env, brand);
}

/** Cloudflare's answer to a token: "ok", "failed", or "off" when there is
 *  no secret to check it with. */
export async function verifyTurnstile(env: Partial<Env>, token: string, host: string): Promise<"ok" | "failed" | "off"> {
  const keys = turnstileKeys(env, appsBrandOf(String(host || "").split(":")[0]) || DEFAULT_BRAND);
  if (!keys) return "off";
  if (!token || token.length > 4096) return "failed";
  try {
    const body = new URLSearchParams({ secret: keys.secret, response: token });
    const res = await fetch(TURNSTILE_VERIFY, { method: "POST", body, signal: AbortSignal.timeout(5000) });
    const j = (await res.json().catch(() => null)) as { success?: boolean; hostname?: string } | null;
    if (!j?.success) return "failed";
    // A token solved on another site isn't this form's
    const h = String(host || "").split(":")[0].toLowerCase();
    if (h && j.hostname && String(j.hostname).toLowerCase() !== h) return "failed";
    return "ok";
  } catch {
    return "failed";
  }
}

// ---------- The gateway's part (AppGateway, apps.ts) ----------

export interface SubscribeInput {
  email: string;
  form?: string | null;
  page?: string | null;
  ref?: string | null;
}
export type SubscribeAnswer = { ok: true; status: "pending" | "confirmed" } | { ok: false; error: string; status?: number };

/** The company DO's door for the list (CompanyDO, RPC). */
export interface ListDoor {
  listSubscribe(app: string, env: AppEnv, input: SubscribeInput): Promise<SubscribeAnswer>;
  listConfirm(env: AppEnv, email: string, askedAt: number): Promise<{ ok: true; already?: boolean } | { error: string }>;
  listUnsubscribe(email: string): Promise<{ ok: true }>;
}
export function listDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): ListDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as ListDoor;
}

/** An app's handleSignup asking for the list. */
export function isListApiRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname.toLowerCase() === LIST_API_HOST;
  } catch {
    return false;
  }
}

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");

/** POST /subscribe from handleSignup: {email, newsletter, form, page, ref,
 *  host, token}. A Turnstile token is checked when given; without one the
 *  newsletter is refused where Turnstile is required. Answers
 *  {ok, turnstile, status} or {error: "turnstile"} (the form is refused). */
export async function handleListApi(request: Request, env: Env, p: { companyId: string; app: string; env: AppEnv }): Promise<Response> {
  const u = new URL(request.url);
  if (request.method !== "POST" || u.pathname !== "/subscribe") return Response.json({ error: "Only POST /subscribe (handleSignup does it)." }, { status: 404 });
  const raw = await request.text().catch(() => "");
  if (raw.length > 16_384) return Response.json({ error: "too large" }, { status: 413 });
  let b: Record<string, unknown> = {};
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && !Array.isArray(j)) b = j;
  } catch {}
  const host = clean(b.host, 255).toLowerCase();
  const token = typeof b.token === "string" ? b.token.trim() : "";
  const newsletter = b.newsletter === true;
  let turnstile: "ok" | "failed" | "off" | "missing" = "off";
  if (token) turnstile = await verifyTurnstile(env, token, host);
  else if (newsletter && turnstileRequired(env, host)) turnstile = "missing";
  if (turnstile === "failed" || turnstile === "missing") return Response.json({ error: "turnstile", turnstile }, { status: 400 });
  if (!newsletter) return Response.json({ ok: true, turnstile });
  const email = singleAddress(clean(b.email, 254));
  if (!email) return Response.json({ error: "Not a valid email address." }, { status: 400 });
  const ref = clean(b.ref, 40).toLowerCase();
  try {
    const out = await listDoor(env, p.companyId).listSubscribe(p.app, p.env, {
      email,
      form: clean(b.form, 60) || null,
      page: clean(b.page, 200) || null,
      ref: /^[a-z0-9][a-z0-9._-]{0,39}$/.test(ref) ? ref : null
    });
    return Response.json(out.ok ? { ok: true, turnstile, status: out.status } : { error: out.error }, { status: out.ok ? 200 : out.status || 400 });
  } catch (e) {
    console.error("list subscribe failed", String(e).slice(0, 200));
    return Response.json({ error: "The list is unavailable right now." }, { status: 503 });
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
 *  links. Everything else is text (escaped). */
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

/** Text of html for the plain part and the preview. */
export function htmlToText(html: string): string {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => `${text} (${href})`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[1-6]|li|div|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const markdownText = (md: string) => String(md).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)").replace(/\*\*([^*]+)\*\*/g, "$1").trim();

export interface Rendered {
  subject: string;
  html: string;
  text: string;
}

/** One newsletter email: the body (links to the website tagged
 *  ?ref=newsletter), then the footer: why they get it, the company's name
 *  and postal address, and Unsubscribe (link text, never a raw URL in the
 *  html). */
export function renderNewsletter(
  n: { subject: string; format: string; body: string },
  f: { name: string; postal: string; site: SiteRef; siteHost: string },
  unsubscribe: string
): Rendered {
  const bodyHtml = n.format === "html" ? n.body : markdownToHtml(n.body);
  const bodyText = n.format === "html" ? htmlToText(n.body) : markdownText(n.body);
  const tag = (s: string) => tagSiteLinks(s, f.site, "newsletter");
  const name = escapeHtml(f.name);
  const postal = escapeHtml(f.postal);
  const html =
    `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff"><div style="max-width:600px;margin:0 auto;padding:24px 16px;font:16px/1.55 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111">\n` +
    tag(bodyHtml) +
    `\n<hr style="border:0;border-top:1px solid #ddd;margin:32px 0 12px">\n<p style="font-size:12px;line-height:1.5;color:#666">You get this email because you subscribed at ${escapeHtml(f.siteHost)}.<br>${name} · ${postal}<br><a href="${escapeHtml(unsubscribe)}" style="color:#666">Unsubscribe</a></p>\n</div></body></html>`;
  const text = `${tag(bodyText)}\n\n--\nYou get this email because you subscribed at ${f.siteHost}.\n${f.name} · ${f.postal}\nUnsubscribe: ${unsubscribe}\n`;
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

/** One POST /emails/batch (up to 100 emails): the ids in order, or why not.
 *  Never throws: a network error is status 0. */
export async function resendBatch(apiKey: string, emails: Record<string, unknown>[], idempotencyKey: string): Promise<{ ok: true; ids: string[] } | { ok: false; status: number; message: string }> {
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
    asked_at INTEGER NOT NULL,
    confirm_sent_at INTEGER,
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

/** What the list needs from the company DO (CompanyApps). */
export interface ListHost {
  sql: any;
  env: Env;
  companyId: () => Promise<string>;
  tier: () => Promise<Tier>;
  evalCompany?: () => Promise<boolean>;
  /** App email's send (the confirmation goes through it, system: no
   *  "email": true needed) */
  sendMail: (app: string, env: AppEnv, email: AppEmail, idempotencyKey: string) => Promise<AppMailAnswer>;
  /** An address on app email's suppression list (bounced, complained, ...) */
  suppressed: (address: string) => boolean;
  /** Live app email paused for this company (its reason) */
  paused: () => { reason: string } | null;
  /** Newsletter email sent, for the monthly budget */
  bill: (n: number) => void;
  /** A newsletter was queued: the alarm should come now */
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

  // ----- Subscribers -----

  private subscriber(env: AppEnv, key: string): any {
    return [...this.sql.exec("SELECT * FROM list_subscriber WHERE env = ? AND address = ?", env, key)][0];
  }

  /** A sign-up asked for the newsletter: a pending subscriber and the
   *  confirmation email (none when already confirmed, or one was sent in
   *  the last confirmAgainMs). */
  async subscribe(app: string, env: AppEnv, input: SubscribeInput, now = Date.now()): Promise<SubscribeAnswer> {
    const email = singleAddress(String(input.email || ""));
    if (!email) return { ok: false, error: "Not a valid email address." };
    const key = addressKey(email);
    const row = this.subscriber(env, key);
    if (row?.status === "confirmed") return { ok: true, status: "confirmed" };
    if (row?.status === "pending" && row.confirm_sent_at && now - Number(row.confirm_sent_at) < NEWSLETTER_LIMITS.confirmAgainMs) return { ok: true, status: "pending" };
    const lastHour = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM list_subscriber WHERE confirm_sent_at > ?", now - 3600_000)][0] as any)?.n) || 0;
    if (lastHour >= NEWSLETTER_LIMITS.pendingPerHour) return { ok: false, status: 429, error: "Too many sign-ups right now. Please try again in an hour." };
    const facts = await this.facts().catch(() => null);
    if (!facts) return { ok: false, status: 503, error: "The list is unavailable right now." };
    this.sql.exec(
      `INSERT INTO list_subscriber (env, address, email, status, app, form, page, source, asked_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)
       ON CONFLICT(env, address) DO UPDATE SET email = excluded.email, status = 'pending', app = excluded.app, form = excluded.form, page = excluded.page, source = excluded.source, asked_at = excluded.asked_at, confirm_sent_at = NULL, confirmed_at = NULL`,
      env,
      key,
      email,
      app,
      input.form || null,
      input.page || null,
      input.ref || null,
      now
    );
    const companyId = await this.h.companyId();
    const link = await confirmUrl(this.h.env.BETTER_AUTH_SECRET, this.origin(facts), companyId, env, email, now);
    const name = facts.name;
    const answer = await this.h.sendMail(
      app,
      env,
      {
        to: email,
        subject: `Confirm your subscription to ${name}`,
        html:
          `<p>Please confirm that you want email from ${escapeHtml(name)} at this address.</p>` +
          `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;text-decoration:none;border-radius:6px">Confirm subscription</a></p>` +
          `<p style="color:#666;font-size:13px">If you didn't sign up, ignore this email: you won't hear from us. The link works for ${NEWSLETTER_LIMITS.confirmDays} days.</p>`,
        text: `Please confirm that you want email from ${name} at this address:\n\n${link}\n\nIf you didn't sign up, ignore this email: you won't hear from us. The link works for ${NEWSLETTER_LIMITS.confirmDays} days.\n`,
        fromName: name,
        rewritten: []
      },
      `list-confirm-${key}-${now}`
    );
    if (answer.status !== 200) return { ok: false, status: answer.status === 429 ? 429 : 503, error: String(answer.body.message || "The confirmation email couldn't be sent.") };
    this.sql.exec("UPDATE list_subscriber SET confirm_sent_at = ? WHERE env = ? AND address = ? AND asked_at = ?", now, env, key, now);
    return { ok: true, status: "pending" };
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
   *  not suppressed, not sent this newsletter yet. */
  private recipients(newsletterId: string | null): { address: string; email: string }[] {
    const rows = [...this.sql.exec(
      `SELECT s.address, s.email FROM list_subscriber s WHERE s.env = 'production' AND s.status = 'confirmed'
         AND NOT EXISTS (SELECT 1 FROM newsletter_send n WHERE n.newsletter = ? AND n.address = s.address AND n.status != 'queued')
       ORDER BY s.confirmed_at`,
      newsletterId || ""
    )] as { address: string; email: string }[];
    return rows.filter((r) => !this.h.suppressed(r.email));
  }

  /** listSubscribers: counts by status and source, the newest (emails
   *  wrapped as untrusted), the newsletters, the setup. */
  async overview(host?: string): Promise<Record<string, unknown>> {
    const count = (env: string, status: string) => Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM list_subscriber WHERE env = ? AND status = ?", env, status)][0] as any)?.n) || 0;
    const confirmed = count("production", "confirmed");
    const sendable = this.recipients(null).length;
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
    const letters = [...this.sql.exec("SELECT id, subject, status, total, test_at, approved_at, finished_at, note, updated_at FROM newsletter ORDER BY updated_at DESC LIMIT 5")].map((n: any) => this.letterView(n));
    return {
      list: { confirmed, pending: count("production", "pending"), unsubscribed: count("production", "unsubscribed"), suppressed: confirmed - sendable, sendable },
      bySource,
      ...(lines.length ? { recent: wrapUntrusted("subscribers' addresses and form fields, newest first", lines.join("\n")) } : {}),
      previewTests: count("preview", "pending") + count("preview", "confirmed"),
      newsletters: letters,
      postalAddress: facts?.postal || null,
      turnstile: keys ? { siteKey: keys.siteKey, required: `for the newsletter checkbox on <slug>.${brand.appsDomain}` } : null,
      note:
        "Only people who ticked the newsletter box on a sign-up form and confirmed by email are on the list; there is no import." +
        (facts?.postal ? "" : " Sending needs the company's postal address first: updateCompany postalAddress.")
    };
  }

  private letterView(n: any) {
    const sent = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status IN ('sent', 'delivered', 'bounced', 'complained')", n.id)][0] as any)?.n) || 0;
    const queued = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status = 'queued'", n.id)][0] as any)?.n) || 0;
    return {
      id: n.id,
      subject: n.subject,
      status: n.status,
      ...(n.total ? { recipients: Number(n.total), sent, queued } : {}),
      tested: !!n.test_at,
      ...(n.note ? { note: n.note } : {})
    };
  }

  // ----- Drafts -----

  get(id: string): NewsletterRow | undefined {
    return [...this.sql.exec("SELECT * FROM newsletter WHERE id = ?", String(id))][0] as NewsletterRow | undefined;
  }

  /** draftNewsletter: a new draft, or a draft changed (its test counts no
   *  more). */
  async draft(input: { id?: string; subject?: string; markdown?: string; html?: string }, now = Date.now()): Promise<{ newsletter: Record<string, unknown> } | { error: string }> {
    const L = NEWSLETTER_LIMITS;
    const subject = String(input.subject || "").trim();
    if (!subject) return { error: "subject is required." };
    if (CONTROL.test(subject) || subject.length > L.subjectChars) return { error: `subject: one line, at most ${L.subjectChars} characters.` };
    const md = typeof input.markdown === "string" && input.markdown.trim() ? input.markdown : "";
    const html = typeof input.html === "string" && input.html.trim() ? input.html : "";
    if (!!md === !!html) return { error: "Give the body as markdown or as html (one of them)." };
    const body = md || html;
    if (new TextEncoder().encode(body).length > L.bodyBytes) return { error: `The body is at most ${L.bodyBytes / 1024} KB.` };
    if (/\{\{|\}\}/.test(subject + body)) return { error: "No {{placeholders}}: write the exact text (nothing is filled in per subscriber)." };
    const format = md ? "markdown" : "html";
    const hash = await shortHash(`${subject}\n${format}\n${body}`);
    let id = input.id ? String(input.id) : "";
    if (id) {
      const n = this.get(id);
      if (!n) return { error: `No newsletter ${id} (listSubscribers shows them).` };
      if (n.status === "waiting") return { error: "A card for this newsletter waits for the founder: they reject it first, then it can change." };
      if (n.status === "sending" || n.status === "sent") return { error: "This newsletter went out (or is going out): draft a new one." };
      this.sql.exec("UPDATE newsletter SET subject = ?, format = ?, body = ?, hash = ?, updated_at = ? WHERE id = ?", subject, format, body, hash, now, id);
    } else {
      id = crypto.randomUUID();
      this.sql.exec("INSERT INTO newsletter (id, subject, format, body, hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)", id, subject, format, body, hash, now, now);
      this.sql.exec(
        "DELETE FROM newsletter WHERE status = 'draft' AND id NOT IN (SELECT id FROM newsletter WHERE status = 'draft' ORDER BY updated_at DESC LIMIT ?)",
        L.drafts
      );
    }
    const n = this.get(id)!;
    return {
      newsletter: {
        id,
        subject,
        format,
        preview: this.preview(n),
        recipients: this.recipients(id).length,
        next: "sendToList {id, test: true} sends a test to the founder's own address; once they like it, sendToList {id} puts it in their approvals."
      }
    };
  }

  private preview(n: { format: string; body: string }): string {
    const t = (n.format === "html" ? htmlToText(n.body) : markdownText(n.body)).replace(/\s+/g, " ").trim();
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

  /** sendToList test: one copy to the founder's own address, now. */
  async test(id: string, now = Date.now()): Promise<Record<string, unknown>> {
    const n = this.get(id);
    if (!n) return { error: `No newsletter ${id}.` };
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Try again in a minute." };
    if (!f.founderEmail) return { error: "The founder's address isn't known." };
    if (!f.postal) return { error: "Every newsletter shows the company's postal address (the law asks for it): set it first with updateCompany postalAddress." };
    if (!reserveDailyCount(this.sql, "newsletter_test", NEWSLETTER_LIMITS.testsPerDay)) return { error: `At most ${NEWSLETTER_LIMITS.testsPerDay} tests a day. Try again tomorrow.` };
    const r = await this.renderFor(n, f, f.postal, f.founderEmail);
    if (!(await this.h.evalCompany?.().catch(() => false))) {
      const companyId = await this.h.companyId();
      const identity = mailIdentity(f.slug, await verifiedMailDomain(this.h.env.DB, companyId));
      const sent = await resendSend(this.h.env.RESEND_API_KEY, {
        from: `"${f.name}" <${identity.address}>`,
        to: [f.founderEmail],
        subject: `[Test] ${r.subject}`,
        html: r.html,
        text: r.text,
        ...(identity.replyTo ? { reply_to: identity.replyTo } : {}),
        tags: [
          { name: "op_company", value: companyId },
          { name: "op_app", value: NEWSLETTER_APP },
          { name: "op_env", value: "preview" }
        ]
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
      next: "Ask the founder to read the test (links, the footer, how it looks on their phone). Then sendToList {id} puts it in their approvals; it goes out only when they approve."
    };
  }

  /** sendToList: never sends. A card for the founder (made by makeCard),
   *  once a test of this exact version went to the founder. */
  async requestCard(id: string, makeCard: (c: { title: string; body: string; payload: Record<string, unknown> }) => { card: { id: string } } | { error: string }): Promise<Record<string, unknown>> {
    const n = this.get(id);
    if (!n) return { error: `No newsletter ${id} (listSubscribers shows them).` };
    if (n.status === "waiting") return { error: "Its card already waits for the founder (pendingApprovals)." };
    if (n.status === "sending") return { error: "It is being sent now." };
    if (n.status === "sent" && !this.recipients(id).length) return { error: "It was sent to everyone on the list. Draft a new one for a next newsletter." };
    if (n.test_hash !== n.hash) return { error: "Send a test to the founder first: sendToList {id, test: true}. Then let them read it, and call sendToList {id} again." };
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Try again in a minute." };
    if (!f.postal) return { error: "Every newsletter shows the company's postal address (the law asks for it): set it first with updateCompany postalAddress." };
    const p = this.h.paused();
    if (p) return { error: `The company's email is paused: ${p.reason}` };
    const busy = [...this.sql.exec("SELECT id FROM newsletter WHERE status IN ('waiting', 'sending') AND id != ?", id)][0];
    if (busy) return { error: "Another newsletter waits for the founder or is being sent: one at a time." };
    const plan = this.plan(id);
    if (!plan.count) return { error: plan.all ? `A company's first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}, and this one did.` : "Nobody to send it to: the list has no confirmed subscribers (who haven't had it yet)." };
    const { count, later, slice } = plan;
    const tier = await this.h.tier();
    const { limit } = this.dailyLimit(tier, f.createdAt);
    const days = Math.ceil(count / limit);
    const preview = this.preview(n);
    const s = (k: number) => (k === 1 ? "" : "s");
    const wait = NEWSLETTER_LIMITS.sliceWaitMs / 60_000;
    const out = makeCard({
      title: `Newsletter: ${n.subject}`.slice(0, 120),
      body:
        `To ${count} confirmed subscriber${s(count)} from ${f.name}'s address${days > 1 ? `, over ${days} days (${limit} a day)` : ""}. A test went to ${f.founderEmail}.` +
        (slice ? ` First ${slice}; the rest ${wait} minutes later, only if they don't bounce or complain.` : "") +
        (later ? ` A first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}: the other ${later} wait for the next approved send.` : ""),
      payload: { _action: NEWSLETTER_SEND_ACTION, newsletter: id, hash: n.hash, subject: n.subject, recipients: count, ...(later ? { later } : {}), preview }
    });
    if ("error" in out) return out;
    this.sql.exec("UPDATE newsletter SET status = 'waiting', card_id = ?, note = NULL, updated_at = ? WHERE id = ?", out.card.id, Date.now(), id);
    return {
      card: out.card.id,
      recipients: count,
      ...(slice ? { firstSlice: slice } : {}),
      ...(later ? { later, laterNote: `A company's first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}. The other ${later} wait: once this one is out, sendToList {id} again makes a card for them.` } : {}),
      waiting: true,
      note: `Nothing is sent yet: the card waits in the founder's approvals (pendingApprovals); it goes out only when they approve it there.${slice ? ` Then ${slice} first, and the rest ${wait} minutes later if they don't bounce or complain.` : ""}`
    };
  }

  /** Whether no newsletter of the company went out to the end yet. */
  private isFirst(): boolean {
    return ![...this.sql.exec("SELECT 1 FROM newsletter WHERE completed_at IS NOT NULL LIMIT 1")].length;
  }

  /** Who a send of this newsletter goes to now: the recipients (at most
   *  firstSendMax for a company's first newsletter, counting those it
   *  already reached), how many wait for a later send, and its first slice
   *  (0: one recipient, no wait). */
  private plan(id: string): { list: { address: string; email: string }[]; all: number; count: number; later: number; slice: number } {
    const L = NEWSLETTER_LIMITS;
    const all = this.recipients(id);
    let cap = all.length;
    if (this.isFirst()) {
      const reached = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status NOT IN ('queued', 'skipped')", id)][0] as any)?.n) || 0;
      cap = Math.max(0, Math.min(cap, L.firstSendMax - reached));
    }
    const list = all.slice(0, cap);
    const slice = Math.max(1, Math.min(Math.ceil(list.length * L.sliceShare), L.sliceMax));
    return { list, all: all.length, count: list.length, later: all.length - list.length, slice: slice < list.length ? slice : 0 };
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

  /** The founder approved: queue the recipients; the alarm sends. */
  private async approve(p: Record<string, unknown>, now = Date.now()): Promise<CardActionDone | CardActionFailed> {
    const id = String(p.newsletter || "");
    const n = this.get(id);
    if (!n || n.status !== "waiting") return { error: "This newsletter isn't waiting to be sent anymore.", close: true };
    if (n.hash !== p.hash) return { error: "The newsletter changed after this card was made: sendToList again.", close: true };
    if (appMailOff(this.h.env)) return { error: "Email from apps is turned off on OpenPolsia for now. Approve again later." };
    const paused = this.h.paused();
    if (paused) return { error: `The company's email is paused: ${paused.reason}` };
    try {
      if ((await globalMail(this.h.env.DB, now)).breaker) return { error: "Email from apps is paused on OpenPolsia for all companies for now. Approve again later." };
    } catch {
      return { error: "Couldn't check the sending limits. Approve again in a minute." };
    }
    const f = await this.facts(true).catch(() => null);
    if (!f) return { error: "The company couldn't be read. Approve again in a minute." };
    if (!f.postal) return { error: "The company's postal address isn't set (updateCompany postalAddress): every newsletter shows it." };
    const { list, later, slice } = this.plan(id);
    if (!list.length) return { error: "Nobody left to send it to (no confirmed subscribers who haven't had it).", close: true };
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
    const tier = await this.h.tier();
    const { limit, young } = this.dailyLimit(tier, f.createdAt, now);
    const perMinute = young ? NEWSLETTER_LIMITS.perMinuteYoung : NEWSLETTER_LIMITS.perMinute;
    const s = (k: number) => (k === 1 ? "" : "s");
    return {
      result:
        `Sending to ${list.length} subscriber${s(list.length)}, ${perMinute} a minute${list.length > limit ? `, ${limit} a day` : ""}` +
        (slice ? `: first ${slice}, the rest ${NEWSLETTER_LIMITS.sliceWaitMs / 60_000} minutes later if they don't bounce or complain.` : ".") +
        (later ? ` ${later} more wait for the next approved send (a first newsletter goes to at most ${NEWSLETTER_LIMITS.firstSendMax}).` : "")
    };
  }

  /** Why the rest of a send shouldn't go, from its slice's hard bounces and
   *  complaints (the webhook's), or null: app email's own pause limits
   *  (APP_MAIL_PAUSE): its complaints; a bounce rate from bounceRateMinSends
   *  sends, else its 10-minute burst (the slice went out within minutes). */
  sliceReason(id: string, since: number): string | null {
    const P = APP_MAIL_PAUSE;
    const r = [...this.sql.exec(
      "SELECT COUNT(*) AS sent, SUM(status = 'bounced') AS bounced, SUM(status = 'complained') AS complained FROM newsletter_send WHERE newsletter = ? AND at >= ? AND status IN ('sent', 'delivered', 'bounced', 'complained', 'failed')",
      id,
      since
    )][0] as any;
    const sent = Number(r?.sent) || 0;
    const bounced = Number(r?.bounced) || 0;
    const complained = Number(r?.complained) || 0;
    if (complained >= P.complaints) return `${complained} of the first ${sent} marked it as spam (the limit is ${P.complaints - 1}).`;
    if (sent >= P.bounceRateMinSends ? bounced / sent >= P.bounceRate : bounced >= P.burstBounces) {
      return `${bounced} of the first ${sent} bounced (the limit is ${sent >= P.bounceRateMinSends ? `under ${P.bounceRate * 100}%` : `${P.burstBounces - 1}`}).`;
    }
    return null;
  }

  /** The slice failed its check: stopped, and a card tells the founder why. */
  private async stopAfterSlice(n: NewsletterRow, reason: string, now: number) {
    this.stop(n.id, `Stopped after the first ${n.run_sent}: ${reason} The rest didn't go out.`, now);
    try {
      const f = await this.facts().catch(() => null);
      createCard(this.sql, this.h.site(f?.slug || ""), {
        kind: "other",
        title: `Newsletter stopped: ${n.subject}`.slice(0, 120),
        body: `It went to the first ${n.run_sent} subscribers only: ${reason} The rest didn't get it. Addresses that bounced or complained are off the list. Check where the sign-ups come from (listSubscribers) before sending the rest (sendToList again, then your approval).`
      });
    } catch (e) {
      console.error("newsletter stop card failed", String(e).slice(0, 200));
    }
  }

  // ----- Sending (the company DO's alarm) -----

  /** When the alarm should come for the newsletter being sent, or null. */
  nextAt(): number | null {
    const r = [...this.sql.exec("SELECT next_at FROM newsletter WHERE status = 'sending' ORDER BY approved_at LIMIT 1")][0] as { next_at: number | null } | undefined;
    return r ? Number(r.next_at) || Date.now() : null;
  }

  private stop(id: string, note: string, now: number) {
    this.sql.exec("UPDATE newsletter SET status = 'stopped', note = ?, next_at = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'", note, now, now, id);
  }
  private later(id: string, at: number, note: string | null, failures?: number) {
    this.sql.exec("UPDATE newsletter SET next_at = ?, note = ?, failures = COALESCE(?, failures) WHERE id = ?", at, note, failures ?? null, id);
  }

  /** One batch of the newsletter being sent, when it is due. */
  async tick(now = Date.now()): Promise<void> {
    const n = [...this.sql.exec("SELECT * FROM newsletter WHERE status = 'sending' ORDER BY approved_at LIMIT 1")][0] as NewsletterRow | undefined;
    if (!n || (n.next_at && n.next_at > now)) return;
    const L = NEWSLETTER_LIMITS;
    const id = n.id;
    const again = now + L.tickMs;
    if (appMailOff(this.h.env)) return this.stop(id, "Stopped: email from apps is turned off on OpenPolsia. sendToList again sends the rest, after a new approval.", now);
    const paused = this.h.paused();
    if (paused) return this.stop(id, `Stopped: the company's email is paused (${paused.reason}). sendToList again sends the rest once it is back on.`, now);
    try {
      if ((await globalMail(this.h.env.DB, now)).breaker) return this.stop(id, "Stopped: email from apps is paused on OpenPolsia for all companies. sendToList again sends the rest later.", now);
    } catch {
      return this.later(id, again, "Waiting: the sending limits couldn't be checked.");
    }
    const f = await this.facts().catch(() => null);
    if (!f) return this.later(id, again, "Waiting: the company couldn't be read.");
    const postal = n.postal || f.postal;
    if (!postal) return this.stop(id, "Stopped: the company's postal address isn't set (updateCompany postalAddress).", now);
    // The first slice is out: the rest only after its window, and only when it stayed clean
    if (n.slice > 0 && n.run_sent >= n.slice) {
      const due = Number(n.slice_at || now) + L.sliceWaitMs;
      if (now < due) return this.later(id, due, n.note);
      const reason = this.sliceReason(id, Number(n.approved_at) || 0);
      if (reason) return this.stopAfterSlice(n, reason, now);
      this.sql.exec("UPDATE newsletter SET slice = 0, note = NULL WHERE id = ?", id);
      n.slice = 0;
    }
    const tier = await this.h.tier();
    const { limit, young } = this.dailyLimit(tier, f.createdAt, now);
    const room = limit - dailyCount(this.sql, "newsletter");
    if (room <= 0) {
      const tomorrow = Date.parse(capDay(now + DAY_MS) + "T00:01:00Z");
      return this.later(id, tomorrow, `Waiting: today's limit of ${limit} newsletter emails is reached; the rest goes tomorrow.`);
    }
    const size = Math.min(room, young ? L.perMinuteYoung : L.perMinute, n.slice > 0 ? n.slice - n.run_sent : Infinity);
    // The next queued ones that are still on the list
    const picked: { address: string; email: string }[] = [];
    const rows = [...this.sql.exec("SELECT address, email FROM newsletter_send WHERE newsletter = ? AND status = 'queued' ORDER BY rowid LIMIT ?", id, size * 2)] as { address: string; email: string }[];
    for (const r of rows) {
      if (picked.length >= size) break;
      const s = this.subscriber("production", r.address);
      if (!s || s.status !== "confirmed" || this.h.suppressed(r.email)) {
        this.sql.exec("UPDATE newsletter_send SET status = 'skipped', at = ? WHERE newsletter = ? AND address = ?", now, id, r.address);
        continue;
      }
      picked.push(r);
    }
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
    const giveBack = async () => {
      for (let i = 0; i < taken; i++) releaseDailyCount(this.sql, "newsletter");
      await releaseDailyAmount(this.h.env.DB, "newsletter_all", picked.length, day);
    };
    if (taken < picked.length) {
      await giveBack();
      return this.later(id, again, null);
    }
    const companyId = await this.h.companyId();
    const dry = await this.h.evalCompany?.().catch(() => false);
    let ids: string[];
    if (dry) {
      ids = picked.map(() => `dry-run-${crypto.randomUUID()}`);
    } else {
      if (!(await sendSlot(this.h.env.DB))) {
        await giveBack();
        return this.later(id, again, null);
      }
      const identity = mailIdentity(f.slug, await verifiedMailDomain(this.h.env.DB, companyId));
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
          tags: [
            { name: "op_company", value: companyId },
            { name: "op_app", value: NEWSLETTER_APP },
            { name: "op_env", value: "production" }
          ]
        });
      }
      const key = `nl-${companyId}-${id}-${await shortHash(picked.map((r) => r.address).join("\n"))}`;
      const r = await resendBatch(this.h.env.RESEND_API_KEY, emails, key);
      if (!r.ok) {
        await giveBack();
        const failures = Number(n.failures || 0) + 1;
        console.log("newsletter batch refused", r.status, r.message.slice(0, 200));
        if (failures >= L.failuresBeforeStop) return this.stop(id, `Stopped: the sending service refused ${failures} times (${r.message.slice(0, 200)}). sendToList again sends the rest.`, now);
        return this.later(id, now + L.tickMs * failures, `Retrying: the sending service refused (${r.message.slice(0, 200)}).`, failures);
      }
      ids = r.ids;
    }
    picked.forEach((r, i) => this.sql.exec("UPDATE newsletter_send SET status = 'sent', resend_id = ?, at = ? WHERE newsletter = ? AND address = ?", ids[i] || null, now, id, r.address));
    if (!dry) {
      this.h.bill(picked.length);
      await countMailStat(this.h.env.DB, "apps", "sent", now, picked.length).catch((e) => console.error("newsletter stat failed", String(e).slice(0, 200)));
    }
    const runSent = Number(n.run_sent || 0) + picked.length;
    this.sql.exec("UPDATE newsletter SET run_sent = ? WHERE id = ?", runSent, id);
    const left = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM newsletter_send WHERE newsletter = ? AND status = 'queued'", id)][0] as any)?.n) || 0;
    if (!left) return this.finish(id, now);
    if (n.slice > 0 && runSent >= n.slice) {
      this.sql.exec("UPDATE newsletter SET slice_at = ? WHERE id = ?", now, id);
      const at = new Date(now + L.sliceWaitMs).toISOString().slice(11, 16);
      return this.later(id, now + L.sliceWaitMs, `First ${runSent} sent; the other ${left} go at ${at} UTC if none of these bounce or complain.`, 0);
    }
    this.later(id, again, null, 0);
  }

  private finish(id: string, now: number) {
    this.sql.exec("UPDATE newsletter SET status = 'sent', next_at = NULL, finished_at = ?, completed_at = ?, note = NULL, updated_at = ? WHERE id = ? AND status = 'sending'", now, now, now, id);
  }

  /** Resend's webhook for a newsletter email: its status; a complaint
   *  also takes the subscriber off the list (app email suppresses it and
   *  counts it toward the pause). */
  event(ev: AppMailEvent, now = Date.now()): void {
    if (ev.app !== NEWSLETTER_APP || ev.env !== "production") return;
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
