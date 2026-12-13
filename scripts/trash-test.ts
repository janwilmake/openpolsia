// Checks for the trash (no Cloudflare needed): node scripts/check.mjs trash
// What an agent deletes goes to the trash for 7 days, without a card, and
// comes back with restoreFromTrash (trash.ts):
// - documents (deleteDocuments): by id and by folder, restored with their
//   ids, a downloaded one still marked as from outside; purged after 7 days
// - apps (deleteApp): offline at once, but code, data (its Durable
//   Objects), logs and runs kept; the name stays taken; an object's alarm
//   waits; restored as it was (same data, crons back); warnings for a live
//   custom domain and live payments; purged for good after 7 days
// - files (DELETE on the files API, as mcp-files.ts calls it): moved to the
//   company's trash key, restored to their path (or "name (2)"), purged
// - repos (deleteRepo): the row out, links revoked, the Artifacts repo
//   kept; restored; purged (Artifacts delete), retried when that fails
// - one company never sees, restores or purges another's
// - a purge never touches a live app of the same name; a restore is one
//   step with its trash row; a deploy that raced a delete deploys nothing;
//   no delete during a database move; delete limits per budget; a Git
//   restore's Undo
// - no delete card is left
// Runs against fakes: Node's SQLite for the Durable Objects and D1, an
// in-memory R2 and Artifacts, the fake Worker Loader and AppHosts
// (scripts/app-fakes.ts).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { CompanyTrash, DOCUMENT_TRASH, TRASH_SQL, TRASH_DAYS, trashDocuments, trashRow, listTrash, inTrash, newDeleteBudget, spendDeletes, addTrash, type Trashed } from "../src/platform/trash";
import { trashTools } from "../src/platform/trash-tools";
import { companyTools } from "../src/mcp/tools";
import { fileTrashHandler, trashFileKey, handleFilesApi, trashedFileName, FILES_API_PATH } from "../src/capabilities/files/files";
import { repoTools, repoTrashHandler, trashRepo, createRepo, reserveToday, LINKS_PER_DAY, type RepoCtx } from "../src/capabilities/git/repos";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { DOC_REV_SQL, NET_LOG_TABLE_SQL, documentSource } from "../src/platform/doc-store";
import { CARD_TABLE_SQL, createCard } from "../src/platform/cards";
import { SECRET_TABLE_SQL, saveSecret } from "../src/platform/secrets";
import { sqlShim, fakeCompany } from "./app-fakes";
import { mcpRunTool } from "../src/mcp/mcp-tools";
import { handleDeleteUnlockLink } from "../src/platform/delete-unlock";
import { forgetPaidAccounts, PAID_CEILING } from "../src/platform/paid-limits";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const LATER = Date.now() + (TRASH_DAYS + 1) * 86400_000;

/** A company DO's SQLite with the tables the trash touches. */
function doSql() {
  const sql = sqlShim(new DatabaseSync(":memory:")) as any;
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(DOC_REV_SQL);
  sql.exec(TRASH_SQL);
  sql.exec(CARD_TABLE_SQL);
  sql.exec(SECRET_TABLE_SQL);
  sql.exec(NET_LOG_TABLE_SQL);
  sql.exec(REPO_TABLE_SQL);
  sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
  return sql;
}
const doc = (sql: any, id: string, title: string, content = "text of " + title) =>
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, title, content, new Date(Date.now() - 1000).toISOString());
const titles = (sql: any) => (sql.exec("SELECT title FROM document ORDER BY title").toArray() as any[]).map((r) => r.title);

/** D1 on Node's SQLite. */
function d1(setup = "") {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  if (setup) raw.exec(setup);
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (raw.prepare(q).get(...args) as any) ?? null,
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: raw.prepare(q).all(...args) })
  });
  const batch = async (stmts: any[]) => Promise.all(stmts.map((s) => s.all()));
  return { raw, prepare: (q: string) => stmt(q), batch } as any;
}

/** An in-memory R2 bucket (the parts files.ts uses). */
class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string }) {
    return { key, size: o.bytes.byteLength, uploaded: new Date(), httpMetadata: { contentType: o.contentType } };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { ...this.meta(key, o), body: new Response(o.bytes).body! } : null;
  }
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
    const o = { bytes, contentType: opts?.httpMetadata?.contentType };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async list(opts: { prefix?: string; limit?: number; delimiter?: string } = {}) {
    const prefix = opts.prefix || "";
    const objects = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort().map((k) => this.meta(k, this.objects.get(k)!));
    return { objects, truncated: false, delimitedPrefixes: [] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
  text(key: string) {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.bytes) : null;
  }
}

/** Artifacts with tokens and deletes (the parts repos.ts uses here). */
function fakeArtifacts() {
  const tokens: any[] = [];
  const deleted: string[] = [];
  let n = 0;
  const fake = {
    tokens,
    deleted,
    deleteFails: false,
    artifacts: {
      get: async (name: string) => ({
        info: async () => ({ remote: `https://artifacts.example/git/${name}.git` }),
        createToken: async (scope: string) => {
          const t = { id: "tok" + ++n, repo: name, plaintext: "secret" + n, scope, state: "active", expiresAt: new Date(Date.now() + 86400_000).toISOString() };
          tokens.push(t);
          return t;
        },
        revokeToken: async (id: string) => {
          const t = tokens.find((x) => x.id === id && x.repo === name);
          return t && t.state === "active" ? ((t.state = "revoked"), true) : false;
        },
        listTokens: async () => ({ tokens: tokens.filter((t) => t.repo === name).map(({ plaintext, ...t }) => t), total: tokens.length }),
        [Symbol.dispose]() {}
      }),
      create: async () => {
        throw new Error("not in this test");
      },
      delete: async (name: string) => {
        if (fake.deleteFails) throw Object.assign(new Error("Artifacts is down"), { code: "INTERNAL_ERROR" });
        deleted.push(name);
        return true;
      }
    } as any
  };
  return fake;
}

// ---------- Documents ----------

await test("documents: deleteDocuments by id and by folder (one entry), restored with their ids; a download stays marked as from outside", async () => {
  const sql = doSql();
  doc(sql, "d1", "Mission");
  doc(sql, "d2", "apps/old/index.html");
  doc(sql, "d3", "apps/old/about.html");
  doc(sql, "d4", "apps/older/index.html");
  doc(sql, "d5", "Downloaded");
  sql.exec("INSERT INTO document_source (id, host, saved_at) VALUES ('d5', 'evil.example', '2026-12-01')");
  let changed: string[] = [];
  const trash = () => new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) });
  const tools = trashTools(trash, sql, (t) => changed.push(t)) as any;
  const out = await tools.deleteDocuments.execute({ ids: ["d1", "d5"], folder: "apps/old" });
  assert.deepEqual(titles(sql), ["apps/older/index.html"], "apps/older isn't in apps/old");
  assert.equal(out.trashed.length, 1);
  assert.equal(out.trashed[0].line, "Deleted 4 documents in apps/old/");
  assert.ok(changed.includes("document") && changed.includes("trash"));
  assert.equal(listTrash(sql).length, 1);
  assert.equal(documentSource(sql, "d5"), null, "its source went with it");
  const back = await tools.restoreFromTrash.execute({ id: out.trashed[0].id });
  assert.equal(back.restored, "4 documents");
  assert.deepEqual(titles(sql), ["Downloaded", "Mission", "apps/old/about.html", "apps/old/index.html", "apps/older/index.html"]);
  assert.equal(sql.exec("SELECT id FROM document WHERE title = 'Mission'").toArray()[0].id, "d1", "the same id");
  assert.equal(documentSource(sql, "d5"), "evil.example", "still marked as downloaded (read back wrapped)");
  assert.equal(listTrash(sql).length, 0);
  assert.match((await tools.restoreFromTrash.execute({ id: out.trashed[0].id })).error, /Nothing in the trash/, "restored once");
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM trash_document").toArray()[0].n, 0);
});

