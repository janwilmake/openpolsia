// Payments, in the dashboard's Business section (paymentsSummary in
// stripe-connect.ts): test and live status, the button that starts Stripe's
// verification (when live payments are on), revenue per mode and currency,
// recent payments. Once the live account takes payments, only live shows:
// one status line, live revenue and live payments, and test mode in a
// closed fold at the bottom.
// paymentsHTML renders it on the server; PAYMENTS_SCRIPT has the same
// renderer for the browser (refreshDashboard). Keep the two in sync.
import { escapeHtml } from "../types";
import { moneyText, type AppRule, type PaymentsSummary, type RecentPayment, type RevenueLine } from "../stripe-connect";

const payDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export const money = moneyText;

/** Countries offered for the live account (Stripe's Express countries most
 *  founders here are in); the AI's setupPayments takes any. */
export const PAYMENT_COUNTRIES: [string, string][] = [
  ["AU", "Australia"], ["AT", "Austria"], ["BE", "Belgium"], ["CA", "Canada"], ["DK", "Denmark"], ["FI", "Finland"], ["FR", "France"],
  ["DE", "Germany"], ["IE", "Ireland"], ["IT", "Italy"], ["NL", "Netherlands"], ["NZ", "New Zealand"], ["NO", "Norway"], ["PL", "Poland"],
  ["PT", "Portugal"], ["ES", "Spain"], ["SE", "Sweden"], ["CH", "Switzerland"], ["GB", "United Kingdom"], ["US", "United States"]
];

function statusLine(p: PaymentsSummary): { test: string; live: string; start: "" | "new" | "continue" } {
  const test = p.test.state === "ready" ? "Ready" : p.test.state === "setting_up" ? "Setting up" : "Not used yet";
  if (!p.liveEnabled) return { test, live: "Coming soon", start: "" };
  // Taking payments: the state only when it needs the founder
  if (p.live.state === "ready")
    return p.live.due.length ? { test, live: "Live · Stripe needs details", start: "continue" } : { test, live: p.live.payoutsEnabled ? "Live" : "Live · Payouts paused", start: "" };
  if (p.live.state === "none") return { test, live: "Not set up", start: "new" };
  return p.live.detailsSubmitted ? { test, live: "Stripe is checking", start: "" } : { test, live: "Verification not finished", start: "continue" };
}

/** The live account takes payments: test mode goes in its fold. */
const liveOnly = (p: PaymentsSummary) => p.liveEnabled && p.live.state === "ready";
/** Recent payments shown per list (paymentsSummary has the latest of each mode). */
const RECENT_SHOWN = 10;

function revenueLine(r: RevenueLine): string {
  return `${escapeHtml(money(r.gross, r.currency))} paid (${r.payments}) · ${escapeHtml(money(r.refunds, r.currency))} refunded${
    r.disputes ? ` · ${escapeHtml(money(r.disputes, r.currency))} lost in disputes` : ""
  } · ${escapeHtml(money(r.fee, r.currency))} OpenPolsia fee${r.feeEstimated ? " (about 20%)" : ""} · <strong>${escapeHtml(money(r.net, r.currency))} for you</strong>`;
}

