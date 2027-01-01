// Email from apps (research/email-from-apps.md, phase 1): a worker app
// sends transactional email (sign-up confirmations, password resets,
// receipts) with Resend's own API, written as an LLM writes it from memory:
//
//   fetch("https://api.resend.com/emails", { method: "POST",
//     headers: { Authorization: `Bearer ${env.RESEND_KEY}`, "Content-Type": "application/json" },
//     body: JSON.stringify({ from: "Acme <hi@acme.com>", to: "a@b.co", subject, html }) })
//
// openpolsia.json "email": true gives the app env.RESEND_KEY = "re_openpolsia",
// a placeholder that is worth nothing outside: AppGateway (apps.ts) answers
// a request to api.resend.com with it in-process (handleAppMailApi), and
// the company DO (CompanyAppMail) decides and sends with OpenPolsia's own
// Resend key. The company, app and environment come from the sandbox's
// gateway props, never from the request; the DO also checks that the app's
// deployed version asked for "email". A founder's own Resend key (any other
// bearer) goes out as a normal fetch.
//
// One shared Resend account sends everything: OpenPolsia's sign-in and
// alert mail, the AI's company mail and app email. Resend pauses or closes
// a whole account above 4% bounces or 0.08% complaints, so no company may
// push it there. In order, before anything reaches Resend:
//
// - APP_MAIL_OFF (a var): all app email off at once.
// - The circuit breaker (D1 app_mail_breaker, APP_MAIL_BREAKER): when the
//   bounce or complaint rate of all companies' app email, newsletters and
//   company email (sendMail, replies; the Resend webhook's events) nears
//   Resend's limits, the companies that cause it are paused first (their
//   numbers then no longer count, takeOut). Only when the rest is still over
//   does it trip: all app email stops until the owner resets it (admin API);
//   mail to sign-ups stops for it, replies keep going. The owner hears
//   earlier (APP_MAIL_WARN).
// - The company's pause (APP_MAIL_PAUSE): its own bounces and complaints,
//   from the webhook (tags op_company, op_app, op_env), pause its app
//   email (previews too), newsletters and sendMail to sign-ups (and contactedVia: outreach.ts);
//   the founder gets a card and an email, the owner an alert. Only
//   the owner turns it back on.
// - The company's own email (sendMail, replies) has a smaller pause
//   (COMPANY_MAIL_PAUSE), long before the breaker: what bounced or was
//   marked as spam of it stops its email to people who never wrote
//   (sign-ups, subscribers, contactedVia). Answers, email to buyers and its
//   apps' email (sign-in links, receipts) go on. Same card, alert and way back.
// - The company's suppression list: hard bounces, complaints, addresses
//   Resend suppressed, and unsubscribes (List-Unsubscribe one-click on
//   every app email, UNSUBSCRIBE_PATH). Checked before every send.
// - Limits (APP_MAIL_LIMITS): per company and day by plan (half in the
//   company's first 7 days; over unpaidDaily only once money was received),
//   per recipient (3 an hour, 10 a day: sign-up
//   bombing; addresses compared by addressKey: no +tag, Gmail without
//   dots; 10 an hour and 30 a day only from the live app that answers the
//   company's phone number to its owner or a member, phoneOwnAddress), per company per minute, one company's share of the account's
//   daily volume, and 6 app emails a second for all companies (Resend's
//   rate limit is the account's).
//   Places are taken before the send and given back when it fails.
// - The request itself (parseAppEmail): one recipient, no cc/bcc or
//   scheduling, at most 256 KB of html and text, at most 3 attachments of
//   2 MB together (base64 content only, allowed types, clean names), a subject
//   and names without line breaks, only the X-Entity-Ref-ID header. The
//   From address is always one of the company's (resolveFrom in mail.ts):
//   the app's own `from` address when it is on one of the company's
//   verified own domains (any part before the @ checkLocalPart allows, e.g.
//   receipts@acme.com) or is one of its brand addresses (<slug>@openpolsia.app,
//   <slug>@firmkit.cloud); any other address (none, another company's, one
//   on a shared domain, Resend's onboarding@resend.dev) is replaced by the
//   app's default address: <its address>@<the domain the live app is served
//   from> when that is one of the company's verified email domains (www.grokmake.com:
//   hello@grokmake.com; appMailRows), else the company's default (its
//   default own domain, else the address on its brand's mail domain:
//   <slug>@firmkit.cloud for a Firmkit company; never another verified
//   domain that isn't the default) and
//   "from" is in OpenPolsia-Rewritten. The display name is the app's.
//   Every cap, the pause and the suppression list are the company's,
//   whatever address it sends from; app_email logs the address used.
//   Tags are OpenPolsia's.
//
// Preview (decided 14 Dec 2026): to the real recipient, through every check
// above, with its own small daily cap (previewDaily) instead of the
// company's live daily limit, so a buggy preview can't burn the company's
// reputation. Its sends count for the breaker and the pause rates; per
// minute and per recipient a preview counts live sends too, live doesn't
// count the preview's. To the founder or the team it has no one-click
// unsubscribe (their live sign-in links would stop). An address on a reserved example domain
// (example.com, .example, .test, .invalid: RFC 2606/6761) can't receive
// mail: in a preview it is logged as dry-run and not sent, so a test
// sign-up bounces nowhere. A preview's body is kept, so the agent can read
// a confirm link with appEmailLog. The app knows it runs as a preview from
// env.APP_ENV (apps.ts). Eval companies send nothing (logged as dry-run).
//
// Every send is logged (app_email: to, subject, status, error; a ring per
// app and environment) and is one line in appLogs; each email Resend sends
// is billed ($1 per 1,000, usage.ts "emails").

import { requireResend } from "../../platform/dpa-waits";
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import type { AppEnv, Tier } from "../hosting/app-serve";
import { addressKey, singleAddress, addressIn, resolveFrom, appMailRows, appMayHaveOwnSender, verifiedMailDomains, recordSentFrom, reserveDailyCount, releaseDailyCount, dailyCount, resendSend, shortHash, type ResendAnswer } from "./mail";
import { companyBrand } from "../../platform/brand";
import { FORWARD_KIND, forwardBounced } from "./mail-forward";
import { COMPANY_MAIL_KIND, OUTREACH_KIND, companyPerson, outreachDoor, platformSuppress } from "./outreach";
import { reserveDailyLimit } from "../../platform/caps";
import { knownPaidCompany, payLifts } from "../../platform/paid-limits";
import { alertOwner } from "../../platform/owner-alert";
import { wrapUntrusted } from "../../platform/cards";
import { MAIL_RECORD, companyMailCounts, forgiveCompanyMail, recordDomain, recordEvent, recordRefused, recordSent } from "./mail-record";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { PLATFORM_DOMAIN, SITES_DOMAINS } from "../../platform/hosts";
import { platformAppUrl } from "../hosting/app-address";
import { late } from "../../late";
import { companyDo } from "../../platform/company-region";
import { hmac } from "../../platform/hmac";

/** env.RESEND_KEY of an app with "email": true. Only AppGateway takes it. */
export const APP_MAIL_KEY = "re_openpolsia";
export const RESEND_API_HOST = "api.resend.com";

export const APP_MAIL_LIMITS = {
  /** Live app email per company and UTC day, by plan */
  daily: { free: 50, paid: 500 } as Record<Tier, number>,
  /** ... at most this until money was received (isPaidCompany): a saved card
   *  or a trial alone isn't enough for more */
  unpaidDaily: 100,
  /** A company's first days: this share of its daily limit */
  newCompanyDays: 7,
  newCompanyShare: 0.5,
  /** Preview email per company and UTC day (instead of daily) */
  previewDaily: 20,
  /** Live email to one address from one company's apps */
  perRecipientHour: 3,
  perRecipientDay: 10,
  /** ... from the app that answers the company's phone number, to the
   *  company's owner or a member (phoneOwnAddress): their voicemails and texts */
  ownPhoneHour: 10,
  ownPhoneDay: 30,
  /** All companies' app email together, per second (a slot in D1; a send
   *  waits up to slotWaitMs for one). Resend's rate limit is per account
   *  (10 requests a second): the rest stays for sign-in and other platform
   *  mail. */
  perSecond: 6,
  slotWaitMs: 5000,
  /** Live app email of one company per minute (in its first 7 days: the
   *  young value), so one company can't take the account's budget or send
   *  dozens of bounces before its pause reacts */
  companyPerMinute: 6,
  companyPerMinuteYoung: 3,
  /** One company's live app email a day: at most this share of the
   *  account's average daily volume over 7 days, but always shareFloor */
  share: 0.25,
  shareFloor: 500,
  /** html and text together (UTF-8) */
  bodyBytes: 256 * 1024,
  /** The request body as sent (JSON escaping) */
  requestBytes: 4 * 1024 * 1024,
  /** Attachments: at most this many, together at most attachmentBytes
   *  (decoded), only base64 content (never a URL to fetch), only these
   *  types (ATTACHMENT_TYPES). Each started MB of them bills as one more
   *  email. */
  attachments: 3,
  attachmentBytes: 2 * 1024 * 1024,
  filenameChars: 100,
  subjectChars: 300,
  nameChars: 64,
  /** The log: rows per app and environment, and days */
  logRows: 500,
  logDays: 14,
  /** Body kept for preview and dry-run emails */
  keptBodyChars: 64 * 1024
};

/** When a company's app email pauses (previews' events count too; last
 *  windowDays): a number and a rate together, so a small company's few
 *  typos don't stop it and a bad list does within its first emails. Rates
 *  are of the different people mailed in those days (app_mail_person):
 *  mailing the same good addresses again hides nothing. */
export const APP_MAIL_PAUSE = {
  windowDays: 7,
  /** People who marked an email as spam: this many, and this share */
  complaints: 2,
  complaintRate: 0.001,
  /** People whose address bounced hard: this many, and this share */
  bounces: 8,
  bounceRate: 0.05
};

/** When the company's own email (sendMail, replies: mail_sent) stops to
 *  people who never wrote. Most such email has small daily limits (ELSEWHERE_LIMITS,
 *  UNPROVEN_LIMITS), so it takes few to see a bad list; rates are of all
 *  different people it mailed in those days, answers too. */
export const COMPANY_MAIL_PAUSE = {
  windowDays: 7,
  /** People whose address bounced hard: this many, and this share */
  bounces: 3,
  bounceRate: 0.04,
  /** People who marked one as spam, of all emails still kept (MAIL_RECORD.sentDays) */
  complaints: 1
};

/** When all app email stops (the circuit breaker): all companies' live app
 *  email over windowDays (sends counted when they go out; hard bounces and
 *  complaints from the webhook), previews included. Platform and AI mail
 *  don't count: they never pass through the breaker either. */
export const APP_MAIL_BREAKER = {
  windowDays: 7,
  /** Hard bounces / live app sends, once at least bounceMin bounces */
  bounceRate: 0.02,
  bounceMin: 25,
  /** Complaints / live app sends: at least complaintMin complaints and
   *  complaintRate, once at least complaintMinSends */
  complaintRate: 0.0008,
  complaintMin: 5,
  complaintMinSends: 1000,
  /** Which companies are paused first: over bounceRate with at least this
   *  many bounces, or over complaintRate with at least this many complaints */
  causeBounces: 8,
  causeComplaints: 2
};

/** When the owner is told, long before the breaker (Resend's limits are 4%
 *  and 0.08%, also for an account that sends little). */
export const APP_MAIL_WARN = { bounces: 10, bounceRate: 0.03, complaints: 2, complaintRate: 0.0008 };

export const UNSUBSCRIBE_PATH = "/unsubscribe/app-mail";

/** An address on a domain reserved for examples (RFC 2606, RFC 6761):
 *  example.com, .net, .org and their subdomains, the .example, .test,
 *  .invalid and .localhost names. No mail can arrive there. */
export function exampleAddress(address: string): boolean {
  const domain = String(address).toLowerCase().split("@").pop() || "";
  return /(^|\.)example\.(com|net|org)$/.test(domain) || /\.(example|test|invalid|localhost)$/.test(domain);
}
const EXAMPLE_NOT_SENT = "an example address in a preview: logged, not sent";

/** All app email off (the APP_MAIL_OFF var: "1" or "true"). */
export function appMailOff(env: Pick<Env, "APP_MAIL_OFF">): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.APP_MAIL_OFF || "").trim());
}

/** What an app gets back: Resend's shape ({statusCode, name, message} for
 *  errors, {id} when sent). */
