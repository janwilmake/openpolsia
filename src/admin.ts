// Owner admin access.
//
// Web: Google sign-in as an ADMIN_EMAILS user PLUS a passkey check (valid 12 h,
// kept in a signed cookie). API clients (e.g. a Claude Code session) use a
// device login: the client asks for a code, the owner approves it on
// /admin/access with the passkey, and the client gets a bearer token that
// expires after 12 hours. Every admin call is written to admin_audit.

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from "@simplewebauthn/server";
import type { Env } from "./types";
import type { Auth } from "./auth";
import { adminMetricsResponse, taskOutcomes } from "./pages/admin-metrics";
import { reconcileUsage, reconcileReport } from "./usage-reconcile";
import { sendDailyReport } from "./monitor";
import { subscriptionStats } from "./stripe";
import { returnPastFees, StripeApiError, updateBusinessUrls } from "./stripe-connect";
import { adminWriteRefusal } from "./admin-guard";
import { parseAdminChat, cutToolCalls, taskLog } from "./admin-run";
import { EVAL_USER_IDS, EVAL_USER_EMAILS, evalUserStatements, isEvalTier, evalDocuments, hasEvalTable, type EvalTier } from "./evals";
import { removeCompanyDomains } from "./domains";
import { platformAppUrl } from "./app-address";
import { removeMailDomain } from "./mail-domain";
import { cleanupFiles, cleanupPrefix } from "./files";
import { SUPPORT_SCOPE } from "./support-tasks";

const HOURS = 3600 * 1000;
const STEPUP_MS = 12 * HOURS;
const TOKEN_MS = 12 * HOURS;
const DEVICE_MS = 10 * 60 * 1000;
const COOKIE = "op_admin";

type Actor = { userId: string; label: string };

// --- small helpers ---
const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const randomToken = (bytes: number) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
async function sha256hex(s: string) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}
const nowIso = () => new Date().toISOString();
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const notFound = () => new Response("Not found", { status: 404 });

function adminEmails(env: Env) {
  return (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** The Google-signed-in admin, without the passkey check. */
async function googleAdmin(request: Request, env: Env, auth: Auth) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;
  const email = (session.user.email || "").toLowerCase();
  return adminEmails(env).includes(email) ? { userId: session.user.id, email } : null;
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
    const row = await env.DB.prepare(`SELECT id, user_id FROM admin_token WHERE token_hash = ? AND expires_at > ?`)
      .bind(await sha256hex(bearer[1]), nowIso())
      .first<{ id: string; user_id: string }>();
    return row ? { userId: row.user_id, label: `token:${row.id}` } : null;
  }
  const g = await googleAdmin(request, env, auth);
  if (!g) return null;
  return (await hasStepup(request, env, g.userId)) ? { userId: g.userId, label: `web:${g.email}` } : "needs-passkey";
}

/** `detail`: what a call that runs the AI or makes an eval company asked
 *  for (mode, persist, the message or title), kept with the path. */