export function paymentsHTML(p: PaymentsSummary | null | undefined, companyId: string): string {
  if (!p) return "";
  const s = statusLine(p);
  // The country only matters for a new account (it can't change later)
  const start =
    s.start === "new"
      ? `<div class="pay-start"><select id="pay-country" class="pay-select" aria-label="Country of your business"><option value="">Choose your country</option>${PAYMENT_COUNTRIES.map(
          ([c, n]) => `<option value="${c}">${escapeHtml(n)}</option>`
        ).join("")}</select><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">Take payments live</button></div><div class="item-meta">About 5 minutes with Stripe: your details and bank account. The country can't change later. OpenPolsia keeps about 20% of each payment.</div><div class="card-error" id="pay-error" style="display:none"></div>`
      : s.start === "continue"
        ? `<div class="pay-start"><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">Continue with Stripe</button></div><div class="card-error" id="pay-error" style="display:none"></div>`
        : "";
  const live = liveOnly(p);
  const revenueBlock = (title: string, lines: RevenueLine[], cls = "section-item") =>
    lines.length ? `<div class="${cls}"><div class="pay-title">${title}</div>${lines.map((r) => `<div class="pay-line">${revenueLine(r)}</div>`).join("")}</div>` : "";
  const recentBlock = (list: RecentPayment[], marked: boolean, cls = "section-item") =>
    list.length
      ? `<div class="${cls}"><div class="pay-title">Recent payments</div>${list
          .slice(0, RECENT_SHOWN)
          .map(
            (r) =>
              `<div class="pay-line">${escapeHtml(money(r.amount, r.currency))}${r.description ? ` · ${escapeHtml(r.description)}` : ""}${marked && r.mode === "test" ? " · test" : ""}${
                r.refunded ? ` · ${escapeHtml(money(r.refunded, r.currency))} refunded` : ""
              } · <span class="local-time" data-at="${escapeHtml(r.at)}">${escapeHtml(r.at.slice(0, 10))}</span></div>`
          )
          .join("")}</div>`
      : "";
  const status = live
    ? `<div class="pay-row"><span>Payments</span><span>${s.live}</span></div>`
    : `<div class="pay-row"><span>Test mode</span><span>${s.test}</span></div><div class="pay-row"><span>Live payments</span><span>${s.live}</span></div>`;
  const revenue = live ? revenueBlock("Revenue", p.revenue.live) : revenueBlock("Revenue", p.revenue.live) + revenueBlock("Test revenue (no real money)", p.revenue.test);
  const recent = recentBlock(live ? p.recent.filter((r) => r.mode === "live") : p.recent, !live);
  // Live: test mode in a closed fold at the bottom
  const testFold = live
    ? `<details class="section-item pay-test"><summary>Test mode</summary><div class="pay-row"><span>Account</span><span>${s.test}</span></div>${revenueBlock(
        "Revenue (no real money)",
        p.revenue.test,
        "pay-group"
      )}${recentBlock(
        p.recent.filter((r) => r.mode === "test"),
        false,
        "pay-group"
      )}</details>`
    : "";
  // Kinds of live requests the founder allowed for apps (Revoke) or said
  // no to lately (Allow)
  const ruleList = (title: string, list: AppRule[], button: string, fn: string) =>
    list.length
      ? `<div class="section-item"><div class="pay-title">${title}</div>${list
          .map(
            (r) =>
              `<div class="pay-line pay-rule"><span><strong>${escapeHtml(r.app)}</strong> may ${fn === "paymentsAllow" ? "not " : ""}${escapeHtml(r.allows)}${fn === "paymentsAllow" ? ` (until ${escapeHtml(payDay(r.at))})` : ""} <span class="pay-sub">${escapeHtml(r.request)}</span></span><button type="button" class="card-btn" onclick="${fn}(this, ${escapeHtml(JSON.stringify(r.id))})">${button}</button></div>`
          )
          .join("")}</div>`
      : "";
  const rules = ruleList("Allowed for apps", p.rules || [], "Revoke", "paymentsRevoke") + ruleList("Refused for apps", p.refused || [], "Allow", "paymentsAllow");
  return `<div class="payments-card" data-company="${escapeHtml(companyId)}"><div class="section-item">${status}${start}</div>${revenue}${recent}${rules}${testFold}</div>`;
}

export const PAYMENTS_CSS = `
    .pay-row { display: flex; justify-content: space-between; font-size: 13px; padding: 2px 0; }
    .pay-title { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .pay-line { font-size: 13px; line-height: 1.6; }
    .pay-start { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
    .pay-rule { display: flex; justify-content: space-between; gap: 8px; align-items: center; }
    .pay-sub { color: var(--muted); font-size: 12px; }
    .pay-test > summary { cursor: pointer; font-size: 12px; color: var(--muted); user-select: none; }
    .pay-test > summary:hover { color: var(--fg); }
    .pay-test[open] > summary { margin-bottom: 4px; }
    .pay-group { margin-top: 8px; }
    .pay-select { padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: var(--fg); font-size: 12px; }`;

