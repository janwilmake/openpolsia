// Team accounts for social posting (migration 0060): a company has several
// accounts per network (the company's page, the founder's own, each
// colleague's own), and a colleague connects their own through an invite.
//
// - inviteSocial {name, email?, networks?} (the founder's agent) gives an
//   invite link (/connect/invite/<token>, social-connect.ts): 7 days, each
//   network once, bound to the company and the connection that made it
//   (it must stay live and its user the owner); inviteSocial {revoke}
//   withdraws it. Only the token's SHA-256 is stored. The colleague needs
//   no account here: the page says first what the company owner and their
//   AI may do with the account; then they sign in at the network
//   themselves. Their browser is bound to each sign-in by a cookie (its
//   hash on the connect link, the state and any Page choice), so a
//   forwarded sign-in can't finish elsewhere. The account is stored as the
//   colleague's (owner_kind colleague, their name and email; social.ts
//   saveAccount). TikTok isn't offered: TikTok wants the creator to choose
//   each post's audience and see its music consent themselves.
// - The email the founder gives is proved first: we send the invite there
//   ourselves, with a code only that email's link carries; a form posted
//   from that link (connecting a network, or Confirm) marks the email as
//   theirs. Until then no post's text is emailed there; the invite email's
//   link shows them the posts waiting for their accounts.
// - A post card names accounts as "<network>:<account key>" (cards.ts); a
//   bare network is the founder's own account there. When a post card for a
//   colleague's account is made (proposeCard), a colleague with a confirmed
//   email gets a signed link to an approval page for that card only
//   (/connect/approve/<token>: 7 days; it decides only the card's channels
//   of their accounts: cards.ts decidePostForAccounts, and only the post as
//   they read it: its content hash). The founder can still decide the whole
//   card (decideCard, the approvals view), as before.
// - The email and the approval page have a link (/connect/leave/<token>,
//   signed, 90 days) where the colleague disconnects their own accounts.
// - Who a colleague is in a link: an HMAC of their email, keyed per company
//   (never the email itself); one email is one colleague per company.
// - Limits: invites per connection and day, open invites per company,
//   connect links per invite and day, emails per company and day (and the
//   platform's social_email cap); posts: social.ts reservePost.
import { requireDpa } from "../../platform/subprocessors";
import type { Look } from "../../platform/email-layout";
import { recordAudit } from "../../platform/audit";
import { tool } from "ai";
import { z } from "zod/v4";
import { capDay, releaseDailyAmount, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { afterParent, withParents } from "./post-parent";
import { parentRows } from "./post-parent-view";
import { channelNetwork, decidePostForAccounts, isAccountChannel, networksOf, postContentHash, postParts, postPaths, postSchedule, threadFiles, threadOf, type Card, type PostPublisher, type SiteRef } from "../../platform/cards";
import { companyBrand } from "../../platform/brand";
import { b64url, fromB64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { sendPlatformEmail, singleAddress } from "../email/mail";
import { emailVerified, personName } from "../../platform/invite-why";
import type { Env } from "../../platform/types";
import type { ToolContext } from "../../mcp/tools/context";
import { chatGptRefusal } from "../../mcp/mcp-chatgpt";
import { claudeRefusal, networksFor } from "../../mcp/mcp-claude";
import { readCapped } from "../../mcp/mcp-secret";
import { SECRET_PAGE_HEADERS, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { approveHTML, leaveHTML } from "./pages/social-team";
import { moreRows } from "./post-settings";
import { mediaLink } from "./social-meta";
import {
  NETWORK_LABEL,
  SOCIAL_NETWORKS,
  accountChannel,
  accountLabel,
  cleanLabel,
  companyAccounts,
  usableAccounts,
  disconnectAccount,
  isSocialNetwork,
  networkList,
  connectOpen,
  socialAvailable,
  socialLinkOrigin,
  type AccountRow,
  type SocialNetwork
} from "./social";
import { companyDo } from "../../platform/company-region";
import { hmac } from "../../platform/hmac";

export const INVITE_PATH = "/connect/invite/";
export const APPROVE_PATH = "/connect/approve/";
export const LEAVE_PATH = "/connect/leave/";
export const INVITE_TTL_MS = 7 * 86400_000;
/** Invites per connection and UTC day; open invites per company */
export const INVITES_PER_DAY = 10;
export const MAX_OPEN_INVITES = 20;
/** Connect links one invite makes per UTC day (a sign-in each) */
export const INVITE_LINKS_PER_DAY = 30;
export const APPROVAL_LINK_TTL_MS = 7 * 86400_000;
export const LEAVE_LINK_TTL_MS = 90 * 86400_000;
/** Emails to colleagues (invites, approval links) per company and UTC day */
export const TEAM_EMAILS_PER_DAY = 50;
/** The cookie that binds a colleague's browser to their sign-in (an hour,
 *  this host only, /connect/ only) */
export const INVITE_COOKIE = "op_invite";
/** Networks a colleague may connect: not TikTok (its creator chooses each
 *  post's audience and sees its music consent, in the app it posts from) */
export const INVITE_NETWORKS = SOCIAL_NETWORKS.filter((n) => n !== "tiktok");

const INVITE_TOKEN = /^opsi_[A-Za-z0-9_-]{43}$/;
export const isInviteToken = (t: string) => INVITE_TOKEN.test(t);
export const inviteId = (token: string) => sha256Hex("social-invite:" + token);
const VERIFY_CODE = /^[A-Za-z0-9_-]{43}$/;
export const verifyHash = (code: string) => sha256Hex("social-invite-verify:" + code);

// ---------- Invites ----------

export interface InviteRow {
  id: string;
  company_id: string;
  grant_id: string;
  name: string | null;
  email: string | null;
  networks: string;
  used_networks: string;
  created_at: string;
  expires_at: number;
  revoked_at: number | null;
  verify_hash: string | null;
  email_verified_at: number | null;
}

/** How a colleague reads: the invite's name, else their email's name. */
export const inviteLabel = (i: Pick<InviteRow, "name" | "email">) => cleanLabel(i.name) || cleanLabel(String(i.email || "").split("@")[0]) || "colleague";

/** An invite that may still connect this network (offered, not connected
 *  through it yet, not withdrawn, not expired), or why not. */
export async function openInvite(db: D1Database, id: string, network?: SocialNetwork): Promise<InviteRow | { error: string; status: number }> {
  const inv = await db.prepare(`SELECT * FROM social_invite WHERE id = ?`).bind(id).first<InviteRow>();
  if (!inv) return { error: "This isn't an invite link.", status: 404 };
  if (inv.revoked_at) return { error: "This invite was withdrawn.", status: 410 };
  if (Number(inv.expires_at) <= Date.now()) return { error: "This invite expired (they work 7 days). Ask for a new one.", status: 410 };
  if (network && !networkList(inv.networks).includes(network)) return { error: `This invite isn't for ${NETWORK_LABEL[network]}.`, status: 400 };
  if (network && networkList(inv.used_networks).includes(network)) return { error: `${NETWORK_LABEL[network]} was connected through this invite already: each network once.`, status: 410 };
  return inv;
}

/** Take this network of the invite (once, while it is open); false: taken a moment ago, or withdrawn. */
export async function claimInviteNetwork(db: D1Database, id: string, network: SocialNetwork): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE social_invite SET used_networks = json_insert(used_networks, '$[#]', ?) WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND NOT EXISTS (SELECT 1 FROM json_each(social_invite.used_networks) WHERE value = ?) RETURNING id`
    )
    .bind(network, id, Date.now(), network)
    .first();
  return !!r;
}
/** Give the network back (the account wasn't stored), in one statement. */
export async function releaseInviteNetwork(db: D1Database, id: string, network: SocialNetwork): Promise<void> {
  await db
    .prepare(`UPDATE social_invite SET used_networks = (SELECT COALESCE(json_group_array(value), '[]') FROM json_each(social_invite.used_networks) WHERE value != ?) WHERE id = ?`)
    .bind(network, id)
    .run();
}

/** The invite's email proved: the code from the email we sent there. Its
 *  colleague's accounts (that email, this company) count it from now. */
export async function confirmInviteEmail(db: D1Database, inv: InviteRow, code: string): Promise<boolean> {
  if (!inv.email || !inv.verify_hash || !VERIFY_CODE.test(code) || !timingSafeEqual(await verifyHash(code), inv.verify_hash)) return false;
  const at = Date.now();
  await db.prepare(`UPDATE social_invite SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND revoked_at IS NULL`).bind(at, inv.id).run();
  await db
    .prepare(`UPDATE social_account SET email_verified_at = COALESCE(email_verified_at, ?) WHERE company_id = ? AND owner_kind = 'colleague' AND lower(owner_email) = lower(?)`)
    .bind(at, inv.company_id, inv.email)
    .run();
  inv.email_verified_at = inv.email_verified_at || at;
  return true;
}

/** The colleague's browser, as a sign-in's user ("inv:<hash>"), from the invite cookie; null: none. */
export async function browserActor(request: Request): Promise<string | null> {
  const v = cookieValue(request);
  return v ? "inv:" + (await browserHash(v)) : null;
}
const cookieValue = (request: Request) => (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${INVITE_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1] || null;
export const browserHash = (cookie: string) => sha256Hex("social-invite-browser:" + cookie);
/** The cookie's value in this request, or a new one (and its Set-Cookie:
 *  this host only, no Domain; /connect/ only; an hour). */
export function inviteCookie(request: Request): { value: string; setCookie?: string } {
  const v = cookieValue(request);
  if (v) return { value: v };
  const value = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return { value, setCookie: `${INVITE_COOKIE}=${value}; Path=/connect/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax` };
}

// ---------- Emails to colleagues: the platform's, within limits ----------

/** A place for one email to a colleague: the company's day, then the
 *  platform's (the company's place given back when the platform's refuses). */
async function reserveTeamEmail(db: D1Database, companyId: string): Promise<boolean> {
  const key = `social_team_email:${companyId}`;
  if (!(await reserveDailyLimit(db, key, TEAM_EMAILS_PER_DAY))) return false;
  if (await reserveDailyCap(db, "social_email")) return true;
  await releaseDailyAmount(db, key, 1, capDay());
  return false;
}

/** inviteSocial with an email: the invite goes there from us (our words
 *  only), with the code that proves the email when they use it. A letter
 *  sent for the founder whose AI asked (PlatformEmail.sentFor), as a team
 *  invite (invite-why.ts). The link is on one of SOCIAL_SITES: the
 *  networks know those sites. */
async function emailInvite(env: Env, db: D1Database, companyId: string, companyName: string, to: string, name: string, url: string, userId: string | undefined): Promise<{ sent: boolean; hash: string | null }> {
  if (!env.RESEND_API_KEY || !(await reserveTeamEmail(db, companyId))) return { sent: false, hash: null };
  const code = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const brand = await companyBrand(db, companyId);
  const u = userId ? await db.prepare(`SELECT email, name FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null; name: string | null }>().catch(() => null) : null;
  const by = u?.email && userId ? { email: u.email, name: personName(u.name), verified: await emailVerified(db, userId) } : null;
  const who = by ? by.name || by.email : null;
  const text = [
    `Hi ${name},`,
    "",
    `${by ? `${by.name ? `${by.name} (${by.email})` : by.email}, for ${companyName},` : companyName} invites you to connect your own social accounts, so the company can draft posts for them. Nothing goes out without your OK or the company owner's.`,
    "",
    `Open it: ${url}?v=${code}`,
    `(works ${INVITE_TTL_MS / 86400_000} days; it also confirms this email, where you then get each post to approve)`,
    "",
    `Not expecting this? Ignore it.${by?.verified ? ` Reply to this email to reach ${who}.` : ""}`,
    "",
    who ? `Sent by ${brand.name} for ${who}` : brand.name
  ].join("\n");
  const sent = await sendPlatformEmail(env.RESEND_API_KEY, { to, subject: `${who ? `${who} (${companyName})` : companyName} invites you to connect your social accounts`.slice(0, 150), text, look: { links: [{ url: `${url}?v=${code}`, button: "Open it", full: true }] }, brand, textIsData: true, ...(by ? { sentFor: by } : {}) }).catch(() => false);
  return { sent, hash: sent ? await verifyHash(code) : null };
}

// ---------- Signed links: approving a post, leaving ----------

async function mac(secret: string, data: string): Promise<string> {
  return b64url(await hmac(secret, data));
}
type Purpose = "approve" | "leave";
/** A link's token: what it is for (purpose, in the signature), its fields, until when. */
export async function signLink(secret: string, purpose: Purpose, fields: Record<string, string>, ttlMs: number, now = Date.now()): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify({ ...fields, e: now + ttlMs })));
  return `${body}.${await mac(secret, `social-${purpose}-link:${body}`)}`;
}
/** A token's fields, when it is ours, for this purpose, and not expired ("expired": it was ours). */
export async function readLink(secret: string, purpose: Purpose, token: string, now = Date.now()): Promise<Record<string, string> | "expired" | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig || token.length > 600) return null;
  if (!timingSafeEqual(await mac(secret, `social-${purpose}-link:${body}`), sig)) return null;
  try {
    const f = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!f || typeof f !== "object" || typeof f.e !== "number") return null;
    return f.e <= now ? "expired" : (f as Record<string, string>);
  } catch {
    return null;
  }
}
/** Who a colleague is in a link: an HMAC of their email keyed by our secret
 *  and the company (never the email itself, and not the same across companies) */
