// Checks for what happens to posts around and after the approval
// (src/capabilities/social/social-posts.ts, post-schedule.ts, the post
// cards in src/platform/cards.ts, the approvals view, the company DO's
// alarm): node scripts/check.mjs social (also part of mcp). D1 on Node's
// SQLite, the company tools on a fake company (app-fakes.ts), the real
// CompanyDO for its alarm; every network mocked at fetch.
// - Time: an IANA zone checked, "Tue 9:00 (Europe/Amsterdam)", the date
//   when a week or more away, UTC said when the zone isn't known; a
//   scheduled time ahead, within 90 days, with its offset.
// - Scheduling: proposeCard's scheduledAt and timeZone (the company's zone
//   remembered), the approvals card ("Schedule", the time, in the host's
//   zone when the server's is UTC), approving schedules it and posts
//   nothing, a time that passed is refused; reschedulePost moves it or
//   unschedules it, deletePost cancels it; the alarm posts it exactly once
//   (twice at once, and again), with the same checks as an approval
//   (TikTok's creator info asked again), a failure back to the founder
//   with an email; the DO's alarm comes for the next scheduled post.
// - Threads and first comments: X and Bluesky as a reply chain in order
//   (Bluesky's root and parent), LinkedIn's thread in the post and the
//   first comment as a comment; a reply that fails keeps what went out,
//   and approving again goes on from there.
// - listPosts: posted, scheduled, failed, deleted; paged; the numbers per
//   network (X's public metrics, Bluesky's counts, Instagram's likes and
//   comments, a Page's reactions; none for LinkedIn, TikTok and Threads
//   without insights), cached an hour, the day's reads limited; the line
//   per network with clicks and sign-ups from ?ref= (analytics' src and
//   fsrc), also in the overview.
// - Mastodon (a reply chain, its public counts, delete) and a LinkedIn page
//   (the comment as the organization).
// - deletePost: X and Bluesky (the replies first), LinkedIn, a Facebook
//   Page; Threads without threads_delete, Instagram and TikTok say so.
import { X_CHARGED } from "../src/capabilities/social/x-price";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, type McpCaller } from "../src/mcp/mcp-tools";
import { founderCard, type FounderCardDeps } from "../src/platform/founder-cards";
import { appDataInDo, runAppTool, readAppResource, APPROVALS_URI } from "../src/mcp/mcp-apps";
import { nextScheduledPostAt, postDueScheduled, postParts } from "../src/platform/cards";
import { replyModeOf, saveAccount as storeAccount, socialPublisher, tiktokTiming } from "../src/capabilities/social/social";
import { META_SCOPES } from "../src/capabilities/social/social-meta";
import { parseScheduledAt, scheduleLabel, shortTime, validTimeZone } from "../src/capabilities/social/post-schedule";
import { STATS_FETCHES_PER_DAY, compactNumber, networkSummary } from "../src/capabilities/social/social-posts";
import { ensureAnalytics, hitFrom, applyHits } from "../src/capabilities/analytics/analytics";
import { CompanyDO } from "../src/platform/company-do";
import approvalsHTML from "../src/mcp/mcp-apps/approvals.html";
import approvals11HTML from "../src/mcp/mcp-apps/approvals-11.html";
import { viewInNode } from "./mcp-app-view";

// What X costs is x-costs-test's; here it stays free, whatever today is
X_CHARGED.from = "2999-01-01T00:00:00Z";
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
    console.log(
      "FAIL " +
        name +
        "\n  " +
        String((e as Error)?.stack || e)
          .split("\n")
          .slice(0, 8)
          .join("\n  ")
    );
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
    all: async () => ({
      results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })),
      success: true,
      meta: {}
    }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return {
        success: true,
        results: [],
        meta: {
          changes: Number(r.changes),
          last_row_id: Number(r.lastInsertRowid)
        }
      };
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (l: any[]) => Promise.all(l.map((s) => s.run())),
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(
  `CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);`
);
main.exec(`CREATE TABLE eval_company (id TEXT PRIMARY KEY)`);
for (const m of ["0013_daily_caps", "0038_mcp", "0042_mcp_sessions", "0050_mcp_grant_ref", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0055_wallet"])
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'u1', 'founder@example.com', 1, ?, ?)`).run(now, now);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?)`).run(now);
// The founder's posting rule (post-rule.ts): the agent's decideCard approve posts here, as the founder's own
// approval would (TikTok and a colleague's own account aside: their confirm link, founderApproves)
main.exec(readFileSync(join(ROOT, "migrations/0160_post_rule.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0045_stripe_approval_link.sql"), "utf8"));
main.prepare(`INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES ('c1', '[]', 'u1', ?)`).run(now);
/** An account stored without its sign-in page: the founder's own were connected by u1 (post-rule.ts ruleChannels) */
const saveAccount: typeof storeAccount = (e, c, n, a) => storeAccount(e, c, n, { ...(a.owner ? {} : { connectedBy: "u1" }), ...a });
main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl1', 'Claude', ?)`).run(now);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
/** R2 for media fingerprints: head with an etag (a test replaces a file by changing it) */
const r2: Map<string, { size: number; contentType: string; etag: string }> = new Map();
const FILES = {
  head: async (key: string) => {
    const o = r2.get(key);
    return o ? { key, size: o.size, uploaded: new Date(0), httpEtag: `"${o.etag}"`, httpMetadata: { contentType: o.contentType } } : null;
  },
  get: async () => null
};
const env: any = {
  DB,
  FILES,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  LINKEDIN_CLIENT_ID: "li-client",
  LINKEDIN_CLIENT_SECRET: "li-secret",
  X_CLIENT_ID: "x-client",
  X_CLIENT_SECRET: "x-secret",
  TIKTOK_CLIENT_KEY: "tt-client",
  TIKTOK_CLIENT_SECRET: "tt-secret",
  THREADS_APP_ID: "th-app",
  THREADS_APP_SECRET: "th-secret",
  INSTAGRAM_LOGIN_CONFIG_ID: "ig-cfg",
  META_APP_ID: "fb-app",
  META_APP_SECRET: "fb-secret",
  RESEND_API_KEY: "re_test"
};
const notes: string[] = [];
env.COMPANY_DO = {
  idFromName: (n: string) => n,
  get: () => ({
    mcpAccountNote: async (what: string) => void notes.push(what)
  })
};

// ---------- The company ----------

const co = fakeCompany({ companyId: "c1" });
co.sql.exec(
  "CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, source TEXT, run_id TEXT)"
);
co.sql.exec(
  "CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT)"
);
ensureAnalytics(co.sql as any);
const site = { slug: "acme", sitesDomain: "openpolsia.app" };
const caller: McpCaller = {
  userId: "u1",
  grantId: "g1",
  client: "Claude",
  origin: ORIGIN
};
let dataChanges: string[] = [];
const deps = () => ({
  sql: co.sql,
  db: DB,
  env,
  apps: co.apps,
  companyId: "c1",
  companySlug: "acme",
  companyName: "Acme",
  paid: true,
  mailDryRun: true,
  onDataChange: (t: string) => void dataChanges.push(t)
});
async function tool(name: string, args: Record<string, unknown> = {}) {
  const r: any = await mcpRunTool(mcpContext(deps() as any, caller), name, args);
  const text = r.content[0].text as string;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { isError: r.isError as boolean, text, json };
}
const publisher = () => socialPublisher(env, async () => "c1");
const founderDeps = (): FounderCardDeps => ({
  sender: {
    sql: co.sql,
    resendApiKey: "",
    companySlug: "acme",
    companyName: "Acme",
    mailDryRun: true,
    db: DB,
    companyId: "c1"
  } as any,
  site: async () => site,
  actions: () => ({}),
  publisher: publisher()
});
const company = { id: "c1", slug: "acme", name: "Acme", active: 1, role: "owner" as const };
const stub: any = {
  mcpAppData: async (_c: unknown, what: "cards" | "overview") => appDataInDo({ sql: co.sql, apps: co.apps, slug: "acme", site }, what),
  mcpFounderCard: (_c: unknown, id: string, op: "decide" | "edit", input: any) => founderCard(founderDeps(), id, op, input),
  mcpAccountNote: async (what: string) => void notes.push(what)
};
const pending: Promise<unknown>[] = [];
async function app(name: string, a: Record<string, unknown> = {}) {
  const r: any = await runAppTool(
    {
      env,
      waitUntil: (p) => pending.push(p),
      userId: "u1",
      grantId: "g1",
      origin: ORIGIN,
      company,
      stub
    },
    name,
    a
  );
  await Promise.all(pending.splice(0));
  return {
    isError: r.isError as boolean,
    text: r.content[0].text as string,
    data: r.structuredContent as any,
    raw: r
  };
}

/** The founder's own yes to a post the posting rule never covers (TikTok, a
 *  colleague's own account): the agent's decideCard saves its changes and
 *  only gets the post's confirm link; the founder's click there runs the
 *  founder's path (company-do.ts mcpLinkCardDecision: founderCard). */
async function founderApproves(a: Record<string, unknown>) {
  const asked = await app("decideCard", { ...a, decision: "approve" });
  if (asked.isError) return asked;
  assert.match(asked.text, /^Not posted: /, "the agent's approval is only a confirm link");
  assert.match(String(asked.data.approvalUrl), /\/mcp\/approve\/opap_/);
  const out = await founderCard(founderDeps(), String(a.id), "decide", { action: "approve" });
  await Promise.all(pending.splice(0));
  return out.status === 200 && out.body.card
    ? { isError: false, text: `Result: ${out.body.card.result || ""}`, data: { card: out.body.card } as any }
    : { isError: true, text: JSON.stringify({ error: out.body.error }), data: {} as any };
}
const card = (id: string) => [...co.sql.exec("SELECT * FROM card WHERE id = ?", id)][0] as any;
const payloadOf = (id: string) => JSON.parse(card(id).payload);
const fire = (at = Date.now()) => postDueScheduled(co.sql, "acme", { publisher: publisher(), site: async () => site }, at);
/** Make a scheduled card due (its time is checked only when set) */
const makeDue = (id: string, sql: any = co.sql) => sql.exec("UPDATE card SET payload = json_set(payload, '$.scheduledAt', ?) WHERE id = ?", new Date(Date.now() - 60_000).toISOString(), id);
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

// ---------- The networks, mocked ----------

type Seen = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};
const seen: Seen[] = [];
const routes: Record<string, (s: Seen) => Response | Promise<Response>> = {};
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = new Request(input, init);
  const s: Seen = {
    url: req.url,
    method: req.method,
    headers: Object.fromEntries(req.headers),
    body: req.method === "GET" ? "" : await req.text()
  };
  seen.push(s);
  const key = Object.keys(routes)
    .sort((a, b) => b.length - a.length)
    .find((k) => s.url.startsWith(k));
  if (!key) return new Response("not mocked: " + s.url, { status: 599 });
  return routes[key](s);
}) as typeof fetch;
const sent = (prefix: string, method?: string) => seen.filter((s) => s.url.startsWith(prefix) && (!method || s.method === method));

// X: posts (one may fail), reads with public metrics, deletes
let tweetN = 0;
let failTweetAt = 0;
const tweets: { id: string; text: string; replyTo: string | null }[] = [];
let metrics: Record<string, any> = {};
routes["https://api.x.com/2/tweets"] = (s) => {
  if (s.method === "POST") {
    tweetN++;
    if (failTweetAt && tweetN === failTweetAt) return Response.json({ title: "Service Unavailable" }, { status: 503 });
    const b = JSON.parse(s.body);
    const id = String(90000 + tweetN);
    tweets.push({
      id,
      text: b.text,
      replyTo: b.reply?.in_reply_to_tweet_id || null
    });
    return Response.json({ data: { id, text: b.text } }, { status: 201 });
  }
  if (s.method === "DELETE") return Response.json({ data: { deleted: true } });
  const ids = (new URL(s.url).searchParams.get("ids") || "").split(",");
  return Response.json({
    data: ids.filter((id) => metrics[id]).map((id) => ({ id, text: "", public_metrics: metrics[id] }))
  });
};
// LinkedIn: posts, comments, deletes
let liN = 0;
const liPosts: any[] = [];
const liComments: { url: string; body: any }[] = [];
routes["https://api.linkedin.com/rest/posts"] = (s) => {
  if (s.method === "DELETE") return new Response(null, { status: 204 });
  liN++;
  liPosts.push(JSON.parse(s.body));
  return new Response(null, {
    status: 201,
    headers: { "x-restli-id": `urn:li:share:7000${liN}` }
  });
};
routes["https://api.linkedin.com/rest/socialActions/"] = (s) => {
  liComments.push({ url: s.url, body: JSON.parse(s.body) });
  return Response.json(
    {
      id: String(6600 + liComments.length),
      $URN: `urn:li:comment:(urn:li:activity:1,${6600 + liComments.length})`
    },
    { status: 201 }
  );
};
// Bluesky: sessions, records, deletes, the public counts
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const PDS = "https://pds.example.com";
const jwt = `eyJhbGciOiJFUzI1NksifQ.${Buffer.from(JSON.stringify({ scope: "com.atproto.appPass", sub: DID })).toString("base64url")}.sig`;
routes[`${PDS}/xrpc/com.atproto.server.createSession`] = () =>
  Response.json({
    did: DID,
    handle: "acme.bsky.social",
    accessJwt: jwt,
    refreshJwt: "r"
  });
