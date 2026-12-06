// First-party social posting (research/tools-roi.md, wave 6): the founder
// connects their own LinkedIn, X, Bluesky or Meta account to a company once, and
// a post card they approve goes out from it.
//
// - connectSocial {network} gives a one-time link (social-connect.ts): the
//   founder opens it signed in as the company's owner and signs in at the
//   network (OAuth: LinkedIn, X with PKCE) or pastes a Bluesky app password.
// - Tokens are stored per company in D1 (social_account, migration 0054),
//   sealed like company secrets (secrets.ts seal: the company id and a name
//   bound to the ciphertext). They are never returned to an agent, logged,
//   put in a note or shown on a page. listSocialAccounts gives the account
//   (handle, the network's name for it, wrapped as outside text) and its
//   state; disconnectSocial deletes it and revokes the token at the network.
// - Posting is approve-to-post only: the agent drafts a post card
//   (proposeCard kind post), and only the founder's approval (decideCard
//   approve, the approvals view: founder-cards.ts) posts it, through
//   socialPublisher on the card's networks that have an account here. Each
//   post's site links carry ?ref=<network> (cards.ts postText); the post's
//   URL is stored on the card. POSTS_PER_DAY per company, network and UTC
//   day; X also has a platform cap (caps.ts x_post: X bills per post).
// - A network is off until its app's keys are set (socialAvailable):
//   LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET, X_CLIENT_ID and
//   X_CLIENT_SECRET. Until then every tool answers "Not available yet:
//   <network> app pending approval". Bluesky needs no app of ours (an app
//   password the founder makes in Bluesky's settings): it works at once.
// - What comes back from a network (names, errors) is outside text: names
//   are wrapped in untrusted markers for the agent; a failed post stores
//   only our own words and the HTTP status, never the network's text.
// - Meta's networks (Threads, Instagram, a Facebook Page) are in
//   social-meta.ts: their sign-in, tokens, posting with media (a card's
//   payload.media) and Meta's deauthorize and data deletion callbacks.
import { tool } from "ai";
import { z } from "zod/v4";
import { open, seal } from "./secrets";
import { reserveDailyCap, reserveDailyLimit } from "./caps";
import { wrapUntrusted, type PostPublisher } from "./cards";
import { b64url, fromB64url, sha256Hex } from "./encode";
import type { Env } from "./types";
import type { ToolContext } from "./tools/context";
import {
  META_CONNECT_HOW,
  META_DISCONNECT_NOTE,
  META_LABEL,
  META_NETWORKS,
  META_POSTS_PER_DAY,
  isMetaNetwork,
  metaAvailable,
  metaPostProblem,
  metaProfileOf,
  metaTooLong,
  publishMeta,
  revokeMeta,
  type DocLookup
} from "./social-meta";

export const SOCIAL_NETWORKS = ["linkedin", "x", "bluesky", ...META_NETWORKS] as const;
export type SocialNetwork = (typeof SOCIAL_NETWORKS)[number];
export const NETWORK_LABEL: Record<SocialNetwork, string> = { linkedin: "LinkedIn", x: "X", bluesky: "Bluesky", ...META_LABEL };
export const isSocialNetwork = (v: unknown): v is SocialNetwork => SOCIAL_NETWORKS.includes(v as SocialNetwork);

/** Posts per company, network and UTC day */
export const POSTS_PER_DAY: Record<SocialNetwork, number> = { linkedin: 10, x: 10, bluesky: 20, ...META_POSTS_PER_DAY };
/** connectSocial links per connection and UTC day */
export const CONNECT_LINKS_PER_DAY = 20;
export const CONNECT_LINK_TTL_MS = 15 * 60_000;
/** One sign-in at the network, from the link's button to the callback */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Where the networks send the founder back: <brand site>/connect/<network>/callback */
export const SOCIAL_CONNECT_PATH = "/connect/";
/** The scopes asked for (each network's own words) */
export const SOCIAL_SCOPES = {
  // Sign In with LinkedIn using OpenID Connect (openid, profile: the member's
  // id and name) and Share on LinkedIn (w_member_social): both self-serve
  linkedin: "openid profile w_member_social",
  // Post, read the account's own id and username, and a refresh token
  x: "tweet.read tweet.write users.read offline.access"
} as const;

const FETCH_MS = 15_000;
const LINK_TOKEN = /^opsc_[A-Za-z0-9_-]{43}$/;
export const isConnectToken = (t: string) => LINK_TOKEN.test(t);
export const connectLinkHash = (token: string) => sha256Hex("social-connect-link:" + token);

// ---------- Which networks are on ----------

/** A network works once its app's keys are set (Bluesky has no app). */
export function socialAvailable(env: Partial<Env> | undefined, network: SocialNetwork): boolean {
  if (!env?.BETTER_AUTH_SECRET) return false;
  if (network === "linkedin") return !!env.LINKEDIN_CLIENT_ID && !!env.LINKEDIN_CLIENT_SECRET;
  if (network === "x") return !!env.X_CLIENT_ID && !!env.X_CLIENT_SECRET;
  if (isMetaNetwork(network)) return metaAvailable(env, network);
  return true;
}
export const notAvailable = (network: SocialNetwork) => `Not available yet: ${NETWORK_LABEL[network]} app pending approval.`;

