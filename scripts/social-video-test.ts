// Checks for a post's video on every network that takes one
// (src/capabilities/social/social-video.ts, the networks' own steps,
// src/platform/cards.ts stepUploads): node scripts/check.mjs social.
// D1 on Node's SQLite, the real publisher, every network and the compressor
// mocked. Each step here is a call of its own with a new publisher, so every
// upload below also survives a restart between any two steps.
// - X: 839 MB with Premium in parts of 8 MB, all bytes once and in order;
//   a part refused and sent again, an upload X lost started over; without
//   Premium made smaller first, over 20 minutes refused before approval.
// - LinkedIn, Bluesky, YouTube, Pinterest, a Facebook Page, Instagram,
//   Telegram: the video there, the post with it.
// - A scheduled post uploads ahead of its time and posts at its time; a new
//   time starts over; unscheduled or cancelled drops the upload.
// - One network that fails says why, the others post; a file replaced after
//   the approval stops; no upload address on the card.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany } from "./app-fakes";
import { founderCard, type FounderCardDeps } from "../src/platform/founder-cards";
import { nextScheduledPostAt, nextUploadAt, postDueScheduled, reschedulePost, stepUploads } from "../src/platform/cards";
import { saveAccount, socialPublisher } from "../src/capabilities/social/social";
import { META_SCOPES, handleMetaMedia, metaTiming } from "../src/capabilities/social/social-meta";
import type { PressJob, PressStatus } from "../src/capabilities/social/video-press";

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
const MB = 1024 * 1024;

// ---------- D1, the company, its files ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? (col ? r[col] : { ...r }) : null;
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
const migrate = (m: string) => main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
migrate("0001_auth");
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, active INTEGER, created_at TEXT)`);
main.exec(`CREATE TABLE eval_company (id TEXT PRIMARY KEY)`);
for (const m of ["0013_daily_caps", "0038_mcp", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team"]) migrate(m);
const DB = d1(main);
const now = new Date().toISOString();
main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'u1', 'founder@example.com', 1, ?, ?)`).run(now, now);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', ?)`).run(now);

const box = (type: string, ...body: Uint8Array[]) => {
  const len = 8 + body.reduce((n, b) => n + b.length, 0);
  const b = new Uint8Array(len);
  new DataView(b.buffer).setUint32(0, len);
  b.set(new TextEncoder().encode(type), 4);
  let o = 8;
  for (const x of body) {
    b.set(x, o);
    o += x.length;
  }
  return b;
};
/** An MP4's start: its length, size as shown and codec; the rest is content */
function mp4Head(seconds: number, codec = "avc1", w = 1080, h = 1920): Uint8Array {
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(12, 1000);
  new DataView(mvhd.buffer).setUint32(16, seconds * 1000);
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(76, w * 65536);
  new DataView(tkhd.buffer).setUint32(80, h * 65536);
  const stsd = new Uint8Array(40);
  stsd[7] = 1;
  stsd.set(new TextEncoder().encode(codec), 12);
  const top = [box("ftyp", new TextEncoder().encode("isom0000")), box("moov", box("mvhd", mvhd), box("trak", box("tkhd", tkhd), box("mdia", box("minf", box("stbl", box("stsd", stsd))))))];
  return box("free", ...top).slice(8);
}
/** A file of any size without holding it: its start, then each byte says
 *  which megabyte it is in (read back by the mocked networks) */
type Obj = { head: Uint8Array; size: number; etag: string; type: string };
const objects = new Map<string, Obj>();
const byteAt = (o: number) => Math.floor(o / MB) % 251;
function bytesOf(o: Obj, from: number, len: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.max(0, Math.min(len, o.size - from)));
  for (let p = 0; p < out.length; ) {
    const end = Math.min(out.length, (Math.floor((from + p) / MB) + 1) * MB - from);
    out.fill(byteAt(from + p), p, end);
    p = end;
  }
  if (from < o.head.length) out.set(o.head.subarray(from, Math.min(o.head.length, from + out.length)));
  return out;
}
let largestRead = 0;
const FILES = {
  head: async (key: string) => {
    const o = objects.get(key);
    return o ? { key, size: o.size, uploaded: new Date(0), httpEtag: `"${o.etag}"`, httpMetadata: { contentType: o.type } } : null;
  },
  get: async (key: string, opts?: any) => {
    const o = objects.get(key);
    if (!o) return null;
    const { offset = 0, length = o.size } = opts?.range || {};
    largestRead = Math.max(largestRead, length);
    return { key, size: o.size, uploaded: new Date(0), httpEtag: `"${o.etag}"`, httpMetadata: { contentType: o.type }, range: opts?.range, body: new Response(bytesOf(o, offset, length)).body! };
  }
};
const file = (name: string, size: number, seconds: number, o: { codec?: string; type?: string; etag?: string } = {}) =>
  objects.set(`c1/files/${name}`, { head: mp4Head(seconds, o.codec), size, etag: o.etag || name, type: o.type || "video/mp4" });

