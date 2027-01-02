// What the use of X costs, from the wallet (src/capabilities/social/x-price.ts,
// x-costs.ts): node scripts/check.mjs x-costs. D1 on Node's SQLite, the real
// publisher, cards and ledger, X mocked, the date set.
// - The price: exact micro-dollars, a link or not (a bare domain: X's answer
//   decides), a quote, an answer, a thread, images with alt text; the line
//   before the yes, before and after the start date.
// - Before it: nothing charged, at most 10 posts with a link a day per
//   person's companies, and a most for the platform.
// - From it: one row per post X took; refused, no answer or cut off: nothing,
//   and never twice; an empty wallet at the approval and at the planned time;
//   two at once on the last dollar; whose wallet pays.
// - No answer from X: the account's posts are read before anything is sent
//   again (x-landed.ts): up is posted, absent is sent once, unknown is not.
// - Reads: numbers and quoted posts, once a UTC day (also two at once), older posts less often;
//   the inbox's own: only from credit, at most $3 a month.
// - Every page, skill and notice that names a price or the date says the code's.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { fakeCompany } from "./app-fakes";
import { founderCard, type FounderCardDeps } from "../src/platform/founder-cards";
import { listCards, postDueScheduled } from "../src/platform/cards";
import { freeKey } from "../src/platform/caps";
import { xIdAt } from "../src/capabilities/social/inbox-x-dm";
import { xInbox, X_SKIPPED_NOTE } from "../src/capabilities/social/inbox-x";
import { whoseHTML } from "../src/capabilities/social/pages/social-connect";
import { ruleText } from "../src/capabilities/social/post-rule";
import { founderAccount, saveAccount, socialPublisher } from "../src/capabilities/social/social";
import { postApprovalView, postPartHTML, postRuleApprovalPageHTML, postSeenOf } from "../src/capabilities/social/post-approval";
import { SETTLE_MS, sameOnX, xLandedDeps } from "../src/capabilities/social/x-landed";
import { xStatsDue } from "../src/capabilities/social/social-posts";
import { mailTools } from "../src/mcp/tools/mail";
import { cardView } from "../src/mcp/mcp-apps";
import { PRUNE_AFTER_DAYS } from "../src/capabilities/social/social-retention";
import { xNames, type XName } from "../src/capabilities/social/x-known";
import { pruneInboxMessages, storeInboxMessages } from "../src/capabilities/social/inbox";
import { X_FREE_LINK_POSTS, X_FREE_LINK_POSTS_PLATFORM, X_INBOX_MONTH_FULL, X_INBOX_MONTH_MICROS, X_INBOX_NO_MONEY, X_INBOX_NO_NAMES, bookDmReads, bookPostReads, chargeXReads, postKey, xInboxRoom, xPaid, xReadRefusal } from "../src/capabilities/social/x-costs";
import { X_ALT_MICROS, X_ANSWER_MICROS, X_CHARGED, X_DM_MICROS, X_DM_READ_MICROS, X_FROM_LABEL, X_LINK_POST_MICROS, X_NAME_READ_MICROS, X_POST_MICROS, X_POST_READ_MICROS, X_PROFILE_READ_MICROS, xAnswerCostLine, xCardCost, xCharged, xCostLine, xLinkIn, xPartCost, xPrice } from "../src/capabilities/social/x-price";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

const START = Date.parse(X_CHARGED.from);
const DAY = 86400_000;
mock.timers.enable({ apis: ["Date"], now: START + 9 * 3600_000 });
const goto = (t: number) => mock.timers.setTime(t);

// ---------- D1, the companies ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => ({ success: true, results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (q: string) => db.exec(q) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
const migrate = (m: string) => main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
migrate("0001_auth");
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, active INTEGER, created_at TEXT)`);
main.exec(`CREATE TABLE eval_company (id TEXT PRIMARY KEY)`);
for (const m of ["0013_daily_caps", "0038_mcp", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0055_wallet", "0141_social_inbox"]) migrate(m);
const DB = d1(main);
const iso = () => new Date().toISOString();
for (const u of ["u1", "u2"]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(u, u, `${u}@example.com`, iso(), iso());
// c1 and c2 are u1's, c3 is u2's
for (const [c, u] of [["c1", "u1"], ["c2", "u1"], ["c3", "u2"]]) main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)`).run(c, u, c, c, iso());

const env: any = { DB, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", X_CLIENT_ID: "x", X_CLIENT_SECRET: "x" };
const site = { slug: "acme", sitesDomain: "openpolsia.app" };
const companies = Object.fromEntries(["c1", "c2", "c3"].map((id) => [id, fakeCompany({ companyId: id })]));
const poster = (c: string) => ({ publisher: socialPublisher(env, async () => c), site: async () => site });
const deps = (c: string): FounderCardDeps => ({ sender: { sql: companies[c].sql, resendApiKey: "", companySlug: "acme", companyName: "Acme", mailDryRun: true, db: DB, companyId: c } as any, site: async () => site, actions: () => ({}), publisher: poster(c).publisher });

let n = 0;
function card(payload: Record<string, unknown>, c = "c1"): string {
  const id = `k${++n}`;
  companies[c].sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'post', 'Post', '', ?, 'pending', 'mcp', ?)", id, JSON.stringify({ text: "Hello", channels: ["x"], ...payload }), iso());
  return id;
}
const row = (id: string, c = "c1") => [...companies[c].sql.exec("SELECT * FROM card WHERE id = ?", id)][0] as any;
const decide = async (id: string, action = "approve", c = "c1") => {
  const r: any = await founderCard(deps(c), id, "decide", { action });
  return { status: r.status as number, error: String(r.body.error || "") };
};
const fire = (c = "c1") => postDueScheduled(companies[c].sql, "acme", poster(c), Date.now());

// ---------- The wallet ----------

