import { walletOverview } from "../../capabilities/payments/wallet";
import { escapeHtml as esc, type Env } from "../types";
import { usd } from "../monitor";
import { PLAN_UNIT_CENTS, planPriceCheck, subscriptionStats, type PlanPriceCheck } from "../../capabilities/payments/stripe";
import { stripeTaxOn } from "../../capabilities/payments/stripe-tax";
import { notEvalCompany, notEvalUser } from "../evals";
import { mailDomainCount } from "../../capabilities/email/mail-domain";
import { reconcileReport, RECONCILE } from "../usage-reconcile";
import { USAGE_METRICS, usageCost, type UsageMetric } from "../usage";
import { connectWebhookHealth, feeReturnProblems, moneyText, type WebhookHealth, type FeeReturnProblem } from "../../capabilities/payments/stripe-connect";
import { feeRebateProblems, type FeeMonthProblem } from "../../capabilities/payments/stripe-fee-rebates";
import { feeFlatFrom, feeFlatFromProblem, feeOverRate, percentText, FEE_BPS, type FeeOverRate } from "../../capabilities/payments/fee";
import { mcpMetrics } from "../../mcp/mcp";
import { trialMetrics } from "../../mcp/mcp-trial";
import { signupSources, type SignupSourceReport } from "../signup-source";
import { sourceFunnel, type FunnelCounts, type SourceFunnelReport } from "../source-funnel";
import { START_STEPS, startFunnel, type StartFunnelReport, type StartStepName } from "../start-flow";
import { FUNNEL_WEEKS, IDEAS_STEPS, ideasFunnel, type IdeasFunnel, type IdeasFunnelRow } from "../ideas/funnel";
import { startBuilds, type StartBuild } from "../start-build";
import { trialFunnel, type TrialFunnelReport, type TrialFunnelRow } from "../trial-funnel";
import { retentionReport, type RetentionReport } from "../retention";
import { countryReport, type CountryCounts, type CountryReport } from "../founder-country";
import { gapReport, type GapReport, type GapRow } from "../business-fit";
import { skillUseReport, type SkillUseRow } from "../../mcp/mcp-skill-use";

// Customers' numbers leave out eval companies and eval users (evals.ts);
// admin runs (admin_*: the company AI's support runs, admin images) and
// everything eval companies cost show as their own column. Total cost and
// margin include them (it is money spent). The company AI's past runs (chat,
// task, parallel_*) stay in the cost of their weeks.
const CUSTOMER_USAGE = notEvalCompany("company_id");
const CUSTOMER_USAGE_U = notEvalCompany("u.company_id");
const ADMIN_OR_EVAL = `(kind LIKE 'admin%' OR NOT ${CUSTOMER_USAGE})`;

// Revenue vs cost, for the owner only. Usage and revenue are recorded by
// metrics.ts from the moment that code was deployed; older data isn't here.


/** Warnings about Stripe Connect's webhook endpoints: a mode with connected
 *  accounts but no endpoint gets no payment events (revenue, refunds,
 *  disputes, apps' webhooks), and the last failure to make one in Stripe's
 *  words. Empty when all is well. */
export function webhookWarningsHTML(health: WebhookHealth[]): string {
  const accounts = (h: WebhookHealth) => `${h.accounts} connected account${h.accounts === 1 ? "" : "s"}`;
  const lines = health
    .filter((h) => h.state === "missing" || h.state === "failing" || (h.lastError && h.state !== "ok"))
    .map((h) => {
      const head =
        h.state === "failing"
          ? `<strong>The Stripe Connect webhook endpoint for ${esc(h.mode)} mode is broken</strong> (gone, disabled or at another address, and making it again failed; ${accounts(h)}): ${esc(h.mode)} payment events may not reach OpenPolsia`
          : `<strong>No Stripe Connect webhook endpoint for ${esc(h.mode)} mode</strong> while ${accounts(h)} exist${h.accounts === 1 ? "s" : ""}: no ${esc(h.mode)} payment events reach OpenPolsia`;
      const last = h.lastError
        ? ` Last attempt to make it (${esc(String(h.lastError.at).slice(0, 16).replace("T", " "))} UTC), in Stripe's words: ${esc(h.lastError.message)}`
        : " No failure recorded yet; the 15-minute cron tries again.";
      return `<p>${head} (stripeStatus reads recent charges from Stripe instead).${last}</p>`;
    });
  return lines.length ? `<div class="warn">${lines.join("")}</div>` : "";
}

/** Refunds that failed or were canceled after OpenPolsia's fee on them
 *  went back: the company keeps that part of the fee unless it is taken
 *  back by hand (nothing does it by itself). */
export function feeReturnWarningsHTML(rows: FeeReturnProblem[]): string {
  if (!rows.length) return "";
  const items = rows
    .map(
      (r) =>
        `<li>${esc(r.mode)} · company ${esc(r.company_id)} · refund ${esc(r.refund_id)} (charge ${esc(r.charge_id)}) ${esc(r.status)} · ${
          r.by_stripe ? "fee returned by Stripe (refund made through the API)" : r.returned === null ? "maybe returned by the monthly check (a month that is over)" : `${esc(moneyText(Number(r.returned) || 0, r.currency || ""))} returned by OpenPolsia`
        } · ${esc(String(r.at).slice(0, 16).replace("T", " "))} UTC</li>`
    )
    .join("");
  return `<div class="warn"><p><strong>Fees returned for refunds that didn't go through</strong> (not taken back by themselves):</p><ul>${items}</ul></div>`;
}

/** The pricing switch's preconditions (TODO.md): the $20 price behind
 *  STRIPE_PRICE_COMPANY (exclusive of tax), and FEE_FLAT_FROM when set. */
export function pricingWarningsHTML(o: { price: PlanPriceCheck | null; priceConfigured: boolean; flatProblem: string | null; tax: boolean }): string {
  const lines: string[] = [];
  if (o.priceConfigured && !o.price) lines.push("The Company plan's price (STRIPE_PRICE_COMPANY) couldn't be read from Stripe.");
  if (o.price && o.price.monthlyUsdCents !== PLAN_UNIT_CENTS)
    lines.push(`STRIPE_PRICE_COMPANY (${esc(o.price.id)}) is ${o.price.monthlyUsdCents === null ? "not a monthly USD price" : esc(usd(o.price.monthlyUsdCents / 100))} a month, not $20: checkouts charge that, and /pricing and the AI say it.`);
  if (o.price && o.price.taxBehavior !== "exclusive")
    lines.push(`STRIPE_PRICE_COMPANY's tax behavior is ${esc(o.price.taxBehavior || "unspecified")}, not exclusive${o.tax ? ": the plan's Checkout goes without VAT until it is" : " (needed before STRIPE_TAX goes on)"}.`);
  if (o.flatProblem) lines.push(`${esc(o.flatProblem)}: the brackets still apply, and the pages say them.`);
  return lines.length ? `<div class="warn"><p><strong>Pricing switch</strong>:</p><ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul></div>` : "";
}