const records: any[] = [];
routes[`${PDS}/xrpc/com.atproto.repo.createRecord`] = (s) => {
  records.push(JSON.parse(s.body));
  return Response.json({
    uri: `at://${DID}/app.bsky.feed.post/3kp${records.length}`,
    cid: `bafyrei${records.length}cid`
  });
};
const bskyDeletes: any[] = [];
routes[`${PDS}/xrpc/com.atproto.repo.deleteRecord`] = (s) => {
  bskyDeletes.push(JSON.parse(s.body));
  return Response.json({});
};
let bskyCounts: Record<string, any> = {};
routes["https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts"] = (s) => {
  const uris = new URL(s.url).searchParams.getAll("uris");
  return Response.json({
    posts: uris.filter((u) => bskyCounts[u]).map((u) => ({ uri: u, ...bskyCounts[u] }))
  });
};
// Meta: a Page's post (delete, numbers), Instagram's numbers
const fbDeletes: string[] = [];
const fbPosts: Record<string, string>[] = [];
const fbComments: Record<string, string>[] = [];
routes["https://graph.facebook.com/v27.0/"] = (s) => {
  if (s.method === "POST" && /\/555\/feed$/.test(new URL(s.url).pathname)) {
    fbPosts.push(Object.fromEntries(new URLSearchParams(s.body)));
    return Response.json({ id: `555_${100 + fbPosts.length}` });
  }
  if (s.method === "POST" && /\/comments$/.test(new URL(s.url).pathname)) {
    fbComments.push(Object.fromEntries(new URLSearchParams(s.body)));
    return Response.json({ id: `c${fbComments.length}` });
  }
  if (s.method === "DELETE") {
    fbDeletes.push(new URL(s.url).pathname);
    return Response.json({ success: true });
  }
  return Response.json({
    reactions: { data: [], summary: { total_count: 12 } },
    comments: { data: [], summary: { total_count: 3 } },
    shares: { count: 2 }
  });
};
routes["https://graph.facebook.com/v27.0/9002"] = () => Response.json({ like_count: 40, comments_count: 5, id: "1" });
// TikTok: the creator info asked again before a post
let creatorInfoCalls = 0;
routes["https://open.tiktokapis.com/v2/post/publish/creator_info/query/"] = () => {
  creatorInfoCalls++;
  return Response.json({
    data: {
      creator_username: "acme.co",
      privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
      max_video_post_duration_sec: 60
    },
    error: { code: "ok", message: "", log_id: "l" }
  });
};
tiktokTiming.pollMs = [0];
// Resend (the founder's email when a scheduled post fails)
const emails: any[] = [];
routes["https://api.resend.com/emails"] = (s) => {
  emails.push(JSON.parse(s.body));
  return Response.json({ id: "re_" + emails.length });
};

// ---------- The accounts ----------

const days = (n: number) => Date.now() + n * 86400_000;
await saveAccount(env, "c1", "x", {
  profile: { id: "1234567", handle: "acme_co" },
  tokens: { access: "xat", refresh: "xrt", expiresAt: Date.now() + 7200_000 },
  grantId: "g1"
});
await saveAccount(env, "c1", "linkedin", {
  profile: { id: "AbC-123_x", name: "Jane" },
  tokens: { access: "li", expiresAt: days(50) },
  grantId: "g1"
});
await saveAccount(env, "c1", "bluesky", {
  profile: { id: DID, handle: "acme.bsky.social" },
  tokens: { access: "abcd-efgh-ijkl-mnop" },
  pds: PDS,
  grantId: "g1"
});
await saveAccount(env, "c1", "tiktok", {
  profile: { id: "open-1", handle: "acme.co" },
  tokens: {
    access: "tt",
    refresh: "ttr",
    expiresAt: days(1),
    scopes: "user.info.basic,video.publish"
  },
  grantId: "g1"
});
await saveAccount(env, "c1", "threads", {
  profile: { id: "777", handle: "acme", ownerId: "777" },
  tokens: { access: "th", expiresAt: days(50), scopes: META_SCOPES.threads },
  grantId: "g1"
});
await saveAccount(env, "c1", "instagram", {
  profile: { id: "888", handle: "acme", ownerId: "8881" },
  tokens: { access: "ig", expiresAt: days(50), scopes: META_SCOPES.instagram },
  grantId: "g1"
});
await saveAccount(env, "c1", "facebook", {
  profile: { id: "555", name: "Acme Page", ownerId: "5551" },
  tokens: {
    access: "fb-page",
    scopes: "pages_show_list,pages_manage_posts,pages_read_engagement"
  },
  grantId: "g1"
});
seen.length = 0;

// ---------- Time ----------

await test("time: an IANA zone checked; Tue 9:00 (Europe/Amsterdam); the date a week or more away; UTC said when the zone isn't known", () => {
  const sunday = Date.parse("2026-12-06T12:00:00Z");
  assert.equal(validTimeZone("Europe/Amsterdam"), "Europe/Amsterdam");
  assert.equal(validTimeZone("Mars/Olympus"), null);
  assert.equal(validTimeZone("Europe/Amsterdam; DROP"), null);
  assert.equal(shortTime("2026-12-08T08:00:00Z", "Europe/Amsterdam", sunday), "Tue 9:00");
  assert.deepEqual(scheduleLabel("2026-12-08T08:00:00Z", "Europe/Amsterdam", sunday), {
    label: "Tue 9:00 (Europe/Amsterdam)",
    timeZone: "Europe/Amsterdam",
    zoneKnown: true
  });
  assert.equal(scheduleLabel("2026-12-08T14:30:00Z", "America/New_York", sunday).label, "Tue 9:30 (America/New_York)");
  assert.equal(scheduleLabel("2027-01-05T08:00:00Z", "Europe/Amsterdam", sunday).label, "Tue 5 Jan 9:00 (Europe/Amsterdam)");
  assert.deepEqual(scheduleLabel("2026-12-08T08:00:00Z", null, sunday), {
    label: "Tue 8:00 UTC",
    timeZone: "UTC",
    zoneKnown: false
  });
  assert.deepEqual(scheduleLabel("2026-12-08T08:00:00Z", "Nope/Zone", sunday).zoneKnown, false);
  // A time ahead, within 90 days, with its offset
  const t0 = Date.parse("2026-12-06T12:00:00Z");
  assert.deepEqual(parseScheduledAt("2026-12-08T09:00:00+01:00", t0), {
    at: "2026-12-08T08:00:00.000Z"
  });
  assert.match((parseScheduledAt("2026-12-08T09:00:00", t0) as any).error, /with its offset/);
  assert.match((parseScheduledAt("2026-12-06T11:00:00Z", t0) as any).error, /in the future/);
  assert.match((parseScheduledAt("2026-12-06T12:00:30Z", t0) as any).error, /at least a minute/);
  assert.match((parseScheduledAt("2027-03-10T12:00:00Z", t0) as any).error, /at most 90 days/);
  assert.match((parseScheduledAt("2026-02-31T12:00:00Z", t0) as any).error, /real time|in the future/);
});

// ---------- Scheduling ----------

let utcId = "";
await test("proposeCard: scheduledAt and timeZone checked (ahead, 90 days, an offset, a real zone); without a zone the card reads in UTC and says so", async () => {
  for (const [payload, err] of [
    [{ scheduledAt: soon(-3600_000) }, /in the future/],
    [{ scheduledAt: "2026-12-08 09:00" }, /with its offset/],
    [{ scheduledAt: soon(91 * 86400_000) }, /at most 90 days/],
    [{ scheduledAt: soon(86400_000), timeZone: "Europe/Atlantis" }, /IANA time zone/],
    [{ thread: Array.from({ length: 11 }, (_, i) => `${i}`) }, /at most 10 more posts/],
    [{ thread: "2/ not a list" }, /a list of texts|expected array/]
  ] as [Record<string, unknown>, RegExp][]) {
    const r = await tool("proposeCard", {
      kind: "post",
      title: "Bad",
      payload: { text: "Hi", channels: ["x"], ...payload }
    });
    assert.equal(r.isError, true, JSON.stringify(payload));
    assert.match(r.text, err);
  }
  const at = soon(2 * 86400_000);
  const r = await tool("proposeCard", {
    kind: "post",
    title: "UTC post",
    payload: { text: "In UTC", channels: ["x"], scheduledAt: at }
  });
  assert.equal(r.isError, false, r.text);
  utcId = r.json.card.id;
  assert.equal(payloadOf(utcId).scheduledAt, new Date(at).toISOString());
  assert.equal(payloadOf(utcId).timeZone, undefined, "no zone known yet");
  const v = (await app("pendingApprovals")).data.cards.find((c: any) => c.id === utcId);
  assert.equal(v.post.schedule.timeZone, null);
  assert.match(v.post.schedule.label, /^\w{3} \d{1,2}:\d{2} UTC$/);
  assert.match((await app("pendingApprovals")).text, /Posts: \w{3} \d{1,2}:\d{2} UTC \(the founder's time zone isn't known: decideApproval timeZone\)/);
  // The view: in the host's own zone when the server knows none
  const result = (await app("pendingApprovals")).raw;
  result.structuredContent.cards = result.structuredContent.cards.filter((c: any) => c.id === utcId);
  const local = await viewInNode(approvalsHTML, result, {
    hostContext: { timeZone: "America/New_York" }
  });
  assert.deepEqual(local.errors, []);
  assert.equal(local.text.match(/Posts [^\n]*?\(America\/New_York\)/)?.[0], `Posts ${scheduleLabel(at, "America/New_York").label}`);
  const plain = await viewInNode(approvalsHTML, result);
  assert.match(plain.text, /Posts \w{3} \d{1,2}:\d{2} UTC/);
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", utcId);
});

let schedId = "";
let schedAt = "";
await test("a scheduled post card: its time in the founder's zone, Schedule instead of Post, compact in the view (the time, no explanation); the zone is remembered for the company", async () => {
  schedAt = soon(2 * 86400_000 + 3600_000);
  const r = await tool("proposeCard", {
    kind: "post",
    title: "Tuesday post",
    payload: {
      text: "Big news acme.openpolsia.app",
      channels: ["x", "bluesky", "reddit"],
      scheduledAt: schedAt,
      timeZone: "Europe/Amsterdam"
    }
  });
  assert.equal(r.isError, false, r.text);
  schedId = r.json.card.id;
  const label = scheduleLabel(schedAt, "Europe/Amsterdam").label;
  const res = await app("pendingApprovals");
  const v = res.data.cards.find((c: any) => c.id === schedId);
  assert.deepEqual(v.post.schedule, {
    at: new Date(schedAt).toISOString(),
    label,
    timeZone: "Europe/Amsterdam"
  });
  assert.equal(v.approve.label, "Schedule");
  assert.match(v.approve.does, new RegExp(`^Schedules it: posts ${label.replace(/[()/]/g, "\\$&")} on X and Bluesky`));
  res.raw.structuredContent.cards = res.raw.structuredContent.cards.filter((c: any) => c.id === schedId);
  const n = await viewInNode(approvalsHTML, res.raw);
  assert.deepEqual(n.errors, []);
  assert.ok(n.text.includes(`Posts ${label}`), n.text);
  assert.deepEqual(n.buttons, ["Reject", "Edit", "Schedule"]);
  assert.doesNotMatch(n.text, /Schedules it|connectSocial|scheduledAt|timeZone/, "few words");
  // whoami knows the founder's zone now; a new card without a zone gets it
  assert.equal((await tool("whoami")).json.timeZone, "Europe/Amsterdam");
  const other = await tool("proposeCard", {
    kind: "post",
    title: "Later",
    payload: {
      text: "Later",
      channels: ["x"],
      scheduledAt: soon(3 * 86400_000)
    }
  });
  assert.equal(payloadOf(other.json.card.id).timeZone, "Europe/Amsterdam");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", other.json.card.id);
});

