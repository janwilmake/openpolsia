// Tests for the booking app template of the add-booking skill
// (skills/add-booking/template*.md): its files exactly as the skill serves
// them, deployed to a company's preview (scripts/app-fakes.ts: the app code
// really runs; the Worker Loader, AppHosts and SQLite are fakes), then:
// free times from the weekly hours in the founder's time zone (a DST
// change), the notice, the buffer and the days ahead; a booking, its page,
// its invite (.ics) and its cancel link; a time booked once, also when
// several visitors ask at once; busy times from an iCal feed (time zones,
// all-day, weekly with exceptions and moved occurrences, cancelled and free
// events); paid bookings (held during Checkout, confirmed by the webhook or
// on the way back, released by the cancel button or after the hold, a
// payment after the time was taken, bank payments that take days); emails
// with env.RESEND_KEY (invite attached, or links when attachments aren't
// taken) and none without; reminders by the cron; the founder's calendar
// feed. The clock is fixed (Date.now); Stripe, Resend and the calendar are
// faked.
// Run: node scripts/check.mjs booking
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeCompany } from "./app-fakes";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { saveSecret, SECRET_TABLE_SQL } from "../src/platform/secrets";
import { stripeSignatureHeader, STRIPE_API_HOST } from "../src/capabilities/payments/stripe-connect";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";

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
const SKILL = join(ROOT, "skills/add-booking");
const MIN = 60_000;
const HOUR = 60 * MIN;

// ---------- The clock ----------

// Friday 26 March 2027, 09:00 in Amsterdam; summer time starts on Sunday the 28th
let clock = Date.parse("2027-03-26T08:00:00Z");
Date.now = () => clock;
const ams = (iso: string | number) => new Date(iso).toLocaleString("sv-SE", { timeZone: "Europe/Amsterdam" }).slice(0, 16);

// ---------- Stripe, Resend and a calendar, faked ----------

const WHSEC = "whsec_booking_test_secret";
const sessions = new Map<string, any>();
const stripeCalls: { method: string; path: string; body: URLSearchParams; auth: string | null }[] = [];
const emails: any[] = [];
let refuseAttachments = false;
let ics = "";
let icsStatus = 200;
const icsFetches: string[] = [];
const own = { asks: [] as any[], busy: [] as { start: string; end: string }[], booked: new Map<string, { start: string; end: string }>(), canBook: true, fails: "" };

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  // The platform's door to the founder's calendars (app-calendar.ts; its own test: calendars-test.ts)
  if (u.hostname === "firmkit.ai" && u.pathname === "/_calendar") {
    const ask = (await req.json()) as any;
    own.asks.push(ask);
    if (own.fails) return Response.json({ error: "A calendar has to be connected again.", reason: own.fails }, { status: 503 });
    if (ask.do === "busy") return Response.json({ timeZone: "Europe/Amsterdam", canBook: own.canBook, busy: [...own.busy, ...own.booked.values()] });
    if (ask.do === "book") {
      own.booked.set(ask.key, { start: ask.start, end: ask.end });
      return Response.json({ booking: "bk_" + ask.key });
    }
    return own.booked.delete(ask.booking.slice(3)) ? Response.json({ cancelled: true }) : Response.json({ error: "gone", reason: "gone" }, { status: 404 });
  }
  if (u.hostname === "cal.example") {
    icsFetches.push(req.url);
    return new Response(ics, { status: icsStatus });
  }
  if (u.hostname === "api.resend.com" && u.pathname === "/emails") {
    const mail = (await req.json()) as any;
    if (refuseAttachments && mail.attachments) return Response.json({ statusCode: 422, name: "validation_error", message: "Attachments aren't allowed." }, { status: 422 });
    emails.push({ ...mail, auth: req.headers.get("authorization") });
    return Response.json({ id: `email_${emails.length}` });
  }
  if (u.hostname === STRIPE_API_HOST) {
    const body = new URLSearchParams(req.method === "POST" ? await req.text() : "");
    stripeCalls.push({ method: req.method, path: u.pathname, body, auth: req.headers.get("authorization") });
    if (req.method === "POST" && u.pathname === "/v1/checkout/sessions") {
      const id = `cs_test_${sessions.size + 1}`;
      const s = {
        id,
        object: "checkout.session",
        url: `https://checkout.stripe.com/c/pay/${id}`,
        status: "open",
        payment_status: "unpaid",
        client_reference_id: body.get("client_reference_id"),
        metadata: { booking: body.get("metadata[booking]") },
        amount_total: Number(body.get("line_items[0][price_data][unit_amount]"))
      };
      sessions.set(id, s);
      return Response.json(s);
    }
    const m = /^\/v1\/checkout\/sessions\/(cs_test_\d+)(\/expire)?$/.exec(u.pathname);
    const s = m && sessions.get(m[1]);
    if (!s) return Response.json({ error: { type: "invalid_request_error", message: "No such checkout.session" } }, { status: 404 });
    if (m![2]) {
      if (s.status !== "open") return Response.json({ error: { type: "invalid_request_error", message: `Only Checkout Sessions with a status of open can be expired (this one is ${s.status}).` } }, { status: 400 });
      s.status = "expired";
    }
    return Response.json(s);
  }
  throw new Error("no internet in tests: " + u.hostname);
}) as typeof fetch;

// ---------- The template, as the skill serves it ----------

function templateFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ["template.md", "template-server.md", "template-calendar.md", "template-lib.md"]) {
    const md = readFileSync(join(SKILL, f), "utf8");
    for (const m of md.matchAll(/^## apps\/book\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) {
      assert.ok(!(m[1] in out), `${m[1]} once`);
      out[m[1]] = m[2] + "\n";
    }
  }
  return out;
}
const TEMPLATE = templateFiles();

/** config.js with test values (each replacement must find its line) */
function config(o: { hours?: string; price?: string; owner?: string; cancelNote?: string; meet?: string; calendar?: string } = {}) {
  let c = TEMPLATE["config.js"];
  const swap = (re: RegExp, to: string) => {
    assert.match(c, re, `config.js has ${re}`);
    c = c.replace(re, to);
  };
  swap(/hours: \{[\s\S]*?\n  \},/, `hours: ${o.hours ?? '{ mon: ["09:00-17:00"], tue: ["09:00-17:00"], wed: ["09:00-17:00"], thu: ["09:00-17:00"], fri: ["09:00-17:00"], sat: ["09:00-17:00"] }'},`);
  if (o.price) swap(/price: null,/, `price: ${o.price},`);
  if (o.owner) swap(/ownerEmail: "",/, `ownerEmail: ${JSON.stringify(o.owner)},`);
  if (o.cancelNote) swap(/cancelNote: ""/, `cancelNote: ${JSON.stringify(o.cancelNote)}`);
  if (o.calendar) swap(/calendar: null/, `calendar: ${o.calendar}`);
  if (o.meet) swap(/meet: null/, `meet: { url: ${JSON.stringify(o.meet)} }`);
  return c;
}

// ---------- env.MEET, faked (the proxy itself: scripts/meetings-test.ts) ----------

