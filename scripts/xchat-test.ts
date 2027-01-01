// X DMs (src/capabilities/social/inbox-x-dm.ts) with X's real encryption kit
// and people with keys of their own, made here; X's API mocked at fetch.
// Run: node scripts/check.mjs xchat
// - The kit's files are the ones in src/vendor/chat-xdk/README.md (SHA-256).
// - Off without all four X_CHAT_* secrets: no DM scopes, no DM request.
// - The mock gives what X documents: only id and encoded_event unless asked,
//   lists in pages. Nothing is lost silently: read, tried again, or said.
// - On: a customer's DM is read and an answer opens on their side, signed for
//   the founder; a chat from before the connection says so and gets a new key
//   with the answer; only the other person's messages; what X or a chat does
//   wrong loses nothing, sends nothing twice and stops no other chat.
// - Nothing of a message, a key or an id in the log.
// - In workerd with production's module loader the kit starts.
import { X_CHARGED } from "../src/capabilities/social/x-price";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { Chat, initSync } from "../src/vendor/chat-xdk/chat_xdk_wasm.js";
import { INBOX_PROVIDERS, InboxError } from "../src/capabilities/social/inbox-providers";
import { loadInboxProviders } from "../src/capabilities/social/inbox-all";
import { cleanInboxMessage } from "../src/capabilities/social/inbox";
import { X_DM_BACK_MS, X_DM_CAPPED, X_DM_CHATS, X_DM_CLOSED, X_DM_LIST, X_DM_LIST_PAGES, X_DM_LOST, X_DM_MESSAGES, X_DM_ONE_WAITS, X_DM_PAGES, X_DM_READS_PER_DAY, X_DM_RECONNECT, X_DM_REQUESTS, X_DM_SKIPPED, X_DM_WAITS, xIdAt, xPeer, xTimeOf } from "../src/capabilities/social/inbox-x-dm";
import { replyTextProblem } from "../src/capabilities/social/inbox";
import { xCursor } from "../src/capabilities/social/inbox-x";
import { xchatConfig } from "../src/capabilities/social/xchat-config";
import { accessToken, forgetSocialAccounts, saveAccount, xScopes } from "../src/capabilities/social/social";

