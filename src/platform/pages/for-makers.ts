// /for/makers: for people who already make and sell something (Etsy,
// Instagram, markets): their own shop next to Etsy, never instead of it.
// It says first when Etsy alone is the better choice. Plan and numbers:
// the Firmkit company's plans/channel-makers.md.
//
// The calculator is plain arithmetic in the page (MAKER_SALE_JS): nothing leaves the browser, no sign-up.
//
// Etsy's side, read 20 Dec 2026, from Etsy's own pages only (ETSY_SOURCES).
// Read them again before changing a number: the listing, transaction and
// Offsite Ads fees and no VAT counted (legal/fees), the payment fee per
// country, the UK's regulatory fee, Share & Save's 4%, and the rule against
// sending Etsy buyers elsewhere. Our side: the shop recipe
// (skills/launch/shop.md) and the price markers (price-pages.ts); our fee in
// the calculator is the flat 10% (at least 0.30).
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai). In the
// footer like every For page, and linked from /payments; not on the home page.
import { appLd, copyBox, faqBlock, faqLd, page, type FooterLinks } from "./site-kit";

const PATH = "/for/makers";
/** The day Etsy's pages were read, as the page says it */
export const ETSY_CHECKED = "20 December 2026";
export const ETSY_SOURCES = {
  fees: "https://www.etsy.com/legal/fees/",
  payment: "https://help.etsy.com/hc/en-us/articles/115015628847",
  regulatory: "https://help.etsy.com/hc/en-us/articles/1500011073202",
  share: "https://help.etsy.com/hc/en-us/articles/16981332744087",
  offPlatform: "https://www.etsy.com/legal/policy/off-platform-transactions-policy/1254654515806"
} as const;

/** Where the maker's bank is: [name, currency sign, Etsy's payment fee (share), its fixed part, regulatory fee (share)] */
export const COUNTRIES: Record<string, [string, string, number, number, number]> = {
  US: ["United States", "$", 0.03, 0.25, 0],
  GB: ["United Kingdom", "£", 0.04, 0.2, 0.0048],
  NL: ["Netherlands", "€", 0.04, 0.3, 0],
  DE: ["Germany", "€", 0.04, 0.3, 0]
};

/** One sale, four ways: what goes to fees and what is left. Text, not a
 *  function: the page runs it as it is here (the bundler would put helpers
 *  in a function that the page doesn't have); check-dashboard.mjs runs it too. */
export const MAKER_SALE_JS = `function makerSale(i) {
  var total = i.price + i.charged;
  var etsy = total > 0 ? 0.2 + total * (0.065 + i.payment + i.regulatory) + i.fixed : 0;
  var fees = { etsy: etsy, ad: etsy + Math.min(total * 0.15, 100), link: etsy - total * 0.04, own: total > 0 ? Math.min(total, Math.max(total * 0.1, 0.3)) : 0 };
  var out = {};
  Object.keys(fees).forEach(function (k) {
    var left = total - fees[k] - i.post - i.material;
    out[k] = { fee: fees[k], left: left, hour: i.hours > 0 ? left / i.hours : null };
  });
  return out;
}`;

const WAYS: [string, string, string][] = [
  ["etsy", "Etsy", "a buyer who found you there"],
  ["ad", "Etsy, through an ad", "Offsite Ads: 15% on top"],
  ["link", "Etsy, through your own link", "Share &amp; Save: 4% back"],
  ["own", "Your own shop", "OpenPolsia: 10%, at least 0.30"]
];
const FIELDS: [string, string, number, number][] = [
  ["price", "Your price", 24, 0.5],
  ["charged", "Shipping the buyer pays", 6.95, 0.05],
  ["post", "What shipping and packing cost you", 7.5, 0.05],
  ["material", "Material", 4, 0.5],
  ["hours", "Hours of work", 0.75, 0.25]
];