// ---------- The networks' endpoints ----------

export const LINKEDIN = {
  authorize: "https://www.linkedin.com/oauth/v2/authorization",
  token: "https://www.linkedin.com/oauth/v2/accessToken",
  revoke: "https://www.linkedin.com/oauth/v2/revoke",
  userinfo: "https://api.linkedin.com/v2/userinfo",
  posts: "https://api.linkedin.com/rest/posts",
  /** The Posts API's version (YYYYMM; LinkedIn keeps each about a year):
   *  LINKEDIN_API_VERSION overrides it without a deploy */
  version: "202606"
};
export const X_API = {
  authorize: "https://x.com/i/oauth2/authorize",
  token: "https://api.x.com/2/oauth2/token",
  revoke: "https://api.x.com/2/oauth2/revoke",
  me: "https://api.x.com/2/users/me",
  tweets: "https://api.x.com/2/tweets"
};
export const BLUESKY = {
  /** Handles to DIDs (any handle, any server) */
  resolveHandle: "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle",
  plc: "https://plc.directory/"
};

interface Answer {
  status: number;
  json: any;
  headers: Headers | null;
}
/** One request to a network: its status (0: no answer) and JSON. Never throws. */
async function call(url: string, init: RequestInit): Promise<Answer> {
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(FETCH_MS) });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, headers: res.headers };
  } catch (e) {
    console.log("social request failed", new URL(url).host, String((e as Error)?.name || "error").slice(0, 60));
    return { status: 0, json: null, headers: null };
  }
}
/** A form-encoded POST body with its headers (and any extra headers) */
const form = (o: Record<string, string>, extra: Record<string, string> = {}) => ({
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...extra },
  body: new URLSearchParams(o)
});
const basic = (id: string, secret: string) => "Basic " + btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`);

// ---------- Tokens ----------

export interface Tokens {
  access: string;
  refresh?: string;
  /** ms since the epoch */
  expiresAt?: number;
  refreshExpiresAt?: number;
  scopes?: string;
}

function tokensOf(json: any): Tokens | null {
  if (!json || typeof json.access_token !== "string" || !json.access_token || json.access_token.length > 4096) return null;
  const now = Date.now();
  const secs = (v: unknown) => (typeof v === "number" && v > 0 ? now + v * 1000 : undefined);
  return {
    access: json.access_token,
    refresh: typeof json.refresh_token === "string" && json.refresh_token && json.refresh_token.length <= 4096 ? json.refresh_token : undefined,
    expiresAt: secs(json.expires_in),
    refreshExpiresAt: secs(json.refresh_token_expires_in),
    scopes: typeof json.scope === "string" ? json.scope.slice(0, 300) : undefined
  };
}

/** The authorization code for tokens (the exact redirect URI of the sign-in). */
export async function exchangeCode(env: Env, network: "linkedin" | "x", code: string, redirectUri: string, verifier: string | null): Promise<Tokens | { error: string }> {
  const r =
    network === "linkedin"
      ? await call(LINKEDIN.token, {
          method: "POST",
          ...form({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: env.LINKEDIN_CLIENT_ID || "", client_secret: env.LINKEDIN_CLIENT_SECRET || "" })
        })
      : await call(X_API.token, {
          method: "POST",
          ...form(
            { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier || "", client_id: env.X_CLIENT_ID || "" },
            { Authorization: basic(env.X_CLIENT_ID || "", env.X_CLIENT_SECRET || "") }
          )
        });
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (!t) {
    console.log("social token exchange failed", network, r.status);
    return { error: `${NETWORK_LABEL[network]} didn't give a token (${r.status || "no answer"}).` };
  }
  return t;
}

/** A refresh token for new tokens; reconnect: the network refused it for good. */
async function refreshTokens(env: Env, network: SocialNetwork, refresh: string): Promise<Tokens | { error: string; reconnect: boolean }> {
  let r: Answer;
  if (network === "x") {
    r = await call(X_API.token, {
      method: "POST",
      ...form({ grant_type: "refresh_token", refresh_token: refresh, client_id: env.X_CLIENT_ID || "" }, { Authorization: basic(env.X_CLIENT_ID || "", env.X_CLIENT_SECRET || "") })
    });
  } else if (network === "linkedin") {
    r = await call(LINKEDIN.token, {
      method: "POST",
      ...form({ grant_type: "refresh_token", refresh_token: refresh, client_id: env.LINKEDIN_CLIENT_ID || "", client_secret: env.LINKEDIN_CLIENT_SECRET || "" })
    });
  } else return { error: "no refresh", reconnect: true };
  const t = r.status === 200 ? tokensOf(r.json) : null;
  if (t) return { ...t, refresh: t.refresh || refresh };
  console.log("social token refresh failed", network, r.status);
  return { error: `${NETWORK_LABEL[network]} didn't renew the connection (${r.status || "no answer"}).`, reconnect: r.status === 400 || r.status === 401 };
}

