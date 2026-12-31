// Checks for the one rule on data read from social networks
// (src/capabilities/social/social-retention.ts): node scripts/check.mjs
// social-retention. D1 on Node's SQLite with the social migrations and
// 0158; the company's object is a fake company's database (app-fakes.ts)
// behind a stub that can be made to fail; the networks, Resend and the
// worker's routes are faked at fetch or called directly.
// - Retention: nothing read from a network reaches 30 days (pruned at 29,
//   the daily cron's day of slack): messages (DMs, comments, reviews), one
//   that old already isn't stored, posts' numbers, the quotes in answer
//   cards (also with their message; the founder's answer stays); the daily cron reaches every company with an
//   inbox; account choices past their time go (LinkedIn's left to its own).
// - Disconnect: the token revoked at the network, the account's data in the
//   company's object gone at once; when the object doesn't answer, the
//   forget is kept (social_forget) and the 15-minute cron finishes it well
//   within 24 hours (backoff at most 2 hours); the admins hear of one left
//   after 6 hours; a company deleted meanwhile needs nothing more. Also
//   Unipile's disconnect, WhatsApp turned off, another account replacing
//   one, and the trash (everything at once).
// - Meta's data deletion callback: a forged signed_request (another
//   secret, another algorithm) deletes nothing; Meta's deletes the user's
//   accounts, writes the forget down before answering, answers {url,
//   confirmation_code}, and the status page knows the code.
import { pruneRetention } from "../src/platform/retention-list";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { handleAdmin } from "../src/platform/admin";
import { fakeCompany } from "./app-fakes";
import { accountByKey, disconnectAccount, forgetSocialAccounts, saveAccount } from "../src/capabilities/social/social";
import { ensureInboxTable, forgetInboxAccount, pruneInboxMessages, pruneSocialInboxes, storeInboxMessages, type InboxMessage } from "../src/capabilities/social/inbox";
import { STATS_TABLE_SQL } from "../src/capabilities/social/social-posts";
import {
  ALERT_AFTER_MS,
  PRUNE_AFTER_DAYS,
  SOCIAL_FORGET_WITHIN_MS,
  SOCIAL_KEEP_DAYS,
  forgetAllSocialData,
  forgetBackoffMs,
  pruneSocialData,
  sweepSocialForgets
} from "../src/capabilities/social/social-retention";
import { learnXNames, xNames } from "../src/capabilities/social/x-known";
import { disconnectUnipile } from "../src/capabilities/social/unipile";
import { postRuleOf, ruleChannels, setPostRule } from "../src/capabilities/social/post-rule";
import { whatsappOff } from "../src/capabilities/phone/whatsapp";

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
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);`);
for (const m of [
  "0010_alert_log",
  "0011_admin_access",
  "0013_daily_caps",
  "0025_admin_runs",
  "0038_mcp",
  "0054_social_accounts",
  "0057_social_meta",
  "0058_social_mastodon",
  "0060_social_team",
  "0080_phone",
  "0141_social_inbox",
  "0142_meta_inbox",
  "0143_whatsapp",
  "0145_unipile",
  "0158_social_forget",
  "0160_post_rule"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'u1', 'founder@example.com', 1, ?, ?)`).run(nowIso, nowIso);
for (const [id, slug] of [["c1", "acme"], ["c2", "beta"], ["c3", "gamma"]]) main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'u1', ?, ?, 'describe', ?)`).run(id, slug, slug, nowIso);
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl1', 'Claude', ?)`).run(nowIso);

// ---------- The networks and Resend, at fetch ----------

const seen: { url: string; body: string }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  seen.push({ url, body: typeof init.body === "string" ? init.body : init.body instanceof URLSearchParams ? init.body.toString() : "" });
  if (url.startsWith("https://api.resend.com/")) return Response.json({ id: "email_1" });
  return Response.json({});
}) as typeof fetch;

// ---------- The companies' objects ----------

const cos: Record<string, ReturnType<typeof fakeCompany>> = { c1: fakeCompany({ companyId: "c1" }), c2: fakeCompany({ companyId: "c2" }), c3: fakeCompany({ companyId: "c3" }) };
/** The object doesn't answer (Durable Object reset, overloaded) */
let down = false;
const asked: string[] = [];
const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const env: any = {
  DB,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  X_CLIENT_ID: "x-client",
  X_CLIENT_SECRET: "x-secret",
  META_APP_ID: "fb-app",
  META_APP_SECRET: "fb-secret",
  COMPANY_DO: {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      socialInboxForget: async (key: string, network?: string) => {
        asked.push(`${id}:${key}:${network ?? ""}`);
        if (down) throw new Error("Durable Object reset");
        return forgetInboxAccount(cos[id].sql, key, network);
      },
      socialInboxPrune: async () => pruneInboxMessages(cos[id].sql),
      mcpAccountNote: async () => {}
    })
  }
};