/** Payments from the flat fee's start where Stripe took more than the
 *  company's rate (fee.ts feeOverRate): Stripe's Platform pricing rule, or
 *  a deal's rule for that account, isn't set right. */
export function feeOverRateWarningsHTML(rows: FeeOverRate[]): string {
  if (!rows.length) return "";
  const items = rows
    .map((r) => `<li>${esc(r.mode)} · company ${esc(r.company_id)} · ${Number(r.payments) || 0} payment${Number(r.payments) === 1 ? "" : "s"} · ${esc(moneyText(Number(r.over) || 0, r.currency || ""))} above the rate · last ${esc(String(r.last || "").slice(0, 16).replace("T", " "))} UTC</li>`)
    .join("");
  return `<div class="warn"><p><strong>Stripe took more than the fee</strong> (${esc(percentText(FEE_BPS))} of each payment, at least €0.30, or the company's own rate; the last 30 days): set Stripe's Platform pricing rule (or the account's rule) right. The monthly check gives the difference back after the month:</p><ul>${items}</ul></div>`;
}

/** Months whose fee check (the refund above the brackets) failed: tried
 *  again every 6 hours. */
export function feeRebateWarningsHTML(rows: FeeMonthProblem[]): string {
  if (!rows.length) return "";
  const items = rows
    .map((r) => `<li>${esc(r.mode)} · ${esc(r.month)} · company ${esc(r.company_id)} · ${esc(String(r.error || "").slice(0, 200))} · ${esc(String(r.checked_at || "").slice(0, 16).replace("T", " "))} UTC</li>`)
    .join("");
  return `<div class="warn"><p><strong>Monthly fee refunds to look at</strong> (failed ones are tried again every 6 hours):</p><ul>${items}</ul></div>`;
}

const cents = (n: number | null | undefined) => {
  const v = Number(n) || 0;
  return Math.abs(v) >= 0.01 || v === 0 ? "$" + v.toFixed(2) : "$" + v.toFixed(4);
};
const num = (n: number) => (Math.abs(n) >= 100 ? Math.round(n).toLocaleString("en-US") : String(Math.round(n * 100) / 100));
const drift = (ours: number, cloud: number) => (ours > 0 ? `${cloud >= ours ? "+" : ""}${Math.round(((cloud - ours) / ours) * 100)}%` : cloud > 0 ? "new" : "–");

/** Apps' cost by OpenPolsia's count against Cloudflare's own numbers
 *  (usage-reconcile.ts): the last runs, per company (complete days of this
 *  month; later days apart, as a signal), per metric, and what couldn't be
 *  tied to a company. */
function reconcileSection(r: Awaited<ReturnType<typeof reconcileReport>> | null, raiseOn: boolean, enforceOn: boolean): string {
  const head = `<h2>Apps' cost: OpenPolsia vs Cloudflare</h2>
<p class="note">Once a day (07:00 UTC) Cloudflare's GraphQL numbers for every app Durable Object (requests, active time, rows read and written, WebSocket messages) are compared with what OpenPolsia counted, per company and UTC day. Days count once complete at Cloudflare (${RECONCILE.settleMs / 3600_000} hours after they end); later days are only a signal. Budget stop: ${enforceOn ? "counts the higher of the two (RECONCILE_ENFORCE)" : "OpenPolsia's numbers only; Cloudflare's are recorded here (RECONCILE_ENFORCE isn't \"true\")"}. Override per company: POST /admin/api/company/:id/usage/cloud {month, ignore} and /usage/budget {usd, force}. Flagged: Cloudflare's cost over ours by more than ${Math.round((RECONCILE.flagRatio - 1) * 100)}% and $${RECONCILE.flagUsd}. Included amounts above the plan's, and wallet spending above it (wallet.ts): ${raiseOn ? "allowed (RECONCILE_OK)" : "not yet (RECONCILE_OK isn't \"true\"): paid companies stop at the included amount"}. Run now: POST /admin/api/usage/reconcile.</p>`;
  if (!r) return head + '<p class="note">Not available (the report failed: see the logs).</p>';
  const last = r.runs[0];
  const runs = r.runs
    .map(
      (x: any) =>
        `<tr><td>${esc(String(x.started_at).slice(0, 16).replace("T", " "))}</td><td>${esc(x.trigger)}</td><td>${x.ok ? (x.error ? `ok <small>(${esc(String(x.error).slice(0, 120))} ${esc((x.details?.failedCompanies || []).slice(0, 5).join(", "))})</small>` : "ok") : `<span style="color:#b00020">${x.partial ? "partial: " : ""}${esc(String(x.error || "failed").slice(0, 160))}</span>`}</td><td>${esc(x.settled_through || "")}</td><td>${x.companies ?? 0}</td><td>${x.flagged ?? 0}</td><td>${x.details?.sampleInterval > 1 ? `1 in ${num(x.details.sampleInterval)}` : "no"}</td></tr>`
    )
    .join("");
  const companies = r.perCompany
    .map(
      (c: any) =>
        `<tr${c.flagged ? ' style="color:#b00020;font-weight:600"' : ""}><td>${esc(c.name || c.company_id)}${c.flagged ? " (flagged)" : ""}</td><td>${esc(c.through || "–")}</td><td>${cents(c.ours)}</td><td>${cents(c.cloud)}</td><td>${drift(Number(c.ours) || 0, Number(c.cloud) || 0)}</td><td>${cents(c.recent_ours)} / ${cents(c.recent_cloud)}</td></tr>`
    )
    .join("");
  const metrics = r.perMetric
    .map((m: any) => {
      const label = m.metric === "cost_usd" ? "Cost (USD)" : USAGE_METRICS[m.metric as UsageMetric] || m.metric;
      const fmt = m.metric === "cost_usd" ? cents : num;
      return `<tr><td>${esc(label)}${m.settled ? "" : " <small>(recent, signal)</small>"}</td><td>${fmt(Number(m.ours) || 0)}</td><td>${fmt(Number(m.cloud) || 0)}</td><td>${drift(Number(m.ours) || 0, Number(m.cloud) || 0)}</td></tr>`;
    })
    .join("");
  const failing = (r.failing || [])
    .map((f: any) => `<tr style="color:#b00020"><td>${esc(f.name || f.company_id)}</td><td>${f.failed_runs}</td><td>${esc(f.told_through || "never")}</td><td>${esc(String(f.last_error || "").slice(0, 120))}</td></tr>`)
    .join("");
  const d = last?.details || {};
  const storage = Array.isArray(d.storage) && d.storage.length ? d.storage[d.storage.length - 1] : null;
  const unmapped = d.unmapped && d.unmapped.objects
    ? `<p class="note">Not tied to a company (objects of deleted companies, or unknown): ${d.unmapped.objects} objects, ${cents(d.unmapped.usd ?? usageCost(d.unmapped.amounts || {}).total)} over the last run's days.</p>`
    : "";
  return `${head}
<div class="box"><table><thead><tr><th>Run</th><th>By</th><th>Result</th><th>Complete through</th><th>Companies</th><th>Flagged</th><th>Sampled</th></tr></thead><tbody>${runs || '<tr><td colspan="7">No run yet</td></tr>'}</tbody></table></div>
${failing ? `<h2>Not told 2 or more runs in a row</h2>
<p class="note">Their company DO didn't take Cloudflare's numbers (also after a retry at the end of each run); runs redo days from their last told day until they do.</p>
<div class="box"><table><thead><tr><th>Company</th><th>Runs</th><th>Told through</th><th>Last error</th></tr></thead><tbody>${failing}</tbody></table></div>` : ""}
<h2>Per company, ${esc(r.month)}</h2>
<p class="note">Complete days only; the last column is the days since (OpenPolsia / Cloudflare), a signal. Top 30 by how much more Cloudflare counted.</p>
<div class="box"><table><thead><tr><th>Company</th><th>Through</th><th>OpenPolsia</th><th>Cloudflare</th><th>Drift</th><th>Recent</th></tr></thead><tbody>${companies || '<tr><td colspan="6">No data yet</td></tr>'}</tbody></table></div>
<h2>Per metric, ${esc(r.month)}</h2>
<div class="box"><table><thead><tr><th>Metric</th><th>OpenPolsia</th><th>Cloudflare</th><th>Drift</th></tr></thead><tbody>${metrics || '<tr><td colspan="4">No data yet</td></tr>'}</tbody></table></div>
${unmapped}${storage ? `<p class="note">Stored in all apps' Durable Objects on ${esc(storage.day)}: ${(storage.bytes / 1e9).toFixed(3)} GB (Cloudflare has no size per object, so storage isn't compared per company).</p>` : ""}`;
}