/** Revoke a token at the network (best effort: the row is gone already). */
async function revokeAt(env: Env, network: SocialNetwork, token: string): Promise<void> {
  if (network === "x") {
    await call(X_API.revoke, { method: "POST", ...form({ token, client_id: env.X_CLIENT_ID || "" }, { Authorization: basic(env.X_CLIENT_ID || "", env.X_CLIENT_SECRET || "") }) });
  } else if (network === "linkedin") {
    await call(LINKEDIN.revoke, { method: "POST", ...form({ client_id: env.LINKEDIN_CLIENT_ID || "", client_secret: env.LINKEDIN_CLIENT_SECRET || "", token }) });
  }
}

// ---------- Accounts ----------

export interface Profile {
  /** The network's id: LinkedIn's member id (sub), X's user id, a Bluesky DID */
  id: string;
  /** X username, Bluesky handle (checked: letters, digits, dots, _ and -) */
  handle?: string;
  /** The network's display name (outside text) */
  name?: string;
  /** Meta: who signed in, as Meta's deauthorize and deletion callbacks name
   *  them (the Facebook user behind a Page; Instagram's app-scoped id) */
  ownerId?: string;
}
const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const BSKY_HANDLE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 100) : "") || undefined;

/** Who the token is, at the network. */
export async function fetchProfile(network: "linkedin" | "x", access: string): Promise<Profile | { error: string }> {
  const headers = { Authorization: `Bearer ${access}`, Accept: "application/json" };
  if (network === "linkedin") {
    const r = await call(LINKEDIN.userinfo, { headers });
    const sub = r.json?.sub;
    if (r.status !== 200 || typeof sub !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(sub)) return { error: `LinkedIn didn't say who signed in (${r.status || "no answer"}).` };
    return { id: sub, name: cleanName(r.json.name) };
  }
  const r = await call(X_API.me, { headers });
  const d = r.json?.data;
  if (r.status !== 200 || typeof d?.id !== "string" || !/^\d{1,25}$/.test(d.id)) return { error: `X didn't say who signed in (${r.status || "no answer"}).` };
  return { id: d.id, handle: typeof d.username === "string" && X_HANDLE.test(d.username) ? d.username : undefined, name: cleanName(d.name) };
}

const tokenName = (network: SocialNetwork, which: "token" | "refresh") => `social:${network}:${which}`;

/** Store (or replace) the company's account on a network, tokens sealed. */
export async function saveAccount(
  env: Env,
  companyId: string,
  network: SocialNetwork,
  a: { profile: Profile; tokens: Tokens; pds?: string; grantId: string }
): Promise<void> {
  const secret = env.BETTER_AUTH_SECRET;
  const now = new Date().toISOString();
  const tokenEnc = await seal(secret, companyId, tokenName(network, "token"), a.tokens.access);
  const refreshEnc = a.tokens.refresh ? await seal(secret, companyId, tokenName(network, "refresh"), a.tokens.refresh) : null;
  // A replaced account's token is revoked (the founder connected another)
  const old = await env.DB.prepare(`SELECT token_enc, refresh_enc, owner_id FROM social_account WHERE company_id = ? AND network = ?`)
    .bind(companyId, network)
    .first<{ token_enc: string; refresh_enc: string | null; owner_id: string | null }>();
  await env.DB.prepare(
    `INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, refresh_enc, expires_at, refresh_expires_at, scopes, pds, grant_id, connected_at, updated_at, last_error, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(company_id, network) DO UPDATE SET account_id = excluded.account_id, handle = excluded.handle, name = excluded.name, token_enc = excluded.token_enc,
       refresh_enc = excluded.refresh_enc, expires_at = excluded.expires_at, refresh_expires_at = excluded.refresh_expires_at, scopes = excluded.scopes, pds = excluded.pds,
       grant_id = excluded.grant_id, connected_at = excluded.connected_at, updated_at = excluded.updated_at, last_error = NULL, owner_id = excluded.owner_id`
  )
    .bind(
      companyId,
      network,
      a.profile.id,
      a.profile.handle ?? null,
      a.profile.name ?? null,
      tokenEnc,
      refreshEnc,
      a.tokens.expiresAt ?? null,
      a.tokens.refreshExpiresAt ?? null,
      a.tokens.scopes ?? null,
      a.pds ?? null,
      a.grantId,
      now,
      now,
      a.profile.ownerId ?? null
    )
    .run();
  if (old && network !== "bluesky") await revokeSealed(env, companyId, network, old, a.tokens);
}

/** Revoke a stored account's access and refresh tokens at the network
 *  (best effort; not the ones just stored). */
