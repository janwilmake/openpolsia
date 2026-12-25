// The domain steps view's status shape (src/capabilities/domains/domain-progress.ts):
// one path per way a domain is set up (bought here, nameservers moved here,
// DNS at the founder's provider, a subdomain, a preview address, no own
// domain), each with its steps in order, each done, waiting (who, the one
// thing to do) or a problem; and when email may start by itself
// (mailStartOf): only where we add its records, never over mail that is
// elsewhere (MX), not on a domain's first day, not without the card, not
// when Resend's slots are full or another domain waits; each step's time;
// the view only on domainSteps. DNS and D1 faked.
// Run: node scripts/check.mjs domain-progress.
import { boughtSettling } from "../src/capabilities/domains/domain-setup";
import assert from "node:assert/strict";
import { domainProgress, hostState, mailStartOf, pathOf, platformProgress, type AddressFacts, type ProgressFacts } from "../src/capabilities/domains/domain-progress";
import { DOMAIN_URI, DOMAIN_VIEW_TOOLS } from "../src/mcp/domain-app";
import { judgeAddress, observedState } from "../src/capabilities/domains/domain-probe";
import { judgeTest, mailTestId, readAuth, showLatest } from "../src/capabilities/email/mail-test";
import { listedTools, resolveCall } from "../src/mcp/tool-surface";
import { readAppResource } from "../src/mcp/mcp-apps";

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

