// The domain steps view's status shape (src/capabilities/domains/domain-progress.ts):
// one path per way a domain is set up (bought here, nameservers moved here,
// DNS at the founder's provider, a subdomain, a preview address, no own
// domain), each with its steps in order, each done, waiting (who, the one
// thing to do) or a problem; and when email may start by itself
// (mailStartOf): only where we add its records, never over mail that is
// elsewhere (MX), not on a domain's first day, not without the card, not
// when Resend's slots are full or another domain waits. DNS and D1 faked.
// Run: node scripts/check.mjs domain-progress.
import assert from "node:assert/strict";
import { domainProgress, mailStartOf, pathOf, platformProgress, type AddressFacts, type ProgressFacts } from "../src/capabilities/domains/domain-progress";
import { DOMAIN_URI, DOMAIN_VIEW_TOOLS } from "../src/mcp/domain-app";
import { listedTools } from "../src/mcp/tool-surface";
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

await test("bought here: registration, website, email; the registrar's email to confirm in the first 15 days; the renewal; all by us", () => {
  const reg = { state: "registered", registeredAt: ago(30), expiresAt: "2027-12-16T00:00:00Z", autoRenew: true, renewal: undefined };
  const settling = domainProgress(facts({ registration: reg, zoneOurs: true, addresses: [{ ...www(), hostname: "example.com", boughtHere: true, settling: "wait" }], mailStart: { kind: "ready" } }));
  assert.equal(settling.path, "bought");
  assert.deepEqual(shape(settling), ["registration:done:us", "site:waiting:us", "mail:waiting:founder"]);
  assert.match(settling.steps[0].todo, /Until 2027-12-16, renews by itself/);
  assert.match(settling.steps[0].note!, /confirm your address \(by 2026-12-31\)/);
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
      mail: { domain: "example.com", address: "hello@example.com", status: "verified", receiving: true, records: [] }
    })
  );
  assert.equal(done.done, true);
  assert.equal(done.waitingOn, "All set");
  assert.equal(done.steps[0].note, undefined, "no reminder after 15 days");
  assert.equal(done.steps[1].address, "https://example.com");
  assert.equal(mailOf(done).todo, "hello@example.com: sends and receives");
  // Still being registered
  assert.deepEqual(shape(domainProgress(facts({ registration: { ...reg, state: "registering" }, addresses: [] })))[0], "registration:waiting:us");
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

await test("mail elsewhere (MX): done, it stays there, sending from here too is the founder's ask; paused, failed, the card, the first day, Resend full", () => {
  const live = { addresses: [www({ live: true })], zoneOurs: true, dnsMove: { state: "active", nameServers: [] } };
  const withMx = domainProgress(facts({ ...live, mailStart: { kind: "mx", mx: ["aspmx.l.google.com"] } }));
  const mx = mailOf(withMx);
  assert.equal(mx.state, "done");
  assert.equal(mx.todo, "Mail stays at aspmx.l.google.com");
  assert.equal(mx.ask, "Also send email from example.com here.");
  assert.equal(withMx.done, true, "nothing to wait for");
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

/** D1 answers: the plan (subscribed or not), Resend's slots in use, a waiting domain, the company's email domains */
function envWith(o: { subscribed?: boolean; used?: number; waiting?: string | null; mine?: number }): any {
  const first = async (sql: string) => {
    if (/subscription_status/.test(sql)) return { subscription_status: o.subscribed ? "active" : null };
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
  assert.deepEqual(await start(envWith({ subscribed: true })), { kind: "ready" });
  // Existing mail elsewhere: never touched, the founder chooses
  mx = ["aspmx.l.google.com"];
  assert.deepEqual(await start(envWith({ subscribed: true })), { kind: "mx", mx: ["aspmx.l.google.com"] });
  // DNS without a clear answer: left alone
  mx = null;
  assert.deepEqual(await start(envWith({ subscribed: true })), { kind: "wait" });
  mx = [];
  assert.deepEqual(await start(envWith({ subscribed: true }), { zoneActive: false }), { kind: "wait" }, "nameservers not set yet");
  assert.deepEqual(await start(envWith({ subscribed: true }), { path: "bought", registeredAt: ago(2) }), { kind: "later", at: "2026-12-18 12:00 UTC" });
  assert.deepEqual(await start(envWith({ subscribed: true }), { path: "bought", registeredAt: ago(27) }), { kind: "ready" });
  assert.deepEqual(await start(envWith({ subscribed: false })), { kind: "card" });
  const waiting = await start(envWith({ subscribed: true, waiting: "other.com" }));
  assert.equal(waiting.kind, "unavailable");
  assert.doesNotMatch(JSON.stringify(waiting), /other\.com/, "another company's domain isn't named");
  assert.equal((await start(envWith({ subscribed: true, mine: 3 }))).kind, "unavailable", "the company's cap");
  // A null MX ("0 ."): no mail anywhere, so not mail elsewhere
  mx = ["."];
  assert.deepEqual(await start(envWith({ subscribed: true })), { kind: "ready" });
  mx = [];
  assert.equal((await start({ ...envWith({ subscribed: true }), RESEND_API_KEY: "" })).kind, "unavailable");
  // At the founder's provider: never by itself, after the website's records
  assert.deepEqual(await start(envWith({ subscribed: true }), { path: "dns", zoneActive: false, siteRecordsDone: false }), { kind: "wait" });
  assert.deepEqual(await start(envWith({ subscribed: true }), { path: "dns", zoneActive: false, siteRecordsDone: true }), { kind: "offer" });
  mx = ["mx.other.example"];
  assert.equal((await start(envWith({ subscribed: true }), { path: "dns", zoneActive: false, siteRecordsDone: true })).kind, "mx");
  mx = [];
});

await test("the view: setupDomain and domainStatus carry it in tools/list (not buyDomain); its HTML is served at its URI", () => {
  assert.deepEqual([...DOMAIN_VIEW_TOOLS], ["setupDomain", "domainSteps"]);
  const meta = { ui: { resourceUri: DOMAIN_URI, visibility: ["model", "app"] }, "ui/resourceUri": DOMAIN_URI };
  const def = (name: string, more: object = {}) => ({ name, description: name, inputSchema: { type: "object", properties: { domain: { type: "string" }, name: { type: "string" } } }, ...more });
  const working = [def("setupDomain", { _meta: meta }), def("domainSteps", { _meta: meta }), def("checkDomain"), def("domains"), def("assignDomain"), def("removeDomain")];
  const listed = listedTools(working as any);
  const by = (n: string) => listed.find((t) => t.name === n);
  assert.deepEqual(by("setupDomain")?._meta, meta);
  assert.deepEqual(by("domainStatus")?._meta, meta);
  assert.equal(by("buyDomain")?._meta, undefined);
  const html = readAppResource(DOMAIN_URI, "https://openpolsia.com")!.contents[0].text;
  assert.match(html, /domainStatus/);
  assert.match(html, /"com\.openpolsia\/view": true/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
