# Sales pipeline: the pages

The fourth file of the sales pipeline (pipeline.md has the steps; index.js is in pipeline-app.md). Copy it exactly. Its words are the UI's: translate them here when the team doesn't work in English.

## apps/pipeline/views.js

```js
// The pipeline's pages and fields; index.js has the data. The stages,
// fields, columns and filters come from config.js.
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
function input(f, v) {
  if (f.type === "select") return select("f_" + f.key, f.options || [], v);
  const type = { number: "number", date: "date", url: "url", email: "email" }[f.type] || "text";
  const value = f.type === "money" && v !== null && v !== undefined && v !== "" ? Number(v) / 100 : v;
  return `<input name="f_${f.key}" type="${type}"${type === "number" ? ' step="any"' : ""}${f.type === "money" ? ' inputmode="decimal"' : ""} value="${esc(value)}">`;
}

export function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:14px/1.4 system-ui,sans-serif;margin:0 auto;padding:1em;max-width:100em;color:#222}a{color:inherit}nav{display:flex;gap:1em;align-items:center;flex-wrap:wrap;margin-bottom:1em}nav b{margin-right:auto}a.on{font-weight:600}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3em .5em;border-bottom:1px solid #eee;vertical-align:top}input,select,textarea{font:inherit;padding:.25em;border:1px solid #bbb;border-radius:4px}textarea{width:100%;box-sizing:border-box}
button{font:inherit;padding:.25em .8em;border:0;border-radius:4px;background:#222;color:#fff;cursor:pointer}.due{color:#b00;font-weight:600}small,.muted{color:#666}form.inline{display:inline}
.board{display:flex;gap:.6em;overflow-x:auto;align-items:flex-start}.col{flex:0 0 13em;background:#f4f4f5;border-radius:6px;padding:.4em;min-height:6em}.col h2{font-size:13px;margin:.2em;display:flex;justify-content:space-between}
.card{background:#fff;border-radius:5px;padding:.4em .5em;margin-top:.4em;box-shadow:0 1px 2px #0002;cursor:grab}.card select{font-size:12px;padding:0;border:0;color:#666;max-width:100%}.over{outline:2px dashed #888}.log p{margin:.2em 0 .7em}</style>
<body>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

export const message = (title, msg, status) => page(title, `<p>${esc(msg)} <a href="/">Back</a></p>`, status);

function nav(on, { user, due }) {
  const a = (href, label, key, cls = "") => `<a href="${href}" class="${on === key ? "on " : ""}${cls}">${label}</a>`;
  return `<nav><b>${esc(config.business)}</b>${a("/", "Board", "board")}${a("/list", "List", "list")}${a("/list?due=1", `Due (${due})`, "due", due ? "due" : "")}${a("/new", "+ Lead", "new")}<a href="/export.csv">CSV</a>
<form method="post" action="/auth/logout" class="inline"><button title="${esc(user)}">Sign out</button></form></nav>`;
}

function cell(r, key) {
  if (key === "company") return r.company_id ? `<a href="/c/${r.company_id}">${esc(r.company)}</a>` : "";
  if (key === "person") return r.email ? `${esc(r.person_name || r.email)}${r.person_name ? `<br><small>${esc(r.email)}</small>` : ""}` : "";
  if (key === "next") return `${esc(r.next_step || "")} <span class="${isDue(r) ? "due" : "muted"}">${esc(r.next_date || "")}</span>`;
  if (key === "updated") return esc(String(r.updated_at || "").slice(0, 10));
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
    const cards = list.map((r) => `<div class="card" draggable="true" data-id="${r.id}"><a href="/l/${r.id}">${esc(r.title)}</a>${r.person_name || r.email ? `<br><small>${esc(r.person_name || r.email)}</small>` : ""}
<br><small>${esc((r.owner || "").split("@")[0])}${r.next_date ? ` · <span class="${isDue(r) ? "due" : ""}">${esc(r.next_date)}</span>` : ""}</small>
<form method="post" action="/l/${r.id}/stage">${auto(select("stage", stages, r.stage, null))}</form></div>`).join("");
    return `<div class="col" data-stage="${esc(s)}"><h2><span>${esc(s)}</span><small>${n}${sum ? " · " + esc(show(MONEY, sum)) : ""}</small></h2>${cards}</div>`;
  }).join("");
  const owners = TEAM.map((o) => `<a href="/?owner=${enc(o)}"${o === owner ? ' class="on"' : ""}>${esc(o.split("@")[0])}</a>`).join(" ");
  return page("Pipeline", `${nav("board", ctx)}<p class="muted"><a href="/"${owner ? "" : ' class="on"'}>All</a> ${owners}</p><div class="board">${cols}</div>
<script>let id=null;for(const c of document.querySelectorAll(".card"))c.ondragstart=()=>{id=c.dataset.id};
for(const col of document.querySelectorAll(".col")){col.ondragover=(e)=>{e.preventDefault();col.classList.add("over")};col.ondragleave=()=>col.classList.remove("over");
col.ondrop=async(e)=>{e.preventDefault();if(!id)return;await fetch("/l/"+id+"/stage",{method:"POST",body:new URLSearchParams({stage:col.dataset.stage})});location.reload()}}</script>`);
}

// The list (and Due): config.js columns and filters
export function listView(rows, ctx, { q, due, chosen, sources }) {
  const opts = { stage: STAGES, owner: [...TEAM, "none"], source: sources };
  const filters = FILTERS.map((k) => auto(select(k, opts[k] || FIELD[k].options || [], chosen[k] || "", FIELD[k]?.label || LABEL[k]))).join(" ");
  return page(due ? "Due" : "Leads", `${nav(due ? "due" : "list", ctx)}<form method="get" action="/list">${due ? '<input type="hidden" name="due" value="1">' : ""}<input name="q" value="${esc(q)}" placeholder="Search"> ${filters} <button>Filter</button></form>
