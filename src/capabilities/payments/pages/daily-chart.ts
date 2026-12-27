// /billing's "Cost per day" (daily-costs.ts): a bar per UTC day of the
// month, stacked by company (the dearest CHART_SERIES with a color each,
// the rest "Other"), today's bar marked as not complete; the month's total
// is what the monthly limit counts. Hovering (or tapping, or focusing) a bar's part,
// a day or a company in the legend shows one tooltip: per kind what was
// paid, with its parts (App usage: what the apps used, measured). Inline
// SVG; the axis labels, the legend and the tooltip are HTML, so text keeps
// its size on a phone while the bars stretch. Each tooltip is a <template>
// (escaped here); the one script (cloning it in, placing it) is allowed by
// its hash (BILLING_CHART_HEADERS), nothing else. "Available to spend"
// (billing.ts) uses the same tooltip, its text in the .dc-tip itself.
import { escapeHtml } from "../../../platform/types";
import type { DailyCharts, DayChart, PaidLine } from "../daily-costs";
import { moneyText } from "../money";

/** The categorical palette (validated for CVD and contrast on the page's
 *  card in both modes; light's paler hues get the legend as their labels),
 *  in its fixed order; "Other" is neutral. */
export const DAILY_CHART_CSS = `
.dc{position:relative;--s0:#257de0;--s1:#f47230;--s2:#00b894;--s3:#f2a600;--s4:#ee7fac;--s5:#008a17;--s6:#6a4ce2;--s7:#ec4647;--so:#9a9a92}
@media (prefers-color-scheme:dark){.dc{--s0:#338ced;--s1:#e76624;--s2:#00a888;--s3:#d28e05;--s4:#e24d8b;--s5:#0aac23;--s6:#9887ef;--s7:#eb6263;--so:#6b6a62}}
.dc-plot{position:relative;height:150px;margin:6px 0 0 44px}
.dc-plot svg{display:block;width:100%;height:100%;overflow:visible}
.dc-plot rect.seg{stroke:var(--card);stroke-width:1px;vector-effect:non-scaling-stroke}
.dc-plot g.today rect.seg{opacity:.5}
.dc-plot rect.hit{fill:transparent}
.dc-plot rect.hit:focus{outline:none;fill:var(--rule)}
.dc-plot line{stroke:var(--rule);stroke-width:1px;vector-effect:non-scaling-stroke}
.dc-y{position:absolute;right:100%;margin-right:8px;transform:translateY(50%);font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.dc-x{position:relative;height:18px;margin-left:44px;font-size:12px;color:var(--muted)}
.dc-x span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.dc-tip{position:absolute;z-index:2;pointer-events:none;background:var(--ink);color:var(--paper);border-radius:8px;padding:6px 10px;font-size:12.5px;line-height:1.4;max-width:min(300px,100%);width:max-content;overflow-wrap:anywhere}
.dc-tip>b,.dc-tip>span{display:block}
.dc-tip>span{opacity:.8}
.dc-tip ul{list-style:none;margin-top:4px}
.dc-tip li{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:12px}
.dc-tip li>span+span{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.dc-tip ul.sub{grid-column:1/-1;margin:0 0 2px 10px;font-size:12px;opacity:.8}
.dc-tip li.m{display:block;font-style:italic}
.dc+.dc{margin-top:16px}
.dc-sum{margin-top:10px;font-size:14px}
.dc-sum b{font-variant-numeric:tabular-nums}
.dc-note{font-size:12.5px;color:var(--muted);margin-top:2px}
.dc h3 small a{color:var(--forest);text-decoration:none}
.dc h3 small a:hover{text-decoration:underline}
.dc-legend{list-style:none;display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:8px;font-size:13px;color:var(--muted)}
.dc-legend li{min-width:0;overflow-wrap:anywhere}
.dc-legend li:focus{outline:1px dotted var(--muted);outline-offset:2px}
.dc-legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.dc-legend b{color:var(--ink);font-weight:600;font-variant-numeric:tabular-nums;margin-left:4px}`;

/** The tooltips: in each .dc, the hovered (or tapped, or focused)
 *  element's template (data-tip: its id), cloned in, or the .dc-tip itself
 *  when that is what data-tip names; above it (below when there's no
 *  room). A finger: each tap on it opens or closes it (a click, not the
 *  press: lifting the finger is a pointerleave), a tap elsewhere closes it.
 *  Keys: focus, Enter or Space opens it, Escape closes it. */
