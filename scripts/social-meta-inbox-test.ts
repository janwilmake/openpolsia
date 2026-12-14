// Checks for the social inbox on Meta's networks (src/capabilities/social/
// social-meta-inbox.ts, its route in social-connect.ts, the scopes in
// social-meta.ts): node scripts/check.mjs social-inbox-meta (also in social
// and mcp). The real worker with D1 on Node's SQLite; Instagram, Facebook
// and Threads mocked at fetch; the inbox core's ingest swapped for a list.
// - Off without META_INBOX "1": the webhook is a 404, the scopes as before.
// - Meta's GET verification: the verify token (constant time), the
//   challenge echoed; anything else 403.
// - POST: X-Hub-Signature-256 over the raw body (good, bad, missing, a
//   changed body, the wrong app's secret for that object); a fast 200.
// - Mapping: a Page by its id (never its user's), Instagram by either id,
//   Threads by the user id; two companies with their own Pages; unknown
//   accounts, the account's own comments and DM echoes skipped.
// - Dedup: a change sent twice in a delivery is filed once; a delivery
//   sent again gives the same external ids (the core's key).
// - DMs only inside the 24 hours after the person's last message; the
//   window recorded by the webhook; Messenger's messaging_type RESPONSE, no
//   HUMAN_AGENT tag.
// - Private replies: recipient {comment_id}, once per comment (a second
//   refused without a call), a clear failure frees it, 7 days.
// - Replies: Instagram /replies, Facebook /comments, Threads reply_to_id;
//   a connection without the inbox permissions is told to reconnect.
// - Subscribed on connect (subscribed_apps with the fields); migration 0142
//   missing: filing still works, private replies refused politely.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import worker from "../src/worker";
import { saveAccount, accountByKey, disconnectAccount, forgetSocialAccounts, type AccountRow } from "../src/capabilities/social/social";
import { cleanName, metaAuthorizeUrl, metaCron, metaTiming, metaUserGone } from "../src/capabilities/social/social-meta";
import { allowedBy, cleanBody, metaInboxDeps, metaInboxHint, metaInboxSends, metaSubscribe, DM_WINDOW_MS } from "../src/capabilities/social/social-meta-inbox";
import { inboxProvider } from "../src/capabilities/social/inbox-providers";
import type { InboxMessage } from "../src/capabilities/social/inbox";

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
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0142_meta_inbox"]) {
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
  INSTAGRAM_APP_ID: "ig-app",
  INSTAGRAM_APP_SECRET: "ig-secret",
  META_APP_ID: "fb-app",
  META_APP_SECRET: "fb-secret",
  META_INBOX: "1",
  META_WEBHOOK_VERIFY_TOKEN: VERIFY,
  COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ mcpAccountNote: async () => {} }) }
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