export const personHash = async (secret: string, companyId: string, email: string) => (await mac(secret, `social-colleague:${companyId}:${email.trim().toLowerCase()}`)).slice(0, 32);

/** The colleague's accounts at the company: those with this person's email. */
export async function personAccounts(db: D1Database, secret: string, companyId: string, person: string): Promise<AccountRow[]> {
  const out: AccountRow[] = [];
  for (const r of await companyAccounts(db, companyId)) if (r.owner_kind === "colleague" && r.owner_email && (await personHash(secret, companyId, r.owner_email)) === person) out.push(r);
  return out;
}

export async function approvalUrl(secret: string, origin: string, companyId: string, cardId: string, person: string): Promise<string> {
  return `${origin}${APPROVE_PATH}${await signLink(secret, "approve", { c: companyId, k: cardId, p: person }, APPROVAL_LINK_TTL_MS)}`;
}
export async function leaveUrl(secret: string, origin: string, companyId: string, person: string): Promise<string> {
  return `${origin}${LEAVE_PATH}${await signLink(secret, "leave", { c: companyId, p: person }, LEAVE_LINK_TTL_MS)}`;
}

// ---------- The approval email (proposeCard) ----------

/** A post card just made (or moved to a new time) that names colleagues'
 *  accounts: each colleague with a confirmed email gets one email with the
 *  post and their approval link (within the day's limits; never for an eval
 *  company). Who was emailed, who wasn't (why), and ids no account has. */