const env: any = {
  DB, FILES, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  LINKEDIN_CLIENT_ID: "li", LINKEDIN_CLIENT_SECRET: "li", X_CLIENT_ID: "x", X_CLIENT_SECRET: "x",
  INSTAGRAM_LOGIN_CONFIG_ID: "ig", META_APP_ID: "fb", META_APP_SECRET: "fb", THREADS_APP_ID: "th", THREADS_APP_SECRET: "th",
  YOUTUBE_CLIENT_ID: "yt", YOUTUBE_CLIENT_SECRET: "yt", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g", PINTEREST_CLIENT_ID: "pin", PINTEREST_CLIENT_SECRET: "pin"
};
env.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ mcpAccountNote: async () => {} }) };
const co = fakeCompany({ companyId: "c1" });
const site = { slug: "acme", sitesDomain: "openpolsia.app" };
const post = () => ({ publisher: socialPublisher(env, async () => "c1"), site: async () => site });
const deps = (): FounderCardDeps => ({ sender: { sql: co.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme", mailDryRun: true, db: DB, companyId: "c1" } as any, site: async () => site, actions: () => ({}), publisher: post().publisher });

let n = 0;
function card(payload: Record<string, unknown>): string {
  main.exec("DELETE FROM daily_cap");
  const id = `k${++n}`;
  co.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'post', 'Video', '', ?, 'pending', 'mcp', ?)", id, JSON.stringify({ text: "Watch this", ...payload }), now);
  return id;
}
const row = (id: string) => [...co.sql.exec("SELECT * FROM card WHERE id = ?", id)][0] as any;
const uploads = (id: string) => [...co.sql.exec("SELECT * FROM post_upload WHERE card_id = ?", id)].map((r: any) => ({ ...r, state: JSON.parse(r.state) }));
const approve = async (id: string) => {
  const r: any = await founderCard(deps(), id, "decide", { action: "approve" });
  return { status: r.status as number, error: String(r.body.error || "") };
};
/** The alarm, one step at a time, its waits skipped, until the uploads are over */
async function upload(id: string, max = 400): Promise<number> {
  for (let i = 0; i < max; i++) {
    if (!uploads(id).some((u) => u.next_at !== null)) return i;
    co.sql.exec("UPDATE post_upload SET next_at = 0 WHERE next_at IS NOT NULL");
    await stepUploads(co.sql, post(), 0);
  }
  throw new Error("still uploading: " + JSON.stringify(uploads(id)));
}
const fire = (at = Date.now() + 1000) => postDueScheduled(co.sql, "acme", post(), at);
async function approveAndPost(payload: Record<string, unknown>) {
  const id = card(payload);
  const r = await approve(id);
  assert.equal(r.status, 200, r.error);
  assert.equal(row(id).status, "scheduled");
  const steps = await upload(id);
  const failures = await fire();
  assert.equal(uploads(id).length, 0, "nothing of the upload is kept");
  return { id, steps, failures, card: row(id) };
}

// ---------- The networks, mocked ----------

type Seen = { url: string; method: string; headers: Headers; body: any };
let seen: Seen[] = [];
let routes: [string, (s: Seen) => Response | Promise<Response>][] = [];
const on = (prefix: string, f: (s: Seen) => Response | Promise<Response>) => void (routes = [[prefix, f], ...routes.filter(([p]) => p !== prefix)]);
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  let body = init.body;
  if (body instanceof ReadableStream) body = new Uint8Array(await new Response(body).arrayBuffer());
  if (body instanceof URLSearchParams) body = String(body);
  const s = { url, method: init.method || "GET", headers: new Headers(init.headers), body };
  seen.push({ ...s, body: body instanceof Uint8Array ? body.length : body });
  const r = routes.filter(([p]) => url.startsWith(p)).sort((a, b) => b[0].length - a[0].length)[0];
  return r ? r[1](s) : new Response("not mocked: " + url, { status: 599 });
}) as typeof fetch;
const sent = (prefix: string, method?: string) => seen.filter((s) => s.url.startsWith(prefix) && (!method || s.method === method));

