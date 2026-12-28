// Claude's "Auto-connect" for a company's team: POST /oauth/token with
// grant_type urn:ietf:params:oauth:grant-type:jwt-bearer. Claude signs, for
// one colleague at a time, an identity assertion (an ID-JAG), and gets an
// access token here without a sign-in page. MCP Enterprise-Managed
// Authorization (ext-auth, 2026-07-28), draft-ietf-oauth-identity-assertion-
// authz-grant-06, RFC 7523; Claude's side: claude.com/docs/connectors/
// building/enterprise-managed-auth. Who may come in is the company owner's
// choice (platform/claude-org.ts). Off while EMA_FROM is empty: the grant is
// then neither advertised nor taken.
//
// In this order, each one needed: one assertion from Claude's own client; its
// type, alg and key id; an issuer URL some company here trusts, exactly; the
// signature with a key that issuer publishes itself; aud = this host's issuer;
// client_id = the client asking; not expired, not from the future, short-
// lived; resource = this host's /mcp; its jti never used before. Only then
// the person: an address on the domain that company has shown to control.
//
// What comes out reaches that one company and nothing of the person's own
// account (isAutoGrant, mcp-oauth.ts isBoundGrant; autoRefuses below), for an
// hour, without a refresh token, and every call asks again whether it still
// holds (autoConnectHolds).
//
// Errors: invalid_grant (or invalid_target for the resource parameter)
// without saying which check failed, in the log for us. access_denied, only
// once the assertion proved genuine, says why in a few words: Claude shows
// that to the organisation's admin who tests the connection.
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from "jose";
import { CLAUDE_CLIENT_ID } from "./client-ids";
import { AUTO_CLIENT_ID, autoConnectHolds, autoConnectOn, blockKeys, cleanIssuer, isAutoGrant, isBlocked, issuerKnown, issuerShort, trustsOf, type TrustOf } from "../platform/claude-org";
import { isSharing, refusedBySharing } from "../capabilities/payments/stripe-sharing";
import { ipLimitKey } from "../capabilities/git/repos-host";
import { recordAudit } from "../platform/audit";
import { brandOfHost } from "../platform/brand";
import { reserveDailyLimit } from "../platform/caps";
import { attestText, customerDataSince } from "../platform/customer-data";
import { sha256Hex } from "../platform/encode";
import { JOIN_SHARES, personalScope } from "../capabilities/social/personal";
import { SEATS_SQL, companyMembersMax, roleOf } from "../platform/members";
import { readCapped } from "../platform/net-guard";
import type { Env } from "../platform/types";
import { MCP_SCOPE } from "./grants";
import { companyDo } from "../platform/company-region";

export { AUTO_CLIENT_ID, autoConnectHolds, autoConnectOn, isAutoGrant };

export const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** What the server metadata adds while it is on: RFC 8414's grant type and
 *  the MCP extension's signal (ID-JAG draft 7.2) */
export const ID_JAG_PROFILE = "urn:ietf:params:oauth:grant-profile:id-jag";

export { CLAUDE_CLIENT_ID };

const ALGS = ["ES256", "RS256"];
const TYP = "oauth-id-jag+jwt";
/** Clock skew, seconds */
const SKEW_S = 60;
/** The longest an assertion may live, seconds (Claude's: 45) */
const MAX_LIFE_S = 300;
const ASSERTION_MAX = 6000;
/** A minute: from one address (Claude asks for all its customers from a few),
 *  and as many apart for issuers nobody here trusts, so those don't use it up;
 *  for one issuer from one address; genuine ones of one issuer */
const PER_IP = 600;
const PER_ISSUER_IP = 120;
const PER_ISSUER = 300;
/** New accounts a company's auto-connect makes a day */
const NEW_PEOPLE_PER_DAY = 500;

// ---------- The issuer's keys ----------

