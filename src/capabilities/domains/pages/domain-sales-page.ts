// The page of domains bought here: /dashboard/:slug/domains (owner only,
// domain-sales-routes.ts). The purchase form (?buy=<name>), the renewal by
// hand (?renew=<name>), and per domain: dates, renewal, transfer out, DNS.
// No script: plain forms (POST under /api/, the worker's cross-site guard),
// Stripe's Checkout page after the purchase form.
import { escapeHtml } from "../../../platform/types";
import { companyPath } from "../../../platform/company-path";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import { DOMAIN_SALES, DRA_URL, REGISTRANT_RIGHTS_URL, STATE_HINT, marginText, maxYears, priceFor, usd, type Quote, type ShownRecord, type regView } from "../domain-sales";
import { OP_AGREEMENT, endingOf, registrarCompany } from "../openprovider";
import type { TransferInRow, TransferInView } from "../domain-openprovider";
import { registrarOf } from "../openprovider";
import { registrarMayEmail } from "../registrant-email";
import { LEGAL_FORMS, type CompanyIdentity } from "../../../platform/company-identity";
import { accountNav } from "../../../platform/pages/account-nav";
import { DASHBOARD_CSS } from "../../../platform/pages/account-pages";
import { FORM_CSS, FORM_DASHBOARD } from "../../../mcp/pages/form-page";
import { siteFooter } from "../../../platform/pages/site-chrome";
import { PICTURE_IMG_SRC } from "../../../platform/picture";

export const SALES_PAGE_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; ${PICTURE_IMG_SRC}; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'; base-uri 'none'`,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow"
};

export interface BuyView {
  domain: string;
  years: number;
  quote: Quote;
  /** Why this company can't buy (the plan), or null */
  refusal: string | null;
  sandbox: boolean;
  /** Stripe Tax on (STRIPE_TAX=1): prices are excl. VAT */
  tax?: boolean;
  /** The form as typed (an error shows it again), or prefilled from the saved details */
  form: Record<string, string>;
  /** The company's saved details, complete: the summary and one button */
  saved?: CompanyIdentity | null;
  /** Their email address isn't confirmed yet (registrant-email.ts): Buy emails a link first */
  unconfirmed?: boolean;
  /** The founder chose to change the details or the term: the full form */
  edit?: boolean;
  /** The card that pays for this company (savedCard): one-click payment */
  card?: { label: string; own: boolean } | null;
  /** The purchase id of this form (a repeated submit is the same purchase) */
  purchaseId?: string;
  /** The ending wants an organization in the holder's details (holderNeeds) */
  needsOrganization?: boolean;
  /** The fewest years it is sold for (default 1) */
  minYears?: number;
}

export interface RegItem {
  view: ReturnType<typeof regView>;
  dns: { records: ShownRecord[] } | { error: string } | null;
  /** This year's renewal failed and can still be paid (failedRenewalOpen): Retry */
  retry?: boolean;
  /** Not registered, and its ending isn't sold (now): no "Try again" */
  closed?: boolean;
}

export interface SalesPageInput {
  company: { id: string; name: string; slug: string };
  brand?: Brand;
  notice?: { ok: boolean; text: string; again?: string } | null;
  buy?: BuyView | null;
  renew?: { domain: string; cents: number; expiresAt: string | null; tax?: boolean } | null;
  /** Moving a domain in from another registrar; null: not offered */
  /** endings: the open ones (".nl"); "": none, so only the moves */
  moveIn?: { endings: string; view: TransferInView | null; open: Pick<TransferInRow, "domain" | "state" | "error">[] } | null;
  regs: RegItem[];
  /** The company's details box: its values (saved or empty), whether saved */
  identity?: { values: Partial<CompanyIdentity>; saved: boolean; /** The owner's details, saved for the company of this name */ sameAs?: string; open?: boolean } | null;
  /** The signed-in founder's, in the menu (account-nav.ts) */
  email?: string;
  /** ... and their name, the menu's item */
  name?: string | null;
  /** the founder's Google picture, for the menu */
  image?: string | null;
  /** What waits on /approvals (the menu) */
  approvals: number;
}

const e = (v: unknown) => escapeHtml(String(v ?? ""));

