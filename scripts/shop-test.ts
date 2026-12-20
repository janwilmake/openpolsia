// Tests for the shop recipe of the launch skill (skills/launch/shop.md and
// shop-app.md): its files exactly as the skill serves them, deployed to a
// preview (scripts/recipe-app.ts) and run: the catalogue (prices, stock,
// shipping costs before checkout, the legal links, escaped), sizes with their
// own price and stock, a product's own page, the brand; POST /checkout
// (quantities only, prices from config.js, the shipping options and
// countries, the hold of the stock, the last piece once, wrong orders, other
// sites, the limit per visitor, Stripe down); the webhook (signed only; a
// paid order once, its two emails once, again when an email failed; a bank
// payment held then paid or failed; an expired checkout gives the stock
// back; paid after the hold ran out: oversold); /thanks; /admin for the
// admins only (shipped with a tracking link and its email, cancel gives
// the stock back). Stripe and Resend are faked.
// Run: node scripts/check.mjs shop
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, login, fakeStripe, stripeCalls, setResendDown, type Recipe, type StripeFake } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const FILES = { ...recipeFiles("launch", "shop.md"), ...recipeFiles("launch", "shop-app.md") };
const CONFIG = `export default {
  shop: "Klei & <Co>",
  admins: ["Sam@Klei.example"],
  notify: "sam@klei.example",
  from: "Klei <hello@klei.example>",
  currency: "eur",
  products: [
    { id: "mug", name: "Stoneware mug", description: "Handmade, 300 ml.", amount: 2400, image: "/images/mug.jpg", stock: 3 },
    { id: "vase", name: "Vase <b>", description: "Tall", amount: 5900, stock: 1 },
    { id: "print", name: "Print", amount: 1500, stock: null }
  ],
  maxPerProduct: 10,
  countries: ["NL", "BE"],
  shipping: [
    { name: "Standard", amount: 695, minDays: 2, maxDays: 4 },
    { name: "Pick up", amount: 0 }
  ],
  priceNote: "Prices include 21% VAT.",
  shipsIn: "We ship within 2 working days.",
  legal: { "Terms": "https://klei.example/terms", "Returns and refunds": "https://klei.example/refunds", "Privacy": "https://klei.example/privacy", "Imprint": "" },
  withdrawal: "Right of withdrawal: you can withdraw within 14 days of receiving the goods. Klei, Main St 2, Utrecht, hello@klei.example."
};
`;
const files = () => ({ ...FILES, "config.js": CONFIG });