async function revokeSealed(
  env: Env,
  companyId: string,
  network: SocialNetwork,
  sealed: { token_enc: string; refresh_enc: string | null; owner_id?: string | null },
  keep?: Tokens
): Promise<void> {
  if (network === "bluesky" || !socialAvailable(env, network)) return;
  if (isMetaNetwork(network)) return revokeMeta(env, network, sealed.owner_id);
  for (const [which, value] of [["token", sealed.token_enc], ["refresh", sealed.refresh_enc]] as const) {
    const t = value ? await open(env.BETTER_AUTH_SECRET, companyId, tokenName(network, which), value) : null;
    if (t && t !== keep?.access && t !== keep?.refresh) await revokeAt(env, network, t).catch(() => {});
  }
}

export interface AccountRow {
  company_id: string;
  network: SocialNetwork;
  account_id: string;
  handle: string | null;
  name: string | null;
  token_enc: string;
  refresh_enc: string | null;
  expires_at: number | null;
  refresh_expires_at: number | null;
  pds: string | null;
  connected_at: string;
  updated_at: string;
  last_error: string | null;
  /** Meta's networks (migration 0057) */
  owner_id?: string | null;
}

async function accountRow(db: D1Database, companyId: string, network: SocialNetwork): Promise<AccountRow | null> {
  return db.prepare(`SELECT * FROM social_account WHERE company_id = ? AND network = ?`).bind(companyId, network).first<AccountRow>();
}

/** The networks with a working account for this company (available, not
 *  refused for good). [] when the table isn't there yet. */
export async function connectedNetworks(env: Partial<Env> | undefined, companyId: string): Promise<SocialNetwork[]> {
  if (!env?.DB) return [];
  try {
    const { results } = await env.DB.prepare(`SELECT network FROM social_account WHERE company_id = ? AND (last_error IS NULL OR last_error != 'reconnect')`)
      .bind(companyId)
      .all<{ network: string }>();
    return SOCIAL_NETWORKS.filter((n) => results.some((r) => r.network === n) && socialAvailable(env, n));
  } catch {
    return [];
  }
}

/** A company deleted: its accounts go (tokens revoked, best effort), and its links. */
export async function forgetSocialAccounts(env: Env, companyId: string): Promise<void> {
  const rows = await env.DB.prepare(`DELETE FROM social_account WHERE company_id = ? RETURNING network, token_enc, refresh_enc, owner_id`)
    .bind(companyId)
    .all<{ network: SocialNetwork; token_enc: string; refresh_enc: string | null; owner_id: string | null }>();
  await env.DB.prepare(`DELETE FROM social_connect_link WHERE company_id = ?`).bind(companyId).run();
  for (const r of rows.results || []) await revokeSealed(env, companyId, r.network, r);
}

/** The daily cron: links a day after they expired, and sign-ins that expired. */
export async function pruneSocialLinks(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM social_connect_link WHERE expires_at < ?`).bind(Date.now() - 86400_000).run();
  await db.prepare(`DELETE FROM social_oauth_state WHERE expires_at < ?`).bind(Date.now()).run();
}

// ---------- Bluesky ----------

/** An app password, as Bluesky makes them: never the account's own password. */
export const BLUESKY_APP_PASSWORD = /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;

/** A handle as typed (@you.bsky.social): lowercase, no @; null when it isn't one. */
export function blueskyHandle(v: unknown): string | null {
  const h = String(v ?? "").trim().replace(/^@/, "").toLowerCase();
  return BSKY_HANDLE.test(h) ? h : null;
}

/** A public https origin (no IP address, no port, no localhost): a PDS or a did:web host. */
function publicHttpsOrigin(v: unknown): string | null {
  try {
    const u = new URL(String(v));
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    if (!BSKY_HANDLE.test(h) || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return null;
    return `https://${h}`;
  } catch {
    return null;
  }
}

/** The handle's DID and server (its PDS), from the public directory. */
async function resolveBluesky(handle: string): Promise<{ did: string; pds: string } | { error: string }> {
  const r = await call(`${BLUESKY.resolveHandle}?handle=${encodeURIComponent(handle)}`, { headers: { Accept: "application/json" } });
  const did = r.json?.did;
  if (r.status !== 200 || typeof did !== "string") return { error: "Bluesky doesn't know this handle." };
  let doc: Answer;
  if (/^did:plc:[a-z2-7]{24}$/.test(did)) doc = await call(BLUESKY.plc + did, { headers: { Accept: "application/json" } });
  else if (/^did:web:[a-z0-9.-]{3,253}$/.test(did) && publicHttpsOrigin(`https://${did.slice(8)}`)) doc = await call(`https://${did.slice(8)}/.well-known/did.json`, { headers: { Accept: "application/json" } });
  else return { error: "This Bluesky account's identity isn't supported." };
  const svc = Array.isArray(doc.json?.service) ? doc.json.service.find((s: any) => s?.id === "#atproto_pds" || s?.id === `${did}#atproto_pds`) : null;
  const pds = doc.status === 200 && doc.json?.id === did ? publicHttpsOrigin(svc?.serviceEndpoint) : null;
  if (!pds) return { error: "Bluesky didn't say where this account lives." };
  return { did, pds };
}

/** The scope claim of a JWT's payload (read, not verified: the PDS gave it
 *  to us over https just now), or "". */