// The dashboard's look (account-pages.ts DASHBOARD_CSS, as the domain page
// domain-page.ts): a card per domain with its status chip, one line of
// dates and renewal, its actions as one row of small text buttons. DNS
// records as compact rows (type badge, name, value; on a phone the value
// on its own line), those the platform keeps folded away. No script (the
// page's CSP): a value shows whole when tapped (focus) and copies whole.
const PAGE_CSS = `
.box{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:14px 20px 16px;margin-top:16px;min-width:0}
.box h2{font:600 17px var(--sans);text-transform:none;letter-spacing:0;color:var(--ink);margin:0 0 4px;overflow-wrap:anywhere}
.box.ok{background:var(--leaf);border-color:var(--leaf-line)}
.box.bad{background:rgba(180,35,24,.07);border-color:rgba(180,35,24,.35)}
.box > p + p{margin-top:6px}
.hint a{color:var(--muted)}
.box a{color:var(--forest)}
main summary{cursor:pointer}
main button.small,main button.ol{margin:0;font:500 13.5px var(--sans);white-space:nowrap}
main button.small{padding:2px 0;border:0;border-radius:0;background:none;color:var(--forest);text-decoration:underline;text-underline-offset:3px}
main button.small:hover{color:var(--ink);opacity:1}
main button.ol{padding:6px 14px;background:transparent;color:var(--ink);border-color:var(--rule)}
main button.ol:hover{border-color:var(--muted)}
.rg-add label{font-size:13px;display:block}
.rg-add :is(input,select){width:100%;padding:7px 10px;border:1px solid var(--rule);border-radius:10px;font:inherit;font-size:14px;margin-top:3px;background:var(--paper);color:var(--ink)}
/* the forms (form-page.ts) */
.form{margin-top:16px}
.form section:last-child{margin-bottom:0}
.form section>:last-child{margin-bottom:0}
.form section>h2+.note{margin:4px 0 0}
.form :is(dl,.grid,.acts)+.note{margin-top:12px}
.form form+form{margin-top:20px}
.form a{color:var(--forest)}
.form .grid,.form dl,.form .acts{margin-top:16px}
.form .acts{margin-bottom:0}
.form fieldset+.grid{margin-top:12px}
.form .legal{font-size:13.5px;margin:0 0 12px;padding-left:18px;color:var(--muted)}.legal li+li{margin-top:6px}
.form section>details{border:0;margin:0;padding:0}
.form section>details>summary{display:block;font-weight:400}
.form section>details>summary::after{display:inline-block;vertical-align:3px}
/* a domain bought here */
.rg-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px}
.rg-head h2{margin:0}
.pill.bad{background:var(--red)}
.rg-line{font-size:14px;color:var(--muted);margin-top:3px}
.rg-line a{color:var(--forest)}
.rg-line.err{color:var(--red)}
.rg-acts{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 18px;margin-top:8px;font-size:13.5px}
.rg-acts form{display:inline}
.rg-dns{margin-top:12px;border-top:1px solid var(--rule);padding-top:8px}
.rg-dns h3{font:600 12px var(--sans);text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.rg-dns details{margin-top:6px}
.rg-dns summary{font-size:13.5px;color:var(--muted)}
.rg-dns summary:hover{color:var(--ink)}
ul.recs{list-style:none;font-size:13px}
.rec{display:grid;grid-template-columns:62px minmax(48px,220px) minmax(0,1fr) auto;gap:2px 10px;align-items:baseline;padding:6px 0;border-top:1px solid var(--rule)}
.rec:first-child{border-top:0}
.rec .ty{justify-self:start;font:600 10.5px var(--sans);letter-spacing:.3px;padding:1px 6px;border-radius:5px;border:1px solid var(--leaf-line);background:var(--leaf);color:var(--forest);white-space:nowrap}
.rec .nm,.rec .val{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;width:0;min-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rec .val{color:var(--muted);-webkit-user-select:all;user-select:all;cursor:text}
.rec .val:focus{white-space:normal;overflow-wrap:anywhere;color:var(--ink);outline:none}
.rec .x{justify-self:end;white-space:nowrap;font-size:12.5px}
.rec .x form{display:inline}
.rec .x button.small{color:var(--muted)}
.rec .x button.small:hover{color:var(--red)}
.rg-add{display:flex;gap:6px;align-items:end;flex-wrap:wrap;margin-top:6px}
.rg-add > *{flex:1 1 90px}
@media (max-width:640px){
  .box{padding:12px 14px 14px}
  .rec{grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"ty nm x" "val val val"}
  .rec .ty{grid-area:ty}.rec .nm{grid-area:nm}.rec .val{grid-area:val}.rec .x{grid-area:x}
}
`;

/** The company's numbers, for an ending whose registry asks them
 *  (openprovider.ts holderNumbers): typed for this purchase only. */
