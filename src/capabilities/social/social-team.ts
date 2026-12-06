// Team accounts for social posting (migration 0060): a company has several
// accounts per network (the company's page, the founder's own, each
// colleague's own), and a colleague connects their own through an invite.
//
// - inviteSocial {name, email?, networks?} (the founder's agent) gives an
//   invite link (/connect/invite/<token>, social-connect.ts): 7 days, each
//   network once, bound to the company and the connection that made it
//   (it must stay live and its user the owner). Only the token's SHA-256 is
//   stored. The colleague needs no account here: the page says first that
//   the company owner and their AI can draft posts for the account and that
//   posts go out only after the colleague or the company owner approve
//   them; then they sign in at the network themselves. Their browser is
//   bound to each sign-in by a cookie (its hash on the connect link, the
//   state and any Page choice), so a forwarded sign-in can't finish
//   elsewhere. The account is stored as the colleague's (owner_kind
//   colleague, their name and email; social.ts saveAccount).
// - A post card names accounts as "<network>:<account key>" (cards.ts); a
//   bare network is the founder's own account there. When a post card for a
//   colleague's account is made (proposeCard), the colleague gets an email
//   (when the invite had one) with a signed link to an approval page for
//   that card only (/connect/approve/<token>: 7 days; it decides only the
//   card's channels of accounts with their email: cards.ts
//   decidePostForAccounts). The founder can still decide the whole card
//   (decideCard, the approvals view), as before.
// - The email and the approval page have a link (/connect/leave/<token>,
//   signed, 90 days) where the colleague disconnects their own accounts.
// - Limits: invites per connection and day, open invites per company,
//   connect links per invite and day, approval emails per company and day
//   (and the platform's social_email cap); posts: social.ts reservePost.
import { tool } from "ai";
import { z } from "zod/v4";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { channelNetwork, isAccountChannel, postParts, postSchedule, type Card, type PostPublisher, type SiteRef } from "../../platform/cards";
import { decidePostForAccounts } from "../../platform/cards";
import { companyBrand } from "../../platform/brand";
import { b64url, fromB64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { sendPlatformEmail, singleAddress } from "../email/mail";
import type { Env } from "../../platform/types";
import type { ToolContext } from "../../mcp/tools/context";
import { readCapped } from "../../mcp/mcp-secret";
import { SECRET_PAGE_HEADERS, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { approveHTML, leaveHTML } from "./pages/social-team";
import {
  NETWORK_LABEL,
  SOCIAL_NETWORKS,
  accountChannel,
  accountLabel,
  cleanLabel,
  companyAccounts,
  disconnectAccount,
  isSocialNetwork,
  networkList,
  socialAvailable,
  type AccountRow,
  type SocialNetwork
} from "./social";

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
/** Approval emails to colleagues per company and UTC day */
export const APPROVAL_EMAILS_PER_DAY = 50;
/** The cookie that binds a colleague's browser to their sign-in (an hour) */
export const INVITE_COOKIE = "op_invite";

const INVITE_TOKEN = /^opsi_[A-Za-z0-9_-]{43}$/;
export const isInviteToken = (t: string) => INVITE_TOKEN.test(t);
export const inviteId = (token: string) => sha256Hex("social-invite:" + token);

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
}

/** How a colleague reads: the invite's name, else their email's name. */
export const inviteLabel = (i: Pick<InviteRow, "name" | "email">) => cleanLabel(i.name) || cleanLabel(String(i.email || "").split("@")[0]) || "colleague";

/** An invite that may still connect this network (offered, not connected
 *  through it yet), or why not. */
export async function openInvite(db: D1Database, id: string, network?: SocialNetwork): Promise<InviteRow | { error: string; status: number }> {
  const inv = await db.prepare(`SELECT * FROM social_invite WHERE id = ?`).bind(id).first<InviteRow>();
  if (!inv) return { error: "This isn't an invite link.", status: 404 };
  if (inv.revoked_at) return { error: "This invite was withdrawn.", status: 410 };
  if (Number(inv.expires_at) <= Date.now()) return { error: "This invite expired (they work 7 days). Ask for a new one.", status: 410 };
  if (network && !networkList(inv.networks).includes(network)) return { error: `This invite isn't for ${NETWORK_LABEL[network]}.`, status: 400 };
  if (network && networkList(inv.used_networks).includes(network)) return { error: `${NETWORK_LABEL[network]} was connected through this invite already: each network once.`, status: 410 };
  return inv;
}

/** Take this network of the invite (once); false: taken a moment ago. */
export async function claimInviteNetwork(db: D1Database, id: string, network: SocialNetwork): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE social_invite SET used_networks = json_insert(used_networks, '$[#]', ?) WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND NOT EXISTS (SELECT 1 FROM json_each(social_invite.used_networks) WHERE value = ?) RETURNING id`
    )
    .bind(network, id, Date.now(), network)
    .first();
  return !!r;
}
/** Give the network back (the account wasn't stored). */
export async function releaseInviteNetwork(db: D1Database, id: string, network: SocialNetwork): Promise<void> {
  const inv = await db.prepare(`SELECT used_networks FROM social_invite WHERE id = ?`).bind(id).first<{ used_networks: string }>();
  if (!inv) return;
  await db.prepare(`UPDATE social_invite SET used_networks = ? WHERE id = ?`).bind(JSON.stringify(networkList(inv.used_networks).filter((n) => n !== network)), id).run();
}

/** The colleague's browser, as a sign-in's user ("inv:<hash>"), from the invite cookie; null: none. */
export async function browserActor(request: Request): Promise<string | null> {
  const v = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${INVITE_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1];
  return v ? "inv:" + (await browserHash(v)) : null;
}
export const browserHash = (cookie: string) => sha256Hex("social-invite-browser:" + cookie);
/** The cookie's value in this request, or a new one (and its Set-Cookie). */
export function inviteCookie(request: Request): { value: string; setCookie?: string } {
  const v = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${INVITE_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1];
  if (v) return { value: v };
  const value = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return { value, setCookie: `${INVITE_COOKIE}=${value}; Path=/connect/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax` };
}

// ---------- Signed links: approving a post, leaving ----------

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}
type Purpose = "approve" | "leave";
/** A link's token: what it is for (purpose, in the signature), its fields, until when. */
export async function signLink(secret: string, purpose: Purpose, fields: Record<string, string>, ttlMs: number, now = Date.now()): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify({ ...fields, e: now + ttlMs })));
  return `${body}.${await hmac(secret, `social-${purpose}-link:${body}`)}`;
}
/** A token's fields, when it is ours, for this purpose, and not expired ("expired": it was ours). */
export async function readLink(secret: string, purpose: Purpose, token: string, now = Date.now()): Promise<Record<string, string> | "expired" | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig || token.length > 600) return null;
  if (!timingSafeEqual(await hmac(secret, `social-${purpose}-link:${body}`), sig)) return null;
  try {
    const f = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!f || typeof f !== "object" || typeof f.e !== "number") return null;
    return f.e <= now ? "expired" : (f as Record<string, string>);
  } catch {
    return null;
  }
}
/** Who a colleague is in a link: their email's hash (never the email itself) */
export const personHash = async (email: string) => (await sha256Hex("social-colleague:" + email.trim().toLowerCase())).slice(0, 32);

/** The colleague's accounts at the company: those with this person's email. */
export async function personAccounts(db: D1Database, companyId: string, person: string): Promise<AccountRow[]> {
  const out: AccountRow[] = [];
  for (const r of await companyAccounts(db, companyId)) if (r.owner_kind === "colleague" && r.owner_email && (await personHash(r.owner_email)) === person) out.push(r);
  return out;
}

export async function approvalUrl(secret: string, origin: string, companyId: string, cardId: string, person: string): Promise<string> {
  return `${origin}${APPROVE_PATH}${await signLink(secret, "approve", { c: companyId, k: cardId, p: person }, APPROVAL_LINK_TTL_MS)}`;
}
export async function leaveUrl(secret: string, origin: string, companyId: string, person: string): Promise<string> {
  return `${origin}${LEAVE_PATH}${await signLink(secret, "leave", { c: companyId, p: person }, LEAVE_LINK_TTL_MS)}`;
}

// ---------- The approval email (proposeCard) ----------

/** A post card just made that names colleagues' accounts: each colleague
 *  with an email gets one email with the post and their approval link
 *  (within the day's limits; never for an eval company). Who was emailed,
 *  and who wasn't (no email, or a limit). */
export async function emailColleagues(
  ctx: { env?: Env; db: D1Database; companyId: string; companyName: string; mailDryRun?: boolean },
  card: Card
): Promise<{ emailed: string[]; notEmailed: string[]; unknown: string[] }> {
  const out = { emailed: [] as string[], notEmailed: [] as string[], unknown: [] as string[] };
  const env = ctx.env;
  const channels: string[] = Array.isArray((card.payload as any)?.channels) ? (card.payload as any).channels.map(String).filter(isAccountChannel) : [];
  if (!channels.length || card.kind !== "post") return out;
  const all = await companyAccounts(ctx.db, ctx.companyId);
  // Ids no account has (a typo, or disconnected): the card keeps them as links
  out.unknown = channels.filter((ch) => !all.some((r) => accountChannel(r) === ch));
  const rows = all.filter((r) => r.owner_kind === "colleague" && channels.includes(accountChannel(r)));
  // One email per person, naming each of their accounts on the card
  const people = new Map<string, { email: string | null; name: string; rows: AccountRow[] }>();
  for (const r of rows) {
    const id = r.owner_email ? r.owner_email.toLowerCase() : `-${r.account_key}`;
    const p = people.get(id) || { email: r.owner_email ? singleAddress(r.owner_email) || null : null, name: cleanLabel(r.label) || "colleague", rows: [] };
    p.rows.push(r);
    people.set(id, p);
  }
  if (!people.size) return out;
  const brand = await companyBrand(ctx.db, ctx.companyId);
  const origin = `https://${brand.siteDomain}`;
  for (const p of people.values()) {
    if (!p.email || !env?.BETTER_AUTH_SECRET || !env.RESEND_API_KEY || ctx.mailDryRun) {
      out.notEmailed.push(p.name);
      continue;
    }
    if (!(await reserveDailyLimit(ctx.db, `social_approval_email:${ctx.companyId}`, APPROVAL_EMAILS_PER_DAY)) || !(await reserveDailyCap(ctx.db, "social_email"))) {
      out.notEmailed.push(p.name);
      continue;
    }
    const person = await personHash(p.email);
    const approve = await approvalUrl(env.BETTER_AUTH_SECRET, origin, ctx.companyId, card.id, person);
    const leave = await leaveUrl(env.BETTER_AUTH_SECRET, origin, ctx.companyId, person);
    const where = p.rows.map((r) => NETWORK_LABEL[r.network]).join(" and ");
    const p0 = card.payload as Record<string, unknown>;
    const when = postSchedule(p0);
    // The post's text is the model's: sent as it is (textIsData), our own lines in the brand's name
    const text = [
      `Hi ${p.name},`,
      "",
      `${ctx.companyName} drafted a post for your ${where}. It goes out only once you or the company owner approve it${when ? ` (at ${when.label})` : ""}.`,
      "",
      "---",
      String(p0.text || ""),
      ...(Array.isArray(p0.thread) ? (p0.thread as unknown[]).map((t, i) => `\n${i + 2}/ ${String(t)}`) : []),
      "---",
      "",
      `Approve or reject it: ${approve}`,
      `(works ${APPROVAL_LINK_TTL_MS / 86400_000} days)`,
      "",
      `Disconnect your account from ${ctx.companyName}: ${leave}`,
      "",
      brand.name
    ].join("\n");
    const sent = await sendPlatformEmail(
      env.RESEND_API_KEY,
      { to: p.email, subject: `${ctx.companyName}: a post for your ${where} to approve`.slice(0, 150), text, brand, textIsData: true },
      `social-approve-${card.id}-${person}`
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
  media: string[];
  when: string | null;
  /** Their channels on the card still to decide (not posted, not declined) */
  open: string[];
  /** Posted on their accounts: channel -> URL */
  posted: Record<string, string>;
  result: string | null;
}

/** A post card as it goes to these channels (a colleague's accounts), or
 *  null: no such post card, or none of these channels is on it. */
export function colleaguePost(sql: any, site: SiteRef, id: string, channels: string[]): ColleaguePost | null {
  const row = [...sql.exec("SELECT * FROM card WHERE id = ? AND kind = 'post'", String(id))][0] as any;
  if (!row) return null;
  let p: Record<string, any> = {};
  try {
    p = JSON.parse(row.payload || "{}");
  } catch {}
  const all: string[] = Array.isArray(p.channels) ? p.channels.map(String) : [];
  const declined = Object.keys(p._declined || {});
  const mine = all.filter((ch) => channels.includes(ch));
  if (!mine.length && !declined.some((ch) => channels.includes(ch))) return null;
  const first = mine[0] || channels[0];
  // As it reads on the network (a chain where replies are a thread)
  const n = channelNetwork(first) || "x";
  const parts = postParts(p, site, first, n === "x" || n === "bluesky" || n === "threads" || n === "mastodon" ? "chain" : "comment");
  const posted: Record<string, string> = Object.fromEntries(Object.entries((p._posted || {}) as Record<string, string>).filter(([ch]) => channels.includes(ch)));
  return {
    title: String(row.title),
    status: String(row.status),
    text: parts.text,
    thread: Array.isArray(p.thread) ? p.thread.map(String) : [],
    firstComment: p.firstComment ? String(p.firstComment) : null,
    media: [...(p.video ? [String(p.video)] : []), ...(Array.isArray(p.media) ? p.media.map(String) : [])],
    when: postSchedule(p)?.label || null,
    open: row.status === "pending" ? mine.filter((ch) => !posted[ch]) : [],
    posted,
    result: row.result ? String(row.result) : null
  };
}

/** A colleague's click (the worker checked their signed link): cards.ts
 *  decidePostForAccounts for their channels. */
export async function colleagueDecide(
  sql: any,
  slug: SiteRef,
  id: string,
  channels: string[],
  action: "approve" | "reject",
  who: string,
  post: { publisher: PostPublisher; site: () => SiteRef | Promise<SiteRef> }
): Promise<{ status: string; result: string | null } | { error: string }> {
  const out = await decidePostForAccounts(sql, slug, String(id), channels, action, who, post);
  if ("error" in out) return { error: out.error };
  return { status: out.card.status, result: out.card.result };
}

/** What the worker calls on the company's DO (company-do.ts) */
export interface TeamStub {
  socialColleaguePost(company: { id: string; slug: string; name: string }, id: string, channels: string[]): Promise<ColleaguePost | null>;
  socialColleagueDecide(company: { id: string; slug: string; name: string }, id: string, channels: string[], action: "approve" | "reject", who: string): Promise<{ status: string; result: string | null } | { error: string }>;
  mcpAccountNote(what: string): Promise<void>;
}

// ---------- The pages: /connect/approve/<token>, /connect/leave/<token> ----------

const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);
const TOKEN_PATH = /^\/connect\/(approve|leave)\/([A-Za-z0-9_-]{20,500}\.[A-Za-z0-9_-]{40,50})$/;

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
  const purpose = m[1] as Purpose;
  const f = await readLink(env.BETTER_AUTH_SECRET, purpose, m[2]);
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
  const rows = await personAccounts(env.DB, co.id, f.p);
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(co.id)) as unknown as TeamStub;
  const who = cleanLabel(rows[0]?.label) || "A colleague";
  const leave = await leaveUrl(env.BETTER_AUTH_SECRET, url.origin, co.id, f.p);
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
  const shown = (v: ColleaguePost, o: { error?: string; state?: string } = {}, status = 200) => {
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
    return html(
      approveHTML({
        companyName: co.name,
        accounts: onCard.map((ch) => labels[ch] || ch).join(", ") || rows.map((r) => accountLabel(r, false)).join(", "),
        title: v.title,
        text: v.text,
        thread: v.thread,
        firstComment: v.firstComment,
        media: v.media,
        when: v.when,
        state: line || undefined,
        error: o.error,
        open: v.open.length > 0,
        leaveUrl: leave
      }),
      status
    );
  };
  if (read) return shown(view);
  const body = await readCapped(request, 1024, 10_000);
  const action = "error" in body ? "" : String(new URLSearchParams(body.text).get("action") || "");
  if (action !== "approve" && action !== "reject") return shown(view, { error: "Approve or reject." }, 400);
  if (!view.open.length) return shown(view, {}, 409);
  const out = await stub.socialColleagueDecide(co, f.k, view.open, action, who);
  const after = (await stub.socialColleaguePost(co, f.k, channels)) || view;
  if ("error" in out) return shown(after, { error: out.error }, 400);
  const what = action === "reject" ? "turned down" : out.status === "scheduled" ? "approved (scheduled)" : "approved";
  note(`${who} ${what} the post ${JSON.stringify(view.title.slice(0, 60))} for their ${view.open.map((ch) => NETWORK_LABEL[channelNetwork(ch) as SocialNetwork] || ch).join(", ")}`);
  return shown(after, action === "reject" ? { state: "Rejected: it won't go out on your account." } : {});
}