const CALC = `
  <form class="mk-calc" id="calc" onsubmit="return false">
    <div class="mk-in">
      <label>Your bank is in<select name="country">${Object.entries(COUNTRIES).map(([k, c]) => `<option value="${k}"${k === "US" ? " selected" : ""}>${c[0]}</option>`).join("")}</select></label>
      ${FIELDS.map(([n, label, v, step]) => `<label>${label}<input type="number" inputmode="decimal" name="${n}" min="0" step="${step === 0.25 ? "any" : "0.01"}" value="${v}"></label>`).join("\n      ")}
    </div>
    <div class="mk-out" aria-live="polite"><table>
      <tr><th>One sale</th><th>Fees</th><th>Left for you</th><th>Per hour</th></tr>
      ${WAYS.map(([k, name, sub]) => `<tr data-way="${k}"><td><b>${name}</b><small>${sub}</small></td><td data-f="fee"></td><td data-f="left"></td><td data-f="hour"></td></tr>`).join("\n      ")}
    </table><p id="calc-says"></p></div>
  </form>
  <noscript><p class="note">The calculator needs JavaScript.</p></noscript>`;

const CALC_SCRIPT = `<script>(function () {
  var sale = ${MAKER_SALE_JS};
  var C = ${JSON.stringify(COUNTRIES)}, form = document.getElementById("calc"), says = document.getElementById("calc-says");
  function num(n) { var v = parseFloat(form.elements[n].value); return v > 0 ? v : 0; }
  function run() {
    var c = C[form.elements.country.value];
    var money = function (v) { return (v < 0 ? "-" : "") + c[1] + Math.abs(v).toFixed(2); };
    var r = sale({ price: num("price"), charged: num("charged"), post: num("post"), material: num("material"), hours: num("hours"), payment: c[2], fixed: c[3], regulatory: c[4] });
    Object.keys(r).forEach(function (k) {
      var tr = form.querySelector('[data-way="' + k + '"]');
      tr.querySelector('[data-f="fee"]').textContent = money(r[k].fee);
      tr.querySelector('[data-f="left"]').textContent = money(r[k].left);
      tr.querySelector('[data-f="hour"]').textContent = r[k].hour === null ? "" : money(r[k].hour);
    });
    var than = function (d) { return Math.abs(d) < 0.005 ? "as much as" : money(Math.abs(d)) + (d > 0 ? " more than" : " less than"); };
    says.textContent = "On this sale your own shop leaves you " + than(r.own.left - r.etsy.left) + " a normal Etsy sale, and " + than(r.own.left - r.link.left) + " Etsy through your own link.";
  }
  form.addEventListener("input", run);
  run();
})();</script>`;

const ASK = `I make [what you make] and sell it on Etsy, on Instagram and at markets. Build me my own shop with these products:
- [name, price, how many I have, sizes or colours]
I'll give you the photos. I ship to [countries] for [price].
Show it to me first. Nothing goes live before I say yes.`;

const STEPS: [string, string][] = [
  ['<a href="/claude">Add OpenPolsia to Claude</a>', 'About a minute, no code. Claude\'s Free plan allows one connector of your own. <a href="/agents">Other AIs</a> work too.'],
  ["Tell it what you make", "Paste the text below and add your photos. Five products is enough to start. Your AI asks you to save a card before the shop can take orders."],
  ["Look at your shop", "You get a private link. Check it on your phone, and order something with a test card: no real money."],
  ["Open it", "Give Stripe your details (about 5 minutes), and check your terms and return rules. It goes live when you say yes."]
];