/** The usage wallets (wallet.ts): totals, this month by kind, the last
 *  ledger rows. Read-only; adjustments: POST /admin/api/wallet/:user/adjust. */
export function walletSection(w: Awaited<ReturnType<typeof walletOverview>> | null): string {
  const head = `<h2>Usage wallets</h2>`;
  if (!w) return head + '<p class="note">Not available (migration 0055 not applied, or the query failed).</p>';
  const kinds = w.thisMonth.map((k) => `<tr><td>${esc(k.kind)}</td><td>${k.n}</td><td>${usd(k.usd)}</td></tr>`).join("");
  const rows = w.recent
    .map((r) => `<tr><td>${esc(r.at.slice(0, 16).replace("T", " "))}</td><td>${esc(r.email || "")}</td><td>${esc(r.kind)}</td><td>${esc(r.company || "")}</td><td>${(Math.round(r.usd * 100) / 100).toFixed(2)}</td></tr>`)
    .join("");
  return `${head}
<div class="kpis"><div class="kpi">Wallets<b>${w.wallets}</b></div><div class="kpi">Balance (all)<b>${usd(w.balanceUsd)}</b></div><div class="kpi">Held by companies<b>${usd(w.heldUsd)}</b></div></div>
<p class="note">Prepaid credit is a liability until spent. JSON: /admin/api/wallets, /admin/api/wallet/:user (id or email); adjust: POST /admin/api/wallet/:user/adjust {usd, reason}.</p>
<div class="box"><table><thead><tr><th>This month</th><th>Rows</th><th>USD</th></tr></thead><tbody>${kinds || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>At</th><th>User</th><th>Kind</th><th>Company</th><th>USD</th></tr></thead><tbody>${rows || '<tr><td colspan="5">None yet</td></tr>'}</tbody></table></div>`;
}

/** Outside agents over MCP (mcp.ts): tools/call per day and tool, and
 *  grants made and revoked per day (last 30 days). */
function mcpSection(m: Awaited<ReturnType<typeof mcpMetrics>> | null): string {
  const head = `<h2>MCP (last 30 days)</h2>`;
  if (!m) return head + '<p class="note">Not available (migration 0038 not applied, or the query failed).</p>';
  const calls = m.calls
    .map((r) => `<tr><td>${esc(r.day)}</td><td>${esc(r.tool)}</td><td>${r.calls}</td><td>${r.errors}</td></tr>`)
    .join("");
  const grants = m.grants.map((g) => `<tr><td>${esc(g.day)}</td><td>${g.made}</td><td>${g.revoked}</td></tr>`).join("");
  const failures = (m.failures || [])
    .map((f) => `<tr><td>${esc(f.tool)}</td><td>${esc(f.error || "(no text: before 8 Dec)")}</td><td>${f.n}</td><td>${f.companies}</td><td>${esc(String(f.last).slice(0, 16))}</td></tr>`)
    .join("");
  return `${head}
<h3>Failed calls, last 7 days (eval runs left out)</h3>
<div class="box"><table><thead><tr><th>Tool</th><th>Error</th><th>Calls</th><th>Companies</th><th>Last</th></tr></thead><tbody>${failures || '<tr><td colspan="5">None</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Tool</th><th>Calls</th><th>Errors</th></tr></thead><tbody>${calls || '<tr><td colspan="4">No calls yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Grants made</th><th>Revoked</th></tr></thead><tbody>${grants || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>`;
}

/** Agent trials (mcp-trial.ts): started, claimed and expired a day, and by
 *  ref and client (last 30 days). */
function trialSection(m: Awaited<ReturnType<typeof trialMetrics>> | null): string {
  const head = `<h2>Agent trials (last 30 days)</h2>`;
  if (!m) return head + '<p class="note">Not available (migration 0061 not applied, or the query failed).</p>';
  const days = m.days.map((d) => `<tr><td>${esc(d.day)}</td><td>${d.started}</td><td>${d.claimed}</td><td>${d.expired}</td></tr>`).join("");
  const sources = m.sources.map((s) => `<tr><td>${esc(s.ref)}</td><td>${esc(s.client)}</td><td>${s.started}</td><td>${s.claimed}</td></tr>`).join("");
  return `${head}
<div class="box"><table><thead><tr><th>Day</th><th>Started</th><th>Claimed</th><th>Expired</th></tr></thead><tbody>${days || '<tr><td colspan="4">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Ref</th><th>Client</th><th>Started</th><th>Claimed</th></tr></thead><tbody>${sources || '<tr><td colspan="4">None yet</td></tr>'}</tbody></table></div>`;
}

/** Sign-ups per source (signup-source.ts): the last 30 days in all, then
 *  per day. */