const NOW = Date.parse("2026-12-17T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const www = (more: Partial<AddressFacts> = {}): AddressFacts => ({ hostname: "www.example.com", app: "site", env: "production", live: false, ...more });
const facts = (more: Partial<ProgressFacts>): ProgressFacts => ({ domain: "example.com", addresses: [www()], zoneOurs: false, now: NOW, ...more });
const shape = (p: ReturnType<typeof domainProgress>) => p.steps.map((s) => `${s.key}:${s.state}:${s.who}`);
const mailOf = (p: ReturnType<typeof domainProgress>) => p.steps.find((s) => s.key === "mail")!;

await test("bought here: registration, website, email; the registrar's email that may come in the first 15 days (not at Openprovider); the renewal; all by us", () => {
  const reg = { state: "registered", registeredAt: ago(30), expiresAt: "2027-12-16T00:00:00Z", autoRenew: true, renewal: undefined };
  const settling = domainProgress(facts({ registration: reg, zoneOurs: true, addresses: [{ ...www(), hostname: "example.com", boughtHere: true, settling: "wait" }], mailStart: { kind: "ready" } }));
  assert.equal(settling.path, "bought");
  assert.deepEqual(shape(settling), ["registration:done:us", "site:waiting:us", "mail:waiting:founder"]);
  assert.match(settling.steps[0].todo, /Until 2027-12-16, renews by itself/);
  assert.match(settling.steps[0].note!, /Cloudflare may email you a link .*If you get one, click it by 2026-12-31, or the domain is suspended\. No email\? Then usually nothing is needed/);
  // At Openprovider: what its own registry may ask, never Cloudflare's email
  const noteAt = (domain: string, days: number) => {
    const p = domainProgress(facts({ domain, addresses: [www({ hostname: domain, boughtHere: true })], registration: { ...reg, registeredAt: ago(24 * days) }, zoneOurs: true }));
    assert.equal(p.steps[0].key, "registration", domain);
    return p.steps[0].note;
  };
  assert.match(noteAt("example.se", 1)!, /email to confirm their address: they click it within 14 days, or the domain is suspended/);
  assert.match(noteAt("example.de", 29)!, /DENIC may want proof .* we email you then, answer within 30 days/);
  assert.equal(noteAt("example.de", 31), undefined, "only the first weeks");
  assert.equal(noteAt("example.nl", 1), undefined, "a .nl: its registry asks nothing");
  assert.equal(settling.waitingOn, "Waiting on us: website");
  // Ready: the founder's AI starts it (setupDomain connect does by itself); no promise of "by itself" here
  assert.equal(mailOf(settling).ask, "Set up email on example.com.");
  assert.doesNotMatch(mailOf(settling).todo, /by itself/);
  assert.ok(Date.parse(settling.checkedAt!) === NOW, "when it was read");
  // Late or stopped: a problem on our side, the status says why
  const late = domainProgress(facts({ registration: reg, zoneOurs: true, addresses: [{ ...www(), hostname: "example.com", boughtHere: true, settling: "late", status: "isn't live yet, 48 hours after" }] }));
  assert.equal(late.steps[1].state, "problem");
  assert.match(late.steps[1].todo, /48 hours/);
  // Live, mail verified: all set
  const done = domainProgress(
    facts({
      registration: { ...reg, registeredAt: ago(24 * 40) },
      zoneOurs: true,
      addresses: [{ ...www(), hostname: "example.com", live: true, boughtHere: true }],
      mail: { domain: "example.com", address: "hello@example.com", status: "verified", receiving: true, records: [], test: { state: "passed", at: ago(1) } }
    })
  );
  assert.equal(done.done, true);
  assert.equal(done.waitingOn, "All set");
  assert.equal(done.steps[0].note, undefined, "no reminder after 15 days");
  assert.equal(done.steps[1].address, "https://example.com");
  assert.equal(mailOf(done).todo, "hello@example.com: sends and receives; test passed");
  // Still being registered
  assert.deepEqual(shape(domainProgress(facts({ registration: { ...reg, state: "registering" }, addresses: [] })))[0], "registration:waiting:us");
});

await test("bought here, was live and stopped: Cloudflare's link only if it sent one; a country ending says what its own registry asks", () => {
  assert.match(boughtSettling("www.example.com", ago(1), true, NOW), /If Cloudflare emailed the registrant a link .* and it wasn't clicked, the domain is suspended: that link brings it back/);
  const nl = boughtSettling("www.example.nl", ago(1), true, NOW);
  assert.match(nl, /got no answer\. Look for an email about it\. Otherwise email/);
  const se = boughtSettling("www.example.se", ago(1), true, NOW);
  assert.match(se, /they click it within 14 days, or the domain is suspended/);
  const de = boughtSettling("example.de", ago(1), true, NOW);
  assert.match(de, /we email you then, answer within 30 days/);
  assert.doesNotMatch(de, /Look for an email/, "for .de the email is ours");
  for (const s of [nl, se, de]) assert.doesNotMatch(s, /Cloudflare/);
});

await test("nameservers moved here: the two nameservers for the founder, then the website (their AI adds a record here), then email", () => {
  const pending = domainProgress(facts({ dnsMove: { state: "pending", nameServers: ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"] }, mailStart: { kind: "wait" } }));
  assert.equal(pending.path, "moved");
  assert.deepEqual(shape(pending), ["nameservers:waiting:founder", "site:waiting:founder", "mail:waiting:us"]);
  assert.deepEqual(pending.steps[0].nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"]);
  assert.equal(pending.steps[1].todo, "Waits for the nameservers");
  assert.equal(mailOf(pending).todo, "After the nameservers");
  assert.equal(pending.waitingOn, "Waiting on you: nameservers");
  // Active: the record is the AI's, then the certificate
  const active = domainProgress(facts({ dnsMove: { state: "active", nameServers: [] }, zoneOurs: true, addresses: [www({ dnsHere: true, hereDone: false })], mailStart: { kind: "ready" } }));
  assert.deepEqual(shape(active), ["nameservers:done:us", "site:waiting:us", "mail:waiting:founder"]);
  assert.match(active.steps[1].todo, /setupDomain addRecord/);
  assert.equal(active.steps[1].ask, "Add the DNS record for www.example.com.");
  const cert = domainProgress(facts({ dnsMove: { state: "active", nameServers: [] }, zoneOurs: true, addresses: [www({ dnsHere: true, hereDone: true })] }));
  assert.match(cert.steps[1].todo, /Secure connection/);
  // Moved, nothing connected yet: the founder asks their AI
  const bare = domainProgress(facts({ dnsMove: { state: "active", nameServers: [] }, zoneOurs: true, addresses: [] }));
  assert.equal(bare.steps[1].ask, "Connect example.com to my website.");
  // Email waiting in our zone: we added its records, the provider checks
  const pendingMail = (since: string) => ({ domain: "example.com", address: "hello@example.com", status: "pending" as const, receiving: false, records: [{ type: "TXT", name: "resend._domainkey", value: "p=x", ok: false }, { type: "MX", name: "send", value: "feedback", ok: true }], since });
  const mail = domainProgress(facts({ zoneOurs: true, dnsMove: { state: "active", nameServers: [] }, mail: pendingMail(ago(0.2)) }));
  assert.equal(mailOf(mail).who, "us");
  assert.equal(mailOf(mail).records, undefined, "no records for the founder");
  // An hour on, one still not verified: something at its name was left alone; the record is the founder's choice
  const stuck = mailOf(domainProgress(facts({ zoneOurs: true, dnsMove: { state: "active", nameServers: [] }, mail: pendingMail(ago(2)) })));
  assert.equal(stuck.who, "founder");
  assert.match(stuck.todo, /Yours to choose/);
  assert.deepEqual(stuck.records?.map((r) => r.name), ["resend._domainkey"]);
});

await test("DNS at the founder's provider: the records with their state and copy values, the certificate, email as their choice (one click), its records theirs", () => {
  const rows = [
    { type: "CNAME", name: "www", value: "fallback.openpolsia.com", ok: true },
    { type: "ALIAS", name: "@", value: "fallback.openpolsia.com", ok: false }
  ];
  const p = domainProgress(facts({ addresses: [www({ records: rows, provider: "Namecheap", connectWithCloudflare: undefined })], mailStart: { kind: "wait" } }));
  assert.equal(p.path, "dns");
  assert.deepEqual(shape(p), ["records:waiting:founder", "site:waiting:founder", "mail:waiting:us"]);
  assert.equal(p.steps[0].todo, "Add these records at Namecheap");
  assert.deepEqual(p.steps[0].records, rows);
  // A problem the diagnosis found: why, the rows still there
  const bad = domainProgress(facts({ addresses: [www({ records: rows, problem: "www has an A record too: delete it" })] }));
  assert.equal(bad.steps[0].state, "problem");
  assert.match(bad.steps[0].todo, /delete it/);
  // Records right: the certificate is ours
  const cert = domainProgress(facts({ addresses: [www({ records: rows.map((r) => ({ ...r, ok: true })), recordOk: true })], mailStart: { kind: "offer" } }));
  assert.deepEqual(shape(cert), ["records:done:founder", "site:waiting:us", "mail:waiting:founder"]);
  assert.equal(mailOf(cert).ask, "Set up email on example.com.", "never by itself at their provider: the founder asks");
  // Email set up: its records for the founder, with their state and the Cloudflare link
  const mail = domainProgress(
    facts({
      addresses: [www({ live: true })],
      mail: { domain: "example.com", address: "hello@example.com", status: "pending", receiving: true, records: [{ type: "MX", name: "@", value: "inbound-smtp.resend.com", priority: 10, ok: false }], connectWithCloudflare: "https://openpolsia.com/x" }
    })
  );
  assert.deepEqual(shape(mail), ["records:done:founder", "site:done:us", "mail:waiting:founder"]);
  assert.equal(mailOf(mail).records![0].priority, 10);
  assert.equal(mailOf(mail).link, "https://openpolsia.com/x");
  assert.equal(mailOf(mail).ask, undefined);
});

await test("mail elsewhere (MX): not done (email is done only when it sends and receives here), it stays there, sending from here too is the founder's ask; paused, failed, the card, the first day, Resend full", () => {
  const live = { addresses: [www({ live: true })], zoneOurs: true, dnsMove: { state: "active", nameServers: [] } };
  const withMx = domainProgress(facts({ ...live, mailStart: { kind: "mx", mx: ["aspmx.l.google.com"] } }));
  const mx = mailOf(withMx);
  assert.equal(mx.state, "waiting");
  assert.equal(mx.who, "founder");
  assert.equal(mx.todo, "Mail goes to aspmx.l.google.com; nothing sends from it here yet");
  assert.equal(mx.ask, "Also send email from example.com here.");
  assert.equal(withMx.done, false);
  const later = mailOf(domainProgress(facts({ ...live, mailStart: { kind: "later", at: "2026-12-18 14:00 UTC" } })));
  assert.match(later.todo, /^From 2026-12-18 14:00 UTC: ask your AI/);
  assert.equal(later.who, "founder");
  assert.match(mailOf(domainProgress(facts({ ...live, mailStart: { kind: "card" } }))).todo, /Needs a saved card/);
  assert.equal(mailOf(domainProgress(facts({ ...live, mailStart: { kind: "unavailable", why: "temporarily unavailable" } }))).state, "problem");
  const paused = mailOf(domainProgress(facts({ ...live, mail: { domain: "example.com", address: "a@example.com", status: "paused", receiving: true, records: [] } })));
  assert.equal(paused.state, "problem");
  const failedMail = mailOf(domainProgress(facts({ ...live, mail: { domain: "example.com", address: "a@example.com", status: "failed", receiving: false, records: [] } })));
  assert.equal(failedMail.ask, "Set up email on example.com.");
});

await test("a subdomain and a preview: records and the address, no email step; no own domain: the company's addresses here, all done, then an own domain", () => {
  const sub = domainProgress(facts({ domain: "example.com", addresses: [www({ hostname: "shop.example.com", app: "shop", records: [{ type: "CNAME", name: "shop", value: "fallback.openpolsia.com", ok: false }] })] }));
  assert.equal(sub.path, "subdomain");
  assert.deepEqual(shape(sub), ["records:waiting:founder", "site:waiting:founder"]);
  assert.equal(sub.steps[1].name, "App shop");
  // A subdomain in a zone here: its record is ours
  const here = domainProgress(facts({ zoneOurs: true, addresses: [www({ hostname: "shop.example.com", app: "shop", dnsHere: true, hereDone: true })] }));
  assert.equal(here.path, "subdomain");
  assert.deepEqual(shape(here), ["records:done:us", "site:waiting:us"]);
  const preview = domainProgress(facts({ addresses: [{ hostname: "test.example.com", app: "site", env: "preview", live: true }] }));
  assert.equal(preview.path, "preview");
  assert.deepEqual(shape(preview), ["records:done:founder", "site:done:us"]);
  assert.equal(preview.steps[1].name, "Preview");
  // A website on the domain and a preview next to it: the website's steps, the preview listed
  const both = domainProgress(facts({ addresses: [{ hostname: "preview.example.com", app: "site", env: "preview", live: false }, www({ live: true })] }));
  assert.equal(both.path, "dns");
  assert.deepEqual(both.others, [{ hostname: "preview.example.com", app: "site", live: false }]);
  const platform = platformProgress({ website: "https://acme.firmkit.cloud", mail: "acme@firmkit.cloud" });
  assert.equal(platform.path, "platform");
  assert.equal(platform.done, true);
  assert.deepEqual(shape(platform), ["site:done:us", "mail:done:us"]);
  assert.equal(platform.steps[1].address, "acme@firmkit.cloud");
  assert.match(platform.next!, /Your own domain/);
  assert.equal(platformProgress({ website: null, mail: "acme@firmkit.cloud" }).steps[0].state, "waiting");
});

await test("the path from what the code knows: bought beats moved, a zone here without a move, a subdomain of a bought zone stays a subdomain", () => {
  assert.equal(pathOf(facts({ registration: { state: "registered", registeredAt: null, expiresAt: null, autoRenew: null }, zoneOurs: true })), "bought");
  assert.equal(pathOf(facts({ zoneOurs: true })), "moved");
  assert.equal(pathOf(facts({ addresses: [www({ dnsHere: true })] })), "moved");
  assert.equal(pathOf(facts({ zoneOurs: true, registration: { state: "registered", registeredAt: null, expiresAt: null, autoRenew: null }, addresses: [www({ hostname: "shop.example.com" })] })), "subdomain");
  assert.equal(pathOf(facts({})), "dns");
});

// ---------- mailStartOf, with DNS and D1 faked ----------

let mx: string[] | null = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const u = new URL(String((input as Request).url ?? input));
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") {
    if (mx === null) return new Response("down", { status: 502 });
    const name = u.searchParams.get("name")!;
    return Response.json({ Status: 0, Answer: mx.map((h) => ({ name, type: 15, data: h === "." ? "0 ." : `10 ${h}.` })) });
  }
  throw new Error("unexpected fetch: " + u.hostname);
}) as typeof fetch;

/** D1 answers: the saved card (paid or not), Resend's slots in use, a waiting domain, the company's email domains */
function envWith(o: { paid?: boolean; used?: number; waiting?: string | null; mine?: number }): any {
  const first = async (sql: string) => {
    if (/FROM wallet WHERE user_id/.test(sql)) return o.paid ? { auto_on: 1, payment_method_id: "pm_1", card_label: "visa 4242" } : null;
    if (/m\.status = 'pending'/.test(sql)) return o.waiting ? { domain: o.waiting } : null;
    if (/FROM mail_domain WHERE company_id/.test(sql)) return { n: o.mine ?? 0 };
    if (/COUNT/i.test(sql)) return { n: o.used ?? 0 };
    return null;
  };
  const stmt = (sql: string): any => ({ bind: () => stmt(sql), first: () => first(sql), all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) });
  return { DB: { prepare: stmt, batch: async () => [] }, RESEND_API_KEY: "re_test", RESEND_DOMAIN_LIMIT: "10" };
}
const start = (env: any, more: Partial<Parameters<typeof mailStartOf>[1]> = {}) =>
  mailStartOf(env, { companyId: "c1", ownerId: "u1", domain: "example.com", path: "moved", zoneActive: true, now: NOW, ...more });

await test("mailStartOf: ready only in a zone of ours that is active, without MX, after the first day, with the card, a free slot and nothing else waiting", async () => {
  mx = [];
  assert.deepEqual(await start(envWith({ paid: true })), { kind: "ready" });
  // Existing mail elsewhere: never touched, the founder chooses
  mx = ["aspmx.l.google.com"];
  assert.deepEqual(await start(envWith({ paid: true })), { kind: "mx", mx: ["aspmx.l.google.com"] });
  // DNS without a clear answer: left alone
  mx = null;
  assert.deepEqual(await start(envWith({ paid: true })), { kind: "wait" });
  mx = [];
  assert.deepEqual(await start(envWith({ paid: true }), { zoneActive: false }), { kind: "wait" }, "nameservers not set yet");
  assert.deepEqual(await start(envWith({ paid: true }), { path: "bought", registeredAt: ago(2) }), { kind: "later", at: "2026-12-18 12:00 UTC" });
  assert.deepEqual(await start(envWith({ paid: true }), { path: "bought", registeredAt: ago(27) }), { kind: "ready" });
  assert.deepEqual(await start(envWith({ paid: false })), { kind: "card" });
  const waiting = await start(envWith({ paid: true, waiting: "other.com" }));
  assert.equal(waiting.kind, "unavailable");
  assert.doesNotMatch(JSON.stringify(waiting), /other\.com/, "another company's domain isn't named");
  assert.equal((await start(envWith({ paid: true, mine: 3 }))).kind, "unavailable", "the company's cap");
  // A null MX ("0 ."): no mail anywhere, so not mail elsewhere
  mx = ["."];
  assert.deepEqual(await start(envWith({ paid: true })), { kind: "ready" });
  mx = [];
  assert.equal((await start({ ...envWith({ paid: true }), RESEND_API_KEY: "" })).kind, "unavailable");
  // At the founder's provider: never by itself, after the website's records
  assert.deepEqual(await start(envWith({ paid: true }), { path: "dns", zoneActive: false, siteRecordsDone: false }), { kind: "wait" });
  assert.deepEqual(await start(envWith({ paid: true }), { path: "dns", zoneActive: false, siteRecordsDone: true }), { kind: "offer" });
  mx = ["mx.other.example"];
  assert.equal((await start(envWith({ paid: true }), { path: "dns", zoneActive: false, siteRecordsDone: true })).kind, "mx");
  mx = [];
});

await test("the website is done only when every address is live: the bare domain's certificate keeps it open, with the reason, the address and when it started; both live: done", () => {
  const live = { status: "active", ssl_status: "active", cf_id: "cf1", verified_at: ago(1), created_at: ago(2), active_at: ago(1) };
  const www2 = hostState({ hostname: "www.example.com", ...live });
  assert.deepEqual(www2, { hostname: "www.example.com", state: "done", kind: "live", todo: "live", since: ago(1) });
  const cert = hostState({ hostname: "example.com", status: "active", ssl_status: "pending_validation", cf_id: "cf2", verified_at: ago(1), created_at: "2026-12-17T00:09:00Z", active_at: null });
  assert.equal(cert.kind, "certificate");
  assert.equal(cert.todo, "certificate being issued (usually 1–5 min), started 00:09 UTC");
  const moved = { dnsMove: { state: "active", nameServers: [] }, zoneOurs: true, mail: { domain: "example.com", address: "hello@example.com", status: "verified" as const, receiving: true, records: [], test: { state: "passed" as const } } };
  const waiting = domainProgress(facts({ ...moved, addresses: [www({ live: true, hosts: [www2, cert] })] }));
  const site = waiting.steps.find((x) => x.key === "site")!;
  assert.equal(site.state, "waiting");
  assert.equal(site.who, "us");
  assert.equal(site.todo, "https://www.example.com is live; example.com: certificate being issued (usually 1–5 min), started 00:09 UTC");
  assert.deepEqual(site.addresses!.map((a) => [a.hostname, a.state]), [["www.example.com", "done"], ["example.com", "waiting"]]);
  assert.equal(waiting.done, false);
  assert.equal(waiting.waitingOn, "Waiting on us: certificate for example.com");
  // Not pointed here yet, and failed with Cloudflare's error
  const dns = hostState({ hostname: "example.com", status: "pending", ssl_status: "initializing", cf_id: null, verified_at: null, created_at: "2026-12-17T00:09:00Z" });
  assert.equal(dns.todo, "waiting for DNS to point here, started 00:09 UTC");
  assert.equal(domainProgress(facts({ ...moved, addresses: [www({ live: true, hosts: [www2, dns] })] })).waitingOn, "Waiting on us: DNS for example.com");
  const failed = hostState({ hostname: "example.com", status: "active", ssl_status: "validation_timed_out", cf_id: "cf2", verification: JSON.stringify({ errors: ["CAA record blocks issuance"] }), created_at: ago(30) });
  assert.equal(failed.state, "problem");
  assert.equal(failed.todo, "certificate failed (validation timed out): CAA record blocks issuance");
  const broken = domainProgress(facts({ ...moved, addresses: [www({ live: true, hosts: [www2, failed] })] }));
  assert.equal(broken.steps.find((x) => x.key === "site")!.state, "problem");
  assert.equal(broken.waitingOn, "Problem: example.com");
  // Both live: done, all set
  const both = domainProgress(facts({ ...moved, addresses: [www({ live: true, hosts: [www2, { ...www2, hostname: "example.com" }] })] }));
  assert.equal(both.steps.find((x) => x.key === "site")!.state, "done");
  assert.equal(both.waitingOn, "All set");
});

await test("the founder's own DNS: www live, the bare domain waiting for its record there waits on the founder, with the record to add (not on us, never ok because www is live)", () => {
  const live = hostState({ hostname: "www.example.com", status: "active", ssl_status: "active", cf_id: "cf1", created_at: ago(2), active_at: ago(1) });
  const bare = hostState({ hostname: "example.com", status: "pending", ssl_status: "initializing", cf_id: "cf2", created_at: "2026-12-17T00:09:00Z" });
  const apex = [{ type: "CNAME", name: "@", value: "fallback.openpolsia.com", ok: null }];
  const p = domainProgress(facts({ addresses: [www({ live: true, provider: "TransIP", hosts: [live, bare], bareRecords: apex, bareHowTo: "At TransIP: a CNAME at @ (CNAME flattening)" })] }));
  assert.equal(p.path, "dns");
  const records = p.steps.find((x) => x.key === "records")!;
  assert.deepEqual([records.state, records.who, records.todo, records.note], ["waiting", "founder", "example.com: add this record at the domain's provider", "At TransIP: a CNAME at @ (CNAME flattening)"]);
  assert.deepEqual(records.records, apex);
  const site = p.steps.find((x) => x.key === "site")!;
  assert.deepEqual([site.state, site.who], ["waiting", "founder"]);
  assert.equal(p.waitingOn, "Waiting on you: dns records");
  // Its record seen, the certificate being made: ours again
  const cert = hostState({ hostname: "example.com", status: "active", ssl_status: "pending_validation", cf_id: "cf2", created_at: ago(1) });
  const next = domainProgress(facts({ addresses: [www({ live: true, hosts: [live, cert], bareRecords: apex })] }));
  assert.equal(next.steps.find((x) => x.key === "records")!.state, "done");
  assert.equal(next.steps.find((x) => x.key === "site")!.who, "us");
});

await test("the founder's own DNS with an old record on the bare domain (parking, the old site): a problem that is theirs, with the record to put in its place", () => {
  const live = hostState({ hostname: "www.example.com", status: "active", ssl_status: "active", cf_id: "cf1", created_at: ago(2), active_at: ago(1) });
  // The probe: public DNS shows the old A record, no zone of ours to compare with
  const oldA = { cname: null, a: ["1.2.3.4"], aaaa: [], ttl: 3600, servfail: false };
  const seen = judgeAddress({ hostname: "example.com", cloudflare: oldA, google: oldA, zone: null, ours: { a: ["104.16.1.1"], aaaa: [] }, cf: { status: "pending", ssl: "initializing" }, cfAsked: true, https: null, now: NOW });
  assert.deepEqual([seen.dns.verdict, seen.state], ["wrong", "problem"]);
  // ... as the steps get it: still a DNS matter (not "failed"), so the founder rules apply
  const bare = hostState({ hostname: "example.com", status: "pending", ssl_status: "initializing", cf_id: "cf2", created_at: ago(1) });
  const old = observedState(bare, seen);
  assert.deepEqual([old.kind, old.state, old.todo], ["dns", "problem", "DNS points to 1.2.3.4, not here"]);
  const apex = [{ type: "CNAME", name: "@", value: "fallback.openpolsia.com", ok: null }];
  const p = domainProgress(facts({ addresses: [www({ live: true, hosts: [live, old], bareRecords: apex })] }));
  const records = p.steps.find((x) => x.key === "records")!;
  assert.deepEqual([records.state, records.who, records.todo], ["problem", "founder", "example.com: DNS points to 1.2.3.4, not here; replace it with this record at the domain's provider"]);
  assert.deepEqual(records.records, apex);
  assert.equal(p.steps.find((x) => x.key === "site")!.who, "founder");
  assert.equal(p.waitingOn, "Problem: dns records");
});

await test("email is done only when it sends and receives here: receiving asked for and coming is ours (minutes); mail going elsewhere is open, with where it goes", () => {
  const base = { addresses: [www({ live: true })], zoneOurs: true, dnsMove: { state: "active", nameServers: [] } };
  const mail = { domain: "example.com", address: "hello@example.com", status: "verified" as const, records: [] };
  // Sends and receives, by the mail provider's word: not done until a round trip passed
  const untested = mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: true } })));
  assert.deepEqual([untested.state, untested.who, untested.todo, untested.ask], ["waiting", "founder", "hello@example.com: sends and receives; not tested yet", "Test email on example.com."]);
  assert.deepEqual([mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: true, test: { state: "pending" } } }))).state, mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: true, test: { state: "pending" } } }))).who], ["waiting", "us"]);
  const failed = mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: true, test: { state: "failed", why: "arrived, but DMARC fail" } } })));
  assert.deepEqual([failed.state, failed.todo, failed.ask], ["problem", "Test failed: arrived, but DMARC fail", "Test email on example.com again."]);
  assert.equal(mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: true, test: { state: "passed" } } }))).state, "done");
  const coming = mailOf(domainProgress(facts({ ...base, mail: { ...mail, receiving: false, receivingPlanned: true } })));
  assert.deepEqual([coming.state, coming.who], ["waiting", "us"]);
  const elsewhere = domainProgress(facts({ ...base, mail: { ...mail, receiving: false, mx: ["aspmx.l.google.com"] } }));
  assert.deepEqual([mailOf(elsewhere).state, mailOf(elsewhere).who], ["waiting", "founder"]);
  assert.equal(mailOf(elsewhere).todo, "hello@example.com: sends; mail to it still goes to aspmx.l.google.com");
  assert.equal(elsewhere.done, false);
  assert.equal(elsewhere.waitingOn, "Waiting on you: email");
});