export async function emailColleagues(
  ctx: { env?: Env; db: D1Database; companyId: string; companyName: string; mailDryRun?: boolean },
  card: Card
): Promise<{ emailed: string[]; notEmailed: string[]; unconfirmed: string[]; unknown: string[] }> {
  const out = { emailed: [] as string[], notEmailed: [] as string[], unconfirmed: [] as string[], unknown: [] as string[] };
  const env = ctx.env;
  const channels: string[] = Array.isArray((card.payload as any)?.channels) ? (card.payload as any).channels.map(String).filter(isAccountChannel) : [];
  if (!channels.length || (card.kind !== "post" && card.kind !== "social_reply")) return out;
  // An answer to a comment or DM on their account (social/inbox.ts replySocial)
  const answer = card.kind === "social_reply";
  const all = await companyAccounts(ctx.db, ctx.companyId);
  // Ids no account has (a typo, or disconnected): the card keeps them as links
  const usable = new Set([...all, ...(await usableAccounts(ctx.db, ctx.companyId))].map(accountChannel));
  out.unknown = channels.filter((ch) => !usable.has(ch));
  const rows = all.filter((r) => r.owner_kind === "colleague" && channels.includes(accountChannel(r)));
  // One email per person, naming each of their accounts on the card
  const people = new Map<string, { email: string | null; confirmed: boolean; name: string; rows: AccountRow[] }>();
  for (const r of rows) {
    const id = r.owner_email ? r.owner_email.toLowerCase() : `-${r.account_key}`;
    const p = people.get(id) || { email: r.owner_email ? singleAddress(r.owner_email) || null : null, confirmed: !!r.email_verified_at, name: cleanLabel(r.label) || "colleague", rows: [] };
    p.rows.push(r);
    people.set(id, p);
  }
  if (!people.size) return out;
  const brand = await companyBrand(ctx.db, ctx.companyId);
  const origin = `https://${brand.siteDomain}`;
  for (const p of people.values()) {
    // An email not proved theirs gets nothing of the post (they see it from the invite email's link)
    if (p.email && !p.confirmed) {
      out.unconfirmed.push(p.name);
      continue;
    }
    if (!p.email || !env?.BETTER_AUTH_SECRET || !env.RESEND_API_KEY || ctx.mailDryRun || !(await reserveTeamEmail(ctx.db, ctx.companyId))) {
      out.notEmailed.push(p.name);
      continue;
    }
    const person = await personHash(env.BETTER_AUTH_SECRET, ctx.companyId, p.email);
    const approve = await approvalUrl(env.BETTER_AUTH_SECRET, origin, ctx.companyId, card.id, person);
    const leave = await leaveUrl(env.BETTER_AUTH_SECRET, origin, ctx.companyId, person);
    const where = p.rows.map((r) => NETWORK_LABEL[r.network]).join(" and ");
    const p0 = card.payload as Record<string, unknown>;
    const when = postSchedule(p0);
    // The post's text is the model's: sent as it is (textIsData), our own lines in the brand's name
    // A company that holds customer data: the draft's own text isn't emailed
    // while Resend has no DPA (subprocessors.ts); the link shows it
    const quiet = !!(await requireDpa(ctx.db, ctx.companyId, "resend"));
    // The post it answers or quotes, and that it waits for it (post-parent.ts)
    const others = parentRows(p0).map((r) => `${r.label}: ${r.where}${r.text && !quiet ? `: "${r.text}"` : ""}`);
    const after = afterParent(p0);
    const text = [
      `Hi ${p.name},`,
      "",
      answer
        ? `${ctx.companyName} drafted an answer from your ${where} to ${String(p0.to || "someone")}. It goes out only once you or the company owner approve it.`
        : `${ctx.companyName} drafted a post for your ${where}. It goes out only once you or the company owner approve it${when ? ` (at ${when.label})` : ""}.`,
      ...(others.length ? ["", ...others] : []),
      ...(after ? [when ? "It waits for that post: it never goes out before it." : `It goes out ${after}.`] : []),
      "",
      ...(quiet
        ? ["(Its text isn't in this email: this company only uses providers with a data processing agreement, and the one that sends our email has none. Open the link to read it.)"]
        : ["---", String(p0.text || ""), ...(Array.isArray(p0.thread) ? threadOf(p0).map((t, i) => `\n${i + 2}/ ${t.text}`) : []), "---"]),
      "",
      `Read it with its images and settings, and approve or reject it: ${approve}`,
      `(works ${APPROVAL_LINK_TTL_MS / 86400_000} days)`,
      "",
      `Disconnect your account from ${ctx.companyName}: ${leave}`,
      "",
      brand.name
    ].join("\n");
    // (an address in the post itself stays as it was written)
    const look: Look = {
      links: [
        { url: approve, button: "Read and decide" },
        { url: leave, words: "Disconnect your account" }
      ]
    };
    const sent = await sendPlatformEmail(
      env.RESEND_API_KEY,
      { to: p.email, subject: `${ctx.companyName}: ${answer ? "an answer" : "a post"} for your ${where} to approve`.slice(0, 150), text, look, brand, textIsData: true },
      `social-approve-${card.id}-${person}-${await postContentHash(p0)}`
    ).catch(() => false);
    (sent ? out.emailed : out.notEmailed).push(p.name);
  }
  return out;
}