export function signupSourcesSection(r: SignupSourceReport | null): string {
  const head = `<h2>Sign-ups by source (last 30 days)</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0046 not applied, or the query failed).</p>';
  const totals = r.bySource.map((s) => `<tr><td>${esc(s.source)}</td><td>${s.signups}</td></tr>`).join("");
  const days = r.perDay.map((d) => `<tr><td>${esc(d.day)}</td><td>${esc(d.source)}</td><td>${d.signups}</td></tr>`).join("");
  return `${head}
<p class="note">${r.total} sign-ups · polsia-related ${r.polsiaRelated} · unknown (before tracking) ${r.unknown}. JSON: /admin/api/signup-sources</p>
<div class="box"><table><thead><tr><th>Source</th><th>Sign-ups</th></tr></thead><tbody>${totals || '<tr><td colspan="2">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Source</th><th>Sign-ups</th></tr></thead><tbody>${days || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>`;
}

const START_WORDS: Record<StartStepName, [name: string, title: string]> = {
  seen: ["Page seen", "The landing page opened, not from one of our own pages. Views, not people; bots left out"],
  start: ["Get started", "A browser's first time on /start in 7 days"],
  choice: ["Choice", "New company, surprise me or grow mine"],
  signin: ["Sign-in", "Google, Microsoft or an email link asked for"],
  signedUp: ["Signed up", "A new account that came through /start"],
  ai: ["AI chosen", "People, once each"],
  install: ["Install", "The install button or Copy clicked"],
  connected: ["Connected", "The AI has access"],
  firstCall: ["Asked", "Asked something: the AI's first tool call (kept 30 days)"],
  built: ["Built", "Built something: a company made or changed, files written, or a deploy (kept 30 days)"]
};

/** Daily ideas (ideas/funnel.ts): by the week of connecting, then by AI */
export function ideasFunnelSection(r: IdeasFunnel | null): string {
  const head = `<h2>Daily ideas</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0126 or 0128 not applied, or the query failed).</p>';
  const ths = IDEAS_STEPS.map(([, label, title]) => `<th title="${esc(title)}">${label}</th>`).join("");
  const table = (first: string, rows: IdeasFunnelRow[]) =>
    `<div class="box"><table><thead><tr><th>${first}</th>${ths}</tr></thead><tbody>${
      rows.map((w) => `<tr><td>${esc(w.name)}</td>${IDEAS_STEPS.map(([k]) => `<td>${w[k]}${k !== "connected" && w[k] ? ` <small>${Math.round((100 * w[k]) / w.connected)}%</small>` : ""}</td>`).join("")}</tr>`).join("") ||
      `<tr><td colspan="${IDEAS_STEPS.length + 1}">None yet</td></tr>`
    }</tbody></table></div>`;
  return `${head}
<div class="kpis"><div class="kpi">On today<b>${r.onToday}</b></div></div>
<p class="note">Founders, by the week and the AI of their first connection, last ${FUNNEL_WEEKS} weeks. Only runs of the routine itself count, not ideas asked for in a chat.</p>
${table("Week of", r.weeks)}
${table("AI", r.byAi)}`;
}

/** The start flow, landing page to first tool call (start-flow.ts): in all
 *  and per day, then per AI. */
export function startFunnelSection(r: StartFunnelReport | null): string {
  const head = `<h2>Landing page to connected (last ${r ? r.days : 30} days)</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0118 not applied, or the query failed).</p>';
  const ths = START_STEPS.map((s) => `<th title="${esc(START_WORDS[s][1])}">${START_WORDS[s][0]}</th>`).join("");
  const all = START_STEPS.map((s, i) => {
    const before = i ? r.total[START_STEPS[i - 1]] : 0;
    return `<td>${r.total[s]}${before ? ` <small>${Math.round((100 * r.total[s]) / before)}%</small>` : ""}</td>`;
  }).join("");
  const days = r.perDay.map((d) => `<tr><td>${esc(d.day)}</td>${START_STEPS.map((s) => `<td>${d[s]}</td>`).join("")}</tr>`).join("");
  const ais = r.byAi.map((a) => `<tr><td>${esc(a.ai)}</td><td>${a.chosen}</td><td>${a.install}</td><td>${a.connected}</td><td>${a.firstCall}</td><td>${a.built}</td></tr>`).join("");
  return `${head}
<p class="note">${r.details.map((d) => `${esc(d.detail)} ${d.n}`).join(" · ") || "No choices yet"}.${r.langs.length ? ` Seen → signed up per language: ${r.langs.map((l) => `${esc(l.lang)} ${l.seen} → ${l.signedUp}`).join(" · ")}.` : ""} JSON: /admin/api/start-funnel</p>
<div class="box"><table><thead><tr><th>Day</th>${ths}</tr></thead><tbody><tr><td><strong>All</strong></td>${all}</tr>${days}</tbody></table></div>
<div class="box"><table><thead><tr><th>AI</th><th>Chosen</th><th>Install</th><th>Connected</th><th>Asked</th><th>Built</th></tr></thead><tbody>${ais || '<tr><td colspan="6">None yet</td></tr>'}</tbody></table></div>`;
}

/** "Jan builds your first version" (start-build.ts): the companies Jan is in,
 *  the ones waiting first; nothing while there are none. */
export function startBuildsSection(rows: StartBuild[]): string {
  if (!rows.length) return "";
  const trs = rows
    .map(
      (r) =>
        `<tr><td>${esc(r.since.slice(0, 16).replace("T", " "))}</td><td>${esc(r.line || r.name)}</td><td>${esc(r.founder)}</td><td>${esc(r.method)}</td><td>${esc(r.lang)}</td><td>${r.readyAt ? `ready ${esc(r.readyAt.slice(0, 10))} <button onclick="buildSeen(this,'${esc(r.id)}')">Put live: they asked</button>` : `due ${esc(r.due)} <button onclick="buildReady(this,'${esc(r.id)}')">Ready: email them</button>`}</td><td><button onclick="buildClaude(this,'${esc(r.id)}')">Copy for Terminal</button><details><summary>First message</summary><pre style="white-space:pre-wrap">${esc(r.message)}</pre></details></td></tr>`
    )
    .join("");
  return `<h2 id="builds">Jan builds their first version</h2>
<div class="box"><table><thead><tr><th>Since (UTC)</th><th>Business</th><th>Founder</th><th>Method</th><th>Language</th><th>State</th><th>For Claude</th></tr></thead><tbody>${trs}</tbody></table></div>
<script>async function buildDo(b,id,what,done,body){b.disabled=true;const r=await fetch('/admin/api/start-builds/'+id+'/'+what,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});const j=await r.json().catch(()=>({}));b.replaceWith(r.ok?done:(j.error||'Failed'))}
const buildReady=(b,id)=>buildDo(b,id,'ready','ready, emailed')
async function buildSeen(b,id){b.disabled=true;const r=await fetch('/admin/api/start-builds/'+id+'/preview');const j=await r.json().catch(()=>({}));if(!r.ok)return b.replaceWith(j.error||'Failed');
const a=document.createElement('a'),l=document.createElement('button');a.href=j.url;a.target='_blank';a.rel='noopener noreferrer';a.textContent='Preview';l.textContent='Put this live';l.onclick=()=>buildDo(l,id,'live','live',{version:j.version});b.replaceWith(a,' ',l)}
async function buildClaude(b,id){const r=await fetch('/admin/api/start-builds/'+id+'/claude',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const j=await r.json().catch(()=>({}));try{if(!r.ok)throw 0;await navigator.clipboard.writeText(j.script);b.textContent='Copied. In Terminal: bash <(pbpaste)'}catch{b.textContent=j.error||'Not copied: click again'}}</script>`;
}

