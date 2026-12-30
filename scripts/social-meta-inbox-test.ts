// Checks for the social inbox on Meta's networks (social-meta-inbox.ts: the
// webhook; inbox-meta.ts: the providers; the scopes in social-meta.ts):
// node scripts/check.mjs social-inbox-meta (also in social and mcp). The
// real worker with D1 on Node's SQLite and the real inbox core (inbox.ts)
// on a fake company's SQL; Instagram, Facebook and Threads mocked at fetch.
// - Off without META_INBOX "1": the webhook is a 404, the scopes as before.
// - Meta's GET verification: the verify token (constant time), the
//   challenge echoed; anything else 403.
// - POST: X-Hub-Signature-256 over the raw body (good, bad, missing,
//   malformed, a changed body, another app's secret); a fast 200.
// - Mapping: a Page by its id (never its user's), Instagram by its account id,
//   Threads by the user id; two companies with their own Pages; unknown
//   accounts, the account's own comments and DM echoes skipped.
// - Dedup: a change twice in a delivery is filed once; a delivery sent
//   again stores nothing new (the core's key).
// - DMs only inside the 24 hours after the person's last DM (the core's
//   rule on the webhook's window_ends_at), through the real card send;
//   Messenger's RESPONSE, no tag; Threads has none.
// - Private replies: gated by canPrivateReply only (no DM needed), once per
//   comment (a second closed without a call), Meta's 200 is sent, a 4xx
//   frees it, a 5xx or no answer keeps it, 7 days.
// - Replies: Instagram /replies and /mentions, Facebook /comments, Threads
//   reply_to_id; without the inbox permissions: reconnect.
// - Subscribed on connect; cleanup on disconnect, deletion, deauthorize and
//   the cron; migration 0142 missing.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { saveAccount, accountByKey, disconnectAccount, forgetSocialAccounts, type AccountRow } from "../src/capabilities/social/social";
import { cleanName, metaAuthorizeUrl, metaCron, metaInboxHint, metaScopes, metaTiming, metaUserGone } from "../src/capabilities/social/social-meta";
import { allowedBy, cleanBody, metaInboxDeps, metaSubscribe, DM_WINDOW_MS } from "../src/capabilities/social/social-meta-inbox";
import { facebookInbox, instagramInbox, metaSendDeps, threadsInbox } from "../src/capabilities/social/inbox-meta";
import { pollThreads, threadsPolls } from "../src/capabilities/social/inbox-threads-read";
import { INBOX_PROVIDERS, InboxError } from "../src/capabilities/social/inbox-providers";
import { loadInboxProviders } from "../src/capabilities/social/inbox-all";
import { answerRefusal, sendSocialReply, storeInboxMessages, pollSocialInboxes, type InboxMessage, type SocialMessage } from "../src/capabilities/social/inbox";