const KEYS_MAX_BYTES = 64 * 1024;
const KEYS_TIMEOUT_MS = 5000;
/** Kept as long as the issuer says, within these */
const KEYS_MIN_MS = 60_000;
const KEYS_MAX_MS = 3600_000;
/** An unknown key id asks for them again, not more often than this */
export const KEYS_COOLDOWN_MS = 60_000;
/** ... nor after a failure */
const KEYS_RETRY_MS = 10_000;

interface Keys {
  keys: JWK[];
  at: number;
  until: number;
}
const keyCache = new Map<string, Keys>();
const loading = new Map<string, Promise<Keys | null>>();
/** (the checks) */
export const forgetIssuerKeys = () => (keyCache.clear(), loading.clear());

/** A JSON document of the issuer's own: no redirects at all, 64 KB, 5 seconds */
async function issuerJson(url: string): Promise<{ body: Record<string, unknown>; maxAge: number | null }> {
  const res = await fetch(url, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(KEYS_TIMEOUT_MS) });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`status ${res.status}`);
  }
  const body = JSON.parse(new TextDecoder().decode(await readCapped(res, KEYS_MAX_BYTES)));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  const cc = res.headers.get("cache-control") || "";
  const age = cc.match(/(?:^|[\s,])max-age=(\d{1,9})/i);
  return { body, maxAge: /no-store|no-cache/i.test(cc) ? 0 : age ? Number(age[1]) * 1000 : null };
}

/** The issuer's key set, through its own discovery document. The document
 *  must name exactly this issuer, and its keys must be on the same host. */
async function fetchKeys(issuer: string, now: number): Promise<Keys> {
  const meta = await issuerJson(`${issuer}/.well-known/openid-configuration`);
  if (meta.body.issuer !== issuer) throw new Error("the document is another issuer's");
  const uri = typeof meta.body.jwks_uri === "string" ? meta.body.jwks_uri : "";
  const u = new URL(uri);
  if (u.protocol !== "https:" || u.host !== new URL(issuer).host || u.username || u.password || u.hash) throw new Error("the keys are on another host");
  const set = await issuerJson(u.href);
  const keys = Array.isArray(set.body.keys) ? (set.body.keys as JWK[]).slice(0, 50).filter((k) => k && typeof k === "object" && typeof k.kid === "string") : [];
  const age = Math.min(meta.maxAge ?? KEYS_MAX_MS, set.maxAge ?? KEYS_MAX_MS);
  return { keys, at: now, until: now + Math.max(KEYS_MIN_MS, Math.min(KEYS_MAX_MS, age)) };
}

/** Fetched once at a time per issuer, in this isolate. A failure keeps the
 *  keys we had as long as they were good, and waits before the next try. */
function loadKeys(issuer: string, now: number): Promise<Keys | null> {
  const busy = loading.get(issuer);
  if (busy) return busy;
  const p = fetchKeys(issuer, now)
    .catch((e) => {
      console.error("auto-connect: issuer keys not read", issuerShort(issuer), String((e as Error)?.message || e).slice(0, 120));
      const had = keyCache.get(issuer);
      return had && had.until > now ? { ...had, at: now } : { keys: [], at: now, until: now + KEYS_RETRY_MS };
    })
    .then((k) => {
      if (keyCache.size >= 500) keyCache.delete(keyCache.keys().next().value!);
      keyCache.set(issuer, k);
      return k;
    })
    .finally(() => loading.delete(issuer));
  loading.set(issuer, p);
  return p;
}

/** The one key this header names, of the kind its alg needs; never a key or
 *  an address from the assertion itself */
function keyOf(k: Keys | null, kid: string, alg: string): JWK | null {
  const fit = (k?.keys ?? []).filter((j) => j.kid === kid);
  if (fit.length !== 1) return null;
  const [j] = fit;
  if ((j.use !== undefined && j.use !== "sig") || (j.alg !== undefined && j.alg !== alg) || j.d !== undefined) return null;
  if (alg === "ES256") return j.kty === "EC" && j.crv === "P-256" ? j : null;
  // (2048 bits and up: 342 base64url characters)
  return j.kty === "RSA" && typeof j.n === "string" && j.n.length >= 342 ? j : null;
}