const fund = (micros: number, u = "u1") => main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES (?, 'topup', ?, ?, ?)`).run(u, micros, `seed:${Math.random()}`, iso());
const rows = (u = "u1") => (main.prepare(`SELECT company_id, kind, amount_micros, ref, note FROM wallet_ledger WHERE user_id = ? AND kind <> 'topup' ORDER BY id`).all(u) as any[]).map((r) => ({ ...r }));
const spent = (u = "u1") => rows(u).reduce((s, r) => s - Number(r.amount_micros), 0);
const fresh = (micros = 20_000_000) => {
  main.exec("DELETE FROM wallet_ledger; DELETE FROM daily_cap");
  if (micros) fund(micros);
  tweets.length = 0;
  reads.length = 0;
  nameReads.length = 0;
  usersAnswer = null;
  answers = [];
  shorten = true;
  landed = [];
  looks.length = 0;
  ownAnswer = null;
};
const cap = (kind: string) => Number((main.prepare(`SELECT SUM(n) AS n FROM daily_cap WHERE kind = ?`).get(kind) as any)?.n ?? 0);

// ---------- X, mocked ----------

const tweets: any[] = [];
const reads: string[] = [];
/** The people asked by id, per request, and X's answer when it isn't the usual one */
const nameReads: string[][] = [];
/** Who wrote the posts read by id */
let postAuthor = "77";
let usersAnswer: (() => Response) | null = null;
let answers: (() => Response)[] = [];
/** X makes a t.co link of what looks like one */
let shorten = true;
/** The account's own posts on X, the looks at them, and X's answer to a look when it isn't the usual one */
let landed: any[] = [];
const looks: string[] = [];
let ownAnswer: (() => Response) | null = null;
const noAnswer = () => { throw new TypeError("network"); };
xLandedDeps.sleep = async () => {};
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.href === "https://api.x.com/2/tweets") {
    const b = JSON.parse(init.body);
    const own = answers.shift();
    if (own) return own();
    tweets.push(b);
    return Response.json({ data: { id: String(9000 + tweets.length), text: shorten ? String(b.text).replace(/https?:\/\/\S+|\b[a-z]+\.com\S*/g, "https://t.co/abc") : b.text } }, { status: 201 });
  }
  // What the account itself posted (x-landed.ts)
  if (/^\/2\/users\/\d+\/tweets$/.test(url.pathname)) {
    looks.push(url.href);
    if (ownAnswer) return ownAnswer();
    return Response.json(landed.length ? { data: landed, meta: { result_count: landed.length } } : { meta: { result_count: 0 } });
  }
  if (url.pathname.startsWith("/2/tweets")) {
    reads.push(url.href);
    const id = url.pathname.split("/")[3];
    return Response.json({ data: { id, text: id === "300" ? "hi @acme what do you think" : "their post", author_id: postAuthor } });
  }
  if (url.pathname === "/2/users") {
    const ids = url.searchParams.get("ids")!.split(",");
    nameReads.push(ids);
    // (99: a suspended account, which X answers with an error next to the others)
    return usersAnswer?.() ?? Response.json({ data: ids.filter((id) => id !== "99").map((id) => ({ id, username: id === "77" ? "bob" : `user${id}`, name: `Person ${id}` })) });
  }
  return new Response("not mocked: " + url.href, { status: 599 });
}) as typeof fetch;
for (const [i, c] of ["c1", "c2", "c3"].entries())
  await saveAccount(env, c, "x", { grantId: "", connectedBy: c === "c3" ? "u2" : "u1", profile: { id: String(i + 1), handle: i ? `acme${i}` : "acme" }, tokens: { access: "xat", refresh: "xrt", expiresAt: START + 900 * DAY, scopes: "tweet.read tweet.write users.read offline.access media.write" } } as any);

// ---------- The price ----------

await test("X's price + 10%, to the micro-dollar: a post, one with a link, an answer, a DM, alt text, the reads", () => {
  assert.deepEqual(
    [X_POST_MICROS, X_LINK_POST_MICROS, X_ANSWER_MICROS, X_DM_MICROS, X_ALT_MICROS, X_POST_READ_MICROS, X_DM_READ_MICROS, X_PROFILE_READ_MICROS, X_NAME_READ_MICROS],
    [16_500, 220_000, 11_000, 16_500, 5_500, 5_500, 11_000, 1_100, 11_000]
  );
  assert.deepEqual([16_500, 220_000, 11_000, 236_500, 1_000_000, 0].map(xPrice), ["$0.0165", "$0.22", "$0.011", "$0.2365", "$1.00", "$0.00"]);
});

await test("a link: a URL is one, a bare domain may be, an email address, a file's name, a number and an abbreviation aren't", () => {
  for (const t of ["see https://acme.com", "HTTP://a.b"]) assert.equal(xLinkIn(t), "yes", t);
  for (const t of ["see acme.com", "acme.com/pricing now", "(Acme.io)", "try my-shop.co.uk.", "ACME.COM"]) assert.equal(xLinkIn(t), "maybe", t);
  for (const t of ["Hello", "mail me: jan@acme.com", "edit index.html and app.ts", "v1.2.3 costs 3.50", "e.g. this", "Done.Next", "@acme.com"]) assert.equal(xLinkIn(t), "no", t);
});

await test("what a card costs: with its link, a quote, an answer, images with alt text, a video, a thread and first comment; only what isn't out yet", () => {
  assert.deepEqual(xPartCost("Hello"), { micros: 16_500, link: "no" });
  assert.equal(xPartCost("Hello", { quote: "200" }).micros, 220_000);
  const answer = { replyTo: "300", _parents: { replyTo: { author: "77", account: "1" } } };
  assert.equal(xPartCost("Thanks, see https://acme.com", answer).micros, 11_000, "X's price for an answer to who mentions us, also with a link");
  assert.equal(xPartCost("More", { replyTo: "100", _parents: { replyTo: { author: "1", account: "1" } } }).micros, 16_500, "our own post: an ordinary one");
  assert.equal(xPartCost("Hi", { media: ["a.png", "b.png"], alt: ["A cat", " "] }).micros, 22_000);
  assert.equal(xPartCost("Hi", { media: ["a.mp4"], alt: ["A cat"] }).micros, 16_500);
  const p = { text: "One", link: "https://acme.com", thread: ["Two", { text: "Three https://acme.com" }], firstComment: "Four" };
  assert.deepEqual(xCardCost(p, ["x"]), { micros: 473_000, posts: 4 });
  assert.deepEqual(xCardCost(p, ["x", "x:abc"]), { micros: 946_000, posts: 8 });
  assert.deepEqual(xCardCost({ ...p, _posted: { x: "u" }, _refs: { x: ["1", "2"] } }, ["x"]), { micros: 236_500, posts: 2 });
});

await test("the line before the yes: free with the price to come before the date, the price from it, by when it goes out; none when nothing goes to X", () => {
  assert.equal(xCostLine({ text: "Hi" }, ["x"], START - 1), "free now; from 1 February 2027 $0.0165 from the wallet (X's price + 10%)");
  assert.equal(xCostLine({ text: "Hi" }, ["x"], START), "$0.0165 from the wallet (X's price + 10%)");
  assert.equal(xCostLine({ text: "Hi", scheduledAt: new Date(START + DAY).toISOString() }, ["x"], START - DAY), "$0.0165 from the wallet (X's price + 10%)", "approved before, posted after");
  assert.equal(xCostLine({ text: "Hi", thread: ["https://a.com"] }, ["linkedin", "x"], START), "$0.2365 from the wallet (X's price + 10%; 2 posts on X)");
  assert.equal(xCostLine({ text: "Hi" }, ["linkedin"], START), null);
  assert.equal(xAnswerCostLine(false, START), "$0.011 from the wallet (X's price + 10%)");
  assert.equal(xAnswerCostLine(true, START), "$0.0165 from the wallet (X's price + 10%)");
  assert.deepEqual([START - 1, START].map((t) => xCharged(t)), [false, true]);
});

await test("the price is on the approval page, on the card in the chat and in the answer to the agent, with a wallet that can't pay named", async () => {
  fresh(100_000);
  const id = card({ text: "See https://acme.com" });
  const s = (await postSeenOf(companies.c1.sql, poster("c1").publisher, id)) as any;
  const v = await postApprovalView(env, { id: "c1", name: "Acme" }, s.card, "https://openpolsia.com", s.shown);
  assert.match(postPartHTML(v, "/approvals/x"), /Costs[\s\S]{0,200}\$0\.22 from the wallet \(X(&#39;|')s price \+ 10%\)/);
  const shown = cardView(listCards(companies.c1.sql).find((c) => c.id === id)!, "https://openpolsia.com", ["x"]);
  assert.match(JSON.stringify(shown), /\["Costs","\$0\.22 from the wallet \(X's price \+ 10%\)"\]/);
  const tools: any = mailTools({ sql: companies.c1.sql, db: DB, env, companyId: "c1", companySlug: "acme", companyName: "Acme", mcp: { userId: "u1", role: "owner" } } as any);
  const out = await tools.proposeCard.execute({ kind: "post", title: "Post", body: "", payload: { text: "See https://acme.com", channels: ["x"] } });
  assert.equal(out.costs, "$0.22 from the wallet (X's price + 10%)", JSON.stringify(out).slice(0, 300));
  assert.match(out.costsNote, /The wallet can't pay it now/);
  assert.equal(spent(), 0, "a card costs nothing");
});

// ---------- Before the start date ----------

await test("before the date nothing is charged, also with an empty wallet; posts with a link: 10 a day over a person's companies, a refused one gives its place back, others go on", async () => {
  goto(START - DAY);
  fresh(0);
  assert.deepEqual(await decide(card({ text: "Hello" })), { status: 200, error: "" });
  assert.equal(tweets.length, 1);
  answers = [() => new Response("{}", { status: 403 })];
  await decide(card({ text: "https://acme.com" }));
  assert.equal(cap("x_link_post"), 0, "X refused: the places are back");
  // The account's own day of posts isn't what is tested
  const link = async (c: string) => (main.exec("DELETE FROM daily_cap WHERE kind NOT LIKE '%x_link%'"), decide(card({ text: "https://acme.com" }, c), "approve", c));
  for (let i = 0; i < X_FREE_LINK_POSTS; i++) assert.equal((await link(i % 2 ? "c2" : "c1")).error, "", String(i));
  assert.match((await link("c1")).error, /at most 10 posts with a link or a quote a day \(UTC\) while they are free, until 1 February 2027/);
  assert.equal((await link("c3")).error, "", "someone else's company");
  main.exec("DELETE FROM daily_cap WHERE kind NOT LIKE '%x_link%'");
  assert.equal((await decide(card({ text: "No link" }))).error, "");
  assert.equal(cap("x_link_post"), 11);
  assert.deepEqual([rows(), rows("u2")], [[], []]);
});

await test("before the date: a thread with more links than the day has left doesn't start; the platform's day full", async () => {
  fresh(0);
  const r = await decide(card({ text: "One", thread: Array.from({ length: 10 }, () => "https://acme.com"), firstComment: "https://acme.com" }));
  assert.match(r.error, /at most 10 posts with a link/);
  assert.equal(tweets.length, 0);
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'x_link_post', ?)`).run(iso().slice(0, 10), X_FREE_LINK_POSTS_PLATFORM);
  const id = card({ text: "https://acme.com" });
  await decide(id);
  assert.equal(tweets.length, 0);
  assert.match(row(id).result, /paused for today on our side/);
});

