// Inbound email for a company, from two places, handled the same way:
// - Cloudflare Email Routing: <slug>@openpolsia.app and <slug>@firmkit.cloud
//   (every brand's company address, the same company for one slug;
//   worker.ts email(), fromCloudflare);
// - Resend: any address at a company's own domain, once that domain is
//   verified and receiving (mail-domain.ts), through the webhook
//   POST /webhooks/resend-inbound (handleResendInbound).
// Both become an InboundMail and go to handleInboundMail:
// 1. The email is stored in the company's inbox (the AI sees mail from
//    outside only inside untrusted markers).
// 2. An email from the founder (isFromOwner) starts the founder's
//    founder_email routine when one is set (it stays in the inbox like any
//    other). Strict, and when in doubt it's not the founder:
//    exactly one From header that is exactly "addr" or "Name <addr>" (no
//    address, quote, comment, group or list in the name), the envelope
//    sender the same address (Resend: its top-level from too), and DMARC
//    pass for exactly the owner's domain. Through Resend: its own dmarc
//    result. Through Cloudflare (cloudflareFounderAuth): BOTH the topmost
//    Authentication-Results and the topmost ARC-Authentication-Results must
//    be by mx.cloudflare.net and say exactly one dmarc=pass with header.from
//    the owner's domain (parsed per RFC 8601, quotes and comments aware).
//    Cloudflare's MX prepends its headers, so the topmost of a kind is its
//    own whenever it writes that kind; a sender can only add headers below.
//    If Cloudflare writes only one of the two kinds, the sender's forged
//    other one would be topmost of its kind, but both must agree, and the
//    real one says what Cloudflare saw. Residual case: if Cloudflare writes
//    neither, a sender could forge both; the "inbound auth shape" log line
//    (worker.ts) shows what it writes. Founders whose domain has no DMARC
//    record (through Resend also p=none, which it reports as "gray") can't
//    give instructions by email; their mail is an ordinary inbox email.
//    A customer's email (not automated) starts the email routine
//    (routine-triggers.ts: the email id and a customer's address, never
//    the subject or body).
// 3. Automated mail (auto-replies, bounces, lists, and the company's own
//    addresses: <slug>@openpolsia.app, <slug>@firmkit.cloud and the
//    default address of each of its own domains) starts no routine and
//    never waits for a reply, so nothing can loop.
//    What a person from outside wrote also goes to the owner's own mailbox,
//    unless they turned that off (owner-mail.ts).
// 4. A copy of someone's own mailbox (copied-mail.ts: the company is not in
//    To or Cc, a known mailbox is From, To or Cc; a mail admin added the
//    company as an extra envelope recipient) is
//    stored with the mailbox it is of (email.copy_of). It is never the
//    founder's instruction, never waits for a reply and starts no routine.
//
// The webhook: the Svix-style signature (svix-id, svix-timestamp,
// svix-signature; RESEND_WEBHOOK_SECRET, whsec_...) is checked with
// WebCrypto, timestamps older than 5 minutes are refused. email.received
// is inbound mail; email.sent, .delivered, .bounced, .complained,
// .suppressed and .failed go to app-mail.ts (handleOutboundEvent). The
// payload of email.received has no body or headers, so the email
// is fetched from Resend's receiving API. A company gets it only when one
// of the To or Cc addresses is at one of our verified, receiving domains
// (To and Cc are written by the sender too: what makes it safe is that the
// domain must be ours). received_for is ignored (Resend takes it from
// Received headers), and so is Bcc: mail that reaches us only by Bcc or a
// mailing list isn't delivered. Each company gets the email once, tagged
// with the address it was sent to (to_addr; any address on the domain
// arrives, and a reply goes out from it, mail.ts replyFromFor). The
// company's routing rules (mail-routes.ts) decide first: drop (not kept),
// forward to a confirmed outside address (forwardInbound, guarded there),
// an app's email handler (mailToApp, app-email.ts), or the inbox (the
// default, and whenever a forward or the app can't take it). Resend
// retries webhooks: the
// email id is claimed in D1 (mail_inbound_seen) first, so it's handled once;
// when something fails before it's stored, the claim is given back and the
// webhook answers 5xx, so Resend tries again. Which of our domains each
// email came to is noted too ("<id>><domain>"), for a domain's move
// (mail-move.ts seedInboundSeen).

import { requireDpaStrict } from "../../platform/subprocessors";
import { withMembers } from "../../platform/members";
import type { Env, Company } from "../../platform/types";
import { timingSafeEqual } from "../../platform/encode";
import { isAutomatedEmail } from "../../platform/cards";
import { reserveDailyLimit } from "../../platform/caps";
import { addressIn, decodeMimeWords, recordSentFrom, resendSend, resolveFrom, verifiedMailDomains } from "./mail";
import { companiesForRecipients, listMailDomains } from "./mail-domain";
import { FORWARD_KIND } from "./mail-forward";
import { APP_MAILS_PER_DAY, FORWARDS_PER_DAY, routeFor } from "./mail-routes";
import { claimAppMail, deliverToApp, emailKept, endAppMail, mailTestArrived } from "./app-email";
import { companyAddresses } from "../../platform/hosts";
import { companyBrand, type Brand } from "../../platform/brand";
import { mailBody } from "../../platform/ideas/mime";
import { routineEvent, oneLine, type RoutineEvent } from "../../mcp/routine-triggers";
import { OUTBOUND_EVENT_TYPES, appMailOff, breakerTripped, handleOutboundEvent } from "./app-mail";
import { outreachDoor } from "./outreach";
import { copyOf, copyRecipients, type CopyInfo } from "./copied-mail";
import { FORWARD_HEADER, forwardToOwner } from "./owner-mail";
import { addressKey } from "./mail";
import { companyDo } from "../../platform/company-region";

export interface HeaderGetter {
  get(name: string): string | null;
}

/** One inbound email, wherever it came from. */
export interface InboundMail {
  /** The (first) From header as sent, for the inbox */
  from: string;
  /** Every From header value (founder detection needs exactly one) */
  fromHeaders: string[];
  /** The envelope sender (MAIL FROM; Resend: the Return-Path). "" for the
   *  null sender of a bounce (<>); null when unknown (no Return-Path, or more
   *  than one) */
  envelopeFrom: string | null;
  /** The company address it was sent to */
  to: string;
  /** Decoded, one line */
  subject: string;
  text: string;
  /** The names of its attachments: the files themselves aren't kept */
  attachments?: string[];
  headers: HeaderGetter;
  messageId: string;
  references: string;
  /** Cloudflare: the topmost Authentication-Results and the topmost
   *  ARC-Authentication-Results (its MX adds them on top; anything below
   *  may come from the sender) */
  cloudflareAuth?: { ar: string | null; arc: string | null };
  /** Cloudflare: where the authentication headers are (no addresses), for
   *  the "inbound auth shape" log line (authShape) */
  authShape?: string;
  /** Resend: SPF / DKIM / DMARC as its receiving server computed them */
  authentication?: { spf?: string | null; dkim?: string | null; dmarc?: string | null } | null;
  /** Resend: its own top-level from (must be the founder too) */
  resendFrom?: string;
  /** Resend's id of it: the inbox keeps it once, under an id of its own
   *  (company-do.ts /emails) */
  receivedId?: string;
}

