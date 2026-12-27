// Security review D1 (15 Dec 2026): a subdomain taken over while a
// victim's "*" is ticked but not live yet, or waits for its TXT proof.
// Company V ticks "*" on victim.com and adds *.victim.com CNAME our
// fallback at its DNS; before this fix, company A could connect
// foo.victim.com in between with no proof, and V's own record made it
// reach us (domains.ts needsOwnershipProof, wildcardOwner counting only
// live claims; "*.<zone>" written to domain_history only once live). Now:
// - another company's claim on the domain in any state (not past its 14
//   days) asks every other company for the TXT proof of each name in it:
//   connectDomain, the bare or www twin, an app's users' own (also in
//   app-user-domains-test);
// - "*.<zone>" goes into domain_history when "*" is ticked, never taking
//   the history from another company;
// - a zone proven with TXT or Connect with Cloudflare releases the other
//   companies' names in it that weren't proven with their own TXT record
//   (not only those their AI made with "*"), and its own names that waited
//   for the TXT proof are covered.
// Nothing live: DNS-over-HTTPS and Cloudflare's API are faked; Node's
// SQLite stands in for D1, with every migration applied.
// Run: npm run check:wildcard-claims (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connectDomain, needsOwnershipProof, wildcardOwner } from "../src/capabilities/domains/domains";
import { addWildcard, checkWildcard, getWildcard, removeWildcard } from "../src/capabilities/domains/domain-wildcard";
import { catchallBlocks } from "../src/capabilities/domains/domain-catchall";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();

function fakeD1(db: DatabaseSync) {
  const norm = (a: any[]) => a.map((x) => (x === undefined ? null : x));
  const exec = (sql: string, args: any[]) => ({ meta: { changes: Number(db.prepare(sql).run(...norm(args)).changes) } });
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...norm(args)) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...norm(args)) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

// ---------- DNS and Cloudflare, faked ----------

const ZONES = ["victim.com", "other.com"];
/** *.<zone> CNAME our fallback at the founder's DNS */
const starRecords = new Set<string>();
/** TXT name -> value */
const txt = new Map<string, string>();
const cfCalls: string[] = [];
let cfSeq = 0;

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") {
    const name = (u.searchParams.get("name") || "").toLowerCase().replace(/\.$/, "");
    const type = u.searchParams.get("type");
    const answers: { name: string; type: number; data: string }[] = [];
    if (type === "NS" && ZONES.includes(name)) answers.push({ name, type: 2, data: "ns1.example-dns.net." });
    if (type === "TXT" && txt.has(name)) answers.push({ name, type: 16, data: `"${txt.get(name)}"` });
    const zone = ZONES.find((z) => name.endsWith("." + z));
    if ((type === "A" || type === "AAAA") && zone && starRecords.has(zone) && !name.startsWith("_")) answers.push({ name, type: 5, data: "fallback.openpolsia.com." });
    return Response.json({ Status: 0, Answer: answers });
  }
  if (u.hostname === "api.cloudflare.com") {
    cfCalls.push(`${req.method} ${u.pathname.replace(/^\/client\/v4/, "")}`);
    if (req.method === "POST") {
      const body = (await req.json()) as { hostname: string };
      return Response.json({ success: true, result: { id: `cf-${++cfSeq}`, hostname: body.hostname, status: "pending", ssl: { status: "pending_validation", method: "http" } } });
    }
    if (req.method === "DELETE") return Response.json({ success: true, result: { id: u.pathname.split("/").pop() } });
    return Response.json({ success: true, result: { id: u.pathname.split("/").pop(), status: "pending", ssl: { status: "pending_validation" } } });
  }
  if (u.hostname === "api.resend.com") return Response.json({ id: "email" });
  throw new Error("unexpected fetch in a test: " + req.url);
}) as typeof fetch;