async function issuerKey(issuer: string, kid: string, alg: string, now = Date.now()): Promise<JWK | null> {
  let k = keyCache.get(issuer) ?? null;
  if (!k || k.until <= now) k = await loadKeys(issuer, now);
  else if (!k.keys.some((j) => j.kid === kid) && now - k.at >= KEYS_COOLDOWN_MS) k = await loadKeys(issuer, now);
  return keyOf(k, kid, alg);
}

// ---------- The assertion ----------

class Refused extends Error {
  constructor(
    /** For our log only */
    readonly why: string,
    readonly code: "invalid_grant" | "invalid_target" | "invalid_client" | "invalid_request" | "slow_down" = "invalid_grant"
  ) {
    super(why);
  }
}
/** The assertion is genuine, but this person can't come in: told to Claude */
class Denied extends Error {}

const refuse = (why: string, code?: Refused["code"]): never => {
  throw new Refused(why, code);
};
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The same resource as ours: a trailing slash, the host's letters and a
 *  default port don't count (Claude's docs, Resource); a query does */
function isResource(v: unknown, resource: string): boolean {
  if (typeof v !== "string" || v.length > 500 || v.includes("#") || v.includes("?")) return false;
  try {
    const u = new URL(v);
    return !u.username && !u.password && (u.origin + u.pathname).replace(/\/$/, "") === resource;
  } catch {
    return false;
  }
}

interface Asserted {
  issuer: string;
  email: string;
  domain: string;
  tenant: string | null;
  /** The companies that trust this issuer */
  trusts: Awaited<ReturnType<typeof trustsOf>>;
}

/** Every check of the assertion, in the order of the top; its jti is used up
 *  by this. Throws Refused. */