function jwtScope(jwt: string): string {
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(jwt.split(".")[1] || "")));
    return typeof payload?.scope === "string" ? payload.scope : "";
  } catch {
    return "";
  }
}

/** A session at the account's PDS with the app password. */
async function blueskySession(pds: string, did: string, password: string): Promise<{ accessJwt: string; handle?: string } | { error: string; status: number }> {
  const r = await call(`${pds}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ identifier: did, password })
  });
  if (r.status === 200 && r.json?.did === did && typeof r.json?.accessJwt === "string") {
    // An app password's session only (its token's scope): never the account's own password
    if (jwtScope(r.json.accessJwt) !== "com.atproto.appPass") return { error: "That isn't an app password. Make one in Bluesky: Settings → Privacy and security → App passwords.", status: 403 };
    return { accessJwt: r.json.accessJwt, handle: blueskyHandle(r.json.handle) || undefined };
  }
  return { error: r.status === 401 ? "Bluesky refused this handle and app password." : `Bluesky didn't answer (${r.status || "no answer"}).`, status: r.status };
}

/** Check a handle and app password with Bluesky: the account to store. */
export async function blueskyLogin(handleIn: string, password: string): Promise<{ profile: Profile; pds: string } | { error: string }> {
  const handle = blueskyHandle(handleIn);
  if (!handle) return { error: "Type your Bluesky handle, e.g. you.bsky.social." };
  if (!BLUESKY_APP_PASSWORD.test(password)) return { error: "Use an app password (xxxx-xxxx-xxxx-xxxx), never your account's own password: Bluesky → Settings → Privacy and security → App passwords." };
  const where = await resolveBluesky(handle);
  if ("error" in where) return where;
  const s = await blueskySession(where.pds, where.did, password);
  if ("error" in s) return { error: s.error };
  return { profile: { id: where.did, handle: s.handle || handle }, pds: where.pds };
}

// ---------- Posting ----------

/** X's length: links count 23, most scripts 1 per character, the rest 2. */
export function xLength(text: string): number {
  let n = 0;
  const rest = text.normalize("NFC").replace(/https?:\/\/[^\s]+/gi, () => {
    n += 23;
    return "";
  });
  for (const ch of rest) {
    const c = ch.codePointAt(0)!;
    n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
  }
  return n;
}
function graphemes(text: string): number {
  try {
    return [...new Intl.Segmenter().segment(text)].length;
  } catch {
    return [...text].length;
  }
}
/** Why a text can't be posted on a network as it is, or null. */
export function postTooLong(network: SocialNetwork, text: string): string | null {
  if (isMetaNetwork(network)) return metaTooLong(network, text);
  const [n, max, unit] =
    network === "x" ? [xLength(text), 280, "characters (a link counts 23)"] : network === "bluesky" ? [graphemes(text), 300, "characters"] : [text.length, 3000, "characters"];
  return n > max ? `Too long for ${NETWORK_LABEL[network]}: ${n} of ${max} ${unit}. Shorten the text (decideCard text) and approve again.` : null;
}

/** LinkedIn's "little text": its reserved characters escaped, or the post is cut. */
export function linkedInText(text: string): string {
  return text.replace(/[\\|{}@\[\]()<>#*_~]/g, (c) => "\\" + c);
}

/** Bluesky's link facets (byte offsets in UTF-8), so links are clickable. */
export function blueskyFacets(text: string): unknown[] {
  const enc = new TextEncoder();
  const out: unknown[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const uri = m[0].replace(/[.,!?;:]+$/, "");
    const start = enc.encode(text.slice(0, m.index)).byteLength;
    out.push({ index: { byteStart: start, byteEnd: start + enc.encode(uri).byteLength }, features: [{ $type: "app.bsky.richtext.facet#link", uri }] });
  }
  return out;
}

type Posted = { url: string } | { error: string };
/** Why a post failed, in our own words (never the network's text). */
function refused(network: SocialNetwork, status: number): string {
  const n = NETWORK_LABEL[network];
  if (status === 0) return `${n} didn't answer. Approve again to retry.`;
  if (status === 429) return `${n} is limiting posts right now (429). Approve again later.`;
  if (status === 403) return `${n} refused the post (403): often a duplicate of an earlier post, or the account may not post this.`;
  if (status === 422 || status === 400) return `${n} refused the post (${status}): check the text and approve again.`;
  return `${n} refused the post (${status}). Approve again to retry.`;
}
const reconnectLine = (network: SocialNetwork) => `The ${NETWORK_LABEL[network]} connection stopped working: the founder connects it again (connectSocial), then approves again.`;

async function markReconnect(db: D1Database, row: AccountRow): Promise<void> {
  await db.prepare(`UPDATE social_account SET last_error = 'reconnect', updated_at = ? WHERE company_id = ? AND network = ? AND updated_at = ?`)
    .bind(new Date().toISOString(), row.company_id, row.network, row.updated_at)
    .run();
}

/** A usable access token for a LinkedIn or X account: renewed when it ran out. */
async function accessToken(env: Env, row: AccountRow, force = false): Promise<string | { error: string }> {
  const secret = env.BETTER_AUTH_SECRET;
  const token = await open(secret, row.company_id, tokenName(row.network, "token"), row.token_enc);
  if (!token) return { error: reconnectLine(row.network) };
  const fresh = !row.expires_at || Number(row.expires_at) > Date.now() + 60_000;
  if (fresh && !force) return token;
  const refresh = row.refresh_enc ? await open(secret, row.company_id, tokenName(row.network, "refresh"), row.refresh_enc) : null;
  if (!refresh || (row.refresh_expires_at && Number(row.refresh_expires_at) <= Date.now())) {
    await markReconnect(env.DB, row);
    if (!force && row.network === "linkedin") return { error: "The LinkedIn connection ran out (LinkedIn's last 60 days): the founder connects it again (connectSocial), then approves again." };
    return { error: reconnectLine(row.network) };
  }
  const t = await refreshTokens(env, row.network, refresh);
  if ("error" in t) {
    // Another post may have renewed it a moment ago (X's refresh tokens work once)
    const now = await accountRow(env.DB, row.company_id, row.network);
    if (now && now.updated_at !== row.updated_at && now.token_enc !== row.token_enc) return accessToken(env, now);
    if (t.reconnect) await markReconnect(env.DB, row);
    return { error: t.reconnect ? reconnectLine(row.network) : t.error };
  }
  const updated = new Date().toISOString();
  await env.DB.prepare(
    // Only the same account as read: one the founder replaced meanwhile keeps its own tokens
    `UPDATE social_account SET token_enc = ?, refresh_enc = ?, expires_at = ?, refresh_expires_at = COALESCE(?, refresh_expires_at), updated_at = ?
     WHERE company_id = ? AND network = ? AND account_id = ? AND updated_at = ?`
  )
    .bind(
      await seal(secret, row.company_id, tokenName(row.network, "token"), t.access),
      await seal(secret, row.company_id, tokenName(row.network, "refresh"), t.refresh!),
      t.expiresAt ?? null,
      t.refreshExpiresAt ?? null,
      updated,
      row.company_id,
      row.network,
      row.account_id,
      row.updated_at
    )
    .run();
  row.updated_at = updated;
  return t.access;
}

async function postLinkedIn(env: Env, row: AccountRow, text: string, retried = false): Promise<Posted> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const r = await call(LINKEDIN.posts, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "LinkedIn-Version": env.LINKEDIN_API_VERSION || LINKEDIN.version,
      "X-Restli-Protocol-Version": "2.0.0"
    },
    body: JSON.stringify({
      author: `urn:li:person:${row.account_id}`,
      commentary: linkedInText(text),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false
    })
  });
  if (r.status === 401 && !retried && row.refresh_enc) return postLinkedIn(env, row, text, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("linkedin") };
  }
  const urn = r.headers?.get("x-restli-id") || "";
  if (r.status !== 201 || !/^urn:li:(share|ugcPost):\d{1,30}$/.test(urn)) {
    console.log("linkedin post failed", r.status);
    return { error: refused("linkedin", r.status === 201 ? 0 : r.status) };
  }
  return { url: `https://www.linkedin.com/feed/update/${urn}/` };
}