// ---------- From the start date ----------

await test("one row per post X took: a post, a link, a quote, an answer, a thread with images; each the exact amount, once", async () => {
  goto(START);
  fresh();
  const a = card({ text: "Hello" });
  assert.equal((await decide(a)).error, "");
  assert.deepEqual(rows(), [{ company_id: "c1", kind: "x_reads", amount_micros: -16_500, ref: `${postKey("c1", a, "x", 0)}:0`, note: "X posts and reads: a post" }]);
  await decide(card({ text: "See https://acme.com" }));
  assert.equal(spent(), 16_500 + 220_000);
  fresh();
  await decide(card({ text: "Look", quote: "200" }));
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 220_000 + 5_500 + 11_000, "the quote's link, the post read, and who wrote it");
  fresh();
  await decide(card({ text: "Thanks https://acme.com", replyTo: "300" }));
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 11_000 + 5_500, "the same person: their name is on the card before");
  fresh();
  await decide(card({ text: "One", thread: ["Two https://acme.com", "Three"], firstComment: "Four" }));
  assert.equal(tweets.length, 4);
  assert.deepEqual(rows().map((r) => -r.amount_micros), [16_500, 220_000, 16_500, 16_500]);
  assert.equal(new Set(rows().map((r) => r.ref)).size, 4);
});

await test("a name with a dot: the link's price is taken, the difference given back when X made no link of it", async () => {
  fresh();
  await decide(card({ text: "We are acme.com" }));
  assert.equal(spent(), 220_000);
  fresh();
  shorten = false;
  await decide(card({ text: "We are acme.com" }));
  assert.equal(spent(), 16_500);
  assert.deepEqual(rows().map((r) => r.amount_micros), [-220_000, 203_500]);
});

await test("X refuses, answers 500 or not at all: given back, the card says why; approved again it is paid once", async () => {
  for (const bad of [() => new Response("{}", { status: 403 }), () => new Response("{}", { status: 500 }), noAnswer]) {
    fresh();
    answers = [bad];
    const id = card({ text: "https://acme.com" });
    await decide(id);
    assert.equal(tweets.length, 0);
    assert.equal(row(id).status, "pending");
    assert.equal(spent(), 0);
    if (bad === noAnswer) goto(Date.now() + SETTLE_MS);
    assert.equal((await decide(id)).error, "");
    assert.equal(tweets.length, 1);
    assert.equal(spent(), 220_000);
  }
});

// ---------- No answer: looked up on X before anything is sent again ----------

const payloadOf = (id: string) => JSON.parse(row(id).payload);

await test("no answer, and the post is up: reported as posted at once, sent once, paid once", async () => {
  for (const bad of [noAnswer, () => new Response("", { status: 504 }), () => new Response("{}", { status: 201 })]) {
    fresh();
    landed = [{ id: "8001", text: "Another post" }, { id: "8002", text: "See https://t.co/abc" }];
    answers = [bad];
    const id = card({ text: "See https://acme.com" });
    assert.equal((await decide(id)).error, "");
    assert.equal(payloadOf(id)._posted.x, "https://x.com/acme/status/8002");
    assert.equal(payloadOf(id)._tries, undefined);
    assert.deepEqual([tweets.length, looks.length, spent()], [0, 1, 220_000]);
  }
});