const FUNNEL_HEAD = `<th title="First MCP connection in the period">Connected</th><th title="Has a company">Company</th><th title="An app promoted to live">Live</th><th title="A live app took a form post or POST /signup">Sign-up</th><th title="A live Stripe payment through the company">Sale</th><th title="A tool call 7–14 days after connecting / founders past day 14">Wk 2</th>`;

/** One funnel's cells: counts, the share of connected in small. */
export function funnelCells(c: FunnelCounts): string {
  const p = (n: number) => `${n}${c.connected ? ` <small>${Math.round((100 * n) / c.connected)}%</small>` : ""}`;
  return `<td>${c.connected}</td><td>${p(c.company)}</td><td>${p(c.live)}</td><td>${p(c.signup)}</td><td>${p(c.sale)}</td><td>${c.week2Eligible ? `${c.week2}/${c.week2Eligible}` : "–"}</td>`;
}

/** The funnel per source (source-funnel.ts): per source and brand, then
 *  per week. Counts only. */
export function sourceFunnelSection(r: SourceFunnelReport | null): string {
  const head = `<h2>Funnel by source (${r ? r.days : 30} days)</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const sources = r.bySource.map((s) => `<tr><td>${esc(s.source)}</td><td>${esc(s.brand)}</td>${funnelCells(s)}</tr>`).join("");
  const weeks = r.byWeek.map((w) => `<tr><td>${esc(w.week)}</td><td>${esc(w.source)}</td>${funnelCells(w)}</tr>`).join("");
  return `${head}
${r.companiesUnread ? `<p class="note">${r.companiesUnread} companies not read: Live and Sign-up may be low.</p>` : ""}
<div class="box"><table><thead><tr><th>Source</th><th>Brand</th>${FUNNEL_HEAD}</tr></thead><tbody>${sources || '<tr><td colspan="8">None yet</td></tr>'}${sources ? `<tr><td><strong>All</strong></td><td></td>${funnelCells(r.total)}</tr>` : ""}</tbody></table></div>
<div class="box"><table><thead><tr><th>Week of</th><th>Source</th>${FUNNEL_HEAD}</tr></thead><tbody>${weeks || '<tr><td colspan="8">None yet</td></tr>'}</tbody></table></div>`;
}

const TRIAL_HEAD = `<th title="First MCP connection in the period">Connected</th><th title="An app put live (promoteApp)">Site live</th><th title="A tool answered with a paywall">Paywall</th><th title="Opened the trial link or got a Checkout link">Trial link</th><th title="Stripe Checkout done, trialing">Trial</th><th title="A paid subscription invoice">Paid</th><th title="The subscription ended before a paid invoice">Trial cancelled</th>`;

/** One trial-funnel row: counts, each step's share of the step before in small. */
export function trialCells(c: TrialFunnelRow): string {
  const p = (n: number, r: number | null) => `${n}${r === null ? "" : ` <small>${Math.round(r * 100)}%</small>`}`;
  return `<td>${c.connected}</td><td>${p(c.siteLive, c.rates.siteLive)}</td><td>${p(c.paywall, c.rates.paywall)}</td><td>${c.checkout}</td><td>${p(c.trialStarted, c.rates.trialStarted)}</td><td>${p(c.paid, c.rates.paid)}</td><td>${c.trialCancelled}</td>`;
}

/** The free -> trial -> paid funnel (trial-funnel.ts): per ?ref and per
 *  client, median times, paywalls and the trials' outcome. Counts only. */
export function trialFunnelSection(r: TrialFunnelReport | null): string {
  const head = `<h2>Free → trial → paid (${r ? r.days : 30} days)</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0063 not applied, or the query failed).</p>';
  const h = (x: number | null) => (x === null ? "–" : x < 48 ? `${x} h` : `${Math.round(x / 2.4) / 10} d`);
  const m = r.medianHours;
  const refs = r.byRef.map((s) => `<tr><td>${esc(s.ref)}</td>${trialCells(s)}</tr>`).join("");
  const clients = r.byClient.map((s) => `<tr><td>${esc(s.client)}</td>${trialCells(s)}</tr>`).join("");
  const walls = r.paywalls.map((w) => `<tr><td>${esc(w.feature)}</td><td>${w.founders}</td><td>${w.hits}</td><td>${w.trialAfter}</td></tr>`).join("");
  const t = r.trials;
  return `${head}
<p class="note">Founders who first connected in the period; % is of the step before. Median time: connected → site live ${h(m.connectedToSiteLive)}, site live → paywall ${h(m.siteLiveToPaywall)}, paywall → trial ${h(m.paywallToTrial)}, connected → trial ${h(m.connectedToTrial)}, trial → paid ${h(m.trialToPaid)}. JSON: /admin/api/trial-funnel?days=30 · backfill: POST /admin/api/trial-funnel/backfill</p>
<div class="box"><table><thead><tr><th>?ref</th>${TRIAL_HEAD}</tr></thead><tbody>${refs || '<tr><td colspan="8">None yet</td></tr>'}${refs ? `<tr><td><strong>All</strong></td>${trialCells(r.total)}</tr>` : ""}</tbody></table></div>
<div class="box"><table><thead><tr><th>Client</th>${TRIAL_HEAD}</tr></thead><tbody>${clients || '<tr><td colspan="8">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Paywall (all founders)</th><th>Founders</th><th>Hits</th><th>Trial after</th></tr></thead><tbody>${walls || '<tr><td colspan="4">None yet</td></tr>'}</tbody></table></div>
<p class="note">Trials started in the period: ${t.started} · paid ${t.paid} · cancelled ${t.cancelled} · still on trial ${t.open} · ended unpaid ${t.endedUnpaid}.</p>`;
}

/** Weekly active founders (retention.ts): WAF now, paid companies and
 *  trial -> paid, 12 weeks, cohorts, this week's founders (masked). */
