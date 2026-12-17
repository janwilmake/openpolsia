// Tests for the bookkeeping skill's app template (skills/bookkeeping/
// template.md and template-app.md): its files exactly as the skill serves
// them, deployed to a preview (scripts/recipe-app.ts) and run: only the
// admins sign in; Stripe's balance transactions read by the "stripe" cron
// and Refresh (pages, kinds, fees, a day back for late ones, a run that
// didn't read everything starts at the same place again, Stripe down);
// expenses added (checked, escaped) and deleted; the month page; the VAT
// overview per quarter (with and without a sales VAT rate); the CSV (every
// line, no formulas, the note); the "monthly" email with the CSV attached;
// the skill's expense script as runAppScript runs it; the not-advice note
// on every page. Stripe and Resend are faked.
// Run: node scripts/check.mjs books
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, login, fakeStripe, stripeCalls, type Recipe } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const FILES = { ...recipeFiles("bookkeeping", "template.md"), ...recipeFiles("bookkeeping", "template-app.md") };
const SAM = "sam@ryeandshine.example";
const files = (o: { vat?: number | null } = {}) => {
  let c = swap(FILES["config.js"], 'admins: ["founder@example.com"]', `admins: ["${SAM}"]`);
  c = swap(c, 'monthlyTo: ["founder@example.com"]', `monthlyTo: ["${SAM}", "books@accountant.example"]`);
  if (o.vat !== undefined) c = swap(c, "salesVatRate: null", `salesVatRate: ${o.vat}`);
  return { ...FILES, "config.js": c };
};
const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// Stripe's balance transactions, newest first, three to a page
let txs: any[] = [];
const stripeList = (method: string, path: string) => {
  const u = new URL("https://x" + path);
  if (method !== "GET" || u.pathname !== "/v1/balance_transactions") return { error: { message: "not faked: " + path }, status: 404 };
  const gte = Number(u.searchParams.get("created[gte]") || 0);
  let list = txs.filter((t) => t.created >= gte).sort((a, b) => b.created - a.created);
  const after = u.searchParams.get("starting_after");
  if (after) list = list.slice(list.findIndex((t) => t.id === after) + 1);
  return { object: "list", data: list.slice(0, 3), has_more: list.length > 3 };
};
fakeStripe(stripeList);
const tx = (id: string, iso: string, o: Record<string, any>) => ({ id, object: "balance_transaction", created: ts(iso), currency: "eur", fee: 0, description: null, source: "ch_" + id, ...o, net: o.net ?? o.amount - (o.fee || 0) });
const NOVEMBER = [
  tx("txn_1", "2026-11-03T10:00:00Z", { type: "charge", reporting_category: "charge", amount: 12100, fee: 2420, description: "Sourdough box" }),
  tx("txn_2", "2026-11-10T10:00:00Z", { type: "payment", reporting_category: "charge", amount: 6050, fee: 1210 }),
  tx("txn_3", "2026-11-12T10:00:00Z", { type: "refund", reporting_category: "refund", amount: -6050, fee: 0 }),
  tx("txn_4", "2026-11-20T10:00:00Z", { type: "payout", reporting_category: "payout", amount: -8470, fee: 0, description: "STRIPE PAYOUT" }),
  tx("txn_5", "2026-12-01T00:30:00Z", { type: "adjustment", reporting_category: "other_adjustment", amount: -100 })
];

async function signedIn(o: { vat?: number | null } = {}): Promise<Recipe & { cookie: string }> {
  const t = await setup("books", files(o), { stripe: true, auth: true });
  return { ...t, cookie: await login(t, SAM) };
}
const get = async (t: Recipe & { cookie: string }, path: string) => (await t.req(path, { cookie: t.cookie })).text();
const post = (t: Recipe & { cookie: string }, path: string, fields: Record<string, string>, extra: { origin?: string } = {}) => t.req(path, { ...form(fields), cookie: t.cookie, ...extra });
const EXPENSE = { date: "2026-11-04", supplier: "Hetzner <GmbH>", description: "Server", category: "Software", amount: "12,10", vat: "2.10", receipt: "inv 77" };

