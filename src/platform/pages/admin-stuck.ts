// /admin/stuck (JSON: /admin/api/stuck): where every founder stands. On top
// the three tracks, how many people reached each milestone, all time and of
// the last 30 days' sign-ups; then who is on which step, the longest stuck
// first (founder-step.ts, kept every hour). Emails are shown: the owner's page.
import { STEPS, TRACKS, stuckReport, type Milestone, type StepId, type StuckReport, type Track } from "../founder-step";
import { plansNext, planLine } from "../setup-plan";
import type { Env } from "../types";
import { escapeHtml as esc } from "../types";

const ago = (iso: string | null, now: number): string => {
  if (!iso) return "";
  const h = Math.max(0, (now - Date.parse(iso)) / 3600_000);
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`;
};
const share = (n: number, of: number) => (of ? ` <small>${Math.round((100 * n) / of)}%</small>` : "");

export function adminStuckHTML(r: StuckReport | null, now = Date.now()): string {
  const track = (t: Track) =>
    `<div class="box"><table><thead><tr><th>${TRACKS[t].name}</th><th class="n">30 days</th><th class="n">All time</th></tr></thead><tbody>${Object.entries(TRACKS[t].steps)
      .map(([k, name]) => `<tr><td>${esc(name)}</td><td class="n">${r!.totals[k as Milestone].recent}${share(r!.totals[k as Milestone].recent, r!.people.recent)}</td><td class="n">${r!.totals[k as Milestone].all}${share(r!.totals[k as Milestone].all, r!.people.all)}</td></tr>`)
      .join("")}</tbody></table></div>`;
  const dots = (m: StuckReport["rows"][number]["milestones"]) =>
    (Object.keys(TRACKS) as Track[])
      .map((t) => `<span class="tr">${Object.entries(TRACKS[t].steps).map(([k, name]) => `<i class="${m[k as Milestone] ? "on" : ""}" title="${esc(`${name}: ${m[k as Milestone]?.slice(0, 10) ?? "not yet"}`)}"></i>`).join("")}</span>`)
      .join("");
  const on = new Map<StepId, { n: number; stuck: number }>();
  for (const x of r?.rows ?? []) if (x.step) on.set(x.step, { n: (on.get(x.step)?.n ?? 0) + 1, stuck: (on.get(x.step)?.stuck ?? 0) + Number(x.stuck) });
  const body = !r
    ? '<p class="note">Not available (migration 0164 not applied, or the query failed).</p>'
    : !r.at
      ? '<p class="note">Nothing yet: it is made every hour.</p>'
      : `<p class="note">${r.people.recent} people signed up in the last 30 days, ${r.people.all} in all. Last change: ${esc(r.at.slice(0, 16).replace("T", " "))} UTC. Not us, evals or trials.</p>
<div class="tracks">${(Object.keys(TRACKS) as Track[]).map(track).join("")}</div>
<h2>On which step</h2>
<p class="steps">${(Object.keys(STEPS) as StepId[]).filter((k) => on.has(k)).map((k) => `<span><b>${on.get(k)!.n}</b> ${esc(STEPS[k].name)}${on.get(k)!.stuck ? ` <small>${on.get(k)!.stuck} stuck</small>` : ""}</span>`).join("")}</p>
${r.help.length ? `<h2>&ldquo;Still stuck?&rdquo; on /help</h2><p class="steps">${r.help.map((h) => `<span><b>${h.n}</b> ${esc(h.what)}</span>`).join("")}</p>` : ""}
<h2>People</h2>
<p class="note">A sign of life in the last 30 days. Plan next: the first open item of the setup plan of the company they used last (its own plan or its type's default; /admin/setup has them all; privacy, installable and newsletter are not read here, so passed over). Each dot is a milestone: ${(Object.keys(TRACKS) as Track[]).map((t) => TRACKS[t].name.toLowerCase()).join(", ")}.</p>
<div class="box"><table><thead><tr><th>Who</th><th>Step</th><th>Plan next</th><th>Since</th><th>Why</th><th>AI</th><th>Tracks</th></tr></thead><tbody>${r.rows
          .map(
            (x) =>
              `<tr${x.stuck ? ' class="stuck"' : ""}><td>${esc(x.name || "")}<br><small>${esc(x.email || "")}</small></td><td>${x.step ? esc(STEPS[x.step].name) : "&ndash;"}</td><td class="w">${x.planNext === undefined ? "" : x.planNext === null ? "&ndash;" : esc(x.planNext)}</td><td title="${esc(x.since ?? "")}">${ago(x.since, now)}</td><td class="w">${esc(x.reason ?? "")}</td><td>${esc(x.ai ?? "")}</td><td>${dots(x.milestones)}</td></tr>`
          )
          .join("")}</tbody></table></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Stuck — Admin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#fff;color:#111}
main{max-width:1400px;margin:0 auto;padding:32px 20px}
h1,h2{font-family:Georgia,'Times New Roman',serif}h1{font-size:32px;margin:0 0 4px}h2{font-size:21px;margin:32px 0 8px}
p.note{color:#555;font-size:14px;margin:4px 0 12px}
.tracks{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px;align-items:start}
.box{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top;white-space:nowrap}
.n{text-align:right;font-variant-numeric:tabular-nums}
td.w{white-space:normal;min-width:180px}
th{color:#555;font-weight:600}
small{color:#777}
.steps{display:flex;flex-wrap:wrap;gap:8px;margin:0}
.steps span{border:1px solid #ddd;border-radius:999px;padding:5px 12px;font-size:13px}
tr.stuck td:first-child{box-shadow:inset 3px 0 #b7791f}
.tr{display:inline-flex;gap:3px;margin-right:12px}
.tr i{width:9px;height:9px;border-radius:50%;background:#e4e2da}
.tr i.on{background:#2f5d46}
</style></head><body><main>
<h1>Stuck</h1>
${body}
</main></body></html>`;
}

/** The report with each one's next setup item (also /admin/api/stuck); null: the query failed */
export async function stuckWithPlans(env: Pick<Env, "DB">, leaveOut: string[]): Promise<StuckReport | null> {
  const r = await stuckReport(env.DB, leaveOut).catch((e) => (console.error("stuck report failed", String(e).slice(0, 120)), null));
  // Each one's next setup item (setup-plan.ts): from D1 only, none when it can't be read
  const cos = [...new Map((r?.rows ?? []).flatMap((x) => (x.company ? [[x.company.id, x.company] as const] : []))).values()];
  const next = cos.length ? await plansNext(env, cos).catch((e) => (console.error("plans not read", String(e).slice(0, 120)), null)) : null;
  if (r && next) for (const x of r.rows) {
    const p = x.company ? next.get(x.company.id) : undefined;
    x.planNext = p ? (p.none ? "none (no setup)" : p.next ? planLine([p.next]) : p.unknown.length ? `not known: ${p.unknown.join(", ")}` : null) : undefined;
  }
  return r;
}

export async function adminStuckResponse(env: Pick<Env, "DB">, leaveOut: string[]): Promise<Response> {
  const r = await stuckWithPlans(env, leaveOut);
  return new Response(adminStuckHTML(r), { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } });
}