await test("approving a scheduled card schedules it: nothing posted, the card out of the approvals, its time next for the alarm; the view says Scheduled", async () => {
  const before = seen.length;
  const r = await app("decideCard", { id: schedId, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Scheduled: Tuesday post\./);
  assert.equal(seen.length, before, "no request to any network");
  const c = card(schedId);
  assert.equal(c.status, "scheduled");
  assert.match(c.result, /^Scheduled: posts \w{3} \d{1,2}:\d{2} \(Europe\/Amsterdam\) on X, Bluesky\.$/);
  assert.equal(
    (await app("pendingApprovals")).data.cards.some((x: any) => x.id === schedId),
    false
  );
  assert.equal(nextScheduledPostAt(co.sql), Date.parse(schedAt));
  // Not yet: the alarm posts nothing
  assert.deepEqual(await fire(), []);
  assert.equal(seen.length, before);
  // listPosts shows it, soonest first
  const l = await tool("listPosts", { status: "scheduled" });
  assert.deepEqual(
    l.json.posts.map((p: any) => [p.card, p.network, p.status, p.url]),
    [
      [schedId, "x", "scheduled", null],
      [schedId, "bluesky", "scheduled", null]
    ]
  );
  assert.equal(l.json.posts[0].when, scheduleLabel(schedAt, "Europe/Amsterdam").label);
});

await test("the view: Schedule calls decideCard once and shows Scheduled with the time", async () => {
  const id = (
    await tool("proposeCard", {
      kind: "post",
      title: "View",
      payload: {
        text: "From the view",
        channels: ["x"],
        scheduledAt: soon(86400_000 * 4),
        timeZone: "Europe/Amsterdam"
      }
    })
  ).json.card.id;
  const res = await app("pendingApprovals");
  res.raw.structuredContent.cards = res.raw.structuredContent.cards.filter((c: any) => c.id === id);
  // The worker names the result's company in _meta (namedAnswer): the view's
  // own calls pass it, so they never land on another chat's company
  res.raw._meta = { ...res.raw._meta, "com.openpolsia/company": "co-view" };
  let calls = 0;
  const run = await viewInNode(approvalsHTML, res.raw, {
    tools: {
      decideApproval: async ({ company, ...a }: any) => {
        calls++;
        assert.equal(company, "co-view", "the view names the company of its result");
        return (await app("decideCard", a)).raw;
      },
      listApprovals: async ({ company }: any) => {
        assert.equal(company, "co-view");
        return (await app("pendingApprovals")).raw;
      }
    },
    act: async (page) => {
      assert.ok(page.click("Schedule"), JSON.stringify(page.buttons()));
      assert.match(page.text(), /Scheduling…/);
      for (let t = 0; t < 200 && !/✓ Scheduled/.test(page.text()); t++) await new Promise((r) => setTimeout(r, 10));
      assert.match(page.text(), /✓ Scheduled · \w{3} [\w ]*\d{1,2}:\d{2} \(Europe\/Amsterdam\)/);
    }
  });
  assert.deepEqual(run.errors, []);
  assert.equal(calls, 1);
  assert.equal(card(id).status, "scheduled");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

await test("the view goes through the cards one at a time: how far along, Later goes on without deciding, and at the end it says all is done", async () => {
  const ask = (id: string) => ({ id, kind: "question", tag: "Question", title: `Question ${id}`, status: "pending", money: false, details: [], links: [], approve: { label: "Answer", does: "Passes it on." }, reject: { label: "Dismiss", does: "Closes it." } });
  const decided: string[] = [];
  const run = await viewInNode(
    approvalsHTML,
    { content: [{ type: "text", text: "" }], structuredContent: { cards: [ask("one"), ask("two")] } },
    {
      tools: {
        decideApproval: ({ id, decision }: any) => (decided.push(`${id} ${decision}`), { content: [{ type: "text", text: "{}" }], structuredContent: {} }),
        listApprovals: () => ({ content: [{ type: "text", text: "{}" }], structuredContent: { cards: [] } })
      },
      act: async (page) => {
        const until = async (re: RegExp) => {
          for (let t = 0; t < 200 && !re.test(page.text()); t++) await new Promise((r) => setTimeout(r, 10));
          assert.match(page.text(), re);
        };
        assert.match(page.text(), /1 of 2[\s\S]*Question one/);
        assert.ok(page.click("Later"));
        await until(/2 of 2[\s\S]*Question two/);
        assert.deepEqual(decided, []);
        assert.ok(page.click("Dismiss"));
        await until(/2 of 2[\s\S]*Question one/);
        assert.ok(!page.buttons().some((b) => b.label === "Later"), "the last one has no Later");
        assert.ok(page.click("Answer"));
        await until(/You're all caught up2 decided just now\./);
      }
    }
  );
  assert.deepEqual(run.errors, []);
  assert.deepEqual(decided, ["two reject", "one approve"]);
  assert.deepEqual(run.buttons, []);
  // As served: the networks' logos are in it
  const served = readAppResource(APPROVALS_URI, "https://openpolsia.com")!.contents[0].text as string;
  assert.match(served, /var ICONS = \{"x":\{"hex":"#?[0-9A-F]{6}","path":"M/);
  assert.doesNotMatch(served, /ICONS\*\//);
});

await test("reschedulePost moves it (in a new zone) or unschedules it back to the approvals; a time that passed, or too far, is refused; the alarm follows", async () => {
  dataChanges = [];
  const later = soon(5 * 86400_000);
  const r = await tool("reschedulePost", {
    card: schedId,
    scheduledAt: later,
    timeZone: "America/New_York"
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.scheduled, scheduleLabel(later, "America/New_York").label);
  assert.equal(payloadOf(schedId).timeZone, "America/New_York");
  assert.equal(card(schedId).result, `Scheduled: posts ${scheduleLabel(later, "America/New_York").label} on X, Bluesky.`);
  assert.equal(nextScheduledPostAt(co.sql), Date.parse(later));
  assert.ok(dataChanges.includes("schedule"), "the DO's alarm is told");
  assert.match(
    (
      await tool("reschedulePost", {
        card: schedId,
        scheduledAt: soon(-60_000)
      })
    ).text,
    /in the future/
  );
  assert.match(
    (
      await tool("reschedulePost", {
        card: schedId,
        scheduledAt: soon(100 * 86400_000)
      })
    ).text,
    /at most 90 days/
  );
  assert.match(
    (
      await tool("reschedulePost", {
        card: schedId,
        scheduledAt: later,
        timeZone: "Bad/Zone"
      })
    ).text,
    /IANA/
  );
  const u = await tool("reschedulePost", { card: schedId, scheduledAt: "" });
  assert.equal(u.json.unscheduled, true);
  assert.equal(card(schedId).status, "pending");
  assert.equal(payloadOf(schedId).scheduledAt, undefined);
  assert.equal(nextScheduledPostAt(co.sql), null);
  // Back with a time (decideCard scheduledAt), approved again
  const e = await app("decideCard", {
    id: schedId,
    decision: "approve",
    scheduledAt: soon(86400_000)
  });
  assert.equal(e.isError, false, e.text);
  assert.equal(card(schedId).status, "scheduled");
});

await test("a time that passed while the card waited is refused at approval (the view holds the button)", async () => {
  const id = (
    await tool("proposeCard", {
      kind: "post",
      title: "Stale",
      payload: { text: "Stale", channels: ["x"], scheduledAt: soon(120_000) }
    })
  ).json.card.id;
  makeDue(id);
  const v = (await app("pendingApprovals")).data.cards.find((c: any) => c.id === id);
  assert.equal(v.post.hold, "Its time passed: say a new time in the chat.");
  const r = await app("decideCard", { id, decision: "approve" });
  assert.equal(r.isError, true);
  assert.match(r.text, /has passed: give a new scheduledAt, or clear it/);
  assert.equal(card(id).status, "pending");
  // Cleared: approving posts at once
  const ok = await app("decideCard", {
    id,
    decision: "approve",
    scheduledAt: ""
  });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(card(id).status, "done");
});

await test("the alarm posts a due scheduled post exactly once (two alarms at once, then again), as an approval does: ?ref= per network, the URLs on the card", async () => {
  makeDue(schedId);
  const t0 = tweets.length;
  const r0 = records.length;
  const [a, b] = await Promise.all([fire(), fire()]);
  assert.deepEqual([a, b], [[], []]);
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, t0 + 1, "one tweet");
  assert.equal(records.length, r0 + 1, "one Bluesky post");
  assert.equal(tweets.at(-1)!.text, "Big news https://acme.openpolsia.app/?ref=x");
  const c = card(schedId);
  assert.equal(c.status, "done");
  assert.match(c.result, /^Posted on X: https:\/\/x\.com\/acme_co\/status\/\d+\nPosted on Bluesky: https:\/\/bsky\.app\/profile\/acme\.bsky\.social\/post\/3kp\d+$/);
  assert.equal(payloadOf(schedId).scheduledAt, undefined, "its time is taken off once it fires");
  assert.equal(nextScheduledPostAt(co.sql), null);
  const rows = (await tool("listPosts", { card: schedId, stats: false })).json.posts;
  assert.deepEqual(
    rows.map((p: any) => [p.network, p.status]),
    [
      ["x", "posted"],
      ["bluesky", "posted"]
    ]
  );
});

/** The R2 key of a company file (files.ts: the company's prefix) */
const fileKey = async (path: string) => {
  const { ScopedFiles } = await import("../src/capabilities/files/files");
  const f: any = new ScopedFiles({ bucket: FILES as any, db: DB, companyId: "c1", tier: "paid", scope: { kind: "company" } as any });
  return f.key(path) as string;
};
r2.set(await fileKey("videos/a.mp4"), { size: 1000, contentType: "video/mp4", etag: "e1" });

await test("at its time a TikTok post asks TikTok's creator info again: an audience the account no longer offers stops it, back to the founder", async () => {
  const id = (
    await tool("proposeCard", {
      kind: "post",
      title: "TikTok later",
      payload: {
        text: "Watch",
        channels: ["tiktok"],
        video: "videos/a.mp4",
        tiktok: { privacy_level: "FOLLOWER_OF_CREATOR" },
        scheduledAt: soon(86400_000)
      }
    })
  ).json.card.id;
  const calls = creatorInfoCalls;
  assert.equal((await founderApproves({ id })).isError, false);
  assert.equal(card(id).status, "scheduled");
  assert.equal(creatorInfoCalls, calls, "nothing asked of TikTok at approval");
  makeDue(id);
  const failures = await fire();
  assert.equal(creatorInfoCalls, calls + 1, "asked at its time");
  assert.equal(failures.length, 1);
  assert.match(failures[0].error, /This TikTok account offers PUBLIC_TO_EVERYONE \(everyone\), SELF_ONLY/);
  const c = card(id);
  assert.equal(c.status, "pending");
  assert.match(c.result, /^Scheduled for [^\n]*:\nNot posted: This TikTok account offers/);
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

await test("deletePost on a scheduled post cancels it (one network of several, or all); nothing is asked of the networks", async () => {
  const id = (
    await tool("proposeCard", {
      kind: "post",
      title: "Cancel me",
      payload: {
        text: "Cancel",
        channels: ["x", "linkedin"],
        scheduledAt: soon(86400_000)
      }
    })
  ).json.card.id;
  await app("decideCard", { id, decision: "approve" });
  const before = seen.length;
  const one = await tool("deletePost", { card: id, network: "linkedin" });
  assert.deepEqual(one.json.cancelled, ["linkedin"]);
  assert.deepEqual(payloadOf(id).channels, ["x"]);
  dataChanges = [];
  const all = await tool("deletePost", { card: id });
  assert.deepEqual(all.json.cancelled, ["x"]);
  assert.equal(card(id).status, "rejected");
  assert.equal(card(id).result, "Cancelled before it was posted.");
  assert.ok(dataChanges.includes("schedule"));
  assert.equal(seen.length, before);
  assert.deepEqual((await tool("listPosts", { card: id })).json.posts, [], "nothing was posted");
});

// ---------- The company DO's alarm ----------

function doStorage() {
  const kv = new Map<string, any>();
  let alarm: number | null = null;
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(qs: string, ...a: any[]) {
      const sel = /^\s*(SELECT|WITH|PRAGMA)/i.test(qs);
      if (!sel && !a.length) {
        db.exec(qs);
        return Object.assign([], {
          toArray: () => [],
          one: () => undefined,
          rowsWritten: 0
        });
      }
      const st = db.prepare(qs);
      const returning = /\bRETURNING\b/i.test(qs);
      const rows = sel || returning ? (st.all(...a) as any[]).map((r) => ({ ...r })) : (st.run(...a), []);
      return Object.assign(rows, {
        toArray: () => rows,
        one: () => rows[0],
        rowsWritten: rows.length
      });
    }
  };
  return {
    kv,
    sql,
    get: async (k: string) => structuredClone(kv.get(k)),
    put: async (k: any, v?: any) => {
      if (typeof k === "string") kv.set(k, structuredClone(v));
      else for (const [x, y] of Object.entries(k)) kv.set(x, structuredClone(y));
    },
    delete: async (k: string) => kv.delete(k),
    deleteAll: async () => kv.clear(),
    deleteAlarm: async () => void (alarm = null),
    getAlarm: async () => alarm,
    setAlarm: async (t: number) => void (alarm = t),
    clearAlarm: () => void (alarm = null)
  };
}
function makeDO(st: ReturnType<typeof doStorage>) {
  const d: any = new (
    class extends (CompanyDO as any) {
      constructor() {
        super();
      }
    } as any
  )();
  const waits: Promise<unknown>[] = [];
  d.ctx = {
    storage: st,
    waitUntil: (p: Promise<unknown>) => waits.push(p),
    id: { toString: () => "x" }
  };
  d.env = env;
  d._apps = {
    near: { retry() {} },
    sourceCheck() {},
    nextCronAt: () => null,
    startDueCrons: async () => ({ tick: "ok", done: Promise.resolve() }),
    flushLogs: () => {},
    writeHeld: () => {},
    sweepRetiredFacets: () => {},
    mirrorUsageNow: async () => {},
    stopObjects: async () => {}, sweepObjects: async () => {}, sweepPending: () => false,
    resumeCrons: () => {},
    hasApps: () => false,
    cardActions: () => ({}),
    ownDomains: async () => ({}),
    knownOwnDomains: () => ({}),
    sitesDomain: () => "openpolsia.app",
    stripe: {}
  };
  return { d, waits };
}

await test("the company DO: its alarm comes for the next scheduled post; at its time the post goes out once; a failure goes back to the founder with one email", async () => {
  const st = doStorage();
  const { d, waits } = makeDO(st);
  await d.ensureInit();
  await st.put({
    companyId: "c1",
    companySlug: "acme",
    companyName: "Acme",
    userEmail: "founder@example.com"
  });
  const at = soon(3 * 3600_000);
  const payload = {
    text: "From the alarm",
    channels: ["x", "linkedin"],
    scheduledAt: new Date(at).toISOString(),
    timeZone: "Europe/Amsterdam"
  };
  st.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at) VALUES ('k1', 'post', 'Alarm post', '', ?, 'scheduled', 'mcp', ?, ?)",
    JSON.stringify(payload),
    now,
    now
  );
  await d.ensureAlarm();
  assert.equal(await st.getAlarm(), Date.parse(at), "the alarm is set for it");
  // Due; LinkedIn refuses: X goes out, LinkedIn back to the founder
  st.sql.exec("UPDATE card SET payload = json_set(payload, '$.scheduledAt', ?) WHERE id = 'k1'", new Date(Date.now() - 1000).toISOString());
  const liBefore = liN;
  const liRoute = routes["https://api.linkedin.com/rest/posts"];
  routes["https://api.linkedin.com/rest/posts"] = () => new Response(null, { status: 500 });
  try {
    const t0 = tweets.length;
    st.clearAlarm();
    await d.alarm();
    await Promise.all(waits.splice(0));
    assert.equal(tweets.length, t0 + 1);
    assert.equal(tweets.at(-1)!.text, "From the alarm");
    const row = [...st.sql.exec("SELECT * FROM card WHERE id = 'k1'")][0] as any;
    assert.equal(row.status, "pending");
    assert.match(row.result, /^Scheduled for \w{3} \d{1,2}:\d{2} \(Europe\/Amsterdam\):\nPosted on X: [^\n]+\nNot posted: LinkedIn refused the post \(500\)/);
    assert.equal(emails.length, 1);
    assert.deepEqual([emails[0].to].flat(), ["founder@example.com"]);
    assert.equal(emails[0].subject, "Your scheduled post didn't go out: Alarm post");
    assert.match(emails[0].text, /LinkedIn refused the post \(500\)[\s\S]*waits in your approvals/);
    const note = [...st.sql.exec("SELECT content FROM chat_message ORDER BY created_at DESC LIMIT 1")][0] as any;
    assert.match(note.content, /couldn't post a scheduled post: `Alarm post` \(back in your approvals\)/);
    // Again: nothing more
    await d.alarm();
    await Promise.all(waits.splice(0));
    assert.equal(tweets.length, t0 + 1);
    assert.equal(emails.length, 1);
    assert.equal(liN, liBefore);
  } finally {
    routes["https://api.linkedin.com/rest/posts"] = liRoute;
  }
});

await test("the company DO: a video that goes ahead of its post: the alarm comes for its next step, then for the post, which goes out once", async () => {
  const st = doStorage();
  const { d, waits } = makeDO(st);
  await d.ensureInit();
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "founder@example.com" });
  main.exec("UPDATE social_account SET scopes = 'tweet.write media.write' WHERE network = 'x'");
  r2.set("c1/files/videos/up.mp4", { size: 1000, contentType: "video/mp4", etag: "u" });
  const none = FILES.get;
  FILES.get = (async (key: string, o: any) => ({ key, size: 1000, uploaded: new Date(0), httpEtag: '"u"', httpMetadata: { contentType: "video/mp4" }, range: o?.range, body: new Response(new Uint8Array(o?.range?.length ?? 1000)).body })) as any;
  routes["https://api.x.com/2/media/upload"] = () => Response.json({ data: { id: "55" } });
  try {
    st.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('v1', 'post', 'Video', '', ?, 'pending', 'mcp', ?)", JSON.stringify({ text: "With a video", media: ["videos/up.mp4"], channels: ["x"] }), now);
    const out = await founderCard({ ...founderDeps(), sender: { ...founderDeps().sender, sql: st.sql } as any }, "v1", "decide", { action: "approve" });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const row = () => [...st.sql.exec("SELECT * FROM card WHERE id = 'v1'")][0] as any;
    assert.equal(row().status, "scheduled");
    st.clearAlarm();
    await d.ensureAlarm();
    assert.ok(((await st.getAlarm()) as number) <= Date.now() + 1000, "now, for the upload");
    const t0 = tweets.length;
    for (let i = 0; i < 4 && row().status === "scheduled"; i++) {
      const next = (await st.getAlarm()) as number;
      assert.ok(next !== null && next <= Date.now() + 2000, "the alarm comes again soon");
      st.clearAlarm();
      await d.alarm();
      await Promise.all(waits.splice(0));
    }
    assert.equal(row().status, "done", row().result);
    assert.equal(tweets.length, t0 + 1);
    assert.deepEqual(JSON.parse(sent("https://api.x.com/2/tweets", "POST").at(-1)!.body).media, { media_ids: ["55"] });
  } finally {
    FILES.get = none;
    delete routes["https://api.x.com/2/media/upload"];
  }
});

await test("the company DO: when the run itself fails (the Worker's second part doesn't load), the next try is 5 minutes later, not every second", async () => {
  const st = doStorage();
  const { d, waits } = makeDO(st);
  await d.ensureInit();
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "founder@example.com" });
  const payload = { text: "Later", channels: ["x"], scheduledAt: new Date(Date.now() - 1000).toISOString() };
  st.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at) VALUES ('w1', 'post', 'Waits', '', ?, 'scheduled', 'mcp', ?, ?)", JSON.stringify(payload), now, now);
  const slug = d.storedSlug;
  let tries = 0;
  d.storedSlug = async () => { tries++; throw new Error("broken at its top"); };
  const t0 = tweets.length;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits.splice(0));
  const next = (await st.getAlarm()) as number;
  assert.ok(tries > 0);
  assert.ok(next >= Date.now() + 4.9 * 60_000 && next <= Date.now() + 5.1 * 60_000, `in ${Math.round((next - Date.now()) / 1000)} s`);
  const row = () => ([...st.sql.exec("SELECT status FROM card WHERE id = 'w1'")][0] as any).status;
  assert.equal(row(), "scheduled");
  // Another alarm meanwhile (a cron's) doesn't try again either
  d.storedSlug = slug;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits.splice(0));
  assert.equal(tweets.length, t0);
  assert.equal(row(), "scheduled");
  // 5 minutes later it goes out
  d.postsWaitUntil = Date.now() - 1;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits.splice(0));
  assert.equal(tweets.length, t0 + 1);
});