/** The authserv-id of Cloudflare Email Routing's MX in its authentication
 *  results (as in its ARC-Authentication-Results: "i=1; mx.cloudflare.net; ...") */
export const CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net";

const LOCAL_DOMAIN = "[^\\s@<>()\\[\\],:;\"\\\\]+@[^\\s@<>()\\[\\],:;\"\\\\]+";

/** The address of a From value that is exactly "addr", "<addr>" or
 *  "Name <addr>" / "\"Name\" <addr>" with a plain name (no @, < >, quotes
 *  inside, ( ), commas, colons or semicolons); else "" (a display name or
 *  comment holding an address, a group, a list: not trusted). */
export function strictFromAddress(value: unknown): string {
  const v = typeof value === "string" ? value.trim() : "";
  // Printable ASCII only (a Kelvin sign K lowercases to k, and so on)
  if (!v || v.length > 400 || !/^[\x20-\x7e]+$/.test(v)) return "";
  let m = v.match(new RegExp(`^<?(${LOCAL_DOMAIN})>?$`));
  if (m && (v.startsWith("<") === v.endsWith(">"))) return m[1].toLowerCase();
  m = v.match(new RegExp(`^(?:"([^"@<>(),:;\\\\]*)"|([^"@<>(),:;\\\\]*?))\\s*<(${LOCAL_DOMAIN})>$`));
  return m ? m[3].toLowerCase() : "";
}

/** The Return-Path / envelope value: the address, "" for <>, null when it
 *  isn't exactly one plain address. */
export function envelopeAddress(value: unknown): string | null {
  const v = typeof value === "string" ? value.trim() : "";
  if (/^<\s*>$/.test(v)) return "";
  if (!/^[\x20-\x7e]+$/.test(v)) return null;
  const m = v.match(new RegExp(`^<?(${LOCAL_DOMAIN})>?$`));
  return m && v.startsWith("<") === v.endsWith(">") ? m[1].toLowerCase() : null;
}

/** The header block of a raw message: [lowercase name, unfolded value], top first. */
export function rawHeaders(raw: string): [string, string][] {
  const end = raw.search(/\r?\n\r?\n/);
  const block = end === -1 ? raw : raw.slice(0, end);
  const out: [string, string][] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1][1] += " " + line.trim();
    else {
      const i = line.indexOf(":");
      if (i > 0) out.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
    }
    if (out.length > 500) break;
  }
  return out;
}

/** The order and authors of the top 5 Authentication-Results /
 *  ARC-Authentication-Results / ARC-Seal headers, compact and without
 *  anything the sender wrote: "index:name:cf|other:i=N" (cf: the authserv-id
 *  is mx.cloudflare.net). Logged on the Cloudflare path to see what Email
 *  Routing really writes (see cloudflareFounderAuth). */
export function authShape(block: [string, string][]): string {
  const clean = (x: string) => x.toLowerCase().replace(/[^a-z0-9.=-]/g, "").slice(0, 60);
  const out: string[] = [];
  block.forEach(([name, value], index) => {
    if (out.length >= 5 || !["authentication-results", "arc-authentication-results", "arc-seal"].includes(name)) return;
    const parts = value.split(";").map((p) => p.trim());
    const i = parts.find((p) => /^i=\d+$/i.test(p));
    const id = name === "arc-seal" ? "" : (name === "authentication-results" ? parts[0] : parts.find((p) => p && !/^i=/i.test(p)) || "").split(/\s+/)[0];
    const who = name === "arc-seal" ? "" : (id || "").toLowerCase() === CLOUDFLARE_AUTHSERV_ID ? "cf" : "other";
    out.push([index, name, who, i ? clean(i) : ""].filter((x) => x !== "").join(":"));
  });
  return out.join(",") || "none";
}

/** An Authentication-Results value (RFC 8601): the authserv-id and each
 *  result as { method, result, props }. Quoted strings stay whole (a ";" in
 *  them doesn't start a result), comments are dropped. null when it can't
 *  be read (unbalanced quotes or parentheses, a result that isn't
 *  method=result): then nothing in it counts. */
export function parseAuthResults(value: string): { id: string; results: { method: string; result: string; props: Map<string, string[]> }[] } | null {
  // Real ones are well under 1 KB; a huge value is refused, not parsed
  if (value.length > 8192) return null;
  const toks: string[] = [];
  let cur = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === "\\") cur += value[++i] ?? "";
      else if (c === '"') quoted = false;
      else cur += c;
      continue;
    }
    if (depth) {
      if (c === "\\") i++;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(") {
      depth++;
      if (cur) toks.push(cur);
      cur = "";
    } else if (c === ";") {
      if (cur) toks.push(cur);
      toks.push(";");
      cur = "";
    } else if (/\s/.test(c)) {
      if (cur) toks.push(cur);
      cur = "";
    } else cur += c;
  }
  if (quoted || depth) return null;
  if (cur) toks.push(cur);
  const groups: string[][] = [[]];
  for (const t of toks) {
    if (t === ";") groups.push([]);
    else groups[groups.length - 1].push(t);
  }
  const [head, ...rest] = groups;
  const results: { method: string; result: string; props: Map<string, string[]> }[] = [];
  for (const g of rest) {
    if (!g.length) continue;
    const m = g[0].toLowerCase().match(/^([a-z0-9-]+)=([a-z0-9-]+)$/);
    if (!m) return null;
    const props = new Map<string, string[]>();
    for (const t of g.slice(1)) {
      const e = t.indexOf("=");
      if (e < 1) continue;
      const k = t.slice(0, e).toLowerCase();
      const list = props.get(k);
      if (list) list.push(t.slice(e + 1).toLowerCase());
      else props.set(k, [t.slice(e + 1).toLowerCase()]);
    }
    results.push({ method: m[1], result: m[2], props });
  }
  return { id: (head[0] || "").toLowerCase(), results };
}

/** One Cloudflare authentication results value passes for `domain`: by
 *  mx.cloudflare.net, exactly one dmarc result, "pass", and its header.from
 *  exactly the domain. ARC: the leading "i=N;" is its instance, not a result. */
export function cloudflareDmarcPasses(value: string | null | undefined, domain: string, arc = false): boolean {
  if (!value || !domain) return false;
  const v = arc ? value.replace(/^\s*i=\d+\s*;/i, "") : value;
  const p = parseAuthResults(v);
  if (!p || p.id !== CLOUDFLARE_AUTHSERV_ID) return false;
  const dmarc = p.results.filter((r) => r.method === "dmarc");
  const from = dmarc[0]?.props.get("header.from") || [];
  return dmarc.length === 1 && dmarc[0].result === "pass" && from.length === 1 && from[0] === domain.toLowerCase();
}

