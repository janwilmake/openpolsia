// The right mail records of a company's email domain (src/capabilities/email/mail-dns.ts):
// - a zone moved here with the previous host's leftovers (mijndomein, as
//   socialmedialetter.com had them): its DMARC CNAME replaced by ours at
//   the strength it had, its copied SPF cleaned, nothing more on a second run;
// - a web host's include kept while the site is still there, dropped once
//   it moved; Microsoft 365's and a founder's own includes kept; an SPF the
//   founder added never touched; two copied SPF records made one;
// - a hosted DMARC (EasyDMARC) or one at the founder's other domain kept;
//   a founder's deliberate p=reject kept; a missing one added once (p=none,
//   no reports to a third party), never again after the founder removed it
//   unless they ask; never moved to quarantine by us;
// - zones that aren't ours (the founder's provider, another company's):
//   advice only, no Cloudflare call; a granted zone: nothing is a leftover;
// - Cloudflare refusing (429, 5xx, a delete halfway): the rest waits for
//   the next run; RDAP looked up once, also when it times out; the views
//   read public DNS only; the cron's cursor and cap; the domain steps.
// Nothing live: Cloudflare, DNS-over-HTTPS and RDAP faked; Node's SQLite
// stands in for D1 with every migration. Run: node scripts/check.mjs mail-dns.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAIL_DNS_BATCH, applyMailDns, cleanSpf, mailDnsAsk, mailDnsHint, knownRegisteredAt, mailDnsTick, mergeSpf, planMailDns, wasCopied, type MailDnsFacts, type ZoneRecord } from "../src/capabilities/email/mail-dns";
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
const NOW = Date.parse("2026-12-18T09:00:00Z");
const D = "letter.example";
const OLD_IP = "213.249.67.10";

// Resend's records for a domain that receives here (as stored)
const wanted = (status = "verified", d = D): MailRecord[] => [
  { purpose: "DKIM", type: "TXT", fqdn: `resend._domainkey.${d}`, value: "p=MIGf", status },
  { purpose: "SPF", type: "MX", fqdn: `send.${d}`, value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, status },
  { purpose: "SPF", type: "TXT", fqdn: `send.${d}`, value: "v=spf1 include:amazonses.com ~all", status },
  { purpose: "Receiving", type: "MX", fqdn: d, value: "receive.forge.rmta.net", priority: 10, status }
];
// The zone after a move from mijndomein, with our email set up and the site here
const SPF_OLD = "v=spf1 a mx include:spf.mijndomeinhosting.nl -all";
const movedZone = (d = D): ZoneRecord[] => [
  { id: "r1", type: "CNAME", name: d, content: "fallback.openpolsia.com" },
  { id: "r0", type: "CNAME", name: `www.${d}`, content: "fallback.openpolsia.com" },
  { id: "r2", type: "MX", name: d, content: "receive.forge.rmta.net", priority: 10 },
  { id: "r3", type: "TXT", name: d, content: `"${SPF_OLD}"` },
  { id: "r4", type: "TXT", name: d, content: '"google-site-verification=abc"' },
  { id: "r5", type: "CNAME", name: `_dmarc.${d}`, content: "dmarc-reject.mijndomein.nl" }
];
const COPIED = [`TXT ${D} ${SPF_OLD}`, `TXT ${D} google-site-verification=abc`, `CNAME _dmarc.${D} dmarc-reject.mijndomein.nl`, `A ${D} ${OLD_IP}`, `A www.${D} ${OLD_IP}`];
const SEEN = "v=DMARC1; p=quarantine; sp=quarantine; pct=100; adkim=r; aspf=r; rua=mailto:dmarc@reportdmarc.nl; rf=afrf; fo=0; ri=86400";
const facts = (more: Partial<MailDnsFacts> = {}): MailDnsFacts => ({ domain: D, ours: true, copied: COPIED, wanted: wanted(), receiving: true, records: movedZone(), dmarcSeen: SEEN, now: NOW, ...more });
const check = (p: ReturnType<typeof planMailDns>, key: string) => p.checks.find((c) => c.key === key)!;
const ops = (p: ReturnType<typeof planMailDns>) => p.fixes.map((f) => `${f.op} ${f.type} ${f.name} ${f.content}`);
const without = (...ids: string[]) => movedZone().filter((r) => !ids.includes(r.id!));
const swap = (id: string, more: Partial<ZoneRecord>) => movedZone().map((r) => (r.id === id ? { ...r, ...more } : r));

