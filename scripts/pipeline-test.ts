// Tests for the sales pipeline recipe of the grow skill
// (skills/grow/pipeline.md): its files exactly as the skill serves them,
// deployed to a preview (scripts/recipe-app.ts) and run: only the company's
// team signs in (user.team; a removal at once), the owners to pick are those
// who signed in, forms from other sites refused; a lead added by hand, its
// company, contact and fields saved, a stage move on the board (the
// select and the drop) and a note on its timeline, all escaped; the list's
// filters and Due; the skill's events sent as callApp sends them (POST
// /api/events as the founder: outreach makes the lead with its ref, a
// reply and a booking by that ref move it forward, never back, never out
// of won or lost; the same key twice is filed once) and its reading
// queries; POST /api/leads/<id> and its notes (only the team, checked
// values, other sites and signed-out callers refused); config.js changed (a
// field, a stage) without losing data; Forget (events don't bring them
// back); the CSV (no formulas); the weekday email per owner (the company's
// owner gets the unowned; someone off the team none). Resend faked.
// Run: node scripts/check.mjs pipeline
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, login, type Recipe } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const FILES = { ...recipeFiles("grow", "pipeline.md"), ...recipeFiles("grow", "pipeline-app.md"), ...recipeFiles("grow", "pipeline-views.md"), ...recipeFiles("grow", "pipeline-api.md") };
const LISA = "lisa@yourco.example";
const TOM = "tom@yourco.example";
// The company's team on Firmkit: Lisa owns the company, Tom is a member
const TEAM = { "Lisa@YourCo.example": "owner", [TOM]: "member" } as const;
const files = (o: { digest?: boolean; config?: (c: string) => string } = {}) => {
  let config = swap(FILES["config.js"], 'bookingUrl: ""', 'bookingUrl: "https://book.yourco.example"');
  if (o.digest === false) config = swap(config, "digest: true", "digest: false");
  if (o.config) config = o.config(config);
  return { ...FILES, "config.js": config };
};
const today = () => new Date().toISOString().slice(0, 10);

/** Signed in as Lisa; Tom signed in once before (so he is an owner to pick) */
async function signedIn(o: Parameters<typeof files>[0] = {}): Promise<Recipe & { cookie: string }> {
  const t = await setup("pipeline", files(o), { auth: true, team: TEAM });
  await t.req("/", { cookie: await login(t, TOM) });
  return { ...t, cookie: await login(t, LISA) };
}
const post = (t: Recipe & { cookie: string }, path: string, fields: Record<string, string>, extra: { origin?: string } = {}) => t.req(path, { ...form(fields), cookie: t.cookie, ...extra });
const get = async (t: Recipe & { cookie: string }, path: string) => (await t.req(path, { cookie: t.cookie })).text();
const script = async (t: Recipe, name: string, sql: string) => {
  t.c.write(`apps/pipeline/scripts/${name}.sql`, sql);
  const r = (await t.c.apps.runScript({ app: "pipeline", script: `scripts/${name}.sql`, env: "preview" }, "test", "acme")) as any;
  assert.equal(r.error, undefined, JSON.stringify(r));
  return r;
};
/** The skill's events (its JSON blocks with a key) */
const EVENTS = [...skillFile("grow", "pipeline.md").matchAll(/```json\n(\[?\{"key"[\s\S]*?)```/g)].map((m) => m[1]);
/** callApp as the founder (CompanyApps.callAs): the app's answer as JSON */
const call = async (t: Recipe, method: string, path: string, body?: unknown, as = LISA) => {
  const r: any = await t.c.apps.callAs({ name: "pipeline", env: "preview", method, path, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), contentType: "application/json" }, { email: as, name: null }, "acme");
  assert.equal(r.error, undefined, JSON.stringify(r));
  return { status: r.status as number, json: JSON.parse(r.body) };
};
const fileEvents = async (t: Recipe, body: string) => {
  const r = await call(t, "POST", "/api/events", body);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.events as { key: string; filed: boolean; lead: { id: number; ref: string; stage: string } | null }[];
};

