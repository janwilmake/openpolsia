// OpenPolsia's own mail through Cloudflare Email Sending with Resend as the
// fallback (src/platform/platform-mail.ts): off without the binding. D1 is
// Node's SQLite, the binding and Resend are fakes.
// Run: node scripts/check.mjs mail-domain
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { sendPlatformEmail } from "../src/capabilities/email/mail";
import { alertOwner } from "../src/platform/owner-alert";
import { CLOUDFLARE_MAIL } from "../src/platform/platform-mail";
import { BRANDS } from "../src/platform/brand";
import { isLaidOut } from "../src/platform/email-layout";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const resend: { calls: any[]; status: number } = { calls: [], status: 200 };
globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
  resend.calls.push({ ...JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("idempotency-key") });
  return Response.json({ id: "re_1", message: "no" }, { status: resend.status });
}) as typeof fetch;

/** The Worker's env, as `import { env } from "cloudflare:workers"` gives it */
const env = (globalThis as any).__workersEnv as Record<string, any>;
const cloudflare: { calls: any[]; error: string } = { calls: [], error: "" };
function setup(on = true) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))`);
  const stmt = (q: string, a: any[] = []): any => ({ bind: (...b: any[]) => stmt(q, b), first: async () => db.prepare(q).get(...a) ?? null, run: async () => db.prepare(q).run(...a) });
  Object.assign(resend, { calls: [], status: 200 });
  Object.assign(cloudflare, { calls: [], error: "" });
  env.DB = { prepare: (q: string) => stmt(q) };
  env.PLATFORM_MAIL = on
    ? {
        send: async (m: any) => {
          cloudflare.calls.push(m);
          if (cloudflare.error) throw Object.assign(new Error("refused"), { code: cloudflare.error });
          return { messageId: "cf_1" };
        }
      }
    : undefined;
  return db;
}
const mail = { to: "founder@x.example", subject: "Sign in to OpenPolsia", text: "Link", replyTo: "help@x.example" };
const counts = () => [cloudflare.calls.length, resend.calls.length];

await test("off: everything goes through Resend as before, and nothing is kept", async () => {
  const db = setup(false);
  assert.equal(await sendPlatformEmail("re", mail, "k1"), true);
  await alertOwner({ ADMIN_EMAILS: "owner@x.example", RESEND_API_KEY: "re" }, null, "Alert", "<p>x</p>");
  assert.deepEqual(counts(), [0, 2]);
  assert.equal(resend.calls[0].key, "k1");
  assert.deepEqual([resend.calls[1].from, resend.calls[1].to], ["OpenPolsia Monitor <monitor@openpolsia.com>", ["owner@x.example"]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_cap").get()!.n, 0);
});

await test("on: Cloudflare sends, in the brand, with the reply address; Resend isn't asked", async () => {
  setup();
  assert.equal(await sendPlatformEmail("re", { ...mail, brand: BRANDS.firmkit, html: "<p>Link</p>" }), true);
  await alertOwner({ ADMIN_EMAILS: "a@x.example, b@x.example", RESEND_API_KEY: "re" }, null, "Alert", "<p>x</p>");
  assert.deepEqual(counts(), [3, 0]);
  assert.deepEqual(cloudflare.calls[0], { from: { email: "noreply@firmkit.ai", name: "Firmkit" }, to: "founder@x.example", subject: "Sign in to Firmkit", text: "Link", html: "<p>Link</p>", replyTo: "help@x.example" });
  // An alert: one email to each admin, from the monitor, in our look
  assert.deepEqual(cloudflare.calls.slice(1).map((c) => [c.to, c.from.email, c.from.name, c.subject, c.text]), [
    ["a@x.example", "monitor@openpolsia.com", "OpenPolsia Monitor", "Alert", "x"],
    ["b@x.example", "monitor@openpolsia.com", "OpenPolsia Monitor", "Alert", "x"]
  ]);
  assert.ok(isLaidOut(cloudflare.calls[1].html) && cloudflare.calls[1].html.includes("<p>x</p>"));
});

await test("Cloudflare refuses (its daily limit, a suspended account, a domain not set up): Resend sends the same mail once; both refuse: not sent", async () => {
  for (const code of ["E_DAILY_LIMIT_EXCEEDED", "E_ACCOUNT_SUSPENDED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_RECIPIENT_SUPPRESSED"]) {
    setup();
    cloudflare.error = code;
    assert.equal(await sendPlatformEmail("re", mail, "k1"), true, code);
    assert.deepEqual(counts(), [1, 1]);
    assert.deepEqual([resend.calls[0].from, resend.calls[0].to, resend.calls[0].key], ["OpenPolsia <noreply@openpolsia.com>", ["founder@x.example"], "k1"]);
  }
  const db = setup();
  cloudflare.error = "E_INTERNAL_SERVER_ERROR";
  resend.status = 500;
  assert.equal(await sendPlatformEmail("re", mail, "k1"), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_cap").get()!.n, 0, "free to try again");
  cloudflare.error = "";
  assert.equal(await sendPlatformEmail("re", mail, "k1"), true);
});

await test("Cloudflare never answers, or only after the time is up: Resend sends, once; the late answer changes nothing", async () => {
  const ms = CLOUDFLARE_MAIL.timeoutMs;
  assert.equal(ms, 10_000);
  CLOUDFLARE_MAIL.timeoutMs = 30;
  const late: ((e?: Error) => void)[] = [];
  const unhandled: unknown[] = [];
  const note = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", note);
  try {
    setup();
    env.PLATFORM_MAIL = { send: (m: any) => (cloudflare.calls.push(m), new Promise((ok, no) => late.push((e) => (e ? no(e) : ok({ messageId: "cf" }))))) };
    assert.equal(await sendPlatformEmail("re", mail, "k1"), true);
    assert.deepEqual(counts(), [1, 1]);
    assert.equal(await sendPlatformEmail("re", mail, "k1"), true);
    assert.deepEqual(counts(), [1, 1], "the key went out");
    await alertOwner({ ADMIN_EMAILS: "owner@x.example", RESEND_API_KEY: "re" }, null, "Alert", "<p>x</p>");
    assert.deepEqual(counts(), [2, 2]);
    late[0](new Error("too late"));
    late[1]();
    await new Promise((ok) => setTimeout(ok, 20));
    assert.deepEqual([counts(), unhandled], [[2, 2], []]);
  } finally {
    CLOUDFLARE_MAIL.timeoutMs = ms;
    process.off("unhandledRejection", note);
  }
});

await test("the same key goes out once, whoever sent it, also past midnight; without a key each call sends; the key itself isn't stored", async () => {
  let db = setup();
  for (let i = 0; i < 3; i++) assert.equal(await sendPlatformEmail("re", mail, "welcome:u1"), true);
  assert.deepEqual(counts(), [1, 0]);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM daily_cap").all()).includes("u1"));
  db.exec(`UPDATE daily_cap SET day = '${new Date(Date.now() - 86400_000).toISOString().slice(0, 10)}'`);
  await sendPlatformEmail("re", mail, "welcome:u1");
  assert.deepEqual(counts(), [1, 0]);
  await sendPlatformEmail("re", mail, "welcome:u2");
  for (let i = 0; i < 2; i++) await sendPlatformEmail("re", mail);
  assert.deepEqual(counts(), [4, 0]);
  db = setup();
  cloudflare.error = "E_RATE_LIMIT_EXCEEDED";
  await sendPlatformEmail("re", mail, "k");
  cloudflare.error = "";
  await sendPlatformEmail("re", mail, "k");
  assert.deepEqual(counts(), [1, 1], "Resend had sent it");
});

await test("D1 down: with a key Resend sends (it knows its keys), without one Cloudflare", async () => {
  setup();
  env.DB = { prepare: () => ({ bind: () => ({ first: async () => Promise.reject(new Error("down")), run: async () => Promise.reject(new Error("down")) }) }) };
  assert.equal(await sendPlatformEmail("re", mail, "k"), true);
  assert.deepEqual(counts(), [0, 1]);
  assert.equal(await sendPlatformEmail("re", mail), true);
  assert.deepEqual(counts(), [1, 1]);
});

await test("mail one can unsubscribe from stays with Resend", async () => {
  setup();
  assert.equal(await sendPlatformEmail("re", { ...mail, headers: { "List-Unsubscribe": "<https://x.example/stop>" } }), true);
  assert.deepEqual(counts(), [0, 1]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