// ---------- The tool ----------

const networkEnum = z.enum(SOCIAL_NETWORKS);

export function teamTools(ctx: ToolContext) {
  return {
    inviteSocial: tool({
      description:
        "Get an invite link for a colleague to connect their own social accounts (e.g. their personal LinkedIn or X) to this company, so you can draft posts for them. They open it in a browser (no account here needed) and sign in at the network themselves; the page first tells them that the company owner and their AI can draft posts for the account, and that a post goes out only after they or the founder approve it. With email, every post card for their account emails them a link to approve or reject it; the founder can always decide it too (decideCard). Works 7 days, each network once. listSocialAccounts then shows their accounts (owner: their name, account: the id a post card's channels take) and the open invites. A colleague can disconnect their own accounts from the link in each email.",
      inputSchema: z.object({
        name: z.string().optional().describe("The colleague's name, as cards show it (e.g. Anna)"),
        email: z.string().optional().describe("Their email: approval links for posts on their accounts go there"),
        networks: z.array(networkEnum).optional().describe("The networks to offer (default: every network that is available)")
      }),
      execute: async ({ name, email, networks }) => {
        if (!ctx.mcp) return { error: "Invite links are for connected agents (MCP) only." };
        const label = cleanLabel(name);
        let to: string | null = null;
        if (email !== undefined && email.trim()) {
          to = singleAddress(email.trim());
          if (!to) return { error: "email: one email address." };
        }
        if (!label && !to) return { error: "Give the colleague's name (or email)." };
        const offered = (networks?.length ? SOCIAL_NETWORKS.filter((n) => networks.includes(n)) : [...SOCIAL_NETWORKS]).filter((n) => socialAvailable(ctx.env, n));
        if (!offered.length) return { error: "None of these networks is available yet." };
        const open = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM social_invite WHERE company_id = ? AND revoked_at IS NULL AND expires_at > ?`).bind(ctx.companyId, Date.now()).first<{ n: number }>();
        if (Number(open?.n) >= MAX_OPEN_INVITES) return { error: `${MAX_OPEN_INVITES} invites are open, the most at once: wait until some are used or expire.` };
        if (!(await reserveDailyLimit(ctx.db, `social_invites:${ctx.mcp.grantId}`, INVITES_PER_DAY))) return { error: `This connection made ${INVITES_PER_DAY} invites today, the most a day (UTC). Try again tomorrow.` };
        const token = "opsi_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
        const now = Date.now();
        await ctx.db
          .prepare(`INSERT INTO social_invite (id, company_id, grant_id, name, email, networks, used_networks, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)`)
          .bind(await inviteId(token), ctx.companyId, ctx.mcp.grantId, label || null, to, JSON.stringify(offered), new Date(now).toISOString(), now + INVITE_TTL_MS)
          .run();
        const who = label || inviteLabel({ name: null, email: to });
        return {
          url: `${ctx.mcp.origin}${INVITE_PATH}${token}`,
          name: who,
          email: to,
          networks: offered,
          expiresAt: new Date(now + INVITE_TTL_MS).toISOString(),
          note: `Give ${who} this link (the founder sends it). They connect their own accounts there; listSocialAccounts shows them as owner "${who}". ${
            to ? `Post cards for their accounts email them an approval link.` : `Without an email only the founder approves their posts.`
          }`
        };
      }
    })
  };
}
