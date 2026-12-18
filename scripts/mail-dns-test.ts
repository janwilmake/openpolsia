// The right mail records of a company's email domain (src/capabilities/email/mail-dns.ts):
// - a zone moved here with the previous host's leftovers (mijndomein, as
//   socialmedialetter.com had them): its DMARC CNAME replaced by ours at
//   the strength it had, its SPF cleaned (no mailbox host, no "a mx"),
//   and nothing more on a second run;
// - a zone that isn't ours: advice only, nothing written (no Cloudflare call);
// - a founder's deliberate DMARC p=reject (added since the move, or in a
//   zone bought here) kept; a missing one added (p=none, no reports to a
//   third party); ours tightened to quarantine only after weeks of mail
//   with every sender ours;
// - the domain's SPF left alone when its mail is elsewhere (Google
//   Workspace), other senders (a newsletter tool) kept;
// - a new domain's first day; the checks in the domain steps.
// Nothing live: Cloudflare, DNS-over-HTTPS and RDAP faked; Node's SQLite
// stands in for D1 with every migration. Run: node scripts/check.mjs mail-dns.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DMARC_COMMENT, applyMailDns, cleanSpf, mailDnsTick, planMailDns, type MailDnsFacts, type ZoneRecord } from "../src/capabilities/email/mail-dns";
import { domainProgress } from "../src/capabilities/domains/domain-progress";
import type { MailRecord } from "../src/capabilities/email/mail-domain";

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
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-18T09:00:00Z");
const D = "letter.example";

// Resend's records for a domain that receives here (as stored)
const wanted = (status = "verified"): MailRecord[] => [
  { purpose: "DKIM", type: "TXT", fqdn: `resend._domainkey.${D}`, value: "p=MIGf", status },
  { purpose: "SPF", type: "MX", fqdn: `send.${D}`, value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, status },
  { purpose: "SPF", type: "TXT", fqdn: `send.${D}`, value: "v=spf1 include:amazonses.com ~all", status },
  { purpose: "Receiving", type: "MX", fqdn: D, value: "receive.forge.rmta.net", priority: 10, status }
];
// The zone after a move from mijndomein, with our email set up
const SPF_OLD = "v=spf1 a mx include:spf.mijndomeinhosting.nl -all";
const movedZone = (): ZoneRecord[] => [
  { id: "r1", type: "CNAME", name: D, content: "fallback.openpolsia.com" },
  { id: "r2", type: "MX", name: D, content: "receive.forge.rmta.net", priority: 10, comment: "OpenPolsia" },
  { id: "r3", type: "TXT", name: D, content: `"${SPF_OLD}"` },
  { id: "r4", type: "TXT", name: D, content: '"google-site-verification=abc"' },
  { id: "r5", type: "CNAME", name: `_dmarc.${D}`, content: "dmarc-reject.mijndomein.nl" }
];
const COPIED = [`TXT ${D} ${SPF_OLD}`, `TXT ${D} google-site-verification=abc`, `CNAME _dmarc.${D} dmarc-reject.mijndomein.nl`, `A ${D} 213.249.67.10`];
const SEEN = "v=DMARC1; p=quarantine; sp=quarantine; pct=100; adkim=r; aspf=r; rua=mailto:dmarc@reportdmarc.nl; rf=afrf; fo=0; ri=86400";
const facts = (more: Partial<MailDnsFacts> = {}): MailDnsFacts => ({ domain: D, ours: true, copied: COPIED, wanted: wanted(), receiving: true, records: movedZone(), dmarcSeen: SEEN, now: NOW, ...more });
const check = (p: ReturnType<typeof planMailDns>, key: string) => p.checks.find((c) => c.key === key)!;

