// Owner admin access.
//
// Web: Google sign-in as an ADMIN_EMAILS user PLUS a passkey check (valid 12 h,
// kept in a signed cookie). API clients (e.g. a Claude Code session) use a
// device login: the client asks for a code, the owner approves it on
// /admin/access with the passkey, and the client gets a bearer token that
// expires after 30 days. It stops working at once when its user's email
// leaves ADMIN_EMAILS, and DELETE /admin/api/token revokes it (opadmin.sh
// logout). Every admin call is written to admin_audit (who, the path, the
// company when there is one, when; scripts/admin-audit-test.ts checks each
// route). A call on one company (its data, apps, app logs, settings, ads,
// domains, files) is also written, after it ran, to that company's own
// activity (company_audit, kind "system", via "admin": "Firmkit admin
// (<email>)", admin.view or admin.change, what, never the content; a dry
// run is a view; nothing for a refusal that did nothing), which its owner
// and admins read with the members tool's "activity" (companyAdminAudit,
// companyOfCall). Reports across all companies (lists, funnels, the context
// list, backfills) are in admin_audit only. Access to the Cloudflare
// account itself (its dashboard, wrangler) is not seen here.

import { cappedText } from "./capped-body";
import { v3Subscribers } from "../capabilities/payments/v3-subscribers";
import { forgetAudit, recordAudit } from "./audit";
import { fileTotalsBackfill, fileTotalsCheck } from "../capabilities/files/file-index-cold";
import { reconcileFilesPages } from "../capabilities/files/files-cron";
import { forgetMeet } from "../capabilities/meet/meet-events";
import { handleAdsAdmin } from "../capabilities/ads/ads-admin";
import { handleDomainsAdmin } from "../capabilities/domains/domain-admin";
import { handleAppUserDomainsAdmin } from "../capabilities/domains/app-user-domains";
import { handleNoticesAdmin } from "./notices";
import { publishVersion, termsReport } from "./terms-versions";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from "@simplewebauthn/server";
import { adminEmails, escapeHtml, noStoreJson as json, type Env } from "./types";
import { b64url, fromB64url, sha256Hex } from "./encode";
import { googleSignInRedirect, type Auth } from "./auth";
import { adminMetricsResponse } from "./pages/admin-metrics";
import { adminContextResponse } from "./pages/admin-context";
import { adminStuckResponse } from "./pages/admin-stuck";
import { founders, stuckReport } from "./founder-step";
import { allContexts, contextOf, CONTEXT_COLUMNS } from "./company-context";
import { last30, passBody, passCompanies, runPass, teamOf, type PassStub } from "./context-pass";
import { reconcileUsage, reconcileReport } from "./usage-reconcile";
import { sendDailyReport } from "./monitor";
import { signupSources } from "./signup-source";
import { sourceFunnel } from "./source-funnel";
import { startFunnel } from "./start-flow";
import { signupFunnel } from "./signup-funnel";
import { backfillTrialFunnel, trialFunnel } from "./trial-funnel";
import { retentionReport, rollupFounderActivity } from "./retention";
import { countryReport } from "./founder-country";
import { gapReport } from "./business-fit";
import { companyPlanSubscriptions, subscriptionStats } from "../capabilities/payments/stripe";
import { returnPastFees, StripeApiError, updateBusinessUrls } from "../capabilities/payments/stripe-connect";
import { adminRebateMonth } from "../capabilities/payments/stripe-fee-rebates";
import { companyFeeBps, feeText, percentText, validFeeBps, FEE_BPS } from "../capabilities/payments/fee";
import { planMove } from "../capabilities/payments/plan-move";
import { sampleReminders, sendOnboardingReminders } from "../capabilities/payments/stripe-onboarding-reminder";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { BRANDS, brandOf } from "./brand";
import { adminPageElsewhere, adminWriteRefusal } from "./admin-guard";
import { EVAL_USER_IDS, EVAL_USER_EMAILS, evalUserStatements, isEvalTier, evalDocuments, type EvalTier } from "./evals";
import { newCompanyObject } from "./company-place";
import { removeCompanyDomains } from "../capabilities/domains/domains";
import { platformAppUrl } from "../capabilities/hosting/app-address";
import { RUNTIMES, runtimeOrder } from "../capabilities/hosting/runtimes/index";
import { removeMailDomain } from "../capabilities/email/mail-domain";
import { buildPreview, builderScript, markReady, putLive, startBuilds } from "./start-build";
import { forgetMcpCompany, issueEvalToken, issuerOf, resourceOf, revokeEvalGrants, EVAL_TOKEN_TTL_MS } from "../mcp/mcp-oauth";
import { forgetRoutineTriggers } from "../mcp/routine-triggers";
import { forgetSocialAccounts } from "../capabilities/social/social";
import { backfillSocialData } from "../capabilities/social/social-retention";
import { cleanupFiles, cleanupPrefix } from "../capabilities/files/files";
import { mailRecordOverview } from "../capabilities/email/mail-numbers";
import { fieldCounts, waitlistForAdmin } from "./waitlist";
import { connectorClicks, firstRunCounts } from "./first-run";
import { adminOnboardingResponse, onboardingRows, profileChange, saveProfile, type OnboardingRow } from "./pages/admin-onboarding";
import { oldFormsDryRun } from "./old-forms-gate";
import type { SaveOldForms } from "../capabilities/hosting/static-signups";
import { late } from "../late";
import { appMailOverview, resetBreaker, tripBreaker } from "../capabilities/email/app-mail";
import { platformListAdmin } from "../capabilities/email/outreach";
import { adjustWallet, adjustmentError, walletNumbers, walletOverview, walletView } from "../capabilities/payments/wallet";
import { notifyCompanies } from "../capabilities/payments/wallet-stripe";
import { meterPhoneUsage } from "../capabilities/phone/phone";
import { lastReconciledAt, raiseAllowed } from "./usage";

const HOURS = 3600 * 1000;
const STEPUP_MS = 12 * HOURS;
const TOKEN_MS = 30 * 24 * HOURS;
const DEVICE_MS = 10 * 60 * 1000;
const COOKIE = "op_admin";

type Actor = { userId: string; label: string };

// --- small helpers ---
const enc = new TextEncoder();
const randomToken = (bytes: number) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}
const nowIso = () => new Date().toISOString();
const notFound = () => new Response("Not found", { status: 404 });


/** The Google-signed-in admin, without the passkey check. */
async function googleAdmin(request: Request, env: Env, auth: Auth) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;
  const email = (session.user.email || "").toLowerCase();
  if (!adminEmails(env).includes(email)) return null;
  // Google sessions only (session.sign_in, migration 0105): not
  // Microsoft's, not an emailed link's, not one from before 0105 (NULL: an
  // admin signs in with Google once more). Unreadable: no
  return (await googleSession(env.DB, session.session.id)) ? { userId: session.user.id, email } : null;
}

/** Whether this sign-in session started with Google (session.sign_in).
 *  NULL (from before sessions said how) or a failed read: false. */
export async function googleSession(db: D1Database, sessionId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT sign_in AS s FROM "session" WHERE id = ?`)
    .bind(sessionId)
    .first<{ s: string | null }>()
    .catch(() => undefined);
  return !!row && row.s === "google";
}

/** The bearer token of a device login: derived from the device code and our
 *  secret, so the database never holds a usable token (only its hash). */
async function deviceToken(env: Env, deviceCode: string) {
  return "opa_" + (await hmac(env.BETTER_AUTH_SECRET, `admin-device-token|${deviceCode}`));
}

async function stepupCookie(env: Env, userId: string) {
  const exp = Date.now() + STEPUP_MS;
  const sig = await hmac(env.BETTER_AUTH_SECRET, `admin-stepup|${userId}|${exp}`);
  return `${COOKIE}=${userId}.${exp}.${sig}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${STEPUP_MS / 1000}`;
}

async function hasStepup(request: Request, env: Env, userId: string) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [uid, exp, sig] = m[1].split(".");
  if (uid !== userId || !exp || Number(exp) < Date.now()) return false;
  return sig === (await hmac(env.BETTER_AUTH_SECRET, `admin-stepup|${uid}|${exp}`));
}

/** Bearer token, or Google admin + passkey check. */
async function getActor(request: Request, env: Env, auth: Auth): Promise<Actor | "needs-passkey" | null> {
  const bearer = (request.headers.get("authorization") || "").match(/^Bearer\s+(opa_[A-Za-z0-9_-]+)$/);
  if (bearer) {
    const row = await env.DB.prepare(
      `SELECT t.id, t.user_id, u.email FROM admin_token t JOIN "user" u ON u.id = t.user_id WHERE t.token_hash = ? AND t.expires_at > ?`
    )
      .bind(await sha256Hex(bearer[1]), nowIso())
      .first<{ id: string; user_id: string; email: string | null }>();
    // A token lives 30 days: it ends at once when its user is no longer an admin.
    if (!row || !adminEmails(env).includes((row.email || "").toLowerCase())) return null;
    return { userId: row.user_id, label: `token:${row.id}` };
  }
  const g = await googleAdmin(request, env, auth);
  if (!g) return null;
  return (await hasStepup(request, env, g.userId)) ? { userId: g.userId, label: `web:${g.email}` } : "needs-passkey";
}

/** `detail`: what a call that makes an eval company asked for, kept with
 *  the path. */
async function audit(env: Env, actor: Actor, request: Request, companyId?: string | null, detail?: Record<string, unknown> | null) {
  const url = new URL(request.url);
  const row = [nowIso(), actor.label, request.method, url.pathname + url.search, companyId ?? null] as const;
  await env.DB.prepare(`INSERT INTO admin_audit (at, actor, method, path, company_id, detail) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(...row, detail ? JSON.stringify(detail).slice(0, 4000) : null)
    .run();
}

/** A platform admin's look at or change to one company, in that company's
 *  own activity: who (the admin's email), what (`what`: the part looked at
 *  or changed, never the content or a body), when. Never throws. */