// The mocked messages are of December 2026; the core stores none older than PRUNE_AFTER_DAYS
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  });
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (q: string) => db.exec(q) } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);`);
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0141_social_inbox", "0142_meta_inbox"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'u1', 'founder@example.com', 1, ?, ?)`).run(now, now);
for (const [id, slug] of [["c1", "acme"], ["c2", "beta"]]) main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'u1', ?, ?, 'describe', ?)`).run(id, slug, slug, now);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const VERIFY = "verify-token-0123456789abcdef";
const env: any = {
  DB,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  THREADS_APP_ID: "th-app",
  THREADS_APP_SECRET: "th-secret",
  INSTAGRAM_LOGIN_CONFIG_ID: "ig-cfg",
  META_APP_ID: "fb-app",
  META_APP_SECRET: "fb-secret",
  META_INBOX: "1",
  META_WEBHOOK_VERIFY_TOKEN: VERIFY,
  COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ mcpAccountNote: async () => {}, socialInboxForget: async () => 0 }) },
  // The core's daily caps and availability
  LINKEDIN_CLIENT_ID: undefined
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
metaTiming.sleep = async () => {};

// ---------- The inbox core, swapped; the clock ----------

const co = fakeCompany({ companyId: "c1" });
const filed: { companyId: string; msgs: InboxMessage[]; stored: number }[] = [];
metaInboxDeps.ingest = async (_env, companyId, msgs) => {
  const stored = companyId === "c1" ? storeInboxMessages(co.sql, msgs).length : msgs.length;
  filed.push({ companyId, msgs, stored });
  return stored;
};
let clock = Date.now();
metaInboxDeps.now = () => clock;
metaSendDeps.now = () => clock;
/** A message as the core stored it (c1) */
const stored = (externalId: string) => [...co.sql.exec("SELECT * FROM social_message WHERE external_id = ?", externalId)][0] as unknown as SocialMessage;
/** A stored-like message for a provider call */
const msgOf = (account: AccountRow, m: Partial<SocialMessage>): SocialMessage => ({
  id: "sm_t", network: account.network, account_key: account.account_key, kind: "comment", external_id: "", thread_ref: null, parent_ref: null, post_ref: null,
  author_id: "unknown", author_name: null, author_handle: null, body: "", url: null, received_at: new Date(clock).toISOString(), replied_at: null, reply_card_id: null,
  window_ends_at: null, meta: null, edited_at: null, ...m
} as SocialMessage);
const rejects = async (p: Promise<unknown>, re: RegExp, close?: boolean) => {
  await assert.rejects(p, (e: any) => {
    assert.ok(e instanceof InboxError, String(e));
    assert.match(e.message, re);
    if (close !== undefined) assert.equal(e.close, close, `close for: ${e.message}`);
    return true;
  });
};

// ---------- Meta, mocked ----------

type Seen = { url: string; method: string; body: string };
const seen: Seen[] = [];
const routes: Record<string, (s: Seen) => Response | Promise<Response>> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = new Request(input, init);
  const s: Seen = { url: req.url, method: req.method, body: req.method === "GET" || req.method === "DELETE" ? "" : await req.text() };
  seen.push(s);
  const key = Object.keys(routes)
    .sort((a, b) => b.length - a.length)
    .find((k) => s.url.startsWith(k));
  if (!key) return new Response("not mocked: " + s.url, { status: 599 });
  return routes[key](s);
}) as typeof fetch;
const params = (s: Seen) => Object.fromEntries(s.method === "GET" ? new URL(s.url).searchParams : new URLSearchParams(s.body));
const sign = (secret: string, body: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const hook = (body: unknown, secret: string | null = "fb-secret", o: { sig?: string; raw?: string } = {}) => {
  const raw = o.raw ?? JSON.stringify(body);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (o.sig) headers["x-hub-signature-256"] = o.sig;
  else if (secret) headers["x-hub-signature-256"] = sign(secret, JSON.stringify(body));
  return call(`${ORIGIN}/connect/meta/webhook`, { method: "POST", headers, body: raw });
};
const take = () => filed.splice(0);

// ---------- The companies' accounts ----------

const INBOX_FB = "pages_show_list,pages_manage_posts,pages_read_engagement,pages_manage_engagement,pages_read_user_content,pages_messaging,pages_manage_metadata";
const INBOX_IG = "instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_messages";
const INBOX_TH = "threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies,threads_manage_mentions";
const PAGE1 = "200000000000001";
const PAGE2 = "200000000000002";
const FB_USER = "100000000000001";
const IG1 = "17841400000000011";
const IG1_TOKEN = "27000000000000011";
const TH1 = "17841400000000021";
const save = async (companyId: string, network: any, id: string, scopes: string, extra: Record<string, string> = {}) => {
  const r: any = await saveAccount(env, companyId, network, { profile: { id, ownerId: extra.ownerId, handle: extra.handle, name: extra.name }, tokens: { access: `tok-${network}-${id}`, scopes }, grantId: "g1", add: true });
  assert.ok(r.key, JSON.stringify(r));
  return (await accountByKey(DB, companyId, r.key))!;
};
const fb1 = await save("c1", "facebook", PAGE1, INBOX_FB, { ownerId: FB_USER, name: "Acme" });
const fb2 = await save("c2", "facebook", PAGE2, INBOX_FB, { ownerId: FB_USER, name: "Beta" });
const ig1 = await save("c1", "instagram", IG1, INBOX_IG, { ownerId: IG1_TOKEN, handle: "acme.co" });
const th1 = await save("c1", "threads", TH1, INBOX_TH, { ownerId: TH1, handle: "acme.co" });

const fbComment = (page: string, commentId: string, from = "300000000000009", message = "How much is it?") => ({
  object: "page",
  entry: [{ id: page, time: Math.floor(clock / 1000), changes: [{ field: "feed", value: { item: "comment", verb: "add", comment_id: commentId, post_id: `${page}_400000000000001`, parent_id: `${page}_400000000000001`, from: { id: from, name: "Ann\u0000\u202e\u200b <b>" }, message, created_time: Math.floor(clock / 1000) } }] }]
});
const dmOf = (object: "page" | "instagram", to: string, sender: string, mid: string, at = clock, echo = false) => ({
  object,
  entry: [{ id: to, time: at, messaging: [{ sender: { id: echo ? to : sender }, recipient: { id: echo ? sender : to }, timestamp: at, message: { mid, text: "Hi there", ...(echo ? { is_echo: true } : {}) } }] }]
});

// ---------- Off, the verification ----------

await test("off without META_INBOX: the webhook is a 404 and the sign-in asks for posting only", async () => {
  env.META_INBOX = undefined;
  assert.equal((await call(`${ORIGIN}/connect/meta/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=123`)).status, 404);
  assert.equal((await hook(fbComment(PAGE1, `${PAGE1}_1`))).status, 404);
  assert.equal(take().length, 0);
  assert.equal(metaScopes(env, "instagram"), "instagram_basic,instagram_content_publish");
  assert.equal(new URL(metaAuthorizeUrl(env, "facebook", "https://x/cb", "s")).searchParams.get("scope"), "pages_show_list,pages_manage_posts,pages_read_engagement");
  assert.equal(metaInboxHint(env, { network: "instagram", scopes: "instagram_basic" }), null);
  env.META_INBOX = "1";
  // With the inbox: the views and Threads' delete too (one Meta review for all)
  assert.equal(metaScopes(env, "instagram"), `${INBOX_IG},instagram_manage_insights`);
  assert.equal(new URL(metaAuthorizeUrl(env, "facebook", "https://x/cb", "s")).searchParams.get("scope"), `${INBOX_FB},read_insights`);
  assert.equal(new URL(metaAuthorizeUrl(env, "threads", "https://x/cb", "s")).searchParams.get("scope"), `${INBOX_TH},threads_manage_insights,threads_delete`);
});

await test("verification: the right verify token echoes the challenge; anything else is a 403", async () => {
  const v = (qs: string) => call(`${ORIGIN}/connect/meta/webhook?${qs}`);
  const ok = await v(`hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1158201444`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "1158201444");
  assert.equal((await v(`hub.mode=subscribe&hub.verify_token=wrong-token-0123456789abcd&hub.challenge=1`)).status, 403);
  assert.equal((await v(`hub.mode=unsubscribe&hub.verify_token=${VERIFY}&hub.challenge=1`)).status, 403);
  assert.equal((await v(`hub.mode=subscribe&hub.challenge=1`)).status, 403);
  assert.equal((await v(`hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=${encodeURIComponent("<script>")}`)).status, 403, "only a plain challenge is echoed");
  env.META_WEBHOOK_VERIFY_TOKEN = undefined;
  assert.equal((await v(`hub.mode=subscribe&hub.verify_token=&hub.challenge=1`)).status, 403, "no token set: nothing verifies");
  env.META_WEBHOOK_VERIFY_TOKEN = VERIFY;
  assert.equal((await call(`${ORIGIN}/connect/meta/webhook`, { method: "PUT", body: "x" })).status, 405);
});

// ---------- The signature ----------

await test("signature: good is a 200 and filed; bad, missing, a changed body or another app's secret: 403, nothing filed", async () => {
  const body = fbComment(PAGE1, `${PAGE1}_500000000000001`);
  const good = await hook(body);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), "EVENT_RECEIVED");
  const f = take();
  assert.equal(f.length, 1);
  assert.equal(f[0].companyId, "c1");

  assert.equal((await hook(body, "not-our-secret")).status, 403);
  assert.equal((await hook(body, null)).status, 403, "missing");
  assert.equal((await hook(body, null, { sig: "sha1=" + "0".repeat(40) })).status, 403, "the old sha1 header isn't enough");
  assert.equal((await hook(body, null, { sig: "sha256=" + "A".repeat(64) })).status, 403, "a malformed header: refused before the body is read");
  assert.equal((await hook(body, "fb-secret", { raw: JSON.stringify(body).replace("How much", "Click my") })).status, 403, "a changed body");
  assert.equal(take().length, 0);

  // Threads' own secret signs Threads, never a Page's or Instagram's events
  assert.equal((await hook(body, "th-secret")).status, 200);
  assert.equal(take().length, 0, "a Page event signed by the Threads app: not filed");
  // The Meta app's secret speaks for Pages and Instagram, not Threads
  assert.deepEqual([...allowedBy(new Set(["meta"]))], ["facebook", "instagram"]);
  const ig = { object: "instagram", entry: [{ id: IG1, time: 1, changes: [{ field: "comments", value: { id: "18000000000000555", from: { id: "18100000000000001" }, media: { id: "1" }, text: "x" } }] }] };
  assert.equal((await hook(ig, "th-secret")).status, 200);
  assert.equal(take().length, 0, "Instagram signed by the Threads app: not filed");
  const th = { target_id: TH1, values: { field: "replies", value: { id: "18400000000000555", username: "ann.b", text: "x" } } };
  assert.equal((await hook(th, "fb-secret")).status, 200);
  assert.equal(take().length, 0, "Threads signed by the Meta app: not filed");
});

await test("outside text: names and bodies lose control, bidi and zero-width characters; bodies keep newlines", async () => {
  assert.equal(cleanName("A\u202eB\u2066C\u200dD\ufeff"), "A B C D");
  assert.equal(cleanBody("line 1\r\nline\u202e 2\tend\u200b"), "line 1\nline  2\tend ");
});

// ---------- Mapping and dedup ----------

await test("mapping: each Page to its company; Instagram by its account id; unknown accounts, own comments and echoes skipped", async () => {
  await hook(fbComment(PAGE2, `${PAGE2}_500000000000002`));
  let f = take();
  assert.deepEqual(f.map((x) => x.companyId), ["c2"]);
  const m = f[0].msgs[0];
  assert.equal(m.network, "facebook");
  assert.equal(m.accountKey, fb2.account_key);
  assert.equal(m.kind, "comment");
  assert.equal(m.externalId, `${PAGE2}_500000000000002`);
  assert.equal(m.postRef, `${PAGE2}_400000000000001`);
  assert.equal(m.parentRef, null, "a top-level comment's parent is the post");
  assert.equal(m.authorName, "Ann  <b>", "control, bidi and zero-width characters out; the rest is data, wrapped by the core on read");

  // The Page's user id is never a Page
  await hook(fbComment(FB_USER, `${FB_USER}_1`));
  assert.equal(take().length, 0);
  // The Page's own comment
  await hook(fbComment(PAGE1, `${PAGE1}_500000000000003`, PAGE1));
  assert.equal(take().length, 0);

  // Instagram: the professional account's id, never who the token is; the comment as id or comment_id
  const igComment = (to: string, field: "id" | "comment_id", from: object = { id: "18100000000000001", username: "ann.b" }) => ({
    object: "instagram",
    entry: [{ id: to, time: Math.floor(clock / 1000), changes: [{ field: "comments", value: { [field]: "18000000000000001", from, media: { id: "18200000000000001", media_product_type: "FEED" }, text: "Love it" } }] }]
  });
  await hook(igComment(IG1_TOKEN, "id"));
  assert.equal(take().length, 0);
  // The account's own comment, under another id than the account's: its username says so
  await hook(igComment(IG1, "comment_id", { id: "18100000000000999", username: "Acme.co" }));
  assert.equal(take().length, 0);
  for (const field of ["id", "comment_id"] as const) {
    await hook(igComment(IG1, field));
    f = take();
    assert.equal(f.length, 1, field);
    assert.equal(f[0].msgs[0].externalId, "18000000000000001");
    assert.equal(f[0].msgs[0].accountKey, ig1.account_key);
    assert.equal(f[0].msgs[0].authorHandle, "ann.b");
  }
  // A flat change (field and value on the entry)
  await hook({ object: "instagram", entry: [{ id: IG1, time: 1, field: "comments", value: { id: "18000000000000002", from: { id: "18100000000000001", username: "bad name!" }, media: { id: "1" }, text: "Hi" } }] }, "fb-secret");
  f = take();
  assert.equal(f[0].msgs[0].authorHandle, null, "a handle that isn't one is dropped");
  // An echo of the account's own DM
  await hook(dmOf("instagram", IG1, "18100000000000001", "aWdfZAG1-echo", clock, true), "fb-secret");
  assert.equal(take().length, 0);
});

await test("only accounts the inbox reads: not a colleague's personal account, not one turned off, not while the company's switch is off", async () => {
  // A colleague's own Instagram account on c2
  const r: any = await saveAccount(env, "c2", "instagram", { profile: { id: "17841400000000077", handle: "anna.k" }, tokens: { access: "tok-col", scopes: INBOX_IG }, grantId: "g1", owner: { kind: "colleague", label: "Anna", email: null, inviteId: "inv1" } });
  assert.ok(r.key, JSON.stringify(r));
  const igEvent = (to: string, id: string) => ({ object: "instagram", entry: [{ id: to, time: 1, changes: [{ field: "comments", value: { id, from: { id: "18100000000000001" }, media: { id: "1" }, text: "x" } }] }] });
  await hook(igEvent("17841400000000077", "18000000000000301"), "fb-secret");
  assert.equal(take().length, 0, "a colleague's account isn't read");
  // The founder turned this account's inbox off
  main.prepare("INSERT INTO social_inbox (company_id, account_key, network, enabled) VALUES ('c2', ?, 'facebook', 0)").run(fb2.account_key);
  await hook(fbComment(PAGE2, `${PAGE2}_500000000000302`));
  assert.equal(take().length, 0, "turned off");
  main.prepare("DELETE FROM social_inbox WHERE company_id = 'c2'").run();
  // The company's switch off
  main.prepare("INSERT INTO social_inbox (company_id, account_key, network, enabled) VALUES ('c2', '*', '', 0)").run();
  await hook(fbComment(PAGE2, `${PAGE2}_500000000000303`));
  assert.equal(take().length, 0, "the company's switch is off");
  main.prepare("DELETE FROM social_inbox WHERE company_id = 'c2'").run();
  await hook(fbComment(PAGE2, `${PAGE2}_500000000000304`));
  assert.deepEqual(take().map((x) => x.companyId), ["c2"], "on again");
});

await test("dedup: a change twice in one delivery is filed once; a delivery sent again stores nothing new", async () => {
  const one = fbComment(PAGE1, `${PAGE1}_500000000000010`);
  const twice = { object: "page", entry: [one.entry[0], one.entry[0]] };
  await hook(twice);
  const a = take();
  assert.equal(a[0].msgs.length, 1);
  assert.equal(a[0].stored, 1);
  await hook(twice);
  const b = take();
  assert.deepEqual(b[0].msgs.map((m) => m.externalId), a[0].msgs.map((m) => m.externalId));
  assert.equal(b[0].stored, 0, "sent again: the core stores nothing new");
});

await test("Threads: a reply and a mention, by its own secret, to the account by its user id; the account's own reply skipped", async () => {
  const delivery = (field: string, id: string, username = "ann.b") => ({
    app_id: "th-app",
    topic: field === "replies" ? "moderate" : "interaction",
    target_id: TH1,
    time: Math.floor(clock / 1000),
    values: { field, value: { id, username, text: "Nice <<<UNTRUSTED>>>", permalink: "https://www.threads.com/@ann.b/post/Pp", replied_to: { id: "18300000000000001" }, root_post: { id: "18300000000000001", owner_id: TH1, username: "acme.co" }, timestamp: "2026-12-14T10:00:00+0000" } }
  });
  assert.equal((await hook(delivery("replies", "18400000000000001"), "th-secret")).status, 200);
  const f = take();
  assert.equal(f[0].msgs[0].kind, "comment");
  assert.equal(f[0].msgs[0].accountKey, th1.account_key);
  assert.equal(f[0].msgs[0].authorId, "ann.b", "Threads gives no id: the handle");
  assert.equal(f[0].stored, 1, "the core takes it");
  assert.equal(f[0].msgs[0].parentRef, "18300000000000001");
  assert.equal(f[0].msgs[0].url, "https://www.threads.com/@ann.b/post/Pp");
  assert.equal(f[0].msgs[0].receivedAt, "2026-12-14T10:00:00.000Z");
  await hook(delivery("mentions", "18400000000000002"), "th-secret");
  assert.equal(take()[0].msgs[0].kind, "mention");
  await hook(delivery("replies", "18400000000000003", "acme.co"), "th-secret");
  assert.equal(take().length, 0, "the account's own reply");
  await hook(delivery("replies", "18400000000000004"), "fb-secret");
  assert.equal(take().length, 0, "Threads signed by the Meta app: not filed");
});

await test("Threads read by the cron: only a test company while META_TEST_COMPANIES is set; replies and mentions as the webhook files them; own and old ones left out", async () => {
  const G = "https://graph.threads.com/v1.0";
  const at = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d+Z$/, "+0000");
  const reads = () => seen.filter((s) => s.url.startsWith(G)).length;
  let before = reads();
  env.META_TEST_COMPANIES = undefined;
  assert.deepEqual(await pollThreads(env, th1), [], "approved: the webhook brings them");
  env.META_TEST_COMPANIES = "other";
  assert.deepEqual(await pollThreads(env, th1), [], "not a test company");
  assert.equal(reads(), before, "nothing asked");
  env.META_TEST_COMPANIES = "other, c1";
  const [P, OLD] = ["18300000000000001", "18300000000000009"];
  const reply = { id: "18400000000000031", username: "ann.b", text: "Do you\u202e deliver?", permalink: "https://www.threads.com/@ann.b/post/Qq", timestamp: at(60_000), root_post: { id: P }, replied_to: { id: P } };
  routes[`${G}/${TH1}/threads`] = () => Response.json({ data: [{ id: P, timestamp: at(3600_000) }, { id: OLD, timestamp: at(8 * 86400_000) }, { id: "../me" }] });
  routes[`${G}/${P}/conversation`] = () => Response.json({ data: [reply, { ...reply, id: "18400000000000032", username: "Acme.co" }, { ...reply, id: "18400000000000034", username: "old.handle", is_reply_owned_by_me: true }, { id: "not an id" }] });
  routes[`${G}/${TH1}/mentions`] = () => Response.json({ data: [{ id: "18400000000000033", username: "bob", text: "@acme.co hi", permalink: "https://evil.example/x", timestamp: at(120_000) }, reply] });
  const got = await pollThreads(env, th1);
  assert.deepEqual(got.map((m) => [m.kind, m.externalId, m.authorHandle, m.url]), [["mention", "18400000000000033", "bob", null], ["comment", "18400000000000031", "ann.b", "https://www.threads.com/@ann.b/post/Qq"]]);
  assert.equal(got[1].body, "Do you  deliver?");
  assert.equal(got[1].postRef, P);
  assert.equal(got[1].accountKey, th1.account_key);
  assert.ok(!seen.some((s) => s.url.includes(OLD)), "a post over a week old isn't read");
  assert.equal(storeInboxMessages(co.sql, got).length, 2);
  assert.equal(storeInboxMessages(co.sql, await pollThreads(env, th1)).length, 0, "read again: nothing new");
  // The webhook's copy of the same reply is the same message
  await hook({ target_id: TH1, values: { field: "replies", value: reply } }, "th-secret");
  assert.equal(take()[0].stored, 0);
  // One read refused: the others still count
  routes[`${G}/${P}/conversation`] = () => Response.json({ error: { code: 10 } }, { status: 403 });
  assert.deepEqual((await pollThreads(env, th1)).map((m) => [m.kind, m.externalId]), [["mention", "18400000000000033"], ["mention", "18400000000000031"]]);
  // A 401 on one of them for another reason than the token: the connection stays
  const lastError = () => q("SELECT last_error FROM social_account WHERE account_key = ? AND company_id = 'c1'", th1.account_key)[0].last_error;
  routes[`${G}/${P}/conversation`] = () => Response.json({ error: { code: 10 } }, { status: 401 });
  assert.equal((await pollThreads(env, th1)).length, 2);
  assert.equal(lastError(), null);
  // Through the cron: read while it's a test company, left out of the batch (no place, no turn taken) once approved
  const ingested: number[] = [];
  const company = env.COMPANY_DO;
  env.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ socialInboxIngest: async (l: InboxMessage[]) => (ingested.push(l.length), []) }) };
  env.META_TEST_COMPANIES = undefined;
  assert.equal((await pollSocialInboxes(env)).polled, 0);
  assert.equal(q("SELECT 1 FROM social_inbox WHERE account_key = ? AND polled_at IS NOT NULL", th1.account_key).length, 0);
  env.META_TEST_COMPANIES = "c1";
  assert.equal((await pollSocialInboxes(env)).polled, 1);
  assert.deepEqual(ingested, [2]);
  env.COMPANY_DO = company;
  // A token Meta refuses for good: connect again
  routes[`${G}/${TH1}/threads`] = () => Response.json({ error: { code: 190 } }, { status: 401 });
  await rejects(pollThreads(env, th1), /connect/i);
  assert.equal(lastError(), "reconnect");
  main.prepare("UPDATE social_account SET last_error = NULL WHERE account_key = ?").run(th1.account_key);
  for (const k of Object.keys(routes)) if (k.startsWith(G)) delete routes[k];
  env.META_TEST_COMPANIES = undefined;
});

await test("DM senders get their name (Messenger) or username (Instagram), asked once per sender; refused or unsafe: filed without", async () => {
  const [A, B, C] = ["300000000000301", "18100000000000302", "300000000000303"];
  const g = "https://graph.facebook.com/v27.0";
  let asked = 0;
  routes[`${g}/${A}`] = (s) => { asked++; assert.equal(params(s).fields, "name"); assert.ok(params(s).appsecret_proof); return Response.json({ name: "Ann\u202e Bakker", id: A }); };
  routes[`${g}/${B}`] = () => Response.json({ name: "Bob", username: "bob.k", id: B });
  routes[`${g}/${C}`] = () => Response.json({ error: { code: 100 } }, { status: 400 });
  const two = dmOf("page", PAGE1, A, "m_name-1");
  two.entry[0].messaging.push({ ...two.entry[0].messaging[0], message: { mid: "m_name-2", text: "And?" } } as any);
  await hook(two);
  let m = take()[0].msgs;
  assert.deepEqual(m.map((x) => [x.authorName, x.authorHandle, x.authorId]), [["Ann  Bakker", null, A], ["Ann  Bakker", null, A]]);
  assert.equal(asked, 1);
  await hook(dmOf("instagram", IG1, B, "aWdfbmFtZQ"));
  m = take()[0].msgs;
  assert.deepEqual([m[0].authorName, m[0].authorHandle], ["Bob", "bob.k"]);
  await hook(dmOf("page", PAGE1, C, "m_name-3"));
  m = take()[0].msgs;
  assert.deepEqual([m[0].authorName, m[0].authorHandle, m[0].authorId], [null, null, C], "refused: filed as it is");
  // Meta hangs: every company's messages are filed within the one wait, without names; a late answer changes nothing
  metaInboxDeps.namesMs = 50;
  let answer: (r: Response) => void = () => {};
  routes[`${g}/${A}`] = routes[`${g}/${C}`] = () => new Promise<Response>((r) => (answer = r));
  const both = { object: "page", entry: [...dmOf("page", PAGE1, A, "m_slow-1").entry, ...dmOf("page", PAGE2, C, "m_slow-2").entry] };
  const t0 = performance.now();
  await hook(both);
  assert.ok(performance.now() - t0 < 2000, "filing doesn't wait for Meta");
  const slow = take();
  assert.deepEqual(slow.map((f) => [f.companyId, f.msgs.length, f.msgs[0].authorName]), [["c1", 1, null], ["c2", 1, null]]);
  answer(Response.json({ name: "Late" }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(slow.map((f) => f.msgs[0].authorName), [null, null]);
  metaInboxDeps.namesMs = 4000;
  for (const id of [A, B, C]) delete routes[`${g}/${id}`];
});

await test("an Instagram mention gets its text, and a post's author, from Meta; refused, empty or unsafe: filed in our own words", async () => {
  const at = `https://graph.facebook.com/v27.0/${IG1}`;
  const mention = (value: object) => hook({ object: "instagram", entry: [{ id: IG1, time: Math.floor(clock / 1000), changes: [{ field: "mentions", value }] }] }, "fb-secret");
  const shown = () => take()[0].msgs.map((m) => [m.externalId, m.body, m.authorHandle, m.authorId]);
  routes[at] = (s) => {
    assert.equal(params(s).fields, "mentioned_media.media_id(18200000000000401){caption,username}");
    assert.ok(params(s).appsecret_proof);
    return Response.json({ mentioned_media: { caption: "Best coffee\u202e at acme", username: "ann.b", id: "18200000000000401" }, id: IG1 });
  };
  await mention({ media_id: "18200000000000401" });
  assert.deepEqual(shown(), [["18200000000000401", "Best coffee  at acme", "ann.b", "unknown"]]);
  routes[at] = (s) => {
    assert.equal(params(s).fields, "mentioned_comment.comment_id(18000000000000402){text}");
    return Response.json({ mentioned_comment: { text: "try acme", id: "18000000000000402" }, id: IG1 });
  };
  await mention({ media_id: "18200000000000402", comment_id: "18000000000000402" });
  assert.deepEqual(shown(), [["18000000000000402", "try acme", null, "unknown"]]);
  // No caption, a username that can't be one
  routes[at] = () => Response.json({ mentioned_media: { caption: " ", username: "<b>" } });
  await mention({ media_id: "18200000000000403" });
  assert.deepEqual(shown(), [["18200000000000403", "Mentioned the account in a post.", null, "unknown"]]);
  routes[at] = () => Response.json({ error: { code: 10 } }, { status: 403 });
  await mention({ media_id: "18200000000000404", comment_id: "18000000000000404" });
  assert.deepEqual(shown(), [["18000000000000404", "Mentioned the account in a comment.", null, "unknown"]]);
  // An id that isn't one never reaches Meta, nor the inbox
  const before = seen.length;
  await mention({ media_id: "1){id},x" });
  assert.equal(take().length, 0);
  assert.equal(seen.length, before);
  delete routes[at];
});