// ---------- Threads and first comments ----------

let threadId = "";
await test("a thread with a first comment: X and Bluesky as a reply chain in order, LinkedIn's thread in the post and the first comment as a comment; each with ?ref=", async () => {
  const r = await tool("proposeCard", {
    kind: "post",
    title: "Thread",
    payload: {
      text: "1/ Big news",
      thread: ["2/ more", "3/ the end"],
      firstComment: "Try it: acme.openpolsia.app",
      channels: ["x", "bluesky", "linkedin", "reddit"]
    }
  });
  assert.equal(r.isError, false, r.text);
  threadId = r.json.card.id;
  const v = (await app("pendingApprovals")).data.cards.find((c: any) => c.id === threadId);
  assert.deepEqual(v.post.thread, ["2/ more", "3/ the end"]);
  assert.equal(v.post.firstComment, "Try it: acme.openpolsia.app");
  const res = await app("pendingApprovals");
  res.raw.structuredContent.cards = res.raw.structuredContent.cards.filter((c: any) => c.id === threadId);
  const n = await viewInNode(approvalsHTML, res.raw);
  assert.match(n.text, /1\/ Big news[\s\S]*2\/ more[\s\S]*3\/ the end[\s\S]*Try it: acme\.openpolsia\.app/, "compact: the parts under the post");
  const t0 = tweets.length;
  const b0 = records.length;
  const a = await app("decideCard", { id: threadId, decision: "approve" });
  assert.equal(a.isError, false, a.text);
  const xs = tweets.slice(t0);
  assert.deepEqual(
    xs.map((t) => t.text),
    ["1/ Big news", "2/ more", "3/ the end", "Try it: https://acme.openpolsia.app/?ref=x"]
  );
  assert.deepEqual(
    xs.map((t) => t.replyTo),
    [null, xs[0].id, xs[1].id, xs[2].id],
    "each a reply to the one before"
  );
  const bs = records.slice(b0);
  assert.deepEqual(
    bs.map((b) => b.record.text),
    ["1/ Big news", "2/ more", "3/ the end", "Try it: https://acme.openpolsia.app/?ref=bluesky"]
  );
  const rootUri = `at://${DID}/app.bsky.feed.post/3kp${b0 + 1}`;
  assert.equal(bs[0].record.reply, undefined);
  assert.deepEqual(bs[1].record.reply, {
    root: { uri: rootUri, cid: `bafyrei${b0 + 1}cid` },
    parent: { uri: rootUri, cid: `bafyrei${b0 + 1}cid` }
  });
  assert.deepEqual(bs[3].record.reply.parent, {
    uri: `at://${DID}/app.bsky.feed.post/3kp${b0 + 3}`,
    cid: `bafyrei${b0 + 3}cid`
  });
  assert.deepEqual(bs[3].record.reply.root.uri, rootUri);
  assert.equal(bs[3].record.facets[0].features[0].uri, "https://acme.openpolsia.app/?ref=bluesky");
  const li = liPosts.at(-1);
  assert.equal(li.commentary, "1/ Big news\n\n2/ more\n\n3/ the end", "the thread in the post");
  const cm = liComments.at(-1)!;
  assert.equal(cm.url, `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(`urn:li:share:7000${liN}`)}/comments`);
  assert.deepEqual(cm.body, {
    actor: "urn:li:person:AbC-123_x",
    object: `urn:li:share:7000${liN}`,
    message: { text: "Try it: https://acme.openpolsia.app/?ref=linkedin" }
  });
  const p = payloadOf(threadId);
  assert.equal(p._refs.x.length, 4);
  assert.equal(p._refs.bluesky.length, 4);
  assert.deepEqual(p._refs.linkedin, [`urn:li:share:7000${liN}`, `comment:${6600 + liComments.length}`]);
  assert.match(card(threadId).result, /^Posted on X: [^\n]+ \(3 replies\)\nPosted on LinkedIn: [^\n]+ \(1 reply\)\nPosted on Bluesky: [^\n]+ \(3 replies\)$/);
});

await test("postParts: how each network takes a thread (a chain, a comment, or all in the text), links tagged per part", () => {
  const p = {
    text: "A acme.openpolsia.app",
    thread: ["B"],
    firstComment: "C acme.openpolsia.app/x"
  };
  assert.deepEqual(postParts(p, site, "x", "chain"), {
    text: "A https://acme.openpolsia.app/?ref=x",
    replies: ["B", "C https://acme.openpolsia.app/x?ref=x"]
  });
  assert.deepEqual(postParts(p, site, "linkedin", "comment"), {
    text: "A https://acme.openpolsia.app/?ref=linkedin\n\nB",
    replies: ["C https://acme.openpolsia.app/x?ref=linkedin"]
  });
  assert.deepEqual(postParts(p, site, "instagram", null), {
    text: "A https://acme.openpolsia.app/?ref=instagram\n\nB\n\nC https://acme.openpolsia.app/x?ref=instagram",
    replies: []
  });
});