async function checkAssertion(env: Env, request: Request, jwt: string, o: { issuer: string; resource: string; clientId: string }): Promise<Asserted> {
  const db = env.DB;
  // What it says, before anything is known about it
  let header: ReturnType<typeof decodeProtectedHeader>;
  let said: JWTPayload & Record<string, unknown>;
  try {
    header = decodeProtectedHeader(jwt);
    said = decodeJwt(jwt);
  } catch {
    return refuse("not a JWT");
  }
  if (typeof header.typ !== "string" || header.typ.toLowerCase() !== TYP) refuse("typ");
  const alg = typeof header.alg === "string" && ALGS.includes(header.alg) ? header.alg : refuse("alg");
  if (header.crit !== undefined) refuse("crit");
  const kid = typeof header.kid === "string" && header.kid && header.kid.length <= 200 ? header.kid : refuse("kid missing");
  const iss = cleanIssuer(said.iss) === said.iss ? (said.iss as string) : refuse("iss: not a Claude organisation");

  // Our own cheap limits, before the database and the issuer are asked more
  const minute = new Date().toISOString().slice(11, 16);
  const ip = request.headers.get("cf-connecting-ip");
  if (!(await reserveDailyLimit(db, `${await ipLimitKey(ip, (await issuerKnown(db, iss)) ? "ema_ip" : "ema_ip_other")}:${minute}`, PER_IP))) refuse("too many from this address", "slow_down");
  const trusts = await trustsOf(env, iss, typeof said.email === "string" ? said.email.slice(said.email.lastIndexOf("@") + 1).trim().toLowerCase().slice(0, 200) : "");
  if (!trusts.length) refuse("iss: no company trusts it");
  if (!(await reserveDailyLimit(db, `${await ipLimitKey(`${ip}|${iss}`, "ema_iss_ip")}:${minute}`, PER_ISSUER_IP))) refuse("too many for this issuer from this address", "slow_down");

  const jwk = (await issuerKey(iss, kid, alg)) ?? refuse("no such key at the issuer");
  let c: JWTPayload & Record<string, unknown>;
  try {
    // (aud: compared below, jose takes any one of a list)
    c = (await jwtVerify(jwt, await importJWK(jwk, alg), { algorithms: [alg], typ: TYP, issuer: iss, audience: o.issuer, clockTolerance: SKEW_S, requiredClaims: ["iss", "sub", "aud", "exp", "iat", "jti"] })).payload;
  } catch (e) {
    return refuse(`signature or claims: ${String((e as { code?: string })?.code || (e as Error)?.message).slice(0, 60)} ${String((e as { claim?: string })?.claim || "")}`);
  }
  const aud = Array.isArray(c.aud) ? (c.aud.length === 1 ? c.aud[0] : null) : c.aud;
  if (aud !== o.issuer) refuse("aud");
  if (c.client_id !== o.clientId) refuse("client_id");
  if (typeof c.sub !== "string" || !c.sub) refuse("sub");
  const now = Math.floor(Date.now() / 1000);
  const exp = isInt(c.exp) ? c.exp : refuse("exp");
  const iat = isInt(c.iat) ? c.iat : refuse("iat");
  if (exp <= now - SKEW_S || iat > now + SKEW_S || exp <= iat) refuse("time");
  if (exp - iat > MAX_LIFE_S || exp > now + MAX_LIFE_S + SKEW_S) refuse("it lives too long");
  const named = Array.isArray(c.resource) ? c.resource : [c.resource];
  if (!named.length || named.length > 5 || !named.every((r) => isResource(r, o.resource))) refuse("resource claim");
  const jti = typeof c.jti === "string" && c.jti && c.jti.length <= 200 ? c.jti : refuse("jti");

  // Used once: the row is the proof, for as long as the assertion could pass
  const used = await db
    .prepare(`INSERT OR IGNORE INTO claude_org_jti (id, expires_at) VALUES (?, ?)`)
    .bind(await sha256Hex(`ema-jti:${iss}\n${jti}`), (exp + SKEW_S + 60) * 1000)
    .run();
  if (Number(used.meta?.changes) !== 1) refuse("jti used before");
  // Genuine: what one organisation may ask a minute
  if (!(await reserveDailyLimit(db, `ema_iss:${await sha256Hex(iss)}:${minute}`, PER_ISSUER))) refuse("too many of this issuer", "slow_down");

  const email = typeof c.email === "string" ? c.email.trim().toLowerCase() : "";
  if (!/^[^\s@<>(),;:"\[\]\\]{1,64}@[a-z0-9.-]{1,190}$/.test(email) || /[^\x21-\x7e]/.test(email) || c.email_verified === false) refuse("email");
  const tenant = c.aud_tenant === undefined || c.aud_tenant === null || c.aud_tenant === "" ? null : typeof c.aud_tenant === "string" ? c.aud_tenant : refuse("aud_tenant");
  return { issuer: iss, email, domain: email.slice(email.lastIndexOf("@") + 1), tenant, trusts };
}

// ---------- The person ----------

type Company = TrustOf;

const userByEmail = async (db: D1Database, email: string): Promise<{ id: string } | null> =>
  (await db.prepare(`SELECT id FROM "user" WHERE email = ?`).bind(email).first<{ id: string }>()) ?? (await db.prepare(`SELECT id FROM "user" WHERE lower(email) = ? LIMIT 1`).bind(email).first<{ id: string }>());

/** In the team already, with the role they have; else a new member now. The
 *  account: the one of this address, or a new one that nobody can sign in to
 *  but by proving the address (no password, session, provider or passkey; the
 *  address counts as verified, so that a later Google, Microsoft or emailed
 *  sign-in opens this same account: auth.ts). */
async function personIn(env: Env, t: Company, email: string, brandId: string): Promise<{ userId: string; joined: boolean }> {
  const db = env.DB;
  const known = await userByEmail(db, email);
  if (known && (await roleOf(db, t.company_id, known.id))) return { userId: known.id, joined: false };
  if (await isBlocked(db, t.company_id, email)) throw new Denied(`${email} left ${t.name} or was removed. An admin there can let them back in.`);
  if (await isSharing(db, t.company_id)) throw new Denied(`Nobody can join ${t.name} until it has its own Stripe account: its payments run on its owner's own now (setupPayments with own).`);
  const now = new Date().toISOString();
  let userId = known?.id ?? null;
  let made = false;
  if (!userId) {
    if (!(await reserveDailyLimit(db, `ema_new:${t.company_id}`, NEW_PEOPLE_PER_DAY))) throw new Denied(`Too many new people for ${t.name} today. Try again tomorrow.`);
    const id = crypto.randomUUID();
    const r = await db
      .prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, ?)`)
      .bind(id, email.split("@")[0].slice(0, 100), email, now, now, brandId)
      .run();
    made = Number(r.meta?.changes) > 0;
    userId = made ? id : ((await userByEmail(db, email))?.id ?? null);
    if (!userId) throw new Error("no user");
  }
  // One statement: still trusted, still not blocked, a seat free, once
  const joined = await db
    .prepare(
      `INSERT OR IGNORE INTO company_member (company_id, user_id, role, invited_by, created_at)
       SELECT ?1, ?2, 'member', ?3, ?4
        WHERE EXISTS (SELECT 1 FROM claude_org_trust t JOIN "company" c ON c.id = t.company_id WHERE t.id = ?5 AND t.off_at IS NULL AND c.user_id = t.set_by AND c.user_id != ?2)
          AND NOT EXISTS (SELECT 1 FROM team_block WHERE company_id = ?1 AND person IN (?8, ?9))
          AND ${SEATS_SQL("?1", "?7", "?2")} < ?6`
    )
    .bind(t.company_id, userId, t.set_by, now, t.id, await companyMembersMax(db, t.company_id), Date.now(), ...(await blockKeys(t.company_id, email)))
    .run()
    .then((r) => Number(r.meta?.changes) > 0)
    .catch((e) => {
      if (refusedBySharing(e)) return false;
      throw e;
    });
  if (joined) return { userId, joined: true };
  // (another request of theirs was first)
  if (await roleOf(db, t.company_id, userId)) return { userId, joined: false };
  // Nothing of them stays behind
  if (made) await db.prepare(`DELETE FROM "user" WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM company_member WHERE user_id = ?1) AND NOT EXISTS (SELECT 1 FROM "session" WHERE "userId" = ?1)`).bind(userId).run().catch(() => {});
  throw new Denied(`${t.name} is full: its owner or an admin makes room first.`);
}

/** The person's one connection by this trust: the live one, or a new one */
async function grantOf(db: D1Database, t: Company, userId: string, joined: boolean): Promise<{ id: string; fresh: boolean }> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO claude_org_person (trust_id, user_id, company_id, joined, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)`).bind(t.id, userId, t.company_id, joined ? 1 : 0, now, now),
    db.prepare(`UPDATE claude_org_person SET last_at = ?1, joined = MAX(joined, ?4) WHERE trust_id = ?2 AND user_id = ?3`).bind(now, t.id, userId, joined ? 1 : 0),
    db
      .prepare(`UPDATE claude_org_person SET grant_id = ?1 WHERE trust_id = ?2 AND user_id = ?3 AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.id = claude_org_person.grant_id AND g.revoked_at IS NULL AND g.company_id = ?4)`)
      .bind(id, t.id, userId, t.company_id),
    db
      .prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL WHERE EXISTS (SELECT 1 FROM claude_org_person WHERE grant_id = ?1)`)
      .bind(id, userId, t.company_id, MCP_SCOPE, AUTO_CLIENT_ID, `Claude (auto-connect, ${t.slug})`, now)
  ]);
  const row = await db.prepare(`SELECT grant_id FROM claude_org_person WHERE trust_id = ? AND user_id = ?`).bind(t.id, userId).first<{ grant_id: string | null }>();
  if (!row?.grant_id) throw new Error("no grant");
  return { id: row.grant_id, fresh: row.grant_id === id };
}

/** A company that holds customer data (customer-data.ts): the owner ticked,
 *  when they turned this on, that the team's Claude is covered by a DPA. That
 *  is this connection's tick too, with the owner's name and the time they gave
 *  it, so it runs out with it; then the person is asked as any other. */
async function carryAttestation(db: D1Database, t: Company, grantId: string): Promise<void> {
  if (!t.attested_at || !(await customerDataSince(db, t.company_id))) return;
  await db
    .prepare(
      `INSERT INTO ai_attestation (at, company_id, grant_id, user_id, client_name, text, via)
       SELECT ?1, ?2, ?3, ?4, 'Claude (auto-connect)', ?5, 'auto-connect' WHERE NOT EXISTS (SELECT 1 FROM ai_attestation WHERE grant_id = ?3 AND company_id = ?2 AND at >= ?1)`
    )
    .bind(t.attested_at, t.company_id, grantId, t.set_by, attestText(t.name))
    .run();
}

// ---------- The endpoint ----------

export interface Issued {
  grantId: string;
  clientId: string;
  /** A new connection (not the person's live one again) */
  fresh?: boolean;
}

/** The jwt-bearer grant: the connection to give an access token for
 *  (mcp-oauth.ts makes it), or the error to answer. */
export async function autoConnect(request: Request, env: Env, p: URLSearchParams, o: { issuer: string; resource: string }): Promise<Issued | { error: string; description: string; status: number }> {
  const db = env.DB;
  let who = "";
  try {
    if (["client_id", "assertion", "resource"].some((k) => p.getAll(k).length > 1)) refuse("a parameter twice", "invalid_request");
    // Claude is a public client here: what proves it is the assertion, signed
    // for it. A secret or another way to authenticate is another client
    if (p.get("client_id") !== CLAUDE_CLIENT_ID || p.has("client_secret") || p.has("client_assertion") || request.headers.has("authorization")) refuse("client", "invalid_client");
    if (p.has("resource") && !isResource(p.get("resource"), o.resource)) refuse("resource parameter", "invalid_target");
    const jwt = p.get("assertion") || "";
    if (!jwt || jwt.length > ASSERTION_MAX) refuse("no assertion, or too large", "invalid_request");
    // (for our log: the organisation it says, not checked yet)
    try {
      who = issuerShort(cleanIssuer(decodeJwt(jwt).iss) ?? "");
    } catch {}
    const a = await checkAssertion(env, request, jwt, { ...o, clientId: CLAUDE_CLIENT_ID });

    // The one company: this organisation and this address's domain (a pair is
    // one company's); a tenant ID, if the admin gave one, must be its own
    const t = a.trusts.find((x) => x.domain === a.domain);
    if (a.tenant !== null && !a.trusts.some((x) => (x.company_id === a.tenant || x.slug === a.tenant) && (!t || x.id === t.id))) refuse("aud_tenant: another company");
    const brand = brandOfHost(new URL(o.issuer).hostname);
    if (!t) throw new Denied(`No company on ${brand.name} lets this Claude organisation in for addresses at ${a.domain}.`);
    // (the domain's proof: at the last check outside, and in what we keep)
    if (t.late) throw new Denied(`Paused until we've checked the DNS of ${t.domain} again. Then it goes on by itself: try again later.`);
    if (t.suspended) throw new Denied(`Paused: ${t.domain} isn't shown to be ${t.name}'s right now. Its owner sees what to do on the company's page.`);
    const { userId, joined } = await personIn(env, t, a.email, brand.id);
    const grant = await grantOf(db, t, userId, joined);
    await carryAttestation(db, t, grant.id);
    if (joined || grant.fresh) {
      const detail = { claudeOrganisation: a.issuer, ...(joined ? { role: "member" } : {}) };
      await recordAudit(db, { companyId: t.company_id, kind: "user", actorId: userId, label: a.email, via: "Claude", signedIn: "auto-connect", action: joined ? "autoConnect.join" : "autoConnect.connect", detail: JSON.stringify(detail) });
    }
    if (joined) {
      const stub = companyDo(env, t.company_id) as unknown as { teamNote(text: string): Promise<void> };
      await stub.teamNote(`${a.email} joined as a member, through the Claude organisation ${issuerShort(a.issuer)}.`).catch((e) => console.log("team note failed", String(e).slice(0, 120)));
    }
    return { grantId: grant.id, clientId: CLAUDE_CLIENT_ID, fresh: grant.fresh };
  } catch (e) {
    if (e instanceof Denied) {
      console.log(JSON.stringify({ autoConnect: "denied", org: who, why: e.message.replace(/\S+@/g, "…@").slice(0, 160) }));
      return { error: "access_denied", description: e.message, status: 400 };
    }
    if (e instanceof Refused) {
      console.log(JSON.stringify({ autoConnect: "refused", org: who, why: e.why.slice(0, 160) }));
      if (e.code === "slow_down") return { error: "temporarily_unavailable", description: "Too many requests. Try again in a minute.", status: 429 };
      if (e.code === "invalid_client") return { error: e.code, description: "Only Claude's own client can use this grant.", status: 401 };
      if (e.code === "invalid_target") return { error: e.code, description: `Tokens here are only for ${o.resource}`, status: 400 };
      return { error: e.code, description: e.code === "invalid_request" ? "Send one assertion." : "The assertion isn't valid here.", status: 400 };
    }
    // The database or the like: nothing was given
    console.error("auto-connect failed", String((e as Error)?.message || e).slice(0, 200));
    return { error: "temporarily_unavailable", description: "This couldn't be checked right now. Try again in a minute.", status: 503 };
  }
}