await test("moved zone with mijndomein leftovers: our DMARC at the strength it had, one clean SPF, reported as leftovers", () => {
  const p = planMailDns(facts());
  assert.deepEqual(
    p.fixes.map((f) => `${f.op} ${f.type} ${f.name} ${f.content}`),
    [`update TXT ${D} v=spf1 -all`, `delete CNAME _dmarc.${D} dmarc-reject.mijndomein.nl`, `create TXT _dmarc.${D} v=DMARC1; p=quarantine`]
  );
  assert.ok(p.fixes.every((f) => f.leftover));
  assert.equal(check(p, "dmarc").state, "fix");
  assert.match(check(p, "dmarc").todo, /previous host's policy, its reports go to reportdmarc\.nl/);
  assert.equal(check(p, "spf").state, "fix");
  assert.match(check(p, "spf").todo, /a mx include:spf\.mijndomeinhosting\.nl/);
  assert.equal(check(p, "leftovers").state, "fix");
  assert.equal(check(p, "dkim").state, "done");
  assert.equal(check(p, "mx").todo, `Mail to ${D} comes here`);
  // The previous policy was none: ours is none too
  const none = planMailDns(facts({ dmarcSeen: "v=DMARC1; p=none; rua=mailto:dmarc@reportdmarc.nl" }));
  assert.ok(none.fixes.some((f) => f.content === "v=DMARC1; p=none"));
  // DNS didn't answer for the old policy: nothing replaced yet (never weaker by accident)
  const unknown = planMailDns(facts({ dmarcSeen: null }));
  assert.ok(!unknown.fixes.some((f) => f.name.startsWith("_dmarc.")));
  assert.equal(check(unknown, "dmarc").state, "waiting");
});

await test("after the fixes: everything done, no leftovers, nothing more to change", () => {
  const after = movedZone()
    .filter((r) => r.id !== "r5")
    .map((r) => (r.id === "r3" ? { ...r, content: "v=spf1 -all", comment: "OpenPolsia mail" } : r));
  after.push({ id: "r6", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=quarantine", comment: DMARC_COMMENT });
  const p = planMailDns(facts({ records: after, dmarcSeen: "v=DMARC1; p=quarantine" }));
  assert.deepEqual(p.fixes, []);
  assert.deepEqual(p.checks.map((c) => `${c.key}:${c.state}`), ["dkim:done", "mx:done", "spf:done", "dmarc:done", "leftovers:done"]);
});

await test("a zone that isn't ours: advice only (the records to set), no fixes", () => {
  const p = planMailDns(facts({ ours: false, copied: [], records: movedZone().filter((r) => r.id !== "r5") }));
  assert.deepEqual(p.fixes, []);
  assert.equal(check(p, "dmarc").state, "fix");
  assert.deepEqual(check(p, "dmarc").record, { type: "TXT", name: `_dmarc.${D}`, value: "v=DMARC1; p=none" });
  assert.doesNotMatch(check(p, "dmarc").todo, /we add/);
  // A CNAME there is the founder's (no move tells us otherwise): left as it is
  const cname = planMailDns(facts({ ours: false, copied: [] }));
  assert.equal(check(cname, "dmarc").state, "done");
  assert.deepEqual(cname.fixes, []);
  assert.equal(cname.checks.find((c) => c.key === "leftovers"), undefined);
});

await test("a founder's deliberate DMARC p=reject is kept: added since the move, or in a zone bought here", () => {
  const reject: ZoneRecord = { id: "r7", type: "TXT", name: `_dmarc.${D}`, content: '"v=DMARC1; p=reject; rua=mailto:reports@dmarc.monitor.example"' };
  const since = planMailDns(facts({ records: [...movedZone().filter((r) => r.id !== "r5"), reject], dmarcSeen: txt(reject) }));
  assert.ok(!since.fixes.some((f) => f.name.startsWith("_dmarc.")));
  assert.equal(check(since, "dmarc").state, "done");
  assert.match(check(since, "dmarc").todo, /p=reject; its reports go to dmarc\.monitor\.example/);
  const bought = planMailDns(facts({ copied: [], records: [...movedZone().filter((r) => r.id !== "r5"), reject], dmarcSeen: txt(reject) }));
  assert.deepEqual(bought.fixes, [], "bought here: the founder's SPF and DMARC stay");
  // Even copied in the move, a TXT policy is the founder's
  const copiedTxt = planMailDns(facts({ copied: [...COPIED, `TXT _dmarc.${D} v=DMARC1; p=reject; rua=mailto:reports@dmarc.monitor.example`], records: [...movedZone().filter((r) => r.id !== "r5"), reject], dmarcSeen: txt(reject) }));
  assert.ok(!copiedTxt.fixes.some((f) => f.name.startsWith("_dmarc.")));
});
function txt(r: ZoneRecord) {
  return r.content.replace(/^"|"$/g, "");
}

await test("no DMARC in our zone: ours, p=none without reports; quarantine only after weeks of mail with every sender ours", () => {
  const records = movedZone().filter((r) => r.id !== "r5");
  const p = planMailDns(facts({ copied: [], records, dmarcSeen: "" }));
  assert.deepEqual(p.fixes.map((f) => `${f.op} ${f.content}`), ["create v=DMARC1; p=none"]);
  const ours: ZoneRecord = { id: "r8", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none", comment: DMARC_COMMENT };
  const clean = records.map((r) => (r.id === "r3" ? { ...r, content: "v=spf1 -all" } : r));
  const early = planMailDns(facts({ copied: [], records: [...clean, ours], verifiedDays: 3, delivered: 500 }));
  assert.deepEqual(early.fixes, []);
  assert.match(check(early, "dmarc").todo, /quarantine after 30 days/);
  const later = planMailDns(facts({ copied: [], records: [...clean, ours], verifiedDays: 31, delivered: 25 }));
  assert.deepEqual(later.fixes.map((f) => `${f.op} ${f.id} ${f.content}`), ["update r8 v=DMARC1; p=quarantine"]);
  // Another sender in its SPF (a newsletter tool): stays p=none
  const other = clean.map((r) => (r.id === "r3" ? { ...r, content: "v=spf1 include:servers.mcsv.net -all" } : r));
  assert.deepEqual(planMailDns(facts({ copied: [], records: [...other, ours], verifiedDays: 60, delivered: 900 })).fixes, []);
  // Ours edited by the founder (their own reports): theirs now, never changed
  assert.deepEqual(planMailDns(facts({ copied: [], records: [...clean, { ...ours, content: "v=DMARC1; p=none; rua=mailto:me@letter.example" }], verifiedDays: 60, delivered: 900 })).fixes, []);
  // The founder's own p=none (no comment of ours): never changed
  assert.deepEqual(planMailDns(facts({ copied: [], records: [...clean, { ...ours, comment: null }], verifiedDays: 60, delivered: 900 })).fixes, []);
});

await test("SPF: mail elsewhere (Google Workspace) keeps its SPF; other senders and the domain's own server stay", () => {
  const google: ZoneRecord[] = [
    { id: "g1", type: "A", name: D, content: "192.0.2.10" },
    { id: "g2", type: "MX", name: D, content: "aspmx.l.google.com", priority: 1 },
    { id: "g3", type: "TXT", name: D, content: "v=spf1 include:_spf.google.com ~all" },
    { id: "g4", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none" }
  ];
  const p = planMailDns(facts({ receiving: false, wanted: wanted().filter((r) => r.purpose !== "Receiving"), records: google, copied: google.map((r) => `${r.type} ${r.name} ${r.content}${r.priority ? ` (${r.priority})` : ""}`), dmarcSeen: "v=DMARC1; p=none" }));
  assert.deepEqual(p.fixes, []);
  assert.match(check(p, "mx").todo, /goes to aspmx\.l\.google\.com, not here/);
  assert.match(check(p, "spf").todo, /_spf\.google\.com/);
  // Cleaning keeps what may still send
  assert.equal(cleanSpf("v=spf1 a mx ip4:192.0.2.1 include:servers.mcsv.net include:_spf.google.com ?all", { dropA: false, dropMx: true }).value, "v=spf1 a ip4:192.0.2.1 include:servers.mcsv.net ~all");
  assert.equal(cleanSpf("v=spf1 redirect=_spf.mijndomein.nl", { dropA: true, dropMx: true }).value, "v=spf1 ~all");
  // Two SPF records, both copied: one
  const two = movedZone().concat([{ id: "r9", type: "TXT", name: D, content: "v=spf1 include:servers.mcsv.net ~all" }]);
  const merged = planMailDns(facts({ records: two, copied: [...COPIED, `TXT ${D} v=spf1 include:servers.mcsv.net ~all`] }));
  assert.deepEqual(merged.fixes.filter((f) => f.type === "TXT" && f.name === D).map((f) => `${f.op} ${f.content}`), [`update v=spf1 include:servers.mcsv.net -all`, `delete v=spf1 include:servers.mcsv.net ~all`]);
});

await test("a domain registered 13 hours ago: its mail lands in spam until its first day is over", () => {
  const p = planMailDns(facts({ registeredAt: new Date(NOW - 13 * 3600_000).toISOString() }));
  const age = check(p, "age");
  assert.equal(age.state, "waiting");
  assert.match(age.todo, /Registered 13 hours ago: until 2026-12-18 22:00 UTC its mail lands in spam/);
  assert.equal(planMailDns(facts({ registeredAt: new Date(NOW - 40 * 3600_000).toISOString() })).checks.find((c) => c.key === "age"), undefined);
});

await test("domain steps: verified email with a record to fix stays open with one ask; all done is done, each check listed", () => {
  const base = { domain: D, addresses: [{ hostname: `www.${D}`, app: "site", env: "production" as const, live: true, dnsHere: true }], zoneOurs: true, dnsMove: { state: "active", nameServers: [] }, now: NOW };
  const p = planMailDns(facts());
  const open = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: p.checks, dnsHere: true, ask: `Fix the email records of ${D}.` } });
  const mail = open.steps.find((s) => s.key === "mail")!;
  assert.equal(mail.state, "waiting");
  assert.equal(mail.who, "us");
  assert.equal(mail.ask, `Fix the email records of ${D}.`);
  assert.match(mail.todo, /^hello@letter\.example: sends and receives\. SPF: /);
  assert.equal(mail.checks!.length, p.checks.length);
  const done = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: [{ key: "dmarc", name: "DMARC", state: "done", todo: "p=none" }], dnsHere: true } });
  assert.equal(done.steps.find((s) => s.key === "mail")!.state, "done");
  assert.equal(done.done, true);
});

