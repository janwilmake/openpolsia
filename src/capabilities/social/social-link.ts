// The social link (migration 0149): one page per founder where someone who
// sets up their social accounts (a freelancer, a colleague) connects them,
// for one or many of the founder's businesses at once, with no account here.
//
// - connectSocial link (the founder's AI): the URL, /connect/social-link/<token>
//   on a site registered with the networks (social.ts socialLinkOrigin).
//   Default 7 days, at most 30; the businesses (default: every one the
//   founder owns with a network not connected yet) and the networks
//   (default: DEFAULT_LINK_NETWORKS). Only the token's SHA-256 is stored.
//   revoke stops a link, list shows the open ones. No web page for the
//   founder: they confirm in their chat.
// - The page: a row per business, a column per network. A cell is the
//   company's connected account, Connect, or "coming" (the network's app
//   isn't open to everyone yet: business-fit.ts connectableByAnyone, the
//   statuses /works-with shows, and social.ts socialAvailable). Connect
//   posts (same origin only) and makes a one-time connect link for that
//   business and network, bound to this browser by a cookie (social-team.ts
//   inviteCookie), then on to it: the network's own sign-in, as
//   connectSocial's links (social-connect.ts). The account is stored as the
//   company's own (owner founder), only where the company has none there
//   yet (the same account again only renews it): the contributor never
//   replaces, disconnects, posts or reads anything. TikTok's sign-in is only
//   on firmkit.cc (social.ts TIKTOK_SITE): elsewhere its cell links to the
//   same page there.
// - Per business: the brand info to paste (name, bio, website, logo) and its
//   sign-up email address (signup-codes.ts: social@ its own domain, else
//   <slug>+social@); the frame on top shows the sign-up codes the networks
//   email there for this link's networks not connected yet (subject and code
//   only, 30 minutes; never a login, second factor or reset; a code goes to
//   one link only, the newest that asks for it).
// - It works while the connection that made it is live and the founder is
//   still an owner or admin of the business. Limits: links per founder and
//   day, open links per founder, views and connects per link and day, the
//   codes frame's refreshes per link and per browser's network.
// - Each connect is in the company's activity ("social link", by the
//   contributor) and its chat; the founder gets one email once every cell
//   that can be connected is, and a daily digest of what was connected
//   while the link is open (the daily cron).
import { tool } from "ai";
import { z } from "zod/v4";
import { reserveDailyLimit, releaseDailyAmount, capDay } from "../../platform/caps";
import { b64url, sha256Hex } from "../../platform/encode";
import { brandOf, type Brand } from "../../platform/brand";
import { companyWithRole, withMembers } from "../../platform/members";
import { connectableByAnyone } from "../../platform/business-fit";
import { liveGrant } from "../../mcp/grants";
import { chatGptNetworks, chatGptRefusal } from "../../mcp/mcp-chatgpt";
import { readCapped } from "../../mcp/mcp-secret";
import { SECRET_PAGE_HEADERS, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { activeOwnDomains, appAddress, websiteAddress } from "../hosting/app-address";
import { sendPlatformEmail } from "../email/mail";
import type { Env } from "../../platform/types";
import type { ToolContext } from "../../mcp/tools/context";
import { codesHTML, socialLinkHTML, type GridBusiness, type GridCell } from "./pages/social-link";
import { signupAddress, signupCodes } from "./signup-codes";
import { browserHash, inviteCookie } from "./social-team";
import {
  NETWORK_LABEL,
  SOCIAL_NETWORKS,
  accountProfile,
  cleanLabel,
  companyAccounts,
  createConnectLink,
  isSocialNetwork,
  networkList,
  socialAvailable,
  socialLinkOrigin,
  type AccountRow,
  type SocialNetwork
} from "./social";

export const SOCIAL_LINK_PATH = "/connect/social-link/";
export const SOCIAL_LINK_DAYS = 7;
export const SOCIAL_LINK_MAX_DAYS = 30;
/** Links per founder and UTC day; open at once per founder */
export const SOCIAL_LINKS_PER_DAY = 10;
export const MAX_OPEN_SOCIAL_LINKS = 5;
/** Businesses on one link */
export const MAX_LINK_COMPANIES = 20;
/** Per link and UTC day: page views, codes frame refreshes (every 15 s), Connect clicks */
export const LINK_VIEWS_PER_DAY = 1000;
export const LINK_CODE_VIEWS_PER_DAY = 40_000;
/** ... and per browser's network (an IP's hash): one tab all day and night */
export const LINK_CODE_VIEWS_PER_IP_DAY = 6000;
export const LINK_CONNECTS_PER_DAY = 100;
/** Who a connect is by, in the company's activity */
export const SOCIAL_LINK_ACTOR = "social link (contributor)";
/** The networks a link asks for when the founder names none: a business's
 *  own pages (not the founder's personal LinkedIn; no bots or webhooks) */
export const DEFAULT_LINK_NETWORKS: readonly SocialNetwork[] = ["instagram", "facebook", "tiktok", "x", "linkedin_page", "youtube", "pinterest", "threads", "bluesky", "gbp"];

const TOKEN = /^opsl_[A-Za-z0-9_-]{43}$/;
export const isSocialLinkToken = (t: string) => TOKEN.test(t);
export const socialLinkId = (token: string) => sha256Hex("social-link:" + token);

export interface SocialLinkRow {
  id: string;
  user_id: string;
  grant_id: string;
  companies: string;
  networks: string;
  created_at: string;
  expires_at: number;
  revoked_at: number | null;
  done_at: number | null;
  digest_at: number | null;
  log: string;
}
type Refusal = { error: string; status: number };

const idList = (v: unknown): string[] => {
  try {
    const l = JSON.parse(String(v || "[]"));
    return Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** A link that may still be used (not stopped, not expired, its connection
 *  live), for this business and network when given (on the link, the
 *  founder still an owner or admin of it), or why not. */
export async function openSocialLink(db: D1Database, id: string, companyId?: string, network?: SocialNetwork): Promise<SocialLinkRow | Refusal> {
  const row = await db.prepare(`SELECT * FROM social_link WHERE id = ?`).bind(id).first<SocialLinkRow>().catch(() => null);
  if (!row) return { error: "This isn't a social link.", status: 404 };
  if (row.revoked_at) return { error: "The owner stopped this link.", status: 410 };
  if (Number(row.expires_at) <= Date.now()) return { error: "This link expired. Ask the owner for a new one.", status: 410 };
  const grant = await liveGrant(db, row.grant_id);
  if (!grant || grant.user_id !== row.user_id) return { error: "The owner stopped this link.", status: 410 };
  if (companyId !== undefined && (!idList(row.companies).includes(companyId) || !(await companyWithRole(db, companyId, row.user_id, "admin", "c.id")))) {
    return { error: "This business isn't on the link.", status: 403 };
  }
  if (network !== undefined && !networkList(row.networks).includes(network)) return { error: `${NETWORK_LABEL[network]} isn't asked for on this link.`, status: 400 };
  return row;
}

// ---------- The grid ----------

interface CompanyRow {
  id: string;
  slug: string | null;
  name: string;
  description?: string | null;
  context_line?: string | null;
  brand?: string | null;
}

/** The company's own account on a network that works (the founder's
 *  first: what a post's bare network uses), or null. */
export const ownAccount = (rows: AccountRow[], network: SocialNetwork) => rows.find((r) => r.network === network && r.owner_kind === "founder" && r.last_error !== "reconnect") || null;
/** How a connected account reads on the page: its handle, else its name (the network's words) */
export function whoOf(row: AccountRow): string {
  const { handle } = accountProfile(row);
  if (handle) return handle.startsWith("@") ? handle : `@${handle}`;
  return cleanName(row.name) || "connected";
}
const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 60) : "");

/** Whether a contributor can connect this network now (its app's keys set, and open to everyone) */
export const linkConnectable = (env: Partial<Env> | undefined, network: SocialNetwork) => socialAvailable(env, network) && connectableByAnyone(network);

/** The businesses on the link the founder still runs, each with its brand
 *  info and a cell per network. origin: the page's site; self: its path
 *  (TikTok's cell on another site links to it there). */
export async function linkGrid(env: Env, link: SocialLinkRow, origin: string, self: string): Promise<GridBusiness[]> {
  const out: GridBusiness[] = [];
  const networks = networkList(link.networks);
  for (const id of idList(link.companies).slice(0, MAX_LINK_COMPANIES)) {
    const c = await companyWithRole<CompanyRow & Record<string, unknown>>(env.DB, id, link.user_id, "admin", "c.*").catch(() => null);
    if (!c || !c.slug) continue;
    const slug = String(c.slug);
    const brand = brandOf(c.brand);
    const own = await activeOwnDomains(env.DB, id);
    const hasBrandApp = await env.DB.prepare(`SELECT 1 AS x FROM company_app WHERE company_id = ? AND name = 'brand'`).bind(id).first().catch(() => null);
    const rows = await companyAccounts(env.DB, id);
    const cells: GridCell[] = networks.map((n) => {
      const label = NETWORK_LABEL[n];
      const acct = ownAccount(rows, n);
      if (acct) return { network: n, label, state: "connected", who: whoOf(acct) };
      if (!linkConnectable(env, n)) return { network: n, label, state: "coming" };
      const there = socialLinkOrigin(origin, n);
      if (there !== origin) return { network: n, label, state: "elsewhere", href: `${there}${self}#${slug}` };
      return { network: n, label, state: "connect" };
    });
    out.push({
      id,
      slug,
      name: String(c.name),
      // A profile's bio (Instagram's: 150 characters at most)
      bio: String(c.context_line || c.description || "").replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim().slice(0, 150),
      website: websiteAddress(slug, own, brand.appsDomain),
      signup: await signupAddress(env.DB, { id, slug }, brand),
      logo: hasBrandApp ? `${appAddress("brand", slug, "production", null, own, brand.appsDomain)}/icon.png` : null,
      cells
    });
  }
  return out;
}

/** Every cell that can be connected is (at least one could be). */
export const gridDone = (grid: GridBusiness[]) => {
  const cells = grid.flatMap((b) => b.cells).filter((c) => c.state !== "coming");
  return cells.length > 0 && cells.every((c) => c.state === "connected");
};

// ---------- The page ----------

const html = (body: string, status = 200, headers: Record<string, string> = SECRET_PAGE_HEADERS) => new Response(body, { status, headers });
const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);
/** The grid: its copy buttons' script (a nonce), the codes frame, the logos from the businesses' own sites */
const gridHeaders = (nonce: string) => ({
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; frame-src 'self'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
});
/** The codes frame: only in the grid's page (same site) */
const CODES_HEADERS = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'",
  "X-Frame-Options": "SAMEORIGIN"
};
const PATH = /^\/connect\/social-link\/([A-Za-z0-9_-]{1,80})(\/codes)?$/;