await test("no answer, and not up yet: 'Not sure', nothing paid; within the minute nothing is sent; then X is looked at first: up counts as posted, absent is sent once", async () => {
  for (const up of [true, false]) {
    fresh();
    answers = [noAnswer];
    const id = card({ text: "Hello there" });
    const first = await decide(id);
    assert.match(first.error, /^Not sure: X didn't answer: it may have posted anyway/);
    assert.doesNotMatch(first.error, /Not posted/);
    assert.deepEqual([row(id).status, looks.length, spent()], ["pending", 2, 0]);
    const at = payloadOf(id)._tries["x"].at;
    goto(Date.now() + 5000);
    assert.match((await decide(id)).error, /^Not sure/);
    assert.deepEqual([tweets.length, looks.length, spent()], [0, 3, 0], "looked at, not sent");
    assert.deepEqual([payloadOf(id)._tries["x"].at, payloadOf(id)._tries["x"].last], [at, at], "the wait isn't made longer by asking");
    goto(Date.now() + SETTLE_MS);
    if (up) landed = [{ id: "8003", text: "Hello there" }];
    assert.equal((await decide(id)).error, "");
    assert.equal(tweets.length, up ? 0 : 1);
    assert.equal(/8003$/.test(payloadOf(id)._posted.x), up);
    assert.equal(payloadOf(id)._tries, undefined);
    assert.equal(spent(), 16_500);
  }
});

await test("X can't say whether it is up (an error, or more posts than one page): nothing is sent", async () => {
  for (const say of [() => new Response("{}", { status: 503 }), () => new Response("{}", { status: 200 }), () => Response.json({ data: [{ id: "1", text: "other" }], meta: { result_count: 1, next_token: "n" } })]) {
    fresh();
    answers = [noAnswer];
    ownAnswer = say;
    const id = card({ text: "Hello there" });
    await decide(id);
    goto(Date.now() + 10 * SETTLE_MS);
    assert.match((await decide(id)).error, /^Not sure: X doesn't say whether this post is up.*Nothing was sent now/);
    assert.deepEqual([tweets.length, spent()], [0, 0]);
    ownAnswer = null;
    assert.equal((await decide(id)).error, "");
    assert.equal(tweets.length, 1);
  }
});

await test("a refusal after an unsure try keeps the unsure one: the next yes still looks first", async () => {
  fresh();
  answers = [noAnswer, () => new Response("{}", { status: 403 })];
  const id = card({ text: "Hello there" });
  await decide(id);
  goto(Date.now() + SETTLE_MS);
  assert.match((await decide(id)).error, /^Not posted/);
  assert.ok(payloadOf(id)._tries["x"]);
  landed = [{ id: "8004", text: "Hello there" }];
  assert.equal((await decide(id)).error, "");
  assert.deepEqual([tweets.length, /8004$/.test(payloadOf(id)._posted.x)], [0, true]);
});

await test("the text changed after an unsure try: the first text on X counts as this post, no second one", async () => {
  fresh();
  answers = [noAnswer];
  const id = card({ text: "Hello there" });
  await decide(id);
  goto(Date.now() + SETTLE_MS);
  const edited: any = await founderCard(deps("c1"), id, "edit", { edits: { text: "Hello there, all" } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.ok(payloadOf(id)._tries["x"], "an edit keeps the try");
  landed = [{ id: "8005", text: "Hello there" }];
  assert.equal((await decide(id)).error, "");
  assert.deepEqual([tweets.length, /8005$/.test(payloadOf(id)._posted.x)], [0, true]);
});

await test("a thread's second post without an answer: found under the first, the third goes on; the same text elsewhere isn't it", async () => {
  fresh();
  const id = card({ text: "One", thread: ["Two", "Three"] });
  answers = [null as any, noAnswer];
  landed = [{ id: "8006", text: "Two" }];
  assert.match((await decide(id)).error, /Not sure: X: the post went out, reply 1 of 2 didn't.*may have posted anyway/);
  assert.equal(tweets.length, 1);
  landed = [{ id: "8007", text: "Two", referenced_tweets: [{ type: "replied_to", id: "9001" }] }];
  assert.equal((await decide(id)).error, "");
  assert.deepEqual(tweets.map((t) => [t.text, t.reply?.in_reply_to_tweet_id]), [["One", undefined], ["Three", "8007"]]);
  assert.equal(spent(), 3 * 16_500);
});

await test("a restart while X is asked: the try is already on the card", async () => {
  fresh();
  let during: any;
  const id = card({ text: "Hello there" });
  answers = [() => ((during = payloadOf(id)), noAnswer())];
  await decide(id);
  assert.deepEqual(during._tries.x.texts, ["Hello there"]);
});

await test("the same text on X: its own links, the media's, escapes and @names; not another post's", () => {
  for (const [onX, sent, answer] of [
    ["Hello", "Hello"],
    ["See https://t.co/a now", "See https://acme.com/x now"],
    ["See https://t.co/a", "See acme.com"],
    ["Look https://t.co/pic", "Look"],
    ["https://t.co/a", "https://acme.com"],
    ["a &amp; b &lt;3", "a & b <3"],
    ["One\n\ntwo", "One\n\ntwo "],
    ["@bob thanks", "thanks", true]
  ] as [string, string, boolean?][]) assert.equal(sameOnX(onX, sent, answer), true, `${onX} | ${sent}`);
  for (const [onX, sent] of [["Hello", "Hello there"], ["Hello there", "Hello"], ["See https://t.co/a now", "See it all now"], ["@bob thanks", "thanks"], ["https://t.co/a", "Hello"], ["", "Hello"]]) assert.equal(sameOnX(onX, sent), false, `${onX} | ${sent}`);
});

await test("a thread that stops half-way: what is out is paid, the rest not; approving again pays only the rest", async () => {
  fresh();
  const id = card({ text: "One", thread: ["Two", "Three"] });
  answers = [null as any, () => new Response("{}", { status: 403 })];
  await decide(id);
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 16_500);
  answers = [];
  await decide(id);
  assert.equal(tweets.length, 3);
  assert.equal(spent(), 3 * 16_500);
});

await test("cut off between X's answer and our record: approving again uses the charge that is there; a changed post pays its own price; rejecting gives it back", async () => {
  const crash = (id: string, micros: number) => main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at) VALUES ('u1', 'x_reads', ?, 'c1', ?, 'x', ?)`).run(-micros, `${postKey("c1", id, "x", 0)}:0`, iso());
  fresh();
  let id = card({ text: "Hello" });
  crash(id, 16_500);
  await decide(id);
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 16_500);
  fresh();
  id = card({ text: "https://acme.com" });
  crash(id, 16_500);
  await decide(id);
  assert.equal(spent(), 220_000);
  fresh();
  id = card({ text: "Hello" });
  crash(id, 16_500);
  assert.equal((await decide(id, "reject")).error, "");
  assert.equal(spent(), 0);
});

await test("too little money: refused at the approval before anything goes out, the whole thread counted; enough after a top-up", async () => {
  fresh(40_000);
  const id = card({ text: "One", thread: ["Two", "Three"] });
  const r = await decide(id);
  assert.match(r.error, /This costs \$0\.0495 on X \(X's price \+ 10%\) and the company's usage wallet can't pay it: nothing was sent\. The founder adds credit \(walletSettings topUp\) or turns on auto-recharge/);
  assert.equal(tweets.length, 0);
  assert.equal(row(id).status, "pending");
  assert.equal(spent(), 0);
  fund(10_000);
  assert.equal((await decide(id)).error, "");
  assert.equal(spent(), 49_500);
});

await test("a planned post with an empty wallet at its time: not posted, not lost: back with the founder, with the reason, and it posts after a top-up", async () => {
  fresh();
  const at = Date.now() + 2 * 3600_000;
  const id = card({ text: "https://acme.com", scheduledAt: new Date(at).toISOString() });
  assert.equal((await decide(id)).error, "");
  assert.equal(row(id).status, "scheduled");
  assert.equal(spent(), 0, "paid when it goes out");
  main.exec("DELETE FROM wallet_ledger");
  goto(at + 1000);
  const failures = await fire();
  assert.equal(tweets.length, 0);
  assert.equal(failures.length, 1, "the founder gets the email of a planned post that failed");
  assert.equal(row(id).status, "pending");
  assert.match(row(id).result, /costs \$0\.22 on X.*can't pay it/);
  fund(1_000_000);
  const p = JSON.parse(row(id).payload);
  delete p.scheduledAt;
  companies.c1.sql.exec("UPDATE card SET payload = ? WHERE id = ?", JSON.stringify(p), id);
  assert.equal((await decide(id)).error, "");
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 220_000);
});

await test("approved before the date, posted after it: paid", async () => {
  goto(START - 3600_000);
  fresh();
  const id = card({ text: "Hello", scheduledAt: new Date(START + 3600_000).toISOString() });
  assert.equal((await decide(id)).error, "");
  goto(START + 3601_000);
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 16_500);
});

await test("two at once on the last $0.22: one goes out", async () => {
  fresh(220_000);
  const send = async () => (tweets.push(1), { url: "u" });
  const out = await Promise.all(["a", "b"].map((k) => xPaid(env, "c1", { key: `x_post:c1:${k}:x:0`, micros: 220_000, what: "a post" }, send)));
  assert.equal(out.filter((o) => "url" in o).length, 1);
  assert.equal(tweets.length, 1);
  assert.equal(spent(), 220_000);
});

await test("several companies: each row has its company, its owner's wallet pays; another owner's empty wallet stops only theirs", async () => {
  fresh();
  for (const c of ["c1", "c2", "c3"]) await decide(card({ text: "Hello" }, c), "approve", c);
  assert.deepEqual(rows().map((r) => [r.company_id, r.amount_micros]), [["c1", -16_500], ["c2", -16_500]]);
  assert.deepEqual(rows("u2"), []);
  assert.equal(tweets.length, 2);
});

// ---------- Reads ----------

await test("a read is paid once per post and UTC day; before the date nothing", async () => {
  fresh();
  assert.equal(await bookPostReads(env, "c1", "1", ["5", "6", "5"], "a post's numbers"), 11_000);
  assert.equal(await bookPostReads(env, "c1", "1", ["5"], "a mention"), 0);
  goto(Date.now() + DAY);
  assert.equal(await bookPostReads(env, "c1", "1", ["5"], "a post's numbers"), 5_500);
  assert.equal(spent(), 16_500);
  goto(START - 1000);
  assert.equal(await bookPostReads(env, "c1", "1", ["7"], "a post's numbers"), 0);
  goto(START + 9 * 3600_000);
});

const people = (likes: number, reposts: number, postId = "5") =>
  chargeXReads(DB, { ownerId: "u1", companyId: "c1", accountId: "1", postId, day: iso().slice(0, 10), read: { post: 1, likes, reposts } });
const readsCost = (profiles: number) => X_POST_READ_MICROS + profiles * X_PROFILE_READ_MICROS;
const refs = () => JSON.stringify(rows().map((r) => r.ref));

await test("a post's numbers and who liked it, read at the same time: the post is paid once", async () => {
  const numbers = () => bookPostReads(env, "c1", "1", ["5"], "a post's numbers");
  fresh();
  const [n1, p1] = await Promise.all([numbers(), people(3, 2)]);
  assert.equal(spent(), readsCost(5), refs());
  assert.equal(n1 + p1.micros, readsCost(5), "each says what it was charged");
  fresh();
  await Promise.all([people(3, 2), numbers()]);
  assert.equal(spent(), readsCost(5), refs());
});

await test("who liked and reposted a post, read twice at the same time with different totals: each profile is paid once", async () => {
  fresh();
  await Promise.all([people(3, 2), people(4, 1)]);
  assert.equal(spent(), readsCost(6), refs());
  // Five at once, after a row already there
  fresh();
  await people(1, 0);
  await Promise.all([people(3, 2), people(3, 2), people(0, 0), people(5, 0), people(0, 4)]);
  assert.equal(spent(), readsCost(9), refs());
  assert.equal((await people(5, 4)).micros, 0);
  // Another post's reads are its own
  fresh();
  await Promise.all([people(1, 0), people(1, 0, "6")]);
  assert.equal(spent(), 2 * readsCost(1), refs());
});

await test("a post's numbers are read again: hourly on a paid day, else daily for 3 days, weekly for a month, then monthly: 9 reads in its first 60 days", () => {
  let last = 0;
  let paid = 0;
  const posted = START;
  // Someone looks every day
  for (let d = 0; d < 60; d++) {
    const now = posted + d * DAY + 3600_000;
    if (!last || xStatsDue(last, posted, now)) {
      last = now;
      paid++;
    }
  }
  assert.ok(paid >= 7 && paid <= 9, String(paid));
  assert.equal(xStatsDue(START + 3600_000, posted, START + 3600_000 * 1.5), false);
  assert.equal(xStatsDue(START + 3600_000, posted, START + 3600_000 * 2.1), true);
});

await test("a quoted post isn't read when the wallet is empty: the agent hears why", async () => {
  fresh(0);
  const id = card({ quote: "200" });
  assert.match((await decide(id)).error, /can't pay for these X reads/);
  assert.equal(reads.length, 0);
});

await test("the inbox's reads: only from credit that is there, the size it can pay, at most $3 a month; what X didn't return is given back; a new month starts over", async () => {
  fresh(60_000);
  let room = await xInboxRoom(env, "c1", X_POST_READ_MICROS, [20, 10, 5]);
  assert.equal(room.size, 10, "$0.06 pays 10, not 20");
  await room.done(2 * X_POST_READ_MICROS);
  assert.equal(cap("x_inbox:c1"), 11_000);
  fresh(10_000);
  room = await xInboxRoom(env, "c1", X_POST_READ_MICROS, [20, 10, 5]);
  assert.deepEqual([room.size, room.note], [0, X_INBOX_NO_MONEY]);
  fresh();
  let read = 0;
  for (;;) {
    room = await xInboxRoom(env, "c1", X_DM_READ_MICROS, [20, 10, 5, 1]);
    if (!room.size) break;
    await bookDmReads(env, "c1", "1", Array.from({ length: room.size }, (_, i) => String(read + i)));
    read += room.size;
    await room.done(room.size * X_DM_READ_MICROS);
  }
  assert.equal(room.note, X_INBOX_MONTH_FULL);
  assert.equal(read, 272);
  assert.ok(spent() <= X_INBOX_MONTH_MICROS && spent() > X_INBOX_MONTH_MICROS - X_DM_READ_MICROS);
  assert.equal((await xInboxRoom(env, "c2", X_DM_READ_MICROS, [1])).size, 1, "per company");
  goto(Date.parse("2027-03-01T00:00:01Z"));
  assert.equal((await xInboxRoom(env, "c1", X_DM_READ_MICROS, [20])).size, 20);
  goto(START - 1000);
  fresh(0);
  assert.equal((await xInboxRoom(env, "c1", X_DM_READ_MICROS, [20])).size, 20, "free before the date");
  goto(START + 9 * 3600_000);
});

// ---------- The review of 26 December 2026 ----------

/** X's mentions of the account: these ids, newest first, as X pages them; who wrote each */
let waiting: number[] = [];
let writer: (id: number) => string = () => "77";
/** What the company knows of people on X: bob here, so these tests are about the mentions; its own store in those about names */
const BOB: XName = { id: "77", handle: "bob", name: "Bob", at: "2027-02-01T00:00:00.000Z" };
/** Mentions that waited, by id (days) */
let daysOld: Record<number, number> = {};
let namesKnown: (company: string, ids: string[], bought?: { names: XName[]; accountKey: string }) => XName[] = () => [BOB];
env.COMPANY_DO = { idFromName: (id: string) => id, get: (id: string) => ({ socialXNames: async (ids: string[], bought?: any) => namesKnown(id, ids, bought) }) };
const mentionReads: string[] = [];
const plainFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url || input));
  if (!url.pathname.endsWith("/mentions")) return plainFetch(input, init);
  mentionReads.push(url.search);
  const q = url.searchParams;
  const all = waiting.filter((i) => i > Number(q.get("since_id") || 0) && i < Number(q.get("until_id") || Infinity)).sort((a, b) => b - a);
  const from = Number(q.get("pagination_token") || 0);
  const got = all.slice(from, from + Number(q.get("max_results")));
  return Response.json({
    data: got.map((i) => ({ id: String(i), text: "@acme hi", author_id: writer(i), created_at: new Date(Date.now() - (daysOld[i] || 0) * DAY).toISOString() })),
    meta: { result_count: got.length, ...(got.length ? { newest_id: String(got[0]), oldest_id: String(got.at(-1)) } : {}), ...(all.length > from + got.length ? { next_token: String(from + got.length) } : {}) }
  });
}) as typeof fetch;
const inbox = async (cursor: string | null, c = "c1") => {
  const got = (await xInbox.poll!(env, (await founderAccount(DB, c, "x"))!, cursor)) as any;
  return { ids: got.messages.map((m: any) => Number(m.externalId)) as number[], cursor: got.cursor as string | null };
};
const inboxNote = () => String((main.prepare(`SELECT note FROM social_inbox WHERE company_id = 'c1'`).get() as any)?.note ?? "");
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const sorted = (l: number[]) => [...l].sort((a, b) => a - b);

await test("40 mentions waiting and credit for 10: the newest 10 now, the other 30 after a top-up, each once, new ones too", async () => {
  fresh(55_000);
  waiting = range(101, 140);
  const a = await inbox("100");
  assert.deepEqual(a.ids, range(131, 140));
  assert.equal(inboxNote(), X_INBOX_NO_MONEY);
  const none = await inbox(a.cursor);
  assert.deepEqual([none.ids, none.cursor], [[], a.cursor], "no credit: the place stays");
  fund(5_000_000);
  waiting.push(141, 142);
  const seen: number[] = [];
  let at = a.cursor;
  for (let i = 0; i < 3; i++) {
    const p = await inbox(at);
    seen.push(...p.ids);
    at = p.cursor;
  }
  assert.deepEqual(sorted(seen), [...range(101, 130), 141, 142]);
  assert.equal(at, "142", "caught up: the plain place again");
  assert.equal(inboxNote(), "");
  assert.equal(spent(), 42 * X_POST_READ_MICROS);
});

await test("the month's $3 used up in the middle of a burst: the rest comes the next month", async () => {
  fresh();
  waiting = range(101, 140);
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('2027-02-31', 'x_inbox:c1', ?)`).run(X_INBOX_MONTH_MICROS - 20 * X_POST_READ_MICROS);
  const a = await inbox("100");
  assert.deepEqual(a.ids, range(121, 140));
  assert.equal(inboxNote(), X_INBOX_MONTH_FULL);
  goto(Date.parse("2027-03-01T00:00:01Z"));
  assert.deepEqual((await inbox(a.cursor)).ids, range(101, 120));
  goto(START + 9 * 3600_000);
});

await test("more than the newest 60 waiting after a pause: those 60, over as many turns as the credit needs, and the note says the older ones weren't read", async () => {
  fresh(110_000);
  waiting = range(1, 200);
  const a = await inbox("0");
  assert.deepEqual(a.ids, range(181, 200));
  assert.equal(inboxNote(), X_INBOX_NO_MONEY);
  assert.match(X_INBOX_NO_MONEY, /newest 60/);
  assert.match(X_INBOX_MONTH_FULL, /newest 60/);
  fund(5_000_000);
  const b = await inbox(a.cursor);
  assert.deepEqual(b.ids, range(141, 180));
  assert.equal(inboxNote(), X_SKIPPED_NOTE);
  assert.equal(b.cursor, "200");
  assert.deepEqual((await inbox(b.cursor)).ids, []);
});

await test("X doesn't answer in the middle of a burst: the rest comes with the next turn", async () => {
  fresh();
  waiting = range(101, 140);
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (i: any, o: any) => (String(i?.url || i).includes("/mentions") && ++calls === 2 ? new Response("{}", { status: 503 }) : real(i, o))) as typeof fetch;
  const a = await inbox("100");
  globalThis.fetch = real;
  assert.deepEqual(a.ids, range(121, 140));
  assert.deepEqual((await inbox(a.cursor)).ids, range(101, 120));
});

await test("X refuses the place itself (400): the rest of a burst is dropped with the note and newer mentions come; an old plain place moves to a day ago; a 429, a 5xx or no answer keeps it", async () => {
  const real = globalThis.fetch;
  const failing = async (cursor: string, answer: () => Response) => {
    globalThis.fetch = (async (i: any, o: any) => (String(i?.url || i).includes("/mentions") ? answer() : real(i, o))) as typeof fetch;
    try {
      return await inbox(cursor);
    } finally {
      globalThis.fetch = real;
    }
  };
  const status = (s: number) => () => new Response("{}", { status: s });
  fresh(55_000);
  waiting = range(101, 140);
  const a = await inbox("100");
  fund(5_000_000);
  waiting.push(141);
  for (const keeps of [status(429), status(500), status(503), () => { throw new TypeError("network"); }]) {
    const r = await failing(a.cursor!, keeps).catch(() => a);
    assert.equal(r.cursor, a.cursor);
    assert.notEqual(inboxNote(), X_SKIPPED_NOTE);
  }
  const b = await failing(a.cursor!, status(400));
  assert.deepEqual([b.ids, b.cursor], [[], "140"]);
  assert.equal(inboxNote(), X_SKIPPED_NOTE);
  assert.deepEqual((await inbox(b.cursor)).ids, [141]);
  const old = await failing("100", status(400));
  assert.equal(old.cursor, xIdAt(Date.now() - DAY));
  assert.equal(inboxNote(), X_SKIPPED_NOTE);
  const recent = xIdAt(Date.now() - 3600_000);
  assert.equal((await failing(recent, status(400))).cursor, recent, "not back over what was read");
  assert.equal(spent(), 11 * X_POST_READ_MICROS, "a refused read costs nothing");
});

await test("the difference of a post without a link given back, then a restart before the card knew: rejected or refused, never more back than was taken", async () => {
  for (const how of ["reject", "refused"]) {
    fresh();
    const id = card({ text: "We are acme.com" });
    const led = (micros: number, ref: string) => main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at) VALUES ('u1', 'x_reads', ?, 'c1', ?, 'x', ?)`).run(micros, ref, iso());
    led(-220_000, `${postKey("c1", id, "x", 0)}:0`);
    led(203_500, `${postKey("c1", id, "x", 0)}:0:less`);
    if (how === "refused") answers = [() => new Response("{}", { status: 403 })];
    await decide(id, how === "reject" ? "reject" : "approve");
    assert.equal(spent(), 0, how);
    assert.equal(rows().length, 3, how);
  }
});

await test("a name with a dot next to an image, X's answer not telling whether it is a link: the ordinary price", async () => {
  fresh();
  await xPaid(env, "c1", { key: "x_post:c1:img:x:0", micros: 220_000, link: "maybe", what: "a post" }, async () => ({ url: "u" }));
  assert.equal(spent(), 16_500);
  await xPaid(env, "c1", { key: "x_post:c1:img2:x:0", micros: 220_000, link: "maybe", what: "a post" }, async () => ({ url: "u", linked: true }));
  assert.equal(spent(), 236_500);
});

await test("the same post sent twice at once: X is asked once", async () => {
  fresh();
  let n = 0;
  const send = async () => (n++, { url: "u" });
  const o = { key: "x_post:c1:same:x:0", micros: 16_500, what: "a post" };
  const out = await Promise.all([xPaid(env, "c1", o, send), xPaid(env, "c1", o, send)]);
  assert.equal(n, 1, JSON.stringify(out));
  assert.equal(spent(), 16_500);
});

await test("reads never charge the card, also with auto-recharge on; a post does", async () => {
  fresh(0);
  main.exec(`INSERT INTO wallet (user_id, auto_on, payment_method_id, created_at, updated_at) VALUES ('u1', 1, 'pm_1', '${iso()}', '${iso()}')`);
  const tried = () => (main.prepare(`SELECT recharge_inflight_at FROM wallet WHERE user_id = 'u1'`).get() as any).recharge_inflight_at;
  assert.match((await decide(card({ quote: "200" }))).error, /can't pay for these X reads/);
  assert.match(String(await xReadRefusal(env, "c1", 5)), /Reads on X never charge the card/);
  assert.equal(tried(), null, "no recharge started");
  await decide(card({ text: "Hello" }));
  assert.notEqual(tried(), null, "a post may recharge");
  main.exec("DELETE FROM wallet");
});

await test("before the date, 10 posts with a link out today: one planned for another day is approved, one for today isn't, and its own day counts", async () => {
  goto(START - 5 * DAY);
  fresh(0);
  const own = await freeKey(DB, "x_link_post", "c1");
  const full = (day: string) => main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(day, own, X_FREE_LINK_POSTS);
  full(iso().slice(0, 10));
  const at = Date.now() + 2 * DAY;
  const id = card({ text: "https://acme.com", scheduledAt: new Date(at).toISOString() });
  assert.equal((await decide(id)).error, "");
  assert.equal(row(id).status, "scheduled");
  assert.match((await decide(card({ text: "https://acme.com", scheduledAt: new Date(Date.now() + 3600_000).toISOString() }))).error, /at most 10 posts with a link/);
  full(new Date(at).toISOString().slice(0, 10));
  goto(at + 1000);
  await fire();
  assert.equal(tweets.length, 0);
  assert.match(row(id).result, /at most 10 posts with a link/);
  // For after the date the free posts don't count at all
  const later = card({ text: "https://acme.com", scheduledAt: new Date(START + DAY).toISOString() });
  assert.equal((await decide(later)).error, "");
  goto(START + 9 * 3600_000);
});

await test("a posting rule says what a post on X costs, on its card, its confirm page and the rule that is on; not one without X", () => {
  for (const r of [{ networks: [], maxPerDay: null }, { networks: ["x"], maxPerDay: 3 }]) {
    assert.match(ruleText(r), /Each post on X costs \$0\.0165 from the company's wallet, with a link or a quote \$0\.22 \(X's price \+ 10%\), without asking again/);
    assert.match(postRuleApprovalPageHTML({ companyName: "Acme", allows: ruleText(r) }, "/x"), /\$0\.0165[\s\S]*\$0\.22/);
  }
  assert.doesNotMatch(ruleText({ networks: ["linkedin"], maxPerDay: null }), /\$/);
  goto(START - DAY);
  assert.match(ruleText({ networks: ["x"], maxPerDay: null }), /From 1 February 2027 each post on X costs \$0\.0165/);
  goto(START + 9 * 3600_000);
});

await test("connecting X shows the price and the date first: the page that asks whose account it is; other networks don't", () => {
  goto(START - DAY);
  for (const companyName of [null, "Acme"]) assert.match(whoseHTML({ label: "X", companyName }), /From 1 February 2027 each post on X costs \$0\.0165[\s\S]*\$0\.22/);
  assert.doesNotMatch(whoseHTML({ label: "Bluesky", companyName: null }), /\$0/);
  goto(START + 9 * 3600_000);
});

await test("one X account in two companies: X bills a read once a day, so it is paid once, by the first; the other's month isn't used either", async () => {
  fresh();
  await saveAccount(env, "c2", "x", { grantId: "", connectedBy: "u1", profile: { id: "1", handle: "acme" }, tokens: { access: "xat", refresh: "xrt", expiresAt: START + 900 * DAY, scopes: "tweet.read tweet.write users.read offline.access media.write" } } as any);
  waiting = range(101, 103);
  assert.equal((await inbox("100", "c1")).ids.length, 3);
  assert.equal((await inbox("100", "c2")).ids.length, 3);
  assert.equal(await bookPostReads(env, "c2", "1", ["101"], "a post's numbers"), 0);
  await bookDmReads(env, "c1", "1", ["7"]);
  await bookDmReads(env, "c2", "1", ["7"]);
  assert.equal(spent(), 3 * X_POST_READ_MICROS + X_DM_READ_MICROS);
  assert.deepEqual([cap("x_inbox:c1"), cap("x_inbox:c2")], [3 * X_POST_READ_MICROS, 0]);
});

await test("it starts without an email, Jan's decision while only his own X accounts are connected: said in all three places, with when to look again", () => {
  for (const f of ["research/notice-mailer.md", "src/capabilities/social/x-price.ts", "src/platform/terms-versions.ts"]) {
    const t = readFileSync(join(ROOT, f), "utf8").replace(/\n\s*(?:\/\/|\*) ?/g, " ").replace(/\s+/g, " ");
    assert.match(t, /28 Dec(?:ember)? 2026/, f);
    assert.match(t, /only (?:his|Jan's) own X accounts are connected/, f);
    assert.match(t, /[Ll]ook again/, f);
    assert.doesNotMatch(t, /by 1 January 2027/, f);
  }
});

await test("X bills what an expansion adds: none is asked; a new one is a cost to decide on", () => {
  /** Every "expansions" in code (whole comment lines apart), with what it asks: a property, a set() or part of a URL */
  const asks = (code: string) => [...code.replace(/^\s*(\/\/|\/?\*).*$/gm, "").matchAll(/\bexpansions\b(?:\]?["'`]?\s*(?:[:=,]|%3D)\s*["'`]?([\w.,]+))?/gi)].map((m) => m[1] ?? "?");
  assert.deepEqual(
    ['q.set("expansions", "a.b,c")', "`${u}?x=1&expansions=author_id&y=2`", '{ "expansions": "p" }', "{ expansions: list }", "{ expansions }", "  // expansions: x"].map(asks),
    [["a.b,c"], ["author_id"], ["p"], ["list"], ["?"], []]
  );
  const src = join(ROOT, "src");
  const asked = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(ts|js|mjs)$/.test(f)).sort().flatMap((f) => asks(readFileSync(join(src, f), "utf8")).map((a) => `${f}: ${a}`));
  assert.deepEqual(asked, []);
});