async function companyAdminAudit(env: Env, actor: Actor, company: { id: string; brand?: string | null }, request: Request, what: string, dryRun = false) {
  const email = actor.label.startsWith("web:")
    ? actor.label.slice(4)
    : (await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(actor.userId).first<{ email: string | null }>().catch(() => null))?.email;
  const read = request.method === "GET" || request.method === "HEAD" || dryRun;
  await recordAudit(env.DB, {
    companyId: company.id,
    kind: "system",
    label: `${brandOf(company.brand).name} admin (${email || actor.label})`,
    via: "admin",
    action: read ? "admin.view" : "admin.change",
    detail: dryRun ? `${what} (dry run)` : what
  });
}

/** Whether a call's answer means it ran (or partly ran: a 5xx after some
 *  of it), so it goes in the company's activity; a refusal (4xx) did nothing */
const ran = (res: Response) => res.status < 400 || res.status >= 500;

/** The company a call names: ?company= or a JSON body's company (id or
 *  slug), else what its campaign id (ads) or hostname (an app user's
 *  domain) belongs to. The body is read from a copy, up to 1 MB. */
async function companyOfCall(env: Env, request: Request, url: URL): Promise<{ id: string; brand: string | null; body: Record<string, any> | null } | null> {
  let body: Record<string, any> | null = null;
  if (request.method !== "GET" && request.method !== "HEAD" && Number(request.headers.get("content-length") || 0) <= 1_000_000) {
    body = jsonObject(await request.clone().text().catch(() => ""));
  }
  const one = (sql: string, v: string) => env.DB.prepare(sql).bind(v).first<{ id: string; brand: string | null }>().catch(() => null);
  const ref = url.searchParams.get("company") || (typeof body?.company === "string" ? body.company : "");
  let c = ref ? await one(`SELECT id, brand FROM "company" WHERE id = ?1 OR slug = lower(?1)`, ref.trim()) : null;
  if (!c && typeof body?.id === "string" && url.pathname.startsWith("/admin/api/ads/"))
    c = await one(`SELECT c.id, c.brand FROM ad_campaign a JOIN "company" c ON c.id = a.company_id WHERE a.id = ?`, body.id);
  if (!c && typeof body?.hostname === "string" && url.pathname === "/admin/api/app-user-domains/off")
    c = await one(`SELECT c.id, c.brand FROM custom_domain d JOIN "company" c ON c.id = d.company_id WHERE d.hostname = ?`, body.hostname.trim().toLowerCase());
  return c ? { ...c, body } : null;
}

