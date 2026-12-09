# Sales pipeline: the JSON routes

The fifth file of the sales pipeline (pipeline.md, "For Claude": how you call it). Copy it exactly.

## apps/pipeline/api.js

```js
// JSON routes (callApp): events, a lead's changes, a note. index.js checked
// the caller is on the team; by: the name on the timeline.
import { STAGES, FIELDS, text, json, parse } from "./views.js";

const COLS = ["key", "kind", "email", "ref", "name", "company", "owner", "source", "text", "next_step", "next_date"];
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const answer = (status, body) => Response.json(body, { status });

export async function api(app, request, url, by) {
  if (request.method !== "POST") return answer(405, { error: "POST only." });
  let b;
  try {
    b = await request.json();
  } catch {
    return answer(400, { error: "The body is JSON." });
  }
  if (url.pathname === "/api/events") return events(app, b, by);
  const m = url.pathname.match(/^\/api\/leads\/(\d+)(\/notes)?$/);
  if (!m) return answer(404, { error: "No such route." });
  const r = app.sql.exec("SELECT * FROM lead WHERE id = ?", Number(m[1])).toArray()[0];
  if (!r) return answer(404, { error: "No such lead." });
  if (!b || typeof b !== "object") return answer(400, { error: "A JSON object." });
  return m[2] ? note(app, r, b, by) : change(app, r, b, by);
}

// Event rows, filed by index.js's trigger; a key again is skipped
function events(app, b, by) {
  const list = Array.isArray(b) ? b : [b];
  if (!list.length || list.length > 100 || !list.every((e) => e && typeof e === "object" && text(e.kind, 40))) return answer(400, { error: "1-100 events, each with a kind." });
  const out = app.ctx.storage.transactionSync(() =>
    list.map((e) => {
      const v = COLS.map((c) => text(e[c], c === "text" ? 5000 : 300) || null);
      const at = text(e.at, 30) || now();
      const filed = app.sql.exec(`INSERT OR IGNORE INTO event (${COLS.join(", ")}, at, by) VALUES (${COLS.map(() => "?").join(", ")}, ?, ?) RETURNING id`, ...v, at, by).toArray().length > 0;
      const lead = app.sql.exec("SELECT id, ref, stage FROM lead WHERE ref = ? OR email = lower(trim(?)) ORDER BY ref = ? DESC, id DESC LIMIT 1", v[3], v[2], v[3]).toArray()[0];
      return { key: v[0], filed, lead: lead || null };
    })
  );
  return answer(200, { events: out });
}

// Only what the body has; fields as the form takes them
function change(app, r, b, by) {
  const t = now();
  const sets = [];
  const args = [];
  if ("stage" in b && !STAGES.includes(b.stage)) return answer(400, { error: "stage is one of: " + STAGES.join(", ") });
  if ("owner" in b) {
    const o = text(b.owner, 200).toLowerCase();
    if (o && !app.team().includes(o)) return answer(400, { error: "owner: someone on the team who signed in here once." });
    sets.push("owner = ?"), args.push(o || null);
  }
  if ("next_step" in b) sets.push("next_step = ?"), args.push(text(b.next_step, 300) || null);
  if ("next_date" in b) {
    const d = text(b.next_date, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return answer(400, { error: "next_date: YYYY-MM-DD." });
    sets.push("next_date = ?"), args.push(d || null);
  }
  if (b.fields && typeof b.fields === "object") {
    const data = json(r.data);
    for (const f of FIELDS) if (f.key in b.fields) data[f.key] = parse(f, b.fields[f.key]);
    sets.push("data = ?"), args.push(JSON.stringify(data));
  }
  app.ctx.storage.transactionSync(() => {
    if (sets.length) app.sql.exec(`UPDATE lead SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`, ...args, t, r.id);
    if (b.stage && b.stage !== r.stage) {
      app.sql.exec("UPDATE lead SET stage = ?, stage_at = ?, updated_at = ? WHERE id = ?", b.stage, t, t, r.id);
      app.sql.exec("INSERT INTO activity (lead_id, at, by, kind, text) VALUES (?, ?, ?, 'stage', ?)", r.id, t, by, `${r.stage} → ${b.stage}`);
    }
  });
  return answer(200, { lead: app.sql.exec("SELECT id, title, email, stage, owner, next_step, next_date, data FROM lead WHERE id = ?", r.id).toArray()[0] });
}

function note(app, r, b, by) {
  const t = now();
  const s = text(b.text, 5000);
  if (!s) return answer(400, { error: "No text." });
  app.sql.exec("INSERT INTO activity (lead_id, at, by, kind, text) VALUES (?, ?, ?, 'note', ?)", r.id, t, by, s);
  app.sql.exec("UPDATE lead SET updated_at = ? WHERE id = ?", t, r.id);
  return answer(200, { ok: true });
}
```