// Stripe's checkout sessions
const sessions = new Map<string, any>();
const stripeFn: StripeFake = (method, path, body) => {
  const u = new URL("https://x" + path);
  if (method === "POST" && u.pathname === "/v1/checkout/sessions") {
    const id = `cs_test_${sessions.size + 1}`;
    let total = 0;
    for (let n = 0; body.has(`line_items[${n}][quantity]`); n++) total += Number(body.get(`line_items[${n}][quantity]`)) * Number(body.get(`line_items[${n}][price_data][unit_amount]`));
    const s = { id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}`, status: "open", payment_status: "unpaid", metadata: { shop_cart: body.get("metadata[shop_cart]") }, amount_subtotal: total, amount_total: total, currency: "eur" };
    sessions.set(id, s);
    return s;
  }
  const m = /^\/v1\/checkout\/sessions\/(cs_test_\d+)(\/expire)?$/.exec(u.pathname);
  const s = m && sessions.get(m[1]);
  if (method === "POST" && s && m![2]) {
    if (s.status !== "open") return { error: { message: `Only Checkout Sessions with a status of open can be expired (this one is ${s.status}).` }, status: 400 };
    s.status = "expired";
    return s;
  }
  if (method === "GET" && s) {
    const out = structuredClone(s);
    if (u.searchParams.get("expand[]") === "shipping_cost.shipping_rate" && out.shipping_cost) out.shipping_cost.shipping_rate = { id: "shr_2", display_name: "Pick up" };
    return out;
  }
  return { error: { message: "not faked: " + method + " " + path }, status: 404 };
};
fakeStripe(stripeFn);
/** The buyer paid (or started a bank payment) at Stripe */
function pay(id: string, o: { status?: string; payment_status?: string; shipping?: number } = {}) {
  const s = sessions.get(id);
  const shipping = o.shipping ?? 0;
  Object.assign(s, {
    status: o.status ?? "complete",
    payment_status: o.payment_status ?? "paid",
    customer_details: { email: "Ada@Example.com", name: "Ada L", phone: "+31 6 1234 5678" },
    collected_information: { shipping_details: { name: "Ada Lovelace", address: { line1: "Main St 1", line2: null, postal_code: "1011 AB", city: "Amsterdam", state: null, country: "NL" } } },
    shipping_cost: { amount_subtotal: shipping, amount_total: shipping, shipping_rate: "shr_2" },
    amount_total: s.amount_subtotal + shipping
  });
  return s;
}
const order = (t: Recipe, fields: Record<string, string>, extra: { ip?: string; origin?: string } = {}) => t.req("/checkout", { ...form(fields), ...extra });
const lastId = () => `cs_test_${sessions.size}`;
const shop = () => setup("shop", files(), { stripe: true, auth: true });

await test("the skill serves the shop's four files; its settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(FILES).sort(), ["config.js", "index.js", "lib.js", "openpolsia.json"]);
  const s: any = parseAppSettings(FILES["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.email, true);
  assert.deepEqual(s.stripe.events.sort(), ["checkout.session.async_payment_failed", "checkout.session.async_payment_succeeded", "checkout.session.completed", "checkout.session.expired"]);
  assert.equal(s.stripe.webhook, "/stripe/webhook");
  assert.match(skillFile("launch", "SKILL.md"), /shop\.md \(its code: shop-app\.md\)/);
  // The template's own config is valid as it stands
  assert.match(FILES["config.js"], /stock: 12/);
});

await test("shop: the page shows the products, prices, what is left, the shipping costs, the price note and the legal links; the form sends quantities only", async () => {
  const t = await shop();
  const html = await (await t.req("/")).text();
  assert.match(html, /<h1>Klei &#38; &#60;Co&#62;<\/h1>/);
  assert.match(html, /<a href="\/p\/mug"><img src="\/images\/mug\.jpg" alt="Stoneware mug" loading="lazy"><b>Stoneware mug<\/b><\/a><br>Handmade, 300 ml\.<div class="row"><span>€24\.00 &middot; 3 left<\/span>/);
  assert.match(html, /Vase &#60;b&#62;/);
  assert.match(html, /name="qty_mug" min="0" max="3"/);
  assert.match(html, /name="qty_print" min="0" max="10"/);
  assert.match(html, /Standard: €6\.95 \(2-4 working days\)<br>Pick up: free/);
  assert.match(html, /Shipping<\/b> to NL, BE/);
  assert.match(html, /Prices include 21% VAT\./);
  assert.match(html, /<button type="submit">Order and pay<\/button>/);
  assert.match(html, /<a href="https:\/\/klei\.example\/terms">Terms<\/a> &middot; <a href="https:\/\/klei\.example\/refunds">Returns and refunds<\/a> &middot; <a href="https:\/\/klei\.example\/privacy">Privacy<\/a><\/small>/);
  assert.doesNotMatch(html, /name="(amount|price)/);
});

await test("shop: checkout uses config's prices (never the form's), the shipping options and countries, expires in 30 minutes, and holds the stock", async () => {
  const t = await shop();
  stripeCalls.length = 0;
  const r = await order(t, { qty_mug: "2", qty_print: "1", amount: "1", "line_items[0][price_data][unit_amount]": "1" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `https://checkout.stripe.com/c/pay/${lastId()}`);
  const b = stripeCalls[0].body;
  assert.equal(stripeCalls[0].auth, "Bearer opsk_test_recipe");
  assert.equal(b.get("mode"), "payment");
  assert.equal(b.get("line_items[0][price_data][product_data][name]"), "Stoneware mug");
  assert.equal(b.get("line_items[0][price_data][unit_amount]"), "2400");
  assert.equal(b.get("line_items[0][quantity]"), "2");
  assert.equal(b.get("line_items[1][price_data][unit_amount]"), "1500");
  assert.equal(b.get("line_items[2][quantity]"), null);
  assert.deepEqual([b.get("shipping_address_collection[allowed_countries][0]"), b.get("shipping_address_collection[allowed_countries][1]")], ["NL", "BE"]);
  assert.equal(b.get("shipping_options[0][shipping_rate_data][fixed_amount][amount]"), "695");
  assert.equal(b.get("shipping_options[0][shipping_rate_data][delivery_estimate][maximum][value]"), "4");
  assert.equal(b.get("shipping_options[1][shipping_rate_data][display_name]"), "Pick up");
  assert.equal(b.get("shipping_options[1][shipping_rate_data][delivery_estimate][minimum][unit]"), null);
  const exp = Number(b.get("expires_at")) - Date.now() / 1000;
  assert.ok(exp > 1820 && exp <= 1830, String(exp));
  assert.match(b.get("cancel_url")!, /\/\?cancel=[0-9a-f]{24}$/);
  assert.match(b.get("success_url")!, /\/thanks\?session_id=\{CHECKOUT_SESSION_ID\}$/);
  assert.ok(!b.has("application_fee_amount"));
  assert.match(await (await t.req("/")).text(), /€24\.00 &middot; 1 left/);
});

