// connectSocial's one-time links and the networks' callbacks, on the brand's
// site (social.ts has the tools, the tokens and posting):
//
//   GET  /connect/<network>/<token>   the page: for the company's owner,
//                                     signed in (else a sign-in link back
//                                     here); opening it uses nothing
//   POST /connect/<network>/<token>   LinkedIn, X: a sign-in state (10
//                                     minutes, single use, bound to the
//                                     signed-in founder and the link; PKCE
//                                     S256 for X), then off to the network.
//                                     Bluesky: the handle and app password,
//                                     checked with Bluesky first (a typo
//                                     doesn't spend the link)
//   GET  /connect/<network>/callback  the network sends the founder back:
//                                     the state taken (only by the founder
//                                     it was made for), the code exchanged
//                                     with the exact redirect URI, who
//                                     signed in asked, the link used, the
//                                     account stored (social.ts saveAccount)
//
// The redirect URI is https://<brand site>/connect/<network>/callback, on
// the host the founder opened the link on: openpolsia.com and firmkit.cc
// (the URIs registered with each network's app). The link is the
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
import { googleSignInRedirect, type Auth } from "./auth";
import { argsSummary } from "./mcp";
import { liveGrant } from "./mcp-oauth";
import { readCapped } from "./mcp-secret";
import { noteValue } from "./mcp-tools";
import { siteBrandOf } from "./brand";
import { b64url, sha256 } from "./encode";
import { SECRET_PAGE_HEADERS, secretStateHTML } from "./pages/mcp-secret";
import { connectFormHTML, connectSignInHTML, pagePickerHTML } from "./pages/social-connect";
import { open, seal } from "./secrets";
import {
  META_DELETION_PATH,
  META_FORM_ORIGINS,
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
  X_API,
  blueskyHandle,
  blueskyLogin,
  connectLinkHash,
  exchangeCode,
  fetchProfile,
  isConnectToken,
  isSocialNetwork,
  notAvailable,
  saveAccount,
  socialAvailable,
  type Profile,
  type SocialNetwork,
  type Tokens
} from "./social";
import type { Env } from "./types";

export { SOCIAL_CONNECT_PATH };

/** Where each network's sign-in is (the page's form may go on there) */
const AUTHORIZE_ORIGINS: Record<"linkedin" | "x", string> = { linkedin: "https://www.linkedin.com", x: "https://x.com https://twitter.com" };