export interface AppMailAnswer {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

function fail(status: number, name: string, message: string, headers?: Record<string, string>): AppMailAnswer {
  return { status, body: { statusCode: status, name, message }, ...(headers ? { headers } : {}) };
}

// ---------- The request ----------

/** One email as an app asked for it, checked. */
/** What a sign-in link of this app environment may look like
 *  (signInLinkMail): the app's AUTH_SECRET (app-auth.ts appSessionSecret)
 *  and every host it answers on. */
export interface SignInLinkCheck {
  secret: string;
  hosts: string[];
}
/** The helper's link minutes (app-runtime.ts LINK_MINUTES) */
const LINK_MINUTES = 15;
/** A sealed link token (app-runtime.ts linkFor: email, next, jti, exp, m;
 *  next at most 1,000: localPath) is under this */
const TOKEN_MAX = 2_000;
const SIGN_IN_TEXT = /^Sign in to ([^\n]{1,100}): (https:\/\/([a-z0-9.-]{1,253})\/auth\/email\?t=([A-Za-z0-9%._~-]{1,2000}))\n\nThe link works once, for 15 minutes\. If you didn't ask for it, you can ignore this email\.$/;
const SIGN_IN_HTML = (name: string, link: string) =>
  `<p>Click to sign in to ${escapeHtml(name)}:</p><p><a href="${escapeHtml(link)}">Sign in</a></p><p>The link works once, for 15 minutes. If you didn't ask for it, you can ignore this email.</p>`;
const signInText = (name: string, link: string) => `Sign in to ${name}: ${link}\n\nThe link works once, for 15 minutes. If you didn't ask for it, you can ignore this email.`;
const hmacKey = (secret: string, use: "sign" | "verify") => crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);

/** The sign-in helper's email link (app-runtime.ts sendSignInLink, the same
 *  in every runtime), and nothing else: sent with the switch "This company
 *  holds customer data" on (customer-data.ts), when other app email isn't.
 *  Checked: the helper's text exactly (a name of at most 100 characters);
 *  a link to one of the app's own hosts; a token sealed with its
 *  AUTH_SECRET for this recipient, a link the helper emails (m: 1), within
 *  the link's minutes, nothing else in it. Its `next` (the page after
 *  sign-in) is set to "/" and the token sealed again, so no app data rides
 *  along: the email as it goes out, or null (not such a link). */
export async function signInLinkMail(
  e: Pick<AppEmail, "to" | "subject" | "text" | "html"> & { attachments?: unknown[] },
  check: SignInLinkCheck | null,
  now = Date.now()
): Promise<{ subject: string; text: string; html?: string } | null> {
  if (!check || (e.attachments && e.attachments.length)) return null;
  const m = SIGN_IN_TEXT.exec(e.text ?? "");
  if (!m) return null;
  const [, name, link, host, t] = m;
  if (e.subject !== `Your sign-in link for ${name}`) return null;
  if (e.html !== undefined && e.html !== SIGN_IN_HTML(name, link)) return null;
  if (!check.hosts.includes(host)) return null;
  let token: string;
  try {
    token = decodeURIComponent(t);
  } catch {
    return null;
  }
  if (token.length > TOKEN_MAX) return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  try {
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(check.secret, "verify"), fromB64url(token.slice(dot + 1)), new TextEncoder().encode("link|" + body)))) return null;
    const d = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!d || typeof d !== "object" || Object.keys(d).sort().join(",") !== "email,exp,jti,m,next") return null;
    if (d.m !== 1 || typeof d.email !== "string" || d.email !== String(e.to).trim().toLowerCase()) return null;
    if (typeof d.exp !== "number" || d.exp <= now || d.exp > now + (LINK_MINUTES + 1) * 60_000) return null;
    if (typeof d.jti !== "string" || !/^[A-Za-z0-9_-]{20,24}$/.test(d.jti)) return null;
    if (typeof d.next !== "string") return null;
    // Sealed again with next "/" (the helper's own order of fields)
    const again = b64url(new TextEncoder().encode(JSON.stringify({ email: d.email, next: "/", jti: d.jti, exp: d.exp, m: 1 })));
    const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(check.secret, "sign"), new TextEncoder().encode("link|" + again))));
    const out = `https://${host}/auth/email?t=${encodeURIComponent(again + "." + sig)}`;
    return { subject: e.subject, text: signInText(name, out), ...(e.html !== undefined ? { html: SIGN_IN_HTML(name, out) } : {}) };
  } catch {
    return null;
  }
}

export interface AppEmail {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  /** The display name of the app's from */
  fromName?: string;
  /** The address of the app's from, as asked (used only when the company
   *  may send from it: resolveFrom) */
  fromAddress?: string;
  entityRefId?: string;
  /** Checked attachments (base64 content, an allowed type) */
  attachments?: AppAttachment[];
  /** What OpenPolsia replaced (the OpenPolsia-Rewritten header) */
  rewritten: string[];
}

export interface AppAttachment {
  filename: string;
  /** base64, as sent */
  content: string;
  contentType: string;
  /** Decoded size */
  bytes: number;
}

/** The attachment types apps may send, with the file extensions each takes. */
export const ATTACHMENT_TYPES: Record<string, string[]> = {
  "text/calendar": [".ics"],
  "application/pdf": [".pdf"],
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "text/plain": [".txt"],
  "text/csv": [".csv"]
};

/** A file name as it may go out: no folders, control, bidi or zero-width
 *  characters, quotes or angle brackets; at most filenameChars (the
 *  extension kept). "" when nothing is left. */
export function cleanFilename(name: string): string {
  let n = String(name).normalize("NFKC");
  n = n.slice(Math.max(n.lastIndexOf("/"), n.lastIndexOf("\\")) + 1);
  n = n
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u206f\ufeff]/g, "")
    .replace(/["<>:*?|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const max = APP_MAIL_LIMITS.filenameChars;
  if (n.length > max) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : "";
    n = n.slice(0, max - ext.length).trim() + ext;
  }
  return n;
}

/** The decoded size of base64 text, or -1 when it isn't base64. */
function base64Bytes(b64: string): number {
  const t = b64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4 === 1) return -1;
  const pad = t.endsWith("==") ? 2 : t.endsWith("=") ? 1 : 0;
  return Math.floor((t.length * 3) / 4) - pad;
}