/** The Cloudflare path's proof: both the topmost Authentication-Results and
 *  the topmost ARC-Authentication-Results pass (see the top of this file). */
export function cloudflareFounderAuth(auth: { ar: string | null; arc: string | null } | undefined, domain: string): boolean {
  return !!auth && cloudflareDmarcPasses(auth.ar, domain) && cloudflareDmarcPasses(auth.arc, domain, true);
}

/** True only when an inbound email really comes from the founder (see the
 *  top of this file): exactly one strict From header and the envelope
 *  sender both exactly the owner's address (Resend: its top-level from
 *  too, so a second From can't hide in merged headers), and DMARC pass for
 *  the owner's domain. Anything else is a normal, untrusted email. */
/** The company's admin or member (not the owner) who really sent this
 *  email, by isFromOwner's strict check against each one's verified Google
 *  email, or null. Before migration 0072, or on a failed read: null. */
export async function memberSender(db: D1Database, companyId: string, mail: Parameters<typeof isFromOwner>[0]): Promise<string | null> {
  const emails = await withMembers(
    async () =>
      (
        await db
          .prepare(`SELECT lower(u.email) AS email FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? AND u.emailVerified = 1`)
          .bind(companyId)
          .all<{ email: string | null }>()
      ).results ?? [],
    () => []
  ).catch(() => [] as { email: string | null }[]);
  for (const e of emails) if (e.email && isFromOwner(mail, e.email)) return e.email;
  return null;
}

/** The owner or someone in the team really sent it (isFromOwner, memberSender). */
async function teamSender(db: D1Database, company: Pick<Company, "id" | "user_id">, mail: Parameters<typeof isFromOwner>[0]): Promise<boolean> {
  const owner = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string | null }>().catch(() => null);
  if (owner?.email && isFromOwner(mail, owner.email.toLowerCase())) return true;
  return !!(await memberSender(db, company.id, mail));
}

export function isFromOwner(
  mail: Pick<InboundMail, "fromHeaders" | "envelopeFrom" | "cloudflareAuth" | "authentication" | "resendFrom">,
  ownerEmail: string
): boolean {
  const owner = ownerEmail.trim().toLowerCase();
  if (!owner || mail.fromHeaders.length !== 1) return false;
  if (strictFromAddress(mail.fromHeaders[0]) !== owner || (mail.envelopeFrom || "").toLowerCase() !== owner) return false;
  if (mail.authentication !== undefined) return strictFromAddress(mail.resendFrom) === owner && mail.authentication?.dmarc === "pass";
  return cloudflareFounderAuth(mail.cloudflareAuth, owner.split("@")[1]);
}

/** Two domains align (DMARC relaxed alignment, without the public suffix
 *  list): the same, or one under the other. */
function aligned(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/\.$/, "");
  const y = b.toLowerCase().replace(/\.$/, "");
  return !!x && !!y && (x === y || x.endsWith("." + y) || y.endsWith("." + x));
}

/** One authentication results value (parsed): DMARC passed for the From
 *  domain, or DKIM or SPF passed for a domain aligned with it; never when
 *  DMARC failed. */
function alignedPass(value: string | null | undefined, fromDomain: string, arc = false): boolean {
  if (!value) return false;
  const p = parseAuthResults(arc ? value.replace(/^\s*i=\d+\s*;/i, "") : value);
  if (!p || p.id !== CLOUDFLARE_AUTHSERV_ID) return false;
  if (p.results.some((r) => r.method === "dmarc" && r.result === "fail")) return false;
  return p.results.some((r) => {
    if (r.result !== "pass") return false;
    if (r.method === "dmarc") return (r.props.get("header.from") || []).some((d) => aligned(d, fromDomain));
    if (r.method === "dkim") return [...(r.props.get("header.d") || []), ...(r.props.get("header.i") || []).map((i) => i.slice(i.lastIndexOf("@") + 1))].some((d) => aligned(d, fromDomain));
    if (r.method === "spf") return (r.props.get("smtp.mailfrom") || []).map((m) => m.slice(m.lastIndexOf("@") + 1)).some((d) => aligned(d, fromDomain));
    return false;
  });
}

/** The From address when the receiving server authenticated it, else "":
 *  exactly one plain From header; Resend: its top-level from the same and
 *  DMARC passed (nothing else); Cloudflare: its topmost
 *  Authentication-Results and ARC-Authentication-Results both pass for the
 *  From domain (alignedPass).
 *  Used to tell who really wrote to a company (outreach.ts: known). */
export function fromAuthenticated(mail: Pick<InboundMail, "fromHeaders" | "envelopeFrom" | "cloudflareAuth" | "authentication" | "resendFrom">): string {
  if (mail.fromHeaders.length !== 1) return "";
  const from = strictFromAddress(mail.fromHeaders[0]);
  if (!from) return "";
  const domain = from.slice(from.lastIndexOf("@") + 1);
  if (mail.authentication !== undefined) {
    const a = mail.authentication || {};
    if (strictFromAddress(mail.resendFrom) !== from) return "";
    // Only DMARC pass. Resend's docs (resend.com/docs/api-reference/emails/
    // retrieve-received-email) say the results "come from the receiving mail
    // server, not from the message headers, so the sender can't forge them",
    // and that DKIM is "gray" when "the signing domain doesn't match the From
    // domain", but never that a DKIM "pass" means aligned with it; a DMARC
    // pass is alignment by definition. SPF (the Return-Path) never counts.
    return a.dmarc === "pass" ? from : "";
  }
  const auth = mail.cloudflareAuth;
  return auth && alignedPass(auth.ar, domain) && alignedPass(auth.arc, domain, true) ? from : "";
}

/** What the receiving server said, for the inbox row (email.auth). */
export function authSummary(mail: Pick<InboundMail, "cloudflareAuth" | "authentication">): string {
  if (mail.authentication !== undefined) {
    const a = mail.authentication || {};
    return `spf=${a.spf || "none"} dkim=${a.dkim || "none"} dmarc=${a.dmarc || "none"}`.slice(0, 200);
  }
  const p = mail.cloudflareAuth?.ar ? parseAuthResults(mail.cloudflareAuth.ar) : null;
  if (!p || p.id !== CLOUDFLARE_AUTHSERV_ID) return "none";
  return p.results.map((r) => `${r.method}=${r.result}`).join(" ").slice(0, 200) || "none";
}

/** Without these tags and what is in them, `put` in their place: the first
 *  one that opens, up to its own close. One without a close stays. One pass,
 *  also for a mail made to be slow: each tag is found to have no close once */
export function cutTags(html: string, tags: string[], put = ""): string {
  const open = new RegExp(`<(${tags.join("|")})\\b`, "gi");
  const unclosed = new Set<string>();
  let out = "";
  let at = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const tag = m[1].toLowerCase();
    if (unclosed.has(tag)) continue;
    const close = new RegExp(`</${tag}\\s*>`, "gi");
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) {
      unclosed.add(tag);
      continue;
    }
    out += html.slice(at, m.index) + put;
    at = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(at);
}