// What X costs is x-costs-test's; here it stays free, whatever today is
X_CHARGED.from = "2999-01-01T00:00:00Z";
const ROOT = process.env.OP_ROOT || process.cwd();
const VENDOR = join(ROOT, "src/vendor/chat-xdk");
let passed = 0;
let failed = 0;
const logs: string[] = [];
const say = console.log;
console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    say("ok   " + name);
  } catch (e) {
    failed++;
    say("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async () => (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }))[0] ?? null,
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => ({ success: true, results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (q: string) => db.exec(q) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);`);
for (const m of ["0013_daily_caps", "0038_mcp", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0141_social_inbox", "0183_social_x_chat", "0055_wallet"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

// ---------- People with X Chat keys ----------

initSync({ module: readFileSync(join(VENDOR, "chat_xdk_wasm_bg.wasm")) });
const ME = "1000"; // the founder's account
const OWNER = "900"; // owns our X app
const APP = "33715119";
type Person = { id: string; chat: any; blob: Uint8Array; record: any };
function person(id: string): Person {
  const chat: any = new Chat();
  const k = chat.generateKeypairs().publicKey;
  const blob = chat.exportKeys();
  chat.importKeys({ keys: blob, signingKeyVersion: "1" });
  chat.setIdentity({ userId: id, signingKeyVersion: "1" });
  chat.setCacheKeys(true);
  return { id, chat, blob, record: { public_key_version: "1", public_key: k.publicKey, signing_public_key: k.signingPublicKey, identity_public_key_signature: k.identityPublicKeySignature } };
}
const owner = person(OWNER);
const founder = person(ME);
const ann = person("2000");
const bob = person("500");
const ours = [{ client_app_id: APP, owner_id: OWNER, ...owner.record }];
const records: Record<string, any[]> = { [ME]: [{ ...founder.record, connected_apps: ours, connected_apps_version: "1" }], [ann.id]: [ann.record], [bob.id]: [bob.record] };

// An event as X's server gives it: X's own test helper (crates/wasm/js/tests/frame.mjs, MIT)
const field = (id: number, v: string) => {
  const b = Buffer.from(v, "utf8");
  const h = Buffer.alloc(7);
  h.writeUInt8(11, 0), h.writeUInt16BE(id, 1), h.writeUInt32BE(b.length, 3);
  return Buffer.concat([h, b]);
};
const struct = (id: number, s: Buffer) => {
  const h = Buffer.alloc(3);
  h.writeUInt8(12, 0), h.writeUInt16BE(id, 1);
  return Buffer.concat([h, s]);
};
const STOP = Buffer.from([0]);
const delivered = (b64: string, seq: string) => Buffer.concat([field(1, seq), Buffer.from(b64, "base64")]).toString("base64");
const deliveredAction = (a: any, sender: string, conversation: string, seq: string) => {
  const s = a.messageEventSignature;
  const sig = Buffer.concat([field(1, s.signature), field(2, s.publicKeyVersion), field(3, s.signatureVersion), STOP]);
  return Buffer.concat([field(1, seq), field(2, a.messageId), field(3, sender), field(4, conversation), struct(7, Buffer.from(a.encodedMessageEventDetail, "base64")), struct(9, sig), STOP]).toString("base64");
};

// ---------- X, mocked ----------

const pair = (p: Person) => (BigInt(p.id) < BigInt(ME) ? `${p.id}:${ME}` : `${ME}:${p.id}`);
const rest = (p: Person) => pair(p).replace(":", "-");
interface Convo {
  with: Person;
  version?: string;
  keyEvents: string[];
  events: { id: string; sender_id: string; encoded_event: string; conversation_key_version?: string }[];
}
const convos = new Map<string, Convo>();
let seq = BigInt(xIdAt(Date.now() - 3600_000));
/** The next id in X's order; during polls(), not before the test's clock */
const nextId = () => {
  const at = clock ? BigInt(xIdAt(Date.now() - 1000)) : 0n;
  seq = seq + 4194304n > at ? seq + 4194304n : at;
  return String(seq);
};
/** The person starts the 1:1 with a new key; withApp false: before the founder connected */
function start(p: Person, withApp = true): Convo {
  p.chat.addPublicKeys(withApp ? records : { ...records, [ME]: [founder.record] });
  const prep = p.chat.prepareConversationKeyChange({ conversationId: pair(p) });
  const c: Convo = { with: p, version: prep.conversationKeyVersion, keyEvents: [deliveredAction(prep.actionSignatures[0], p.id, pair(p), nextId())], events: [] };
  convos.set(rest(p), c);
  return c;
}
function writes(p: Person, text: string): string {
  const c = convos.get(rest(p))!;
  const id = nextId();
  c.events.push({ id, sender_id: p.id, encoded_event: delivered(p.chat.encryptMessage({ conversationId: pair(p), text }).eventB64, id), conversation_key_version: c.version });
  return id;
}

type Seen = { url: URL; method: string; auth: string; body: any };
let seen: Seen[] = [];
let requests = false;
let listSize = X_DM_LIST;
let mentions: any = { data: [] };
/** A test's own answer for a request, before the usual one */
let odd: ((s: Seen) => Response | undefined) | null = null;
const tokens = { refresh: "xrt-1", n: 1 };
const trouble = (kind: string, status = 403) => Response.json({ type: `https://api.x.com/2/problems/${kind}`, title: "no", status }, { status });
const posted: { path: string; body: any }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const req = new Request(input, init);
  const raw = req.method === "GET" ? "" : await req.text();
  const s: Seen = { url: new URL(req.url), method: req.method, auth: req.headers.get("authorization") || "", body: raw.startsWith("{") ? JSON.parse(raw) : raw };
  seen.push(s);
  const o = odd?.(s);
  if (o) return o;
  const path = s.url.pathname;
  if (path === "/2/oauth2/token") {
    // X's refresh tokens work once
    if (new URLSearchParams(raw).get("refresh_token") !== tokens.refresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
    tokens.n++;
    tokens.refresh = `xrt-${tokens.n}`;
    return Response.json({ access_token: `xat-${tokens.n}`, refresh_token: tokens.refresh, expires_in: 7200, scope: DM_SCOPES });
  }
  if (path === `/2/users/${ME}/mentions`) return Response.json(mentions);
  let m = /^\/2\/users\/(\d+)\/public_keys$/.exec(path);
  if (m) return records[m[1]] ? Response.json({ data: records[m[1]] }) : Response.json({}, { status: 404 });
  if (path === "/2/users") return Response.json({ data: s.url.searchParams.get("ids")!.split(",").map((id) => ({ id, username: `user${id}`, name: `Person ${id}` })) });
  if (path === "/2/chat/conversations") {
    const from = Date.parse(s.url.searchParams.get("start_time") || "");
    const data = [...convos].filter(([, c]) => c.events.length && xTimeOf(c.events.at(-1)!.id) >= from).map(([id, c]) => ({ id, type: "direct", newest_event_id: c.events.at(-1)!.id }));
    data.sort((a, b) => (BigInt(a.newest_event_id) > BigInt(b.newest_event_id) ? -1 : 1));
    const size = Math.min(Number(s.url.searchParams.get("max_results")), listSize);
    const at = Number(s.url.searchParams.get("pagination_token") || 0);
    return Response.json({ data: data.slice(at, at + size), meta: { has_message_requests: requests, ...(at + size < data.length ? { has_more: true, next_token: String(at + size) } : {}) } });
  }
  m = /^\/2\/chat\/conversations\/(\d+-\d+)\/(events|keys|messages)$/.exec(path);
  const c = m && convos.get(m[1]);
  if (!m || !c) return Response.json({}, { status: 404 });
  if (s.method === "POST") {
    posted.push({ path, body: s.body });
    return Response.json({ data: {} }, { status: 201 });
  }
  if (m[2] === "keys") return Response.json({ data: c.keyEvents.slice(-1).map((encoded_event) => ({ key_version: c.version, conversation_id: m![1], encoded_event })) });
  const size = Number(s.url.searchParams.get("max_results"));
  const at = Number(s.url.searchParams.get("pagination_token") || 0);
  const asked = new Set((s.url.searchParams.get("chat_message_event.fields") || "").split(",").concat("id", "encoded_event"));
  const all = [...c.events].reverse().map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => asked.has(k))));
  return Response.json({ data: all.slice(at, at + size), meta: { conversation_key_events: [...c.keyEvents].reverse(), ...(at + size < all.length ? { next_token: String(at + size) } : {}) } });
}) as typeof fetch;

const DM_SCOPES = "tweet.read tweet.write users.read offline.access media.write like.read dm.read dm.write";
const blob = Buffer.from(owner.blob).toString("base64");
const env: any = { DB: d1(main), BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", X_CLIENT_ID: "x-client", X_CLIENT_SECRET: "x-secret", X_CHAT_KEYS: blob, X_CHAT_KEY_VERSION: "1", X_CHAT_OWNER_ID: OWNER, X_CHAT_APP_ID: APP };
const { X_CHAT_KEYS: _k, ...off } = env;
main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'u1', 'founder@example.com', 1, '', '')`).run();
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', '')`).run();
async function connect(scopes = DM_SCOPES, expiresAt = Date.now() + 7200_000) {
  await saveAccount(env, "c1", "x", { profile: { id: ME, handle: "acme" }, tokens: { access: `xat-${tokens.n}`, refresh: tokens.refresh, expiresAt, scopes } } as any);
}
const account = () => q("SELECT * FROM social_account WHERE company_id = 'c1' AND network = 'x'")[0] as any;
const note = () => q("SELECT note FROM social_inbox WHERE company_id = 'c1' AND network = 'x'")[0]?.note ?? null;
const taken = (kind: string) => Number(q("SELECT n FROM daily_cap WHERE kind = ?", kind)[0]?.n ?? 0);
loadInboxProviders();
const X = INBOX_PROVIDERS.x!;
/** One poll, as inbox.ts pollOne does it: the messages taken, then done. saved false: the inbox didn't take them */
const poll = async (cursor: string | null = null, e = env, saved = true) => {
  seen = [];
  const r = (await X.poll!(e, account(), cursor)) as { messages: any[]; cursor: string | null; done?: () => Promise<void> };
  if (saved) await r.done?.();
  return { messages: r.messages, cursor: r.cursor };
};
/** Polls in a row from a cursor, an hour apart, the first at hour `first` from now: each message once, as the inbox keeps them.
 *  The day's reads (X_DM_READS_PER_DAY) are per UTC day, so how many of a run are capped depends on the hour it starts:
 *  what a busy chat's test expects is true from any hour */