function world() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('uV', 'Vic', 'vic@victim.example', 1, '${now}', '${now}'), ('uA', 'Att', 'att@attacker.example', 1, '${now}', '${now}'), ('uC', 'Cy', 'cy@third.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('cV', 'uV', 'Victim', 'victim', 'manual', '${now}', 1), ('cA', 'uA', 'Attacker', 'attacker', 'manual', '${now}', 1), ('cC', 'uC', 'Third', 'third', 'manual', '${now}', 1);
  `);
  starRecords.clear();
  txt.clear();
  cfCalls.length = 0;
  const DB = fakeD1(db);
  const env = { DB, CF_SAAS_TOKEN: "cf-token", CF_ZONE_ID: "z_saas" } as any;
  const q = (sql: string, ...args: any[]) => (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
  const site = { app: "site", env: "production" as const };
  const connect = (company: string, hostname: string) => connectDomain(env, company, hostname, site);
  const row = (hostname: string) => q(`SELECT * FROM custom_domain WHERE hostname = ?`, hostname)[0];
  const posts = () => cfCalls.filter((c) => c.startsWith("POST")).length;
  return { db, DB, env, q, connect, row, posts };
}

await test("V ticked \"*\" (proven as new, not live yet): A's foo.victim.com needs the TXT proof, nothing at Cloudflare; V's record reaching us changes nothing for A", async () => {
  const w = world();
  const t = await addWildcard(w.env, "cV", "victim.com");
  assert.ok(t.ok, JSON.stringify(t));
  const claim = (await getWildcard(w.DB, "victim.com", "cV"))!;
  assert.equal(claim.proof, "new");
  assert.equal(claim.dns_ok_at, null, "not live: no record yet");
  assert.equal(await wildcardOwner(w.DB, "foo.victim.com"), null, "only a live claim holds the zone");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cV" }], "*.victim.com in the history at the tick");
  assert.equal(await catchallBlocks(w.DB, "foo.victim.com", "cA"), false);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
  assert.equal(await needsOwnershipProof(w.env, "victim.com", "cA"), true, "the domain itself too");
  const before = w.posts();
  const r = await w.connect("cA", "foo.victim.com");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(w.row("foo.victim.com").verified_at, null, "waits for _openpolsia.foo.victim.com");
  assert.equal(w.posts(), before, "nothing created at Cloudflare");
  // V adds its record: still nothing for A
  starRecords.add("victim.com");
  await w.connect("cA", "foo.victim.com");
  assert.equal(w.row("foo.victim.com").verified_at, null);
  assert.equal(w.posts(), before);
  // V's own names need nothing
  assert.equal(await needsOwnershipProof(w.env, "shop.victim.com", "cV"), false);
});

await test("V's \"*\" waiting for its TXT proof (from before this fix: no history row): A still needs the TXT proof; a third company too", async () => {
  const w = world();
  const now = new Date().toISOString();
  w.db.exec(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('victim.com', 'cV', 't1', NULL, NULL, '${now}', '${now}')`);
  starRecords.add("victim.com");
  assert.deepEqual(w.q(`SELECT 1 FROM domain_history`), []);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
  assert.equal(await needsOwnershipProof(w.env, "a.b.victim.com", "cC"), true, "deeper names too");
  const r = await w.connect("cA", "foo.victim.com");
  assert.ok(r.ok && w.row("foo.victim.com").verified_at === null);
  // Proven as new but not seen: the same
  w.db.exec(`UPDATE domain_wildcard SET verified_at = '${now}', proof = 'new'`);
  assert.equal(await needsOwnershipProof(w.env, "bar.victim.com", "cA"), true);
  // Other domains: not touched
  assert.equal(await needsOwnershipProof(w.env, "foo.other.com", "cA"), false);
});

await test("an unproven claim past its 14 days counts for nothing (it is about to be dropped); a proven one counts at any age", async () => {
  const w = world();
  const old = new Date(Date.now() - 15 * 86_400_000).toISOString();
  w.db.exec(`INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ('victim.com', 'cV', 't1', '${old}', '${old}')`);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), false);
  w.db.exec(`UPDATE domain_wildcard SET verified_at = '${old}', proof = 'txt'`);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
});

await test("a tick never takes the history from another company: V's \"*\" is live, A ticks (V's stays: V's record is the one at the DNS), V removes \"*\" (its record stays): A still proves every name", async () => {
  const w = world();
  starRecords.add("victim.com");
  await addWildcard(w.env, "cV", "victim.com");
  assert.ok((await getWildcard(w.DB, "victim.com", "cV"))!.dns_ok_at, "V's * is live");
  const t = await addWildcard(w.env, "cA", "victim.com");
  assert.ok(t.ok && !t.row.verified_at, "A's claim waits for the TXT proof");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cV" }], "still V's");
  await removeWildcard(w.DB, "cV", "victim.com");
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
  // A's own claim goes too: the history (V's) still asks A for the proof
  await removeWildcard(w.DB, "cA", "victim.com");
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
  const r = await w.connect("cA", "foo.victim.com");
  assert.ok(r.ok && w.row("foo.victim.com").verified_at === null);
});

