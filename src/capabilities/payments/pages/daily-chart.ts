// /billing's daily chart (daily-costs.ts): a bar per UTC day of the month,
// stacked by company (the dearest CHART_SERIES with a color each, the rest
// "Other"), today's bar marked as not complete, and where the bars passed
// the account's free allowance. Inline SVG; the axis labels, the legend
// (the table view: each company's month) and the tooltip are HTML, so text
// keeps its size on a phone while the bars stretch. The one script (the
// tooltip) is allowed by its hash (BILLING_CHART_HEADERS), nothing else.
import { escapeHtml } from "../../../platform/types";
import { usd } from "../../../platform/usage";
import type { DailyCell, DailyCosts } from "../daily-costs";

/** The categorical palette (validated for CVD and contrast on the page's
 *  card in both modes; light's paler hues get the legend as their labels),
 *  in its fixed order; "Other" is neutral. */
export const DAILY_CHART_CSS = `
.dc{--s0:#257de0;--s1:#f47230;--s2:#00b894;--s3:#f2a600;--s4:#ee7fac;--s5:#008a17;--s6:#6a4ce2;--s7:#ec4647;--so:#9a9a92}
@media (prefers-color-scheme:dark){.dc{--s0:#338ced;--s1:#e76624;--s2:#00a888;--s3:#d28e05;--s4:#e24d8b;--s5:#0aac23;--s6:#9887ef;--s7:#eb6263;--so:#6b6a62}}
.dc-plot{position:relative;height:150px;margin:6px 0 0 44px}
.dc-plot svg{display:block;width:100%;height:100%;overflow:visible}
.dc-plot rect.seg{stroke:var(--card);stroke-width:1px;vector-effect:non-scaling-stroke}
.dc-plot g.today rect.seg{opacity:.5}
.dc-plot rect.hit{fill:transparent}
.dc-plot rect.hit:focus{outline:none;fill:var(--rule)}
.dc-plot line{stroke:var(--rule);stroke-width:1px;vector-effect:non-scaling-stroke}
.dc-plot line.free{stroke:var(--ink);stroke-dasharray:3 3}
.dc-y{position:absolute;right:100%;margin-right:8px;transform:translateY(50%);font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.dc-free{position:absolute;top:-6px;font-size:11.5px;background:var(--card);padding:0 4px;white-space:nowrap}
.dc-x{position:relative;height:18px;margin-left:44px;font-size:12px;color:var(--muted)}
.dc-x span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.dc-tip{position:absolute;z-index:2;pointer-events:none;background:var(--ink);color:var(--paper);border-radius:8px;padding:6px 10px;font-size:12.5px;line-height:1.4;max-width:260px;width:max-content}
.dc-tip b,.dc-tip span{display:block}
.dc-tip span{opacity:.8}
.dc-sum{margin-top:10px;font-size:14px}
.dc-sum b{font-variant-numeric:tabular-nums}
.dc-legend{list-style:none;display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:8px;font-size:13px;color:var(--muted)}
.dc-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.dc-legend b{color:var(--ink);font-weight:600;font-variant-numeric:tabular-nums;margin-left:4px}`;

/** The tooltip: the hovered (or tapped, or focused) bar's data-tip, its
 *  first line bold. textContent only: nothing in it is markup. */
export const DAILY_CHART_SCRIPT = `(function(){var p=document.querySelector(".dc-plot");if(!p)return;var t=p.querySelector(".dc-tip");
function show(e){var r=e.target&&e.target.closest?e.target.closest("[data-tip]"):null;if(!r){t.hidden=true;return}
t.textContent="";r.getAttribute("data-tip").split("\\n").forEach(function(l,i){var d=document.createElement(i?"span":"b");d.textContent=l;t.appendChild(d)});t.hidden=false;
var b=p.getBoundingClientRect(),q=r.getBoundingClientRect(),x=q.left+q.width/2-b.left-t.offsetWidth/2;
t.style.left=Math.max(-40,Math.min(b.width-t.offsetWidth,x))+"px";t.style.top=Math.max(-t.offsetHeight,q.top-b.top-t.offsetHeight-8)+"px"}
p.addEventListener("pointermove",show);p.addEventListener("pointerdown",show);p.addEventListener("focusin",show);
p.addEventListener("pointerleave",function(){t.hidden=true});p.addEventListener("focusout",function(){t.hidden=true})})();`;

