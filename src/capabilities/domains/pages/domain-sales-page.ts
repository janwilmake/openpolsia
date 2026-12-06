// The page of domains bought here: /dashboard/:id/domains (owner only,
// domain-sales-routes.ts). The purchase form (?buy=<name>), the renewal by
// hand (?renew=<name>), and per domain: dates, renewal, transfer out, DNS.
// No script: plain forms (POST under /api/, the worker's cross-site guard),
// Stripe's Checkout page after the purchase form.
import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import { DOMAIN_SALES, DRA_URL, REGISTRANT_RIGHTS_URL, priceFor, usd, type Quote, type regView } from "../domain-sales";
import type { DnsRecord } from "../registrar";

export const SALES_PAGE_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'; base-uri 'none'",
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
  /** The form as typed (an error shows it again) */
  form: Record<string, string>;
}

export interface RegItem {
  view: ReturnType<typeof regView>;
  dns: { records: (DnsRecord & { ours: boolean })[] } | { error: string } | null;
}

export interface SalesPageInput {
  company: { id: string; name: string };
  brand?: Brand;
  notice?: { ok: boolean; text: string } | null;
  buy?: BuyView | null;
  renew?: { domain: string; cents: number; expiresAt: string | null; tax?: boolean } | null;
  regs: RegItem[];
}

const e = (v: unknown) => escapeHtml(String(v ?? ""));

const CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #111; background: #fff; max-width: 760px; margin: 0 auto; padding: 24px 16px 64px; }
@media (prefers-color-scheme: dark) { body { color: #eee; background: #111; } input, select { background: #1b1b1b; color: #eee; } .box { border-color: #333 !important; } }
h1 { font-size: 22px; margin-bottom: 4px; } h2 { font-size: 17px; margin: 0 0 8px; }
a { color: inherit; } .muted { color: #777; font-size: 13px; }
.box { border: 1px solid #ddd; border-radius: 10px; padding: 14px 16px; margin-top: 16px; }
.ok { background: #e7f6ec; border-color: #9fd3b0 !important; } .bad { background: #fdecea; border-color: #f0b4ad !important; }
@media (prefers-color-scheme: dark) { .ok { background: #12301d; } .bad { background: #3a1714; } }
table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 6px; } td, th { text-align: left; padding: 3px 6px 3px 0; vertical-align: top; word-break: break-all; }
.row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; } .row.one { grid-template-columns: 1fr; }
label { font-size: 13px; display: block; } input, select { width: 100%; padding: 7px 8px; border: 1px solid #bbb; border-radius: 6px; font: inherit; margin-top: 2px; }
input[type=checkbox] { width: auto; margin-right: 6px; } .inline { display: flex; gap: 6px; align-items: end; flex-wrap: wrap; } .inline > * { flex: 1 1 90px; }
button { padding: 8px 14px; border-radius: 8px; border: 0; background: #111; color: #fff; font: inherit; cursor: pointer; margin-top: 10px; }
button.small { padding: 3px 8px; margin: 0; font-size: 12px; background: #888; }
@media (prefers-color-scheme: dark) { button { background: #eee; color: #111; } }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; font-size: 14px; } dt { color: #777; }
ul.terms { font-size: 13px; margin: 8px 0 0 18px; }
`;

function buySection(companyId: string, b: BuyView): string {
  const q = b.quote;
  if (!q.ok) return `<div class="box bad"><h2>${e(b.domain)}</h2><p>${e(q.error)}</p></div>`;
  if (!q.available) return `<div class="box bad"><h2>${e(q.domain)}</h2><p>Not available: ${e(q.reason)}.</p></div>`;
  if (b.refusal) return `<div class="box bad"><h2>${e(q.domain)}</h2><p>${e(b.refusal)}</p></div>`;
  const f = (k: string) => e(b.form[k] || "");
  const vat = b.tax ? " excl. VAT" : "";
  const options = Array.from({ length: DOMAIN_SALES.maxYears }, (_, i) => i + 1)
    .map((n) => `<option value="${n}"${n === b.years ? " selected" : ""}>${n} year${n > 1 ? "s" : ""}: ${usd(priceFor(q.regCostCents, q.renewalCostCents, n).priceCents)}${vat}</option>`)
    .join("");
  const margin = usd(DOMAIN_SALES.marginCents);
  return `<div class="box"><h2>Buy ${e(q.domain)}</h2>
<p class="muted">${usd(priceFor(q.regCostCents, q.renewalCostCents, 1).priceCents)} a year, renews at ${usd(q.renewalPriceCents)} a year${vat}${b.sandbox ? " · SANDBOX: a test registration, nothing is paid or billed" : ""}</p>
<form method="POST" action="/api/company/${encodeURIComponent(companyId)}/registrations/checkout">
<input type="hidden" name="domain" value="${e(q.domain)}">
<div class="row one"><label>Term<select name="years">${options}</select></label></div>
<p class="muted" style="margin-top:12px">Registrant (the domain is yours: your details go to the registrar and the registry)</p>
<div class="row"><label>Full name<input name="name" required maxlength="100" autocomplete="name" value="${f("name")}"></label><label>Organization (optional)<input name="organization" maxlength="100" autocomplete="organization" value="${f("organization")}"></label></div>
<div class="row"><label>Email<input name="email" type="email" required maxlength="254" autocomplete="email" value="${f("email")}"></label><label>Phone, with country code<input name="phone" required maxlength="30" autocomplete="tel" placeholder="+31 6 12345678" value="${f("phone")}"></label></div>
<div class="row one"><label>Street and number<input name="street" required maxlength="200" autocomplete="street-address" value="${f("street")}"></label></div>
<div class="row"><label>City<input name="city" required maxlength="100" autocomplete="address-level2" value="${f("city")}"></label><label>Postal code<input name="postal_code" required maxlength="20" autocomplete="postal-code" value="${f("postal_code")}"></label></div>
<div class="row"><label>State or province (optional)<input name="state" maxlength="100" autocomplete="address-level1" value="${f("state")}"></label><label>Country code<input name="country" required maxlength="2" autocomplete="country" placeholder="NL" value="${f("country")}"></label></div>
<ul class="terms">
<li>Registered at Cloudflare, Inc., the ICANN-accredited registrar, in your name. We resell it; we aren't a registrar.</li>
<li>Price: Cloudflare's + ${margin} a year${b.tax ? ", excl. VAT: VAT is added at checkout where due; a business can enter its VAT id there (EU reverse charge)" : ""}. Paid before we register; not refundable once registered; refunded at once if registration fails.</li>
<li>Renews every year: we charge your card ${DOMAIN_SALES.renewDays} days before it ends. If that fails, we turn auto-renew off and email you: the domain ends on its date, stops working, and after the registry's grace period anyone can register it.</li>
<li>Moving it to another registrar: possible ${DOMAIN_SALES.transferLockDays} days after registration (ICANN); ask on this page, you get the code within ${DOMAIN_SALES.transferDays} days.</li>
<li>WHOIS privacy where the registry allows it. The registrar emails you to confirm your address: click its link within 15 days.</li>
</ul>
<label style="margin-top:10px"><input type="checkbox" name="agree" value="1" required>I agree to Cloudflare's <a href="${DRA_URL}" target="_blank" rel="noopener">Domain Registration Agreement</a> and have read the <a href="${REGISTRANT_RIGHTS_URL}" target="_blank" rel="noopener">registrants' benefits and responsibilities</a>.</label>
<button type="submit">${b.sandbox ? "Register (sandbox, no charge)" : "Pay on Stripe"}</button>
</form></div>`;
}

function renewSection(companyId: string, r: NonNullable<SalesPageInput["renew"]>): string {
  return `<div class="box"><h2>Renew ${e(r.domain)}</h2><p class="muted">1 year, ${usd(r.cents)}${r.tax ? " excl. VAT" : ""}${r.expiresAt ? `; it ends ${e(r.expiresAt.slice(0, 10))} otherwise` : ""}</p>
<form method="POST" action="/api/company/${encodeURIComponent(companyId)}/registrations/${encodeURIComponent(r.domain)}/renew"><button type="submit">Pay on Stripe</button></form></div>`;
}

function regSection(companyId: string, item: RegItem): string {
  const v = item.view;
  const base = `/api/company/${encodeURIComponent(companyId)}/registrations/${encodeURIComponent(v.domain)}`;
  const rows: [string, string][] = [
    ["Status", `${v.state}${v.sandbox ? " (sandbox)" : ""}${v.cloudflareStatus && v.cloudflareStatus !== "active" ? ` · ${v.cloudflareStatus}` : ""}`],
    ["Registered", v.registeredAt || "–"],
    ["Ends", v.expiresAt || "–"],
    ["Auto-renew", v.autoRenew === null ? "–" : v.autoRenew ? "on" : "off"]
  ];
  if (v.renewal) rows.push(["Renewal", v.renewal]);
  if (v.connected !== undefined) rows.push(["Website", v.connected ? "connected" : v.connectProblem || "not connected"]);
  if (v.problem) rows.push(["Problem", v.problem + (v.refunded ? ` (refunded ${v.refunded})` : "")]);
  if (v.transferOut) rows.push(["Transfer out", v.transferOut]);
  else if (v.transferLockedUntil) rows.push(["Transfer out", `possible from ${v.transferLockedUntil} (ICANN)`]);
  const transfer =
    v.state === "registered" && !v.sandbox && !v.transferOut && !v.transferLockedUntil
      ? `<form method="POST" action="${base}/transfer-out"><button class="small" type="submit">Request transfer out</button></form>`
      : "";
  let dns = "";
  if (item.dns && "error" in item.dns) dns = `<p class="muted">DNS: ${e(item.dns.error)}</p>`;
  else if (item.dns) {
    const recs = item.dns.records
      .map(
        (r) =>
          `<tr><td>${e(r.type)}</td><td>${e(r.name)}</td><td>${e(r.content)}${r.priority !== undefined && r.type === "MX" ? ` (${e(r.priority)})` : ""}</td><td>${
            r.ours || r.meta?.read_only ? "" : `<form method="POST" action="${base}/dns"><input type="hidden" name="op" value="delete"><input type="hidden" name="id" value="${e(r.id)}"><button class="small" type="submit">Delete</button></form>`
          }</td></tr>`
      )
      .join("");
    dns = `<table><tr><th>Type</th><th>Name</th><th>Value</th><th></th></tr>${recs || `<tr><td colspan="4" class="muted">No records</td></tr>`}</table>
<form method="POST" action="${base}/dns" class="inline"><input type="hidden" name="op" value="add">
<label>Type<select name="type"><option>TXT</option><option>CNAME</option><option>A</option><option>AAAA</option><option>MX</option></select></label>
<label>Name<input name="name" placeholder="@" maxlength="253"></label><label style="flex:3 1 160px">Value<input name="content" required maxlength="2048"></label>
<label style="flex:0 1 70px">MX prio<input name="priority" inputmode="numeric" maxlength="5"></label><button class="small" type="submit" style="flex:0 0 auto">Add</button></form>`;
  }
  return `<div class="box"><h2>${e(v.domain)}</h2><dl>${rows.map(([k, val]) => `<dt>${e(k)}</dt><dd>${e(val)}</dd>`).join("")}</dl>${transfer}${dns}</div>`;
}

export function domainSalesPageHTML(i: SalesPageInput): string {
  const brand = i.brand || DEFAULT_BRAND;
  const notice = i.notice ? `<div class="box ${i.notice.ok ? "ok" : "bad"}">${e(i.notice.text)}</div>` : "";
  const list = i.regs.length ? i.regs.map((r) => regSection(i.company.id, r)).join("") : i.buy || i.renew ? "" : `<p class="muted" style="margin-top:16px">No domains bought here yet. Ask your AI to check a name (checkDomain).</p>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex, nofollow">
<title>Domains — ${e(i.company.name)} — ${e(brand.name)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${CSS}</style></head>
<body><h1>Domains</h1><p class="muted">${e(i.company.name)} · <a href="/dashboard/${encodeURIComponent(i.company.id)}/domain?app=site">Own domain settings</a></p>
${notice}${i.buy ? buySection(i.company.id, i.buy) : ""}${i.renew ? renewSection(i.company.id, i.renew) : ""}${list}
</body></html>`;
}