await test("moved zone with mijndomein leftovers, the site here: our DMARC at the strength it had, one clean SPF, reported as leftovers", () => {
  const p = planMailDns(facts());
  assert.deepEqual(ops(p), [`update TXT ${D} v=spf1 -all`, `delete CNAME _dmarc.${D} dmarc-reject.mijndomein.nl`, `create TXT _dmarc.${D} v=DMARC1; p=quarantine`]);
  assert.equal(check(p, "dmarc").state, "fix");
  assert.match(check(p, "dmarc").todo, /previous host's policy, its reports go to reportdmarc\.nl/);
  assert.match(check(p, "spf").todo, /a mx include:spf\.mijndomeinhosting\.nl/);
  assert.equal(check(p, "leftovers").state, "fix");
  assert.equal(check(p, "dkim").state, "done");
  assert.equal(check(p, "mx").todo, `Mail to ${D} comes here`);
  // The previous policy was none: ours is none too (never stricter)
  assert.ok(planMailDns(facts({ dmarcSeen: "v=DMARC1; p=none; rua=mailto:dmarc@reportdmarc.nl" })).fixes.some((f) => f.content === "v=DMARC1; p=none"));
  // Applied to part of the mail (pct): ours too
  assert.ok(planMailDns(facts({ dmarcSeen: "v=DMARC1; p=reject; pct=25" })).fixes.some((f) => f.content === "v=DMARC1; p=reject; pct=25"));
  // Subdomains as they were (sp), never weaker nor stricter
  assert.ok(planMailDns(facts({ dmarcSeen: "v=DMARC1; p=quarantine; sp=none" })).fixes.some((f) => f.content === "v=DMARC1; p=quarantine; sp=none"));
  // DNS didn't answer for the old policy: nothing replaced yet (never weaker by accident)
  const unknown = planMailDns(facts({ dmarcSeen: null }));
  assert.ok(!unknown.fixes.some((f) => f.group === "dmarc"));
  assert.equal(check(unknown, "dmarc").state, "waiting");
});

await test("after the fixes: everything done, no leftovers, nothing more to change; ours is never moved to quarantine by us", () => {
  const after = without("r5").map((r) => (r.id === "r3" ? { ...r, content: "v=spf1 -all" } : r));
  after.push({ id: "r6", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none" });
  const p = planMailDns(facts({ records: after, dmarcSeen: "v=DMARC1; p=none", dmarcSetBefore: true }));
  assert.deepEqual(p.fixes, []);
  assert.deepEqual(p.checks.map((c) => `${c.key}:${c.state}`), ["dkim:done", "mx:done", "spf:done", "dmarc:done", "leftovers:done"]);
  assert.equal(check(p, "dmarc").todo, "p=none");
});

await test("a web host's include stays while the site is still there (its contact form), and goes once the domain and www moved here", () => {
  const atHost = movedZone().filter((r) => r.id !== "r1" && r.id !== "r0").concat([
    { id: "a1", type: "A", name: D, content: OLD_IP },
    { id: "a2", type: "A", name: `www.${D}`, content: OLD_IP }
  ]);
  assert.deepEqual(ops(planMailDns(facts({ records: atHost }))).filter((o) => o.includes(" TXT " + D)), [`update TXT ${D} v=spf1 a include:spf.mijndomeinhosting.nl -all`]);
  // Only www still there: the include stays, "a" goes (the domain itself points at us)
  const wwwThere = movedZone().map((r) => (r.id === "r0" ? { ...r, type: "A", content: OLD_IP } : r));
  assert.deepEqual(ops(planMailDns(facts({ records: wwwThere }))).filter((o) => o.includes(" TXT " + D)), [`update TXT ${D} v=spf1 include:spf.mijndomeinhosting.nl -all`]);
  assert.deepEqual(ops(planMailDns(facts())).filter((o) => o.includes(" TXT " + D)), [`update TXT ${D} v=spf1 -all`]);
  // Cloudflare's proxy addresses (public DNS of a proxied or flattened name) may hide the old host: kept
  const proxied = movedZone().map((r) => (r.id === "r1" ? { ...r, type: "A", content: "104.21.74.82" } : r));
  assert.deepEqual(ops(planMailDns(facts({ records: proxied }))).filter((o) => o.includes(" TXT " + D)), [`update TXT ${D} v=spf1 a include:spf.mijndomeinhosting.nl -all`]);
});

await test("SPF: Microsoft 365 with its own MX, a founder's own include, an SPF added since the move: all kept as they are", () => {
  const m365: ZoneRecord[] = [
    { id: "m1", type: "MX", name: D, content: "letter-example.mail.protection.outlook.com", priority: 0 },
    { id: "m2", type: "TXT", name: D, content: "v=spf1 include:spf.protection.outlook.com -all" },
    { id: "m3", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=quarantine" }
  ];
  const p = planMailDns(facts({ receiving: false, wanted: wanted().filter((r) => r.purpose !== "Receiving"), records: m365, copied: m365.map((r) => `${r.type} ${r.name} ${r.content}${r.priority !== undefined ? ` (${r.priority})` : ""}`), dmarcSeen: "v=DMARC1; p=quarantine" }));
  assert.deepEqual(p.fixes, []);
  assert.match(check(p, "mx").todo, /goes to letter-example\.mail\.protection\.outlook\.com, not here/);
  assert.match(check(p, "spf").todo, /spf\.protection\.outlook\.com/);
  // Our MX, but the founder added a Google include since the move (Gmail's send-as): theirs
  const own = swap("r3", { content: "v=spf1 include:_spf.google.com ~all" });
  const kept = planMailDns(facts({ records: own }));
  assert.ok(!kept.fixes.some((f) => f.group === "spf"));
  assert.equal(check(kept, "spf").state, "done");
  // Cleaned once: the old record the founder puts back stays (only their ask, force, cleans it again)
  assert.ok(!planMailDns(facts({ spfSetBefore: true })).fixes.some((f) => f.group === "spf"));
  assert.ok(planMailDns(facts({ spfSetBefore: true, force: true })).fixes.some((f) => f.group === "spf"));
  // In a zone bought here (nothing copied): the founder's SPF is never judged or changed
  assert.ok(!planMailDns(facts({ copied: [] })).fixes.some((f) => f.group === "spf"));
  // Exact copies only: a copied SPF changed since isn't the old host's
  assert.equal(wasCopied({ type: "TXT", name: D, content: "v=spf1 a mx include:spf.mijndomeinhosting.nl -all ip4:192.0.2.1" }, COPIED), false);
  assert.equal(wasCopied({ type: "MX", name: D, content: "mx1.host.example", priority: 5 }, [`MX ${D} mx1.host.example (5)`]), true);
});

await test("SPF cleaning and merging: what may still send stays; two copied records become one, the extra deleted first; -all only when both had it", () => {
  const o = { mxOurs: true, apexAtUs: false, siteAtUs: false };
  assert.equal(cleanSpf("v=spf1 a mx ip4:192.0.2.1 include:servers.mcsv.net include:_spf.google.com ?all", o).value, "v=spf1 a ip4:192.0.2.1 include:servers.mcsv.net ~all");
  assert.equal(cleanSpf("v=spf1 redirect=_spf.google.com", o).value, "v=spf1 ~all");
  assert.equal(cleanSpf("v=spf1 include:spf.transip.email ~all", o).value, "v=spf1 include:spf.transip.email ~all", "a web host while the site is still there");
  assert.equal(mergeSpf(["v=spf1 include:a.example -all", "v=spf1 include:b.example ~all"]), "v=spf1 include:a.example include:b.example ~all");
  assert.equal(mergeSpf(["v=spf1 include:a.example -all", "v=spf1 -all"]), "v=spf1 include:a.example -all");
  const two = movedZone().concat([{ id: "r9", type: "TXT", name: D, content: "v=spf1 include:servers.mcsv.net ~all" }]);
  const p = planMailDns(facts({ records: two, copied: [...COPIED, `TXT ${D} v=spf1 include:servers.mcsv.net ~all`] }));
  assert.deepEqual(
    p.fixes.filter((f) => f.group === "spf").map((f) => `${f.op} ${f.id} ${f.content}`),
    ["delete r9 v=spf1 include:servers.mcsv.net ~all", "update r3 v=spf1 include:servers.mcsv.net ~all"]
  );
});

await test("DMARC: a hosted service's CNAME (EasyDMARC) or one at the founder's other domain is theirs, also when copied", () => {
  for (const target of ["letter-example._d.easydmarc.pro", "_dmarc.other-brand.example", "letter.example.dmarc.valimail.com"]) {
    const p = planMailDns(facts({ records: swap("r5", { content: target }), copied: [...COPIED, `CNAME _dmarc.${D} ${target}`], dmarcSeen: "v=DMARC1; p=reject" }));
    assert.ok(!p.fixes.some((f) => f.group === "dmarc"), target);
    assert.equal(check(p, "dmarc").todo, `p=reject, through ${target}`);
  }
});

await test("a zone that isn't ours: advice only (the records to set), no fixes, no ask", () => {
  const p = planMailDns(facts({ ours: false, copied: [], records: without("r5") }));
  assert.deepEqual(p.fixes, []);
  assert.equal(check(p, "dmarc").state, "fix");
  assert.deepEqual(check(p, "dmarc").record, { type: "TXT", name: `_dmarc.${D}`, value: "v=DMARC1; p=none" });
  assert.doesNotMatch(check(p, "dmarc").todo, /we add/);
  const cname = planMailDns(facts({ ours: false, copied: [] }));
  assert.equal(check(cname, "dmarc").state, "done", "a CNAME there is the founder's: no move says otherwise");
  assert.deepEqual(cname.fixes, []);
});

await test("a founder's deliberate DMARC p=reject is kept: added since the move, in a zone bought here, or a copied TXT", () => {
  const reject: ZoneRecord = { id: "r7", type: "TXT", name: `_dmarc.${D}`, content: '"v=DMARC1; p=reject; rua=mailto:reports@dmarc.monitor.example"' };
  const v = "v=DMARC1; p=reject; rua=mailto:reports@dmarc.monitor.example";
  for (const copied of [COPIED, [], [...COPIED, `TXT _dmarc.${D} ${v}`]]) {
    const p = planMailDns(facts({ copied, records: [...without("r5"), reject], dmarcSeen: v }));
    assert.ok(!p.fixes.some((f) => f.group === "dmarc"));
    assert.match(check(p, "dmarc").todo, /^p=reject; its reports go to dmarc\.monitor\.example$/);
  }
});

await test("no DMARC in our zone: ours once (p=none, no reports); after the founder removed it, advice and an ask, written again only on their ask", () => {
  const p = planMailDns(facts({ copied: [], records: without("r5"), dmarcSeen: "" }));
  assert.deepEqual(ops(p), [`create TXT _dmarc.${D} v=DMARC1; p=none`]);
  const gone = planMailDns(facts({ copied: [], records: without("r5"), dmarcSeen: "", dmarcSetBefore: true }));
  assert.deepEqual(gone.fixes, []);
  assert.equal(check(gone, "dmarc").state, "fix");
  assert.doesNotMatch(check(gone, "dmarc").todo, /we add/);
  assert.deepEqual(ops(planMailDns(facts({ copied: [], records: without("r5"), dmarcSeen: "", dmarcSetBefore: true, force: true }))), [`create TXT _dmarc.${D} v=DMARC1; p=none`]);
});

await test("a domain registered 13 hours ago: its mail lands in spam until its first day is over", () => {
  const p = planMailDns(facts({ registeredAt: new Date(NOW - 13 * 3600_000).toISOString() }));
  assert.equal(check(p, "age").state, "waiting");
  assert.match(check(p, "age").todo, /Registered 13 hours ago: until 2026-12-18 22:00 UTC its mail lands in spam/);
  assert.equal(planMailDns(facts({ registeredAt: new Date(NOW - 40 * 3600_000).toISOString() })).checks.find((c) => c.key === "age"), undefined);
});

await test("domain steps: verified email with a record to fix stays open with one ask; all done (and a round trip passed) is done, each check listed", () => {
  const base = { domain: D, addresses: [{ hostname: `www.${D}`, app: "site", env: "production" as const, live: true, dnsHere: true }], zoneOurs: true, dnsMove: { state: "active", nameServers: [] }, now: NOW };
  const p = planMailDns(facts());
  const open = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: p.checks, dnsHere: true, ask: `Fix the email records of ${D}.` } });
  const mail = open.steps.find((s) => s.key === "mail")!;
  assert.equal(mail.state, "waiting");
  assert.equal(mail.who, "us");
  assert.equal(mail.ask, `Fix the email records of ${D}.`);
  assert.match(mail.todo, /^hello@letter\.example: sends and receives\. SPF: /);
  assert.equal(mail.checks!.length, p.checks.length);
  const done = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: [{ key: "dmarc", name: "DMARC", state: "done", todo: "p=none" }], dnsHere: true, test: { state: "passed" } } });
  // ... once a round trip passed (setupEmail test, mail-test.ts); see domain-progress-test
  assert.equal(done.steps.find((s) => s.key === "mail")!.state, "done");
  assert.equal(done.done, true);
  // DMARC missing at the founder's own provider, or they removed ours: advice, the step stays done
  const outside = planMailDns(facts({ ours: false, copied: [], records: without("r5"), dmarcSeen: "" }));
  const hinted = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: outside.checks, dnsHere: false, hint: mailDnsHint(outside.checks), test: { state: "passed" as const } } });
  const step = hinted.steps.find((s) => s.key === "mail")!;
  assert.equal(step.state, "done");
  assert.equal(step.ask, undefined);
  assert.match(step.note!, /^DMARC: No DMARC policy at _dmarc\.letter\.example \(add TXT _dmarc\.letter\.example: v=DMARC1; p=none\)$/);
  // The first day doesn't hide the hint
  const young = planMailDns(facts({ ours: false, copied: [], records: without("r5"), dmarcSeen: "", registeredAt: new Date(NOW - 3 * 3600_000).toISOString() }));
  const both = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: young.checks, dnsHere: false, hint: mailDnsHint(young.checks), test: { state: "passed" as const } } });
  assert.match(both.steps.find((s) => s.key === "mail")!.note!, /^Registered 3 hours ago: .*\. DMARC: No DMARC policy/);
  // A Resend record missing in a zone we host: ours to put right (setupEmail domain), the step waits on us, naming it
  const lost = planMailDns(facts({ copied: [], records: without("r5").concat([{ id: "r6", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none" }]), dmarcSeen: "v=DMARC1; p=none", wanted: wanted().map((r) => (r.purpose === "DKIM" ? { ...r, status: "not_started" } : r)) }));
  assert.equal(mailDnsAsk(D, lost.checks, true), `Fix the email records of ${D}.`);
  const waits = domainProgress({ ...base, mail: { domain: D, address: `hello@${D}`, status: "verified", receiving: true, records: [], checks: lost.checks, dnsHere: true, ask: mailDnsAsk(D, lost.checks, true) } }).steps.find((s) => s.key === "mail")!;
  assert.equal(waits.state, "waiting");
  assert.equal(waits.who, "us");
  assert.match(waits.todo, /\. DKIM: The DKIM record isn't verified yet$/);
  // At the founder's provider: advice
  const theirs = planMailDns(facts({ ours: false, copied: [], records: without("r5"), dmarcSeen: "", wanted: wanted().map((r) => (r.purpose === "DKIM" ? { ...r, status: "not_started" } : r)) }));
  assert.equal(mailDnsAsk(D, theirs.checks, false), undefined);
  // The step names the check we write, not the first one to fix: SPF (ours) after an MX that isn't
  const order = planMailDns(facts({ records: movedZone().concat([{ id: "x1", type: "MX", name: D, content: "mx.other.example", priority: 20 }]) }));
  assert.equal(order.checks.find((c) => c.key === "mx")!.weFix, undefined);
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
const THEIRS = "theirs.example";
const GRANTED = "granted.example";
const OTHERS = "others.example";
function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const at = new Date(NOW - 2 * 3600_000).toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${at}', '${at}'), ('u2', 'Bo', 'bo@other.example', 1, '${at}', '${at}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Letter', 'letter', 'manual', '${at}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${at}', 1);
  `);
  const mail = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at) VALUES ('c1', ?, ?, 'hello', 0, 'verified', 1, ?, ?, ?)`);
  for (const d of [D, THEIRS, GRANTED, OTHERS]) mail.run(d, `rs_${d}`, JSON.stringify(wanted("verified", d)), at, at);
  const zoneRow = db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?, ?, 'registrar', ?, ?, ?)`);
  zoneRow.run(D, "c1", "z1", "dns-move", at);
  zoneRow.run(GRANTED, "c1", "z2", "grant", at);
  zoneRow.run(OTHERS, "c2", "z3", "grant", at);
  db.prepare(`INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, copied, created_at, activated_at) VALUES (?, 'c1', 'z1', '[]', 'active', ?, ?, ?)`).run(D, JSON.stringify(COPIED), at, at);
  return { db, d1: fakeD1(db) };
}

/** Cloudflare's zones, by id: their records */
const zones: Record<string, { name: string; records: ZoneRecord[] }> = {};
const net = { cf: [] as string[], rdap: 0, rdapTimeout: false, n: 0, fail: [] as { when: (method: string, path: string) => boolean; status: number; done?: boolean }[] };
const realFetch = globalThis.fetch;
const T: Record<string, number> = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method || "GET").toUpperCase();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") return json({ Status: 0, Answer: publicAnswers(url.searchParams.get("name")!, url.searchParams.get("type")!) });
  if (url.hostname === "rdap.org") {
    net.rdap++;
    if (net.rdapTimeout) throw new DOMException("The operation timed out.", "TimeoutError");
    return json({ events: [{ eventAction: "registration", eventDate: new Date(NOW - 13 * 3600_000).toISOString() }] });
  }
  if (url.hostname === "api.cloudflare.com") {
    const path = url.pathname.replace("/client/v4", "");
    net.cf.push(`${method} ${path}`);
    const f = net.fail.findIndex((x) => x.when(method, path));
    const m = path.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
    const z = m && zones[m[1]];
    if (f >= 0) {
      const { status, done } = net.fail.splice(f, 1)[0];
      // Gone through, but the answer was lost (cf() sees no answer)
      if (done && z && method === "DELETE") z.records = z.records.filter((r) => r.id !== m![2]);
      if (status === 0) throw new TypeError("fetch failed");
      return json({ success: false, errors: [{ message: `refused ${status}` }] }, status);
    }
    if (!z) return json({ success: false, errors: [{ message: "not found" }] }, 404);
    if (method === "GET") return json({ success: true, result: z.records.filter((r) => r.name === url.searchParams.get("name")) });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST") {
      const r = { id: `n${++net.n}`, type: body.type, name: body.name, content: body.content };
      z.records.push(r);
      return json({ success: true, result: r });
    }
    const i = z.records.findIndex((r) => r.id === m![2]);
    if (i < 0) return json({ success: false, errors: [{ message: "no record" }] }, 404);
    if (method === "PATCH") {
      z.records[i] = { ...z.records[i], content: body.content };
      return json({ success: true, result: z.records[i] });
    }
    z.records.splice(i, 1);
    return json({ success: true, result: { id: m![2] } });
  }
  throw new Error(`unexpected request ${method} ${url}`);
}) as typeof fetch;

/** Public DNS: what the zones hold (a CNAME at _dmarc followed to the old host's policy) */
function publicAnswers(name: string, type: string) {
  const all = Object.values(zones).flatMap((z) => z.records);
  const here = all.filter((r) => r.name === name);
  const cname = here.find((r) => r.type === "CNAME");
  const data = (r: ZoneRecord) => (r.type === "TXT" ? `"${r.content.replace(/^"|"$/g, "")}"` : r.type === "MX" ? `${r.priority ?? 10} ${r.content}.` : r.content);
  // Followed at _dmarc only (an apex CNAME is flattened: its MX and TXT show as they are)
  if (cname && type !== "CNAME" && name.startsWith("_dmarc.")) {
    const target = cname.content;
    return [{ name, type: T.CNAME, data: target + "." }, ...(target === "dmarc-reject.mijndomein.nl" && type === "TXT" ? [{ name: target, type: T.TXT, data: `"${SEEN}"` }] : [])];
  }
  return here.filter((r) => r.type === type).map((r) => ({ name, type: T[type], data: data(r) }));
}

function resetNet() {
  zones.z1 = { name: D, records: movedZone() };
  zones.z2 = { name: GRANTED, records: movedZone(GRANTED) };
  zones.z3 = { name: OTHERS, records: movedZone(OTHERS).filter((r) => r.id !== "r5") };
  // Not in our account: public DNS only
  zones.pub = { name: THEIRS, records: movedZone(THEIRS).filter((r) => r.id !== "r5") };
  net.cf = [];
  net.rdap = 0;
  net.rdapTimeout = false;
  net.fail = [];
}
const env = (d1: D1Database) => ({ DB: d1, CF_REGISTRAR_ACCOUNT_ID: "acct", CF_REGISTRAR_TOKEN: "tok" }) as any;
const at = (z: string, name: string) => zones[z].records.filter((x) => x.name === name).map((x) => `${x.type} ${x.content.replace(/^"|"$/g, "")}`).sort();
const writes = () => net.cf.filter((c) => !c.startsWith("GET")).length;

await test("end to end, a moved zone: our DMARC and a clean SPF written once, marked as ours; a second run changes nothing", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.equal(r.ours, true);
  assert.deepEqual(r.failed, []);
  assert.equal(r.fixed.length, 3);
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["TXT v=DMARC1; p=quarantine"]);
  assert.deepEqual(at("z1", D), ["CNAME fallback.openpolsia.com", "MX receive.forge.rmta.net", "TXT google-site-verification=abc", "TXT v=spf1 -all"]);
  assert.ok((db.prepare(`SELECT dmarc_set_at FROM mail_domain WHERE domain = ?`).get(D) as any).dmarc_set_at);
  assert.deepEqual(r.checks.filter((c) => c.state !== "done").map((c) => c.key), ["age"], "a new domain's first day: only time helps");
  assert.equal(r.ask, undefined);
  const before = writes();
  assert.deepEqual((await applyMailDns(env(d1), "c1", D, { now: NOW }))!.fixed, []);
  assert.equal(writes(), before, "nothing written the second time");
  assert.equal(net.rdap, 1, "RDAP asked once for the domain");
});

await test("the founder removes our DMARC: the daily run leaves it (advice and an ask); their ask (force) writes it again", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  await applyMailDns(env(d1), "c1", D, { now: NOW });
  zones.z1.records = zones.z1.records.filter((r) => r.name !== `_dmarc.${D}`);
  db.prepare(`UPDATE mail_domain SET mail_dns_checked_at = NULL`).run();
  const before = writes();
  await mailDnsTick(env(d1), { now: NOW + 86_400_000, all: true });
  assert.equal(writes(), before, "not written again by ourselves");
  const view = (await applyMailDns(env(d1), "c1", D, { now: NOW, write: false }))!;
  assert.equal(view.checks.find((c) => c.key === "dmarc")!.state, "fix");
  assert.equal(view.ask, undefined, "their choice: nothing for us to do");
  assert.match(view.hint!, /add TXT _dmarc\.letter\.example: v=DMARC1; p=none/);
  const asked = (await applyMailDns(env(d1), "c1", D, { now: NOW, force: true }))!;
  assert.deepEqual(asked.fixed, [`create TXT _dmarc.${D} v=DMARC1; p=none (no DMARC policy)`]);
});

await test("end to end, read only (the views): public DNS only, no Cloudflare call, no RDAP lookup; the checks and the ask", async () => {
  resetNet();
  const { d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", D, { now: NOW, write: false }))!;
  assert.deepEqual(net.cf, []);
  assert.equal(net.rdap, 0);
  assert.equal(r.ours, true);
  assert.equal(r.ask, `Fix the email records of ${D}.`);
  assert.equal(r.checks.find((c) => c.key === "leftovers")!.state, "fix");
  assert.equal(await knownRegisteredAt(d1, D), null, "nothing looked up");
});

await test("zones that aren't ours: the founder's provider, or another company's zone here: advice only, no Cloudflare call", async () => {
  resetNet();
  const { d1 } = freshDb();
  for (const d of [THEIRS, OTHERS]) {
    const r = (await applyMailDns(env(d1), "c1", d, { now: NOW }))!;
    assert.equal(r.ours, false, d);
    assert.deepEqual(r.fixed, []);
    assert.equal(r.ask, undefined, "the founder changes it at their provider");
    assert.deepEqual(r.checks.find((c) => c.key === "dmarc")!.record, { type: "TXT", name: `_dmarc.${d}`, value: "v=DMARC1; p=none" });
  }
  assert.deepEqual(net.cf, []);
});

await test("a granted zone (no move): nothing is a leftover, its DMARC CNAME and SPF stay; a missing DMARC is added", async () => {
  resetNet();
  const { d1 } = freshDb();
  const r = (await applyMailDns(env(d1), "c1", GRANTED, { now: NOW }))!;
  assert.equal(r.ours, true);
  assert.deepEqual(r.fixed, []);
  assert.equal(r.checks.find((c) => c.key === "leftovers"), undefined);
  zones.z2.records = zones.z2.records.filter((x) => x.name !== `_dmarc.${GRANTED}`);
  assert.deepEqual((await applyMailDns(env(d1), "c1", GRANTED, { now: NOW }))!.fixed, [`create TXT _dmarc.${GRANTED} v=DMARC1; p=none (no DMARC policy)`]);
});

await test("Cloudflare refusing: a 429 stops every write (all tried again next run); a refused delete stops only its own name", async () => {
  resetNet();
  const { d1 } = freshDb();
  net.fail.push({ when: (m) => m === "PATCH", status: 429 });
  const limited = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.deepEqual(limited.fixed, []);
  assert.equal(limited.failed.length, 1);
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["CNAME dmarc-reject.mijndomein.nl"], "nothing more after the rate limit");
  // A 500 on the DMARC delete, halfway: the SPF is done, the CNAME and no new TXT wait
  net.fail.push({ when: (m, p) => m === "DELETE", status: 500 });
  const half = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.deepEqual(half.fixed, [`update TXT ${D} v=spf1 -all (the previous host's a mx include:spf.mijndomeinhosting.nl (no mail of ${D} goes there now))`]);
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["CNAME dmarc-reject.mijndomein.nl"]);
  // A refused delete of an extra SPF record: the SPF waits, the DMARC still goes
  resetNet();
  const two = freshDb();
  zones.z1.records.push({ id: "r9", type: "TXT", name: D, content: "v=spf1 include:servers.mcsv.net ~all" });
  two.db.prepare(`UPDATE dns_move SET copied = ?`).run(JSON.stringify([...COPIED, `TXT ${D} v=spf1 include:servers.mcsv.net ~all`]));
  net.fail.push({ when: (m, p) => m === "DELETE" && p.endsWith("/r9"), status: 400 });
  const spfWaits = (await applyMailDns(env(two.d1), "c1", D, { now: NOW }))!;
  assert.deepEqual(at("z1", D).filter((x) => x.includes("spf1")), ["TXT v=spf1 a mx include:spf.mijndomeinhosting.nl -all", "TXT v=spf1 include:servers.mcsv.net ~all"], "both still the copied ones");
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["TXT v=DMARC1; p=quarantine"]);
  assert.equal(spfWaits.failed.length, 1);
  // The next run finishes the SPF
  await applyMailDns(env(two.d1), "c1", D, { now: NOW });
  assert.deepEqual(at("z1", D).filter((x) => x.includes("spf1")), ["TXT v=spf1 include:servers.mcsv.net ~all"]);
});

await test("RDAP: looked up once per domain; when it said nothing, again at most hourly during the first day, then never", async () => {
  resetNet();
  const { d1 } = freshDb();
  net.rdapTimeout = true;
  assert.equal(await knownRegisteredAt(d1, D, true, NOW), null);
  assert.equal(await knownRegisteredAt(d1, D, true, NOW + 30 * 60_000), null);
  assert.equal(net.rdap, 1, "not again within the hour");
  assert.equal(await knownRegisteredAt(d1, D, true, NOW + 2 * 3600_000), null);
  assert.equal(net.rdap, 2, "again after an hour");
  net.rdapTimeout = false;
  assert.equal(await knownRegisteredAt(d1, D, true, NOW + 4 * 3600_000), new Date(NOW - 13 * 3600_000).toISOString());
  assert.equal(net.rdap, 3);
  assert.equal(await knownRegisteredAt(d1, D, true, NOW + 6 * 3600_000), new Date(NOW - 13 * 3600_000).toISOString());
  assert.equal(net.rdap, 3, "known: never again");
  net.rdapTimeout = true;
  await knownRegisteredAt(d1, "late.example", true, NOW);
  net.rdapTimeout = false;
  assert.equal(await knownRegisteredAt(d1, "late.example", true, NOW + 30 * 3600_000), null, "past the first day: the age doesn't matter any more");
  assert.equal(net.rdap, 4);
});

await test("the old host's DMARC deleted, ours refused: the next run writes ours as strict (p=quarantine), not p=none", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  net.fail.push({ when: (m) => m === "POST", status: 400 });
  const first = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.equal(first.failed.length, 1);
  assert.deepEqual(at("z1", `_dmarc.${D}`), []);
  assert.equal((db.prepare(`SELECT dmarc_pending FROM mail_domain WHERE domain = ?`).get(D) as any).dmarc_pending, "v=DMARC1; p=quarantine");
  // Public DNS now shows no DMARC at all; the CNAME is gone from the zone
  const view = (await applyMailDns(env(d1), "c1", D, { now: NOW, write: false }))!;
  assert.equal(view.ask, `Fix the email records of ${D}.`);
  const second = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.deepEqual(second.fixed, [`create TXT _dmarc.${D} v=DMARC1; p=quarantine (the previous host's DMARC)`]);
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["TXT v=DMARC1; p=quarantine"]);
  const row = db.prepare(`SELECT dmarc_pending, dmarc_set_at FROM mail_domain WHERE domain = ?`).get(D) as any;
  assert.equal(row.dmarc_pending, null);
  assert.ok(row.dmarc_set_at);
});