// Browser code (ES5). Uses COMPANY_ID.
export const PAYMENTS_SCRIPT = String.raw`
    var PAYMENT_COUNTRIES = ${JSON.stringify(PAYMENT_COUNTRIES)};
    var PAY_ZERO_DECIMAL = ["bif","clp","djf","gnf","jpy","kmf","krw","mga","pyg","rwf","ugx","vnd","vuv","xaf","xof","xpf"];
    function payEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function payMoney(amount, currency) {
      var cur = String(currency || '').toLowerCase();
      var value = PAY_ZERO_DECIMAL.indexOf(cur) >= 0 ? amount : amount / 100;
      try { return new Intl.NumberFormat('en', { style: 'currency', currency: cur.toUpperCase() }).format(value); }
      catch (e) { return value.toFixed(2) + ' ' + cur.toUpperCase(); }
    }
    function payStatus(p) {
      var test = p.test.state === 'ready' ? 'Ready' : p.test.state === 'setting_up' ? 'Setting up' : 'Not used yet';
      if (!p.liveEnabled) return { test: test, live: 'Coming soon', start: '' };
      if (p.live.state === 'ready')
        return p.live.due.length ? { test: test, live: 'Live · Stripe needs details', start: 'continue' } : { test: test, live: p.live.payoutsEnabled ? 'Live' : 'Live · Payouts paused', start: '' };
      if (p.live.state === 'none') return { test: test, live: 'Not set up', start: 'new' };
      return p.live.detailsSubmitted ? { test: test, live: 'Stripe is checking', start: '' } : { test: test, live: 'Verification not finished', start: 'continue' };
    }
    function payRevenueLine(r) {
      return payEsc(payMoney(r.gross, r.currency)) + ' paid (' + r.payments + ') · ' + payEsc(payMoney(r.refunds, r.currency)) + ' refunded'
        + (r.disputes ? ' · ' + payEsc(payMoney(r.disputes, r.currency)) + ' lost in disputes' : '')
        + ' · ' + payEsc(payMoney(r.fee, r.currency)) + ' OpenPolsia fee' + (r.feeEstimated ? ' (about 20%)' : '')
        + ' · <strong>' + payEsc(payMoney(r.net, r.currency)) + ' for you</strong>';
    }
    function renderPayments(p) {
      if (!p) return '';
      var s = payStatus(p);
      var start = s.start === 'new'
        ? '<div class="pay-start"><select id="pay-country" class="pay-select" aria-label="Country of your business"><option value="">Choose your country</option>' + PAYMENT_COUNTRIES.map(function(c) { return '<option value="' + c[0] + '">' + payEsc(c[1]) + '</option>'; }).join('')
          + '</select><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">Take payments live</button></div>'
          + '<div class="item-meta">About 5 minutes with Stripe: your details and bank account. The country can\'t change later. OpenPolsia keeps about 20% of each payment.</div><div class="card-error" id="pay-error" style="display:none"></div>'
        : s.start === 'continue'
          ? '<div class="pay-start"><button type="button" class="card-btn card-btn-primary" onclick="paymentsGoLive(this)">Continue with Stripe</button></div><div class="card-error" id="pay-error" style="display:none"></div>'
          : '';
      var live = p.liveEnabled && p.live.state === 'ready';
      function revenueBlock(title, lines, cls) {
        if (!lines.length) return '';
        return '<div class="' + (cls || 'section-item') + '"><div class="pay-title">' + title + '</div>' + lines.map(function(r) {
          return '<div class="pay-line">' + payRevenueLine(r) + '</div>';
        }).join('') + '</div>';
      }
      function recentBlock(list, marked, cls) {
        if (!list.length) return '';
        return '<div class="' + (cls || 'section-item') + '"><div class="pay-title">Recent payments</div>' + list.slice(0, ${RECENT_SHOWN}).map(function(r) {
          return '<div class="pay-line">' + payEsc(payMoney(r.amount, r.currency)) + (r.description ? ' · ' + payEsc(r.description) : '') + (marked && r.mode === 'test' ? ' · test' : '')
            + (r.refunded ? ' · ' + payEsc(payMoney(r.refunded, r.currency)) + ' refunded' : '') + ' · <span class="local-time" data-at="' + payEsc(r.at) + '">' + payEsc(String(r.at).slice(0, 10)) + '</span></div>';
        }).join('') + '</div>';
      }
      function ofMode(m) { return p.recent.filter(function(r) { return r.mode === m; }); }
      var status = live
        ? '<div class="pay-row"><span>Payments</span><span>' + s.live + '</span></div>'
        : '<div class="pay-row"><span>Test mode</span><span>' + s.test + '</span></div><div class="pay-row"><span>Live payments</span><span>' + s.live + '</span></div>';
      var revenue = live ? revenueBlock('Revenue', p.revenue.live) : revenueBlock('Revenue', p.revenue.live) + revenueBlock('Test revenue (no real money)', p.revenue.test);
      var recent = recentBlock(live ? ofMode('live') : p.recent, !live);
      var testFold = live
        ? '<details class="section-item pay-test"><summary>Test mode</summary><div class="pay-row"><span>Account</span><span>' + s.test + '</span></div>'
          + revenueBlock('Revenue (no real money)', p.revenue.test, 'pay-group') + recentBlock(ofMode('test'), false, 'pay-group') + '</details>'
        : '';
      function ruleList(title, list, button, fn) {
        if (!list || !list.length) return '';
        return '<div class="section-item"><div class="pay-title">' + title + '</div>' + list.map(function(r) {
          var refused = fn === 'paymentsAllow';
          return '<div class="pay-line pay-rule"><span><strong>' + payEsc(r.app) + '</strong> may ' + (refused ? 'not ' : '') + payEsc(r.allows)
            + (refused ? ' (until ' + payEsc(payDay(r.at)) + ')' : '') + ' <span class="pay-sub">' + payEsc(r.request) + '</span></span>'
            + '<button type="button" class="card-btn" onclick="' + fn + '(this, ' + payEsc(JSON.stringify(r.id)) + ')">' + button + '</button></div>';
        }).join('') + '</div>';
      }
      var rules = ruleList('Allowed for apps', p.rules, 'Revoke', 'paymentsRevoke') + ruleList('Refused for apps', p.refused, 'Allow', 'paymentsAllow');
      return '<div class="payments-card" data-company="' + payEsc(COMPANY_ID) + '">'
        + '<div class="section-item">' + status + start + '</div>' + revenue + recent + rules + testFold + '</div>';
    }
    function payDay(iso) {
      return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    }
    function paymentsRule(btn, url) {
      btn.disabled = true;
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: '{}' })
        .then(function(r) { return r.json(); })
        .then(function() { refreshDashboard(); })
        .catch(function() { btn.disabled = false; });
    }
    function paymentsRevoke(btn, id) {
      if (!COMPANY_ID || !confirm('Stop allowing this? The app gets "approval required" for it again.')) return;
      paymentsRule(btn, '/api/company/' + COMPANY_ID + '/stripe/rules/' + encodeURIComponent(id) + '/revoke');
    }
    function paymentsAllow(btn, id) {
      if (!COMPANY_ID || !confirm('Allow this for the app, for every customer, until you revoke it?')) return;
      paymentsRule(btn, '/api/company/' + COMPANY_ID + '/stripe/refusals/' + encodeURIComponent(id) + '/allow');
    }
    function paymentsGoLive(btn) {
      var sel = document.getElementById('pay-country');
      var err = document.getElementById('pay-error');
      if (!COMPANY_ID) return;
      var country = sel ? sel.value : '';
      if (sel) {
        if (!country) { if (err) { err.textContent = 'Choose the country of your business first.'; err.style.display = ''; } return; }
        var name = sel.options[sel.selectedIndex].text;
        if (!confirm('Your business is in ' + name + '. This can\'t be changed later. Continue to Stripe?')) return;
      }
      btn.disabled = true;
      if (err) err.style.display = 'none';
      fetch('/api/company/' + COMPANY_ID + '/stripe/onboard', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify(country ? { country: country } : {})
      }).then(function(r) { return r.json(); }).then(function(j) {
        if (j && typeof j.url === 'string' && /^https:\/\/connect\.stripe\.com\//.test(j.url)) { window.location.href = j.url; return; }
        btn.disabled = false;
        if (err) { err.textContent = (j && j.error) || 'Something went wrong, please try again.'; err.style.display = ''; }
      }).catch(function() { btn.disabled = false; if (err) { err.textContent = 'Network error, please try again.'; err.style.display = ''; } });
    }
`;
