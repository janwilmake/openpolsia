# Sales pipeline: the server

The third file of the sales pipeline (pipeline.md has the steps; the pages are views.js in pipeline-views.md, the JSON routes api.js in pipeline-api.md). Copy it exactly; what changes goes in config.js.

## apps/pipeline/index.js

```js
// A sales pipeline: leads (a deal with a company and a contact) by stage,
// an owner, the next step and its date, fields, notes and a timeline. What
// happens outside (outreach sent, replies, bookings) comes in as rows of
// the event table (POST /api/events, api.js): the trigger event_in files each on its
// lead (by ref, else by email; a new lead when there is none) and moves
// its stage forward only. A board, a list, Due, a CSV and a weekday email
// of what is due (views.js has the pages). Only the company's team signs
// in (user.team); teammate lists who did, the owners to pick.
import { DurableObject } from "cloudflare:workers";
import { handleAuth, getUser, teamOf } from "./__openpolsia.js";
import config from "./config.js";
import { api } from "./api.js";
import { STAGES, CLOSED, FIELDS, FILTERS, text, json, today, parse, page, message, boardView, listView, newView, leadView, companyView } from "./views.js";

const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // no formulas in a spreadsheet
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const LEADS = "SELECT lead.*, company.name AS company, person.name AS person_name FROM lead LEFT JOIN company ON company.id = lead.company_id LEFT JOIN person ON person.email = lead.email";
const OPEN = "lead.stage NOT IN (SELECT name FROM stage_order WHERE closed = 1)";
const SCHEMA = `CREATE TABLE IF NOT EXISTS company (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, domain TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS person (email TEXT PRIMARY KEY, name TEXT, company_id INTEGER, role TEXT, phone TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lead (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, company_id INTEGER, email TEXT, stage TEXT NOT NULL, owner TEXT, source TEXT,
  ref TEXT NOT NULL UNIQUE DEFAULT ('out-' || lower(hex(randomblob(4)))), next_step TEXT, next_date TEXT, data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, stage_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, text TEXT);
CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, kind TEXT NOT NULL, email TEXT, ref TEXT, name TEXT, company TEXT, owner TEXT, source TEXT,
  text TEXT, next_step TEXT, next_date TEXT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')), by TEXT NOT NULL DEFAULT 'claude');
CREATE TABLE IF NOT EXISTS event_match (lead_id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS stage_order (name TEXT PRIMARY KEY, pos INTEGER NOT NULL, closed INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS event_stage (kind TEXT PRIMARY KEY, stage TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS forgotten (email TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS teammate (email TEXT PRIMARY KEY, name TEXT, seen_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS lead_by_email ON lead (email);
CREATE INDEX IF NOT EXISTS activity_by_lead ON activity (lead_id);
CREATE TRIGGER IF NOT EXISTS event_forgotten BEFORE INSERT ON event WHEN EXISTS (SELECT 1 FROM forgotten WHERE email = lower(trim(NEW.email))) BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS event_in AFTER INSERT ON event BEGIN
  DELETE FROM event_match;
  INSERT INTO event_match (lead_id) SELECT id FROM lead WHERE NEW.ref IS NOT NULL AND ref = NEW.ref;
  INSERT INTO event_match (lead_id) SELECT id FROM lead WHERE NOT EXISTS (SELECT 1 FROM event_match) AND email = lower(trim(NEW.email)) AND stage NOT IN (SELECT name FROM stage_order WHERE closed = 1);
  INSERT OR IGNORE INTO company (name, created_at) SELECT trim(NEW.company), NEW.at WHERE length(trim(NEW.company)) > 0;
  INSERT OR IGNORE INTO person (email, name, company_id, created_at) SELECT lower(trim(NEW.email)), NULLIF(trim(NEW.name), ''), (SELECT id FROM company WHERE name = trim(NEW.company)), NEW.at
    WHERE lower(trim(NEW.email)) LIKE '%_@_%' AND (EXISTS (SELECT 1 FROM event_match) OR NEW.kind IN (SELECT kind FROM event_stage));
  UPDATE person SET name = COALESCE(name, NULLIF(trim(NEW.name), '')), company_id = COALESCE(company_id, (SELECT id FROM company WHERE name = trim(NEW.company))) WHERE email = lower(trim(NEW.email));
  INSERT INTO lead (title, company_id, email, stage, owner, source, ref, created_at, updated_at, stage_at)
    SELECT COALESCE(NULLIF(trim(NEW.company), ''), NULLIF(trim(NEW.name), ''), lower(trim(NEW.email))), (SELECT id FROM company WHERE name = trim(NEW.company)), lower(trim(NEW.email)),
      (SELECT name FROM stage_order WHERE closed = 0 ORDER BY pos LIMIT 1), lower(trim(NEW.owner)), COALESCE(NEW.source, NEW.kind), COALESCE(NEW.ref, 'out-' || lower(hex(randomblob(4)))), NEW.at, NEW.at, NEW.at
    WHERE NOT EXISTS (SELECT 1 FROM event_match) AND lower(trim(NEW.email)) LIKE '%_@_%' AND NEW.kind IN (SELECT kind FROM event_stage);
  INSERT INTO event_match (lead_id) SELECT id FROM lead WHERE NOT EXISTS (SELECT 1 FROM event_match) AND email = lower(trim(NEW.email)) ORDER BY id DESC LIMIT 1;
  INSERT INTO activity (lead_id, at, by, kind, text) SELECT lead_id, NEW.at, NEW.by, NEW.kind, NEW.text FROM event_match;
  UPDATE lead SET stage = (SELECT stage FROM event_stage WHERE kind = NEW.kind), stage_at = NEW.at
    WHERE id IN (SELECT lead_id FROM event_match) AND stage NOT IN (SELECT name FROM stage_order WHERE closed = 1)
      AND COALESCE((SELECT pos FROM stage_order WHERE name = lead.stage), -1) < (SELECT o.pos FROM event_stage e JOIN stage_order o ON o.name = e.stage WHERE e.kind = NEW.kind);
  UPDATE lead SET updated_at = NEW.at, owner = COALESCE(owner, lower(trim(NEW.owner))), company_id = COALESCE(company_id, (SELECT id FROM company WHERE name = trim(NEW.company))),
      next_step = CASE WHEN NEW.next_step IS NULL AND NEW.next_date IS NULL THEN next_step ELSE NEW.next_step END,
      next_date = CASE WHEN NEW.next_step IS NULL AND NEW.next_date IS NULL THEN next_date ELSE NEW.next_date END
    WHERE id IN (SELECT lead_id FROM event_match);
  DELETE FROM event_match;
END`;

function sameSite(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
    // The stages, and the stage each event kind moves a lead to: from config.js on every start
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM stage_order");
      STAGES.forEach((s, i) => this.sql.exec("INSERT INTO stage_order (name, pos, closed) VALUES (?, ?, ?)", s, i, CLOSED.has(s) ? 1 : 0));
      this.sql.exec("DELETE FROM event_stage");
      for (const [kind, s] of Object.entries(config.events || {})) if (STAGES.includes(s)) this.sql.exec("INSERT INTO event_stage (kind, stage) VALUES (?, ?)", kind, s);
    });
  }

  async fetch(request) {
    const auth = await handleAuth(request, this.env, { name: config.business, from: config.from, brand: config.brand, allowed: (email, u) => !!u.team });
    if (auth) return auth;
    const url = new URL(request.url);
    const post = request.method === "POST";
    if (post && !sameSite(request, url)) return message("Pipeline", "Please use the forms on this site.", 403);
    // Checked on every request: someone taken off the company's team is out at once
    const me = await getUser(request, this.env);
    const user = me?.email;
    if (!me?.team) return url.pathname.startsWith("/api/") ? Response.json({ error: "Sign in as someone on the company's team." }, { status: 401 }) : Response.redirect(`${url.origin}/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
    this.sql.exec("INSERT INTO pipeline_meta (key, value) VALUES ('origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", url.origin);
    this.sql.exec("INSERT INTO teammate (email, name, seen_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, name), seen_at = excluded.seen_at", user, me.name || null, now());
    const ctx = { user, team: this.team(), due: this.sql.exec(`SELECT COUNT(*) AS n FROM lead WHERE next_date <= ? AND ${OPEN}`, today()).toArray()[0].n };
    const p = url.pathname;
    if (p.startsWith("/api/")) return api(this, request, url, me.via === "agent" ? "claude" : user);
    if (!post && p === "/") {
      const owner = text(url.searchParams.get("owner"), 200).toLowerCase();
      const rows = this.sql.exec(`${LEADS} WHERE (? = '' OR lead.owner = ?) ORDER BY COALESCE(lead.next_date, '9999'), lead.updated_at DESC LIMIT 2000`, owner, owner).toArray();
      return boardView(rows, ctx, owner);
    }
    if (!post && p === "/list") return this.list(url, ctx);
    if (!post && p === "/new") return newView(ctx);
    if (post && p === "/new") return this.create(request, url, user);
    if (!post && p === "/export.csv") return this.csv();
    let m = p.match(/^\/l\/(\d+)(\/note|\/stage|\/forget)?$/);
    if (m) {
      const r = this.sql.exec(`${LEADS} WHERE lead.id = ?`, Number(m[1])).toArray()[0];
      if (!r) return message("Not found", "No such lead.", 404);
      if (post) return this.change(request, url, r, m[2] || "", user);
      if (m[2]) return Response.redirect(`${url.origin}/l/${r.id}`, 303);
      const log = this.sql.exec("SELECT * FROM activity WHERE lead_id = ? ORDER BY at DESC, id DESC LIMIT 300", r.id).toArray();
      const person = r.email ? this.sql.exec("SELECT * FROM person WHERE email = ?", r.email).toArray()[0] : null;
      return leadView(r, ctx, { log, person });
    }
    m = p.match(/^\/c\/(\d+)$/);
    if (m) {
      const c = this.sql.exec("SELECT * FROM company WHERE id = ?", Number(m[1])).toArray()[0];
      if (!c) return message("Not found", "No such company.", 404);
      if (post) return this.saveCompany(request, url, c);
      const leads = this.sql.exec(`${LEADS} WHERE lead.company_id = ? ORDER BY lead.updated_at DESC`, c.id).toArray();
      return companyView(c, ctx, { leads, people: this.sql.exec("SELECT * FROM person WHERE company_id = ? ORDER BY name", c.id).toArray() });
    }
    return message("Not found", "This page doesn't exist.", 404);
  }

  // Who on the team signed in here: the owners to pick
  team() {
    return this.sql.exec("SELECT email FROM teammate ORDER BY email").toArray().map((r) => r.email);
  }

  list(url, ctx) {
    const q = text(url.searchParams.get("q"), 100).toLowerCase();
    const due = url.searchParams.get("due") === "1";
    const where = ["1 = 1"];
    const args = [];
    const chosen = {};
    for (const k of FILTERS) {
      const v = text(url.searchParams.get(k), 200);
      if (!v) continue;
      chosen[k] = v;
      if (k === "stage" || k === "source") where.push(`lead.${k} = ?`), args.push(v);
      else if (k === "owner" && v === "none") where.push("lead.owner IS NULL");
      else if (k === "owner") where.push("lead.owner = ?"), args.push(v.toLowerCase());
      else where.push(`json_extract(lead.data, '$.${k}') = ?`), args.push(v);
    }
    if (q) where.push("(lower(lead.title) LIKE ? OR lead.email LIKE ? OR lower(company.name) LIKE ? OR lower(person.name) LIKE ?)"), args.push(...Array(4).fill(`%${q}%`));
    if (due) where.push(`lead.next_date <= ? AND ${OPEN}`), args.push(today());
    const rows = this.sql.exec(`${LEADS} WHERE ${where.join(" AND ")} ORDER BY ${due ? "lead.next_date, " : ""}lead.updated_at DESC LIMIT 500`, ...args).toArray();
    const sources = this.sql.exec("SELECT DISTINCT source FROM lead WHERE source IS NOT NULL ORDER BY source").toArray().map((r) => r.source);
    return listView(rows, ctx, { q, due, chosen, sources });
  }

  // A company by name and a contact by address: made when new, linked
  companyId(name) {
    const n = text(name, 200);
    if (!n) return null;
    this.sql.exec("INSERT OR IGNORE INTO company (name, created_at) VALUES (?, ?)", n, now());
    return this.sql.exec("SELECT id FROM company WHERE name = ?", n).toArray()[0].id;
  }

  person(email, name, companyId) {
    this.sql.exec("DELETE FROM forgotten WHERE email = ?", email); // added again by hand: on purpose
    this.sql.exec("INSERT OR IGNORE INTO person (email, name, company_id, created_at) VALUES (?, ?, ?, ?)", email, name || null, companyId, now());
    this.sql.exec("UPDATE person SET name = COALESCE(?, name), company_id = COALESCE(company_id, ?) WHERE email = ?", name || null, companyId, email);
  }

  async create(request, url, user) {
    const f = await request.formData();
    const email = text(f.get("email"), 200).toLowerCase();
    if (email && !EMAIL.test(email)) return message("New lead", "That isn't an email address.", 400);
    const name = text(f.get("name"), 200);
    const owner = text(f.get("owner"), 200).toLowerCase();
    const title = text(f.get("title"), 200) || text(f.get("company"), 200) || name || email;
    if (!title) return message("New lead", "Give the lead a name, a company or a contact.", 400);
    const t = now();
    const id = this.ctx.storage.transactionSync(() => {
      const cid = this.companyId(f.get("company"));
      if (email) this.person(email, name, cid);
      const row = this.sql.exec("INSERT INTO lead (title, company_id, email, stage, owner, source, created_at, updated_at, stage_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        title, cid, email || null, STAGES.find((s) => !CLOSED.has(s)), this.team().includes(owner) ? owner : null, text(f.get("source"), 100) || "added by " + user, t, t, t).toArray()[0];
      this.sql.exec("INSERT INTO activity (lead_id, at, by, kind) VALUES (?, ?, ?, 'added')", row.id, t, user);
      return row.id;
    });
    return Response.redirect(`${url.origin}/l/${id}`, 303);
  }

  async change(request, url, r, what, user) {
    const f = await request.formData();
    const t = now();
    const back = `${url.origin}/l/${r.id}`;
    const move = (stage) => {
      if (!stage || stage === r.stage || !STAGES.includes(stage)) return;
      this.sql.exec("UPDATE lead SET stage = ?, stage_at = ?, updated_at = ? WHERE id = ?", stage, t, t, r.id);
      this.sql.exec("INSERT INTO activity (lead_id, at, by, kind, text) VALUES (?, ?, ?, 'stage', ?)", r.id, t, user, `${r.stage} → ${stage}`);
    };
    if (what === "/forget") {
      this.ctx.storage.transactionSync(() => {
        const ids = r.email ? this.sql.exec("SELECT id FROM lead WHERE email = ?", r.email).toArray().map((x) => x.id) : [r.id];
        for (const id of ids) this.sql.exec("DELETE FROM activity WHERE lead_id = ?", id), this.sql.exec("DELETE FROM lead WHERE id = ?", id);
        if (r.email) {
          this.sql.exec("DELETE FROM person WHERE email = ?", r.email);
          this.sql.exec("DELETE FROM event WHERE lower(trim(email)) = ?", r.email);
          this.sql.exec("INSERT OR REPLACE INTO forgotten (email, at) VALUES (?, ?)", r.email, t);
        }
      });
      return Response.redirect(url.origin + "/", 303);
    }
    if (what === "/note") {
      const note = text(f.get("text"), 5000);
      if (note) {
        this.sql.exec("INSERT INTO activity (lead_id, at, by, kind, text) VALUES (?, ?, ?, 'note', ?)", r.id, t, user, note);
        this.sql.exec("UPDATE lead SET updated_at = ? WHERE id = ?", t, r.id);
      }
      return Response.redirect(back, 303);
    }
    if (what === "/stage") {
      move(String(f.get("stage") || ""));
      return Response.redirect(`${url.origin}/`, 303);
    }
    const email = text(f.get("email"), 200).toLowerCase();
    if (email && !EMAIL.test(email)) return message(r.title, "That isn't an email address.", 400);
    const owner = text(f.get("owner"), 200).toLowerCase();
    const date = String(f.get("next_date") || "");
    const data = json(r.data); // fields taken out of config.js keep their values
    for (const fd of FIELDS) data[fd.key] = parse(fd, f.get("f_" + fd.key));
    this.ctx.storage.transactionSync(() => {
      const cid = this.companyId(f.get("company"));
      if (email) {
        this.person(email, text(f.get("name"), 200), cid);
        this.sql.exec("UPDATE person SET role = ?, phone = ? WHERE email = ?", text(f.get("role"), 100) || null, text(f.get("phone"), 50) || null, email);
      }
      this.sql.exec("UPDATE lead SET title = ?, company_id = ?, email = ?, owner = ?, source = ?, next_step = ?, next_date = ?, data = ?, updated_at = ? WHERE id = ?",
        text(f.get("title"), 200) || r.title, cid, email || null, !owner ? null : this.team().includes(owner) || owner === r.owner ? owner : r.owner, text(f.get("source"), 100) || null,
        text(f.get("next_step"), 300) || null, /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null, JSON.stringify(data), t, r.id);
      move(String(f.get("stage") || ""));
    });
    return Response.redirect(back, 303);
  }

  async saveCompany(request, url, c) {
    const f = await request.formData();
    const name = text(f.get("name"), 200) || c.name;
    if (this.sql.exec("SELECT 1 FROM company WHERE name = ? AND id != ?", name, c.id).toArray().length) return message(c.name, "Another company has that name.", 409);
    this.sql.exec("UPDATE company SET name = ?, domain = ? WHERE id = ?", name, text(f.get("domain"), 200) || null, c.id);
    return Response.redirect(`${url.origin}/c/${c.id}`, 303);
  }

  csv() {
    const rows = this.sql.exec(`${LEADS} ORDER BY lead.id`).toArray();
    const cols = ["id", "title", "company", "email", "person_name", "stage", "owner", "source", "ref", "next_step", "next_date", "created_at", "updated_at"];
    const lines = rows.map((r) => [...cols.map((c) => r[c]), ...FIELDS.map((f) => json(r.data)[f.key])].map(csvCell).join(","));
    const out = [[...cols, ...FIELDS.map((f) => f.key)].join(","), ...lines].join("\r\n") + "\r\n";
    return new Response(out, { headers: { "content-type": "text/csv;charset=utf-8", "content-disposition": 'attachment; filename="pipeline.csv"', "cache-control": "no-store" } });
  }

  // The "due" cron, weekday mornings: each owner their follow-ups due today; the company's owner
  // those of no one on the team. Each address asked now (teamOf): someone taken off the team gets nothing
  async scheduled(event) {
    if (event.name !== "due" || !config.digest) return;
    if (!this.env.RESEND_KEY) return console.error('Email is off: "auth": true in openpolsia.json');
    const due = this.sql.exec(`SELECT id, title, owner, next_step, next_date FROM lead WHERE next_date <= ? AND ${OPEN} ORDER BY next_date LIMIT 300`, today()).toArray();
    const origin = this.sql.exec("SELECT value FROM pipeline_meta WHERE key = 'origin'").toArray()[0]?.value || "";
    const team = {};
    for (const email of this.team()) {
      const role = await teamOf(this.env, email);
      if (role) team[email] = role;
    }
    const boss = Object.keys(team).find((e) => team[e] === "owner");
    for (const to of Object.keys(team)) {
      const mine = due.filter((r) => r.owner === to || (!team[r.owner] && to === boss));
      if (!mine.length) continue;
      const lines = mine.map((r) => `${r.next_date}  ${r.title}: ${r.next_step || "follow up"}${origin ? `  ${origin}/l/${r.id}` : ""}`);
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + this.env.RESEND_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ from: config.from, to, subject: `Due today: ${mine.length}`, text: lines.join("\n") })
      });
      if (!res.ok) console.error("due email failed", res.status, (await res.text()).slice(0, 200));
    }
  }
}
```