await test("shop: sizes have their own price and stock, and reach Stripe, the order and /admin by their full name; each product has its own page", async () => {
  const t = await setup("shop", { ...FILES, "config.js": CONFIG.replace('{ id: "print", name: "Print", amount: 1500, stock: null }', `{ id: "print", name: "Print", description: "On <paper>", details: "Line one\\nLine two", images: ["/images/a.jpg", "/images/b.jpg"], options: [
      { id: "print-a4", name: "A4", amount: 1500, stock: 1 },
      { id: "print-a3", name: "A3", amount: 2600, stock: null }
    ] }`).replace("currency:", 'intro: "Pots & prints", brand: { ink: "#123456", paper: "red;}", primary: "#abcdef", font: "x}</style>", logo: "javascript:1" }, currency:') }, { stripe: true, auth: true });
  const home = await (await t.req("/")).text();
  assert.match(home, /A4 &middot; €15\.00 &middot; 1 left<\/span><input type="number" name="qty_print-a4" min="0" max="1"/);
  assert.match(home, /A3 &middot; €26\.00<\/span><input type="number" name="qty_print-a3" min="0" max="10"/);
  assert.doesNotMatch(home, /name="qty_print"/, "the product itself can't be ordered without a size");
  // The brand: its colors; what isn't a color, a font or an address is left out
  assert.match(home, /--ink:#123456;--paper:#ffffff;--primary:#abcdef/);
  assert.doesNotMatch(home, /red;\}|x\}<|javascript:1/);
  assert.match(home, /<meta name="description" content="Pots &#38; prints">[\s\S]*og:image" content="https:\/\/[^"]+\/images\/mug\.jpg"/);
  const own = await (await t.req("/p/print")).text();
  assert.match(own, /images\/a\.jpg[\s\S]*images\/b\.jpg/);
  assert.match(own, /On &#60;paper&#62;<\/p><p>Line one<br>Line two/);
  assert.match(own, /name="qty_print-a4"[\s\S]*Standard: €6\.95[\s\S]*Order and pay[\s\S]*klei\.example\/terms/);
  assert.match(await (await t.req("/p/mug")).text(), /name="qty_mug" min="0" max="3" value="1"/);
  for (const path of ["/p/nope", "/p/", "/p/%3Cscript%3E", "/p/print-a4"]) assert.equal((await t.req(path)).status, 404, path);
  stripeCalls.length = 0;
  assert.equal((await order(t, { "qty_print-a4": "1", "qty_print-a3": "2", qty_print: "5" })).status, 303);
  const b = stripeCalls[0].body;
  assert.deepEqual([0, 1, 2].map((n) => ["[quantity]", "[price_data][unit_amount]", "[price_data][product_data][name]"].map((k) => b.get(`line_items[${n}]${k}`))), [["1", "1500", "Print, A4"], ["2", "2600", "Print, A3"], [null, null, null]]);
  const sold = await order(t, { "qty_print-a4": "1" });
  assert.equal(sold.status, 409, "the last A4 is held; A3 still sells");
  assert.match(await sold.text(), /Only 0 of Print, A4 left/);
  await t.webhook("checkout.session.completed", pay(lastId()));
  assert.deepEqual(await t.rows("SELECT product, qty, until FROM reserved ORDER BY product"), [{ product: "print-a3", qty: 2, until: null }, { product: "print-a4", qty: 1, until: null }]);
  const cookie = await login(t, "sam@klei.example");
  assert.match(await (await t.req("/admin", { cookie })).text(), /Print, A4: 0 left &middot; Print, A3: made to order/);
});

await test("shop: a mistake in config.js stops the app with what is wrong, before it sells anything; yen have no cents; odd ids and photo paths work", async () => {
  const print = '{ id: "print", name: "Print", amount: 1500, stock: null }';
  const shop = (product: string, currency = "eur") => setup("shop", { ...FILES, "config.js": CONFIG.replace(print, product).replace('currency: "eur"', `currency: "${currency}"`) });
  for (const bad of [
    '{ id: "print", name: "Print", amount: 1500 }',
    '{ id: "print", name: "Print", amount: 15.5, stock: 1 }',
    '{ id: "print", name: "Print", options: [{ id: "a4", name: "A4", amount: 1500 }] }',
    '{ id: "print", name: "Print", options: [{ id: "a4", name: "A4", stock: 3 }] }',
    '{ id: "print", name: "Print", stock: 3, options: [{ id: "a4", name: "A4", amount: 1500, stock: 3 }] }',
    '{ id: "print", name: "Print", options: [{ id: "mug", name: "A4", amount: 1500, stock: 3 }] }'
  ]) {
    const t = await shop(bad);
    const said = await t.req("/").then(async (r) => `${r.status} ${await r.text()} ${(await t.logs()).join(" ")}`, (e) => String(e));
    assert.match(said, /config\.js, "/, `${bad}: ${said.slice(0, 300)}`);
  }
  const t = await shop('{ id: "art print é", name: "Print", amount: 1500, stock: null, image: "images/a.jpg" }', "jpy");
  const home = await (await t.req("/")).text();
  const link = home.match(/href="(\/p\/art[^"]+)"/)![1];
  const page = await t.req(link);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("¥1,500") && html.includes('src="/images/a.jpg"'));
});