export const DAILY_CHART_SCRIPT = `document.querySelectorAll(".dc").forEach(function(c){var t=c.querySelector(".dc-tip"),on,p;if(!t)return;function hide(){t.hidden=true}
function show(e){var r=e.target&&e.target.closest?e.target.closest("[data-tip]"):null,g=r&&document.getElementById(r.getAttribute("data-tip"));if(!g||g!==t&&!g.content){hide();return}
if(g!==t)t.replaceChildren(g.content.cloneNode(true));t.hidden=false;on=r;
var b=c.getBoundingClientRect(),q=r.getBoundingClientRect(),x=q.left+q.width/2-b.left-t.offsetWidth/2,y=q.top-b.top-t.offsetHeight-8;
t.style.left=Math.max(0,Math.min(b.width-t.offsetWidth,x))+"px";t.style.top=(y<0?q.bottom-b.top+8:y)+"px"}
function mouse(e){return e.pointerType!=="touch"}
c.addEventListener("pointermove",function(e){if(mouse(e))show(e)});c.addEventListener("pointerleave",function(e){if(mouse(e))hide()});
document.addEventListener("pointerdown",function(e){p=e.pointerType;if(!c.contains(e.target))hide()});
c.addEventListener("click",function(e){if(p==="touch"&&!t.hidden&&on.contains(e.target))hide();else show(e)});
c.addEventListener("focusin",function(e){if(e.target.matches(":focus-visible"))show(e)});c.addEventListener("focusout",hide);
c.addEventListener("keydown",function(e){if(e.key==="Escape")hide();else if((e.key==="Enter"||e.key===" ")&&e.target.hasAttribute("data-tip")){e.preventDefault();show(e)}})});`;

/** CSP's hash of DAILY_CHART_SCRIPT (finances-test.ts checks it). */
export const DAILY_CHART_SCRIPT_HASH = "sha256-fIIqhckTjGdWWUG3TYx9S1xOtmdJrraAiJsyF2C4Hbs=";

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
/** Money as paid: always cents ("$149.68"); a measured part below a cent "<$0.01" */
export const money = (n: number) => (n !== 0 && Math.abs(n) < 0.005 ? "<$0.01" : `${n < 0 ? "-" : ""}$${(Math.round(Math.abs(n) * 100 + 1e-6) / 100).toFixed(2)}`);
const SUBS_SHOWN = 8;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** "this month", or the month shown ("in November 2026") */
const monthWords = (d: DayChart) => (d.days.includes(d.today) ? "this month" : `in ${MONTHS[Number(d.month.slice(5, 7)) - 1]} ${d.month.slice(0, 4)}`);

/** A chart's card ("" when nothing in it was paid or sold). id: unique on
 *  the page (its tooltips' ids). sum: HTML in place of the month's total. */