// ---------- Who wrote it (Jan, 30 December 2026: the founder pays X's names) ----------

/** The inbox with the company's own store: what it polled is kept, as inbox.ts pollOne does */
const stored = async (cursor: string | null, c = "c1") => {
  const got = (await xInbox.poll!(env, (await founderAccount(DB, c, "x"))!, cursor)) as any;
  storeInboxMessages(companies[c].sql, got.messages);
  return { cursor: got.cursor as string | null, who: Object.fromEntries(got.messages.map((m: any) => [m.externalId, m.authorHandle ?? null])), messages: got.messages as any[] };
};
const forget = () => {
  for (const c of ["c1", "c2"]) {
    storeInboxMessages(companies[c].sql, []);
    companies[c].sql.exec("DELETE FROM social_message");
    companies[c].sql.exec("DELETE FROM card");
    xNames(companies[c].sql, ["1"]);
    companies[c].sql.exec("DELETE FROM social_x_name");
  }
};
const nameRows = () => rows().filter((r) => String(r.ref).startsWith("x_name:"));
/** With the companies' real stores, on the first charged day; all back as it was after */
const named = (name: string, fn: () => Promise<unknown>) =>
  test(name, async () => {
    const was = namesKnown;
    namesKnown = (c, ids, bought) => xNames(companies[c].sql, ids, bought);
    forget();
    fresh();
    try {
      await fn();
    } finally {
      [namesKnown, writer, daysOld] = [was, () => "77", {}];
      forget();
      goto(START + 9 * 3600_000);
    }
  });