/** Plain text from an email's HTML: lines kept at block ends and <br>,
 *  quoted parts (<blockquote>) left out, the common entities decoded. */
export function htmlToText(html: string): string {
  const s = cutTags(cutTags(String(html || "").slice(0, 400_000), ["script", "style", "head"]), ["blockquote"], "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, "\n");
  // (after the last ">" there is no tag to look for: each "<" there would search to the end)
  const tagged = s.lastIndexOf(">") + 1;
  return (s.slice(0, tagged).replace(/<[^>]+>/g, "") + s.slice(tagged))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n");
}

/** The company's own addresses: <slug>@openpolsia.app and
 *  <slug>@firmkit.cloud (every brand's), the default one on each of its own
 *  domains (any state: mail from it is ours too), and every
 *  other address on them it really sent from (mail_sent_from: sendMail,
 *  replies, app email, forwards). Mail from these is never answered or
 *  forwarded, so a forward or auto-reply that comes back can't loop. Only
 *  addresses it used: not the whole domain (a colleague's own mailbox on
 *  it is a person). */
export async function ownAddresses(db: D1Database, company: Pick<Company, "id" | "slug">): Promise<string[]> {
  const own = companyAddresses(company.slug);
  const { results } = await db
    .prepare(`SELECT domain, local_part FROM mail_domain WHERE company_id = ? LIMIT 20`)
    .bind(company.id)
    .all<{ domain: string; local_part: string }>()
    .catch(() => ({ results: [] as { domain: string; local_part: string }[] }));
  for (const row of results || []) if (row?.domain && row.local_part) own.push(`${row.local_part}@${row.domain}`);
  const { results: sent } = await db
    .prepare(`SELECT address FROM mail_sent_from WHERE company_id = ? ORDER BY last_at DESC LIMIT 500`)
    .bind(company.id)
    .all<{ address: string }>()
    .catch(() => ({ results: [] as { address: string }[] }));
  for (const r of sent || []) if (r?.address && !own.includes(r.address)) own.push(r.address);
  return own;
}

/** The receiving server's checks let it be sent on: SPF or DKIM passed and
 *  DMARC didn't fail (Resend's results); through Cloudflare the From
 *  address itself passed (fromAuthenticated). */
const mayGoOn = (mail: InboundMail): boolean => {
  if (mail.authentication === undefined) return !!fromAuthenticated(mail);
  const auth = mail.authentication || {};
  return auth.dmarc !== "fail" && (auth.spf === "pass" || auth.dkim === "pass");
};

/** Who wrote it, or why this email isn't sent on to a mailbox: the guards
 *  of every forward, by rule (forwardInbound) or to the owner
 *  (owner-mail.ts). Throws when the customer data switch can't be read. */
export async function forwardable(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "APP_MAIL_OFF">>,
  company: Pick<Company, "id" | "slug">,
  mail: InboundMail
): Promise<{ sender: string } | { why: string }> {
  const sender = addressIn(mail.from) || mail.envelopeFrom || "";
  if (!sender) return { why: "no sender" };
  // A company that holds customer data: not out again through Resend without a DPA (subprocessors.ts); it stays in the inbox
  // (a switch that can't be read throws: the inbound mail is tried again, not put in the inbox on a guess)
  if (await requireDpaStrict(env.DB, company.id, "resend")) return { why: "no DPA" };
  if (isAutomatedEmail(mail.headers, mail.envelopeFrom ?? sender, await ownAddresses(env.DB, company), mail.subject)) return { why: "automated" };
  const senderDomain = sender.slice(sender.lastIndexOf("@") + 1);
  const domains = await listMailDomains(env.DB, company.id).catch(() => []);
  if (domains.some((d) => d.domain === senderDomain || (mail.envelopeFrom || "").endsWith("@" + d.domain))) return { why: "from an own domain" };
  if (!mayGoOn(mail)) return { why: "not authenticated" };
  // The shared account's bounce or complaint rate is too high: nothing more goes out
  if (appMailOff(env) || (await breakerTripped(env.DB))) return { why: "breaker" };
  return { sender };
}

/** The address a forward goes out from: the one the email was sent to, when
 *  the company may send from it, else its default; null: none. */
export async function forwardFrom(db: D1Database, company: Pick<Company, "id" | "slug">, to: string, brand: Brand): Promise<{ address: string; replyTo: string | null; custom: boolean } | null> {
  const rows = await verifiedMailDomains(db, company.id);
  let from = resolveFrom(company.slug, rows, to, brand);
  if ("error" in from) from = resolveFrom(company.slug, rows, undefined, brand);
  return "error" in from ? null : from;
}

/** A forward's sender name: "ann at shop.example via <place>" (the address
 *  wrote it, not the name a stranger gave; nothing that reads as another address) */
export const viaName = (sender: string, place: string): string => oneMailLine(`${sender.replace("@", " at ")} via ${place}`, 64).replace(/["<>\\,;:@]/g, " ");
const oneMailLine = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, n);

/** Forward one inbound email to a confirmed outside address (mail-routes.ts
 *  says when). Sent only when it is safe for the shared sending account
 *  (forwardable): not automated (auto-replies, bounces, lists: no loops), not from one of
 *  the company's own domains, SPF or DKIM passed and DMARC didn't fail
 *  (Resend's results: the received email's `authentication`, computed by
 *  Resend's receiving server, so the sender can't set them; dkim "pass"
 *  means signed by the From domain. resend.com/docs/api-reference/emails/
 *  retrieve-received-email), within FORWARDS_PER_DAY, and never while the
 *  shared account's breaker is tripped or APP_MAIL_OFF is set (app-mail.ts).
 *  It goes out from the address it was sent to (else the default), as plain
 *  text with the original's From, To and Subject on top, Reply-To the
 *  original sender. false (with why): it goes to the inbox instead. */
export async function forwardInbound(
  env: Pick<Env, "DB" | "RESEND_API_KEY"> & Partial<Pick<Env, "APP_MAIL_OFF">>,
  company: Pick<Company, "id" | "slug">,
  mail: InboundMail,
  dest: string,
  resendEmailId: string
): Promise<{ forwarded: true; id: string } | { forwarded: false; why: string }> {
  const ok = await forwardable(env, company, mail);
  if ("why" in ok) return { forwarded: false, why: ok.why };
  const { sender } = ok;
  if (!(await reserveDailyLimit(env.DB, `mail_forward:${company.id}`, FORWARDS_PER_DAY))) return { forwarded: false, why: "daily limit" };
  const from = await forwardFrom(env.DB, company, mail.to, await companyBrand(env.DB, company.id));
  if (!from) return { forwarded: false, why: "no address" };
  const clean = oneMailLine;
  const name = viaName(sender, mail.to.slice(mail.to.lastIndexOf("@") + 1));
  const text = [
    "---------- Forwarded message ----------",
    `From: ${clean(mail.from || sender, 300)}`,
    `To: ${clean(mail.to, 300)}`,
    `Subject: ${clean(mail.subject, 300)}`,
    "",
    mail.text || "(empty)"
  ].join("\n");
  const r = await resendSend(
    env.RESEND_API_KEY,
    {
      from: `"${name}" <${from.address}>`,
      to: [dest],
      subject: clean(mail.subject, 300) || "(no subject)",
      text: text.slice(0, 200_000),
      reply_to: sender,
      headers: { "Auto-Submitted": "auto-forwarded" },
      tags: [
        { name: "op_company", value: company.id },
        { name: "op_kind", value: FORWARD_KIND }
      ]
    },
    `fwd-${resendEmailId}-${company.id}`
  );
  if (!r.ok) {
    console.log("mail forward failed", r.status, r.message.slice(0, 120));
    return { forwarded: false, why: "send failed" };
  }
  if (from.custom) await recordSentFrom(env.DB, company.id, from.address);
  return { forwarded: true, id: r.id };
}

/** Store the email in the company's inbox and, when the founder wrote it,
 *  run it as a chat turn answered by email. `background`: the company takes
 *  the turn and runs it itself (ctx.waitUntil in the Durable Object), so
 *  the caller (the webhook, which Resend gives a short time) answers right
 *  away; without it, the turn is awaited (Cloudflare's email handler). */
export async function handleInboundMail(
  env: Pick<Env, "DB" | "COMPANY_DO"> & Partial<Pick<Env, "BETTER_AUTH_SECRET" | "RESEND_API_KEY" | "APP_MAIL_OFF">>,
  company: Pick<Company, "id" | "slug" | "user_id">,
  mail: InboundMail,
  opts: { background?: boolean; waitUntil?: (p: Promise<unknown>) => void; /** A routing rule forwards this address elsewhere (it came to the inbox only because that forward wasn't sent): not to the owner either */ ruled?: boolean } = {}
): Promise<{ fromFounder: boolean; automated: boolean }> {
  const stub = companyDo(env, company.id);
  const owner = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string }>();
  const ownerEmail = (owner?.email || "").toLowerCase();
  const own = await ownAddresses(env.DB, company);
  // A copy of someone's own mailbox (copied-mail.ts): the company isn't in
  // To or Cc. Never the founder's instruction (their mail to a customer is
  // not to the company), never waiting for a reply, no routine
  const copy = await copiedFrom(env.DB, company, mail, own);
  const fromFounder = !copy && !!ownerEmail && isFromOwner(mail, ownerEmail);
  // A colleague in the company (an admin or member: members.ts), by the same
  // strict check: internal mail. Not an instruction (founder_email is the
  // owner's), not a customer waiting for a reply, starts no routine
  const fromMember = fromFounder || copy ? null : await memberSender(env.DB, company.id, mail);
  // Auto-replies, bounces and the company's own mail are never answered:
  // that would loop (an out-of-office reply to our reply, and so on)
  // Without a known envelope sender (no Return-Path) the From address counts;
  // an empty one (<>, a bounce) is automated
  const automated = isAutomatedEmail(mail.headers, mail.envelopeFrom ?? addressIn(mail.from), own, mail.subject);
  const body = mail.text || "(empty)";
  // Our own forward to the owner, sent back here by a mailbox that copies
  // all its mail to the company: what it says is in the inbox already
  if (mail.headers.get(FORWARD_HEADER) === company.id && own.includes(addressIn(mail.from))) return { fromFounder: false, automated: true };

  // A customer email a person wrote waits for a reply: the daily routine
  // (or the founder in chat) drafts one as a card. Automated mail doesn't.
  const stored = await stub.fetch(
    new Request("https://do/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subject: mail.subject,
        body,
        // The From header's address (what a reply goes to), else the envelope
        from_addr: addressIn(mail.from) || mail.envelopeFrom || "",
        to_addr: mail.to,
        reply_to: addressIn(mail.headers.get("reply-to")) || undefined,
        // The AI sees mail from outside only inside untrusted markers
        origin: fromFounder ? "founder" : fromMember ? "member" : "external",
        needs_reply: !fromFounder && !fromMember && !automated && !copy,
        // What the receiving server said, and who wrote it as far as it
        // proves: a person (not automated) whose From was authenticated
        // becomes someone the company knows (outreach.ts); never Reply-To.
        // A copy's sender wrote to someone else: not a contact
        auth: authSummary(mail),
        ...(!automated && !fromFounder && !fromMember && !copy && fromAuthenticated(mail) ? { contact: fromAuthenticated(mail) } : {}),
        // Whose mailbox it is a copy of (email.copy_of)
        ...(copy ? { copy } : {}),
        // An answer to it stays in its thread (owner-reply.ts)
        ...(mail.messageId ? { message_id: mail.messageId.trim() } : {}),
        ...(mail.receivedId ? { received_id: mail.receivedId } : {})
      })
    })
  );
  if (!stored.ok) throw new Error(`storing inbound email failed: ${stored.status}`);
  const answer = await stored
    .clone()
    .json<{ id?: unknown; before?: unknown }>()
    .catch(() => null);
  const emailId = typeof answer?.id === "string" ? answer.id : "";
  // In the inbox since an earlier try of the same email (its answer was lost,
  // or a sweep comes by again: sweepAppMail). What follows may have happened
  // then or not, so both are written down (mail_inbound_seen, kept 7 days):
  // - the routine before it starts, so at most once: a run acts on the
  //   company, and a second one could do it twice. The other way round it
  //   can be missed only when the server stops in between; the email waits
  //   in the inbox for the next run
  // - the owner's copy after it went, so a try cut short is made again; its
  //   key is the stored email's id, the same each time, so it can't go out
  //   twice (owner-mail.ts)
  const before = answer?.before === true;
  const did = (what: string) => `${mail.receivedId}:${company.id}:${what}`;
  const note = (what: string) =>
    env.DB.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING RETURNING email_id`).bind(did(what), new Date().toISOString()).first();

  // The founder's Claude routine for this kind of mail, when one is set
  // (routine-triggers.ts): the email's id and, for a customer, the sender's
  // address apart as untrusted; never the subject or body (the run reads it
  // with readMail, marked untrusted). founder_email only when the founder
  // check above passed (DMARC for the founder's domain); otherwise the mail
  // is an email event. Automated mail starts nothing.
  // (Not to be told whether it ran: yes on a first try, no on a later one)
  if (!automated && !fromMember && !copy && env.BETTER_AUTH_SECRET && (!mail.receivedId || (await note("routine").then((r) => !!r, () => !before)))) {
    const event: RoutineEvent = fromFounder ? "founder_email" : "email";
    const sender = addressIn(mail.from) || mail.envelopeFrom || "unknown sender";
    const fired = routineEvent({ DB: env.DB, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET }, company.id, event, {
      line: fromFounder ? "the founder emailed the company (DMARC passed)" : "a customer emailed the company",
      ids: emailId ? { emailId } : undefined,
      ...(fromFounder ? {} : { from: oneLine(sender, 200) })
    });
    if (opts.waitUntil) opts.waitUntil(fired);
    else await fired;
  }

  // Also to the owner's own mailbox (owner-mail.ts), unless they turned that
  // off, or a rule sends this address elsewhere. It is in the inbox already:
  // what goes wrong here stops nothing
  if (!automated && !fromFounder && !fromMember && !copy && !opts.ruled && emailId && env.RESEND_API_KEY && env.BETTER_AUTH_SECRET && !(before && (await env.DB.prepare(`SELECT 1 AS x FROM mail_inbound_seen WHERE email_id = ?`).bind(did("owner")).first().catch(() => null)))) {
    const sent = forwardToOwner({ DB: env.DB, RESEND_API_KEY: env.RESEND_API_KEY, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET, APP_MAIL_OFF: env.APP_MAIL_OFF }, company.id, mail, emailId).then(
      async (r) => {
        console.log("mail to the owner:", r);
        if (mail.receivedId) await note("owner").catch(() => null);
      },
      (e) => console.error("mail to the owner failed", String(e).slice(0, 160))
    );
    if (opts.waitUntil) opts.waitUntil(sent);
    else await sent;
  }

  // The founder's email stays in the inbox like any other (listMail shows
  // it; the routine above fired)
  return { fromFounder, automated, ...(copy ? { copy: true as const } : {}) };
}

/** The copy of someone's own mailbox this email is (copied-mail.ts), or
 *  null: none of its To/Cc addresses is the company's (the one it was
 *  delivered to, its own (ownAddresses), any on its verified own email
 *  domains), and its From or a To/Cc address is a known mailbox (the
 *  owner's and members' sign-in emails, pending member invites, an address
 *  on one of its email domains in any state). */
export async function copiedFrom(
  db: D1Database,
  company: Pick<Company, "id" | "user_id">,
  mail: Pick<InboundMail, "to" | "from" | "envelopeFrom" | "headers">,
  own: string[]
): Promise<CopyInfo | null> {
  const domains = await listMailDomains(db, company.id).catch(() => []);
  const verified = domains.filter((d) => d.status === "verified").map((d) => d.domain.toLowerCase());
  const ownKeys = new Set([mail.to, ...own].map((a) => addressKey(addressIn(a) || a)));
  const recipients = copyRecipients(mail.headers, (a) => ownKeys.has(addressKey(a)) || verified.includes(a.slice(a.lastIndexOf("@") + 1)));
  if (!recipients) return null;
  // (A failed read, or no members tables yet: none from it)
  const rows = async (query: string, ...args: unknown[]) =>
    ((await db.prepare(query).bind(...args).all<{ email: string | null }>().catch(() => ({ results: [] as { email: string | null }[] }))).results ?? []).map((r) => r.email);
  const known = [
    ...(await rows(`SELECT lower(email) AS email FROM "user" WHERE id = ?`, company.user_id)),
    ...(await rows(`SELECT lower(u.email) AS email FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?`, company.id)),
    ...(await rows(`SELECT lower(email) AS email FROM company_invite WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`, company.id, Date.now()))
  ].filter((e): e is string => !!e);
  return copyOf(addressIn(mail.from) || mail.envelopeFrom || "", recipients, known, domains.map((d) => d.domain.toLowerCase()));
}

// --- Cloudflare Email Routing ---

/** What follows the first blank line of a message or a MIME part (its
 *  body), with CRLF or bare LF line ends, whichever blank line comes first;
 *  null: there is none. (indexOf's -1 is truthy: "a || b" never fell back
 *  to LF, so a message with LF line ends was stored without its body.) */
export function afterBlankLine(s: string): string | null {
  const crlf = s.indexOf("\r\n\r\n");
  const lf = s.indexOf("\n\n");
  if (crlf === -1 && lf === -1) return null;
  return crlf !== -1 && (lf === -1 || crlf < lf) ? s.slice(crlf + 4) : s.slice(lf + 2);
}

/** The InboundMail of a Cloudflare email (subject decoded, the text of the
 *  raw message: text/plain, else text/html without tags). */
export async function fromCloudflare(message: ForwardableEmailMessage): Promise<InboundMail> {
  const bytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const rawEmail = new TextDecoder().decode(bytes);
  const subject = decodeMimeWords(message.headers.get("subject") || "").replace(/[\r\n]+\s*/g, " ").trim() || "(no subject)";
  // Its text in its own encoding (mime.ts); not to be read: what follows the headers, as it came
  const read = mailBody(bytes);
  const body = read ? read.text : (afterBlankLine(rawEmail) ?? "").trim();

  // From the raw block: every From header, and the topmost
  // Authentication-Results (Cloudflare's; Headers.get would join all of them)
  const block = rawHeaders(rawEmail);
  const fromHeaders = block.filter(([n]) => n === "from").map(([, v]) => v);
  return {
    from: fromHeaders[0] || message.headers.get("from") || "",
    fromHeaders,
    envelopeFrom: envelopeAddress(message.from) ?? (String(message.from || "").trim() ? null : ""),
    to: message.to,
    subject,
    text: body,
    ...(read?.attachments.length ? { attachments: read.attachments } : {}),
    headers: message.headers,
    messageId: message.headers.get("message-id") || "",
    references: message.headers.get("references") || "",
    cloudflareAuth: {
      ar: block.find(([n]) => n === "authentication-results")?.[1] ?? null,
      arc: block.find(([n]) => n === "arc-authentication-results")?.[1] ?? null
    },
    authShape: authShape(block)
  };
}

// --- Resend's inbound webhook ---

const enc = new TextEncoder();

function b64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** Resend's (Svix) webhook signature: HMAC-SHA256 over "id.timestamp.body"
 *  with the base64 key after "whsec_", base64, in svix-signature as one or
 *  more space-separated "v1,<signature>". The timestamp (seconds) must be
 *  within `toleranceSec` of now. */
export async function verifyWebhookSignature(secret: string, headers: HeaderGetter, body: string, now = Date.now(), toleranceSec = 300): Promise<boolean> {
  const id = headers.get("svix-id") || "";
  const ts = headers.get("svix-timestamp") || "";
  const sig = headers.get("svix-signature") || "";
  if (!secret || !id || !sig || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSec) return false;
  let key: Uint8Array<ArrayBuffer>;
  try {
    const bin = atob(secret.startsWith("whsec_") ? secret.slice(6) : secret);
    key = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  if (!key.length) return false;
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = b64(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${id}.${ts}.${body}`))));
  return sig
    .split(" ")
    .map((p) => p.split(","))
    .some(([v, s]) => v === "v1" && !!s && timingSafeEqual(s, expected));
}