// ---------- What such a connection may do ----------

/** The account tools it gets, on its one company. All others are the
 *  person's own account: their other companies, wallet and card, connections,
 *  tokens, export, deletion, domains, ideas, the confirm-in-chat switch. An
 *  allowlist: a tool added later is refused. */
export const AUTO_ACCOUNT_TOOLS: readonly string[] = ["listCompanies", "switchCompany", "members"];
/** The company tools it gets, as the person's role there allows. An allowlist
 *  too: a new tool is closed here until someone puts it in this list or the
 *  next one (claude-auto-connect-test fails until then). */
export const AUTO_COMPANY_TOOLS: ReadonlySet<string> = new Set([
  // Reading
  "whoami", "readFile", "listApps", "appLogs", "appEmailLog", "appUsage", "appScriptRuns", "queryAppDb", "testApp", "screenshotPage", "getAnalytics", "shareLinks", "listTasks", "listCards", "repoHistory", "repoCloneLink", "stripeStatus", "stripeEvents", "stripeRead", "listSecrets", "listTrash", "listRepos",
  "domainSteps", "domainProbe", "checkDomain", "mailDomainStatus", "listMailRoutes", "listFiles", "fileLink", "listSocialAccounts", "listPosts", "postEngagement", "socialInbox", "listSubscribers", "listMail", "readMail", "businessFit", "readSkill", "overview", "companyLog", "pendingApprovals",
  // The work
  "testAppWrite", "callApp", "uploadLink", "uploadFiles", "writeFile", "editFile", "bash", "bashWrite", "deployApp", "runAppScript", "runAppCron", "importAppData", "createRepo", "commitFolder", "restoreFromRepo", "importRepo", "deleteApp", "deleteDocuments", "restoreFromTrash", "copyFile", "deleteFile",
  "stripeTestEvent", "proposeCard", "replySocial", "sendMail", "draftReply", "markNoReply", "draftNewsletter", "sendToList", "uploadSecretLink",
  // An admin's
  "promoteApp", "rollbackApp", "decideCard", "deleteSecret", "moveSecret", "cancelSecretLink", "assignDomain", "updateCompany", "setAppEnabled", "setupDomain", "removeDomain", "setupMailDomain", "testMailDomain", "removeMailDomain", "setMailRoute", "removeMailRoute", "setReplyCopy", "restoreAppDb", "deleteRepo", "setRepoPublic", "deleteSignups", "stripeBranding",
  "connectSocial", "pickSocialAccount", "connectUnipile", "inviteSocial", "disconnectSocial", "deletePost", "reschedulePost",
  // Only a confirm link for the owner (live Stripe, a rule), or looking
  "stripeWrite", "stripeRule", "postRule", "phone", "phoneNumber", "phoneCompliance", "ads", "adCampaign"
]);
/** ... and the ones it doesn't get, decided: they reach the person's other
 *  companies (socialLink, and connectSocial's panel that makes one), leave something that works on without the
 *  connection (a repo's push link), or are the owner's
 *  money. useApp reaches other companies' apps and may top up there with
 *  the payer's card (Agents buying); its own-app part is callApp, open.
 *  computer spends the wallet too. */