await test("the skill serves the books app's three files; its settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(FILES).sort(), ["config.js", "index.js", "openpolsia.json"]);
  const s: any = parseAppSettings(FILES["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.email, true);
  assert.deepEqual(s.crons, [{ name: "stripe", schedule: "0 3 * * *" }, { name: "monthly", schedule: "0 6 1 * *" }]);
  assert.match(skillFile("bookkeeping", "SKILL.md"), /template\.md[\s\S]*template-app\.md/);
});

await test("books: signed out goes to the sign-in; only the admins get a link; every page says it isn't tax advice", async () => {
  const t = await setup("books", files(), { stripe: true, auth: true });
  assert.equal((await t.req("/q/2026-Q4")).status, 303);
  assert.equal((await t.req("/export.csv?period=2026-11")).status, 303);
  emails.length = 0;
  await t.req("/auth/email", form({ email: "someone@example.com" }));
  assert.equal(emails.length, 0);
  const cookie = await login(t, SAM);
  for (const p of ["/", "/m/2026-11", "/q/2026-Q4"]) assert.match(await (await t.req(p, { cookie })).text(), /not tax advice and not a tax return/, p);
  assert.equal((await t.req("/m/2026-13", { cookie })).status, 404);
  assert.equal((await t.req("/export.csv?period=nope", { cookie })).status, 400);
});

await test("books: the stripe cron reads every page of balance transactions, sorts them into kinds, and reads from a day before the newest again", async () => {
  const t = await signedIn();
  txs = [...NOVEMBER];
  stripeCalls.length = 0;
  assert.equal((await t.cron("stripe")).error, undefined);
  assert.equal(stripeCalls.length, 2, "two pages");
  assert.equal(stripeCalls[0].auth, "Bearer opsk_test_recipe");
  assert.deepEqual(await t.rows("SELECT id, date, kind, amount, fee, net FROM stripe_tx ORDER BY id"), [
    { id: "txn_1", date: "2026-11-03", kind: "sale", amount: 12100, fee: 2420, net: 9680 },
    { id: "txn_2", date: "2026-11-10", kind: "sale", amount: 6050, fee: 1210, net: 4840 },
    { id: "txn_3", date: "2026-11-12", kind: "refund", amount: -6050, fee: 0, net: -6050 },
    { id: "txn_4", date: "2026-11-20", kind: "payout", amount: -8470, fee: 0, net: -8470 },
    { id: "txn_5", date: "2026-12-01", kind: "other", amount: -100, fee: 0, net: -100 }
  ]);
  stripeCalls.length = 0;
  const r = await post(t, "/refresh", {});
  assert.match(r.headers.get("location")!, /\?synced=0$/);
  assert.match(stripeCalls[0].path, new RegExp(`created%5Bgte%5D=${ts("2026-12-01T00:30:00Z") - 86400}`));
  fakeStripe(() => ({ error: { message: "Live payments aren't set up" }, status: 403 }));
  assert.match((await post(t, "/refresh", {})).headers.get("location")!, /synced=error/);
  assert.ok((await t.logs()).some((l) => /balance transactions failed 403/.test(l)));
  fakeStripe((method, path) => {
    const u = new URL("https://x" + path);
    let list = txs.filter((x) => x.created >= Number(u.searchParams.get("created[gte]") || 0)).sort((a, b) => b.created - a.created);
    const after = u.searchParams.get("starting_after");
    if (after) list = list.slice(list.findIndex((x) => x.id === after) + 1);
    return { object: "list", data: list.slice(0, 3), has_more: list.length > 3 };
  });
});

await test("books: more pages than one run reads: the next run goes on where it stopped, so nothing is skipped", async () => {
  const t = await signedIn();
  txs = Array.from({ length: 70 }, (_, i) => tx(`txn_b${String(i).padStart(3, "0")}`, new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString(), { type: "charge", reporting_category: "charge", amount: 100 }));
  await t.cron("stripe"); // 20 pages of 3: 60 of 70
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM stripe_tx"))[0].n, 60);
  assert.deepEqual(await t.rows("SELECT value FROM books_meta WHERE key = 'stripe_after'"), [], "the window isn't moved on");
  await t.cron("stripe");
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM stripe_tx"))[0].n, 70);
  assert.deepEqual(await t.rows("SELECT value FROM books_meta WHERE key IN ('stripe_after', 'resume') ORDER BY key"), [{ value: "" }, { value: String(txs[69].created) }]);
  // A new one later: read from a day before the newest (24 hours of the old ones again, then it)
  txs.push(tx("txn_new", "2026-10-05T00:00:00Z", { type: "charge", reporting_category: "charge", amount: 100 }));
  stripeCalls.length = 0;
  await t.cron("stripe");
  assert.match(stripeCalls[0].path, new RegExp(`created%5Bgte%5D=${txs[69].created - 86400}`));
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM stripe_tx"))[0].n, 71);
});

await test("books on the founder's own Stripe account, shared by their solo companies: only rows OpenPolsia marks as this company's (a subscription's payment and a dispute too); the window still moves on", async () => {
  const t = await signedIn();
  const mine = { openpolsia_company: "co_acme" };
  txs = [
    tx("txn_a", "2026-11-03T10:00:00Z", { type: "charge", reporting_category: "charge", amount: 12100, fee: 2420, source: { id: "ch_a", object: "charge" }, ...mine }),
    tx("txn_s", "2026-11-03T11:00:00Z", { type: "charge", reporting_category: "charge", amount: 900, fee: 100, source: { id: "ch_sub", object: "charge" }, ...mine }),
    tx("txn_b", "2026-11-04T10:00:00Z", { type: "charge", reporting_category: "charge", amount: 5000, fee: 900, source: { id: "ch_b", object: "charge" }, openpolsia_company: "co_beta" }),
    tx("txn_r", "2026-11-05T10:00:00Z", { type: "refund", reporting_category: "refund", amount: -12100, fee: 0, source: { id: "re_a", object: "refund", charge: "ch_a" }, ...mine }),
    tx("txn_d", "2026-11-06T10:00:00Z", { type: "adjustment", reporting_category: "dispute", amount: -900, fee: 1500, source: { id: "dp_s", object: "dispute", charge: "ch_sub" }, ...mine }),
    tx("txn_p", "2026-11-20T10:00:00Z", { type: "payout", reporting_category: "payout", amount: -8470, fee: 0, source: { id: "po_1", object: "payout" } })
  ];
  fakeStripe((method, path) => {
    const u = new URL("https://x" + path);
    assert.deepEqual(u.searchParams.getAll("expand[]"), ["data.source"]);
    return { object: "list", data: [...txs].sort((a, b) => b.created - a.created), has_more: false, headers: { "openpolsia-company": "co_acme" } };
  });
  await t.cron("stripe");
  assert.deepEqual(await t.rows("SELECT id, amount, source FROM stripe_tx ORDER BY id"), [
    { id: "txn_a", amount: 12100, source: "ch_a" },
    { id: "txn_d", amount: -900, source: "dp_s" },
    { id: "txn_r", amount: -12100, source: "re_a" },
    { id: "txn_s", amount: 900, source: "ch_sub" }
  ]);
  assert.deepEqual(await t.rows("SELECT value FROM books_meta WHERE key = 'stripe_after'"), [{ value: String(ts("2026-11-20T10:00:00Z")) }], "read up to the newest, also another's");
  fakeStripe(stripeList);
});
await test("books: expenses are checked, kept, escaped and deleted; the month page and its totals", async () => {
  const t = await signedIn();
  txs = [...NOVEMBER];
  await t.cron("stripe");
  for (const [fields, re] of [
    [{ ...EXPENSE, amount: "" }, /the amount paid/],
    [{ ...EXPENSE, amount: "12.345" }, /the amount paid/],
    [{ ...EXPENSE, vat: "20" }, /the VAT in it/],
    [{ ...EXPENSE, category: "Yachts" }, /a category/],
    [{ ...EXPENSE, date: "2026-02-31x" }, /a date/],
    [{ ...EXPENSE, supplier: " " }, /the supplier/]
  ] as [Record<string, string>, RegExp][]) {
    const r = await post(t, "/expense", fields);
    assert.equal(r.status, 400);
    assert.match(await r.text(), re);
  }
  assert.equal((await post(t, "/expense", EXPENSE, { origin: "https://evil.example" })).status, 403);
  const ok = await post(t, "/expense", EXPENSE);
  assert.equal(ok.status, 303);
  assert.match(ok.headers.get("location")!, /\/m\/2026-11$/);
  await post(t, "/expense", { ...EXPENSE, supplier: "NS", category: "Travel", amount: "23.40", vat: "", receipt: "" });
  assert.deepEqual(await t.rows("SELECT supplier, amount, vat, category, receipt, by FROM expense ORDER BY id"), [
    { supplier: "Hetzner <GmbH>", amount: 1210, vat: 210, category: "Software", receipt: "inv 77", by: SAM },
    { supplier: "NS", amount: 2340, vat: 0, category: "Travel", receipt: null, by: SAM }
  ]);
  const html = await get(t, "/m/2026-11");
  assert.match(html, /Sales 121\.00 &middot; Stripe and OpenPolsia fees 36\.30 &middot; Expenses 35\.50 \(VAT 2\.10\) &middot; Paid out 84\.70 EUR/);
  assert.match(html, /Hetzner &#60;GmbH&#62;/);
  assert.doesNotMatch(html, /txn_5|-1\.00/, "December's line isn't in November");
  const home = await get(t, "/");
  assert.match(home, /<a href="\/m\/2026-11">2026-11<\/a><\/td><td class="n">121\.00<\/td><td class="n">-36\.30<\/td><td class="n">-35\.50<\/td><td class="n">84\.70<\/td><td><a href="\/q\/2026-Q4">2026-Q4/);
  const del = await post(t, "/expense/2/delete", {});
  assert.match(del.headers.get("location")!, /\/m\/2026-11$/);
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM expense"))[0].n, 1);
});

await test("books: the VAT overview per quarter: VAT in the sales at the founder's rate, less the VAT on expenses; without a rate it says so", async () => {
  const t = await signedIn({ vat: 21 });
  txs = [...NOVEMBER];
  await t.cron("stripe");
  await post(t, "/expense", EXPENSE);
  const q = await get(t, "/q/2026-Q4");
  // Sales 121.00 (181.50 less a 60.50 refund); 21% included: 21.00; less 2.10 on expenses: 18.90
  assert.match(q, /Sales \(what buyers paid, less refunds\), 2026-10-01 to before 2027-01-01<\/td><td class="n">121\.00/);
  assert.match(q, /VAT on sales \(21% included in the prices\)<\/td><td class="n">21\.00/);
  assert.match(q, /VAT on expenses<\/td><td class="n">2\.10/);
  assert.match(q, /<b>VAT to pay<\/b><\/td><td class="n"><b>18\.90<\/b>/);
  assert.match(q, /<b>An overview from your Stripe data and the expenses you added: not tax advice/);
  const none = await signedIn();
  txs = [...NOVEMBER];
  await none.cron("stripe");
  assert.match(await get(none, "/q/2026-Q4"), /not set \(salesVatRate\)[\s\S]*<b>Difference<\/b><\/td><td class="n"><b>-<\/b>/);
});

await test("books: the CSV has every line of the period by date, no formulas, and the note", async () => {
  const t = await signedIn();
  txs = [...NOVEMBER];
  await t.cron("stripe");
  await post(t, "/expense", { ...EXPENSE, description: "=cmd|' /C calc'!A0" });
  const r = await t.req("/export.csv?period=2026-11", { cookie: t.cookie });
  assert.match(r.headers.get("content-disposition")!, /books-2026-11\.csv/);
  const lines = (await r.text()).trim().split("\r\n");
  assert.equal(lines[0], "date,kind,description,category,amount,vat,fee,net,currency,reference");
  assert.equal(lines[1], "2026-11-03,sale,Sourdough box,,121.00,,-24.20,96.80,eur,txn_1");
  assert.equal(lines[2], `2026-11-04,expense,Hetzner <GmbH>: =cmd|' /C calc'!A0,Software,-12.10,-2.10,,-12.10,eur,inv 77`);
  assert.equal(lines[4], "2026-11-12,refund,,,-60.50,,0.00,-60.50,eur,txn_3");
  assert.equal(lines.length, 7);
  assert.match(lines[6], /not tax advice/);
  const quarter = (await (await t.req("/export.csv?period=2026-Q4", { cookie: t.cookie })).text()).trim().split("\r\n");
  assert.equal(quarter.length, 8, "December's line too");
  // A formula at the start of a cell gets a quote
  await post(t, "/expense", { ...EXPENSE, supplier: "=HYPERLINK(1)", description: "" });
  assert.match(await (await t.req("/export.csv?period=2026-11", { cookie: t.cookie })).text(), /,"'=HYPERLINK\(1\)",|,'=HYPERLINK\(1\),/);
});

await test("books: the monthly cron reads Stripe, then emails last month's totals and the CSV to each address", async () => {
  const t = await signedIn();
  txs = [...NOVEMBER];
  emails.length = 0;
  // Run as on 1 December
  const out = await t.c.apps.runCronNow({ app: "books", name: "monthly", env: "preview" });
  assert.equal((out as any).error, undefined);
  // runCronNow uses now: the month before now
  const last = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  assert.deepEqual(emails.map((e) => e.to), [SAM, "books@accountant.example"]);
  assert.equal(emails[0].subject, `Acme: the books for ${last}`);
  assert.match(emails[0].text, /not tax advice/);
  assert.equal(emails[0].attachments[0].filename, `books-${last}.csv`);
  assert.equal(emails[0].attachments[0].content_type, "text/csv");
  assert.match(Buffer.from(emails[0].attachments[0].content, "base64").toString("utf8"), /^date,kind,description/);
  assert.ok((await t.rows("SELECT COUNT(*) AS n FROM stripe_tx"))[0].n > 0, "Stripe read first");
});

await test("books: the skill's expense script and reading queries run as runAppScript and queryAppDb run them", async () => {
  const t = await signedIn();
  const [sql] = [...skillFile("bookkeeping", "SKILL.md").matchAll(/```sql\n(INSERT[\s\S]*?)```/g)].map((m) => m[1]);
  t.c.write("apps/books/scripts/expenses.sql", sql);
  const r = (await t.c.apps.runScript({ app: "books", script: "scripts/expenses.sql", env: "preview" }, "test", "acme")) as any;
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual(await t.rows("SELECT date, supplier, amount, vat, by FROM expense ORDER BY id"), [
    { date: "2026-11-04", supplier: "Hetzner", amount: 1210, vat: 210, by: "claude" },
    { date: "2026-11-18", supplier: "NS", amount: 2340, vat: 0, by: "claude" }
  ]);
  for (const [, q] of skillFile("bookkeeping", "SKILL.md").matchAll(/^(SELECT [^\n]+)$/gm)) await t.rows(q);
  assert.match(await get(t, "/m/2026-11"), /Expenses 35\.50 \(VAT 2\.10\)/);
});

done();