await test("the old host's DMARC delete gone through without an answer: the value meant stays, retried within the hour; a DMARC of the founder's clears it", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  net.fail.push({ when: (m) => m === "DELETE", status: 0, done: true });
  const first = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.equal(first.failed.length, 1);
  assert.deepEqual(at("z1", `_dmarc.${D}`), [], "it went, though cf() heard nothing");
  assert.equal((db.prepare(`SELECT dmarc_pending FROM mail_domain WHERE domain = ?`).get(D) as any).dmarc_pending, "v=DMARC1; p=quarantine");
  // The hourly run picks it first, though it was checked just now
  net.cf = [];
  await mailDnsTick(env(d1), { now: NOW + 3600_000, all: true });
  assert.deepEqual(at("z1", `_dmarc.${D}`), ["TXT v=DMARC1; p=quarantine"]);
  assert.equal((db.prepare(`SELECT dmarc_pending FROM mail_domain WHERE domain = ?`).get(D) as any).dmarc_pending, null);
  // A value meant, but the founder put their own in meanwhile: cleared, never written over theirs
  db.prepare(`UPDATE mail_domain SET dmarc_pending = 'v=DMARC1; p=reject', dmarc_set_at = NULL WHERE domain = ?`).run(D);
  zones.z1.records = zones.z1.records.filter((r) => r.name !== `_dmarc.${D}`).concat([{ id: "f1", type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none; rua=mailto:me@letter.example" }]);
  const before = writes();
  await applyMailDns(env(d1), "c1", D, { now: NOW });
  assert.equal(writes(), before);
  assert.equal((db.prepare(`SELECT dmarc_pending FROM mail_domain WHERE domain = ?`).get(D) as any).dmarc_pending, null);
});

await test("the founder puts the old SPF back after we cleaned it: it stays", async () => {
  resetNet();
  const { d1 } = freshDb();
  await applyMailDns(env(d1), "c1", D, { now: NOW });
  const spf = zones.z1.records.find((r) => r.name === D && r.type === "TXT" && r.content.startsWith("v=spf1"))!;
  spf.content = SPF_OLD;
  const before = writes();
  const again = (await applyMailDns(env(d1), "c1", D, { now: NOW }))!;
  assert.equal(writes(), before);
  assert.equal(again.checks.find((c) => c.key === "spf")!.state, "done");
});

await test("the cron: a domain Cloudflare always refuses moves the cursor too, so the rest aren't held up", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  net.fail.push({ when: (m, p) => m === "GET" && p.includes("/zones/z1/"), status: 403 });
  await mailDnsTick(env(d1), { now: NOW, all: true });
  assert.ok((db.prepare(`SELECT mail_dns_checked_at FROM mail_domain WHERE domain = ?`).get(D) as any).mail_dns_checked_at, "checked, though it failed");
  net.cf = [];
  await mailDnsTick(env(d1), { now: NOW + 3600_000, all: true });
  assert.ok(!net.cf.some((c) => c.includes("/zones/z1/")), "not first in the queue again the next hour");
});

await test("the cron: just verified in our zones every 15 minutes; daily the longest unchecked first, a few a run, each once a day", async () => {
  resetNet();
  const { db, d1 } = freshDb();
  db.prepare(`UPDATE mail_domain SET verified_at = ?`).run(new Date(NOW - 3 * 3600_000).toISOString());
  assert.equal(await mailDnsTick(env(d1), { now: NOW }), 0);
  assert.deepEqual(net.cf, [], "not just verified: left for the daily run");
  db.prepare(`UPDATE mail_domain SET verified_at = ? WHERE domain = ?`).run(new Date(NOW - 10 * 60_000).toISOString(), D);
  assert.equal(await mailDnsTick(env(d1), { now: NOW }), 3);
  assert.equal(await mailDnsTick(env(d1), { now: NOW }), 0, "checked since its verification");
  net.cf = [];
  await mailDnsTick(env(d1), { now: NOW, all: true });
  assert.ok(net.cf.some((c) => c.includes("/zones/z2/")), "the granted zone, not checked yet");
  assert.ok(!net.cf.some((c) => c.includes("/zones/z1/")), "checked within the day: not again");
  assert.ok(!net.cf.some((c) => c.includes("/zones/z3/")), "another company's zone is never asked");
  assert.ok(MAIL_DNS_BATCH >= 5 && MAIL_DNS_BATCH <= 20);
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