/** An app's attachments, checked (none: []). */
export function parseAttachments(list: unknown): { attachments: AppAttachment[] } | { error: string } {
  if (list === undefined || list === null) return { attachments: [] };
  if (!Array.isArray(list)) return { error: "`attachments` must be a list of {filename, content, content_type}." };
  const L = APP_MAIL_LIMITS;
  if (list.length > L.attachments) return { error: `At most ${L.attachments} attachments per email.` };
  const out: AppAttachment[] = [];
  let total = 0;
  for (const a of list) {
    if (!a || typeof a !== "object" || Array.isArray(a)) return { error: "Each attachment is {filename, content, content_type}." };
    const o = a as Record<string, unknown>;
    if (o.path !== undefined && o.path !== null && o.path !== "") return { error: "Attachments are sent as base64 `content`, not as a `path` (OpenPolsia fetches nothing)." };
    const extra = Object.keys(o).filter((k) => !["filename", "content", "content_type", "contentType", "path"].includes(k));
    if (extra.length) return { error: `Unknown attachment field ${JSON.stringify(extra[0].slice(0, 40))}: an attachment is {filename, content, content_type}.` };
    if (typeof o.filename !== "string") return { error: "Each attachment needs a `filename`, like \"invite.ics\"." };
    const filename = cleanFilename(o.filename);
    if (!filename) return { error: "An attachment's filename is empty once folders and control characters are taken out." };
    if (typeof o.content !== "string" || !o.content) return { error: `${filename}: \`content\` is the file as a base64 string.` };
    const bytes = base64Bytes(o.content);
    if (bytes < 0) return { error: `${filename}: \`content\` isn't base64.` };
    const dot = filename.lastIndexOf(".");
    const ext = dot > 0 ? filename.slice(dot).toLowerCase() : "";
    const given = o.content_type ?? o.contentType;
    let type = "";
    let params = "";
    if (given !== undefined && given !== null && given !== "") {
      if (typeof given !== "string" || CONTROL.test(given)) return { error: `${filename}: content_type is a plain string, like "application/pdf".` };
      const [base, ...rest] = given.split(";");
      type = base.trim().toLowerCase();
      const kept: string[] = [];
      for (const r of rest) {
        const m = r.trim().match(/^(method|charset)=("?)([A-Za-z0-9._-]{1,40})\2$/i);
        if (!m) return { error: `${filename}: content_type parameter ${JSON.stringify(r.trim().slice(0, 40))} isn't allowed (only method= and charset=).` };
        kept.push(`${m[1].toLowerCase()}=${m[3]}`);
      }
      params = kept.length ? `; ${kept.join("; ")}` : "";
    } else {
      type = Object.keys(ATTACHMENT_TYPES).find((t) => ATTACHMENT_TYPES[t].includes(ext)) || "";
    }
    const exts = ATTACHMENT_TYPES[type];
    if (!exts) return { error: `${filename}: only ${Object.keys(ATTACHMENT_TYPES).join(", ")} attachments are allowed.` };
    if (!exts.includes(ext)) return { error: `${filename}: a ${type} attachment's name ends in ${exts.join(" or ")}.` };
    total += bytes;
    if (total > L.attachmentBytes) return { error: `Attachments together are at most ${L.attachmentBytes / 1024 / 1024} MB.` };
    out.push({ filename, content: o.content.replace(/\s+/g, ""), contentType: type + params, bytes });
  }
  return { attachments: out };
}

const FIELDS = new Set(["from", "to", "subject", "html", "text", "reply_to", "replyTo", "headers", "tags", "cc", "bcc", "attachments", "scheduled_at", "scheduledAt", "react"]);
/** Line breaks and other control characters (header injection) */
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const utf8Length = (s: string | undefined) => (s ? new TextEncoder().encode(s).length : 0);

/** The display name of "Name <addr>", without anything that could pass for
 *  an address or end the header; "" for a bare address. */
export function displayName(from: string): string {
  const m = String(from).trim().match(/^(.*?)\s*<[^<>]*>$/s);
  if (!m) return "";
  return m[1]
    .trim()
    .replace(/^"(.*)"$/s, "$1")
    // Full-width and compatibility forms to their plain ones (\uff20 is @)
    .normalize("NFKC")
    // Invisible, bidi and format characters go
    .replace(/[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"<>\\@\ufe6b\ufe6b,;:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, APP_MAIL_LIMITS.nameChars)
    .trim();
}

/** A display name that passes for the platform's own mail. */
export function namesBrand(name: string): boolean {
  const flat = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return flat.includes("openpolsia") || flat.includes("firmkit");
}

// addressKey (the key of an address for the suppression list, unsubscribes
// and the per-recipient caps) lives in mail.ts: outreach.ts uses it too
export { addressKey };

/** An app's POST /emails body, checked: the email, or why it can't go. */
export function parseAppEmail(j: unknown): { email: AppEmail } | { error: string } {
  if (!j || typeof j !== "object" || Array.isArray(j)) return { error: "The body must be a JSON object: {from, to, subject, html}." };
  const b = j as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !FIELDS.has(k));
  if (unknown.length) return { error: `Unknown field ${unknown.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}: OpenPolsia takes from, to, subject, html, text, reply_to and headers.` };
  const present = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
  if (present(b.cc) || present(b.bcc)) return { error: "One recipient per email: no cc or bcc. Send a separate email to each person." };
  const att = parseAttachments(b.attachments);
  if ("error" in att) return att;
  if (present(b.scheduled_at) || present(b.scheduledAt)) return { error: "Scheduled sending isn't available: send the email when it is due (a cron can)." };
  if (present(b.react)) return { error: "Send html or text (react isn't rendered here)." };

  const toList = Array.isArray(b.to) ? b.to : [b.to];
  if (toList.length !== 1 || typeof toList[0] !== "string") return { error: "One recipient per email: `to` is one address." };
  const to = singleAddress(toList[0]);
  if (!to || to.length > 254) return { error: "`to` isn't a valid email address." };

  if (typeof b.subject !== "string" || !b.subject.trim()) return { error: "`subject` is required." };
  if (CONTROL.test(b.subject)) return { error: "`subject` can't contain line breaks or control characters." };
  if (b.subject.length > APP_MAIL_LIMITS.subjectChars) return { error: `\`subject\` is longer than ${APP_MAIL_LIMITS.subjectChars} characters.` };

  for (const k of ["html", "text"]) {
    if (b[k] !== undefined && b[k] !== null && typeof b[k] !== "string") return { error: `\`${k}\` must be a string.` };
  }
  const html = typeof b.html === "string" && b.html ? b.html : undefined;
  const text = typeof b.text === "string" && b.text ? b.text : undefined;
  if (!html && !text) return { error: "`html` or `text` is required." };
  if (utf8Length(html) + utf8Length(text) > APP_MAIL_LIMITS.bodyBytes) return { error: `The email is too large: html and text together at most ${APP_MAIL_LIMITS.bodyBytes / 1024} KB.` };

  if (b.from !== undefined && b.from !== null && typeof b.from !== "string") return { error: "`from` must be a string, like \"Acme <hello@acme.com>\"." };
  const fromName = typeof b.from === "string" ? displayName(b.from) : "";
  if (fromName && namesBrand(fromName)) return { error: "The from name can't be or contain OpenPolsia's or Firmkit's name: use your company's or app's own name." };
  if (typeof b.from === "string" && CONTROL.test(b.from)) return { error: "`from` can't contain line breaks or control characters." };
  const fromAddress = typeof b.from === "string" && b.from.length <= 400 ? addressIn(b.from) : "";

  let replyTo: string | undefined;
  const rt = b.reply_to ?? b.replyTo;
  if (present(rt)) {
    const list = Array.isArray(rt) ? rt : [rt];
    const one = list.length === 1 && typeof list[0] === "string" ? singleAddress(list[0]) : "";
    if (!one) return { error: "`reply_to` is one valid email address." };
    replyTo = one;
  }

  let entityRefId: string | undefined;
  if (present(b.headers)) {
    if (typeof b.headers !== "object" || Array.isArray(b.headers)) return { error: "`headers` must be an object." };
    for (const [k, v] of Object.entries(b.headers as Record<string, unknown>)) {
      if (k.toLowerCase() !== "x-entity-ref-id") return { error: `Only the X-Entity-Ref-ID header can be set (not ${JSON.stringify(k.slice(0, 60))}).` };
      if (typeof v !== "string" || !/^[A-Za-z0-9._@:-]{1,100}$/.test(v)) return { error: "X-Entity-Ref-ID is 1-100 letters, digits and . _ @ : -" };
      entityRefId = v;
    }
  }
  const rewritten = ["from"];
  if (present(b.tags)) rewritten.push("tags");
  return {
    email: {
      to,
      subject: b.subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(fromName ? { fromName } : {}),
      ...(fromAddress ? { fromAddress } : {}),
      ...(entityRefId ? { entityRefId } : {}),
      ...(att.attachments.length ? { attachments: att.attachments } : {}),
      rewritten
    }
  };
}

// ---------- The gateway's part (AppGateway, apps.ts) ----------

/** An app's request to Resend's API with OpenPolsia's placeholder key. */
export function isAppMailRequest(request: Request): boolean {
  let u: URL;
  try {
    u = new URL(request.url);
  } catch {
    return false;
  }
  if (u.hostname.toLowerCase().replace(/\.$/, "") !== RESEND_API_HOST) return false;
  return new RegExp(`^Bearer\\s+${APP_MAIL_KEY}\\s*$`, "i").test(request.headers.get("authorization") || "");
}

/** The company DO's door for app email (CompanyDO, RPC). */
export interface AppMailDoor {
  appMailSend(app: string, env: AppEnv, email: AppEmail, idempotencyKey?: string): Promise<AppMailAnswer>;
  appMailEvent(ev: AppMailEvent): Promise<{ ok: true }>;
  appMailSuppress(address: string, reason: SuppressReason): Promise<{ ok: true }>;
  /** Paused because it pushed all companies' rates over (checkBreaker): whether it wasn't paused yet */
  appMailStop(reason: string): Promise<{ paused: boolean }>;
  /** What came back for one of the company's emails (sendMail, replies): counted (mail-record.ts), and it can pause the company's email to people who never wrote */
  companyMailEvent(ev: { resendId: string; what: "delivered" | "bounced" | "complained"; at: number }): Promise<{ ok: true }>;
}

export function appMailDoor(env: Pick<Env, "COMPANY_DO" | "DB">, companyId: string): AppMailDoor {
  return companyDo(env, companyId) as unknown as AppMailDoor;
}

/** An app's call to api.resend.com with env.RESEND_KEY: checked here,
 *  decided and sent by the company DO. p comes from the gateway's props. */
export async function handleAppMailApi(request: Request, env: Env, p: { companyId: string; app: string; env: AppEnv }): Promise<Response> {
  const reply = (a: AppMailAnswer) => Response.json(a.body, { status: a.status, headers: a.headers });
  if (appMailOff(env)) return reply(fail(503, "application_error", "App email is turned off on OpenPolsia for now. Try again later."));
  const u = new URL(request.url);
  const path = u.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  if (path === "/emails/batch") return reply(fail(403, "restricted_api_key", "OpenPolsia sends one email per request: POST /emails once for each recipient."));
  if (method === "GET" && /^\/emails\/[^/]+$/.test(path)) return reply(fail(403, "restricted_api_key", "Reading emails back isn't available through OpenPolsia: the agent's appLogs emails shows each email's status."));
  if (method !== "POST" || path !== "/emails") return reply(fail(403, "restricted_api_key", `OpenPolsia's app email only sends: POST https://api.resend.com/emails (not ${method} ${path.slice(0, 80)}).`));
  const tooLarge = () => reply(fail(422, "validation_error", `The email is too large: html and text together at most ${APP_MAIL_LIMITS.bodyBytes / 1024} KB.`));
  if (Number(request.headers.get("content-length") || 0) > APP_MAIL_LIMITS.requestBytes) return tooLarge();
  const raw = await request.text().catch(() => "");
  if (raw.length > APP_MAIL_LIMITS.requestBytes) return tooLarge();
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return reply(fail(422, "validation_error", "The body must be JSON: {from, to, subject, html}."));
  }
  const parsed = parseAppEmail(j);
  if ("error" in parsed) return reply(fail(422, "validation_error", parsed.error));
  const idem = request.headers.get("idempotency-key");
  if (idem !== null && (!idem.trim() || idem.length > 256 || CONTROL.test(idem))) return reply(fail(422, "validation_error", "Idempotency-Key is 1-256 characters without line breaks."));
  try {
    return reply(await appMailDoor(env, p.companyId).appMailSend(p.app, p.env, parsed.email, idem ?? undefined));
  } catch (e) {
    console.error("app mail send failed", String(e).slice(0, 200));
    return reply(fail(500, "application_error", "Sending failed inside OpenPolsia. Try again in a minute."));
  }
}

// ---------- Account-wide numbers (D1: app_mail_stat, app_mail_breaker) ----------

/** One of this second's APP_MAIL_LIMITS.perSecond places for app email
 *  (all companies), waiting for a later second up to slotWaitMs. False
 *  when none came free or D1 failed. */
export async function sendSlot(db: D1Database): Promise<boolean> {
  const until = Date.now() + APP_MAIL_LIMITS.slotWaitMs;
  for (;;) {
    const second = new Date().toISOString().slice(11, 19);
    if (await reserveDailyLimit(db, `app_mail_s:${second}`, APP_MAIL_LIMITS.perSecond)) return true;
    const wait = 1000 - (Date.now() % 1000) + Math.floor(Math.random() * 50);
    if (Date.now() + wait > until) return false;
    await new Promise((r) => setTimeout(r, wait));
  }
}

const DAY_MS = 86400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface GlobalMail {
  breaker: { at: string; reason: string } | null;
  /** Sent in the window: the account's (webhook email.sent), all companies' app email (counted here) */
  accountSent: number;
  appsSent: number;
}

/** The breaker and the account's volume over the last 7 days. Throws when
 *  D1 can't be read (the send is refused: closed, not open). Newsletters
 *  (newsletter.ts) check the breaker with it too. */
export async function globalMail(db: D1Database, now: number): Promise<GlobalMail> {
  const since = dayOf(now - (APP_MAIL_BREAKER.windowDays - 1) * DAY_MS);
  const row = await db
    .prepare(
      `SELECT (SELECT tripped_at FROM app_mail_breaker WHERE id = 1) AS at,
              (SELECT reason FROM app_mail_breaker WHERE id = 1) AS reason,
              (SELECT COALESCE(SUM(sent), 0) FROM app_mail_stat WHERE scope = 'account' AND day >= ?1) AS account_sent,
              (SELECT COALESCE(SUM(sent), 0) FROM app_mail_stat WHERE scope = 'apps' AND day >= ?1) AS apps_sent`
    )
    .bind(since)
    .first<{ at: string | null; reason: string | null; account_sent: number; apps_sent: number }>();
  return {
    breaker: row?.at ? { at: row.at, reason: String(row.reason || "") } : null,
    accountSent: Number(row?.account_sent) || 0,
    appsSent: Number(row?.apps_sent) || 0
  };
}

/** The breaker is tripped (or D1 can't say: then as tripped). Forwards of
 *  inbound mail (inbound-mail.ts forwardInbound) stop for it too. */
export async function breakerTripped(db: D1Database): Promise<boolean> {
  try {
    return !!(await db.prepare(`SELECT 1 AS t FROM app_mail_breaker WHERE id = 1`).first());
  } catch {
    return true;
  }
}

/** One company's live app email a day: its share of the account's volume. */
export function shareCap(g: { accountSent: number; appsSent: number }): number {
  const daily = Math.max(g.accountSent, g.appsSent) / APP_MAIL_BREAKER.windowDays;
  return Math.max(APP_MAIL_LIMITS.shareFloor, Math.floor(APP_MAIL_LIMITS.share * daily));
}

/** Add n (one) to a day's count. scope "account": every email of the
 *  Resend account; "apps": live app email, newsletters (a batch counts all
 *  its emails) and company email of all companies, also counted for the
 *  company itself (scope "c:<id>"). */
export async function countMailStat(db: D1Database, scope: "account" | "apps", field: "sent" | "bounced" | "complained", now = Date.now(), n = 1, companyId?: string | null): Promise<void> {
  const col = field === "sent" ? "sent" : field === "bounced" ? "bounced" : "complained";
  const k = Math.max(1, Math.floor(n));
  const scopes = scope === "apps" && companyId ? [scope, `c:${companyId}`] : [scope];
  await db
    .prepare(`INSERT INTO app_mail_stat (day, scope, ${col}) VALUES ${scopes.map(() => "(?, ?, ?)").join(", ")} ON CONFLICT(day, scope) DO UPDATE SET ${col} = ${col} + excluded.${col}`)
    .bind(...scopes.flatMap((s) => [dayOf(now), s, k]))
    .run();
}

/** Companies' own counts past the breaker's window (the daily cron). */
export async function pruneMailStat(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM app_mail_stat WHERE scope NOT IN ('account', 'apps') AND day < ?`).bind(dayOf(now - APP_MAIL_BREAKER.windowDays * DAY_MS)).run();
}

/** The account's numbers over the breaker's window. */
export interface MailRates {
  /** The whole account (webhook): every email */
  sent: number;
  bounced: number;
  complained: number;
  /** Live app email of all companies */
  appsSent: number;
  appsBounced: number;
  appsComplained: number;
  days: unknown[];
}

export async function accountRates(db: D1Database, now = Date.now()): Promise<MailRates> {
  const since = dayOf(now - (APP_MAIL_BREAKER.windowDays - 1) * DAY_MS);
  const { results } = await db.prepare(`SELECT day, scope, sent, bounced, complained FROM app_mail_stat WHERE day >= ? AND scope IN ('account', 'apps') ORDER BY day DESC, scope`).bind(since).all<any>();
  const r: MailRates = { sent: 0, bounced: 0, complained: 0, appsSent: 0, appsBounced: 0, appsComplained: 0, days: results || [] };
  for (const x of results || []) {
    if (x.scope === "account") {
      r.sent += Number(x.sent) || 0;
      r.bounced += Number(x.bounced) || 0;
      r.complained += Number(x.complained) || 0;
    } else if (x.scope === "apps") {
      r.appsSent += Number(x.sent) || 0;
      r.appsBounced += Number(x.bounced) || 0;
      r.appsComplained += Number(x.complained) || 0;
    }
  }
  return r;
}

/** Why the breaker should trip now, or null: live app email only. */
export function breakerReason(r: { appsSent: number; appsBounced: number; appsComplained: number }): string | null {
  const B = APP_MAIL_BREAKER;
  const sent = r.appsSent;
  const pct = (n: number, d: number) => `${((100 * n) / Math.max(d, 1)).toFixed(2)}%`;
  if (r.appsBounced >= B.bounceMin && r.appsBounced / Math.max(sent, 1) >= B.bounceRate) {
    return `app email's hard bounces over ${B.windowDays} days are ${pct(r.appsBounced, sent)} (${r.appsBounced} of ${sent}; the breaker trips at ${B.bounceRate * 100}% with at least ${B.bounceMin}, Resend's limit is 4%)`;
  }
  if (sent >= B.complaintMinSends && r.appsComplained >= B.complaintMin && r.appsComplained / sent >= B.complaintRate) {
    return `app email's spam complaints over ${B.windowDays} days are ${pct(r.appsComplained, sent)} (${r.appsComplained} of ${sent}; the breaker trips at ${B.complaintRate * 100}% with at least ${B.complaintMin}, Resend's limit is 0.08%)`;
  }
  return null;
}

interface CompanyRates {
  id: string;
  slug: string;
  sent: number;
  bounced: number;
  complained: number;
}

interface Week {
  apps: Pick<MailRates, "appsSent" | "appsBounced" | "appsComplained">;
  /** Those with a bounce or complaint */
  companies: CompanyRates[];
}

/** All companies together and each one's own numbers over the window, in one
 *  query: read apart, a company taken out in between would count in one only. */
async function weekOf(db: D1Database, now: number): Promise<Week> {
  const { results } = await db
    .prepare(
      `SELECT s.scope, c.slug, s.sent, s.bounced, s.complained FROM
         (SELECT scope, SUM(sent) AS sent, SUM(bounced) AS bounced, SUM(complained) AS complained FROM app_mail_stat WHERE day >= ? AND (scope = 'apps' OR substr(scope, 1, 2) = 'c:') GROUP BY scope) s
       LEFT JOIN "company" c ON c.id = substr(s.scope, 3) WHERE s.scope = 'apps' OR s.bounced > 0 OR s.complained > 0`
    )
    .bind(dayOf(now - (APP_MAIL_BREAKER.windowDays - 1) * DAY_MS))
    .all<{ scope: string; slug: string | null; sent: number; bounced: number; complained: number }>();
  const rows = (results || []).map((r) => ({ scope: r.scope, id: r.scope.slice(2), slug: String(r.slug || r.scope.slice(2)), sent: Number(r.sent) || 0, bounced: Number(r.bounced) || 0, complained: Number(r.complained) || 0 }));
  const all = rows.find((r) => r.scope === "apps");
  return {
    apps: { appsSent: all?.sent || 0, appsBounced: all?.bounced || 0, appsComplained: all?.complained || 0 },
    companies: rows.filter((r) => r.scope !== "apps").map(({ scope: _, ...c }) => c)
  };
}

/** A paused company's numbers no longer count for the others (they stay
 *  under "out:<id>"). What it still gets back counts again, and takes it
 *  out again. One transaction: nobody reads the total without the company
 *  still in it, or the other way round, and a second one finds no rows. */
async function takeOut(db: D1Database, companyId: string): Promise<void> {
  const own = `c:${companyId}`;
  const minus = (col: string) => `${col} = MAX(0, ${col} - (SELECT o.${col} FROM app_mail_stat o WHERE o.day = app_mail_stat.day AND o.scope = ?1))`;
  await db.batch([
    db.prepare(`UPDATE app_mail_stat SET ${["sent", "bounced", "complained"].map(minus).join(", ")} WHERE scope = 'apps' AND day IN (SELECT day FROM app_mail_stat WHERE scope = ?1)`).bind(own),
    db
      .prepare(
        `INSERT INTO app_mail_stat (day, scope, sent, bounced, complained) SELECT day, ?2, sent, bounced, complained FROM app_mail_stat WHERE scope = ?1
         ON CONFLICT(day, scope) DO UPDATE SET sent = sent + excluded.sent, bounced = bounced + excluded.bounced, complained = complained + excluded.complained`
      )
      .bind(own, `out:${companyId}`),
    db.prepare(`DELETE FROM app_mail_stat WHERE scope = ?1`).bind(own)
  ]);
}

/** "8 of 120 emails bounced", "2 of 120 emails were marked as spam" */
const ratesText = (c: CompanyRates, spam: boolean) => {
  const n = spam ? c.complained : c.bounced;
  return `${n} of ${Math.max(c.sent, n)} emails ${spam ? "were marked as spam" : "bounced"}`;
};

/** After a bounce or complaint: when all companies' rates are over, pause
 *  the companies that cause it, worst first, until the rest is under; trip
 *  the breaker only when it isn't then (once). The owner gets one alert.
 *  Returns the reason when it tripped now. */
export async function checkBreaker(env: Pick<Env, "DB" | "COMPANY_DO" | "ADMIN_EMAILS" | "RESEND_API_KEY">, now = Date.now()): Promise<string | null> {
  const B = APP_MAIL_BREAKER;
  let week = await weekOf(env.DB, now);
  let reason = breakerReason(week.apps);
  if (!reason) {
    await warnOwner(env, week);
    return null;
  }
  const first = reason;
  const paused: string[] = [];
  const seen = new Set<string>();
  while (reason) {
    const spam: boolean = reason.includes("complaints");
    const [n, min, rate] = spam ? (["complained", B.causeComplaints, B.complaintRate] as const) : (["bounced", B.causeBounces, B.bounceRate] as const);
    const above = (c: CompanyRates) => c[n] - rate * c.sent;
    const worst = week.companies.filter((c) => !seen.has(c.id) && c[n] >= min && above(c) > 0).sort((a, b) => above(b) - above(a))[0];
    if (!worst) break;
    seen.add(worst.id);
    const text = ratesText(worst, spam);
    try {
      const r = await appMailDoor(env, worst.id).appMailStop(`${text} in the last ${B.windowDays} days.`);
      if (r.paused) paused.push(`${worst.slug}: ${text}`);
      await takeOut(env.DB, worst.id);
    } catch (e) {
      // Not paused: its numbers stay in, and the next one is looked at
      console.error("app mail: company not paused", worst.id, String(e).slice(0, 200));
      continue;
    }
    week = await weekOf(env.DB, now);
    reason = breakerReason(week.apps);
  }
  const list = paused.length ? `<p>Paused:</p><ul>${paused.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>` : "";
  if (!reason) {
    if (paused.length) {
      // (Once each: only who wasn't paused yet is in the list)
      await alertOwner(env, null, `Email paused for ${paused.length === 1 ? "a company" : `${paused.length} companies`} that bounced too much`, `${list}<p>All companies together were over (${escapeHtml(first)}); the rest goes on. Unpause: POST /admin/api/company/&lt;id&gt;/app-mail {"paused": false}</p>`).catch((e) => console.error("owner not told", String(e).slice(0, 200)));
    }
    return null;
  }
  const tripped = await tripBreaker(env.DB, reason, now);
  if (tripped) {
    await alertOwner(
      env,
      "app_mail_breaker",
      "App email stopped for all companies (circuit breaker)",
      `<p>All app email is paused: ${escapeHtml(reason)}.</p><p>Platform mail (sign-in, alerts) and the AI's mail keep going. Find the cause (GET /admin/api/app-mail), then reset: POST /admin/api/app-mail/breaker {"on": false}.</p>${list}`,
      3600_000
    ).catch(() => false);
  }
  return tripped ? reason : null;
}