// ---------- In the company's DO: the card for a colleague ----------

export interface ColleaguePost {
  title: string;
  status: string;
  text: string;
  thread: string[];
  firstComment: string | null;
  /** The card's images and videos (paths of company files or image documents) */
  media: { path: string; type: "image" | "video" }[];
  /** The networks' settings on their accounts (YouTube's audience, Reddit's subreddit) */
  settings: [string, string][];
  when: string | null;
  /** Their channels on the card still to decide (not posted, not declined) */
  open: string[];
  /** Posted on their accounts: channel -> URL */
  posted: Record<string, string>;
  result: string | null;
  /** postContentHash of the card now: their form carries it */
  hash: string;
}

/** A post card as it goes to these channels (a colleague's accounts), or
 *  null: no such post card, or none of these channels is on it. */
export async function colleaguePost(sql: any, site: SiteRef, id: string, channels: string[]): Promise<ColleaguePost | null> {
  const row = [...sql.exec("SELECT * FROM card WHERE id = ? AND kind IN ('post', 'social_reply')", String(id))][0] as any;
  if (!row) return null;
  let p: Record<string, any> = {};
  try {
    p = JSON.parse(row.payload || "{}");
  } catch {}
  // An answer to a comment or DM (social/inbox.ts): its text exactly, and what it answers
  if (row.kind === "social_reply") {
    const mine = (Array.isArray(p.channels) ? p.channels.map(String) : []).filter((ch: string) => channels.includes(ch));
    if (!mine.length) return null;
    const sent = row.status === "done" || row.status === "approved";
    return {
      title: String(row.title),
      status: String(row.status),
      text: String(p.text || ""),
      thread: [],
      firstComment: null,
      media: [],
      settings: [
        ["Answers", `${String(p.to || "")}: ${String(p.original || "")}`.slice(0, 400)],
        ...(p.meta && typeof p.meta === "object" ? ([["With", JSON.stringify(p.meta).slice(0, 600)]] as [string, string][]) : []),
        ...(p.originalUrl ? ([["Link", String(p.originalUrl)]] as [string, string][]) : [])
      ],
      when: null,
      open: row.status === "pending" ? mine : [],
      posted: sent ? Object.fromEntries(mine.map((ch: string) => [ch, String(row.result || "sent")])) : {},
      result: row.result ? String(row.result) : null,
      hash: await postContentHash(p)
    };
  }
  const all: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const declined = Object.keys(p._declined || {});
  const mine = all.filter((ch) => channels.includes(ch));
  if (!mine.length && !declined.some((ch) => channels.includes(ch))) return null;
  const first = mine[0] || channels[0];
  // As it reads on the network (a chain where replies are a thread)
  const n = channelNetwork(first) || "x";
  const parts = postParts(p, site, first, n === "x" || n === "bluesky" || n === "threads" || n === "mastodon" ? "chain" : "comment");
  const posted: Record<string, string> = Object.fromEntries(Object.entries((p._posted || {}) as Record<string, string>).filter(([ch]) => channels.includes(ch)));
  if (row.status === "pending") p = withParents(sql, p);
  const files = threadFiles(p);
  return {
    title: String(row.title),
    status: String(row.status),
    text: parts.text,
    thread: threadOf(p).map((t, i) => `${t.text}${files[i].length ? `\n(with ${files[i].map((f) => f.split("/").pop()).join(", ")})` : ""}`),
    firstComment: p.firstComment ? String(p.firstComment) : null,
    media: postPaths(p).slice(0, 20).map((path) => ({ path, type: /\.(mp4|mov|webm|m4v)$/i.test(path) ? ("video" as const) : ("image" as const) })),
    settings: [...parentRows(p).map((r) => [r.label, `${r.where}${r.text ? `: "${r.text}"` : ""}`] as [string, string]), ...moreRows(p, networksOf(mine.length ? mine : channels))],
    when: postSchedule(p)?.label || (row.status === "pending" ? afterParent(p) : null),
    open: row.status === "pending" ? mine.filter((ch) => !posted[ch]) : [],
    posted,
    result: row.result ? String(row.result) : null,
    hash: await postContentHash(p)
  };
}