async function postX(env: Env, row: AccountRow, text: string, retried = false): Promise<Posted> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") return token;
  const r = await call(X_API.tweets, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  if (r.status === 401 && !retried) return postX(env, row, text, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("x") };
  }
  const id = r.json?.data?.id;
  if (r.status !== 201 || typeof id !== "string" || !/^\d{1,25}$/.test(id)) {
    console.log("x post failed", r.status);
    return { error: refused("x", r.status === 201 ? 0 : r.status) };
  }
  return { url: row.handle && X_HANDLE.test(row.handle) ? `https://x.com/${row.handle}/status/${id}` : `https://x.com/i/status/${id}` };
}

async function postBluesky(env: Env, row: AccountRow, text: string): Promise<Posted> {
  const password = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName("bluesky", "token"), row.token_enc);
  const pds = publicHttpsOrigin(row.pds);
  if (!password || !pds) return { error: reconnectLine("bluesky") };
  const s = await blueskySession(pds, row.account_id, password);
  if ("error" in s) {
    if (s.status === 401) {
      await markReconnect(env.DB, row);
      return { error: `Bluesky refused the app password (revoked?): the founder connects it again (connectSocial), then approves again.` };
    }
    return { error: refused("bluesky", s.status) };
  }
  const facets = blueskyFacets(text);
  const r = await call(`${pds}/xrpc/com.atproto.repo.createRecord`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.accessJwt}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      repo: row.account_id,
      collection: "app.bsky.feed.post",
      record: { $type: "app.bsky.feed.post", text, createdAt: new Date().toISOString(), ...(facets.length ? { facets } : {}) }
    })
  });
  const uri = String(r.json?.uri || "");
  const rkey = uri.startsWith(`at://${row.account_id}/app.bsky.feed.post/`) ? uri.split("/").pop() || "" : "";
  if (r.status !== 200 || !/^[A-Za-z0-9._~:-]{1,512}$/.test(rkey)) {
    console.log("bluesky post failed", r.status);
    return { error: refused("bluesky", r.status === 200 ? 0 : r.status) };
  }
  const who = s.handle || (row.handle && blueskyHandle(row.handle)) || row.account_id;
  return { url: `https://bsky.app/profile/${who}/post/${rkey}` };
}