export function retentionSection(r: RetentionReport | null, trials: TrialFunnelReport["trials"] | null): string {
  const head = `<h2>Weekly active founders</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const pct = (n: number | null, of: number) => (n === null ? "–" : of ? `${n} <small>${Math.round((100 * n) / of)}%</small>` : "0");
  const delta = r.waf.last7 - r.waf.prior7;
  const ended = trials ? trials.paid + trials.cancelled + trials.endedUnpaid : 0;
  const max = Math.max(1, ...r.weeks.map((w) => w.doing + w.readOnly));
  const bar = (w: { doing: number; readOnly: number }) =>
    `<span class="bar" style="width:${Math.round((60 * w.doing) / max)}px"></span><span class="bar ro" style="width:${Math.round((60 * w.readOnly) / max)}px"></span>`;
  const weeks = r.weeks
    .map((w) => `<tr><td>${esc(w.week)}${w.partial ? " <small>(so far)</small>" : ""}</td><td><strong>${w.doing}</strong></td><td>${w.readOnly}</td><td>${w.doingCalls}</td><td>${bar(w)}</td></tr>`)
    .join("");
  const cohorts = r.cohorts
    .filter((c) => c.founders)
    .map((c) => `<tr><td>${esc(c.week)}</td><td>${c.founders}</td><td>${pct(c.w1, c.founders)}</td><td>${pct(c.w2, c.founders)}</td><td>${pct(c.w4, c.founders)}</td></tr>`)
    .join("");
  const active = r.active
    .map(
      (a) =>
        `<tr><td>${esc(a.email)}</td><td>${esc(a.companies.slice(0, 3).join(", "))}${a.companies.length > 3 ? ` +${a.companies.length - 3}` : ""}</td><td>${a.doingCalls}</td><td>${esc(a.lastTool)} <small>${esc(a.lastAt.slice(5, 16).replace("T", " "))}</small></td><td>${esc(a.client)}</td></tr>`
    )
    .join("");
  return `${head}
<div class="kpis">
<div class="kpi">WAF, 7 days<b>${r.waf.last7}</b><small>${delta >= 0 ? "+" : ""}${delta} vs ${r.waf.prior7} · ${r.waf.readOnly7} only read</small></div>
${r.paid ? `<div class="kpi">Paid companies<b>${r.paid.companies}</b><small>${r.paid.onTrial} on trial</small></div>` : ""}
${trials ? `<div class="kpi">Trial → paid, 30 d<b>${trials.paid}/${trials.started}</b><small>${ended ? `${Math.round((100 * trials.paid) / ended)}% of ended` : "none ended"} · ${trials.open} open</small></div>` : ""}
</div>
<p class="note">Doing: a call that changed something (deploy, write, send, card, domain, payments). Not the owner, evals or trials. JSON: /admin/api/retention · backfill: POST /admin/api/retention/backfill${r.rollup ? "" : " · migration 0067 not applied"}${r.dataSince ? ` · data since ${esc(r.dataSince)}` : ""}</p>
<div class="box"><table><thead><tr><th>Week of</th><th>Doing</th><th>Only read</th><th>Doing calls</th><th></th></tr></thead><tbody>${weeks}</tbody></table></div>
<div class="box"><table><thead><tr><th>First doing week</th><th>Founders</th><th>W+1</th><th>W+2</th><th>W+4</th></tr></thead><tbody>${cohorts || '<tr><td colspan="5">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Active, 7 days</th><th>Companies</th><th>Doing</th><th>Last</th><th>Client</th></tr></thead><tbody>${active || '<tr><td colspan="5">None yet</td></tr>'}</tbody></table></div>`;
}

/** A country's English name, else its code. */
function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch {
    return code;
  }
}

/** Founders by country (founder-country.ts): sign-ups, WAF, paid companies. */
export function countrySection(r: CountryReport | null): string {
  const head = `<h2>Founders by country</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0068 not applied, or the query failed).</p>';
  const cells = (c: CountryCounts) => `<td>${c.signups}</td><td>${c.signupsAll}</td><td>${c.waf}</td><td>${c.paid}${c.onTrial ? ` <small>+${c.onTrial} trial</small>` : ""}</td>`;
  const rows = r.byCountry.map((c) => `<tr><td>${esc(countryName(c.country))} <small>${esc(c.country)}</small></td>${cells(c)}</tr>`).join("");
  return `${head}
<p class="note">Country known for ${r.total.signupsAll - r.unknown.signupsAll} of ${r.total.signupsAll} founders (from sign-up, sign-in or connecting; none before 0068). JSON: /admin/api/countries</p>
<div class="box"><table><thead><tr><th>Country</th><th>Sign-ups ${r.days} d</th><th>All time</th><th>WAF</th><th>Paid companies</th></tr></thead><tbody>${rows}<tr><td>Unknown</td>${cells(r.unknown)}</tr><tr><td><strong>All</strong></td>${cells(r.total)}</tr></tbody></table></div>`;
}

/** Gaps founders hit (business-fit.ts): per gap, the companies that hit it
 *  mid-work and those whose business type has it, by kind; the latest
 *  free-text hits; the types. */
export function gapSection(r: GapReport | null): string {
  const head = `<h2>Gaps founders hit</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0071 not applied, or the query failed).</p>';
  if (!r.rows.length) return head + `<p class="note">None in the last ${r.days} days.</p>`;
  const kinds: [GapRow["kind"], string][] = [["platform", "Platform"], ["recipe", "Recipe"], ["elsewhere", "Elsewhere"], ["other", "Other"]];
  const body = kinds
    .map(([k, name]) => {
      const rows = r.rows.filter((x) => x.kind === k);
      return rows.length
        ? `<tr><th colspan="3">${name}</th></tr>` +
            rows.map((x) => `<tr><td>${esc(x.label)} <small>${esc(x.gap)}</small></td><td>${x.hitCompanies}${x.hits > x.hitCompanies ? ` <small>(${x.hits})</small>` : ""}</td><td>${x.inFit}</td></tr>`).join("")
        : "";
    })
    .join("");
  const types = r.types.map((t) => `${esc(t.type)} ${t.companies}`).join(", ");
  const other = r.other.length ? `<p class="note">Other, latest: ${r.other.map((o) => esc(o.note)).join(" · ")}</p>` : "";
  return `${head}
<div class="box"><table><thead><tr><th>Gap, ${r.days} d</th><th>Hit by</th><th>In fit</th></tr></thead><tbody>${body}</tbody></table></div>
<p class="note">Hit by: companies (hits). In fit: companies whose business type has it. Types: ${types || "none"}. JSON: /admin/api/gaps</p>${other}`;
}

/** Which clients load the skills (mcp-skill-use.ts): per client, the
 *  connections of the last 30 days and how they got the skills. */
export function skillUseSection(rows: SkillUseRow[] | null): string {
  const head = `<h2>Skills by client</h2>`;
  if (!rows) return head + '<p class="note">Not available (migration 0074 not applied, or the query failed).</p>';
  if (!rows.length) return head + '<p class="note">No connections counted yet.</p>';
  const body = rows
    .map((r) => `<tr><td>${esc(r.client)}</td><td>${r.connections}</td><td>${r.sessions}</td><td>${r.declared}</td><td>${r.viaProtocol}</td><td>${r.viaTool}</td><td>${r.never}</td></tr>`)
    .join("");
  return `${head}
<div class="box"><table><thead><tr><th>Client, 30 d</th><th>Connections</th><th>Sessions</th><th>Declares skills</th><th>Read over MCP</th><th>Read with readSkill</th><th>Never read</th></tr></thead><tbody>${body}</tbody></table></div>
<p class="note">Declares skills: the client sent the skills extension at initialize. Read over MCP: skills/list, skills/get or skill:// resources. A connection that never reads one works without our skills.</p>`;
}