/** The pending post cards that name any of these channels (a colleague's
 *  accounts): their ids and titles, newest first. */
export function colleagueCards(sql: any, channels: string[]): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = [];
  for (const r of [...sql.exec("SELECT id, title, payload FROM card WHERE kind IN ('post', 'social_reply') AND status = 'pending' ORDER BY created_at DESC LIMIT 50")] as any[]) {
    try {
      const ch: unknown[] = JSON.parse(r.payload || "{}").channels || [];
      if (ch.some((c) => channels.includes(String(c)))) out.push({ id: String(r.id), title: String(r.title) });
    } catch {}
  }
  return out.slice(0, 20);
}

/** A colleague's click (the worker checked their signed link): cards.ts
 *  decidePostForAccounts for their channels, of the post as they read it. */
export async function colleagueDecide(
  sql: any,
  slug: SiteRef,
  id: string,
  channels: string[],
  action: "approve" | "reject",
  who: string,
  post: { publisher: PostPublisher; site: () => SiteRef | Promise<SiteRef> },
  seen?: string,
  /** An answer to a comment or DM on their account: inbox.ts decideSocialReplyForColleague */
  answer?: (id: string, channels: string[], action: "approve" | "reject") => Promise<{ status: string; result: string | null } | { error: string }>
): Promise<{ status: string; result: string | null } | { error: string; changed?: true }> {
  const kind = ([...sql.exec("SELECT kind FROM card WHERE id = ?", String(id))][0] as { kind?: string } | undefined)?.kind;
  if (kind === "social_reply") return answer ? answer(String(id), channels, action) : { error: "This answer can't be decided here." };
  const out = await decidePostForAccounts(sql, slug, String(id), channels, action, who, post, seen);
  if ("error" in out) return { error: out.error, ...(out.changed ? { changed: true as const } : {}) };
  return { status: out.card.status, result: out.card.result };
}