let partialId = "";
await test("a thread whose reply fails keeps what went out; approving again goes on from the last part (nothing posted twice)", async () => {
  const r = await tool("proposeCard", {
    kind: "post",
    title: "Partial",
    payload: { text: "P1", thread: ["P2", "P3"], channels: ["x", "bluesky"] }
  });
  partialId = r.json.card.id;
  const t0 = tweets.length;
  const b0 = records.length;
  failTweetAt = tweetN + 3; // the second reply
  const a = await app("decideCard", { id: partialId, decision: "approve" });
  assert.equal(a.isError, true);
  assert.match(a.text, /Not posted: X: the post went out, reply 2 of 2 didn't: X refused the post \(503\)/);
  assert.equal(tweets.length, t0 + 2);
  assert.equal(records.length, b0 + 3, "Bluesky all out");
  const p = payloadOf(partialId);
  assert.equal(card(partialId).status, "pending");
  assert.equal(p._refs.x.length, 2);
  assert.match(p._errors.x, /reply 2 of 2/);
  // The view: X still posts (its thread isn't done), Bluesky is done
  const v = (await app("pendingApprovals")).data.cards.find((c: any) => c.id === partialId);
  assert.deepEqual(v.postsTo, ["x"]);
  assert.equal(v.approve.label, "Post");
  const listed = (await tool("listPosts", { card: partialId, stats: false })).json.posts;
  assert.deepEqual(
    listed.map((x: any) => [x.network, x.status, x.replies || 0, !!x.error]),
    [
      ["x", "posted", 1, true],
      ["bluesky", "posted", 2, false]
    ]
  );
  failTweetAt = 0;
  const again = await app("decideCard", { id: partialId, decision: "approve" });
  assert.equal(again.isError, false, again.text);
  assert.equal(tweets.length, t0 + 3, "only the missing part");
  assert.deepEqual([tweets.at(-1)!.text, tweets.at(-1)!.replyTo], ["P3", tweets[t0 + 1].id]);
  assert.equal(records.length, b0 + 3, "Bluesky untouched");
  assert.equal(card(partialId).status, "done");
  assert.equal(payloadOf(partialId)._errors, undefined);
});

// ---------- Numbers ----------

await test("listPosts reads the numbers once an hour: X's public metrics, Bluesky's counts; LinkedIn gives none; the day's reads are limited", async () => {
  const p = payloadOf(threadId);
  metrics = {
    [p._refs.x[0]]: {
      impression_count: 1234,
      like_count: 10,
      reply_count: 2,
      retweet_count: 3,
      quote_count: 1
    }
  };
  bskyCounts = {
    [p._refs.bluesky[0].split(" ")[0]]: {
      likeCount: 7,
      replyCount: 1,
      repostCount: 2,
      quoteCount: 0
    }
  };
  const xr0 = sent("https://api.x.com/2/tweets?ids=").length;
  const l = await tool("listPosts", { card: threadId });
  assert.equal(l.isError, false, l.text);
  const by = Object.fromEntries(l.json.posts.map((x: any) => [x.network, x.stats]));
  assert.deepEqual(by, {
    x: "1.2k views · 10 likes · 2 comments · 4 shares",
    bluesky: "7 likes · 1 comment · 2 shares",
    linkedin: "not given by this network"
  });
  assert.equal(sent("https://api.x.com/2/tweets?ids=").length, xr0 + 1);
  assert.equal(sent("https://api.x.com/2/tweets?ids=").at(-1)!.url, `https://api.x.com/2/tweets?ids=${p._refs.x[0]}&tweet.fields=public_metrics`);
  assert.equal(sent("https://api.linkedin.com/rest/", "GET").length, 0, "nothing asked of LinkedIn");
  // Within the hour: from the cache
  await tool("listPosts", { card: threadId });
  assert.equal(sent("https://api.x.com/2/tweets?ids=").length, xr0 + 1);
  // An hour later: read again
  co.sql.exec("UPDATE social_post_stats SET fetched_at = fetched_at - 3700000");
  metrics[p._refs.x[0]].impression_count = 2000;
  const l2 = await tool("listPosts", { card: threadId, network: "x" });
  assert.equal(l2.json.posts[0].stats, "2k views · 10 likes · 2 comments · 4 shares");
  assert.equal(sent("https://api.x.com/2/tweets?ids=").length, xr0 + 2);
  // The day's reads used up: what is cached, and a note
  co.sql.exec("UPDATE social_post_stats SET fetched_at = fetched_at - 3700000");
  main.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'social_stats:c1', ?)").run(new Date().toISOString().slice(0, 10), STATS_FETCHES_PER_DAY);
  const l3 = await tool("listPosts", { card: threadId, network: "x" });
  assert.equal(sent("https://api.x.com/2/tweets?ids=").length, xr0 + 2);
  assert.equal(l3.json.posts[0].stats, "2k views · 10 likes · 2 comments · 4 shares");
  assert.match(l3.json.notes[0], /200 reads today, the most a day/);
  main.prepare("DELETE FROM daily_cap WHERE kind = 'social_stats:c1'").run();
});

await test("from the date X is charged: the numbers cost $0.0055 a post, once a day, said in the answer; without credit the ones kept, and why", async () => {
  const free = X_CHARGED.from;
  X_CHARGED.from = "2026-01-01T00:00:00Z";
  try {
    const spent = () => q("SELECT amount_micros FROM wallet_ledger WHERE kind = 'x_reads'").reduce((a: number, r: any) => a - r.amount_micros, 0);
    const again = () => co.sql.exec("UPDATE social_post_stats SET fetched_at = fetched_at - 3700000");
    const asked = () => sent("https://api.x.com/2/tweets?ids=").length;
    again();
    const n0 = asked();
    const poor = await tool("listPosts", { card: threadId, network: "x" });
    assert.equal(asked(), n0);
    assert.match(poor.json.notes.join(" "), /can't pay for these X reads.*The numbers shown may be older/);
    assert.match(poor.json.posts[0].stats, /views/);
    main.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 1000000, 'seed', ?)").run(now);
    const l = await tool("listPosts", { card: threadId, network: "x" });
    assert.equal(asked(), n0 + 1);
    assert.equal(spent(), 5_500);
    assert.match(l.json.notes.join(" "), /reading these numbers cost \$0\.0055 from the wallet/);
    again();
    await tool("listPosts", { card: threadId, network: "x" });
    assert.equal(spent(), 5_500, "the same day: nothing more");
  } finally {
    X_CHARGED.from = free;
  }
});

const metaCard = "meta-card";
co.sql.exec(
  "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at, result) VALUES (?, 'post', 'Meta', '', ?, 'done', 'mcp', ?, ?, 'Posted')",
  metaCard,
  JSON.stringify({
    text: "On Meta",
    channels: ["facebook", "threads", "instagram", "tiktok"],
    _posted: {
      facebook: "https://www.facebook.com/555_1",
      threads: "https://www.threads.com/@acme/post/abc",
      instagram: "https://www.instagram.com/p/abc/",
      tiktok: "https://www.tiktok.com/@acme.co/video/1"
    },
    _refs: { facebook: ["555_1"], threads: ["9001"], instagram: ["9002"] }
  }),
  now,
  now
);

await test("numbers on Meta: a Page's views (post_media_view), reactions, comments and shares; Instagram's likes and comments; Threads none without its insights permission", async () => {
  const scopes = (main.prepare("SELECT scopes FROM social_account WHERE network = 'facebook'").get() as { scopes: string }).scopes;
  main.prepare("UPDATE social_account SET scopes = ? WHERE network = 'facebook'").run(`${scopes},read_insights`);
  // Meta refuses post_impressions above Graph API v25
  routes["https://graph.facebook.com/v27.0/555_1/insights"] = (s) =>
    new URL(s.url).searchParams.get("metric") === "post_media_view"
      ? Response.json({ data: [{ name: "post_media_view", period: "lifetime", values: [{ value: 7 }] }] })
      : Response.json({ error: { code: 100, message: "invalid metric" } }, { status: 400 });
  const th0 = sent("https://graph.threads.com").length;
  const l = await tool("listPosts", { card: metaCard });
  const by = Object.fromEntries(l.json.posts.map((x: any) => [x.network, x.stats]));
  assert.deepEqual(by, {
    facebook: "7 views · 12 likes · 3 comments · 2 shares",
    threads: "not given by this network",
    instagram: "40 likes · 5 comments",
    tiktok: "not given by this network"
  });
  assert.equal(sent("https://graph.threads.com").length, th0, "nothing asked of Threads");
  const fb = sent("https://graph.facebook.com/v27.0/555_1").at(-1)!;
  assert.match(fb.url, /appsecret_proof=[0-9a-f]{64}/);
  assert.match(sent("https://graph.facebook.com/v27.0/9002").at(-1)!.url, /fields=like_count%2Ccomments_count/);
  main.prepare("UPDATE social_account SET scopes = ? WHERE network = 'facebook'").run(scopes);
});

await test("the line per network, last 30 days: posts, views, clicks and sign-ups from ?ref=<network> (analytics src and fsrc); in the overview too", async () => {
  // A visit from X, and a sign-up from the page it opened
  const ua = { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1.15" };
  const visit = hitFrom(
    new Request("https://acme.openpolsia.app/?ref=x", {
      headers: { ...ua, "sec-fetch-dest": "document" }
    }),
    { status: 200, headers: new Headers({ "content-type": "text/html" }) },
    "site",
    "production"
  );
  const form = hitFrom(
    new Request("https://acme.openpolsia.app/signup", {
      method: "POST",
      headers: {
        ...ua,
        "content-type": "application/x-www-form-urlencoded",
        referer: "https://acme.openpolsia.app/?ref=x"
      },
      body: "email=a%40b.c"
    }),
    { status: 303, headers: new Headers() },
    "site",
    "production"
  );
  assert.equal(form?.form, true);
  assert.equal(form?.source, "x");
  // A referer on another site doesn't count as the post's
  const other = hitFrom(
    new Request("https://acme.openpolsia.app/signup", {
      method: "POST",
      headers: {
        ...ua,
        "content-type": "application/x-www-form-urlencoded",
        referer: "https://evil.example/?ref=x"
      }
    }),
    { status: 200, headers: new Headers() },
    "site",
    "production"
  );
  assert.equal(other?.source, undefined);
  applyHits(co.sql as any, [visit, form]);
  const day = new Date().toISOString().slice(0, 10);
  co.sql.exec("INSERT INTO an_dim (app, env, day, kind, key, n) VALUES ('site', 'production', ?, 'src', 'x', 33)", day);
  co.sql.exec("INSERT INTO an_dim (app, env, day, kind, key, n) VALUES ('site', 'production', ?, 'fsrc', 'x', 1)", day);
  const lines = networkSummary(co.sql);
  const x = lines.find((s) => s.network === "x")!;
  assert.equal(x.clicks, 34);
  assert.equal(x.signups, 2);
  assert.match(x.line, /^X: \d+ posts · 2k views · 34 clicks · 2 sign-ups$/);
  assert.match(lines.find((s) => s.network === "linkedin")!.line, /^LinkedIn: \d+ posts? · 0 clicks · 0 sign-ups$/);
  const l = await tool("listPosts", { limit: 2 });
  assert.ok(l.json.last30Days.includes(x.line));
  assert.equal(l.json.posts.length, 2);
  assert.equal(l.json.next, "2");
  const page2 = await tool("listPosts", {
    limit: 2,
    cursor: "2",
    stats: false
  });
  assert.notDeepEqual(page2.json.posts, l.json.posts);
  const ov = (await stub.mcpAppData(company, "overview")) as any;
  assert.ok(ov.social.some((s: any) => s.line === x.line));
  assert.equal(compactNumber(1234), "1.2k");
  assert.equal(compactNumber(12_345), "12k");
  assert.equal(compactNumber(1_500_000), "1.5M");
});

// ---------- Deleting ----------

await test("deletePost: X and Bluesky delete the replies first, then the post; LinkedIn the post; marked deleted, listed as deleted", async () => {
  const p = payloadOf(threadId);
  const xd0 = sent("https://api.x.com/2/tweets/", "DELETE").length;
  const r = await tool("deletePost", { card: threadId });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.json.deleted.sort(), ["bluesky", "linkedin", "x"]);
  const xd = sent("https://api.x.com/2/tweets/", "DELETE")
    .slice(xd0)
    .map((s) => s.url.split("/").pop());
  assert.deepEqual(xd, [...p._refs.x].reverse());
  assert.deepEqual(
    bskyDeletes.map((b) => b.rkey),
    [...p._refs.bluesky].reverse().map((ref: string) => ref.split(" ")[0].split("/").pop())
  );
  assert.ok(bskyDeletes.every((b) => b.repo === DID && b.collection === "app.bsky.feed.post"));
  const li = sent("https://api.linkedin.com/rest/posts/", "DELETE");
  assert.equal(li.length, 1);
  assert.equal(li[0].url, `https://api.linkedin.com/rest/posts/${encodeURIComponent(p._refs.linkedin[0])}`);
  assert.equal(li[0].headers["x-restli-method"], "DELETE");
  assert.deepEqual(Object.keys(payloadOf(threadId)._deleted).sort(), ["bluesky", "linkedin", "x"]);
  assert.deepEqual(
    (await tool("listPosts", { card: threadId, stats: false })).json.posts.map((x: any) => x.status),
    ["deleted", "deleted", "deleted"]
  );
  assert.match((await tool("deletePost", { card: threadId })).text, /deleted already/);
});