export async function adminMetricsResponse(env: Env): Promise<Response> {
  const db = env.DB;
  const [weeks, totals, byGroup, topUsers, since] = await Promise.all([
    db
      .prepare(
        `WITH w AS (
           SELECT date(created_at, 'weekday 0', '-6 days') wk, 0 rev, cost_usd cost,
                  CASE WHEN ${ADMIN_OR_EVAL} THEN cost_usd ELSE 0 END adm,
                  0 signups, estimated est
             FROM usage_event
           UNION ALL
           SELECT date(created_at, 'weekday 0', '-6 days'), amount_usd, 0, 0, 0, 0 FROM revenue_event
           UNION ALL
           SELECT date(createdAt, 'weekday 0', '-6 days'), 0, 0, 0, 1, 0 FROM "user" WHERE ${notEvalUser("id")}
         )
         SELECT wk, SUM(signups) signups, SUM(rev) revenue, SUM(adm) adm,
                SUM(cost) cost, MAX(est) est
           FROM w GROUP BY wk ORDER BY wk DESC`
      )
      .all<any>(),
    db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(amount_usd),0) FROM revenue_event) revenue,
                (SELECT COALESCE(SUM(cost_usd),0) FROM usage_event) cost,
                (SELECT COALESCE(SUM(cost_usd),0) FROM usage_event WHERE ${ADMIN_OR_EVAL}) adm,
                (SELECT COUNT(*) FROM revenue_event) payments`
      )
      .first<any>(),
    db
      .prepare(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM revenue_event r WHERE r.user_id = c.user_id)
                     THEN 'Paying users' ELSE 'Not (yet) paying' END grp,
                COUNT(DISTINCT c.user_id) users, SUM(u.cost_usd) cost
           FROM usage_event u JOIN company c ON c.id = u.company_id
          WHERE ${CUSTOMER_USAGE_U} AND u.kind NOT LIKE 'admin%'
          GROUP BY grp`
      )
      .all<any>(),
    db
      .prepare(
        `SELECT us.email, SUM(u.cost_usd) cost,
                (SELECT COALESCE(SUM(amount_usd),0) FROM revenue_event r WHERE r.user_id = c.user_id) revenue
           FROM usage_event u JOIN company c ON c.id = u.company_id JOIN "user" us ON us.id = c.user_id
          WHERE ${CUSTOMER_USAGE_U} AND u.kind NOT LIKE 'admin%'
          GROUP BY c.user_id ORDER BY cost DESC LIMIT 15`
      )
      .all<any>(),
    Promise.resolve(null)
  ]);
  const subs = await subscriptionStats(env).catch((e) => {
    console.error("stripe stats failed", String(e).slice(0, 200));
    return null;
  });
  const funnel = await db
    .prepare(
      `SELECT substr(u.createdAt, 1, 7) month, COUNT(*) users,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM company c WHERE c.user_id = u.id) THEN 1 ELSE 0 END) made_company,
              SUM(CASE WHEN b.stripe_customer_id IS NOT NULL THEN 1 ELSE 0 END) clicked_trial,
              SUM(CASE WHEN COALESCE(b.subscription_status, 'none') != 'none' THEN 1 ELSE 0 END) started_trial,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM revenue_event r WHERE r.user_id = u.id) THEN 1 ELSE 0 END) paid,
              SUM(CASE WHEN b.subscription_status = 'active' THEN 1 ELSE 0 END) active_now
         FROM "user" u LEFT JOIN user_billing b ON b.user_id = u.id
        WHERE ${notEvalUser("u.id")}
        GROUP BY month ORDER BY month DESC`
    )
    .all<any>();
  const mail = await mailDomainCount(env).catch(() => null);
  const webhooks = await connectWebhookHealth(env).catch((e) => {
    console.error("stripe webhook health failed", String(e).slice(0, 200));
    return [] as WebhookHealth[];
  });
  const feeProblems = await feeReturnProblems(db).catch(() => [] as FeeReturnProblem[]);
  const rebateProblems = await feeRebateProblems(db).catch(() => [] as FeeMonthProblem[]);
  const flatFrom = await feeFlatFrom(env);
  const pricingHtml = pricingWarningsHTML({ price: await planPriceCheck(env).catch(() => null), priceConfigured: !!(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_COMPANY), flatProblem: feeFlatFromProblem(env), tax: stripeTaxOn(env) });
  const overRate = await feeOverRate(db, flatFrom, Date.now() - 30 * 86400_000).catch(() => [] as FeeOverRate[]);
  const reconcile = await reconcileReport(db).catch((e) => {
    console.error("reconcile report failed", String(e).slice(0, 200));
    return null;
  });
  const reconcileHtml = reconcileSection(reconcile, env.RECONCILE_OK === "true", env.RECONCILE_ENFORCE === "true");
  const mcp = await mcpMetrics(db).catch((e) => {
    console.error("mcp metrics failed", String(e).slice(0, 200));
    return null;
  });
  const mcpHtml = mcpSection(mcp);
  const trialHtml = trialSection(
    await trialMetrics(db).catch((e) => {
      console.error("trial metrics failed", String(e).slice(0, 200));
      return null;
    })
  );
  const walletHtml = walletSection(
    await walletOverview(db).catch((e) => {
      console.error("wallet overview failed", String(e).slice(0, 200));
      return null;
    })
  );
  const sources = await signupSources(db).catch((e) => {
    console.error("signup sources failed", String(e).slice(0, 200));
    return null;
  });
  const builds = await startBuilds(db).catch((e) => {
    console.error("start builds failed", String(e).slice(0, 200));
    return [];
  });
  const start = await startFunnel(db).catch((e) => {
    console.error("start funnel failed", String(e).slice(0, 200));
    return null;
  });
  const ideas = await ideasFunnel(db).catch((e) => {
    console.error("ideas funnel failed", String(e).slice(0, 200));
    return null;
  });
  const funnelBySource = await sourceFunnel(env).catch((e) => {
    console.error("source funnel failed", String(e).slice(0, 200));
    return null;
  });
  const trialReport = await trialFunnel(env).catch((e) => {
    console.error("trial funnel failed", String(e).slice(0, 200));
    return null;
  });
  const retention = await retentionReport(env).catch((e) => {
    console.error("retention report failed", String(e).slice(0, 200));
    return null;
  });
  const countries = await countryReport(env).catch((e) => {
    console.error("country report failed", String(e).slice(0, 200));
    return null;
  });
  const gaps = await gapReport(env.DB).catch((e) => {
    console.error("gap report failed", String(e).slice(0, 200));
    return null;
  });
  const skillUse = await skillUseReport(env.DB).catch((e) => {
    console.error("skill use report failed", String(e).slice(0, 200));
    return null;
  });
  const pc =(a: number, b: number) => (b ? Math.round((100 * a) / b) + "%" : "–");
  const funnelRows = (funnel.results ?? [])
    .map(
      (f: any) =>
        `<tr><td>${esc(f.month)}</td><td>${f.users}</td><td>${f.made_company} <small>(${pc(f.made_company, f.users)})</small></td><td>${f.clicked_trial} <small>(${pc(f.clicked_trial, f.users)})</small></td><td>${f.started_trial} <small>(${pc(f.started_trial, f.users)})</small></td><td>${f.paid}</td><td>${f.active_now}</td></tr>`
    )
    .join("");

  const margin = (totals?.revenue ?? 0) - (totals?.cost ?? 0);
  const rows = (weeks.results ?? [])
    .map(
      (w: any) =>
        `<tr><td>${esc(w.wk)}${w.est ? ' <span title="cost estimated from activity">(est.)</span>' : ''}</td><td>${w.signups}</td><td>${usd(w.revenue)}</td><td>${usd(w.cost - w.adm)}</td><td>${usd(w.adm)}</td><td><strong>${usd(w.revenue - w.cost)}</strong></td></tr>`
    )
    .join("");
  const groups = (byGroup.results ?? [])
    .map(
      (g: any) =>
        `<tr><td>${esc(g.grp)}</td><td>${g.users}</td><td>${usd(g.cost)}</td><td>${usd(g.users ? g.cost / g.users : 0)}</td></tr>`
    )
    .join("");
  const users = (topUsers.results ?? [])
    .map(
      (u: any) =>
        `<tr><td>${esc(u.email)}</td><td>${usd(u.cost)}</td><td>${usd(u.revenue)}</td><td>${usd(u.revenue - u.cost)}</td></tr>`
    )
    .join("");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Metrics — Open Polsia</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:960px;margin:0 auto;padding:32px 20px}
