// The dashboard's Payments section (paymentsSummary in stripe-connect.ts):
// test and live status, the button that starts Stripe's verification (when
// live payments are on), revenue per mode and currency, recent payments.
// paymentsHTML renders it on the server; PAYMENTS_SCRIPT has the same
// renderer for the browser (refreshDashboard). Keep the two in sync.
import { escapeHtml } from "../types";
import type { PaymentsSummary } from "../stripe-connect";

/** Countries offered for the live account (Stripe's Express countries most
 *  founders here are in); the AI's setupPayments takes any. */
export const PAYMENT_COUNTRIES: [string, string][] = [
  ["NL", "Netherlands"], ["BE", "Belgium"], ["DE", "Germany"], ["FR", "France"], ["ES", "Spain"], ["IT", "Italy"], ["PT", "Portugal"],
  ["IE", "Ireland"], ["AT", "Austria"], ["DK", "Denmark"], ["SE", "Sweden"], ["FI", "Finland"], ["NO", "Norway"], ["PL", "Poland"],
  ["CH", "Switzerland"], ["GB", "United Kingdom"], ["US", "United States"], ["CA", "Canada"], ["AU", "Australia"], ["NZ", "New Zealand"]
];

const ZERO_DECIMAL = ["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"];

export function money(amount: number, currency: string): string {
  const cur = String(currency || "").toLowerCase();
  const value = ZERO_DECIMAL.includes(cur) ? amount : amount / 100;
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: cur.toUpperCase() }).format(value);
  } catch {
    return `${value.toFixed(2)} ${cur.toUpperCase()}`;
  }
}

function statusLine(p: PaymentsSummary): { test: string; live: string; canStart: boolean } {
  const test = p.test.state === "ready" ? "Ready" : p.test.state === "setting_up" ? "Setting up" : "Not used yet";
  if (!p.liveEnabled) return { test, live: "Coming soon", canStart: false };
  const live =
    p.live.state === "ready" ? "Taking payments" : p.live.state === "setting_up" ? (p.live.detailsSubmitted ? "Stripe is checking" : "Verification not finished") : "Not set up";
  return { test, live, canStart: p.live.state !== "ready" && !(p.live.state === "setting_up" && p.live.detailsSubmitted) };
}

export function paymentsHTML(p: PaymentsSummary | null | undefined, companyId: string): string {
  if (!p) return "";
  const s = statusLine(p);
  const start = s.canStart
    ? `<div class="pay-start"><select id="pay-country" class="pay-select" aria-label="Country of your business">${PAYMENT_COUNTRIES.map(
        ([c, n]) => `<option value="${c}">${escapeHtml(n)}</option>`
      ).join("")}</select><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">${p.live.state === "none" ? "Take payments live" : "Continue with Stripe"}</button></div>
      <div class="item-meta">About 5 minutes with Stripe: your details and bank account. OpenPolsia keeps 20% of each payment.</div><div class="card-error" id="pay-error" style="display:none"></div>`
    : "";
  const revenue = (["live", "test"] as const)
    .filter((m) => p.revenue[m].length)
    .map(
      (m) =>
        `<div class="section-item"><div class="pay-title">${m === "live" ? "Revenue" : "Test revenue (no real money)"}</div>${p.revenue[m]
          .map(
            (r) =>
              `<div class="pay-line">${escapeHtml(money(r.gross, r.currency))} paid (${r.payments}) · ${escapeHtml(money(r.refunds, r.currency))} refunded · ${escapeHtml(money(r.fee, r.currency))} OpenPolsia fee · <strong>${escapeHtml(money(r.net, r.currency))} for you</strong></div>`
          )
          .join("")}</div>`
    )
    .join("");
  const recent = p.recent.length
    ? `<div class="section-item"><div class="pay-title">Recent payments</div>${p.recent
        .map(
          (r) =>
            `<div class="pay-line">${escapeHtml(money(r.amount, r.currency))}${r.description ? ` · ${escapeHtml(r.description)}` : ""}${r.mode === "test" ? " · test" : ""}${
              r.refunded ? ` · ${escapeHtml(money(r.refunded, r.currency))} refunded` : ""
            } · <span class="local-time" data-at="${escapeHtml(r.at)}">${escapeHtml(r.at.slice(0, 10))}</span></div>`
        )
        .join("")}</div>`
    : "";
  return `<div class="section payments-card" data-company="${escapeHtml(companyId)}"><h3>Payments</h3>
    <div class="section-item"><div class="pay-row"><span>Test mode</span><span>${s.test}</span></div><div class="pay-row"><span>Live payments</span><span>${s.live}</span></div>${start}</div>${revenue}${recent}</div>`;
}

export const PAYMENTS_CSS = `
    .pay-row { display: flex; justify-content: space-between; font-size: 13px; padding: 2px 0; }
    .pay-title { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .pay-line { font-size: 13px; line-height: 1.6; }
    .pay-start { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
    .pay-select { padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: var(--fg); font-size: 12px; }`;

