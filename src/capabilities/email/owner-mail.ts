// What a person from outside writes to a company also goes to its owner's
// own mailbox: the account's email, for every company, until the owner turns
// it off (Jan, 16 Dec 2026). inbound-mail.ts stores the email first, always;
// what is decided here only adds the forward.
//
// To the owner alone: one mailbox, one switch, and the link that stops it
// stops only their own mail. An admin who answers mail sees the inbox, and an
// address on an own domain can be forwarded to them (mail-routes.ts).
//
// Not sent on (it stays in the inbox):
// - what forwards by rule don't send either (inbound-mail.ts forwardable):
//   automated mail, mail whose sender wasn't authenticated, mail from the
//   company's own domains, a company that holds customer data while Resend
//   has no DPA or until its owner turned forwarding on again (forwardWaits), and everything while the account's breaker is tripped;
// - mail from the owner, the team (also when it can't be proven) or another
//   company of the owner's, copies of someone's own mailbox, mail the owner
//   got too (they are in To or Cc), and mail to an address a routing rule
//   drops or forwards elsewhere (mail-routes.ts; also when that forward
//   wasn't sent);
// - an owner whose address comes back to us: on a shared domain, or on an own
//   domain we receive for (any company's). A forward carries
//   Auto-Submitted and is from the company's own address, so one that comes
//   back by another way is automated here (never sent on again); and with
//   FORWARD_HEADER it isn't even stored (a mailbox that copies all its mail
//   to the company's address).
//
// The sending reputation is every company's, and a spammer's email we send on
// counts against it. So: the guards above, and the sender's From address
// itself proven (DMARC, fromAuthenticated, on both paths); one sender reaches
// at most SENDER_COMPANIES_PER_DAY companies' owners a day (who writes to more
// is sending in bulk) and one owner at most SAME_SENDER_PER_DAY times (two
// mailboxes answering each other); OWNER_MAILS_PER_DAY per company, then one
// email that says the rest is in the inbox; a cap for all (caps.ts
// owner_mail); text only, no link or address in it that a mail app makes
// clickable, attachments only named. Each forward counts in the shared
// breaker's numbers with the company's own email (app-mail.ts); a bounce or a
// spam complaint turns it off for that owner, and a complaint never puts the
// owner on the platform's suppression list. No spam verdict on inbound mail
// exists to skip on: Resend's received email and Cloudflare's Email Routing
// give us SPF, DKIM and DMARC only. It goes out from the company's address,
// never from the domain our sign-in links use.
//
// Off: company.owner_mail_off (migration 0165) is the owner who turned it
// off, so it is on again for the next one. By the link in each email (signed
// for that company and owner; a GET only shows the button, a mail app's
// one-click POST works), on the company's page, or by their AI (updateCompany
// forwardMail). Before the migration nothing is sent.
//
// A reply to it goes back to the company (Reply-To: replyAddress) and on to
// who wrote, from the company's address, only when it is certainly the
// owner's (owner-reply.ts).
//
// "Follow up with Firmkit" (FOLLOW_PATH) opens the AI they connected with a
// short message that names the email by the first characters of its id, never
// by a word of it or its sender: those are a stranger's. The AI reads it
// with listMail, between the untrusted markers.
import { recordAudit, type AuditActorKind, type SignIn } from "../../platform/audit";
import { brandOf, brandOfHost, type Brand } from "../../platform/brand";
import { releaseDailyAmount, capDay, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { clientLabel } from "../../platform/connect-welcome";
import { forwardWaits } from "../../platform/customer-data";
import { emailLayout, MUTED_STYLE, type LaidOutHtml } from "../../platform/email-layout";
import { timingSafeEqual } from "../../platform/encode";
import { oneLine, unlinked } from "../../platform/ideas/email";
import { gone, HEADERS, openInAi, page, signed } from "../../platform/ideas/links";
import { companyAddress, slugOfCompanyAddress } from "../../platform/hosts";
import { isPaidCompany, paidCeiling } from "../../platform/paid-limits";
import { fill, langOf, langTag, stringsOf } from "../../platform/strings";
import { escapeHtml, type Env } from "../../platform/types";
import { connectedClients } from "../../mcp/mcp-clients";
import { headerAddresses } from "./copied-mail";
import { forwardable, forwardFrom, fromAuthenticated, viaName, type InboundMail } from "./inbound-mail";
import { countCompanyMailSent } from "./outreach";
import { addressIn, addressKey, decodeMimeWords, isSharedMailDomain, recordSentFrom, sendPlatformEmail, singleAddress, undeliverable } from "./mail";
import { hmac } from "../../platform/hmac";

export const FOLLOW_PATH = "/mail/follow/";
export const STOP_PATH = "/mail/stop/";
/** The tag of these emails at Resend (op_kind), for the webhook */
export const OWNER_MAIL_KIND = "owner_mail";
/** On each of them: the company it is of */
export const FORWARD_HEADER = "X-Company-Inbox";
/** Emails sent on per company and UTC day (ten times once paid) */
export const OWNER_MAILS_PER_DAY = 20;
/** Companies whose owners hear from one sender in a day */
export const SENDER_COMPANIES_PER_DAY = 3;
/** Emails from one sender an owner gets forwarded in a day */
export const SAME_SENDER_PER_DAY = 3;
const TEXT_MAX = 20_000;

/** How the email is named in a link and a message: the start of its id
 *  (readMail takes it) */
export const emailCode = (id: string): string => id.slice(0, 8);
/** The owner's reply to a forward comes back to <slug>+re-<code><proof>@
 *  the brand's company mail domain (owner-reply.ts): which email it answers,
 *  and proof that this forward said so (hex: a mail server may lower the case) */
const REPLY_TAG = "+re-";
const replyProof = async (secret: string, companyId: string, emailId: string): Promise<string> => {
  const mac = await hmac(secret, `owner-reply:${companyId}:${emailId}`);
  return [...mac.slice(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
export const replyAddress = async (secret: string, c: Pick<Owned, "id" | "slug">, emailId: string, brand: Brand): Promise<string> =>
  companyAddress(c.slug, brand).replace("@", `${REPLY_TAG}${emailCode(emailId)}${await replyProof(secret, c.id, emailId)}@`);
/** The reply address's parts, or null: not one */
export function replyTagOf(address: string): { address: string; code: string; proof: string } | null {
  const m = String(address || "").trim().toLowerCase().match(/^([^@+]+)\+re-([0-9a-f]{8})([0-9a-f]{20})@([^@]+)$/);
  return m ? { address: `${m[1]}@${m[4]}`, code: m[2], proof: m[3] } : null;
}
/** This proof is the one a forward of this email carried */
export const isReplyProof = async (secret: string, companyId: string, emailId: string, proof: string): Promise<boolean> => timingSafeEqual(proof, await replyProof(secret, companyId, emailId));
/** In a link: the emails that wait, not one of them */
const ALL = "all";

type MailEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET"> & Partial<Pick<Env, "APP_MAIL_OFF">>;

interface Owned {
  id: string;
  slug: string;
  name: string;
  brand: string | null;
  user_id: string;
  off: string | null;
  email: string | null;
  verified: number | null;
}
const notYet = (e: unknown) => /no such column/i.test(String((e as Error)?.message ?? e));

/** The company with its owner; null: no such company, or before migration 0165 */
async function owned(db: D1Database, companyId: string): Promise<Owned | null> {
  try {
    return await db
      .prepare(`SELECT c.id, c.slug, c.name, c.brand, c.user_id, c.owner_mail_off AS off, lower(u.email) AS email, u.emailVerified AS verified FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
      .bind(companyId)
      .first<Owned>();
  } catch (e) {
    if (notYet(e)) return null;
    throw e;
  }
}

/** The switch, and the mailbox it is about (waits: customer-data.ts forwardWaits); null: not there yet */
export async function ownerMail(db: D1Database, companyId: string): Promise<{ on: boolean; to: string; waits?: true } | null> {
  const c = await owned(db, companyId);
  if (!c?.email) return null;
  const waits = (await forwardWaits(db, companyId)).owner;
  return { on: c.off !== c.user_id && !waits, to: c.email, ...(waits ? { waits } : {}) };
}

/** Turn it on or off for the company's owner (the caller checked that it is them) */
export async function setOwnerMail(db: D1Database, companyId: string, on: boolean, who: { kind: AuditActorKind; userId: string | null; label?: string | null; via: string; signedIn: SignIn | null }): Promise<{ on: boolean; to: string } | { error: string }> {
  const c = await owned(db, companyId);
  if (!c?.email) return { error: "This setting isn't available yet. Try again later." };
  // On is also the yes it waits for (the rules to other addresses have their own: mail-routes.ts setForwardRules)
  const waits = (await forwardWaits(db, companyId)).owner;
  if (on && waits) await db.prepare(`UPDATE "company" SET forward_waits_at = NULL WHERE id = ?`).bind(companyId).run();
  if ((c.off !== c.user_id) !== on || (on && waits)) {
    await db.prepare(`UPDATE "company" SET owner_mail_off = ? WHERE id = ?`).bind(on ? null : c.user_id, companyId).run();
    await recordAudit(db, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, signedIn: who.signedIn, action: "company.forwardMail", detail: on ? "on" : "off" });
  }
  return { on, to: c.email };
}

// ---------- The links ----------

const proof = (secret: string, what: "follow" | "stop", c: Pick<Owned, "id" | "user_id">, code = "") => signed(secret, `owner-mail-${what}:${c.id}:${c.user_id}:${code}`);
export const followUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, code: string, brand: Brand): Promise<string> =>
  `https://${brand.siteDomain}${FOLLOW_PATH}${encodeURIComponent(c.id)}.${code}.${await proof(secret, "follow", c, code)}`;
export const stopUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, brand: Brand): Promise<string> => `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(c.id)}.${await proof(secret, "stop", c)}`;

const refuse = (allow: string) => new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: allow } });

/** /mail/follow/<company>.<code>.<signature>: their AI, with the message */
export async function handleOwnerMailFollow(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return refuse("GET, HEAD");
  const m = url.pathname.slice(FOLLOW_PATH.length).match(/^([A-Za-z0-9-]{1,64})\.([0-9a-f]{8}|all)\.([A-Za-z0-9_-]{43})$/);
  const c = m && env.BETTER_AUTH_SECRET ? await owned(env.DB, m[1]) : null;
  if (!m || !c || !timingSafeEqual(m[3], await proof(env.BETTER_AUTH_SECRET, "follow", c, m[2]))) return gone();
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const [ai] = await connectedClients(env.DB, c.user_id);
  // No AI yet: where they connect one
  if (!ai) return new Response(null, { status: 302, headers: { ...HEADERS, Location: `${url.origin}/start/ai` } });
  const s = stringsOf(lang).ownerMail;
  const message = fill(m[2] === ALL ? s.followAll : s.follow, { brand: brand.name, company: c.slug, code: m[2] });
  const name = clientLabel(ai.name);
  return openInAi(request, { brand, lang, message, ai: ai.ref, ...(name === "your AI" ? {} : { name }) });
}

/** /mail/stop/<company>.<signature> */
export async function handleOwnerMailStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return refuse("GET, HEAD, POST");
  const m = url.pathname.slice(STOP_PATH.length).match(/^([A-Za-z0-9-]{1,64})\.([A-Za-z0-9_-]{43})$/);
  const c = m && env.BETTER_AUTH_SECRET ? await owned(env.DB, m[1]) : null;
  if (!m || !c || !timingSafeEqual(m[2], await proof(env.BETTER_AUTH_SECRET, "stop", c))) return gone();
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const s = stringsOf(lang).ownerMail;
  if (request.method !== "POST") return page(brand, langTag(lang), 200, fill(s.stopAsk, { company: c.name }), `<form method="post"><button>${escapeHtml(s.stopNow)}</button></form>`);
  const out = await setOwnerMail(env.DB, c.id, false, { kind: "user", userId: c.user_id, label: c.email, via: "email link", signedIn: "link, no sign-in" });
  if ("error" in out) return gone();
  return page(brand, langTag(lang), 200, s.stopped, `<p>${escapeHtml(s.stoppedLine)}</p>`);
}

// ---------- The email ----------

const muted = (html: string) => `<p class="el-muted" style="${MUTED_STYLE};overflow-wrap:anywhere">${html}</p>`;
/** A stranger's text: as it was written, and nothing in it becomes a link
 *  (unlinked: a mail app makes one of "acme.com" by itself) */
const theirs = (text: string): string =>
  unlinked(
    text
      .replace(/\r\n?/g, "\n")
      .replace(/[\p{Cf}\p{Co}]|(?![\n\t])\p{Cc}/gu, "")
      .split("\n")
      .map((l) => l.trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );

export interface OwnerEmail {
  subject: string;
  text: string;
  html: LaidOutHtml;
}
interface Told {
  brand: Brand;
  company: string;
  follow: string;
  stop: string;
  now?: number;
}

/** The customer's email as its owner gets it */
export function ownerEmail(o: Told & { mail: Pick<InboundMail, "from" | "to" | "subject" | "text" | "attachments" | "filesKept"> & { headers?: InboundMail["headers"] } }): OwnerEmail {
  const e = escapeHtml;
  const { mail } = o;
  const company = oneLine(o.company).slice(0, 100) || "your company";
  const subject = oneLine(mail.subject).slice(0, 200) || "(no subject)";
  const address = addressIn(mail.from);
  const replyTo = addressIn(mail.headers?.get("reply-to") ?? "");
  const name = oneLine(decodeMimeWords(mail.from.slice(0, 500)).replace(/<[^<>]*>\s*$/, "").replace(/^\s*"|"\s*$/g, "")).slice(0, 100);
  const files = (mail.attachments ?? []).slice(0, 20).map((f) => oneLine(f).slice(0, 100)).filter(Boolean);
  const head = [
    unlinked(`From ${name && name.toLowerCase() !== address ? `${name} (${address})` : address}`),
    // (where an answer goes, when not to the From: the reply goes there too, owner-reply.ts)
    ...(replyTo && replyTo !== address ? [unlinked(`Reply-To ${replyTo}`)] : []),
    unlinked(`To ${oneLine(mail.to).slice(0, 254)}`),
    ...(files.length ? [unlinked(`Attachments, ${mail.filesKept ? "in the company's mail app" : "not kept"}: ${files.join(", ")}`)] : [])
  ];
  const cut = mail.text.length > TEXT_MAX;
  const body = theirs(mail.text.slice(0, TEXT_MAX)) || "(empty)";
  const answer = `Reply to this email and they get your answer from ${company}'s address.`;
  const more = "The rest is in the inbox.";
  return {
    subject,
    text: [`You received an email in ${company}.`, `Follow up with ${o.brand.name}: ${o.follow}`, "", ...head, "", body, ...(cut ? ["", `[${more}]`] : []), "", "---", answer, `Stop forwarding these: ${o.stop}`].join("\n"),
    html: emailLayout({
      brand: o.brand,
      now: o.now,
      preheader: `${unlinked(address)}: ${body.slice(0, 120).replace(/\s+/g, " ")}`,
      bodyHtml:
        `<p style="font-size:14px">You received an email in <strong>${e(company)}</strong>. <a href="${e(o.follow)}">Follow up with ${e(o.brand.name)}</a></p>` +
        muted(head.map(e).join("<br>")) +
        `<div class="el-rule" style="margin:0 0 24px;padding:0 0 0 14px;border-left:3px solid #e6e4de;word-break:break-word;overflow-wrap:anywhere">${e(body).replace(/\n/g, "<br>")}${cut ? `<br><br><em>${more}</em>` : ""}</div>` +
        muted(`${e(answer)}<br><a href="${e(o.stop)}" class="el-muted" style="${MUTED_STYLE}">Stop forwarding these</a>`)
    })
  };
}

/** The day's limit is reached: the one email about the rest */
export function restEmail(o: Told & { limit: number }): OwnerEmail {
  const e = escapeHtml;
  const company = oneLine(o.company).slice(0, 100) || "your company";
  const line = `${company} got more than ${o.limit} emails today, the most we forward in a day. The rest of today's are in its inbox.`;
  const read = `Go through them with ${o.brand.name}`;
  return {
    subject: `More emails in ${company}`,
    text: [line, "", `${read}: ${o.follow}`, "", `Stop forwarding these: ${o.stop}`].join("\n"),
    html: emailLayout({ brand: o.brand, now: o.now, bodyHtml: `<p>${e(line)} <a href="${e(o.follow)}">${e(read)}</a></p>${muted(`<a href="${e(o.stop)}" class="el-muted" style="${MUTED_STYLE}">Stop forwarding these</a>`)}` })
  };
}

// ---------- Sending it on ----------

/** This sender's email to this company may go on today: at most
 *  SAME_SENDER_PER_DAY from them to this owner (two mailboxes that answer
 *  each other stop there), and the sender reached no more than
 *  SENDER_COMPANIES_PER_DAY companies' owners (kept under a hash, for a week) */
async function notInBulk(env: MailEnv, sender: string, c: Pick<Owned, "id" | "user_id">): Promise<boolean> {
  const companyId = c.id;
  const who = (await signed(env.BETTER_AUTH_SECRET, `owner-mail-from:${addressKey(sender)}`)).slice(0, 24);
  if (!(await reserveDailyLimit(env.DB, `owner_mail_to:${who}:${c.user_id}`, SAME_SENDER_PER_DAY))) return false;
  const pair = `owner_mail_pair:${who}:${companyId}`;
  if (!(await reserveDailyLimit(env.DB, pair, 1))) return true; // (their second one to this company today)
  if (await reserveDailyLimit(env.DB, `owner_mail_from:${who}`, SENDER_COMPANIES_PER_DAY)) return true;
  await releaseDailyAmount(env.DB, pair, 1, capDay());
  return false;
}

/** Someone in the team by their address (proven or not), or another company of this owner's */
async function ofTheTeam(db: D1Database, c: Owned, address: string): Promise<boolean> {
  const { results } = await db
    .prepare(`SELECT lower(u.email) AS email FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ?`)
    .bind(c.id)
    .all<{ email: string | null }>();
  if ((results ?? []).some((r) => r.email && addressKey(r.email) === addressKey(address))) return true;
  return !!(await db
    .prepare(`SELECT 1 AS x FROM "company" WHERE user_id = ?1 AND (slug = ?2 OR id IN (SELECT company_id FROM mail_domain WHERE domain = ?3 AND status = 'verified')) LIMIT 1`)
    .bind(c.user_id, slugOfCompanyAddress(address) ?? "", address.slice(address.lastIndexOf("@") + 1))
    .first());
}

/** A forward to this address would come back to us */
async function comesBack(db: D1Database, address: string): Promise<boolean> {
  const domain = address.slice(address.lastIndexOf("@") + 1);
  return isSharedMailDomain(domain) || !!(await db.prepare(`SELECT 1 AS x FROM mail_domain WHERE domain = ? AND receiving = 1 LIMIT 1`).bind(domain).first());
}

/** Send a stored email (its id) on to the company's owner, or say why not.
 *  The caller has sorted out automated mail, the team's and copies. */
export async function forwardToOwner(env: MailEnv, companyId: string, mail: InboundMail, emailId: string): Promise<string> {
  const c = await owned(env.DB, companyId);
  if (!c) return "not yet";
  if (c.off === c.user_id) return "off";
  const to = c.verified && c.email ? singleAddress(c.email) : "";
  if (!to || undeliverable(to)) return "no verified address";
  const from = addressIn(mail.from);
  const mine = addressKey(to);
  if (addressKey(from) === mine || (await ofTheTeam(env.DB, c, from))) return "from the team";
  if ([...headerAddresses(mail.headers.get("to")), ...headerAddresses(mail.headers.get("cc"))].some((a) => addressKey(a) === mine)) return "they have it";
  if (await comesBack(env.DB, to)) return "comes back here";
  const may = await forwardable(env, c, mail, "owner");
  if ("why" in may) return may.why;
  // Stricter than a rule's forward: the From address itself proven (DMARC,
  // on both paths), as the founder check does
  if (!fromAuthenticated(mail)) return "not authenticated";
  if (!(await notInBulk(env, may.sender, c))) return "sent in bulk";
  const limit = paidCeiling(OWNER_MAILS_PER_DAY, await isPaidCompany(env.DB, c.id));
  const within = await reserveDailyLimit(env.DB, `owner_mail:${c.id}`, limit);
  if (!within && !(await reserveDailyLimit(env.DB, `owner_mail_rest:${c.id}`, 1))) return "daily limit";
  if (!(await reserveDailyCap(env.DB, "owner_mail"))) {
    console.error("mail to owners: the day's cap for all companies is reached");
    return "cap";
  }
  const brand = brandOf(c.brand);
  const sendFrom = await forwardFrom(env.DB, c, mail.to, brand);
  if (!sendFrom) return "no address";
  const stop = await stopUrl(env.BETTER_AUTH_SECRET, c, brand);
  const told = { brand, company: c.name, stop, follow: await followUrl(env.BETTER_AUTH_SECRET, c, within ? emailCode(emailId) : ALL, brand) };
  const company = oneLine(c.name) || brand.name;
  const sent = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      ...(within ? ownerEmail({ ...told, mail }) : restEmail({ ...told, limit })),
      to,
      brand,
      // Their words as they are, never in our brand's
      textIsData: true,
      from: sendFrom.address,
      fromName: `"${viaName(within ? may.sender : company, within ? company : brand.name)}"`,
      // A reply goes back to the company, which sends it on to them (owner-reply.ts); the summary has none
      ...(within ? { replyTo: await replyAddress(env.BETTER_AUTH_SECRET, c, emailId, brand) } : {}),
      headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click", "Auto-Submitted": "auto-forwarded", [FORWARD_HEADER]: c.id },
      tags: [
        { name: "op_company", value: c.id },
        { name: "op_kind", value: OWNER_MAIL_KIND }
      ]
    },
    `owner-mail-${within ? emailId : `rest-${c.id}-${capDay()}`}`
  );
  if (!sent) return "send failed";
  // In the shared account's numbers with the company's email: its bounces and complaints count in the breaker (app-mail.ts)
  await countCompanyMailSent(env.DB, c.id);
  if (sendFrom.custom) await recordSentFrom(env.DB, c.id, sendFrom.address);
  return within ? "sent" : "sent: the rest is in the inbox";
}

/** One of these bounced for good or was marked as spam (Resend's webhook,
 *  app-mail.ts): no more to that owner, for any of their companies. */
export async function ownerMailRefused(db: D1Database, tags: unknown, address: string, why: string): Promise<void> {
  const map: Record<string, unknown> = Array.isArray(tags) ? Object.fromEntries(tags.map((t) => [t?.name, t?.value])) : tags && typeof tags === "object" ? (tags as Record<string, unknown>) : {};
  const companyId = String(map.op_company || "");
  if (map.op_kind !== OWNER_MAIL_KIND || !/^[A-Za-z0-9-]{1,64}$/.test(companyId)) return;
  const c = await owned(db, companyId);
  // (the company has another owner by now: not theirs to lose)
  if (!c?.email || c.email !== singleAddress(address)) return;
  const { results } = await db.prepare(`UPDATE "company" SET owner_mail_off = user_id WHERE user_id = ? AND owner_mail_off IS NOT user_id RETURNING id`).bind(c.user_id).all<{ id: string }>();
  for (const { id } of results ?? []) await recordAudit(db, { companyId: id, kind: "system", actorId: null, label: null, via: "email", signedIn: "system", action: "company.forwardMail", detail: `off: ${why}` });
}