/** The owner hears of a bad rate at low volume too (at most once a day). */
async function warnOwner(env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">, { apps: r, companies }: Week): Promise<void> {
  const W = APP_MAIL_WARN;
  const over = (n: number, min: number, rate: number) => n >= min && n / Math.max(r.appsSent, n) >= rate;
  const spam = over(r.appsComplained, W.complaints, W.complaintRate);
  if (!spam && !over(r.appsBounced, W.bounces, W.bounceRate)) return;
  const n = (c: CompanyRates) => (spam ? c.complained : c.bounced);
  const worst = companies.filter((c) => n(c) > 0).sort((a, b) => n(b) - n(a)).slice(0, 5);
  const all = ratesText({ id: "", slug: "", sent: r.appsSent, bounced: r.appsBounced, complained: r.appsComplained }, spam);
  await alertOwner(
    env,
    spam ? "app_mail_warn_spam" : "app_mail_warn",
    spam ? "Companies' email is marked as spam" : "Companies' email bounces a lot",
    `<p>${escapeHtml(all)} in the last ${APP_MAIL_BREAKER.windowDays} days, all companies together. Resend's limits are 4% bounces and 0.08% spam. Nothing was stopped.</p><ul>${worst.map((c) => `<li>${escapeHtml(`${c.slug}: ${ratesText(c, spam)}`)}</li>`).join("")}</ul>`,
    DAY_MS
  ).catch(() => false);
}

/** Trip the breaker (the first reason stays); true when it wasn't tripped. */
export async function tripBreaker(db: D1Database, reason: string, now = Date.now()): Promise<boolean> {
  const row = await db
    .prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
    .bind(new Date(now).toISOString(), reason.slice(0, 500))
    .first();
  return !!row;
}