async function polls(times: number, cursor: string | null, before?: (n: number) => void, first = 0) {
  const got = new Map<string, any>();
  const on = Date.now;
  const t0 = on();
  try {
    for (let n = first; n < first + times; n++) {
      clock = n * 3600_000;
      Date.now = () => t0 + clock;
      before?.(n);
      const r = await poll(cursor);
      assert.ok(r.messages.length <= X_DM_MESSAGES - 1 + 110, "what the inbox takes at once");
      for (const m of r.messages) got.set(m.externalId, m);
      cursor = r.cursor;
    }
  } finally {
    Date.now = on;
    clock = 0;
  }
  return { got: [...got.values()], cursor };
}
let clock = 0;
const waiting = () => q("SELECT * FROM social_x_chat");
/** n people with a chat and one message each */
function crowd(n: number, from: number): Person[] {
  const all = Array.from({ length: n }, (_, i) => person(String(from + i)));
  for (const p of all) records[p.id] = [p.record], start(p), writes(p, `from ${p.id}`);
  return all;
}
const leave = (all: Person[]) => all.forEach((p) => delete records[p.id]);
const reset = () => {
  convos.clear();
  main.exec("DELETE FROM daily_cap");
  main.exec("DELETE FROM social_x_chat");
  main.exec("UPDATE social_inbox SET note = NULL");
  posted.length = 0;
  requests = false;
  listSize = X_DM_LIST;
  odd = null;
  mentions = { data: [] };
};
const stored = (m: any) => ({ id: "sm_1", network: "x", account_key: "k", kind: m.kind, external_id: m.externalId, thread_ref: m.threadRef, author_id: m.authorId, meta: null }) as any;
const dmRequests = () => seen.filter((s) => s.url.pathname.includes("/chat/"));
/** What they read of an answer of ours, with the chat's key they have or the new one we posted */
function opens(p: Person, body: any) {
  const key = posted.find((x) => x.path.endsWith("/keys"))?.body;
  const copy = (key?.conversation_participant_keys || []).find((x: any) => x.user_id === p.id);
  const keys = copy ? { conversationKeys: { [key.conversation_key_version]: p.chat.decryptConversationKey(copy.encrypted_conversation_key) } } : {};
  // Their app asks X who may sign for the founder now
  p.chat.addPublicKeys(records);
  // The event X's server makes of the two parts we post
  const detail = Buffer.concat([struct(1, Buffer.from(body.encoded_message_create_event, "base64")), STOP]);
  const event = Buffer.concat([field(1, nextId()), field(2, body.message_id), field(3, ME), field(4, pair(p)), struct(7, detail), struct(9, Buffer.from(body.encoded_message_event_signature, "base64")), STOP]);
  return p.chat.decryptEvent({ eventB64: event.toString("base64"), ...keys });
}
await connect();

// ---------- The checks ----------

await test("the kit's files are the ones the README names", () => {
  const readme = readFileSync(join(VENDOR, "README.md"), "utf8");
  for (const f of ["chat_xdk_wasm.js", "chat_xdk_wasm_bg.wasm", "chat_xdk_wasm.d.ts"]) {
    const sum = createHash("sha256").update(readFileSync(join(VENDOR, f))).digest("hex");
    assert.ok(readme.includes(`| \`${f}\` | \`${sum}\` |`), f);
  }
});