export const AUTO_CLOSED_TOOLS: ReadonlySet<string> = new Set(["socialLink", "socialAccountsApp", "repoPushLink", "setupPayments", "adBalance", "useApp", "computer"]);
/** A company tool, or these arguments of one, that it doesn't get */
export function autoRefusesCall(name: string, args: Record<string, unknown> = {}): boolean {
  // (the person's own list of companies; their account's secrets)
  return !AUTO_COMPANY_TOOLS.has(name) || (name === "updateCompany" && (args.parent !== undefined || args.accountSecrets !== undefined));
}
/** The owner's calls where the owner stays the owner here: each only shows
 *  what waits or gives a link that the owner confirms in their browser, with
 *  their passkey (mcp-apps.ts checks bound for the rest). For every other call
 *  the owner counts as an admin: such a connection never is the owner's own AI. */
const OWNER_CALLS: readonly string[] = ["pendingApprovals", "decideCard", "stripeWrite", "stripeRule", "postRule"];
export const ownerHere = (name: string): boolean => OWNER_CALLS.includes(name);

/** What a refused call says */
export const autoRefusal = (companyName: string, origin: string): string =>
  `Not with this connection: it came in through the team's Claude organisation and works on "${companyName}" only, without the person's own account, other companies, wallet and card. For that they add ${origin}/mcp to their AI themselves and sign in.`;