const DAY = 86400_000;
const ago = (days: number, from = Date.now()) => new Date(from - days * DAY).toISOString();
let n = 0;
const msg = (o: Partial<InboxMessage> & { accountKey: string; network: string }): InboxMessage => ({
  kind: "comment",
  externalId: `e${++n}`,
  authorId: "them",
  authorName: "Kim",
  authorHandle: "kim",
  body: "What they wrote",
  receivedAt: new Date().toISOString(),
  ...o
});
const msgs = (c: string, where = "1 = 1", ...args: any[]) => [...cos[c].sql.exec(`SELECT * FROM social_message WHERE ${where}`, ...args)] as any[];
const stat = (c: string, card: string, channel: string, fetchedAt: number) => {
  cos[c].sql.exec(STATS_TABLE_SQL);
  cos[c].sql.exec("INSERT OR REPLACE INTO social_post_stats (card_id, network, stats, fetched_at) VALUES (?, ?, ?, ?)", card, channel, JSON.stringify({ likes: 3 }), fetchedAt);
};
const stats = (c: string) => ([...cos[c].sql.exec("SELECT card_id, network FROM social_post_stats ORDER BY card_id")] as any[]).map((r) => `${r.card_id}@${r.network}`);
/** An answer card as replySocial makes it (inbox.ts), for a message */
const answerCard = (c: string, id: string, messageId: string, createdAt = new Date().toISOString()) =>
  cos[c].sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'social_reply', 'Reply on X', '', ?, 'done', 'mcp', ?)",
    id,
    JSON.stringify({ _action: "social_reply", messageId, mode: "reply", text: "Thanks, Kim!", to: "@kim", original: "What they wrote", originalUrl: "https://x.com/kim/status/1", channels: ["x"] }),
    createdAt
  );
const payload = (c: string, id: string) => JSON.parse(([...cos[c].sql.exec("SELECT payload FROM card WHERE id = ?", id)][0] as any).payload);
const forgets = () => q("SELECT * FROM social_forget ORDER BY queued_at");

// ---------- Retention: 30 days ----------

await test(`the rule: under ${SOCIAL_KEEP_DAYS} days (pruned at ${PRUNE_AFTER_DAYS}: the daily cron's day), a disconnect's data gone within 24 hours`, () => {
  assert.equal(SOCIAL_KEEP_DAYS, 30);
  assert.equal(PRUNE_AFTER_DAYS, 29);
  assert.equal(SOCIAL_FORGET_WITHIN_MS, 24 * 3600_000);
});

await test("a message already 29 days old isn't stored (nor news); DMs, comments and reviews that reach 29 days go on the next ingest", () => {
  const sql = cos.c1.sql;
  const added = storeInboxMessages(sql, [
    msg({ network: "x", accountKey: "k-old", kind: "dm", externalId: "dm-29", receivedAt: ago(29.01) }),
    msg({ network: "gbp", accountKey: "k-gbp", kind: "review", externalId: "review-400", receivedAt: ago(400) }),
    msg({ network: "x", accountKey: "k-old", kind: "dm", externalId: "dm-28", receivedAt: ago(28) }),
    msg({ network: "gbp", accountKey: "k-gbp", kind: "review", externalId: "review-28", receivedAt: ago(28) }),
    msg({ network: "x", accountKey: "k-old", kind: "comment", externalId: "c-28", receivedAt: ago(28) })
  ]);
  assert.deepEqual(added.map((a) => a.kind).sort(), ["comment", "dm", "review"], "only the three younger than 29 days are news");
  assert.equal(msgs("c1", "external_id IN ('dm-29', 'review-400')").length, 0);
  sql.exec("UPDATE social_message SET received_at = ? WHERE external_id IN ('dm-28', 'review-28', 'c-28')", ago(29.01));
  storeInboxMessages(sql, [msg({ network: "x", accountKey: "k-old", externalId: "fresh" })]);
  assert.deepEqual(msgs("c1").map((m) => m.external_id), ["fresh"]);
  sql.exec("DELETE FROM social_message");
});

