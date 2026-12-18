// Tests for the meet app template of the add-meetings skill
// (skills/add-meetings/template*.md): its files exactly as the skill serves
// them, deployed to a company's preview (scripts/app-fakes.ts: the app code
// really runs; the Worker Loader, AppHosts and SQLite are fakes), with
// env.MEET the platform's own proxy (AppMeet, src/capabilities/meet/meet.ts)
// on D1 in SQLite (migrations 0013 and 0078) and RealtimeKit's REST API
// faked. Covered: the company room made once (also when several arrive at
// once) and reused, a fresh one when it is full of participants; guests
// with the guest preset (the waiting room) and a token; hosts only after
// sign-in (config.js hosts), with the host preset; recording started by a
// host only, stopped by anyone who joined (a signed ticket; forged, missing,
// expired or another meeting's refused), transcription and the summary on
// and off with it; the follow-up from a guest's address; /r/<meeting id>
// for the company's meetings in this environment only; a full call and the
// day's limit said plainly; the website's /meet page. The clock is fixed
// (Date.now); RealtimeKit, Resend and the sign-in API's broker are faked.
// Run: node scripts/check.mjs meetings
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { fakeCompany, hostControlOf } from "./app-fakes";
import { parseAppSettings, AppGateway } from "../src/capabilities/hosting/apps";
import { APP_AUTH_API_HOST, resetAppAuthOnCache } from "../src/capabilities/hosting/app-auth";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { AppMeet, MEET_LIMITS } from "../src/capabilities/meet/meet";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const SKILL = join(ROOT, "skills/add-meetings");
const HOUR = 3_600_000;
const FOUNDER = "founder@acme.example";
const PREVIEW_HOST = "meet--preview-abcd1234--acme.openpolsia.app";

// ---------- The clock ----------

const START = Date.parse("2027-03-26T09:00:00Z");
let clock = START;
Date.now = () => clock;
const today = () => new Date(clock).toISOString().slice(0, 10);

// ---------- RealtimeKit's REST API, faked ----------

const RTK_PREFIX = "/client/v4/accounts/acct_test/realtime/kit/rtk_app";
const rtk = {
  meetings: new Map<string, any>(),
  participants: [] as any[],
  recordings: new Map<string, any>(),
  calls: [] as { method: string; path: string; body: any }[],
  down: false,
  reset() {
    this.meetings.clear();
    this.participants.length = 0;
    this.recordings.clear();
    this.calls.length = 0;
    this.down = false;
  }
};
const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const notFound = () => Response.json({ success: false, error: { code: 404, message: "Not found" } }, { status: 404 });

function rtkAnswer(method: string, path: string, body: any): Response {
  if (rtk.down) return Response.json({ success: false, error: { message: "internal error" } }, { status: 500 });
  let m: RegExpExecArray | null;
  if (method === "POST" && path === "/meetings") {
    const meeting = { id: randomUUID(), status: "ACTIVE", created_at: new Date(clock).toISOString(), ...body };
    rtk.meetings.set(meeting.id, meeting);
    return ok(meeting, 201);
  }
  if ((m = /^\/meetings\/([0-9a-f-]{36})$/.exec(path))) {
    const meeting = rtk.meetings.get(m[1]);
    if (!meeting) return notFound();
    if (method === "PATCH") Object.assign(meeting, body);
    return ok(meeting);
  }
  if (method === "POST" && (m = /^\/meetings\/([0-9a-f-]{36})\/participants$/.exec(path))) {
    if (!rtk.meetings.has(m[1])) return notFound();
    const p = { id: randomUUID(), meeting_id: m[1], ...body, token: "rtk_token_" + (rtk.participants.length + 1) };
    rtk.participants.push(p);
    return ok(p, 201);
  }
  if (method === "POST" && path === "/recordings") {
    const r = { id: randomUUID(), meeting_id: body.meeting_id, status: "RECORDING", max_seconds: body.max_seconds };
    rtk.recordings.set(r.id, r);
    return ok(r, 201);
  }
  if (method === "GET" && (m = /^\/recordings\/active-recording\/([0-9a-f-]{36})$/.exec(path))) {
    const r = [...rtk.recordings.values()].find((x) => x.meeting_id === m![1] && x.status === "RECORDING");
    return r ? ok(r) : notFound();
  }
  if ((m = /^\/recordings\/([0-9a-f-]{36})$/.exec(path))) {
    const r = rtk.recordings.get(m[1]);
    if (!r) return notFound();
    if (method === "PUT" && body.action === "stop") r.status = "UPLOADING";
    return ok(r);
  }
  return notFound();
}

// ---------- Resend, the sign-in API, RealtimeKit ----------

const emails: any[] = [];
let gateway: AppGateway | null = null;
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === APP_AUTH_API_HOST) return gateway!.fetch(req);
  if (u.hostname === "api.resend.com" && u.pathname === "/emails") {
    emails.push(await req.json());
    return Response.json({ id: `email_${emails.length}` });
  }
  if (u.hostname === "api.cloudflare.com" && u.pathname.startsWith(RTK_PREFIX + "/")) {
    assert.equal(req.headers.get("authorization"), "Bearer rtk_platform_token", "the platform's token, never the app's");
    const body = req.method === "GET" || req.method === "DELETE" ? null : await req.json().catch(() => null);
    const path = u.pathname.slice(RTK_PREFIX.length);
    rtk.calls.push({ method: req.method, path, body });
    // A network's time: other requests to the app go on meanwhile
    await new Promise((r) => setTimeout(r, 2));
    return rtkAnswer(req.method, path, body);
  }
  throw new Error("no internet in tests: " + u.hostname);
}) as typeof fetch;

// ---------- D1: the meet tables and daily caps on SQLite ----------