await test("documents: a restore next to a newer document of that title says so; errors for nothing to delete", async () => {
  const sql = doSql();
  doc(sql, "d1", "Mission", "old");
  const t = new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) });
  const out = trashDocuments(sql, { ids: ["d1"] }) as any;
  assert.equal(out.trashed[0].line, "Deleted document Mission");
  doc(sql, "d9", "Mission", "new");
  const back = (await t.restore(out.trashed[0].id)) as any;
  assert.match(back.note, /newer document/);
  assert.match((trashDocuments(sql, { ids: ["nope"] }) as any).error, /No document/);
  assert.match((trashDocuments(sql, {}) as any).error, /ids, or a folder/);
});

await test("documents: purged after 7 days, not before; then they can't come back", async () => {
  const sql = doSql();
  doc(sql, "d1", "Mission");
  const t = new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) });
  const out = trashDocuments(sql, { ids: ["d1"] }) as any;
  assert.equal(await t.purgeDue(Date.now()), 0, "not yet");
  assert.ok(t.nextPurgeAt()! > Date.now() + (TRASH_DAYS - 1) * 86400_000, "due in 7 days");
  assert.equal(await t.purgeDue(LATER), 1);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM trash_document").toArray()[0].n, 0);
  assert.equal(t.nextPurgeAt(), null);
  assert.match(((await t.restore(out.trashed[0].id)) as any).error, /deleted for good/);
});

// ---------- Apps ----------

const COUNTER_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
    if (request.method === "POST") sql.exec("INSERT INTO hits VALUES (1)");
    return new Response("hits " + sql.exec("SELECT COUNT(*) AS n FROM hits").toArray()[0].n);
  }
  async scheduled(event) {}
}
`;
const SETTINGS = JSON.stringify({ crons: [{ name: "daily", schedule: "0 9 * * *" }] });

async function appCompany(companyId = "c1", db?: any) {
  const c = fakeCompany({ companyId });
  c.sql.exec(DOC_REV_SQL);
  if (db) c.workerEnv.DB = db;
  const deleted: string[] = [];
  (c.apps as any).o.onAppDeleted = (n: string) => deleted.push(n);
  c.write("apps/shop/index.js", COUNTER_APP);
  c.write("apps/shop/openpolsia.json", SETTINGS);
  const d = await c.apps.deploy({ name: "shop", goLive: true }, "acme");
  assert.equal(d.error, undefined, String(d.error));
  const hit = async (method = "GET") => {
    const r = await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/", { method }));
    return { status: r.response.status, body: await r.response.text() };
  };
  const trash = () => new CompanyTrash(c.sql, { app: c.apps.trashHandler(() => "acme"), document: DOCUMENT_TRASH(c.sql) });
  return { c, hit, trash, deleted };
}

await test("apps: deleteApp needs no card: offline at once, its data, versions and logs kept, its name taken, crons off, an object's alarm waits", async () => {
  const { c, hit, trash, deleted } = await appCompany();
  try {
    await hit("POST");
    assert.equal((await hit("POST")).body, "hits 2");
    const host = c.hosts.storages.get("c1:shop:production:App:main");
    assert.ok(host, "its AppHost");
    const tools = appTools(c.apps, () => "acme") as any;
    const out = await tools.deleteApp.execute({ app: "shop" });
    assert.equal(out.error, undefined, String(out.error));
    assert.equal(out.trashed[0].line, "Deleted app shop");
    assert.match(out.note, /restoreFromTrash/);
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM card").toArray()[0].n, 0, "no card");
    assert.equal(c.apps.list("acme").some((a) => a.name === "shop"), false, "not listed");
    assert.equal((await hit()).status, 404, "visitors get nothing");
    assert.equal(c.apps.nextCronAt(), null, "its cron doesn't run");
    await tick(20);
    assert.equal(host.sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 1, "its object keeps its identity and data");
    assert.ok(c.sql.exec("SELECT COUNT(*) AS n FROM app_version WHERE app = 'shop'").toArray()[0].n > 0, "its versions are kept");
    assert.deepEqual(deleted, [], "nothing outside the DO is released yet (domain, payments, files)");
    // The object's alarm: waits (not dropped)
    const t = trashRow(c.sql, out.trashId)!;
    const inc = JSON.parse(t.data).row.created_at;
    assert.deepEqual(await c.apps.hostSpec("shop", "production", "App", "main", inc), { wait: "The app is in the trash." });
    // The name stays taken
    c.write("apps/shop/index.html", "<h1>new</h1>");
    const again = await c.apps.deploy({ name: "shop" }, "acme");
    assert.match(String(again.error), /is in the trash/);
    assert.match(String((await c.apps.deleteApp("shop", "acme")).error), /already in the trash/);
    void trash;
  } finally {
    c.cleanup();
  }
});

await test("apps: the website too: in the trash its address says Not live yet, its name is taken, and it comes back; purged, an address connected since is kept", async () => {
  const { c, trash } = await appCompany();
  try {
    c.write("apps/site/index.html", "<h1>home</h1>");
    assert.equal((await c.apps.deploy({ name: "site", goLive: true }, "acme")).error, undefined);
    const home = async () => (await c.apps.serveForCompany({ app: "site", env: "production", via: "subdomain" }, new Request("https://acme.openpolsia.app/"))).text();
    assert.match(await home(), /home/);
    const out = await c.apps.deleteApp("site", "acme");
    assert.equal(out.error, undefined, String(out.error));
    assert.match(await home(), /Not live yet/);
    assert.match(String((await c.apps.deploy({ name: "site" }, "acme")).error), /is in the trash/);
    const back = (await trash().restore(String(out.trashId))) as any;
    assert.equal(back.restored, "app site", JSON.stringify(back));
    assert.match(await home(), /home/);
    // Its secrets go with it; one saved for the next website stays
    const save = (name: string) => saveSecret(c.sql, "test-auth-secret", "c1", { name, value: "a-secret-value-1234" }, "app:site");
    assert.ok(!("error" in (await save("OLD_KEY"))));
    const again = await c.apps.deleteApp("site", "acme");
    c.sql.exec("UPDATE trash SET deleted_at = ? WHERE id = ?", new Date().toISOString(), String(again.trashId));
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(!("error" in (await save("NEW_KEY"))));
    let since: string | undefined;
    (c.apps as any).o.onAppDeleted = (_: string, at?: string) => (since = at);
    const row = trashRow(c.sql, String(again.trashId))!;
    assert.ok("purged" in (await trash().purge(row.id)));
    assert.equal(since, row.deleted_at);
    assert.deepEqual([...c.sql.exec("SELECT name FROM app_secret WHERE app = 'site'")].map((r: any) => r.name), ["NEW_KEY"]);
    assert.equal((await c.apps.deploy({ name: "site", goLive: true }, "acme")).error, undefined, "its name is free again");
    assert.match(await home(), /home/);
  } finally {
    c.cleanup();
  }
});

await test("apps: an app named like the key of a trashed app's data gets its own: both run", async () => {
  const { c, hit, trash } = await appCompany();
  try {
    await hit("POST");
    // As the earlier website move left one: "site", its data under "old"
    c.write("apps/site/index.js", COUNTER_APP);
    c.write("apps/site/openpolsia.json", SETTINGS);
    assert.equal((await c.apps.deploy({ name: "site", goLive: true }, "acme")).error, undefined);
    c.sql.exec("UPDATE app SET facet_key = 'old' WHERE name = 'site'");
    (c.apps as any).changed();
    const count = async (app: string, method = "GET") => (await c.apps.serve(app, "production", new Request(`https://${app}--acme.openpolsia.app/`, { method }))).response.text();
    assert.equal(await count("site", "POST"), "hits 1");
    const out = await c.apps.deleteApp("site", "acme");
    c.write("apps/old/index.js", COUNTER_APP);
    c.write("apps/old/openpolsia.json", SETTINGS);
    const d = await c.apps.deploy({ name: "old", goLive: true }, "acme");
    assert.equal(d.error, undefined, String(d.error));
    assert.equal(await count("old"), "hits 0");
    assert.ok(!("error" in ((await trash().restore(String(out.trashId))) as any)));
    assert.equal(await count("site"), "hits 1", "the old one's data as it was");
    assert.equal(await count("old", "POST"), "hits 1");
  } finally {
    c.cleanup();
  }
});