await test("the daily prune: numbers 29 days old go; an answer card's quotes go at 29 days or with their message, the founder's answer stays; posts untouched", () => {
  const sql = cos.c1.sql;
  const T = Date.now();
  storeInboxMessages(sql, [msg({ network: "x", accountKey: "k1", externalId: "m-fresh", receivedAt: ago(2) }), msg({ network: "x", accountKey: "k1", externalId: "m-28", receivedAt: ago(28) })]);
  const fresh = msgs("c1", "external_id = 'm-fresh'")[0].id;
  const old = msgs("c1", "external_id = 'm-28'")[0].id;
  answerCard("c1", "card-fresh", fresh);
  answerCard("c1", "card-old-msg", old);
  answerCard("c1", "card-29", "sm_gone", ago(27.5));
  sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('post-1', 'post', 'Post', '', ?, 'done', 'mcp', ?)", JSON.stringify({ text: "Our launch", _posted: { x: "https://x.com/acme/status/9" } }), ago(90));
  stat("c1", "post-1", "x", T - 28 * DAY);
  stat("c1", "post-2", "x:k1", T - 26 * DAY);
  // Two days on: m-28, card-29 and post-1's numbers are past 29 days; nothing reaches 30
  const gone = pruneSocialData(sql, T + 2 * DAY);
  assert.deepEqual(gone, { messages: 1, stats: 1, cards: 2 });
  assert.deepEqual(stats("c1"), ["post-2@x:k1"]);
  for (const id of ["card-old-msg", "card-29"]) {
    const p = payload("c1", id);
    assert.equal(p.original, undefined, id);
    assert.equal(p.to, undefined, id);
    assert.equal(p.originalUrl, undefined, id);
    assert.equal(p.text, "Thanks, Kim!", "the founder's own answer stays");
  }
  assert.equal(payload("c1", "card-fresh").original, "What they wrote", "a fresh one keeps its quote");
  assert.equal(payload("c1", "post-1")._posted.x, "https://x.com/acme/status/9", "our own posts' links stay");
  assert.equal(pruneSocialData(sql, T + 2 * DAY).cards, 0, "once");
  sql.exec("DELETE FROM social_message");
  sql.exec("DELETE FROM card");
  sql.exec("DELETE FROM social_post_stats");
});

await test("a name X gave goes 29 days after X gave it, not after the message or card it was copied to: off messages, answer cards and post cards; the rest of them stays", () => {
  const sql = cos.c1.sql;
  const T = Date.now();
  const given = ago(28, T);
  learnXNames(sql, [{ id: "77", handle: "kim", name: "Kim", at: given }], "k1");
  const [known] = xNames(sql, ["77"]);
  assert.equal(known.at, given);
  storeInboxMessages(sql, [
    msg({ network: "x", accountKey: "k1", externalId: "501", kind: "mention", authorId: "77", url: "https://x.com/kim/status/501", meta: { mentioned: true, named: known.at } }),
    msg({ network: "x", accountKey: "k1", externalId: "502", kind: "dm", authorId: "77", meta: { named: known.at } }),
    msg({ network: "x", accountKey: "k1", externalId: "503", authorId: "78", authorName: "Ann", authorHandle: "ann", url: "https://x.com/ann/status/503", meta: { named: ago(1, T) } }),
    msg({ network: "mastodon", accountKey: "k2", externalId: "504", authorName: "Joe", authorHandle: "joe@m.social" })
  ]);
  answerCard("c1", "answer", msgs("c1", "external_id = '501'")[0].id);
  sql.exec("UPDATE card SET payload = json_set(payload, '$._named', ?) WHERE id = 'answer'", given);
  const post = (id: string, parent: object, created = new Date(T).toISOString()) =>
    sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'post', 'Post', '', ?, 'done', 'mcp', ?)", id, JSON.stringify({ text: "Look", quote: "https://x.com/i/status/9", _parents: { quote: parent } }), created);
  const quoted = { id: "9", url: "https://x.com/kim/status/9", by: "@kim", text: "their post", author: "77", outside: true };
  post("p-new", { ...quoted, namedAt: given });
  post("p-before", quoted, ago(60, T));
  post("p-own", { id: "8", url: "https://x.com/acme/status/8", by: "@acme", text: "ours", author: "1" }, ago(60, T));
  const parent = (id: string) => payload("c1", id)._parents.quote;
  const look = () => msgs("c1").sort((a, b) => (a.external_id < b.external_id ? -1 : 1)).map((m) => [m.author_name, m.author_handle, m.url]);

  // The daily cron before it: nothing of these goes (but the name on a card from before names had a date)
  pruneSocialData(sql, T + 0.9 * DAY);
  assert.deepEqual(look()[0], ["Kim", "kim", "https://x.com/kim/status/501"]);
  assert.deepEqual([parent("p-new").by, parent("p-before").by, parent("p-before").url], ["@kim", "", "https://x.com/i/status/9"]);
  assert.equal(payload("c1", "answer").to, "@kim");
  // Past it: under 30 days, also when the cron comes a day later
  pruneSocialData(sql, T + 1.1 * DAY);
  assert.deepEqual(look(), [
    [null, null, "https://x.com/i/status/501"],
    [null, null, null],
    ["Ann", "ann", "https://x.com/ann/status/503"],
    ["Joe", "joe@m.social", null]
  ]);
  assert.deepEqual(xNames(sql, ["77"]), []);
  assert.equal([...sql.exec("SELECT 1 FROM social_x_name")].length, 0);
  const m = msgs("c1", "external_id = '501'")[0];
  assert.deepEqual([m.body, m.author_id, m.meta], ["What they wrote", "77", JSON.stringify({ mentioned: true })]);
  assert.deepEqual([payload("c1", "answer").to, payload("c1", "answer").originalUrl, payload("c1", "answer").original], ["them", "https://x.com/i/status/1", "What they wrote"]);
  assert.deepEqual(parent("p-new"), { ...quoted, by: "", url: "https://x.com/i/status/9" });
  assert.equal(parent("p-own").by, "@acme", "the account's own stays");
  for (const table of ["social_message", "social_x_name"]) assert.ok(![...sql.exec(`SELECT * FROM ${table}`)].some((r) => /kim/i.test(JSON.stringify(r))), table);
  sql.exec("DELETE FROM social_message");
  sql.exec("DELETE FROM card");
});