await test("the abandoned claim (security re-review): A ticks first (the history A's) and removes it; V's tick makes the history contested (NULL), V's claim never proven and dropped after 14 days: A still proves foo.victim.com", async () => {
  const w = world();
  await addWildcard(w.env, "cA", "victim.com");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cA" }]);
  await removeWildcard(w.DB, "cA", "victim.com");
  const t = await addWildcard(w.env, "cV", "victim.com");
  assert.ok(t.ok && !t.row.verified_at, "V needs the TXT proof (A had the zone)");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: null }], "contested");
  starRecords.add("victim.com");
  // V never proves it: its claim is dropped once it is 14 days old
  w.db.exec(`DELETE FROM domain_wildcard`);
  for (const c of ["cA", "cV", "cC"]) assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", c), true, c);
  const before = w.posts();
  const r = await w.connect("cA", "foo.victim.com");
  assert.ok(r.ok && w.row("foo.victim.com").verified_at === null, "A waits for _openpolsia.foo.victim.com");
  assert.equal(w.posts(), before, "nothing at Cloudflare");
  // A ticking again doesn't take it back either
  await addWildcard(w.env, "cA", "victim.com");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: null }]);
});

await test("a contested history goes to the company that proves the zone with TXT", async () => {
  const w = world();
  await addWildcard(w.env, "cA", "victim.com");
  const t = await addWildcard(w.env, "cV", "victim.com");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: null }], "A's claim isn't live: contested");
  txt.set("_openpolsia.victim.com", "openpolsia-verify=" + (t as any).row.token);
  await checkWildcard(w.env, (t as any).row, true);
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cV" }]);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cV"), false);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
});

await test("ticked while another company connects a name in the zone: the claim goes again (409); at most 10 new claims a day", async () => {
  const w = world();
  const base = w.env.DB;
  const racing = {
    ...base,
    prepare: (sql: string) => {
      if (/INSERT INTO domain_wildcard/.test(sql)) {
        const now = new Date().toISOString();
        w.db.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at) VALUES ('foo.victim.com', 'cA', 'site', 'production', 't', '${now}', '${now}', '${now}')`);
      }
      return base.prepare(sql);
    }
  };
  const r = await addWildcard({ ...w.env, DB: racing }, "cV", "victim.com");
  assert.deepEqual([r.ok, (r as any).status], [false, 409]);
  assert.equal(await getWildcard(w.DB, "victim.com", "cV"), null, "no claim left");
  assert.deepEqual(w.q(`SELECT 1 FROM domain_history WHERE hostname = '*.victim.com'`), [], "nor its history");
  // The daily cap (removed claims count too)
  w.db.exec(`DELETE FROM custom_domain; DELETE FROM daily_cap`);
  for (let i = 0; i < 9; i++) {
    const t = await addWildcard(w.env, "cC", `zone${i}-test.com`);
    assert.ok(t.ok, JSON.stringify(t));
    await removeWildcard(w.DB, "cC", `zone${i}-test.com`);
  }
  // (the race above counted one)
  const over = await addWildcard(w.env, "cV", "other.com");
  assert.ok(over.ok, "another company has its own");
  for (let i = 9; i < 11; i++) {
    const t = await addWildcard(w.env, "cC", `zone${i}-test.com`);
    if (i === 9) assert.ok(t.ok, JSON.stringify(t));
    else assert.deepEqual([t.ok, (t as any).status, /10 domains today/.test((t as any).error)], [false, 429, true], JSON.stringify(t));
    await removeWildcard(w.DB, "cC", `zone${i}-test.com`);
  }
});

await test("a claim of A on a zone nobody had: the history is A's, which gives A nothing it didn't have and asks the real owner V for the TXT proof once", async () => {
  const w = world();
  await addWildcard(w.env, "cA", "victim.com");
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cA" }]);
  assert.equal(await needsOwnershipProof(w.env, "www.victim.com", "cV"), true);
  // V ticks and proves the zone with TXT: A's claim goes, the history is V's
  const t = await addWildcard(w.env, "cV", "victim.com");
  assert.ok(t.ok && !t.row.verified_at);
  txt.set("_openpolsia.victim.com", "openpolsia-verify=" + t.row.token);
  await checkWildcard(w.env, t.row, true);
  assert.equal((await getWildcard(w.DB, "victim.com", "cV"))!.proof, "txt");
  assert.equal(await getWildcard(w.DB, "victim.com", "cA"), null);
  assert.deepEqual(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`), [{ last_company_id: "cV" }]);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cA"), true);
  assert.equal(await needsOwnershipProof(w.env, "foo.victim.com", "cV"), false);
});