await test("apps: restoreFromTrash brings it back as it was: the same data, its cron, its address", async () => {
  const { c, hit, trash } = await appCompany();
  try {
    await hit("POST");
    const cronBefore = c.apps.nextCronAt();
    const out = await c.apps.deleteApp("shop", "acme");
    const back = (await trash().restore(String(out.trashId))) as any;
    assert.equal(back.restored, "app shop", JSON.stringify(back));
    assert.match(back.liveUrl, /shop--acme/);
    assert.equal((await hit("POST")).body, "hits 2", "the same database");
    assert.equal(c.apps.nextCronAt(), cronBefore, "its cron is back");
    assert.equal(listTrash(c.sql).length, 0);
    // A restore next to an app of the same name is refused
    const out2 = await c.apps.deleteApp("shop", "acme");
    c.sql.exec("INSERT INTO app (name, folder, kind, created_at) VALUES ('shop', 'apps/shop', 'static', ?)", new Date().toISOString());
    assert.match(String(((await trash().restore(String(out2.trashId))) as any).error), /exists again/);
  } finally {
    c.cleanup();
  }
});

await test("apps: deleteApp still deletes an app with a live custom domain or live payments, and says so", async () => {
  const db = d1(`CREATE TABLE custom_domain (hostname TEXT, company_id TEXT, app_name TEXT, env TEXT, status TEXT, ssl_status TEXT);
    INSERT INTO custom_domain VALUES ('shop.example.com', 'c1', 'shop', 'production', 'active', 'active'), ('www.other.com', 'c2', 'shop', 'production', 'active', 'active');
    CREATE TABLE stripe_account (company_id TEXT, mode TEXT, account_id TEXT, charges_enabled INTEGER);
    INSERT INTO stripe_account VALUES ('c1', 'live', 'acct_1', 1);`);
  const { c } = await appCompany("c1", db);
  try {
    // Its live version asks for payments
    const v = c.sql.exec("SELECT production_version FROM app WHERE name = 'shop'").toArray()[0].production_version;
    const files = c.sql.exec("SELECT source_version FROM app_version WHERE id = ?", v).toArray()[0].source_version || v;
    c.sql.exec("UPDATE app_file SET content = ? WHERE version_id = ? AND path = 'openpolsia.json'", JSON.stringify({ stripe: true }), files);
    const out = await c.apps.deleteApp("shop", "acme");
    assert.equal(out.deleted, "shop", "deleted anyway");
    const w = (out.warnings as string[]).join("\n");
    assert.match(w, /shop\.example\.com/, "its domain");
    assert.ok(!w.includes("www.other.com"), "never another company's domain");
    assert.match(w, /live payments/);
    assert.match(String(out.note), /warnings/);
  } finally {
    c.cleanup();
  }
});