export function dayChartHTML(d: DayChart | null | undefined, o: { id: string; title: string; note?: string; head?: string; empty?: { text: string }; sum?: string }): string {
  if (!d || !Object.values(d.cells).some((cs) => cs.some((c) => c.amount > 0))) {
    // Nothing that month: the card with its steps, one line
    // (only credits that month: their total, below zero)
    const line = o.sum ? o.sum : d && d.total !== 0 ? `<p class="dc-sum"><b>${escapeHtml(d.currency ? moneyText(d.total, d.currency) : money(d.total))}</b> ${monthWords(d)}</p>` : o.empty ? `<p class="dc-note">${escapeHtml(o.empty.text)}</p>` : "";
    return line ? `<section class="card dc"><h3>${escapeHtml(o.title)}${o.head ?? ""}</h3>${line}</section>` : "";
  }
  const cur = d.currency;
  const fmt = cur ? (n: number) => moneyText(n, cur) : money;
  const axis = cur ? (n: number) => moneyText(n, cur).replace(/\.00$/, "") : axisUsd;
  /** The lines, a list (nested: each line's parts) */
  const linesHTML = (lines: PaidLine[]): string => {
    const li = (l: PaidLine, measured = false): string => {
      const subs = l.subs ?? [];
      const more = subs.length > SUBS_SHOWN ? `<li><span>and ${subs.length - SUBS_SHOWN} more</span></li>` : "";
      const sub = subs.length ? `<ul class="sub">${l.measured ? `<li class="m">measured</li>` : ""}${subs.slice(0, SUBS_SHOWN).map((x) => li(x, !!l.measured)).join("")}${more}</ul>` : "";
      // (what the apps used is at cost in USD, whatever the chart's currency)
      return `<li><span>${escapeHtml(l.label)}</span><span>${escapeHtml(measured ? money(l.amount) : fmt(l.amount))}</span>${sub}</li>`;
    };
    return lines.length ? `<ul>${lines.map((l) => li(l)).join("")}</ul>` : "";
  };
  const tips: string[] = [];
  const tip = (id: string, title: string, sub: string, lines: PaidLine[]) => {
    tips.push(`<template id="${o.id}-${id}"><b>${escapeHtml(title)}</b>${sub ? `<span>${escapeHtml(sub)}</span>` : ""}${linesHTML(lines)}</template>`);
    return `${o.id}-${id}`;
  };
  const n = d.days.length;
  const W = n * 10;
  // Drawn: what was paid or sold (a credit for an older month's charge is
  // in the tooltip and the total, not a bar below the axis)
  const up = (v: number) => Math.max(0, v);
  const dayTotal = (day: string) => (d.cells[day] ?? []).reduce((a, c) => a + up(c.amount), 0);
  const max = niceMax(Math.max(...d.days.map(dayTotal)));
  const h = (v: number) => (v / max) * 100;
  const color = (s: number) => (d.series[s].color === null ? "var(--so)" : `var(--s${d.series[s].color})`);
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
      let y = 100;
      const segs = cells.map((c) => {
        const hh = h(up(c.amount));
        y -= hh;
        return `<rect class="seg" x="${i * 10 + 1.5}" y="${r2(y)}" width="7" height="${r2(hh)}" fill="${color(c.s)}" data-s="${c.s}" data-tip="${tip(`${i}-${c.s}`, seriesName(c.s), `${when}: ${fmt(c.amount)}`, c.lines)}"/>`;
      });
      // The whole day: a target the size of its column (a phone's finger)
      const all = tip(`${i}`, `${when}: ${fmt(cells.reduce((a, c) => a + c.amount, 0))}`, "", cells.map((c) => ({ label: seriesName(c.s), amount: c.amount })));
      return `<g data-day="${day}"${today ? ` class="today" data-partial="1"` : ""}><rect class="hit" x="${i * 10}" y="0" width="10" height="100" tabindex="0" data-tip="${all}"/>${segs.join("")}</g>`;
    })
    .join("");
  const grid = [0.5, 1].map((f) => `<line x1="0" x2="${W}" y1="${100 - f * 100}" y2="${100 - f * 100}"/>`).join("") + `<line x1="0" x2="${W}" y1="100" y2="100"/>`;
  const yLabels = [0, 0.5, 1].map((f) => `<span class="dc-y" style="bottom:${f * 100}%">${escapeHtml(axis(max * f))}</span>`).join("");
  const at = (i: number) => `${r2(((i * 10 + 5) / W) * 100)}%`;
  const todayIdx = d.days.indexOf(d.today);
  const xLabels = d.days
    .map((day, i) => {
      if (i === todayIdx) return `<span style="left:${at(i)}">today</span>`;
      if (![0, 7, 14, 21, 28].includes(i) || (todayIdx >= 0 && Math.abs(i - todayIdx) < 4)) return "";
      return `<span style="left:${at(i)}">${dayName(day)}</span>`;
    })
    .join("");
  const month = MONTHS[Number(d.month.slice(5, 7)) - 1];
  // A company's month: the same tooltip
  const legend = d.series
    .map((x, s) => `<li tabindex="0" data-tip="${tip(`l${s}`, seriesName(s), `${month}: ${fmt(x.amount)}`, x.lines)}"><i style="background:${color(s)}"></i>${escapeHtml(seriesName(s))}<b>${escapeHtml(fmt(x.amount))}</b></li>`)
    .join("");
  return `<section class="card dc"><h3>${escapeHtml(o.title)}${o.head ?? `<small>${month}</small>`}</h3>
<div class="dc-plot"><svg viewBox="0 0 ${W} 100" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(o.title)} per company in ${month}">${grid}${bars}</svg>${yLabels}</div>
<div class="dc-x" aria-hidden="true">${xLabels}</div>
${o.sum ?? `<p class="dc-sum"><b>${escapeHtml(fmt(d.total))}</b> ${monthWords(d)}</p>`}${o.note ? `<p class="dc-note">${escapeHtml(o.note)}</p>` : ""}
<ul class="dc-legend">${legend}</ul>
<div class="dc-tip" hidden></div>${tips.join("")}
</section>`;
}