const meetCalls: { method: string; args: any[]; props: any }[] = [];
let meetFails: string | null = null;
let meetN = 0;
const meetStub = (props: any) => ({
  createMeeting: async (opts: any) => {
    meetCalls.push({ method: "createMeeting", args: [structuredClone(opts)], props });
    if (meetFails) throw new Error(meetFails);
    return { id: `0b9b2d9e-0000-4000-8000-${String(++meetN).padStart(12, "0")}`, title: opts.title, notes: !!opts.notes };
  },
  updateMeeting: async (id: string, opts: any) => {
    meetCalls.push({ method: "updateMeeting", args: [id, structuredClone(opts)], props });
    return { id, ...opts };
  }
});

/** A company with the booking app deployed as "book" (a preview). */
async function setup(o: { config?: string; settings?: Record<string, unknown>; secrets?: Record<string, string>; stripe?: boolean; index?: string } = {}) {
  const c = fakeCompany();
  c.hosts.exports.AppMeet = (x: any) => meetStub(x.props);
  c.sql.exec(SECRET_TABLE_SQL);
  for (const [name, value] of Object.entries(o.secrets || {})) {
    const r = await saveSecret(c.sql, "test-auth-secret", "c1", { name, value });
    assert.ok("secret" in r, JSON.stringify(r));
  }
  if (o.stripe) {
    // Payments as stripe-test.ts tests them; here only what the app gets
    const s = c.apps.stripe as any;
    s.ensureApp = async () => ({});
    s.appEnv = async () => ({ STRIPE_API_HOST, STRIPE_KEY: "opsk_test_booking", STRIPE_WEBHOOK_SECRET: WHSEC });
    s.signature = async (_app: string, _env: string, payload: string) => stripeSignatureHeader(payload, WHSEC, Math.floor(Date.now() / 1000));
  }
  const files: Record<string, string> = { ...TEMPLATE, "config.js": o.config ?? config(), "index.js": o.index ?? TEMPLATE["index.js"] };
  const settings = o.settings ?? (() => {
    const j = JSON.parse(TEMPLATE["openpolsia.json"]);
    delete j.stripe;
    return j;
  })();
  files["openpolsia.json"] = JSON.stringify(settings);
  for (const [p, content] of Object.entries(files)) c.write(`apps/book/${p}`, content);
  const out = await c.apps.deploy({ name: "book" }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  let ip = 0;
  const req = async (path: string, init: RequestInit & { ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? `203.0.113.${++ip}`);
    const r = await c.apps.serve("book", "preview", new Request(`https://book--acme.openpolsia.app${path}`, { ...init, headers, redirect: "manual" }));
    assert.equal(r.error, undefined, String(r.error));
    return r.response;
  };
  const slots = async (): Promise<string[]> => ((await (await req("/api/slots")).json()) as any).slots;
  const bookForm = (start: string, extra: Record<string, string> = {}) =>
    req("/book", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ start, name: "Ada Visitor", email: "ada@example.com", ...extra }).toString() });
  const bookJson = (start: string, extra: Record<string, unknown> = {}, ip?: string) =>
    req("/book", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ start, name: "Bo Visitor", email: "bo@example.com", tz: "America/New_York", ...extra }), ip });
  const rows = async (sql: string) => {
    const q = (await c.apps.queryDb({ name: "book", env: "preview", sql })) as any;
    assert.equal(q.error, undefined, String(q.error));
    return q.rows as any[];
  };
  const booking = async (id: string) => (await rows(`SELECT * FROM booking WHERE id = '${id}'`))[0];
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app: "book", env: "preview", limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  const webhook = async (type: string, object: any) =>
    c.apps.deliverStripeEvent("book", "preview", JSON.stringify({ id: `evt_${type}_${object.id}_${clock}`, object: "event", type, data: { object } }), "acme");
  return { c, out, req, slots, bookForm, bookJson, rows, booking, logs, webhook };
}

const linkOf = (res: Response) => {
  assert.equal(res.status, 303, `a 303, not ${res.status}`);
  return new URL(res.headers.get("location")!);
};
const idOf = (u: URL) => u.pathname.split("/")[2];
const PRICE = '{ amount: 4500, currency: "eur" }';

// =====================================================================

await test("the skill serves the template's six files, and its settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(TEMPLATE).sort(), ["calendar.js", "config.js", "index.js", "lib.js", "openpolsia.json", "page.js"]);
  const settings = parseAppSettings(TEMPLATE["openpolsia.json"]);
  assert.ok(!("error" in settings), JSON.stringify(settings));
  assert.deepEqual((settings as any).stripe, { webhook: "/stripe/webhook", events: ["checkout.session.*"] });
  assert.deepEqual((settings as any).crons, [{ name: "bookings", schedule: "0 * * * *" }]);
  const skill = readFileSync(join(SKILL, "SKILL.md"), "utf8");
  for (const f of ["config.js", "openpolsia.json", "page.js", "index.js", "calendar.js", "lib.js", "template.md", "template-server.md", "template-calendar.md", "template-lib.md"]) assert.ok(skill.includes(f), `SKILL.md names ${f}`);
  // Visitors never get the server's code or the settings
  assert.match(TEMPLATE["config.js"], /^export default/m);
});

await test("free times: the weekly hours in the founder's zone (also after the clocks change), the notice, the days ahead", async () => {
  const t = await setup();
  try {
    const home = await t.req("/");
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /30-minute intro call/);
    assert.match(html, />Book</, "no payment: the button books");
    const j = (await (await t.req("/api/slots")).json()) as any;
    assert.equal(j.timeZone, "Europe/Amsterdam");
    assert.equal(j.price, null);
    const s: string[] = j.slots;
    // Friday is past the 12 hours' notice; Saturday 09:00 is 08:00 UTC (winter time)
    assert.equal(s[0], "2027-03-27T08:00:00.000Z");
    assert.equal(s.filter((x) => ams(x).startsWith("2027-03-27")).length, 16, "09:00 to 16:30, every 30 minutes");
    assert.equal(s.filter((x) => ams(x).startsWith("2027-03-28")).length, 0, "no hours on Sunday");
    // Monday 09:00 is 07:00 UTC (summer time)
    assert.ok(s.includes("2027-03-29T07:00:00.000Z"));
    for (const x of s) {
      const local = ams(x);
      assert.match(local.slice(11), /^(09|1[0-6]):(00|30)$/, local);
      assert.ok(Date.parse(x) >= clock + 12 * HOUR && Date.parse(x) <= clock + 21 * 24 * HOUR, x);
    }
  } finally {
    t.c.cleanup();
  }
});