export async function resetBreaker(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM app_mail_breaker WHERE id = 1`).run();
}

/** For the admin API: the breaker and the account's last 7 days. */
export async function appMailOverview(env: Pick<Env, "DB" | "APP_MAIL_OFF">): Promise<Record<string, unknown>> {
  const now = Date.now();
  const [g, r, { companies }] = await Promise.all([globalMail(env.DB, now), accountRates(env.DB, now), weekOf(env.DB, now)]);
  return {
    off: appMailOff(env),
    breaker: g.breaker,
    last7Days: { account: { sent: r.sent, bounced: r.bounced, complained: r.complained }, apps: { sent: r.appsSent, bounced: r.appsBounced, complained: r.appsComplained } },
    // Who bounced or was marked as spam, most first (a company paused for it starts again at 0)
    companies: companies.sort((a, b) => b.bounced - a.bounced || b.complained - a.complained).slice(0, 50),
    days: r.days,
    shareCapToday: shareCap(g),
    thresholds: { limits: APP_MAIL_LIMITS, pause: APP_MAIL_PAUSE, companyPause: COMPANY_MAIL_PAUSE, breaker: APP_MAIL_BREAKER }
  };
}

// ---------- Resend's webhook: outbound events (inbound-mail.ts) ----------

/** The outbound events handled (the webhook's other email.* events are ignored). */
export const OUTBOUND_EVENT_TYPES = ["email.sent", "email.delivered", "email.bounced", "email.complained", "email.suppressed", "email.failed"];

/** One event for a company's app email, as the company DO takes it. */
export interface AppMailEvent {
  type: "delivered" | "bounced" | "complained" | "suppressed" | "failed";
  resendId: string;
  app: string;
  env: AppEnv;
  to: string;
  /** bounced: Permanent, Transient or Undetermined; and Resend's subType */
  bounceType?: string;
  bounceSubType?: string;
  message?: string;
  at: number;
  /** A newsletter's email (tag op_kind NEWSLETTER_KIND, newsletter.ts):
   *  its address is suppressed, but it counts toward the newsletter's own
   *  rate limits, not app email's pause */
  newsletter?: boolean;
}

/** The op_kind tag of newsletter email (newsletter.ts): an app's email
 *  never carries it (its tags are OpenPolsia's). */
export const NEWSLETTER_KIND = "newsletter";

/** Our tags on an event (op_company, op_app, op_env): Resend sends them as
 *  an object, or as [{name, value}]. */
export function eventTags(tags: unknown): { companyId: string; app: string; env: AppEnv; newsletter?: true } | null {
  const map: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags) if (t && typeof t.name === "string" && typeof t.value === "string") map[t.name] = t.value;
  } else if (tags && typeof tags === "object") {
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") map[k] = v;
  }
  const companyId = map.op_company || "";
  const app = map.op_app || "";
  const env = map.op_env;
  if (!/^[A-Za-z0-9-]{1,64}$/.test(companyId) || !/^[a-z0-9-]{2,30}$/.test(app) || (env !== "preview" && env !== "production")) return null;
  return { companyId, app, env, ...(map.op_kind === NEWSLETTER_KIND ? { newsletter: true as const } : {}) };
}

/** The company of a forwarded inbound email (tags op_company and op_kind
 *  forward, mail-routes.ts), or null. */
export function forwardTag(tags: unknown): string | null {
  const map: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags) if (t && typeof t.name === "string" && typeof t.value === "string") map[t.name] = t.value;
  } else if (tags && typeof tags === "object") {
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") map[k] = v;
  }
  return map.op_kind === FORWARD_KIND && /^[A-Za-z0-9-]{1,64}$/.test(map.op_company || "") ? map.op_company : null;
}

/** The company of a forward to its owner (owner-mail.ts OWNER_MAIL_KIND), or null */
export function ownerMailTag(tags: unknown): string | null {
  const map: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags) if (t && typeof t.name === "string" && typeof t.value === "string") map[t.name] = t.value;
  } else if (tags && typeof tags === "object") {
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") map[k] = v;
  }
  return map.op_kind === "owner_mail" && /^[A-Za-z0-9-]{1,64}$/.test(map.op_company || "") ? map.op_company : null;
}

/** The company of a company email (tags op_company and op_kind mail, or
 *  outreach: earlier outreach email, outreach.ts), or null. */
export function companyMailTag(tags: unknown): string | null {
  const map: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags) if (t && typeof t.name === "string" && typeof t.value === "string") map[t.name] = t.value;
  } else if (tags && typeof tags === "object") {
    for (const [k, v] of Object.entries(tags)) if (typeof v === "string") map[k] = v;
  }
  return (map.op_kind === COMPANY_MAIL_KIND || map.op_kind === OUTREACH_KIND) && /^[A-Za-z0-9-]{1,64}$/.test(map.op_company || "") ? map.op_company : null;
}

/** An outbound event of the shared account (email.sent, .bounced, ...),
 *  after the webhook's signature was checked. Handled once per svix-id:
 *  the company's DO first (when one of our app emails), then the
 *  account's counts and the breaker. */
export async function handleOutboundEvent(env: Env, event: { type?: unknown; created_at?: unknown; data?: any }, eventId: string | null): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const type = String(event.type || "");
  if (!eventId || !/^[A-Za-z0-9_.:-]{1,100}$/.test(eventId)) return json({ error: "no event id" }, 400);
  const d = event.data && typeof event.data === "object" ? event.data : {};
  const key = `evt:${eventId}`;
  const claimed = await env.DB.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING RETURNING email_id`)
    .bind(key, new Date().toISOString())
    .first();
  if (!claimed) return json({ duplicate: true });
  const bounce = d.bounce && typeof d.bounce === "object" ? d.bounce : {};
  const hardBounce = type === "email.bounced" && String(bounce.type || "") === "Permanent";
  // An address already on Resend's list wasn't sent to: no bounce of ours
  const countedBounce = hardBounce && String(bounce.subType || "") !== "Suppressed";
  const complaint = type === "email.complained";
  const tags = eventTags(d.tags);
  const kind: AppMailEvent["type"] | null =
    type === "email.delivered" ? "delivered" : type === "email.bounced" ? "bounced" : complaint ? "complained" : type === "email.suppressed" ? "suppressed" : type === "email.failed" ? "failed" : null;
  const resendId = String(d.email_id || "");
  if (tags && kind && /^[A-Za-z0-9_-]{1,100}$/.test(resendId)) {
    const to = singleAddress(String((Array.isArray(d.to) ? d.to[0] : d.to) || ""));
    const at = Date.parse(String(event.created_at || d.created_at || "")) || Date.now();
    const message = String(bounce.message || d.failed?.reason || d.suppressed?.message || "").slice(0, 300);
    try {
      await appMailDoor(env, tags.companyId).appMailEvent({
        type: kind,
        resendId,
        app: tags.app,
        env: tags.env,
        to,
        ...(type === "email.bounced" ? { bounceType: String(bounce.type || ""), bounceSubType: String(bounce.subType || "") } : {}),
        ...(message ? { message } : {}),
        ...(tags.newsletter ? { newsletter: true } : {}),
        at
      });
    } catch (e) {
      console.log("app mail event failed", String(e).slice(0, 120));
      await env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key).run().catch(() => null);
      return json({ error: "failed" }, 500);
    }
  }
  // A company's email sent on to its owner (owner-mail.ts): the owner's own
  // address. Their spam complaint only stops the forwards (below), never
  // puts them on the list every company's mail checks
  const ownerMailOf = ownerMailTag(d.tags);
  // The platform's suppression list (outreach.ts) takes every hard bounce,
  // suppression and complaint of the shared account, and a company's email
  // goes to its DO: the pair is blocked
  if (hardBounce || complaint || type === "email.suppressed") {
    const to = singleAddress(String((Array.isArray(d.to) ? d.to[0] : d.to) || ""));
    if (to && !(complaint && ownerMailOf)) await platformSuppress(env, to, complaint ? "complained" : type === "email.suppressed" || !countedBounce ? "suppressed" : "bounced");
    const company = companyMailTag(d.tags);
    if (company) {
      try {
        await outreachDoor(env, company).outreachEvent({
          type: complaint ? "complained" : type === "email.suppressed" ? "suppressed" : "bounced",
          to,
          ...(type === "email.bounced" ? { bounceType: String(bounce.type || ""), bounceSubType: String(bounce.subType || "") } : {})
        });
      } catch (e) {
        console.log("company mail event failed", String(e).slice(0, 120));
        await env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key).run().catch(() => null);
        return json({ error: "failed" }, 500);
      }
    }
  }
  // How well the company's email arrives (mail-record.ts). A bounce or a
  // complaint can pause the company (COMPANY_MAIL_PAUSE), before the breaker
  // below looks: tried again when its object can't be reached. Only counted: not
  const mailOf = companyMailTag(d.tags);
  const what = type === "email.delivered" ? "delivered" : countedBounce ? "bounced" : complaint ? "complained" : null;
  if (mailOf && what && resendId) {
    const at = Date.parse(String(event.created_at || "")) || Date.now();
    try {
      await appMailDoor(env, mailOf).companyMailEvent({ resendId, what, at });
    } catch (e) {
      console.log("company mail not counted", String(e).slice(0, 120));
      if (what !== "delivered") {
        await env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key).run().catch(() => null);
        return json({ error: "failed" }, 500);
      }
    }
  }
  // A forward of inbound mail (mail-routes.ts) bounced hard or was marked
  // as spam: its destination has to confirm again
  // (Suppressed too: Resend won't deliver to it, so it can't stay confirmed)
  if (hardBounce || complaint || type === "email.suppressed") {
    const fwd = forwardTag(d.tags);
    if (fwd) {
      const to = singleAddress(String((Array.isArray(d.to) ? d.to[0] : d.to) || ""));
      if (to) await forwardBounced(env.DB, fwd, to).catch((e) => console.log("forward bounce not recorded", String(e).slice(0, 120)));
    }
  }
  const { noticeEvent, noticeTag, ownerMailRefused } = await late();
  // A company's email sent on to its owner (owner-mail.ts) bounced hard or
  // was marked as spam: no more of them
  if (hardBounce || complaint || type === "email.suppressed") {
    const to = singleAddress(String((Array.isArray(d.to) ? d.to[0] : d.to) || ""));
    await ownerMailRefused(env.DB, d.tags, to, complaint ? "marked as spam" : "their mailbox refused it").catch((e) => console.log("owner mail not turned off", String(e).slice(0, 120)));
  }
  // A notice to every account (notices.ts): its send log and its own stop
  const notice = noticeTag(d.tags);
  if (notice) {
    try {
      await noticeEvent(env, notice, {
        type,
        resendId,
        hardBounce,
        countedBounce,
        message: String(bounce.message || d.failed?.reason || d.suppressed?.message || "").slice(0, 300) || undefined,
        at: Date.parse(String(event.created_at || d.created_at || "")) || Date.now()
      });
    } catch (e) {
      console.log("notice event failed", String(e).slice(0, 120));
      await env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key).run().catch(() => null);
      return json({ error: "failed" }, 500);
    }
  }
  // The account's counts (every email, ours or not) and the breaker
  try {
    if (type === "email.sent") await countMailStat(env.DB, "account", "sent");
    if (countedBounce) await countMailStat(env.DB, "account", "bounced");
    if (complaint) await countMailStat(env.DB, "account", "complained");
    // App email (previews too) and every company email (mail.ts counts its
    // sends as "apps") are what the breaker watches; a newsletter's test to
    // the founder and platform mail are not
    // ... and the forwards to owners (owner-mail.ts), counted with their company
    const risky = tags && !(tags.newsletter && tags.env === "preview") ? tags.companyId : companyMailTag(d.tags) ?? ownerMailOf;
    if (risky && countedBounce) await countMailStat(env.DB, "apps", "bounced", Date.now(), 1, risky);
    if (risky && complaint) await countMailStat(env.DB, "apps", "complained", Date.now(), 1, risky);
    if (risky && (countedBounce || complaint)) await checkBreaker(env);
  } catch (e) {
    console.log("app mail stats failed", String(e).slice(0, 120));
  }
  return json({ ok: true });
}

// ---------- Unsubscribe (List-Unsubscribe, RFC 8058 one-click) ----------

async function unsubscribeToken(secret: string, companyId: string, address: string): Promise<string> {
  const sig = await hmac(secret, `app-mail-unsubscribe\n${companyId}\n${address}`);
  return b64url(new Uint8Array(sig)).slice(0, 32);
}

/** The one-click unsubscribe link of a company's app email to one address. */
export async function unsubscribeUrl(secret: string, companyId: string, address: string, origin = `https://${PLATFORM_DOMAIN}`): Promise<string> {
  // As the page reads it back (singleAddress: lowercase)
  const a = singleAddress(address) || address;
  const q = new URLSearchParams({ c: companyId, a: b64url(new TextEncoder().encode(a)), t: await unsubscribeToken(secret, companyId, a) });
  return `${origin}${UNSUBSCRIBE_PATH}?${q}`;
}

function unsubscribePage(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head>
<body><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });
}

/** GET (a page with a button) and POST (one-click, or the button) on
 *  UNSUBSCRIBE_PATH: the address goes on the company's suppression list. */
export async function handleUnsubscribe(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const companyId = url.searchParams.get("c") || "";
  const token = url.searchParams.get("t") || "";
  let address = "";
  try {
    address = singleAddress(new TextDecoder().decode(fromB64url(url.searchParams.get("a") || "")));
  } catch {}
  const valid = !!address && /^[A-Za-z0-9-]{1,64}$/.test(companyId) && !!env.BETTER_AUTH_SECRET && timingSafeEqual(token, await unsubscribeToken(env.BETTER_AUTH_SECRET, companyId, address));
  if (!valid) return unsubscribePage(400, "Link not valid", "<p>This unsubscribe link isn't complete. Use the link from the email itself.</p>");
  const company = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(companyId).first<{ name: string }>().catch(() => null);
  const from = company?.name ? escapeHtml(company.name) : "this sender";
  if (request.method === "POST") {
    try {
      await appMailDoor(env, companyId).appMailSuppress(address, "unsubscribed");  // stored by its key (addressKey)
    } catch (e) {
      console.log("unsubscribe failed", String(e).slice(0, 120));
      return unsubscribePage(503, "Try again", "<p>That didn't work just now. Please try again in a minute.</p>");
    }
    return unsubscribePage(200, "Unsubscribed", `<p>${escapeHtml(address)} won't get email from ${from}'s apps again.</p>`);
  }
  return unsubscribePage(
    200,
    "Unsubscribe",
    `<p>Stop all email from ${from}'s apps to ${escapeHtml(address)}?</p><form method="post"><button type="submit">Unsubscribe</button></form>`
  );
}

// ---------- The company DO's part ----------

