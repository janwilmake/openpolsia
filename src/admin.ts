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
import { sendDailyReport } from "./monitor";
import { subscriptionStats } from "./stripe";
import { adminWriteRefusal } from "./admin-guard";
import { parseExportRequest } from "./old-signups";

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

async function audit(env: Env, actor: Actor, request: Request, companyId?: string | null) {
  const url = new URL(request.url);
  await env.DB.prepare(`INSERT INTO admin_audit (at, actor, method, path, company_id) VALUES (?, ?, ?, ?, ?)`)
    .bind(nowIso(), actor.label, request.method, url.pathname + url.search, companyId ?? null)
    .run();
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

  // Once, after the deploy: the old website sign-ups (tables lead and
  // signup_ip) become the document "Sign-ups before 30 Nov 2026.csv", then
  // the tables go (old-signups.ts, with the runbook):
  // POST /admin/api/export-old-signups {limit?: 1-50 (default 20), after?: companyId, confirm?: "export"}
  // Companies in id order; `next` is the cursor for the next batch (null at
  // the end). A DRY RUN unless the body is {"confirm":"export", ...} (any
  // dry parameter or field, or a body that isn't a JSON object, is a dry
  // run): per company the tables found and the number of rows. Done
  // companies answer "nothing". No AI, no task alarm, no email.
  if (path === "/admin/api/export-old-signups" && method === "POST") {
    await audit(env, actor, request);
    const { dry, limit, after } = parseExportRequest(await request.text(), url);
    const { results } = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id > ? ORDER BY id LIMIT ?`)
      .bind(after, limit)
      .all<{ id: string; slug: string }>();
    const out: { id: string; slug: string; ok: boolean; outcome?: string; reason?: string; rows?: number; tables?: string[]; documents?: string[]; error?: string }[] = [];
    // A few at a time: each is one Durable Object wake-up and one transaction
    for (let i = 0; i < results.length; i += 5) {
      out.push(
        ...(await Promise.all(
          results.slice(i, i + 5).map(async (c) => {
            try {
              const r = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)).fetch(
                new Request("https://do/old-signups-export" + (dry ? "" : "?confirm=export"), { method: "POST" })
              );
              const j = (await r.json().catch(() => ({}))) as any;
              if (!r.ok || !j.outcome) return { id: c.id, slug: c.slug, ok: false, error: `status ${r.status}` };
              return { id: c.id, slug: c.slug, ok: true, outcome: String(j.outcome), reason: j.reason, rows: Number(j.rows) || 0, tables: j.tables, documents: j.documents };
            } catch (e) {
              return { id: c.id, slug: c.slug, ok: false, error: String(e).slice(0, 200) };
            }
          })
        ))
      );
    }
    const count = (outcome: string) => out.filter((r) => r.ok && r.outcome === outcome).length;
    return json({
      dry,
      results: out,
      withRows: out.filter((r) => r.ok && (r.rows || 0) > 0).length,
      rows: out.reduce((n, r) => n + (r.ok ? r.rows || 0 : 0), 0),
      exported: count("exported"),
      dropped: count("dropped"),
      nothing: count("nothing"),
      refused: count("refused"),
      failed: out.filter((r) => !r.ok).length,
      next: results.length === limit ? results[results.length - 1].id : null
    });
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
              COALESCE(b.subscription_status, 'none') AS subscription_status
         FROM company c JOIN "user" u ON u.id = c.user_id LEFT JOIN user_billing b ON b.user_id = c.user_id
        WHERE (c.name LIKE ?1 OR c.slug LIKE ?1 OR u.email LIKE ?1 OR COALESCE(c.description, '') LIKE ?1)
          AND (?2 IS NULL OR COALESCE(b.subscription_status, 'none') = ?2)
        ORDER BY c.created_at DESC LIMIT ?3 OFFSET ?4`
    )
      .bind(q, status, limit, offset)
      .all();
    return json({ companies: results ?? [], limit, offset });
  }

  // The one-time move of company websites into the main app "site"
  // (site-migration.ts), in small batches after a deploy:
  // POST /admin/api/migrate-sites {limit?: 1-50 (default 20), after?: companyId}
  // Companies in id order; `next` is the cursor for the next batch (null at
  // the end). Each company only runs the migration (no AI, no task alarm);
  // already migrated companies answer alreadyDone.
  if (path === "/admin/api/migrate-sites" && method === "POST") {
    await audit(env, actor, request);
    const b = await request.json<{ limit?: unknown; after?: unknown }>().catch(() => ({}) as { limit?: unknown; after?: unknown });
    const limit = Math.max(1, Math.min(50, Math.floor(Number(b.limit) || 20)));
    const after = typeof b.after === "string" ? b.after : "";
    const { results } = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id > ? ORDER BY id LIMIT ?`)
      .bind(after, limit)
      .all<{ id: string; slug: string }>();
    const out: Record<string, unknown>[] = [];
    // A few at a time: each is one Durable Object wake-up and one transaction
    for (let i = 0; i < results.length; i += 5) {
      const chunk = results.slice(i, i + 5);
      out.push(
        ...(await Promise.all(
          chunk.map(async (c) => {
            try {
              const r = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)).fetch(new Request("https://do/site-migrate", { method: "POST" }));
              const j = (await r.json().catch(() => ({}))) as any;
              return { id: c.id, slug: c.slug, ok: r.ok, alreadyDone: !!j.alreadyDone, status: j.state?.status ?? null, files: j.state?.files ?? 0, forms: j.state?.forms ?? 0, renamedApp: j.state?.renamed_app ?? null };
            } catch (e) {
              return { id: c.id, slug: c.slug, ok: false, error: String(e).slice(0, 200) };
            }
          })
        ))
      );
    }
    const migrated = out.filter((r) => r.ok && !r.alreadyDone).length;
    return json({ results: out, migrated, failed: out.filter((r) => !r.ok).length, next: results.length === limit ? results[results.length - 1].id : null });
  }

  // The one-time, permanent delete of the old website documents (website/*
  // and old AI copies titled "... (website/<path>)"), after migrate-sites
  // (cleanupOldWebsiteDocs in site-migration.ts, with the runbook):
  // POST /admin/api/cleanup-sites {limit?: 1-50 (default 20), after?: companyId, confirm?: "delete"}
  // Same batches and cursor as migrate-sites. A DRY RUN unless the body says
  // {"confirm":"delete"}: any dry parameter or body field, or a body that
  // isn't a JSON object, is a dry run too. Per company it answers the number
  // of documents (that would be) deleted and the first 20 titles. A company
  // is only cleaned when its migration finished OK; otherwise it is skipped
  // with a reason (and looked at again on the next run). Cleaned companies
  // answer already_cleaned.
  if (path === "/admin/api/cleanup-sites" && method === "POST") {
    await audit(env, actor, request);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse((await request.text()) || "{}");
    } catch {}
    const isObject = !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
    const b = (isObject ? parsed : {}) as { limit?: unknown; after?: unknown; confirm?: unknown; dry?: unknown };
    const dry = !isObject || url.searchParams.has("dry") || "dry" in b || b.confirm !== "delete";
    const limit = Math.max(1, Math.min(50, Math.floor(Number(b.limit) || 20)));
    const after = typeof b.after === "string" ? b.after : "";
    const { results } = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id > ? ORDER BY id LIMIT ?`)
      .bind(after, limit)
      .all<{ id: string; slug: string }>();
    const out: {
      id: string;
      slug: string;
      ok: boolean;
      outcome?: string;
      reason?: string;
      migration?: string | null;
      documents?: number;
      titles?: string[];
      error?: string;
    }[] = [];
    // A few at a time: each is one Durable Object wake-up and one transaction
    for (let i = 0; i < results.length; i += 5) {
      const chunk = results.slice(i, i + 5);
      out.push(
        ...(await Promise.all(
          chunk.map(async (c) => {
            try {
              const r = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)).fetch(
                new Request("https://do/site-cleanup" + (dry ? "" : "?confirm=delete"), { method: "POST" })
              );
              const j = (await r.json().catch(() => ({}))) as any;
              if (!r.ok || !j.outcome) return { id: c.id, slug: c.slug, ok: false, error: `status ${r.status}` };
              return {
                id: c.id,
                slug: c.slug,
                ok: true,
                outcome: String(j.outcome),
                reason: j.reason,
                migration: j.migration ?? null,
                documents: Number(j.documents) || 0,
                titles: Array.isArray(j.titles) ? j.titles.map(String) : undefined
              };
            } catch (e) {
              return { id: c.id, slug: c.slug, ok: false, error: String(e).slice(0, 200) };
            }
          })
        ))
      );
    }
    const count = (outcome: string) => out.filter((r) => r.ok && r.outcome === outcome).length;
    const skippedReasons: Record<string, number> = {};
    for (const r of out) if (r.ok && r.outcome === "skipped") skippedReasons[r.reason || "unknown"] = (skippedReasons[r.reason || "unknown"] || 0) + 1;
    // Documents deleted in this batch (dry: that would be deleted)
    const documents = out.reduce((n, r) => n + (r.ok && (r.outcome === "cleaned" || r.outcome === "would_clean") ? r.documents || 0 : 0), 0);
    return json({
      dry,
      results: out,
      cleaned: count("cleaned"),
      wouldClean: count("would_clean"),
      alreadyCleaned: count("already_cleaned"),
      skipped: count("skipped"),
      skippedReasons,
      failed: out.filter((r) => !r.ok).length,
      documents,
      next: results.length === limit ? results[results.length - 1].id : null
    });
  }

  // One company: everything
  const m = path.match(/^\/admin\/api\/company\/([^/]+)(\/.*)?$/);
  if (m) {
    const found = await companyStub(env, m[1]);
    if (!found) return json({ error: "Company not found" }, 404);
    const { company, stub } = found;
    const sub = m[2] || "";
    await audit(env, actor, request, company.id);
    const doGet = async (p: string) => {
      const r = await stub.fetch(new Request("https://do" + p));
      return r.ok ? r.json() : null;
    };

    if (sub === "" && method === "GET") {
      // Bounded and side-effect free (see /admin-data in company-do.ts)
      const full = url.searchParams.get("full") === "1" ? "?full=1" : "";
      const [data, site, analytics] = await Promise.all([doGet("/admin-data" + full), doGet("/site/stats"), doGet("/analytics/totals")]);
      return json({ company, ...(data as object), site, analytics });
    }
    const msgs = sub.match(/^\/tasks\/([^/]+)\/messages$/);
    if (msgs && method === "GET") return json(await doGet(`/tasks/${msgs[1]}/messages`));
    if (sub === "/chat" && method === "GET") return json(await doGet("/chat"));
    if (sub === "/task" && method === "POST") {
      return stub.fetch(
        new Request("https://do/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: await request.text() })
      );
    }
    if (sub === "/site-reset" && method === "POST") return stub.fetch(new Request("https://do/site/reset", { method: "POST" }));
    // App kill switch: POST /admin/api/company/:id/apps/:name/disable {reason?} (or /enable)
    const appToggle = sub.match(/^\/apps\/([a-z0-9-]{2,30})\/(disable|enable)$/);
    if (appToggle && method === "POST") {
      return stub.fetch(
        new Request(`https://do/apps/${appToggle[1]}/${appToggle[2]}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: (await request.text()) || "{}"
        })
      );
    }
    if (sub === "/apps" && method === "GET") return json(await doGet("/apps"));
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