await test("the probe: done only when seen working; a certificate being made is waiting with the reason and when it started; DNS still cached (our zone has the record) isn't a wrong record; a wrong record and a failed certificate are problems; our own network's 522 goes by Cloudflare", () => {
  const ours = { a: ["104.16.1.1"], aaaa: [] };
  const toUs = { cname: "fallback.openpolsia.com", a: ["104.16.1.1"], aaaa: [], ttl: 300, servfail: false };
  const old = { cname: null, a: ["198.51.100.7"], aaaa: [], ttl: 3600, servfail: false };
  const now = Date.parse("2026-12-18T00:12:00Z");
  const base = { hostname: "example.com", cloudflare: toUs, google: toUs, zone: ["CNAME fallback.openpolsia.com"], ours, startedAt: "2026-12-18T00:09:00Z", now };
  const live = { status: "active", ssl: "active", errors: [] };
  // Both seen working: done
  const done = judgeAddress({ ...base, cf: live, https: { ok: true, hops: [{ url: "https://example.com/", status: 301, location: "https://www.example.com/" }, { url: "https://www.example.com/", status: 200 }] } });
  assert.deepEqual([done.state, done.todo], ["done", "live: 301 to https://www.example.com/"]);
  // From our own network the hostname answers 522: Cloudflare's word counts
  assert.equal(judgeAddress({ ...base, cf: live, https: { ok: false, hops: [{ url: "https://example.com/", status: 522 }], ourNetwork: true } }).state, "done");
  // The bare domain's certificate still being made: waiting, why, since when, look again in a minute
  const cert = judgeAddress({ ...base, cf: { status: "active", ssl: "pending_validation" }, https: { ok: false, hops: [], error: "TLS handshake failed" } });
  assert.deepEqual([cert.state, cert.todo, cert.retryAfter, cert.certificate.state], ["waiting", "certificate being issued (usually 1–5 min), started 00:09 UTC", 60, "pending"]);
  // Our zone has the record, public resolvers still the old one: cache, until its TTL
  const cache = judgeAddress({ ...base, cloudflare: old, google: old, cf: { status: "pending", ssl: "pending_validation" }, https: null });
  assert.equal(cache.dns.verdict, "cache");
  assert.equal(cache.state, "waiting");
  assert.equal(cache.todo, "DNS changed; public resolvers still show 198.51.100.7 (cached up to 3600 s)");
  assert.equal(cache.retryAfter, 3600);
  // The zone itself is wrong (or isn't ours): a wrong record, a problem
  const wrong = judgeAddress({ ...base, cloudflare: old, google: old, zone: ["A 198.51.100.7"], cf: { status: "pending" }, https: null });
  assert.deepEqual([wrong.dns.verdict, wrong.state, wrong.todo], ["wrong", "problem", "DNS points to 198.51.100.7, not here (the zone has A 198.51.100.7)"]);
  assert.equal(judgeAddress({ ...base, cloudflare: old, google: old, zone: null, cf: null, https: null }).dns.verdict, "wrong");
  // No record yet at the founder's provider
  const none = judgeAddress({ ...base, cloudflare: { ...old, a: [] }, google: { ...old, a: [] }, zone: null, cf: null, https: null });
  assert.deepEqual([none.dns.verdict, none.state, none.todo], ["none", "waiting", "no DNS record yet (at the domain's provider)"]);
  // A failed certificate, with Cloudflare's error
  const failed = judgeAddress({ ...base, cf: { status: "active", ssl: "validation_timed_out", errors: ["CAA record blocks issuance"] }, https: null });
  assert.deepEqual([failed.state, failed.todo], ["problem", "certificate failed (validation timed out): CAA record blocks issuance"]);
  // Cloudflare's API didn't answer and our own hostname answers 522 here: not seen either way (the stored state stands)
  const blind = judgeAddress({ ...base, cf: null, https: { ok: false, hops: [{ url: "https://example.com/", status: 522 }], ourNetwork: true } });
  assert.deepEqual([blind.state, blind.todo, blind.certificate.state], ["waiting", "no certificate requested yet", "unknown"], "no certificate at Cloudflare: nothing was asked");
  assert.equal(judgeAddress({ ...base, cf: null, cfAsked: true, https: { ok: false, hops: [{ url: "https://example.com/", status: 522 }], ourNetwork: true } }).todo, "Cloudflare's status couldn't be read just now");
  // "*" through a random name: pointed here (or a proxied catch-all) and answered by our network: live
  const star = judgeAddress({ ...base, hostname: "check-1a2b3c4d.example.com", zone: null, cf: null, anyName: true, https: { ok: false, hops: [{ url: "https://check-1a2b3c4d.example.com/", status: 522 }], ourNetwork: true } });
  assert.deepEqual([star.state, star.todo], ["done", "live (any name answers on our network)"]);
  const proxied = { cname: null, a: ["104.21.5.5"], aaaa: [], ttl: 300, servfail: false };
  assert.equal(judgeAddress({ ...base, hostname: "check-1a2b3c4d.example.com", cloudflare: proxied, google: proxied, zone: null, cf: null, anyName: true, https: { ok: false, hops: [{ url: "x", status: 522 }], ourNetwork: true } }).state, "done");
  // Live at Cloudflare, but HTTPS answers an error from elsewhere
  assert.deepEqual([judgeAddress({ ...base, cf: live, https: { ok: false, hops: [{ url: "https://example.com/", status: 503 }] } }).state], ["problem"]);
});

