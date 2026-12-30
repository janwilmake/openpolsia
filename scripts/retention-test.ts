// One-time tokens and the retention list (platform/one-time.ts,
// platform/retention-list.ts), on Node's SQLite with every migration:
// - every table with expires_at is one_time, in RETENTION, or in
//   PRUNED_ELSEWHERE with its reason; no new *_link, *_code, *_state or
//   *_challenge table outside one_time;
// - every RETENTION entry runs on the real schema and deletes only what is
//   older than its keep (ms, ISO and day columns);
// - issue, take, peek, find, release: only the hash stored, one use, bound
//   to the person and the connection, kinds apart, expiry;
// - the admin's ads sign-in state: only the admin who started it can use it.
// Run: node scripts/check.mjs retention
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PRUNED_ELSEWHERE, RETENTION, pruneRetention, retentionSql } from "../src/platform/retention-list";
import { findToken, issueToken, oneTimeHash, peekToken, releaseToken, takeToken } from "../src/platform/one-time";
import { handleAdsAdmin, handleAdsOAuthCallback } from "../src/capabilities/ads/ads-admin";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86_400_000;

function fresh() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { db, d1: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database };
}
const n = (db: DatabaseSync, sql: string, ...args: any[]) => Number((db.prepare(sql).get(...args) as any).n);
const bare = (t: string) => t.replace(/"/g, "");

const { db: schema } = fresh();
const tables = (schema.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`).all() as any[]).map((r) => String(r.name));
const columns = (t: string) => (schema.prepare(`PRAGMA table_info("${t}")`).all() as any[]).map((c) => String(c.name));
const withExpiry = tables.filter((t) => columns(t).some((c) => /^expires_?at$/i.test(c)));

await test("every table with expires_at: one_time, in RETENTION, or in PRUNED_ELSEWHERE with a reason", () => {
  const listed = new Set(RETENTION.map((k) => bare(k.table)));
  const missing = withExpiry.filter((t) => t !== "one_time" && !listed.has(t) && !PRUNED_ELSEWHERE[t]);
  assert.deepEqual(missing, [], `add each to RETENTION (retention-list.ts), or to PRUNED_ELSEWHERE saying where it goes`);
  const twice = Object.keys(PRUNED_ELSEWHERE).filter((t) => listed.has(t));
  assert.deepEqual(twice, [], "in both lists");
  const stale = Object.keys(PRUNED_ELSEWHERE).filter((t) => !withExpiry.includes(t));
  assert.deepEqual(stale, [], "PRUNED_ELSEWHERE names a table that isn't there (or has no expires_at): take it out");
  assert.ok(Object.values(PRUNED_ELSEWHERE).every((why) => why.length > 5), "each says why");
});

// The ones from before one_time; a new one is a one_time kind instead
const OLD_TOKEN_TABLES = [
  "account_delete_link", "account_passkey_challenge", "ad_oauth_state", "admin_challenge", "company_delete_code", "confirm_chat_code", "domain_oauth_state",
  "ideas_state", "mcp_code", "mcp_delete_link", "mcp_secret_link", "mcp_token_link", "plan_mail_code", "registrant_email_link", "social_connect_link",
  "social_link", "social_oauth_state", "stripe_approval_link", "stripe_setup_link", "stripe_shared_link", "wallet_confirm_link"
];
await test("no new *_link, *_code, *_state or *_challenge table: a one_time kind instead", () => {
  const found = tables.filter((t) => /_(link|code|state|challenge)$/.test(t)).sort();
  assert.deepEqual(found.filter((t) => !OLD_TOKEN_TABLES.includes(t)), [], "a new one-time table: use one_time (platform/one-time.ts) with a new kind");
});

// Pinned: taking an entry out (or adding one) is a decision, seen in this diff
const PINNED = [
  "one_time", "confirm_chat_code", "stripe_approval_link", "registrant_email_link", "daily_cap", "session", "verification", "mail_inbound_seen",
  "mcp_skill_use", "company_audit", "ai_attestation", "company_usage_day", "mail_record_day", "mail_record_step", "company_dpa", "phone_ai_optin", "social_page_choice",
  "social_connect_link", "social_oauth_state", "social_invite", "mcp_secret_link", "mcp_secret_link_instructions", "mcp_upload_files"
];
await test("RETENTION prunes exactly the pinned tables (also those by day, at, created_at, deleted_at)", () => {
  assert.deepEqual(RETENTION.map((k) => bare(k.table)), PINNED);
});

await test("every RETENTION entry runs on the real schema (its table and column exist), none fails", async () => {
  for (const k of RETENTION) {
    assert.ok(tables.includes(bare(k.table)), `${k.table}: no such table`);
    assert.ok(columns(bare(k.table)).includes(bare(k.column)), `${k.table}.${k.column}: no such column`);
    schema.prepare(retentionSql(k)); // throws on a bad where
  }
  const { d1 } = fresh();
  const logged: string[] = [];
  const was = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    assert.equal(await pruneRetention(d1), 0, "an empty database: nothing to delete");
  } finally {
    console.log = was;
  }
  assert.deepEqual(logged, [], "no entry failed");
});

await test("RETENTION deletes only past the keep, per column type (ms, ISO, day) and where", async () => {
  const { db, d1 } = fresh();
  const now = Date.parse("2026-12-24T12:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  // ms: one_time, a day past its end
  for (const [h, exp] of [["old", now - DAY - 1], ["young", now - DAY + 60_000], ["open", now + 60_000]] as const)
    db.prepare(`INSERT INTO one_time (hash, kind, user_id, created_at, expires_at) VALUES (?, 'wallet-link', 'u1', 0, ?)`).run(h, exp);
  // day: daily_cap, 7 days
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'a', 1), (?, 'b', 1)`).run(iso(now - 8 * DAY).slice(0, 10), iso(now - 6 * DAY).slice(0, 10));
  // ISO (quoted names): verification, a day
  db.prepare(`INSERT INTO "verification" (id, identifier, value, "expiresAt") VALUES ('v1', 'x', 'y', ?), ('v2', 'x', 'y', ?)`).run(iso(now - 2 * DAY), iso(now - DAY / 2));
  // where: a confirmed registrant link stays, an unconfirmed one goes after 7 days
  const reg = db.prepare(`PRAGMA table_info(registrant_email_link)`).all() as any[];
  const regCols = reg.filter((c) => c.notnull && c.dflt_value === null && c.name !== "expires_at" && c.name !== "confirmed_at").map((c) => String(c.name));
  const insertReg = (id: string, confirmed: string | null) =>
    db.prepare(`INSERT INTO registrant_email_link (${[...regCols, "expires_at", "confirmed_at"].join(", ")}) VALUES (${[...regCols.map(() => "?"), "?", "?"].join(", ")})`).run(...regCols.map((c) => (/_at$/.test(c) ? iso(now) : `${id}-${c}`)), now - 8 * DAY, confirmed);
  insertReg("r1", null);
  insertReg("r2", iso(now - 9 * DAY));
  assert.equal(await pruneRetention(d1, now), 4);
  assert.deepEqual((db.prepare(`SELECT hash FROM one_time ORDER BY hash`).all() as any[]).map((r) => r.hash), ["open", "young"]);
  assert.deepEqual((db.prepare(`SELECT kind FROM daily_cap`).all() as any[]).map((r) => r.kind), ["b"]);
  assert.deepEqual((db.prepare(`SELECT id FROM "verification"`).all() as any[]).map((r) => r.id), ["v2"]);
  assert.equal(n(db, `SELECT COUNT(*) AS n FROM registrant_email_link WHERE confirmed_at IS NOT NULL`), 1, "the confirmed one stays");
  assert.equal(n(db, `SELECT COUNT(*) AS n FROM registrant_email_link`), 1);
  // only: the others stay
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('2000-01-01', 'c', 1)`).run();
  db.prepare(`INSERT INTO one_time (hash, kind, user_id, created_at, expires_at) VALUES ('older', 'wallet-link', 'u1', 0, 1)`).run();
  assert.equal(await pruneRetention(d1, now, ["daily_cap"]), 1);
  assert.equal(n(db, `SELECT COUNT(*) AS n FROM one_time WHERE hash = 'older'`), 1);
});

await test("issueToken: the token once, only its hash (kind + token) stored, with whom and what", async () => {
  const { db, d1 } = fresh();
  const token = await issueToken(d1, "wallet-link", { user: "u1", grant: "g1", company: "c1", payload: { what: "cap", cents: 500 } }, 15 * 60_000, "opwl_");
  assert.match(token, /^opwl_[A-Za-z0-9_-]{43}$/);
  const row = db.prepare(`SELECT * FROM one_time`).get() as any;
  assert.equal(row.hash, createHash("sha256").update("wallet-link:" + token).digest("hex"), "the same hash the old table kept");
  assert.equal(await oneTimeHash("wallet-link", token), row.hash);
  assert.ok(!JSON.stringify(row).includes(token.slice(5)), "the token isn't stored");
  assert.deepEqual([row.kind, row.user_id, row.grant_id, row.company_id, JSON.parse(row.payload), row.used_at], ["wallet-link", "u1", "g1", "c1", { what: "cap", cents: 500 }, null]);
  assert.ok(Math.abs(row.expires_at - row.created_at - 15 * 60_000) < 5);
});

await test("takeToken: once; not by another person or connection (and they don't use it up); not past its end; release gives it back", async () => {
  const { db, d1 } = fresh();
  const token = await issueToken(d1, "mcp-token", { user: "u1", grant: "g1", payload: { label: "Genspark" } }, 60_000);
  const hash = await oneTimeHash("mcp-token", token);
  assert.equal(await takeToken(d1, "mcp-token", hash, { user: "u2" }), null, "another person");
  assert.equal(await takeToken(d1, "mcp-token", hash, { user: "u1", grant: "g2" }), null, "another connection");
  assert.equal(await takeToken(d1, "wallet-link", hash, { user: "u1" }), null, "another kind");
  assert.equal(await takeToken(d1, "mcp-token", await oneTimeHash("wallet-link", token), { user: "u1" }), null, "the token hashed as another kind");
  assert.equal((await peekToken<{ label: string }>(d1, "mcp-token", hash, { user: "u1", grant: "g1" }))?.payload.label, "Genspark", "peek: open");
  assert.equal(await peekToken(d1, "mcp-token", hash, { user: "u2" }), null);
  const took = await takeToken<{ label: string }>(d1, "mcp-token", hash, { user: "u1", grant: "g1" });
  assert.equal(took?.payload.label, "Genspark");
  assert.ok(took?.used_at);
  assert.equal(await takeToken(d1, "mcp-token", hash, { user: "u1" }), null, "used");
  assert.equal(await peekToken(d1, "mcp-token", hash, { user: "u1" }), null, "peek: used");
  assert.ok((await findToken(d1, "mcp-token", hash))?.used_at, "find: in any state");
  await releaseToken(d1, "mcp-token", hash, "u2");
  assert.equal(await takeToken(d1, "mcp-token", hash, { user: "u1" }), null, "another person can't give it back");
  await releaseToken(d1, "mcp-token", hash, "u1");
  assert.ok(await takeToken(d1, "mcp-token", hash, { user: "u1" }), "back after release");
  // Expired
  const late = await issueToken(d1, "account-delete", { user: "u1" }, 60_000, "opad_");
  const lateHash = await oneTimeHash("account-delete", late);
  assert.equal(await takeToken(d1, "account-delete", lateHash, { user: "u1" }, Date.now() + 61_000), null, "past its end");
  assert.equal((await findToken(d1, "account-delete", lateHash))?.used_at, null, "not used by that");
  // Two takes at once: one wins
  const both = await issueToken(d1, "account-delete", { user: "u1" }, 60_000);
  const bothHash = await oneTimeHash("account-delete", both);
  const r = await Promise.all([takeToken(d1, "account-delete", bothHash, { user: "u1" }), takeToken(d1, "account-delete", bothHash, { user: "u1" })]);
  assert.equal(r.filter(Boolean).length, 1);
  assert.equal(n(db, `SELECT COUNT(*) AS n FROM one_time WHERE grant_id IS NULL`), 2, "an emailed link has no connection");
  // grant null: any connection, never "grant_id = NULL" (which matches nothing)
  const anyGrant = await issueToken(d1, "wallet-link", { user: "u1", grant: "g1" }, 60_000);
  const anyHash = await oneTimeHash("wallet-link", anyGrant);
  assert.ok(await peekToken(d1, "wallet-link", anyHash, { user: "u1", grant: null }), "peek with grant null");
  assert.ok(await takeToken(d1, "wallet-link", anyHash, { user: "u1", grant: null }), "take with grant null");
});

await test("the ads sign-in state: only the signed-in admin who started it uses it, once, for its network", async () => {
  const { db, d1 } = fresh();
  const env = { DB: d1, ADMIN_EMAILS: "jan@example.com,ann@example.com", SNAP_ADS_CLIENT_ID: "snap", SNAP_ADS_CLIENT_SECRET: "secret" } as any;
  const sessions: Record<string, { user: { id: string; email: string } } | null> = {
    jan: { user: { id: "u_jan", email: "jan@example.com" } },
    ann: { user: { id: "u_ann", email: "ann@example.com" } },
    eve: { user: { id: "u_eve", email: "eve@example.com" } },
    none: null
  };
  const authAs = (who: string) => ({ api: { getSession: async () => sessions[who] } }) as any;
  const callback = "https://openpolsia.com/api/ads/snapchat/callback";
  const state = await issueToken(d1, "ads-oauth", { user: "u_jan", payload: { network: "snapchat", redirect: callback } }, 10 * 60_000);
  const open = (who: string, path = callback, s = state) => {
    const url = new URL(`${path}?state=${s}&code=the-code`);
    return handleAdsOAuthCallback(new Request(url), env, url, authAs(who));
  };
  const used = () => n(db, `SELECT COUNT(*) AS n FROM one_time WHERE used_at IS NOT NULL`);
  assert.equal((await open("none"))!.status, 403, "signed out");
  assert.equal((await open("eve"))!.status, 403, "not an admin");
  assert.equal((await open("ann"))!.status, 400, "another admin");
  assert.equal((await open("jan", "https://openpolsia.com/api/ads/microsoft/callback"))!.status, 400, "another network's callback");
  assert.equal(used(), 1, "... which used it up (a state sent to the wrong callback)");
  // A fresh one; the network's answer faked (refused: nothing is stored)
  const state2 = await issueToken(d1, "ads-oauth", { user: "u_jan", payload: { network: "snapchat", redirect: callback } }, 10 * 60_000);
  assert.equal((await open("ann", callback, state2))!.status, 400);
  assert.equal(used(), 1, "another admin doesn't use it up");
  const was = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    assert.equal((await open("jan", callback, state2))!.status, 502, "used by the admin who started it (the network then refused the code)");
  } finally {
    globalThis.fetch = was;
  }
  assert.equal(used(), 2);
  assert.equal((await open("jan", callback, state2))!.status, 400, "once");
  // TikTok: its own registered origin (firmkit.ai) only, and its code comes as auth_code
  const tiktok = "https://firmkit.ai/api/ads/tiktok/callback";
  const sent: any[] = [];
  globalThis.fetch = (async (u: any, init: any) => {
    sent.push([String(u), JSON.parse(init.body)]);
    return Response.json({ code: 0, message: "OK", data: { access_token: "tt-access", advertiser_ids: [] } });
  }) as typeof fetch;
  try {
    const tenv = { ...env, BETTER_AUTH_SECRET: "s", TIKTOK_ADS_APP_ID: "tt-app", TIKTOK_ADS_APP_SECRET: "tt-secret" } as any;
    const actor = { userId: "u_jan", label: "token:jan" };
    const connectUrl = new URL("https://openpolsia.com/admin/api/ads/tiktok/connect");
    assert.equal((await handleAdsAdmin(new Request(connectUrl), env, connectUrl, actor))!.status, 400, "no keys, no sign-in");
    const start = (await (await handleAdsAdmin(new Request(connectUrl), tenv, connectUrl, actor))!.json()) as any;
    const to = new URL(start.url);
    assert.equal(to.origin + to.pathname, "https://business-api.tiktok.com/portal/auth");
    assert.equal(to.searchParams.get("app_id"), "tt-app");
    assert.equal(to.searchParams.get("redirect_uri"), tiktok, "the registered address, wherever the admin started");
    assert.match(start.note, /signed in to https:\/\/firmkit\.ai/);
    const s = to.searchParams.get("state")!;
    const back = (who: string, at: string, q: string) => {
      const url = new URL(`${at}?state=${s}&${q}`);
      return handleAdsOAuthCallback(new Request(url), tenv, url, authAs(who));
    };
    assert.equal((await back("jan", "https://openpolsia.com/api/ads/tiktok/callback", "auth_code=c"))!.status, 404, "another origin");
    assert.equal((await back("ann", tiktok, "auth_code=c"))!.status, 400, "another admin");
    assert.equal(sent.length, 0);
    const done = (await back("jan", tiktok, "auth_code=tt-code&code=other"))!;
    assert.equal(done.status, 200);
    assert.doesNotMatch(await done.text(), /tt-access/);
    assert.deepEqual(sent, [["https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/", { app_id: "tt-app", secret: "tt-secret", auth_code: "tt-code" }]]);
    const stored = db.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'tiktok'`).get() as any;
    assert.ok(stored.sealed && !String(stored.sealed).includes("tt-access"), "sealed");
    assert.equal((await back("jan", tiktok, "auth_code=tt-code"))!.status, 400, "once");
  } finally {
    globalThis.fetch = was;
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