// X: an upload is whole when every part came once, in place
let premium: string | null = "Premium";
let xUploads: { id: string; total: number; type: string; parts: Map<number, number>; final: boolean; checks: number }[] = [];
/** Parts X got a second time (it takes the same one again) */
let again = 0;
let xAppend: (seg: number) => number | null = () => null;
const tweets: any[] = [];
let checkByte = (_o: number, b: number, at: number) => assert.equal(b, byteAt(at), "the part's own bytes");
on("https://api.x.com/2/users/me", () => Response.json({ data: { id: "1", ...(premium ? { subscription_type: premium } : {}) } }));
on("https://api.x.com/2/media/upload", async (s) => {
  const u = new URL(s.url);
  if (u.pathname.endsWith("/initialize")) {
    const b = JSON.parse(s.body);
    assert.equal(b.media_category, "tweet_video");
    const up = { id: String(7000 + xUploads.length), total: b.total_bytes, type: b.media_type, parts: new Map(), final: false, checks: 0 };
    xUploads.push(up);
    return Response.json({ data: { id: up.id } });
  }
  const id = u.searchParams.get("media_id") || u.pathname.split("/").at(-2)!;
  const up = xUploads.find((x) => x.id === id)!;
  if (u.pathname.endsWith("/append")) {
    const seg = Number(s.body.get("segment_index"));
    const refuse = xAppend(seg);
    if (refuse) return new Response("{}", { status: refuse });
    const media = s.body.get("media") as Blob;
    assert.ok(media.size <= 8 * MB);
    again += up.parts.has(seg) ? 1 : 0;
    if (seg) checkByte(seg, new Uint8Array(await media.slice(0, 1).arrayBuffer())[0], seg * 8 * MB);
    up.parts.set(seg, media.size);
    return Response.json({ data: { expires_at: 1 } });
  }
  if (u.pathname.endsWith("/finalize")) {
    up.final = true;
    return Response.json({ data: { id, processing_info: { state: "pending", check_after_secs: 1 } } });
  }
  return Response.json({ data: { id, processing_info: { state: ++up.checks > 1 ? "succeeded" : "in_progress", check_after_secs: 1 } } });
});
on("https://api.x.com/2/tweets", (s) => {
  tweets.push(JSON.parse(s.body));
  return Response.json({ data: { id: String(9000 + tweets.length) } }, { status: 201 });
});
const whole = (up: (typeof xUploads)[number]) => {
  assert.equal([...up.parts.values()].reduce((a, b) => a + b, 0), up.total, "every byte");
  assert.deepEqual([...up.parts.keys()].sort((a, b) => a - b), Array.from({ length: Math.ceil(up.total / (8 * MB)) }, (_, i) => i), "every part");
  assert.ok(up.final);
};

const days = (d: number) => Date.now() + d * 86400_000;
const PDS = "https://bsky.example";
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const add = (network: any, o: any) => saveAccount(env, "c1", network, { grantId: "", connectedBy: "u1", ...o });
await add("x", { profile: { id: "1", handle: "acme" }, tokens: { access: "xat", refresh: "xrt", expiresAt: days(1), scopes: "tweet.read tweet.write users.read offline.access media.write" } });
await add("linkedin", { profile: { id: "AbC", name: "Jane" }, tokens: { access: "li", expiresAt: days(50) } });
await add("bluesky", { profile: { id: DID, handle: "acme.bsky.social" }, tokens: { access: "abcd-efgh-ijkl-mnop" }, pds: PDS });
await add("youtube", { profile: { id: "UCabcdefghijklmnopqrstuv", handle: "acme", ownerId: "UCabcdefghijklmnopqrstuv" }, tokens: { access: "yt", refresh: "ytr", expiresAt: days(1) } });
await add("pinterest", { profile: { id: "549755885175", name: "Board", ownerId: "1" }, tokens: { access: "pin", refresh: "pinr", expiresAt: days(1) } });
await add("facebook", { profile: { id: "555", name: "Acme Page", ownerId: "5551" }, tokens: { access: "fb-page", scopes: "pages_show_list,pages_manage_posts,pages_read_engagement" } });
await add("instagram", { profile: { id: "888", handle: "acme", ownerId: "8881" }, tokens: { access: "ig", expiresAt: days(50), scopes: META_SCOPES.instagram } });

// ---------- X ----------

const PHONE = 838_901_885;
file("videos/phone.mp4", PHONE, 600);
file("videos/clip.mp4", 20 * MB, 30);

await test("X with Premium: 839 MB in parts of 8 MB, every byte once, never more than a part read; the card waits, says how far it is, and the post goes out once with the video", async () => {
  largestRead = 0;
  const id = card({ media: ["videos/phone.mp4"], channels: ["x"] });
  assert.deepEqual(await approve(id), { status: 200, error: "" });
  assert.equal(row(id).status, "scheduled");
  assert.equal(tweets.length, 0);
  assert.equal(nextScheduledPostAt(co.sql), null, "it doesn't post before its video is there");
  assert.ok(nextUploadAt(co.sql)! <= Date.now());
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, 0, "not even when the alarm asks");
  for (let i = 0; i < 54; i++) {
    co.sql.exec("UPDATE post_upload SET next_at = 0");
    await stepUploads(co.sql, post(), 0);
  }
  assert.match(row(id).result, /\nX: uploading the video, 50%$/);
  assert.doesNotMatch(JSON.stringify(row(id)), /7000/, "nothing of the upload on the card");
  await upload(id);
  assert.match(row(id).result, /X: the video is ready$/);
  whole(xUploads[0]);
  assert.equal(again, 0, "every part once");
  assert.equal(xUploads.length, 1);
  assert.equal(xUploads[0].total, PHONE);
  assert.ok(largestRead <= 8 * MB, `read ${largestRead}`);
  assert.deepEqual(await fire(), []);
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, 1);
  assert.deepEqual(tweets[0].media, { media_ids: ["7000"] });
  assert.equal(row(id).status, "done");
  assert.match(row(id).result, /Posted on X/);
});