await test("a booking: one per time, its page, its invite, the buffer around it; no emails without env.RESEND_KEY", async () => {
  const t = await setup({ config: config({ owner: "founder@acme.example" }) });
  try {
    const mon9 = "2027-03-29T07:00:00.000Z";
    const res = await t.bookForm(mon9, { note: "About the roof, ok?" });
    const link = linkOf(res);
    const id = idOf(link);
    assert.match(link.pathname, /^\/booking\/[a-z0-9]{12}$/);
    const b = await t.booking(id);
    assert.equal(b.status, "confirmed");
    assert.equal(b.start_ms, Date.parse(mon9));
    assert.equal(b.end_ms - b.start_ms, 30 * MIN);
    assert.equal(b.note, "About the roof, ok?");
    // The booking's own page: confirmed, the calendar links, the cancel button
    const page = await (await t.req(link.pathname + link.search)).text();
    assert.match(page, /You're booked/);
    assert.match(page, /Monday 29 March[^<]*09:00/);
    assert.match(page, /calendar\.google\.com\/calendar\/render\?action=TEMPLATE&amp;text=/);
    assert.match(page, /dates=20270329T070000Z%2F20270329T073000Z/);
    assert.match(page, /invite\.ics\?t=/);
    assert.match(page, /Cancel booking/);
    // Without the token: nothing
    assert.equal((await t.req(link.pathname)).status, 404);
    assert.equal((await t.req(link.pathname + "?t=" + "x".repeat(24))).status, 404);
    // The invite: a calendar REQUEST from the founder to the visitor
    const inv = await t.req(link.pathname + "/invite.ics" + link.search);
    assert.match(inv.headers.get("content-type")!, /^text\/calendar/);
    const raw = await inv.text();
    for (const line of raw.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, `folded: ${line}`);
    assert.ok(raw.endsWith("END:VCALENDAR\r\n"));
    const text = raw.replace(/\r\n /g, "");
    assert.match(text, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\n/);
    assert.match(text, /\r\nMETHOD:REQUEST\r\n/);
    assert.match(text, /\r\nDTSTART:20270329T070000Z\r\nDTEND:20270329T073000Z\r\n/);
    assert.match(text, /\r\nORGANIZER;CN="Acme Studio":mailto:founder@acme\.example\r\n/);
    assert.match(text, /\r\nATTENDEE;CN="Ada Visitor";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:ada@example\.com\r\n/);
    assert.match(text, /\r\nDESCRIPTION:About the roof\\, ok\?\\n\\nBooking: /, "text escaped");
    // The time and its buffer are taken: 09:30 starts within 10 minutes of the end; 10:00 doesn't
    const s = await t.slots();
    assert.ok(!s.includes(mon9));
    assert.ok(!s.includes("2027-03-29T07:30:00.000Z"));
    assert.ok(s.includes("2027-03-29T08:00:00.000Z"));
    // The same time again
    const again = await t.bookJson(mon9);
    assert.equal(again.status, 409);
    assert.match(((await again.json()) as any).error, /just taken/);
    // A time that isn't offered: off the grid, before the notice, a Sunday, the buffer
    for (const x of ["2027-03-29T07:15:00.000Z", "2027-03-26T15:00:00.000Z", "2027-03-28T08:00:00.000Z", "2027-03-29T07:30:00.000Z", "2028-01-03T08:00:00.000Z"]) {
      assert.equal((await t.bookJson(x)).status, 409, x);
    }
    // What a visitor must give
    assert.equal((await t.bookJson("2027-03-29T09:00:00.000Z", { email: "not an email" })).status, 400);
    assert.equal((await t.bookJson("2027-03-29T09:00:00.000Z", { name: " " })).status, 400);
    assert.equal((await t.bookJson("nope")).status, 400);
    assert.equal(emails.length, 0, "no env.RESEND_KEY: no email");
    assert.equal((await t.rows("SELECT COUNT(*) AS n FROM booking"))[0].n, 1);
  } finally {
    t.c.cleanup();
  }
});

await test("a booking keeps the ?ref= the visitor came by (the page sends it); anything else isn't kept", async () => {
  assert.match(TEMPLATE["page.js"], /ref: new URLSearchParams\(location\.search\)\.get\("ref"\)/);
  const t = await setup();
  try {
    const s = await t.slots();
    const a = await t.bookJson(s[0], { ref: "out-acme-ada" });
    assert.equal(a.status, 200);
    const b = linkOf(await t.bookForm(s[2], { ref: "x' OR 1=1" }));
    const c = linkOf(await t.bookForm(s[4]));
    assert.deepEqual(await t.rows("SELECT email, ref FROM booking ORDER BY start_ms"), [
      { email: "bo@example.com", ref: "out-acme-ada" },
      { email: "ada@example.com", ref: null },
      { email: "ada@example.com", ref: null }
    ]);
    assert.ok(idOf(b) && idOf(c));
  } finally {
    t.c.cleanup();
  }
});

await test("a price without payments set up books nothing (never free by mistake); hours may be written 9:00", async () => {
  const t = await setup({ config: config({ price: PRICE, hours: '{ mon: ["9:00-10:00"] }' }) });
  try {
    const s = await t.slots();
    assert.deepEqual(s.slice(0, 2), ["2027-03-29T07:00:00.000Z", "2027-03-29T07:30:00.000Z"]);
    const r = await t.bookJson(s[0]);
    assert.equal(r.status, 503);
    assert.equal((await t.rows("SELECT COUNT(*) AS n FROM booking"))[0].n, 0);
    assert.ok((await t.logs()).some((l) => l === 'error config.js has a price, but the app takes no payments: add "stripe" to openpolsia.json'));
  } finally {
    t.c.cleanup();
  }
});

await test("several visitors asking for one time at once: exactly one gets it", async () => {
  const t = await setup();
  try {
    const time = "2027-03-30T09:00:00.000Z";
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => t.bookJson(time, { email: `v${i}@example.com` })));
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409]);
    const won = (await answers.find((r) => r.status === 200)!.json()) as any;
    assert.equal(won.status, "confirmed");
    assert.match(won.url, /^https:\/\/book--acme\.openpolsia\.app\/booking\/[a-z0-9]{12}\?t=[a-z0-9]{24}$/);
    assert.deepEqual(await t.rows(`SELECT COUNT(*) AS n, MIN(tz) AS tz FROM booking WHERE start_ms = ${Date.parse(time)}`), [{ n: 1, tz: "America/New_York" }]);
    // The page shows the time in the visitor's own zone
    const page = await (await t.req(new URL(won.url).pathname + new URL(won.url).search)).text();
    assert.match(page, /Tuesday 30 March[^<]*05:00/);
    // At most 10 bookings a day from one visitor
    const one = "198.51.100.7";
    // (every other time: the next one is within the buffer)
    const free = (await t.slots()).filter((_, i) => i % 2 === 0).slice(0, 11);
    const st: number[] = [];
    for (const x of free) st.push((await t.bookJson(x, {}, one)).status);
    assert.deepEqual(st, [...Array(10).fill(200), 429]);
  } finally {
    t.c.cleanup();
  }
});