await test("a disconnect takes the names X gave that account along, also from post cards; another account's stay known; the trash takes all", () => {
  const sql = cos.c1.sql;
  const at = ago(1);
  const setup = () => {
    learnXNames(sql, [{ id: "77", handle: "kim", name: "Kim", at }], "k1");
    learnXNames(sql, [{ id: "78", handle: "ann", name: null, at }], "k2");
    sql.exec("INSERT OR REPLACE INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('p', 'post', 'Post', '', ?, 'done', 'mcp', ?)", JSON.stringify({ _parents: { replyTo: { by: "@kim", url: "https://x.com/kim/status/9", outside: true, namedAt: at } } }), at);
  };
  setup();
  forgetInboxAccount(sql, "k1", "x");
  assert.deepEqual(xNames(sql, ["77", "78"]).map((x) => x.handle), ["ann"]);
  assert.deepEqual(payload("c1", "p")._parents.replyTo, { by: "", url: "https://x.com/i/status/9", outside: true });
  setup();
  forgetAllSocialData(sql);
  assert.deepEqual(xNames(sql, ["77", "78"]), []);
  assert.equal(payload("c1", "p")._parents.replyTo.by, "");
  sql.exec("DELETE FROM card");
});

await test("the daily cron reaches every company with an inbox, also where nothing new came", async () => {
  await saveAccount(env, "c2", "x", { profile: { id: "2002", handle: "beta" }, tokens: { access: "x-beta" }, grantId: "g1" });
  ensureInboxTable(cos.c2.sql);
  cos.c2.sql.exec("INSERT INTO social_message (id, network, account_key, kind, external_id, author_id, body, received_at) VALUES ('sm_o', 'x', 'k', 'comment', 'old-c2', 'a', 'b', ?)", ago(31));
  stat("c2", "post-9", "x", Date.now() - 31 * DAY);
  assert.ok((await pruneSocialInboxes(env)) >= 1);
  assert.equal(msgs("c2").length, 0);
  assert.deepEqual(stats("c2"), []);
});

await test("account choices (a Page, a board, a location) past their time go; one still open stays; LinkedIn's are left to their own prune (its token is revoked first)", async () => {
  const T = Date.now();
  const add = (id: string, network: string, expires: number) =>
    main.prepare("INSERT INTO social_page_choice (id, user_id, link_hash, company_id, network, owner_id, pages_enc, created_at, expires_at) VALUES (?, 'u1', 'h', 'c1', ?, 'o', 'sealed', ?, ?)").run(id, network, nowIso, expires);
  add("pin-old", "pinterest", T - 1);
  add("gbp-old", "gbp", T - 1);
  add("fb-old", "facebook", T - 1);
  add("pin-open", "pinterest", T + 600_000);
  add("li-old", "linkedin_page", T - 1);
  await pruneRetention(DB, T, ["social_page_choice"]);
  assert.deepEqual(q("SELECT id FROM social_page_choice ORDER BY id").map((r) => r.id), ["li-old", "pin-open"]);
  main.exec("DELETE FROM social_page_choice");
});

// ---------- Disconnect: within 24 hours ----------

const connectX = async (id: string, handle: string, company = "c1") => {
  const r = await saveAccount(env, company, "x", { profile: { id, handle }, tokens: { access: `x-token-${id}`, refresh: `x-refresh-${id}` }, grantId: "g1", add: true });
  assert.ok("key" in r, JSON.stringify(r));
  return (r as { key: string }).key;
};