/** What the worker calls on the company's DO (company-do.ts) */
export interface TeamStub {
  socialColleaguePost(company: { id: string; slug: string; name: string }, id: string, channels: string[]): Promise<ColleaguePost | null>;
  socialColleagueCards(company: { id: string; slug: string; name: string }, channels: string[]): Promise<{ id: string; title: string }[]>;
  socialColleagueDecide(
    company: { id: string; slug: string; name: string },
    id: string,
    channels: string[],
    action: "approve" | "reject",
    who: string,
    seen?: string
  ): Promise<{ status: string; result: string | null } | { error: string; changed?: true }>;
  mcpAccountNote(what: string): Promise<void>;
}

// ---------- The pages: /connect/approve/<token>, /connect/leave/<token> ----------

const html = (body: string, status = 200, headers: Record<string, string> = SECRET_PAGE_HEADERS) => new Response(body, { status, headers });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);
/** The approval page shows the post's images and videos (our own signed media links) */
const APPROVE_PAGE_HEADERS = { ...SECRET_PAGE_HEADERS, "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace("img-src 'self'", "img-src 'self'; media-src 'self'") };
const TOKEN_PATH = /^\/connect\/(approve|leave)\/([A-Za-z0-9_-]{20,500}\.[A-Za-z0-9_-]{40,50})$/;
const MEDIA_VIEW_MS = 60 * 60_000;

/** /connect/approve/... and /connect/leave/...; null: not one of these. */
export async function handleTeamLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith(APPROVE_PATH) && !url.pathname.startsWith(LEAVE_PATH)) return null;
  const drop = () => request.body?.cancel().catch(() => {});
  const m = url.pathname.match(TOKEN_PATH);
  const read = request.method === "GET" || request.method === "HEAD";
  if (!read && request.method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  const site = request.headers.get("sec-fetch-site");
  if (!read && site && site !== "same-origin") {
    drop();
    return state("Not allowed", "This link only takes its own page's form.", 403);
  }
  if (!m || !env.BETTER_AUTH_SECRET) {
    drop();
    return state("Unknown link", "This isn't a link of ours.", 404);
  }
  const secret = env.BETTER_AUTH_SECRET;
  const purpose = m[1] as Purpose;
  const f = await readLink(secret, purpose, m[2]);
  if (f === "expired") {
    drop();
    return state("Link expired", purpose === "approve" ? "This link expired. The company owner can still decide the post." : "This link expired: the next post email has a new one.", 410);
  }
  if (!f || typeof f.c !== "string" || typeof f.p !== "string") {
    drop();
    return state("Unknown link", "This isn't a link of ours.", 404);
  }
  const company = await env.DB.prepare(`SELECT id, slug, name FROM "company" WHERE id = ?`).bind(f.c).first<{ id: string; slug: string | null; name: string }>();
  if (!company) {
    drop();
    return state("Gone", "This company isn't here anymore.", 410);
  }
  const co = { id: company.id, slug: String(company.slug || ""), name: String(company.name) };
  const rows = await personAccounts(env.DB, secret, co.id, f.p);
  const stub = companyDo(env, co.id) as unknown as TeamStub;
  const who = cleanLabel(rows[0]?.label) || "A colleague";
  const leave = await leaveUrl(secret, url.origin, co.id, f.p);
  const note = (what: string) => ctx.waitUntil(stub.mcpAccountNote(what).catch((e) => console.error("social note failed", String((e as Error)?.name || "error").slice(0, 60))));

  if (purpose === "leave") {
    const page = (status: number, o: { done?: string; error?: string } = {}, list = rows) =>
      html(leaveHTML({ companyName: co.name, accounts: list.map((r) => ({ key: r.account_key, label: accountLabel(r, false) })), ...o }), status);
    if (read) return page(200);
    const body = await readCapped(request, 1024, 10_000);
    const key = "error" in body ? "" : String(new URLSearchParams(body.text).get("account") || "");
    const row = rows.find((r) => r.account_key === key);
    if (!row) return page(400, { error: "That account isn't yours here (or is gone already)." });
    const gone = await disconnectAccount(env, env.DB, co.id, row);
    if (gone) note(`${who} disconnected their ${NETWORK_LABEL[row.network]} account (their own link)`);
    return page(200, { done: `${accountLabel(row, false)} is disconnected.` }, rows.filter((r) => r !== row));
  }

  // approve: one card, their accounts on it only
  if (typeof f.k !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(f.k)) {
    drop();
    return state("Unknown link", "This isn't a link of ours.", 404);
  }
  const channels = rows.filter((r) => isSocialNetwork(r.network) && socialAvailable(env, r.network)).map(accountChannel);
  if (!rows.length) {
    drop();
    return state("Not connected", `Your account isn't connected to ${co.name} anymore: nothing to approve.`, 410);
  }
  const view = await stub.socialColleaguePost(co, f.k, channels);
  if (!view) {
    drop();
    return state("Not here", "This post isn't there anymore, or isn't for your account.", 404);
  }
  const labels = Object.fromEntries(rows.map((r) => [accountChannel(r), accountLabel(r, false)]));
  const shown = async (v: ColleaguePost, o: { error?: string; state?: string } = {}, status = 200) => {
    const posted = Object.entries(v.posted).map(([ch, u]) => `Posted on ${labels[ch] || ch}: ${u}`);
    const line =
      o.state ||
      (v.open.length
        ? ""
        : posted.length
          ? posted.join("\n")
          : v.status === "scheduled"
            ? `Approved: posts ${v.when}.`
            : "Not posted on your account: it was rejected or taken off.");
    const onCard = [...v.open, ...Object.keys(v.posted)];
    // What goes out with it, shown: our own signed links on this site (an hour)
    const media = await Promise.all(
      v.media.map(async (x) => ({ type: x.type, name: x.path.split("/").pop() || x.path, url: await mediaLink(env, co.id, { path: x.path, kind: x.type === "video" ? "file" : "any" }, { origin: url.origin, ttlMs: MEDIA_VIEW_MS }) }))
    );
    return html(
      approveHTML({
        companyName: co.name,
        accounts: onCard.map((ch) => labels[ch] || ch).join(", ") || rows.map((r) => accountLabel(r, false)).join(", "),
        title: v.title,
        text: v.text,
        thread: v.thread,
        firstComment: v.firstComment,
        media,
        settings: v.settings,
        when: v.when,
        state: line || undefined,
        error: o.error,
        open: v.open.length > 0,
        hash: v.hash,
        leaveUrl: leave
      }),
      status,
      APPROVE_PAGE_HEADERS
    );
  };
  if (read) return shown(view);
  const body = await readCapped(request, 1024, 10_000);
  const fields = "error" in body ? new URLSearchParams() : new URLSearchParams(body.text);
  const action = String(fields.get("action") || "");
  if (action !== "approve" && action !== "reject") return shown(view, { error: "Approve or reject." }, 400);
  if (!view.open.length) return shown(view, {}, 409);
  const out = await stub.socialColleagueDecide(co, f.k, view.open, action, who, String(fields.get("h") || ""));
  const after = (await stub.socialColleaguePost(co, f.k, channels)) || view;
  if ("error" in out) return shown(after, { error: out.error }, out.changed ? 409 : 400);
  const what = action === "reject" ? "turned down" : out.status === "scheduled" ? "approved (scheduled)" : "approved";
  note(`${who} ${what} the post ${JSON.stringify(view.title.slice(0, 60))} for their ${view.open.map((ch) => NETWORK_LABEL[channelNetwork(ch) as SocialNetwork] || ch).join(", ")}`);
  // The company's activity (audit.ts): the colleague, by name
  await recordAudit(env.DB, { companyId: co.id, kind: "colleague", label: who, via: "link", signedIn: "link, no sign-in", action: `card.${action}`, detail: JSON.stringify({ card: f.k, title: view.title.slice(0, 120), channels: view.open }) });
  return shown(after, action === "reject" ? { state: "Rejected: it won't go out on your account." } : {});
}