function meetD1(stub: any) {
  const db = new DatabaseSync(":memory:");
  for (const f of ["0013_daily_caps.sql", "0078_meet.sql", "0114_meet_transcripts.sql"]) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const local = (q: string) => /\b(daily_cap|meet_[a-z_]+)\b/.test(q);
  const stmt = (q: string, args: any[]) => ({
    first: async () => (local(q) ? ((db.prepare(q).get(...args) as any) ?? null) : stub.prepare(q).bind(...args).first()),
    run: async () => (local(q) ? db.prepare(q).run(...args) : stub.prepare(q).bind(...args).run()),
    all: async () => (local(q) ? { results: db.prepare(q).all(...args) } : stub.prepare(q).bind(...args).all())
  });
  return { db, d1: { prepare: (q: string) => ({ ...stmt(q, []), bind: (...args: any[]) => stmt(q, args) }) } };
}

// ---------- The template, as the skill serves it ----------

function templateFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ["template.md", "template-server.md"]) {
    const md = readFileSync(join(SKILL, f), "utf8");
    for (const m of md.matchAll(/^## apps\/meet\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) {
      assert.ok(!(m[1] in out), `${m[1]} once`);
      out[m[1]] = m[2] + "\n";
    }
  }
  return out;
}
const TEMPLATE = templateFiles();
const SKILL_MD = readFileSync(join(SKILL, "SKILL.md"), "utf8");

function config(hosts = [FOUNDER]) {
  const c = TEMPLATE["config.js"];
  assert.match(c, /hosts: \[\],/);
  return c.replace(/hosts: \[\],/, `hosts: ${JSON.stringify(hosts)},`);
}

/** A company with the meet app deployed (a preview); env.MEET is AppMeet
 *  itself, its arguments and answers copied as RPC copies them. */
async function setup(o: { hosts?: string[] } = {}) {
  resetAppAuthOnCache();
  rtk.reset();
  emails.length = 0;
  const c = fakeCompany();
  const { db, d1 } = meetD1(c.workerEnv.DB);
  c.workerEnv.DB = d1;
  c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp), appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))) }) };
  gateway = Object.assign(Object.create(AppGateway.prototype), { env: c.workerEnv, ctx: { props: { companyId: "c1", app: "meet", tier: "paid", env: "preview" }, waitUntil() {} } }) as AppGateway;
  const meetCalls: { method: string; args: any[]; props: any }[] = [];
  const meetOf = (props: any) => {
    const e = new (AppMeet as any)();
    e.ctx = { props };
    e.env = { DB: d1, CF_ACCOUNT_ID: "acct_test", CF_REALTIME_TOKEN: "rtk_platform_token", CF_REALTIME_APP_ID: "rtk_app" };
    return new Proxy({}, {
      get: (_t, method) =>
        typeof method === "string" && typeof e[method] === "function"
          ? async (...args: any[]) => {
              meetCalls.push({ method, args: structuredClone(args), props });
              return structuredClone(await e[method](...structuredClone(args)));
            }
          : undefined
    });
  };
  c.hosts.exports.AppMeet = (x: any) => meetOf(x.props);
  const files: Record<string, string> = { ...TEMPLATE, "config.js": config(o.hosts) };
  for (const [p, content] of Object.entries(files)) c.write(`apps/meet/${p}`, content);
  const out = await c.apps.deploy({ name: "meet" }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  let n = 0;
  const req = async (path: string, init: RequestInit & { ip?: string; cookie?: string; json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? `203.0.113.${++n % 250}`);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
    const body = init.json !== undefined ? JSON.stringify(init.json) : init.body;
    if (init.json !== undefined) headers.set("content-type", "application/json");
    const r = await c.apps.serve("meet", "preview", new Request(`https://${PREVIEW_HOST}${path}`, { ...init, body, headers, redirect: "manual" }));
    assert.equal(r.error, undefined, String(r.error));
    return r.response;
  };
  const join = async (body: Record<string, unknown>, cookie?: string) => {
    const r = await req("/api/join", { method: "POST", json: body, cookie });
    return { status: r.status, j: (await r.json()) as any };
  };
  const record = async (body: Record<string, unknown>, cookie?: string) => {
    const r = await req("/api/record", { method: "POST", json: body, cookie });
    return { status: r.status, j: (await r.json()) as any };
  };
  const rows = async (sql: string) => {
    const q = (await c.apps.queryDb({ name: "meet", env: "preview", sql })) as any;
    assert.equal(q.error, undefined, String(q.error));
    return q.rows as any[];
  };
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app: "meet", env: "preview", limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  const meetingRow = (id: string) => db.prepare("SELECT * FROM meet_meeting WHERE id = ?").get(id) as any;
  /** Someone who joined is in the call now (RealtimeKit's joined event, as the platform keeps it) */
  const enter = (who: { j: { meetingId: string; participantId: string } }) => {
    const p = db.prepare("SELECT custom_id FROM meet_participant WHERE participant_id = ?").get(who.j.participantId) as any;
    db.prepare("INSERT INTO meet_presence (peer_id, meeting_id, company_id, custom_id, joined_at) VALUES (?, ?, 'c1', ?, ?)").run("peer-" + who.j.participantId, who.j.meetingId, p.custom_id, clock);
  };
  return { c, db, d1, req, join, record, rows, logs, meetCalls, meetOf, meetingRow, enter };
}
type T = Awaited<ReturnType<typeof setup>>;