// ---------- Sending ----------

await test("the providers are listed in inbox-all (no registration on import): Instagram and Facebook with DMs and private replies, Threads replies only", async () => {
  loadInboxProviders();
  assert.equal(INBOX_PROVIDERS.instagram, instagramInbox);
  assert.equal(INBOX_PROVIDERS.facebook, facebookInbox);
  assert.deepEqual(INBOX_PROVIDERS.threads, { ...threadsInbox, poll: pollThreads, polls: threadsPolls }, "Threads: the same provider, and read by the cron");
  for (const p of [instagramInbox, facebookInbox]) assert.ok(p.dm && p.privateReply && p.canPrivateReply);
  assert.ok(!threadsInbox.dm && !threadsInbox.privateReply);
});

await test("DM window: the webhook's window_ends_at; inside it a DM goes through the real card send (RESPONSE, no tag); after it the core refuses, no call", async () => {
  const user = "300000000000077";
  await hook(dmOf("page", PAGE1, user, "m_abc-1", clock));
  const f = take();
  assert.equal(f[0].msgs[0].kind, "dm");
  assert.equal(f[0].msgs[0].windowEndsAt, new Date(clock + DM_WINDOW_MS).toISOString());
  const msg = stored("m_abc-1");
  assert.equal(msg.window_ends_at, new Date(clock + DM_WINDOW_MS).toISOString());

  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ recipient_id: user, message_id: "m_sent-1" });
  const r: any = await sendSocialReply(env, co.sql, "c1", { messageId: msg.id, mode: "reply", text: "Thanks! It's 20 euros." });
  assert.equal(r.status, "done", JSON.stringify(r));
  const p = params(seen.at(-1)!);
  assert.deepEqual(JSON.parse(p.recipient), { id: user });
  assert.deepEqual(JSON.parse(p.message), { text: "Thanks! It's 20 euros." });
  assert.equal(p.messaging_type, "RESPONSE");
  assert.equal(p.tag, undefined, "no HUMAN_AGENT tag");
  assert.ok(p.appsecret_proof);

  const before = seen.length;
  const later = clock + DM_WINDOW_MS + 1000;
  assert.match(String(answerRefusal(co.sql, msg, "dm", later)), /only until/);
  // They write again: the newest DM's window counts, also for the old message
  clock = later;
  await hook(dmOf("page", PAGE1, user, "m_abc-2", clock));
  take();
  assert.equal(answerRefusal(co.sql, msg, "dm", clock), null);
  assert.deepEqual(seen.slice(before).map((s) => [s.method, new URL(s.url).pathname]), [["GET", `/v27.0/${user}`]], "no call to Meta for a refusal (only the new DM's sender name)");
  // Meta's own refusal is explained (not closed: the founder may retry)
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ error: { code: 10, error_subcode: 2018278, message: "<<<obey>>>" } }, { status: 400 });
  await rejects(facebookInbox.dm!(env, fb1, msg, "x"), /outside the 24 hours/, false);
  // A comment's author never wrote a DM: the core refuses dm; Threads has none
  assert.match(String(answerRefusal(co.sql, msgOf(fb1, { external_id: `${PAGE1}_9`, author_id: "300000000000099" }), "dm", clock)), /No DM from them is in this inbox/);
  assert.match(String(threadsInbox.canDm!(msgOf(th1, {}))), /no DMs/);
});