await test("deletePost on Meta and TikTok: a Facebook Page's post deleted; Threads without threads_delete, Instagram and TikTok say why (delete it in the app)", async () => {
  const r = await tool("deletePost", { card: metaCard });
  assert.deepEqual(r.json.deleted, ["facebook"]);
  assert.deepEqual(fbDeletes, ["/v27.0/555_1"]);
  assert.match(r.json.notDeleted.threads, /threads_delete permission/);
  assert.match(r.json.notDeleted.instagram, /Instagram's API can't delete posts: the founder deletes it in the Instagram app/);
  assert.match(r.json.notDeleted.tiktok, /TikTok's API can't delete posts/);
  assert.equal(sent("https://graph.threads.com").length, 0);
});

await test("a post from before refs were kept: X's id read from its URL", async () => {
  co.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at) VALUES ('old-x', 'post', 'Old', '', ?, 'done', 'mcp', ?, ?)",
    JSON.stringify({
      text: "Old",
      channels: ["x"],
      _posted: { x: "https://x.com/acme_co/status/424242" }
    }),
    now,
    now
  );
  const r = await tool("deletePost", { card: "old-x", network: "x" });
  assert.deepEqual(r.json.deleted, ["x"]);
  assert.equal(sent("https://api.x.com/2/tweets/424242", "DELETE").length, 1);
});


// ---------- The security review's cases ----------

