import { escapeHtml as esc, type Env } from "../types";
import { usd } from "../monitor";
import { subscriptionStats } from "../stripe";
import { notEvalCompany, notEvalUser } from "../evals";
import { mailDomainCount, MAIL_DOMAIN_WARN_AT } from "../mail-domain";
import { reconcileReport, RECONCILE } from "../usage-reconcile";
import { USAGE_METRICS, usageCost, type UsageMetric } from "../usage";
import { connectWebhookHealth, feeReturnProblems, moneyText, type WebhookHealth, type FeeReturnProblem } from "../stripe-connect";
import { feeRebateProblems, type FeeMonthProblem } from "../stripe-fee-rebates";
import { mcpMetrics } from "../mcp";

// Customers' numbers leave out eval companies and eval users (evals.ts);
// AI runs started from the admin API (admin_chat, admin_task, admin_parallel_*,
// admin_image) and everything eval companies cost show as their own column.
// Total cost and margin include them (it is money spent).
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
      return `<p>${head} (the AI and the dashboard read recent charges from Stripe instead).${last}</p>`;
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
          r.by_stripe ? "fee returned by Stripe (refund made through the API)" : `${esc(moneyText(Number(r.returned) || 0, r.currency || ""))} returned by OpenPolsia`
        } · ${esc(String(r.at).slice(0, 16).replace("T", " "))} UTC</li>`
    )
    .join("");
  return `<div class="warn"><p><strong>Fees returned for refunds that didn't go through</strong> (not taken back by themselves):</p><ul>${items}</ul></div>`;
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

/** Final task outcomes of the last 7 days: one row per setup step (the
 *  website-copy step has the website in its title, so those are grouped), and
 *  one row for all other tasks. Also served at /admin/api/task-outcomes. */