/** Post one text from the company's account on a network: the post's URL,
 *  or why not (within the day's limit). Only the founder's approval of a
 *  post card calls this (cards.ts decideCard). */
export async function publishPost(env: Env, companyId: string, network: SocialNetwork, text: string, media: string[] = [], docs?: DocLookup): Promise<Posted> {
  if (!socialAvailable(env, network)) return { error: notAvailable(network) };
  const row = await accountRow(env.DB, companyId, network);
  if (!row) return { error: `No ${NETWORK_LABEL[network]} account is connected (connectSocial).` };
  if (row.last_error === "reconnect") return { error: reconnectLine(network) };
  if (!(await reserveDailyLimit(env.DB, `social_posts:${companyId}:${network}`, POSTS_PER_DAY[network]))) {
    return { error: `${POSTS_PER_DAY[network]} posts on ${NETWORK_LABEL[network]} today, the most a day (UTC). Approve again tomorrow.` };
  }
  if (network === "x" && !(await reserveDailyCap(env.DB, "x_post"))) return { error: "Posting on X is paused for today on our side. Approve again tomorrow." };
  if (isMetaNetwork(network)) return publishMeta(env, row, text, media, docs);
  if (network === "linkedin") return postLinkedIn(env, row, text);
  if (network === "x") return postX(env, row, text);
  return postBluesky(env, row, text);
}

/** What the founder's decision on a post card uses (company-do.ts). docs:
 *  the company's image documents (a card's media may be one). */
export function socialPublisher(env: Env, companyId: () => Promise<string | null>, docs?: DocLookup): PostPublisher {
  return {
    connected: async (channels) => {
      const id = await companyId();
      const connected: string[] = id ? await connectedNetworks(env, id) : [];
      // In the card's order
      return channels.filter((ch, i) => connected.includes(ch) && channels.indexOf(ch) === i);
    },
    tooLong: async (network, text, media = []) => {
      if (!isSocialNetwork(network)) return null;
      if (!isMetaNetwork(network)) return postTooLong(network, text);
      // Meta: also the card's media (count, type, size), checked before anything posts
      const id = await companyId();
      return id ? metaPostProblem(env, id, network, text, media, docs) : null;
    },
    publish: async (network, text, media = []) => {
      const id = await companyId();
      if (!id || !isSocialNetwork(network)) return { error: "No account here." };
      return publishPost(env, id, network, text, media, docs);
    },
    label: (network) => (isSocialNetwork(network) ? NETWORK_LABEL[network] : network)
  };
}

// ---------- The tools (MCP) ----------