const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/** Sign in by email link (the platform's, handleAuth); the session cookie, or null when no link came */
async function login(t: T, email: string): Promise<string | null> {
  emails.length = 0;
  const asked = await t.req("/auth/email", form({ email }));
  assert.equal(asked.status, 200);
  const mail = emails.find((e) => e.to === email);
  if (!mail) return null;
  const link = new URL(mail.text.match(/https:\/\/\S+\/auth\/email\?t=\S+/)![0]);
  const done = await t.req("/auth/email", form({ t: link.searchParams.get("t")! }));
  assert.equal(done.status, 303);
  return done.headers.getSetCookie().find((l) => l.startsWith("__Host-op_session="))!.split(";")[0];
}

const participantsOf = (meetingId: string) => rtk.participants.filter((p) => p.meeting_id === meetingId);
const callsTo = (method: string, re: RegExp) => rtk.calls.filter((x) => x.method === method && re.test(x.path));

// =====================================================================

await test("the skill serves the template's four files; its settings pass deployApp's checks (meet, email, sign-in)", () => {
  assert.deepEqual(Object.keys(TEMPLATE).sort(), ["config.js", "index.js", "openpolsia.json", "page.js"]);
  const s = parseAppSettings(TEMPLATE["openpolsia.json"]) as any;
  assert.ok(!("error" in s), JSON.stringify(s));
  assert.deepEqual(s.meet, { webhook: null, events: [] });
  assert.equal(s.email, true);
  assert.equal(s.auth, true);
  for (const f of ["config.js", "openpolsia.json", "page.js", "index.js", "template.md", "template-server.md"]) assert.ok(SKILL_MD.includes(f), `SKILL.md names ${f}`);
  for (const [f, code] of Object.entries(TEMPLATE)) for (const [, dep] of code.matchAll(/from "\.\/([a-z_-]+\.js)"/g)) assert.ok(dep === "__openpolsia.js" || dep in TEMPLATE, `${f} imports ${dep}`);
  // The UI kit and SDK at a pinned major version, not @latest
  assert.match(TEMPLATE["page.js"], /@cloudflare\/realtimekit-ui@2\.\d+\.\d+\/loader\/index\.es2017\.js/, "an exact version");
  assert.match(TEMPLATE["page.js"], /@cloudflare\/realtimekit@2\.\d+\.\d+\/dist\/browser\.js/);
  assert.ok(!TEMPLATE["page.js"].includes("@latest"));
  // Meetings never record from the start
  assert.match(TEMPLATE["index.js"], /record_on_start: false/);
  assert.ok(!/record_on_start: true/.test(TEMPLATE["index.js"]));
});