await test("disconnect: the token is revoked at X and the account's messages, numbers and quotes go at once; another account's stay", async () => {
  const a = await connectX("1001", "acme");
  const b = await connectX("1002", "acme_help");
  storeInboxMessages(cos.c1.sql, [msg({ network: "x", accountKey: a, externalId: "a1" }), msg({ network: "x", accountKey: b, externalId: "b1" })]);
  answerCard("c1", "card-a", msgs("c1", "external_id = 'a1'")[0].id);
  stat("c1", "post-a", `x:${a}`, Date.now());
  stat("c1", "post-b", `x:${b}`, Date.now());
  seen.length = 0;
  assert.equal(await disconnectAccount(env, DB, "c1", (await accountByKey(DB, "c1", a))!), true);
  assert.ok(seen.some((s) => s.url === "https://api.x.com/2/oauth2/revoke" && s.body.includes("token=x-token-1001")), "access token revoked");
  assert.ok(seen.some((s) => s.url === "https://api.x.com/2/oauth2/revoke" && s.body.includes("token=x-refresh-1001")), "refresh token revoked");
  assert.deepEqual(msgs("c1").map((m) => m.external_id), ["b1"]);
  assert.equal(payload("c1", "card-a").original, undefined);
  assert.deepEqual(stats("c1"), [`post-b@x:${b}`]);
  assert.deepEqual(forgets(), [], "done: nothing left for the cron");
  cos.c1.sql.exec("DELETE FROM social_message");
  cos.c1.sql.exec("DELETE FROM social_post_stats");
});

await test("disconnect while the company's object doesn't answer: the forget is kept, the cron finishes it within the hour (well inside 24 hours)", async () => {
  const k = await connectX("1003", "acme_shop");
  storeInboxMessages(cos.c1.sql, [msg({ network: "x", accountKey: k, externalId: "k1" }), msg({ network: "x", accountKey: k, kind: "dm", externalId: "k2" })]);
  const T = Date.now();
  down = true;
  assert.equal(await disconnectAccount(env, DB, "c1", (await accountByKey(DB, "c1", k))!), true, "the account itself is gone at once");
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE account_key = ?", k)[0].n, 0);
  assert.equal(msgs("c1", "account_key = ?", k).length, 2, "the object didn't answer");
  const [row] = forgets();
  assert.equal(row.company_id, "c1");
  assert.equal(row.account_key, k);
  assert.equal(row.network, "x");
  assert.ok(row.next_at - row.queued_at <= 15 * 60_000);
  // Not due yet: not asked
  asked.length = 0;
  assert.deepEqual(await sweepSocialForgets(env, T + 60_000), { done: 0, failed: 0, alerted: 0 });
  assert.equal(asked.length, 0);
  // Due, still down: tried, kept, a later try
  const r1 = await sweepSocialForgets(env, T + 16 * 60_000);
  assert.equal(r1.failed, 1);
  const again = forgets()[0];
  assert.equal(again.tries, 1);
  assert.ok(again.next_at > T + 16 * 60_000);
  // Back: the next run deletes it
  down = false;
  const r2 = await sweepSocialForgets(env, again.next_at);
  assert.equal(r2.done, 1);
  assert.ok(again.next_at - row.queued_at < SOCIAL_FORGET_WITHIN_MS);
  assert.equal(msgs("c1", "account_key = ?", k).length, 0);
  assert.deepEqual(forgets(), []);
});

await test("the cron's backoff keeps trying every 2 hours at most: a dozen tries inside the 24 hours", () => {
  let t = 0;
  let tries = 0;
  while (t + forgetBackoffMs(tries + 1) < SOCIAL_FORGET_WITHIN_MS) t += forgetBackoffMs(++tries);
  assert.ok(tries >= 12, String(tries));
  assert.equal(forgetBackoffMs(50), 2 * 3600_000);
});