function headersFor(network: SocialNetwork): Record<string, string> {
  const extra = network === "bluesky" ? "" : " " + (isMetaNetwork(network) ? META_FORM_ORIGINS[network] : AUTHORIZE_ORIGINS[network]);
  return { ...SECRET_PAGE_HEADERS, "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace("form-action 'self'", `form-action 'self'${extra}`) };
}
const html = (network: SocialNetwork, body: string, status = 200) => new Response(body, { status, headers: headersFor(network) });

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
  if (network === "facebook" && m[2] === "pick") return pickPage(request, env, ctx, auth);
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
    return html(network, secretStateHTML(title, line), status);
  };
  if (!read && method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  // A page on another site never posts here
  const site = request.headers.get("sec-fetch-site");
  if (!read && site && site !== "same-origin") return state("Not allowed", "This link only takes its own page's button.", 403);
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

  // The owner only, signed in
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session || session.user.id !== owner.ownerId) {
    drop();
    if (read && url.searchParams.get("signin") === "1") {
      const go = await googleSignInRedirect(auth, request, url.pathname).catch(() => null);
      if (go) return go;
    }
    return html(network, connectSignInHTML({ label, companyName: owner.companyName, signedInAs: session ? String(session.user.email || "") : undefined }), session ? 403 : 401);
  }
  const form = (status: number, error?: string, handle?: string) =>
    html(
      network,
      connectFormHTML({ network, label, companyName: owner.companyName, ownerEmail: owner.ownerEmail, minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000), error, handle }),
      status
    );
  if (read) return form(200);

  if (network === "bluesky") {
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

  // LinkedIn, X: a sign-in state for this founder and link, then the network
  drop();
  const st = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = network === "x" ? b64url(crypto.getRandomValues(new Uint8Array(48))) : null;
  const redirectUri = callbackUri(origin, network);
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO social_oauth_state (id, user_id, link_hash, network, verifier, redirect_uri, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await stateId(st), session.user.id, hash, network, verifier, redirectUri, new Date(now).toISOString(), now + OAUTH_STATE_TTL_MS)
    .run();
  if (isMetaNetwork(network)) {
    return new Response(null, { status: 303, headers: { Location: metaAuthorizeUrl(env, network, redirectUri, st), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  const q =
    network === "linkedin"
      ? new URLSearchParams({ response_type: "code", client_id: env.LINKEDIN_CLIENT_ID!, redirect_uri: redirectUri, state: st, scope: SOCIAL_SCOPES.linkedin })
      : new URLSearchParams({
          response_type: "code",
          client_id: env.X_CLIENT_ID!,
          redirect_uri: redirectUri,
          state: st,
          scope: SOCIAL_SCOPES.x,
          code_challenge: b64url(await sha256(verifier!)),
          code_challenge_method: "S256"
        });
  return new Response(null, { status: 303, headers: { Location: `${network === "linkedin" ? LINKEDIN.authorize : X_API.authorize}?${q}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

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
  const state = (title: string, line: string, status: number) => html(network, secretStateHTML(title, line), status);
  const again = "Open the link from your agent again (it works 15 minutes), or ask for a new one (connectSocial).";
  if (network === "bluesky") return state("Unknown link", "This isn't a connect link.", 404);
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
  const tokens = await exchangeCode(env, network as "linkedin" | "x", code, row.redirect_uri, row.verifier);
  if ("error" in tokens) return state("Not connected", `${tokens.error} ${again}`, 502);
  const profile = await fetchProfile(network as "linkedin" | "x", tokens.access);
  if ("error" in profile) return state("Not connected", `${profile.error} ${again}`, 502);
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
  if (!taken) return page(410, "This link was used already: each works once. Ask your agent for a new one (connectSocial).");
  // The grant and the owner again, as they are now
  const still = await linkOwner(env.DB, link);
  if (!still || still.ownerId !== owner.ownerId) return page(403, "The connection that made this link was revoked, or it lost access to the company.");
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
  return html(network, pagePickerHTML({ companyName: owner.companyName, pages: pages.map((p) => ({ id: p.id, name: p.name })), choice, minutes: PAGE_CHOICE_TTL_MS / 60_000 }));
}

/** POST /connect/facebook/pick: the founder's Page, stored as the account. */
async function pickPage(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, auth: Auth): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  const state = (title: string, line: string, status: number) => {
    drop();
    return html("facebook", secretStateHTML(title, line), status);
  };
  const again = "Open the link from your agent again (it works 15 minutes), or ask for a new one (connectSocial).";
  if (request.method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return state("Not allowed", "This page only takes its own form.", 403);
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return state("Sign in", `Sign in to connect Facebook. ${again}`, 401);
  const body = await readCapped(request, 2048, 30_000);
  if ("error" in body) return state("Not connected", "That took too long, or was too much. Try again.", 400);
  const f = new URLSearchParams(body.text);
  const choice = String(f.get("choice") || "");
  const pageId = String(f.get("page") || "");
  if (!/^[A-Za-z0-9_-]{43}$/.test(choice) || !/^\d{1,30}$/.test(pageId)) return state("Not connected", "Pick a Page.", 400);
  const id = await choiceId(choice);
  const row = await env.DB.prepare(
    `SELECT user_id, link_hash, company_id, owner_id, pages_enc FROM social_page_choice WHERE id = ? AND user_id = ? AND network = 'facebook' AND expires_at > ?`
  )
    .bind(id, session.user.id, Date.now())
    .first<ChoiceRow>();
  if (!row) return state("Not connected", `This choice expired, was used, or isn't yours. ${again}`, 400);
  let pages: MetaPage[] = [];
  try {
    pages = JSON.parse((await open(env.BETTER_AUTH_SECRET, row.company_id, PAGES_NAME, row.pages_enc)) || "[]");
  } catch {}
  const chosen = Array.isArray(pages) ? pages.find((p) => p?.id === pageId) : undefined;
  if (!chosen) return state("Not connected", "That isn't one of the Pages listed. Go back and pick one.", 400);
  // Single use: the choice goes, with its sealed tokens
  const taken = await env.DB.prepare(`DELETE FROM social_page_choice WHERE id = ? AND user_id = ? RETURNING id`).bind(id, session.user.id).first();
  if (!taken) return state("Not connected", `This choice was used already. ${again}`, 410);
  const link = await env.DB.prepare(`SELECT token_hash, grant_id, company_id, network, expires_at, used_at FROM social_connect_link WHERE token_hash = ? AND network = 'facebook'`)
    .bind(row.link_hash)
    .first<LinkRow>();
  if (!link || link.used_at || link.company_id !== row.company_id) return state("Link used", "This link was used already: each works once. Ask your agent for a new one (connectSocial).", 410);
  const owner = await linkOwner(env.DB, link);
  if (!owner || owner.ownerId !== session.user.id) return state("Link revoked", "The connection that made this link was revoked, or it lost access to the company.", 403);
  return store(env, ctx, link, owner, "facebook", { id: chosen.id, name: chosen.name, ownerId: row.owner_id }, { access: chosen.token }, undefined, (status, line) =>
    html("facebook", secretStateHTML(status === 200 ? "Connected" : "Not connected", line), status)
  );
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
    return plain("Deleted", `Confirmation code ${code}: everything OpenPolsia stored for that ${names} account (the connection's tokens, its id and name) was deleted on ${at} UTC.`, 200);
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