await test("the company room: made on the first join (once, also when three arrive at once), then reused; guests get the waiting room's preset and a token", async () => {
  const t = await setup();
  try {
    const home = await t.req("/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /<h1>Call with Acme Studio<\/h1>/);
    assert.match(html, /name="name"/);
    assert.match(html, /Email \(optional, for the follow-up\)/);
    assert.match(html, /href="\/auth\/login\?next=%2F">Host\? Sign in/);
    assert.ok(!/>Join as host</.test(html));
    assert.equal(rtk.calls.length, 0, "a page view makes no meeting");
    const three = await Promise.all(["Ann", "Bo", "Cy"].map((name) => t.join({ room: "", as: "guest", name })));
    assert.deepEqual(three.map((x) => x.status), [200, 200, 200], JSON.stringify(three));
    assert.equal(callsTo("POST", /^\/meetings$/).length, 1, "one meeting");
    const id = three[0].j.meetingId;
    assert.ok(three.every((x) => x.j.meetingId === id));
    const made = callsTo("POST", /^\/meetings$/)[0].body;
    assert.equal(made.title, "Call with Acme Studio");
    assert.equal(made.record_on_start, false);
    assert.equal(made.transcribe_on_end, false);
    assert.equal(made.summarize_on_end, false);
    const row = t.meetingRow(id);
    assert.deepEqual([row.company_id, row.app, row.env, row.notes, row.transcribe], ["c1", "meet", "preview", 1, 0], "notes by the platform; no transcription until recording");
    for (const x of three) {
      assert.match(x.j.token, /^rtk_token_\d+$/);
      assert.equal(x.j.host, false);
      assert.match(x.j.ticket, new RegExp(`^${x.j.participantId}\\.\\d+\\.[0-9a-f]{64}$`));
    }
    assert.deepEqual(participantsOf(id).map((p) => p.preset_name), ["group_call_guest", "group_call_guest", "group_call_guest"]);
    assert.deepEqual(participantsOf(id).map((p) => p.name).sort(), ["Ann", "Bo", "Cy"]);
    assert.ok(participantsOf(id).every((p) => /^guest-[a-z0-9]{16}$/.test(p.custom_participant_id)), "never the visitor's email as an id");
    // Later: the same room
    clock += HOUR;
    const later = await t.join({ room: "", as: "guest", name: "Di" });
    assert.equal(later.j.meetingId, id);
    assert.equal(callsTo("POST", /^\/meetings$/).length, 1);
    assert.deepEqual(await t.rows("SELECT name, email, host FROM joined ORDER BY created_ms, name"), [
      { name: "Ann", email: null, host: 0 },
      { name: "Bo", email: null, host: 0 },
      { name: "Cy", email: null, host: 0 },
      { name: "Di", email: null, host: 0 }
    ]);
    // What a guest must give
    assert.deepEqual(await t.join({ room: "", as: "guest", name: " " }), { status: 400, j: { error: "Please enter your name." } });
    assert.deepEqual(await t.join({ room: "", as: "guest", name: "Ed", email: "not an email" }), { status: 400, j: { error: "Please enter a valid email address, or leave it empty." } });
    // At most 30 joins a day from one visitor
    const st: number[] = [];
    for (let i = 0; i < 31; i++) st.push((await t.req("/api/join", { method: "POST", json: { room: "", as: "guest", name: "Flo" }, ip: "198.51.100.9" })).status);
    assert.deepEqual(st, [...Array(30).fill(200), 429]);
  } finally {
    clock = START;
    t.c.cleanup();
  }
});

await test("a full company room (500 participants) or a busy old one: a fresh room, by itself", async () => {
  const t = await setup();
  try {
    const first = (await t.join({ room: "", as: "guest", name: "Ann" })).j.meetingId;
    // RealtimeKit's 500 participants per meeting, as the proxy counts them
    const ins = t.db.prepare("INSERT INTO meet_participant (meeting_id, custom_id, participant_id, company_id, created_at) VALUES (?, ?, ?, 'c1', '2027-03-26')");
    for (let i = 0; i < MEET_LIMITS.participantsPerMeeting; i++) ins.run(first, `x${i}`, `p${i}`);
    const next = await t.join({ room: "", as: "guest", name: "Bo" });
    assert.equal(next.status, 200, JSON.stringify(next.j));
    assert.notEqual(next.j.meetingId, first);
    assert.equal(callsTo("POST", /^\/meetings$/).length, 2);
    // 450 joins, then two quiet hours: the next one starts a fresh room
    const room = t.c.facets.storages.get("meet:preview")!;
    room.sql.exec("UPDATE room SET joins = 450");
    assert.equal((await t.join({ room: "", as: "guest", name: "Cy" })).j.meetingId, next.j.meetingId, "not while people are joining");
    room.sql.exec("UPDATE room SET joins = 450");
    clock += 3 * HOUR;
    const fresh = await t.join({ room: "", as: "guest", name: "Di" });
    assert.notEqual(fresh.j.meetingId, next.j.meetingId);
    assert.deepEqual(await t.rows("SELECT joins FROM room"), [{ joins: 1 }]);
  } finally {
    clock = START;
    t.c.cleanup();
  }
});

await test("hosts: only config.js hosts can sign in; a host joins with the host preset; a host taken out is out at once", async () => {
  const t = await setup();
  try {
    const anon = await t.join({ room: "", as: "host" });
    assert.equal(anon.status, 401);
    assert.deepEqual(anon.j, { error: "Sign in as the host first.", login: "/auth/login?next=%2F" });
    assert.equal(rtk.calls.length, 0);
    assert.equal(await login(t, "someone@else.example"), null, "no link for an address that isn't a host");
    const cookie = (await login(t, FOUNDER))!;
    assert.ok(cookie);
    const page = await (await t.req("/", { cookie })).text();
    assert.match(page, /Signed in as founder@acme\.example/);
    assert.match(page, />Join as host</);
    assert.match(page, /action="\/auth\/logout\?next=%2F"/);
    assert.ok(!/name="name"/.test(page));
    const host = await t.join({ room: "", as: "host" }, cookie);
    assert.equal(host.status, 200, JSON.stringify(host.j));
    assert.equal(host.j.host, true);
    const p = participantsOf(host.j.meetingId)[0];
    assert.equal(p.preset_name, "group_call_host");
    assert.equal(p.name, "Acme Studio", "an email sign-in has no name: the business");
    assert.equal(p.custom_participant_id, "host-" + createHash("sha256").update(FOUNDER).digest("hex").slice(0, 16));
    // A request from another site doesn't count as the host
    const other = await t.req("/api/join", { method: "POST", json: { room: "", as: "host" }, cookie, headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(other.status, 401);
    // Taken out of hosts (deployed again): the same session is a visitor's
    t.c.write("apps/meet/config.js", config([]));
    assert.equal((await t.c.apps.deploy({ name: "meet" }, "acme")).error, undefined);
    assert.match(await (await t.req("/", { cookie })).text(), /Host\? Sign in/);
    assert.equal((await t.join({ room: "", as: "host" }, cookie)).status, 401);
    assert.equal(await login(t, FOUNDER), null, "and gets no new link");
  } finally {
    t.c.cleanup();
  }
});

await test("recording: only a host starts it; anyone in the call stops it (their signed ticket, and in the call: not the waiting room); transcription and the summary go on and off with it", async () => {
  const t = await setup();
  try {
    const guest = await t.join({ room: "", as: "guest", name: "Ann", email: "Ann@Client.example" });
    const id = guest.j.meetingId;
    // Joining sets no follow-up (a visitor in the waiting room isn't in the call)
    assert.equal(t.meetingRow(id).follow_up, null);
    t.enter(guest);
    // A guest can't start it (with or without a ticket)
    assert.deepEqual(await t.record({ meetingId: id, action: "start", ticket: guest.j.ticket }), { status: 403, j: { error: "Only the host can start recording." } });
    assert.equal(callsTo("POST", /^\/recordings$/).length, 0);
    const cookie = (await login(t, FOUNDER))!;
    const host = await t.join({ room: "", as: "host" }, cookie);
    assert.equal(host.j.meetingId, id);
    t.enter(host);
    // Someone who stays in the waiting room, with an address and a valid ticket
    const waiting = await t.join({ room: "", as: "guest", name: "Eve", email: "eve@elsewhere.example" });
    const before = rtk.calls.length;
    const on = await t.record({ meetingId: id, action: "start" }, cookie);
    assert.deepEqual(on, { status: 200, j: { recording: true } });
    const started = callsTo("POST", /^\/recordings$/);
    assert.equal(started.length, 1);
    assert.equal(started[0].body.meeting_id, id);
    const patch = rtk.calls.slice(before).find((x) => x.method === "PATCH" && x.path === `/meetings/${id}`)!;
    assert.deepEqual(patch.body, { transcribe_on_end: false, summarize_on_end: false }, "never RealtimeKit's: that covers the whole call");
    assert.equal(t.meetingRow(id).transcribe, 1);
    assert.deepEqual(JSON.parse(t.meetingRow(id).follow_up), { email: "ann@client.example", name: "Ann" }, "the call's guest, not the later one in the waiting room");
    // The waiting-room visitor's ticket is valid, but they aren't in the call
    assert.deepEqual(await t.record({ meetingId: id, action: "stop", ticket: waiting.j.ticket }), { status: 403, j: { error: "Only people in this call can stop the recording." } });
    // Again (the host's page syncs when the call's own controls started it): no second recording
    assert.equal((await t.record({ meetingId: id, action: "start" }, cookie)).status, 200);
    assert.equal(callsTo("POST", /^\/recordings$/).length, 1);
    // Stopping needs a ticket of this meeting, signed by the app
    const [pid, exp, sig] = guest.j.ticket.split(".");
    const flip = (s: string) => s.slice(0, -1) + (s.endsWith("0") ? "1" : "0");
    for (const bad of [undefined, "", "nonsense", `${pid}.${exp}.${flip(sig)}`, `${pid}.${Number(exp) + 1}.${sig}`, `${host.j.participantId}.${exp}.${sig}`]) {
      assert.deepEqual(await t.record({ meetingId: id, action: "stop", ticket: bad }), { status: 403, j: { error: "Only people in this call can stop the recording." } }, String(bad));
    }
    // A ticket of another meeting
    const elsewhere = await t.meetOf({ companyId: "c1", app: "book", env: "preview", tier: "paid" }).createMeeting({ title: "Intro call with Bo" });
    const there = await t.join({ room: elsewhere.id, as: "guest", name: "Bo" });
    assert.equal((await t.record({ meetingId: id, action: "stop", ticket: there.j.ticket })).status, 403);
    assert.equal(callsTo("PUT", /^\/recordings\//).length, 0);
    assert.equal([...rtk.recordings.values()][0].status, "RECORDING");
    // Expired (a day later): refused
    clock += 25 * HOUR;
    assert.equal((await t.record({ meetingId: id, action: "stop", ticket: guest.j.ticket })).status, 403);
    clock = START + HOUR;
    // The guest's own ticket, no session: stopped, and a next recording isn't written out by itself
    const mark = rtk.calls.length;
    const off = await t.record({ meetingId: id, action: "stop", ticket: guest.j.ticket });
    assert.deepEqual(off, { status: 200, j: { recording: false, was: true } });
    const after = rtk.calls.slice(mark).filter((x) => x.method !== "GET");
    assert.deepEqual(after.map((x) => `${x.method} ${x.path.replace(/[0-9a-f-]{36}/g, "<id>")}`), ["PATCH /meetings/<id>", "PUT /recordings/<id>"]);
    assert.deepEqual(after[0].body, { transcribe_on_end: false, summarize_on_end: false });
    assert.deepEqual(after[1].body, { action: "stop" });
    assert.equal(t.meetingRow(id).transcribe, 0);
    assert.equal([...rtk.recordings.values()][0].status, "UPLOADING");
    // Stopping when nothing records: transcription stays off, nothing else
    const mark2 = rtk.calls.length;
    assert.equal((await t.record({ meetingId: id, action: "stop" }, cookie)).status, 200, "a host stops without a ticket");
    assert.equal(rtk.calls.slice(mark2).filter((x) => x.method === "PUT").length, 0);
    const logs = await t.logs();
    assert.ok(logs.includes(`log recording ${id}: started by ${FOUNDER}`), logs.join("\n"));
    assert.ok(logs.includes(`log recording ${id}: stopped by a participant`));
  } finally {
    clock = START;
    t.c.cleanup();
  }
});

/** The room page's own script, run against the app with a pretend call: who is
 *  in it and what RealtimeKit says about the recording are set by the test.
 *  Its waits (setTimeout) run when the test says: tick(). */
async function pageOf(t: T, cookie?: string) {
  const html = await (await t.req("/", { cookie })).text();
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1].replace("import(D.ui)", "ui()");
  const on: Record<string, ((x?: any) => void)[]> = {};
  const emitter = (kind: string, more: object = {}) => ({ on: (e: string, f: any) => void (on[`${kind}.${e}`] ??= []).push(f), ...more });
  const emit = (e: string, x?: any) => (on[e] || []).forEach((f) => f(x));
  const els: Record<string, any> = {};
  const $ = (id: string) => (els[id] ??= { id, hidden: false, textContent: "", style: {}, offsetHeight: 40, querySelector: () => ({}), querySelectorAll: () => [] });
  $("data").textContent = html.match(/id="data">([\s\S]*?)<\/script>/)![1];
  let here: string[] = [];
  const call = { self: emitter("self"), participants: { joined: emitter("joined", { toArray: () => here.map((customParticipantId) => ({ customParticipantId })) }) }, recording: emitter("recording", { recordingState: "IDLE" }) };
  const timers = new Map<number, () => void>();
  let n = 0;
  const posted: { body: any; status: number; j: any }[] = [];
  let place: any = null;
  const fetchHere = async (path: string, init: any) => {
    const r = await t.req(path, { method: "POST", json: JSON.parse(init.body), cookie });
    const j = (await r.json()) as any;
    if (path === "/api/join") place = j;
    else posted.push({ body: JSON.parse(init.body), status: r.status, j });
    return Response.json(j, { status: r.status });
  };
  const AsyncFunction = (async () => {}).constructor as any;
  await new AsyncFunction("document", "window", "fetch", "FormData", "confirm", "location", "addEventListener", "setTimeout", "clearTimeout", "ui", script)(
    { getElementById: $ },
    { RealtimeKitClient: { init: async () => call } },
    fetchHere,
    class { *[Symbol.iterator]() { if (!cookie) yield* [["name", "Ann"], ["email", "ann@client.example"]]; } },
    () => true,
    {},
    () => {},
    (f: () => void) => (timers.set(++n, f), n),
    (id: number) => timers.delete(id),
    async () => ({ defineCustomElements() {} })
  );
  const settle = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 4));
  };
  await $("join").onsubmit({ preventDefault() {} });
  return {
    place: place as any,
    posted,
    bar: () => ({ text: $("bartext").textContent as string, button: $("barbtn").hidden ? null : ($("barbtn").textContent as string), red: $("bar").className === "on" }),
    press: async () => ($("barbtn").onclick(), await settle()),
    joined: async () => (emit("self.roomJoined"), await settle()),
    waiting: async () => (emit("self.waitlisted"), await settle()),
    /** Who else is in the call now */
    others: async (ids: string[]) => {
      const more = ids.length > here.length;
      here = ids;
      emit(more ? "joined.participantJoined" : "joined.participantLeft");
      await settle();
    },
    says: async (state: string) => (((call.recording as any).recordingState = state), emit("recording.recordingUpdate", state), await settle()),
    /** The page's waits are over */
    tick: async () => {
      const now = [...timers.values()];
      timers.clear();
      now.forEach((f) => f());
      await settle();
      return now.length;
    }
  };
}

const active = () => [...rtk.recordings.values()].filter((r) => r.status === "RECORDING").length;

await test("Record pressed alone waits: it starts when someone is in the call, with them as the follow-up; stops when one person is left, and goes on when someone is back", async () => {
  const t = await setup();
  try {
    const cookie = (await login(t, FOUNDER))!;
    const host = await pageOf(t, cookie);
    await host.joined();
    assert.deepEqual(host.bar(), { text: "", button: "\u25CF Record", red: false });
    // 18 December 2026: the host pressed Record minutes before the guest came
    await host.press();
    assert.deepEqual(host.bar(), { text: "Recording starts when someone else is in the call.", button: "Cancel", red: false });
    await host.tick();
    assert.equal(rtk.recordings.size, 0, "nothing is recorded");
    // Cancel, and again
    await host.press();
    assert.equal(host.bar().button, "\u25CF Record");
    await host.press();
    const guest = await t.join({ room: "", as: "guest", name: "Ann", email: "ann@client.example" });
    const id = guest.j.meetingId;
    const ann = participantsOf(id).find((p) => p.name === "Ann")!.custom_participant_id;
    await host.others([ann]);
    assert.equal(active(), 1, "the guest is in: it records");
    // (the platform hasn't heard of the guest yet: the host's page has)
    assert.deepEqual(JSON.parse(t.meetingRow(id).follow_up), { email: "ann@client.example", name: "Ann" });
    assert.equal(t.meetingRow(id).transcribe, 1);
    await host.says("RECORDING");
    assert.deepEqual(host.bar(), { text: "\u25CF This call is being recorded and transcribed.", button: "Stop recording", red: true });
    // A short drop: nothing changes
    await host.others([]);
    assert.equal(active(), 1);
    await host.others([ann]);
    assert.equal(await host.tick(), 0);
    assert.equal(active(), 1);
    // Gone: it stops, transcription too
    await host.others([]);
    await host.tick();
    assert.equal(active(), 0);
    assert.equal(t.meetingRow(id).transcribe, 0);
    assert.equal(host.bar().red, false);
    // Back before RealtimeKit said it stopped: the next one starts after that
    await host.others([ann]);
    assert.equal(active(), 0);
    await host.says("STOPPING");
    await host.says("IDLE");
    assert.equal(active(), 1);
    assert.equal(rtk.recordings.size, 2);
    await host.says("RECORDING");
    // The guest stops it: it stays off, also when people leave and come back
    t.enter(guest);
    assert.equal((await t.record({ meetingId: id, action: "stop", ticket: guest.j.ticket })).status, 200);
    await host.says("IDLE");
    await host.others([]);
    await host.tick();
    await host.others([ann]);
    await host.tick();
    assert.equal(active(), 0);
    assert.equal(rtk.recordings.size, 2);
    assert.equal(host.bar().button, "\u25CF Record");
    assert.ok((await t.logs()).includes(`log recording ${id}: stopped (one person left in the call)`));
  } finally {
    t.c.cleanup();
  }
});

await test("RealtimeKit still reports an earlier recording to who comes in: the bar goes, nothing starts by itself", async () => {
  const t = await setup();
  try {
    const cookie = (await login(t, FOUNDER))!;
    // A guest, in the waiting room and in the call: red until the server said twice there is none
    const guest = await pageOf(t);
    await guest.says("RECORDING");
    await guest.waiting();
    assert.equal(guest.bar().red, true);
    await guest.tick();
    assert.deepEqual([guest.bar().red, guest.bar().text], [false, "Waiting for the host to let you in\u2026"]);
    await guest.joined();
    await guest.tick();
    assert.equal(guest.bar().red, false);
    // The host, with the guest in the call, and alone
    const host = await pageOf(t, cookie);
    await host.says("RECORDING");
    await host.others(["guest-x"]);
    await host.joined();
    assert.deepEqual(host.bar(), { text: "", button: "\u25CF Record", red: false });
    const again = await pageOf(t, cookie);
    await again.says("RECORDING");
    await again.joined();
    await again.tick();
    assert.deepEqual(again.bar(), { text: "", button: "\u25CF Record", red: false });
    await again.others(["guest-x"]);
    assert.equal(rtk.recordings.size, 0, "nobody asked for a recording");
    // It can still be asked for
    await again.press();
    assert.equal(active(), 1);
    // Who comes in while one really runs stays red
    const late = await pageOf(t);
    await late.says("RECORDING");
    await late.others(["host-x"]);
    await late.joined();
    await late.tick();
    assert.equal(late.bar().red, true);
  } finally {
    t.c.cleanup();
  }
});

await test("a recording started alone from the call's own controls stops, and its sound isn't transcribed", async () => {
  const t = await setup();
  try {
    const host = await pageOf(t, (await login(t, FOUNDER))!);
    await host.joined();
    const id = host.place.meetingId;
    const r1 = { id: randomUUID(), meeting_id: id, status: "RECORDING" };
    rtk.recordings.set(r1.id, r1);
    await host.says("RECORDING");
    assert.equal(host.bar().red, true);
    assert.equal(t.meetingRow(id).transcribe, 0);
    await host.tick();
    assert.equal(r1.status, "UPLOADING", "stopped");
    assert.equal(t.meetingRow(id).transcribe, 0);
    await host.says("IDLE");
    assert.equal(host.bar().text, "Recording starts when someone else is in the call.");
  } finally {
    t.c.cleanup();
  }
});

await test("a guest who just came in can stop the recording, before the platform heard of them; from the waiting room there is no button", async () => {
  const t = await setup();
  try {
    const cookie = (await login(t, FOUNDER))!;
    t.enter(await t.join({ room: "", as: "host" }, cookie));
    const guest = await pageOf(t);
    const id = guest.place.meetingId;
    const me = participantsOf(id).find((p) => p.name === "Ann")!.custom_participant_id;
    const boss = participantsOf(id).find((p) => p.name !== "Ann")!.custom_participant_id;
    assert.equal((await t.record({ meetingId: id, action: "start", people: [me] }, cookie)).status, 200);
    await guest.waiting();
    await guest.says("RECORDING");
    assert.deepEqual(guest.bar(), { text: "Waiting for the host to let you in\u2026 This call is being recorded and transcribed.", button: null, red: true });
    await guest.others([boss]);
    await guest.joined();
    assert.equal(guest.bar().button, "Stop recording");
    await guest.press();
    assert.deepEqual(guest.posted.filter((x) => x.body.action === "stop").map((x) => x.status), [403]);
    assert.deepEqual(guest.bar(), { text: "Stopping the recording\u2026", button: null, red: true });
    t.enter({ j: guest.place });
    await guest.tick();
    assert.deepEqual(guest.posted.filter((x) => x.body.action === "stop").map((x) => x.status), [403, 200]);
    assert.equal(active(), 0);
    assert.deepEqual(guest.bar(), { text: "Recording stopped.", button: null, red: false });
    // Never heard of: the guest reads why, next to the button
    await guest.says("IDLE");
    assert.equal((await t.record({ meetingId: id, action: "start", people: [me] }, cookie)).status, 200);
    t.db.prepare("DELETE FROM meet_presence WHERE custom_id = ?").run(me);
    await guest.says("RECORDING");
    await guest.press();
    for (let i = 0; i < 10; i++) await guest.tick();
    assert.deepEqual(guest.bar(), { text: "\u25CF This call is being recorded and transcribed. Only people in this call can stop the recording.", button: "Stop recording", red: true });
  } finally {
    t.c.cleanup();
  }
});

await test("a guest left alone isn't recorded either; a guest's page that lost sight of the others doesn't stop it for them", async () => {
  const t = await setup();
  try {
    const cookie = (await login(t, FOUNDER))!;
    const boss = await t.join({ room: "", as: "host" }, cookie);
    t.enter(boss);
    const guest = await pageOf(t);
    const id = guest.place.meetingId;
    t.enter({ j: guest.place });
    const bossId = participantsOf(id).find((p) => p.name !== "Ann")!.custom_participant_id;
    await guest.others([bossId]);
    await guest.joined();
    assert.equal((await t.record({ meetingId: id, action: "start" }, cookie)).status, 200);
    await guest.says("RECORDING");
    await guest.others([]);
    await guest.tick();
    assert.equal(active(), 1, "the host is still in the call, as the platform knows");
    assert.equal(guest.bar().red, true);
    t.db.prepare("UPDATE meet_presence SET left_at = ? WHERE custom_id = ?").run(clock, bossId);
    await guest.tick();
    assert.equal(active(), 0);
  } finally {
    t.c.cleanup();
  }
});

await test("the follow-up when recording starts: the latest guest of this call with an address; in the company room nobody from an earlier call", async () => {
  const t = await setup();
  try {
    const cookie = (await login(t, FOUNDER))!;
    const a = await t.join({ room: "", as: "guest", name: "Ann", email: "ann@client.example" });
    const id = a.j.meetingId;
    // Five hours later, another call in the same room, its guest gave no address
    clock += 5 * HOUR;
    t.enter(await t.join({ room: "", as: "guest", name: "Bo" }));
    t.enter(await t.join({ room: "", as: "host" }, cookie));
    assert.equal((await t.record({ meetingId: id, action: "start" }, cookie)).status, 200);
    assert.equal(t.meetingRow(id).follow_up, null, "not Ann: her call was earlier");
    assert.equal((await t.record({ meetingId: id, action: "stop" }, cookie)).status, 200);
    // A meeting of the booking app keeps its own follow-up when its guest gave none
    const booked = await t.meetOf({ companyId: "c1", app: "book", env: "preview", tier: "paid" }).createMeeting({ title: "Intro call with Cy", notes: true, followUp: { email: "cy@client.example", name: "Cy" } });
    await t.join({ room: booked.id, as: "guest", name: "Cy" });
    await t.join({ room: booked.id, as: "host" }, cookie);
    assert.equal((await t.record({ meetingId: booked.id, action: "start" }, cookie)).status, 200);
    assert.deepEqual(JSON.parse(t.meetingRow(booked.id).follow_up), { email: "cy@client.example", name: "Cy" });
  } finally {
    clock = START;
    t.c.cleanup();
  }
});

await test("/r/<meeting id>: the company's meetings in this environment (the booking app's too); another company's or production's are refused", async () => {
  const t = await setup();
  try {
    const booked = await t.meetOf({ companyId: "c1", app: "book", env: "preview", tier: "paid" }).createMeeting({ title: "30-minute intro call with Ann" });
    const page = await t.req(`/r/${booked.id}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<h1>30-minute intro call with Ann<\/h1>/);
    assert.match(html, new RegExp(`"room":"${booked.id}"`));
    assert.match(html, new RegExp(`href="/auth/login\\?next=%2Fr%2F${booked.id}"`));
    const g = await t.join({ room: booked.id, as: "guest", name: "Ann" });
    assert.equal(g.status, 200);
    assert.equal(g.j.meetingId, booked.id);
    assert.equal(participantsOf(booked.id).length, 1);
    // /meet?r=<id> on the website keeps the query: here it opens that meeting
    const r = await t.req(`/?r=${booked.id}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), `https://${PREVIEW_HOST}/r/${booked.id}`);
    const elsewhere = [
      await t.meetOf({ companyId: "c2", app: "meet", env: "preview", tier: "paid" }).createMeeting({ title: "Another company's" }),
      await t.meetOf({ companyId: "c1", app: "meet", env: "production", tier: "paid" }).createMeeting({ title: "The live app's" })
    ];
    for (const m of elsewhere) {
      const res = await t.req(`/r/${m.id}`);
      assert.equal(res.status, 404);
      assert.match(await res.text(), /This call link doesn&#39;t work|This call link doesn't work/);
      assert.deepEqual(await t.join({ room: m.id, as: "guest", name: "Eve" }), { status: 404, j: { error: "This call link doesn't work. Please ask for a new one." } });
      assert.equal(participantsOf(m.id).length, 0);
      const cookie = (await login(t, FOUNDER))!;
      assert.equal((await t.record({ meetingId: m.id, action: "start" }, cookie)).status, 404);
      assert.equal(callsTo("POST", /^\/recordings$/).length, 0);
    }
    assert.equal((await t.req("/r/not-a-meeting")).status, 404);
    assert.equal((await t.join({ room: "../meetings", as: "guest", name: "Eve" })).status, 404);
  } finally {
    t.c.cleanup();
  }
});

await test("a full call and the day's minutes: the visitor sees why; RealtimeKit down: try again", async () => {
  const t = await setup();
  try {
    const id = (await t.join({ room: "", as: "guest", name: "Ann" })).j.meetingId;
    // Three people in the call (a preview holds 3), as the platform's webhooks record them
    const ins = t.db.prepare("INSERT INTO meet_presence (peer_id, meeting_id, company_id, joined_at) VALUES (?, ?, 'c1', ?)");
    for (const peer of ["a", "b", "c"]) ins.run(peer, id, clock - 60_000);
    const full = await t.join({ room: "", as: "guest", name: "Bo" });
    assert.deepEqual(full, { status: 409, j: { error: "This call is full: 3 people at most." } });
    t.db.exec("DELETE FROM meet_presence");
    // The day's participant minutes used up
    t.db.prepare("INSERT INTO daily_cap (day, kind, n) VALUES (?, 'meet_min:c1', ?)").run(today(), MEET_LIMITS.dailyMinutes);
    const day = await t.join({ room: "", as: "guest", name: "Bo" });
    assert.deepEqual(day, { status: 429, j: { error: "No more calls today: the daily limit is reached. Please try again tomorrow." } });
    t.db.exec("DELETE FROM daily_cap");
    rtk.down = true;
    const down = await t.join({ room: "", as: "guest", name: "Bo" });
    assert.deepEqual(down, { status: 503, j: { error: "The call couldn't start. Please try again in a minute." } });
    rtk.down = false;
    const logs = await t.logs();
    assert.ok(logs.some((l) => l === `error join ${id} failed: This call is full: 3 people at most.`), logs.join("\n"));
    assert.ok(logs.some((l) => l.startsWith(`error join ${id} failed: The company's calls used today's 1,000 participant minutes`)), "the founder's logs say which limit");
    assert.equal((await t.join({ room: "", as: "guest", name: "Bo" })).status, 200, "and back");
  } finally {
    t.c.cleanup();
  }
});

await test("the website's /meet page: a static site serves it at /meet and /meet/ and sends visitors on, keeping the query", async () => {
  const t = await setup();
  try {
    const page = SKILL_MD.match(/```html\n([\s\S]*?)\n```/)![1];
    assert.equal(page.match(/https:\/\/meet--your-company\.openpolsia\.app\//g)!.length, 3, "the address in three places");
    const live = "https://meet--acme.openpolsia.app/";
    t.c.write("apps/site/index.html", "<!doctype html><h1>Acme</h1>");
    t.c.write("apps/site/meet/index.html", page.replaceAll("https://meet--your-company.openpolsia.app/", live));
    const out = await t.c.apps.deploy({ name: "site" }, "acme");
    assert.equal(out.error, undefined, String(out.error));
    for (const path of ["/meet", "/meet/", "/meet?r=0b9b2d9e-1111-4222-8333-444455556666"]) {
      const r = await t.c.apps.serve("site", "preview", new Request(`https://site--preview-abcd1234--acme.openpolsia.app${path}`));
      assert.equal(r.error, undefined);
      assert.equal(r.response!.status, 200, path);
      const html = await r.response!.text();
      assert.ok(html.includes(`<meta http-equiv="refresh" content="0; url=${live}">`));
      assert.ok(html.includes(`location.replace("${live}" + location.search)`));
      assert.match(html, /<meta name="robots" content="noindex">/);
    }
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