/** The invite page opened from the email we sent (its code): links to
 *  approve the posts waiting for the colleague's accounts, when they have any. */
export async function waitingForColleague(env: Env, origin: string, inv: InviteRow): Promise<{ title: string; url: string }[]> {
  if (!inv.email || !env.BETTER_AUTH_SECRET) return [];
  const person = await personHash(env.BETTER_AUTH_SECRET, inv.company_id, inv.email);
  const rows = await personAccounts(env.DB, env.BETTER_AUTH_SECRET, inv.company_id, person);
  if (!rows.length) return [];
  const company = await env.DB.prepare(`SELECT id, slug, name FROM "company" WHERE id = ?`).bind(inv.company_id).first<{ id: string; slug: string | null; name: string }>();
  if (!company) return [];
  const stub = companyDo(env, inv.company_id) as unknown as TeamStub;
  const cards = await stub.socialColleagueCards({ id: company.id, slug: String(company.slug || ""), name: String(company.name) }, rows.map(accountChannel)).catch(() => []);
  return Promise.all(cards.map(async (c) => ({ title: c.title, url: await approvalUrl(env.BETTER_AUTH_SECRET, origin, inv.company_id, c.id, person) })));
}

// ---------- The tool ----------

const networkEnum = z.enum(SOCIAL_NETWORKS);