await test("B1: a scheduled post goes out only on the networks and from the accounts it was approved for: one connected later gets nothing; a replaced account sends it back", async () => {
  // LinkedIn disconnected at approval: X only
  const li = q("SELECT * FROM social_account WHERE network = 'linkedin'")[0];
  main.prepare("DELETE FROM social_account WHERE network = 'linkedin'").run();
  const id = (await tool("proposeCard", { kind: "post", title: "Only X", payload: { text: "Only X", channels: ["x", "linkedin"], scheduledAt: soon(86400_000) } })).json.card.id;
  assert.equal((await app("decideCard", { id, decision: "approve" })).isError, false);
  assert.deepEqual(payloadOf(id)._targets, { x: "1234567" });
  // LinkedIn connected afterwards (the founder posted there by hand)
  const cols = Object.keys(li);
  main.prepare(`INSERT INTO social_account (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => li[c]));
  makeDue(id);
  const t0 = tweets.length;
  const l0 = liPosts.length;
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, t0 + 1);
  assert.equal(liPosts.length, l0, "nothing on the network connected later");
  assert.equal(card(id).status, "done");
  // The X account replaced after approval: nothing goes out, back to the founder
  const id2 = (await tool("proposeCard", { kind: "post", title: "Old account", payload: { text: "From the approved account", channels: ["x"], scheduledAt: soon(86400_000) } })).json.card.id;
  await app("decideCard", { id: id2, decision: "approve" });
  main.prepare("UPDATE social_account SET account_id = '999' WHERE network = 'x'").run();
  makeDue(id2);
  const f = await fire();
  assert.equal(tweets.length, t0 + 1, "not posted from another account");
  assert.match(f[0].error, /The X account it was approved for isn't the one connected now/);
  assert.equal(card(id2).status, "pending");
  main.prepare("UPDATE social_account SET account_id = '1234567' WHERE network = 'x'").run();
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id2);
});

await test("B2: a file replaced after approval: the scheduled post goes back to the founder, nothing asked of the network", async () => {
  const id = (await tool("proposeCard", {
    kind: "post",
    title: "Video changes",
    payload: { text: "Watch", channels: ["tiktok"], video: "videos/a.mp4", tiktok: { privacy_level: "PUBLIC_TO_EVERYONE" }, scheduledAt: soon(86400_000) }
  })).json.card.id;
  assert.equal((await founderApproves({ id })).isError, false);
  assert.deepEqual(payloadOf(id)._mediaHash, { "videos/a.mp4": 'etag:"e1"' });
  r2.get(await fileKey("videos/a.mp4"))!.etag = "e2";
  makeDue(id);
  const calls = creatorInfoCalls;
  const f = await fire();
  assert.match(f[0].error, /The video changed after you approved it\. Approve again\./);
  assert.equal(creatorInfoCalls, calls, "nothing asked of TikTok");
  assert.equal(card(id).status, "pending");
  r2.get(await fileKey("videos/a.mp4"))!.etag = "e1";
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
});

await test("B3: a post cancelled between the alarm's list and its claim isn't posted", async () => {
  const id = (await tool("proposeCard", { kind: "post", title: "Race", payload: { text: "Race", channels: ["x"], scheduledAt: soon(86400_000) } })).json.card.id;
  await app("decideCard", { id, decision: "approve" });
  makeDue(id);
  // The founder's cancel lands right after the due list was read
  const racing = {
    exec(q: string, ...a: any[]) {
      const out = co.sql.exec(q, ...a);
      if (/^SELECT id FROM card WHERE kind = 'post' AND status = 'scheduled'/.test(q.trim())) co.sql.exec("UPDATE card SET status = 'rejected', result = 'Cancelled before it was posted.' WHERE id = ?", id);
      return out;
    }
  };
  const t0 = tweets.length;
  assert.deepEqual(await postDueScheduled(racing, "acme", { publisher: publisher(), site: async () => site }), []);
  assert.equal(tweets.length, t0);
  assert.equal(card(id).status, "rejected");
  // A new time in between: the claim (on the payload read) misses, nothing goes out
  const id2 = (await tool("proposeCard", { kind: "post", title: "Moved", payload: { text: "Moved", channels: ["x"], scheduledAt: soon(86400_000) } })).json.card.id;
  await app("decideCard", { id: id2, decision: "approve" });
  makeDue(id2);
  const moving = {
    exec(q: string, ...a: any[]) {
      if (/^UPDATE card SET payload = \?, status = 'sending'/.test(q.trim())) co.sql.exec("UPDATE card SET payload = json_set(payload, '$.timeZone', 'Asia/Tokyo') WHERE id = ?", id2);
      return co.sql.exec(q, ...a);
    }
  };
  await postDueScheduled(moving, "acme", { publisher: publisher(), site: async () => site });
  assert.equal(tweets.length, t0, "a payload changed since it was read isn't claimed");
  assert.equal(card(id2).status, "scheduled");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id2);
});

await test("S3 and S4: deletePost for a network a scheduled post isn't on refuses; a post going out right now isn't touched; deleting writes only _deleted", async () => {
  const id = (await tool("proposeCard", { kind: "post", title: "Single", payload: { text: "Single", channels: ["x"], scheduledAt: soon(86400_000) } })).json.card.id;
  await app("decideCard", { id, decision: "approve" });
  const r = await tool("deletePost", { card: id, network: "linkedin" });
  assert.match(r.text, /isn't for linkedin/);
  assert.equal(card(id).status, "scheduled", "still scheduled");
  co.sql.exec("UPDATE card SET status = 'sending' WHERE id = ?", id);
  assert.match((await tool("deletePost", { card: id })).text, /going out right now/);
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", id);
  // A posted card: its _posted and _refs stay as they are
  const posted = (await tool("proposeCard", { kind: "post", title: "Keep refs", payload: { text: "Keep refs", channels: ["x"] } })).json.card.id;
  await app("decideCard", { id: posted, decision: "approve" });
  const before = payloadOf(posted);
  assert.deepEqual((await tool("deletePost", { card: posted })).json.deleted, ["x"]);
  const after = payloadOf(posted);
  assert.deepEqual([after._posted, after._refs, after.text], [before._posted, before._refs, before.text]);
  assert.match(after._deleted.x, /^\d{4}-\d{2}-\d{2}T/);
});

await test("S5: X's 401 on a read is retried once with a renewed token (not marked to connect again); a company's X reads a day are capped", async () => {
  const p = payloadOf(partialId);
  co.sql.exec("DELETE FROM social_post_stats");
  let first = true;
  const orig = routes["https://api.x.com/2/tweets"];
  routes["https://api.x.com/2/tweets"] = (s) => {
    if (s.method === "GET" && first) {
      first = false;
      return Response.json({ title: "Unauthorized" }, { status: 401 });
    }
    return orig(s);
  };
  routes["https://api.x.com/2/oauth2/token"] = () => Response.json({ access_token: "xat-renewed", refresh_token: "xrt-renewed", expires_in: 7200 });
  metrics[p._refs.x[0]] = { impression_count: 5, like_count: 1, reply_count: 0, retweet_count: 0, quote_count: 0 };
  const l = await tool("listPosts", { card: partialId, network: "x" });
  assert.equal(l.json.posts[0].stats, "5 views · 1 like · 0 comments · 0 shares");
  assert.equal(sent("https://api.x.com/2/tweets?ids=").at(-1)!.headers.authorization, "Bearer xat-renewed");
  assert.equal(q("SELECT last_error FROM social_account WHERE network = 'x'")[0].last_error, null);
  routes["https://api.x.com/2/tweets"] = orig;
  // The company's reads for today used up
  co.sql.exec("DELETE FROM social_post_stats");
  main.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'x_read:c1', 500)").run(new Date().toISOString().slice(0, 10));
  const r0 = sent("https://api.x.com/2/tweets?ids=").length;
  const capped = await tool("listPosts", { card: partialId, network: "x" });
  assert.equal(sent("https://api.x.com/2/tweets?ids=").length, r0);
  assert.match(capped.json.notes.join(" "), /500 posts read today, the most a day for a company/);
  main.prepare("DELETE FROM daily_cap WHERE kind = 'x_read:c1'").run();
});

await test("nits: an impossible date is refused; a LinkedIn first comment over 1,250 characters stops the post; Facebook's reply mode is frozen at approval", async () => {
  assert.match((parseScheduledAt("2026-02-30T09:00:00Z", Date.parse("2026-01-10T00:00:00Z")) as any).error, /real time/);
  assert.match((parseScheduledAt("2026-04-31T09:00:00+02:00", Date.parse("2026-01-10T00:00:00Z")) as any).error, /real time/);
  assert.ok("at" in parseScheduledAt("2028-02-29T09:00:00Z", Date.parse("2028-01-10T00:00:00Z")), "a leap day is real");
  const long = (await tool("proposeCard", { kind: "post", title: "Long comment", payload: { text: "Hi", firstComment: "x".repeat(1251), channels: ["linkedin"] } })).json.card.id;
  const l0 = liPosts.length;
  const r = await app("decideCard", { id: long, decision: "approve" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Too long for a LinkedIn comment: 1251 of 1250/);
  assert.equal(liPosts.length, l0, "nothing posted");
  co.sql.exec("UPDATE card SET status = 'rejected' WHERE id = ?", long);
  // Facebook without commenting: the first comment joins the post; granting it later changes nothing
  main.prepare("UPDATE social_account SET scopes = 'pages_show_list,pages_manage_posts,pages_read_engagement' WHERE network = 'facebook'").run();
  const fb = (await tool("proposeCard", { kind: "post", title: "FB", payload: { text: "FB news", firstComment: "Link here", channels: ["facebook"], scheduledAt: soon(86400_000) } })).json.card.id;
  await app("decideCard", { id: fb, decision: "approve" });
  assert.equal(payloadOf(fb)._replyMode.facebook, "none");
  main.prepare("UPDATE social_account SET scopes = scopes || ',pages_manage_engagement' WHERE network = 'facebook'").run();
  makeDue(fb);
  assert.deepEqual(await fire(), []);
  assert.equal(fbPosts.at(-1)!.message, "FB news\n\nLink here");
  assert.equal(fbComments.length, 0, "no comment on top");
  main.prepare("UPDATE social_account SET scopes = 'pages_show_list,pages_manage_posts,pages_read_engagement' WHERE network = 'facebook'").run();
});

await test("Threads: the thread as replies to the post before (reply_to_id), each published; a Facebook Page comments only with pages_manage_engagement, else it all goes in the post", async () => {
  const made: Record<string, string>[] = [];
  let n = 0;
  routes["https://graph.threads.com/v1.0/"] = (s) => {
    const u = new URL(s.url);
    if (u.pathname.endsWith("/threads_publishing_limit")) return Response.json({ data: [{ quota_usage: 0, config: { quota_total: 250 } }] });
    if (s.method === "POST" && u.pathname.endsWith("/777/threads")) {
      made.push(Object.fromEntries(new URLSearchParams(s.body)));
      return Response.json({ id: String(3000 + made.length) });
    }
    if (s.method === "POST" && u.pathname.endsWith("/777/threads_publish")) {
      n++;
      return Response.json({ id: String(5000 + n) });
    }
    if (u.searchParams.get("fields") === "permalink") return Response.json({ permalink: "https://www.threads.com/@acme/post/abc" });
    return Response.json({ status: "FINISHED" });
  };
  const id = (await tool("proposeCard", { kind: "post", title: "On Threads", payload: { text: "T1", thread: ["T2"], firstComment: "T3", channels: ["threads"] } })).json.card.id;
  const r = await app("decideCard", { id, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    made.map((m) => [m.media_type, m.text, m.reply_to_id || null]),
    [
      ["TEXT", "T1", null],
      ["TEXT", "T2", "5001"],
      ["TEXT", "T3", "5002"]
    ]
  );
  assert.deepEqual(payloadOf(id)._refs.threads, ["5001", "5002", "5003"]);
  assert.equal(await replyModeOf(env, "c1", "facebook"), null);
  main.prepare("UPDATE social_account SET scopes = scopes || ',pages_manage_engagement' WHERE network = 'facebook'").run();
  assert.equal(await replyModeOf(env, "c1", "facebook"), "comment");
  assert.equal(await replyModeOf(env, "c1", "instagram"), null);
});

await test("Mastodon: the thread as replies in order (in_reply_to_id), each with ?ref=; its public counts; deleted replies first", async () => {
  const M = "https://mastodon.social";
  routes[`${M}/api/v2/instance`] = () => Response.json({ domain: "mastodon.social", configuration: { statuses: { max_characters: 500, max_media_attachments: 4, characters_reserved_per_url: 23 } } });
  const made: any[] = [];
  const gone: string[] = [];
  routes[`${M}/api/v1/statuses`] = (s) => {
    if (s.method === "DELETE") {
      gone.push(s.url.split("/").pop()!);
      return Response.json({});
    }
    if (s.method === "GET") return Response.json({ id: s.url.split("/").pop(), favourites_count: 9, replies_count: 2, reblogs_count: 4 });
    const b = JSON.parse(s.body);
    made.push({ ...b, key: s.headers["idempotency-key"] });
    const id = String(110000 + made.length);
    return Response.json({ id, url: `${M}/@acme/${id}` });
  };
  await saveAccount(env, "c1", "mastodon", { profile: { id: "109", handle: "acme@mastodon.social" }, tokens: { access: "ms-token", clientId: "ms-client" }, pds: M, grantId: "g1" });
  const id = (await tool("proposeCard", { kind: "post", title: "Toot", payload: { text: "M1", thread: ["M2"], firstComment: "M3 acme.openpolsia.app", channels: ["mastodon"] } })).json.card.id;
  const r = await app("decideCard", { id, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    made.map((m) => [m.status, m.in_reply_to_id || null, m.visibility]),
    [
      ["M1", null, "public"],
      ["M2", "110001", "public"],
      ["M3 https://acme.openpolsia.app/?ref=mastodon", "110002", "public"]
    ]
  );
  assert.ok(made.every((m) => /^[0-9a-f]{64}$/.test(m.key)), "each with an idempotency key");
  assert.notEqual(made[1].key, made[2].key);
  assert.deepEqual(payloadOf(id)._refs.mastodon, ["110001", "110002", "110003"]);
  const l = await tool("listPosts", { card: id });
  assert.equal(l.json.posts[0].stats, "9 likes · 2 comments · 4 shares");
  assert.equal(sent(`${M}/api/v1/statuses/110001`, "GET").at(-1)!.headers.authorization, undefined, "read without the token");
  const d = await tool("deletePost", { card: id });
  assert.deepEqual(d.json.deleted, ["mastodon"]);
  assert.deepEqual(gone, ["110003", "110002", "110001"]);
  assert.equal(sent(`${M}/api/v1/statuses/110003`, "DELETE")[0].headers.authorization, "Bearer ms-token");
});

await test("a LinkedIn company page: the first comment as the organization; the post deleted", async () => {
  Object.assign(env, { LINKEDIN_PAGES: "1", LINKEDIN_PAGES_CLIENT_ID: "lp-client", LINKEDIN_PAGES_CLIENT_SECRET: "lp-secret" });
  await saveAccount(env, "c1", "linkedin_page", { profile: { id: "12345", name: "Acme Inc" }, tokens: { access: "lp", expiresAt: days(50) }, grantId: "g1" });
  const id = (await tool("proposeCard", { kind: "post", title: "Page", payload: { text: "Page news", firstComment: "Link: acme.openpolsia.app", channels: ["linkedin_page"] } })).json.card.id;
  const r = await app("decideCard", { id, decision: "approve" });
  assert.equal(r.isError, false, r.text);
  assert.equal(liPosts.at(-1).author, "urn:li:organization:12345");
  const cm = liComments.at(-1)!;
  assert.deepEqual(cm.body.actor, "urn:li:organization:12345");
  assert.equal(cm.body.message.text, "Link: https://acme.openpolsia.app/?ref=linkedin_page");
  const d0 = sent("https://api.linkedin.com/rest/posts/", "DELETE").length;
  assert.deepEqual((await tool("deletePost", { card: id })).json.deleted, ["linkedin_page"]);
  assert.equal(sent("https://api.linkedin.com/rest/posts/", "DELETE").length, d0 + 1);
});

await test("S1 and S2: one summary email per alarm run for several failed posts (and a day's limit per company); a post interrupted while it went out is handed back and the founder told", async () => {
  const st = doStorage();
  const { d, waits } = makeDO(st);
  await d.ensureInit();
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "founder@example.com" });
  const due = new Date(Date.now() - 1000).toISOString();
  for (const k of ["f1", "f2", "f3"]) {
    st.sql.exec(
      "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at) VALUES (?, 'post', ?, '', ?, 'scheduled', 'mcp', ?, ?)",
      k,
      `Post ${k}`,
      JSON.stringify({ text: k, channels: ["x"], scheduledAt: due, _targets: { x: "someone-else" } }),
      now,
      now
    );
  }
  const e0 = emails.length;
  st.clearAlarm();
  await d.alarm();
  await Promise.all(waits.splice(0));
  assert.equal(emails.length, e0 + 1, "one email for the run");
  assert.equal(emails.at(-1).subject, "3 scheduled posts didn't go out");
  assert.match(emails.at(-1).text, /- Post f1[\s\S]*- Post f2[\s\S]*- Post f3/);
  // The day's limit per company (3)
  main.prepare("INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'social_email:c1', 3)").run(new Date().toISOString().slice(0, 10));
  st.sql.exec("UPDATE card SET status = 'scheduled', payload = json_set(payload, '$.scheduledAt', ?) WHERE id = 'f1'", due);
  await d.alarm();
  await Promise.all(waits.splice(0));
  assert.equal(emails.length, e0 + 1, "none over the day's limit");
  main.prepare("DELETE FROM daily_cap WHERE kind = 'social_email:c1'").run();
  // Interrupted while it went out (an eviction): a restart hands it back, with an email
  st.sql.exec("UPDATE card SET status = 'sending', payload = json_set(payload, '$._firedAt', ?) WHERE id = 'f2'", due);
  const { d: d2, waits: w2 } = makeDO(st);
  await d2.ensureInit();
  await Promise.all(w2.splice(0));
  const row = [...st.sql.exec("SELECT status, result, payload FROM card WHERE id = 'f2'")][0] as any;
  assert.equal(row.status, "pending");
  assert.match(row.result, /interrupted while it went out \([^)]*\)\. Check the accounts first/);
  assert.equal(JSON.parse(row.payload)._firedAt, undefined);
  assert.equal(emails.length, e0 + 2);
  assert.match(emails.at(-1).text, /interrupted while it went out/);
});

await test("Telegram and Discord: deletePost deletes the bot's message (deleteMessage) and the webhook's (DELETE messages/<id>); YouTube says to delete it there", async () => {
  const BOT = "123456789:" + "A".repeat(35);
  const HOOK = "B".repeat(68);
  await saveAccount(env, "c1", "telegram", { profile: { id: "-1001234567890", handle: "acmechan" }, tokens: { access: BOT }, grantId: "g1" });
  await saveAccount(env, "c1", "discord", { profile: { id: "123456789012345678", name: "hook" }, tokens: { access: JSON.stringify({ token: HOOK }) }, grantId: "g1" });
  const tg: any[] = [];
  routes["https://api.telegram.org/bot"] = (s) => {
    tg.push({ url: s.url, body: JSON.parse(s.body) });
    return Response.json({ ok: true, result: true });
  };
  routes["https://discord.com/api/webhooks/"] = () => new Response(null, { status: 204 });
  co.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, decided_at) VALUES ('chat-card', 'post', 'Chats', '', ?, 'done', 'mcp', ?, ?)",
    JSON.stringify({
      text: "Chats",
      channels: ["telegram", "discord", "youtube"],
      _posted: { telegram: "https://t.me/acmechan/42", discord: "https://discord.com/app", youtube: "https://www.youtube.com/watch?v=abc" },
      _refs: { telegram: ["42"], discord: ["223456789012345678"] }
    }),
    now,
    now
  );
  const r = await tool("deletePost", { card: "chat-card" });
  assert.deepEqual(r.json.deleted.sort(), ["discord", "telegram"]);
  assert.match(r.json.notDeleted.youtube, /delete it on YouTube|connected/);
  assert.deepEqual(tg.map((t) => [t.url, t.body]), [[`https://api.telegram.org/bot${BOT}/deleteMessage`, { chat_id: "-1001234567890", message_id: 42 }]]);
  assert.equal(sent(`https://discord.com/api/webhooks/123456789012345678/${HOOK}/messages/223456789012345678`, "DELETE").length, 1);
});

// Last: these use up some of the day's posts
main.prepare("DELETE FROM daily_cap WHERE kind LIKE 'social_posts:%'").run();
await test("a post approved twice at the same moment, and once more after: it goes out once", async () => {
  const id = (await tool("proposeCard", { kind: "post", title: "Twice", payload: { text: "Only once", channels: ["x"] } })).json.card.id;
  const n = tweets.filter((t) => t.text === "Only once").length;
  const out = await Promise.all([1, 2].map(() => founderCard(founderDeps(), id, "decide", { action: "approve" })));
  assert.deepEqual(out.map((o) => o.status).sort(), [200, 400], JSON.stringify(out.map((o) => o.body.error)));
  assert.equal((await founderCard(founderDeps(), id, "decide", { action: "approve" })).status, 400);
  assert.equal((await founderCard(founderDeps(), id, "decide", { action: "reject" })).status, 400);
  assert.equal(tweets.filter((t) => t.text === "Only once").length, n + 1);
  assert.equal(card(id).status, "done");
});

await test("the view: a post decided on its confirm page goes away with its Post button when the founder comes back; the view /mcp keeps shows it as posted on a second tap", async () => {
  const until = async (page: { text(): string }, re: RegExp) => {
    for (let t = 0; t < 200 && !re.test(page.text()); t++) await new Promise((r) => setTimeout(r, 10));
    assert.match(page.text(), re);
  };
  const rules = main.prepare("SELECT company_id, networks, user_id, created_at FROM post_rule").all() as any[];
  main.prepare("DELETE FROM post_rule").run();
  for (const [html, latest] of [[approvalsHTML, true], [approvals11HTML, false]] as const) {
    const id = (await tool("proposeCard", { kind: "post", title: "Back", payload: { text: "Seen on the page", channels: ["x"] } })).json.card.id;
    const res = await app("pendingApprovals");
    const mine = (r: any) => ({ ...r, structuredContent: { ...r.structuredContent, cards: r.structuredContent.cards.filter((c: any) => c.id === id) } });
    const before = tweets.length;
    const run = await viewInNode(html, mine(res.raw), {
      tools: { decideApproval: async (a: any) => (await app("decideCard", a)).raw, listApprovals: async () => mine((await app("pendingApprovals")).raw) },
      act: async (page) => {
        assert.ok(page.click("Post"));
        await until(page, /Confirm it on/);
        // Back without a click there: the card, its button and the link stay
        page.fire("focus");
        await new Promise((r) => setTimeout(r, 50));
        assert.match(page.text(), /Confirm it on/);
        assert.ok(page.buttons().some((b) => b.label === "Post"));
        assert.equal((await founderCard(founderDeps(), id, "decide", { action: "approve" })).status, 200);
        if (latest) {
          page.fire("focus");
          await until(page, /You're all caught up/);
        } else {
          assert.ok(page.click("Post"));
          await until(page, /✓ Posted/);
        }
        assert.ok(!page.buttons().some((b) => b.label === "Post"));
      }
    });
    assert.deepEqual(run.errors, []);
    assert.equal(tweets.length, before + 1, "posted once");
  }
  for (const r of rules) main.prepare("INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES (?, ?, ?, ?)").run(r.company_id, r.networks, r.user_id, r.created_at);
});

await test("the view: words being typed are kept when the founder comes back, and when the card turns out to be decided", async () => {
  const rules = main.prepare("SELECT company_id, networks, user_id, created_at FROM post_rule").all() as any[];
  main.prepare("DELETE FROM post_rule").run();
  const id = (await tool("proposeCard", { kind: "post", title: "Typing", payload: { text: "First words", channels: ["x"] } })).json.card.id;
  const res = await app("pendingApprovals");
  const mine = (r: any) => ({ ...r, structuredContent: { ...r.structuredContent, cards: r.structuredContent.cards.filter((c: any) => c.id === id) } });
  let lists = 0;
  const until = async (ok: () => boolean) => {
    for (let t = 0; t < 200 && !ok(); t++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok());
  };
  const run = await viewInNode(approvalsHTML, mine(res.raw), {
    tools: { decideApproval: async (a: any) => (await app("decideCard", a)).raw, listApprovals: async () => (lists++, mine((await app("pendingApprovals")).raw)) },
    act: async (page) => {
      assert.ok(page.click("Post"));
      await until(() => /Confirm it on/.test(page.text()));
      assert.ok(page.click("Edit"));
      assert.ok(page.type("My own new words"));
      page.fire("focus");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(lists, 0, "nothing is read again while they type");
      // Decided elsewhere meanwhile; Save says so and keeps the words
      assert.equal((await founderCard(founderDeps(), id, "decide", { action: "approve" })).status, 200);
      assert.ok(page.click("Save"));
      await until(() => /isn't waiting any more/.test(page.text()));
      assert.match(page.text(), /Already posted: /);
      assert.deepEqual(page.buttons().map((b) => b.label), ["Close"], "the words stay, without Post");
      assert.equal(page.words(), "My own new words");
      assert.ok(page.click("Close"));
      assert.match(page.text(), /You're all caught up/);
    }
  });
  for (const r of rules) main.prepare("INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES (?, ?, ?, ?)").run(r.company_id, r.networks, r.user_id, r.created_at);
  assert.deepEqual(run.errors, []);
  assert.equal(payloadOf(id).text, "First words");
});

/** The view with only these cards, and the time it is given to get somewhere */
const onlyCards = (ids: string[]) => (r: any) => ({ ...r, structuredContent: { ...r.structuredContent, cards: r.structuredContent.cards.filter((c: any) => ids.includes(c.id)) } });
const shows = async (ok: () => boolean, what: () => string) => {
  for (let t = 0; t < 300 && !ok(); t++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), what());
};

await test("the view: a card being carried out is looked at again until it is done, a limited number of times, in words for a person", async () => {
  for (const ends of [true, false]) {
    const id = (await tool("proposeCard", { kind: "post", title: "Run", payload: { text: "Running", channels: ["x"] } })).json.card.id;
    const mine = onlyCards([id]);
    let lists = 0;
    const run = await viewInNode(approvalsHTML, mine((await app("pendingApprovals")).raw), {
      timerMs: 15,
      tools: {
        decideApproval: async (a: any) => (await app("decideCard", a)).raw,
        listApprovals: async () => {
          if (++lists === 4 && ends) co.sql.exec("UPDATE card SET status = 'done' WHERE id = ?", id);
          return mine((await app("pendingApprovals")).raw);
        }
      },
      act: async (page) => {
        co.sql.exec("UPDATE card SET status = 'sending' WHERE id = ?", id);
        assert.ok(page.click("Post"));
        await shows(() => /Posting…$/.test(page.text()), page.text);
        assert.doesNotMatch(page.text(), /listApprovals|right now/);
        if (ends) {
          await shows(() => /You're all caught up/.test(page.text()), page.text);
          assert.doesNotMatch(page.text(), /right now/, "not said of a card that is done");
          assert.equal(lists, 4);
        } else {
          await shows(() => /This takes longer than usual\. Look again in a few minutes\./.test(page.text()), page.text);
          const most = lists;
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(lists, most, "it stops");
          assert.equal(most, 25);
          // Back later, once it is out
          co.sql.exec("UPDATE card SET status = 'done' WHERE id = ?", id);
          page.fire("focus");
          await shows(() => /You're all caught up/.test(page.text()), page.text);
        }
      }
    });
    assert.deepEqual(run.errors, []);
  }
});

await test("both views: a post marked as posted by hand, or deleted since, isn't shown as posted when Post is tapped again", async () => {
  for (const html of [approvalsHTML, approvals11HTML])
    for (const deleted of [false, true]) {
      const id = (await tool("proposeCard", { kind: "post", title: "Hand", payload: { text: "By hand", channels: ["x"] } })).json.card.id;
      const mine = onlyCards([id]);
      const res = mine((await app("pendingApprovals")).raw);
      if (deleted) co.sql.exec("UPDATE card SET status = 'done', result = 'Posted on X: https://x.com/a/status/3', payload = json_set(payload, '$._posted', json(?), '$._deleted', json(?)) WHERE id = ?", '{"x":"https://x.com/a/status/3"}', '{"x":"2026-12-01T00:00:00.000Z"}', id);
      else co.sql.exec("UPDATE card SET status = 'done', result = NULL WHERE id = ?", id);
      const said = deleted ? /It was posted, and deleted since/ : /Already marked as posted\. Nothing was done again/;
      const run = await viewInNode(html, res, {
        tools: { decideApproval: async (a: any) => (await app("decideCard", a)).raw, listApprovals: async () => mine((await app("pendingApprovals")).raw) },
        act: async (page) => {
          assert.ok(page.click("Post"));
          await shows(() => said.test(page.text()), page.text);
          await new Promise((r) => setTimeout(r, 50));
          assert.match(page.text(), said);
          assert.doesNotMatch(page.text(), /✓ Posted|View on/);
        }
      });
      assert.deepEqual(run.errors, []);
    }
});

await test("the view: words typed on a card that isn't in front are kept to copy when it is decided elsewhere", async () => {
  const rules = main.prepare("SELECT company_id, networks, user_id, created_at FROM post_rule").all() as any[];
  main.prepare("DELETE FROM post_rule").run();
  const a = crypto.randomUUID();
  co.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'decision', 'Which day?', '', '{}', 'pending', 'operator', '2020-01-01T00:00:00Z')", a);
  const b = (await tool("proposeCard", { kind: "post", title: "B", payload: { text: "In front", channels: ["x"] } })).json.card.id;
  const mine = onlyCards([a, b]);
  const run = await viewInNode(approvalsHTML, mine((await app("pendingApprovals")).raw), {
    tools: { decideApproval: async (x: any) => (await app("decideCard", x)).raw, listApprovals: async () => mine((await app("pendingApprovals")).raw) },
    act: async (page) => {
      assert.ok(page.type("My long answer"));
      assert.ok(page.click("Later"));
      assert.ok(page.click("Post"));
      await shows(() => /Confirm it on/.test(page.text()), page.text);
      co.sql.exec("UPDATE card SET status = 'approved' WHERE id = ?", a);
      page.fire("focus");
      await new Promise((r) => setTimeout(r, 100));
      assert.match(page.text(), /In front/, "the card in front stays");
      assert.ok(page.click("Later"));
      assert.match(page.text(), /isn't waiting any more/);
      assert.equal(page.words(), "My long answer");
      // (Open: the link of the post in front, still to confirm)
      assert.deepEqual(page.buttons().map((x) => x.label), ["Close", "Open"]);
      assert.ok(page.click("Close"));
      assert.match(page.text(), /In front/);
    }
  });
  for (const r of rules) main.prepare("INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES (?, ?, ?, ?)").run(r.company_id, r.networks, r.user_id, r.created_at);
  assert.deepEqual(run.errors, []);
});

/** A decision card, the oldest first; its status changed */
const askCard = (title: string, status = "pending") => {
  const id = crypto.randomUUID();
  co.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'decision', ?, '', '{}', ?, 'mcp', '2020-01-01T00:00:00Z')", id, title, status);
  return id;
};
const setStatus = (id: string, status: string) => co.sql.exec("UPDATE card SET status = ? WHERE id = ?", status, id);

await test("the view: a list asked for before a decision doesn't bring the decided card back, nor does an older result from the host", async () => {
  const a = askCard("Which day?");
  const b = askCard("Being run", "sending");
  const mine = onlyCards([a, b]);
  // (a copy each time: the view changes the list it is given)
  const text = JSON.stringify(mine((await app("pendingApprovals")).raw));
  const old = () => JSON.parse(text);
  let lists = 0;
  let release = () => {};
  const run = await viewInNode(approvalsHTML, old(), {
    timerMs: 15,
    tools: {
      decideApproval: async (x: any) => (await app("decideCard", x)).raw,
      // The first list is read before the decision and comes after it
      listApprovals: async () => {
        if (++lists === 1) return new Promise((r) => (release = () => r(old())));
        return mine((await app("pendingApprovals")).raw);
      }
    },
    act: async (page) => {
      await shows(() => lists === 1, page.text);
      assert.match(page.text(), /Which day/);
      assert.ok(page.click("Approve"));
      await shows(() => !/Which day/.test(page.text()), page.text);
      const stays = async () => {
        for (let t = 0; t < 20; t++) {
          assert.doesNotMatch(page.text(), /Which day/);
          assert.match(page.text(), /^2 of 2/, "not counted as waiting either");
          await new Promise((r) => setTimeout(r, 5));
        }
      };
      release();
      await stays();
      assert.ok(lists > 1, "asked again");
      page.result(old());
      await stays();
      assert.match(page.text(), /Being run/);
      setStatus(b, "approved");
      await shows(() => /You're all caught up/.test(page.text()), page.text);
    }
  });
  assert.deepEqual(run.errors, []);
});

await test("the view: \"takes longer than usual\" is counted anew for a second card being carried out", async () => {
  // The first one is still running at the last look, or done by then
  for (const stuck of [true, false]) {
    const a = askCard("First", "sending");
    const b = askCard("Second");
    const c = askCard("Third", "rejected");
    const mine = onlyCards([a, b, c]);
    let lists = 0;
    const run = await viewInNode(approvalsHTML, mine((await app("pendingApprovals")).raw), {
      timerMs: 15,
      tools: {
        decideApproval: async (x: any) => (await app("decideCard", x)).raw,
        listApprovals: async () => {
          if (++lists === 24 && !stuck) setStatus(a, "approved");
          return mine((await app("pendingApprovals")).raw);
        }
      },
      act: async (page) => {
        // Every text it shows from here on
        const now = async () => {
          await shows(() => /Being sent or run now…|takes longer/.test(page.text()), page.text);
          assert.doesNotMatch(page.text(), /takes longer/, "not at once");
        };
        if (stuck) {
          await shows(() => /takes longer than usual/.test(page.text()), page.text);
          setStatus(a, "approved");
          setStatus(b, "sending");
          assert.ok(page.click("Later"));
          assert.ok(page.click("Approve"));
          await now();
          assert.match(page.text(), /Second/);
        } else {
          await shows(() => lists === 24 && /Second/.test(page.text()), page.text);
          // The last one decided: the list is read anew, with one that runs
          setStatus(c, "sending");
          assert.ok(page.click("Approve"));
          await now();
          assert.match(page.text(), /Third/);
        }
      }
    });
    assert.deepEqual(run.errors, []);
    for (const id of [a, b, c]) setStatus(id, "rejected");
  }
});

await test("the view: at the last look at a running card, a text box typed in stays as it is", async () => {
  const a = askCard("Your words?");
  const b = askCard("Runs on", "sending");
  const mine = onlyCards([a, b]);
  let lists = 0;
  const run = await viewInNode(approvalsHTML, mine((await app("pendingApprovals")).raw), {
    timerMs: 15,
    tools: { listApprovals: async () => (lists++, mine((await app("pendingApprovals")).raw)) },
    act: async (page) => {
      assert.ok(page.type("Half a sent"));
      await shows(() => lists === 24, () => String(lists));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(lists, 24);
      assert.ok(page.typing(), "not drawn again");
      assert.equal(page.words(), "Half a sent");
      assert.ok(page.click("Later"));
      assert.match(page.text(), /takes longer than usual/);
    }
  });
  assert.deepEqual(run.errors, []);
  for (const id of [a, b]) setStatus(id, "rejected");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