await test("apps: purged after 7 days: its objects' data, versions, logs and runs go, and what is outside the DO is released", async () => {
  const { c, hit, trash, deleted } = await appCompany();
  try {
    await hit("POST");
    const out = await c.apps.deleteApp("shop", "acme");
    const t = trash();
    assert.equal(await t.purgeDue(Date.now()), 0, "not before its 7 days");
    assert.equal(await t.purgeDue(LATER), 1);
    await tick(20);
    assert.equal(c.hosts.storages.get("c1:shop:production:App:main").sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 0, "its object is wiped");
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_version WHERE app = 'shop'").toArray()[0].n, 0);
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = 'shop'").toArray()[0].n, 0);
    assert.deepEqual(deleted, ["shop"], "domains, payment keys and rules, files, analytics released (onAppDeleted)");
    assert.match(String(((await t.restore(String(out.trashId))) as any).error), /deleted for good/);
    // The name is free again: a new app starts empty
    c.write("apps/shop/index.js", COUNTER_APP);
    assert.equal((await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error, undefined);
    assert.equal((await hit("POST")).body, "hits 1");
  } finally {
    c.cleanup();
  }
});

await test("apps: a purge never touches a live app of the same name: the same app restored (a trash row left behind), or a new one", async () => {
  // The same incarnation is back (as if a restore had left its trash row)
  {
    const { c, hit, trash } = await appCompany();
    try {
      await hit("POST");
      assert.equal((await hit("POST")).body, "hits 2");
      const out = await c.apps.deleteApp("shop", "acme");
      const row = trashRow(c.sql, String(out.trashId))!;
      const back = await c.apps.restoreTrashedApp(JSON.parse(row.data), "acme");
      assert.equal((back as any).restored, "app shop");
      assert.ok(trashRow(c.sql, row.id), "the trash row left behind");
      assert.equal((await hit("POST")).body, "hits 3", "restored, same data");
      assert.equal(await trash().purgeDue(LATER), 1);
      await tick(30);
      assert.equal((await hit("POST")).body, "hits 4", "the live app keeps its data");
      assert.ok(c.sql.exec("SELECT COUNT(*) AS n FROM app_version WHERE app = 'shop'").toArray()[0].n > 0, "and its versions");
    } finally {
      c.cleanup();
    }
  }
  // Another incarnation took the name (a race), then the old row is purged
  {
    const { c, hit, trash } = await appCompany();
    try {
      await hit("POST");
      await hit("POST");
      const out = await c.apps.deleteApp("shop", "acme");
      const saved = c.sql.exec("SELECT * FROM trash WHERE id = ?", String(out.trashId)).toArray()[0] as any;
      c.sql.exec("DELETE FROM trash WHERE id = ?", saved.id);
      await tick(5);
      assert.equal((await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error, undefined);
      c.sql.exec(
        "INSERT INTO trash (id, kind, name, data, deleted_by, deleted_at, purge_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        saved.id, saved.kind, saved.name, saved.data, saved.deleted_by, saved.deleted_at, saved.purge_at
      );
      assert.equal((await hit("POST")).body, "hits 1", "the new app starts empty");
      assert.equal((await hit("POST")).body, "hits 2");
      assert.equal(await trash().purgeDue(LATER), 1);
      await tick(30);
      assert.equal((await hit("POST")).body, "hits 3", "the new app is untouched by the old one's purge");
      assert.ok(c.sql.exec("SELECT COUNT(*) AS n FROM app_version WHERE app = 'shop'").toArray()[0].n > 0, "and keeps its versions");
    } finally {
      c.cleanup();
    }
  }
});

await test("apps: a restore puts the app back and removes its trash row in one step; a refused restore keeps it 7 days longer, once, and says so", async () => {
  const { c, hit, trash } = await appCompany();
  try {
    await hit("POST");
    const out = await c.apps.deleteApp("shop", "acme");
    const back = (await c.apps.trashHandler(() => "acme").restore(trashRow(c.sql, String(out.trashId))!)) as any;
    assert.equal(back.restored, "app shop");
    assert.equal(trashRow(c.sql, String(out.trashId)), undefined, "the trash row went with the restore itself");
    assert.ok(!/custom domain/.test(back.note), "no domain claimed when it has none");
    // Refused (an app of that name exists): 7 more days, once
    const out2 = await c.apps.deleteApp("shop", "acme");
    const before = Date.parse(trashRow(c.sql, String(out2.trashId))!.purge_at);
    c.sql.exec("INSERT INTO app (name, folder, kind, created_at) VALUES ('shop', 'apps/shop', 'static', ?)", new Date().toISOString());
    const r1 = (await trash().restore(String(out2.trashId))) as any;
    assert.match(r1.error, /exists again.*7 days longer/);
    const after = Date.parse(trashRow(c.sql, String(out2.trashId))!.purge_at);
    assert.ok(after - before > 6 * 86400_000, "purge moved by 7 days");
    const r2 = (await trash().restore(String(out2.trashId))) as any;
    assert.match(r2.error, /deleted for good on/);
    assert.equal(Date.parse(trashRow(c.sql, String(out2.trashId))!.purge_at), after, "only once");
  } finally {
    c.cleanup();
  }
});

await test("apps: a deploy that sees the app deleted while it ran deploys nothing (its data isn't wiped by a new app under the name)", async () => {
  const { c, hit, trash } = await appCompany();
  try {
    await hit("POST");
    const tier = c.apps.tier.bind(c.apps);
    let once = true;
    let trashId = "";
    (c.apps as any).tier = async () => {
      if (once) {
        once = false;
        trashId = String((await c.apps.deleteApp("shop", "acme")).trashId);
      }
      return tier();
    };
    c.write("apps/shop/index.js", COUNTER_APP + "\n// v2");
    const d = await c.apps.deploy({ name: "shop", goLive: true }, "acme");
    assert.match(String(d.error), /deleted while this deploy ran/);
    assert.equal(c.apps.hasApp("shop"), false, "not made again");
    assert.equal(((await trash().restore(trashId)) as any).restored, "app shop");
    assert.equal((await hit("POST")).body, "hits 2", "its data is intact");
    // A new name: another run made it and deleted it while this deploy ran
    once = true;
    (c.apps as any).tier = async () => {
      if (once) {
        once = false;
        c.write("apps/blog/index.html", "<h1>blog</h1>");
        assert.equal((await c.apps.deploy({ name: "blog" }, "acme")).error, undefined);
        await c.apps.deleteApp("blog", "acme");
      }
      return tier();
    };
    const d2 = await c.apps.deploy({ name: "blog" }, "acme");
    assert.match(String(d2.error), /is in the trash/);
  } finally {
    c.cleanup();
  }
});

await test("apps: the old database copies of an app in the trash are kept", async () => {
  const { c } = await appCompany();
  try {
    const past = new Date(Date.now() - 86400_000).toISOString();
    c.sql.exec("INSERT INTO app_db_move (id, app, env, started_at, ok, retired_facet, retired_until) VALUES ('m1', 'shop', 'production', ?, 1, 'shop:production:old', ?)", past, past);
    const out = await c.apps.deleteApp("shop", "acme");
    assert.equal(c.apps.sweepRetiredFacets(), 0, "kept while in the trash");
    await trash(c).restore(String(out.trashId));
    assert.equal(c.apps.sweepRetiredFacets(), 1, "swept once the app is back");
  } finally {
    c.cleanup();
  }
  function trash(c: any) {
    return new CompanyTrash(c.sql, { app: c.apps.trashHandler(() => "acme") });
  }
});

await test("apps: a restore names its custom domain only when it is still connected", async () => {
  const db = d1(`CREATE TABLE custom_domain (hostname TEXT, company_id TEXT, app_name TEXT, env TEXT, status TEXT, ssl_status TEXT);
    INSERT INTO custom_domain VALUES ('shop.example.com', 'c1', 'shop', 'production', 'active', 'active');`);
  const { c, trash } = await appCompany("c1", db);
  try {
    const out = await c.apps.deleteApp("shop", "acme");
    const back = (await trash().restore(String(out.trashId))) as any;
    assert.deepEqual(back.domains, ["shop.example.com"]);
    assert.match(back.note, /custom domain \(shop\.example\.com\)/);
    db.raw.exec("DELETE FROM custom_domain");
    const out2 = await c.apps.deleteApp("shop", "acme");
    const back2 = (await trash().restore(String(out2.trashId))) as any;
    assert.equal(back2.domains, undefined);
    assert.ok(!/domain/.test(back2.note), "released: not claimed");
  } finally {
    c.cleanup();
  }
});

await test("one budget deletes at most 3 apps, 1 repo, 100 documents and 20 files; past that the tool refuses and says to ask the founder", async () => {
  const { c } = await appCompany();
  try {
    for (const n of ["a1", "a2", "a3", "a4"]) {
      c.write(`apps/${n}/index.html`, "<h1>x</h1>");
      assert.equal((await c.apps.deploy({ name: n }, "acme")).error, undefined);
    }
    const tools = companyTools({ sql: c.sql, db: {} as any, companyId: "c1", companySlug: "acme", companyName: "Acme", resendApiKey: "", apps: c.apps }) as any;
    assert.match(tools.deleteApp.description, /At most 3 a day \(UTC\) per connection/);
    for (const n of ["a1", "a2", "a3"]) assert.equal((await tools.deleteApp.execute({ app: n }, {})).error, undefined);
    const fourth = await tools.deleteApp.execute({ app: "a4" }, {});
    assert.match(fourth.error, /at most 3 apps a day \(UTC\).*after 00:00 UTC/);
    assert.ok(c.apps.hasApp("a4"), "not deleted");
    // A failed delete doesn't use the budget
    const fresh = companyTools({ sql: c.sql, db: {} as any, companyId: "c1", companySlug: "acme", companyName: "Acme", resendApiKey: "", apps: c.apps }) as any;
    for (let i = 0; i < 4; i++) assert.match((await fresh.deleteApp.execute({ app: "nope" }, {})).error, /No app/);
    assert.equal((await fresh.deleteApp.execute({ app: "a4" }, {})).error, undefined, "a new budget");
    assert.match(fresh.deleteRepo.description, /At most 1 a day \(UTC\) per connection/);
  } finally {
    c.cleanup();
  }
  // Documents: 100 per budget
  const sql = doSql();
  for (let i = 0; i < 101; i++) doc(sql, `x${i}`, `notes/${String(i).padStart(3, "0")}.md`);
  const budget = newDeleteBudget();
  const tools = trashTools(() => new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) }), sql, undefined, undefined, budget) as any;
  assert.match((await tools.deleteDocuments.execute({ folder: "notes" })).error, /101 documents.*at most 100/);
  assert.equal(titles(sql).length, 101, "nothing deleted");
  assert.equal((await tools.deleteDocuments.execute({ ids: ["x0", "x1"] })).deleted.length, 2);
  assert.match((await tools.deleteDocuments.execute({ folder: "notes" })).error, /98 left today/);
  // Files: 20 per budget, through the files API
  const r2 = new FakeR2();
  const fb = newDeleteBudget();
  const fc = filesCompany("c1", r2, d1(), () => spendDeletes(fb, "files"));
  for (let i = 0; i < 21; i++) r2.objects.set(`c1/files/f${i}.txt`, { bytes: new TextEncoder().encode("x") });
  let ok = 0;
  let last = "";
  for (let i = 0; i < 21; i++) {
    last = (await fc.api("DELETE", `/f${i}.txt`)).text;
    if (/"trashed"/.test(last)) ok++;
  }
  assert.equal(ok, 20, last);
  assert.match(last, /at most 20 files/);
  assert.ok(r2.objects.has("c1/files/f20.txt"), "the 21st stays");
});

