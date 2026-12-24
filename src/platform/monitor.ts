import { escapeHtml, type Env } from "./types";
import { notEvalCompany, notEvalUser } from "./evals";
import { sendOwnerEmail } from "./owner-alert";
import { FORWARDS_PER_DAY, ideasMailLeft } from "./ideas/mail-limit";
import { mailDomainCount } from "../capabilities/email/mail-domain";
import { signupSources } from "./signup-source";
import { sourceFunnel, type FunnelCounts, type SourceFunnelReport } from "./source-funnel";
import { retentionReport, type RetentionReport } from "./retention";

// Scheduled monitoring for the owner: a daily report (revenue vs cost,
// sign-ups, weekly active founders: retention.ts, the funnel per source: source-funnel.ts). Emails go to ADMIN_EMAILS through Resend (owner-alert.ts).

const DAY = 24 * 3600 * 1000;
export const usd = (n: number | null | undefined) => "$" + (n ?? 0).toFixed(2);

/** Customers' numbers leave out eval companies and eval users (evals.ts).
 *  cost: what customers' companies cost (apps, images, mail); admin_cost:
 *  admin runs and everything eval companies cost (money spent, so it
 *  counts in the margin). */
export async function windowStats(env: Pick<Env, "DB">, sinceIso: string) {
  const customer = notEvalCompany("company_id");
  return env.DB.prepare(
    `SELECT
       (SELECT COALESCE(SUM(amount_usd), 0) FROM revenue_event WHERE created_at >= ?1) AS revenue,
       (SELECT COUNT(*) FROM revenue_event WHERE created_at >= ?1) AS payments,
       COALESCE(SUM(CASE WHEN kind NOT LIKE 'admin%' AND ${customer} THEN cost_usd END), 0) AS cost,
       COALESCE(SUM(CASE WHEN kind LIKE 'admin%' OR NOT ${customer} THEN cost_usd END), 0) AS admin_cost,
       (SELECT COUNT(*) FROM "user" WHERE createdAt >= ?1 AND ${notEvalUser("id")}) AS signups
     FROM usage_event WHERE created_at >= ?1 AND estimated = 0`
  )
    .bind(sinceIso)
    .first<any>();
}

/** The daily report's funnel per source (source-funnel.ts): the 8 sources
 *  that connected most, counts only; nothing when no one connected. */
export function funnelEmailHTML(r: SourceFunnelReport | null): string {
  if (!r || !r.total.connected) return "";
  const td = (v: string | number, left = false) => `<td style="padding:2px 8px;text-align:${left ? "left" : "right"}">${v}</td>`;
  const cells = (c: FunnelCounts) =>
    [c.connected, c.company, c.live, c.signup, c.sale, c.week2Eligible ? `${c.week2}/${c.week2Eligible}` : "–"].map((v) => td(v)).join("");
  const rows = r.bySource
    .slice(0, 8)
    .map((s) => `<tr>${td(escapeHtml(s.source), true)}${td(s.brand, true)}${cells(s)}</tr>`)
    .join("");
  const th = (h: string, left = false) => `<th style="padding:2px 8px;text-align:${left ? "left" : "right"};color:#555;font-weight:600">${h}</th>`;
  return `<p style="color:#111;margin-bottom:4px"><strong>Funnel by source, ${r.days} days</strong></p>
<table style="border-collapse:collapse;font-size:13px"><tr>${th("Source", true)}${th("Brand", true)}${["Conn.", "Company", "Live", "Sign-up", "Sale", "Wk 2"].map((h) => th(h)).join("")}</tr>
${rows}<tr>${td("<strong>All</strong>", true)}${td("", true)}${cells(r.total)}</tr></table>`;
}

/** The daily report's line on weekly active founders (retention.ts):
 *  counts only, nothing named. */
export function wafEmailHTML(r: RetentionReport | null): string {
  if (!r) return "";
  const d = r.waf.last7 - r.waf.prior7;
  return `<p style="color:#111"><strong>Weekly active founders:</strong> ${r.waf.last7} made a change in the last 7 days (${d >= 0 ? "+" : ""}${d} vs ${r.waf.prior7} the 7 days before); ${r.waf.readOnly7} only read.${
    r.paid ? ` Paid companies: ${r.paid.companies}.` : ""
  }</p>`;
}

