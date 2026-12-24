import { walletOverview } from "../../capabilities/payments/wallet";
import { ourEmails } from "../our-emails";
import { escapeHtml as esc, type Env } from "../types";
import { usd } from "../monitor";
import { notEvalCompany, notEvalUser } from "../evals";
import { mailDomainCount } from "../../capabilities/email/mail-domain";
import { reconcileReport, RECONCILE } from "../usage-reconcile";
import { USAGE_METRICS, usageCost, type UsageMetric } from "../usage";
import { connectWebhookHealth, feeReturnProblems, moneyText, type WebhookHealth, type FeeReturnProblem } from "../../capabilities/payments/stripe-connect";
import { feeRebateProblems, type FeeMonthProblem } from "../../capabilities/payments/stripe-fee-rebates";
import { feeFlatFrom, feeOverRate, percentText, FEE_BPS, type FeeOverRate } from "../../capabilities/payments/fee";
import { mcpMetrics } from "../../mcp/mcp";
import { trialMetrics } from "../../mcp/mcp-trial";
import { BRANDS, type PerBrand } from "../brand";
import { NONE, NO_SOURCE, campaignReport, signupSources, type CampaignReport, type CampaignRow, type SignupSourceReport } from "../signup-source";
import { sourceFunnel, type FunnelCounts, type SourceFunnelReport } from "../source-funnel";
import { SIGNUP_BEFORE, SIGNUP_BRANCHES, SIGNUP_STEPS, signupFunnel, type SignupFunnelReport, type SignupStep, type SystemRow } from "../signup-funnel";
import { WAYS, brandReport, onboarding, type BrandReport, type OnboardingRow, type OnboardingStep, type Way } from "../ways-in";
import { founders } from "../founder-step";
import { FUNNEL_WEEKS, IDEAS_STEPS, ideasFunnel, type IdeasFunnel, type IdeasFunnelRow } from "../ideas/funnel";
import { startBuilds, type StartBuild } from "../start-build";
import { retentionReport, type RetentionReport } from "../retention";
import { mailSearchUrl, recentFounders, type RecentFounder } from "../active-founders";
import { countryReport, type CountryCounts, type CountryReport } from "../founder-country";
import { gapReport, type GapReport, type GapRow } from "../business-fit";
import { skillUseReport, type SkillUseRow } from "../../mcp/mcp-skill-use";
import { WARN_SHARE, gscPoolReport, type PoolReport } from "../../capabilities/analytics/gsc";

// The owner's page, per week: the three ways in, the two brands, money,
// active founders and the daily routine; the rest folded under it.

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