await named("names in the inbox: X's $0.010 + 10% once per new person, asked in one request; the next message of the same person asks and pays nothing, on another day too, until 29 days on", async () => {
  waiting = [101, 102, 103];
  writer = (id) => (id === 103 ? "78" : "77");
  const a = await stored("100");
  assert.deepEqual(a.who, { 101: "bob", 102: "bob", 103: "user78" });
  assert.equal(a.messages[0].authorName, "Person 77");
  assert.equal(a.messages[0].url, "https://x.com/bob/status/101");
  assert.deepEqual(nameReads, [["78", "77"]]);
  assert.equal(spent(), 3 * X_POST_READ_MICROS + 2 * 11_000);
  assert.deepEqual(nameRows()[0], { company_id: "c1", kind: "x_reads", amount_micros: -11_000, ref: "x_name:1:78:2027-02-01", note: "X posts and reads: the name of who wrote a message or post, 2027-02-01" });
  assert.equal(cap("x_inbox:c1"), spent(), "within the inbox's $3 a month");
  // The same day, and every few days: known, also when only a newer message has it
  waiting.push(104);
  let at = (await stored(a.cursor)).cursor;
  for (const [day, id] of [[10, 105], [20, 106]]) {
    goto(START + 9 * 3600_000 + day * DAY);
    waiting.push(id);
    const p = await stored(at);
    assert.deepEqual(p.who, { [id]: "bob" });
    at = p.cursor;
  }
  assert.equal(nameReads.length, 1);
  assert.equal(nameRows().length, 2);
  // We keep a name at most 30 days from when X gave it: read again, once
  goto(START + 9 * 3600_000 + 30 * DAY);
  waiting.push(107);
  at = (await stored(at)).cursor;
  waiting.push(108);
  assert.deepEqual((await stored(at)).who, { 108: "bob" });
  assert.equal(nameReads.length, 2);
  assert.equal(nameRows().length, 3);
});