await test("a Git restore's replaced and removed documents are one trash entry: its Undo puts them back and removes what the restore wrote", async () => {
  const sql = doSql();
  doc(sql, "old-index", "apps/shop/index.html", "old index");
  doc(sql, "extra", "apps/shop/extra.html", "added after the commit");
  doc(sql, "other", "Mission", "untouched");
  // What restoreRow does: the replaced and removed ones to the trash, then the commit's versions
  const writes = [{ id: "new-index", title: "apps/shop/index.html", content: "index from the commit" }, { id: "new-about", title: "apps/shop/about.html", content: "about from the commit" }];
  const t = trashDocuments(sql, { ids: ["old-index", "extra"] }, "ai", { name: "2 documents replaced by restoring shop to 1a2b3c4", replace: true, added: writes.map((w) => w.id) }) as any;
  for (const w of writes) doc(sql, w.id, w.title, w.content);
  assert.equal(t.trashed[0].line, "Replaced 2 documents by restoring shop to 1a2b3c4");
  assert.deepEqual(titles(sql), ["Mission", "apps/shop/about.html", "apps/shop/index.html"]);
  const back = (await new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) }).restore(t.trashed[0].id)) as any;
  assert.match(back.restored, /from before the restore/);
  assert.deepEqual(titles(sql), ["Mission", "apps/shop/extra.html", "apps/shop/index.html"]);
  assert.equal(sql.exec("SELECT content FROM document WHERE title = 'apps/shop/index.html'").toArray()[0].content, "old index");
});

await test("the document limit counts every document of a call (not only the titles it lists); a Git restore's documents count too", async () => {
  const sql = doSql();
  for (let i = 0; i < 160; i++) doc(sql, "d" + i, `f/a${String(i).padStart(3, "0")}`);
  const budget = newDeleteBudget();
  const tools = trashTools(() => new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) }), sql, undefined, undefined, budget) as any;
  const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => "d" + (from + i));
  const a = await tools.deleteDocuments.execute({ ids: ids(0, 100) });
  assert.equal(a.count, 100);
  assert.equal(a.deleted.length, 50, "the answer lists 50 titles");
  const b = await tools.deleteDocuments.execute({ ids: ids(100, 50) });
  assert.match(b.error, /at most 100 documents/, "a run can't delete more than 100");
  assert.equal(titles(sql).length, 60);
  // restoreFromRepo takes from the same budget (repos.ts, restoreRow)
  assert.match(String(spendDeletes(budget, "documents", 1)), /at most 100 documents/);
});

await test("undoing a Git restore keeps what was written or changed since in the trash, with its own Undo", async () => {
  const sql = doSql();
  doc(sql, "old-index", "apps/shop/index.html", "old index");
  const writes = [{ id: "new-index", title: "apps/shop/index.html", content: "index from the commit" }];
  const t = trashDocuments(sql, { ids: ["old-index"] }, "ai", { name: "1 document replaced by restoring shop to 1a2b3c4", replace: true, added: writes.map((w) => w.id) }) as any;
  for (const w of writes) doc(sql, w.id, w.title, w.content);
  sql.exec("UPDATE document SET content = 'a day of new work' WHERE id = 'new-index'");
  doc(sql, "later", "apps/shop/index.html", "even newer");
  const trash = new CompanyTrash(sql, { document: DOCUMENT_TRASH(sql) });
  const back = (await trash.restore(t.trashed[0].id)) as any;
  assert.deepEqual(titles(sql), ["apps/shop/index.html"]);
  assert.equal(sql.exec("SELECT content FROM document").toArray()[0].content, "old index");
  assert.equal(back.trashed.length, 1, "an inverse entry");
  assert.equal(back.trashed[0].line, "Replaced 2 documents by the undo of restoring shop to 1a2b3c4");
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM trash_document WHERE content IN ('a day of new work', 'even newer')").toArray()[0].n, 2, "the later work is kept");
  // Its Undo redoes the restore, later work included
  const redo = (await trash.restore(back.trashed[0].id)) as any;
  assert.ok(!("error" in redo), JSON.stringify(redo));
  assert.deepEqual((sql.exec("SELECT content FROM document ORDER BY content").toArray() as any[]).map((r) => r.content), ["a day of new work", "even newer"]);
  assert.equal(listTrash(sql).length, 1, "the old version is in the trash again");
});

