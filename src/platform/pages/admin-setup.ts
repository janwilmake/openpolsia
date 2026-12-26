// /admin/setup (JSON: /admin/api/setup): each company's setup plan
// (setup-plan.ts: the one its AI wrote, else its business type's default)
// and where each item stands, from our data. On top, per item of the menu:
// in how many plans, done, begun, clicked away. Emails are shown: the
// owner's page.
import { SETUP_ITEM_IDS, SETUP_MENU, setupReport, type ItemState, type SetupReport } from "../setup-plan";
import { escapeHtml as esc } from "../types";

const MARK: Record<ItemState, string> = { done: "✓", started: "…", open: "○", later: "–" };

export function adminSetupHTML(r: SetupReport | null): string {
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
</main></body></html>`;
}

export async function adminSetupResponse(env: Parameters<typeof setupReport>[0], leaveOut: string[]): Promise<Response> {
  const r = await setupReport(env, { leaveOut }).catch((e) => (console.error("setup report failed", String(e).slice(0, 120)), null));
  return new Response(adminSetupHTML(r), { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