await test("shop: wrong orders come back: nothing chosen, a bad quantity, more than left; the last piece goes once; other sites refused", async () => {
  const t = await shop();
  for (const [fields, status, re] of [
    [{}, 400, /at least one product/],
    [{ qty_mug: "0" }, 400, /at least one product/],
    [{ qty_mug: "-1" }, 400, /between 0 and 10/],
    [{ qty_print: "11" }, 400, /between 0 and 10/],
    [{ qty_mug: "1.5" }, 400, /between 0 and 10/],
    [{ qty_mug: "4" }, 409, /Only 3 of Stoneware mug left/]
  ] as [Record<string, string>, number, RegExp][]) {
    const r = await order(t, fields);
    assert.equal(r.status, status, JSON.stringify(fields));
    assert.match(await r.text(), re);
  }
  assert.equal((await order(t, { qty_vase: "1" })).status, 303);
  const second = await order(t, { qty_vase: "1" });
  assert.equal(second.status, 409);
  assert.match(await second.text(), /Only 0 of Vase &#60;b&#62; left/);
  assert.doesNotMatch(await (await t.req("/")).text(), /name="qty_vase"/, "sold out: no field");
  assert.equal((await order(t, { qty_print: "1" }, { origin: "https://evil.example" })).status, 403);
  // 20 checkouts a visitor a day (each given up: back from Stripe)
  for (let i = 0; i < 20; i++) {
    assert.equal((await order(t, { qty_print: "1" }, { ip: "198.51.100.7" })).status, 303, `checkout ${i + 1}`);
    await t.req("/?cancel=" + stripeCalls.at(-1)!.body.get("metadata[shop_cart]"));
  }
  assert.equal((await order(t, { qty_print: "1" }, { ip: "198.51.100.7" })).status, 429);
  assert.doesNotMatch(JSON.stringify(await t.rows("SELECT * FROM shop_limit")), /198\.51/);
});

await test("shop: Stripe down gives the hold back and says so", async () => {
  const t = await shop();
  fakeStripe(() => ({ error: { message: "down" }, status: 500 }));
  try {
    const r = await order(t, { qty_vase: "1" });
    assert.equal(r.status, 502);
  } finally {
    fakeStripe(stripeFn);
  }
  assert.deepEqual(await t.rows("SELECT * FROM reserved"), []);
  assert.ok((await t.logs()).some((l) => /checkout failed/.test(l)));
});

await test("shop: a paid checkout becomes an order once, with the buyer's and the founder's email once; the thanks page; a bad signature refused", async () => {
  const t = await shop();
  await order(t, { qty_mug: "2" });
  const id = lastId();
  emails.length = 0;
  const s = pay(id, { shipping: 0 });
  assert.deepEqual(await t.webhook("checkout.session.completed", s), { status: 200 });
  const rows = await t.rows("SELECT no, email, name, address, items, subtotal, shipping, shipping_name, total, status, oversold FROM orders");
  assert.equal(rows.length, 1);
  const o = rows[0];
  assert.deepEqual({ ...o, address: JSON.parse(o.address), items: JSON.parse(o.items) }, {
    no: 1, email: "ada@example.com", name: "Ada Lovelace", address: { line1: "Main St 1", line2: null, postal_code: "1011 AB", city: "Amsterdam", state: null, country: "NL" },
    items: [{ id: "mug", name: "Stoneware mug", amount: 2400, qty: 2 }], subtotal: 4800, shipping: 0, shipping_name: "Pick up", total: 4800, status: "paid", oversold: 0
  });
  assert.deepEqual(await t.rows("SELECT product, qty, until FROM reserved"), [{ product: "mug", qty: 2, until: null }], "sold: counted for good");
  assert.equal(emails.length, 2);
  const buyer = emails.find((e) => e.to === "ada@example.com");
  assert.equal(buyer.subject, "Your order 1 at Klei & <Co>");
  assert.match(buyer.text, /2 x Stoneware mug \(€24\.00\)[\s\S]*Shipping \(Pick up\) €0\.00\nTotal €48\.00[\s\S]*Ada Lovelace\nMain St 1\n1011 AB Amsterdam\nNL[\s\S]*Right of withdrawal: you can withdraw within 14 days of receiving the goods\. Klei, Main St 2, Utrecht/);
  const founder = emails.find((e) => e.to === "sam@klei.example");
  assert.equal(founder.subject, "New order 1: €48.00");
  assert.equal(founder.reply_to, "ada@example.com");
  assert.match(founder.text, /\+31 6 1234 5678/);
  // Stripe sends it again: nothing new
  await t.webhook("checkout.session.completed", s);
  assert.equal(emails.length, 2);
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM orders"))[0].n, 1);
  const thanks = await (await t.req(`/thanks?session_id=${id}`)).text();
  assert.match(thanks, /Order 1: We ship within 2 working days\./);
  assert.match(thanks, /2 x Stoneware mug/);
  assert.equal((await t.req("/thanks?session_id=cs_test_999")).status, 400);
  // A made-up event: refused before anything is read
  const forged = await t.req("/stripe/webhook", { method: "POST", headers: { "stripe-signature": "t=1,v1=" + "0".repeat(64) }, body: JSON.stringify({ type: "checkout.session.completed", data: { object: s } }) });
  assert.equal(forged.status, 400);
});

await test("shop: the thanks page settles a paid checkout before the webhook; an unpaid one waits", async () => {
  const t = await shop();
  await order(t, { qty_print: "1" });
  const id = lastId();
  const wait = await t.req(`/thanks?session_id=${id}`);
  assert.match(await wait.text(), /being confirmed/);
  pay(id, { shipping: 695 });
  const html = await (await t.req(`/thanks?session_id=${id}`)).text();
  assert.match(html, /Order 1:/);
  assert.match(html, /Total €21\.95, with Pick up/);
  assert.deepEqual(await t.rows("SELECT status, total FROM orders"), [{ status: "paid", total: 2195 }]);
});

await test("shop: an expired checkout gives the stock back; a bank payment holds it, then is paid (emails) or fails (cancelled, stock back)", async () => {
  const t = await shop();
  await order(t, { qty_vase: "1" });
  const expired = sessions.get(lastId());
  expired.status = "expired";
  await t.webhook("checkout.session.expired", expired);
  assert.deepEqual(await t.rows("SELECT * FROM reserved"), []);
  assert.equal((await order(t, { qty_vase: "1" })).status, 303, "the vase is back");
  const bank = pay(lastId(), { payment_status: "unpaid" });
  emails.length = 0;
  await t.webhook("checkout.session.completed", bank);
  assert.deepEqual(await t.rows("SELECT status FROM orders"), [{ status: "awaiting" }]);
  assert.equal(emails.length, 0, "no emails before the money is there");
  assert.equal((await order(t, { qty_vase: "1" })).status, 409, "held for the bank payment");
  bank.payment_status = "paid";
  await t.webhook("checkout.session.async_payment_succeeded", bank);
  assert.deepEqual(await t.rows("SELECT status FROM orders"), [{ status: "paid" }]);
  assert.equal(emails.length, 2);
  // Another bank payment that fails
  await order(t, { qty_mug: "1" });
  const failing = pay(lastId(), { payment_status: "unpaid" });
  await t.webhook("checkout.session.completed", failing);
  await t.webhook("checkout.session.async_payment_failed", failing);
  assert.deepEqual(await t.rows("SELECT no, status FROM orders ORDER BY no"), [{ no: 1, status: "paid" }, { no: 2, status: "cancelled" }]);
  assert.deepEqual(await t.rows("SELECT product FROM reserved"), [{ product: "vase" }]);
});

await test("shop: paid after its hold ran out while the last piece went to someone else: the order stands, marked oversold, and the founder is told", async () => {
  const t = await shop();
  await order(t, { qty_vase: "1" });
  const late = lastId();
  // The hold runs out (Stripe's expired event never came)
  t.c.write("apps/shop/scripts/age.sql", "UPDATE reserved SET until = 1");
  assert.equal(((await t.c.apps.runScript({ app: "shop", script: "scripts/age.sql", env: "preview" }, "test", "acme")) as any).error, undefined);
  await order(t, { qty_vase: "1" });
  await t.webhook("checkout.session.completed", pay(lastId()));
  emails.length = 0;
  await t.webhook("checkout.session.completed", pay(late));
  assert.deepEqual(await t.rows("SELECT no, status, oversold FROM orders ORDER BY no"), [{ no: 1, status: "paid", oversold: 0 }, { no: 2, status: "paid", oversold: 1 }]);
  assert.match(emails.find((e) => e.to === "sam@klei.example").text, /OVERSOLD/);
});

await test("shop: a failed email is sent again when Stripe retries (the webhook answers 500), and only that one", async () => {
  const t = await shop();
  await order(t, { qty_print: "2" });
  const s = pay(lastId());
  emails.length = 0;
  setResendDown(true);
  try {
    const r = await t.req("/stripe/webhook", { method: "POST", body: "{}" });
    assert.equal(r.status, 400);
    assert.equal((await t.webhook("checkout.session.completed", s)).status, 500);
  } finally {
    setResendDown(false);
  }
  assert.deepEqual(await t.rows("SELECT status, buyer_emailed_at, notified_at FROM orders"), [{ status: "paid", buyer_emailed_at: null, notified_at: null }]);
  await t.webhook("checkout.session.completed", s);
  assert.equal(emails.length, 2);
  await t.webhook("checkout.session.completed", s);
  assert.equal(emails.length, 2);
});

await test("shop: /admin is for the admins only; mark shipped with a tracking link emails the buyer; cancel gives the stock back", async () => {
  const t = await shop();
  assert.equal((await t.req("/admin")).status, 303);
  emails.length = 0;
  await t.req("/auth/email", form({ email: "ada@example.com" }));
  assert.equal(emails.length, 0, "a buyer gets no sign-in link");
  await order(t, { qty_mug: "1" });
  await t.webhook("checkout.session.completed", pay(lastId()));
  await order(t, { qty_vase: "1" });
  await t.webhook("checkout.session.completed", pay(lastId()));
  const cookie = await login(t, "sam@klei.example");
  const list = await (await t.req("/admin", { cookie })).text();
  assert.match(list, /Stoneware mug: 2 left &middot; Vase &#60;b&#62;: 0 left &middot; Print: made to order/);
  assert.match(list, /Main St 1, 1011 AB, Amsterdam, NL/);
  assert.equal((await t.req("/admin/ship", { ...form({ no: "1", tracking: "javascript:alert(1)" }), cookie })).status, 400);
  assert.equal((await t.req("/admin/ship", { ...form({ no: "1", tracking: "https://track.example/1" }), cookie, origin: "https://evil.example" })).status, 403);
  emails.length = 0;
  const shipped = await t.req("/admin/ship", { ...form({ no: "1", tracking: "https://track.example/1" }), cookie });
  assert.equal(shipped.status, 303);
  assert.deepEqual(await t.rows("SELECT status, tracking FROM orders WHERE no = 1"), [{ status: "shipped", tracking: "https://track.example/1" }]);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, "ada@example.com");
  assert.equal(emails[0].subject, "Your order 1 is on its way");
  assert.match(emails[0].text, /Track it: https:\/\/track\.example\/1/);
  await t.req("/admin/cancel", { ...form({ no: "2" }), cookie });
  assert.deepEqual(await t.rows("SELECT status FROM orders WHERE no = 2"), [{ status: "cancelled" }]);
  assert.equal((await order(t, { qty_vase: "1" })).status, 303, "the vase is back");
  assert.equal((await t.req("/admin/ship", { ...form({ no: "99" }), cookie })).status, 404);
});

await test("shop: back from Stripe frees the hold at once (the checkout expired at Stripe); each visitor holds at most 2 checkouts", async () => {
  const t = await shop();
  assert.equal((await order(t, { qty_vase: "1" }, { ip: "198.51.100.9" })).status, 303);
  const cart = stripeCalls.at(-1)!.body.get("metadata[shop_cart]")!;
  assert.equal((await order(t, { qty_vase: "1" })).status, 409);
  await t.req("/?cancel=" + "f".repeat(24)); // not a cart: nothing happens
  await t.req("/?cancel=nope");
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM reserved"))[0].n, 1);
  stripeCalls.length = 0;
  assert.equal((await t.req("/?cancel=" + cart)).status, 200);
  assert.equal(stripeCalls[0].path, `/v1/checkout/sessions/${lastId()}/expire`);
  assert.equal(sessions.get(lastId()).status, "expired");
  assert.equal((await order(t, { qty_vase: "1" })).status, 303, "the vase is free again");
  const paidCart = stripeCalls.at(-1)!.body.get("metadata[shop_cart]")!;
  // A paid checkout's link can't free anything
  await t.webhook("checkout.session.completed", pay(lastId()));
  stripeCalls.length = 0;
  await t.req("/?cancel=" + paidCart);
  assert.equal(stripeCalls.length, 0, "sold: nothing to expire");
  assert.equal((await order(t, { qty_vase: "1" })).status, 409);
  // Two open checkouts from one visitor, not three
  assert.equal((await order(t, { qty_print: "1" }, { ip: "198.51.100.10" })).status, 303);
  assert.equal((await order(t, { qty_print: "1" }, { ip: "198.51.100.10" })).status, 303);
  const third = await order(t, { qty_print: "1" }, { ip: "198.51.100.10" });
  assert.equal(third.status, 429);
  assert.match(await third.text(), /You have checkouts open/);
});

await test("shop: a cancelled order stays cancelled when Stripe's events come late; a failed bank payment before its completed event makes no order", async () => {
  const t = await shop();
  await order(t, { qty_vase: "1" });
  const bank = pay(lastId(), { payment_status: "unpaid" });
  await t.webhook("checkout.session.completed", bank);
  const cookie = await login(t, "sam@klei.example");
  await t.req("/admin/cancel", { ...form({ no: "1" }), cookie });
  emails.length = 0;
  bank.payment_status = "paid";
  await t.webhook("checkout.session.async_payment_succeeded", bank);
  await t.webhook("checkout.session.completed", bank);
  assert.deepEqual(await t.rows("SELECT status FROM orders"), [{ status: "cancelled" }]);
  assert.equal(emails.length, 0);
  assert.deepEqual(await t.rows("SELECT * FROM reserved"), [], "its stock stays free");
  assert.match(await (await t.req(`/thanks?session_id=${lastId()}`)).text(), /This order was cancelled/);
  // Out of order: the failure first, then completed (unpaid)
  await order(t, { qty_mug: "1" });
  const failing = pay(lastId(), { payment_status: "unpaid" });
  await t.webhook("checkout.session.async_payment_failed", failing);
  await t.webhook("checkout.session.completed", failing);
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM orders"))[0].n, 1, "no second order");
  assert.deepEqual(await t.rows("SELECT * FROM reserved"), []);
  // Shipped orders can't be cancelled
  await order(t, { qty_print: "1" });
  await t.webhook("checkout.session.completed", pay(lastId()));
  await t.req("/admin/ship", { ...form({ no: "2" }), cookie });
  await t.req("/admin/cancel", { ...form({ no: "2" }), cookie });
  assert.deepEqual(await t.rows("SELECT status FROM orders WHERE no = 2"), [{ status: "shipped" }]);
});

await test("shop: the reading queries of the skill run", async () => {
  const t = await shop();
  for (const [, q] of skillFile("launch", "shop.md").matchAll(/^(SELECT [^\n]+)$/gm)) await t.rows(q);
});

done();