await test("X: a part refused (503) is sent again; an upload X lost (404) starts over; the video in payload.video goes too", async () => {
  xUploads = [];
  let busy = 2;
  xAppend = (seg) => (seg === 1 && busy-- > 0 ? 503 : null);
  await approveAndPost({ media: ["videos/clip.mp4"], channels: ["x"] });
  assert.equal(xUploads.length, 1);
  whole(xUploads[0]);
  assert.equal(again, 0, "no part twice");
  xUploads = [];
  let lost = 1;
  xAppend = (seg) => (seg === 2 && lost-- > 0 ? 404 : null);
  const t = tweets.length;
  await approveAndPost({ video: "videos/clip.mp4", channels: ["x"] });
  xAppend = () => null;
  assert.equal(xUploads.length, 2);
  whole(xUploads[1]);
  assert.deepEqual(tweets.slice(t).map((x) => x.media), [{ media_ids: ["7001"] }]);
});

await test("X that keeps refusing: back to the founder with the reason, nothing posted", async () => {
  xAppend = () => 503;
  const t = tweets.length;
  const r = await approveAndPost({ media: ["videos/clip.mp4"], channels: ["x"] });
  xAppend = () => null;
  assert.equal(r.card.status, "pending");
  assert.match(r.card.result, /X didn't take the video \(503\)/);
  assert.equal(r.failures.length, 1);
  assert.equal(tweets.length, t);
});

// The compressor: works a while, then its result is in the bucket
let jobs: PressJob[] = [];
let pressAnswer: (job: PressJob) => PressStatus = (job) => {
  const key = `mcp-large/c1/press/${jobs.length}`;
  objects.set(key, { head: mp4Head(600, "avc1", 720, 1280), size: 30 * MB, etag: key, type: "video/mp4" });
  return { state: "done", key, size: 30 * MB, etag: `"${key}"`, width: 720, height: 1280, seconds: Number(job.size) ? 600 : 0 };
};
const press = {
  idFromName: (s: string) => s,
  get: () => ({ begin: async (job: PressJob) => (jobs.push(job), { state: "working", part: 0.3 }), status: async () => pressAnswer(jobs.at(-1)!) })
};

await test("X without Premium: over 500 MB it is made smaller first, the same length, and that copy is posted; over 20 minutes is refused at the approval; without a compressor the size is", async () => {
  premium = "None";
  xUploads = [];
  const refused = await approve(card({ media: ["videos/phone.mp4"], channels: ["x"] }));
  assert.match(refused.error, /phone\.mp4 is 839 MB: X takes videos up to 500 MB without X Premium/);
  env.VIDEO_PRESS = press;
  const r = await approveAndPost({ media: ["videos/phone.mp4"], channels: ["x"] });
  assert.equal(r.card.status, "done", r.card.result);
  assert.deepEqual(jobs.map((j) => [j.key, j.size, j.maxBytes]), [["c1/files/videos/phone.mp4", PHONE, 500_000_000]]);
  assert.equal(xUploads.length, 1);
  assert.equal(xUploads[0].total, 30 * MB);
  whole(xUploads[0]);
  file("videos/long.mp4", 100 * MB, 25 * 60);
  const from = seen.length;
  assert.match((await approve(card({ media: ["videos/long.mp4"], channels: ["x"] }))).error, /long\.mp4 is 25 minutes: X takes videos up to 20 minutes without X Premium/);
  assert.deepEqual(seen.slice(from).filter((s) => s.method !== "GET"), [], "nothing sent");
  // A phone's own codec (HEVC) isn't one X reads: made H.264, also when it is small
  file("videos/hevc.mov", 10 * MB, 20, { codec: "hvc1", type: "video/quicktime" });
  jobs = [];
  await approveAndPost({ media: ["videos/hevc.mov"], channels: ["x"] });
  assert.equal(jobs.length, 1);
  premium = "Premium";
});

await test("the compressor can't: the founder hears it, nothing is posted", async () => {
  premium = null;
  const before = pressAnswer;
  pressAnswer = () => ({ state: "failed", error: "The video couldn't be read: check that it plays, or use an MP4 with H.264." });
  const t = tweets.length;
  const r = await approveAndPost({ media: ["videos/phone.mp4"], channels: ["x"] });
  pressAnswer = before;
  premium = "Premium";
  assert.match(r.card.result, /The video couldn't be read/);
  assert.equal(r.card.status, "pending");
  assert.equal(tweets.length, t);
});

// ---------- The others ----------

await test("LinkedIn: each part to the address it gives, the parts' tags in order, finalized, and the post once it is processed", async () => {
  const size = 20 * MB;
  const P = 4 * MB;
  let checks = 0;
  const got: number[] = [];
  on("https://api.linkedin.com/rest/videos", (s) => {
    if (s.url.endsWith("initializeUpload")) {
      const b = JSON.parse(s.body).initializeUploadRequest;
      assert.deepEqual([b.owner, b.fileSizeBytes], ["urn:li:person:AbC", size]);
      return Response.json({ value: { video: "urn:li:video:V1", uploadToken: "", uploadInstructions: Array.from({ length: 5 }, (_, i) => ({ uploadUrl: `https://www.linkedin.com/dms-uploads/p${i}`, firstByte: i * P, lastByte: (i + 1) * P - 1 })) } });
    }
    if (s.url.endsWith("finalizeUpload")) {
      assert.deepEqual(JSON.parse(s.body).finalizeUploadRequest.uploadedPartIds, ["t0", "t1", "t2", "t3", "t4"]);
      return new Response(null, { status: 200 });
    }
    return Response.json({ status: ++checks > 1 ? "AVAILABLE" : "PROCESSING" });
  });
  on("https://www.linkedin.com/dms-uploads/", (s) => {
    const i = Number(s.url.at(-1));
    assert.equal(s.body.length, P);
    if (i) assert.equal(s.body[0], byteAt(i * P));
    got.push(i);
    return new Response(null, { status: 200, headers: { etag: `"t${i}"` } });
  });
  const posts: any[] = [];
  on("https://api.linkedin.com/rest/posts", (s) => {
    posts.push(JSON.parse(s.body));
    return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:71" } });
  });
  const r = await approveAndPost({ media: ["videos/clip.mp4"], channels: ["linkedin"] });
  assert.equal(r.card.status, "done", r.card.result);
  assert.deepEqual(got.sort(), [0, 1, 2, 3, 4]);
  assert.equal(posts[0].content.media.id, "urn:li:video:V1");
});

await test("Bluesky: the whole file to its video service in one stream, then the job until its blob is there; the post embeds it with its shape and alt text", async () => {
  const blob = { $type: "blob", ref: { $link: "bafkreiabcdefgh" }, mimeType: "video/mp4", size: 20 * MB };
  on(`${PDS}/xrpc/com.atproto.server.createSession`, () => Response.json({ accessJwt: `h.${Buffer.from(JSON.stringify({ scope: "com.atproto.appPass" })).toString("base64url")}.s`, did: DID, handle: "acme.bsky.social" }));
  on(`${PDS}/xrpc/com.atproto.server.getServiceAuth`, (s) => {
    assert.equal(new URL(s.url).searchParams.get("aud"), "did:web:bsky.example");
    return Response.json({ token: "service" });
  });
  on("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo", (s) => {
    assert.equal(s.headers.get("authorization"), "Bearer service");
    assert.equal(s.body.length, 20 * MB);
    return Response.json({ jobId: "j1", state: "JOB_STATE_CREATED" });
  });
  let asks = 0;
  on("https://video.bsky.app/xrpc/app.bsky.video.getJobStatus", () => Response.json({ jobStatus: { jobId: "j1", state: ++asks > 1 ? "JOB_STATE_COMPLETED" : "JOB_STATE_ENCODING", progress: 40, ...(asks > 1 ? { blob } : {}) } }));
  let record: any;
  on(`${PDS}/xrpc/com.atproto.repo.createRecord`, (s) => {
    record = JSON.parse(s.body).record;
    return Response.json({ uri: `at://${DID}/app.bsky.feed.post/3k`, cid: "bafyreia" });
  });
  largestRead = 0;
  const r = await approveAndPost({ media: ["videos/clip.mp4"], alt: ["A clip"], channels: ["bluesky"] });
  assert.equal(r.card.status, "done", r.card.result);
  assert.deepEqual(record.embed, { $type: "app.bsky.embed.video", video: blob, alt: "A clip", aspectRatio: { width: 1080, height: 1920 } });
  assert.ok(largestRead <= 4 * MB, "never read whole");
  assert.equal(sent("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo").length, 1);
});

await test("YouTube: a large file goes ahead in its session's parts, all but the last; the approval's own step ends it with the video's link", async () => {
  file("videos/tall.mp4", 100 * MB, 300);
  let have = 0;
  on("https://www.googleapis.com/upload/youtube/v3/videos", (s) => {
    if (s.method === "POST") return new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=secret-session" } });
    const m = s.headers.get("content-range")!.match(/^bytes (\d+)-(\d+)\/(\d+)$/)!;
    assert.equal(Number(m[1]), have, "from where it was");
    have = Number(m[2]) + 1;
    return have === 100 * MB ? Response.json({ id: "dQw4w9WgXcQ", status: { privacyStatus: "public" } }) : new Response(null, { status: 308, headers: { range: `bytes=0-${have - 1}` } });
  });
  const id = card({ video: "videos/tall.mp4", channels: ["youtube"], youtube: { privacyStatus: "public", title: "Tall" } });
  assert.deepEqual(await approve(id), { status: 200, error: "" });
  await upload(id);
  assert.ok(have > 90 * MB && have < 100 * MB, "the video isn't on YouTube before the post's time");
  assert.doesNotMatch(row(id).payload + row(id).result, /secret-session/);
  await fire();
  assert.equal(have, 100 * MB);
  assert.match(row(id).result, /dQw4w9WgXcQ/);
  assert.equal(row(id).status, "done");
});

await test("Pinterest: registered, sent with its own fields, processed, then the Pin of that video", async () => {
  let checks = 0;
  on("https://api.pinterest.com/v5/media", (s) => (s.method === "POST" ? Response.json({ media_id: "12345", upload_url: "https://pinterest-media-upload.s3-accelerate.amazonaws.com/", upload_parameters: { key: "uploads/1", policy: "p" } }, { status: 201 }) : Response.json({ status: ++checks > 1 ? "succeeded" : "processing" })));
  let form = 0;
  on("https://pinterest-media-upload.s3-accelerate.amazonaws.com/", (s) => {
    assert.equal(s.headers.get("authorization"), null, "no token of ours to S3");
    form = s.body.length;
    return new Response(null, { status: 204 });
  });
  let pin: any;
  on("https://api.pinterest.com/v5/pins", (s) => ((pin = JSON.parse(s.body)), Response.json({ id: "813744226420795884" }, { status: 201 })));
  const r = await approveAndPost({ media: ["videos/clip.mp4"], channels: ["pinterest"] });
  assert.equal(r.card.status, "done", r.card.result);
  assert.ok(form > 20 * MB && form < 20 * MB + 5000);
  assert.deepEqual([pin.media_source.source_type, pin.media_source.media_id], ["video_id", "12345"]);
});

await test("a Facebook Page and Instagram fetch the video from our link: a small one at the approval, the compressed copy when it was too large, and only this company's copies", async () => {
  metaTiming.sleep = async () => {};
  const links: string[] = [];
  on("https://graph.facebook.com/", (s) => {
    if (s.url.includes("/555/videos")) {
      const b = new URLSearchParams(s.body);
      assert.equal(b.get("description"), "Watch this");
      links.push(b.get("file_url")!);
      return Response.json({ id: "4242" });
    }
    if (s.url.includes("/888/media_publish")) return Response.json({ id: "178" });
    if (s.url.includes("/888/media")) {
      links.push(new URLSearchParams(s.body).get("video_url")!);
      return Response.json({ id: "991" });
    }
    if (s.url.includes("/991")) return Response.json({ status_code: "FINISHED", id: "991" });
    return Response.json({ id: "1", permalink: "https://www.instagram.com/reel/abc/" });
  });
  on("https://graph.instagram.com/", (s) => routes.find(([p]) => p === "https://graph.facebook.com/")![1](s));
  // An iPhone's .m4v is an MP4, never sent as a photo
  file("videos/clip.m4v", 20 * MB, 30, { type: "video/x-m4v" });
  const m4v = card({ media: ["videos/clip.m4v"], channels: ["facebook"] });
  assert.deepEqual(await approve(m4v), { status: 200, error: "" });
  assert.equal(row(m4v).status, "done", row(m4v).result);
  const got = await handleMetaMedia(new Request(links[0], { method: "HEAD" }), env, new URL(links.pop()!));
  assert.deepEqual([got.status, got.headers.get("content-type")], [200, "video/mp4"]);
  const small = card({ media: ["videos/clip.mp4"], channels: ["facebook"] });
  assert.deepEqual(await approve(small), { status: 200, error: "" });
  assert.equal(row(small).status, "done", row(small).result);
  jobs = [];
  const r = await approveAndPost({ media: ["videos/phone.mp4"], channels: ["instagram"] });
  assert.equal(r.card.status, "done", r.card.result);
  assert.equal(jobs[0].maxBytes, 300_000_000);
  const size = async (l: string) => (await handleMetaMedia(new Request(l, { method: "HEAD" }), env, new URL(l))).headers.get("content-length");
  assert.equal(await size(links[0]), String(20 * MB), "the file itself");
  assert.equal(await size(links[1]), String(30 * MB), "the compressed copy");
});

// ---------- Scheduling, and what goes wrong ----------

await test("a scheduled video goes up from 4 hours ahead and is posted at its time; a new time starts it over; unscheduling drops it", async () => {
  xUploads = [];
  const t = tweets.length;
  const at = Date.now() + 10 * 3600_000;
  const id = card({ media: ["videos/clip.mp4"], channels: ["x"], scheduledAt: new Date(at).toISOString(), timeZone: "Europe/Amsterdam" });
  assert.deepEqual(await approve(id), { status: 200, error: "" });
  assert.ok(Math.abs(nextUploadAt(co.sql)! - (at - 4 * 3600_000)) < 5000);
  await stepUploads(co.sql, post(), 0);
  assert.equal(xUploads.length, 0, "not yet");
  await upload(id);
  assert.equal(xUploads.length, 1);
  assert.equal(nextScheduledPostAt(co.sql), Date.parse(JSON.parse(row(id).payload).scheduledAt));
  assert.deepEqual(await fire(), []);
  assert.equal(tweets.length, t, "not before its time");
  const later = Date.now() + 48 * 3600_000;
  assert.ok(!("error" in reschedulePost(co.sql, "acme", id, new Date(later).toISOString())));
  assert.ok(Math.abs(nextUploadAt(co.sql)! - (later - 4 * 3600_000)) < 5000, "X keeps an upload a day: from the start for the new time");
  await fire(later + 1000);
  assert.equal(tweets.length, t, "its video isn't there yet");
  await upload(id);
  assert.equal(xUploads.length, 2);
  assert.deepEqual(await fire(later + 1000), []);
  assert.deepEqual(tweets.slice(t).map((x) => x.media.media_ids), [[xUploads[1].id]]);
  const off = card({ media: ["videos/clip.mp4"], channels: ["x"] });
  await approve(off);
  reschedulePost(co.sql, "acme", off, null);
  assert.equal(row(off).status, "pending");
  assert.equal(JSON.parse(row(off).payload)._upload, undefined);
  await stepUploads(co.sql, post(), 0);
  assert.equal(uploads(off).length, 0);
  assert.equal(xUploads.length, 2);
});

await test("several networks: the post waits for all their videos; one that fails says why, the others post, and approving again posts only there", async () => {
  xUploads = [];
  on("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo", () => Response.json({ jobId: "j2", state: "JOB_STATE_FAILED", error: "daily limit reached" }, { status: 400 }));
  const t = tweets.length;
  const r = await approveAndPost({ media: ["videos/clip.mp4"], channels: ["x", "bluesky"] });
  assert.equal(tweets.length, t + 1);
  assert.match(r.card.result, /^After its video was uploaded:\nPosted on X: [^\n]+\nNot posted: .*Bluesky account reached its limit of videos/);
  assert.equal(r.card.status, "pending");
  on("https://video.bsky.app/xrpc/app.bsky.video.uploadVideo", () => Response.json({ jobId: "j1", state: "JOB_STATE_CREATED" }));
  assert.deepEqual(await approve(r.id), { status: 200, error: "" });
  assert.deepEqual(uploads(r.id).map((u) => u.channel), ["bluesky"]);
  await upload(r.id);
  await fire();
  assert.equal(row(r.id).status, "done", row(r.id).result);
  assert.equal(tweets.length, t + 1, "X only once");
});

await test("a file replaced while it goes up stops there; an account changed meanwhile too", async () => {
  const t = tweets.length;
  for (const change of [() => file("videos/clip.mp4", 20 * MB, 30, { etag: "other" }), () => main.exec("UPDATE social_account SET account_id = '2' WHERE network = 'x'")]) {
    const id = card({ media: ["videos/clip.mp4"], channels: ["x"] });
    await approve(id);
    co.sql.exec("UPDATE post_upload SET next_at = 0");
    await stepUploads(co.sql, post(), 0);
    change();
    await upload(id);
    await fire();
    assert.equal(row(id).status, "pending");
    assert.match(row(id).result, /video changed after you approved it|isn't the one connected now/);
  }
  main.exec("UPDATE social_account SET account_id = '1' WHERE network = 'x'");
  assert.equal(tweets.length, t);
});

const past = (at: number) => at + 1000;
const inTwoHours = () => Date.now() + 2 * 3600_000;
await test("an upload belongs to its approval: unscheduled and approved again with an image, or without media, the old video never goes out", async () => {
  file("videos/clip.mp4", 20 * MB, 30, { etag: "v1" });
  objects.set("c1/files/img.png", { head: new Uint8Array(8), size: 1000, etag: "img", type: "image/png" });
  on("https://upload.twitter.com", () => Response.json({ media_id_string: "555" }));
  for (const media of [["img.png"], undefined]) {
    const at = inTwoHours();
    const id = card({ media: ["videos/clip.mp4"], channels: ["x"], scheduledAt: new Date(at).toISOString() });
    assert.equal((await approve(id)).error, "");
    await upload(id);
    const [old] = uploads(id);
    assert.equal(old.state.phase, "ok");
    reschedulePost(co.sql, "acme", id, null);
    assert.equal(uploads(id).length, 0, "gone with its approval");
    // Even with a row left behind
    co.sql.exec("INSERT INTO post_upload (card_id, channel, state, start, next_at) VALUES (?, 'x', ?, ?, NULL)", id, JSON.stringify(old.state), JSON.stringify(old.state));
    const { media: _m, ...rest } = JSON.parse(row(id).payload);
    co.sql.exec("UPDATE card SET payload = ? WHERE id = ?", JSON.stringify({ ...rest, ...(media ? { media } : {}), scheduledAt: new Date(at).toISOString() }), id);
    assert.equal((await approve(id)).error, "");
    assert.equal(uploads(id).length, 0);
    const t = tweets.length;
    await fire(past(at));
    for (const x of tweets.slice(t)) assert.notDeepEqual(x.media?.media_ids, [old.state.data.id]);
    if (!media) assert.deepEqual(tweets.slice(t).map((x) => x.media), [undefined]);
  }
});

await test("a step still under way from an approval before can't save into the next one's upload", async () => {
  const id = card({ media: ["videos/clip.mp4"], channels: ["x"] });
  await approve(id);
  let go = () => {};
  let there = () => {};
  const held = new Promise<void>((r) => (go = r));
  const asked = new Promise<void>((r) => (there = r));
  const p = post();
  const step = p.publisher.videoStep!;
  const slow = { ...p, publisher: { ...p.publisher, for: undefined, videoStep: async (...a: Parameters<typeof step>) => {
    there();
    await held;
    const out = await step(...a);
    return { ...out, state: { ...out.state, phase: "ok" as const, data: { id: "1" } } };
  } } };
  co.sql.exec("UPDATE post_upload SET next_at = 0");
  const running = stepUploads(co.sql, slow, 0);
  await asked;
  reschedulePost(co.sql, "acme", id, null);
  file("videos/clip.mp4", 20 * MB, 30, { etag: "v2" });
  assert.equal((await approve(id)).error, "");
  go();
  await running;
  assert.deepEqual(uploads(id).map((u) => [u.state.phase, u.state.data]), [["send", {}]]);
  assert.match(uploads(id)[0].state.version, /v2/);
  await upload(id);
  assert.deepEqual(await fire(), []);
  assert.equal(row(id).status, "done");
});

await test("a post scheduled before videos went to its network: uploaded when its time comes, then posted once with it", async () => {
  const id = card({ video: "videos/clip.mp4", channels: ["x"], scheduledAt: new Date(inTwoHours()).toISOString() });
  await approve(id);
  co.sql.exec("DELETE FROM post_upload WHERE card_id = ?", id);
  co.sql.exec("UPDATE card SET payload = json_remove(payload, '$._upload') WHERE id = ?", id);
  const t = tweets.length;
  const at = past(inTwoHours());
  assert.deepEqual(await fire(at), []);
  assert.equal(row(id).status, "scheduled");
  assert.equal(tweets.length, t);
  await upload(id);
  assert.deepEqual(await fire(at), []);
  assert.equal(row(id).status, "done", row(id).result);
  assert.equal(tweets.length, t + 1);
  assert.equal(tweets.at(-1).media.media_ids.length, 1);
});

await test("our database not answering for a moment doesn't end an upload; a channel taken off the card doesn't hold up the others", async () => {
  const id = card({ media: ["videos/clip.mp4"], channels: ["x", "bluesky"] });
  await approve(id);
  const prepare = DB.prepare;
  (DB as any).prepare = () => { throw new Error("D1 is away"); };
  co.sql.exec("UPDATE post_upload SET next_at = 0");
  await stepUploads(co.sql, post(), 0);
  (DB as any).prepare = prepare;
  assert.deepEqual(uploads(id).map((u) => [u.state.phase, u.state.missed, u.state.tries]), [["send", 1, 0], ["send", 1, 0]]);
  // Also after the network refused a few times: those are counted apart
  co.sql.exec("UPDATE post_upload SET next_at = 0, state = json_set(state, '$.tries', 4)");
  (DB as any).prepare = () => { throw new Error("D1 is away"); };
  await stepUploads(co.sql, post(), 0);
  (DB as any).prepare = prepare;
  assert.deepEqual(uploads(id).map((u) => [u.state.phase, u.state.missed]), [["send", 2], ["send", 2]]);
  co.sql.exec("UPDATE post_upload SET next_at = NULL, state = json_set(state, '$.phase', 'ok') WHERE channel = 'x'");
  co.sql.exec("UPDATE card SET payload = json_remove(json_set(payload, '$.channels', json('[\"x\"]')), '$._targets.\"bluesky\"'), result = result || char(10) || 'Anna disconnected the account: it no longer goes out there.' WHERE id = ?", id);
  await upload(id);
  assert.deepEqual(uploads(id).map((u) => u.channel), ["x"]);
  assert.equal(JSON.parse(row(id).payload)._upload, "sent");
  assert.match(row(id).result, /Anna disconnected the account/);
  reschedulePost(co.sql, "acme", id, null);
});

// The words: what an AI reads never has the founder post or upload themselves
// where we do it. Left out: the edition without posts (mcp-claude-directory.ts,
// NO_POSTS_LINE) and the released texts (tools and approvals-11.html; the skills: mcp-freeze-test.ts).
await test("no tool text, skill, card or page tells the founder to post by hand, or that a network takes no video", () => {
  const files = [
    "skills/grow/SKILL.md", "skills/grow/social.md", "skills/start-my-business/SKILL.md", "skills/start-my-business/apps.md",
    "src/mcp/tools/mail.ts", "src/mcp/tools/share.ts", "src/mcp/mcp-upload.ts", "src/mcp/mcp-upload-files.ts", "src/mcp/mcp-apps/approvals.html",
    "src/capabilities/social/social.ts", "src/capabilities/social/social-more.ts", "src/capabilities/social/social-images.ts", "src/capabilities/social/post-approval.ts",
    "src/platform/pages/capabilities.ts", "src/mcp/mcp-claude.ts", "src/capabilities/social/social-reddit.ts"
  ];
  const old = /posts? by hand|post this yourself|post(?:ed)? it yourself|you post it yourself|paste it there by hand|no video\b|by hand with|text filled in|You can't post it yourself/i;
  const bad = files.flatMap((f) => readFileSync(join(ROOT, f), "utf8").split("\n").flatMap((l, i) => (old.test(l) ? [`${f}:${i + 1}: ${l.match(old)![0]}`] : [])));
  assert.deepEqual(bad, []);
  for (const f of ["src/platform/cards.ts", "src/mcp/mcp-apps.ts"]) assert.doesNotMatch(readFileSync(join(ROOT, f), "utf8"), /\/intent\/|shareActive|reddit\.com\/submit/, `${f}: a card has no link that opens a network to post by hand`);
  const mcp = readFileSync(join(ROOT, "src/mcp/mcp.ts"), "utf8");
  assert.match(mcp, /fileUploads: FILES_LINE/);
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
