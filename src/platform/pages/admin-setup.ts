// /admin/setup (JSON: /admin/api/setup): each company's setup plan
// (setup-plan.ts: the one its AI wrote, else its business type's default)
// and where each item stands, from our data. On top, per item of the menu:
// in how many plans, done, begun, clicked away. Emails are shown: the
// owner's page. Below, how the plans went (setup-measure.ts; JSON:
// /admin/api/setup/measure): per item, planned, done, the days between, and
// the 14 days before and after it was done.
import { SETUP_ITEM_IDS, SETUP_MENU, setupReport, type ItemState, type SetupReport } from "../setup-plan";
import { AROUND_DAYS, measureReport, type MeasureReport } from "../setup-measure";
import { moneyText } from "../../capabilities/payments/money";
import { escapeHtml as esc } from "../types";

const MARK: Record<ItemState, string> = { done: "✓", started: "…", open: "○", later: "–" };

/** What the money came to, per currency ("–": nothing) */
const paidText = (m: Record<string, number>) =>
  Object.entries(m)
    .filter(([, v]) => v)
    .map(([c, v]) => moneyText(v, c))
    .join(" + ") || "–";
const two = (b: number | string, a: number | string) => `${b} → ${a}`;

/** How the plans went (setup-measure.ts); undefined: not asked */
export function measureHTML(m: MeasureReport | null | undefined): string {
  if (m === undefined) return "";
  const head = "<h2>Measured</h2>";
  if (!m) return `${head}<p class="note">Not available (the query failed).</p>`;
  if (!m.on) return `${head}<p class="note">Not on yet: migration 0209 (setup_item) isn't applied.</p>`;
  const rows = SETUP_ITEM_IDS.filter((k) => m.items[k].planned).map((k) => {
    const x = m.items[k];
    return `<tr><td>${esc(k)}</td><td class="n">${x.planned}</td><td class="n">${x.byAi}</td><td class="n">${x.byDefault}</td><td class="n">${x.removed}</td><td class="n">${x.replaced}</td><td class="n">${x.done}</td><td class="n">${x.doneAlready}</td><td class="n">${x.medianDays ?? "–"}</td><td class="n">${x.counted}</td><td class="n">${x.visitors ? two(x.visitors.before, x.visitors.after) : "–"}</td><td class="n">${x.signups ? two(x.signups.before, x.signups.after) : "–"}</td><td class="n">${x.counted ? two(x.payments.before, x.payments.after) : "–"}</td><td class="n">${x.counted ? esc(two(paidText(x.paid.before), paidText(x.paid.after))) : "–"}</td></tr>`;
  });
  return `${head}
<p class="note">Every company's items since ${m.since ? esc(m.since.slice(0, 10)) : "(none yet)"}: when each came into the plan, who chose it (the AI: founder, teammate or a routine; or the type's default; one of the default's that the AI's plan kept counts as the AI's), when our data first said done (when the plan was saved, else the daily job: up to a day late), and the ${AROUND_DAYS} days before and after. Dropped: the AI's items that left the plan before they were done. Replaced: the default's that left (the AI wrote a plan, or the business type changed). Done already: done when it came into the plan (one the daily job saw first: when it looked); not in the days or the before and after. Visitors and forms sent: the median company's ${AROUND_DAYS} days before → after. Payments: live ones, summed over the companies, with what they brought less refunds. Counted: done at least ${AROUND_DAYS + 1} days ago (a day for the last one to come in). Privacy, mobile-app and newsletter are never done here (the company's own object isn't asked). Not us, not evals or agent trials. <b>The numbers are small: read them, don't chase them.</b></p>
${rows.length ? `<div class="box"><table><thead><tr><th>Item</th><th class="n">Planned</th><th class="n">By AI</th><th class="n">Default</th><th class="n">Dropped</th><th class="n">Replaced</th><th class="n">Done</th><th class="n">Done already</th><th class="n">Days to done (median)</th><th class="n">Counted</th><th class="n">Visitors</th><th class="n">Forms sent</th><th class="n">Payments</th><th class="n">Paid</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : '<p class="note">Nothing recorded yet.</p>'}`;
}

export function adminSetupHTML(r: SetupReport | null, m?: MeasureReport | null): string {
  const body = !r
    ? '<p class="note">Not available (the query failed).</p>'
    : `<p class="note">${r.companies.length} companies used in the last ${r.days} days${r.capped ? " (the ones used last: there are more)" : ""}, each with the plan its AI wrote, else its business type's default (businessFit's type, else &ldquo;other&rdquo;). Done is our data's, never the AI's. Not us, not evals or agent trials. The company's own object (privacy, installable, newsletter) is asked only for the 50 used last.</p>
<div class="box"><table><thead><tr><th>Item</th><th>Marks it done</th><th class="n">In plans</th><th class="n">Done</th><th class="n">Begun</th><th class="n">Later</th></tr></thead><tbody>${SETUP_ITEM_IDS.map(
        (k) => `<tr><td>${esc(k)}</td><td>${esc(SETUP_MENU[k].done)}</td><td class="n">${r.items[k].planned}</td><td class="n">${r.items[k].done}</td><td class="n">${r.items[k].started}</td><td class="n">${r.items[k].later}</td></tr>`
      ).join("")}</tbody></table></div>
<h2>Companies</h2>
<div class="box"><table><thead><tr><th>Company</th><th>Type</th><th>By</th><th>Plan</th></tr></thead><tbody>${r.companies
        .map(
          (c) =>
            `<tr><td>${esc(c.name || c.slug)}<br><small>${esc(c.slug)} · ${esc(c.owner || "")}</small></td><td>${esc(c.type)}</td><td>${c.by === "ai" ? `AI${c.source ? ` <small>${esc(c.source)}</small>` : ""}` : "default"}</td><td class="w">${c.rows
              .map((x) => `<span class="it ${x.state}" title="${esc(`${SETUP_MENU[x.item].done}${x.note ? `: ${x.note}` : ""}`)}">${MARK[x.state]} ${esc(x.item)}${x.note ? ` <small>${esc(x.note)}</small>` : ""}</span>`)
              .join("")}</td></tr>`
        )
        .join("")}</tbody></table></div>`;
  const measured = measureHTML(m);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Setup plans — Admin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:1400px;margin:0 auto;padding:32px 20px}
h1,h2{font-family:Georgia,'Times New Roman',serif}h1{font-size:32px;margin:0 0 4px}h2{font-size:21px;margin:32px 0 8px}
p.note{color:#555;font-size:14px;margin:4px 0 12px}
.box{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top;white-space:nowrap}
.n{text-align:right;font-variant-numeric:tabular-nums}
td.w{white-space:normal}
th{color:#555;font-weight:600}
small{color:#777}
.it{display:inline-block;margin:0 10px 4px 0}
.it.done{color:#2f5d46}.it.started{color:#b7791f}.it.later{color:#999}
</style></head><body><main>
<h1>Setup plans</h1>
${body}
${measured}
</main></body></html>`;
}

export async function adminSetupResponse(env: Parameters<typeof setupReport>[0], leaveOut: string[]): Promise<Response> {
  const [r, m] = await Promise.all([
    setupReport(env, { leaveOut }).catch((e) => (console.error("setup report failed", String(e).slice(0, 120)), null)),
    measureReport(env.DB, { leaveOut }).catch((e) => (console.error("setup measure report failed", String(e).slice(0, 120)), null))
  ]);
  return new Response(adminSetupHTML(r, m), { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