await test(`a forget still there after ${ALERT_AFTER_MS / 3600_000} hours: the admins get one email (once), and the cron goes on`, async () => {
  const k = await connectX("1004", "acme_eu");
  down = true;
  await disconnectAccount(env, DB, "c1", (await accountByKey(DB, "c1", k))!);
  const T = forgets()[0].queued_at;
  Object.assign(env, { ADMIN_EMAILS: "admin@example.com", RESEND_API_KEY: "re_test" });
  // Another alert of this kind went out a moment ago: this one is held back by the pace, and the row isn't marked
  main.prepare("INSERT OR REPLACE INTO alert_log (kind, last_sent) VALUES ('social_forget', ?)").run(new Date().toISOString());
  seen.length = 0;
  const held = await sweepSocialForgets(env, T + ALERT_AFTER_MS + 30_000);
  assert.equal(held.alerted, 0);
  assert.equal(seen.filter((s) => s.url === "https://api.resend.com/emails").length, 0);
  assert.equal(forgets()[0].alerted_at, null, "not marked: the next email names it");
  main.exec("DELETE FROM alert_log");
  seen.length = 0;
  await sweepSocialForgets(env, T + ALERT_AFTER_MS + 60_000);
  const mails = seen.filter((s) => s.url === "https://api.resend.com/emails");
  assert.equal(mails.length, 1);
  assert.match(mails[0].body, /data not deleted yet/);
  assert.ok(forgets()[0].alerted_at);
  seen.length = 0;
  await sweepSocialForgets(env, T + ALERT_AFTER_MS + 3 * 3600_000);
  assert.equal(seen.filter((s) => s.url === "https://api.resend.com/emails").length, 0, "once");
  down = false;
  await sweepSocialForgets(env, T + 23 * 3600_000);
  assert.deepEqual(forgets(), []);
  delete env.ADMIN_EMAILS;
  delete env.RESEND_API_KEY;
});

await test("a company deleted (or in the trash) meanwhile: its object isn't asked again (wiped, or trashOn forgot it all); the row goes", async () => {
  const k = await connectX("1005", "acme_old");
  down = true;
  await disconnectAccount(env, DB, "c1", (await accountByKey(DB, "c1", k))!);
  down = false;
  main.prepare(`UPDATE "company" SET id = 'c1-gone' WHERE id = 'c1'`).run();
  asked.length = 0;
  const r = await sweepSocialForgets(env, Date.now() + 3600_000);
  assert.equal(r.done, 1);
  assert.equal(asked.length, 0);
  assert.deepEqual(forgets(), []);
  main.prepare(`UPDATE "company" SET id = 'c1' WHERE id = 'c1-gone'`).run();
});

await test("the trash: everything read from the networks goes at once (company-do.ts trashOn)", () => {
  const sql = cos.c2.sql;
  storeInboxMessages(sql, [msg({ network: "x", accountKey: "kb", externalId: "t1" })]);
  answerCard("c2", "card-t", msgs("c2")[0].id);
  stat("c2", "post-t", "x", Date.now());
  assert.deepEqual(forgetAllSocialData(sql), { messages: 1, stats: 1, cards: 1 });
  assert.equal(payload("c2", "card-t").text, "Thanks, Kim!");
});

await test("another account replacing the founder's (same key): the old one's messages go and the inbox reads the new one afresh", async () => {
  const r1 = await saveAccount(env, "c1", "x", { profile: { id: "3001", handle: "acme_a" }, tokens: { access: "x-a" }, grantId: "g1" });
  const key = (r1 as { key: string }).key;
  storeInboxMessages(cos.c1.sql, [msg({ network: "x", accountKey: key, externalId: "old-account" })]);
  main.prepare("INSERT OR REPLACE INTO social_inbox (company_id, account_key, network, enabled, cursor, polled_at) VALUES ('c1', ?, 'x', 1, 'cur-1', 5)").run(key);
  const r2 = await saveAccount(env, "c1", "x", { profile: { id: "3002", handle: "acme_b" }, tokens: { access: "x-b" }, grantId: "g1" });
  assert.deepEqual(r2, { key, replaced: true, again: false });
  assert.equal(msgs("c1", "account_key = ?", key).length, 0);
  const st = q("SELECT * FROM social_inbox WHERE company_id = 'c1' AND account_key = ?", key)[0];
  assert.equal(st.cursor, null);
  assert.equal(st.enabled, 1, "the founder's switch stays");
  // The same account again (a renewed sign-in) forgets nothing
  storeInboxMessages(cos.c1.sql, [msg({ network: "x", accountKey: key, externalId: "new-account" })]);
  await saveAccount(env, "c1", "x", { profile: { id: "3002", handle: "acme_b" }, tokens: { access: "x-b2" }, grantId: "g1" });
  assert.equal(msgs("c1", "account_key = ?", key).length, 1);
  cos.c1.sql.exec("DELETE FROM social_message");
});