await test("the skill serves the pipeline's five files; its settings pass deployApp's checks", () => {
  assert.deepEqual(Object.keys(FILES).sort(), ["api.js", "config.js", "index.js", "openpolsia.json", "views.js"]);
  const s: any = parseAppSettings(FILES["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.auth, true, "sign-in, and its email for the links and the due email");
  assert.doesNotMatch(FILES["config.js"], /team:/, "who signs in is the company's team, not a list");
  assert.deepEqual(s.crons.map((c: any) => [c.name, c.schedule || c.cron]), [["due", "0 6 * * 1-5"]]);
  assert.match(skillFile("grow", "SKILL.md"), /pipeline\.md \(its code: pipeline-app\.md, pipeline-views\.md, pipeline-api\.md\)/);
  assert.equal(EVENTS.length, 3, "outreach, replies, a booking");
  for (const e of EVENTS) JSON.parse(e);
  assert.match(skillFile("grow", "pipeline.md"), /## For Claude\n\nYou act on the pipeline as the founder with `useAppAsFounder`/);
});

await test("pipeline: signed out goes to the sign-in page; only the company's team gets a link; the board has a column per stage; someone taken off the team is out at once", async () => {
  const t = await setup("pipeline", files(), { auth: true, team: TEAM });
  const r = await t.req("/list?due=1");
  assert.equal(r.status, 303);
  const loc = new URL(r.headers.get("location")!);
  assert.equal(loc.pathname + loc.search, "/auth/login?next=%2Flist%3Fdue%3D1");
  emails.length = 0;
  assert.equal((await t.req("/auth/email", form({ email: "stranger@example.com" }))).status, 200);
  assert.equal(emails.length, 0, "no link for someone outside the team");
  const cookie = await login(t, TOM);
  const html = await (await t.req("/", { cookie })).text();
  for (const s of ["prospect", "emailed", "replied", "meeting booked", "meeting held", "won", "lost"]) assert.match(html, new RegExp(`data-stage="${s}"`));
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /Due \(0\)/);
  assert.equal((await t.req("/nope", { cookie })).status, 404);
  assert.equal((await t.req("/l/99", { cookie })).status, 404);
  // Taken off the company's team: the next request, the same session, goes to the sign-in page
  t.team(TOM, null);
  const out = await t.req("/", { cookie });
  assert.equal(out.status, 303);
  assert.match(out.headers.get("location")!, /\/auth\/login/);
  emails.length = 0;
  await t.req("/auth/email", form({ email: TOM }));
  assert.equal(emails.length, 0, "and no new link");
});

await test("pipeline: the pages in the company's brand (config.js brand: colors, font, logo); only checked values reach the page", async () => {
  const BRAND = 'brand: { ink: "#1b1b1f", paper: "#fbfaf7", primary: "#2f5d50", accent: "#e8b04a", font: "system-ui, -apple-system, \'Segoe UI\', Roboto, sans-serif", logo: "", fontUrl: "" }';
  const ours = await signedIn({ config: (c) => swap(c, BRAND, 'brand: { ink: "#252320", paper: "#f5f1e9", primary: "#a5523d", accent: "#737a69", font: "Manrope, sans-serif", logo: "https://yourco.example/logo.svg", fontUrl: "https://fonts.example/css?family=Manrope" }') });
  const html = await get(ours, "/");
  assert.match(html, /:root\{--ink:#252320;--paper:#f5f1e9;--primary:#a5523d;--accent:#737a69;--font:Manrope, sans-serif;/);
  assert.match(html, /<a class="logo" href="\/"><img src="https:\/\/yourco\.example\/logo\.svg" alt="Acme"><\/a>/);
  assert.match(html, /<link rel="stylesheet" href="https:\/\/fonts\.example\/css\?family=Manrope">/);
  const bad = await signedIn({ config: (c) => swap(c, BRAND, 'brand: { ink: "red;}</style><script>x()</script>", primary: "url(x)", font: "a;}body{display:none", logo: "javascript:x()", fontUrl: "http://evil.example/x.css" }') });
  const page = await get(bad, "/list");
  assert.ok(!/<script>x|javascript:|evil\.example|display:none|url\(x\)/.test(page), "nothing unchecked");
  assert.match(page, /--ink:#1b1b1f;--paper:#f7f6f3;--primary:#2f5d50;--accent:#e8b04a;--font:system-ui, sans-serif;/, "the defaults instead");
  assert.match(page, /<a class="logo" href="\/">Acme<\/a>/, "the name without a logo");
});

await test("pipeline: a lead by hand: company, contact, fields, next step; a stage move by select and by drop; a note; escaped; other sites refused", async () => {
  const t = await signedIn();
  assert.equal((await post(t, "/new", { email: "nope" })).status, 400);
  assert.equal((await post(t, "/new", {})).status, 400, "no name, company or contact");
  assert.equal((await post(t, "/new", { title: "x" }, { origin: "https://evil.example" })).status, 403);
  const made = await post(t, "/new", { title: "Acme <b>", company: "Acme Offices", email: " Ada@Acme.example ", name: "Ada", owner: TOM, source: "fair" });
  assert.equal(made.status, 303);
  assert.match(made.headers.get("location")!, /\/l\/1$/);
  const [lead] = await t.rows("SELECT title, email, stage, owner, source, ref FROM lead");
  assert.deepEqual({ ...lead, ref: undefined }, { title: "Acme <b>", email: "ada@acme.example", stage: "prospect", owner: TOM, source: "fair", ref: undefined });
  assert.match(lead.ref, /^out-[0-9a-f]{8}$/);
  assert.deepEqual(await t.rows("SELECT name FROM company"), [{ name: "Acme Offices" }]);
  const page = await get(t, "/l/1");
  assert.match(page, /<h1>Acme &#60;b&#62;<\/h1>/);
  assert.doesNotMatch(page, /Acme <b>/);
  assert.match(page, new RegExp(`value="https://book\\.yourco\\.example/\\?ref=${lead.ref}"`), "the booking link with the lead's ref");
  // Save: a field of each kind, the next step, the stage
  await post(t, "/l/1", { title: "Acme: 3 offices", stage: "emailed", owner: LISA, company: "acme offices", email: "ada@acme.example", name: "Ada Berg", role: "COO", source: "fair", next_step: "Call", next_date: "2020-01-02", f_value: "1,200.50", f_size: "11-50" });
  await post(t, "/l/1", { title: "Acme: 3 offices", stage: "no-such-stage", owner: "stranger@example.com", company: "Acme Offices", email: "ada@acme.example", role: "COO", next_step: "Call", next_date: "2020-01-02", f_value: "1200.50", f_size: "huge" });
  const [after] = await t.rows("SELECT stage, owner, next_date, data, company_id FROM lead");
  assert.equal(after.stage, "emailed", "an unknown stage is ignored");
  assert.equal(after.owner, LISA, "an owner outside the team is ignored");
  assert.deepEqual(JSON.parse(after.data), { value: 120050, size: null });
  assert.equal(after.company_id, 1, "the same company, by name in any case");
  assert.deepEqual(await t.rows("SELECT email, name, role, company_id FROM person"), [{ email: "ada@acme.example", name: "Ada Berg", role: "COO", company_id: 1 }]);
  // The board: the select, then a drop (a fetch from the page: Origin is the app's own)
  assert.equal((await post(t, "/l/1/stage", { stage: "replied" })).status, 303);
  assert.equal((await t.req("/l/1/stage", { ...form({ stage: "meeting booked" }), cookie: t.cookie, origin: "https://pipeline--preview-abcd1234--acme.openpolsia.app" })).status, 303);
  assert.equal((await post(t, "/l/1/stage", { stage: "meeting booked" }, { origin: "https://evil.example" })).status, 403);
  await post(t, "/l/1/note", { text: "Called <script>x</script>\nWants a quote" });
  const log = await t.rows("SELECT kind, text, by FROM activity ORDER BY id");
  assert.deepEqual(log.map((a) => [a.kind, a.text]), [["added", null], ["stage", "prospect → emailed"], ["stage", "emailed → replied"], ["stage", "replied → meeting booked"], ["note", "Called <script>x</script>\nWants a quote"]]);
  assert.ok(log.every((a) => a.by === LISA));
  const shown = await get(t, "/l/1");
  assert.match(shown, /Called &#60;script&#62;x&#60;\/script&#62;<br>Wants a quote/);
  assert.match(shown, /value="1200\.5"/);
  // The board's column: the count and the value
  assert.match(await get(t, "/"), /<span>meeting booked<\/span><small>1 · 1,200\.5 EUR<\/small>/);
});

await test("pipeline: the list's filters, search and Due", async () => {
  const t = await signedIn();
  await post(t, "/new", { title: "Acme", email: "ada@acme.example", owner: LISA, source: "fair" });
  await post(t, "/new", { title: "Bolt", email: "bo@bolt.example", owner: TOM, source: "linkedin" });
  await post(t, "/new", { title: "Cove", owner: "" });
  await post(t, "/l/1", { title: "Acme", stage: "prospect", owner: LISA, email: "ada@acme.example", source: "fair", next_step: "Call", next_date: "2020-01-02", f_size: "51+" });
  await post(t, "/l/2", { title: "Bolt", stage: "won", owner: TOM, email: "bo@bolt.example", source: "linkedin", next_step: "Invoice", next_date: "2020-01-02" });
  const titles = async (q: string) => [...(await get(t, "/list" + q)).matchAll(/<td><a href="\/l\/\d+">([^<]+)<\/a><\/td>/g)].map((m) => m[1]).sort();
  assert.deepEqual(await titles(""), ["Acme", "Bolt", "Cove"]);
  assert.deepEqual(await titles("?stage=won"), ["Bolt"]);
  assert.deepEqual(await titles(`?owner=${encodeURIComponent(TOM)}`), ["Bolt"]);
  assert.deepEqual(await titles("?owner=none"), ["Cove"]);
  assert.deepEqual(await titles("?source=fair"), ["Acme"]);
  assert.deepEqual(await titles("?size=51%2B"), ["Acme"]);
  assert.deepEqual(await titles("?q=BOLT"), ["Bolt"]);
  assert.deepEqual(await titles("?due=1"), ["Acme"], "won leads are never due");
  assert.match(await get(t, "/"), /class="due">Due \(1\)/);
  assert.match(await get(t, `/?owner=${encodeURIComponent(TOM)}`), /Bolt/);
  assert.doesNotMatch(await get(t, `/?owner=${encodeURIComponent(TOM)}`), /href="\/l\/1"/);
});

await test("pipeline: the skill's events by callApp: outreach makes the lead, a reply and a booking by its ref move it forward; once per key; never back", async () => {
  const t = await signedIn();
  const [outreach, replies, booking] = EVENTS;
  const first = await fileEvents(t, outreach);
  assert.deepEqual(first, [{ key: "mail:em_123", filed: true, lead: { id: 1, ref: "out-acme-ada", stage: "emailed" } }]);
  assert.deepEqual(await t.rows("SELECT title, email, stage, owner, source, ref, next_step, next_date FROM lead"), [
    { title: "Acme Offices", email: "ada@acme.example", stage: "emailed", owner: LISA, source: "outreach", ref: "out-acme-ada", next_step: "Follow up", next_date: "2026-12-12" }
  ]);
  assert.deepEqual(await t.rows("SELECT p.name, c.name AS company FROM person p JOIN company c ON c.id = p.company_id"), [{ name: "Ada Berg", company: "Acme Offices" }]);
  assert.deepEqual((await fileEvents(t, replies)).map((e) => [e.key, e.filed, e.lead?.stage]), [["mail:em_456", true, "replied"], ["mail:em_457", true, "lost"]]);
  assert.deepEqual(await t.rows("SELECT email, stage, next_step, source FROM lead ORDER BY id"), [
    { email: "ada@acme.example", stage: "replied", next_step: "Answer", source: "outreach" },
    { email: "bo@shop.example", stage: "lost", next_step: null, source: "lost" }
  ]);
  // A booking by another address finds the lead by its ref
  await fileEvents(t, swap(booking, '"email": "ada@acme.example"', '"email": "ada.private@acme.example"'));
  assert.deepEqual(await t.rows("SELECT stage, next_step, next_date FROM lead WHERE id = 1"), [{ stage: "meeting booked", next_step: "Call", next_date: "2026-12-15" }]);
  // All three again: nothing twice; a late reply doesn't move it back
  for (const e of EVENTS) assert.ok((await fileEvents(t, e)).every((x) => !x.filed), "filed before: skipped");
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM activity"))[0].n, 4);
  await script(t, "late", "INSERT INTO event (kind, email, text) VALUES ('replied', 'ada@acme.example', 'Another reply')");
  assert.deepEqual(await t.rows("SELECT stage FROM lead WHERE id = 1"), [{ stage: "meeting booked" }]);
  assert.deepEqual((await t.rows("SELECT kind, by FROM activity WHERE lead_id = 1 ORDER BY id")).map((a) => a.kind), ["emailed", "replied", "booked", "replied"]);
  // A closed lead isn't moved by email: a new event for its address makes a new lead
  await script(t, "won", "INSERT INTO event (kind, email) VALUES ('won', 'ada@acme.example')");
  await script(t, "again", "INSERT INTO event (kind, email, text) VALUES ('emailed', 'ada@acme.example', 'Next project')");
  assert.deepEqual(await t.rows("SELECT id, stage FROM lead WHERE email = 'ada@acme.example' ORDER BY id"), [{ id: 1, stage: "won" }, { id: 3, stage: "emailed" }]);
  // By its ref, a closed lead gets the note but keeps its stage
  await script(t, "ref", "INSERT INTO event (kind, ref, text) VALUES ('booked', 'out-acme-ada', 'Booked again')");
  assert.deepEqual(await t.rows("SELECT stage FROM lead WHERE id = 1"), [{ stage: "won" }]);
  // A note for nobody known makes nothing
  await script(t, "note", "INSERT INTO event (kind, email, text) VALUES ('note', 'who@nowhere.example', 'x')");
  assert.deepEqual(await t.rows("SELECT COUNT(*) AS n FROM person WHERE email = 'who@nowhere.example'"), [{ n: 0 }]);
  // The page shows the timeline, by Claude
  assert.match(await get(t, "/l/1"), /booked · claude<\/small><br>Call booked: 2026-12-15 13:00 UTC/);
  assert.deepEqual(await t.rows("SELECT DISTINCT by FROM event WHERE key LIKE 'mail:%' OR key LIKE 'book:%'"), [{ by: "claude" }]);
  // The skill's reading queries run
  for (const [, q] of skillFile("grow", "pipeline.md").matchAll(/^(SELECT [^\n]+)$/gm)) await t.rows(q);
  const week = await t.rows("SELECT id, title, email, owner, stage, next_step, next_date FROM lead WHERE next_date <= date('now') AND stage NOT IN (SELECT name FROM stage_order WHERE closed = 1) ORDER BY next_date");
  assert.ok(week.every((r) => r.stage !== "won" && r.stage !== "lost"));
});

await test("pipeline: POST /api/leads/<id> and its notes by callApp: only what the body has, checked; a team member's browser too; others refused", async () => {
  const t = await signedIn();
  await post(t, "/new", { title: "Acme", email: "ada@acme.example", owner: TOM });
  // Stage, owner, next step and date, fields as the form takes them (money in units)
  const r = await call(t, "POST", "/api/leads/1", { stage: "replied", owner: LISA, next_step: "Send the quote", next_date: "2026-12-20", fields: { value: "1,200.50", size: "11-50", nope: "x" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual({ ...r.json.lead, data: JSON.parse(r.json.lead.data) }, { id: 1, title: "Acme", email: "ada@acme.example", stage: "replied", owner: LISA, next_step: "Send the quote", next_date: "2026-12-20", data: { value: 120050, size: "11-50" } });
  // Only what the body has: the rest stays
  assert.equal((await call(t, "POST", "/api/leads/1", { next_date: "" })).json.lead.next_step, "Send the quote");
  assert.deepEqual(await t.rows("SELECT next_date, owner FROM lead"), [{ next_date: null, owner: LISA }]);
  // Checked: a stage, an owner outside the team, a date, the lead, the JSON, the method
  assert.equal((await call(t, "POST", "/api/leads/1", { stage: "maybe" })).status, 400);
  assert.equal((await call(t, "POST", "/api/leads/1", { owner: "stranger@example.com" })).status, 400);
  assert.equal((await call(t, "POST", "/api/leads/1", { next_date: "soon" })).status, 400);
  assert.equal((await call(t, "POST", "/api/leads/9", { stage: "won" })).status, 404);
  assert.equal((await call(t, "POST", "/api/leads/1", "{nope")).status, 400);
  assert.equal((await call(t, "GET", "/api/leads/1")).status, 405);
  assert.equal((await call(t, "POST", "/api/nope", {})).status, 404);
  assert.equal((await call(t, "POST", "/api/events", [{ email: "x@y.example" }])).status, 400, "an event needs a kind");
  assert.equal((await call(t, "POST", "/api/events", Array(101).fill({ kind: "note" }))).status, 400, "at most 100");
  // A note on the timeline
  assert.equal((await call(t, "POST", "/api/leads/1/notes", { text: "Wants <b>two</b> offices" })).status, 200);
  assert.equal((await call(t, "POST", "/api/leads/1/notes", { text: " " })).status, 400);
  assert.deepEqual((await t.rows("SELECT kind, by, text FROM activity WHERE lead_id = 1 ORDER BY id")).slice(1), [
    { kind: "stage", by: "claude", text: "prospect → replied" },
    { kind: "note", by: "claude", text: "Wants <b>two</b> offices" }
  ]);
  assert.match(await get(t, "/l/1"), /Wants &#60;b&#62;two&#60;\/b&#62; offices/);
  // Someone not on the team: the app's allowed() refuses their agent like their browser
  const out: any = await t.c.apps.callAs({ name: "pipeline", env: "preview", method: "POST", path: "/api/leads/1/notes", body: '{"text":"x"}', contentType: "application/json" }, { email: "stranger@example.com", name: null }, "acme");
  assert.equal(out.status, 403);
  // A team member's own page (same origin, their session): by their email
  const json = (body: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cookie: t.cookie, ...extra });
  assert.equal((await t.req("/api/leads/1/notes", json({ text: "From the page" }))).status, 200);
  assert.deepEqual(await t.rows("SELECT by FROM activity WHERE text = 'From the page'"), [{ by: LISA }]);
  // Another site, or no session: refused, nothing written
  assert.equal((await t.req("/api/leads/1/notes", json({ text: "evil" }, { origin: "https://evil.example" }))).status, 403);
  const anon = await t.req("/api/leads/1/notes", { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"anon"}' });
  assert.equal(anon.status, 401);
  assert.deepEqual(await t.rows("SELECT COUNT(*) AS n FROM activity WHERE text IN ('evil', 'anon')"), [{ n: 0 }]);
});

await test("pipeline: config.js changed (a field, a renamed and an added stage): deployed again, the leads and their values stay", async () => {
  const t = await signedIn();
  await post(t, "/new", { title: "Acme", email: "ada@acme.example" });
  await post(t, "/l/1", { title: "Acme", stage: "emailed", email: "ada@acme.example", f_value: "500" });
  const next = files({
    config: (c) =>
      swap(swap(swap(c, '"emailed", "replied"', '"contacted", "replied", "proposal"'), "emailed: \"emailed\"", 'emailed: "contacted", proposal: "proposal"'), '{ key: "size"', '{ key: "linkedin", label: "LinkedIn", type: "url" },\n    { key: "size"')
  });
  t.c.write("apps/pipeline/config.js", next["config.js"]);
  assert.equal((await t.c.apps.deploy({ name: "pipeline" }, "acme")).error, undefined);
  const page = await get(t, "/l/1");
  assert.match(page, /name="f_linkedin" type="url"/);
  assert.match(page, /name="f_value" type="text" inputmode="decimal" value="500"/, "the value kept");
  assert.match(page, /<option selected>emailed<\/option>/, "a stage no longer in config.js still shows");
  assert.match(await get(t, "/"), /data-stage="proposal"/);
  await script(t, "rename", "UPDATE lead SET stage = 'contacted' WHERE stage = 'emailed'");
  await script(t, "proposal", "INSERT INTO event (kind, email, text) VALUES ('proposal', 'ada@acme.example', 'Sent the proposal')");
  assert.deepEqual(await t.rows("SELECT stage FROM lead"), [{ stage: "proposal" }]);
  await post(t, "/l/1", { title: "Acme", stage: "proposal", email: "ada@acme.example", f_value: "500", f_linkedin: "javascript:alert(1)" });
  assert.deepEqual(JSON.parse((await t.rows("SELECT data FROM lead"))[0].data), { value: 50000, linkedin: null, size: null });
});

await test("pipeline: Forget deletes their leads, notes and events; events don't bring them back; added by hand again on purpose", async () => {
  const t = await signedIn();
  await fileEvents(t, EVENTS[0]);
  await post(t, "/l/1/note", { text: "Nice call" });
  assert.equal((await post(t, "/l/1/forget", {}, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(t, "/l/1/forget", {})).status, 303);
  for (const table of ["lead", "activity", "person", "event"]) assert.deepEqual(await t.rows(`SELECT * FROM ${table}`), [], table);
  assert.deepEqual(await fileEvents(t, swap(EVENTS[0], "mail:em_123", "mail:em_999")), [{ key: "mail:em_999", filed: false, lead: null }]);
  assert.deepEqual(await t.rows("SELECT * FROM lead"), [], "an event for a forgotten address is skipped");
  await post(t, "/new", { title: "Acme", email: "ada@acme.example" });
  assert.deepEqual(await t.rows("SELECT email FROM lead"), [{ email: "ada@acme.example" }]);
  assert.deepEqual(await t.rows("SELECT * FROM forgotten"), []);
  // A lead without a contact is just deleted
  await post(t, "/new", { title: "Nameless" });
  await post(t, "/l/3/forget", {});
  assert.deepEqual(await t.rows("SELECT title FROM lead"), [{ title: "Acme" }]);
});

await test("pipeline: the CSV has every lead with its fields, quoted, with no formulas; signed out none", async () => {
  const t = await signedIn();
  await post(t, "/new", { title: '=HYPERLINK("x")', company: "A, B", email: "bo@example.com" });
  await post(t, "/l/1", { title: '=HYPERLINK("x")', stage: "prospect", company: "A, B", email: "bo@example.com", f_value: "10", f_size: "1-10" });
  const r = await t.req("/export.csv", { cookie: t.cookie });
  assert.match(r.headers.get("content-type")!, /^text\/csv/);
  const lines = (await r.text()).split("\r\n");
  assert.equal(lines[0], "id,title,company,email,person_name,stage,owner,source,ref,next_step,next_date,created_at,updated_at,value,size");
  assert.match(lines[1], /^1,"'=HYPERLINK\(""x""\)","A, B",bo@example\.com,,prospect,,,out-[0-9a-f]{8},,,.*,1000,1-10$/);
  assert.equal((await t.req("/export.csv")).status, 303);
});

await test("pipeline: weekday mornings each owner gets the follow-ups due today; the company's owner the ones without an owner; someone off the team none; none when off", async () => {
  const t = await signedIn();
  await t.req("/", { cookie: t.cookie }); // the app learns its address
  emails.length = 0;
  await t.cron("due");
  assert.equal(emails.length, 0, "nothing due: no email");
  const d = today();
  await post(t, "/new", { title: "Acme", owner: TOM });
  await post(t, "/l/1", { title: "Acme", stage: "emailed", owner: TOM, next_step: "Follow up", next_date: d });
  await post(t, "/new", { title: "Cove", owner: "" });
  await post(t, "/l/2", { title: "Cove", stage: "prospect", owner: "", next_step: "Call", next_date: d });
  await post(t, "/new", { title: "Later", owner: TOM });
  await post(t, "/l/3", { title: "Later", stage: "prospect", owner: TOM, next_step: "Later", next_date: "2099-01-01" });
  await post(t, "/new", { title: "Done", owner: TOM });
  await post(t, "/l/4", { title: "Done", stage: "won", owner: TOM, next_step: "x", next_date: d });
  emails.length = 0;
  assert.equal((await t.cron("due")).error, undefined);
  const by = Object.fromEntries(emails.map((e) => [e.to, e]));
  assert.deepEqual(Object.keys(by).sort(), [LISA, TOM]);
  assert.equal(by[TOM].subject, "Due today: 1");
  assert.equal(by[TOM].text, `${d}  Acme: Follow up  https://pipeline--preview-abcd1234--acme.openpolsia.app/l/1`);
  assert.match(by[LISA].text, /Cove: Call/);
  assert.equal(by[LISA].from, "Acme <hello@example.com>");
  // Tom leaves the team: no email for him; his lead goes to the company's owner
  t.team(TOM, null);
  emails.length = 0;
  await t.cron("due");
  assert.deepEqual(emails.map((e) => e.to), [LISA]);
  assert.match(emails[0].text, /Acme: Follow up/);
  assert.match(emails[0].text, /Cove: Call/);
  const off = await setup("pipeline", files({ digest: false }), { auth: true, team: TEAM });
  emails.length = 0;
  await off.cron("due");
  assert.equal(emails.length, 0);
});

done();