export const APP_MAIL_SQL = `
  CREATE TABLE IF NOT EXISTS app_email (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    at INTEGER NOT NULL,
    to_addr TEXT NOT NULL,
    sent_to TEXT,
    subject TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    resend_id TEXT,
    idem TEXT,
    body TEXT,
    from_addr TEXT
  );
  CREATE INDEX IF NOT EXISTS app_email_by_app ON app_email (app, env, at);
  CREATE INDEX IF NOT EXISTS app_email_by_resend ON app_email (resend_id);
  CREATE TABLE IF NOT EXISTS app_mail_suppression (
    address TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    app TEXT,
    at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_mail_event (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    address TEXT
  );
  CREATE TABLE IF NOT EXISTS app_mail_rcpt (
    address TEXT NOT NULL,
    at INTEGER NOT NULL,
    env TEXT NOT NULL DEFAULT 'production'
  );
  CREATE INDEX IF NOT EXISTS app_mail_rcpt_by_address ON app_mail_rcpt (address, at);
  CREATE TABLE IF NOT EXISTS app_mail_person (
    address TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_mail_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export type SuppressReason = "bounced" | "complained" | "suppressed" | "unsubscribed";
const SUPPRESS_TEXT: Record<string, string> = {
  bounced: "an earlier email to it bounced",
  complained: "the recipient marked an earlier email as spam",
  suppressed: "Resend won't deliver to it",
  unsubscribed: "the recipient unsubscribed"
};

/** Whether a live app's email to this address has the higher cap (ownPhoneHour,
 *  ownPhoneDay): a phone number the company rents now goes to this app, and
 *  the address is the verified one of the company's owner or of a member.
 *  Such an address can be typed into a form of that app too: then that owner
 *  or member gets at most ownPhoneDay from it. Nobody else ever gets more
 *  than the ordinary cap. null: D1 couldn't be read (the ordinary cap). */
async function phoneOwnAddress(db: D1Database, companyId: string, app: string, address: string): Promise<boolean | null> {
  try {
    const number = await db.prepare(`SELECT 1 AS x FROM phone_number WHERE company_id = ? AND app = ? AND released_at IS NULL LIMIT 1`).bind(companyId, app).first();
    if (!number) return false;
    const { results } = await db
      .prepare(
        `SELECT u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?1 AND u.emailVerified = 1
         UNION SELECT u.email FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?1 AND u.emailVerified = 1 LIMIT 200`
      )
      .bind(companyId)
      .all<{ email: string | null }>();
    const key = addressKey(address);
    return (results || []).some((r) => !!r.email && addressKey(singleAddress(r.email) || "") === key);
  } catch {
    return null;
  }
}

/** What the company DO gives the app email (CompanyApps). */
export interface AppMailHost {
  sql: any;
  env: Env;
  companyId: () => Promise<string>;
  tier: () => Promise<Tier>;
  /** Eval companies: nothing leaves OpenPolsia */
  evalCompany?: () => Promise<boolean>;
  /** Whether the app's deployed version in env asked for "email" */
  enabled: (app: string, env: AppEnv) => boolean;
  /** One line in the app's logs (appLogs) */
  log: (app: string, env: AppEnv, level: "info" | "warn", text: string) => void;
  /** Emails Resend sent, for the monthly budget */
  bill: (app: string, n: number) => void;
  /** The company's live app email was paused just now (ownerKnows: the
   *  owner's alert about it goes out elsewhere) */
  onPaused?: (reason: string, ownerKnows?: boolean) => void;
  waitUntil?: (p: Promise<unknown>) => void;
  /** The app environment's sign-in (signInLinkMail): its AUTH_SECRET, a
   *  preview's token and every active own hostname of it; null without "auth" */
  signInLink?: (app: string, env: AppEnv) => Promise<{ secret: string; previewToken: string | null; ownHosts: string[] } | null>;
  /** The founder's own hostnames of the live app that answer (custom_domain,
   *  not its users'): it sends from the email domain it is served from
   *  (mail.ts appMailRows) */
  appHosts?: (app: string) => Promise<string[]>;
}

interface CompanyFacts {
  slug: string;
  name: string;
  createdAt: string | null;
  founderEmail: string | null;
}

interface EmailRow {
  id: string;
  app: string;
  env: string;
  at: number;
  to_addr: string;
  sent_to: string | null;
  subject: string;
  status: string;
  error: string | null;
  resend_id: string | null;
  body?: string | null;
  /** The address it went out from (null: refused before one was chosen) */
  from_addr?: string | null;
}

/** How far a status is along (a later event never moves it back). */
const STATUS_RANK: Record<string, number> = { sent: 1, preview: 1, "soft-bounced": 2, delivered: 2, failed: 3, suppressed: 3, bounced: 4, complained: 5 };

export class CompanyAppMail {
  private factsCache: { at: number; value: CompanyFacts } | null = null;
  private prunedAt = 0;

  constructor(private h: AppMailHost) {}

  private get sql() {
    return this.h.sql;
  }

  /** The company's slug, name, age and the founder's address (D1, kept a minute). */
  private async facts(): Promise<CompanyFacts | null> {
    if (this.factsCache && Date.now() - this.factsCache.at < 60_000) return this.factsCache.value;
    const id = await this.h.companyId();
    const row = await this.h.env.DB.prepare(`SELECT c.slug, c.name, c.created_at, u.email FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
      .bind(id)
      .first<{ slug: string; name: string; created_at: string | null; email: string | null }>();
    if (!row?.slug) return null;
    const value = { slug: row.slug, name: row.name || row.slug, createdAt: row.created_at || null, founderEmail: singleAddress(String(row.email || "")) || null };
    this.factsCache = { at: Date.now(), value };
    return value;
  }