<table><tr><th>Lead</th>${COLUMNS.map((c) => `<th>${esc(FIELD[c]?.label || LABEL[c])}</th>`).join("")}</tr>
${rows.map((r) => `<tr><td><a href="/l/${r.id}">${esc(r.title)}</a></td>${COLUMNS.map((c) => `<td>${cell(r, c)}</td>`).join("")}</tr>`).join("")}</table>${rows.length ? "" : '<p class="muted">None.</p>'}`);
}

export function newView(ctx) {
  return page("New lead", `${nav("new", ctx)}<form method="post" action="/new"><table>
<tr><td>Lead</td><td><input name="title" maxlength="200" placeholder="Acme: 3 offices"></td></tr>
<tr><td>Company</td><td><input name="company" maxlength="200"></td></tr>
<tr><td>Contact</td><td><input name="email" type="email" placeholder="Email"> <input name="name" placeholder="Name" maxlength="200"></td></tr>
<tr><td>Owner</td><td>${select("owner", TEAM, ctx.user)}</td></tr>
<tr><td>Source</td><td><input name="source" maxlength="100" placeholder="Where from"></td></tr>
</table><button>Add</button></form>`);
}

// A lead: its fields, its booking link (with its ref), the timeline, Forget
export function leadView(r, ctx, { log, person }) {
  const data = json(r.data);
  const owners = r.owner && !TEAM.includes(r.owner) ? [...TEAM, r.owner] : TEAM;
  const stages = STAGES.includes(r.stage) ? STAGES : [...STAGES, r.stage];
  const book = config.bookingUrl ? `${config.bookingUrl.replace(/\/$/, "")}/?ref=${enc(r.ref)}` : "";
  const path = `/l/${r.id}`;
  return page(r.title, `${nav("", ctx)}<h1>${esc(r.title)}</h1>
<p class="muted">${esc(r.stage)} · ${esc(r.owner || "no owner")} · ${esc(r.source || "")} · ref ${esc(r.ref)}${book ? ` · <input readonly size="40" value="${esc(book)}" onclick="this.select()" title="Booking link">` : ""}</p>
<form method="post" action="${path}"><table>
<tr><td>Lead</td><td><input name="title" value="${esc(r.title)}" maxlength="200" required></td></tr>
<tr><td>Stage</td><td>${select("stage", stages, r.stage, null)}</td></tr>
<tr><td>Owner</td><td>${select("owner", owners, r.owner || "")}</td></tr>
<tr><td>Company</td><td><input name="company" value="${esc(r.company)}" maxlength="200">${r.company_id ? ` <a href="/c/${r.company_id}">open</a>` : ""}</td></tr>
<tr><td>Contact</td><td><input name="email" type="email" value="${esc(r.email)}" placeholder="Email"> <input name="name" value="${esc(person?.name)}" placeholder="Name" maxlength="200"> <input name="role" value="${esc(person?.role)}" placeholder="Role" maxlength="100"> <input name="phone" value="${esc(person?.phone)}" placeholder="Phone" maxlength="50"></td></tr>
<tr><td>Source</td><td><input name="source" value="${esc(r.source)}" maxlength="100"></td></tr>
<tr><td>Next</td><td><input name="next_step" value="${esc(r.next_step)}" maxlength="300" placeholder="Next step"> <input type="date" name="next_date" value="${esc(r.next_date || "")}"></td></tr>
${FIELDS.map((f) => `<tr><td>${esc(f.label || f.key)}</td><td>${input(f, data[f.key])}</td></tr>`).join("")}
</table><button>Save</button></form>
<h2>Timeline</h2><form method="post" action="${path}/note"><textarea name="text" rows="2" required maxlength="5000" placeholder="Note"></textarea> <button>Add</button></form>
<div class="log">${log.map((a) => `<p><small>${esc(String(a.at).slice(0, 16).replace("T", " "))} · ${esc(a.kind)} · ${esc(a.by)}</small>${a.text ? "<br>" + esc(a.text).replace(/\n/g, "<br>") : ""}</p>`).join("")}</div>
<form method="post" action="${path}/forget" onsubmit="return confirm('Delete for good?')"><p><button>${r.email ? `Forget ${esc(r.email)}` : "Delete lead"}</button> <small>${r.email ? "All their leads, notes and events go; events don't bring them back." : ""}</small></p></form>`);
}

export function companyView(c, ctx, { leads, people }) {
  return page(c.name, `${nav("", ctx)}<h1>${esc(c.name)}</h1>
<form method="post" action="/c/${c.id}"><input name="name" value="${esc(c.name)}" required maxlength="200"> <input name="domain" value="${esc(c.domain)}" placeholder="Website" maxlength="200"> <button>Save</button></form>
<h2>Leads</h2><table>${leads.map((r) => `<tr><td><a href="/l/${r.id}">${esc(r.title)}</a></td><td>${esc(r.stage)}</td><td>${esc(r.owner || "")}</td><td>${cell(r, "next")}</td></tr>`).join("")}</table>
<h2>People</h2><table>${people.map((x) => `<tr><td>${esc(x.name || "")}</td><td>${esc(x.email)}</td><td>${esc(x.role || "")}</td><td>${esc(x.phone || "")}</td></tr>`).join("")}</table>`);
}
```