async function audit(env: Env, actor: Actor, request: Request, companyId?: string | null, detail?: Record<string, unknown> | null) {
  const url = new URL(request.url);
  const row = [nowIso(), actor.label, request.method, url.pathname + url.search, companyId ?? null] as const;
  // Before migration 0025 there is no detail column: the call is still
  // logged, with the detail on the worker log
  if (auditHasDetail.get(env.DB) !== false) {
    try {
      await env.DB.prepare(`INSERT INTO admin_audit (at, actor, method, path, company_id, detail) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(...row, detail ? JSON.stringify(detail).slice(0, 4000) : null)
        .run();
      auditHasDetail.set(env.DB, true);
      return;
    } catch (e) {
      if (!/detail/i.test(String(e))) throw e;
      auditHasDetail.set(env.DB, false);
    }
  }
  if (detail) console.log(JSON.stringify({ admin_audit_detail: { path: row[3], detail } }).slice(0, 4000));
  await env.DB.prepare(`INSERT INTO admin_audit (at, actor, method, path, company_id) VALUES (?, ?, ?, ?, ?)`).bind(...row).run();
}
/** Per D1 binding: whether admin_audit has the detail column (not set: not known yet; false lasts for the isolate) */
const auditHasDetail = new WeakMap<object, boolean>();

/** A JSON body as an object, or null. */
function jsonObject(text: string): Record<string, any> | null {
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** For the audit log: what a chat turn or task asked for. */
function runDetail(sub: string, method: string, body: Record<string, any> | null): Record<string, unknown> | null {
  if (method !== "POST" || !body) return null;
  if (sub === "/chat") {
    const mode = body.mode === "write" ? "write" : "read";
    return { mode, persist: typeof body.persist === "boolean" ? body.persist : mode === "write", message: String(body.message ?? "").slice(0, 2000) };
  }
  if (sub === "/task") {
    return { mode: body.mode === "write" ? "write" : "read", wait: !!body.wait, title: String(body.title ?? "").slice(0, 300), description: String(body.description ?? "").slice(0, 1500) };
  }
  return null;
}

const TASK_WAIT_MS = 5 * 60 * 1000;
const TASK_POLL_MS = 3000;

/** A task's status and log for the admin API, with the model, tokens and
 *  cost of its last run (task.run_usage, written by the company DO). */
function taskReport(taskId: string, data: any, full: boolean, extra: Record<string, unknown> = {}) {
  const task = data?.task ?? null;
  const status = task?.status ?? "unknown";
  let usage: Record<string, any> | null = null;
  try {
    usage = task?.run_usage ? JSON.parse(task.run_usage) : null;
  } catch {}
  return {
    id: taskId,
    status,
    done: status === "completed" || status === "failed",
    timedOut: "waitedMs" in extra ? status !== "completed" && status !== "failed" : undefined,
    mode: !task ? undefined : task.scope === SUPPORT_SCOPE.read ? "read" : task.scope === SUPPORT_SCOPE.done ? "used" : "write",
    task: task ? { title: task.title, description: task.description, created_at: task.created_at, source: task.source, scope: task.scope } : null,
    model: usage?.model ?? null,
    costUsd: usage?.costUsd ?? 0,
    usage: usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens } : null,
    ...taskLog(Array.isArray(data?.messages) ? data.messages : [], full),
    ...extra
  };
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
    if (row.status !== "approved" || !row.token) return json({ error: "already_used" }, 400);
    await env.DB.prepare(`UPDATE admin_device SET status = 'used', token = NULL WHERE device_code = ?`).bind(row.device_code).run();
    return json({ token: row.token, expires_at: row.token_expires_at });
  }

  // ---------- Passkey pages and ceremonies (Google admin required) ----------
  if (path === "/admin/access" || path.startsWith("/admin/passkey/")) {
    const g = await googleAdmin(request, env, auth);
    if (!g) {
      if (path === "/admin/access" && method === "GET") {
        const res = await auth.api.signInSocial({ body: { provider: "google", callbackURL: url.pathname + url.search } });
        if ((res as any).url) return Response.redirect((res as any).url, 302);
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
      if (b.userCode) {
        const token = "opa_" + randomToken(32);
        const expires = new Date(Date.now() + TOKEN_MS).toISOString();
        const res = await env.DB.prepare(
          `UPDATE admin_device SET status = 'approved', token = ?, token_expires_at = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?`
        )
          .bind(token, expires, String(b.userCode), nowIso())
          .run();
        if (res.meta.changes) {
          await env.DB.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(randomToken(8), await sha256hex(token), g.userId, nowIso(), expires)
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

  // Pages and reports
  if (path === "/admin/metrics" && method === "GET") {
    await audit(env, actor, request);
    return adminMetricsResponse(env);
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
  if (path === "/admin/api/usage/reconcile" && method === "GET") {
    await audit(env, actor, request);
    return json((await reconcileReport(env.DB)) ?? { error: "Reconciliation needs migration 0031 (usage_reconcile_run)" });
  }
  if (path === "/admin/send-report" && method === "POST") {
    await audit(env, actor, request);
    await sendDailyReport(env);
    return json({ sent: true });
  }
  if ((path === "/admin/ai-activity" || path === "/admin/api/ai-activity") && method === "GET") {
    await audit(env, actor, request);
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Math.min(Number(url.searchParams.get("limit") || 100), 200);
    const companies = await env.DB.prepare(`SELECT id FROM company ORDER BY created_at LIMIT ? OFFSET ?`).bind(limit, offset).all<{ id: string }>();
    const results = await Promise.all(
      (companies.results ?? []).map(async (c) => {
        try {
          const res = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)).fetch(new Request("https://do/stats"));
          return res.ok ? await res.json() : null;
        } catch {
          return null;
        }
      })
    );
    return json({ offset, count: companies.results?.length ?? 0, results });
  }

  if (path === "/admin/api/task-outcomes" && method === "GET") {
    await audit(env, actor, request);
    return json(await taskOutcomes(env.DB));
  }

  // GET /admin/api/apps/unmoved-databases?offset=0&limit=100: every company
  // DO (a page of them, oldest first) asked for class App databases that may
  // still be only in the company DO (apps.ts unmovedDatabases), also of
  // apps in the trash. Read-only; `next` is the offset of the next page.
  if (path === "/admin/api/apps/unmoved-databases" && method === "GET") {
    await audit(env, actor, request);
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
    const limit = Math.min(Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 100)), 500);
    const { results } = await env.DB.prepare(`SELECT id, slug FROM company ORDER BY created_at, id LIMIT ? OFFSET ?`).bind(limit, offset).all<{ id: string; slug: string }>();
    const companies = results ?? [];
    const found: Record<string, unknown>[] = [];
    const failed: { companyId: string; slug: string; error: string }[] = [];
    for (let i = 0; i < companies.length; i += 10) {
      await Promise.all(
        companies.slice(i, i + 10).map(async (c) => {
          try {
            const res = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)).fetch(new Request("https://do/apps/unmoved-databases"));
            const { unmoved } = (await res.json()) as { unmoved: Record<string, unknown>[] };
            for (const u of unmoved || []) found.push({ companyId: c.id, slug: c.slug, ...u });
          } catch (e) {
            failed.push({ companyId: c.id, slug: c.slug, error: String((e as Error)?.message || e).slice(0, 200) });
          }
        })
      );
    }
    return json({ checked: companies.length, next: companies.length === limit ? offset + limit : null, unmoved: found, failed });
  }

  // Company list
  if (path === "/admin/api/companies" && method === "GET") {
    await audit(env, actor, request);
    const q = `%${url.searchParams.get("q") || ""}%`;
    const status = url.searchParams.get("status");
    const limit = Math.min(Number(url.searchParams.get("limit") || 50), 500);
    const offset = Number(url.searchParams.get("offset") || 0);
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.name, c.slug, c.description, c.method, c.created_at, u.email AS owner_email,
              COALESCE(b.subscription_status, 'none') AS subscription_status,
              ${(await hasEvalTable(env.DB)) ? "EXISTS (SELECT 1 FROM eval_company e WHERE e.id = c.id)" : "0"} AS eval
         FROM company c JOIN "user" u ON u.id = c.user_id LEFT JOIN user_billing b ON b.user_id = c.user_id
        WHERE (c.name LIKE ?1 OR c.slug LIKE ?1 OR u.email LIKE ?1 OR COALESCE(c.description, '') LIKE ?1)
          AND (?2 IS NULL OR COALESCE(b.subscription_status, 'none') = ?2)
        ORDER BY c.created_at DESC LIMIT ?3 OFFSET ?4`
    )
      .bind(q, status, limit, offset)
      .all();
    return json({ companies: results ?? [], limit, offset });
  }

  // ---------- Eval companies (evals.ts, scripts/eval.mjs) ----------
  // POST /admin/api/eval/company {name, description?, tier: "free"|"paid", documents?: [{title, content}]}
  const evalPath = path === "/admin/api/eval/companies" || path === "/admin/api/eval/company" || path.startsWith("/admin/api/eval/company/");
  if (evalPath && !(await hasEvalTable(env.DB))) return json({ error: "Eval companies need migration 0025 (eval_company)" }, 503);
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
    const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id));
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
    // A write's body, read once (the audit keeps what a chat turn or task asked for)
    const bodyText = method === "POST" ? await request.text() : "";
    const body = method === "POST" ? jsonObject(bodyText) : null;
    await audit(env, actor, request, company.id, runDetail(sub, method, body));
    const full = url.searchParams.get("full") === "1";
    const doGet = async (p: string) => {
      const r = await stub.fetch(new Request("https://do" + p));
      return r.ok ? r.json() : null;
    };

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

    // POST /admin/api/company/:id/stripe/fee-returns {mode?: "live"|"test", apply?: true, after?, limit?}:
    // OpenPolsia's fee on the company's refunds that didn't go back (refunds
    // from before fees went back by themselves), one page of up to 100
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
        const out = await returnPastFees(env, company.id, mode, { apply: body?.apply === true, after, limit });
        return json(out, "charges" in out ? (out.error ? 502 : 200) : 400);
      } catch (e) {
        return json({ error: e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e).slice(0, 300) }, 502);
      }
    }

    // POST /admin/api/company/:id/chat {message, mode?: "read"|"write", persist?}
    // One chat turn of the company AI, answered in full (admin-run.ts).
    // Tool results are cut to 4,000 characters (?full=1: as is).
    if (sub === "/chat" && method === "POST") {
      const p = parseAdminChat(body);
      if ("error" in p) return json({ error: p.error }, 400);
      const r = await stub.fetch(
        new Request("https://do/admin/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...p,
            companyId: company.id,
            companySlug: company.slug,
            companyName: company.name,
            ownerUserId: company.user_id,
            ownerEmail: company.owner_email,
            ownerName: company.owner_name
          })
        })
      );
      const out = (await r.json().catch(() => ({ error: `company returned ${r.status}` }))) as Record<string, any>;
      if (Array.isArray(out.toolCalls)) out.toolCalls = cutToolCalls(out.toolCalls, full);
      return json({ company: { id: company.id, slug: company.slug, name: company.name }, ...out }, r.status);
    }

    // POST /admin/api/company/:id/task {title, description?, mode?: "read"|"write", wait?: boolean}
    // A one-off task from OpenPolsia support (shown so on the dashboard,
    // never charged; mode read: only the admin_read tools). wait: up to 5
    // minutes for it to finish, then its status and log.
    if (sub === "/task" && method === "POST") {
      if (!body || typeof body.title !== "string" || !body.title.trim()) return json({ error: "title is required" }, 400);
      if (body.mode !== undefined && body.mode !== "read" && body.mode !== "write") return json({ error: 'mode must be "read" or "write"' }, 400);
      const r = await stub.fetch(
        new Request("https://do/tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: body.title, description: body.description, mode: body.mode ?? "read" })
        })
      );
      const created = (await r.json().catch(() => ({}))) as { id?: string; mode?: string; error?: string };
      if (!r.ok || !created.id || !body.wait) return json(created, r.status);
      const started = Date.now();
      let data: any = null;
      while (Date.now() - started < TASK_WAIT_MS) {
        await new Promise((res) => setTimeout(res, TASK_POLL_MS));
        data = await doGet(`/admin/task/${created.id}`);
        const status = data?.task?.status;
        if (status === "completed" || status === "failed") break;
      }
      return json(taskReport(created.id, data, full, { waitedMs: Date.now() - started }));
    }
    // GET /admin/api/company/:id/task/:taskId: a task's status and log
    const taskGet = sub.match(/^\/task\/([^/]+)$/);
    if (taskGet && method === "GET") {
      const data = await doGet(`/admin/task/${encodeURIComponent(taskGet[1])}`);
      if (!data) return json({ error: "Task not found" }, 404);
      return json(taskReport(taskGet[1], data, full));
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
    const msgs = sub.match(/^\/tasks\/([^/]+)\/messages$/);
    if (msgs && method === "GET") return json(await doGet(`/tasks/${msgs[1]}/messages`));
    if (sub === "/chat" && method === "GET") return json(await doGet("/chat"));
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
    if (sub === "/apps" && method === "GET") return json(await doGet("/apps"));
    // Apps' databases still in the company DO: POST moves them all to their
    // own Durable Objects now, or one with {app, env} (app-db-move.ts); GET
    // lists the ones still there, smallest first (pending), and the moves
    if (sub === "/apps/move-databases" && method === "POST") {
      const r = await stub.fetch(new Request("https://do/apps/move-databases", { method: "POST", headers: { "Content-Type": "application/json" }, body: bodyText || "{}" }));
      return json(await r.json(), r.status);
    }
    if (sub === "/apps/move-databases" && method === "GET") return json(await doGet("/apps/move-databases"));
    // Back to the old facet kept after a move: POST {app, env} (within 7 days)
    if (sub === "/apps/move-back" && method === "POST") {
      const r = await stub.fetch(new Request("https://do/apps/move-back", { method: "POST", headers: { "Content-Type": "application/json" }, body: bodyText || "{}" }));
      return json(await r.json(), r.status);
    }
    return json({ error: "Not found" }, 404);
  }

  if (path === "/admin/api/audit" && method === "GET") {
    const limit = Math.min(Number(url.searchParams.get("limit") || 100), 1000);
    const { results } = await env.DB.prepare(`SELECT * FROM admin_audit ORDER BY id DESC LIMIT ?`).bind(limit).all();
    return json({ audit: results ?? [] });
  }

  return path.startsWith("/admin/api/") ? json({ error: "Not found" }, 404) : notFound();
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
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const body = p.code
    ? `<h2>Approve API login</h2>
       <p>A client asks for admin access to all companies for 12 hours.</p>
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
if(code){msg(r.approved?'Approved. The client now has access for 12 hours.':'Code expired; start the login again.',r.approved);document.querySelector('button').remove()}else{msg('Unlocked.',true);setTimeout(()=>location.href=${JSON.stringify(p.next || "/admin/access")},600)}}catch(e){msg('Failed: '+e.message)}}
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