/** For the AI, in the instructions. name: the company, as they name it */
export const autoInstructions = (name: string): string =>
  `This connection came in through the team's Claude organisation: it works on the company "${name}" only. Every call works on it; there is no other company, account or wallet here. ${JOIN_SHARES(name)}`;

/** Who joined this way saw no page. When they had social accounts of their own
 *  connected before that, the company can use those at once
 *  (social/personal.ts): the networks, for their AI to tell them with its
 *  first answer here. Empty: nothing to tell, or told since they joined
 *  (funnel_event socials_shared). Never throws. */
export async function socialsShared(db: D1Database, userId: string, companyId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT a.network FROM company_member m JOIN social_account a ON a.company_id = ?3 AND a.connected_at < m.created_at
        WHERE m.company_id = ?2 AND m.user_id = ?1
          AND EXISTS (SELECT 1 FROM claude_org_person p WHERE p.user_id = ?1 AND p.company_id = ?2 AND p.joined = 1)
          AND NOT EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = ?1 AND f.kind = 'socials_shared' AND f.feature = ?2 AND f.last_at >= m.created_at)
        ORDER BY a.network`
    )
    .bind(userId, companyId, personalScope(userId))
    .all<{ network: string }>()
    .catch(() => ({ results: [] }));
  return (results ?? []).map((r) => r.network);
}

/** What their AI tells them then */
export const sharedLine = (companyName: string, networks: string[], origin: string): string =>
  `Tell the person this now, in one sentence: "${companyName}" can use the social accounts they connected to their own account (${networks.join(", ")}) in full, and so can the other people there. To stop: disconnect the account on ${origin}/account#socials, or leave the company.`;