// ---------- End to end: D1, Cloudflare, DNS and RDAP faked ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } });
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}
function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const at = new Date(NOW - 2 * 3600_000).toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${at}', '${at}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Letter', 'letter', 'manual', '${at}', 1);
  `);
  const mail = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at) VALUES ('c1', ?, ?, 'hello', 1, 'verified', 1, ?, ?, ?)`);
  mail.run(D, "rs_1", JSON.stringify(wanted()), at, at);
  mail.run("theirs.example", "rs_2", JSON.stringify(wanted().map((r) => ({ ...r, fqdn: r.fqdn.replace(D, "theirs.example") }))), at, at);
  db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?, 'c1', 'registrar', 'z1', 'dns-move', ?)`).run(D, at);
  db.prepare(`INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, copied, created_at, activated_at) VALUES (?, 'c1', 'z1', '[]', 'active', ?, ?, ?)`).run(D, JSON.stringify(COPIED), at, at);
  return { db, d1: fakeD1(db) };
}

const zone = { records: [] as ZoneRecord[], calls: [] as string[], n: 0 };
const publicDns = new Map<string, { name: string; type: number; data: string }[]>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method || "GET").toUpperCase();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") {
    return json({ Status: 0, Answer: publicDns.get(`${url.searchParams.get("name")}|${url.searchParams.get("type")}`) || [] });
  }
  if (url.hostname === "rdap.org") return json({ events: [{ eventAction: "registration", eventDate: new Date(NOW - 26 * 3600_000 + 60_000).toISOString() }] });
  if (url.hostname === "api.cloudflare.com") {
    zone.calls.push(`${method} ${url.pathname.replace("/client/v4", "")}`);
    const m = url.pathname.match(/\/zones\/z1\/dns_records(?:\/([^/]+))?$/);
    if (!m) return json({ success: false, errors: [{ message: "not found" }] }, 404);
    if (method === "GET") return json({ success: true, result: zone.records.filter((r) => r.name === url.searchParams.get("name")) });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST") {
      const r = { id: `n${++zone.n}`, type: body.type, name: body.name, content: body.content, comment: body.comment };
      zone.records.push(r);
      return json({ success: true, result: r });
    }
    const i = zone.records.findIndex((r) => r.id === m[1]);
    if (i < 0) return json({ success: false, errors: [{ message: "no record" }] }, 404);
    if (method === "PATCH") {
      zone.records[i] = { ...zone.records[i], content: body.content, comment: body.comment };
      return json({ success: true, result: zone.records[i] });
    }
    if (method === "DELETE") {
      zone.records.splice(i, 1);
      return json({ success: true, result: { id: m[1] } });
    }
  }
  throw new Error(`unexpected request ${method} ${url}`);
}) as typeof fetch;

const T = { CNAME: 5, TXT: 16 };
function resetDns() {
  zone.records = movedZone();
  zone.calls = [];
  publicDns.clear();
  publicDns.set(`_dmarc.${D}|TXT`, [
    { name: `_dmarc.${D}`, type: T.CNAME, data: "dmarc-reject.mijndomein.nl." },
    { name: "dmarc-reject.mijndomein.nl", type: T.TXT, data: `"${SEEN}"` }
  ]);
  // A zone that isn't ours: what public DNS shows
  publicDns.set("theirs.example|MX", [{ name: "theirs.example", type: 15, data: "10 receive.forge.rmta.net." }]);
  publicDns.set("theirs.example|TXT", [{ name: "theirs.example", type: T.TXT, data: `"${SPF_OLD}"` }]);
  publicDns.set("_dmarc.theirs.example|CNAME", [{ name: "_dmarc.theirs.example", type: T.CNAME, data: "dmarc-reject.mijndomein.nl." }]);
}
const env = (d1: D1Database) => ({ DB: d1, CF_REGISTRAR_ACCOUNT_ID: "acct", CF_REGISTRAR_TOKEN: "tok" }) as any;

await test("end to end, a moved zone: our DMARC and a clean SPF written once; a second run changes nothing", async () => {
  resetDns();
  const { d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.equal(r.ours, true);
  assert.deepEqual(r.failed, []);
  assert.equal(r.fixed.length, 3);
  const at = (name: string) => zone.records.filter((x) => x.name === name).map((x) => `${x.type} ${x.content}`).sort();
  assert.deepEqual(at(`_dmarc.${D}`), ["TXT v=DMARC1; p=quarantine"]);
  assert.ok(at(D).includes("TXT v=spf1 -all"));
  assert.ok(at(D).includes('TXT "google-site-verification=abc"'), "other TXT records stay");
  assert.ok(at(D).includes("MX receive.forge.rmta.net"));
  assert.equal(zone.records.find((x) => x.name === `_dmarc.${D}`)!.comment, DMARC_COMMENT);
  assert.deepEqual(r.checks.filter((c) => c.state !== "done").map((c) => c.key), ["age"], "a new domain's first day: only time helps");
  assert.equal(r.ask, undefined);
  const writes = () => zone.calls.filter((c) => !c.startsWith("GET")).length;
  const before = writes();
  const again = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.deepEqual(again.fixed, []);
  assert.equal(writes(), before, "nothing written the second time");
});

await test("end to end, read only (the views): the checks and the ask, nothing written", async () => {
  resetDns();
  const { d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", D, { now: NOW, write: false }))!;
  assert.equal(zone.calls.filter((c) => !c.startsWith("GET")).length, 0);
  assert.equal(r.ask, `Fix the email records of ${D}.`);
  assert.equal(r.checks.find((c) => c.key === "leftovers")!.state, "fix");
});

await test("end to end, a zone that isn't ours: advice only, no Cloudflare call at all", async () => {
  resetDns();
  const { d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", "theirs.example", { now: NOW }))!;
  assert.equal(r.ours, false);
  assert.deepEqual(r.fixed, []);
  assert.deepEqual(zone.calls, []);
  assert.equal(r.ask, undefined, "the founder changes it at their provider");
  assert.equal(r.checks.find((c) => c.key === "dmarc")!.state, "done", "their CNAME is theirs: no move says it is a leftover");
});

await test("the cron: domains verified in the last 30 minutes in zones that are ours; the daily run all of them", async () => {
  resetDns();
  const { db, d1 } = freshDb();
  db.prepare(`UPDATE mail_domain SET verified_at = ?`).run(new Date(NOW - 3 * 3600_000).toISOString());
  assert.equal(await mailDnsTick(env(d1), { now: NOW }), 0);
  assert.deepEqual(zone.calls, [], "not just verified: left for the daily run");
  assert.equal(await mailDnsTick(env(d1), { now: NOW, all: true }), 3);
  assert.ok(!zone.calls.some((c) => c.includes("theirs")), "the zone that isn't ours is never asked");
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