export async function taskOutcomes(db: D1Database) {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT CASE WHEN setup = 1 THEN
                CASE WHEN title LIKE 'Research % and create a similar business'
                     THEN 'Research <website> and create a similar business' ELSE title END
              ELSE 'All other tasks' END AS task,
              MAX(setup) AS setup, COUNT(*) AS runs,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM task_event WHERE created_at >= ? AND ${CUSTOMER_USAGE}
        GROUP BY task ORDER BY MAX(setup) DESC, runs DESC`
    )
    .bind(since)
    .all<{ task: string; setup: number; runs: number; completed: number; failed: number }>();
  const tasks = (results ?? []).map((r) => ({
    ...r,
    setup: r.setup === 1,
    failure_pct: r.runs ? Math.round((1000 * r.failed) / r.runs) / 10 : 0
  }));
  return { since, tasks };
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
<p class="note">Once a day (07:00 UTC) Cloudflare's GraphQL numbers for every app Durable Object (requests, active time, rows read and written, WebSocket messages) are compared with what OpenPolsia counted, per company and UTC day. Days count once complete at Cloudflare (${RECONCILE.settleMs / 3600_000} hours after they end); later days are only a signal. Budget stop: ${enforceOn ? "counts the higher of the two (RECONCILE_ENFORCE)" : "OpenPolsia's numbers only; Cloudflare's are recorded here (RECONCILE_ENFORCE isn't \"true\")"}. Override per company: POST /admin/api/company/:id/usage/cloud {month, ignore} and /usage/budget {usd, force}. Flagged: Cloudflare's cost over ours by more than ${Math.round((RECONCILE.flagRatio - 1) * 100)}% and $${RECONCILE.flagUsd}. Budgets above $20: ${raiseOn ? "allowed (RECONCILE_OK)" : "not yet (RECONCILE_OK isn't \"true\")"}. Run now: POST /admin/api/usage/reconcile.</p>`;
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

/** Outside agents over MCP (mcp.ts): tools/call per day and tool, and
 *  grants made and revoked per day (last 30 days). */
function mcpSection(m: Awaited<ReturnType<typeof mcpMetrics>> | null): string {
  const head = `<h2>MCP (last 30 days)</h2>`;
  if (!m) return head + '<p class="note">Not available (migration 0038 not applied, or the query failed).</p>';
  const calls = m.calls
    .map((r) => `<tr><td>${esc(r.day)}</td><td>${esc(r.tool)}</td><td>${r.calls}</td><td>${r.errors}</td></tr>`)
    .join("");
  const grants = m.grants.map((g) => `<tr><td>${esc(g.day)}</td><td>${g.made}</td><td>${g.revoked}</td></tr>`).join("");
  return `${head}
<div class="box"><table><thead><tr><th>Day</th><th>Tool</th><th>Calls</th><th>Errors</th></tr></thead><tbody>${calls || '<tr><td colspan="4">No calls yet</td></tr>'}</tbody></table></div>
<div class="box"><table><thead><tr><th>Day</th><th>Grants made</th><th>Revoked</th></tr></thead><tbody>${grants || '<tr><td colspan="3">None yet</td></tr>'}</tbody></table></div>`;
}

export async function adminMetricsResponse(env: Env): Promise<Response> {
  const db = env.DB;
  const [weeks, totals, byGroup, topUsers, since] = await Promise.all([
    db
      .prepare(
        `WITH w AS (
           SELECT date(created_at, 'weekday 0', '-6 days') wk, 0 rev, cost_usd cost,
                  CASE WHEN kind IN ('chat','task') AND ${CUSTOMER_USAGE} THEN cost_usd ELSE 0 END ai,
                  CASE WHEN kind LIKE 'parallel%' AND ${CUSTOMER_USAGE} THEN cost_usd ELSE 0 END par,
                  CASE WHEN ${ADMIN_OR_EVAL} THEN cost_usd ELSE 0 END adm,
                  CASE WHEN kind = 'task' AND ${CUSTOMER_USAGE} THEN quantity ELSE 0 END tasks, 0 signups, estimated est
             FROM usage_event
           UNION ALL
           SELECT date(created_at, 'weekday 0', '-6 days'), amount_usd, 0, 0, 0, 0, 0, 0, 0 FROM revenue_event
           UNION ALL
           SELECT date(createdAt, 'weekday 0', '-6 days'), 0, 0, 0, 0, 0, 0, 1, 0 FROM "user" WHERE ${notEvalUser("id")}
         )
         SELECT wk, SUM(signups) signups, SUM(rev) revenue, SUM(ai) ai, SUM(par) par, SUM(adm) adm,
                SUM(cost) cost, SUM(tasks) tasks, MAX(est) est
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
                COUNT(DISTINCT c.user_id) users, SUM(u.cost_usd) cost,
                SUM(CASE WHEN u.kind = 'task' THEN 1 ELSE 0 END) tasks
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
  const mail = await mailDomainCount(db).catch(() => null);
  const webhooks = await connectWebhookHealth(env).catch((e) => {
    console.error("stripe webhook health failed", String(e).slice(0, 200));
    return [] as WebhookHealth[];
  });
  const feeProblems = await feeReturnProblems(db).catch(() => [] as FeeReturnProblem[]);
  const rebateProblems = await feeRebateProblems(db).catch(() => [] as FeeMonthProblem[]);
  const outcomes = await taskOutcomes(db).catch((e) => {
    console.error("task outcomes failed", String(e).slice(0, 200));
    return null;
  });
  const outcomeRows = (outcomes?.tasks ?? [])
    .map(
      (t) =>
        `<tr><td>${t.setup ? esc(t.task) : `<em>${esc(t.task)}</em>`}</td><td>${t.runs}</td><td>${t.completed}</td><td>${t.failed}</td><td>${t.failure_pct}%</td></tr>`
    )
    .join("");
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
        `<tr><td>${esc(w.wk)}${w.est ? ' <span title="AI cost estimated from activity">(est.)</span>' : ''}</td><td>${w.signups}</td><td>${w.tasks}</td><td>${usd(w.revenue)}</td><td>${usd(w.ai)}</td><td>${usd(w.par)}</td><td>${usd(w.adm)}</td><td><strong>${usd(w.revenue - w.cost)}</strong></td></tr>`
    )
    .join("");
  const groups = (byGroup.results ?? [])
    .map(
      (g: any) =>
        `<tr><td>${esc(g.grp)}</td><td>${g.users}</td><td>${g.tasks}</td><td>${usd(g.cost)}</td><td>${usd(g.users ? g.cost / g.users : 0)}</td></tr>`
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
.warn{border:1px solid #e0b4b4;background:#fff6f6;color:#8a1c1c;border-radius:8px;padding:4px 16px;margin:16px 0;font-size:14px}
</style></head><body><main>
${webhookWarningsHTML(webhooks)}
${feeReturnWarningsHTML(feeProblems)}
${feeRebateWarningsHTML(rebateProblems)}
<h1>Revenue vs cost</h1>
<p class="note">Live tracking since 29 Nov 2026 (AI cost per call from real token counts; Parallel cost estimated per call). Earlier weeks are backfilled: revenue from Stripe, AI cost estimated. Totals below cover the whole period.</p>
<h2>Subscriptions now (Stripe)</h2>
${subs ? `<div class="kpis">
<div class="kpi">Paying<b>${subs.paying}</b></div>
<div class="kpi">MRR<b>${usd(subs.mrr)}</b></div>
<div class="kpi">On trial<b>${subs.trialing}</b></div>
<div class="kpi">Payment failed<b>${subs.pastDue + subs.unpaid}</b></div>
</div>
<p class="note">Renewing in the next 7 days: ${subs.renewNext7Days}. Trials ending in the next 3 days: ${subs.trialsEndNext3Days}.</p>` : '<p class="note">Stripe could not be reached.</p>'}
<h2>All time</h2>
<div class="kpis">
<div class="kpi">Revenue<b>${usd(totals?.revenue)}</b></div>
<div class="kpi">Cost (AI + Parallel)<b>${usd(totals?.cost)}</b></div>
<div class="kpi">of which admin &amp; evals<b>${usd(totals?.adm)}</b></div>
<div class="kpi">Margin<b>${usd(margin)}</b></div>
<div class="kpi">Payments<b>${totals?.payments ?? 0}</b></div>
${mail ? `<div class="kpi"${mail.atResend >= MAIL_DOMAIN_WARN_AT ? ' style="border-color:#b00020;color:#b00020"' : ""}>Email domains at Resend<b>${mail.atResend}</b><small>${mail.verified} verified${mail.atResend >= MAIL_DOMAIN_WARN_AT ? ", near the plan limit" : ""}</small></div>` : ""}
</div>
<h2>Per week</h2>
<p class="note">AI cost, Parallel, tasks run and sign-ups are customers' only. "Admin &amp; evals": AI runs started from the admin API (support chat turns and tasks) and everything eval companies cost; it counts in the margin.</p>
<p class="note">Weeks start on Monday. Before 29 Nov 2026, revenue comes from Stripe payments, and AI cost (marked est.) is estimated from each week's AI steps at the measured old-model rate. The AI did not run from late August to 29 Nov 2026.</p>
<div class="box"><table><thead><tr><th>Week of</th><th>Sign-ups</th><th>Tasks run</th><th>Revenue</th><th>AI cost</th><th>Parallel</th><th>Admin &amp; evals</th><th>Margin</th></tr></thead><tbody>${rows || '<tr><td colspan="8">No data yet</td></tr>'}</tbody></table></div>
<h2>Task outcomes (last 7 days)</h2>
<p class="note">Final outcome of each task run: setup steps one by one, then all other tasks together. Runs the AI provider turned away and that succeeded on a later retry count once, as completed. Also at /admin/api/task-outcomes.</p>
<div class="box"><table><thead><tr><th>Task</th><th>Runs</th><th>Completed</th><th>Failed</th><th>Failure %</th></tr></thead><tbody>${outcomeRows || `<tr><td colspan="5">${outcomes ? "No task runs yet" : "Not available right now"}</td></tr>`}</tbody></table></div>
${reconcileHtml}
${mcpHtml}
<h2>Funnel by sign-up month</h2>
<p class="note">Clicked trial = opened Stripe checkout. Started trial = completed checkout (card added). Paid = a recorded payment; that only exists since tracking started on 29 Nov 2026, earlier payers aren't linked to users. Active now includes trials.</p>
<div class="box"><table><thead><tr><th>Month</th><th>Sign-ups</th><th>Made a company</th><th>Clicked trial</th><th>Started trial</th><th>Paid</th><th>Active now</th></tr></thead><tbody>${funnelRows || '<tr><td colspan="7">No data</td></tr>'}</tbody></table></div>
<h2>Cost by user type</h2>
<p class="note">"Not (yet) paying" includes users in their free trial and free users.</p>
<div class="box"><table><thead><tr><th>Group</th><th>Users</th><th>Tasks run</th><th>Cost</th><th>Cost per user</th></tr></thead><tbody>${groups || '<tr><td colspan="5">No data yet</td></tr>'}</tbody></table></div>
<h2>Most expensive users</h2>
<div class="box"><table><thead><tr><th>User</th><th>Cost</th><th>Revenue</th><th>Margin</th></tr></thead><tbody>${users || '<tr><td colspan="4">No data yet</td></tr>'}</tbody></table></div>
</main></body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" }
  });
}