/** Google Search Console's pool (gsc.ts): an account above 80%, or domains waiting for room */
export function gscPoolWarningHTML(r: PoolReport | null): string {
  if (!r?.warn) return "";
  const items =
    r.accounts.map((a) => `<li>${esc(a.email)}: ${a.used} / ${a.limit}${a.used > a.limit * WARN_SHARE ? " (over 80%)" : ""}</li>`).join("") +
    r.bad.map((e) => `<li>${esc(e)}: its key doesn't import (left out of the pool)</li>`).join("");
  return `<div class="warn"><p><strong>Search Console accounts filling up</strong>${r.waiting ? `: ${r.waiting} domain${r.waiting === 1 ? "" : "s"} wait for room` : ""}. Add a service-account key to GSC_SERVICE_ACCOUNTS (the JSON array; new domains go to the account with the most room):</p><ul>${items}</ul></div>`;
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
 *  grants made and revoked per day. */
function mcpSection(m: Awaited<ReturnType<typeof mcpMetrics>> | null): string {
  const head = `<h2>MCP, last ${PERIOD} days</h2>`;
  if (!m) return head + '<p class="note">Not available (migration 0038 not applied, or the query failed).</p>';
  const calls = m.calls
    .map((r) => `<tr><td>${esc(r.day)}</td><td>${esc(r.tool)}</td><td>${r.calls}</td><td>${r.errors}</td></tr>`)
    .join("");
  const grants = m.grants.map((g) => `<tr><td>${esc(g.day)}</td><td>${g.made}</td><td>${g.revoked}</td></tr>`).join("");
  const failures = (m.failures || [])
    .map((f) => `<tr><td>${esc(f.tool)}</td><td>${esc(f.error || "(no text: before 8 Dec)")}</td><td>${f.n}</td><td>${f.companies}</td><td>${esc(String(f.last).slice(0, 16))}</td></tr>`)
    .join("");
  return `${head}
<h3>Failed calls (eval runs left out)</h3>
<div class="box"><table><thead><tr><th>Tool</th><th>Error</th><th>Calls</th><th>Companies</th><th>Last</th></tr></thead><tbody>${failures || '<tr><td colspan="5">None</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Tool</th><th>Calls</th><th>Errors</th></tr></thead><tbody>${calls || '<tr><td colspan="4">No calls yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Grants made</th><th>Revoked</th></tr></thead><tbody>${grants || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>`;
}

/** Agent trials (mcp-trial.ts): started, claimed and expired a day, and by
 *  ref and client. */
function trialSection(m: Awaited<ReturnType<typeof trialMetrics>> | null): string {
  const head = `<h2>Agent trials, last ${PERIOD} days</h2>`;
  if (!m) return head + '<p class="note">Not available (migration 0061 not applied, or the query failed).</p>';
  const days = m.days.map((d) => `<tr><td>${esc(d.day)}</td><td>${d.started}</td><td>${d.claimed}</td><td>${d.expired}</td></tr>`).join("");
  const sources = m.sources.map((s) => `<tr><td>${esc(s.ref)}</td><td>${esc(s.client)}</td><td>${s.started}</td><td>${s.claimed}</td></tr>`).join("");
  return `${head}
<div class="box"><table><thead><tr><th>Day</th><th>Started</th><th>Claimed</th><th>Expired</th></tr></thead><tbody>${days || '<tr><td colspan="4">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Ref</th><th>Client</th><th>Started</th><th>Claimed</th></tr></thead><tbody>${sources || '<tr><td colspan="4">None yet</td></tr>'}</tbody></table></div>`;
}

/** Sign-ups per source (signup-source.ts): in all, then
 *  per day. */
export function signupSourcesSection(r: SignupSourceReport | null): string {
  const head = `<h2>Sign-ups by source, last ${PERIOD} days</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0046 not applied, or the query failed).</p>';
  const totals = r.bySource.map((s) => `<tr><td>${esc(s.source)}</td><td>${s.signups}</td></tr>`).join("");
  const days = r.perDay.map((d) => `<tr><td>${esc(d.day)}</td><td>${esc(d.source)}</td><td>${d.signups}</td></tr>`).join("");
  return `${head}
<p class="note">${r.total} sign-ups · polsia-related ${r.polsiaRelated} · unknown (before tracking) ${r.unknown}. JSON: /admin/api/signup-sources</p>
<div class="box"><table><thead><tr><th>Source</th><th>Sign-ups</th></tr></thead><tbody>${totals || '<tr><td colspan="2">None yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Source</th><th>Sign-ups</th></tr></thead><tbody>${days || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>
${entriesTable(r.byEntry)}`;
}

/** New accounts per way in (signup-source.ts entry): the button or page that made them */
function entriesTable(rows: SignupSourceReport["byEntry"]): string {
  if (!rows) return '<p class="note">Ways in: not available (migration 0199 not applied).</p>';
  const body = rows.map((e) => `<tr><td>${esc(e.entry)}</td><td>${e.signups}</td></tr>`).join("");
  return `<div class="box"><table><thead><tr><th title="signup_source.entry: how each new account got in (sign-in.ts entryOf). unknown: from before 25 Dec 2026, or made without the first-visit cookie">Way in</th><th>Sign-ups</th></tr></thead><tbody>${body || '<tr><td colspan="2">None yet</td></tr>'}</tbody></table></div>`;
}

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

/** The page's period: a week, next to the one before */
const PERIOD = 7;

const STEP_WORDS: Record<OnboardingStep, [name: string, title: string]> = {
  cameIn: ["Came in", "New people, each by one way: the first that came"],
  signedIn: ["Signed in", "An account; by invite: accepted"],
  connected: ["Allowed", "Allowed an AI on our sign-in page"],
  firstCall: ["First message", "Their AI's first tool call"],
  live: ["Page live", "A page of their company live"],
  ideasOn: ["Daily ideas on", "Daily ideas ran by themselves on a second day"],
  payDone: ["Stripe form filled in", "Stripe's form finished, for live payments"],
  paid: ["First payment", "A first real payment through our Stripe"],
  social: ["Social connected", "A first social account connected"],
  posted: ["First post out", "A first post put out from a connected account"],
  voice: ["Ready for voice", "Always allow in their AI (said, or seen: 3 calls in 10 s) and Confirm in the chat on"]
};
const WAY_WORDS: Record<Way, [name: string, title: string]> = {
  home: ["Website (Start or a door form)", "An account made on the website: the home page's Start (then the interview), a door page's form, or its sign-in"],
  direct: ["Straight from their AI", "An account made on the sign-in page their AI opened"],
  invite: ["Invite / handover", "Invited, with no account before: to a team, or a company handed over"]
};

// (Firmkit first: the name we promote)
const BRAND_COLUMNS = [BRANDS.firmkit, BRANDS.openpolsia];
const brandHeads = BRAND_COLUMNS.map((b) => `<th>${esc(b.name)}</th>`).join("");
const brandCells = (p: PerBrand | null) => BRAND_COLUMNS.map((b) => `<td>${p ? p[b.id] : "–"}</td>`).join("");

/** The onboarding, every way in (ways-in.ts): each step's number, a bar
 *  (came in: its three ways), its share of the step before, per brand, and
 *  the period before it. */
export function onboardingSection(r: OnboardingRow[] | null, before: OnboardingRow[] | null = null, days = PERIOD): string {
  const head = `<h2>Onboarding, last ${days} days</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const max = Math.max(1, ...r.map((s) => s.n));
  const rows = r
    .map((s, i) => {
      const prev = i ? r[i - 1].n : 0;
      const [name, title] = STEP_WORDS[s.step];
      const wide = s.ways
        ? WAYS.map((w) => `<span title="${esc(WAY_WORDS[w][1])}">${WAY_WORDS[w][0]} <strong>${s.ways![w]}</strong></span>`).join(" · ")
        : `<span class="bar" style="width:${Math.round((100 * s.n) / max)}%"></span>`;
      return `<tr title="${esc(title)}"><td>${name}</td><td class="wide">${wide}</td><td><strong>${s.n}</strong></td><td>${prev ? `${Math.round((100 * s.n) / prev)}%` : ""}</td>${brandCells(s.byBrand)}${before ? `<td>${before[i]?.n ?? "–"}</td>` : ""}</tr>`;
    })
    .join("");
  return `${head}
<div class="box"><table class="funnel" title="Who came in, each by one way, at the steps reached by the period's end; without us"><thead><tr><th></th><th class="wide"></th><th>All</th><th>Of the step before</th>${brandHeads}${before ? `<th>${days} days before</th>` : ""}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** Each step's name, how it is measured (from signup-funnel.ts's SQL: the
 *  table or event, the condition, once per what, the window, what is left
 *  out, the blind spots), and a short name for the per-day table. "People":
 *  accounts made on the website in the period (Signed up), each once. */
export const SIGNUP_WORDS: Record<SignupStep, [name: string, how: string, short?: string]> = {
  seen: [
    "Page seen",
    "start_count step 'person': the landing page (any language) open in a browser in which someone moved the mouse, touched, scrolled or typed; told once per page load by the page's script, summed per UTC day and the host's brand. Not from one of our own pages. From 19 Dec 2026. Page loads, not people: who comes back counts again. Missed: who left without touching anything, or blocks scripts. Next to it: every page load with a browser's headers (step 'seen'), most of them scripts."
  ],
  start: ["Start", "start_count step 'start': Start pressed signed out, summed per UTC day and brand. Clicks, not people. The home page's button (detail 'interview'; since 20 December 2026 GO with a website or social filled in, or the link for who has none, so not to compare with the days before) counts since 'Who comes' above started (December 2026); before that only /start did."],
  signedUp: [
    "Signed up",
    "\"user\" rows made in the 7 UTC days, each once, by the day of the account. Steps below: via /start, the website (no signup_source.mcp_client, so also with no source cookie); left out: the AI sign-in (counted apart), accounts that joined by an invite made before them, eval and agent-trial accounts, and the admins."
  ],
  interview: [
    "Interview opened",
    "Of those people: funnel_event interview_ai (Claude or Grok Bot tapped on /start/interview, a prefetch or link preview left out) or, before 18 Dec, start_ai (an AI chosen on /start/ai), first before the period's end. A tap proves the AI opened, not that the message was sent."
  ],
  read: [
    "AI read it",
    "Of those who opened the interview: funnel_event start_fetched, their own /start/<code>.md fetched. Only for messages sent until 20 Dec 2026: since then the message has the whole interview, so there is nothing to fetch and this step says nothing about newer sign-ups (a GET, not a link preview), first before the period's end; the AI from the user agent (Claude's fetcher and crawlers → Claude; Grok often sends a browser's, so other; Cursor's → Grok Bot). A fetch proves the page was read, not that the interview happened; from 18 Dec only, and an AI that cached it or a pasted interview isn't seen."
  ],
  connect: [
    "Connect clicked",
    "Of those people: funnel_event interview_connect (the /add/claude button signed in) or start_install (before 18 Dec), or an mcp_grant with ref 'interview' (Grok Bot adds it itself), before the period's end. Clicks signed out are not people: next to it."
  ],
  plan: [
    "Plan emailed (or pasted, before 18 Dec)",
    "Of those people: a first_plan row made before the period's end, by email to the plan address (source email or email-unverified) or pasted on /start/plan. A plan their AI only saved in a company is not here.",
    "Plan emailed"
  ],
  connected: ["Connected", "Of those people: an mcp_grant made before the period's end, or founder-step's connected milestone (an mcp_grant, agent trials left out). Revoked ones still count."],
  firstCall: ["First message", "Of those people: an mcp_call by one of their grants before the period's end, or founder-step's used milestone. Any tool call counts, also one the AI made unasked."],
  ideasOn: ["Daily ideas on", "Of those people: founder-step's ideasOn, an ideas_run not asked for (asked = 0) on a later day than their first one, before the period's end. Turned off since still counts."],
  allow: ["Always allow proven", "Of those people: founder-step's allowSeen, 3 mcp_calls of one Claude connection within 10 s, one of them a change, before the period's end. Saying so in the chat doesn't count; other AIs never reach it."]
};

/** A label whose explanation shows at once on hover, on focus and on a tap
 *  (tabindex), no script and no title delay; it stays inside the screen */
const tip = (label: string, how: string, end = false) => `<span class="tip${end ? " end" : ""}" tabindex="0">${esc(label)}<span class="tipbox" role="tooltip">${esc(how)}</span></span>`;
export const TIP_CSS = `.tips{overflow:visible}.tips td:first-child{white-space:normal}.tips td,.tips th{position:relative}
.tip{cursor:help;border-bottom:1px dotted #888;outline:none}
.tip:focus-visible{outline:2px solid #111;outline-offset:2px}
.tipbox{display:none;position:absolute;left:0;top:100%;z-index:20;margin-top:6px;width:max-content;max-width:min(380px,calc(100vw - 60px));white-space:normal;background:#111;color:#fff;font-size:13px;font-weight:400;line-height:1.45;padding:8px 10px;border-radius:6px;text-align:left;box-shadow:0 2px 10px rgba(0,0,0,.2)}
.tip.end .tipbox{left:auto;right:0}
.tip:hover .tipbox,.tip:focus .tipbox,.tip:focus-within .tipbox{display:block}`;

/** The sign-up funnel (signup-funnel.ts): the steps with their share and
 *  brands, the two branches after the interview, then per day. Each step's
 *  name explains how it is measured (SIGNUP_WORDS). */
export function signupFunnelSection(r: SignupFunnelReport | null, days = PERIOD): string {
  const head = `<h2>Sign-up funnel (last ${r ? r.days : days} days)</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const of = (s: SignupStep) => r.steps.find((x) => x.step === s)!.n;
  const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "");
  const by = (b: { claude: number; grokBot: number; other: number }, other: string) => `Claude ${b.claude} · Grok Bot ${b.grokBot}${b.other ? ` · ${other} ${b.other}` : ""}`;
  const sub: Partial<Record<SignupStep, [text: string, how: string]>> = {
    seen: [`by a person${r.peopleFrom ? `, since ${r.peopleFrom}` : ""} · all page loads ${r.loads}`, "All page loads: start_count step 'seen', everything that opens the page with a browser's headers. Most are scripts: it loads, and nobody touches it."],
    signedUp: [`via /start ${r.signUpBy.start} · via the AI sign-in ${r.signUpBy.aiSignIn}`, "Via the AI sign-in: signup_source.mcp_client set, the account made on the sign-in page an AI's connect (OAuth) opened, same exclusions. Not in the steps below: they skip the interview. Missed when the sign-in link opened in another browser (no source cookie)."],
    interview: [by(r.interviewBy, "other (old)") + ` · ChatGPT ${r.chatgpt.tapped} (${r.chatgpt.only} no other AI)`, "ChatGPT: tapped it on the interview page, which says it isn't there yet (from 20 Dec); not in the step's number. People per AI they tapped; someone who tapped both is in both. Other (old): an AI chosen on /start/ai before 18 Dec."],
    read: [by(r.readBy, "other"), "People per AI from the fetch's user agent; one read by two is in both. Other: no AI named (Grok, another AI, or the founder opening the link)."],
    connect: [`+${r.connectSignedOut} signed out · /add seen ${r.addSeen}`, "Clicks and views, not people: start_count 'connector' claude (the /add/claude button clicked signed out) and page (/add/claude opened by a person), summed per day."],
    plan: [`emailed ${r.planBy.emailed} · pasted ${r.planBy.pasted}`, "first_plan source: email or email-unverified, else pasted (pasted before the column: pasted)."]
  };
  const rows = r.steps
    .map((s) => {
      const [name, how] = SIGNUP_WORDS[s.step];
      const before = SIGNUP_BEFORE[s.step];
      const branch = SIGNUP_BRANCHES.includes(s.step);
      const x = sub[s.step];
      const extra = x ? ` <small>${tip(x[0], x[1])}</small>` : "";
      return `<tr><td${branch ? ' style="padding-left:28px"' : ""}>${branch ? "↳ " : ""}${tip(name, how)}${extra}</td><td><strong>${s.n}</strong></td>${brandCells(s.byBrand)}<td>${before && !(before === "seen" && r.peopleFrom) ? pct(s.n, of(before)) : ""}</td></tr>`;
    })
    .join("");
  const ths = SIGNUP_STEPS.map((s) => `<th>${esc(SIGNUP_WORDS[s][2] ?? SIGNUP_WORDS[s][0])}</th>`).join("");
  const perDay = r.perDay
    .map((d) => `<tr><td>${esc(d.day)}</td>${SIGNUP_STEPS.map((s) => `<td>${s === "seen" ? (r.peopleFrom && d.day < r.peopleFrom ? `<small>of ${d.loads}</small>` : `${d.seen} <small>of ${d.loads}</small>`) : d[s]}${s === "connect" && d.connectSignedOut ? ` <small>+${d.connectSignedOut}</small>` : ""}</td>`).join("")}</tr>`)
    .join("");
  return `${head}
<div class="box tips"><table><thead><tr><th></th><th>All</th>${brandHeads}<th>${tip("%", "Of the step before; the branches (↳): of Interview opened.", true)}</th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th>${ths}</tr></thead><tbody>${perDay}</tbody></table></div>
<p class="note">Per day: by the day of the account (Page seen, Start: of the visit; of: all page loads, scripts too; + clicked signed out). Hover or tap a step above for how it is measured. JSON: /admin/api/signup-funnel</p>`;
}

const SYSTEM_WORDS: Record<SystemRow["system"], string> = { iphone: "iPhone, iPad", android: "Android", windows: "Windows", mac: "Mac", other: "Other or not known" };
/** Each slice keeps its colour and its place, whatever its size. The order
 *  passes the colour-blind check between neighbours; the names and numbers
 *  stand next to the pie, so no slice is told by its colour alone. */
const PIE_COLOURS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17"];
const PIE_REST = "#b8b8b8";
export const PIE_CSS = `.pies{display:flex;flex-wrap:wrap;gap:24px 48px;margin:12px 0 20px}
.pie{margin:0;flex:1 1 340px;min-width:0}.pie figcaption{font-weight:600;font-size:14px;margin-bottom:10px}
.pie>div{display:flex;align-items:center;gap:20px}.pie svg{flex:none;width:148px;height:148px}
.pie ul{list-style:none;margin:0;padding:0;font-size:14px;line-height:1.75}
.pie i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:8px}.pie li small{color:#555}`;

interface Slice {
  name: string;
  n: number;
  colour: string;
}
/** A pie with its names and numbers next to it; each slice says its own on hover */
export function pieHTML(title: string, slices: Slice[]): string {
  const total = slices.reduce((a, s) => a + s.n, 0);
  const pct = (n: number) => `${Math.round((100 * n) / total)}%`;
  let body = '<p class="note">None yet</p>';
  if (total) {
    const at = (share: number) => {
      const a = 2 * Math.PI * share - Math.PI / 2;
      return `${(50 + 48 * Math.cos(a)).toFixed(2)} ${(50 + 48 * Math.sin(a)).toFixed(2)}`;
    };
    let sum = 0;
    const shown = slices.filter((s) => s.n > 0);
    const parts = shown.map((s) => {
      const from = sum / total;
      sum += s.n;
      const say = `<title>${esc(s.name)}: ${s.n} (${pct(s.n)})</title>`;
      if (s.n === total) return `<circle cx="50" cy="50" r="48" fill="${s.colour}">${say}</circle>`;
      return `<path d="M50 50L${at(from)}A48 48 0 ${s.n / total > 0.5 ? 1 : 0} 1 ${at(sum / total)}Z" fill="${s.colour}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round">${say}</path>`;
    });
    body = `<svg viewBox="0 0 100 100" role="img" aria-label="${esc(`${title}: ${shown.map((s) => `${s.name} ${s.n}`).join(", ")}`)}">${parts.join("")}</svg><ul>${shown
      .map((s) => `<li><i style="background:${s.colour}"></i>${esc(s.name)} <strong>${pct(s.n)}</strong> <small>${s.n}</small></li>`)
      .join("")}</ul>`;
  }
  return `<figure class="pie"><figcaption>${esc(title)}</figcaption><div>${body}</div></figure>`;
}

/** The sources of signup-source.ts in a few groups, for the pie (each by
 *  name in the table of "Firmkit or OpenPolsia"); one not named here: Other */
const SOURCE_GROUPS: [group: string, sources: string[]][] = [
  ["Google", ["Google"]],
  ["Bing", ["Bing"]],
  ["Other search", ["DuckDuckGo", "Other search"]],
  ["An AI", ["ChatGPT", "Perplexity", "AI chat", "Straight from their AI"]],
  ["Social", ["X", "LinkedIn", "Reddit", "Hacker News", "TikTok", "Instagram", "Facebook", "Threads", "Bluesky", "YouTube", "Product Hunt"]],
  ["Other sites, invites", []]
];
const UNKNOWN_SOURCES = [NO_SOURCE, "Not known"];
export function sourceSlices(sources: BrandReport["sources"]): Slice[] {
  const slices = SOURCE_GROUPS.map(([name], i): Slice => ({ name, n: 0, colour: PIE_COLOURS[i] }));
  const rest: Slice = { name: "Typed in or not known", n: 0, colour: PIE_REST };
  for (const s of sources) {
    const group = SOURCE_GROUPS.findIndex(([, names]) => names.includes(s.source));
    const to = UNKNOWN_SOURCES.includes(s.source) ? rest : slices[group < 0 ? slices.length - 1 : group];
    to.n += Object.values(s.signups).reduce((a, n) => a + n, 0);
  }
  return [...slices, rest];
}

/** Who comes and on what: visits by system and sign-ups by source as two
 *  pies, then the steps per system (signup-funnel.ts bySystem). */
export function whoComesSection(r: SignupFunnelReport | null, brands: BrandReport | null, days = PERIOD): string {
  const head = `<h2>Who comes, last ${days} days</h2>`;
  const pies = [
    r ? pieHTML("People on the landing page by device", r.bySystem.map((s, i) => ({ name: SYSTEM_WORDS[s.system], n: s.seen, colour: s.system === "other" ? PIE_REST : PIE_COLOURS[i] }))) : "",
    brands ? pieHTML("Sign-ups by source", sourceSlices(brands.sources)) : ""
  ].join("");
  if (!pies) return head + '<p class="note">Not available (the queries failed: see the logs).</p>';
  const cols: [keyof Omit<SystemRow, "system">, string][] = [["seen", "Page seen"], ["start", "Start"], ["signin", "Sign-in chosen"], ["signedUp", "Signed up"], ["claude", "Claude"], ["grokBot", "Grok Bot"], ["otherAi", "Other AI"], ["connected", "Connected"], ["firstCall", "First message"]];
  const table = r
    ? `<div class="box"><table><thead><tr><th>Device</th>${cols.map(([, name]) => `<th>${name}</th>`).join("")}</tr></thead><tbody>${r.bySystem
        .map((s) => `<tr><td>${SYSTEM_WORDS[s.system]}</td>${cols.map(([k]) => `<td>${s[k]}</td>`).join("")}</tr>`)
        .join("")}</tbody></table></div>
<p class="note">Page seen: by a person, who moved, touched, scrolled or typed${r.peopleFrom ? ` (since ${r.peopleFrom})` : ""}. It, Start and Sign-in chosen are visits and clicks, daily totals${r.systemsFrom ? `, counted per device since ${esc(r.systemsFrom)}` : ""}. From Signed up on: the people of the sign-up funnel, by the device of the first sign-in we still have (signing out removes it; most iPads say they are a Mac). Claude, Grok Bot, Other AI: who opened it from our page. The pie of sign-ups also has those made straight from an AI or by an invite; the table hasn't. Without us, except in visits and clicks.</p>`
    : "";
  return `${head}
<div class="pies">${pies}</div>
${table}`;
}

/** Which of the two names brings people in (ways-in.ts). */
export function brandSection(r: BrandReport | null, days = PERIOD): string {
  const head = `<h2>Firmkit or OpenPolsia</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const group = (name: string, title: string) => `<th colspan="2" title="${esc(title)}">${name}</th>`;
  const weeks = r.weeks.map((w, i) => `<tr><td>${esc(w.week)}${i ? "" : " <small>(so far)</small>"}</td>${brandCells(w.views)}${brandCells(w.signups)}${brandCells(w.connected)}</tr>`).join("");
  const sources = r.sources.map((s) => `<tr><td>${esc(s.source)}</td>${brandCells(s.views)}${brandCells(s.signups)}</tr>`).join("");
  const views = group("Page views", "The landing page seen by a person, since 19 December 2026; from 11 to 18 December every page load with a browser's headers, scripts too");
  const signups = group("Sign-ups", "New accounts, every way in, by the site they were made on");
  return `${head}
<p class="note">Every way in, without us. Before December 2026 there was only OpenPolsia.</p>
<div class="box"><table><thead><tr><th></th>${views}${signups}${group("Connected", "Of those sign-ups, with an AI connected by now")}</tr><tr><th>Week of</th>${brandHeads.repeat(3)}</tr></thead><tbody>${weeks}</tbody></table></div>
<div class="box"><table><thead><tr><th></th>${views}${signups}</tr><tr><th>From, last ${days} days</th>${brandHeads.repeat(2)}</tr></thead><tbody>${sources || '<tr><td colspan="5">None yet</td></tr>'}</tbody></table></div>`;
}

/** Sign-ups and connected founders by utm_campaign and by ?ref=
 *  (signup-source.ts campaignReport), the period next to the one before. */
export function campaignSection(r: CampaignReport | null): string {
  const head = `<h2>Campaigns and ?ref= links</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0138 not applied, or the query failed: see the logs).</p>';
  const table = (first: string, rows: CampaignRow[]) =>
    `<div class="box"><table><thead><tr><th>${first}</th><th>Sign-ups</th><th title="Of those sign-ups, with an AI connected by now">Connected</th><th>Sign-ups, ${r.days} days before</th><th>Connected</th></tr></thead><tbody>${
      rows.map((c) => `<tr><td>${c.name === NONE ? "<small>none</small>" : esc(c.name)}</td><td>${c.signups}</td><td>${c.connected}</td><td>${c.signupsBefore}</td><td>${c.connectedBefore}</td></tr>`).join("") || '<tr><td colspan="5">None yet</td></tr>'
    }</tbody></table></div>`;
  return `${head}
<p class="note">New accounts of the last ${r.days} days, without us. ?ref=: the landing address's, else the one of their first AI connection.</p>
${table("utm_campaign", r.byCampaign)}
${table("?ref=", r.byRef)}`;
}

/** What came in and what it cost, per week (from Monday, UTC): wallets and
 *  the sales fee, and the old plan's past payments. */
export interface MoneyWeek {
  week: string;
  plan: number;
  walletIn: number;
  walletUsed: number;
  /** "€1.20 · $3.00": each currency apart */
  fee: string;
  cost: number;
  signups: number;
}

// The ledger's kinds that are money (the rest of the credit was given)
const PAID_IN = "('topup', 'recharge', 'monthly', 'refund', 'dispute', 'dispute_won')";
const GIVEN = "('card_bonus', 'adjustment', 'expiry')";
/** Taken by ad campaigns and given back (credit-lots.ts CREDIT_TO_ADS): neither paid in nor used */
const MOVED = "('ads_balance')";
const weekOf = (col: string) => `date(${col}, 'weekday 0', '-6 days')`;

export async function moneyByWeek(db: D1Database, now = Date.now(), weeks = 8): Promise<MoneyWeek[]> {
  const DAY = 86400_000;
  const monday = Math.floor(now / DAY) * DAY - ((new Date(now).getUTCDay() + 6) % 7) * DAY;
  const from = new Date(monday - (weeks - 1) * 7 * DAY).toISOString();
  const all = async <T>(sql: string) => (await db.prepare(sql).bind(from).all<T>()).results ?? [];
  const [plan, wallet, fees, cost, signups] = await Promise.all([
    all<{ w: string; n: number }>(`SELECT ${weekOf("created_at")} AS w, SUM(amount_usd) AS n FROM revenue_event WHERE created_at >= ? GROUP BY w`),
    all<{ w: string; paid: number; used: number }>(
      `SELECT ${weekOf("created_at")} AS w, SUM(CASE WHEN kind IN ${PAID_IN} THEN amount_micros ELSE 0 END) / 1e6 AS paid,
              -SUM(CASE WHEN kind IN ${PAID_IN} OR kind IN ${GIVEN} OR kind IN ${MOVED} THEN 0 ELSE amount_micros END) / 1e6 AS used
         FROM wallet_ledger WHERE created_at >= ? GROUP BY w`
    ),
    all<{ w: string; currency: string; n: number }>(
      `SELECT ${weekOf("created_at")} AS w, currency, SUM(COALESCE(fee, 0) - fee_refunded) AS n FROM stripe_charge WHERE created_at >= ? AND mode = 'live' GROUP BY w, currency HAVING n <> 0 ORDER BY currency`
    ),
    // Companies' apps as Cloudflare counts them (usage-reconcile.ts, once a
    // day, from 2 December 2026), and the company AI until it was removed
    all<{ w: string; n: number }>(
      `SELECT w, SUM(n) AS n FROM (
         SELECT ${weekOf("day")} AS w, SUM(cloud) AS n FROM usage_drift WHERE day >= substr(?1, 1, 10) AND metric = 'cost_usd' GROUP BY 1
         UNION ALL SELECT ${weekOf("created_at")}, SUM(cost_usd) FROM usage_event WHERE created_at >= ?1 GROUP BY 1) GROUP BY w`
    ),
    all<{ w: string; n: number }>(`SELECT ${weekOf("createdAt")} AS w, COUNT(*) AS n FROM "user" WHERE createdAt >= ? AND ${notEvalUser("id")} GROUP BY w`)
  ]);
  const of = (rows: { w: string; n: number }[], w: string) => Number(rows.find((r) => r.w === w)?.n) || 0;
  return Array.from({ length: weeks }, (_, i) => {
    const week = new Date(monday - i * 7 * DAY).toISOString().slice(0, 10);
    const l = wallet.find((r) => r.w === week);
    return {
      week,
      plan: of(plan, week),
      walletIn: Number(l?.paid) || 0,
      walletUsed: Number(l?.used) || 0,
      fee: fees.filter((f) => f.w === week).map((f) => moneyText(Number(f.n), f.currency)).join(" · "),
      cost: of(cost, week),
      signups: of(signups, week)
    };
  });
}

export function moneySection(rows: MoneyWeek[] | null): string {
  const head = `<h2>Money per week</h2>`;
  if (!rows) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const trs = rows
    .map((r, i) => `<tr><td>${esc(r.week)}${i ? "" : " <small>(so far)</small>"}</td><td>${r.signups}</td><td>${usd(r.walletIn)}</td><td>${usd(r.walletUsed)}</td><td>${esc(r.fee || "–")}</td><td>${usd(r.plan)}</td><td>${usd(r.cost)}</td></tr>`)
    .join("");
  return `${head}
<p class="note">Paid in is credit we owe until it is used; of what is used we keep the 10%. Our own companies are in it.</p>
<div class="box"><table><thead><tr><th>Week of</th><th>Sign-ups</th><th title="Top-ups, less refunds and disputes">Paid into wallets</th><th title="Usage, phone, domains, ads">Used from wallets</th><th title="Live payments of founders' customers, less what went back">Sales fee</th><th>Old plan</th><th title="Companies' apps as Cloudflare counts them, evals included; the company AI until December 2026">Cost</th></tr></thead><tbody>${trs}</tbody></table></div>`;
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
  const head = `<h2>Funnel by source (${r ? r.days : PERIOD} days)</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const sources = r.bySource.map((s) => `<tr><td>${esc(s.source)}</td><td>${esc(s.brand)}</td>${funnelCells(s)}</tr>`).join("");
  const weeks = r.byWeek.map((w) => `<tr><td>${esc(w.week)}</td><td>${esc(w.source)}</td>${funnelCells(w)}</tr>`).join("");
  return `${head}
${r.companiesUnread ? `<p class="note">${r.companiesUnread} companies not read: Live and Sign-up may be low.</p>` : ""}
<div class="box"><table><thead><tr><th>Source</th><th>Brand</th>${FUNNEL_HEAD}</tr></thead><tbody>${sources || '<tr><td colspan="8">None yet</td></tr>'}${sources ? `<tr><td><strong>All</strong></td><td></td>${funnelCells(r.total)}</tr>` : ""}</tbody></table></div>
<div class="box"><table><thead><tr><th>Week of</th><th>Source</th>${FUNNEL_HEAD}</tr></thead><tbody>${weeks || '<tr><td colspan="8">None yet</td></tr>'}</tbody></table></div>`;
}

/** Weekly active founders (retention.ts): WAF now, 12 weeks, cohorts. */
export function retentionSection(r: RetentionReport | null): string {
  const head = `<h2>Weekly active founders</h2>`;
  if (!r) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const pct = (n: number | null, of: number) => (n === null ? "–" : of ? `${n} <small>${Math.round((100 * n) / of)}%</small>` : "0");
  const delta = r.waf.last7 - r.waf.prior7;
  const max = Math.max(1, ...r.weeks.map((w) => w.doing + w.readOnly));
  const bar = (w: { doing: number; readOnly: number }) =>
    `<span class="bar" style="width:${Math.round((60 * w.doing) / max)}px"></span><span class="bar ro" style="width:${Math.round((60 * w.readOnly) / max)}px"></span>`;
  // Newest first; the empty weeks from before the first one say nothing
  const seen = r.weeks.reduce((last, w, i) => (w.doing || w.readOnly ? i : last), 0);
  const weeks = r.weeks
    .slice(0, seen + 1)
    .map((w) => `<tr><td>${esc(w.week)}${w.partial ? " <small>(so far)</small>" : ""}</td><td><strong>${w.doing}</strong></td><td>${w.readOnly}</td><td>${w.doingCalls}</td><td>${bar(w)}</td></tr>`)
    .join("");
  const cohorts = r.cohorts
    .filter((c) => c.founders)
    .map((c) => `<tr><td>${esc(c.week)}</td><td>${c.founders}</td><td>${pct(c.w1, c.founders)}</td><td>${pct(c.w2, c.founders)}</td><td>${pct(c.w4, c.founders)}</td></tr>`)
    .join("");
  return `${head}
<div class="kpis">
<div class="kpi">WAF, 7 days<b>${r.waf.last7}</b><small>${delta >= 0 ? "+" : ""}${delta} vs ${r.waf.prior7} · ${r.waf.readOnly7} only read</small></div>
</div>
<p class="note">Doing: a call that changed something (deploy, write, send, card, domain, payments). Not us, evals or trials. JSON: /admin/api/retention · backfill: POST /admin/api/retention/backfill${r.rollup ? "" : " · migration 0067 not applied"}${r.dataSince ? ` · data since ${esc(r.dataSince)}` : ""}</p>
<div class="box"><table><thead><tr><th>Week of</th><th>Doing</th><th>Only read</th><th>Doing calls</th><th></th></tr></thead><tbody>${weeks}</tbody></table></div>
<div class="box"><table><thead><tr><th>First doing week</th><th>Founders</th><th>W+1</th><th>W+2</th><th>W+4</th></tr></thead><tbody>${cohorts || '<tr><td colspan="5">None yet</td></tr>'}</tbody></table></div>`;
}

/** "20 Dec 20:05" in Amsterdam, the owner's time. */
const amsterdam = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t).replace(",", "");
};

/** Who used their AI in the last 7 days (active-founders.ts), by name and
 *  address, each with Fastmail's search for our mail with them. */
export function recentFoundersSection(rows: RecentFounder[] | null): string {
  const head = `<h2>Active founders, 7 days</h2>`;
  if (!rows) return head + '<p class="note">Not available (the query failed: see the logs).</p>';
  const site = (s: RecentFounder["sites"][number]) => (s.live && s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noreferrer noopener">${esc(s.name)}</a>` : `${esc(s.name)} <small>not live</small>`);
  const body = rows
    .map(
      (r) =>
        `<tr><td>${esc(r.name || "–")}<br><small>${esc(r.email)}</small></td><td>${r.sites.slice(0, 3).map(site).join("<br>") || "<small>no company</small>"}${r.sites.length > 3 ? `<br><small>+${r.sites.length - 3}</small>` : ""}</td><td>${r.calls24h}</td><td>${r.callsAll}</td><td>${esc(amsterdam(r.lastAt))}<br><small>${esc(r.lastTool)} · ${esc(r.client)}</small></td><td>${r.changed ? "yes" : "only read"}</td><td>${r.email ? `<a href="${esc(mailSearchUrl(r.email))}" target="_blank" rel="noreferrer noopener">Mail</a>` : ""}</td></tr>`
    )
    .join("");
  const sum = (k: "calls24h" | "callsAll") => rows.reduce((a, r) => a + r[k], 0);
  return `${head}
<div class="box"><table class="who"><thead><tr><th>Founder</th><th>Website</th><th>Calls, 24 h</th><th>All</th><th>Last call</th><th>Changed something</th><th></th></tr></thead><tbody>${body || '<tr><td colspan="7">None yet</td></tr>'}${rows.length > 1 ? `<tr><td><strong>All ${rows.length}</strong></td><td></td><td>${sum("calls24h")}</td><td>${sum("callsAll")}</td><td></td><td>${rows.filter((r) => r.changed).length} yes</td><td></td></tr>` : ""}</tbody></table></div>`;
}

/** A country's English name, else its code. */
function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch {
    return code;
  }
}

/** Founders by country (founder-country.ts): sign-ups and WAF. */
export function countrySection(r: CountryReport | null): string {
  const head = `<h2>Founders by country</h2>`;
  if (!r) return head + '<p class="note">Not available (migration 0068 not applied, or the query failed).</p>';
  const cells = (c: CountryCounts) => `<td>${c.signups}</td><td>${c.signupsAll}</td><td>${c.waf}</td>`;
  const rows = r.byCountry.map((c) => `<tr><td>${esc(countryName(c.country))} <small>${esc(c.country)}</small></td>${cells(c)}</tr>`).join("");
  return `${head}
<p class="note">Country known for ${r.total.signupsAll - r.unknown.signupsAll} of ${r.total.signupsAll} founders (from sign-up, sign-in or connecting; none before 0068). JSON: /admin/api/countries</p>
<div class="box"><table><thead><tr><th>Country</th><th>Sign-ups ${r.days} d</th><th>All time</th><th>WAF</th></tr></thead><tbody>${rows}<tr><td>Unknown</td>${cells(r.unknown)}</tr><tr><td><strong>All</strong></td>${cells(r.total)}</tr></tbody></table></div>`;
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
 *  connections and how they got the skills. */
export function skillUseSection(rows: SkillUseRow[] | null): string {
  const head = `<h2>Skills by client</h2>`;
  if (!rows) return head + '<p class="note">Not available (migration 0074 not applied, or the query failed).</p>';
  if (!rows.length) return head + '<p class="note">No connections counted yet.</p>';
  const body = rows
    .map((r) => `<tr><td>${esc(r.client)}</td><td>${r.connections}</td><td>${r.sessions}</td><td>${r.declared}</td><td>${r.viaProtocol}</td><td>${r.viaTool}</td><td>${r.never}</td></tr>`)
    .join("");
  return `${head}
<div class="box"><table><thead><tr><th>Client, ${PERIOD} d</th><th>Connections</th><th>Sessions</th><th>Declares skills</th><th>Read over MCP</th><th>Read with readSkill</th><th>Never read</th></tr></thead><tbody>${body}</tbody></table></div>
<p class="note">Declares skills: the client sent the skills extension at initialize. Read over MCP: skills/list, skills/get or skill:// resources. A connection that never reads one works without our skills.</p>`;
}

export async function adminMetricsResponse(env: Env): Promise<Response> {
  const db = env.DB;
  /** One section's numbers; null (and a line in the log) when they can't be read */
  const read = <T>(what: string, p: Promise<T>): Promise<T | null> =>
    p.catch((e) => {
      console.error(`${what} failed`, String(e).slice(0, 200));
      return null;
    });
  const [flatFrom, ours] = await Promise.all([feeFlatFrom(env), ourEmails(env)]);
  // Everyone's milestones (founder-step.ts), for the sign-up funnel and the onboarding
  const milestonesP = founders(env).then((all) => new Map([...all].map(([id, f]) => [id, f.milestones])));
  const [signup, steps, brands, campaigns, money, retention, recent, ideas, builds, sources, funnelBySource, countries, gaps, skillUse] = await Promise.all([
    read("signup funnel", milestonesP.then((milestones) => signupFunnel(db, milestones, PERIOD, Date.now(), ours))),
    read(
      "onboarding",
      milestonesP.then((milestones) => {
        return Promise.all([onboarding(db, milestones, PERIOD, Date.now(), ours), onboarding(db, milestones, PERIOD, Date.now() - PERIOD * 86400_000, ours)]);
      })
    ),
    read("brand report", brandReport(db, PERIOD, Date.now(), ours)),
    read("campaign report", campaignReport(db, PERIOD, Date.now(), ours)),
    read("money per week", moneyByWeek(db)),
    read("retention report", retentionReport(env)),
    read("active founders", recentFounders(env)),
    read("ideas funnel", ideasFunnel(db)),
    read("start builds", startBuilds(db)),
    read("signup sources", signupSources(db, PERIOD)),
    read("source funnel", sourceFunnel(env, { days: PERIOD })),
    read("country report", countryReport(env, { days: PERIOD })),
    read("gap report", gapReport(db, { days: PERIOD })),
    read("skill use report", skillUseReport(db, PERIOD))
  ]);
  const [wallets, mcp, agentTrials, reconcile, mail, webhooks, feeProblems, rebateProblems, overRate, gscPool, topCompanies] = await Promise.all([
    read("wallet overview", walletOverview(db)),
    read("mcp metrics", mcpMetrics(db, PERIOD)),
    read("trial metrics", trialMetrics(db, PERIOD)),
    read("reconcile report", reconcileReport(db)),
    read("mail domains", mailDomainCount(env)),
    read("stripe webhook health", connectWebhookHealth(env)),
    read("fee returns", feeReturnProblems(db)),
    read("fee rebates", feeRebateProblems(db)),
    read("fee over rate", feeOverRate(db, flatFrom, Date.now() - 30 * 86400_000)),
    read("search console pool", gscPoolReport(env)),
    read(
      "most expensive companies",
      db
        .prepare(
          `SELECT c.name, us.email, u.amount AS cost FROM company_usage u JOIN company c ON c.id = u.company_id JOIN "user" us ON us.id = c.user_id
            WHERE u.month = ? AND u.metric = 'cost_usd' AND u.app = '' AND u.amount > 0 AND ${notEvalCompany("u.company_id")} ORDER BY u.amount DESC LIMIT 15`
        )
        .bind(new Date().toISOString().slice(0, 7))
        .all<{ name: string; email: string; cost: number }>()
    )
  ]);
  const expensive = (topCompanies?.results ?? []).map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${usd(u.cost)}</td></tr>`).join("");
  const more = (title: string, html: string) => `<details><summary>${title}</summary>${html}</details>`;

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Metrics</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:960px;margin:0 auto;padding:32px 20px}
h1{font-family:Georgia,'Times New Roman',serif;font-size:32px;margin:0 0 4px}
h2{font-family:Georgia,'Times New Roman',serif;font-size:20px;margin:32px 0 8px}
p.note{color:#555;font-size:14px;margin:4px 0 8px}
.kpis{display:flex;flex-wrap:wrap;gap:12px;margin-top:20px}
.kpi{border:1px solid #e0e0e0;border-radius:8px;padding:12px 16px;min-width:150px}
.kpi b{display:block;font-size:22px;margin-top:4px}
.box{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;white-space:nowrap}
th{color:#555;font-weight:600}
td:not(:first-child),th:not(:first-child){text-align:right}
.bar{display:inline-block;height:10px;background:#111;vertical-align:middle}.bar.ro{background:#ccc}
.funnel .wide{width:50%;text-align:left}.funnel .bar{height:18px;border-radius:3px;min-width:2px}
.kpi small{display:block;color:#555;font-size:12px;margin-top:2px}
.warn{border:1px solid #e0b4b4;background:#fff6f6;color:#8a1c1c;border-radius:8px;padding:4px 16px;margin:16px 0;font-size:14px}
table.who td{vertical-align:top}.who td:nth-child(2),.who th:nth-child(2){text-align:left}.who small{color:#777}
details{border-top:1px solid #e0e0e0;padding:12px 0}details:first-of-type{margin-top:40px}summary{cursor:pointer;font-weight:600}
${TIP_CSS}
${PIE_CSS}
</style></head><body><main>
${webhookWarningsHTML(webhooks ?? [])}
${feeReturnWarningsHTML(feeProblems ?? [])}
${feeRebateWarningsHTML(rebateProblems ?? [])}
${feeOverRateWarningsHTML(overRate ?? [])}
${gscPoolWarningHTML(gscPool)}
<h1>Metrics</h1>
${whoComesSection(signup, brands)}
${signupFunnelSection(signup)}
${onboardingSection(steps?.[0] ?? null, steps?.[1] ?? null)}
${brandSection(brands)}
${campaignSection(campaigns)}
${startBuildsSection(builds ?? [])}
${moneySection(money)}
${retentionSection(retention)}
${recentFoundersSection(recent)}
${ideasFunnelSection(ideas)}
${more("Where founders come from", signupSourcesSection(sources) + sourceFunnelSection(funnelBySource) + countrySection(countries))}
${more("Gaps founders hit", gapSection(gaps))}
<p class="note"><a href="/admin/stuck">Stuck</a>: every founder's step, since when and why, and the milestones in three tracks.</p>
<p class="note"><a href="/admin/onboarding">Onboarding</a>: who signs up, what the founder research found (niche, fit, a photo) and where they stand.</p>
<p class="note"><a href="/admin/context">Company context</a>: every company's one line, stage, KPIs and momentum.</p>
${more("AI connections", mcpSection(mcp) + skillUseSection(skillUse) + trialSection(agentTrials))}
${more("Wallets", walletSection(wallets))}
${more(
  "Our costs",
  `<h2>Most expensive companies, this month</h2>
<div class="box"><table><thead><tr><th>Company</th><th>Founder</th><th>Cost</th></tr></thead><tbody>${expensive || '<tr><td colspan="3">No data yet</td></tr>'}</tbody></table></div>
${mail ? `<p class="note"${mail.warn ? ' style="color:#b00020"' : ""}>Email domains at Resend: ${mail.used} / ${mail.limit}, ${mail.atResend} of companies, ${mail.verified} verified${mail.warn ? ", near the limit" : ""}.</p>` : ""}
${reconcileSection(reconcile, env.RECONCILE_OK === "true", env.RECONCILE_ENFORCE === "true")}`
)}
</main></body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" }
  });
}