const filed: { companyId: string; msgs: InboxMessage[] }[] = [];
metaInboxDeps.ingest = async (_env, companyId, msgs) => {
  filed.push({ companyId, msgs });
  return { added: msgs.length };
};
let clock = Date.now();
metaInboxDeps.now = () => clock;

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
const INBOX_IG = "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_messages";
const INBOX_TH = "threads_basic,threads_content_publish,threads_read_replies,threads_manage_replies,threads_manage_mentions";
const PAGE1 = "200000000000001";
const PAGE2 = "200000000000002";
const FB_USER = "100000000000001";
const IG1 = "17841400000000011";
const IG1_SCOPED = "27000000000000011";
const TH1 = "17841400000000021";
const save = async (companyId: string, network: any, id: string, scopes: string, extra: Record<string, string> = {}) => {
  const r: any = await saveAccount(env, companyId, network, { profile: { id, ownerId: extra.ownerId, handle: extra.handle, name: extra.name }, tokens: { access: `tok-${network}-${id}`, scopes }, grantId: "g1", add: true });
  assert.ok(r.key, JSON.stringify(r));
  return (await accountByKey(DB, companyId, r.key))!;
};
const fb1 = await save("c1", "facebook", PAGE1, INBOX_FB, { ownerId: FB_USER, name: "Acme" });
const fb2 = await save("c2", "facebook", PAGE2, INBOX_FB, { ownerId: FB_USER, name: "Beta" });
const ig1 = await save("c1", "instagram", IG1, INBOX_IG, { ownerId: IG1_SCOPED, handle: "acme.co" });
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
  assert.equal(new URL(metaAuthorizeUrl(env, "instagram", "https://x/cb", "s")).searchParams.get("scope"), "instagram_business_basic,instagram_business_content_publish");
  assert.equal(new URL(metaAuthorizeUrl(env, "facebook", "https://x/cb", "s")).searchParams.get("scope"), "pages_show_list,pages_manage_posts,pages_read_engagement");
  assert.equal(metaInboxHint(env, { network: "instagram", scopes: "instagram_business_basic" }), null);
  env.META_INBOX = "1";
  assert.equal(new URL(metaAuthorizeUrl(env, "instagram", "https://x/cb", "s")).searchParams.get("scope"), INBOX_IG);
  assert.equal(new URL(metaAuthorizeUrl(env, "facebook", "https://x/cb", "s")).searchParams.get("scope"), INBOX_FB);
  assert.equal(new URL(metaAuthorizeUrl(env, "threads", "https://x/cb", "s")).searchParams.get("scope"), INBOX_TH);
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

  // Instagram's own secret signs Instagram, never a Page's events
  assert.equal((await hook(body, "ig-secret")).status, 200);
  assert.equal(take().length, 0, "a Page event signed by the Instagram app: not filed");
  // The Meta app's secret speaks for Pages only, not Instagram Login or Threads
  assert.deepEqual([...allowedBy(new Set(["meta"]))], ["facebook"]);
  const ig = { object: "instagram", entry: [{ id: IG1, time: 1, changes: [{ field: "comments", value: { id: "18000000000000555", from: { id: "18100000000000001" }, media: { id: "1" }, text: "x" } }] }] };
  assert.equal((await hook(ig, "fb-secret")).status, 200);
  assert.equal(take().length, 0, "Instagram signed by the Meta app: not filed");
  const th = { target_id: TH1, values: { field: "replies", value: { id: "18400000000000555", username: "ann.b", text: "x" } } };
  assert.equal((await hook(th, "fb-secret")).status, 200);
  assert.equal(take().length, 0, "Threads signed by the Meta app: not filed");
});

await test("outside text: names and bodies lose control, bidi and zero-width characters; bodies keep newlines", async () => {
  assert.equal(cleanName("A\u202eB\u2066C\u200dD\ufeff"), "A B C D");
  assert.equal(cleanBody("line 1\r\nline\u202e 2\tend\u200b"), "line 1\nline  2\tend ");
});

// ---------- Mapping and dedup ----------

await test("mapping: each Page to its company; Instagram by either id; unknown accounts, own comments and echoes skipped", async () => {
  await hook(fbComment(PAGE2, `${PAGE2}_500000000000002`));
  let f = take();
  assert.deepEqual(f.map((x) => x.companyId), ["c2"]);
  const m = f[0].msgs[0];
  assert.equal(m.network, "facebook");
  assert.equal(m.account_key, fb2.account_key);
  assert.equal(m.kind, "comment");
  assert.equal(m.external_id, `${PAGE2}_500000000000002`);
  assert.equal(m.post_ref, `${PAGE2}_400000000000001`);
  assert.equal(m.parent_ref, null, "a top-level comment's parent is the post");
  assert.equal(m.author_name, "Ann  <b>", "control, bidi and zero-width characters out; the rest is data, wrapped by the core on read");

  // The Page's user id is never a Page
  await hook(fbComment(FB_USER, `${FB_USER}_1`));
  assert.equal(take().length, 0);
  // The Page's own comment
  await hook(fbComment(PAGE1, `${PAGE1}_500000000000003`, PAGE1));
  assert.equal(take().length, 0);

  // Instagram: the app-scoped id (Instagram Login's entry id) and the professional id
  for (const id of [IG1, IG1_SCOPED]) {
    await hook({ object: "instagram", entry: [{ id, time: Math.floor(clock / 1000), changes: [{ field: "comments", value: { id: "18000000000000001", from: { id: "18100000000000001", username: "ann.b" }, media: { id: "18200000000000001", media_product_type: "FEED" }, text: "Love it" } }] }] }, "ig-secret");
    f = take();
    assert.equal(f.length, 1, id);
    assert.equal(f[0].msgs[0].account_key, ig1.account_key);
    assert.equal(f[0].msgs[0].author_handle, "ann.b");
  }
  // Instagram Login's flat change (field and value on the entry)
  await hook({ object: "instagram", entry: [{ id: IG1, time: 1, field: "comments", value: { id: "18000000000000002", from: { id: "18100000000000001", username: "bad name!" }, media: { id: "1" }, text: "Hi" } }] }, "ig-secret");
  f = take();
  assert.equal(f[0].msgs[0].author_handle, null, "a handle that isn't one is dropped");
  // An echo of the account's own DM
  await hook(dmOf("instagram", IG1, "18100000000000001", "aWdfZAG1-echo", clock, true), "ig-secret");
  assert.equal(take().length, 0);
});

