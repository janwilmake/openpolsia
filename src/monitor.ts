import type { Env } from "./types";
import { subscriptionStats } from "./stripe";
import { notEvalCompany, notEvalUser } from "./evals";
import { sendOwnerEmail } from "./owner-alert";
import { mailDomainCount, MAIL_DOMAIN_WARN_AT } from "./mail-domain";
import { companyAiEnabled } from "./company-ai";

// Scheduled monitoring for the owner:
// - a daily report (revenue vs cost, tasks, failures, sign-ups)
// - an hourly health check that alerts when the AI fails and nothing
//   succeeds (both about the company AI only while it runs: company-ai.ts)
// Emails go to ADMIN_EMAILS through Resend (owner-alert.ts).

const DAY = 24 * 3600 * 1000;
export const usd = (n: number | null | undefined) => "$" + (n ?? 0).toFixed(2);
const pct = (n: number) => (isFinite(n) ? Math.round(n * 100) + "%" : "–");

/** Customers' numbers leave out eval companies and eval users (evals.ts).
 *  admin_cost: AI runs from the admin API and everything eval companies
 *  cost (money spent, so it counts in the margin). */
export async function windowStats(env: Pick<Env, "DB">, sinceIso: string) {
  const customer = notEvalCompany("company_id");
  return env.DB.prepare(
    `SELECT
       (SELECT COALESCE(SUM(amount_usd), 0) FROM revenue_event WHERE created_at >= ?1) AS revenue,
       (SELECT COUNT(*) FROM revenue_event WHERE created_at >= ?1) AS payments,
       COALESCE(SUM(CASE WHEN kind IN ('chat','task') AND ${customer} THEN cost_usd END), 0) AS ai_cost,
       COALESCE(SUM(CASE WHEN kind LIKE 'parallel%' AND ${customer} THEN cost_usd END), 0) AS parallel_cost,
       COALESCE(SUM(CASE WHEN kind LIKE 'admin%' OR NOT ${customer} THEN cost_usd END), 0) AS admin_cost,
       COALESCE(SUM(CASE WHEN kind = 'task' AND ${customer} THEN quantity END), 0) AS tasks,
       COALESCE(SUM(CASE WHEN kind = 'task_failed' AND ${customer} THEN 1 END), 0) AS tasks_failed,
       COALESCE(SUM(CASE WHEN kind = 'chat' AND ${customer} THEN quantity END), 0) AS chats,
       COALESCE(SUM(CASE WHEN kind = 'chat_failed' AND ${customer} THEN 1 END), 0) AS chats_failed,
       COALESCE(SUM(CASE WHEN ${customer} THEN cache_read_tokens END), 0) AS cache_read,
       COALESCE(SUM(CASE WHEN ${customer} THEN input_tokens + cache_read_tokens + cache_write_tokens END), 0) AS input_total,
       (SELECT COUNT(*) FROM "user" WHERE createdAt >= ?1 AND ${notEvalUser("id")}) AS signups
     FROM usage_event WHERE created_at >= ?1 AND estimated = 0`
  )
    .bind(sinceIso)
    .first<any>();
}