/** A received email as Resend's receiving API returns it (the fields we use). */
export interface ResendReceivedEmail {
  id?: string;
  from?: string;
  to?: string[] | string;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  headers?: Record<string, string | string[] | null | undefined> | null;
  message_id?: string | null;
  authentication?: { spf?: string | null; dkim?: string | null; dmarc?: string | null } | null;
  attachments?: { filename?: string | null; content_id?: string | null; content_disposition?: string | null; size?: number | null }[] | null;
  /** Where the original message is, for an hour (app-email.ts) */
  raw?: { download_url?: string | null } | null;
}

/** The InboundMail of an email from Resend's receiving API, for one recipient. */
export function fromResend(e: ResendReceivedEmail, to: string): InboundMail {
  const raw = e.headers && typeof e.headers === "object" ? e.headers : {};
  const all = new Map<string, string[]>();
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    const key = k.toLowerCase();
    all.set(key, [...(all.get(key) || []), ...(Array.isArray(v) ? v : [v]).map((x) => String(x).slice(0, 8000))]);
  }
  const headers: HeaderGetter = { get: (name) => all.get(name.toLowerCase())?.join(", ") ?? null };
  const fromHeaders = all.get("from") || [];
  const returnPath = all.get("return-path") || [];
  const text = typeof e.text === "string" && e.text.trim() ? e.text : htmlToText(String(e.html || ""));
  // (not the pictures inside the text)
  const files = (Array.isArray(e.attachments) ? e.attachments : []).filter((a) => a && !(a.content_id && a.content_disposition !== "attachment")).map((a) => String(a.filename || "a file"));
  return {
    from: fromHeaders[0] || String(e.from || ""),
    fromHeaders,
    // The Return-Path is the envelope sender: exactly one, else unknown
    envelopeFrom: returnPath.length === 1 ? envelopeAddress(returnPath[0]) : null,
    to,
    subject: decodeMimeWords(String(e.subject || headers.get("subject") || "")).replace(/[\r\n]+\s*/g, " ").trim() || "(no subject)",
    text: text.trim().slice(0, 200_000),
    ...(files.length ? { attachments: files } : {}),
    headers,
    messageId: String(e.message_id || headers.get("message-id") || ""),
    references: headers.get("references") || "",
    authentication: e.authentication && typeof e.authentication === "object" ? e.authentication : { spf: null, dkim: null, dmarc: null },
    resendFrom: String(e.from || ""),
    ...(typeof e.id === "string" && e.id ? { receivedId: e.id } : {})
  };
}