await named("a wallet that can pay the mentions but not the names: every mention comes, without a name, the note says why, nothing below zero; credit for some: the newest", async () => {
  fresh(5 * X_POST_READ_MICROS);
  waiting = range(101, 105);
  const a = await stored("100");
  assert.deepEqual(a.who, { 101: null, 102: null, 103: null, 104: null, 105: null });
  assert.equal(a.messages[0].body, "@acme hi");
  assert.equal(a.messages[0].url, "https://x.com/i/status/101");
  assert.equal(a.cursor, "105", "read, not waiting for credit");
  assert.equal(nameReads.length, 0, "X isn't asked");
  assert.equal(spent(), 5 * X_POST_READ_MICROS);
  assert.equal(inboxNote(), X_INBOX_NO_NAMES);
  assert.ok(X_INBOX_NO_NAMES.length <= 300);
  // Credit for one name of two
  forget();
  fresh(2 * X_POST_READ_MICROS + 16_500);
  writer = (id) => String(id);
  waiting = [201, 202];
  const b = await stored("200");
  assert.deepEqual(nameReads, [["202"]]);
  assert.deepEqual(b.who, { 201: null, 202: "user202" });
  // After a top-up the next message has its name, and the note is gone
  fund(1_000_000);
  waiting.push(203);
  assert.deepEqual((await stored(b.cursor)).who, { 203: "user203" });
  assert.equal(inboxNote(), "");
});