const FAQ: [string, string][] = [
  ["How do I get visitors to my own shop?", "You bring them. A new shop has no visitors of its own. What you can do: a QR code on your market table, the link in your Instagram profile, a card for people who buy from you in person. If you don't have those people yet, stay with Etsy for now."],
  ["May I send my Etsy buyers to my own shop?", `No. Etsy doesn't allow asking a buyer to buy somewhere else, also not with a discount or a QR code (<a href="${ETSY_SOURCES.offPlatform}" target="_blank" rel="noopener">Etsy's rule</a>). Use your own shop for people you meet outside Etsy.`],
  ["Is my stock shared with Etsy?", "No. Your own shop counts its own stock. Keep a one-of-a-kind piece in one place, or take it off the other when it sells."],
  ["Can I sell downloads, such as a planner or a pattern?", "Yes. The buyer pays and gets a download link right away. It works next to your shop as a page of its own."],
  ["What does it cost?", "{{COST_LINE}} A shop that takes payments needs a saved card too. On sales: {{FEE_SALES}}. Your AI's own plan is separate. See <a href=\"/pricing\">all prices</a>."],
  ["Who owns it?", "You do. The shop, your domain and the Stripe account are yours, and Stripe pays out to your bank."]
];

const CSS = `
.mk-top{padding:72px 0 0}
.mk-top h1{font-size:clamp(32px,4.4vw,52px);line-height:1.08;max-width:20ch}
.mk-top .ctas{margin-top:24px}
.mk ul{padding-left:20px;display:grid;gap:10px;font-size:16px}
.mk h3{font-size:22px;margin-bottom:12px}
.mk .card p{font-size:16px}
.mk .g2{align-items:start}
.mk-shot{margin-top:28px;border:1px solid var(--rule);border-radius:16px;overflow:hidden;max-width:760px}
.mk-shot img{display:block;width:100%;height:auto}
.mk-shot figcaption{padding:12px 16px;font-size:14px;color:var(--muted);border-top:1px solid var(--rule);background:var(--card)}
.mk-calc{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.7fr);gap:28px;margin-top:28px}
.mk-in{display:grid;gap:14px;align-content:start}
.mk-in label{display:grid;gap:5px;font-size:14.5px;font-weight:600}
.mk-in input,.mk-in select{font:16px var(--sans);color:var(--ink);background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:10px 12px;width:100%}
.mk-out table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.mk-out th{text-align:right;font-size:13px;color:var(--muted);font-weight:600;padding:8px 6px}
.mk-out th:first-child{text-align:left}
.mk-out td{padding:12px 6px;border-top:1px solid var(--rule);text-align:right;white-space:nowrap}
.mk-out td:first-child{text-align:left;white-space:normal}
.mk-out td small{display:block;color:var(--muted);font-size:13px}
.mk-out tr[data-way=own] td{background:var(--leaf)}
.mk-out p{margin-top:14px;font-weight:600}
.mk-steps{margin:18px 0 22px;padding-left:22px;display:grid;gap:14px;max-width:760px}
.mk-steps a{color:var(--forest)}
.mk-steps p{margin-top:4px}
@media (max-width:820px){.mk-calc{grid-template-columns:minmax(0,1fr)}}
@media (max-width:480px){.mk-out th,.mk-out td{padding-left:3px;padding-right:3px;font-size:14px}}
`;