const SHORT = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1].slice(0, 3)} ${m.slice(0, 4)}`;
/** Where the charts link to: a month's page (keeping its company), the CSV */
export interface ChartLinks {
  month: (m: string) => string;
  csv?: string;
}
/** A chart's title line: ‹ the month before · the month · the month after › (· CSV) */
const headOf = (c: DailyCharts, l: ChartLinks, csv: boolean) =>
  `<small>${c.prev ? `<a href="${escapeHtml(l.month(c.prev))}">‹ ${SHORT(c.prev)}</a> · ` : ""}${MONTHS[Number(c.month.slice(5, 7)) - 1]} ${c.month.slice(0, 4)}${c.next ? ` · <a href="${escapeHtml(l.month(c.next))}">${SHORT(c.next)} ›</a>` : ""}${csv && l.csv ? ` · <a href="${escapeHtml(l.csv)}">CSV</a>` : ""}</small>`;

/** "Cost per day" of the account or of its company (c.companyId): its card
 *  ("" with nothing to show, ever). Its script: DAILY_CHART_SCRIPT, once a
 *  page (CSP: DAILY_CHART_SCRIPT_HASH). */
export function paidChartHTML(c: DailyCharts, l: ChartLinks, sum?: string): string {
  const any = !!(c.paid || c.sales || c.prev || c.next);
  return dayChartHTML(c.paid, {
    id: "dcp",
    title: "Cost per day",
    head: headOf(c, l, true),
    ...(c.paid?.usage ? { note: "Today's app usage is charged tomorrow." } : {}),
    ...(any ? { empty: { text: "Nothing paid." } } : {}),
    ...(sum ? { sum } : {})
  });
}

/** A rate as it was used: "$1.0412" (USD per unit) */
const rateText = (n: number) => `$${n >= 0.01 ? Number(n.toFixed(4)) : Number(n.toPrecision(3))}`;

/** "Sales per day": one card in USD, other currencies converted (the rates
 *  in a note), a company in the same color as in Cost per day */
export function salesChartHTML(c: DailyCharts, l: ChartLinks): string {
  const at = c.rates.length ? `In USD at today's ECB rate${c.rates.length > 1 ? "s" : ""}: ${c.rates.map((r) => `${r.currency.toUpperCase()} ${rateText(r.usdPer)}`).join(", ")}.` : "";
  const out = c.unconverted.length ? `Not in it: sales in ${c.unconverted.map((x) => x.toUpperCase()).join(", ")} (no exchange rate right now).` : "";
  const note = [at, out].filter(Boolean).join(" ");
  if (!c.sales) return out ? `<section class="card dc"><h3>Sales per day${headOf(c, l, false)}</h3><p class="dc-note">${escapeHtml(out)}</p></section>` : "";
  return dayChartHTML(c.sales, { id: "dcs", title: "Sales per day", head: headOf(c, l, false), ...(note ? { note } : {}) });
}

/** Both, and the script once. sum (/billing): this month's cost of its
 *  limit, in place of Cost per day's total: that card is then always there,
 *  also before anything is paid and when the charts couldn't be read (c
 *  null). Not on an older month: the limit is this month's. */
export function dailyChartsHTML(c: DailyCharts | null | undefined, l: ChartLinks, sum?: string): string {
  const html = c ? paidChartHTML(c, l, c.next ? undefined : sum) + salesChartHTML(c, l) : sum ? `<section class="card dc"><h3>Cost per day</h3><p class="dc-note">The charts can't be shown right now. Reload in a minute.</p>${sum}</section>` : "";
  return html ? `${html}<script>${DAILY_CHART_SCRIPT}</script>` : "";
}