await test("off without all four secrets (or with one that isn't one): no DM scopes on the sign-in, no DM request, the cursor as before", async () => {
  assert.ok(xchatConfig(env));
  for (const k of ["X_CHAT_KEYS", "X_CHAT_KEY_VERSION", "X_CHAT_OWNER_ID", "X_CHAT_APP_ID"]) {
    assert.equal(xchatConfig({ ...env, [k]: undefined }), null, k);
    assert.equal(xchatConfig({ ...env, [k]: "nonsense" }), null, k);
    assert.doesNotMatch(xScopes({ ...env, [k]: "" }, true), /dm\./);
  }
  assert.equal(xScopes(env, true), DM_SCOPES);
  assert.doesNotMatch(xScopes(env, false), /dm\./, "a colleague or contributor is never asked for their DMs");
  reset();
  start(ann), writes(ann, "hello");
  mentions = { data: [], meta: { newest_id: "77" } };
  const r = await poll("55", off);
  assert.deepEqual(r, { messages: [], cursor: "77" });
  assert.equal(dmRequests().length, 0);
  await assert.rejects(() => X.dm!(off, account(), stored({ kind: "dm", authorId: ann.id, threadRef: rest(ann) }), "x"), /aren't available here/);
  assert.equal(posted.length, 0);
});

await test("a connection from before DMs: no DM request, and the note asks to connect X again", async () => {
  reset();
  await connect("tweet.read tweet.write users.read offline.access media.write");
  start(ann), writes(ann, "hello");
  assert.equal((await poll()).messages.length, 0);
  assert.equal(dmRequests().length, 0);
  assert.equal(note(), X_DM_RECONNECT);
  await connect();
});

let first: any;
await test("a customer's DM is read: text, who, when, their chat; our key is asked of nobody", async () => {
  reset();
  start(ann);
  const id = writes(ann, "Is the blue one in stock?");
  const r = await poll();
  assert.equal(r.messages.length, 1);
  first = r.messages[0];
  assert.equal(first.kind, "dm");
  assert.equal(first.body, "Is the blue one in stock?");
  assert.equal(first.externalId, `dm:${id}`);
  assert.equal(first.threadRef, rest(ann));
  assert.equal(first.authorId, ann.id);
  assert.equal(first.authorHandle, `user${ann.id}`);
  assert.equal(Date.parse(first.receivedAt), xTimeOf(id));
  assert.ok(cleanInboxMessage({ ...first, accountKey: "k" }), "the inbox takes it");
  assert.equal(note(), null);
  assert.equal(taken("x_dm_read:c1"), 1, "one event read: one place, the rest given back");
  // Read once: the next poll asks for no events
  const again = await poll(r.cursor);
  assert.equal(again.messages.length, 0);
  assert.equal(seen.filter((s) => s.url.pathname.endsWith("/events")).length, 0);
  assert.equal(JSON.parse(again.cursor!).d, JSON.parse(r.cursor!).d);
});

await test("the approved answer: once, in their chat, opened on their side as the founder's and signed; no new key for the chat", async () => {
  seen = [];
  assert.deepEqual(await X.reply(env, account(), stored(first), "Yes, it ships Monday."), {});
  assert.deepEqual(posted.map((p) => p.path), [`/2/chat/conversations/${rest(ann)}/messages`]);
  const e = opens(ann, posted[0].body);
  assert.equal(e.content.text, "Yes, it ships Monday.");
  assert.equal(e.senderId, ME);
  assert.equal(e.verified, true);
  assert.ok(!JSON.stringify(posted).includes("ships Monday"), "X gets it encrypted");
});

await test("a chat with a lower id than ours, and a DM to a mention's author who wrote before: the same 1:1 chat", async () => {
  reset();
  start(bob), writes(bob, "hi");
  const r = await poll();
  assert.equal(r.messages[0].threadRef, `${bob.id}-${ME}`);
  await X.dm!(env, account(), stored({ kind: "mention", authorId: bob.id, threadRef: "123456" }), "Hello Bob");
  assert.equal(posted.at(-1)!.path, `/2/chat/conversations/${bob.id}-${ME}/messages`);
  assert.equal(opens(bob, posted.at(-1)!.body).content.text, "Hello Bob");
});

await test("a chat from before the connection: one line that it can't be opened; the answer makes a new key they and our app open", async () => {
  reset();
  start(ann, false);
  writes(ann, "secret one");
  const id = writes(ann, "secret two");
  const r = await poll();
  assert.deepEqual(r.messages.map((m) => [m.externalId, m.body]), [[`dm:${id}`, X_DM_CLOSED]]);
  assert.equal(r.messages[0].meta.closed, true);
  await X.reply(env, account(), stored(r.messages[0]), "Sorry for the wait!");
  assert.deepEqual(posted.map((p) => p.path.split("/").at(-1)), ["keys", "messages"]);
  assert.deepEqual(posted[0].body.conversation_participant_keys.map((k: any) => k.user_id).sort(), [ME, ann.id].sort());
  assert.deepEqual(posted[0].body.connected_app_conversation_keys.map((k: any) => k.user_id), [OWNER]);
  assert.equal(opens(ann, posted[1].body).content.text, "Sorry for the wait!");
});

await test("only what the other person wrote: the founder's own message and one whose sender isn't who X says are left out", async () => {
  reset();
  const c = start(ann);
  writes(ann, "theirs");
  // The founder answers in the X app, with the chat's key
  founder.chat.addPublicKeys(records);
  founder.chat.decryptEvents({ events: c.keyEvents });
  const id = nextId();
  c.events.push({ id, sender_id: ME, encoded_event: delivered(founder.chat.encryptMessage({ conversationId: pair(ann), text: "mine" }).eventB64, id), conversation_key_version: c.version });
  // X says Ann sent it, the message is the founder's: never as hers, one line that says so
  const id2 = nextId();
  c.events.push({ id: id2, sender_id: ann.id, encoded_event: delivered(founder.chat.encryptMessage({ conversationId: pair(ann), text: "forged" }).eventB64, id2), conversation_key_version: c.version });
  assert.deepEqual((await poll()).messages.map((m) => m.body), ["theirs", X_DM_CLOSED]);
});

await test("another chat's events under this chat's id never show as this person's", async () => {
  reset();
  const a = start(ann);
  writes(ann, "from Ann");
  start(bob);
  const c = convos.get(rest(bob))!;
  c.keyEvents = a.keyEvents;
  c.events = a.events.map((e) => ({ ...e, sender_id: bob.id }));
  const r = await poll();
  assert.ok(r.messages.filter((m) => m.authorId === bob.id).every((m) => m.body === X_DM_CLOSED), JSON.stringify(r.messages.map((m) => [m.authorId, m.body])));
});

await test("message requests: the note says to accept them in X; nothing is accepted for the founder", async () => {
  reset();
  requests = true;
  await poll();
  assert.equal(note(), X_DM_REQUESTS);
  assert.ok(seen.every((s) => s.method === "GET"));
});

const eventsOf = (p: Person) => `/2/chat/conversations/${rest(p)}/events`;

await test("one chat X doesn't give: the others go on, it is tried again with a note, and nothing of it or of the mentions is lost", async () => {
  for (const status of [503, 500, 403, 400]) {
    reset();
    start(bob), writes(bob, "two");
    start(ann), writes(ann, "one");
    mentions = { data: [{ id: "88", author_id: "5", text: "@acme hi", created_at: new Date().toISOString() }], meta: { newest_id: "88" } };
    odd = (s) => (s.url.pathname === eventsOf(bob) ? new Response("{}", { status }) : undefined);
    const r = await poll("87");
    assert.deepEqual(r.messages.map((m) => m.body), ["@acme hi", "one"], String(status));
    assert.equal(xCursor(r.cursor).n, "88");
    assert.equal(note(), X_DM_ONE_WAITS);
    mentions = { data: [] };
    // Days of it: Ann's news still come, and it costs no reads
    const days = await polls(30, r.cursor, (n) => void (n === 29 && writes(ann, "one more")));
    assert.deepEqual(days.got.map((m) => m.body), ["one more"]);
    assert.ok(taken("x_dm_read:c1") <= 3, "an answer without events takes none");
    // X gives it again: there at the next poll, with who wrote it
    odd = null;
    const later = await poll(days.cursor);
    assert.deepEqual(later.messages.map((m) => [m.body, m.authorHandle]), [["two", "user500"]]);
    assert.equal(note(), null);
    assert.equal(waiting().length, 0);
  }
});

await test("a person's keys X doesn't give: nothing billed, not \"can't be opened\" but tried again", async () => {
  reset();
  start(ann), writes(ann, "three");
  odd = (s) => (s.url.pathname === `/2/users/${ann.id}/public_keys` ? new Response("{}", { status: 500 }) : undefined);
  const r = await poll();
  assert.equal(r.messages.length, 0);
  assert.equal(taken("x_dm_read:c1"), 0);
  assert.equal(note(), X_DM_ONE_WAITS);
  odd = null;
  assert.deepEqual((await poll(r.cursor)).messages.map((m) => m.body), ["three"]);
});

await test("X gives nothing at all (no credits, too many requests, no answer), at any step: a note, the poll stops, all of it comes later", async () => {
  for (const status of [402, 429]) {
    for (const step of [/\/chat\/conversations$/, /\/public_keys$/, /\/events$/]) {
      reset();
      start(ann), writes(ann, "one");
      start(bob), writes(bob, "two");
      odd = (s) => (step.test(s.url.pathname) ? trouble("credits-depleted", status) : undefined);
      const r = await poll();
      assert.equal(r.messages.length, 0, `${status} ${step}`);
      assert.equal(note(), X_DM_WAITS);
      odd = null;
      assert.deepEqual((await poll(r.cursor)).messages.map((m) => m.body), ["one", "two"], `${status} ${step}`);
      assert.equal(note(), null);
    }
  }
});

await test("an outage of any length and kind, with 12 people waiting: everyone is read after it, in two polls", async () => {
  const kinds: [string, RegExp, () => Response][] = [
    ["events 500", /\/events$/, () => new Response("{}", { status: 500 })],
    ["spend cap", /\/events$/, () => trouble("spend-cap-reached", 403)],
    ["the founder's own keys", new RegExp(`/users/${ME}/public_keys$`), () => new Response("{}", { status: 500 })],
    ["the list", /\/chat\/conversations$/, () => new Response("{}", { status: 503 })]
  ];
  for (const [name, path, answer] of kinds) {
    for (const hours of [3, 24, 72]) {
      reset();
      const all = crowd(12, 4000);
      odd = (s) => (path.test(s.url.pathname) ? answer() : undefined);
      // (the first poll of a connection looks a day back: it was polled before)
      const out = await polls(hours, JSON.stringify({ n: null, d: xIdAt(Date.now() - 7200_000) }));
      assert.equal(out.got.length, 0);
      assert.ok([X_DM_WAITS, X_DM_ONE_WAITS].includes(note()), `${name} ${hours}: ${note()}`);
      odd = null;
      const back = await polls(2, out.cursor);
      assert.equal(new Set(back.got.map((m) => m.authorId)).size, 12, `${name} ${hours}`);
      assert.equal(note(), null);
      leave(all);
    }
  }
});

await test("a chat X doesn't give for two weeks: one line in it that says so, then it is let go; its next message is read", async () => {
  reset();
  start(ann), writes(ann, "never given");
  odd = (s) => (s.url.pathname === eventsOf(ann) ? new Response("{}", { status: 500 }) : undefined);
  const r = await polls(24 * 14 + 3, null);
  assert.deepEqual(r.got.map((m) => [m.body, m.authorId, m.meta.closed]), [[X_DM_LOST, ann.id, true]]);
  assert.equal(waiting().length, 0);
  assert.equal(note(), null);
  odd = null;
  const b = await polls(1, r.cursor, () => void writes(ann, "hello again"));
  assert.ok(b.got.some((m) => m.body === "hello again"));
});

await test("a message the inbox didn't take (it failed after the read) is read again", async () => {
  reset();
  start(ann), writes(ann, "keep me");
  assert.equal((await poll(null, env, false)).messages.length, 1);
  // The cursor wasn't stored either
  assert.deepEqual((await poll()).messages.map((m) => m.body), ["keep me"]);
  // ... or it was, and only the chat's place wasn't
  writes(ann, "and me");
  const c = await poll(JSON.stringify({ n: null, d: xIdAt(Date.now() - 7200_000) }), env, false);
  assert.ok((await poll(c.cursor)).messages.some((m) => m.body === "and me"));
});

await test("an event without a sender: who signed it counts; it stops no chat, and ours are never shown as theirs", async () => {
  reset();
  const c = start(ann);
  writes(ann, "who am I");
  founder.chat.addPublicKeys(records);
  founder.chat.decryptEvents({ events: c.keyEvents });
  const id = nextId();
  c.events.push({ id, sender_id: ME, encoded_event: delivered(founder.chat.encryptMessage({ conversationId: pair(ann), text: "mine" }).eventB64, id), conversation_key_version: c.version });
  c.events.push({ id: nextId(), sender_id: "", encoded_event: c.keyEvents[0] });
  for (const e of c.events as any[]) delete e.sender_id;
  const r = await polls(48, null, (n) => void (n && writes(ann, `m${n}`)));
  // A day of new messages every hour asks for more than the day's reads: what waits then comes the day after
  const late = await polls(25, r.cursor, undefined, 48);
  const got = new Map([...r.got, ...late.got].map((m) => [m.externalId, m.body]));
  assert.deepEqual([...got.values()].sort(), ["who am I", ...Array.from({ length: 47 }, (_, i) => `m${i + 1}`)].sort());
  assert.equal(note(), null);
});

await test("busy chats don't starve others: each is read in its turn", async () => {
  reset();
  start(ann), start(bob);
  for (let i = 0; i < 35; i++) writes(ann, `a${i}`);
  for (let i = 0; i < 35; i++) writes(bob, `b${i}`);
  const r = await polls(3, null, (n) => void (n && (writes(ann, `a+${n}`), writes(bob, `b+${n}`))));
  for (const p of [ann, bob]) assert.ok(r.got.filter((m) => m.authorId === p.id).length >= 35, p.id);
  // Twelve of them, for five days, with each day's own reads: none is more than two of its 16 behind, and little is read twice
  reset();
  const all = crowd(12, 4000);
  const days = await polls(24 * 5, null, (n) => {
    if (n % 8 === 0) for (const p of all) writes(p, `n${n}`);
  });
  for (const p of all) assert.ok(days.got.filter((m) => m.authorId === p.id).length >= 14, p.id);
  // ... and all 16 of each are there once it is quiet
  const after = await polls(48, days.cursor, undefined, 24 * 5);
  const ids = new Map([...days.got, ...after.got].map((m) => [m.externalId, m.authorId]));
  for (const p of all) assert.equal([...ids.values()].filter((a) => a === p.id).length, 16, p.id);
  assert.equal(note(), null);
  leave(all);
});

await test("a chat that is gone or whose events are broken stops no other", async () => {
  reset();
  start(ann), writes(ann, "x");
  convos.get(rest(ann))!.events[0].encoded_event = "bm90IGFuIGV2ZW50";
  start(bob), writes(bob, "fine");
  const r = await poll();
  assert.ok(r.messages.some((m) => m.body === "fine"));
  assert.ok(!r.messages.some((m) => m.authorId === ann.id && m.body !== X_DM_CLOSED));
  main.exec("DELETE FROM social_x_chat");
  odd = (s) => (s.url.pathname === eventsOf(ann) ? new Response("{}", { status: 404 }) : undefined);
  assert.deepEqual((await poll()).messages.map((m) => m.body), ["fine"]);
  assert.equal(waiting().length, 0);
  assert.equal(note(), null, "a chat that is gone isn't tried again");
});

await test("more chats than a poll reads: the oldest news first, the rest at the next, each message once for the inbox", async () => {
  reset();
  const many = Array.from({ length: X_DM_CHATS + 2 }, (_, i) => person(String(3000 + i)));
  for (const p of many) {
    records[p.id] = [p.record];
    start(p), writes(p, `from ${p.id}`);
  }
  listSize = 5;
  const a = await poll();
  assert.equal(seen.filter((s) => s.url.pathname === "/2/chat/conversations").length, 3, "the list page by page");
  assert.equal(a.messages.length, X_DM_CHATS);
  const b = await poll(a.cursor);
  const ids = new Set([...a.messages, ...b.messages].map((m) => m.externalId));
  assert.equal(ids.size, many.length);
  for (const p of many) delete records[p.id];
});

await test("a chat list whose first page is empty, and an empty page of events, with more after them", async () => {
  reset();
  start(ann), writes(ann, "behind");
  odd = (s) => ((s.url.pathname === "/2/chat/conversations" || s.url.pathname.endsWith("/events")) && !s.url.searchParams.get("pagination_token") ? Response.json({ data: [], meta: { has_more: true, next_token: "0" } }) : undefined);
  assert.deepEqual((await poll()).messages.map((m) => m.body), ["behind"]);
});

await test("a chat longer than a read takes: the rest comes at the next ones, also what came in meanwhile; nothing is left out", async () => {
  reset();
  start(ann);
  const most = X_DM_PAGES.reduce((a, b) => a + b, 0);
  for (let i = 0; i < most + 25; i++) writes(ann, `m${i}`);
  const day = () => main.exec("DELETE FROM daily_cap");
  const r = await poll();
  assert.equal(r.messages.length, most);
  assert.equal(waiting().length, 1);
  day();
  writes(ann, "meanwhile");
  const all = new Set(r.messages.map((m) => m.body));
  let cursor = r.cursor;
  for (let i = 0; i < 3; i++) {
    const p = await poll(cursor);
    p.messages.forEach((m) => all.add(m.body));
    cursor = p.cursor;
    day();
  }
  assert.equal(all.size, most + 26);
  assert.equal(waiting().length, 0);
  assert.equal(note(), null);
});

await test("more pages of chats than a poll follows, or a stop of more than two weeks: the note says some weren't read", async () => {
  reset();
  const all = crowd(X_DM_LIST_PAGES + 1, 5000);
  listSize = 1;
  await poll();
  assert.match(note(), new RegExp(X_DM_SKIPPED.slice(0, 30)));
  leave(all);
  reset();
  await poll(JSON.stringify({ n: null, d: xIdAt(Date.now() - X_DM_BACK_MS - 86400_000) }));
  assert.equal(note(), X_DM_SKIPPED);
  requests = true;
  odd = (s) => (s.url.pathname.endsWith("/events") ? new Response("{}", { status: 500 }) : undefined);
  start(ann), writes(ann, "x");
  await poll(JSON.stringify({ n: null, d: xIdAt(Date.now() - 7200_000) }));
  assert.ok(note().includes(X_DM_ONE_WAITS) && note().includes(X_DM_REQUESTS), "one note hides no other");
});

await test("the day's last reads are used: what was read is kept, a short chat behind a long one is read too", async () => {
  reset();
  start(ann), start(bob);
  for (let i = 0; i < 60; i++) writes(ann, `m${i}`);
  writes(bob, "short");
  main.prepare("INSERT INTO daily_cap (kind, day, n) VALUES ('x_dm_read:c1', ?, ?)").run(new Date().toISOString().slice(0, 10), X_DM_READS_PER_DAY - 45);
  const got = new Map<string, string>();
  let cursor: string | null = null;
  for (let i = 0; i < 3; i++) {
    const r: any = await poll(cursor);
    r.messages.forEach((m: any) => got.set(m.externalId, m.body));
    cursor = r.cursor;
  }
  assert.equal(taken("x_dm_read:c1"), X_DM_READS_PER_DAY, "none is thrown away");
  assert.ok(got.size >= 35, String(got.size));
  assert.equal(note(), X_DM_CAPPED);
  main.exec("DELETE FROM daily_cap");
  for (let i = 0; i < 3; i++) {
    const r: any = await poll(cursor);
    r.messages.forEach((m: any) => got.set(m.externalId, m.body));
    cursor = r.cursor;
  }
  assert.equal(got.size, 61);
  assert.equal(note(), null);
});

await test("X's list is asked for 100 chats a page at most, as X advises", async () => {
  reset();
  await poll();
  assert.equal(seen.find((s) => s.url.pathname === "/2/chat/conversations")!.url.searchParams.get("max_results"), "100");
});

await test("both people have our app, or only the customer: the answer is signed for this account, never for the customer", async () => {
  const mine = records[ME];
  const theirs = records[ann.id];
  records[ann.id] = [{ ...ann.record, connected_apps: ours, connected_apps_version: "1" }];
  reset();
  start(ann), writes(ann, "hi");
  let m = (await poll()).messages[0];
  await X.reply(env, account(), stored(m), "Hello");
  const e = opens(ann, posted.at(-1)!.body);
  assert.deepEqual([e.content.text, e.senderId, e.verified], ["Hello", ME, true]);
  // The founder's record no longer lists our app
  records[ME] = [founder.record];
  posted.length = 0;
  await assert.rejects(() => X.reply(env, account(), stored(m), "As whom?"), InboxError);
  assert.ok(!posted.some((p) => p.path.endsWith("/messages")));
  records[ME] = mine;
  records[ann.id] = theirs;
});

await test("Ann's chat with someone else, given as her chat with us, isn't shown as hers to us", async () => {
  reset();
  const other = person("7000");
  records[other.id] = [{ ...other.record, connected_apps: ours, connected_apps_version: "1" }];
  ann.chat.addPublicKeys(records);
  const id = "2000:7000";
  const prep = ann.chat.prepareConversationKeyChange({ conversationId: id });
  const at = nextId();
  const key = deliveredAction(prep.actionSignatures[0], ann.id, id, nextId());
  const ev = delivered(ann.chat.encryptMessage({ conversationId: id, text: "for the other shop" }).eventB64, at);
  convos.set(rest(ann), { with: ann, version: prep.conversationKeyVersion, keyEvents: [key], events: [{ id: at, sender_id: ann.id, encoded_event: ev, conversation_key_version: prep.conversationKeyVersion }] });
  assert.deepEqual((await poll()).messages.map((m) => m.body), [X_DM_CLOSED]);
  delete records[other.id];
});

await test("connected again after a long time: the last day first, not the months between; a long stop goes back two weeks at most", async () => {
  reset();
  await connect("tweet.read tweet.write users.read offline.access media.write");
  const before = await poll("55");
  assert.equal(before.cursor, "55", "no place kept while DMs aren't allowed");
  await connect();
  start(ann), writes(ann, "now");
  const old = xIdAt(Date.now() - 90 * 86400_000);
  const r = await poll(JSON.stringify({ n: "55", d: old }));
  assert.equal(r.messages.length, 1);
  const from = Date.parse(seen.find((s) => s.url.pathname === "/2/chat/conversations")!.url.searchParams.get("start_time")!);
  assert.ok(Math.abs(Date.now() - X_DM_BACK_MS - from) < 60_000);
});

await test("a request that breaks off mid-chat gives the day's places back", async () => {
  reset();
  start(ann), writes(ann, "hi");
  odd = (s) => {
    if (s.url.pathname === "/2/oauth2/token") return Response.json({ error: "x" }, { status: 500 });
    return s.url.pathname === eventsOf(ann) ? new Response("{}", { status: 401 }) : undefined;
  };
  const r = await poll("55");
  assert.equal(xCursor(r.cursor).n, "55");
  assert.equal(taken("x_dm_read:c1") + taken("x_dm_read"), 0);
  await connect();
});

await test("a busy chat is read page by page back to the cursor; the day's places run out: the note says so and the cursor waits", async () => {
  reset();
  start(ann);
  for (let i = 0; i < 25; i++) writes(ann, `m${i}`);
  const r = await poll();
  assert.equal(r.messages.length, 25);
  assert.deepEqual(r.messages.slice(0, 2).map((m) => m.body), ["m0", "m1"], "oldest first");
  assert.equal(taken("x_dm_read:c1"), 25);
  writes(ann, "late");
  main.prepare("UPDATE daily_cap SET n = ? WHERE kind = 'x_dm_read:c1'").run(X_DM_READS_PER_DAY);
  const c = await poll(r.cursor);
  assert.equal(c.messages.length, 0);
  assert.equal(note(), X_DM_CAPPED);
  main.exec("DELETE FROM daily_cap");
  assert.ok((await poll(c.cursor)).messages.some((m) => m.body === "late"));
});

await test("their key changed while we answered: a new key for the chat and the answer once more, only after X refused the first", async () => {
  reset();
  start(ann), writes(ann, "hi");
  const m = (await poll()).messages[0];
  let refused = 0;
  odd = (s) => (s.method === "POST" && s.url.pathname.endsWith("/messages") && !refused++ ? trouble("recipient-key-changed", 400) : undefined);
  await X.reply(env, account(), stored(m), "again");
  assert.deepEqual(posted.map((p) => p.path.split("/").at(-1)), ["keys", "messages"]);
  assert.equal(opens(ann, posted[1].body).content.text, "again");
  odd = (s) => (s.method === "POST" && s.url.pathname.endsWith("/messages") ? trouble("conversation-key-out-of-date", 400) : undefined);
  seen = [];
  await assert.rejects(() => X.reply(env, account(), stored(m), "x"), (e: any) => e instanceof InboxError && /approve again/.test(e.message));
  assert.equal(seen.filter((s) => s.url.pathname.endsWith("/messages")).length, 2, "twice at most");
});

await test("no answer from X to a send: not sent again by itself, and the founder is told it may have gone out", async () => {
  reset();
  start(ann), writes(ann, "hi");
  const m = (await poll()).messages[0];
  odd = (s) => (s.method === "POST" && s.url.pathname.endsWith("/messages") ? new Response("", { status: 502 }) : undefined);
  seen = [];
  await assert.rejects(() => X.reply(env, account(), stored(m), "x"), (e: any) => e instanceof InboxError && !e.close && /may have gone out/.test(e.message));
  assert.equal(seen.filter((s) => s.method === "POST").length, 1);
  // A 200 with only an error isn't sent either
  odd = (s) => (s.method === "POST" && s.url.pathname.endsWith("/messages") ? Response.json({ errors: [{ title: "no" }] }) : undefined);
  await assert.rejects(() => X.reply(env, account(), stored(m), "x"), InboxError);
  // A key on our side that isn't one: nothing went out, and it says so
  const bad = { ...env, X_CHAT_KEYS: Buffer.alloc(64, 255).toString("base64") };
  odd = null;
  posted.length = 0;
  await assert.rejects(() => X.reply(bad, account(), stored(m), "x"), /Nothing was sent/);
  assert.equal(posted.length, 0);
});

await test("a DM may be longer than a post; a reply in public may not", () => {
  assert.equal(replyTextProblem("x", "x".repeat(1500), true), null);
  assert.match(String(replyTextProblem("x", "x".repeat(1500))), /Too long for X/);
  assert.match(String(replyTextProblem("x", "x".repeat(2001), true)), /at most 2000/);
});

await test("X's refusals in our words: they have no X Chat, the founder has none, a message request", async () => {
  reset();
  start(ann), writes(ann, "hi");
  const m = (await poll()).messages[0];
  for (const [kind, words] of [["recipient-xchat-setup-required", /They haven't set up X Chat/], ["xchat-setup-required", /the founder opens Chat in the X app/], ["recipient-not-messageable", /takes no DM to them/], ["message-request-not-supported", /message request/], ["who-knows", /didn't take the DM \(403\)/]] as const) {
    odd = (s) => (s.method === "POST" && s.url.pathname.endsWith("/messages") ? trouble(kind) : undefined);
    await assert.rejects(() => X.reply(env, account(), stored(m), "x"), (e: any) => e instanceof InboxError && words.test(e.message), kind);
  }
});

await test("a message whose chat isn't this account's with its author is never answered", async () => {
  reset();
  start(ann), start(bob);
  for (const threadRef of [rest(bob), "1-2", null, `${ME}-${ME}`, "g123"]) {
    await assert.rejects(() => X.reply(env, account(), stored({ kind: "dm", authorId: ann.id, threadRef }), "x"), (e: any) => e instanceof InboxError && e.close);
  }
  assert.equal(posted.length, 0);
  assert.equal(xPeer("1000-2000", ME), "2000");
  assert.equal(xPeer("2000-3000", ME), null);
});

await test("a token that ran out is renewed once for the whole poll (X's refresh tokens work once), and the connection stays", async () => {
  reset();
  await connect(DM_SCOPES, Date.now() - 1000);
  start(ann), writes(ann, "hi");
  const r = await poll();
  assert.equal(r.messages.length, 1);
  assert.equal(seen.filter((s) => s.url.pathname === "/2/oauth2/token").length, 1);
  assert.equal(account().last_error ?? null, null);
  const used = new Set(seen.filter((s) => s.url.pathname !== "/2/oauth2/token").map((s) => s.auth));
  assert.deepEqual([...used], [`Bearer xat-${tokens.n}`]);
});

await test("two runs renew at the same moment: one wins, the account stays connected and keeps the new tokens", async () => {
  reset();
  await connect(DM_SCOPES, Date.now() - 1000);
  const rows = [account(), account(), account()];
  const got = await Promise.all(rows.map((r) => accessToken(env, r)));
  assert.deepEqual(got, rows.map(() => `xat-${tokens.n}`), "each gets the one new token, none a false error");
  const a = account();
  assert.equal(a.last_error ?? null, null);
  assert.equal(await accessToken(env, a), `xat-${tokens.n}`);
});

await test("cursors: the old plain id, the new one, and nonsense", () => {
  assert.deepEqual(xCursor("123"), { n: "123", rest: null, dm: null });
  assert.deepEqual(xCursor(null), { n: null, rest: null, dm: null });
  assert.deepEqual(xCursor('{"n":"1","d":"2"}'), { n: "1", rest: null, dm: { d: "2" } });
  assert.deepEqual(xCursor('{"n":"x","d":"y"}'), { n: null, rest: null, dm: null });
  assert.deepEqual(xCursor("{broken"), { n: null, rest: null, dm: null });
});

await test("the company goes, or another X account comes in its place: the waiting chats go", async () => {
  reset();
  odd = (s) => (s.url.pathname.endsWith("/events") ? new Response("{}", { status: 500 }) : undefined);
  start(ann), writes(ann, "x");
  await poll();
  assert.equal(waiting().length, 1);
  odd = (s) => (s.url.pathname.includes("revoke") ? new Response("{}") : undefined);
  await saveAccount(env, "c1", "x", { profile: { id: "1001", handle: "other" }, tokens: { access: "a", refresh: "r", expiresAt: Date.now() + 7200_000, scopes: DM_SCOPES } } as any);
  assert.equal(waiting().length, 0);
  main.exec("INSERT INTO social_x_chat (company_id, account_key, chat, newest, read_to, since, turn_at) VALUES ('c1', 'k', '1-2', '9', '1', 1, 1), ('c2', 'k', '1-2', '9', '1', 1, 1)");
  await forgetSocialAccounts(env, "c1").catch(() => {});
  assert.deepEqual(waiting().map((w) => w.company_id), ["c2"]);
  main.exec("DELETE FROM social_x_chat");
  await connect();
});

await test("from the date X is charged: each DM event read is paid once, from credit that is there; without it the chat waits with a note, and comes after a top-up", async () => {
  const free = X_CHARGED.from;
  X_CHARGED.from = "2026-01-01T00:00:00Z";
  try {
    reset();
    await connect();
    start(ann);
    writes(ann, "Still open?");
    const spent = () => q("SELECT amount_micros FROM wallet_ledger WHERE kind = 'x_reads'").reduce((a, r) => a - r.amount_micros, 0);
    const none = await poll();
    assert.equal(none.messages.length, 0);
    assert.match(String(note()), /the company's usage wallet has no credit/);
    main.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 1000000, 'seed', '')").run();
    const r = await poll(none.cursor);
    assert.deepEqual(r.messages.map((m) => m.body), ["Still open?"]);
    assert.equal(spent(), 22_000, "the event, and who wrote it");
    assert.equal(taken("x_inbox:c1"), 22_000);
    assert.equal(note(), null);
  } finally {
    X_CHARGED.from = free;
    reset();
  }
});

await test("the log has no text, id, name or key", () => {
  const all = logs.join("\n");
  assert.ok(logs.length > 5, "there were lines");
  for (const s of ["blue one", "secret", "hi\n", ann.id, "user2000", "Person", blob, "xat-", "xrt-", "encoded"]) assert.ok(!all.includes(s), s.slice(0, 20));
});

await test("in workerd with production's module loader: the kit starts and reads and answers as here", async () => {
  const c = (reset(), start(ann));
  writes(ann, "over there");
  const given = { cfg: xchatConfig(env), records, events: [...c.keyEvents, ...c.events.map((e) => e.encoded_event)], keys: c.keyEvents.map((encoded_event) => ({ key_version: c.version, conversation_id: rest(ann), encoded_event })), chat: pair(ann) };
  const out = await build({
    stdin: {
      contents: `export default { async fetch() {
        const { XChatSession } = await import("./src/capabilities/social/xchat-kit.ts");
        const g = ${JSON.stringify(given)};
        const s = new XChatSession(g.cfg, "1000", { publicKeys: async (id) => g.records[id] || [], conversationKeys: async () => g.keys });
        const read = await s.read(g.events);
        const sent = await s.encrypt(g.chat, "from workerd");
        s.free();
        return Response.json({ texts: read.messages.map((m) => m.text), body: sent.body });
      } }`,
      resolveDir: ROOT,
      loader: "js"
    },
    bundle: true,
    format: "esm",
    write: false,
    external: ["*.wasm"],
    logLevel: "error"
  });
  const code = out.outputFiles[0].text.replace(/from\s*"[^"]*chat_xdk_wasm_bg\.wasm"/, 'from "./kit.wasm"');
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "w",
          compatibilityDate: "2024-12-01",
          compatibilityFlags: ["nodejs_compat", "new_module_registry"],
          manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: code }, "kit.wasm": { type: "wasm", contents: readFileSync(join(VENDOR, "chat_xdk_wasm_bg.wasm")) } } },
          env: {}
        }
      }
    ]
  } as any);
  try {
    const res = await mf.dispatchFetch("http://x/");
    const text = await res.text();
    assert.equal(res.status, 200, text.slice(0, 300));
    const r = JSON.parse(text);
    assert.deepEqual(r.texts, ["over there"]);
    assert.equal(opens(ann, r.body).content.text, "from workerd");
  } finally {
    await mf.dispose();
  }
});

console.log = say;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