await test("the email round trip: the test inbox's address, our MX's SPF, DKIM and DMARC (aligned with the From domain), and the verdict of both mails", () => {
  const id = "abcdefghij0123456789";
  assert.equal(mailTestId(`mailtest.${id}@firmkit.cloud`), id);
  assert.equal(mailTestId(`mailtest.${id}@example.com`), null, "only our company mail domains");
  assert.equal(mailTestId(`mailtest.short@firmkit.cloud`), null);
  const ar = `mx.cloudflare.net; dkim=pass header.d=example.com header.s=resend header.b=abc; spf=pass (mx.cloudflare.net: domain of bounce@send.example.com) smtp.mailfrom=send.example.com; dmarc=pass header.from=example.com policy.dmarc=none`;
  assert.deepEqual(readAuth(ar, "example.com"), { spf: "pass", dkim: "pass", dmarc: "pass", aligned: true, passed: true });
  // Signed by someone else, DMARC failing: not passed
  const bad = readAuth("mx.cloudflare.net; dkim=pass header.d=resend.dev; spf=softfail smtp.mailfrom=other.net; dmarc=fail header.from=example.com", "example.com");
  assert.deepEqual(bad, { spf: "softfail", dkim: "pass", dmarc: "fail", aligned: false, passed: false });
  assert.equal(readAuth("evil.example; dmarc=pass header.from=example.com", "example.com"), null, "only our MX's results count");
  const row = { id, domain: "example.com", address: "hello@example.com", created_at: "2026-12-18T00:00:00Z", out_error: null, out_at: null, out_result: null, in_error: null };
  const at = (m: number) => Date.parse("2026-12-18T00:00:00Z") + m * 60_000;
  assert.equal(judgeTest(row, false, at(1), "example.com").state, "pending");
  const passed = judgeTest({ ...row, out_at: "2026-12-18T00:01:00Z", out_result: JSON.stringify(readAuth(ar, "example.com")) }, true, at(2), "example.com");
  assert.equal(passed.state, "passed");
  const lost = judgeTest(row, false, at(11), "example.com", ["aspmx.l.google.com"]);
  assert.equal(lost.state, "failed");
  assert.equal(lost.out!.why, "never arrived at our test inbox (10 minutes)");
  assert.equal(lost.in!.why, "mail to hello@example.com didn't reach the company's inbox: its MX points to aspmx.l.google.com");
  // Asking for the result at minute 4 shows the running test, sends nothing; a result is shown until asked again
  assert.equal(judgeTest(row, false, at(4), "example.com").state, "pending");
  assert.equal(showLatest("pending", 4 * 60_000, false), true);
  assert.equal(showLatest("pending", 4 * 60_000, true), true, "never a second test while one runs");
  assert.equal(showLatest("passed", 60 * 60_000, false), true);
  assert.equal(showLatest("failed", 60 * 60_000, true), false, "again: true after a result runs a new one");
  assert.equal(showLatest("failed", 60_000, true), true, "but never twice within 3 minutes");
  // A rule of the address kept it from the inbox: it arrived, and the answer says where it went
  const sent = { ...row, out_at: "2026-12-18T00:01:00Z", out_result: JSON.stringify(readAuth(ar, "example.com")) };
  for (const [where, says] of [["the app site", "it goes to the app site"], ["dropped by its rule", "dropped by its rule"]]) {
    const ruled = judgeTest({ ...sent, in_where: where }, false, at(11), "example.com");
    assert.deepEqual([ruled.state, ruled.in!.note], ["passed", `mail to hello@example.com arrives, but not in the company's inbox: ${says}`]);
  }
  assert.equal(judgeTest({ ...sent, in_where: null }, false, at(11), "example.com").state, "failed", "no rule took it: lost");
  const dmarc = judgeTest({ ...row, out_result: JSON.stringify(bad) }, true, at(2), "example.com");
  assert.deepEqual([dmarc.state, dmarc.out!.why], ["failed", "arrived, but DMARC fail"]);
});