await test("a deploy and a delete of the same app at the same time: exactly one of a live app or a trash entry", async () => {
  const { c, hit } = await appCompany();
  try {
    await hit("POST");
    c.write("apps/shop/index.js", COUNTER_APP + "\n// v2");
    const [dep, del] = await Promise.all([c.apps.deploy({ name: "shop", goLive: true }, "acme"), c.apps.deleteApp("shop", "acme")]);
    assert.ok(!!dep.error !== !!del.error || (del.deleted && dep.error), JSON.stringify({ dep: dep.error, del: del.error }));
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app WHERE name = 'shop'").toArray()[0].n + listTrash(c.sql).length, 1);
  } finally {
    c.cleanup();
  }
});

// ---------- Files ----------

/** A company's files API in its DO, as mcp-files.ts calls it */
function filesCompany(companyId: string, r2: FakeR2, db: any, trashAllowed?: () => string | null) {
  const sql = doSql();
  const env = { FILES: r2 as any, DB: db, BETTER_AUTH_SECRET: "test" } as any;
  const trashed: Trashed[] = [];
  const api = async (method: string, path: string, body?: string) => {
    const res = await handleFilesApi(
      env,
      {
        companyId,
        tier: "paid",
        hasApp: (n) => n === "shop",
        trashAllowed,
        trash: (f) => {
          const item = addTrash(sql, { id: f.id, kind: "file", name: trashedFileName(f), data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType } });
          trashed.push(item);
          return item;
        }
      },
      new Request("https://openpolsia.com" + FILES_API_PATH + path, { method, body, headers: body === undefined ? {} : { "content-length": String(new TextEncoder().encode(body).byteLength) } })
    );
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
  };
  const trash = () => new CompanyTrash(sql, { file: fileTrashHandler(env, companyId, (n) => n === "shop") });
  return { sql, env, api, trashed, trash };
}

