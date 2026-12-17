// Tests for the customer list recipe of the grow skill
// (skills/grow/customers.md): its files exactly as the skill serves them,
// deployed to a preview (scripts/recipe-app.ts) and run: only the admins
// sign in (the platform's email link), forms from other sites refused; a
// person added by hand, edited, a note that counts as a contact, all
// escaped; Stripe's successful payments read by the "stripe" cron and the
// Refresh button (pages, failed and address-less charges left out, a
// refund picked up again, a lead becomes a customer, the name kept); the
// skill's import and note scripts run as runAppScript runs them; the Due
// view and the Monday email to each admin; the CSV (no formulas); Forget
// (rows gone, Stripe and imports don't bring them back). Stripe and Resend
// are faked.
// Run: node scripts/check.mjs customers
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, login, fakeStripe, stripeCalls, type Recipe } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const FILES = { ...recipeFiles("grow", "customers.md"), ...recipeFiles("grow", "customers-app.md") };
const files = (o: { digest?: boolean } = {}) => {
  let config = swap(FILES["config.js"], 'admins: ["founder@example.com"]', 'admins: ["Sam@Ryeandshine.example", "kim@ryeandshine.example"]');
  if (o.digest === false) config = swap(config, "digest: true", "digest: false");
  return { ...FILES, "config.js": config };
};
const SAM = "sam@ryeandshine.example";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

// Stripe's charges, newest first, two to a page
let charges: any[] = [];
fakeStripe((method, path) => {
  const u = new URL("https://x" + path);
  if (method !== "GET" || u.pathname !== "/v1/charges") return { error: { message: "not faked: " + path }, status: 404 };
  const gte = Number(u.searchParams.get("created[gte]") || 0);
  let list = charges.filter((c) => c.created >= gte).sort((a, b) => b.created - a.created);
  const after = u.searchParams.get("starting_after");
  if (after) list = list.slice(list.findIndex((c) => c.id === after) + 1);
  return { object: "list", data: list.slice(0, 2), has_more: list.length > 2 };
});
const charge = (id: string, o: Record<string, any> = {}) => ({ id, object: "charge", status: "succeeded", paid: true, amount: 4500, amount_refunded: 0, currency: "eur", description: "Sourdough box", created: now - DAY, billing_details: { email: "Ada@Example.com", name: "Ada Lovelace" }, ...o });

async function signedIn(o: { digest?: boolean } = {}): Promise<Recipe & { cookie: string }> {
  const t = await setup("customers", files(o), { stripe: true, auth: true });
  return { ...t, cookie: await login(t, SAM) };
}
const post = (t: Recipe & { cookie: string }, path: string, fields: Record<string, string>, extra: { origin?: string } = {}) => t.req(path, { ...form(fields), cookie: t.cookie, ...extra });
const get = async (t: Recipe & { cookie: string }, path: string) => (await t.req(path, { cookie: t.cookie })).text();