await test("Unipile: a disconnected account's messages go too (and it is deleted at Unipile, retried by its own cron)", async () => {
  main.prepare(
    `INSERT INTO unipile_account (account_key, company_id, network, unipile_id, status, grant_id, ack_user_id, ack_at, ack_version, created_at, updated_at) VALUES ('ab12cd34ef', 'c1', 'linkedin', 'uni-1', 'connected', 'g1', 'u1', ?, 'v1', ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  storeInboxMessages(cos.c1.sql, [msg({ network: "unipile_linkedin", accountKey: "ab12cd34ef", externalId: "u1" }), msg({ network: "x", accountKey: "other", externalId: "x1" })]);
  assert.equal(await disconnectUnipile(env, { account_key: "ab12cd34ef" }), true);
  assert.deepEqual(msgs("c1").map((m) => m.external_id), ["x1"]);
  assert.equal(q("SELECT last_error FROM unipile_account WHERE account_key = 'ab12cd34ef'")[0].last_error, "delete", "Unipile not set up here: its cron deletes it there later");
  cos.c1.sql.exec("DELETE FROM social_message");
});

await test("WhatsApp turned off: its messages leave the inbox (the whole network: one sender per company), with who wrote", async () => {
  main.prepare(`INSERT INTO whatsapp_sender (company_id, number, status, created_at, updated_at) VALUES ('c1', '+31612345678', 'ONLINE', ?, ?)`).run(nowIso, nowIso);
  main.prepare(`INSERT INTO whatsapp_window (company_id, contact, last_inbound_at) VALUES ('c1', '+31600000000', ?)`).run(nowIso);
  storeInboxMessages(cos.c1.sql, [msg({ network: "whatsapp", accountKey: "wa31612345678", kind: "dm", externalId: "w1" }), msg({ network: "x", accountKey: "other", externalId: "x2" })]);
  assert.deepEqual(await whatsappOff(env, "c1"), { ok: true });
  assert.deepEqual(msgs("c1").map((m) => m.external_id), ["x2"]);
  assert.equal(q("SELECT COUNT(*) AS n FROM whatsapp_window")[0].n, 0);
  assert.deepEqual(forgets(), []);
  cos.c1.sql.exec("DELETE FROM social_message");
});

await test("with the posting rule (post-rule.ts): who connected an account is written and follows a replacement; a disconnect takes the account's data and token, not the rule; a deleted company's rule goes with its tokens", async () => {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c4', 'u1', 'delta', 'delta', 'describe', ?)`).run(nowIso);
  cos.c4 = fakeCompany({ companyId: "c4" });
  const by = () => q("SELECT connected_by FROM social_account WHERE company_id = 'c4' ORDER BY rowid").map((r) => r.connected_by);
  const save = (id: string, o: Record<string, unknown> = {}) => saveAccount(env, "c4", "x", { profile: { id, handle: `h${id}` }, tokens: { access: `x-token-${id}` }, grantId: "g1", connectedBy: "u1", ...o }) as Promise<{ key: string }>;
  const { key } = await save("7001");
  await setPostRule(DB, "c4", "u1", { networks: ["x"], maxPerDay: null });
  assert.deepEqual(await ruleChannels(DB, "c4", "u1"), ["x", `x:${key}`]);
  // Replaced by someone else's sign-in: out of the rule, the old one's messages gone and its token revoked
  storeInboxMessages(cos.c4.sql, [msg({ network: "x", accountKey: key, externalId: "r1" })]);
  seen.length = 0;
  assert.equal((await save("7002", { connectedBy: undefined })).key, key);
  assert.deepEqual(by(), [null]);
  assert.deepEqual(await ruleChannels(DB, "c4", "u1"), []);
  assert.equal(msgs("c4").length, 0);
  assert.ok(seen.some((s) => s.url.endsWith("/oauth2/revoke") && s.body.includes("token=x-token-7001")));
  // Disconnected: its data and token go, the rule stays (another account may come)
  storeInboxMessages(cos.c4.sql, [msg({ network: "x", accountKey: key, externalId: "r2" })]);
  await disconnectAccount(env, DB, "c4", (await accountByKey(DB, "c4", key))!);
  assert.equal(msgs("c4").length, 0);
  assert.ok(seen.some((s) => s.url.endsWith("/oauth2/revoke") && s.body.includes("token=x-token-7002")));
  assert.ok(await postRuleOf(DB, "c4"));
  // The company deleted: the rule and the tokens
  await save("7003");
  await forgetSocialAccounts(env, "c4");
  assert.equal(await postRuleOf(DB, "c4"), null);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE company_id = 'c4'")[0].n, 0);
  assert.ok(seen.some((s) => s.url.endsWith("/oauth2/revoke") && s.body.includes("token=x-token-7003")));
  main.exec(`DELETE FROM "company" WHERE id = 'c4'`);
});