/** A new one-time connect link for this grant, company and network. */
export async function createConnectLink(db: D1Database, origin: string, l: { grantId: string; companyId: string; network: SocialNetwork }): Promise<{ url: string; expiresAt: string }> {
  const token = "opsc_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + CONNECT_LINK_TTL_MS;
  await db
    .prepare(`INSERT INTO social_connect_link (token_hash, grant_id, company_id, network, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(await connectLinkHash(token), l.grantId, l.companyId, l.network, new Date().toISOString(), expires)
    .run();
  return { url: `${origin}${SOCIAL_CONNECT_PATH}${l.network}/${token}`, expiresAt: new Date(expires).toISOString() };
}

const networkSchema = z
  .enum(SOCIAL_NETWORKS)
  .describe("linkedin (the founder's own profile), x, bluesky, threads, instagram (a professional account; its posts need an image or video) or facebook (a Page the founder manages)");
const MINUTES = CONNECT_LINK_TTL_MS / 60_000;

export function socialTools(ctx: ToolContext) {
  return {
    connectSocial: tool({
      description:
        `Get a one-time link that connects the founder's own LinkedIn profile, X, Bluesky or Threads account, the company's professional Instagram account or its Facebook Page to this company, for posts they approve. The founder opens it in a browser, signed in to OpenPolsia as the company's owner, and signs in at the network (Bluesky: their handle and an app password; Facebook: then picks the Page). Works once, for ${MINUTES} minutes; connecting again replaces the account. ` +
        "Then a post card (proposeCard kind post, channels) is posted from that account when the founder approves it, never before; tokens are never shown, also not to you. " +
        "Threads: up to 500 characters, images or videos optional. Instagram: always an image (JPEG) or video (payload.media), caption up to 2,200 characters. Facebook Page: text (a link gets its preview) or one photo.",
      inputSchema: z.object({ network: networkSchema }),
      execute: async ({ network }) => {
        if (!ctx.mcp) return { error: "Connect links are for connected agents (MCP) only." };
        if (!socialAvailable(ctx.env, network)) {
          return { error: `${notAvailable(network)} Until then a post card gives the founder a link that opens ${NETWORK_LABEL[network]} with the text filled in.` };
        }
        if (!(await reserveDailyLimit(ctx.db, `social_connect_links:${ctx.mcp.grantId}`, CONNECT_LINKS_PER_DAY))) {
          return { error: `This connection made ${CONNECT_LINKS_PER_DAY} connect links today, the most a day (UTC). Try again tomorrow.` };
        }
        const existing = await accountRow(ctx.db, ctx.companyId, network).catch(() => null);
        const link = await createConnectLink(ctx.db, ctx.mcp.origin, { grantId: ctx.mcp.grantId, companyId: ctx.companyId, network });
        return {
          url: link.url,
          network,
          expiresAt: link.expiresAt,
          replaces: !!existing,
          note:
            `Give the founder this link: they open it in a browser, signed in to OpenPolsia as the company's owner, and ${network === "bluesky" ? "enter their Bluesky handle and an app password (Bluesky: Settings → Privacy and security → App passwords)" : isMetaNetwork(network) ? META_CONNECT_HOW[network] : `sign in at ${NETWORK_LABEL[network]} and allow posting`}. ` +
            `One use, within ${MINUTES} minutes. listSocialAccounts shows the account once it is connected.`
        };
      }
    }),

    listSocialAccounts: tool({
      description:
        "The company's social accounts: per network (linkedin, x, bluesky, threads, instagram, facebook) whether one is connected, which (handle; the network's name for it is outside text), whether it needs connecting again, and posts today against the daily limit. Approved post cards post from these accounts.",
      inputSchema: z.object({}),
      execute: async () => {
        const day = new Date().toISOString().slice(0, 10);
        const accounts = [];
        for (const network of SOCIAL_NETWORKS) {
          const label = NETWORK_LABEL[network];
          const available = socialAvailable(ctx.env, network);
          let row: AccountRow | null = null;
          try {
            row = await accountRow(ctx.db, ctx.companyId, network);
          } catch {}
          const used = await ctx.db
            .prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`)
            .bind(day, `social_posts:${ctx.companyId}:${network}`)
            .first<{ n: number }>()
            .catch(() => null);
          const expired = !!row && !!row.expires_at && Number(row.expires_at) <= Date.now() && !row.refresh_enc;
          const status = !available ? notAvailable(network) : !row ? "not connected" : row.last_error === "reconnect" || expired ? "connect again (connectSocial)" : "connected";
          const meta = row && isMetaNetwork(network) ? metaProfileOf(network, row) : null;
          const handle = meta ? meta.handle : row?.handle && (network === "x" ? X_HANDLE.test(row.handle) : !!blueskyHandle(row.handle)) ? row.handle : null;
          accounts.push({
            network,
            status,
            ...(row
              ? {
                  handle,
                  name: row.name ? wrapUntrusted(`the account's name on ${label}`, row.name) : null,
                  profileUrl: meta ? meta.profileUrl : handle ? (network === "x" ? `https://x.com/${handle}` : `https://bsky.app/profile/${handle}`) : null,
                  connectedAt: row.connected_at,
                  ...(row.expires_at && network !== "bluesky"
                    ? { tokenExpiresAt: new Date(Number(row.expires_at)).toISOString(), renews: !!row.refresh_enc || network === "threads" || network === "instagram" }
                    : {})
                }
              : {}),
            postsToday: Number(used?.n) || 0,
            postsPerDay: POSTS_PER_DAY[network]
          });
        }
        return {
          accounts,
          note: "A post card (proposeCard kind post) is posted on its connected channels only when the founder approves it; its other channels stay links the founder posts by hand."
        };
      }
    }),

    disconnectSocial: tool({
      description:
        "Disconnect the company's account on a network (linkedin, x, bluesky, threads, instagram or facebook): its tokens are deleted, and revoked at the network where it allows that. Post cards then give the founder links again.",
      inputSchema: z.object({ network: networkSchema }),
      execute: async ({ network }) => {
        const label = NETWORK_LABEL[network];
        const env = ctx.env;
        const gone = await ctx.db
          .prepare(`DELETE FROM social_account WHERE company_id = ? AND network = ? RETURNING token_enc, refresh_enc, owner_id`)
          .bind(ctx.companyId, network)
          .first<{ token_enc: string; refresh_enc: string | null; owner_id: string | null }>()
          .catch(() => null);
        if (!gone) return { error: socialAvailable(env, network) ? `No ${label} account is connected.` : notAvailable(network) };
        if (env) await revokeSealed(env, ctx.companyId, network, gone);
        return {
          disconnected: true,
          network,
          note:
            network === "bluesky"
              ? "Disconnected. The founder can also delete the app password in Bluesky: Settings → Privacy and security → App passwords."
              : isMetaNetwork(network)
                ? META_DISCONNECT_NOTE[network]
                : `Disconnected; ${label} was asked to revoke the access.`
        };
      }
    })
  };
}