await named("no name for the wallet that is empty: reading stops as before, X isn't asked for anything; the month's $3 used up: the mentions read still come, without the name", async () => {
  fresh(0);
  waiting = [101];
  assert.deepEqual((await stored("100")).who, {});
  assert.equal(nameReads.length, 0);
  assert.equal(inboxNote(), X_INBOX_NO_MONEY);
  fresh();
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('2027-02-31', 'x_inbox:c1', ?)`).run(X_INBOX_MONTH_MICROS - 20 * X_POST_READ_MICROS);
  waiting = range(101, 120);
  const a = await stored("100");
  assert.equal(a.messages.length, 20);
  // 20 posts fill the month
  assert.equal(nameReads.length, 0);
  assert.ok(Object.values(a.who).every((h) => h === null));
  assert.equal(cap("x_inbox:c1"), X_INBOX_MONTH_MICROS);
});

await named("messages too old to keep (after a long stop): not stored, so no name is bought for them; those we keep get theirs", async () => {
  waiting = range(101, 106);
  writer = (id) => String(id);
  daysOld = { 101: 30, 102: 30, 103: 29.1, 104: 30, 105: 30, 106: 28 };
  const a = await stored("100");
  assert.equal(a.cursor, "106");
  assert.deepEqual(nameReads, [["106"]]);
  assert.deepEqual(nameRows().map((r) => r.ref), ["x_name:1:106:2027-02-01"]);
  assert.equal(([...companies.c1.sql.exec("SELECT COUNT(*) AS n FROM social_message")][0] as any).n, 1);
});

await named("a name bought is known for 29 days, also when its message goes sooner (it was old, or the inbox was full): not paid again on day 2 or 28; on day 29 it is", async () => {
  waiting = [101];
  daysOld = { 101: 28 };
  let at = (await stored("100")).cursor;
  const paid: [number, number, number][] = [[2, 102, 1], [28.9, 103, 1], [29.1, 104, 2]];
  for (const [day, id, times] of paid) {
    goto(START + 9 * 3600_000 + day * DAY);
    pruneInboxMessages(companies.c1.sql);
    companies.c1.sql.exec("DELETE FROM social_message");
    waiting.push(id);
    const p = await stored(at);
    assert.deepEqual(p.who, { [id]: "bob" }, `day ${day}`);
    assert.deepEqual([nameReads.length, nameRows().length], [times, times], `day ${day}`);
    at = p.cursor;
  }
});

await named("our database fails while it is asked what the names may cost, or the company's store while they are kept: the poll goes on, the mentions paid for come", async () => {
  const DB0 = env.DB;
  let broken = false;
  env.DB = new Proxy(DB0, { get: (t: any, k) => (k === "prepare" ? (q: string) => {
    if (broken && /SELECT user_id FROM "company"/.test(q)) throw new Error("D1_ERROR");
    return t.prepare(q);
  } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const real = namesKnown;
  try {
    // Asking what can be paid
    namesKnown = (c, ids, bought) => {
      broken = true;
      return real(c, ids, bought);
    };
    waiting = [101];
    const a = await stored("100");
    assert.deepEqual([a.who, a.cursor, nameReads.length, spent()], [{ 101: null }, "101", 0, X_POST_READ_MICROS]);
    // Keeping them
    broken = false;
    forget();
    fresh();
    namesKnown = (c, ids, bought) => {
      if (bought) throw new Error("reset");
      return real(c, ids);
    };
    waiting = [201];
    assert.deepEqual((await stored("200")).who, { 201: "bob" });
  } finally {
    env.DB = DB0;
  }
});

await named("a mention stored without a name and read again with it: name, handle and link are filled in, and it is no edit and no news", async () => {
  usersAnswer = () => new Response("{}", { status: 503 });
  waiting = [101];
  assert.deepEqual((await stored("100")).who, { 101: null });
  usersAnswer = null;
  const again = (await xInbox.poll!(env, (await founderAccount(DB, "c1", "x"))!, "100")) as any;
  assert.deepEqual(storeInboxMessages(companies.c1.sql, again.messages), []);
  const m = [...companies.c1.sql.exec("SELECT author_name, author_handle, url, edited_at FROM social_message")][0] as any;
  assert.deepEqual({ ...m }, { author_name: "Person 77", author_handle: "bob", url: "https://x.com/bob/status/101", edited_at: null });
  // Other words are an edit, as before
  assert.deepEqual(storeInboxMessages(companies.c1.sql, [{ ...again.messages[0], body: "@acme hello" }]).map((x) => x.edited), [true]);
});

await named("X fails, refuses or doesn't answer the names, or doesn't show someone: the messages come, those names aren't paid nor held from the month", async () => {
  const fails: (() => Response)[] = [429, 500, 503, 403].map((s) => () => new Response("{}", { status: s }));
  fails.push(() => { throw new TypeError("network"); }, () => Response.json({ errors: [{ title: "Forbidden" }] }));
  for (const [i, bad] of fails.entries()) {
    fresh();
    usersAnswer = bad;
    waiting = [101 + i];
    const a = await stored(String(100 + i));
    assert.deepEqual(a.who, { [101 + i]: null });
    assert.equal(nameReads.length, 1);
    assert.equal(nameRows().length, 0);
    assert.equal(cap("x_inbox:c1"), X_POST_READ_MICROS);
    assert.equal(inboxNote(), "", "not for the money");
  }
  fresh();
  waiting = [201, 202];
  writer = (id) => (id === 201 ? "99" : "78");
  assert.deepEqual((await stored("200")).who, { 201: null, 202: "user78" });
  assert.deepEqual(nameRows().map((r) => r.ref), ["x_name:1:78:2027-02-01"], "only who X named");
});

await named("the same name asked twice at once, by two companies with the account, or again after the inbox didn't keep it: paid once a day, as X counts", async () => {
  await saveAccount(env, "c2", "x", { grantId: "", connectedBy: "u1", profile: { id: "1", handle: "acme" }, tokens: { access: "xat", refresh: "xrt", expiresAt: START + 900 * DAY, scopes: "tweet.read tweet.write users.read offline.access media.write" } } as any);
  waiting = [101];
  await Promise.all([inbox("100"), inbox("100"), inbox("100", "c2")]);
  await inbox("100");
  assert.equal(nameRows().length, 1);
  assert.equal(spent(), X_POST_READ_MICROS + 11_000);
  assert.equal(cap("x_inbox:c1") + cap("x_inbox:c2"), spent());
});

await named("the company's store doesn't answer: nobody is asked, so nobody known is paid for twice; the messages come", async () => {
  let tries = 0;
  namesKnown = () => {
    tries++;
    throw new Error("reset");
  };
  waiting = [101];
  assert.deepEqual((await inbox("100")).ids, [101]);
  assert.deepEqual([tries, nameReads.length, spent()], [2, 0, X_POST_READ_MICROS]);
});

await named("the post a card quotes or answers: a new person's name is paid once, for later cards and the inbox too; the account's own costs none; no credit for it: the card without the name; a refused answer never pays it", async () => {
  const parent = (id: string, key = "quote") => JSON.parse(row(id).payload)._parents[key];
  const a = card({ quote: "200" });
  await decide(a);
  assert.deepEqual([parent(a).by, parent(a).url], ["@bob", "https://x.com/bob/status/200"]);
  assert.equal(nameRows().length, 1);
  goto(START + 3 * DAY);
  const b = card({ quote: "201" });
  await decide(b);
  assert.equal(parent(b).by, "@bob");
  waiting = [101];
  assert.deepEqual((await stored("100")).who, { 101: "bob" });
  assert.equal(nameReads.length, 1);
  assert.equal(nameRows().length, 1);
  // Our own post: the handle we have
  forget();
  fresh();
  postAuthor = "1";
  const own = card({ quote: "400" });
  await decide(own);
  postAuthor = "77";
  assert.deepEqual([parent(own).by, nameReads.length], ["@acme", 0]);
  // Credit for the post read, not for the name (the post itself is refused after: no credit)
  fresh(X_POST_READ_MICROS);
  const poor = await socialPublisher(env, async () => "c1").parents!({ quote: "200", channels: ["x"] }, () => null, companies.c1.sql) as any;
  assert.deepEqual([poor.parents.quote.by, poor.parents.quote.url, poor.parents.quote.text], ["", "https://x.com/i/status/200", "their post"]);
  assert.deepEqual([nameReads.length, spent()], [0, X_POST_READ_MICROS]);
  fresh();
  const no = await socialPublisher(env, async () => "c1").parents!({ replyTo: "200", channels: ["x"] }, () => null, companies.c1.sql) as any;
  assert.match(no.error, /This post is someone else's/);
  assert.deepEqual([nameReads.length, spent()], [0, X_POST_READ_MICROS]);
});

await named("before the date names are free, also with an empty wallet", async () => {
  goto(START - DAY);
  fresh(0);
  waiting = [101];
  assert.deepEqual((await stored("100")).who, { 101: "bob" });
  assert.deepEqual(rows(), []);
});

// ---------- The texts ----------

await test("every page, skill and notice with X's prices says the code's prices and date", () => {
  const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
  const notice = read("research/notice-mailer.md").split("## The notice: x-2027-02")[1];
  const files: [string, string, number[]][] = [
    ["public/docs.html", read("public/docs.html"), [X_POST_MICROS, X_LINK_POST_MICROS, X_ANSWER_MICROS, X_POST_READ_MICROS, X_PROFILE_READ_MICROS, X_DM_READ_MICROS, X_NAME_READ_MICROS]],
    ["public/pricing.html", read("public/pricing.html"), [X_POST_MICROS, X_LINK_POST_MICROS, X_POST_READ_MICROS, X_NAME_READ_MICROS]],
    ["skills/grow/social.md", read("skills/grow/social.md"), [X_POST_MICROS, X_LINK_POST_MICROS, X_ANSWER_MICROS, X_POST_READ_MICROS, X_NAME_READ_MICROS]],
    ["/mcp/latest's skill", read("src/mcp/unreleased.ts"), [X_POST_MICROS, X_LINK_POST_MICROS, X_ANSWER_MICROS, X_POST_READ_MICROS, X_NAME_READ_MICROS]],
    ["the notice", notice, [X_POST_MICROS, X_LINK_POST_MICROS, X_ANSWER_MICROS, X_POST_READ_MICROS, X_DM_READ_MICROS, X_NAME_READ_MICROS]]
  ];
  for (const [f, t, prices] of files) {
    assert.ok(t.includes(X_FROM_LABEL), `${f}: ${X_FROM_LABEL}`);
    for (const p of prices) assert.ok(t.includes(xPrice(p)), `${f}: ${xPrice(p)}`);
  }
  // The name's price at its own words ($0.011 is also an answer's), and how long one is paid for (PRUNE_AFTER_DAYS)
  const name = xPrice(X_NAME_READ_MICROS).replace(/[$.]/g, "\\$&");
  for (const [f, t] of files) {
    assert.match(t, new RegExp(`(?:name of who wrote (?:it|a mention)[^$]*${name}|${name} for the name of who wrote it)(?!\\d)`), f);
    if (f !== "public/pricing.html") assert.match(t, new RegExp(`name of who wrote[^\\n]*\\b${PRUNE_AFTER_DAYS} days`), f);
    assert.doesNotMatch(t, /once per new person/, f);
  }
  for (const [f, t] of [["docs", read("public/docs.html")], ["notice", notice], ["terms", read("public/terms-2027-02-01-e.html").replaceAll("US$", "$")]]) assert.match(t, new RegExp(`at most \\$${X_INBOX_MONTH_MICROS / 1e6} a\\s+month`), f);
  assert.ok(read("public/docs.html").includes(`at most ${X_FREE_LINK_POSTS} posts with a link a day`));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