await test("each step's time, where known: done, when it was done; otherwise when it started (the view's hover); none made up", () => {
  const reg = { state: "registered", registeredAt: ago(30), expiresAt: "2027-12-16T00:00:00Z", autoRenew: true };
  const bought = domainProgress(
    facts({
      registration: reg,
      zoneOurs: true,
      addresses: [{ ...www(), hostname: "example.com", live: true, boughtHere: true, since: ago(31), liveSince: ago(29) }],
      mail: { domain: "example.com", address: "hello@example.com", status: "pending", receiving: true, records: [], since: ago(2) }
    })
  );
  assert.deepEqual(bought.steps.map((s) => [s.key, s.since]), [["registration", ago(30)], ["site", ago(29)], ["mail", ago(2)]]);
  const moved = domainProgress(facts({ dnsMove: { state: "pending", nameServers: ["a.ns", "b.ns"], since: ago(5), activeSince: null }, addresses: [www({ since: ago(4) })], mailStart: { kind: "wait" } }));
  assert.deepEqual(moved.steps.map((s) => [s.key, s.since]), [["nameservers", ago(5)], ["site", ago(4)], ["mail", undefined]]);
  const verified = domainProgress(facts({ dnsMove: { state: "active", nameServers: [], since: ago(50), activeSince: ago(48) }, zoneOurs: true, addresses: [www({ live: true, liveSince: ago(47) })], mail: { domain: "example.com", address: "hello@example.com", status: "verified", receiving: true, records: [], since: ago(46), verifiedAt: ago(45), test: { state: "passed", at: ago(44) } } }));
  // The timeline: what happened, oldest first
  assert.deepEqual(verified.timeline!.map((e) => e.text), ["nameserver move started", "nameservers active", "www.example.com live", "email set up", "email verified", "mail test passed"]);
  assert.deepEqual(verified.steps.map((s) => s.since), [ago(48), ago(47), ago(45)]);
  // Without times in the facts: no since at all
  assert.ok(domainProgress(facts({ mailStart: { kind: "offer" } })).steps.every((s) => !("since" in s)));
});