await test("the skill serves the customer list's four files; its settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(FILES).sort(), ["config.js", "index.js", "openpolsia.json", "page.js"]);
  const s: any = parseAppSettings(FILES["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.email, true);
  assert.equal(s.auth, true);
  assert.deepEqual(s.crons.map((c: any) => c.name), ["stripe", "digest"]);
  assert.ok(s.stripe);
  assert.match(skillFile("grow", "SKILL.md"), /customers\.md \(its code: customers-app\.md\)/);
});

await test("customers: signed out goes to the sign-in page; only the admins get a link; an admin sees the list", async () => {
  const t = await setup("customers", files(), { stripe: true, auth: true });
  const r = await t.req("/?view=due");
  assert.equal(r.status, 303);
  assert.equal(new URL(r.headers.get("location")!).pathname + new URL(r.headers.get("location")!).search, "/auth/login?next=%2F%3Fview%3Ddue");
  emails.length = 0;
  assert.equal((await t.req("/auth/email", form({ email: "stranger@example.com" }))).status, 200);
  assert.equal(emails.length, 0, "no link for someone who isn't an admin");
  const cookie = await login(t, SAM);
  const html = await (await t.req("/", { cookie })).text();
  assert.match(html, /<h1>Acme: customers<\/h1>/);
  assert.match(html, /Nobody here yet/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.equal((await t.req("/nope", { cookie })).status, 404);
});

await test("customers: a person added by hand, edited, a note that is a contact; escaped; forms from other sites refused", async () => {
  const t = await signedIn();
  assert.equal((await post(t, "/add", { email: "nope" })).status, 400);
  assert.equal((await post(t, "/add", { email: "evil@example.com" }, { origin: "https://evil.example" })).status, 403);
  const added = await post(t, "/add", { email: " Bo@Example.com ", name: "Bo <b>", company: "Bo's Café", source: "market" });
  assert.equal(added.status, 303);
  assert.match(added.headers.get("location")!, /\/p\/bo%40example\.com$/);
  assert.deepEqual(await t.rows("SELECT email, name, company, source, stage FROM person"), [{ email: "bo@example.com", name: "Bo <b>", company: "Bo's Café", source: "market", stage: "lead" }]);
  const page = await get(t, "/p/bo%40example.com");
  assert.match(page, /<h1>Bo &#60;b&#62;<\/h1>/);
  assert.doesNotMatch(page, /<b>/);
  await post(t, "/p/bo%40example.com", { name: "Bo", company: "Bo's Café", stage: "talking", next_step: "Send the quote", next_date: "2020-01-02" });
  await post(t, "/p/bo%40example.com", { name: "Bo", company: "Bo's Café", stage: "no-such-stage", next_step: "Send the quote", next_date: "2020-01-02" });
  await post(t, "/p/bo%40example.com/note", { text: "Called <script>x</script>\nWants 3 boxes", contact: "1" });
  await post(t, "/p/bo%40example.com/note", { text: "Not a contact" });
  const [p] = await t.rows("SELECT stage, next_step, next_date, last_contact FROM person");
  assert.equal(p.stage, "talking", "an unknown stage is ignored");
  assert.equal(p.next_date, "2020-01-02");
  assert.ok(p.last_contact, "the contact note set the last contact");
  assert.deepEqual((await t.rows("SELECT text, by FROM note ORDER BY id")).map((n) => n.by), [SAM, SAM]);
  const after = await get(t, "/p/bo%40example.com");
  assert.match(after, /Called &#60;script&#62;x&#60;\/script&#62;<br>Wants 3 boxes/);
  assert.match(await get(t, "/?view=due"), /class="due">Send the quote 2020-01-02/);
  assert.match(await get(t, "/?q=caf"), /bo@example\.com/);
  assert.doesNotMatch(await get(t, "/?q=zzz"), /bo@example\.com/);
  assert.equal((await t.req("/p/unknown%40example.com", { cookie: t.cookie })).status, 404);
});

await test("customers: the stripe cron reads successful payments page by page: failed and address-less ones left out, a lead becomes a customer, a refund picked up again", async () => {
  const t = await signedIn();
  await post(t, "/add", { email: "ada@example.com", source: "market" });
  charges = [
    charge("ch_1", { created: now - 3 * DAY }),
    charge("ch_2", { created: now - 2 * DAY, amount: 1200, billing_details: { email: "cy@example.com", name: null }, receipt_email: null }),
    charge("ch_3", { created: now - DAY, status: "failed", paid: false, billing_details: { email: "dee@example.com" } }),
    charge("ch_4", { created: now - 1000, billing_details: { email: null }, receipt_email: null }),
    charge("ch_5", { created: now - 500, billing_details: { email: null }, receipt_email: "Eve@Example.com", currency: "usd", amount: 999 })
  ];
  stripeCalls.length = 0;
  const run = await t.cron("stripe");
  assert.equal(run.error, undefined, JSON.stringify(run));
  assert.ok(stripeCalls.length >= 3, "every page read");
  assert.equal(stripeCalls[0].auth, "Bearer opsk_test_recipe");
  assert.deepEqual(await t.rows("SELECT email, name, source, stage FROM person ORDER BY email"), [
    { email: "ada@example.com", name: "Ada Lovelace", source: "market", stage: "customer" },
    { email: "cy@example.com", name: null, source: "stripe", stage: "customer" },
    { email: "eve@example.com", name: null, source: "stripe", stage: "customer" }
  ]);
  assert.deepEqual((await t.rows("SELECT id FROM payment ORDER BY id")).map((r) => r.id), ["ch_1", "ch_2", "ch_5"]);
  // The next read starts a week before the newest payment: a refund of ch_1 comes in
  charges[0].amount_refunded = 1500;
  stripeCalls.length = 0;
  const refreshed = await post(t, "/refresh", {});
  assert.equal(refreshed.status, 303);
  assert.match(refreshed.headers.get("location")!, /\?synced=0$/);
  assert.match(stripeCalls[0].path, new RegExp(`created%5Bgte%5D=${now - 500 - 7 * DAY}`));
  assert.deepEqual(await t.rows("SELECT refunded FROM payment WHERE id = 'ch_1'"), [{ refunded: 1500 }]);
  assert.match(await get(t, "/"), /30\.00 EUR/);
  // A person a founder moved to "past" stays there
  await post(t, "/p/cy%40example.com", { stage: "past" });
  charges.push(charge("ch_6", { created: now, billing_details: { email: "cy@example.com", name: "Cy" } }));
  await t.cron("stripe");
  assert.deepEqual(await t.rows("SELECT name, stage FROM person WHERE email = 'cy@example.com'"), [{ name: "Cy", stage: "past" }]);
  // Stripe down: said in the logs and on the page
  fakeStripe(() => ({ error: { message: "Live payments aren't set up" }, status: 403 }));
  const down = await post(t, "/refresh", {});
  assert.match(down.headers.get("location")!, /synced=error/);
  assert.ok((await t.logs()).some((l) => /Stripe charges failed 403/.test(l)));
});

await test("customers: the skill's import and note scripts run as runAppScript runs them", async () => {
  const t = await signedIn();
  await post(t, "/add", { email: "ada@example.com", name: "Ada L" });
  const scripts = [...skillFile("grow", "customers.md").matchAll(/```sql\n(INSERT[\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2, "the import and the note");
  for (const [i, sql] of scripts.entries()) {
    t.c.write(`apps/customers/scripts/s${i}.sql`, sql);
    const r = (await t.c.apps.runScript({ app: "customers", script: `scripts/s${i}.sql`, env: "preview" }, "test", "acme")) as any;
    assert.equal(r.error, undefined, JSON.stringify(r));
  }
  assert.deepEqual(await t.rows("SELECT email, name, source, first_seen, last_contact, next_step, next_date FROM person ORDER BY email"), [
    { email: "ada@example.com", name: "Ada L", source: "added by " + SAM, first_seen: "2026-11-02T10:00:00Z", last_contact: "2026-12-08T14:00:00Z", next_step: "Send the quote", next_date: "2026-12-12" },
    { email: "bo@example.com", name: null, source: "waitlist", first_seen: "2026-11-20T08:30:00Z", last_contact: null, next_step: null, next_date: null }
  ]);
  assert.deepEqual(await t.rows("SELECT text, by FROM note"), [{ text: "Called: wants a quote for 3 rooms by Friday.", by: "claude" }]);
  // The reading queries of the skill run
  for (const [, q] of skillFile("grow", "customers.md").matchAll(/^(SELECT [^\n]+)$/gm)) await t.rows(q);
});

await test("customers: the Monday email lists this week's follow-ups to each admin; none when nothing is due or digest is off", async () => {
  const t = await signedIn();
  await t.req("/", { cookie: t.cookie }); // the app learns its address
  emails.length = 0;
  assert.equal((await t.cron("digest")).error, undefined);
  assert.equal(emails.length, 0, "nothing due: no email");
  await post(t, "/add", { email: "bo@example.com", name: "Bo" });
  const soon = new Date(Date.now() + 3 * DAY * 1000).toISOString().slice(0, 10);
  await post(t, "/p/bo%40example.com", { name: "Bo", stage: "talking", next_step: "Call back", next_date: soon });
  await post(t, "/add", { email: "later@example.com" });
  await post(t, "/p/later%40example.com", { stage: "lead", next_step: "Later", next_date: "2099-01-01" });
  emails.length = 0;
  await t.cron("digest");
  assert.deepEqual(emails.map((e) => e.to).sort(), ["kim@ryeandshine.example", SAM]);
  assert.equal(emails[0].subject, "Follow-ups this week: 1");
  assert.equal(emails[0].text, `${soon}  Bo <bo@example.com>: Call back\n\nhttps://customers--preview-abcd1234--acme.openpolsia.app/?view=due`);
  assert.equal(emails[0].from, "Acme <hello@example.com>");
  const off = await setup("customers", files({ digest: false }), { stripe: true, auth: true });
  emails.length = 0;
  await off.cron("digest");
  assert.equal(emails.length, 0);
});

await test("customers: the CSV has every person, quoted, with no formulas", async () => {
  const t = await signedIn();
  await post(t, "/add", { email: "bo@example.com", name: "=HYPERLINK(\"x\")", company: "A, B" });
  const r = await t.req("/export.csv", { cookie: t.cookie });
  assert.match(r.headers.get("content-type")!, /^text\/csv/);
  const csv = await r.text();
  const lines = csv.split("\r\n");
  assert.equal(lines[0], "email,name,company,stage,source,first_seen,last_contact,next_step,next_date,paid_cents,currency");
  assert.match(lines[1], /^bo@example\.com,"'=HYPERLINK\(""x""\)","A, B",lead,added by sam@ryeandshine\.example,/);
  assert.equal((await t.req("/export.csv")).status, 303, "signed out: no CSV");
});

await test("customers: Forget deletes the person, notes and payments; Stripe and imports don't bring them back; added by hand again on purpose", async () => {
  const t = await signedIn();
  charges = [charge("ch_9", { created: now - 10 })];
  fakeStripe((method, path) => ({ object: "list", data: path.startsWith("/v1/charges") ? charges : [], has_more: false }));
  await t.cron("stripe");
  await post(t, "/p/ada%40example.com/note", { text: "Bought a box" });
  assert.equal((await post(t, "/p/ada%40example.com/forget", {}, { origin: "https://evil.example" })).status, 403);
  const gone = await post(t, "/p/ada%40example.com/forget", {});
  assert.equal(gone.status, 303);
  for (const table of ["person", "note", "payment"]) assert.deepEqual(await t.rows(`SELECT * FROM ${table}`), [], table);
  await t.cron("stripe");
  t.c.write("apps/customers/scripts/again.sql", "INSERT INTO person (email, source, stage, first_seen, updated_at) VALUES ('ada@example.com', 'site', 'lead', '2026-01-01', '2026-01-01'); INSERT INTO note (email, text, at, by) VALUES ('ada@example.com', 'x', '2026-01-01', 'claude')");
  assert.equal(((await t.c.apps.runScript({ app: "customers", script: "scripts/again.sql", env: "preview" }, "test", "acme")) as any).error, undefined);
  for (const table of ["person", "note", "payment"]) assert.deepEqual(await t.rows(`SELECT * FROM ${table}`), [], `${table} stays empty`);
  await post(t, "/add", { email: "ada@example.com", name: "Ada" });
  assert.deepEqual(await t.rows("SELECT email FROM person"), [{ email: "ada@example.com" }]);
  assert.deepEqual(await t.rows("SELECT * FROM forgotten"), []);
});

await test("customers: more payments than one run reads: the next run goes on where it stopped, so no buyer is skipped", async () => {
  const t = await signedIn();
  charges = Array.from({ length: 25 }, (_, i) => charge(`ch_m${String(i).padStart(2, "0")}`, { created: now - 3000 + i * 60, billing_details: { email: `buyer${i}@example.com`, name: null } }));
  fakeStripe((method, path) => {
    const u = new URL("https://x" + path);
    let list = charges.filter((c) => c.created >= Number(u.searchParams.get("created[gte]") || 0)).sort((a, b) => b.created - a.created);
    const after = u.searchParams.get("starting_after");
    if (after) list = list.slice(list.findIndex((c) => c.id === after) + 1);
    return { object: "list", data: list.slice(0, 2), has_more: list.length > 2 };
  });
  await t.cron("stripe"); // 10 pages of 2
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM person"))[0].n, 20);
  await t.cron("stripe");
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM person"))[0].n, 25, "the oldest five too");
  assert.deepEqual(await t.rows("SELECT key, value FROM customers_meta WHERE key IN ('resume', 'stripe_after') ORDER BY key"), [{ key: "resume", value: "" }, { key: "stripe_after", value: String(now - 3000 + 24 * 60) }]);
});

await test("customers on the founder's own Stripe account, shared by their solo companies: only payments marked as this company's", async () => {
  const t = await signedIn();
  charges = [
    charge("ch_own", { created: now - 20, openpolsia_company: "co_acme" }),
    charge("ch_other", { created: now - 10, openpolsia_company: "co_beta", billing_details: { email: "bo@example.com", name: "Bo" } }),
    charge("ch_none", { created: now - 5, billing_details: { email: "cy@example.com", name: "Cy" } })
  ];
  fakeStripe((method, path) => ({ object: "list", data: path.startsWith("/v1/charges") ? charges : [], has_more: false, headers: { "openpolsia-company": "co_acme" } }));
  await t.cron("stripe");
  assert.deepEqual(await t.rows("SELECT email FROM person"), [{ email: "ada@example.com" }]);
  assert.deepEqual(await t.rows("SELECT id FROM payment"), [{ id: "ch_own" }]);
});

done();