function numberFields(domain: string, form: Record<string, string>): string {
  const n = endingOf(domain)?.numbers || [];
  if (!n.length) return "";
  const f = (k: string) => e(form[k] || "");
  return `<div class="grid">${n.includes("registration") ? `<label class="f${n.length > 1 ? " half" : ""}">Company registration number<input name="registration_number" required maxlength="60" placeholder="e.g. the KVK number" value="${f("registration_number")}"></label>` : ""}${n.includes("vat") ? `<label class="f${n.length > 1 ? " half" : ""}">VAT number, with the country's letters<input name="vat_number" required maxlength="40" placeholder="e.g. NL123456789B01" value="${f("vat_number")}"></label>` : ""}</div>
<p class="note after">For the ${e(endingOf(domain)!.ending)} registry, with this purchase only. The company's number, never a person's id or tax number.</p>`;
}

function buySection(company: { id: string; slug: string }, b: BuyView): string {
  const companyId = company.id;
  const q = b.quote;
  if (!q.ok) return `<div class="form"><div class="say bad"><h2>${e(b.domain)}</h2><p>${e(q.error)}</p></div></div>`;
  if (!q.available) return `<div class="form"><div class="say bad"><h2>${e(q.domain)}</h2><p>Not available: ${e(q.reason)}.</p></div></div>`;
  if (b.refusal) return `<div class="form"><div class="say bad"><h2>${e(q.domain)}</h2><p>${e(b.refusal)}</p></div></div>`;
  const f = (k: string) => e(b.form[k] || "");
  const cc = endingOf(q.domain);
  const vat = b.tax ? " excl. VAT" : "";
  const price = usd(priceFor(q.regCostCents, q.renewalCostCents, b.years).priceCents);
  const pageUrl = companyPath(company, `domains?buy=${encodeURIComponent(q.domain)}&amp;years=${b.years}`);
  // Whose name: the founder's, or the client's (an agency or a friend building the business for them)
  const client = b.form.registrant === "client";
  const choice = (mine: string) => `<fieldset class="f"><legend>Whose name is the domain in?</legend>
<label class="yes"><input type="radio" name="registrant" value="self"${client ? "" : " checked"}>${mine}</label>
<label class="yes"><input type="radio" name="registrant" value="client"${client ? " checked" : ""}>The client's: the business's owner, when you build it for someone. Use their details: they confirm their email address first, and the domain goes with the company when you hand it over to them (their card pays the renewals then).</label></fieldset>`;
  // Paying on Stripe's page: the card is kept for this company only when they say so
  const saveCard = b.sandbox ? "" : `<label class="yes"><input type="checkbox" name="save_card" value="1" autocomplete="off"> Paying with a new card: save it as this company's own, for its later domains and renewals (no other company uses it)</label>`;
  const terms = `<ul class="legal">
<li>Registered at ${cc ? `${registrarCompany(q.domain)}, a registrar of ${cc.registry}, the ${cc.ending} registry,` : "Cloudflare, Inc., the ICANN-accredited registrar,"} in the registrant's name: yours, or the client's you choose above. We resell it; we aren't a registrar.</li>
<li>Price: ${marginText(q.domain)}${cc ? "; a renewal follows their price in euros" : ", the same each year"}${b.tax ? ", excl. VAT: VAT is added at checkout where due; a business can enter its VAT id there (EU reverse charge)" : ""}. Paid before we register; not refundable once registered; refunded at once if registration fails.</li>
<li>Renews every year: ${DOMAIN_SALES.renewDays} days before it ends we take it from the owner's usage wallet, which their main card tops up, or charge this company's own card if one was chosen. If that fails, we turn auto-renew off and email you: the domain ends on its date, stops working, and after the registry's grace period anyone can register it.</li>
<li>Moving it to another registrar: ${cc ? "at any time" : `possible ${DOMAIN_SALES.transferLockDays} days after registration (ICANN)`}; ${cc?.code?.holder ? e(cc.code.holder) : `ask on this page, you get the code within ${DOMAIN_SALES.transferDays} days.`}</li>
<li>${cc ? `The holder's details go to Openprovider and ${cc.registry}, which decides what its public lookup shows. A new email address is confirmed before you pay: we email it a link.${cc.before ? " " + cc.before : ""}${cc.after ? " " + cc.after : ""}${cc.zoneFirst ? " Registering can take up to half an hour." : ""}${cc.live ? ` After that your website is on it: ${cc.live}.` : ""}` : "WHOIS privacy where the registry allows it. A new email address is confirmed before you pay: we email it a link. After registration, " + registrarMayEmail()} <a href="/domain-data" target="_blank" rel="noopener">How we handle these details</a>.</li>
</ul>
<label class="yes"><input type="checkbox" name="agree" value="1" required>${cc ? `I agree to the <a href="${e(cc.termsUrl)}" target="_blank" rel="noopener">terms of ${e(cc.registry)}</a> for holders of a ${cc.ending} domain and to ${opAgreement}${cc.agree ? `, and that ${e(cc.agree)}` : ""}. In a client's name: the client agreed to this too.` : `I agree to Cloudflare's <a href="${DRA_URL}" target="_blank" rel="noopener">Domain Registration Agreement</a> and have read the <a href="${REGISTRANT_RIGHTS_URL}" target="_blank" rel="noopener">registrants' benefits and responsibilities</a>.`}</label>${saveCard}`;
  const head = `<div class="form"><form method="POST" action="/api/company/${encodeURIComponent(companyId)}/registrations/checkout">
<input type="hidden" name="domain" value="${e(q.domain)}"><input type="hidden" name="purchase" value="${e(b.purchaseId || "")}"><section><h2>Buy ${e(q.domain)}</h2>
<p class="note">${usd(priceFor(q.regCostCents, q.renewalCostCents, 1).priceCents)} a year, renews at ${usd(q.renewalPriceCents)} a year${vat}${b.sandbox ? " · SANDBOX: a test registration, nothing is paid or billed" : ""}</p>`;
  const next = `</section><section>`;
  // The company's details are saved: a short summary and one button
  if (b.saved && !b.edit) {
    const s = b.saved;
    const who = [s.name, s.organization].filter(Boolean).join(", ");
    const where = [s.street, `${s.postalCode} ${s.city}`, s.state, s.country].join(", ");
    const buy = b.sandbox
      ? `<div class="acts"><button type="submit">Register (sandbox, no charge)</button></div>`
      : b.card
        ? `<div class="acts"><button type="submit" name="pay" value="saved">Buy for ${price}${vat} with ${e(b.card.label)}</button> <button type="submit" class="quiet">Pay another way</button></div><p class="note">${b.card.own ? "This company's own card, saved for its domains. No other company uses it." : "Your account's main card."}</p>`
        : `<div class="acts"><button type="submit">Buy for ${price}${vat}</button></div>`;
    return `${head}
<input type="hidden" name="years" value="${b.years}"><input type="hidden" name="use_saved" value="1"><input type="hidden" name="price" value="${priceFor(q.regCostCents, q.renewalCostCents, b.years).priceCents}">
<dl><dt>Term</dt><dd>${b.years} year${b.years > 1 ? "s" : ""}, ${price}${vat}</dd><dt>Registrant</dt><dd>${e(who)}</dd><dt>Contact</dt><dd>${e(s.email)} · ${e(s.phone)}${b.unconfirmed ? `<br><span class="muted">Email not confirmed yet: Buy sends it a link first</span>` : ""}</dd><dt>Address</dt><dd>${e(where)}</dd></dl>
<p class="note"><a href="${pageUrl}&amp;edit=1">Change details or term</a></p>
${next}${choice("Yours: these are my details")}
${numberFields(q.domain, b.form)}
${next}${terms}
${buy}
</section></form></div>`;
  }
  const options = Array.from({ length: maxYears(q.domain) }, (_, i) => i + 1)
    .filter((n) => n >= (b.minYears || 1))
    .map((n) => `<option value="${n}"${n === b.years ? " selected" : ""}>${n} year${n > 1 ? "s" : ""}: ${usd(priceFor(q.regCostCents, q.renewalCostCents, n).priceCents)}${vat}</option>`)
    .join("");
  return `${head}
<div class="grid"><label class="f">Term<select name="years">${options}</select></label></div>
${next}${choice("Yours")}
${next}<div class="top"><h2>Registrant <span class="opt">(the domain is theirs: these details go to the registrar and the registry)</span></h2></div>
<div class="grid"><label class="f half">Full name<input name="name" required maxlength="100" autocomplete="name" value="${f("name")}"></label><label class="f half">${endingOf(q.domain)?.companyOnly ? "Organization" : b.needsOrganization ? "Organization (or your own full name)" : "Organization (optional)"}<input name="organization"${b.needsOrganization || endingOf(q.domain)?.companyOnly ? " required" : ""} maxlength="100" autocomplete="organization" value="${f("organization")}"></label></div>
${numberFields(q.domain, b.form)}
<div class="grid"><label class="f half">Email<input name="email" type="email" required maxlength="254" autocomplete="email" value="${f("email")}"></label><label class="f half">Phone, with country code<input name="phone" required maxlength="30" autocomplete="tel" placeholder="+31 6 12345678" value="${f("phone")}"></label></div>
<div class="grid"><label class="f">Street and number<input name="street" required maxlength="200" autocomplete="street-address" value="${f("street")}"></label></div>
<div class="grid"><label class="f half">City<input name="city" required maxlength="100" autocomplete="address-level2" value="${f("city")}"></label><label class="f half">Postal code<input name="postal_code" required maxlength="20" autocomplete="postal-code" value="${f("postal_code")}"></label></div>
<div class="grid"><label class="f half">State or province<input name="state" required minlength="2" maxlength="100" autocomplete="address-level1" placeholder="e.g. Noord-Holland" title="${e(STATE_HINT)}" value="${f("state")}"></label><label class="f half">Country code<input name="country" required maxlength="2" autocomplete="country" placeholder="NL" value="${f("country")}"></label></div>
<p class="note after">${e(STATE_HINT)}</p>
<label class="yes"><input type="checkbox" name="save" value="1"${b.form.save === "0" ? "" : " checked"}>Save these details for next time (the company's details: also for later purchases)</label>
${next}${terms}
<div class="acts"><button type="submit">${b.sandbox ? "Register (sandbox, no charge)" : "Pay on Stripe"}</button></div>
</section></form></div>`;
}

/** The company's saved details (the registrant of its domains): edit or delete. */
function identitySection(companyId: string, i: SalesPageInput["identity"]): string {
  if (!i) return "";
  const v = (k: string) => e((i.values as Record<string, string | undefined>)[k] || "");
  const base = `/api/company/${encodeURIComponent(companyId)}/identity`;
  return `<div class="form"><section><details${i.open ? " open" : ""}><summary><b>Company details</b> <span class="muted">${i.sameAs ? `the same as ${e(i.sameAs)}: save here to change them for this company only` : i.saved ? "saved: used for new domains, also of your companies without their own" : "not saved yet"}</span></summary>
<form method="POST" action="${base}">
<div class="grid"><label class="f half">Full name<input name="name" required maxlength="100" value="${v("name")}"></label><label class="f half">Organization (optional)<input name="organization" maxlength="100" value="${v("organization")}"></label></div>
<div class="grid"><label class="f half">Email<input name="email" type="email" required maxlength="254" value="${v("email")}"></label><label class="f half">Phone, with country code<input name="phone" required maxlength="30" placeholder="+31 6 12345678" value="${v("phone")}"></label></div>
<div class="grid"><label class="f">Street and number<input name="street" required maxlength="200" value="${v("street")}"></label></div>
<div class="grid"><label class="f half">City<input name="city" required maxlength="100" value="${v("city")}"></label><label class="f half">Postal code<input name="postal_code" required maxlength="20" value="${v("postalCode")}"></label></div>
<div class="grid"><label class="f half">State or province<input name="state" required minlength="2" maxlength="100" placeholder="e.g. Noord-Holland" value="${v("state")}"></label><label class="f half">Country code<input name="country" required maxlength="2" placeholder="NL" value="${v("country")}"></label></div>
<p class="note">For forms about the business, such as registering to text US numbers. All optional.</p>
<div class="grid"><label class="f half">Legal form<select name="legalForm"><option value="">Not said</option>${LEGAL_FORMS.map((k) => `<option value="${k}"${i.values.legalForm === k ? " selected" : ""}>${k === "person" ? "just me, no company" : k}</option>`).join("")}</select></label><label class="f half">Tax or registration number<input name="registrationNumber" maxlength="40" value="${v("registrationNumber")}"></label></div>
<div class="grid"><label class="f half">Trade name<input name="tradeName" maxlength="120" value="${v("tradeName")}"></label><label class="f half">Your role<input name="role" maxlength="60" value="${v("role")}"></label></div>
<div class="acts"><button type="submit">Save</button></div></form>
${i.saved ? `<form method="POST" action="${base}"><input type="hidden" name="op" value="delete"><label class="yes"><input type="checkbox" name="confirm" value="1" required>Yes, delete the saved details</label><div class="acts"><button type="submit" class="quiet">Delete saved details</button></div></form>` : ""}
<p class="note after">Domains already registered keep their registrant; this is for new purchases. We keep these details until you delete them here. If you register to text US numbers, they go to Twilio and the US carriers after your yes.</p></details></section></div>`;
}

function renewSection(companyId: string, r: NonNullable<SalesPageInput["renew"]>): string {
  return `<div class="form"><section><h2>Renew ${e(r.domain)}</h2><p class="note">1 year, ${usd(r.cents)}${r.tax ? " excl. VAT" : ""}${r.expiresAt ? `; it ends ${e(r.expiresAt.slice(0, 10))} otherwise` : ""}</p>
<form method="POST" action="/api/company/${encodeURIComponent(companyId)}/registrations/${encodeURIComponent(r.domain)}/renew"><div class="acts"><button type="submit">Pay on Stripe</button></div></form></section></div>`;
}

/** The agreement every holder there accepts, linked */
const opAgreement = `Openprovider's <a href="${OP_AGREEMENT.url}" target="_blank" rel="noopener">${OP_AGREEMENT.name}</a>`;

/** Moving a domain in from another registrar: the name first, then its form
 *  (price, transfer code, agreement), and the moves that are running or failed. */
function moveInSection(company: { id: string; slug: string }, m: NonNullable<SalesPageInput["moveIn"]>): string {
  const id = encodeURIComponent(company.id);
  const page = companyPath(company, "domains");
  const v = m.view;
  const running = m.open
    .map((r) => `<div class="box"><div class="rg-head"><h2>${e(r.domain)}</h2><span class="pill ${r.state === "failed" ? "bad" : "off"}">${r.state === "failed" ? "Not moved" : "Moving in"}</span></div><p class="rg-line">${r.state === "failed" ? e(r.error || "The move didn't go through.") : "We email you when it is done. The website and email keep working."}</p>${r.state === "failed" && m.endings.split(", ").includes(endingOf(r.domain)?.ending || "-") ? `<div class="rg-acts"><a href="${page}?transfer=${encodeURIComponent(r.domain)}">Try again</a></div>` : ""}</div>`)
    .join("");
  const ask = `<form method="GET" action="${page}"><div class="grid"><label class="f">Your domain<input name="transfer" required maxlength="253" placeholder="mybakery${e(m.endings.split(",")[0])}" value="${e(v?.domain || "")}"></label></div><div class="acts"><button type="submit">Go on</button></div></form>`;
  if (!m.endings) return running;
  if (!v) return `${running}<div class="form"><section><details><summary><b>Move a domain here</b> <span class="muted">${e(m.endings)}, from another registrar</span></summary><p class="note">Free. The website and email keep working, and so does the end date at the registry.</p>${ask}</details></section></div>`;
  if (v.problem)
    return `${running}<div class="form"><section><h2>Move ${e(v.domain)} here</h2><p>${e(v.problem)}</p>${
      v.needsDns ? `<p class="note">Ask your AI: "Move the DNS of ${e(v.domain)} to Firmkit". It gives you 2 nameservers to set at your registrar. Then come back to this page.</p>` : ask
    }</section></div>`;
  const price = usd(v.renewalCents!);
  const cc = endingOf(v.domain)!;
  return `${running}<div class="form"><section><h2>Move ${e(v.domain)} here</h2>
<p class="note">Free. The website and email keep working, the holder stays the same, and so does the end date at the registry. That can be earlier than the date your registrar shows: some pay the registry per month or quarter. From then on it renews for ${price} a year excl. VAT (Openprovider's price + ${DOMAIN_SALES.marginBps / 100}%), from your usage wallet, about 35 days before the end. If it ends within 5 weeks, that renewal is taken right after the move.</p>
<form method="POST" action="/api/company/${id}/registrations/transfer-in" autocomplete="off"><input type="hidden" name="domain" value="${e(v.domain)}"><input type="hidden" name="price" value="${v.renewalCents}">
<div class="grid"><label class="f">Transfer code, from your registrar (auth code, verhuiscode)<input name="code" required maxlength="128" autocomplete="off" spellcheck="false"></label></div>
<label class="yes"><input type="checkbox" name="agree" value="1" required>I am the holder of ${e(v.domain)}, or the holder asked me to do this. I move it to Openprovider (the registrar), under <a href="${e(cc.termsUrl)}" target="_blank" rel="noopener">${e(cc.registry)}'s terms for ${e(cc.ending)} holders</a> and ${opAgreement}. The holder agrees to both${cc.agree ? `, and that ${e(cc.agree)}` : ""}. It renews every year for ${price} until I turn that off.</label>
<div class="acts"><button type="submit">Move it here</button></div></form></section></div>`;
}

/** The words of a registration's state, for its chip */
const STATE_WORDS: Record<string, string> = {
  checkout: "Waiting for payment",
  expired: "Checkout expired",
  paid: "Registering",
  registering: "Registering",
  registered: "Active",
  failed: "Not registered",
  refunded: "Refunded",
  transferred_out: "Transferred out",
  lapsed: "Ended"
};

/** Records the platform keeps (or Cloudflare does): needed for an app or the
 *  company's email, read-only at Cloudflare, a certificate's validation
 *  (_acme-challenge, _cf-custom-hostname) or made by us (our comment).
 *  Folded away and read-only on this page (no Delete). */
const isManaged = (r: ShownRecord) =>
  !!r.neededFor ||
  !!r.meta?.read_only ||
  !!r.meta?.origin_worker_id ||
  !!r.meta?.email_routing ||
  /^_(acme-challenge|cf-custom-hostname|openpolsia)\./i.test(r.name) ||
  /^(OpenPolsia|Firmkit)\b/.test(r.comment || "");

/** A record's name under the domain: "@" for the domain itself, "www" */
const shortName = (name: string, domain: string) => {
  const n = name.toLowerCase();
  return n === domain ? "@" : n.endsWith("." + domain) ? name.slice(0, -(domain.length + 1)) : name;
};

/** `kept`: a record in the managed fold: read-only here (no Delete) */
function recordRow(base: string, domain: string, r: ShownRecord, kept = false): string {
  const prio = r.priority !== undefined && r.type === "MX" ? ` ${e(r.priority)}` : "";
  const action = r.neededFor
    ? `<span class="muted" title="${e(r.neededFor)}">needed</span>`
    : kept || r.meta?.read_only
      ? ""
      : `<form method="POST" action="${base}/dns"><input type="hidden" name="op" value="delete"><input type="hidden" name="id" value="${e(r.id)}"><button class="small" type="submit">Delete</button></form>`;
  return `<li class="rec"><span class="ty"${prio ? ` title="priority${prio}"` : ""}>${e(r.type)}${prio}</span><span class="nm" title="${e(r.name)}">${e(shortName(r.name, domain))}</span><span class="val" tabindex="0" title="${e(r.content)}">${e(r.content)}</span><span class="x">${action}</span></li>`;
}

function dnsSection(base: string, domain: string, brandName: string, dns: RegItem["dns"]): string {
  if (!dns) return "";
  if ("error" in dns) return `<p class="rg-line">DNS: ${e(dns.error)}</p>`;
  const own = dns.records.filter((r) => !isManaged(r));
  const kept = dns.records.filter(isManaged);
  const list = (rs: ShownRecord[], managed = false) => `<ul class="recs">${rs.map((r) => recordRow(base, domain, r, managed)).join("")}</ul>`;
  const add = `<details><summary>Add a record</summary><form method="POST" action="${base}/dns" class="rg-add"><input type="hidden" name="op" value="add">
<label style="flex:0 1 90px">Type<select name="type"><option>TXT</option><option>CNAME</option><option>A</option><option>AAAA</option><option>MX</option></select></label>
<label>Name<input name="name" placeholder="@" maxlength="253"></label><label style="flex:3 1 160px">Value<input name="content" required maxlength="2048"></label>
<label style="flex:0 1 70px">MX prio<input name="priority" inputmode="numeric" maxlength="5"></label><button class="ol" type="submit" style="flex:0 0 auto">Add</button></form></details>`;
  return `<div class="rg-dns"><h3>DNS records</h3>${own.length ? list(own) : `<p class="muted" style="font-size:13.5px">${kept.length ? "None of your own" : "No records"}</p>`}${
    kept.length ? `<details><summary>${kept.length} record${kept.length > 1 ? "s" : ""} managed by ${e(brandName)}</summary>${list(kept, true)}</details>` : ""
  }${add}</div>`;
}

function regSection(company: { id: string; slug: string }, item: RegItem, retry = false, brandName = DEFAULT_BRAND.name): string {
  const companyId = company.id;
  const v = item.view;
  const base = `/api/company/${encodeURIComponent(companyId)}/registrations/${encodeURIComponent(v.domain)}`;
  const state = v.checking ? "Being checked" : STATE_WORDS[v.state] || v.state;
  const chip = `<span class="pill${v.state === "registered" ? "" : v.state === "failed" || v.state === "refunded" || v.state === "lapsed" ? " bad" : " off"}">${e(state)}</span>${v.sandbox ? ` <span class="pill off">Sandbox</span>` : ""}`;
  // One line: when it ends, auto-renew, the renewal (a long renewal note on its own line)
  const renewal = v.renewal === undefined || v.renewal === "off" ? "" : v.renewal.startsWith("paid for ") ? "renewal paid" : v.renewal.startsWith("$") ? `renews: ${v.renewal}` : "";
  const longRenewal = v.renewal && v.renewal !== "off" && !renewal ? v.renewal : "";
  const facts = [
    v.expiresAt ? `Ends ${v.expiresAt}` : "",
    v.autoRenew === null ? "" : `auto-renew ${v.autoRenew ? "on" : "off"}`,
    renewal,
    v.cloudflareStatus && v.cloudflareStatus !== "active" ? `${registrarOf(v.domain)}: ${v.cloudflareStatus}` : ""
  ].filter(Boolean);
  const lines: string[] = [];
  if (v.checking) lines.push(`<p class="rg-line">${e(v.checking)}</p>`);
  if (facts.length) lines.push(`<p class="rg-line">${facts.map((f, n) => (n ? e(f) : e(f.charAt(0).toUpperCase() + f.slice(1)))).join(" · ")}</p>`);
  if (longRenewal) lines.push(`<p class="rg-line">Renewal: ${e(longRenewal)}</p>`);
  if (v.connected !== undefined)
    lines.push(
      v.connected
        ? `<p class="rg-line">Website <a href="https://${e(v.domain)}" target="_blank" rel="noopener">connected</a></p>`
        : `<p class="rg-line">Website not connected${v.connectProblem ? `: ${e(v.connectProblem)}` : ""}</p>`
    );
  if (v.problem) lines.push(`<p class="rg-line err">${e(v.problem + (v.refunded ? ` (refunded ${v.refunded})` : ""))}</p>`);
  const more = [
    v.registeredAt ? `Registered ${v.registeredAt}` : "",
    v.registrant ? `registrant ${v.registrant}` : "",
    v.transferOut ? `transfer out: ${v.transferOut}` : v.transferLockedUntil ? `transfer out possible from ${v.transferLockedUntil} (ICANN)` : ""
  ].filter(Boolean);
  if (more.length) lines.push(`<p class="rg-line" style="font-size:13px">${more.map(e).join(" · ")}</p>`);
  const transfer =
    v.state === "registered" && !v.sandbox && (!v.transferOut || v.transferStalled) && !v.transferLockedUntil
      ? `<form method="POST" action="${base}/transfer-out"><button class="small" type="submit">Request transfer out</button></form>`
      : "";
  // The auto-renew switch: off = the domain ends on its date (Cloudflare can't delete a registration)
  const sw =
    v.state === "registered" && v.autoRenew !== null && (!v.transferOut || v.transferStalled)
      ? `<form method="POST" action="${base}/auto-renew"><input type="hidden" name="on" value="${v.autoRenew ? "0" : "1"}"><button class="small" type="submit">${v.autoRenew ? "Turn auto-renew off (it ends " + e(v.expiresAt || "on its date") + ")" : "Turn auto-renew on"}</button></form>`
      : "";
  // Not registered (failed, refunded): the purchase form again, with the same name and term
  const again = retry ? `<a href="${companyPath(company, `domains?buy=${encodeURIComponent(v.domain)}&amp;years=${v.years}`)}">Try again</a>` : "";
  // A failed renewal: Retry pays it (startRenewal) and turns auto-renew on again; Let it end: auto-renew off, the owner's choice; in place of the switch
  const retryRenewal = item.retry
    ? `<form method="POST" action="${base}/renew"><button class="small" type="submit">Retry the renewal</button></form> <form method="POST" action="${base}/auto-renew"><input type="hidden" name="on" value="0"><button class="small" type="submit">Let it end (${e(v.expiresAt || "on its date")})</button></form>`
    : "";
  const acts = `${retryRenewal || sw}${transfer}${again}`;
  return `<div class="box"><div class="rg-head"><h2>${e(v.domain)}</h2>${chip}</div>${lines.join("")}${acts ? `<div class="rg-acts">${acts}</div>` : ""}${dnsSection(base, v.domain, brandName, item.dns)}</div>`;
}

export function domainSalesPageHTML(i: SalesPageInput): string {
  const brand = i.brand || DEFAULT_BRAND;
  const notice = i.notice ? `<div class="box ${i.notice.ok ? "ok" : "bad"}">${e(i.notice.text)}${i.notice.again ? ` <a href="${e(i.notice.again)}">Try again</a>` : ""}</div>` : "";
  // "Try again" on the newest row of a name, when that one wasn't registered
  const seen = new Set<string>();
  const items = i.regs.map((r) => {
    const first = !seen.has(r.view.domain);
    seen.add(r.view.domain);
    return regSection(i.company, r, first && !r.closed && (r.view.state === "failed" || r.view.state === "refunded"), brand.name);
  });
  const dashboard = companyPath(i.company);
  const list = i.regs.length ? items.join("") : i.buy || i.renew ? "" : `<p class="muted" style="margin-top:16px">No domains bought here yet. Ask your AI to check a name (domainStatus price).</p>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex, nofollow">
<title>Domains — ${e(i.company.name)} — ${e(brand.name)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${DASHBOARD_CSS}${FORM_DASHBOARD}${FORM_CSS}${PAGE_CSS}</style></head>
<body>${accountNav({ current: "companies", email: i.email, me: { name: i.name ?? null, image: i.image ?? null }, brand, approvals: i.approvals })}
<main class="wrap">
<p class="crumb"><a href="/dashboard">Companies</a> / <a href="${dashboard}">${e(i.company.name)}</a> /</p>
<div class="head" style="margin-bottom:4px"><h1>Domains</h1></div>
<p class="hint"><a href="${dashboard}/domain?app=site">Own domain settings</a></p>
${notice}${i.buy ? buySection(i.company, i.buy) : ""}${i.renew ? renewSection(i.company.id, i.renew) : ""}${i.moveIn?.view ? moveInSection(i.company, i.moveIn) : ""}${list}${i.moveIn && !i.moveIn.view ? moveInSection(i.company, i.moveIn) : ""}${identitySection(i.company.id, i.identity)}
</main>
${siteFooter(brand, { script: false })}
</body></html>`;
}