/** /connect/social-link/<token>[/codes] (social-connect.ts routes here). */
export async function socialLinkPage(request: Request, env: Env, url: URL, origin: string | null): Promise<Response> {
  const method = request.method;
  const drop = () => request.body?.cancel().catch(() => {});
  const read = method === "GET" || method === "HEAD";
  const m = url.pathname.match(PATH);
  if (!read && (method !== "POST" || m?.[2])) {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: m?.[2] ? "GET" : "GET, POST" } });
  }
  const site = request.headers.get("sec-fetch-site");
  if (!read && site && site !== "same-origin") {
    drop();
    return state("Not allowed", "This link only takes its own page's form.", 403);
  }
  if (!m || !isSocialLinkToken(m[1])) {
    drop();
    return state("Unknown link", "This isn't a social link.", 404);
  }
  const id = await socialLinkId(m[1]);
  const link = await openSocialLink(env.DB, id);
  if ("error" in link) {
    drop();
    return state(link.status === 404 ? "Unknown link" : "Link closed", link.error, link.status);
  }
  if (!origin) {
    drop();
    return state("Not allowed", "Open this link on the address you were given.", 400);
  }
  const self = `${SOCIAL_LINK_PATH}${m[1]}`;

  // The codes frame (refreshes itself): only the subject and the code
  if (m[2]) {
    const ip = await sha256Hex("social-link-ip:" + (request.headers.get("cf-connecting-ip") || "unknown"));
    if (!(await reserveDailyLimit(env.DB, `social_link_codes:${id}:${ip.slice(0, 16)}`, LINK_CODE_VIEWS_PER_IP_DAY)) || !(await reserveDailyLimit(env.DB, `social_link_codes:${id}`, LINK_CODE_VIEWS_PER_DAY))) {
      return html(codesHTML({ codes: [] }), 429, CODES_HEADERS);
    }
    const names = new Map<string, string>();
    for (const c of idList(link.companies).slice(0, MAX_LINK_COMPANIES)) {
      const row = await companyWithRole<{ name: string }>(env.DB, c, link.user_id, "admin", "c.name").catch(() => null);
      if (row) names.set(c, String(row.name));
    }
    const codes = await signupCodes(env, id, [...names.keys()]);
    const now = Date.now();
    return html(codesHTML({ codes: codes.map((x) => ({ business: names.get(x.companyId) || "", label: x.label, subject: x.subject, code: x.code, minutesAgo: Math.floor((now - x.at) / 60_000) })) }), 200, CODES_HEADERS);
  }

  const view = async (status: number, error?: string) => {
    drop();
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const businesses = await linkGrid(env, link, origin, self);
    if (!businesses.length) return state("Nothing here", "None of the businesses on this link can be connected now.", 410);
    const networks = networkList(link.networks).map((n) => ({ id: n, label: NETWORK_LABEL[n] }));
    const daysLeft = Math.max(1, Math.ceil((Number(link.expires_at) - Date.now()) / 86400_000));
    return html(socialLinkHTML({ businesses, networks, daysLeft, codesSrc: `${self}/codes`, nonce, error }), status, gridHeaders(nonce));
  };
  if (read) {
    if (!(await reserveDailyLimit(env.DB, `social_link_views:${id}`, LINK_VIEWS_PER_DAY))) return state("Too many visits", "This link was opened too often today. Try again tomorrow.", 429);
    return view(200);
  }

  // Connect: a one-time connect link for this business and network, bound to this browser
  const body = await readCapped(request, 512, 10_000);
  const fields = "error" in body ? new URLSearchParams() : new URLSearchParams(body.text);
  const companyId = String(fields.get("company") || "");
  const network = String(fields.get("network") || "");
  if (!isSocialNetwork(network)) return view(400, "Pick a network in the list.");
  const open = await openSocialLink(env.DB, id, companyId, network);
  if ("error" in open) return view(open.status, open.error);
  if (!linkConnectable(env, network)) return view(400, `${NETWORK_LABEL[network]} is coming: it can't be connected yet.`);
  if (socialLinkOrigin(origin, network) !== origin) return view(400, `${NETWORK_LABEL[network]} connects on ${new URL(socialLinkOrigin(origin, network)).host}: use its link in the list.`);
  if (ownAccount(await companyAccounts(env.DB, companyId), network)) return view(409, `${NETWORK_LABEL[network]} is connected already.`);
  if (!(await reserveDailyLimit(env.DB, `social_link_connects:${id}`, LINK_CONNECTS_PER_DAY))) return view(429, "Too many tries today with this link. Try again tomorrow.");
  const cookie = inviteCookie(request);
  const made = await createConnectLink(env.DB, origin, { grantId: link.grant_id, companyId, network, socialLinkId: id, browserHash: await browserHash(cookie.value) });
  const res = new Response(null, { status: 303, headers: { Location: made.path, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  if (cookie.setCookie) res.headers.append("Set-Cookie", cookie.setCookie);
  return res;
}

// ---------- After a connect: the log, the founder's emails ----------

interface LogEntry {
  c: string;
  n: string;
  w: string;
  at: number;
}
const logOf = (v: unknown): LogEntry[] => {
  try {
    const l = JSON.parse(String(v || "[]"));
    return Array.isArray(l) ? l.filter((x) => x && typeof x.c === "string" && typeof x.n === "string") : [];
  } catch {
    return [];
  }
};

/** The founder's email, and the brand to write in (their first business's) */
async function founderMail(env: Env, link: SocialLinkRow): Promise<{ to: string; brand: Brand } | null> {
  const user = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(link.user_id).first<{ email: string | null }>();
  if (!user?.email || !env.RESEND_API_KEY) return null;
  const first = idList(link.companies)[0];
  const row = first ? await env.DB.prepare(`SELECT brand FROM "company" WHERE id = ?`).bind(first).first<{ brand: string | null }>().catch(() => null) : null;
  return { to: user.email, brand: brandOf(row?.brand) };
}

/** Names of the businesses on a link, by id */
async function companyNames(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { results } = await db
    .prepare(`SELECT id, name FROM "company" WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .bind(...ids)
    .all<{ id: string; name: string }>()
    .catch(() => ({ results: [] as { id: string; name: string }[] }));
  for (const r of results || []) out.set(r.id, String(r.name));
  return out;
}

const lines = (entries: LogEntry[], names: Map<string, string>) =>
  entries.map((x) => `- ${names.get(x.c) || "a business"}: ${isSocialNetwork(x.n) ? NETWORK_LABEL[x.n] : x.n}${x.w ? ` (${x.w})` : ""}`);

/** A contributor connected an account (social-connect.ts storeAccount):
 *  it goes in the link's log; when every cell that can be connected is,
 *  the founder gets one email. */
export async function socialLinkConnected(env: Env, id: string, companyId: string, network: SocialNetwork, who: string): Promise<void> {
  const entry: LogEntry = { c: companyId, n: network, w: cleanName(who).slice(0, 60), at: Date.now() };
  await env.DB.prepare(`UPDATE social_link SET log = json_insert(log, '$[#]', json(?)) WHERE id = ? AND json_array_length(log) < 500`).bind(JSON.stringify(entry), id).run();
  const link = await env.DB.prepare(`SELECT * FROM social_link WHERE id = ?`).bind(id).first<SocialLinkRow>();
  if (!link || link.done_at) return;
  const grid = await linkGrid(env, link, socialLinkOrigin(env.BETTER_AUTH_URL || "https://openpolsia.com"), "");
  if (!gridDone(grid)) return;
  const mail = await founderMail(env, link);
  if (!mail) return;
  // Once, however many connects finish at the same moment
  const claimed = await env.DB.prepare(`UPDATE social_link SET done_at = ? WHERE id = ? AND done_at IS NULL RETURNING id`).bind(Date.now(), id).first();
  if (!claimed) return;
  const text = [
    "Every social account on your social link is connected:",
    "",
    ...grid.flatMap((b) => b.cells.filter((c) => c.state === "connected").map((c) => `- ${b.name}: ${c.label}${c.who ? ` (${c.who})` : ""}`)),
    "",
    "Posts go out from them only once you approve them. Ask your AI to stop the link if no more are coming; it ends by itself otherwise.",
    "",
    mail.brand.name
  ].join("\n");
  await sendPlatformEmail(env.RESEND_API_KEY, { to: mail.to, subject: "Your social accounts are connected", text, brand: mail.brand, textIsData: true }, `social-link-done-${id}`).catch(() => false);
}

/** The daily cron: per open link (or one that ended in the last day), what
 *  was connected since its last digest (or the "all connected" email), in
 *  one email to the founder. */
export async function socialLinkDigests(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT * FROM social_link WHERE expires_at > ? AND (digest_at IS NULL OR digest_at < ?) AND json_array_length(log) > 0 LIMIT 200`)
    .bind(now - 86400_000, now - 20 * 3600_000)
    .all<SocialLinkRow>()
    .catch(() => ({ results: [] as SocialLinkRow[] }));
  let sent = 0;
  for (const link of results || []) {
    const since = Math.max(Number(link.digest_at) || 0, Number(link.done_at) || 0);
    const fresh = logOf(link.log).filter((x) => Number(x.at) > since);
    if (!fresh.length) continue;
    const claimed = await env.DB.prepare(`UPDATE social_link SET digest_at = ? WHERE id = ? AND (digest_at IS NULL OR digest_at < ?) RETURNING id`).bind(now, link.id, now - 20 * 3600_000).first();
    if (!claimed) continue;
    const mail = await founderMail(env, link);
    if (!mail) continue;
    const names = await companyNames(env.DB, idList(link.companies));
    const open = !link.revoked_at && Number(link.expires_at) > now;
    const text = [
      `Connected through your social link since ${since ? "the last email" : "you made it"}:`,
      "",
      ...lines(fresh, names),
      "",
      open ? `The link works until ${new Date(Number(link.expires_at)).toISOString().slice(0, 10)}. Ask your AI to stop it when you're done.` : "The link has ended.",
      "",
      mail.brand.name
    ].join("\n");
    if (await sendPlatformEmail(env.RESEND_API_KEY, { to: mail.to, subject: `Social link: ${fresh.length} account${fresh.length === 1 ? "" : "s"} connected`, text, brand: mail.brand, textIsData: true }, `social-link-digest-${link.id}-${capDay(now)}`).catch(() => false)) sent++;
  }
  return sent;
}

/** The daily cron: links a day after they ended. */
export async function pruneSocialLinkRows(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM social_link WHERE expires_at < ?`).bind(now - 2 * 86400_000).run();
}

// ---------- The tool ----------

const networkEnum = z.enum(SOCIAL_NETWORKS);

/** The founder's open links, newest first */
async function openLinks(db: D1Database, userId: string): Promise<SocialLinkRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM social_link WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 20`)
    .bind(userId, Date.now())
    .all<SocialLinkRow>()
    .catch(() => ({ results: [] as SocialLinkRow[] }));
  return results || [];
}

/** The founder's companies a link may name: those they own (or, named, run as an admin) */
async function ownedCompanies(db: D1Database, userId: string): Promise<{ id: string; slug: string; name: string }[]> {
  const { results } = await db.prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ? AND slug IS NOT NULL ORDER BY created_at`).bind(userId).all<{ id: string; slug: string; name: string }>();
  return results || [];
}
async function namedCompany(db: D1Database, userId: string, ref: string): Promise<{ id: string; slug: string; name: string } | null> {
  const s = ref.trim();
  if (!s || s.length > 200) return null;
  const c = await withMembers(
    () => db.prepare(`SELECT c.id, c.slug, c.name FROM "company" c WHERE (c.id = ?2 OR c.slug = lower(?2)) AND (c.user_id = ?1 OR c.id IN (SELECT m.company_id FROM company_member m WHERE m.user_id = ?1)) LIMIT 1`).bind(userId, s).first<{ id: string; slug: string; name: string }>(),
    () => db.prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ?1 AND (id = ?2 OR slug = lower(?2)) LIMIT 1`).bind(userId, s).first<{ id: string; slug: string; name: string }>()
  );
  return c && c.slug && (await companyWithRole(db, c.id, userId, "admin", "c.id")) ? c : null;
}