// Browser code (ES5). Uses COMPANY_ID.
export const PAYMENTS_SCRIPT = String.raw`
    var PAYMENT_COUNTRIES = ${JSON.stringify(PAYMENT_COUNTRIES)};
    var PAY_ZERO_DECIMAL = ${JSON.stringify(ZERO_DECIMAL)};
    function payEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function payMoney(amount, currency) {
      var cur = String(currency || '').toLowerCase();
      var value = PAY_ZERO_DECIMAL.indexOf(cur) >= 0 ? amount : amount / 100;
      try { return new Intl.NumberFormat('en', { style: 'currency', currency: cur.toUpperCase() }).format(value); }
      catch (e) { return value.toFixed(2) + ' ' + cur.toUpperCase(); }
    }
    function payStatus(p) {
      var test = p.test.state === 'ready' ? 'Ready' : p.test.state === 'setting_up' ? 'Setting up' : 'Not used yet';
      if (!p.liveEnabled) return { test: test, live: 'Coming soon', canStart: false };
      var live = p.live.state === 'ready' ? 'Taking payments' : p.live.state === 'setting_up' ? (p.live.detailsSubmitted ? 'Stripe is checking' : 'Verification not finished') : 'Not set up';
      return { test: test, live: live, canStart: p.live.state !== 'ready' && !(p.live.state === 'setting_up' && p.live.detailsSubmitted) };
    }
    function renderPayments(p) {
      if (!p) return '';
      var s = payStatus(p);
      var start = s.canStart
        ? '<div class="pay-start"><select id="pay-country" class="pay-select" aria-label="Country of your business">' + PAYMENT_COUNTRIES.map(function(c) { return '<option value="' + c[0] + '">' + payEsc(c[1]) + '</option>'; }).join('')
          + '</select><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">' + (p.live.state === 'none' ? 'Take payments live' : 'Continue with Stripe') + '</button></div>'
          + '<div class="item-meta">About 5 minutes with Stripe: your details and bank account. OpenPolsia keeps 20% of each payment.</div><div class="card-error" id="pay-error" style="display:none"></div>'
        : '';
      var revenue = ['live', 'test'].filter(function(m) { return p.revenue[m].length; }).map(function(m) {
        return '<div class="section-item"><div class="pay-title">' + (m === 'live' ? 'Revenue' : 'Test revenue (no real money)') + '</div>' + p.revenue[m].map(function(r) {
          return '<div class="pay-line">' + payEsc(payMoney(r.gross, r.currency)) + ' paid (' + r.payments + ') · ' + payEsc(payMoney(r.refunds, r.currency)) + ' refunded · ' + payEsc(payMoney(r.fee, r.currency)) + ' OpenPolsia fee · <strong>' + payEsc(payMoney(r.net, r.currency)) + ' for you</strong></div>';
        }).join('') + '</div>';
      }).join('');
      var recent = p.recent.length
        ? '<div class="section-item"><div class="pay-title">Recent payments</div>' + p.recent.map(function(r) {
            return '<div class="pay-line">' + payEsc(payMoney(r.amount, r.currency)) + (r.description ? ' · ' + payEsc(r.description) : '') + (r.mode === 'test' ? ' · test' : '')
              + (r.refunded ? ' · ' + payEsc(payMoney(r.refunded, r.currency)) + ' refunded' : '') + ' · <span class="local-time" data-at="' + payEsc(r.at) + '">' + payEsc(String(r.at).slice(0, 10)) + '</span></div>';
          }).join('') + '</div>'
        : '';
      return '<div class="section payments-card" data-company="' + payEsc(COMPANY_ID) + '"><h3>Payments</h3>'
        + '<div class="section-item"><div class="pay-row"><span>Test mode</span><span>' + s.test + '</span></div><div class="pay-row"><span>Live payments</span><span>' + s.live + '</span></div>' + start + '</div>' + revenue + recent + '</div>';
    }
    function paymentsGoLive(btn) {
      var sel = document.getElementById('pay-country');
      var err = document.getElementById('pay-error');
      if (!COMPANY_ID || !sel) return;
      btn.disabled = true;
      if (err) err.style.display = 'none';
      fetch('/api/company/' + COMPANY_ID + '/stripe/onboard', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ country: sel.value })
      }).then(function(r) { return r.json(); }).then(function(j) {
        if (j && typeof j.url === 'string' && /^https:\/\/connect\.stripe\.com\//.test(j.url)) { window.location.href = j.url; return; }
        btn.disabled = false;
        if (err) { err.textContent = (j && j.error) || 'Something went wrong, please try again.'; err.style.display = ''; }
      }).catch(function() { btn.disabled = false; if (err) { err.textContent = 'Network error, please try again.'; err.style.display = ''; } });
    }
`;