h1{font-family:Georgia,'Times New Roman',serif;font-size:32px;margin:0 0 4px}
h2{font-family:Georgia,'Times New Roman',serif;font-size:20px;margin:32px 0 8px}
p.note{color:#555;font-size:14px;margin:4px 0 0}
.kpis{display:flex;flex-wrap:wrap;gap:12px;margin-top:20px}
.kpi{border:1px solid #e0e0e0;border-radius:8px;padding:12px 16px;min-width:150px}
.kpi b{display:block;font-size:22px;margin-top:4px}
.box{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;white-space:nowrap}
th{color:#555;font-weight:600}
td:not(:first-child),th:not(:first-child){text-align:right}
.bar{display:inline-block;height:10px;background:#111;vertical-align:middle}.bar.ro{background:#ccc}
.kpi small{display:block;color:#555;font-size:12px;margin-top:2px}
.warn{border:1px solid #e0b4b4;background:#fff6f6;color:#8a1c1c;border-radius:8px;padding:4px 16px;margin:16px 0;font-size:14px}
</style></head><body><main>
${webhookWarningsHTML(webhooks)}
${feeReturnWarningsHTML(feeProblems)}
${feeRebateWarningsHTML(rebateProblems)}
${feeOverRateWarningsHTML(overRate)}
${pricingHtml}
<h1>Revenue vs cost</h1>
<p class="note">Live tracking since 29 Nov 2026. Earlier weeks are backfilled: revenue from Stripe, the company AI's cost estimated. Cost includes the company AI's runs until it was removed (December 2026). Totals below cover the whole period.</p>
<h2>Subscriptions now (Stripe)</h2>
${subs ? `<div class="kpis">
<div class="kpi">Paying<b>${subs.paying}</b></div>
<div class="kpi">MRR<b>${usd(subs.mrr)}</b></div>
<div class="kpi">On trial<b>${subs.trialing}</b></div>
<div class="kpi">Payment failed<b>${subs.pastDue + subs.unpaid}</b></div>
</div>
<p class="note">Renewing in the next 7 days: ${subs.renewNext7Days}. Trials ending in the next 3 days: ${subs.trialsEndNext3Days}.</p>` : '<p class="note">Stripe could not be reached.</p>'}
${retentionSection(retention, trialReport?.trials ?? null)}
${countrySection(countries)}
${gapSection(gaps)}
${skillUseSection(skillUse)}
<h2>All time</h2>
<div class="kpis">
<div class="kpi">Revenue<b>${usd(totals?.revenue)}</b></div>
<div class="kpi">Cost<b>${usd(totals?.cost)}</b></div>
<div class="kpi">of which admin &amp; evals<b>${usd(totals?.adm)}</b></div>
<div class="kpi">Margin<b>${usd(margin)}</b></div>
<div class="kpi">Payments<b>${totals?.payments ?? 0}</b></div>
${mail ? `<div class="kpi"${mail.warn ? ' style="border-color:#b00020;color:#b00020"' : ""}>Email domains at Resend<b>${mail.used} / ${mail.limit}</b><small>${mail.atResend} of companies, ${mail.verified} verified${mail.warn ? ", near the plan limit" : ""}</small></div>` : ""}
</div>
<h2>Per week</h2>
<p class="note">Cost and sign-ups are customers' only. "Admin &amp; evals": admin runs and everything eval companies cost; it counts in the margin.</p>
<p class="note">Weeks start on Monday. Before 29 Nov 2026, revenue comes from Stripe payments, and cost (marked est.) is estimated from each week's AI steps at the measured old-model rate.</p>
<div class="box"><table><thead><tr><th>Week of</th><th>Sign-ups</th><th>Revenue</th><th>Cost</th><th>Admin &amp; evals</th><th>Margin</th></tr></thead><tbody>${rows || '<tr><td colspan="6">No data yet</td></tr>'}</tbody></table></div>
${startFunnelSection(start)}
${ideasFunnelSection(ideas)}
${startBuildsSection(builds)}
${sourceFunnelSection(funnelBySource)}
${trialFunnelSection(trialReport)}
${signupSourcesSection(sources)}
${reconcileHtml}
${walletHtml}
${mcpHtml}
${trialHtml}
<h2>Funnel by sign-up month</h2>
<p class="note">Clicked trial = opened Stripe checkout. Started trial = completed checkout (card added). Paid = a recorded payment; that only exists since tracking started on 29 Nov 2026, earlier payers aren't linked to users. Active now includes trials.</p>
<div class="box"><table><thead><tr><th>Month</th><th>Sign-ups</th><th>Made a company</th><th>Clicked trial</th><th>Started trial</th><th>Paid</th><th>Active now</th></tr></thead><tbody>${funnelRows || '<tr><td colspan="7">No data</td></tr>'}</tbody></table></div>
<h2>Cost by user type</h2>
<p class="note">"Not (yet) paying" includes users in their free trial and free users.</p>
<div class="box"><table><thead><tr><th>Group</th><th>Users</th><th>Cost</th><th>Cost per user</th></tr></thead><tbody>${groups || '<tr><td colspan="4">No data yet</td></tr>'}</tbody></table></div>
<h2>Most expensive users</h2>
<div class="box"><table><thead><tr><th>User</th><th>Cost</th><th>Revenue</th><th>Margin</th></tr></thead><tbody>${users || '<tr><td colspan="4">No data yet</td></tr>'}</tbody></table></div>
</main></body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" }
  });
}