await test("an answer card's quote goes on disconnect also when its message is gone already (the cap on stored messages)", async () => {
  const k = await connectX("1006", "acme_cap");
  cos.c1.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('card-cap', 'social_reply', 'Reply on X', '', ?, 'done', 'mcp', ?)",
    JSON.stringify({ messageId: "sm_capped", text: "Thanks!", original: "Quoted", to: "@kim", channels: [`x:${k}`] }),
    nowIso
  );
  await disconnectAccount(env, DB, "c1", (await accountByKey(DB, "c1", k))!);
  assert.equal(payload("c1", "card-cap").original, undefined);
  assert.equal(payload("c1", "card-cap").text, "Thanks!");
});

// ---------- Meta's data deletion callback ----------

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
const signed = (secret: string, p: Record<string, unknown>) => {
  const body = Buffer.from(JSON.stringify(p)).toString("base64url");
  return createHmac("sha256", secret).update(body).digest("base64url") + "." + body;
};
const deletion = (sr: string) =>
  call(`${ORIGIN}/connect/meta/data-deletion`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://www.facebook.com" }, body: `signed_request=${encodeURIComponent(sr)}` });
const FB_USER = "10229876543210";

await test("Meta's data deletion: a forged signed_request (another secret, another algorithm, a changed payload) or a replayed old one (issued_at over a day ago) deletes nothing", async () => {
  const r = await saveAccount(env, "c1", "facebook", { profile: { id: "100000000000001", name: "Acme Page", ownerId: FB_USER }, tokens: { access: "page-token" }, grantId: "g1" });
  const key = (r as { key: string }).key;
  storeInboxMessages(cos.c1.sql, [msg({ network: "facebook", accountKey: key, externalId: "fb1" })]);
  const good = signed("fb-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER, issued_at: Math.floor(Date.now() / 1000) });
  const [sig, body] = good.split(".");
  const tampered = sig + "." + Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "10229876543211" })).toString("base64url");
  const stale = signed("fb-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER, issued_at: Math.floor(Date.now() / 1000) - 2 * 86400 });
  for (const sr of [signed("not-our-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER }), signed("fb-secret", { algorithm: "none", user_id: FB_USER }), tampered, body, "", stale]) {
    const res = await deletion(sr);
    assert.equal(res.status, 400, sr.slice(0, 20));
  }
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE network = 'facebook'")[0].n, 1);
  assert.equal(msgs("c1", "account_key = ?", key).length, 1);
  assert.deepEqual(forgets(), []);
});

await test("Meta's data deletion: Meta's own request deletes the user's accounts and messages, answers {url, confirmation_code}; the status page knows the code", async () => {
  const key = q("SELECT account_key FROM social_account WHERE network = 'facebook'")[0].account_key;
  const res = await deletion(signed("fb-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER, issued_at: Math.floor(Date.now() / 1000) }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { url: string; confirmation_code: string };
  assert.deepEqual(Object.keys(body).sort(), ["confirmation_code", "url"]);
  assert.match(body.confirmation_code, /^[0-9a-z]+$/);
  assert.equal(body.url, `${ORIGIN}/connect/meta/deletion/${body.confirmation_code}`);
  assert.equal(q("SELECT COUNT(*) AS n FROM social_account WHERE network = 'facebook'")[0].n, 0);
  assert.equal(msgs("c1", "account_key = ?", key).length, 0);
  assert.deepEqual(forgets(), []);
  const page = await call(body.url);
  assert.equal(page.status, 200);
  const said = await page.text();
  assert.ok(said.includes(`Confirmation code ${body.confirmation_code}: on `) && said.includes("within 24 hours at the latest"), said.slice(-900));
  assert.equal((await call(`${ORIGIN}/connect/meta/deletion/${body.confirmation_code.slice(0, -1)}x`)).status, 404);
});

await test("Meta's data deletion while the company's object doesn't answer: written down before Meta gets its answer, finished by the cron", async () => {
  const r = await saveAccount(env, "c1", "facebook", { profile: { id: "100000000000002", name: "Acme Page 2", ownerId: FB_USER }, tokens: { access: "page-token-2" }, grantId: "g1" });
  const key = (r as { key: string }).key;
  storeInboxMessages(cos.c1.sql, [msg({ network: "facebook", accountKey: key, externalId: "fb2" })]);
  down = true;
  const res = await deletion(signed("fb-secret", { algorithm: "HMAC-SHA256", user_id: FB_USER }));
  assert.equal(res.status, 200);
  assert.deepEqual(forgets().map((f) => `${f.company_id}:${f.network}:${f.account_key}`), [`c1:facebook:${key}`]);
  down = false;
  await sweepSocialForgets(env, Date.now() + 16 * 60_000);
  assert.equal(msgs("c1", "account_key = ?", key).length, 0);
  assert.deepEqual(forgets(), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