/** What this app environment's sign-in links may look like (signInLinkMail):
   *  its hosts on every brand's apps domain and its own hostnames. */
  private async signInCheck(app: string, env: AppEnv): Promise<SignInLinkCheck | null> {
    const [auth, facts] = await Promise.all([this.h.signInLink?.(app, env).catch(() => null) ?? null, this.facts().catch(() => null)]);
    if (!auth || !facts) return null;
    if (env === "preview" && !auth.previewToken) return null;
    const hosts = SITES_DOMAINS.map((d) => new URL(platformAppUrl(app, facts.slug, env, auth.previewToken, d)).hostname);
    // The website's live version answers on its app address too
    if (app === "site" && env === "production") hosts.push(...SITES_DOMAINS.map((d) => `site--${facts.slug}.${d}`));
    hosts.push(...auth.ownHosts.map((h) => h.toLowerCase()));
    return { secret: auth.secret, hosts };
  }

  /** Paused live app email: when and why, or null ("company_paused": the
   *  company's own email to people who never wrote, outreach.ts). */
  paused(key: "paused" | "company_paused" = "paused"): { at: string; reason: string } | null {
    const row = [...this.sql.exec("SELECT value FROM app_mail_state WHERE key = ?", key)][0] as { value: string } | undefined;
    if (!row) return null;
    try {
      const v = JSON.parse(row.value);
      return { at: String(v.at || ""), reason: String(v.reason || "") };
    } catch {
      return { at: "", reason: "paused" };
    }
  }

  /** Pause live app email (once; onPaused tells the founder and the owner). */
  pause(reason: string, now = Date.now(), ownerKnows = false): boolean {
    if (this.paused()) return false;
    this.sql.exec("INSERT INTO app_mail_state (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO NOTHING", JSON.stringify({ at: new Date(now).toISOString(), reason }));
    this.h.onPaused?.(reason, ownerKnows);
    return true;
  }

  /** After a bounce or complaint of the company's own email: pause it to
   *  people who never wrote (COMPANY_MAIL_PAUSE). The reason when it was
   *  paused now (the caller tells the founder and the owner), or null. */
  pauseCompanyMail(now = Date.now()): string | null {
    if (this.paused() || this.paused("company_paused")) return null;
    const P = COMPANY_MAIL_PAUSE;
    const c = companyMailCounts(this.sql, now - P.windowDays * DAY_MS);
    const reason =
      c.complained >= P.complaints
        ? `${c.complained === 1 ? "1 person" : `${c.complained} people`} marked an email from your company as spam.`
        : c.bounced >= P.bounces && c.bounced >= P.bounceRate * c.people
          ? `${c.bounced} of the ${c.people} people your company emailed in the last ${P.windowDays} days bounced.`
          : null;
    if (reason) this.sql.exec("INSERT INTO app_mail_state (key, value) VALUES ('company_paused', ?) ON CONFLICT(key) DO NOTHING", JSON.stringify({ at: new Date(now).toISOString(), reason }));
    return reason;
  }

  /** The owner turns it back on (admin API), the company's own email too:
   *  the counted bounces and complaints so far are forgiven, the suppression
   *  lists stay. */
  unpause(): { ok: true; wasPaused: boolean } {
    const apps = !!this.paused();
    const was = apps || !!this.paused("company_paused");
    this.sql.exec("DELETE FROM app_mail_state WHERE key IN ('paused', 'company_paused')");
    // (Only its own email was paused: what its apps' email got back still counts)
    if (apps || !was) this.sql.exec("DELETE FROM app_mail_event");
    forgiveCompanyMail(this.sql);
    return { ok: true, wasPaused: was };
  }

  /** Today's live limit for this company. paid: money was received (or D1
   *  couldn't say: then the limit doesn't drop); oncePaid: the limit after it. */
  dailyLimit(tier: Tier, createdAt: string | null, now = Date.now(), paid = true): { limit: number; young: boolean; oncePaid?: number } {
    const L = this.planLimit(tier, createdAt, now);
    return paid || L.limit <= APP_MAIL_LIMITS.unpaidDaily ? L : { limit: APP_MAIL_LIMITS.unpaidDaily, young: L.young, oncePaid: L.limit };
  }

  private planLimit(tier: Tier, createdAt: string | null, now: number): { limit: number; young: boolean } {
    const base = APP_MAIL_LIMITS.daily[tier] ?? APP_MAIL_LIMITS.daily.free;
    const made = createdAt ? Date.parse(createdAt) : NaN;
    const young = Number.isFinite(made) && now - made < APP_MAIL_LIMITS.newCompanyDays * DAY_MS;
    return { limit: young ? Math.floor(base * APP_MAIL_LIMITS.newCompanyShare) : base, young };
  }

  /** Addresses are kept for the counts of the last days: the company's daily
   *  alarm comes back until prune removed them, also when nothing is sent
   *  any more. */
  keepsAddresses(): boolean {
    return [...this.sql.exec("SELECT 1 FROM app_mail_person UNION ALL SELECT 1 FROM mail_sent UNION ALL SELECT 1 FROM mail_quota WHERE substr(kind, 1, 3) = 'to:' LIMIT 1")].length > 0;
  }

  prune(now = Date.now()) {
    if (now - this.prunedAt < 3600_000) return;
    this.prunedAt = now;
    this.sql.exec("DELETE FROM app_mail_rcpt WHERE at < ?", now - DAY_MS);
    this.sql.exec("DELETE FROM app_mail_event WHERE at < ?", now - APP_MAIL_PAUSE.windowDays * DAY_MS);
    this.sql.exec("DELETE FROM app_mail_person WHERE at < ?", now - APP_MAIL_PAUSE.windowDays * DAY_MS);
    this.sql.exec("DELETE FROM mail_sent WHERE at < ?", now - MAIL_RECORD.sentDays * DAY_MS);
    this.sql.exec("DELETE FROM app_email WHERE at < ?", now - APP_MAIL_LIMITS.logDays * DAY_MS);
    this.sql.exec("DELETE FROM mail_quota WHERE day < ?", dayOf(now - 8 * DAY_MS));
  }

  private record(row: Omit<EmailRow, "id"> & { idem?: string | null }): string {
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO app_email (id, app, env, at, to_addr, sent_to, subject, status, error, resend_id, idem, body, from_addr) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      row.app,
      row.env,
      row.at,
      row.to_addr,
      row.sent_to,
      row.subject.slice(0, APP_MAIL_LIMITS.subjectChars + 40),
      row.status,
      row.error ? row.error.slice(0, 500) : null,
      row.resend_id,
      row.idem ?? null,
      row.body ? row.body.slice(0, APP_MAIL_LIMITS.keptBodyChars) : null,
      row.from_addr ?? null
    );
    // A ring per app and environment
    this.sql.exec(
      "DELETE FROM app_email WHERE app = ? AND env = ? AND id NOT IN (SELECT id FROM app_email WHERE app = ? AND env = ? ORDER BY at DESC LIMIT ?)",
      row.app,
      row.env,
      row.app,
      row.env,
      APP_MAIL_LIMITS.logRows
    );
    const line = `email to ${row.to_addr}: ${row.status}${row.error ? ` (${row.error.slice(0, 200)})` : ""}`;
    this.h.log(row.app, row.env as AppEnv, row.status === "sent" || row.status === "preview" || row.status === "dry-run" ? "info" : "warn", line);
    return id;
  }

  /** Whether an address is on the company's suppression list (newsletters skip it). */
  isSuppressed(address: string): boolean {
    return !!this.suppressed(address);
  }

  private suppressed(address: string): { reason: string } | null {
    return ([...this.sql.exec("SELECT reason FROM app_mail_suppression WHERE address = ?", addressKey(address))][0] as { reason: string } | undefined) || null;
  }

  /** Put an address on the company's suppression list, by its key
   *  (addressKey; an earlier reason stays). */
  suppress(address: string, reason: SuppressReason, app?: string): { ok: true } {
    const one = singleAddress(address);
    const a = one ? addressKey(one) : "";
    if (a) this.sql.exec("INSERT INTO app_mail_suppression (address, reason, app, at) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO NOTHING", a, reason, app || null, new Date().toISOString());
    return { ok: true };
  }

  /** Live app email sent in the last 7 days (mail_quota "app_mail"). */
  private sentInWindow(now: number): number {
    const since = dayOf(now - (APP_MAIL_PAUSE.windowDays - 1) * DAY_MS);
    const row = [...this.sql.exec("SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota WHERE kind = 'app_mail' AND day >= ?", since)][0] as { n: number } | undefined;
    return Number(row?.n) || 0;
  }

  /** Different people mailed in the last 7 days (app_mail_person: one row a
   *  person, the last time). Emails from before it was kept count as a
   *  person each: at most the first 7 days after it was deployed. */
  private peopleInWindow(now: number): number {
    const since = now - APP_MAIL_PAUSE.windowDays * DAY_MS;
    const people = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_mail_person WHERE at >= ?", since)][0] as { n: number }).n);
    const from = this.peopleFrom();
    const firstDay = dayOf(now - (APP_MAIL_PAUSE.windowDays - 1) * DAY_MS);
    const row = [...this.sql.exec("SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota WHERE kind = 'app_mail' AND day >= ? AND day < ?", firstDay, from?.day ?? "9999")][0] as { n: number };
    return people + (Number(row.n) || 0) + (from && from.day >= firstDay ? from.before : 0);
  }

  /** The day people are kept from, and the emails sent that day before it. */
  private peopleFrom(): { day: string; before: number } | null {
    const row = [...this.sql.exec("SELECT value FROM app_mail_state WHERE key = 'people_from'")][0] as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }

  /** Different addresses that bounced hard or complained since then. */
  private countEvents(kind: "bounce" | "complaint", since: number): number {
    const row = [...this.sql.exec("SELECT COUNT(DISTINCT address) AS n FROM app_mail_event WHERE kind = ? AND at >= ?", kind, since)][0] as { n: number } | undefined;
    return Number(row?.n) || 0;
  }

  /** Why live app email should pause now, or null (APP_MAIL_PAUSE). */
  pauseReason(now = Date.now()): string | null {
    const P = APP_MAIL_PAUSE;
    const since = now - P.windowDays * DAY_MS;
    const complaints = this.countEvents("complaint", since);
    const bounces = this.countEvents("bounce", since);
    const people = this.peopleInWindow(now);
    // (A bounce can come in after its email left the window)
    const of = (n: number) => `${n} of the ${Math.max(people, n)} people your apps emailed in the last ${P.windowDays} days`;
    if (complaints >= P.complaints && complaints >= P.complaintRate * people) return `${of(complaints)} marked it as spam.`;
    if (bounces >= P.bounces && bounces >= P.bounceRate * people) return `${of(bounces)} bounced.`;
    return null;
  }

  /** Idempotency keys of sends in progress (this DO runs them one at a time
   *  between awaits: the check and the claim can't interleave) */
  private inflight = new Set<string>();

  /** One email from an app (the gateway's call). system: OpenPolsia's own
   *  email for the app (the list's confirmation, newsletter.ts): the app
   *  needn't have "email": true; every other check and limit applies. */
  async send(app: string, env: AppEnv, email: AppEmail, idempotencyKey?: string, opts: { system?: boolean } = {}): Promise<AppMailAnswer> {
    const idem = idempotencyKey ? await shortHash(`${app}\n${env}\n${idempotencyKey}`) : null;
    if (!idem) return this.sendOnce(app, env, email, null, opts);
    if (this.inflight.has(idem)) return fail(409, "concurrent_idempotent_requests", "Another request with this Idempotency-Key is still being sent. Try again in a moment.");
    this.inflight.add(idem);
    try {
      return await this.sendOnce(app, env, email, idem, opts);
    } finally {
      this.inflight.delete(idem);
    }
  }

  private async sendOnce(app: string, env: AppEnv, email: AppEmail, idem: string | null, opts: { system?: boolean } = {}): Promise<AppMailAnswer> {
    const now = Date.now();
    this.prune(now);
    const base = { app, env, at: now, to_addr: email.to, sent_to: null as string | null, subject: email.subject, resend_id: null as string | null };
    const refuse = (a: AppMailAnswer, status = "refused") => {
      this.record({ ...base, status, error: String(a.body.message || "") });
      recordRefused(this.sql, "app", "", now);
      return a;
    };
    if (appMailOff(this.h.env)) return refuse(fail(503, "application_error", "App email is turned off on OpenPolsia for now. Try again later."));
    // A company that holds customer data: its apps' email goes through
    // Resend only with a DPA (subprocessors.ts). The sign-in helper's own
    // link (signInLinkMail, exactly its text, its next set to "/") still
    // goes out: else a customer without Google or Microsoft can't sign in
    {
      const noDpa = await requireResend(this.h.env.DB, await this.h.companyId());
      if (noDpa) {
        const link = await signInLinkMail(email, await this.signInCheck(app, env));
        if (!link) return refuse(fail(403, "restricted_api_key", noDpa));
        email = { ...email, ...link };
      }
    }
    if (!opts.system && !this.h.enabled(app, env)) {
      return refuse(fail(403, "restricted_api_key", `The ${env} version of the app ${app} doesn't have email: add "email": true to its openpolsia.json and deploy it.`));
    }
    // The same Idempotency-Key within 24 hours: the first answer again
    if (idem) {
      const prior = [...this.sql.exec("SELECT id, resend_id FROM app_email WHERE idem = ? AND app = ? AND env = ? AND at > ? AND status NOT IN ('refused', 'failed')", idem, app, env, now - DAY_MS)][0] as
        | { id: string; resend_id: string | null }
        | undefined;
      if (prior) return { status: 200, body: { id: prior.resend_id || prior.id } };
    }

    let g: GlobalMail;
    try {
      g = await globalMail(this.h.env.DB, now);
    } catch (e) {
      console.error("app mail: D1 not read", String(e).slice(0, 200));
      return refuse(fail(503, "application_error", "App email is unavailable right now (OpenPolsia couldn't check its limits). Try again in a minute."), "failed");
    }
    if (g.breaker) {
      return refuse(fail(503, "application_error", "App email is paused on OpenPolsia for all companies for now (the shared sending account's bounce or complaint rate is too high). Try again later."));
    }
    const p = this.paused();
    if (p) return refuse(fail(403, "restricted_api_key", `App email is paused for this company: ${p.reason} The founder has a card about it; OpenPolsia turns it back on once the cause is fixed.`));
    const sup = this.suppressed(email.to);
    if (sup) return refuse(fail(422, "suppressed", `${email.to} is on this company's suppression list (${SUPPRESS_TEXT[sup.reason] || sup.reason}): OpenPolsia doesn't send to it again.`));
    // Someone who said no to the company's email (outreach.ts) gets none from its apps either.
    // Not so for an automatic stop, nor after a "no" once they wrote again
    const saidNo = (() => {
      try {
        return [...this.sql.exec(
          `SELECT 1 AS ok FROM outreach_suppression s WHERE address = ? AND reason != 'stop'
             AND NOT (reason = 'no' AND EXISTS (SELECT 1 FROM mail_contact c WHERE c.address = s.address AND c.source IN ('mail', 'forward') AND c.at > s.at))`,
          addressKey(email.to)
        )].length > 0;
      } catch {
        return false;
      }
    })();
    if (saidNo) return refuse(fail(422, "suppressed", `${email.to} asked this company not to email them: OpenPolsia doesn't send to it.`));
    // A preview's test address that can't receive mail: logged with its
    // body (the confirm link), not sent, no limit taken
    if (env === "preview" && exampleAddress(email.to)) {
      const id = `dry-run-${crypto.randomUUID()}`;
      this.record({ ...base, status: "dry-run", error: EXAMPLE_NOT_SENT, resend_id: id, idem, body: email.text || email.html || "" });
      return { status: 200, body: { id }, headers: { "OpenPolsia-Not-Sent": EXAMPLE_NOT_SENT } };
    }

    let facts: CompanyFacts | null;
    try {
      facts = await this.facts();
    } catch (e) {
      console.error("app mail: company not read", String(e).slice(0, 200));
      facts = null;
    }
    if (!facts) return refuse(fail(503, "application_error", "App email is unavailable right now. Try again in a minute."), "failed");
    const tier = await this.h.tier();
    const ownPhone = env === "production" && (await phoneOwnAddress(this.h.env.DB, await this.h.companyId(), app, email.to));

    // Places, each taken synchronously and given back when the send fails
    const undo: (() => void)[] = [];
    const giveBack = () => {
      for (const u of undo.splice(0)) u();
    };
    const { limit, young, oncePaid } = this.dailyLimit(tier, facts.createdAt, now, tier !== "paid" || (await knownPaidCompany(this.h.env.DB, await this.h.companyId())) !== false);
    if (!this.peopleFrom()) this.sql.exec("INSERT INTO app_mail_state (key, value) VALUES ('people_from', ?)", JSON.stringify({ day: dayOf(now), before: dailyCount(this.sql, "app_mail") }));
    if (env === "preview") {
      // A preview: its own small cap instead of the company's live daily
      // limit (the breaker and the pause rates still see its email)
      if (!reserveDailyCount(this.sql, "app_mail_preview", APP_MAIL_LIMITS.previewDaily)) {
        return refuse(fail(429, "daily_quota_exceeded", `This company's previews sent ${APP_MAIL_LIMITS.previewDaily} emails today, the daily limit for previews. Try again tomorrow, test with an address on example.com (logged, not sent), or put the app live.`));
      }
      undo.push(() => releaseDailyCount(this.sql, "app_mail_preview"));
    } else {
      const share = shareCap(g);
      if (share < limit && dailyCount(this.sql, "app_mail") >= share) {
        return refuse(fail(429, "daily_quota_exceeded", `This company's apps sent ${share} emails today: one company's share of OpenPolsia's shared sending (${APP_MAIL_LIMITS.share * 100}% of its daily volume). Try again tomorrow.`));
      }
      if (!reserveDailyCount(this.sql, "app_mail", limit)) {
        return refuse(fail(429, "daily_quota_exceeded", `This company's apps sent ${limit} emails today, the daily limit${oncePaid ? " until the first payment" : young ? ` for a company's first ${APP_MAIL_LIMITS.newCompanyDays} days` : ""}. Try again tomorrow.${oncePaid ? payLifts(null, false, oncePaid / limit) : ""}`));
      }
      undo.push(() => releaseDailyCount(this.sql, "app_mail"));
    }
    // The per-minute and per-recipient caps (app_mail_rcpt: a row per send,
    // with its environment). Live counts live sends only, so testing a
    // preview never uses up live's places; a preview counts all, so nobody
    // gets more than the caps from previews and live together. A phone app's
    // to the owner or a member are kept as 'phone': they count for that app's
    // own higher cap, and don't use up the other apps' (a sign-in link)
    const scope = env === "preview" ? "" : " AND env != 'preview'";
    const scopeTo = env === "preview" || ownPhone ? scope : " AND env = 'production'";
    const [perHour, perDay] = ownPhone ? [APP_MAIL_LIMITS.ownPhoneHour, APP_MAIL_LIMITS.ownPhoneDay] : [APP_MAIL_LIMITS.perRecipientHour, APP_MAIL_LIMITS.perRecipientDay];
    // (The phone app paces its emails by it, and keeps the one it knows when it
    // isn't there: skills/add-phone/template-log.md)
    const limitHeader: Record<string, string> = ownPhone === null ? {} : { "OpenPolsia-Recipient-Limit": `${perHour} an hour, ${perDay} a day` };
    // One company's email per minute
    const perMinute = young ? APP_MAIL_LIMITS.companyPerMinuteYoung : APP_MAIL_LIMITS.companyPerMinute;
    const lastMinute = Number(([...this.sql.exec(`SELECT COUNT(*) AS n FROM app_mail_rcpt WHERE at > ?${scope}`, now - 60_000)][0] as any)?.n) || 0;
    if (lastMinute >= perMinute) {
      giveBack();
      return refuse(fail(429, "rate_limit_exceeded", `This company's apps sent ${lastMinute} emails in the last minute: at most ${perMinute} a minute. Try again in a minute.`, { "retry-after": "60" }));
    }
    const key = addressKey(email.to);
    const count = (since: number) => Number(([...this.sql.exec(`SELECT COUNT(*) AS n FROM app_mail_rcpt WHERE address = ? AND at > ?${scopeTo}`, key, since)][0] as any)?.n) || 0;
    const hour = count(now - 3600_000);
    const day = count(now - DAY_MS);
    if (hour >= perHour || day >= perDay) {
      giveBack();
      return refuse(
        fail(429, "rate_limit_exceeded", `${email.to} already got ${hour >= perHour ? `${hour} emails in the last hour` : `${day} emails in the last day`} from this company's apps: at most ${perHour} an hour and ${perDay} a day per recipient.`, limitHeader)
      );
    }
    // Who was mailed, for the bounce and complaint rates
    const was = ([...this.sql.exec("SELECT at FROM app_mail_person WHERE address = ?", key)][0] as { at: number } | undefined)?.at;
    this.sql.exec("INSERT INTO app_mail_person (address, at) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET at = excluded.at", key, now);
    undo.push(() => {
      if (was === undefined) this.sql.exec("DELETE FROM app_mail_person WHERE address = ? AND at = ?", key, now);
      else this.sql.exec("UPDATE app_mail_person SET at = ? WHERE address = ? AND at = ?", was, key, now);
    });
    const rid = ([...this.sql.exec("INSERT INTO app_mail_rcpt (address, at, env) VALUES (?, ?, ?) RETURNING rowid AS r", key, now, ownPhone ? "phone" : env)][0] as { r: number }).r;
    undo.push(() => this.sql.exec("DELETE FROM app_mail_rcpt WHERE rowid = ?", rid));

    const companyId = await this.h.companyId();
    const sentTo = email.to;
    const { subject, html, text } = email;
    const kept = env === "preview" ? email.text || email.html || "" : null;

    // The app's own address when the company may send from it, else the
    // default: on the domain the app is served from when that is a verified
    // email domain, else the company's default (and "from" stays in
    // OpenPolsia-Rewritten)
    const verified = await verifiedMailDomains(this.h.env.DB, companyId);
    // (Only when a verified domain isn't the default can the app's own one differ from it)
    const rows = appMayHaveOwnSender(verified) ? appMailRows(verified, (await this.h.appHosts?.(app).catch(() => null)) || []) : verified;
    const brand = await companyBrand(this.h.env.DB, companyId);
    const asked = email.fromAddress ? resolveFrom(facts.slug, rows, email.fromAddress, brand) : null;
    // (With no address asked for, resolveFrom always has the default)
    const identity = asked && !("error" in asked) ? asked : (resolveFrom(facts.slug, rows, undefined, brand) as { address: string; replyTo: string | null; custom: boolean });
    const rewritten = identity.custom ? email.rewritten.filter((r) => r !== "from") : email.rewritten;
    // Mail from this address is the company's own from now on (no loops)
    if (identity.custom) await recordSentFrom(this.h.env.DB, companyId, identity.address);

    if (await this.h.evalCompany?.().catch(() => false)) {
      const id = `dry-run-${crypto.randomUUID()}`;
      this.record({ ...base, sent_to: sentTo, from_addr: identity.address, status: "dry-run", error: null, resend_id: id, idem, body: email.text || email.html || "" });
      return { status: 200, body: { id } };
    }
    // All companies' app email: a slot in this second (D1; refused when D1 fails)
    if (!(await sendSlot(this.h.env.DB))) {
      giveBack();
      return refuse(fail(429, "rate_limit_exceeded", "OpenPolsia's app email is busy right now. Try again in a few seconds.", { "retry-after": "5" }));
    }

    const name = (email.fromName || displayName(`${facts.name} <x@x.x>`) || facts.slug).replace(/"/g, "");
    const headers: Record<string, string> = {};
    if (email.entityRefId) headers["X-Entity-Ref-ID"] = email.entityRefId;
    // A preview to the founder or the team (testing) has no one-click
    // unsubscribe: it would also stop their live sign-in links
    if (env === "production" || !(await companyPerson(this.h.env.DB, companyId, facts.founderEmail || "", email.to))) {
      headers["List-Unsubscribe"] = `<${await unsubscribeUrl(this.h.env.BETTER_AUTH_SECRET, companyId, email.to)}>`;
      headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
    }
    const replyTo = email.replyTo || identity.replyTo;
    const payload: Record<string, unknown> = {
      from: `"${name}" <${identity.address}>`,
      to: [sentTo],
      subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      ...(email.attachments?.length ? { attachments: email.attachments.map((a) => ({ filename: a.filename, content: a.content, content_type: a.contentType })) } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      tags: [
        { name: "op_company", value: companyId },
        { name: "op_app", value: app },
        { name: "op_env", value: env }
      ]
    };
    const resendIdem = idem ? `op-${companyId}-${idem}` : undefined;
    // Resend's rate limit is the account's: one more try a second later
    const r: ResendAnswer = await resendSend(this.h.env.RESEND_API_KEY, payload, resendIdem, { retry429: 1 });
    if (!r.ok) {
      giveBack();
      const answer =
        r.status === 429
          ? fail(429, "rate_limit_exceeded", "The sending service is busy. Try again in a minute.", { "retry-after": String(r.retryAfter || 60) })
          : r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 403
            ? fail(422, "validation_error", `Resend refused the email: ${r.message}`)
            : fail(502, "application_error", "Sending failed. Try again in a minute.");
      console.log("app mail: resend refused", r.status, r.message.slice(0, 200));
      return refuse(answer, "failed");
    }
    recordSent(this.sql, { resendId: r.id, kind: "app", domain: recordDomain(facts.slug, identity.address), to: email.to }, now);
    // One email, and one more for each started MB of attachments
    const attached = (email.attachments || []).reduce((n, a) => n + a.bytes, 0);
    this.h.bill(app, 1 + Math.ceil(attached / (1024 * 1024)));
    const stat = countMailStat(this.h.env.DB, "apps", "sent", now, 1, companyId).catch((e) => console.error("app mail stat failed", String(e).slice(0, 200)));
    if (this.h.waitUntil) this.h.waitUntil(stat);
    else await stat;
    this.record({ ...base, sent_to: sentTo, from_addr: identity.address, status: "sent", error: null, resend_id: r.id || null, idem, body: kept });
    return {
      status: 200,
      body: { id: r.id },
      headers: {
        ...(rewritten.length ? { "OpenPolsia-Rewritten": rewritten.join(", ") } : {}),
        "OpenPolsia-From": identity.address,
        ...limitHeader
      }
    };
  }

  /** An event from Resend's webhook for one of this company's app emails. */
  event(ev: AppMailEvent): { ok: true } {
    const now = Date.now();
    this.prune(now);
    const row = [...this.sql.exec("SELECT id, to_addr, sent_to, status FROM app_email WHERE resend_id = ?", String(ev.resendId))][0] as { id: string; to_addr: string; sent_to: string | null; status: string } | undefined;
    const to = singleAddress(row?.to_addr || ev.to || "");
    const hard = ev.type === "bounced" && ev.bounceType === "Permanent";
    const status = ev.type === "bounced" ? (hard ? "bounced" : "soft-bounced") : ev.type;
    if (row && (STATUS_RANK[status] || 0) > (STATUS_RANK[row.status] || 0)) {
      this.sql.exec("UPDATE app_email SET status = ?, error = COALESCE(?, error) WHERE id = ?", status, ev.message ? ev.message.slice(0, 500) : null, row.id);
    }
    // A preview copy to the founder (before 14 Dec 2026) or a newsletter's
    // test to the founder: nothing about the recipient
    if (!to || (row?.sent_to && row.sent_to !== row.to_addr) || (ev.newsletter && ev.env !== "production")) return { ok: true };
    if (hard) this.suppress(to, "bounced", ev.app);
    else if (ev.type === "complained") this.suppress(to, "complained", ev.app);
    else if (ev.type === "suppressed") this.suppress(to, "suppressed", ev.app);
    const what = ev.type === "delivered" || ev.type === "complained" ? ev.type : hard && ev.bounceSubType !== "Suppressed" ? "bounced" : null;
    if (what) recordEvent(this.sql, String(ev.resendId), what, ev.at);
    // A newsletter's: its own rates decide (newsletter.ts NEWSLETTER_PAUSE)
    if (ev.newsletter) return { ok: true };
    const at = Number.isFinite(ev.at) && ev.at <= now ? ev.at : now;
    let counted = false;
    if (hard && ev.bounceSubType !== "Suppressed") {
      this.sql.exec("INSERT INTO app_mail_event (at, kind, address) VALUES (?, 'bounce', ?)", at, addressKey(to));
      counted = true;
    } else if (ev.type === "complained") {
      this.sql.exec("INSERT INTO app_mail_event (at, kind, address) VALUES (?, 'complaint', ?)", at, addressKey(to));
      counted = true;
    }
    if (counted && !this.paused()) {
      const reason = this.pauseReason(now);
      if (reason) this.pause(reason, now);
    }
    return { ok: true };
  }

  /** Today's numbers and the state, for appEmailLog and the admin API. */
  async status(): Promise<Record<string, unknown>> {
    const now = Date.now();
    let limit: number | null = null;
    try {
      const facts = await this.facts();
      const paid = (await knownPaidCompany(this.h.env.DB, await this.h.companyId())) !== false;
      limit = this.dailyLimit(await this.h.tier(), facts?.createdAt || null, now, paid).limit;
    } catch {}
    const since = now - APP_MAIL_PAUSE.windowDays * DAY_MS;
    return {
      paused: this.paused(),
      today: { sent: dailyCount(this.sql, "app_mail"), limit, previewSent: dailyCount(this.sql, "app_mail_preview"), previewLimit: APP_MAIL_LIMITS.previewDaily },
      last7Days: { sent: this.sentInWindow(now), people: this.peopleInWindow(now), hardBounces: this.countEvents("bounce", since), complaints: this.countEvents("complaint", since) },
      companyMail: { paused: this.paused("company_paused"), last7Days: companyMailCounts(this.sql, now - COMPANY_MAIL_PAUSE.windowDays * DAY_MS) },
      suppressed: Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_mail_suppression")][0] as any)?.n) || 0
    };
  }

  /** The emails of one app environment since a time (testApp). */
  since(app: string, env: AppEnv, at: number): EmailRow[] {
    return [...this.sql.exec("SELECT id, app, env, at, to_addr, sent_to, from_addr, subject, status, error, resend_id FROM app_email WHERE app = ? AND env = ? AND at >= ? ORDER BY at, rowid", app, env, at)] as EmailRow[];
  }

  /** appEmailLog: the last emails of one app environment, or one in full. */
  async log(input: { app: string; env?: AppEnv; limit?: number; id?: string }): Promise<Record<string, unknown>> {
    const env: AppEnv = input.env === "preview" ? "preview" : "production";
    if (input.id) {
      const r = [...this.sql.exec("SELECT * FROM app_email WHERE id = ? AND app = ?", String(input.id), input.app)][0] as EmailRow | undefined;
      if (!r) return { error: `No email ${input.id} of the app ${input.app}.` };
      return {
        ...emailView(r),
        ...(r.body ? { body: wrapUntrusted(`body of an email the app ${r.app} sent (${r.env})`, r.body) } : { bodyNote: "Only preview emails keep their body." })
      };
    }
    const limit = Math.min(Math.max(Math.floor(Number(input.limit) || 20), 1), 100);
    const rows = [...this.sql.exec("SELECT id, app, env, at, to_addr, sent_to, from_addr, subject, status, error, resend_id, body IS NOT NULL AS has_body FROM app_email WHERE app = ? AND env = ? ORDER BY at DESC, rowid DESC LIMIT ?", input.app, env, limit)] as (EmailRow & { has_body: number })[];
    return {
      app: input.app,
      env,
      count: rows.length,
      ...(rows.length
        ? { emails: wrapUntrusted(`emails the app ${input.app} sent (${env}), newest first`, rows.map(formatEmailLine).join("\n")) }
        : { note: `No emails from ${input.app} (${env}) yet.` }),
      ...(await this.status()),
      ...(env === "preview"
        ? { previewNote: `Preview email goes to the real recipient (at most ${APP_MAIL_LIMITS.previewDaily} a day: previewSent); to an example.com address it is logged, not sent. appLogs emails with an id shows one in full (its body: find a confirm link there and open it with testApp).` }
        : {})
    };
  }

  /** Company deleted. */
  destroy() {
    for (const t of ["app_email", "app_mail_suppression", "app_mail_event", "app_mail_rcpt", "app_mail_person", "app_mail_state"]) this.sql.exec(`DELETE FROM ${t}`);
  }
}

function emailView(r: EmailRow) {
  return {
    id: r.id,
    at: new Date(r.at).toISOString(),
    to: wrapUntrusted(`recipient of an email the app ${r.app} sent`, r.to_addr),
    ...(r.sent_to && r.sent_to !== r.to_addr ? { sentTo: r.sent_to } : {}),
    ...(r.from_addr ? { from: r.from_addr } : {}),
    subject: wrapUntrusted(`subject of an email the app ${r.app} sent`, r.subject),
    status: r.status,
    ...(r.error ? { error: wrapUntrusted(`why an email of the app ${r.app} wasn't sent`, r.error) } : {}),
    ...(r.resend_id ? { resendId: r.resend_id } : {})
  };
}

function formatEmailLine(r: EmailRow & { has_body?: number }): string {
  return [
    new Date(r.at).toISOString(),
    r.status.padEnd(12),
    `to ${r.to_addr}`,
    r.sent_to && r.sent_to !== r.to_addr ? `(copy to the founder)` : "",
    JSON.stringify(r.subject) + (r.error ? `: ${r.error}` : ""),
    r.from_addr ? `(from ${r.from_addr})` : "",
    `[id ${r.id}${r.has_body ? ", body kept" : ""}]`
  ]
    .filter(Boolean)
    .join(" ");
}

/** testApp's `emails`: what the request sent. */
export function testEmails(app: string, rows: EmailRow[]): { emails?: string } {
  if (!rows.length) return {};
  return { emails: wrapUntrusted(`emails the app ${app} sent during this request (appLogs emails with the id shows one in full)`, rows.map(formatEmailLine).join("\n")) };
}