/** CSP's hash of DAILY_CHART_SCRIPT (finances-test.ts checks it). */
export const DAILY_CHART_SCRIPT_HASH = "sha256-Z2PHyDn64r5pxf62S8pGXyF8g4qTscB16SluH0CLrKA=";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dayName = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1].slice(0, 3)}`;
/** A round top for the axis: 1, 2, 2.5 or 5 times a power of ten */
function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const axisUsd = (n: number) => (n === 0 ? "$0" : n >= 1 ? `$${Number.isInteger(n) ? n : n.toFixed(2)}` : n >= 0.1 ? `$${n.toFixed(2)}` : `$${Number(n.toPrecision(2))}`);
/** A tooltip's text: lines, escaped for an attribute (newlines kept) */
const tip = (lines: string[]) => escapeHtml(lines.join("\n")).replace(/\n/g, "&#10;");
const itemsLine = (c: DailyCell) =>
  c.items
    .slice(0, 3)
    .map((i) => `${i.label} ${usd(i.usd)}`)
    .join(" · ");
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The chart's card ("" when there is nothing to show). */
export function dailyChartHTML(d: DailyCosts | null | undefined): string {
  if (!d || !(d.total > 0)) return "";
  const n = d.days.length;
  const W = n * 10;
  const dayTotal = (day: string) => (d.cells[day] ?? []).reduce((a, c) => a + c.usd, 0);
  const max = niceMax(Math.max(...d.days.map(dayTotal)));
  const h = (v: number) => (v / max) * 100;
  const color = (s: number) => (d.series[s].id === null ? "var(--so)" : `var(--s${s})`);
  const seriesName = (s: number) => {
    const x = d.series[s];
    return x.id === null ? `Other (${x.count} ${x.count === 1 ? "company" : "companies"})` : x.name;
  };
  const bars = d.days
    .map((day, i) => {
      const cells = d.cells[day] ?? [];
      if (!cells.length) return "";
      const today = day === d.today;
      const when = `${dayName(day)}${today ? " (today, so far)" : ""}`;
      const total = dayTotal(day);
      let y = 100;
      const segs = cells.map((c) => {
        const hh = h(c.usd);
        y -= hh;
        return `<rect class="seg" x="${i * 10 + 1.5}" y="${r2(y)}" width="7" height="${r2(hh)}" fill="${color(c.s)}" data-s="${c.s}" data-tip="${tip([seriesName(c.s), `${when}: ${usd(c.usd)}`, ...(c.items.length ? [itemsLine(c)] : [])])}"/>`;
      });
      // The whole day: a target the size of its column (a phone's finger)
      const hit = `<rect class="hit" x="${i * 10}" y="0" width="10" height="100" tabindex="0" data-tip="${tip([`${when}: ${usd(total)}`, cells.map((c) => `${seriesName(c.s)} ${usd(c.usd)}`).join(" · ")])}"/>`;
      return `<g data-day="${day}"${today ? ` class="today" data-partial="1"` : ""}>${hit}${segs.join("")}</g>`;
    })
    .join("");
  const grid = [0.5, 1].map((f) => `<line x1="0" x2="${W}" y1="${100 - f * 100}" y2="${100 - f * 100}"/>`).join("") + `<line x1="0" x2="${W}" y1="100" y2="100"/>`;
  const yLabels = [0, 0.5, 1].map((f) => `<span class="dc-y" style="bottom:${f * 100}%">${axisUsd(max * f)}</span>`).join("");
  const at = (i: number) => `${r2(((i * 10 + 5) / W) * 100)}%`;
  const todayIdx = d.days.indexOf(d.today);
  const xLabels = d.days
    .map((day, i) => {
      if (i === todayIdx) return `<span style="left:${at(i)}">today</span>`;
      if (![0, 7, 14, 21, 28].includes(i) || (todayIdx >= 0 && Math.abs(i - todayIdx) < 4)) return "";
      return `<span style="left:${at(i)}">${dayName(day)}</span>`;
    })
    .join("");
  // The free allowance's end: a dashed line into that day's bar, its label
  // on the side with room (never over the axis)
  let free = "";
  let freeLabel = "";
  if (d.freeOut) {
    const x = d.days.indexOf(d.freeOut.day) * 10 + 1.5 + d.freeOut.at * 7;
    const pct = (x / W) * 100;
    free = `<line class="free" x1="${r2(x)}" x2="${r2(x)}" y1="0" y2="100"/>`;
    freeLabel = `<span class="dc-free" style="${pct < 60 ? `left:${r2(pct)}%` : `right:${r2(100 - pct)}%`}">free ${escapeHtml(usd(d.allowance))} used</span>`;
  }
  const month = MONTHS[Number(d.month.slice(5, 7)) - 1];
  const legend = d.series.map((x, s) => `<li><i style="background:${color(s)}"></i>${escapeHtml(seriesName(s))}<b>${escapeHtml(usd(x.usd))}</b></li>`).join("");
  const markup = d.markup >= 0.005 ? ` + ${escapeHtml(usd(d.markup))} (10% above the free ${escapeHtml(usd(d.allowance))})` : "";
  return `<section class="card dc"><h3>Daily cost<small>${month}, at cost</small></h3>
<div class="dc-plot"><svg viewBox="0 0 ${W} 100" preserveAspectRatio="none" role="img" aria-label="Daily cost per company in ${month}">${grid}${bars}${free}</svg>${yLabels}${freeLabel}<div class="dc-tip" hidden></div></div>
<div class="dc-x" aria-hidden="true">${xLabels}</div>
<p class="dc-sum"><b>${escapeHtml(usd(d.total))}</b> this month${markup}</p>
<ul class="dc-legend">${legend}</ul>
</section>
<script>${DAILY_CHART_SCRIPT}</script>`;
}