await test("dedup: a change twice in one delivery is filed once; a delivery sent again keeps the same external ids", async () => {
  const one = fbComment(PAGE1, `${PAGE1}_500000000000010`);
  const twice = { object: "page", entry: [one.entry[0], one.entry[0]] };
  await hook(twice);
  const a = take();
  assert.equal(a[0].msgs.length, 1);
  await hook(twice);
  const b = take();
  assert.deepEqual(b[0].msgs.map((m) => m.external_id), a[0].msgs.map((m) => m.external_id));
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
  assert.equal(f[0].msgs[0].account_key, th1.account_key);
  assert.equal(f[0].msgs[0].parent_ref, "18300000000000001");
  assert.equal(f[0].msgs[0].url, "https://www.threads.com/@ann.b/post/Pp");
  assert.equal(f[0].msgs[0].received_at, "2026-12-14T10:00:00.000Z");
  await hook(delivery("mentions", "18400000000000002"), "th-secret");
  assert.equal(take()[0].msgs[0].kind, "mention");
  await hook(delivery("replies", "18400000000000003", "acme.co"), "th-secret");
  assert.equal(take().length, 0, "the account's own reply");
  await hook(delivery("replies", "18400000000000004"), "ig-secret");
  assert.equal(take().length, 0, "Threads signed by the Instagram app: not filed");
});

// ---------- Sending ----------

const target = (account: AccountRow, item: Partial<InboxMessage>) => ({
  companyId: account.company_id,
  account,
  item: { network: account.network, account_key: account.account_key, kind: "comment", external_id: "", thread_ref: null, parent_ref: null, post_ref: null, author_id: null, author_name: null, author_handle: null, body: "", url: null, received_at: new Date(clock).toISOString(), ...item } as InboxMessage
});

await test("the providers are registered: Instagram and Facebook with DMs and private replies, Threads replies only", async () => {
  for (const n of ["instagram", "facebook"]) {
    const p = inboxProvider(n)!;
    assert.ok(p.reply && p.dm && p.privateReply && p.canDm, n);
  }
  const t = inboxProvider("threads")!;
  assert.ok(t.reply && !t.dm && !t.privateReply);
});

await test("DM window: inside the 24 hours after their last message a DM goes (RESPONSE, no tag); after, refused without a call", async () => {
  const user = "300000000000077";
  await hook(dmOf("page", PAGE1, user, "m_abc-1", clock));
  const f = take();
  const item = f[0].msgs[0];
  assert.equal(item.kind, "dm");
  assert.equal(item.window_ends_at, new Date(clock + DM_WINDOW_MS).toISOString());
  assert.equal(q("SELECT last_at FROM meta_dm_window WHERE company_id = 'c1' AND user_id = ?", user)[0].last_at, clock);

  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ recipient_id: user, message_id: "m_sent-1" });
  const t = target(fb1, item);
  assert.equal((await metaInboxSends.canDm(env, t)).ok, true);
  const r: any = await metaInboxSends.dm(env, t, "Thanks! It's 20 euros.");
  assert.deepEqual(r, { ok: true, ref: "m_sent-1" });
  const p = params(seen.at(-1)!);
  assert.deepEqual(JSON.parse(p.recipient), { id: user });
  assert.deepEqual(JSON.parse(p.message), { text: "Thanks! It's 20 euros." });
  assert.equal(p.messaging_type, "RESPONSE");
  assert.equal(p.tag, undefined, "no HUMAN_AGENT tag");
  assert.ok(p.appsecret_proof);
  // A reply to a DM item is a DM
  assert.equal(((await metaInboxSends.reply(env, t, "And shipping is free.")) as any).ok, true);

  const before = seen.length;
  clock += DM_WINDOW_MS + 1000;
  const late: any = await metaInboxSends.dm(env, t, "Still there?");
  assert.match(late.error, /within 24 hours/);
  assert.equal(seen.length, before, "no call to Meta");
  assert.equal((await metaInboxSends.canDm(env, t)).ok, false);
  // They write again: open again (the newest message counts, also for an old item)
  await hook(dmOf("page", PAGE1, user, "m_abc-2", clock));
  take();
  assert.equal((await metaInboxSends.canDm(env, t)).ok, true);
  // Meta's own refusal is explained
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ error: { code: 10, error_subcode: 2018278 } }, { status: 400 });
  assert.match(((await metaInboxSends.dm(env, t, "x")) as any).error, /outside the 24 hours/);
  // Threads has no DMs
  assert.match(((await metaInboxSends.dm(env, target(th1, { kind: "dm", author_id: "1" }), "x")) as any).error, /no DMs/);
});

