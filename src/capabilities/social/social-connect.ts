// connectSocial's one-time links and the networks' callbacks, on the brand's
// site (social.ts has the tools, the tokens and posting):
//
//   GET  /connect/<network>/<token>   for the company's owner, signed in
//                                     (signed out: a browser goes to
//                                     Google's sign-in and back here;
//                                     anything else gets a sign-in page
//                                     with a link). LinkedIn, X, TikTok:
//                                     straight to the network (302, no
//                                     page between) with a sign-in state
//                                     (10 minutes, single use, bound to the
//                                     founder, the link and the network;
//                                     PKCE S256 for X). The link itself is
//                                     taken only at the callback, so a
//                                     scanner that opens it leaves no more
//                                     than a state that expires. Bluesky:
//                                     the form
//   POST /connect/bluesky/<token>     the handle and app password, checked
//                                     with Bluesky first (a typo doesn't
//                                     spend the link)
//   GET  /connect/<network>/callback  the network sends the founder back:
//                                     the state taken (only by the founder
//                                     it was made for), the code exchanged
//                                     with the exact redirect URI, who
//                                     signed in asked, the link used, the
//                                     account stored (social.ts saveAccount)
//
// The redirect URI is https://<brand site>/connect/<network>/callback, on
// the host the founder opened the link on: openpolsia.com and firmkit.cc
// (the URIs registered with each network's app). TikTok has only
// firmkit.cc's registered (social.ts TIKTOK_SITE), so its links are made
// there for every brand, and one opened on another brand's site is sent
// there: the whole sign-in (the link, the state, the callback) is on
// firmkit.cc, under firmkit.cc's own session. Both sites share one user
// table and one Google client, so the founder signs in there as the same
// user; the session cookie never needs to cross hosts, and the callback
// keeps every check the others have (the founder's session, the state
// bound to that founder and the link). The link is the
// credential for nothing on its own: every step needs the owner's session,
// the connection that made it still live and its user still the owner.
// Writes are same-origin only (worker.ts isCrossSiteWrite, and here). The
// call log gets one line per account connected (the network, never a
// token); the company chat one note.
//
// Meta (social-meta.ts) adds, at the end of this file:
//   POST /connect/facebook/pick       a Facebook sign-in with several Pages:
//                                     the founder picks one (a single-use
//                                     choice bound to them and the link,
//                                     the Pages' tokens sealed meanwhile)
//   POST /connect/meta/deauthorize    Meta's callbacks (signed_request,
//   POST /connect/meta/data-deletion  checked with each app's secret): the
//   GET  /connect/meta/deletion/<c>   user's accounts deleted; the status
//                                     page of a deletion's code
//   GET  /connect/meta/media/<token>  a post's image or video for Meta to
//                                     fetch (signed, an hour)
//
// YouTube, Reddit, Pinterest, Telegram, Discord (social-more.ts): YouTube
// (PKCE S256), Reddit and Pinterest go straight to the network like the
// others; Pinterest then has the founder pick a board when there are several
//   POST /connect/pinterest/pick      (as Facebook's Page: single use, bound
//                                     to the founder and the link, the
//                                     tokens sealed meanwhile)
// Telegram (a bot's token and the channel) and Discord (a channel's webhook
// URL) have a form like Bluesky's, checked with the network before the link
// is spent.
import { googleSignInRedirect, type Auth } from "../../platform/auth";
import { argsSummary } from "../../mcp/mcp";
import { liveGrant } from "../../mcp/mcp-oauth";
import { readCapped } from "../../mcp/mcp-secret";
import { noteValue } from "../../mcp/mcp-tools";
import { siteBrandOf } from "../../platform/brand";
import { b64url, sha256 } from "../../platform/encode";
import { SECRET_PAGE_HEADERS, secretStateHTML } from "../../mcp/pages/mcp-secret";
import { connectFormHTML, connectSignInHTML, pagePickerHTML } from "./pages/social-connect";
import { moreFormHTML } from "./pages/social-more-connect";
import { isMoreForm, isMoreNetwork, moreAuthorizeUrl, moreFormCheck, moreSignIn, moreUsesPkce } from "./social-more";
import type { PinterestBoard } from "./social-pinterest";
import { open, seal } from "../../platform/secrets";
import {
  META_DELETION_PATH,
  META_LABEL,
  META_MEDIA_PATH,
  META_PATH,
  PAGE_CHOICE_TTL_MS,
  deletionCode,
  handleMetaMedia,
  isMetaNetwork,
  metaAuthorizeUrl,
  metaSignIn,
  metaUserGone,
  readDeletionCode,
  type MetaPage
} from "./social-meta";
import {
  BLUESKY_APP_PASSWORD,
  LINKEDIN,
  NETWORK_LABEL,
  OAUTH_STATE_TTL_MS,
  SOCIAL_CONNECT_PATH,
  SOCIAL_SCOPES,
  TIKTOK,
  X_API,
  blueskyHandle,
  blueskyLogin,
  connectLinkHash,
  exchangeCode,
  fetchProfile,
  isConnectToken,
  isSocialNetwork,
  notAvailable,
  revokeUnstored,
  saveAccount,
  socialAvailable,
  tiktokLinkOrigin,
  tiktokWithoutPosting,
  type OAuthNetwork,
  type Profile,
  type SocialNetwork,
  type Tokens
} from "./social";
import type { Env } from "../../platform/types";