export function makersPage(footer: FooterLinks): string {
  const description = "For people who already sell what they make: your own shop next to Etsy, for markets, Instagram and customers who come back. And when Etsy alone is better.";
  const src = (url: string, text: string) => `<a href="${url}" target="_blank" rel="noopener">${text}</a>`;
  const body = `
  <section class="mk-top"><div class="wrap">
    <h1>Your own shop, next to Etsy</h1>
    <p class="sec-sub">For the people you meet yourself: at a market, on Instagram, or a customer who comes back. You tell your AI what you make, and it builds the shop with you.</p>
    <div class="ctas"><a class="btn btn-ink" href="/start">Get started</a><a class="btn btn-line" href="#price">What is left per sale?</a></div>
  </div></section>
  <section class="sec mk"><div class="wrap">
    <h2>First: do you need one?</h2>
    <div class="grid g2">
      <div class="card"><h3>Stay with Etsy alone</h3><ul>
        <li>Your buyers find you by searching on Etsy. Your own shop starts with no visitors.</li>
        <li>You only want lower fees. The difference is small, and for buyers you bring yourself, Etsy can be cheaper than we are.</li>
        <li>You are still finding out what sells.</li>
      </ul></div>
      <div class="card"><h3>Add your own shop</h3><ul>
        <li>You sell at markets, and people ask where they can order later.</li>
        <li>People follow you on Instagram, and you have one link to give them.</li>
        <li>You want your own name and address, without other sellers' work next to yours.</li>
      </ul></div>
    </div>
    <p class="note">Keep the two apart: Etsy doesn't allow you to send its buyers to your own shop. ${src(ETSY_SOURCES.offPlatform, "Etsy's rule")}</p>
  </div></section>
  <section class="sec mk"><div class="wrap">
    <h2>What you get</h2>
    <div class="grid g2">
      <div class="card"><h3>Your shop</h3><ul>
        <li>Your photos, large, with a page for each product.</li>
        <li>Sizes and colours, each with its own price and stock. A piece is held while somebody pays for it.</li>
        <li>Customers pay online, and the money goes to your bank through Stripe.</li>
        <li>You get an email for each order. Mark it as shipped, and your customer gets the tracking link.</li>
        <li>Your own web address, if you have one or want to buy one.</li>
      </ul></div>
      <div class="card"><h3>What it doesn't do</h3><ul>
        <li>Bring you buyers.</li>
        <li>Copy your Etsy shop or share its stock.</li>
        <li>A different shipping price per country or weight.</li>
        <li>Work out VAT or sales tax for you.</li>
      </ul></div>
    </div>
    <figure class="mk-shot"><img src="/landing/example-shop.webp" width="1280" height="1130" loading="lazy" alt="A shop page with five products: a mug, a bowl that is sold out, a planner in two sizes, a tote bag and an art print"><figcaption>An example, made up to test the shop. The studio doesn't exist, and the products are drawings. Yours shows your own photos.</figcaption></figure>
  </div></section>
  <section class="sec mk" id="price"><div class="wrap">
    <h2>What is left per sale?</h2>
    <p class="sec-sub">Example numbers: change them to yours. Nothing you type leaves this page.</p>
    ${CALC}
    <p class="note">Etsy's fees, read on ${ETSY_CHECKED}: 0.20 US dollars per listing (counted here as 0.20 in your currency), 6.5% of the price and shipping, and a payment fee per country; in the UK also 0.48%. From ${src(ETSY_SOURCES.fees, "its fees policy")}, ${src(ETSY_SOURCES.payment, "payment fees")}, ${src(ETSY_SOURCES.regulatory, "regulatory fee")} and ${src(ETSY_SOURCES.share, "Share &amp; Save")}. Until 4 January Share &amp; Save gives back 6.5% instead of 4%. Large shops pay 12% for Offsite Ads. Not counted: VAT, sales tax, changing money, Etsy Ads, and on our side the small cost of hosting and emails above {{FREE_ALLOWANCE_USD}} a month.</p>
  </div></section>
  <section class="sec mk"><div class="wrap">
    <h2>How to start</h2>
    <ol class="mk-steps">${STEPS.map(([h, p]) => `<li><b>${h}</b><p>${p}</p></li>`).join("")}</ol>
    ${copyBox("Paste this in your AI", ASK)}
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}</div></section>
  <section class="band"><div class="wrap"><div><h2>Start with five products</h2><p>See your shop first. Nothing goes live before you say yes.</p></div><div class="ctas"><a class="btn btn-ink" href="/start">Get started</a></div></div></section>
  <div class="wrap"><p class="legal">Etsy is a trademark of Etsy, Inc. OpenPolsia is not affiliated with or endorsed by Etsy.</p></div>
  ${CALC_SCRIPT}`;
  return page({ path: PATH, title: "Your own shop next to Etsy, for people who make things | OpenPolsia", description, body, footer, css: CSS, ld: [appLd(PATH, description), faqLd(FAQ)] });
}
