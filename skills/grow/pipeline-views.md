# Sales pipeline: the pages

The fourth file of the sales pipeline (pipeline.md has the steps; index.js is in pipeline-app.md). Copy it exactly. Its words are the UI's: translate them here when the team doesn't work in English.

## apps/pipeline/views.js

```js
// The pipeline's pages and fields; index.js has the data. The stages,
// fields, columns and filters come from config.js, the look from its brand.
import config from "./config.js";

export const TEAM = config.team.map((a) => a.trim().toLowerCase());
export const STAGES = config.stages;
export const CLOSED = new Set(config.closed || []);
export const FIELDS = (config.fields || []).filter((f) => /^[a-z][a-z0-9_]{0,30}$/.test(f.key));
const FIELD = Object.fromEntries(FIELDS.map((f) => [f.key, f]));
const LABEL = { company: "Company", person: "Contact", stage: "Stage", owner: "Owner", source: "Source", next: "Next", updated: "Updated" };
const COLUMNS = (config.columns || []).filter((c) => c in LABEL || c in FIELD);
export const FILTERS = (config.filters || []).filter((k) => ["stage", "owner", "source"].includes(k) || FIELD[k]?.type === "select");
const MONEY = FIELDS.find((f) => f.type === "money");

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const text = (v, max) => String(v ?? "").trim().slice(0, max);
export const today = () => new Date().toISOString().slice(0, 10);
export const json = (s) => {
  try {
    return JSON.parse(s || "{}") || {};
  } catch {
    return {};
  }
};
const enc = encodeURIComponent;
const isDue = (r) => !!r.next_date && r.next_date <= today() && !CLOSED.has(r.stage);
const show = (f, v) => (v === null || v === undefined || v === "" ? "" : f.type === "money" ? (Number(v) / 100).toLocaleString("en", { maximumFractionDigits: 2 }) + (f.currency ? " " + f.currency : "") : String(v));

// The company's brand (config.js, from its "Brand" document), checked so a typo can't break the page
const B = config.brand || {};
const hex = (v, d) => (/^#[0-9a-f]{3,8}$/i.test(v || "") ? v : d);
const safeUrl = (v) => (/^(https:\/\/|\/(?!\/))[^\s"'<>()\\]*$/.test(v || "") ? v : "");
const LOGO = safeUrl(B.logo);
const FONT_URL = /^https:/.test(B.fontUrl || "") ? safeUrl(B.fontUrl) : "";
const CSS = `:root{--ink:${hex(B.ink, "#1b1b1f")};--paper:${hex(B.paper, "#f7f6f3")};--primary:${hex(B.primary, "#2f5d50")};--accent:${hex(B.accent, "#e8b04a")};--font:${/^[\w\s,'"-]{1,200}$/.test(B.font || "") ? B.font : "system-ui, sans-serif"};
--card:color-mix(in srgb,var(--paper),#fff 60%);--soft:color-mix(in srgb,var(--ink) 6%,var(--paper));--line:color-mix(in srgb,var(--ink) 14%,transparent);--muted:color-mix(in srgb,var(--ink) 64%,var(--paper))}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 var(--font);color:var(--ink);background:var(--paper);-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}a:hover{color:var(--primary)}h1{font-size:22px;line-height:1.2;margin:0 0 4px}h2{font-size:15px;margin:0 0 10px}
header{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:10px 20px;background:var(--paper);border-bottom:1px solid var(--line)}
.logo{margin-right:auto;font-weight:800;font-size:16px}.logo img{height:24px;max-width:180px;display:block}
nav,.pills{display:flex;flex-wrap:wrap;gap:2px}nav a,.pills a{padding:5px 12px;border-radius:99px;color:var(--muted);font-weight:600}nav a.on,.pills a.on{background:var(--ink);color:var(--paper)}
main{padding:16px 20px 48px}small,.muted{color:var(--muted)}.due{color:var(--primary)!important;font-weight:700}form.inline{display:inline}
button{font:inherit;font-weight:600;padding:7px 16px;border:1px solid var(--primary);border-radius:99px;background:var(--primary);color:var(--paper);cursor:pointer}
button.ghost{background:none;border-color:var(--line);color:var(--muted)}button:hover{filter:brightness(1.08)}
input,select,textarea{font:inherit;color:inherit;padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);min-width:0;max-width:100%}textarea{width:100%;display:block;margin-bottom:8px}
:focus-visible{outline:2px solid var(--primary);outline-offset:1px}.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:14px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:16px}.scroll{padding:0;overflow-x:auto}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}tr:last-child td{border:0}td:first-child a{font-weight:700}
th{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}.tag{display:inline-block;padding:1px 9px;border-radius:99px;background:var(--soft);font-size:12px;white-space:nowrap}
.board{display:flex;gap:12px;overflow-x:auto;align-items:flex-start;padding-bottom:12px;scroll-snap-type:x proximity}
.col{flex:1 0 186px;scroll-snap-align:start;background:var(--soft);border-radius:14px;padding:10px;min-height:140px}
.col h2{font-size:12px;text-transform:uppercase;letter-spacing:.05em;margin:2px 4px 6px;display:flex;flex-wrap:wrap;gap:2px 8px}.col h2 small{margin-left:auto;white-space:nowrap}
.col h2 span:before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--primary);margin-right:7px}.col.closed h2 span:before{background:var(--accent)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-top:8px;cursor:grab}.card:hover{border-color:var(--primary)}.card>a{font-weight:700}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px}.meta form{margin-left:auto}.meta select{font-size:12px;padding:2px 6px;border-radius:99px;max-width:120px}
.av{width:22px;height:22px;border-radius:50%;display:inline-grid;place-items:center;background:var(--primary);color:var(--paper);font-size:11px;font-weight:700;text-transform:uppercase}
.over{outline:2px dashed var(--primary)}.lead{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:16px;align-items:start}
.f{display:grid;grid-template-columns:100px 1fr;gap:4px 12px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line)}.f>span{color:var(--muted);font-weight:600;font-size:13px}
.f>div{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.f>div>input,.f>div>select{flex:1 1 140px}.log p{margin:0;padding:0 0 12px 14px;border-left:2px solid var(--line)}
@media(max-width:760px){header,main{padding-left:12px;padding-right:12px}nav{order:3;width:100%;flex-wrap:nowrap;overflow-x:auto}.col{flex-basis:78vw}.lead,.f{grid-template-columns:1fr}}`;

// A field's value from a form: money in cents; anything else not kept
export function parse(f, raw) {
  const s = text(raw, 500);
  if (!s) return null;
  if (f.type === "money" || f.type === "number") {
    const n = Number(s.replace(/[\s,]/g, ""));
    return Number.isFinite(n) ? (f.type === "money" ? Math.round(n * 100) : n) : null;
  }
  if (f.type === "select") return (f.options || []).includes(s) ? s : null;
  if (f.type === "date") return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  if (f.type === "url") return /^https?:\/\/\S+$/i.test(s) ? s : null;
  if (f.type === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s.toLowerCase() : null;
  return s;
}

const select = (name, list, value, blank = "") =>
  `<select name="${name}">${blank !== null ? `<option value="">${esc(blank)}</option>` : ""}${list.map((o) => `<option${o === value ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
const auto = (html) => html.replace("<select", '<select onchange="this.form.submit()"');
const row = (label, html) => `<div class="f"><span>${esc(label)}</span><div>${html}</div></div>`;
function input(f, v) {
  if (f.type === "select") return select("f_" + f.key, f.options || [], v);
  const type = { number: "number", date: "date", url: "url", email: "email" }[f.type] || "text";
  const value = f.type === "money" && v !== null && v !== undefined && v !== "" ? Number(v) / 100 : v;
  return `<input name="f_${f.key}" type="${type}"${type === "number" ? ' step="any"' : ""}${f.type === "money" ? ' inputmode="decimal"' : ""} value="${esc(value)}">`;
}

export function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
${FONT_URL ? `<link rel="stylesheet" href="${esc(FONT_URL)}">` : ""}<style>${CSS}</style>
<body>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

export const message = (title, msg, status) => page(title, `<main><div class="panel" style="max-width:460px;margin:12vh auto">${LOGO ? `<img src="${esc(LOGO)}" alt="" style="height:24px">` : ""}<p>${esc(msg)}</p><a href="/">Back</a></div></main>`, status);

// The header (logo, views, Sign out) and the page's content
function shell(on, { user, due }, title, body) {
  const a = (href, label, key, cls = "") => `<a href="${href}" class="${on === key ? "on " : ""}${cls}">${label}</a>`;
  return page(title, `<header><a class="logo" href="/">${LOGO ? `<img src="${esc(LOGO)}" alt="${esc(config.business)}">` : esc(config.business)}</a>
<nav>${a("/", "Board", "board")}${a("/list", "List", "list")}${a("/list?due=1", `Due (${due})`, "due", due ? "due" : "")}${a("/new", "+ Lead", "new")}<a href="/export.csv">CSV</a></nav>
<form method="post" action="/auth/logout" class="inline"><button class="ghost" title="${esc(user)}">Sign out</button></form></header><main>${body}</main>`);
}

function cell(r, key) {
  if (key === "company") return r.company_id ? `<a href="/c/${r.company_id}">${esc(r.company)}</a>` : "";
  if (key === "person") return r.email ? `${esc(r.person_name || r.email)}${r.person_name ? `<br><small>${esc(r.email)}</small>` : ""}` : "";
  if (key === "next") return `${esc(r.next_step || "")} <span class="${isDue(r) ? "due" : "muted"}">${esc(r.next_date || "")}</span>`;
  if (key === "updated") return esc(String(r.updated_at || "").slice(0, 10));
  if (key === "stage") return `<span class="tag">${esc(r.stage)}</span>`;
  if (key in LABEL) return esc(r[key] || "");
  return esc(show(FIELD[key], json(r.data)[key]));
}

// The board: a column per stage (and per stage no longer in config.js), drag a card or pick its stage
export function boardView(rows, ctx, owner) {
  const stages = [...STAGES, ...new Set(rows.map((r) => r.stage).filter((s) => !STAGES.includes(s)))];
  const cols = stages.map((s) => {
    let list = rows.filter((r) => r.stage === s);
    const sum = MONEY ? list.reduce((a, r) => a + (Number(json(r.data)[MONEY.key]) || 0), 0) : 0;
    const n = list.length;
    if (CLOSED.has(s)) list = list.sort((a, b) => (a.stage_at < b.stage_at ? 1 : -1)).slice(0, 10);
    const cards = list.map((r) => {
      const value = MONEY ? show(MONEY, json(r.data)[MONEY.key]) : "";
      return `<div class="card" draggable="true" data-id="${r.id}"><a href="/l/${r.id}">${esc(r.title)}</a>${r.person_name || r.email ? `<br><small>${esc(r.person_name || r.email)}</small>` : ""}
<div class="meta"><span class="av" title="${esc(r.owner || "no owner")}">${esc((r.owner || "?")[0])}</span>${r.next_date ? `<span class="tag${isDue(r) ? " due" : ""}" title="${esc(r.next_step || "")}">${esc(r.next_date)}</span>` : ""}${value ? `<span class="tag">${esc(value)}</span>` : ""}
<form method="post" action="/l/${r.id}/stage">${auto(select("stage", stages, r.stage, null))}</form></div></div>`;
    }).join("");
    return `<div class="col${CLOSED.has(s) ? " closed" : ""}" data-stage="${esc(s)}"><h2><span>${esc(s)}</span><small>${n}${sum ? " · " + esc(show(MONEY, sum)) : ""}</small></h2>${cards}</div>`;
  }).join("");
  const owners = TEAM.map((o) => `<a href="/?owner=${enc(o)}"${o === owner ? ' class="on"' : ""}>${esc(o.split("@")[0])}</a>`).join("");
  return shell("board", ctx, "Pipeline", `<div class="bar pills"><a href="/"${owner ? "" : ' class="on"'}>All</a>${owners}</div><div class="board">${cols}</div>
<script>let id=null;for(const c of document.querySelectorAll(".card"))c.ondragstart=()=>{id=c.dataset.id};
for(const col of document.querySelectorAll(".col")){col.ondragover=(e)=>{e.preventDefault();col.classList.add("over")};col.ondragleave=()=>col.classList.remove("over");
col.ondrop=async(e)=>{e.preventDefault();if(!id)return;await fetch("/l/"+id+"/stage",{method:"POST",body:new URLSearchParams({stage:col.dataset.stage})});location.reload()}}</script>`);
}

// The list (and Due): config.js columns and filters
export function listView(rows, ctx, { q, due, chosen, sources }) {
  const opts = { stage: STAGES, owner: [...TEAM, "none"], source: sources };
  const filters = FILTERS.map((k) => auto(select(k, opts[k] || FIELD[k].options || [], chosen[k] || "", FIELD[k]?.label || LABEL[k]))).join(" ");
  return shell(due ? "due" : "list", ctx, due ? "Due" : "Leads", `<form class="bar" method="get" action="/list">${due ? '<input type="hidden" name="due" value="1">' : ""}<input name="q" value="${esc(q)}" placeholder="Search"> ${filters} <button>Filter</button></form>
<div class="panel scroll"><table><tr><th>Lead</th>${COLUMNS.map((c) => `<th>${esc(FIELD[c]?.label || LABEL[c])}</th>`).join("")}</tr>
${rows.map((r) => `<tr><td><a href="/l/${r.id}">${esc(r.title)}</a></td>${COLUMNS.map((c) => `<td>${cell(r, c)}</td>`).join("")}</tr>`).join("")}</table>${rows.length ? "" : '<p class="muted" style="padding:0 12px">None.</p>'}</div>`);
}

export function newView(ctx) {
  return shell("new", ctx, "New lead", `<form class="panel" style="max-width:640px" method="post" action="/new"><h1>New lead</h1>
${row("Lead", '<input name="title" maxlength="200" placeholder="Acme: 3 offices">')}${row("Company", '<input name="company" maxlength="200">')}
${row("Contact", '<input name="email" type="email" placeholder="Email"> <input name="name" placeholder="Name" maxlength="200">')}
${row("Owner", select("owner", TEAM, ctx.user))}${row("Source", '<input name="source" maxlength="100" placeholder="Where from">')}
<p><button>Add</button></p></form>`);
}

// A lead: its fields, its booking link (with its ref), the timeline, Forget
export function leadView(r, ctx, { log, person }) {
  const data = json(r.data);
  const owners = r.owner && !TEAM.includes(r.owner) ? [...TEAM, r.owner] : TEAM;
  const stages = STAGES.includes(r.stage) ? STAGES : [...STAGES, r.stage];
  const book = config.bookingUrl ? `${config.bookingUrl.replace(/\/$/, "")}/?ref=${enc(r.ref)}` : "";
  const path = `/l/${r.id}`;
  return shell("", ctx, r.title, `<h1>${esc(r.title)}</h1>
<p class="muted"><span class="tag">${esc(r.stage)}</span> ${esc(r.owner || "no owner")}${r.source ? " · " + esc(r.source) : ""} · ref ${esc(r.ref)}</p>
<div class="lead"><form class="panel" method="post" action="${path}">
${row("Lead", `<input name="title" value="${esc(r.title)}" maxlength="200" required>`)}${row("Stage", select("stage", stages, r.stage, null))}${row("Owner", select("owner", owners, r.owner || ""))}
${row("Company", `<input name="company" value="${esc(r.company)}" maxlength="200">${r.company_id ? ` <a href="/c/${r.company_id}">open</a>` : ""}`)}
${row("Contact", `<input name="email" type="email" value="${esc(r.email)}" placeholder="Email"> <input name="name" value="${esc(person?.name)}" placeholder="Name" maxlength="200"> <input name="role" value="${esc(person?.role)}" placeholder="Role" maxlength="100"> <input name="phone" value="${esc(person?.phone)}" placeholder="Phone" maxlength="50">`)}
${row("Source", `<input name="source" value="${esc(r.source)}" maxlength="100">`)}
${row("Next", `<input name="next_step" value="${esc(r.next_step)}" maxlength="300" placeholder="Next step"> <input type="date" name="next_date" value="${esc(r.next_date || "")}">`)}
${FIELDS.map((f) => row(f.label || f.key, input(f, data[f.key]))).join("")}
<p><button>Save</button></p></form>
<div><div class="panel"><h2>Timeline</h2><form method="post" action="${path}/note"><textarea name="text" rows="2" required maxlength="5000" placeholder="Note"></textarea> <button>Add</button></form><br>
<div class="log">${log.map((a) => `<p><small>${esc(String(a.at).slice(0, 16).replace("T", " "))} · ${esc(a.kind)} · ${esc(a.by)}</small>${a.text ? "<br>" + esc(a.text).replace(/\n/g, "<br>") : ""}</p>`).join("")}</div></div>
${book ? `<div class="panel"><h2>Booking link</h2><input readonly style="width:100%" value="${esc(book)}" onclick="this.select()"></div>` : ""}
<form method="post" action="${path}/forget" onsubmit="return confirm('Delete for good?')"><button class="ghost">${r.email ? `Forget ${esc(r.email)}` : "Delete lead"}</button> <small style="display:block;margin-top:6px">${r.email ? "All their leads, notes and events go; events don't bring them back." : ""}</small></form></div></div>`);
}

export function companyView(c, ctx, { leads, people }) {
  return shell("", ctx, c.name, `<h1>${esc(c.name)}</h1>
<form class="bar" method="post" action="/c/${c.id}"><input name="name" value="${esc(c.name)}" required maxlength="200"> <input name="domain" value="${esc(c.domain)}" placeholder="Website" maxlength="200"> <button>Save</button></form>
<h2>Leads</h2><div class="panel scroll"><table>${leads.map((r) => `<tr><td><a href="/l/${r.id}">${esc(r.title)}</a></td><td>${cell(r, "stage")}</td><td>${esc(r.owner || "")}</td><td>${cell(r, "next")}</td></tr>`).join("")}</table></div>
<h2>People</h2><div class="panel scroll"><table>${people.map((x) => `<tr><td>${esc(x.name || "")}</td><td>${esc(x.email)}</td><td>${esc(x.role || "")}</td><td>${esc(x.phone || "")}</td></tr>`).join("")}</table></div>`);
}
```