await test("the view: only domainSteps carries it in tools/list (a host shows a tool's view on every answer: setupDomain's records and domainStatus' prices have no steps); domainStatus steps still reaches it; its HTML is served at its URI", () => {
  assert.deepEqual([...DOMAIN_VIEW_TOOLS], ["domainSteps"]);
  assert.equal(DOMAIN_URI, "ui://openpolsia/domain-2.html");
  const meta = { ui: { resourceUri: DOMAIN_URI, visibility: ["model", "app"] }, "ui/resourceUri": DOMAIN_URI };
  const def = (name: string, more: object = {}) => ({ name, description: name, inputSchema: { type: "object", properties: { domain: { type: "string" }, name: { type: "string" }, share: { type: "boolean" } } }, ...more });
  const working = [def("setupDomain"), def("domainSteps", { _meta: meta }), def("checkDomain"), def("domains"), def("assignDomain"), def("removeDomain")];
  const listed = listedTools(working as any);
  const by = (n: string) => listed.find((t) => t.name === n);
  assert.deepEqual(by("domainSteps")?._meta, meta);
  assert.equal(by("domainSteps")?.annotations?.readOnlyHint, true);
  for (const n of ["setupDomain", "domainStatus", "buyDomain"]) assert.equal(by(n)?._meta, undefined, n);
  assert.ok(!(by("domainStatus")?.inputSchema as any).properties.action.enum.includes("steps"), "steps is domainSteps' now");
  // An old chat's or routine's domainStatus steps: domainSteps, with its arguments
  assert.deepEqual(resolveCall("domainStatus", { action: "steps", domain: "example.com", company: "acme" }, working as any), { name: "domainSteps", args: { domain: "example.com", company: "acme" }, shown: "domainSteps" });
  const html = readAppResource(DOMAIN_URI, "https://openpolsia.com")!.contents[0].text;
  assert.match(html, /name: "domainSteps", arguments: args\(\{ domain: domain \}\)/);
  assert.match(html, /"com\.openpolsia\/view": true/);
  // The old URI still answers, with the new view
  assert.match(readAppResource("ui://openpolsia/domain-1.html", "https://openpolsia.com")!.contents[0].text, /openpolsia-domain/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