export { SOCIAL_CONNECT_PATH };

/** Each network's sign-in (the link goes straight there) */
const AUTHORIZE_URL: Record<OAuthNetwork, string> = { linkedin: LINKEDIN.authorize, x: X_API.authorize, tiktok: TIKTOK.authorize };

/** A page of ours (Bluesky's form, Facebook's Page picker, a sign-in, one
 *  line of state): no form goes elsewhere */
const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });

interface LinkRow {
  token_hash: string;
  grant_id: string;
  company_id: string;
  network: SocialNetwork;
  expires_at: number;
  used_at: number | null;
}
interface Owner {
  grantId: string;
  clientName: string;
  ownerId: string;
  ownerEmail: string;
  companyName: string;
}

/** The grant behind a link, if it may still be used: live, and its user
 *  still owns the link's company. */
async function linkOwner(db: D1Database, link: LinkRow): Promise<Owner | null> {
  const grant = await liveGrant(db, link.grant_id);
  if (!grant) return null;
  const co = await db
    .prepare(`SELECT c.user_id, c.name, u.email FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(link.company_id)
    .first<{ user_id: string; name: string; email: string | null }>();
  if (!co || co.user_id !== grant.user_id) return null;
  return { grantId: grant.id, clientName: grant.client_name, ownerId: co.user_id, ownerEmail: String(co.email ?? ""), companyName: String(co.name) };
}

/** The origin the networks send the founder back to: a brand's site, or
 *  this deployment's own (BETTER_AUTH_URL: wrangler dev). Else none. */
export function connectOrigin(env: Pick<Env, "BETTER_AUTH_URL">, url: URL): string | null {
  if (url.protocol === "https:" && !url.port && siteBrandOf(url.hostname)) return `https://${url.hostname.toLowerCase()}`;
  try {
    const own = new URL(env.BETTER_AUTH_URL || "");
    if (own.origin === url.origin) return own.origin;
  } catch {}
  return null;
}
export const callbackUri = (origin: string, network: SocialNetwork) => `${origin}${SOCIAL_CONNECT_PATH}${network}/callback`;

/** /connect/... on a brand's site; null: not one of ours. */
export async function handleSocialConnect(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  if (url.pathname.startsWith(META_PATH)) return metaRoute(request, env, ctx, url);
  const m = url.pathname.match(/^\/connect\/([a-z]+)\/([A-Za-z0-9_-]{1,80})$/);
  if (!m || !isSocialNetwork(m[1])) return null;
  const network = m[1];
  const drop = () => request.body?.cancel().catch(() => {});
  if ((network === "facebook" || network === "pinterest") && m[2] === "pick") return pickPage(request, env, ctx, auth, network);
  if (m[2] === "callback") {
    drop();
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
    return callback(request, env, ctx, url, auth, network);
  }
  return linkPage(request, env, ctx, url, auth, network, m[2]);
}

async function linkPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth, network: SocialNetwork, token: string): Promise<Response> {
  const method = request.method;
  const drop = () => request.body?.cancel().catch(() => {});
  const label = NETWORK_LABEL[network];
  const read = method === "GET" || method === "HEAD";
  const state = (title: string, line: string, status: number) => {
    drop();
    return html(secretStateHTML(title, line), status);
  };
  // OAuth networks: GET only (straight to the network); the forms (Bluesky, Telegram, Discord) post back
  const formNetwork = network === "bluesky" || isMoreForm(network);
  if (!read && (method !== "POST" || !formNetwork)) {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: formNetwork ? "GET, POST" : "GET" } });
  }
  // A page on another site never posts here
  const site = request.headers.get("sec-fetch-site");
  if (!read && site && site !== "same-origin") return state("Not allowed", "This link only takes its own page's form.", 403);
  if (!isConnectToken(token)) return state("Unknown link", "This isn't a connect link. Ask your agent for a new one (connectSocial).", 404);
  const hash = await connectLinkHash(token);
  const link = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, network, expires_at, used_at FROM social_connect_link WHERE token_hash = ? AND network = ?`)
    .bind(hash, network)
    .first<LinkRow>();
  if (!link) return state("Unknown link", "This isn't a connect link. Ask your agent for a new one (connectSocial).", 404);
  const used = () => state("Link used", "This link was used already: each works once. Ask your agent for a new one (connectSocial).", 410);
  const expired = () => state("Link expired", "This link expired (they work 15 minutes). Ask your agent for a new one (connectSocial).", 410);
  const revoked = () => state("Link revoked", "The connection that made this link was revoked, or it lost access to the company.", 403);
  if (link.used_at) return used();
  if (Number(link.expires_at) <= Date.now()) return expired();
  const owner = await linkOwner(env.DB, link);
  if (!owner) return revoked();
  if (!socialAvailable(env, network)) return state("Not available yet", notAvailable(network), 503);
  const origin = connectOrigin(env, url);
  if (!origin) return state("Not allowed", "Open this link on the address your agent gave.", 400);
  // TikTok: only firmkit.cc is registered with TikTok; the link moves there
  if (network === "tiktok" && tiktokLinkOrigin(origin) !== origin) {
    drop();
    return redirect(`${tiktokLinkOrigin(origin)}${url.pathname}`);
  }

  // The owner only, signed in. Signed out, a browser opening the link goes
  // to the sign-in and back here; anything else (a link scanner, a
  // prefetch) gets the sign-in page, so it starts no sign-in. Signed in as
  // someone else: the page saying so; its link (?signin=1) signs in again.
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session || session.user.id !== owner.ownerId) {
    drop();
    const browser = request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document";
    if (method === "GET" && ((!session && browser) || url.searchParams.get("signin") === "1")) {
      const go = await googleSignInRedirect(auth, request, url.pathname).catch(() => null);
      if (go) {
        go.headers.set("Referrer-Policy", "no-referrer");
        return go;
      }
    }
    return html(connectSignInHTML({ label, companyName: owner.companyName, signedInAs: session ? String(session.user.email || "") : undefined }), session ? 403 : 401);
  }

  if (network === "bluesky") {
    const form = (status: number, error?: string, handle?: string) =>
      html(
        connectFormHTML({ label, companyName: owner.companyName, ownerEmail: owner.ownerEmail, minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000), error, handle }),
        status
      );
    if (read) return form(200);
    // Checked with Bluesky before the link is taken: a typo doesn't spend it
    const body = await readCapped(request, 4096, 30_000);
    if ("error" in body) return form(400, "That took too long, or was too much. Try again.");
    const f = new URLSearchParams(body.text);
    const handle = String(f.get("handle") || "").trim();
    const password = String(f.get("password") || "").trim();
    if (!blueskyHandle(handle)) return form(400, "Type your Bluesky handle, e.g. you.bsky.social.", handle.slice(0, 100));
    if (!BLUESKY_APP_PASSWORD.test(password)) return form(400, "Use an app password (xxxx-xxxx-xxxx-xxxx), never your account's own password.", handle);
    const v = await blueskyLogin(handle, password);
    if ("error" in v) return form(400, v.error, handle);
    return store(env, ctx, link, owner, network, v.profile, { access: password }, v.pds, (status, line) => state(status === 200 ? "Connected" : "Not connected", line, status));
  }

  // Telegram (a bot's token and the channel), Discord (a webhook URL):
  // checked with the network before the link is taken
  if (isMoreForm(network)) {
    const form = (status: number, error?: string, keep?: string) =>
      html(moreFormHTML(network, { companyName: owner.companyName, ownerEmail: owner.ownerEmail, minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000), error, keep }), status);
    if (read) return form(200);
    const body = await readCapped(request, 4096, 30_000);
    if ("error" in body) return form(400, "That took too long, or was too much. Try again.");
    const v = await moreFormCheck(network, new URLSearchParams(body.text));
    if ("error" in v) return form(400, v.error, v.keep);
    return store(env, ctx, link, owner, network, v.profile, v.tokens, undefined, (status, line) => state(status === 200 ? "Connected" : "Not connected", line, status));
  }

  // LinkedIn, X, TikTok: straight to the network, with a sign-in state for
  // this founder, link and network (10 minutes, single use). The link is
  // taken only at the callback: a scanner that opens it makes no more than
  // a state that expires. HEAD makes none.
  drop();
  if (method === "HEAD") return new Response(null, { status: 200, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  const st = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = network === "x" || (isMoreNetwork(network) && moreUsesPkce(network)) ? b64url(crypto.getRandomValues(new Uint8Array(48))) : null;
  const redirectUri = callbackUri(origin, network);
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO social_oauth_state (id, user_id, link_hash, network, verifier, redirect_uri, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await stateId(st), session.user.id, hash, network, verifier, redirectUri, new Date(now).toISOString(), now + OAUTH_STATE_TTL_MS)
    .run();
  // Threads, Instagram, Facebook: their own sign-in (social-meta.ts; no PKCE: Meta documents none for web apps)
  if (isMetaNetwork(network)) return redirect(metaAuthorizeUrl(env, network, redirectUri, st));
  // YouTube (PKCE), Reddit, Pinterest (social-more.ts)
  if (isMoreNetwork(network)) return redirect(await moreAuthorizeUrl(env, network, redirectUri, st, verifier));
  const q =
    network === "linkedin"
      ? new URLSearchParams({ response_type: "code", client_id: env.LINKEDIN_CLIENT_ID!, redirect_uri: redirectUri, state: st, scope: SOCIAL_SCOPES.linkedin })
      : network === "tiktok"
        ? // Login Kit for Web: a confidential web app (the secret at the token
          // exchange; TikTok's PKCE is for desktop and mobile apps)
          new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY!, response_type: "code", scope: SOCIAL_SCOPES.tiktok, redirect_uri: redirectUri, state: st })
        : new URLSearchParams({
            response_type: "code",
            client_id: env.X_CLIENT_ID!,
            redirect_uri: redirectUri,
            state: st,
            scope: SOCIAL_SCOPES.x,
            code_challenge: b64url(await sha256(verifier!)),
            code_challenge_method: "S256"
          });
  return redirect(`${AUTHORIZE_URL[network]}?${q}`);
}

/** A redirect that is never cached and sends no referrer (the link's token is in the path). */
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

const stateId = async (state: string) => b64url(await sha256("social-oauth-state:" + state));

interface StateRow {
  user_id: string;
  link_hash: string;
  network: SocialNetwork;
  verifier: string | null;
  redirect_uri: string;
}

async function callback(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth, network: SocialNetwork): Promise<Response> {
  const label = NETWORK_LABEL[network];
  const state = (title: string, line: string, status: number) => html(secretStateHTML(title, line), status);
  const again = "Open the link from your agent again (it works 15 minutes), or ask for a new one (connectSocial).";
  if (network === "bluesky" || isMoreForm(network)) return state("Unknown link", "This isn't a connect link.", 404);
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return state("Sign in", `Sign in to connect ${label}. ${again}`, 401);
  const st = url.searchParams.get("state") || "";
  // Single use, and only by the founder who started it (another account's
  // state, or one sent to this founder by someone else, never matches)
  const row = /^[A-Za-z0-9_-]{43}$/.test(st)
    ? await env.DB.prepare(`DELETE FROM social_oauth_state WHERE id = ? AND network = ? AND user_id = ? AND expires_at > ? RETURNING user_id, link_hash, network, verifier, redirect_uri`)
        .bind(await stateId(st), network, session.user.id, Date.now())
        .first<StateRow>()
    : null;
  if (!row) return state("Not connected", `This ${label} sign-in expired, was used, or isn't yours. ${again}`, 400);
  if (row.redirect_uri !== callbackUri(url.origin, network)) return state("Not connected", `This sign-in came back to another address. ${again}`, 400);
  if (url.searchParams.get("error")) return state("Not connected", `${label} sign-in was cancelled. ${again}`, 400);
  const code = url.searchParams.get("code") || "";
  if (!code || code.length > 2048) return state("Not connected", `${label} sent no code. ${again}`, 400);
  if (!socialAvailable(env, network)) return state("Not available yet", notAvailable(network), 503);
  const link = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, network, expires_at, used_at FROM social_connect_link WHERE token_hash = ? AND network = ?`)
    .bind(row.link_hash, network)
    .first<LinkRow>();
  if (!link || link.used_at) return state("Link used", "This link was used already: each works once. Ask your agent for a new one (connectSocial).", 410);
  if (Number(link.expires_at) <= Date.now()) return state("Link expired", "This link expired (they work 15 minutes). Ask your agent for a new one (connectSocial).", 410);
  const owner = await linkOwner(env.DB, link);
  if (!owner || owner.ownerId !== session.user.id) return state("Link revoked", "The connection that made this link was revoked, or it lost access to the company.", 403);
  if (isMetaNetwork(network)) {
    const done = (status: number, line: string) => state(status === 200 ? "Connected" : "Not connected", line, status);
    const r = await metaSignIn(env, network, code, row.redirect_uri);
    if ("error" in r) return state("Not connected", `${r.error} ${again}`, 502);
    if ("profile" in r) return store(env, ctx, link, owner, network, r.profile, r.tokens, undefined, done);
    // Facebook: one Page is the one; several: the founder picks
    if (r.pages.length === 1) {
      const p = r.pages[0];
      return store(env, ctx, link, owner, network, { id: p.id, name: p.name, ownerId: r.ownerId }, { access: p.token }, undefined, done);
    }
    return pagePicker(env, network, link, owner, session.user.id, r.pages, r.ownerId);
  }
  if (isMoreNetwork(network)) {
    const done = (status: number, line: string) => state(status === 200 ? "Connected" : "Not connected", line, status);
    const r = await moreSignIn(env, network, code, row.redirect_uri, row.verifier);
    if ("error" in r) return state("Not connected", `${r.error} ${again}`, 502);
    if ("profile" in r) return store(env, ctx, link, owner, network, r.profile, r.tokens, undefined, done);
    // Pinterest: one board is the one; several: the founder picks
    if (r.boards.length === 1) return store(env, ctx, link, owner, network, boardProfile(r.user, r.boards[0]), r.tokens, undefined, done);
    return boardPicker(env, link, owner, session.user.id, r);
  }
  const tokens = await exchangeCode(env, network, code, row.redirect_uri, row.verifier);
  if ("error" in tokens) return state("Not connected", `${tokens.error} ${again}`, 502);
  const noPosting = network === "tiktok" ? await tiktokWithoutPosting(env, link.company_id, tokens) : null;
  if (noPosting) return state("Not connected", `${noPosting} ${again}`, 502);
  const profile = await fetchProfile(network, tokens.access);
  if ("error" in profile) {
    await revokeUnstored(env, network, tokens);
    return state("Not connected", `${profile.error} ${again}`, 502);
  }
  return store(env, ctx, link, owner, network, profile, tokens, undefined, (status, line) => state(status === 200 ? "Connected" : "Not connected", line, status));
}

/** The link taken (once), the account stored, a note and a log line. */
async function store(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  link: LinkRow,
  owner: Owner,
  network: SocialNetwork,
  profile: Profile,
  tokens: Tokens,
  pds: string | undefined,
  page: (status: number, line: string) => Response
): Promise<Response> {
  const label = NETWORK_LABEL[network];
  const now = Date.now();
  const taken = await env.DB.prepare(`UPDATE social_connect_link SET used_at = ? WHERE token_hash = ? AND used_at IS NULL RETURNING company_id`).bind(now, link.token_hash).first();
  // Another sign-in took the link a moment ago, or the founder lost the
  // company: these tokens are never stored (revoked: social.ts revokeUnstored)
  if (!taken) {
    await revokeUnstored(env, network, tokens);
    return page(410, "This link was used already: each works once. Ask your agent for a new one (connectSocial).");
  }
  // The grant and the owner again, as they are now
  const still = await linkOwner(env.DB, link);
  if (!still || still.ownerId !== owner.ownerId) {
    await revokeUnstored(env, network, tokens);
    return page(403, "The connection that made this link was revoked, or it lost access to the company.");
  }
  try {
    await saveAccount(env, link.company_id, network, { profile, tokens, pds, grantId: link.grant_id });
  } catch (e) {
    console.error("social account save failed", network, String((e as Error)?.name || "error").slice(0, 60));
    await env.DB.prepare(`UPDATE social_connect_link SET used_at = NULL WHERE token_hash = ? AND used_at = ?`).bind(link.token_hash, now).run().catch(() => {});
    return page(500, "Something went wrong on our side. Try again in a minute.");
  }
  const who = profile.handle ? `@${profile.handle}` : profile.name || "";
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(link.company_id)) as unknown as { mcpAccountNote(what: string): Promise<void> };
  ctx.waitUntil(
    stub.mcpAccountNote(`connected the company's ${label} account${who ? ` ${noteValue(who, 60)}` : ""} through a one-time link`).catch((e) => console.error("social note failed", String((e as Error)?.name || "error").slice(0, 60)))
  );
  ctx.waitUntil(
    env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(new Date(now).toISOString(), link.company_id, link.grant_id, still.clientName, "socialConnect", argsSummary({ network }), 1, Date.now() - now)
      .run()
      .catch((e) => console.error("social connect log failed", String(e).slice(0, 200)))
  );
  return page(200, `${label} is connected${who ? ` as ${who}` : ""}. Posts you approve go out from this account. You can close this tab.`);
}