export async function sendDailyReport(env: Env): Promise<void> {
  const now = Date.now();
  const [d1, d7, monthly] = await Promise.all([
    windowStats(env, new Date(now - DAY).toISOString()),
    windowStats(env, new Date(now - 7 * DAY).toISOString()),
    // The monthly top-ups (monthly-topup.ts) that charge now
    env.DB.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) / 100.0 AS usd, COALESCE(SUM(status = 'past_due'), 0) AS failed FROM monthly_topup WHERE status IN ('trialing', 'active', 'past_due') AND ${notEvalUser("user_id")}`
    )
      .first<{ n: number; usd: number; failed: number }>()
      .catch(() => null)
  ]);
  const mail = await mailDomainCount(env).catch(() => null);
  const sources = await signupSources(env.DB, 7, now).catch(() => null);
  const funnel = await sourceFunnel(env, { now }).catch((e) => {
    console.error("source funnel failed", String(e).slice(0, 200));
    return null;
  });
  const retention = await retentionReport(env, { now }).catch((e) => {
    console.error("retention report failed", String(e).slice(0, 200));
    return null;
  });
  const ideasLeft = await ideasMailLeft(env.DB, now).catch(() => 0);
  const mailFull = !!mail && mail.warn;
  const margin = (s: any) => s.revenue - s.cost - s.admin_cost;
  const row = (label: string, a: string, b: string) =>
    `<tr><td style="padding:4px 12px 4px 0;color:#555">${label}</td><td style="padding:4px 12px;text-align:right">${a}</td><td style="padding:4px 0 4px 12px;text-align:right">${b}</td></tr>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;color:#111">
<h2 style="font-family:Georgia,serif;margin:0 0 8px">OpenPolsia daily report</h2>
<table style="border-collapse:collapse">
<tr><th></th><th style="padding:4px 12px;text-align:right">Last 24 h</th><th style="padding:4px 0 4px 12px;text-align:right">Last 7 days</th></tr>
${row("Revenue", usd(d1.revenue) + ` (${d1.payments})`, usd(d7.revenue) + ` (${d7.payments})`)}
${row("Cost", usd(d1.cost), usd(d7.cost))}
${row("Admin &amp; evals (not customers)", usd(d1.admin_cost), usd(d7.admin_cost))}
${row("<strong>Margin</strong>", `<strong>${usd(margin(d1))}</strong>`, `<strong>${usd(margin(d7))}</strong>`)}
${row("Sign-ups", String(d1.signups), String(d7.signups))}
</table>
${wafEmailHTML(retention)}
${funnelEmailHTML(funnel)}
${sources && sources.total ? `<p style="color:#111"><strong>Sign-ups by source, 7 days:</strong> ${sources.bySource.map((x) => `${escapeHtml(x.source)} ${x.signups}`).join(", ")}.</p>` : ""}
${sources?.byEntry?.length ? `<p style="color:#111"><strong>Sign-ups by way in, 7 days:</strong> ${sources.byEntry.map((x) => `${escapeHtml(x.entry)} ${x.signups}`).join(", ")}.</p>` : ""}
<p style="color:#111"><strong>Monthly top-ups now:</strong> ${monthly ? `${monthly.n} (${usd(monthly.usd)} a month), ${monthly.failed} payment failed.` : "could not be read."}</p>
${ideasLeft ? `<p style="color:#b00020"><strong>Mail to ideas@:</strong> ${ideasLeft} more yesterday, over the ${FORWARDS_PER_DAY} a day that are forwarded: not read by anyone.</p>` : ""}
${mail ? `<p style="color:${mailFull ? "#b00020" : "#111"}"><strong>Email domains at Resend:</strong> ${mail.used} of ${mail.limit} in use (${mail.atResend} of companies, ${mail.verified} verified; openpolsia.com, openpolsia.app, firmkit.cc and firmkit.cloud included).${mailFull ? " Close to the plan's domain limit: upgrade Resend or add the domains add-on, then raise RESEND_DOMAIN_LIMIT." : ""}</p>` : ""}
<p style="color:#555">Details: <a href="https://openpolsia.com/admin/metrics">openpolsia.com/admin/metrics</a></p>
</div>`;
  const subject = `${mailFull ? "⚠️ " : ""}OpenPolsia: ${retention ? `${retention.waf.last7} WAF, ` : ""}${monthly ? `${usd(monthly.usd)} monthly top-ups, ` : ""}${usd(d1.revenue)} revenue, ${usd(d1.cost)} cost in 24 h`;
  await sendOwnerEmail(env, subject, html);
}