export async function sendDailyReport(env: Env): Promise<void> {
  const now = Date.now();
  const [d1, d7, active] = await Promise.all([
    windowStats(env, new Date(now - DAY).toISOString()),
    windowStats(env, new Date(now - 7 * DAY).toISOString()),
    env.DB.prepare(`SELECT COUNT(*) n FROM user_billing WHERE subscription_status = 'active' AND ${notEvalUser("user_id")}`).first<any>()
  ]);
  const subs = await subscriptionStats(env).catch(() => null);
  const mail = await mailDomainCount(env.DB).catch(() => null);
  const mailFull = !!mail && mail.atResend >= MAIL_DOMAIN_WARN_AT;
  const margin = (s: any) => s.revenue - s.ai_cost - s.parallel_cost - s.admin_cost;
  const row = (label: string, a: string, b: string) =>
    `<tr><td style="padding:4px 12px 4px 0;color:#555">${label}</td><td style="padding:4px 12px;text-align:right">${a}</td><td style="padding:4px 0 4px 12px;text-align:right">${b}</td></tr>`;
  // (only while the company AI runs, company-ai.ts)
  const failing = companyAiEnabled() && d1.tasks_failed + d1.chats_failed > 0 && d1.tasks + d1.chats === 0;
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;color:#111">
<h2 style="font-family:Georgia,serif;margin:0 0 8px">OpenPolsia daily report</h2>
${failing ? '<p style="color:#b00020"><strong>Warning: AI calls are failing and none succeeded in the last 24 hours.</strong></p>' : ""}
<table style="border-collapse:collapse">
<tr><th></th><th style="padding:4px 12px;text-align:right">Last 24 h</th><th style="padding:4px 0 4px 12px;text-align:right">Last 7 days</th></tr>
${row("Revenue", usd(d1.revenue) + ` (${d1.payments})`, usd(d7.revenue) + ` (${d7.payments})`)}
${row("AI cost", usd(d1.ai_cost), usd(d7.ai_cost))}
${row("Parallel cost (est.)", usd(d1.parallel_cost), usd(d7.parallel_cost))}
${row("Admin &amp; evals (not customers)", usd(d1.admin_cost), usd(d7.admin_cost))}
${row("<strong>Margin</strong>", `<strong>${usd(margin(d1))}</strong>`, `<strong>${usd(margin(d7))}</strong>`)}
${row("Tasks run / failed", `${d1.tasks} / ${d1.tasks_failed}`, `${d7.tasks} / ${d7.tasks_failed}`)}
${row("Chat replies / failed", `${d1.chats} / ${d1.chats_failed}`, `${d7.chats} / ${d7.chats_failed}`)}
${row("Cache hit rate", pct(d1.cache_read / d1.input_total), pct(d7.cache_read / d7.input_total))}
${row("Sign-ups", String(d1.signups), String(d7.signups))}
</table>
<p style="color:#111"><strong>Subscriptions now:</strong> ${subs ? `${subs.paying} paying (${usd(subs.mrr)} MRR), ${subs.trialing} on trial, ${subs.pastDue + subs.unpaid} payment failed. Renewing in 7 days: ${subs.renewNext7Days}; trials ending in 3 days: ${subs.trialsEndNext3Days}.` : "Stripe could not be reached."}</p>
${mail ? `<p style="color:${mailFull ? "#b00020" : "#111"}"><strong>Email domains at Resend:</strong> ${mail.atResend} (${mail.verified} verified).${mailFull ? " Close to the plan's domain limit (Pro: 10, openpolsia.com and openpolsia.app included): upgrade Resend or add the domains add-on." : ""}</p>` : ""}
<p style="color:#555">Active subscriptions in the app (incl. trials): ${active?.n ?? 0}. Details: <a href="https://openpolsia.com/admin/metrics">openpolsia.com/admin/metrics</a></p>
</div>`;
  const subject = `${failing || mailFull ? "⚠️ " : ""}OpenPolsia: ${subs ? `${usd(subs.mrr)} MRR, ` : ""}${usd(d1.revenue)} revenue, ${usd(d1.ai_cost + d1.parallel_cost)} cost in 24 h`;
  await sendOwnerEmail(env, subject, html);
}

// Alert when the AI is failing: at least 3 failures and no successes in the
// last 6 hours. At most one alert per 6 hours.
export async function checkHealth(env: Env): Promise<void> {
  // No company AI, no alert about it (company-ai.ts)
  if (!companyAiEnabled()) return;
  const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
  const s = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('task','chat') THEN 1 END), 0) ok,
            COALESCE(SUM(CASE WHEN kind IN ('task_failed','chat_failed') THEN 1 END), 0) failed
       FROM usage_event WHERE created_at >= ? AND estimated = 0 AND ${notEvalCompany("company_id")}`
  )
    .bind(since)
    .first<any>();
  if (!s || s.failed < 3 || s.ok > 0) return;
  const last = await env.DB.prepare(`SELECT last_sent FROM alert_log WHERE kind = 'ai_failing'`).first<any>();
  if (last && Date.parse(last.last_sent) > Date.now() - 6 * 3600 * 1000) return;
  await env.DB.prepare(
    `INSERT INTO alert_log (kind, last_sent) VALUES ('ai_failing', ?)
     ON CONFLICT(kind) DO UPDATE SET last_sent = excluded.last_sent`
  )
    .bind(new Date().toISOString())
    .run();
  await sendOwnerEmail(
    env,
    "⚠️ OpenPolsia AI is failing",
    `<p>In the last 6 hours ${s.failed} AI calls failed and none succeeded. Check the Anthropic key, the spend limit and billing.</p>
<p><a href="https://openpolsia.com/admin/metrics">openpolsia.com/admin/metrics</a></p>`
  );
}