const MAX_WEBHOOK_BYTES = 256 * 1024;

/** One email from Resend's receiving API; throws when it can't be read. */
async function receivedEmail(env: Pick<Env, "RESEND_API_KEY">, id: string): Promise<ResendReceivedEmail> {
  const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` }
  });
  if (!res.ok) throw new Error(`receiving API ${res.status}`);
  // (under the id we asked for: the inbox knows it by that one)
  return { ...((await res.json()) as ResendReceivedEmail), id };
}

/** How long the webhook waits for the apps' handlers before it answers
 *  Resend (which gives it about 15 s); the rest goes on in waitUntil */
const APP_ANSWER_MS = 10_000;

/** An email whose rule sends it to an app, written down by claimAppMail:
 *  the app takes it, or the inbox gets it. Never throws: what fails here
 *  leaves its row, and sweepAppMail puts the email in the inbox. */
async function mailToApp(env: Env, company: Company, email: ResendReceivedEmail, mail: InboundMail, to: { id: string; app: string; rule: string }, waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
  const ref = { company: company.id, app: to.app, rule: to.rule };
  try {
    let out: Awaited<ReturnType<typeof deliverToApp>> = { taken: false };
    if (!(await reserveDailyLimit(env.DB, `mail_app:${company.id}`, APP_MAILS_PER_DAY))) await emailKept(env, ref, `the company's ${APP_MAILS_PER_DAY} emails to apps for today are used up (UTC).`);
    else {
      try {
        out = await deliverToApp(env, ref, email, mail);
      } catch (e) {
        console.log("mail to app failed, to the inbox", String(e).slice(0, 120));
        await emailKept(env, ref, "OpenPolsia couldn't finish handing it over.");
      }
    }
    if (!out.taken) await handleInboundMail(env, company, mail, { background: true, waitUntil });
    await endAppMail(env.DB, to.id, company.id);
    if (!out.taken) return;
    await mailTestArrived(env.DB, company.id, mail.subject, `the app ${to.app}`);
    await heardOutside(env, company, mail);
    // As for a forward: its sender wrote to the company (not an automated mail, not the team)
    const who = out.rejected ? "" : fromAuthenticated(mail);
    if (who && !isAutomatedEmail(mail.headers, mail.envelopeFrom ?? who, await ownAddresses(env.DB, company), mail.subject) && !(await teamSender(env.DB, company, mail))) {
      await outreachDoor(env, company.id).outreachContact(who, "forward");
    }
  } catch (e) {
    console.log("mail to app not settled", String(e).slice(0, 120));
  }
}