await test("private reply: one DM per comment by recipient comment_id; a second refused; a clear failure frees it; 7 days", async () => {
  const comment = "18000000000000099";
  const t = target(ig1, { kind: "comment", external_id: comment, author_id: "18100000000000001" });
  // No DM window, but a private reply is possible
  const can = await metaInboxSends.canDm(env, t);
  assert.equal(can.ok, false);
  assert.match(can.why, /One private reply to this comment/);

  let status = 400;
  routes[`https://graph.instagram.com/v27.0/${IG1}/messages`] = () => (status === 200 ? Response.json({ recipient_id: "x", message_id: "aWdfZAG1-pr" }) : Response.json({ error: { code: 100 } }, { status }));
  const failedOnce: any = await metaInboxSends.privateReply(env, t, "Here is the link: ...");
  assert.match(failedOnce.error, /refused the private reply \(400\)/);
  assert.equal(q("SELECT COUNT(*) AS n FROM meta_private_reply")[0].n, 0, "a clear failure frees the claim");

  status = 200;
  const ok: any = await metaInboxSends.privateReply(env, t, "Here is the link: ...");
  assert.deepEqual(ok, { ok: true, ref: "aWdfZAG1-pr" });
  const p = params(seen.at(-1)!);
  assert.deepEqual(JSON.parse(p.recipient), { comment_id: comment });
  assert.equal(p.access_token, `tok-instagram-${IG1}`);

  const before = seen.length;
  assert.match(((await metaInboxSends.privateReply(env, t, "again")) as any).error, /went already/);
  assert.equal(seen.length, before, "no second call");
  assert.match((await metaInboxSends.canDm(env, t)).why, /No DM now/);

  const old = target(ig1, { kind: "comment", external_id: "18000000000000098", received_at: new Date(clock - 8 * 86400_000).toISOString() });
  assert.match(((await metaInboxSends.privateReply(env, old, "x")) as any).error, /within 7 days/);
  assert.match(((await metaInboxSends.privateReply(env, target(ig1, { kind: "dm", external_id: "1" }), "x")) as any).error, /answers a comment/);
  // A 200 without a usable id is still sent: the claim stays
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ recipient_id: "x" });
  assert.deepEqual(await metaInboxSends.privateReply(env, target(fb1, { kind: "comment", external_id: `${PAGE1}_75` }), "x"), { ok: true });
  assert.match(((await metaInboxSends.privateReply(env, target(fb1, { kind: "comment", external_id: `${PAGE1}_75` }), "x")) as any).error, /went already/);
  // Messenger's older message ids (mid.$...) are kept
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ message_id: "mid.$cAAJsujCd2ORj_1qmrFdzhVa-4cvO" });
  assert.deepEqual(await metaInboxSends.privateReply(env, target(fb1, { kind: "comment", external_id: `${PAGE1}_76` }), "x"), { ok: true, ref: "mid.$cAAJsujCd2ORj_1qmrFdzhVa-4cvO" });
  // A 5xx: it may have gone, the claim stays
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ error: { code: 2 } }, { status: 500 });
  assert.ok("error" in (await metaInboxSends.privateReply(env, target(fb1, { kind: "comment", external_id: `${PAGE1}_78` }), "x")));
  assert.equal(q("SELECT COUNT(*) AS n FROM meta_private_reply WHERE comment_id = ?", `${PAGE1}_78`)[0].n, 1);
  assert.equal(q("SELECT account_id FROM meta_private_reply WHERE comment_id = ?", `${PAGE1}_78`)[0].account_id, PAGE1);
  // No answer from Meta: the claim stays (it may have gone)
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => {
    throw new Error("network down");
  };
  const lost: any = await metaInboxSends.privateReply(env, target(fb1, { kind: "comment", external_id: `${PAGE1}_77` }), "x");
  assert.match(lost.error, /didn't answer/);
  assert.equal(q("SELECT COUNT(*) AS n FROM meta_private_reply WHERE comment_id = ?", `${PAGE1}_77`)[0].n, 1);
});