// ---------- Meta: the Facebook Page choice, Meta's callbacks, media ----------

const PAGES_NAME = "social:facebook:pages";
const BOARDS_NAME = "social:pinterest:boards";
const choiceId = async (choice: string) => b64url(await sha256("social-page-choice:" + choice));

interface ChoiceRow {
  user_id: string;
  link_hash: string;
  company_id: string;
  owner_id: string;
  pages_enc: string;
}

/** Several Pages: a single-use choice for this founder and link (the Pages
 *  and their tokens sealed), and the page that asks which one. */
async function pagePicker(env: Env, network: SocialNetwork, link: LinkRow, owner: Owner, userId: string, pages: MetaPage[], ownerId: string): Promise<Response> {
  const choice = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const sealed = await seal(env.BETTER_AUTH_SECRET, link.company_id, PAGES_NAME, JSON.stringify(pages));
  await env.DB.prepare(
    `INSERT INTO social_page_choice (id, user_id, link_hash, company_id, network, owner_id, pages_enc, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(await choiceId(choice), userId, link.token_hash, link.company_id, network, ownerId, sealed, new Date(now).toISOString(), now + PAGE_CHOICE_TTL_MS)
    .run();
  return html(pagePickerHTML({ companyName: owner.companyName, pages: pages.map((p) => ({ id: p.id, name: p.name })), choice, minutes: PAGE_CHOICE_TTL_MS / 60_000 }));
}

/** Pinterest: the account is the board (account_id), the user its owner */
const boardProfile = (user: Profile, b: PinterestBoard): Profile => ({ id: b.id, handle: user.handle, name: b.name, ownerId: user.ownerId });

/** Pinterest with several boards: a single-use choice for this founder and
 *  link (the boards, who signed in and the tokens sealed), and the page
 *  that asks which board. */
async function boardPicker(env: Env, link: LinkRow, owner: Owner, userId: string, r: { boards: PinterestBoard[]; user: Profile; tokens: Tokens }): Promise<Response> {
  const choice = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const sealed = await seal(env.BETTER_AUTH_SECRET, link.company_id, BOARDS_NAME, JSON.stringify(r));
  await env.DB.prepare(
    `INSERT INTO social_page_choice (id, user_id, link_hash, company_id, network, owner_id, pages_enc, created_at, expires_at) VALUES (?, ?, ?, ?, 'pinterest', ?, ?, ?, ?)`
  )
    .bind(await choiceId(choice), userId, link.token_hash, link.company_id, String(r.user.ownerId || r.user.id), sealed, new Date(now).toISOString(), now + PAGE_CHOICE_TTL_MS)
    .run();
  return html(pagePickerHTML({ companyName: owner.companyName, pages: r.boards, choice, minutes: PAGE_CHOICE_TTL_MS / 60_000, network: "pinterest" }));
}

/** POST /connect/facebook/pick: the founder's Page, stored as the account
 *  (/connect/pinterest/pick: the board). */
async function pickPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, auth: Auth, network: "facebook" | "pinterest" = "facebook"): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  const state = (title: string, line: string, status: number) => {
    drop();
    return html(secretStateHTML(title, line), status);
  };
  const again = "Open the link from your agent again (it works 15 minutes), or ask for a new one (connectSocial).";
  if (request.method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return state("Not allowed", "This page only takes its own form.", 403);
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return state("Sign in", `Sign in to connect ${NETWORK_LABEL[network]}. ${again}`, 401);
  const body = await readCapped(request, 2048, 30_000);
  if ("error" in body) return state("Not connected", "That took too long, or was too much. Try again.", 400);
  const f = new URLSearchParams(body.text);
  const choice = String(f.get("choice") || "");
  const pageId = String(f.get("page") || "");
  const what = network === "pinterest" ? "board" : "Page";
  if (!/^[A-Za-z0-9_-]{43}$/.test(choice) || !/^\d{1,30}$/.test(pageId)) return state("Not connected", `Pick a ${what}.`, 400);
  const id = await choiceId(choice);
  const row = await env.DB.prepare(
    `SELECT user_id, link_hash, company_id, owner_id, pages_enc FROM social_page_choice WHERE id = ? AND user_id = ? AND network = ? AND expires_at > ?`
  )
    .bind(id, session.user.id, network, Date.now())
    .first<ChoiceRow>();
  if (!row) return state("Not connected", `This choice expired, was used, or isn't yours. ${again}`, 400);
  let pages: MetaPage[] = [];
  let pins: { boards: PinterestBoard[]; user: Profile; tokens: Tokens } | null = null;
  try {
    const opened = JSON.parse((await open(env.BETTER_AUTH_SECRET, row.company_id, network === "pinterest" ? BOARDS_NAME : PAGES_NAME, row.pages_enc)) || "[]");
    if (network === "pinterest") pins = opened;
    else pages = opened;
  } catch {}
  const chosen: { id: string; name: string } | undefined =
    network === "pinterest" ? (Array.isArray(pins?.boards) ? pins!.boards.find((b) => b?.id === pageId) : undefined) : Array.isArray(pages) ? pages.find((p) => p?.id === pageId) : undefined;
  if (!chosen) return state("Not connected", `That isn't one of the ${what}s listed. Go back and pick one.`, 400);
  // Single use: the choice goes, with its sealed tokens
  const taken = await env.DB.prepare(`DELETE FROM social_page_choice WHERE id = ? AND user_id = ? RETURNING id`).bind(id, session.user.id).first();
  if (!taken) return state("Not connected", `This choice was used already. ${again}`, 410);
  const link = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, network, expires_at, used_at FROM social_connect_link WHERE token_hash = ? AND network = ?`)
    .bind(row.link_hash, network)
    .first<LinkRow>();
  if (!link || link.used_at || link.company_id !== row.company_id) return state("Link used", "This link was used already: each works once. Ask your agent for a new one (connectSocial).", 410);
  if (Number(link.expires_at) <= Date.now()) return state("Link expired", "This link expired (they work 15 minutes). Ask your agent for a new one (connectSocial).", 410);
  const owner = await linkOwner(env.DB, link);
  if (!owner || owner.ownerId !== session.user.id) return state("Link revoked", "The connection that made this link was revoked, or it lost access to the company.", 403);
  const done = (status: number, line: string) => html(secretStateHTML(status === 200 ? "Connected" : "Not connected", line), status);
  if (network === "pinterest") return store(env, ctx, link, owner, network, boardProfile(pins!.user, chosen), pins!.tokens, undefined, done);
  return store(env, ctx, link, owner, "facebook", { id: chosen.id, name: chosen.name, ownerId: row.owner_id }, { access: (chosen as MetaPage).token }, undefined, done);
}

/** /connect/meta/...: Meta's deauthorize and data deletion callbacks (no
 *  session: the signed_request is the proof), a deletion's status page,
 *  and the media links. */
async function metaRoute(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  const plain = (title: string, line: string, status: number) => {
    drop();
    return new Response(secretStateHTML(title, line), { status, headers: SECRET_PAGE_HEADERS });
  };
  if (url.pathname.startsWith(META_MEDIA_PATH)) {
    drop();
    return handleMetaMedia(request, env, url);
  }
  if (url.pathname.startsWith(META_DELETION_PATH)) {
    if (request.method !== "GET" && request.method !== "HEAD") return plain("Not allowed", "Use GET.", 405);
    const code = url.pathname.slice(META_DELETION_PATH.length);
    const d = env.BETTER_AUTH_SECRET ? await readDeletionCode(env.BETTER_AUTH_SECRET, code) : null;
    if (!d) return plain("Unknown code", "This isn't a deletion confirmation code of ours.", 404);
    const names = d.networks.map((n) => META_LABEL[n]).join(" and ");
    const at = new Date(d.at).toISOString().slice(0, 16).replace("T", " ");
    return plain(
      "Deleted",
      `Confirmation code ${code}: on ${at} UTC we deleted the ${names} connections of that account (their tokens, ids and names) and any Page choice in progress. Posts already published, and the companies' records of them, aren't part of this.`,
      200
    );
  }
  const what = url.pathname.slice(META_PATH.length);
  if (what !== "deauthorize" && what !== "data-deletion") return plain("Not found", "Nothing here.", 404);
  if (request.method !== "POST") return plain("Not allowed", "Use POST.", 405);
  const body = await readCapped(request, 16 * 1024, 10_000);
  if ("error" in body) return Response.json({ error: "body too large or too slow" }, { status: 400 });
  const gone = await metaUserGone(env, new URLSearchParams(body.text).get("signed_request") || "");
  if (!gone) return Response.json({ error: "invalid signed_request" }, { status: 400 });
  console.log("meta user removed", what, gone.networks.join(","), gone.companies.length);
  for (const c of gone.companies) {
    const label = META_LABEL[c.network];
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.company_id)) as unknown as { mcpAccountNote(what: string): Promise<void> };
    ctx.waitUntil(
      stub
        .mcpAccountNote(`deleted the company's ${label} connection: ${label} said its account ${what === "deauthorize" ? "removed the app" : "asked for its data to be deleted"}`)
        .catch((e) => console.error("social note failed", String((e as Error)?.name || "error").slice(0, 60)))
    );
  }
  if (what === "deauthorize") return Response.json({ ok: true });
  const code = await deletionCode(env.BETTER_AUTH_SECRET, Date.now(), gone.networks);
  return Response.json({ url: `${url.origin}${META_DELETION_PATH}${code}`, confirmation_code: code });
}