await test("cancel: the visitor's button frees the time and the invite becomes a CANCEL; not within the last 24 hours", async () => {
  const t = await setup({ config: config({ owner: "founder@acme.example" }) });
  try {
    const link = linkOf(await t.bookForm("2027-03-29T08:00:00.000Z"));
    const id = idOf(link);
    const token = link.searchParams.get("t")!;
    // A wrong token cancels nothing
    const wrong = await t.req(`/booking/${id}/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "t=" + "a".repeat(24) });
    assert.equal(wrong.status, 404);
    assert.equal((await t.booking(id)).status, "confirmed");
    const res = await t.req(`/booking/${id}/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "t=" + token });
    assert.equal(res.status, 303);
    assert.equal((await t.booking(id)).status, "cancelled");
    assert.match(await (await t.req(link.pathname + link.search)).text(), /This booking is cancelled/);
    assert.ok((await t.slots()).includes("2027-03-29T08:00:00.000Z"), "free again");
    const inv = await (await t.req(`/booking/${id}/invite.ics?t=${token}`)).text();
    assert.match(inv, /\r\nMETHOD:CANCEL\r\n[\s\S]*\r\nSEQUENCE:1\r\n[\s\S]*\r\nSTATUS:CANCELLED\r\n/);
    // Saturday 09:00 is 24 hours away: too late to cancel online
    const late = linkOf(await t.bookForm("2027-03-27T08:00:00.000Z"));
    const page = await (await t.req(late.pathname + late.search)).text();
    assert.ok(!/Cancel booking/.test(page));
    assert.match(page, /reply to the confirmation email/);
    await t.req(`${late.pathname}/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "t=" + late.searchParams.get("t") });
    assert.equal((await t.booking(idOf(late))).status, "confirmed");
  } finally {
    t.c.cleanup();
  }
});

const CAL = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Test//EN",
  // Tuesday 30 March, 10:00-11:00 in Amsterdam
  "BEGIN:VEVENT",
  "UID:one@test",
  "DTSTART;TZID=Europe/Amsterdam:20270330T100000",
  "DTEND;TZID=Europe/Amsterdam:20270330T110000",
  "SUMMARY:Dentist",
  "DESCRIPTION:A long description that is folded over more than one line, as",
  "  calendars write them",
  "END:VEVENT",
  // Wednesday 31 March, 12:00-12:30 UTC (14:00 in Amsterdam)
  "BEGIN:VEVENT",
  "UID:two@test",
  "DTSTART:20270331T120000Z",
  "DURATION:PT30M",
  "END:VEVENT",
  // Thursday 1 April, all day
  "BEGIN:VEVENT",
  "UID:three@test",
  "DTSTART;VALUE=DATE:20270401",
  "DTEND;VALUE=DATE:20270402",
  "END:VEVENT",
  // Every Friday 09:00-12:00 since January 2026, not on 2 April; on 9 April moved to 14:00
  "BEGIN:VEVENT",
  "UID:weekly@test",
  "DTSTART;TZID=Europe/Amsterdam:20260102T090000",
  "DTEND;TZID=Europe/Amsterdam:20260102T120000",
  "RRULE:FREQ=WEEKLY;BYDAY=FR",
  "EXDATE;TZID=Europe/Amsterdam:20270402T090000",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:weekly@test",
  "RECURRENCE-ID;TZID=Europe/Amsterdam:20270409T090000",
  "DTSTART;TZID=Europe/Amsterdam:20270409T140000",
  "DTEND;TZID=Europe/Amsterdam:20270409T150000",
  "END:VEVENT",
  // Mondays and Wednesdays in New York, 10:00-11:00, three times
  "BEGIN:VEVENT",
  "UID:ny@test",
  "DTSTART;TZID=America/New_York:20270329T100000",
  "DTEND;TZID=America/New_York:20270329T110000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3",
  "END:VEVENT",
  // Cancelled, and free (transparent): not busy
  "BEGIN:VEVENT",
  "UID:four@test",
  "DTSTART;TZID=Europe/Amsterdam:20270330T140000",
  "DTEND;TZID=Europe/Amsterdam:20270330T150000",
  "STATUS:CANCELLED",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:five@test",
  "DTSTART;TZID=Europe/Amsterdam:20270330T150000",
  "DTEND;TZID=Europe/Amsterdam:20270330T160000",
  "TRANSP:TRANSPARENT",
  "END:VEVENT",
  "END:VCALENDAR"
].join("\r\n");

await test("busy times from the founder's iCal feed: zones, all-day, weekly with exceptions and moves; read every 10 minutes", async () => {
  ics = CAL;
  const settings = { ...JSON.parse(TEMPLATE["openpolsia.json"]), secrets: ["BUSY_ICAL_URL"] };
  delete settings.stripe;
  const t = await setup({ settings, secrets: { BUSY_ICAL_URL: "webcal://cal.example/private-abc/basic.ics" } });
  try {
    const s = await t.slots();
    assert.equal(icsFetches.length, 1);
    assert.equal(icsFetches[0], "https://cal.example/private-abc/basic.ics", "webcal: read over https");
    const on = (day: string) => s.filter((x) => ams(x).startsWith(day)).map((x) => ams(x).slice(11));
    const all = ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30", "13:00", "13:30", "14:00", "14:30", "15:00", "15:30", "16:00", "16:30"];
    const except = (...gone: string[]) => all.filter((x) => !gone.includes(x));
    // 10:00-11:00 with 10 minutes' buffer
    assert.deepEqual(on("2027-03-30"), except("09:30", "10:00", "10:30", "11:00"));
    // 12:00 UTC is 14:00 in summer; 10:00 in New York is 16:00 here
    assert.deepEqual(on("2027-03-31"), except("13:30", "14:00", "14:30", "15:30", "16:00", "16:30"));
    assert.deepEqual(on("2027-04-01"), [], "all day");
    assert.deepEqual(on("2027-04-02"), all, "an exception");
    assert.deepEqual(on("2027-04-09"), except("13:30", "14:00", "14:30", "15:00"), "moved to the afternoon");
    // The last day ahead ends at 10:00 (21 days from now): the weekly morning takes it
    assert.deepEqual(on("2027-04-16"), []);
    assert.deepEqual(on("2027-04-15"), all);
    assert.deepEqual(on("2027-03-29"), except("15:30", "16:00", "16:30"), "New York's Monday");
    assert.deepEqual(on("2027-04-05"), except("15:30", "16:00", "16:30"), "the third time");
    assert.deepEqual(on("2027-04-07"), all, "COUNT=3: no fourth");
    // A busy time can't be booked
    assert.equal((await t.bookJson("2027-03-30T08:00:00.000Z")).status, 409);
    // Read again after 10 minutes, not before
    clock += 5 * MIN;
    await t.slots();
    assert.equal(icsFetches.length, 1);
    clock += 6 * MIN;
    ics = CAL.replace("DTSTART;VALUE=DATE:20270401", "DTSTART;VALUE=DATE:20270331").replace("DTEND;VALUE=DATE:20270402", "DTEND;VALUE=DATE:20270401");
    const moved = await t.slots();
    assert.equal(icsFetches.length, 2);
    assert.equal(moved.filter((x) => ams(x).startsWith("2027-03-31")).length, 0, "the all-day event moved to Wednesday");
    assert.equal(moved.filter((x) => ams(x).startsWith("2027-04-01")).length, 16);
    // A feed that fails: the last busy times stay, and it is tried again a minute later
    icsStatus = 500;
    clock += 11 * MIN;
    assert.deepEqual(await t.slots(), moved.filter((x) => Date.parse(x) >= clock + 12 * HOUR));
    assert.equal(icsFetches.length, 3);
    assert.ok((await t.logs()).some((l) => l === "error busy times not read: the calendar answered 500"));
    clock += 30_000;
    await t.slots();
    assert.equal(icsFetches.length, 3);
    clock += 31_000;
    await t.slots();
    assert.equal(icsFetches.length, 4);
    assert.ok(!(await t.logs()).some((l) => l.includes("private-abc")), "the secret address never in the logs");
  } finally {
    icsStatus = 200;
    clock = Date.parse("2027-03-26T08:00:00Z");
    t.c.cleanup();
  }
});

await test("the founder's own calendar: its busy times as they are now, the booking in it and out again, each tried again by the cron; only busy times when adding is off", async () => {
  const settings = { ...JSON.parse(TEMPLATE["openpolsia.json"]), email: true };
  delete settings.stripe;
  const at = "2027-03-30T08:00:00.000Z";
  own.busy = [{ start: "2027-03-30T12:00:00Z", end: "2027-03-30T13:00:00Z" }];
  const t = await setup({ config: config({ owner: "founder@acme.example", calendar: "true" }), settings });
  const cron = () => t.c.apps.runCronNow({ app: "book", name: "bookings", env: "preview" });
  const book = async (start: string) => new URL(((await (await t.bookJson(start)).json()) as any).url);
  const cancel = (u: URL) => t.req(u.pathname + "/cancel", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `t=${u.searchParams.get("t")}` });
  try {
    const free = await t.slots();
    assert.ok(free.includes(at) && !free.includes("2027-03-30T12:00:00.000Z"));
    // Taken a moment ago: seen at the booking, not after 10 minutes
    own.busy.push({ start: "2027-03-31T08:00:00Z", end: "2027-03-31T09:00:00Z" });
    assert.equal((await t.bookJson("2027-03-31T08:00:00.000Z")).status, 409);
    emails.length = 0;
    const link = await book(at);
    const id = idOf(link);
    const ask = own.asks.find((a) => a.do === "book");
    assert.deepEqual([ask.key, ask.start, ask.end, ask.overlap, ask.person], [id, at, "2027-03-30T08:30:00.000Z", true, undefined]);
    assert.match(ask.title, /^Bo Visitor \(/);
    assert.equal((await t.booking(id)).calendar_id, "bk_" + id);
    // The visitor has the invite; the founder has it in their calendar already
    assert.deepEqual(emails.map((m) => [m.to[0], !!m.attachments]), [["bo@example.com", true], ["founder@acme.example", false]]);
    assert.ok(!(await t.slots()).includes(at));
    await cancel(link);
    assert.equal(own.booked.size, 0);
    assert.equal((await t.booking(id)).calendar_id, null);
    assert.ok((await t.slots()).includes(at), "free again at once");
    // Not reachable: booked all the same, told once, and in it at the next cron
    own.fails = "reconnect";
    emails.length = 0;
    const second = idOf(await book(at));
    await cron();
    assert.equal(emails.filter((m) => /can't read your calendar/.test(m.subject)).length, 1);
    assert.equal((await t.booking(second)).calendar_id, null);
    own.fails = "";
    await cron();
    assert.equal((await t.booking(second)).calendar_id, "bk_" + second);
    // An hour without an answer: nothing is offered or booked, and it comes back by itself
    own.fails = "away";
    clock += 61 * MIN;
    assert.deepEqual(await t.slots(), []);
    assert.equal((await t.bookJson("2027-04-01T09:00:00.000Z")).status, 409);
    own.fails = "";
    clock += 2 * MIN;
    assert.ok((await t.slots()).length > 0);
    // Guests were added to it there: not ours to cancel, and not asked for ever
    const kept = await book("2027-04-02T08:00:00.000Z");
    own.fails = "no";
    await cancel(kept);
    own.fails = "";
    const asked = own.asks.length;
    await cron();
    assert.equal(own.asks.slice(asked).filter((a) => a.do === "cancel").length, 0);
    // Adding off: only the busy times
    own.canBook = false;
    clock += 11 * MIN;
    const third = idOf(await book("2027-04-01T08:00:00.000Z"));
    assert.ok(!own.booked.has(third));
  } finally {
    clock = Date.parse("2027-03-26T08:00:00Z");
    Object.assign(own, { asks: [], busy: [], booked: new Map(), canBook: true, fails: "" });
    t.c.cleanup();
  }
});

// ---------- Paid bookings ----------

async function paidSetup() {
  // App email (app-mail.ts): "email": true gives env.RESEND_KEY; its calls
  // reach the fake Resend here (the gateway is tested in app-mail-test.ts)
  const settings = { ...JSON.parse(TEMPLATE["openpolsia.json"]), email: true };
  return setup({
    config: config({ price: PRICE, owner: "founder@acme.example", cancelNote: "Cancelled 24 hours ahead: a full refund." }),
    settings,
    stripe: true
  });
}
const lastSession = () => [...sessions.values()].pop();
const paidNow = (s: any) => ({ ...s, status: "complete", payment_status: "paid", customer_details: { email: "ada@example.com", name: "Ada Visitor" } });
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf8");

await test("paid: the time is held during Checkout, Stripe's event confirms it, the visitor and the founder get the invite", async () => {
  const t = await paidSetup();
  emails.length = 0;
  try {
    const home = await (await t.req("/")).text();
    assert.match(home, /Continue to payment/);
    assert.match(home, /€45\.00/);
    assert.deepEqual(((await (await t.req("/api/slots")).json()) as any).price, { amount: 4500, currency: "eur" });
    const time = "2027-03-29T09:00:00.000Z";
    const res = await t.bookForm(time);
    assert.equal(res.status, 303);
    const s = lastSession();
    assert.equal(res.headers.get("location"), s.url);
    const call = stripeCalls.filter((c) => c.path === "/v1/checkout/sessions").pop()!;
    assert.equal(call.auth, "Bearer opsk_test_booking");
    const id = call.body.get("metadata[booking]")!;
    const b = await t.booking(id);
    assert.equal(b.status, "held");
    assert.equal(b.hold_until, clock + 32 * MIN);
    assert.equal(b.session_id, s.id);
    assert.equal(b.amount, 4500);
    assert.equal(call.body.get("mode"), "payment");
    assert.equal(call.body.get("line_items[0][price_data][unit_amount]"), "4500");
    assert.equal(call.body.get("line_items[0][price_data][currency]"), "eur");
    assert.match(call.body.get("line_items[0][price_data][product_data][name]")!, /^30-minute intro call, Monday 29 March/);
    assert.equal(call.body.get("client_reference_id"), id);
    assert.equal(call.body.get("customer_email"), "ada@example.com");
    assert.equal(Number(call.body.get("expires_at")), Math.floor(clock / 1000) + 30 * 60 + 30, "Stripe's shortest Checkout, within the hold");
    assert.equal(call.body.get("success_url"), `https://book--acme.openpolsia.app/booking/${id}?t=${b.token}&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(call.body.get("cancel_url"), `https://book--acme.openpolsia.app/booking/${id}/release?t=${b.token}`);
    // Held: nobody else gets it, and nothing is sent yet
    assert.ok(!(await t.slots()).includes(time));
    assert.equal((await t.bookJson(time)).status, 409);
    assert.equal(emails.length, 0);
    // A forged event changes nothing
    const forged = await t.req("/stripe/webhook", {
      method: "POST",
      headers: { "stripe-signature": `t=${Math.floor(clock / 1000)},v1=${"0".repeat(64)}` },
      body: JSON.stringify({ type: "checkout.session.completed", data: { object: paidNow(s) } })
    });
    assert.equal(forged.status, 400);
    assert.equal((await t.booking(id)).status, "held");
    // Stripe's event (stripeTestEvent sends the same, signed with the app's secret)
    sessions.set(s.id, paidNow(s));
    assert.deepEqual(await t.webhook("checkout.session.completed", sessions.get(s.id)), { status: 200 });
    const done = await t.booking(id);
    assert.equal(done.status, "confirmed");
    assert.equal(done.hold_until, null);
    assert.equal(emails.length, 2);
    const [toVisitor, toFounder] = emails;
    assert.equal(toVisitor.auth, "Bearer re_openpolsia");
    assert.deepEqual(toVisitor.to, ["ada@example.com"]);
    assert.equal(toVisitor.from, "onboarding@resend.dev");
    assert.equal(toVisitor.reply_to, "founder@acme.example");
    assert.match(toVisitor.subject, /^Booked: 30-minute intro call, Monday 29 March[^\n]*11:00/);
    assert.ok(toVisitor.text.includes(`Your booking: https://book--acme.openpolsia.app/booking/${id}?t=${b.token}`));
    assert.match(toVisitor.text, /Add it to your calendar: https:\/\/calendar\.google\.com\//);
    assert.match(toVisitor.text, /Or download the invite: https:\/\/book--acme\.openpolsia\.app\/booking\/[a-z0-9]{12}\/invite\.ics\?t=/);
    assert.equal(toVisitor.attachments[0].filename, "invite.ics");
    assert.equal(toVisitor.attachments[0].content_type, "text/calendar; method=REQUEST");
    assert.match(unb64(toVisitor.attachments[0].content), /METHOD:REQUEST[\s\S]*DTSTART:20270329T090000Z/);
    assert.deepEqual(toFounder.to, ["founder@acme.example"]);
    assert.equal(toFounder.reply_to, "ada@example.com", "the founder's reply goes to the visitor");
    assert.match(toFounder.subject, /^\[confirmed\] Ada Visitor, Monday 29 March/);
    // Stripe sends events again sometimes: nothing more happens
    await t.webhook("checkout.session.completed", sessions.get(s.id));
    assert.equal(emails.length, 2);
    const page = await (await t.req(`/booking/${id}?t=${b.token}`)).text();
    assert.match(page, /You're booked/);
    assert.match(page, /Cancelled 24 hours ahead: a full refund\./, "the founder's refund policy at the cancel button");
  } finally {
    t.c.cleanup();
  }
});

await test("paid: the way back from Checkout confirms at once; the cancel button and the end of the hold free the time; a late payment for a taken time is a conflict", async () => {
  const t = await paidSetup();
  emails.length = 0;
  try {
    // Back from Checkout, paid, before Stripe's event
    const a = linkOf(await t.bookForm("2027-03-30T08:00:00.000Z"));
    assert.equal(a.hostname, "checkout.stripe.com");
    let s = lastSession();
    const idA = s.metadata.booking;
    const rowA = await t.booking(idA);
    sessions.set(s.id, paidNow(s));
    const back = await t.req(`/booking/${idA}?t=${rowA.token}&session_id=${s.id}`);
    assert.match(await back.text(), /You're booked/);
    assert.equal((await t.booking(idA)).status, "confirmed");
    assert.equal(emails.length, 2);
    // Back from Checkout without paying (its cancel button): the Checkout is closed and the time is free
    await t.bookForm("2027-03-30T09:00:00.000Z");
    s = lastSession();
    const rowB = await t.booking(s.metadata.booking);
    const rel = await t.req(`/booking/${rowB.id}/release?t=${rowB.token}`);
    assert.equal(rel.status, 303);
    assert.equal(rel.headers.get("location"), "https://book--acme.openpolsia.app/");
    assert.ok(stripeCalls.some((c) => c.method === "POST" && c.path === `/v1/checkout/sessions/${s.id}/expire`));
    assert.equal(sessions.get(s.id).status, "expired");
    assert.equal((await t.booking(rowB.id)).status, "expired");
    assert.ok((await t.slots()).includes("2027-03-30T09:00:00.000Z"));
    // Releasing a hold that was paid meanwhile confirms it instead
    await t.bookForm("2027-03-30T10:00:00.000Z");
    s = lastSession();
    const rowP = await t.booking(s.metadata.booking);
    sessions.set(s.id, paidNow(s));
    await t.req(`/booking/${rowP.id}/release?t=${rowP.token}`);
    assert.equal((await t.booking(rowP.id)).status, "confirmed");
    // Not paid within the hold: the time is free again, and the cron marks it expired
    await t.bookForm("2027-03-30T11:00:00.000Z");
    const sC = lastSession();
    const idC = sC.metadata.booking;
    clock += 33 * MIN;
    assert.ok((await t.slots()).includes("2027-03-30T11:00:00.000Z"));
    const cron = await t.c.apps.runCronNow({ app: "book", name: "bookings", env: "preview" });
    assert.equal(cron.error, undefined, JSON.stringify(cron));
    assert.equal((await t.booking(idC)).status, "expired");
    // Someone else takes it; then the first payment comes in after all
    await t.bookForm("2027-03-30T11:00:00.000Z", { email: "cy@example.com", name: "Cy" });
    const idD = lastSession().metadata.booking;
    const before = emails.length;
    sessions.set(sC.id, paidNow(sC));
    await t.webhook("checkout.session.completed", sessions.get(sC.id));
    assert.equal((await t.booking(idC)).status, "conflict");
    assert.equal((await t.booking(idD)).status, "held", "the other visitor keeps the time");
    assert.ok((await t.logs()).some((l) => l === `error booking ${idC} was paid after its time was taken: refund it or offer another time`));
    assert.match(emails[before].subject, /^Payment received, time taken: /);
    assert.match(emails[before].text, /will contact you about another time or a refund/);
    assert.match(await (await t.req(`/booking/${idC}?t=${(await t.booking(idC)).token}`)).text(), /This time was taken meanwhile/);
    // Stripe's expiry event releases too
    sessions.get(lastSession().id).status = "expired";
    await t.webhook("checkout.session.expired", lastSession());
    assert.equal((await t.booking(idD)).status, "expired");
  } finally {
    clock = Date.parse("2027-03-26T08:00:00Z");
    t.c.cleanup();
  }
});

await test("paid: a bank payment that takes days keeps the time until it succeeds or fails; without attachments the email has the links", async () => {
  const t = await paidSetup();
  emails.length = 0;
  try {
    await t.bookForm("2027-03-31T08:00:00.000Z");
    let s = lastSession();
    const id = s.metadata.booking;
    await t.webhook("checkout.session.completed", { ...s, status: "complete", payment_status: "unpaid" });
    assert.equal((await t.booking(id)).status, "processing");
    assert.match(await (await t.req(`/booking/${id}?t=${(await t.booking(id)).token}`)).text(), /Your payment is on its way/);
    clock += 3 * HOUR;
    assert.ok(!(await t.slots()).includes("2027-03-31T08:00:00.000Z"), "still held after the hold time");
    // Resend refuses attachments (app email without them): sent again without
    refuseAttachments = true;
    await t.webhook("checkout.session.async_payment_succeeded", { ...s, status: "complete", payment_status: "paid" });
    assert.equal((await t.booking(id)).status, "confirmed");
    assert.equal(emails.length, 2);
    assert.equal(emails[0].attachments, undefined);
    assert.match(emails[0].text, /invite\.ics\?t=/);
    refuseAttachments = false;
    // A failed bank payment frees the time
    await t.bookForm("2027-03-31T09:00:00.000Z");
    s = lastSession();
    await t.webhook("checkout.session.completed", { ...s, status: "complete", payment_status: "unpaid" });
    await t.webhook("checkout.session.async_payment_failed", { ...s, status: "complete", payment_status: "unpaid" });
    assert.equal((await t.booking(s.metadata.booking)).status, "expired");
    assert.ok((await t.slots()).includes("2027-03-31T09:00:00.000Z"));
    // An event for a session that isn't the booking's: ignored
    await t.bookForm("2027-03-31T10:00:00.000Z");
    s = lastSession();
    await t.webhook("checkout.session.completed", { ...paidNow(s), id: "cs_test_other" });
    assert.equal((await t.booking(s.metadata.booking)).status, "held");
  } finally {
    refuseAttachments = false;
    clock = Date.parse("2027-03-26T08:00:00Z");
    t.c.cleanup();
  }
});

await test("emails for free bookings, a reminder a day ahead by the cron (once; none for bookings made within a day), and the founder's calendar feed", async () => {
  const settings = { ...JSON.parse(TEMPLATE["openpolsia.json"]), email: true };
  delete settings.stripe;
  const t = await setup({ settings });
  emails.length = 0;
  try {
    // Saturday 16:00 in Amsterdam, 31 hours ahead
    const sat = linkOf(await t.bookForm("2027-03-27T15:00:00.000Z"));
    assert.equal(emails.length, 1, "no founder's address: only the visitor");
    assert.match(emails[0].subject, /^Booked: /);
    assert.equal(emails[0].reply_to, undefined);
    assert.match(unb64(emails[0].attachments[0].content), /METHOD:PUBLISH/, "no organizer: a plain calendar entry");
    const run = async () => {
      const r = await t.c.apps.runCronNow({ app: "book", name: "bookings", env: "preview" });
      assert.equal(r.error, undefined, JSON.stringify(r));
    };
    clock = Date.parse("2027-03-26T10:00:00Z");
    await run();
    assert.equal(emails.length, 1, "not yet");
    clock = Date.parse("2027-03-26T15:30:00Z");
    await run();
    assert.equal(emails.length, 2);
    assert.match(emails[1].subject, /^Reminder: 30-minute intro call, Saturday 27 March/);
    assert.ok(emails[1].text.includes(`Your booking: ${sat.href}`));
    await run();
    assert.equal(emails.length, 2, "once");
    // Booked 16.5 hours ahead: the confirmation is enough
    linkOf(await t.bookForm("2027-03-27T08:00:00.000Z"));
    assert.equal(emails.length, 3);
    clock = Date.parse("2027-03-26T16:30:00Z");
    await run();
    assert.equal(emails.length, 3);
    assert.ok((await t.logs()).some((l) => l === "log cron bookings: 1 reminder(s) sent"));
    // Cancelled: an email, with the cancellation for the calendar
    const later = linkOf(await t.bookForm("2027-04-06T08:00:00.000Z"));
    await t.req(`/booking/${idOf(later)}/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "t=" + later.searchParams.get("t") });
    assert.equal(emails.length, 5);
    assert.match(emails[4].subject, /^Cancelled: /);
    assert.match(unb64(emails[4].attachments[0].content), /STATUS:CANCELLED/);
    // The founder's feed: the confirmed bookings, behind a long secret
    const [{ value: token }] = await t.rows("SELECT value FROM meta WHERE key = 'feed_token'");
    assert.match(token, /^[a-z0-9]{32}$/);
    const f = await t.req(`/calendar/${token}.ics`);
    assert.match(f.headers.get("content-type")!, /^text\/calendar/);
    const feedText = (await f.text()).replace(/\r\n /g, "");
    assert.match(feedText, /DTSTART:20270327T080000Z[\s\S]*DTSTART:20270327T150000Z/);
    assert.ok(!feedText.includes("DTSTART:20270406T080000Z"), "not the cancelled one");
    assert.match(feedText, /X-WR-CALNAME:Acme Studio bookings/);
    assert.equal((await t.req(`/calendar/${"a".repeat(32)}.ics`)).status, 404);
  } finally {
    clock = Date.parse("2027-03-26T08:00:00Z");
    t.c.cleanup();
  }
});

// ---------- A video room per booking (config.js meet, env.MEET) ----------

const MEET_URL = "https://meet--acme.openpolsia.app";
const meetSettings = (o: { stripe?: boolean; meet?: boolean } = {}) => {
  const j = { ...JSON.parse(TEMPLATE["openpolsia.json"]), email: true, ...(o.meet === false ? {} : { meet: true }) };
  if (!o.stripe) delete j.stripe;
  return j;
};

await test("meet: off by default, no env.MEET call and no room; with \"meet\" in openpolsia.json but not in config.js, none either", async () => {
  meetCalls.length = 0;
  for (const settings of [undefined, meetSettings()]) {
    const t = await setup({ config: config({ owner: "founder@acme.example" }), ...(settings ? { settings } : {}) });
    emails.length = 0;
    try {
      const link = linkOf(await t.bookForm("2027-03-29T07:00:00.000Z"));
      const page = await (await t.req(link.pathname + link.search)).text();
      assert.match(page, /You're booked/);
      assert.ok(!/Join the call/.test(page));
      assert.equal((await t.booking(idOf(link))).meeting_id, null);
      const inv = (await (await t.req(link.pathname + "/invite.ics" + link.search)).text()).replace(/\r\n /g, "");
      assert.match(inv, /\r\nLOCATION:Video call \(the link follows by email\)\r\n/);
      for (const e of emails) assert.ok(!/Join the call/.test(e.text));
    } finally {
      t.c.cleanup();
    }
  }
  assert.equal(meetCalls.length, 0);
});

await test("meet: a room per confirmed booking; its link in the invite, the emails, the Google link and the booking's page; a paid booking's only once paid", async () => {
  meetCalls.length = 0;
  const t = await setup({ config: config({ owner: "founder@acme.example", meet: MEET_URL + "/" }), settings: meetSettings() });
  emails.length = 0;
  try {
    const link = linkOf(await t.bookForm("2027-03-29T07:00:00.000Z"));
    const id = idOf(link);
    assert.equal(meetCalls.length, 1);
    assert.deepEqual(meetCalls[0].args[0], { title: "30-minute intro call with Ada Visitor", notes: true, followUp: { email: "ada@example.com", name: "Ada Visitor" } });
    assert.deepEqual(meetCalls[0].props, { companyId: "c1", app: "book", env: "preview", tier: "paid" });
    const b = await t.booking(id);
    assert.match(b.meeting_id, /^0b9b2d9e-/);
    const room = `${MEET_URL}/r/${b.meeting_id}`;
    // The booking's page
    const page = await (await t.req(link.pathname + link.search)).text();
    assert.ok(page.includes(`<a class="btn primary" href="${room}">Join the call</a>`));
    assert.ok(page.includes("location=" + encodeURIComponent(room)), "the Google link's place");
    // The invite: the room is the place, and in the description
    const inv = (await (await t.req(link.pathname + "/invite.ics" + link.search)).text()).replace(/\r\n /g, "");
    assert.ok(inv.includes(`\r\nLOCATION:${room}\r\n`), inv);
    assert.ok(inv.includes(`\r\nDESCRIPTION:Join the call: ${room}\\n\\nBooking: `));
    // The emails: the visitor's (with the invite) and the founder's copy
    assert.equal(emails.length, 2);
    assert.ok(emails[0].text.includes(`Join the call: ${room}`));
    assert.ok(Buffer.from(emails[0].attachments[0].content, "base64").toString("utf8").replace(/\r\n /g, "").includes(`LOCATION:${room}`));
    assert.ok(emails[1].text.includes(room));
    // The founder's calendar feed too
    const [{ value: token }] = await t.rows("SELECT value FROM meta WHERE key = 'feed_token'");
    assert.ok((await (await t.req(`/calendar/${token}.ics`)).text()).replace(/\r\n /g, "").includes(`LOCATION:${room}`));
    // Cancelled: the cancellation has no room
    await t.req(`/booking/${id}/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "t=" + link.searchParams.get("t") });
    const cancel = (await (await t.req(link.pathname + "/invite.ics" + link.search)).text()).replace(/\r\n /g, "");
    assert.match(cancel, /\r\nLOCATION:Video call \(the link follows by email\)\r\n/);
    assert.ok(!emails[2].text.includes("Join the call"));
    // ... and its room closes, so the old invite can't reach the call
    assert.deepEqual(meetCalls.map((c) => c.method), ["createMeeting", "updateMeeting"]);
    assert.deepEqual(meetCalls[1].args[1], { status: "INACTIVE" });
  } finally {
    t.c.cleanup();
  }
  // Paid: held while paying (no room), a room when the payment confirms it, once
  meetCalls.length = 0;
  const p = await setup({ config: config({ price: PRICE, owner: "founder@acme.example", meet: MEET_URL }), settings: meetSettings({ stripe: true }), stripe: true });
  emails.length = 0;
  try {
    await p.bookForm("2027-03-30T08:00:00.000Z");
    const s = lastSession();
    const id = s.metadata.booking;
    assert.equal(meetCalls.length, 0, "not while it's held");
    sessions.set(s.id, paidNow(s));
    await p.webhook("checkout.session.completed", sessions.get(s.id));
    await p.webhook("checkout.session.completed", sessions.get(s.id));
    assert.equal(meetCalls.length, 1, "once");
    const b = await p.booking(id);
    assert.equal(b.status, "confirmed");
    assert.ok(emails[0].text.includes(`Join the call: ${MEET_URL}/r/${b.meeting_id}`));
    // A reminder has it too
    clock = Date.parse("2027-03-29T10:00:00Z");
    assert.equal((await p.c.apps.runCronNow({ app: "book", name: "bookings", env: "preview" })).error, undefined);
    assert.match(emails[emails.length - 1].subject, /^Reminder: /);
    assert.ok(emails[emails.length - 1].text.includes(`Join the call: ${MEET_URL}/r/${b.meeting_id}`));
  } finally {
    clock = Date.parse("2027-03-26T08:00:00Z");
    p.c.cleanup();
  }
});

await test("meet: a room that can't be made leaves the booking as it is (logged); config.js meet without \"meet\": true says so", async () => {
  meetCalls.length = 0;
  meetFails = "This call is full: 10 people at most.";
  const t = await setup({ config: config({ meet: MEET_URL }), settings: meetSettings() });
  emails.length = 0;
  try {
    const link = linkOf(await t.bookForm("2027-03-29T07:00:00.000Z"));
    const id = idOf(link);
    const b = await t.booking(id);
    assert.equal(b.status, "confirmed");
    assert.equal(b.meeting_id, null);
    assert.equal(meetCalls.length, 1);
    assert.match(await (await t.req(link.pathname + link.search)).text(), /You're booked/);
    assert.equal(emails.length, 1);
    assert.ok(!emails[0].text.includes("Join the call"));
    assert.ok((await t.logs()).includes(`error no room for booking ${id}: This call is full: 10 people at most.`));
  } finally {
    meetFails = null;
    t.c.cleanup();
  }
  const n = await setup({ config: config({ meet: MEET_URL }), settings: meetSettings({ meet: false }) });
  try {
    const id = idOf(linkOf(await n.bookForm("2027-03-29T07:00:00.000Z")));
    assert.equal((await n.booking(id)).status, "confirmed");
    assert.ok((await n.logs()).includes(`error config.js has meet, but openpolsia.json has no "meet": true: no room for booking ${id}`));
  } finally {
    n.c.cleanup();
  }
});

await test("meet: an install from before the room and the ref keeps its bookings (the columns are added once, on the next start)", async () => {
  const MIGRATION = /\n {4}\/\/ Added later[^\n]*\n[^\n]*PRAGMA table_info\(booking\)[^\n]*\n[^\n]*for \(const c of \["meeting_id", "ref", "calendar_id"\]\)[^\n]*ALTER TABLE booking ADD COLUMN \$\{c\} TEXT`\);/;
  assert.match(TEMPLATE["index.js"], MIGRATION);
  const t = await setup({ index: TEMPLATE["index.js"].replace(MIGRATION, "") });
  try {
    const before = idOf(linkOf(await t.bookForm("2027-03-29T07:00:00.000Z")));
    const q = (await t.c.apps.queryDb({ name: "book", env: "preview", sql: "SELECT meeting_id FROM booking" })) as any;
    assert.match(String(q.error), /no such column: meeting_id/, "the old table");
    t.c.write("apps/book/index.js", TEMPLATE["index.js"]);
    assert.equal((await t.c.apps.deploy({ name: "book" }, "acme")).error, undefined);
    const link = linkOf(await t.bookForm("2027-03-29T08:00:00.000Z"));
    assert.deepEqual(await t.rows("SELECT id, status, meeting_id, ref FROM booking ORDER BY start_ms"), [
      { id: before, status: "confirmed", meeting_id: null, ref: null },
      { id: idOf(link), status: "confirmed", meeting_id: null, ref: null }
    ]);
    // And again (a restart): no second column, nothing lost
    t.c.write("apps/book/page.js", TEMPLATE["page.js"] + "\n");
    assert.equal((await t.c.apps.deploy({ name: "book" }, "acme")).error, undefined);
    assert.equal((await t.rows("SELECT COUNT(*) AS n FROM booking"))[0].n, 2);
    assert.match(await (await t.req(link.pathname + link.search)).text(), /You're booked/);
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