await test("replies: Instagram /replies, Facebook /comments, Threads reply_to_id; without the inbox permissions: reconnect", async () => {
  routes["https://graph.instagram.com/v27.0/18000000000000001/replies"] = () => Response.json({ id: "18000000000000500" });
  assert.deepEqual(await metaInboxSends.reply(env, target(ig1, { external_id: "18000000000000001" }), "Thank you!"), { ok: true, ref: "18000000000000500" });
  assert.equal(params(seen.at(-1)!).message, "Thank you!");
  // Mentions in someone else's comment or post: through the account's /mentions
  routes[`https://graph.instagram.com/v27.0/${IG1}/mentions`] = () => Response.json({ id: "18000000000000700" });
  assert.deepEqual(
    await metaInboxSends.reply(env, target(ig1, { kind: "mention", external_id: "18000000000000042", thread_ref: "18200000000000042", meta: { in: "comment", media_id: "18200000000000042" } }), "Thanks for the mention"),
    { ok: true, ref: "18000000000000700" }
  );
  let mp = params(seen.at(-1)!);
  assert.deepEqual([mp.media_id, mp.comment_id, mp.message], ["18200000000000042", "18000000000000042", "Thanks for the mention"]);
  assert.equal(seen.filter((x) => x.url.includes("/18000000000000042/replies")).length, 0, "never /{comment}/replies for someone else's comment");
  await metaInboxSends.reply(env, target(ig1, { kind: "mention", external_id: "18200000000000043", thread_ref: "18200000000000043", meta: { in: "media", media_id: "18200000000000043" } }), "x");
  mp = params(seen.at(-1)!);
  assert.deepEqual([mp.media_id, mp.comment_id], ["18200000000000043", undefined], "a post mention: a comment on that post");

  routes[`https://graph.facebook.com/v27.0/${PAGE1}_500000000000001/comments`] = () => Response.json({ id: `${PAGE1}_500000000000600` });
  assert.deepEqual(await metaInboxSends.reply(env, target(fb1, { external_id: `${PAGE1}_500000000000001` }), "Hi Ann"), { ok: true, ref: `${PAGE1}_500000000000600` });

  routes["https://graph.threads.com/v1.0/" + TH1 + "/threads_publish"] = () => Response.json({ id: "18400000000000900" });
  routes["https://graph.threads.com/v1.0/" + TH1 + "/threads"] = () => Response.json({ id: "18400000000000800" });
  routes["https://graph.threads.com/v1.0/18400000000000800"] = () => Response.json({ status: "FINISHED" });
  assert.deepEqual(await metaInboxSends.reply(env, target(th1, { external_id: "18400000000000001" }), "Thanks"), { ok: true, ref: "18400000000000900" });
  const c = seen.find((s) => s.url === `https://graph.threads.com/v1.0/${TH1}/threads`)!;
  assert.equal(params(c).reply_to_id, "18400000000000001");
  assert.match(((await metaInboxSends.reply(env, target(th1, { external_id: "1" }), "x".repeat(501))) as any).error, /Too long for Threads/);

  // Connected before the inbox: told to connect again, no call
  const oldIg = await save("c2", "instagram", "17841400000000099", "instagram_business_basic,instagram_business_content_publish");
  const before = seen.length;
  assert.match(((await metaInboxSends.reply(env, target(oldIg, { external_id: "18000000000000001" }), "x")) as any).error, /connects it again/);
  assert.equal(seen.length, before);
  assert.match(metaInboxHint(env, oldIg)!, /connects the account again/);
  assert.equal(metaInboxHint(env, ig1), null);
  // Another account's item
  assert.match(((await metaInboxSends.reply(env, { ...target(ig1, { external_id: "1" }), companyId: "c2" }, "x")) as any).error, /isn't for that account/);
});

await test("on connect: an Instagram account and a Page subscribed to the webhook's fields", async () => {
  routes[`https://graph.instagram.com/v27.0/${IG1}/subscribed_apps`] = () => Response.json({ success: true });
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/subscribed_apps`] = () => Response.json({ success: true });
  assert.equal(await metaSubscribe(env, ig1), true);
  assert.equal(params(seen.at(-1)!).subscribed_fields, "comments,mentions,messages");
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

await test("cleanup: an account's DM windows and claims go on disconnect, a company's on deletion, a user's on Meta's deauthorize; the cron prunes", async () => {
  const seed = (companyId: string, network: string, accountId: string, user: string, at: number) => {
    main.prepare("INSERT OR REPLACE INTO meta_dm_window (company_id, network, account_id, user_id, last_at) VALUES (?, ?, ?, ?, ?)").run(companyId, network, accountId, user, at);
    main.prepare("INSERT OR REPLACE INTO meta_private_reply (network, comment_id, company_id, account_id, sent_at) VALUES (?, ?, ?, ?, ?)").run(network, `${accountId}_${user}`, companyId, accountId, at);
  };
  const count = (companyId: string, accountId?: string) =>
    q(`SELECT (SELECT COUNT(*) FROM meta_dm_window WHERE company_id = ?1 ${accountId ? "AND account_id = ?2" : ""}) + (SELECT COUNT(*) FROM meta_private_reply WHERE company_id = ?1 ${accountId ? "AND account_id = ?2" : ""}) AS n`, ...(accountId ? [companyId, accountId] : [companyId]))[0].n;
  // Disconnect: only that account's
  const extra = await save("c2", "facebook", "200000000000005", INBOX_FB, { ownerId: "100000000000005" });
  seed("c2", "facebook", "200000000000005", "1", clock);
  seed("c2", "facebook", PAGE2, "1", clock);
  assert.equal(await disconnectAccount(env, DB, "c2", extra), true);
  assert.equal(count("c2", "200000000000005"), 0);
  assert.equal(count("c2", PAGE2), 2, "the company's other Page keeps its own");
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
  // The cron: windows over 24 hours, claims over 8 days
  seed("c3", "instagram", "9", "old", Date.now() - 9 * 86400_000);
  seed("c3", "instagram", "9", "mid", Date.now() - 2 * 86400_000);
  seed("c3", "instagram", "9", "new", Date.now() - 60_000);
  await metaCron(env);
  assert.deepEqual(q("SELECT user_id FROM meta_dm_window WHERE company_id = 'c3'").map((r) => r.user_id), ["new"]);
  assert.deepEqual(q("SELECT comment_id FROM meta_private_reply WHERE company_id = 'c3' ORDER BY comment_id").map((r) => r.comment_id), ["9_mid", "9_new"]);
});

await test("migration 0142 missing: messages still filed, a DM falls back to the item's window, private replies refused politely", async () => {
  main.exec("DROP TABLE meta_dm_window; DROP TABLE meta_private_reply;");
  const page = await save("c1", "facebook", PAGE1, INBOX_FB, { ownerId: FB_USER }); // the cleanup test removed it
  await hook(dmOf("page", PAGE1, "300000000000088", "m_def-1", clock));
  const f = take();
  assert.equal(f[0].msgs.length, 1);
  routes[`https://graph.facebook.com/v27.0/${PAGE1}/messages`] = () => Response.json({ message_id: "m_sent-2" });
  assert.equal(((await metaInboxSends.dm(env, target(page, f[0].msgs[0]), "Hi")) as any).ok, true);
  const c = target(page, { kind: "comment", external_id: `${PAGE1}_88` });
  assert.match(((await metaInboxSends.privateReply(env, c, "x")) as any).error, /database update is pending/);
  assert.doesNotMatch((await metaInboxSends.canDm(env, c)).why, /private reply to this comment can go/, "not offered when it would be refused");
  // Disconnect and deletion still work without the tables
  await forgetSocialAccounts(env, "c2");
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