/** Every 15 minutes: emails whose app run was cut off (a server restarted)
 *  go to the company inbox. Given up after a day of tries. */
export async function sweepAppMail(env: Env, waitUntil?: (p: Promise<unknown>) => void, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT email_id, company_id, address, app, at, tries FROM mail_app_run WHERE at < ? ORDER BY at LIMIT 50`)
    .bind(new Date(now - 5 * 60_000).toISOString())
    .all<{ email_id: string; company_id: string; address: string; app: string; at: string; tries: number }>();
  let n = 0;
  for (const r of results || []) {
    try {
      // One sweep at a time has it
      const mine = await env.DB.prepare(`UPDATE mail_app_run SET at = ?, tries = tries + 1 WHERE email_id = ? AND company_id = ? AND at = ? RETURNING email_id`)
        .bind(new Date(now).toISOString(), r.email_id, r.company_id, r.at)
        .first();
      if (!mine) continue;
      const company = await env.DB.prepare(`SELECT id, slug, user_id FROM "company" WHERE id = ?`).bind(r.company_id).first<Company>();
      if (company && r.tries < 96) {
        await handleInboundMail(env, company, fromResend(await receivedEmail(env, r.email_id), r.address), { background: true, waitUntil });
        await emailKept(env, { company: company.id, app: r.app, rule: r.address.slice(r.address.lastIndexOf("@") + 1) }, "its run was cut off (OpenPolsia restarted); the app may have handled part of it.");
        n++;
      } else if (company) console.error("mail to app: given up on an email", r.email_id);
      await endAppMail(env.DB, r.email_id, r.company_id);
    } catch (e) {
      console.log("mail to app: not swept yet", String(e).slice(0, 120));
    }
  }
  return n;
}

/** Mail a routing rule forwarded, dropped or gave to an app never reaches
 *  the inbox. When a person wrote it (not automated, not the company's
 *  team), the company still reads it once for a clear stop (outreach.ts
 *  readStop), which blocks wherever the answer went. Never throws. */
async function heardOutside(env: Pick<Env, "DB" | "COMPANY_DO">, company: Pick<Company, "id" | "slug" | "user_id">, mail: InboundMail): Promise<void> {
  try {
    const from = addressIn(mail.from) || mail.envelopeFrom || "";
    if (!from) return;
    if (isAutomatedEmail(mail.headers, mail.envelopeFrom ?? addressIn(mail.from), await ownAddresses(env.DB, company), mail.subject) || (await teamSender(env.DB, company, mail))) return;
    await outreachDoor(env, company.id).outreachHeard({ from_addr: from, subject: mail.subject, body: mail.text || "", contact: fromAuthenticated(mail) });
  } catch (e) {
    console.log("outreach heard not recorded", String(e).slice(0, 120));
  }
}

/** POST /webhooks/resend-inbound (no session: the signature is the proof).
 *  In waitUntil as a whole: Resend hanging up stops nothing halfway. */
export function handleResendInbound(request: Request, env: Env, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const done = resendInbound(request, env, waitUntil);
  waitUntil?.(done.catch(() => null));
  return done;
}

async function resendInbound(request: Request, env: Env, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  if (!env.RESEND_WEBHOOK_SECRET || !env.RESEND_API_KEY) return json({ error: "not configured" }, 503);
  const body = await request.text();
  if (body.length > MAX_WEBHOOK_BYTES) return json({ error: "too large" }, 413);
  if (!(await verifyWebhookSignature(env.RESEND_WEBHOOK_SECRET, request.headers, body))) return json({ error: "invalid signature" }, 401);
  let event: { type?: unknown; data?: any };
  try {
    event = JSON.parse(body);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  // The outbound events of the account's email (app-mail.ts: app email's
  // bounces and complaints, the account's counts and the breaker)
  if (typeof event?.type === "string" && OUTBOUND_EVENT_TYPES.includes(event.type)) return handleOutboundEvent(env, event, request.headers.get("svix-id"));
  if (event?.type !== "email.received") return json({ ignored: true });
  const id = String(event.data?.email_id || "");
  if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) return json({ error: "no email id" }, 400);

  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => addressIn(String(x))).filter(Boolean);
  const d = event.data;
  // To and Cc only, and only our verified receiving domains count (see the top)
  const targets = await companiesForRecipients(env.DB, [...list(d.to), ...list(d.cc)]);
  // Not (or no longer) a receiving domain of a company: nothing to do
  if (!targets.length) return json({ ignored: true });

  // Which of our domains it came to ("<id>><domain>", kept as long as the
  // claims): a domain that moves to another company takes the emails the
  // old one handled along as handled (mail-move.ts seedInboundSeen), so a
  // retry after the move isn't handled twice
  const at = new Date().toISOString();
  await env.DB.batch(targets.flatMap((t) => t.domains).map((dom) => env.DB.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING`).bind(`${id}>${dom}`, at)))
    .catch((e) => console.log("inbound domains not noted", String(e).slice(0, 120)));

  // Once per email and company, however often Resend sends it. Each company
  // is claimed right before it is handled: what wasn't is there for a retry
  const key = (companyId: string) => `${id}:${companyId}`;
  const { results: seen } = await env.DB.prepare(`SELECT email_id FROM mail_inbound_seen WHERE email_id IN (${targets.map(() => "?").join(", ")})`)
    .bind(...targets.map((t) => key(t.company_id)))
    .all<{ email_id: string }>();
  const left = targets.filter((t) => !seen.some((s) => s.email_id === key(t.company_id)));
  if (!left.length) return json({ duplicate: true });
  const claim = async (companyId: string) =>
    !!(await env.DB.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING RETURNING email_id`).bind(key(companyId), new Date().toISOString()).first());
  const unclaim = (companyId: string) => env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key(companyId)).run().catch(() => null);

  let email: ResendReceivedEmail;
  try {
    email = await receivedEmail(env, id);
  } catch (e) {
    console.log("resend received email fetch failed", String(e).slice(0, 120));
    return json({ error: "fetch failed" }, 502);
  }
  let failed = 0;
  /** Apps at work: they hold up no other company */
  const apps: Promise<unknown>[] = [];
  for (const t of left) {
    let claimed = false;
    try {
      const company = await env.DB.prepare(`SELECT id, slug, user_id FROM "company" WHERE id = ?`).bind(t.company_id).first<Company>();
      if (!company) continue;
      const mail = fromResend(email, t.address);
      // The company's routing rules: drop, forward, an app, or the inbox
      const route = await routeFor(env.DB, company.id, t.address).catch((e) => {
        console.log("mail route lookup failed, to the inbox", String(e).slice(0, 120));
        return null;
      });
      if (route?.action === "app" && route.app) {
        const mine = await claimAppMail(env.DB, key(company.id), id, company.id, t.address, route.app);
        if (mine === "before") continue;
        if (mine) {
          const work = mailToApp(env, company, email, mail, { id, app: route.app, rule: route.rule }, waitUntil);
          waitUntil?.(work);
          apps.push(work);
          continue;
        }
      }
      claimed = await claim(company.id);
      if (!claimed) continue;
      if (route?.action === "drop") {
        await mailTestArrived(env.DB, company.id, mail.subject, "dropped by its rule");
        await heardOutside(env, company, mail);
        continue;
      }
      if (route?.action === "forward" && route.forwardTo && route.confirmed) {
        const fw = await forwardInbound(env, company, mail, route.forwardTo, id);
        if (fw.forwarded) {
          // Its sender wrote to the company: known, when authenticated
          // (outreach.ts); not someone in the company's own team
          const who = fromAuthenticated(mail);
          const team = !!who && (await teamSender(env.DB, company, mail));
          if (who && !team) await outreachDoor(env, company.id).outreachContact(who, "forward").catch((e) => console.log("forward contact not recorded", String(e).slice(0, 120)));
          await heardOutside(env, company, mail);
          continue;
        }
        console.log("mail forward skipped, to the inbox:", fw.why);
      }
      await handleInboundMail(env, company, mail, { background: true, waitUntil, ruled: route?.action === "forward" });
    } catch (e) {
      console.log("resend inbound failed", String(e).slice(0, 120));
      if (claimed) await unclaim(t.company_id);
      failed++;
    }
  }
  if (apps.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.all(apps);
    await (waitUntil ? Promise.race([all, new Promise((r) => (timer = setTimeout(r, APP_ANSWER_MS)))]) : all);
    clearTimeout(timer);
  }
  // Resend tries again; the companies that have it already are skipped
  return failed ? json({ error: "failed" }, 500) : json({ ok: true });
}

/** Daily: forget handled webhook ids after 7 days (Resend retries for about a day and a half). */
export async function pruneInboundSeen(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM mail_inbound_seen WHERE created_at < ?`).bind(new Date(Date.now() - 7 * 86400000).toISOString()).run();
}