await test("V proves the zone with TXT: A's names in it connected with only the CNAME go (at Cloudflare too), not one A proved with its own TXT record; V's own names that waited for the proof are covered", async () => {
  const w = world();
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 60_000).toISOString();
  // Before this fix: A connected foo.victim.com with no proof while V's * was pending
  w.db.exec(`
    INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ('victim.com', 'cV', 'tokV', '${now}', '${now}');
    INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, created_at, updated_at) VALUES
      ('foo.victim.com', 'cA', 'site', 'production', 'tk1', '${now}', 'cf-foo', '${now}', '${now}'),
      ('wait.victim.com', 'cA', 'site', 'production', 'tk2', NULL, NULL, '${now}', '${now}'),
      ('proved.victim.com', 'cA', 'site', 'production', 'tk3', '${later}', 'cf-proved', '${now}', '${now}'),
      ('foo.other.com', 'cA', 'site', 'production', 'tk4', '${now}', 'cf-other', '${now}', '${now}'),
      ('www.victim.com', 'cV', 'site', 'production', 'tk5', NULL, NULL, '${now}', '${now}');
    INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, created_at, updated_at, added_by) VALUES
      ('user.victim.com', 'cA', 'docs', 'production', 'tk6', '${now}', 'cf-user', '${now}', '${now}', 'app');
    INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('foo.victim.com', 'cA', '${now}');
    INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, cf_id, created_at, updated_at) VALUES
      ('victim.com', 'proved.victim.com', 'cA', '${now}', 'cf-apex', '${now}', '${now}'),
      ('www.other.com', 'foo.other.com', 'cA', '${now}', 'cf-www-other', '${now}', '${now}');
  `);
  txt.set("_openpolsia.victim.com", "openpolsia-verify=tokV");
  await checkWildcard(w.env, (await getWildcard(w.DB, "victim.com", "cV"))!, true);
  assert.equal((await getWildcard(w.DB, "victim.com", "cV"))!.proof, "txt");
  const left = w.q(`SELECT hostname FROM custom_domain ORDER BY hostname`).map((r) => r.hostname);
  assert.deepEqual(left, ["foo.other.com", "proved.victim.com", "www.victim.com"], "A's unproven names in the zone released (its app's user's too); its TXT-proven one and other zones stay");
  assert.ok(cfCalls.includes("DELETE /zones/z_saas/custom_hostnames/cf-foo") && cfCalls.includes("DELETE /zones/z_saas/custom_hostnames/cf-user"), cfCalls.join());
  assert.ok(!cfCalls.some((c) => c.includes("cf-proved") || c.includes("cf-other") || c.includes("cf-www-other")));
  assert.deepEqual(w.q(`SELECT hostname FROM domain_alias`).map((r) => r.hostname), ["www.other.com"], "A's unproven bare domain in the zone released too (its main address stays)");
  assert.ok(cfCalls.includes("DELETE /zones/z_saas/custom_hostnames/cf-apex"));
  assert.ok(w.q(`SELECT last_released_at FROM domain_history WHERE hostname = 'foo.victim.com'`)[0].last_released_at, "released in the history");
  assert.ok(w.row("www.victim.com").verified_at, "V's www waited for its own TXT: the zone's proof covers it");
});

await test("the claim moves with its domain while its TXT proof is read: the old company's check takes nothing from the new one (claim, addresses, history)", async () => {
  const w = world();
  const now = new Date().toISOString();
  w.db.exec(`
    INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ('victim.com', 'cV', 'tokV', '${now}', '${now}');
    INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, created_at, updated_at) VALUES ('shop.victim.com', 'cA', 'site', 'production', 'tk1', '${now}', 'cf-shop', '${now}', '${now}');
    INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('*.victim.com', 'cA', '${now}');
  `);
  txt.set("_openpolsia.victim.com", "openpolsia-verify=tokV");
  const row = (await getWildcard(w.DB, "victim.com", "cV"))!;
  cfCalls.length = 0;
  // The move, after the check read its row
  w.db.exec(`UPDATE domain_wildcard SET company_id = 'cA'`);
  await checkWildcard(w.env, row, true);
  assert.equal((await getWildcard(w.DB, "victim.com", "cA"))?.token, "tokV", "the claim is there");
  assert.ok(w.row("shop.victim.com"), "its address too");
  assert.deepEqual(cfCalls.filter((c) => c.startsWith("DELETE")), []);
  assert.equal(w.q(`SELECT last_company_id FROM domain_history WHERE hostname = '*.victim.com'`)[0].last_company_id, "cA");
  // The new company's own check proves it
  await checkWildcard(w.env, (await getWildcard(w.DB, "victim.com", "cA"))!, true);
  assert.equal((await getWildcard(w.DB, "victim.com", "cA"))!.proof, "txt");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