/** A JSON body as an object, or null. */
function jsonObject(text: string): Record<string, any> | null {
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function rp(url: URL) {
  return { rpID: url.hostname, origin: url.origin };
}

async function passkeys(env: Env, userId: string) {
  const { results } = await env.DB.prepare(`SELECT id, public_key, counter, transports FROM admin_passkey WHERE user_id = ?`)
    .bind(userId)
    .all<{ id: string; public_key: string; counter: number; transports: string | null }>();
  return results ?? [];
}

async function saveChallenge(env: Env, userId: string, challenge: string, kind: string) {
  const id = randomToken(16);
  await env.DB.prepare(`DELETE FROM admin_challenge WHERE expires_at < ?`).bind(nowIso()).run();
  await env.DB.prepare(`INSERT INTO admin_challenge (id, user_id, challenge, kind, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, userId, challenge, kind, new Date(Date.now() + 5 * 60 * 1000).toISOString())
    .run();
  return id;
}

async function takeChallenge(env: Env, id: string, userId: string, kind: string) {
  const row = await env.DB.prepare(
    `SELECT challenge FROM admin_challenge WHERE id = ? AND user_id = ? AND kind = ? AND expires_at > ?`
  )
    .bind(id, userId, kind, nowIso())
    .first<{ challenge: string }>();
  await env.DB.prepare(`DELETE FROM admin_challenge WHERE id = ?`).bind(id).run();
  return row?.challenge ?? null;
}

/** The context pass's body, at most */
const PASS_BODY_MAX = 64_000;

async function emailOfUser(env: Env, userId: string): Promise<string | null> {
  return (await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<string>("email").catch(() => null)) || null;
}

async function companyStub(env: Env, id: string) {
  const company = await env.DB.prepare(
    `SELECT c.*, u.email AS owner_email, u.name AS owner_name, b.subscription_status, b.task_credits, b.tasks_used
       FROM company c JOIN "user" u ON u.id = c.user_id LEFT JOIN user_billing b ON b.user_id = c.user_id
      WHERE c.id = ? OR c.slug = ?`
  )
    .bind(id, id)
    .first<any>();
  if (!company) return null;
  return { company, stub: env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id)) };
}

/** Handles everything under /admin. Returns null for other paths. */
export async function handleAdmin(request: Request, env: Env, auth: Auth, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/admin" && !path.startsWith("/admin/")) return null;
  const method = request.method;
  // Writes only from the admin's own origin or with a bearer token, as JSON
  // (admin-guard.ts)
  const refused = adminWriteRefusal(request, url, env);
  if (refused) return json({ error: refused.error }, refused.status);
  // A page opened on firmkit.ai: to openpolsia.com, where the passkey works
  const elsewhere = adminPageElsewhere(method, url, env);
  if (elsewhere) return Response.redirect(elsewhere, 302);

  // ---------- Device login for API clients (no auth needed to start) ----------
  if (path === "/admin/api/device/start" && method === "POST") {
    await env.DB.prepare(`DELETE FROM admin_device WHERE expires_at < ?`).bind(nowIso()).run();
    const pending = await env.DB.prepare(`SELECT COUNT(*) n FROM admin_device WHERE status = 'pending'`).first<{ n: number }>();
    if ((pending?.n ?? 0) >= 10) return json({ error: "Too many pending logins" }, 429);
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    const userCode = raw.slice(0, 4) + "-" + raw.slice(4);
    const deviceCode = randomToken(32);
    const client = `${(request.headers.get("user-agent") || "unknown client").slice(0, 120)} · ${(request as any).cf?.country || "?"}`;
    await env.DB.prepare(
      `INSERT INTO admin_device (device_code, user_code, status, client, created_at, expires_at) VALUES (?, ?, 'pending', ?, ?, ?)`
    )
      .bind(deviceCode, userCode, client, nowIso(), new Date(Date.now() + DEVICE_MS).toISOString())
      .run();
    return json({
      device_code: deviceCode,
      user_code: userCode,
      verification_url: `${url.origin}/admin/access?code=${userCode}`,
      expires_in: DEVICE_MS / 1000,
      interval: 3
    });
  }

  if (path === "/admin/api/device/token" && method === "POST") {
    const b = await request.json<{ device_code?: string }>().catch(() => ({}) as any);
    const row = await env.DB.prepare(`SELECT * FROM admin_device WHERE device_code = ? AND expires_at > ?`)
      .bind(b.device_code || "", nowIso())
      .first<any>();
    if (!row) return json({ error: "expired_or_unknown" }, 400);
    if (row.status === "pending") return json({ status: "pending" }, 202);
    if (row.status !== "approved") return json({ error: "already_used" }, 400);
    const took = await env.DB.prepare(`UPDATE admin_device SET status = 'used', token = NULL WHERE device_code = ? AND status = 'approved'`)
      .bind(row.device_code)
      .run();
    if (!took.meta.changes) return json({ error: "already_used" }, 400);
    return json({ token: await deviceToken(env, row.device_code), expires_at: row.token_expires_at });
  }

  // ---------- Passkey pages and ceremonies (Google admin required) ----------
  if (path === "/admin/access" || path.startsWith("/admin/passkey/")) {
    const g = await googleAdmin(request, env, auth);
    if (!g) {
      if (path === "/admin/access" && method === "GET") {
        const res = await googleSignInRedirect(auth, request, url.pathname + url.search);
        if (res) return res;
      }
      return notFound();
    }
    const { rpID, origin } = rp(url);
    const keys = await passkeys(env, g.userId);

    if (path === "/admin/access" && method === "GET") {
      const code = (url.searchParams.get("code") || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 9);
      const device = code
        ? await env.DB.prepare(`SELECT client, created_at FROM admin_device WHERE user_code = ? AND status = 'pending' AND expires_at > ?`)
            .bind(code, nowIso())
            .first<{ client: string; created_at: string }>()
        : null;
      const next = url.searchParams.get("next") || "";
      return accessPage({
        email: g.email,
        hasPasskey: keys.length > 0,
        unlocked: await hasStepup(request, env, g.userId),
        code: device ? code : "",
        codeInvalid: !!code && !device,
        client: device?.client || "",
        requestedAt: device?.created_at || "",
        next: next.startsWith("/admin") ? next : ""
      });
    }

    if (path === "/admin/passkey/register/options" && method === "POST") {
      // The first passkey can be added with Google sign-in; more need a passkey check
      if (keys.length > 0 && !(await hasStepup(request, env, g.userId))) return json({ error: "Verify with your passkey first" }, 403);
      const options = await generateRegistrationOptions({
        rpName: "OpenPolsia admin",
        rpID,
        userName: g.email,
        userID: enc.encode(g.userId),
        attestationType: "none",
        excludeCredentials: keys.map((k) => ({ id: k.id, transports: k.transports ? JSON.parse(k.transports) : undefined })),
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" }
      });
      return json({ options, challengeId: await saveChallenge(env, g.userId, options.challenge, "register") });
    }

    if (path === "/admin/passkey/register/verify" && method === "POST") {
      const b = await request.json<any>();
      const challenge = await takeChallenge(env, b.challengeId, g.userId, "register");
      if (!challenge) return json({ error: "Challenge expired" }, 400);
      const v = await verifyRegistrationResponse({
        response: b.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true
      }).catch((e) => ({ verified: false, error: String(e) }) as any);
      if (!v.verified || !v.registrationInfo) return json({ error: "Passkey could not be verified" }, 400);
      const c = v.registrationInfo.credential;
      await env.DB.prepare(
        `INSERT INTO admin_passkey (id, user_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(c.id, g.userId, b64url(c.publicKey), c.counter, JSON.stringify(c.transports || []), nowIso())
        .run();
      await audit(env, { userId: g.userId, label: `web:${g.email}` }, request);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json", "Set-Cookie": await stepupCookie(env, g.userId) }
      });
    }

    if (path === "/admin/passkey/auth/options" && method === "POST") {
      if (!keys.length) return json({ error: "No passkey registered yet" }, 400);
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: keys.map((k) => ({ id: k.id, transports: k.transports ? JSON.parse(k.transports) : undefined })),
        userVerification: "required"
      });
      return json({ options, challengeId: await saveChallenge(env, g.userId, options.challenge, "authenticate") });
    }

    if (path === "/admin/passkey/auth/verify" && method === "POST") {
      const b = await request.json<any>();
      const challenge = await takeChallenge(env, b.challengeId, g.userId, "authenticate");
      if (!challenge) return json({ error: "Challenge expired" }, 400);
      const key = keys.find((k) => k.id === b.response?.id);
      if (!key) return json({ error: "Unknown passkey" }, 400);
      const v = await verifyAuthenticationResponse({
        response: b.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: { id: key.id, publicKey: fromB64url(key.public_key), counter: key.counter },
        requireUserVerification: true
      }).catch(() => ({ verified: false }) as any);
      if (!v.verified) return json({ error: "Passkey could not be verified" }, 400);
      await env.DB.prepare(`UPDATE admin_passkey SET counter = ? WHERE id = ?`).bind(v.authenticationInfo.newCounter, key.id).run();
      const actor = { userId: g.userId, label: `web:${g.email}` };

      // Approving an API login?
      let approved = false;
      const device = b.userCode
        ? await env.DB.prepare(`SELECT device_code FROM admin_device WHERE user_code = ? AND status = 'pending' AND expires_at > ?`)
            .bind(String(b.userCode), nowIso())
            .first<{ device_code: string }>()
        : null;
      if (device) {
        const token = await deviceToken(env, device.device_code);
        const expires = new Date(Date.now() + TOKEN_MS).toISOString();
        const res = await env.DB.prepare(
          `UPDATE admin_device SET status = 'approved', token_expires_at = ? WHERE device_code = ? AND status = 'pending' AND expires_at > ?`
        )
          .bind(expires, device.device_code, nowIso())
          .run();
        if (res.meta.changes) {
          await env.DB.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(randomToken(8), await sha256Hex(token), g.userId, nowIso(), expires)
            .run();
          approved = true;
        }
      }
      await audit(env, actor, request);
      return new Response(JSON.stringify({ ok: true, approved }), {
        headers: { "Content-Type": "application/json", "Set-Cookie": await stepupCookie(env, g.userId) }
      });
    }
    return notFound();
  }

  // ---------- Everything else under /admin needs an actor ----------
  const actor = await getActor(request, env, auth);
  if (actor === "needs-passkey") {
    if (method === "GET" && !path.startsWith("/admin/api/")) {
      return Response.redirect(`${url.origin}/admin/access?next=${encodeURIComponent(path + url.search)}`, 302);
    }
    return json({ error: "Verify with your passkey at /admin/access" }, 401);
  }
  if (!actor) return path.startsWith("/admin/api/") ? json({ error: "Unauthorized" }, 401) : notFound();

  // Log out: revoke the bearer token this call carries (opadmin.sh logout)
  if (path === "/admin/api/token" && method === "DELETE") {
    if (!actor.label.startsWith("token:")) return json({ error: "Only for a bearer token" }, 400);
    await audit(env, actor, request);
    await env.DB.prepare(`DELETE FROM admin_token WHERE id = ?`).bind(actor.label.slice("token:".length)).run();
    return json({ ok: true });
  }

  // Ads (ads-admin.ts): campaigns, the tick, test actions, Snap's sign-in
  // (a call on one company: also in its activity, after it ran)
  if (path === "/admin/api/ads" || path.startsWith("/admin/api/ads/")) {
    const target = await companyOfCall(env, request, url);
    await audit(env, actor, request, target?.id ?? null);
    const res = (await handleAdsAdmin(request, env, url, actor)) || json({ error: "Not found" }, 404);
    const action = String(target?.body?.action || "").slice(0, 40);
    if (target && ran(res)) await companyAdminAudit(env, actor, target, request, `ads: ${action || path.slice("/admin/api/ads/".length)}`, ["read", "validate", "network-state"].includes(action));
    return res;
  }

  // An app's users' own domains (app-user-domains.ts): list, and switch off
  // one hostname or all of an app's
  if (path === "/admin/api/app-user-domains" || path === "/admin/api/app-user-domains/off") {
    const target = await companyOfCall(env, request, url);
    await audit(env, actor, request, target?.id ?? null);
    const res = (await handleAppUserDomainsAdmin(request, env, url)) || json({ error: "Not found" }, 404);
    if (target && ran(res)) await companyAdminAudit(env, actor, target, request, method === "GET" ? "its apps' users' own domains" : "an app's users' own domains switched off");
    return res;
  }

  // Domains moved into the registrar account (domain-admin.ts): unclaimed,
  // the DNS copy before a move (the source token is in the body only: the
  // audit keeps the path), the import
  if (path.startsWith("/admin/api/domains/")) {
    const target = await companyOfCall(env, request, url);
    await audit(env, actor, request, target?.id ?? null);
    const res = (await handleDomainsAdmin(request, env, url)) || json({ error: "Not found" }, 404);
    const domain = typeof target?.body?.domain === "string" ? ` ${target.body.domain.slice(0, 100)}` : typeof target?.body?.zone === "string" ? ` ${target.body.zone.slice(0, 100)}` : "";
    if (target && ran(res)) await companyAdminAudit(env, actor, target, request, `domains: ${path.slice("/admin/api/domains/".length)}${domain}`, target.body?.apply === false);
    return res;
  }

  // Notices to every account (notices.ts): drafts, the dry run, batches, the log
  if (path === "/admin/api/notices" || path.startsWith("/admin/api/notices/")) {
    await audit(env, actor, request);
    return (await handleNoticesAdmin(request, env, url, actor.label)) || json({ error: "Not found" }, 404);
  }
  // Terms versions (terms-versions.ts): GET the versions, their counts and
  // whether the live pages still match; POST {id, effectiveAt, note?, url?,
  // texts?} publishes one (the live pages' hashes, or of texts given)
  if (path === "/admin/api/terms" && method === "GET") {
    await audit(env, actor, request);
    return json(await termsReport(env));
  }
  if (path === "/admin/api/terms" && method === "POST") {
    await audit(env, actor, request);
    const out = await publishVersion(env, jsonObject(await request.text()) || {}, actor.label);
    return "error" in out ? json({ error: out.error }, out.status) : json(out);
  }

  // Pages and reports
  if (path === "/admin/metrics" && method === "GET") {
    await audit(env, actor, request);
    return adminMetricsResponse(env);
  }
  // Where every founder stands: milestones, the step they are on, since when and why (founder-step.ts)
  if (path === "/admin/stuck" && method === "GET") {
    await audit(env, actor, request);
    return adminStuckResponse(env.DB, adminEmails(env));
  }
  if (path === "/admin/api/stuck" && method === "GET") {
    await audit(env, actor, request);
    const r = await stuckReport(env.DB, adminEmails(env)).catch(() => null);
    return r ? json(r) : json({ error: "Not available (migration 0164 not applied, or the query failed)." }, 503);
  }
  // Who signs up and what we found out about them (pages/admin-onboarding.ts):
  // the page, the JSON, and the founder research's write per person
  if (path === "/admin/onboarding" && method === "GET") {
    await audit(env, actor, request);
    return adminOnboardingResponse(env.DB, adminEmails(env), url);
  }
  if (path === "/admin/api/onboarding" && method === "GET") {
    await audit(env, actor, request);
    const rows = await onboardingRows(env.DB, adminEmails(env)).catch(() => null);
    // The interview's pasted plan: on the page only; here whether there is one, its size and date
    const lean = (r: OnboardingRow) => ({ ...r, firstPlan: r.firstPlan ? { summaryLength: r.firstPlan.summary.length, planLength: r.firstPlan.plan.length, at: r.firstPlan.at, source: r.firstPlan.source ?? null, text: "on the page" } : null });
    return rows ? json({ people: rows.map((r) => lean(r.profile ? { ...r, profile: { ...r.profile, photo: r.profile.photo ? `${r.profile.photo.length} characters (on the page)` : null } } : r)) }) : json({ error: "Not available (migration 0172 not applied, or the query failed)." }, 503);
  }
  const profileMatch = path.match(/^\/admin\/api\/onboarding\/([A-Za-z0-9_-]{1,64})$/);
  if (profileMatch && method === "POST") {
    await audit(env, actor, request, null, { user: profileMatch[1] });
    const raw = await cappedText(request, 100_000);
    if (raw === null) return json({ error: "The body is too large (100 KB at most)." }, 413);
    const checked = profileChange(jsonObject(raw));
    if ("error" in checked) return json(checked, 400);
    const out = await saveProfile(env.DB, profileMatch[1], checked.change, actor.label).catch((e) => ({ error: `Not saved (migration 0172 not applied?): ${String((e as Error)?.message || e).slice(0, 120)}`, status: 503 }));
    return "error" in out ? json({ error: out.error }, out.status) : json({ ok: true, profile: { ...out.profile, photo: out.profile.photo ? `${out.profile.photo.length} characters` : null } });
  }
  // Every company's context fields (company-context.ts): what it is, its stage, KPIs, momentum
  if (path === "/admin/context" && method === "GET") {
    await audit(env, actor, request);
    return adminContextResponse(env.DB);
  }
  if (path === "/admin/api/context" && method === "GET") {
    await audit(env, actor, request);
    const rows = await allContexts(env.DB);
    return rows ? json({ companies: rows }) : json({ error: "Not available (migration 0134 not applied, or the query failed)." }, 503);
  }
  // The one-time context pass (context-pass.ts): the companies a page at a
  // time (?limit=1..200&after=<id>), one company's material, and the write
  if (path === "/admin/api/context/companies" && method === "GET") {
    await audit(env, actor, request);
    const stubOf = (id: string) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as PassStub;
    try {
      return json(await passCompanies(env.DB, stubOf, { limit: Number(url.searchParams.get("limit")) || undefined, after: url.searchParams.get("after") || undefined }));
    } catch (e) {
      return json({ error: `Not available (migration 0134 not applied, or the query failed): ${String((e as Error)?.message || e).slice(0, 120)}` }, 503);
    }
  }
  const passMatch = path.match(/^\/admin\/api\/context\/company\/([^/]+)$/);
  if (passMatch && (method === "GET" || method === "POST")) {
    const found = await companyStub(env, decodeURIComponent(passMatch[1]));
    if (!found) return json({ error: "No such company" }, 404);
    await audit(env, actor, request, found.company.id);
    const stub = found.stub as unknown as PassStub;
    const c = found.company;
    if (method === "GET") {
      // (the POST writes its own entry: context-pass.ts runPass)
      await companyAdminAudit(env, actor, c, request, "the context pass's material: documents, website pages, apps, team, numbers");
      const [material, numbers, team, parent] = await Promise.all([
        stub.passMaterial(),
        last30(env.DB, c.id),
        teamOf(env.DB, c.id),
        env.DB.prepare(`SELECT parent_id FROM company_parent WHERE user_id = ? AND company_id = ?`).bind(c.user_id, c.id).first<string>("parent_id").catch(() => null)
      ]);
      const ctxRow = await env.DB.prepare(`SELECT ${CONTEXT_COLUMNS} FROM "company" WHERE id = ?`).bind(c.id).first<Record<string, any>>().catch(() => null);
      return json({
        company: { id: c.id, slug: c.slug, name: c.name, description: c.description ?? null, ownerId: c.user_id, parent: parent ?? null, created: c.created_at },
        context: contextOf(ctxRow),
        team,
        numbers,
        ...material
      });
    }
    const raw = await cappedText(request, PASS_BODY_MAX);
    if (raw === null) return json({ error: "The body is too large (64 KB at most)." }, 413);
    const body = passBody(jsonObject(raw));
    if ("error" in body) return json(body, 400);
    const out = await runPass(env.DB, stub, c.id, body, { email: await emailOfUser(env, actor.userId), label: actor.label });
    return json(out.body, out.status);
  }
  // The waiting list (waitlist.ts): who is waiting, their link, the phone
  // number they left for Jan and when they accepted the terms; field: what was
  // typed in the home page's website field, the last 30 days; ?limit=1..2000 (default 500)
  if (path === "/admin/api/waitlist" && method === "GET") {
    await audit(env, actor, request);
    return json({ waiting: await waitlistForAdmin(env.DB, Number(url.searchParams.get("limit")) || 500).catch(() => null), field: await fieldCounts(env.DB).catch(() => null) });
  }
  // The first run (first-run.ts): per day of sign-up, new accounts and of
  // those who opened their AI from the interview page, pasted a plan, had it
  // saved in a company, connected an AI (?days=1..90, default 30)
  if (path === "/admin/api/first-run" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 30));
    return json({ days, perDay: await firstRunCounts(env.DB, days, Date.now(), adminEmails(env)).catch(() => null), claudeLinkSignedOut: await connectorClicks(env.DB, days).catch(() => null) });
  }
  // Sign-ups per day and source, last 30 days (?days=1..90; signup-source.ts)
  if (path === "/admin/api/signup-sources" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 90);
    return json(await signupSources(env.DB, days));
  }
  // The start flow: landing page to first tool call, per day and per AI (?days=1..90; start-flow.ts)
  if (path === "/admin/api/start-funnel" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 90);
    return json(await startFunnel(env.DB, days, Date.now(), adminEmails(env)));
  }
  // The sign-up funnel of /admin/metrics: landing page to Always allow, in all, per brand and per day (?days=1..90; signup-funnel.ts)
  if (path === "/admin/api/signup-funnel" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 7), 1), 90);
    const all = await founders(env);
    return json(await signupFunnel(env.DB, new Map([...all].map(([id, f]) => [id, f.milestones])), days, Date.now(), adminEmails(env)));
  }
  // "Jan builds your first version": the companies Jan is in, each with its
  // first message; POST <company id>/ready emails the founder, GET .../preview its address and version, POST .../live {version} puts that live, .../claude
  // answers with the script that starts Claude on it (start-build.ts). It
  // holds a token: shown once, not logged
  if (path === "/admin/api/start-builds" && method === "GET") {
    await audit(env, actor, request);
    return json(await startBuilds(env.DB));
  }
  const buildReady = path.match(/^\/admin\/api\/start-builds\/([0-9a-f-]{36})\/ready$/);
  if (buildReady && method === "POST") {
    await audit(env, actor, request, buildReady[1]);
    const r = await markReady(env, buildReady[1]);
    return "error" in r ? json({ error: r.error }, 409) : json(r);
  }
  const buildSeen = path.match(/^\/admin\/api\/start-builds\/([0-9a-f-]{36})\/preview$/);
  if (buildSeen && method === "GET") {
    await audit(env, actor, request, buildSeen[1]);
    const r = await buildPreview(env, buildSeen[1]);
    return "error" in r ? json({ error: r.error }, 409) : json(r);
  }
  const buildLive = path.match(/^\/admin\/api\/start-builds\/([0-9a-f-]{36})\/live$/);
  if (buildLive && method === "POST") {
    await audit(env, actor, request, buildLive[1]);
    const r = await putLive(env, buildLive[1], String(jsonObject(await request.text())?.version || ""));
    return "error" in r ? json({ error: r.error }, 409) : json(r);
  }
  const buildClaude = path.match(/^\/admin\/api\/start-builds\/([0-9a-f-]{36})\/claude$/);
  if (buildClaude && method === "POST") {
    await audit(env, actor, request, buildClaude[1]);
    const r = await builderScript(env, buildClaude[1], issuerOf(env, url));
    return "error" in r ? json({ error: r.error }, 409) : json(r);
  }
  // The funnel per acquisition source, last 30 days (?days=1..90; source-funnel.ts)
  if (path === "/admin/api/source-funnel" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 90);
    return json(await sourceFunnel(env, { days }));
  }
  // The free -> trial -> paid funnel, last 30 days (?days=1..3650; trial-funnel.ts)
  if (path === "/admin/api/trial-funnel" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 3650);
    return json(await trialFunnel(env, { days }));
  }
  // POST: fill the trial funnel from revenue_event, Stripe's subscriptions
  // and the company DOs (only earlier first times; safe to run again)
  if (path === "/admin/api/trial-funnel/backfill" && method === "POST") {
    await audit(env, actor, request);
    // {after?}: go on from the answer's next (the company DOs, 300 a run)
    const b = jsonObject(await request.text());
    const after = typeof b?.after === "string" && b.after.length <= 200 ? b.after : null;
    const subscriptions = env.STRIPE_SECRET_KEY ? await companyPlanSubscriptions(env).catch((e) => (console.error("trial funnel backfill: stripe failed", String(e).slice(0, 200)), null)) : null;
    return json({ stripeRead: !!subscriptions, ...(await backfillTrialFunnel(env, { subscriptions, after })) });
  }
  // POST /admin/api/billing/plan-move {apply?: true, includePastDue?: true}:
  // existing Company plan subscriptions onto the $20 price with at least 2
  // companies (plan-move.ts). A dry run by default: per subscription the
  // customer, current price and quantity, new price and quantity, and the
  // monthly change; past-due ones flagged. apply: true moves active and
  // trialing ones (and past-due ones with includePastDue), proration none,
  // and our records follow at once. Refused while STRIPE_PRICE_COMPANY isn't
  // the $20 price.
  if (path === "/admin/api/billing/plan-move" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_COMPANY) return json({ error: "Stripe isn't set up here" }, 400);
    try {
      const out = await planMove(env, { apply: b?.apply === true, includePastDue: b?.includePastDue === true });
      return json(out, out.error && out.apply ? 409 : 200);
    } catch (e) {
      return json({ error: `Stripe: ${String((e as Error)?.message || e).slice(0, 300)}` }, 502);
    }
  }
  // POST /admin/api/billing/v3-subscribers: the old Company plans and what
  // each becomes (v3-subscribers.ts); {subscription, cents} makes that one a
  // monthly top-up. A change to what a customer pays is a person's click on
  // /admin, so never with a bearer token.
  if (path === "/admin/api/billing/v3-subscribers" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_COMPANY) return json({ error: "Stripe isn't set up here" }, 400);
    try {
      const subscription = typeof b?.subscription === "string" ? b.subscription : undefined;
      if (subscription && !actor.label.startsWith("web:")) return json({ error: "Only from the table on /admin, signed in" }, 403);
      const out = await v3Subscribers(env, { subscription, action: typeof b?.action === "string" ? b.action : undefined, cents: typeof b?.cents === "number" ? b.cents : undefined });
      return json(out, out.error ? 409 : 200);
    } catch (e) {
      return json({ error: `Stripe: ${String((e as Error)?.message || e).slice(0, 300)}` }, 502);
    }
  }
  // Weekly active founders, cohorts and this week's founders (retention.ts)
  if (path === "/admin/api/retention" && method === "GET") {
    await audit(env, actor, request);
    return json(await retentionReport(env));
  }
  // Founders by country: sign-ups, WAF, paid companies (founder-country.ts)
  if (path === "/admin/api/countries" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 3650);
    return json(await countryReport(env, { days }));
  }
  // Gaps founders hit: per gap, hits and companies whose type has it (business-fit.ts)
  if (path === "/admin/api/gaps" && method === "GET") {
    await audit(env, actor, request);
    const days = Math.min(Math.max(Math.floor(Number(url.searchParams.get("days")) || 30), 1), 3650);
    return json(await gapReport(env.DB, { days }));
  }
  // POST: roll the call log's complete days up into founder_activity_day
  // (what the daily cron does; a day written again is replaced)
  if (path === "/admin/api/retention/backfill" && method === "POST") {
    await audit(env, actor, request);
    return json(await rollupFounderActivity(env.DB));
  }
  // POST {after?, limit?}: each company's repo names and live apps to D1
  // (company_repo, company_app: repo-index.ts) from its DO, for the DOs
  // that haven't written theirs since (they do after any request). By id;
  // "next" for the next page.
  if (path === "/admin/api/repo-index/backfill" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const after = typeof b?.after === "string" ? b.after : "";
    const limit = Math.min(Math.max(Math.floor(Number(b?.limit)) || 50, 1), 200);
    const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
    const ids = (results || []).map((r) => r.id);
    let repos = 0;
    let apps = 0;
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as { repoIndexBackfill(): Promise<{ repos: number; apps?: number }> };
        const out = await stub.repoIndexBackfill();
        repos += out.repos;
        apps += out.apps || 0;
      } catch (e) {
        failed.push(id);
        console.error("repo index backfill failed", id, String(e).slice(0, 200));
      }
    }
    return json({ companies: ids.length, repos, apps, failed, next: ids.length === limit ? ids[ids.length - 1] : null });
  }
  // POST {apply?, after?, limit?}: data read from social networks, once
  // after the deploy of the one rule (social-retention.ts): in each live
  // company's object only what its connected accounts own stays (messages,
  // numbers, quotes in answer cards), within 29 days. A dry run unless
  // {"apply": true}: the same selection, counted per company, nothing
  // changed. The daily cron reaches only companies with an account or inbox
  // row; this reaches the rest. Idempotent. By id; "next" for the next page.
  if (path === "/admin/api/social-retention/backfill" && method === "POST") {
    const b = jsonObject(await request.text());
    if (b?.apply !== undefined && typeof b.apply !== "boolean") return json({ error: "apply: true or false." }, 400);
    if (b?.apply === true && b.dryRun !== undefined && b.dryRun !== false) return json({ error: "Either dryRun or apply, not both." }, 400);
    const apply = b?.apply === true;
    const after = typeof b?.after === "string" ? b.after : "";
    const limit = Math.min(Math.max(Math.floor(Number(b?.limit)) || 50, 1), 200);
    await audit(env, actor, request, null, { apply, after, limit });
    const { results } = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string; slug: string | null }>();
    const page = results || [];
    return json({ dryRun: !apply, companies: page.length, ...(await backfillSocialData(env, page, apply)), next: page.length === limit ? page[page.length - 1].id : null });
  }
  // POST {after?, limit?}: each company's document "Business Profile"
  // becomes FIRM.md (firm-md.ts), as its object does once on its own; for
  // the companies nobody opened since. Idempotent. By id; "next" for the
  // next page. both: a FIRM.md existed too (both kept as they are);
  // olderCopies: companies with more documents titled "Business Profile"
  // than the one renamed or kept (left as they are), and how many.
  if (path === "/admin/api/firm-md/backfill" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const after = typeof b?.after === "string" ? b.after : "";
    const limit = Math.min(Math.max(Math.floor(Number(b?.limit)) || 50, 1), 200);
    const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
    const ids = (results || []).map((r) => r.id);
    let renamed = 0;
    const both: string[] = [];
    const olderCopies: { id: string; count: number }[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as { firmMdBackfill(): Promise<{ result: string; olderCopies: number }> };
        const out = await stub.firmMdBackfill();
        if (out.result === "renamed") renamed++;
        else if (out.result === "both") both.push(id);
        if (out.olderCopies > 0) olderCopies.push({ id, count: out.olderCopies });
      } catch (e) {
        failed.push(id);
        console.error("FIRM.md backfill failed", id, String(e).slice(0, 200));
      }
    }
    return json({ companies: ids.length, renamed, both, olderCopies, failed, next: ids.length === limit ? ids[ids.length - 1] : null });
  }
  // The files' totals in D1 (file_total, file-total.ts), from each
  // company's object (file-index.ts). POST {after?, limit?}, by company id,
  // "next" for the next page. backfill: each object writes its totals now.
  // check: each object's totals against D1's row, nothing written:
  // mismatches (a missing row counts as 0 files), objects whose kept count
  // isn't their rows' (countOff), objects the move left in another mode
  // than "do" (notMoved), companies whose object has no index (noObject).
  if ((path === "/admin/api/file-total/backfill" || path === "/admin/api/file-total/check") && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const after = typeof b?.after === "string" ? b.after : "";
    const limit = Math.min(Math.max(Math.floor(Number(b?.limit)) || 50, 1), 90);
    const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
    const ids = (results || []).map((r) => r.id);
    const next = ids.length === limit ? ids[ids.length - 1] : null;
    if (path.endsWith("/backfill")) return json({ companies: ids.length, ...(await fileTotalsBackfill(env, ids)), next });
    return json({ companies: ids.length, ...(await fileTotalsCheck(env, ids)), next });
  }
  // POST {company, after?, pages?}: one company's file index checked
  // against R2 and fixed (files-cron.ts reconcileFilesPages), whatever its
  // size: pages of 1000 keys (at most 50 a call), "next" to go on; when
  // done (next null), its kept total is counted again ("off": how far).
  if (path === "/admin/api/file-total/reconcile" && method === "POST") {
    const b = jsonObject(await request.text());
    const company = typeof b?.company === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(b.company) ? b.company : null;
    if (!company) return json({ error: "company: a company id" }, 400);
    await audit(env, actor, request, company);
    const pages = Math.min(Math.max(Math.floor(Number(b?.pages)) || 20, 1), 50);
    const res = json({ company, ...(await reconcileFilesPages(env, company, { after: typeof b?.after === "string" ? b.after : null, pages })) });
    const row = await env.DB.prepare(`SELECT id, brand FROM "company" WHERE id = ?`).bind(company).first<{ id: string; brand: string | null }>().catch(() => null);
    if (row) await companyAdminAudit(env, actor, row, request, "its file index checked against storage and fixed");
    return res;
  }
  // GET ?after=&limit=: a page of companies (by id; "next" for the next
  // page) and, per company, the app versions from before roles were
  // recorded, live or a rollback away, that judging by the company's
  // history (app-trust.ts) would leave without their secrets, live Stripe
  // key or phone key ("member"), or that match nothing in it since members
  // exist ("unmatched": they keep them; check by hand). moved: the app came
  // from another company. Read-only: run it before APP_TRUST_FROM is set
  // (judging: "on" once it is).
  if (path === "/admin/api/app-trust/dry-run" && method === "GET") {
    await audit(env, actor, request);
    const after = url.searchParams.get("after") || "";
    const limit = Math.min(Math.max(Math.floor(Number(url.searchParams.get("limit"))) || 50, 1), 200);
    const { results } = await env.DB.prepare(`SELECT c.id, c.slug, u.email AS owner FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id > ? ORDER BY c.id LIMIT ?`)
      .bind(after, limit)
      .all<{ id: string; slug: string | null; owner: string | null }>();
    const rows = results || [];
    const companies: { id: string; slug: string | null; owner: string | null; versions: unknown[] }[] = [];
    const failed: string[] = [];
    for (const c of rows) {
      try {
        const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)) as unknown as { appTrustDryRun(): Promise<unknown[]> };
        const versions = await stub.appTrustDryRun();
        if (versions.length) companies.push({ ...c, versions });
      } catch (e) {
        failed.push(c.id);
        console.error("app trust dry run failed", c.id, String(e).slice(0, 200));
      }
    }
    const from = Date.parse(String(env.APP_TRUST_FROM || ""));
    return json({ judging: Number.isFinite(from) && from <= Date.now() ? "on" : "off", scanned: rows.length, companies, failed, next: rows.length === limit ? rows[rows.length - 1].id : null });
  }
  // GET ?after=&limit=: a page of companies (by id; "next" for the next
  // page) with a page, in any app served from files, that has an old sign-up
  // form that would save (old-forms.ts), every such page, and who would get
  // the email about it (old-forms-gate.ts). Sends nothing, changes nothing.
  if (path === "/admin/api/old-forms/dry-run" && method === "GET") {
    await audit(env, actor, request);
    const after = url.searchParams.get("after") || "";
    const limit = Math.min(Math.max(Math.floor(Number(url.searchParams.get("limit"))) || 50, 1), 200);
    const save: SaveOldForms = async (html, page) => (await late()).saveOldForms(html, page);
    const out = await oldFormsDryRun(env, save, { after, limit });
    return json({ dryRun: true, wouldGet: out.companies.filter((c) => c.wouldGet).length, ...out });
  }
  // App runtimes (runtimes/index.ts; the rules: app-runtime.ts). GET: the
  // kept ones. POST {after?, limit?}: the app versions per runtime in one
  // page of companies (by id; "next" for the next page), after each moved
  // its versions off insecure or retired runtimes. A runtime with no
  // versions in any page can be retired.
  if (path === "/admin/api/runtimes" && method === "GET") {
    await audit(env, actor, request);
    return json({ current: RUNTIMES.current, baseline: RUNTIMES.baseline, kept: runtimeOrder(Object.keys(RUNTIMES.builds)), insecure: RUNTIMES.insecure });
  }
  if (path === "/admin/api/runtimes/count" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const after = typeof b?.after === "string" ? b.after : "";
    const limit = Math.min(Math.max(Math.floor(Number(b?.limit)) || 50, 1), 200);
    const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
    const ids = (results || []).map((r) => r.id);
    const versions: Record<string, number> = {};
    const moved: Record<string, number> = {};
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as { appRuntimes(): Promise<{ runtimes: Record<string, number>; moved: Record<string, number> }> };
        const r = await stub.appRuntimes();
        for (const [k, n] of Object.entries(r.runtimes)) versions[k] = (versions[k] || 0) + n;
        for (const [k, n] of Object.entries(r.moved)) moved[k] = (moved[k] || 0) + n;
      } catch (e) {
        failed.push(id);
        console.error("runtime count failed", id, String(e).slice(0, 200));
      }
    }
    return json({ companies: ids.length, versions, moved, failed, next: ids.length === limit ? ids[ids.length - 1] : null });
  }
  if ((path === "/admin/stripe-stats" || path === "/admin/api/stripe-stats") && method === "GET") {
    await audit(env, actor, request);
    return json(await subscriptionStats(env));
  }
  // Apps' cost against Cloudflare's own numbers (usage-reconcile.ts): POST
  // runs it now ({from?: "YYYY-MM-DD"} redoes days from then), GET shows the
  // last runs and this month's drift
  if (path === "/admin/api/usage/reconcile" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const from = typeof b?.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.from) ? b.from : undefined;
    const r = await reconcileUsage(env, { trigger: `admin:${actor.label}`.slice(0, 80), from });
    return json(r, r.ok ? 200 : 502);
  }
  // POST /admin/api/stripe/business-urls {mode?: "live"|"test", apply?, after?, limit?}:
  // connected accounts' business_profile.url to the website's address now
  // (after the move to openpolsia.app). Dry run unless apply is true.
  if (path === "/admin/api/stripe/business-urls" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text());
    const mode = b?.mode === "test" ? "test" : "live";
    const out = await updateBusinessUrls(env, mode, {
      apply: b?.apply === true,
      after: typeof b?.after === "string" ? b.after : undefined,
      limit: typeof b?.limit === "number" ? b.limit : undefined
    });
    return json(out);
  }
  // POST /admin/api/stripe/onboarding-reminders {}: the dry run of the daily
  // reminders to finish live Stripe onboarding: who would get one now
  // (Stripe read live; nothing claimed, minted or sent). {preview: true,
  // brand?: "firmkit"}: a sample of both texts, made-up values, to the
  // admin's own address only (stripe-onboarding-reminder.ts)
  if (path === "/admin/api/stripe/onboarding-reminders" && method === "POST") {
    await audit(env, actor, request);
    const b = jsonObject(await request.text()) || {};
    if (b.preview === true) {
      const me = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(actor.userId).first<{ email: string | null }>();
      const to = (me?.email || "").toLowerCase();
      if (!to || !adminEmails(env).includes(to)) return json({ error: "Only to an admin's own address" }, 400);
      const brand = b.brand === "firmkit" ? BRANDS.firmkit : BRANDS.openpolsia;
      let sent = 0;
      for (const [i, m] of (await sampleReminders(env.BETTER_AUTH_SECRET, brand)).entries()) {
        const ok = await sendPlatformEmail(env.RESEND_API_KEY, { to, subject: `[Preview ${i ? "client" : "founder"}] ${m.subject}`, text: m.text, html: m.html, brand, textIsData: true });
        if (ok) sent++;
      }
      return json({ preview: true, to, sent });
    }
    return json({ dryRun: true, ...(await sendOnboardingReminders(env, Date.now(), { dryRun: true })) });
  }
  if (path === "/admin/api/usage/reconcile" && method === "GET") {
    await audit(env, actor, request);
    try {
      return json(await reconcileReport(env.DB));
    } catch (e) {
      return json({ error: `The reconcile report failed: ${String((e as Error)?.message || e).slice(0, 300)}` }, 503);
    }
  }
  if (path === "/admin/send-report" && method === "POST") {
    await audit(env, actor, request);
    await sendDailyReport(env);
    return json({ sent: true });
  }

  // Company list
  // GET /admin/api/app-mail: email from apps across all companies: the
  // circuit breaker, the account's last 7 days, the thresholds (app-mail.ts)
  if (path === "/admin/api/app-mail" && method === "GET") {
    await audit(env, actor, request);
    // record: every company's week and the step it would have (mail-record.ts)
    return json({ ...(await appMailOverview(env)), record: await mailRecordOverview(env.DB) });
  }
  // POST /admin/api/app-mail/breaker {on: false} resets the circuit breaker
  // (all app email goes again); {on: true, reason} stops all app email
  if (path === "/admin/api/app-mail/breaker" && method === "POST") {
    await audit(env, actor, request);
    const body = jsonObject(await request.text());
    if (typeof body?.on !== "boolean") return json({ error: 'on is true (stop all app email) or false (reset the breaker)' }, 400);
    if (body.on) await tripBreaker(env.DB, `stopped by the owner${typeof body.reason === "string" && body.reason.trim() ? `: ${body.reason.trim().slice(0, 300)}` : ""}`);
    else await resetBreaker(env.DB);
    return json(await appMailOverview(env));
  }
  // POST /admin/api/mail-suppression {address, remove?}: whether an address
  // is on the platform's suppression list (outreach.ts; stored hashed), and
  // with remove: true take it off (a person asks, a bounce was a mistake)
  if (path === "/admin/api/mail-suppression" && method === "POST") {
    await audit(env, actor, request);
    const body = jsonObject(await request.text());
    if (typeof body?.address !== "string") return json({ error: "address is one email address" }, 400);
    return json(await platformListAdmin(env, body.address, body.remove === true));
  }

  // The usage wallets (wallet.ts). GET /admin/api/wallets: totals, this
  // month by kind, the wallets with the most credit, the last ledger rows.
  // GET /admin/api/wallet/:user (id or email): one wallet with 200 ledger
  // rows. POST /admin/api/wallet/:user/adjust {usd, reason}: a credit (+) or
  // debit (-) of at most $1,000, booked with the reason and the admin, and
  // audited with both (a refund on closing an account, a goodwill credit, a
  // correction)
  if (path === "/admin/api/wallets" && method === "GET") {
    await audit(env, actor, request);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 500);
    return json(await walletOverview(env.DB, { limit }));
  }
  const walletPath = path.match(/^\/admin\/api\/wallet\/([^/]+)(\/adjust)?$/);
  if (walletPath) {
    const ref = decodeURIComponent(walletPath[1]);
    const user = await env.DB.prepare(`SELECT id, email FROM "user" WHERE id = ?1 OR lower(email) = lower(?1) LIMIT 1`).bind(ref).first<{ id: string; email: string }>();
    if (!walletPath[2] && method === "GET") {
      await audit(env, actor, request);
      if (!user) return json({ error: "User not found" }, 404);
      const allowed = raiseAllowed(env, "paid", (await lastReconciledAt(env.DB)) || 0);
      return json({ user, ...(await walletView(env.DB, user.id, { allowed, ledger: 200 })) });
    }
    if (walletPath[2] && method === "POST") {
      const body = jsonObject(await request.text());
      const usdIn = body?.usd;
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      await audit(env, actor, request, null, { user: user?.id ?? ref, usd: usdIn, reason: reason.slice(0, 300) });
      if (!user) return json({ error: "User not found" }, 404);
      const refused = adjustmentError(usdIn, reason);
      if (refused) return json({ error: refused }, 400);
      const { id } = await adjustWallet(env.DB, { userId: user.id, usd: Math.round((usdIn as number) * 100) / 100, reason, actor: actor.label });
      await notifyCompanies(env, user.id);
      const n = await walletNumbers(env.DB, user.id);
      return json({ adjusted: id, user, balanceUsd: n.balance / 1e6, availableUsd: n.available / 1e6 });
    }
    return notFound();
  }

  if (path === "/admin/api/companies" && method === "GET") {
    await audit(env, actor, request);
    const q = `%${url.searchParams.get("q") || ""}%`;
    const status = url.searchParams.get("status");
    const limit = Math.min(Number(url.searchParams.get("limit") || 50), 500);
    const offset = Number(url.searchParams.get("offset") || 0);
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.name, c.slug, c.description, c.method, c.created_at, u.email AS owner_email,
              COALESCE(b.subscription_status, 'none') AS subscription_status,
              EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id) AS eval
         FROM company c JOIN "user" u ON u.id = c.user_id LEFT JOIN user_billing b ON b.user_id = c.user_id
        WHERE (c.name LIKE ?1 OR c.slug LIKE ?1 OR u.email LIKE ?1 OR COALESCE(c.description, '') LIKE ?1)
          AND (?2 IS NULL OR COALESCE(b.subscription_status, 'none') = ?2)
        ORDER BY c.created_at DESC LIMIT ?3 OFFSET ?4`
    )
      .bind(q, status, limit, offset)
      .all();
    return json({ companies: results ?? [], limit, offset });
  }

  // ---------- Eval companies (evals.ts, scripts/evals/run.mjs) ----------
  // POST /admin/api/eval/company {name, description?, tier: "free"|"paid", documents?: [{title, content}]}
  if (path === "/admin/api/eval/company" && method === "POST") {
    const b = jsonObject(await request.text());
    const name = typeof b?.name === "string" ? b.name.trim().slice(0, 80) : "";
    const description = typeof b?.description === "string" ? b.description.trim().slice(0, 2000) : "";
    if (!name) return json({ error: "name is required" }, 400);
    if (!isEvalTier(b?.tier)) return json({ error: 'tier must be "free" or "paid"' }, 400);
    const tier = b!.tier as EvalTier;
    // Everything checked before anything is made (no half-made companies)
    const documents = evalDocuments(b?.documents);
    if ("error" in documents) return json({ error: documents.error }, 400);
    const id = crypto.randomUUID();
    const slug = "ev-" + id.replace(/-/g, "").slice(0, 10);
    const now = nowIso();
    await audit(env, actor, request, id, { name, tier, documents: documents.list.length });
    await env.DB.batch([
      ...evalUserStatements(tier, now).map((s) => env.DB.prepare(s.sql).bind(...s.args)),
      env.DB.prepare(
        `INSERT INTO "company" (id, user_id, name, slug, description, method, source_input, created_at, active, activated_at)
         VALUES (?, ?, ?, ?, ?, 'describe', ?, ?, ?, ?)`
      ).bind(id, EVAL_USER_IDS[tier], name, slug, description || null, description || null, now, tier === "paid" ? 1 : null, tier === "paid" ? now : null),
      env.DB.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES (?, ?, ?)`).bind(id, tier, now)
    ]);
    // (no hint: the eval users have no country)
    const stub = newCompanyObject(env, id);
    let failure = "";
    try {
      const res = await stub.fetch(
        new Request("https://do/admin/eval-init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ companyId: id, companySlug: slug, companyName: name, userEmail: EVAL_USER_EMAILS[tier], userName: "Eval founder", documents: documents.list })
        })
      );
      if (!res.ok) failure = (await res.text()).slice(0, 300);
    } catch (e) {
      failure = String(e).slice(0, 300);
    }
    if (failure) {
      // Undo: no half-made eval company stays behind
      await stub.fetch(new Request("https://do/destroy", { method: "DELETE" })).catch(() => {});
      await forgetAudit(env.DB, id).catch(() => {});
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id IN (?, ?)`).bind(id, EVAL_USER_IDS.free, EVAL_USER_IDS.paid),
        env.DB.prepare(`UPDATE eval_company SET deleted_at = ? WHERE id = ?`).bind(nowIso(), id)
      ]);
      return json({ error: "eval-init failed (undone): " + failure }, 500);
    }
    return json({ id, slug, name, tier, website: platformAppUrl("site", slug, "production") });
  }
  // GET /admin/api/eval/companies: the eval companies that still exist
  if (path === "/admin/api/eval/companies" && method === "GET") {
    await audit(env, actor, request);
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.name, c.slug, e.tier, e.created_at FROM eval_company e JOIN "company" c ON c.id = e.id
        WHERE e.deleted_at IS NULL ORDER BY e.created_at DESC LIMIT 200`
    ).all();
    return json({ companies: results ?? [] });
  }
  // POST /admin/api/eval/company/<id>/mcp-token: an MCP access token for this
  // eval company (its eval owner, pinned to it; scripts/evals/run.mjs runs
  // the founder's Claude with it). Only eval companies, never a customer's.
  const evalToken = path.match(/^\/admin\/api\/eval\/company\/([^/]+)\/mcp-token$/);
  if (evalToken && method === "POST") {
    const row = await env.DB.prepare(
      `SELECT c.id, c.user_id FROM eval_company e JOIN "company" c ON c.id = e.id WHERE (c.id = ?1 OR c.slug = ?1) AND e.deleted_at IS NULL AND c.user_id IN (?2, ?3)`
    )
      .bind(evalToken[1], EVAL_USER_IDS.free, EVAL_USER_IDS.paid)
      .first<{ id: string; user_id: string }>();
    await audit(env, actor, request, row?.id ?? null);
    if (!row) return json({ error: "No eval company with this id (customer companies get no token here)" }, 404);
    const issuer = issuerOf(env, url);
    const token = await issueEvalToken(env.DB, row.user_id, row.id, issuer);
    return json({ token, mcp: resourceOf(issuer), expiresAt: new Date(Date.now() + EVAL_TOKEN_TTL_MS).toISOString() });
  }
  // DELETE /admin/api/eval/company/<id>: only eval companies, never a customer's
  const evalDel = path.match(/^\/admin\/api\/eval\/company\/([^/]+)$/);
  if (evalDel && method === "DELETE") {
    const row = await env.DB.prepare(
      `SELECT e.id FROM eval_company e JOIN "company" c ON c.id = e.id WHERE (c.id = ?1 OR c.slug = ?1) AND e.deleted_at IS NULL AND c.user_id IN (?2, ?3)`
    )
      .bind(evalDel[1], EVAL_USER_IDS.free, EVAL_USER_IDS.paid)
      .first<{ id: string }>();
    await audit(env, actor, request, row?.id ?? null);
    if (!row) return json({ error: "No eval company with this id (customer companies can't be deleted here)" }, 404);
    await revokeEvalGrants(env.DB, row.id).catch((e) => console.log("eval company eval grants revoke failed", String(e).slice(0, 120)));
    await forgetMcpCompany(env.DB, row.id).catch((e) => console.log("eval company mcp forget failed", String(e).slice(0, 120)));
    await forgetRoutineTriggers(env.DB, row.id).catch((e) => console.log("eval company routine triggers forget failed", String(e).slice(0, 120)));
    await forgetSocialAccounts(env, row.id).catch((e) => console.log("eval company social accounts forget failed", String(e).slice(0, 120)));
    await forgetMeet(env, row.id).catch((e) => console.log("eval company meet forget failed", String(e).slice(0, 120)));
    await forgetAudit(env.DB, row.id).catch((e) => console.log("eval company audit forget failed", String(e).slice(0, 120)));
    await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(row.id)).fetch(new Request("https://do/destroy", { method: "DELETE" }));
    await removeCompanyDomains(env, row.id, true).catch((e) => console.log("eval company domain release failed", String(e).slice(0, 120)));
    await removeMailDomain(env, row.id, true).catch((e) => console.log("eval company mail domain release failed", String(e).slice(0, 120)));
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id IN (?, ?)`).bind(row.id, EVAL_USER_IDS.free, EVAL_USER_IDS.paid),
      env.DB.prepare(`UPDATE eval_company SET deleted_at = ? WHERE id = ?`).bind(nowIso(), row.id)
    ]);
    // Its files in R2, as for a deleted customer company (queued first, so
    // the cron finishes what this doesn't; files.ts)
    try {
      await cleanupFiles(env, cleanupPrefix(row.id));
    } catch (e) {
      console.log("eval company files cleanup failed", String(e).slice(0, 120));
    }
    return json({ deleted: row.id });
  }

  // One company: everything
  const m = path.match(/^\/admin\/api\/company\/([^/]+)(\/.*)?$/);
  if (m) {
    const found = await companyStub(env, m[1]);
    if (!found) return json({ error: "Company not found" }, 404);
    const { company, stub } = found;
    const sub = m[2] || "";
    // A write's body, read once
    const bodyText = method === "POST" ? await request.text() : "";
    const body = method === "POST" ? jsonObject(bodyText) : null;
    await audit(env, actor, request, company.id);
    // In the company's activity after it ran: a dry run as a view, nothing for a refusal
    const dryRun = (sub === "/stripe/fee-returns" || sub === "/stripe/fee-rebate") && body?.apply !== true;
    const res = await (async (): Promise<Response> => {
      const doGet = async (p: string) => {
        const r = await stub.fetch(new Request("https://do" + p));
        return r.ok ? r.json() : null;
      };

      // POST /admin/api/company/:id/phone/meter: charge this company's phone
      // usage now (the last days and today), as the daily run does; for
      // support and checks (phone.ts)
      if (sub === "/phone/meter" && method === "POST") {
        return json(await meterPhoneUsage(env, Date.now(), { companyId: company.id, today: true }));
      }
      // POST /admin/api/company/:id/usage/budget {usd, force?}: the apps'
      // monthly budget (founders have no field for it). Lower than the plan's
      // default, or up to $500 for a paid company while raising is allowed
      // (RECONCILE_OK and a recent reconciliation, usage.ts raiseAllowed);
      // force: true sets it up to $500 whatever the gate says (an override)
      if (sub === "/usage/budget" && method === "POST") {
        const out = await (stub as unknown as { appSetBudget(v: unknown, force: boolean): Promise<{ usage: unknown } | { error: string }> }).appSetBudget(body?.usd, body?.force === true);
        return json(out, "error" in out ? 400 : 200);
      }
      // POST /admin/api/company/:id/usage/cloud {month: "YYYY-MM", ignore?: true|false}:
      // set a month's Cloudflare numbers aside for this company (deleted and
      // not taken again, e.g. after a wrong stop), or take them again
      if (sub === "/usage/cloud" && method === "POST") {
        const out = await (stub as unknown as { appIgnoreCloud(m: string, ignore: boolean): Promise<{ usage: unknown } | { error: string }> }).appIgnoreCloud(String(body?.month || ""), body?.ignore !== false);
        return json(out, "error" in out ? 400 : 200);
      }

      // POST /admin/api/company/:id/stripe/fee-returns {mode?: "live"|"test", apply?: true, after?, limit?, includeDisputes?: 1}:
      // OpenPolsia's fee on the company's refunds that didn't go back (refunds
      // from before fees went back by themselves); lost disputes only with
      // includeDisputes (1 or true), and only those lost from the start of
      // that rule (older ones keep the fee), one page of up to 100
      // charges (newest first; pass the answer's `next` as `after` for the
      // next page). A dry run by default: the charges and how much of each fee
      // would go back; apply: true returns it (what went back is read from
      // Stripe first, so never twice). A failure stops the page: the answer
      // has what went back before it and the error (502). Nothing else
      // touches past refunds.
      if (sub === "/stripe/fee-returns" && method === "POST") {
        const mode = body?.mode === "test" ? "test" : body?.mode === undefined || body?.mode === "live" ? "live" : null;
        if (!mode) return json({ error: 'mode is "live" (the default) or "test"' }, 400);
        const after = typeof body?.after === "string" ? body.after : undefined;
        const limit = typeof body?.limit === "number" ? body.limit : undefined;
        try {
          const includeDisputes = body?.includeDisputes === true || body?.includeDisputes === 1 || body?.includeDisputes === "1";
          const out = await returnPastFees(env, company.id, mode, { apply: body?.apply === true, after, limit, includeDisputes });
          return json(out, "charges" in out ? (out.error ? 502 : 200) : 400);
        } catch (e) {
          return json({ error: e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e).slice(0, 300) }, 502);
        }
      }

      // POST /admin/api/company/:id/stripe/fee-rate {bps: 750 | null}: the
      // company's own rate on its sales for a big-volume deal (fee.ts), in
      // basis points from 0 to the standard 1000 (10%); null back to the
      // standard. Only what the founder and the AI are told and what the
      // estimate uses: Stripe takes what its Platform pricing rule for the
      // account says, so set the deal there too (/admin/metrics lists
      // payments where Stripe took more than the rate).
      if (sub === "/stripe/fee-rate" && method === "POST") {
        const bps = body?.bps;
        if (bps !== null && !validFeeBps(bps)) return json({ error: `bps is a whole number from 0 to ${FEE_BPS} (${percentText(FEE_BPS)}), or null for the standard fee` }, 400);
        try {
          await env.DB.prepare(`UPDATE "company" SET fee_bps = ? WHERE id = ?`).bind(bps, company.id).run();
        } catch (e) {
          return json({ error: `not saved (migration 0069 applied?): ${String((e as Error)?.message || e).slice(0, 200)}` }, 500);
        }
        const now = await companyFeeBps(env.DB, company.id);
        return json({ company: company.id, feeBps: bps, fee: feeText(now), note: "Set the same rate for this company's Stripe account in Stripe's Platform pricing (live and test); Stripe takes what that rule says." });
      }

      // POST /admin/api/company/:id/stripe/fee-rebate {month: "2026-12", mode?: "live"|"test", apply?: true, calls?}:
      // the monthly refund of OpenPolsia's fee above the brackets for one
      // month that is over (stripe-fee-rebates.ts): the month in euros, per
      // currency the revenue, what OpenPolsia kept, the bracket fee's part
      // and the refunds. A dry run by default; apply: true makes them with
      // the month's lease (409 while the cron checks it) and brings its row
      // up to date, which also clears a failed one. At most `calls` Stripe
      // calls (default 200, at most 900); what is owed is read from Stripe
      // first, so the cron and this never refund twice.
      if (sub === "/stripe/fee-rebate" && method === "POST") {
        const mode = body?.mode === "test" ? "test" : body?.mode === undefined || body?.mode === "live" ? "live" : null;
        if (!mode) return json({ error: 'mode is "live" (the default) or "test"' }, 400);
        try {
          const out = await adminRebateMonth(env, company.id, mode, String(body?.month || ""), {
            apply: body?.apply === true,
            calls: typeof body?.calls === "number" ? body.calls : undefined
          });
          return json(out, out.outcome === "locked" ? 409 : out.error ? 502 : 200);
        } catch (e) {
          return json({ error: e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e).slice(0, 300) }, 502);
        }
      }

      // GET /admin/api/company/:id/apps/:name/logs?env=production|preview&limit=50:
      // an app's last log lines (as the dashboard's Logs fold has them)
      const appLogs = sub.match(/^\/apps\/([a-z0-9-]{2,30})\/logs$/);
      if (appLogs && method === "GET") {
        const q = new URLSearchParams({
          app: appLogs[1],
          env: url.searchParams.get("env") === "preview" ? "preview" : "production",
          limit: String(Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50)))
        });
        const r = await stub.fetch(new Request(`https://do/app-logs?${q}`));
        return json(await r.json().catch(() => ({ error: `company returned ${r.status}` })), r.status);
      }

      if (sub === "" && method === "GET") {
        // Bounded and side-effect free (see /admin-data in company-do.ts)
        const full = url.searchParams.get("full") === "1" ? "?full=1" : "";
        const [data, analytics] = await Promise.all([doGet("/admin-data" + full), doGet("/analytics/totals")]);
        return json({ company, ...(data as object), analytics });
      }
      // App kill switch: POST /admin/api/company/:id/apps/:name/disable {reason?} (or /enable)
      const appToggle = sub.match(/^\/apps\/([a-z0-9-]{2,30})\/(disable|enable)$/);
      if (appToggle && method === "POST") {
        return stub.fetch(
          new Request(`https://do/apps/${appToggle[1]}/${appToggle[2]}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: bodyText || "{}"
          })
        );
      }
      // POST /admin/api/company/:id/apps/:name/runtime {force?, paths?}: the
      // app to the current runtime after its check (apps.ts upgradeRuntime)
      const appRuntime = sub.match(/^\/apps\/([a-z0-9-]{2,30})\/runtime$/);
      if (appRuntime && method === "POST") {
        const paths = Array.isArray(body?.paths) ? body.paths.filter((p: unknown): p is string => typeof p === "string") : undefined;
        const out = await (stub as unknown as { appUpgradeRuntime(app: string, o: { force?: boolean; paths?: string[] }): Promise<Record<string, unknown>> }).appUpgradeRuntime(appRuntime[1], { force: body?.force === true, paths });
        return json(out, "error" in out ? 409 : 200);
      }
      if (sub === "/apps" && method === "GET") return json(await doGet("/apps"));
      // GET /admin/api/company/:id/app-mail: its app email (paused, today's
      // numbers, last 7 days); POST {paused: false} turns it back on (the
      // counted bounces and complaints are forgiven), {paused: true, reason}
      // pauses it
      const mailStub = stub as unknown as { appMailStatus(): Promise<unknown>; appMailSetPaused(p: boolean, r?: string): Promise<unknown> };
      if (sub === "/app-mail" && method === "GET") return json(await mailStub.appMailStatus());
      if (sub === "/app-mail" && method === "POST") {
        if (typeof body?.paused !== "boolean") return json({ error: "paused is true or false" }, 400);
        return json(await mailStub.appMailSetPaused(body.paused, typeof body.reason === "string" ? body.reason : undefined));
      }
      return json({ error: "Not found" }, 404);
    })();
    if (ran(res)) await companyAdminAudit(env, actor, company, request, companyPart(sub, url), dryRun);
    return res;
  }

  if (path === "/admin/api/audit" && method === "GET") {
    await audit(env, actor, request);
    const limit = Math.min(Number(url.searchParams.get("limit") || 100), 1000);
    const { results } = await env.DB.prepare(`SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?`).bind(limit).all();
    return json({ audit: results ?? [] });
  }

  return path.startsWith("/admin/api/") ? json({ error: "Not found" }, 404) : notFound();
}

/** What a call on /admin/api/company/<id><sub> looks at or changes, for
 *  the company's activity: the part, never a body or the content */
function companyPart(sub: string, url: URL): string {
  if (sub === "") return url.searchParams.get("full") === "1" ? "the company's data in full: documents, tasks, chat, email, tool logs, apps, secret names (not values)" : "the company's data: documents, tasks, chat, email, tool logs, apps, secret names (not values)";
  const app = sub.match(/^\/apps\/([a-z0-9-]{2,30})\/(logs|disable|enable|runtime)$/);
  if (app) return app[2] === "logs" ? `app ${app[1]}: its logs` : app[2] === "runtime" ? `app ${app[1]}: its runtime` : `app ${app[1]}: ${app[2]}d`;
  const known: Record<string, string> = {
    "/apps": "the list of apps",
    "/app-mail": "app email: paused or not, its numbers",
    "/phone/meter": "phone usage charged",
    "/usage/budget": "the apps' monthly budget",
    "/usage/cloud": "a month's Cloudflare usage numbers",
    "/stripe/fee-returns": "Stripe: fees on refunds",
    "/stripe/fee-rate": "Stripe: its fee rate",
    "/stripe/fee-rebate": "Stripe: a month's fee rebate"
  };
  return known[sub] || sub.slice(0, 100);
}

// ---------- The access page ----------
function accessPage(p: {
  email: string;
  hasPasskey: boolean;
  unlocked: boolean;
  code: string;
  codeInvalid: boolean;
  client: string;
  requestedAt: string;
  next: string;
}) {
  const esc = escapeHtml;
  const body = p.code
    ? `<h2>Approve API login</h2>
       <p>A client asks for admin access to all companies for 30 days.</p>
       <table><tr><td>Code</td><td><b style="font-size:20px;letter-spacing:2px">${esc(p.code)}</b></td></tr>
       <tr><td>Client</td><td>${esc(p.client)}</td></tr><tr><td>Requested</td><td>${esc(p.requestedAt.slice(0, 19).replace("T", " "))} UTC</td></tr></table>
       <p>Only approve if you started this login yourself and the code matches.</p>
       <button onclick="unlock('${esc(p.code)}')">Approve with passkey</button>`
    : p.codeInvalid
      ? `<p class="err">This login code is unknown or expired. Start the login again.</p>`
      : p.unlocked
        ? `<p>Admin is unlocked for this browser (12 hours).</p>${p.next ? `<p><a href="${esc(p.next)}">Continue →</a></p>` : `<p><a href="/admin/metrics">Metrics →</a></p>`}`
        : p.hasPasskey
          ? `<button onclick="unlock('')">Unlock admin with passkey</button>`
          : "";
  const register = !p.hasPasskey
    ? `<h2>Set up your passkey</h2><p>Admin access needs a passkey (Touch ID, phone or security key). Register one now.</p><button onclick="register()">Register passkey</button>`
    : p.unlocked && !p.code
      ? `<p style="margin-top:24px"><button class="secondary" onclick="register()">Add another passkey</button></p>`
      : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin access — Open Polsia</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;color:#111}
h1{font-family:Georgia,serif}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer}
button.secondary{background:#eee;color:#111}td{padding:4px 12px 4px 0;vertical-align:top}.err{color:#b00020}.ok{color:#065f46}</style></head><body>
<h1>Admin access</h1><p style="color:#555">Signed in as ${esc(p.email)}</p>
${register}${body}<p id="msg"></p>
<script>
const b2u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const u2b=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const msg=(t,ok)=>{const m=document.getElementById('msg');m.textContent=t;m.className=ok?'ok':'err'};
async function post(p,b){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j}
function credJSON(c){if(c.toJSON)return c.toJSON();const r=c.response,o={id:c.id,rawId:b2u(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),authenticatorAttachment:c.authenticatorAttachment,response:{clientDataJSON:b2u(r.clientDataJSON)}};
if(r.attestationObject){o.response.attestationObject=b2u(r.attestationObject);o.response.transports=r.getTransports?r.getTransports():[]}else{o.response.authenticatorData=b2u(r.authenticatorData);o.response.signature=b2u(r.signature);if(r.userHandle)o.response.userHandle=b2u(r.userHandle)}return o}
async function register(){try{const {options,challengeId}=await post('/admin/passkey/register/options');
const pk=PublicKeyCredential.parseCreationOptionsFromJSON?PublicKeyCredential.parseCreationOptionsFromJSON(options):{...options,challenge:u2b(options.challenge),user:{...options.user,id:u2b(options.user.id)},excludeCredentials:(options.excludeCredentials||[]).map(c=>({...c,id:u2b(c.id)}))};
const c=await navigator.credentials.create({publicKey:pk});await post('/admin/passkey/register/verify',{challengeId,response:credJSON(c)});msg('Passkey registered. Admin unlocked.',true);setTimeout(()=>location.reload(),800)}catch(e){msg('Failed: '+e.message)}}
async function unlock(code){try{const {options,challengeId}=await post('/admin/passkey/auth/options');
const pk=PublicKeyCredential.parseRequestOptionsFromJSON?PublicKeyCredential.parseRequestOptionsFromJSON(options):{...options,challenge:u2b(options.challenge),allowCredentials:(options.allowCredentials||[]).map(c=>({...c,id:u2b(c.id)}))};
const c=await navigator.credentials.get({publicKey:pk});const r=await post('/admin/passkey/auth/verify',{challengeId,response:credJSON(c),userCode:code||undefined});
if(code){msg(r.approved?'Approved. The client now has access for 30 days.':'Code expired; start the login again.',r.approved);document.querySelector('button').remove()}else{msg('Unlocked.',true);setTimeout(()=>location.href=${JSON.stringify(p.next || "/admin/access").replace(/</g, "\\u003c")},600)}}catch(e){msg('Failed: '+e.message)}}
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