export function teamTools(ctx: ToolContext) {
  return {
    inviteSocial: tool({
      description:
        "An invite link (7 days) for a colleague to connect their own accounts, so you can draft posts for them; no TikTok. Their posts go out only after they or the founder approve (you approve only on the founder's word). With email we email it and their approval links. revoke withdraws an invite.",
      inputSchema: z.object({
        name: z.string().optional().describe("The colleague's name, as cards show it"),
        email: z.string().optional().describe("Their email: for the invite and their approval links"),
        networks: z.array(networkEnum).optional().describe("Networks to offer (default: all available but TikTok)"),
        revoke: z.string().optional().describe("An invite's id to withdraw (socialMedia accounts)")
      }),
      execute: async ({ name, email, networks, revoke }) => {
        if (!ctx.mcp) return { error: "Invite links are for connected agents (MCP) only." };
        if (revoke !== undefined) {
          const gone = await ctx.db
            .prepare(`UPDATE social_invite SET revoked_at = ? WHERE id = ? AND company_id = ? AND revoked_at IS NULL RETURNING name, email`)
            .bind(Date.now(), String(revoke).trim(), ctx.companyId)
            .first<{ name: string | null; email: string | null }>();
          if (!gone) return { error: "No open invite with this id (socialMedia accounts lists them)." };
          return { revoked: true, name: inviteLabel(gone), note: "The link works no more, also a sign-in started from it. Accounts already connected through it stay (connectSocial disconnect)." };
        }
        const label = cleanLabel(name);
        let to: string | null = null;
        if (email !== undefined && email.trim()) {
          to = singleAddress(email.trim());
          if (!to) return { error: "email: one email address." };
        }
        if (!label && !to) return { error: "Give the colleague's name (or email)." };
        const who = label || inviteLabel({ name: null, email: to });
        // One email is one colleague in a company (their links name them by it)
        if (to) {
          const known = (await companyAccounts(ctx.db, ctx.companyId)).filter((r) => r.owner_kind === "colleague" && String(r.owner_email || "").toLowerCase() === to!.toLowerCase());
          const invited = await ctx.db
            .prepare(`SELECT name, email FROM social_invite WHERE company_id = ? AND revoked_at IS NULL AND expires_at > ? AND lower(email) = lower(?)`)
            .bind(ctx.companyId, Date.now(), to)
            .all<{ name: string | null; email: string | null }>();
          const other = [...known.map((r) => cleanLabel(r.label) || "colleague"), ...(invited.results || []).map((i) => inviteLabel(i))].find((n) => n.toLowerCase() !== who.toLowerCase());
          if (other) return { error: `${to} is ${other}'s here already: one email is one colleague (use that name, or another email).` };
        }
        const askedFor = networks?.length ? INVITE_NETWORKS.filter((n) => networks.includes(n)) : [...INVITE_NETWORKS];
        // No page that asks for a password from ChatGPT or Claude (mcp-claude.ts networksFor)
        const allowed = networksFor(ctx.mcp, askedFor);
        if (askedFor.length && !allowed.length) return { error: ctx.mcp.chatgpt ? chatGptRefusal(ctx.mcp.origin, "inviteSocial") : claudeRefusal(ctx.mcp.origin) };
        const offered = allowed.filter((n) => connectOpen(ctx.env, n, ctx.companyId));
        if (!offered.length) return { error: networks?.length === 1 && networks[0] === "tiktok" ? "TikTok isn't offered to colleagues: TikTok wants the creator to choose each post's audience themselves." : "None of these networks is available yet." };
        if (!(await reserveDailyLimit(ctx.db, `social_invites:${ctx.mcp.grantId}`, INVITES_PER_DAY))) return { error: `This connection made ${INVITES_PER_DAY} invites today, the most a day (UTC). Try again tomorrow.` };
        const token = "opsi_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
        const id = await inviteId(token);
        const now = Date.now();
        // Within the open invites' limit, in the one statement that adds it
        const added = await ctx.db
          .prepare(
            `INSERT INTO social_invite (id, company_id, grant_id, name, email, networks, used_networks, created_at, expires_at)
             SELECT ?, ?, ?, ?, ?, ?, '[]', ?, ? WHERE (SELECT COUNT(*) FROM social_invite WHERE company_id = ? AND revoked_at IS NULL AND expires_at > ?) < ? RETURNING id`
          )
          .bind(id, ctx.companyId, ctx.mcp.grantId, label || null, to, JSON.stringify(offered), new Date(now).toISOString(), now + INVITE_TTL_MS, ctx.companyId, now, MAX_OPEN_INVITES)
          .first();
        if (!added) {
          await releaseDailyAmount(ctx.db, `social_invites:${ctx.mcp.grantId}`, 1, capDay());
          return { error: `${MAX_OPEN_INVITES} invites are open, the most at once: withdraw some (connectSocial invite revoke) or wait until they are used or expire.` };
        }
        // On a site registered with the networks (social.ts SOCIAL_SITES): the
        // invite's page sets its cookie there and its connect links stay there
        const url = `${socialLinkOrigin(ctx.mcp.origin)}${INVITE_PATH}${token}`;
        // The email proved first: the invite goes there from us, with its code
        let emailed = false;
        if (to && ctx.env && !ctx.mailDryRun) {
          const e = await emailInvite(ctx.env, ctx.db, ctx.companyId, ctx.companyName, to, who, url, ctx.mcp?.userId);
          if (e.hash) await ctx.db.prepare(`UPDATE social_invite SET verify_hash = ? WHERE id = ?`).bind(e.hash, id).run();
          emailed = e.sent;
        }
        return {
          url,
          invite: id,
          name: who,
          email: to,
          networks: offered,
          ...(ctx.mcp.claude && networks?.length && allowed.length < askedFor.length ? { leftOut: claudeRefusal(ctx.mcp.origin) } : {}),
          expiresAt: new Date(now + INVITE_TTL_MS).toISOString(),
          ...(to ? { emailed } : {}),
          note: `Give ${who} this link (the founder sends it). They connect their own accounts there; socialMedia accounts shows them as owner "${who}". ${
            to
              ? emailed
                ? `We emailed them the invite too: once they use that email's link, post cards for their accounts email them an approval link (until then the founder approves, or they open the invite email again).`
                : `The invite email didn't go out (the day's limit): only the founder approves their posts for now.`
              : `Without an email only the founder approves their posts.`
          }`
        };
      }
    })
  };
}