export function socialLinkTools(ctx: ToolContext) {
  return {
    socialLink: tool({
      description:
        `One link (default ${SOCIAL_LINK_DAYS} days, at most ${SOCIAL_LINK_MAX_DAYS}) for whoever sets up the founder's social accounts, e.g. a freelancer: one page, a row per business and a column per network, each business's name, bio, website, logo and sign-up email to copy, and the codes the networks email there. They sign up and connect at the networks themselves, with no account here; they can't post, disconnect or read other mail. Default: every business the founder owns with a network not connected yet. With revoke: stop a link; with list: the open ones. The founder gets an email once all are connected.`,
      inputSchema: z.object({
        companies: z.array(z.string()).optional().describe("Businesses on the link (slug or id); default: every one the founder owns with a network not connected"),
        networks: z.array(networkEnum).optional().describe(`Networks to ask for (default: ${DEFAULT_LINK_NETWORKS.join(", ")})`),
        days: z.number().int().min(1).max(SOCIAL_LINK_MAX_DAYS).optional().describe(`How long it works (default ${SOCIAL_LINK_DAYS})`),
        revoke: z.string().optional().describe("A link's id to stop (list shows them)"),
        list: z.boolean().optional().describe("true: the founder's open links")
      }),
      execute: async ({ companies, networks, days, revoke, list }) => {
        const env = ctx.env;
        const userId = ctx.mcp?.userId;
        if (!ctx.mcp || !userId || !env) return { error: "Social links are for connected agents (MCP) only." };
        const db = ctx.db;
        if (revoke !== undefined) {
          const gone = await db.prepare(`UPDATE social_link SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL RETURNING id`).bind(Date.now(), String(revoke).trim(), userId).first();
          if (!gone) return { error: "No open social link with this id (list shows them)." };
          return { revoked: true, link: String(revoke).trim(), note: "The page and any sign-in started from it work no more. Accounts already connected stay (connectSocial disconnect)." };
        }
        if (list) {
          const links = await openLinks(db, userId);
          const names = await companyNames(db, [...new Set(links.flatMap((l) => idList(l.companies)))]);
          return {
            links: links.map((l) => ({
              link: l.id,
              businesses: idList(l.companies).map((c) => names.get(c) || c),
              networks: networkList(l.networks),
              connected: logOf(l.log).length,
              allConnected: !!l.done_at,
              expiresAt: new Date(Number(l.expires_at)).toISOString()
            }))
          };
        }
        const asked = networks?.length ? SOCIAL_NETWORKS.filter((n) => networks.includes(n)) : [...DEFAULT_LINK_NETWORKS];
        // No page that asks for a password or a token from ChatGPT (mcp-chatgpt.ts)
        const wanted = ctx.mcp.chatgpt ? chatGptNetworks(asked) : asked;
        if (asked.length && !wanted.length) return { error: chatGptRefusal(ctx.mcp.origin, "socialLink") };
        if (!wanted.length) return { error: "networks: one or more networks." };
        let chosen: { id: string; slug: string; name: string }[] = [];
        if (companies?.length) {
          for (const ref of companies.slice(0, MAX_LINK_COMPANIES + 1)) {
            const c = await namedCompany(db, userId, String(ref));
            if (!c) return { error: `No business of the founder's (as owner or admin) is ${JSON.stringify(String(ref).slice(0, 80))}. listCompanies shows their slugs.` };
            if (!chosen.some((x) => x.id === c.id)) chosen.push(c);
          }
        } else {
          for (const c of await ownedCompanies(db, userId)) {
            const rows = await companyAccounts(db, c.id);
            if (wanted.some((n) => !ownAccount(rows, n))) chosen.push(c);
          }
          if (!chosen.length) return { error: "Every business the founder owns has these networks connected already. Name companies or networks to ask for others." };
        }
        if (chosen.length > MAX_LINK_COMPANIES) return { error: `At most ${MAX_LINK_COMPANIES} businesses on one link: name them (companies), or make two links.` };
        const limitKey = `social_links:${userId}`;
        if (!(await reserveDailyLimit(db, limitKey, SOCIAL_LINKS_PER_DAY))) return { error: `The founder made ${SOCIAL_LINKS_PER_DAY} social links today, the most a day (UTC). Try again tomorrow.` };
        const token = "opsl_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
        const id = await socialLinkId(token);
        const now = Date.now();
        const expires = now + (days ?? SOCIAL_LINK_DAYS) * 86400_000;
        // One business: this founder's open link for it alone is replaced (the
        // panel's button makes one each time it is shown: social-app.ts)
        const replaced = chosen.length === 1
          ? ((
              await db
                .prepare(`UPDATE social_link SET revoked_at = ? WHERE user_id = ? AND companies = ? AND revoked_at IS NULL AND expires_at > ? RETURNING id`)
                .bind(now, userId, JSON.stringify([chosen[0].id]), now)
                .all<{ id: string }>()
                .catch(() => ({ results: [] as { id: string }[] }))
            ).results ?? [])
          : [];
        // Within the open links' limit, in the one statement that adds it
        const added = await db
          .prepare(
            `INSERT INTO social_link (id, user_id, grant_id, companies, networks, created_at, expires_at)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM social_link WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ? RETURNING id`
          )
          .bind(id, userId, ctx.mcp.grantId, JSON.stringify(chosen.map((c) => c.id)), JSON.stringify(wanted), new Date(now).toISOString(), expires, userId, now, MAX_OPEN_SOCIAL_LINKS)
          .first();
        if (!added) {
          await releaseDailyAmount(db, limitKey, 1, capDay());
          return { error: `${MAX_OPEN_SOCIAL_LINKS} social links are open, the most at once: stop one (connectSocial link with revoke; list shows them).` };
        }
        // On a site registered with the networks (social.ts SOCIAL_SITES)
        const origin = socialLinkOrigin(ctx.mcp.origin);
        const comingNow = wanted.filter((n) => !linkConnectable(env, n));
        return {
          url: `${origin}${SOCIAL_LINK_PATH}${token}`,
          link: id,
          businesses: chosen.map((c) => ({ company: c.slug, name: c.name })),
          networks: wanted,
          ...(comingNow.length ? { coming: comingNow, comingNote: "Not open to everyone yet (each network's app review): the page shows them as coming, and they can be connected once it is." } : {}),
          expiresAt: new Date(expires).toISOString(),
          ...(replaced.length ? { replaced: replaced.map((r) => r.id) } : {}),
          note: `${replaced.length ? "It replaces the earlier open link for this business (that one stopped). " : ""}Give this link to the person who sets up the accounts (the founder sends it; it's a key: anyone with it can connect accounts to these businesses). They need no account here. Each business shows its sign-up email (new accounts sign up with it, so password resets come to the company) and the networks' codes sent there. They can only connect: never post, disconnect or read the inbox. Each connect is in the business's activity; the founder gets an email once all are connected, and a daily digest meanwhile. Stop it: connectSocial link with revoke "${id}".`
        };
      }
    })
  };
}