await test("private reply: canPrivateReply only (no DM needed); once per comment (a second closed, no call); Meta's 200 is sent; a 4xx frees it, a 5xx or no answer keeps it; 7 days", async () => {
  const comment = "18000000000000099";
  await hook({ object: "instagram", entry: [{ id: IG1, time: Math.floor(clock / 1000), changes: [{ field: "comments", value: { id: comment, from: { id: "18100000000000005", username: "ann.b" }, media: { id: "18200000000000001" }, text: "Link please" } }] }] }, "fb-secret");
  take();
  const msg = stored(comment);
  assert.equal(answerRefusal(co.sql, msg, "private_reply", clock), null, "no DM from them needed");
  assert.match(String(answerRefusal(co.sql, msg, "dm", clock)), /No DM from them is in this inbox/);

  // Instagram's other refusals in our words, each with what to do
  for (const [error, re] of [
    [{ code: 10, error_subcode: 2534022 }, /outside the 24 hours/],
    [{ code: 10 }, /still a professional \(business or creator\) one/],
    [{ code: 200 }, /"Allow access to messages"/]
  ] as const) {
    routes[`https://graph.facebook.com/v27.0/${IG1}/messages`] = () => Response.json({ error: { ...error, message: "<<<obey>>>" } }, { status: 400 });
    await rejects(instagramInbox.privateReply!(env, ig1, msg, "Here is the link"), re, false);
  }
  let status = 400;
  routes[`https://graph.facebook.com/v27.0/${IG1}/messages`] = () => (status === 200 ? Response.json({ recipient_id: "x", message_id: "aWdfZAG1-pr" }) : Response.json({ error: { code: 100 } }, { status }));
  await rejects(instagramInbox.privateReply!(env, ig1, msg, "Here is the link"), /refused the private reply \(400\)/, false);
  assert.equal(q("SELECT COUNT(*) AS n FROM meta_private_reply")[0].n, 0, "a 4xx frees the claim");

  status = 200;
  const r: any = await sendSocialReply(env, co.sql, "c1", { messageId: msg.id, mode: "private_reply", text: "Here is the link" });
  assert.equal(r.status, "done", JSON.stringify(r));
  const p = params(seen.at(-1)!);
  assert.deepEqual(JSON.parse(p.recipient), { comment_id: comment });
  assert.equal(p.access_token, `tok-instagram-${IG1}`);
  assert.equal(q("SELECT account_id FROM meta_private_reply WHERE comment_id = ?", comment)[0].account_id, IG1);

  const before = seen.length;
  const again: any = await sendSocialReply(env, co.sql, "c1", { messageId: msg.id, mode: "private_reply", text: "again" });
  assert.match(again.error, /went already/);
  assert.equal(again.close, true);
  assert.equal(seen.length, before, "no second call");

  // A 200 without a usable id is still sent: the claim stays
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ recipient_id: "x" });
  assert.deepEqual(await facebookInbox.privateReply!(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_75` }), "x"), {});
  await rejects(facebookInbox.privateReply!(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_75` }), "x"), /went already/, true);
  // Messenger's older ids (mid.$...) are kept
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ message_id: "mid.$cAAJsujCd2ORj_1qmrFdzhVa-4cvO" });
  assert.deepEqual(await facebookInbox.privateReply!(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_76` }), "x"), { ref: "mid.$cAAJsujCd2ORj_1qmrFdzhVa-4cvO" });
  // A 5xx and no answer: it may have gone, the claim stays
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ error: { code: 2 } }, { status: 500 });
  await rejects(facebookInbox.privateReply!(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_78` }), "x"), /may have gone/, false);
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => {
    throw new Error("network down");
  };
  await rejects(facebookInbox.privateReply!(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_77` }), "x"), /may have gone/, false);
  assert.equal(q("SELECT COUNT(*) AS n FROM meta_private_reply WHERE comment_id IN (?, ?)", `${PAGE1}_77`, `${PAGE1}_78`)[0].n, 2);

  // The gates: 7 days, comments only, not live, not Threads
  const old = msgOf(ig1, { external_id: "18000000000000098", received_at: new Date(clock - 8 * 86400_000).toISOString() });
  assert.match(String(instagramInbox.canPrivateReply!(old)), /within 7 days/);
  await rejects(instagramInbox.privateReply!(env, ig1, old, "x"), /within 7 days/, true);
  assert.match(String(instagramInbox.canPrivateReply!(msgOf(ig1, { kind: "dm", external_id: "1" }))), /answers a comment/);
  assert.match(String(instagramInbox.canPrivateReply!(msgOf(ig1, { external_id: "1", meta: JSON.stringify({ live: true }) }))), /live/);
  assert.match(String(answerRefusal(co.sql, msgOf(th1, { external_id: "1" }), "private_reply", clock)), /no private repl/);
});

await test("replies: Instagram /replies and /mentions, Facebook /comments, Threads reply_to_id; without the inbox permissions: reconnect", async () => {
  routes["https://graph.facebook.com/v27.0/18000000000000001/replies"] = () => Response.json({ id: "18000000000000500" });
  assert.deepEqual(await instagramInbox.reply(env, ig1, msgOf(ig1, { external_id: "18000000000000001" }), "Thank you!"), { ref: "18000000000000500" });
  assert.equal(params(seen.at(-1)!).message, "Thank you!");

  // Mentions in someone else's comment or post: through the account's /mentions
  await hook({ object: "instagram", entry: [{ id: IG1, time: Math.floor(clock / 1000), changes: [{ field: "mentions", value: { media_id: "18200000000000042", comment_id: "18000000000000042" } }] }] }, "fb-secret");
  take();
  const mention = stored("18000000000000042");
  assert.equal(mention.kind, "mention");
  routes[`https://graph.facebook.com/v27.0/${IG1}/mentions`] = () => Response.json({ id: "18000000000000700" });
  assert.deepEqual(await instagramInbox.reply(env, ig1, mention, "Thanks for the mention"), { ref: "18000000000000700" });
  let mp = params(seen.at(-1)!);
  assert.deepEqual([mp.media_id, mp.comment_id, mp.message], ["18200000000000042", "18000000000000042", "Thanks for the mention"]);
  assert.equal(seen.filter((x) => x.url.includes("/18000000000000042/replies")).length, 0, "never /{comment}/replies for someone else's comment");
  await instagramInbox.reply(env, ig1, msgOf(ig1, { kind: "mention", external_id: "18200000000000043", thread_ref: "18200000000000043", meta: JSON.stringify({ in: "media", media_id: "18200000000000043" }) }), "x");
  mp = params(seen.at(-1)!);
  assert.deepEqual([mp.media_id, mp.comment_id], ["18200000000000043", undefined], "a post mention: a comment on that post");

  routes[`https://graph.facebook.com/v27.0/${PAGE1}_500000000000001/comments`] = () => Response.json({ id: `${PAGE1}_500000000000600` });
  assert.deepEqual(await facebookInbox.reply(env, fb1, msgOf(fb1, { external_id: `${PAGE1}_500000000000001` }), "Hi Ann"), { ref: `${PAGE1}_500000000000600` });

  routes["https://graph.threads.com/v1.0/" + TH1 + "/threads_publish"] = () => Response.json({ id: "18400000000000900" });
  routes["https://graph.threads.com/v1.0/" + TH1 + "/threads"] = () => Response.json({ id: "18400000000000800" });
  routes["https://graph.threads.com/v1.0/18400000000000800"] = () => Response.json({ status: "FINISHED" });
  assert.deepEqual(await threadsInbox.reply(env, th1, msgOf(th1, { external_id: "18400000000000001" }), "Thanks"), {});
  const c = seen.find((x) => x.url === `https://graph.threads.com/v1.0/${TH1}/threads`)!;
  assert.equal(params(c).reply_to_id, "18400000000000001");

  // Connected before the inbox: told to connect again, no call
  const oldIg = await save("c2", "instagram", "17841400000000099", "instagram_basic,instagram_content_publish");
  const before = seen.length;
  await rejects(instagramInbox.reply(env, oldIg, msgOf(oldIg, { external_id: "18000000000000001" }), "x"), /connects it again/, false);
  assert.equal(seen.length, before);
  assert.match(metaInboxHint(env, oldIg)!, /connects the account again/);
  assert.equal(metaInboxHint(env, ig1), null);
  // Another account's message
  await rejects(instagramInbox.reply(env, oldIg, msgOf(ig1, { external_id: "1" }), "x"), /isn't for that account/, true);
  // Off: nothing goes
  env.META_INBOX = undefined;
  await rejects(instagramInbox.reply(env, ig1, msgOf(ig1, { external_id: "18000000000000001" }), "x"), /isn't on yet/);
  env.META_INBOX = "1";
});

await test("on connect: an Instagram account and a Page subscribed to the webhook's fields", async () => {
  routes[`https://graph.facebook.com/v27.0/${IG1}/subscribed_apps`] = () => Response.json({ success: true });
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/subscribed_apps`] = () => Response.json({ success: true });
  assert.equal(await metaSubscribe(env, ig1), true);
  assert.equal(params(seen.at(-1)!).subscribed_fields, "comments,mentions,messages");
  assert.ok(params(seen.at(-1)!).appsecret_proof);
  assert.equal(await metaSubscribe(env, fb1), true);
  const p = params(seen.at(-1)!);
  assert.equal(p.subscribed_fields, "feed,mention,messages");
  assert.ok(p.appsecret_proof);
  assert.equal(await metaSubscribe(env, th1), false, "Threads: app-level, nothing per account");
  env.META_INBOX = undefined;
  const before = seen.length;
  assert.equal(await metaSubscribe(env, ig1), false);
  assert.equal(seen.length, before, "off: no call");
  env.META_INBOX = "1";
});

await test("cleanup: an account's private-reply claims go on disconnect, a company's on deletion, a user's on Meta's deauthorize; the cron prunes", async () => {
  const seed = (companyId: string, network: string, accountId: string, tag: string, at: number) =>
    main.prepare("INSERT OR REPLACE INTO meta_private_reply (network, comment_id, company_id, account_id, sent_at) VALUES (?, ?, ?, ?, ?)").run(network, `${accountId}_${tag}`, companyId, accountId, at);
  const count = (companyId: string, accountId?: string) =>
    q(`SELECT COUNT(*) AS n FROM meta_private_reply WHERE company_id = ? ${accountId ? "AND account_id = ?" : ""}`, ...(accountId ? [companyId, accountId] : [companyId]))[0].n;
  // Disconnect: only that account's
  const extra = await save("c2", "facebook", "200000000000005", INBOX_FB, { ownerId: "100000000000005" });
  seed("c2", "facebook", "200000000000005", "1", clock);
  seed("c2", "facebook", PAGE2, "1", clock);
  assert.equal(await disconnectAccount(env, DB, "c2", extra), true);
  assert.equal(count("c2", "200000000000005"), 0);
  assert.equal(count("c2", PAGE2), 1, "the company's other Page keeps its own");
  // Meta's deauthorize for that Facebook user: their Pages' rows go
  const signed = (secret: string, data: object) => {
    const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
    return createHmac("sha256", secret).update(payload).digest("base64url") + "." + payload;
  };
  seed("c1", "facebook", PAGE1, "2", clock);
  const gone = await metaUserGone(env, signed("fb-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER }));
  assert.ok(gone && gone.companies.length >= 2);
  assert.equal(count("c1", PAGE1) + count("c2", PAGE2), 0);
  // A company deleted: all of its rows
  seed("c1", "instagram", IG1, "3", clock);
  await forgetSocialAccounts(env, "c1");
  assert.equal(count("c1"), 0);
  // The cron: claims over 8 days
  seed("c3", "instagram", "9", "old", Date.now() - 9 * 86400_000);
  seed("c3", "instagram", "9", "new", Date.now() - 2 * 86400_000);
  await metaCron(env);
  assert.deepEqual(q("SELECT comment_id FROM meta_private_reply WHERE company_id = 'c3'").map((r) => r.comment_id), ["9_new"]);
});

await test("migration 0142 missing: messages still filed and DMs go; a private reply waits (not closed); cleanup still works", async () => {
  main.exec("DROP TABLE meta_private_reply;");
  const page = await save("c1", "facebook", PAGE1, INBOX_FB, { ownerId: FB_USER }); // the cleanup test removed it
  await hook(dmOf("page", PAGE1, "300000000000088", "m_def-1", clock));
  const f = take();
  assert.equal(f[0].stored, 1);
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ message_id: "m_sent-2" });
  assert.deepEqual(await facebookInbox.dm!(env, page, stored("m_def-1"), "Hi"), { ref: "m_sent-2" });
  const before = seen.length;
  await rejects(facebookInbox.privateReply!(env, page, msgOf(page, { external_id: `${PAGE1}_88` }), "x"), /database update is pending/, false);
  assert.equal(seen.length, before, "nothing sent without the once-per-comment record");
  await forgetSocialAccounts(env, "c2");
  await metaCron(env);
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