await test("files: DELETE on the files API moves a company file and an app file to the trash; restore puts them back; purge deletes them", async () => {
  const r2 = new FakeR2();
  const db = d1();
  const a = filesCompany("c1", r2, db);
  await a.api("PUT", "/reports/q3.pdf", "quarterly");
  await a.api("PUT", "/apps/shop/production/img/a.png", "quarterly");
  assert.equal(r2.text("c1/files/reports/q3.pdf"), "quarterly");
  const used = () => Number(db.raw.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM file_object WHERE company_id = 'c1'").get().n);
  assert.equal(used(), 18);
  let r = await a.api("DELETE", "/reports/q3.pdf");
  const j = r.json;
  assert.equal(j.deleted, "reports/q3.pdf");
  const id = j.trashed[0].id;
  assert.equal(j.trashed[0].line, "Deleted file reports/q3.pdf");
  assert.deepEqual(a.trashed.map((t) => t.id), [id], "the caller hears of it");
  assert.equal(r2.objects.has("c1/files/reports/q3.pdf"), false);
  assert.equal(r2.text(trashFileKey("c1", id)), "quarterly", "kept under the company's trash key");
  assert.equal(used(), 18, "still counted in the quota while it is in the trash");
  r = await a.api("DELETE", "/apps/shop/production/img/a.png");
  const appId = r.json.trashed[0].id;
  // Another file took the path meanwhile: it comes back next to it
  await a.api("PUT", "/reports/q3.pdf", "new");
  const back = (await a.trash().restore(id)) as any;
  assert.equal(back.restored, "file reports/q3 (2).pdf", JSON.stringify(back));
  assert.equal(r2.text("c1/files/reports/q3 (2).pdf"), "quarterly");
  assert.equal(r2.text("c1/files/reports/q3.pdf"), "new");
  assert.equal(r2.objects.has(trashFileKey("c1", id)), false);
  assert.equal((await a.trash().restore(appId) as any).restored, "file apps/shop/production/img/a.png");
  assert.equal(r2.text("c1/apps/shop/production/img/a.png"), "quarterly");
  // Purge: deleted for good, and no longer counted
  r = await a.api("DELETE", "/reports/q3.pdf");
  const id2 = r.json.trashed[0].id;
  assert.equal(await a.trash().purgeDue(LATER), 1);
  assert.equal(r2.objects.has(trashFileKey("c1", id2)), false);
  assert.equal(used(), 18, "q3 (2).pdf and the app file are left");
  assert.match(String(((await a.trash().restore(id2)) as any).error), /deleted for good/);
});

await test("files: a name at its limit comes back, but not with a number that makes it too long to open", async () => {
  const r2 = new FakeR2();
  const a = filesCompany("c1", r2, d1());
  const name = "b".repeat(251) + ".pdf";
  await a.api("PUT", "/" + name, "old");
  let id = (await a.api("DELETE", "/" + name)).json.trashed[0].id;
  assert.equal(((await a.trash().restore(id)) as any).path, name);
  id = (await a.api("DELETE", "/" + name)).json.trashed[0].id;
  await a.api("PUT", "/" + name, "new");
  assert.match(String(((await a.trash().restore(id)) as any).error), /too long to add a number/);
  assert.equal(trashRow(a.sql, id)?.id, id, "it stays in the trash");
  assert.equal(r2.text("c1/files/" + name), "new");
  assert.equal(r2.text(trashFileKey("c1", id)), "old");
});

await test("files: an app's file can't come back once its app is gone for good", async () => {
  const r2 = new FakeR2();
  const a = filesCompany("c1", r2, d1());
  await a.api("PUT", "/apps/shop/preview/x.txt", "x");
  const id = (await a.api("DELETE", "/apps/shop/preview/x.txt")).json.trashed[0].id;
  const gone = new CompanyTrash(a.sql, { file: fileTrashHandler(a.env, "c1", () => false) });
  assert.match(String(((await gone.restore(id)) as any).error), /doesn't exist anymore/);
  assert.equal(trashRow(a.sql, id)?.id, id, "it stays in the trash");
  const waits = new CompanyTrash(a.sql, { file: fileTrashHandler(a.env, "c1", () => "trashed") });
  assert.match(String(((await waits.restore(id)) as any).error), /shop is in the trash: restore the app first/);
  assert.ok(!r2.objects.has("c1/apps/shop/preview/x.txt"), "stored now, it would outlive the app");
  assert.ok(!((await a.trash().restore(id)) as any).error, "with the app back it comes back");
});

// ---------- Repos ----------

function repoCompany(companyId: string, fa = fakeArtifacts()) {
  const sql = doSql();
  const ctx: RepoCtx = { sql, artifacts: fa.artifacts, companyId, companySlug: "acme", paidSubscriber: true };
  sql.exec(
    "INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, public) VALUES (?, ?, 'apps/shop', 'https://artifacts.example/x.git', ?, ?, 1)",
    "shop",
    `${companyId}--shop`,
    new Date().toISOString(),
    "a".repeat(40)
  );
  const trash = () => new CompanyTrash(sql, { repo: repoTrashHandler(ctx) });
  return { sql, ctx, fa, trash };
}

await test("repos: deleteRepo needs no card: the repo goes to the trash with its history, its links stop, its documents stay; restore and purge", async () => {
  const r = repoCompany("c1");
  doc(r.sql, "d1", "apps/shop/index.html");
  const repo = await r.fa.artifacts.get("c1--shop");
  await repo.createToken("read", 3600);
  createCard(r.sql, "acme", { kind: "decision", title: "unrelated" });
  r.sql.exec("INSERT INTO card (id, kind, title, payload, status, created_at) VALUES ('k1', 'clone_link', 't', ?, 'pending', '2026-12-01')", JSON.stringify({ repo: "shop" }));
  const out = (await (repoTools(r.ctx) as any).deleteRepo.execute({ repo: "shop" })) as any;
  assert.equal(out.deleted, "shop", JSON.stringify(out));
  assert.equal(out.trashed[0].line, "Deleted repo shop");
  assert.equal(r.sql.exec("SELECT COUNT(*) AS n FROM repo").toArray()[0].n, 0);
  assert.deepEqual(titles(r.sql), ["apps/shop/index.html"], "the documents stay");
  assert.ok(r.fa.tokens.every((t) => t.state === "revoked"), "clone links stop");
  assert.deepEqual(r.fa.deleted, [], "the Artifacts repo (its history) is kept");
  assert.equal(r.sql.exec("SELECT status FROM card WHERE id = 'k1'").toArray()[0].status, "rejected", "its clone-link card closes");
  assert.equal(r.sql.exec("SELECT COUNT(*) AS n FROM card WHERE status = 'pending'").toArray()[0].n, 1, "others stay");
  // The name stays taken: a new repo would take over its history
  assert.match(String((await createRepo(r.ctx, { name: "shop" }) as any).error), /is in the trash/);
  const back = (await r.trash().restore(out.trashId)) as any;
  assert.equal(back.restored, "repo shop");
  const row = r.sql.exec("SELECT * FROM repo").toArray()[0];
  assert.equal(row.last_commit, "a".repeat(40), "as it was");
  assert.equal(row.public, 1);
  // Purge: Artifacts deletes it; when Artifacts is down, it is tried again later
  const out2 = (await trashRepo(r.ctx, { repo: "shop" })) as any;
  r.fa.deleteFails = true;
  assert.equal(await r.trash().purgeDue(LATER), 0);
  assert.ok(trashRow(r.sql, out2.trashId), "kept for the next try");
  assert.ok(Date.parse(trashRow(r.sql, out2.trashId)!.purge_at) > Date.now(), "an hour later");
  r.fa.deleteFails = false;
  assert.equal(await r.trash().purgeDue(LATER + 2 * 3600_000), 1);
  assert.deepEqual(r.fa.deleted, ["c1--shop"]);
});

// ---------- One company never reaches another's ----------

await test("isolation: a company can't restore or purge another company's deleted app, file, repo or documents", async () => {
  // Documents and apps: each company's trash is in its own DO
  const a = await appCompany("c1");
  const b = await appCompany("c2");
  try {
    doc(a.c.sql, "mission-1", "Mission");
    const docId = (trashDocuments(a.c.sql, { ids: ["mission-1"] }) as any).trashed[0].id;
    const appId = String((await a.c.apps.deleteApp("shop", "acme")).trashId);
    for (const id of [docId, appId]) {
      assert.match(String(((await b.trash().restore(id)) as any).error), /Nothing in the trash/);
      assert.match(String(((await b.trash().purge(id)) as any).error), /Nothing in the trash/);
    }
    assert.equal(listTrash(b.c.sql).length, 0);
    assert.equal(listTrash(a.c.sql).length, 2, "c1's entries untouched");
    assert.equal((await b.hit()).body, "hits 0", "c2's own app of the same name is untouched");
  } finally {
    a.c.cleanup();
    b.c.cleanup();
  }
  // Files: even a trash row copied into another company's DO can't move
  // or delete the first company's object
  const r2 = new FakeR2();
  const db = d1();
  const f1 = filesCompany("c1", r2, db);
  const f2 = filesCompany("c2", r2, db);
  await f1.api("PUT", "/private.txt", "secret");
  const fid = (await f1.api("DELETE", "/private.txt")).json.trashed[0].id;
  const row = trashRow(f1.sql, fid)!;
  f2.sql.exec("INSERT INTO trash (id, kind, name, data, deleted_by, deleted_at, purge_at) VALUES (?, ?, ?, ?, 'ai', ?, ?)", row.id, row.kind, row.name, row.data, row.deleted_at, new Date(0).toISOString());
  assert.match(String(((await f2.trash().restore(fid)) as any).error), /isn't a file of this company/);
  await f2.trash().purgeDue(LATER);
  assert.equal(r2.text(trashFileKey("c1", fid)), "secret", "c1's file is still in c1's trash");
  assert.equal(r2.objects.has("c2/files/private.txt"), false);
  assert.match((await f2.api("DELETE", "/private.txt")).text, /No file/, "c2 can't delete c1's file");
  // Repos: a copied row never restores or deletes another company's repository
  const r1 = repoCompany("c1");
  const out = (await trashRepo(r1.ctx, { repo: "shop" })) as any;
  const r2c = repoCompany("c2", r1.fa);
  r2c.sql.exec("DELETE FROM repo");
  const rrow = trashRow(r1.sql, out.trashId)!;
  r2c.sql.exec("INSERT INTO trash (id, kind, name, data, deleted_by, deleted_at, purge_at) VALUES (?, ?, ?, ?, 'ai', ?, ?)", rrow.id, rrow.kind, rrow.name, rrow.data, rrow.deleted_at, new Date(0).toISOString());
  assert.match(String(((await r2c.trash().restore(out.trashId)) as any).error), /isn't a repo of this company/);
  await r2c.trash().purgeDue(LATER);
  assert.deepEqual(r1.fa.deleted, [], "c1's repository isn't deleted");
});

// ---------- No delete cards ----------

await test("no card approves a deletion: deleteApp and deleteRepo make none, and no app card can be made by hand", async () => {
  const sql = doSql();
  assert.match(String((createCard(sql, "acme", { kind: "decision", title: "Delete shop?", payload: { app: "shop", _action: "delete_app" } }) as any).error), /reserved/);
  const { c } = await appCompany();
  try {
    assert.ok(!("delete_app" in c.apps.cardActions()) && !("promote_app" in c.apps.cardActions()));
    // The app cards that exist (a newsletter send is approved by its card too); none deletes or promotes
    assert.deepEqual(Object.keys(c.apps.cardActions()).sort(), ["allow_script_without_undo", "newsletter_send", "newsletter_send:rejected", "restore_app_db"]);
  } finally {
    c.cleanup();
  }
});

await test("the delete limit's unlock link: blocked after 3, the owner's confirm unlocks this connection for 30 minutes, then blocked again; never for a member or another company's owner", async () => {
  const db = d1(
    `CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
     CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT);
     ${readFileSync("migrations/0013_daily_caps.sql", "utf8")}
     ${readFileSync("migrations/0038_mcp.sql", "utf8")}
     ${readFileSync("migrations/0050_mcp_grant_ref.sql", "utf8")}
     ${readFileSync("migrations/0072_members.sql", "utf8")}
     ${readFileSync("migrations/0102_delete_unlock.sql", "utf8")}
     INSERT INTO "user" (id, email, name) VALUES ('u1', 'owner@example.com', 'O'), ('u2', 'other@example.com', 'X'), ('u3', 'member@example.com', 'M'), ('u4', 'admin@example.com', 'A');
     INSERT INTO "company" (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', '2026-01-01'), ('c2', 'u2', 'Other', 'other', '2026-01-01');
     INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u3', 'member', '2026-01-01'), ('c1', 'u4', 'admin', '2026-01-01');
     INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', '2026-01-01');`
  );
  const { c } = await appCompany("c1");
  try {
    for (const n of ["a1", "a2", "a3", "a4", "a5"]) {
      c.write(`apps/${n}/index.html`, "<h1>x</h1>");
      assert.equal((await c.apps.deploy({ name: n }, "acme")).error, undefined);
    }
    const ctx: any = { sql: c.sql, db, companyId: "c1", companySlug: "acme", companyName: "Acme", resendApiKey: "", apps: c.apps, deleteBudgetId: "mcp:g1:today", mcp: { grantId: "g1", userId: "u1", origin: "https://openpolsia.com" } };
    const del = async (name: string) => JSON.parse((await mcpRunTool(ctx, "deleteApp", { app: name }) as any).content[0].text);
    for (const n of ["a1", "a2", "a3"]) assert.equal((await del(n)).error, undefined);
    const blocked = await del("a4");
    assert.match(blocked.error, /at most 3 apps a day/);
    assert.ok(c.apps.hasApp("a4"), "not deleted");
    const url = new URL(blocked.unlock.link);
    assert.match(url.pathname, /^\/mcp\/unlock-deletes\/opdu_/);
    assert.match(blocked.unlock.note, /can't open it yourself/);
    const as = (user: string | null, method = "GET", body?: string) => {
      const auth: any = { api: { getSession: async () => (user ? { user: { id: user, email: `${user}@example.com` } } : null) } };
      return handleDeleteUnlockLink(new Request(url, { method, body, headers: body ? { "content-type": "application/x-www-form-urlencoded" } : {} }), { DB: db } as any, url, auth);
    };
    // A member, another company's owner: no link for them; signed out: not on POST
    assert.equal((await as("u3")).status, 404, "a member");
    assert.equal((await as("u2")).status, 404, "another company's owner");
    assert.equal((await as("u2", "POST", "decision=confirm")).status, 404);
    assert.equal((await as(null, "POST", "decision=confirm")).status, 401);
    assert.match((await del("a4")).error, /at most 3 apps/, "still blocked: nobody confirmed");
    // The owner: one line, then Confirm
    const page = await as("u1");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /delete apps, repos, documents and files in Acme beyond its daily limit/);
    assert.match(html, /Connection: Claude\./);
    assert.equal((await as("u1", "POST", "decision=confirm")).status, 200);
    assert.equal((await as("u1", "POST", "decision=confirm")).status, 410, "one use");
    assert.equal((await del("a4")).error, undefined, "unlocked: deleted");
    assert.ok(!c.apps.hasApp("a4") && inTrash(c.sql, "app", "a4"), "to the trash");
    // Another connection isn't unlocked
    assert.match(JSON.parse((await mcpRunTool({ ...ctx, deleteBudgetId: "mcp:g9:today", mcp: { ...ctx.mcp, grantId: "g9" } }, "deleteApp", { app: "nope" }) as any).content[0].text).error, /No app/);
    // 30 minutes later: the day's count again, and a new link (an admin may confirm it)
    db.raw.prepare(`UPDATE delete_unlock SET unlocked_until = ? WHERE grant_id = 'g1'`).run(Date.now() - 1);
    const again = await del("a5");
    assert.match(again.error, /at most 3 apps a day/);
    assert.ok(c.apps.hasApp("a5"));
    const url2 = new URL(again.unlock.link);
    const admin: any = { api: { getSession: async () => ({ user: { id: "u4", email: "admin@example.com" } }) } };
    assert.equal((await handleDeleteUnlockLink(new Request(url2), { DB: db } as any, url2, admin)).status, 200, "an admin may");
    // A link past its hour
    db.raw.prepare(`UPDATE delete_unlock SET expires_at = ? WHERE used_at IS NULL`).run(Date.now() - 1);
    assert.equal((await handleDeleteUnlockLink(new Request(url2), { DB: db } as any, url2, admin)).status, 410, "expired");
  } finally {
    c.cleanup();
  }
});

await test("repo commits and clone links: a paid company gets ten times the free limit, not unlimited (the platform-wide cap is shared); the pay line only for free ones", async () => {
  const db = d1(
    `CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT);
     ${readFileSync("migrations/0013_daily_caps.sql", "utf8")}
     CREATE TABLE wallet_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, amount_micros INTEGER NOT NULL, ref TEXT NOT NULL UNIQUE, stripe_id TEXT, created_at TEXT NOT NULL);
     INSERT INTO "company" (id, user_id, name) VALUES ('c1', 'u1', 'Acme');`
  );
  const { sql, ctx } = repoCompany("c1");
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  const rctx = { ...ctx, db };
  const used = (n: number) => sql.exec("INSERT OR REPLACE INTO mail_quota (day, kind, n) VALUES (?, 'repo_link', ?)", new Date().toISOString().slice(0, 10), n);
  forgetPaidAccounts();
  used(LINKS_PER_DAY);
  const free = await reserveToday(rctx, "repo_link");
  assert.match(String((free as any)?.error), new RegExp(`limit of ${LINKS_PER_DAY} clone links.*Paying \\(a wallet top-up or the plan\\) raises this limit 10×`));
  db.raw.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 10000000, 'pi:p1', 'p1', '2026-12-08')`).run();
  forgetPaidAccounts();
  assert.equal(await reserveToday(rctx, "repo_link"), null, "paid: past the free limit");
  used(LINKS_PER_DAY * PAID_CEILING);
  const ceiling = await reserveToday(rctx, "repo_link");
  assert.match(String((ceiling as any)?.error), new RegExp(`limit of ${LINKS_PER_DAY * PAID_CEILING} clone links`));
  assert.doesNotMatch(String((ceiling as any)?.error), /Paying/);
  // The platform-wide cap still applies to a paid company
  used(0);
  db.raw.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'repo_link', 1000)`).run(new Date().toISOString().slice(0, 10));
  assert.match(String(((await reserveToday(rctx, "repo_link")) as any)?.error), /OpenPolsia reached today's limit/);
  forgetPaidAccounts();
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
