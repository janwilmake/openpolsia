// /admin/context: every company's context fields (company-context.ts), all
// of them for all companies: Jan decided /admin sees everything, for the
// quality of what the founders' AIs write. JSON: /admin/api/context.
import { escapeHtml as esc } from "../types";
import { allContexts, isoWeek, type AdminContextRow } from "../company-context";

export function adminContextHTML(rows: AdminContextRow[] | null, now = Date.now()): string {
  const week = isoWeek(now);
  const set = rows?.filter((r) => r.context.updatedAt || r.stored.week) ?? [];
  const body = !rows
    ? '<p class="note">Not available (migration 0134 not applied, or the query failed).</p>'
    : `<p class="note">${set.length} of ${rows.length} companies have context. Momentum: log entries done in ${esc(week)} by the founder and team / by routines; stored: the week of the last log write.</p>
<div class="box"><table><thead><tr><th>Company</th><th>Owner</th><th>One line</th><th>Stage</th><th>KPIs</th><th>This week</th><th>Stored</th><th>Updated</th></tr></thead><tbody>${rows
        .map((r) => {
          const c = r.context;
          const kpis = c.kpis.map((k) => esc(`${k.name}: ${k.value}${k.period ? ` (${k.period})` : ""}${k.asOf ? ` @${k.asOf}` : ""}`)).join("<br>");
          const stored = r.stored.week ? `${esc(r.stored.week)}: ${r.stored.founderAndTeam ?? 0} / ${r.stored.engine ?? 0}` : "";
          return `<tr><td>${esc(r.name)}<br><small>${esc(r.slug)} · ${esc(r.id)}</small></td><td>${esc(r.owner ?? "")}</td><td class="w">${esc(c.oneLiner ?? "")}</td><td>${esc(c.stage ?? "")}</td><td class="w">${kpis}</td><td>${c.momentum.founderAndTeam} / ${c.momentum.engine}</td><td>${stored}</td><td>${esc((c.updatedAt ?? "").slice(0, 16).replace("T", " "))}${c.source ? `<br><small>${esc(c.source)}</small>` : ""}</td></tr>`;
        })
        .join("")}</tbody></table></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Company context — Admin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:1400px;margin:0 auto;padding:32px 20px}
h1{font-family:Georgia,'Times New Roman',serif;font-size:32px;margin:0 0 4px}
p.note{color:#555;font-size:14px;margin:4px 0 12px}
.box{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top;white-space:nowrap}
td.w{white-space:normal;min-width:200px}
th{color:#555;font-weight:600}
small{color:#777}
</style></head><body><main>
<h1>Company context</h1>
${body}
</main></body></html>`;
}

export async function adminContextResponse(db: D1Database): Promise<Response> {
  return new Response(adminContextHTML(await allContexts(db)), { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
