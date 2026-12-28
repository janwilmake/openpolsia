// Tests for domains bought here (src/capabilities/domains/domain-sales.ts,
// registrar.ts, domain-sales-routes.ts, pages/domain-sales-page.ts and their
// use in checkDomain, stripe.ts and the crons): names (subdomains, IDN;
// any free name, brands too), the price (Cloudflare's + 10%), checkDomain
// with a name for every company (once the registrar is set), the purchase page and
// its form (contact, agreement, caps), Stripe's verified webhook registering
// once (replays too), 201 and 202 registrations, refunds at once when
// registration fails or the price went up, the connect step (zone, CNAMEs,
// custom hostnames), renewals 35 days before expiry (once; a failed charge
// turns auto-renew off with an email and an owner alert), transfer out
// (60-day lock, owner alert, gone = transferred out), DNS records, the
// sandbox (registrar-sandbox paths, no Stripe), and the client as registrant
// and a domain handed over (never the maker's card; the new owner's card in
// setup mode; the renewal-failure path without one), and the registrant's
// email address confirmed before anything is bought (registrant-email.ts).
// Nothing live: Cloudflare's API, Stripe (domainStripe replaced; webhook
// signatures made with the real stripe package), Resend and DNS are faked;
// any other request fails the test. Node's SQLite stands in for D1, with
// every migration applied.
// Run: npm run check:domain-sales (scripts/check.mjs bundles it).
import { cardGone, companyCardRow, saveOwnCard } from "../src/capabilities/payments/company-card";
import { companyCustomer, companyStripe, dropCompanyCard, ownCard } from "../src/capabilities/payments/company-stripe";
import { pruneRetention } from "../src/platform/retention-list";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Stripe from "stripe";
import { walletRenewal,
  DOMAIN_SALES,
  followFailedRenewals,
  renewalFailed,
  connectBought,
  DRA_URL,
  REGISTRANT_RIGHTS_URL,
  checkNameForAi,
  agentBuyDomain,
  checkoutParams,
  cleanBuyName,
  cleanContact,
  domainSalesTick,
  followRegistration,
  reconcileRegistrations,
  domainStripe,
  handleDomainSaleEvent,
  priceFor,
  toCents,
  refreshRegistrations,
  remindAutoRenewOff,
  remindRegistrantConfirm,
  checkRenewalPrices,
  overRenewalCap,
  requestTransferOut,
  runDomainRenewals,
  savedCard,
  settleRenewal,
  regView,
  renewalPriceCents,
  nextRenewalPriceCents,
  domainsHandedOver,
  emailDomainHandover,
  type RegRow,
  type StripePayment
} from "../src/capabilities/domains/domain-sales";
import { ASK_AGAIN_MS, CONFIRM_DAYS, CONFIRM_LIMITS, REGISTRANT_CONFIRM_PATH, handleRegistrantConfirm, registrantProof, askRegistrant, whoOf } from "../src/capabilities/domains/registrant-email";
import { BRANDS } from "../src/platform/brand";
import { addressHash } from "../src/capabilities/email/outreach";
import { handleDomainSalesRoutes } from "../src/capabilities/domains/domain-sales-routes";
import { dashboardRef } from "../src/platform/company-path";
import { boughtHere, checkDomainForAi, maybeEmailLive, setupDomain } from "../src/capabilities/domains/domain-setup";
import { connectDomain, releaseDomain, type CustomDomainRow } from "../src/capabilities/domains/domains";
import { addWildcard } from "../src/capabilities/domains/domain-wildcard";
import { resolveCompanyHost } from "../src/capabilities/hosting/company-host";
import { domainRenewalFee, eppPhone, errorText, resetHolderNeeds, ukHolder } from "../src/capabilities/domains/registrar";
import { handleWebhook } from "../src/capabilities/payments/stripe";
import { completeIdentity, getIdentity, saveIdentity } from "../src/platform/company-identity";
import { companyInfoTools } from "../src/mcp/tools/company";
import { toolNames, MCP_TOOL_NAMES } from "../src/mcp/tools";
import { trialArgsProblem } from "../src/mcp/trial-rules";
import { argsSummary } from "../src/mcp/mcp";
import { offerConfirm, runConfirmTool } from "../src/mcp/confirm-in-chat";
import { setConfirmInChat } from "../src/platform/confirm-switch";
import { confirmedAct } from "../src/mcp/confirmed-act";
import { handleApprovals } from "../src/platform/approvals";
import { seenOf } from "../src/platform/confirmations";
import { STEPUP_COOKIE, stepupValue } from "../src/platform/stepup";
import { handleDomainsAdmin } from "../src/capabilities/domains/domain-admin";
import { DOMAINS_TOOL, runDomainsTool } from "../src/mcp/mcp-domains";
import { runMoveTool } from "../src/mcp/mcp-move";
import { mailApps, mailMoveStatements, mapMailApps, planMailMove } from "../src/capabilities/email/mail-move";
import { companiesForRecipients } from "../src/capabilities/email/mail-domain";
import { handleForwardConfirm, routeFor } from "../src/capabilities/email/mail-routes";
import { setPaid } from "./paid-fixture";
import { walletStripe } from "../src/capabilities/payments/wallet-stripe";
import { accountView } from "../src/capabilities/payments/billing-cycle";
import { cardName } from "../src/platform/pricing";
import { mailReplyCopyStep } from "../src/platform/move-steps";
import { replyCopyList } from "../src/capabilities/email/mail";
import { ACCOUNT_TOOL_NAMES } from "../src/mcp/mcp-account";
import { TOOL_ROLES } from "../src/platform/tool-roles";
import { isAuditedCall } from "../src/mcp/mcp-tool-meta";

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

// ---------- D1 on Node's SQLite, every migration ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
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
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => list.map((s) => s.runNow())
  } as unknown as D1Database;
}

function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
  `);
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const reg = (db: DatabaseSync, domain: string) => q(db, `SELECT * FROM domain_registration WHERE domain = ? ORDER BY created_at DESC, rowid DESC`, domain)[0] as RegRow | undefined;

// ---------- The outside world, faked ----------

interface FakeCf {
  prices: Map<string, { registrable: boolean; tier?: string; reason?: string; reg?: string; ren?: string }>;
  /** What POST registrations answers ("409-ours": 409, but the domain is in our account) */
  register: "201" | "202" | "400" | "409-ours" | "429" | "500" | "failed";
  /** What registration-status answers next */
  status: { state: string; error?: { message: string } } | null;
  /** GET registrations/{d} answers 500 */
  getFails: boolean;
  /** PATCH registrations/{d} answers 500 */
  patchFails: boolean;
  /** GET registrations' paging: page numbers, a cursor, or no result_info at all */
  listMode: "pages" | "cursor" | "none";
  /** auto_renew may be left out (Cloudflare not saying) */
  registrations: Map<string, { status: string; expires_at: string; auto_renew?: boolean; created_at: string }>;
  /** GET registrar/domains/{d} (the older API's domain object): its fields; not set: 404 */
  domains: Map<string, Record<string, unknown>>;
  /** The renewal price of a random free name (an ending's standard price): undefined "10.44", null: not free (no price) */
  probeRen?: string | null;
  zones: Map<string, string>;
  dns: Map<string, { id: string; type: string; name: string; content: string; comment?: string }[]>;
  calls: { method: string; path: string; body: any; token: string }[];
  /** Another Cloudflare account (the DNS copy before a move): its zone and records, read with SRC_TOKEN only */
  source: { zone: string; records: any[] };
  /** DELETE custom_hostnames answers 500 */
  releaseFails: boolean;
  /** POST custom_hostnames of these answers 500 */
  refused: Set<string>;
  /** Called before a custom hostname is made, and before a registration is answered */
  onHostname: ((hostname: string) => Promise<void>) | null;
  onRegister: (() => Promise<void>) | null;
  /** The registration as answered to POST has no created_at */
  noDate: boolean;
  /** Called before a DNS record is made (with its name) */
  onRecord: ((name: string) => Promise<void> | void) | null;
  /** DELETE /domains/{id} at Resend: what was asked; resendFails answers 500 */
  resendDeleted: string[];
  resendFails: boolean;
}
let cf: FakeCf;
/** Cloudflare's rules per ending (as read on 20 December 2026); null: no answer */
const UK = { org: true, ext: ["registrant_type"], keys: ["registrant_type", "company_number"] };
let EXT: Record<string, { org?: boolean; ext?: string[]; keys?: string[]; years?: number } | null> = {};
const schemaOf = (x: { org?: boolean; ext?: string[]; keys?: string[]; years?: number }) => ({
  required: ["domain_name", ...(x.ext ? ["contact_extensions"] : [])],
  properties: {
    years: { type: "integer", minimum: x.years || 1, maximum: 10 },
    contacts: { required: ["registrant"], properties: { registrant: { required: ["phone", "email", "postal_info"], properties: { postal_info: { required: ["name", "address", ...(x.org ? ["organization"] : [])] } } } } },
    ...(x.ext ? { contact_extensions: { required: x.ext, properties: Object.fromEntries((x.keys || x.ext).map((k) => [k, { type: "string" }])) } } : {})
  }
});
function resetCf() {
  resetHolderNeeds();
  EXT = { "co.uk": UK, io: { org: true }, ai: { org: true, years: 2 }, us: { org: true, ext: ["nexus_category", "application_purpose"] } };
  cf = { prices: new Map(), register: "201", status: null, getFails: false, patchFails: false, listMode: "pages", registrations: new Map(), domains: new Map(), zones: new Map(), dns: new Map(), calls: [], source: { zone: "", records: [] }, releaseFails: false, refused: new Set(), onHostname: null, onRegister: null, noDate: false, onRecord: null, resendDeleted: [], resendFails: false };
}
const REG_ACCOUNT = "acc_reg";
const SRC_TOKEN = "src_token_0123456789abcdef";
const BAD_SRC_TOKEN = "src_bad_token_0123456789ab";
resetCf();
/** Resend refuses (422) or is down (500) */
let mailDown = 0;
const emails: { to: string; subject: string; text: string; html?: string }[] = [];
const cfJson = (result: unknown, status = 200, errors: unknown[] = []) => new Response(JSON.stringify({ success: status < 300, errors, messages: [], result }), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(String(typeof input === "string" ? input : input.url));
  const method = String(init?.method || "GET").toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.hostname === "api.resend.com") {
    if (method === "DELETE" && url.pathname.startsWith("/domains/")) {
      cf.resendDeleted.push(url.pathname.split("/").pop()!);
      return new Response(JSON.stringify({ deleted: true }), { status: cf.resendFails ? 500 : 200 });
    }
    if (mailDown) return new Response(JSON.stringify({ message: "no" }), { status: mailDown });
    emails.push({ to: Array.isArray(body.to) ? body.to[0] : body.to, subject: body.subject, text: body.text || "", html: body.html });
    return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
  }
  if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") return new Response(JSON.stringify({ Status: 3, Answer: [] }), { status: 200 });
  if (url.hostname !== "api.cloudflare.com") throw new Error("a live request in a test: " + url.href);
  assert.equal(init?.headers?.Authorization?.startsWith("Bearer "), true);
  const token = String(init.headers.Authorization).slice(7);
  const p = url.pathname.replace("/client/v4", "");
  cf.calls.push({ method, path: p + url.search, body, token });
  // Cloudflare for SaaS (domains.ts): the platform zone, the platform's token only
  if (p.startsWith("/zones/zone_op/custom_hostnames")) {
    assert.equal(token, "saas_test", "custom hostnames with the platform token");
    if (method === "POST") {
      const then = cf.onHostname;
      cf.onHostname = null;
      await then?.(body.hostname);
      if (cf.refused.has(body.hostname)) return cfJson(null, 500, [{ code: 1, message: "unavailable" }]);
    }
    if (method === "DELETE" && cf.releaseFails) return cfJson(null, 500, [{ code: 1, message: "unavailable" }]);
    if (method === "POST") return cfJson({ id: "ch_" + body.hostname, hostname: body.hostname, status: "pending", ssl: { status: "pending_validation", method: "http" } });
    if (method === "GET") return cfJson({ id: p.split("/").pop(), hostname: "", status: "pending", ssl: { status: "pending_validation" } });
    return cfJson({ id: p.split("/").pop() });
  }
  // The source account of a move (copy-dns): only read, only with its own token
  if (token === SRC_TOKEN || token === BAD_SRC_TOKEN) {
    assert.equal(method, "GET", "the source account is only read");
    if (token === BAD_SRC_TOKEN) return cfJson(null, 403, [{ code: 10000, message: "Authentication error" }]);
    if (p === "/zones") return cfJson(url.searchParams.get("name") === cf.source.zone ? [{ id: "src_zone", name: cf.source.zone }] : []);
    if (p === "/zones/src_zone/dns_records") return new Response(JSON.stringify({ success: true, errors: [], result: cf.source.records, result_info: { page: 1, total_pages: 1 } }), { status: 200 });
    throw new Error(`unexpected source call ${method} ${p}`);
  }
  // Everything else is the registrar account's, with the registrar token only
  assert.equal(token, "cf_test_token", "registrar and zone calls with the registrar token: " + p);
  assert.ok(!p.startsWith("/zones/zone_op"), "never the platform zone with the registrar token");
  const m = p.match(/^\/accounts\/([^/]+)\/(registrar|registrar-sandbox)(\/.*)$/);
  if (m) {
    assert.equal(m[1], REG_ACCOUNT, "the registrar account, never the platform's");
    const rest = m[3];
    if (rest === "/registrations" && method === "GET") {
      const all = [...cf.registrations].map(([d, r]) => ({ domain_name: d, ...r }));
      const per = Number(url.searchParams.get("per_page")) || 100;
      const body = (result: unknown, info: unknown) => new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...(info ? { result_info: info } : {}) }), { status: 200 });
      if (cf.listMode === "none") return body(all, null);
      if (cf.listMode === "cursor") {
        const at = Number(url.searchParams.get("cursor") || 0);
        const next = at + per < all.length ? String(at + per) : undefined;
        return body(all.slice(at, at + per), { count: Math.min(per, all.length - at), total_count: all.length, cursors: next ? { after: next } : {} });
      }
      const page = Number(url.searchParams.get("page")) || 1;
      return body(all.slice((page - 1) * per, page * per), { page, per_page: per, total_pages: Math.max(1, Math.ceil(all.length / per)), total_count: all.length });
    }
    const dom = rest.match(/^\/domains\/([^/]+)$/);
    if (dom) {
      assert.equal(method, "GET", "the domain object is only read");
      const d = cf.domains.get(decodeURIComponent(dom[1]));
      return d ? cfJson({ name: decodeURIComponent(dom[1]), ...d }) : cfJson(null, 404, [{ code: 404, message: "not found" }]);
    }
    const ext = rest.match(/^\/extensions\/([^/]+)$/);
    if (ext) {
      assert.equal(method, "GET", "an ending's rules are only read");
      const x = EXT[decodeURIComponent(ext[1])];
      if (x === null) return new Response("bad gateway", { status: 502 });
      return cfJson({ metadata: { name: ext[1] }, registration_schema: schemaOf(x || {}) });
    }
    if (rest === "/domain-check" && method === "POST") {
      return cfJson({
        domains: body.domains.map((name: string) => {
          // A random free name of the same ending (domain-admin.ts renewalCostOf): free at the ending's price
          const x = cf.prices.get(name) || (/^op[0-9a-f]{16}\./.test(name) && cf.probeRen !== null ? { registrable: true, reg: "9.00", ren: cf.probeRen ?? "10.44" } : { registrable: false, reason: "domain_unavailable" });
          return x.registrable
            ? { name, registrable: true, tier: x.tier || "standard", pricing: { currency: "USD", registration_cost: x.reg || "10.00", renewal_cost: x.ren || "10.00" } }
            : { name, registrable: false, reason: x.reason || "domain_unavailable" };
        })
      });
    }
    if (rest === "/registrations" && method === "POST") {
      const d = body.domain_name;
      const then = cf.onRegister;
      cf.onRegister = null;
      await then?.();
      const done = () => {
        const r = { status: "active", expires_at: new Date(Date.now() + body.years * 365 * DAY).toISOString(), auto_renew: body.auto_renew, created_at: cf.registrations.get(d)?.created_at || new Date().toISOString() };
        cf.registrations.set(d, r);
        cf.prices.set(d, { registrable: false });
        return r;
      };
      if (cf.register === "201") return cfJson({ state: "succeeded", completed: true, context: { domain_name: d, registration: { ...done(), ...(cf.noDate ? { created_at: undefined } : {}) } } }, 201);
      if (cf.register === "202") return cfJson({ state: "in_progress", completed: false, context: { domain_name: d } }, 202);
      if (cf.register === "failed") return cfJson({ state: "failed", completed: true, error: { code: "x", message: "the registry said no" } }, 201);
      if (cf.register === "400") return cfJson(null, 400, [{ code: 1001, message: "contacts.registrant.phone is invalid" }]);
      if (cf.register === "429") return cfJson(null, 429, [{ code: 971, message: "rate limited" }]);
      if (cf.register === "409-ours") {
        done();
        return cfJson(null, 409, [{ code: 1409, message: "domain already registered" }]);
      }
      return new Response("bad gateway", { status: 502 });
    }
    const st = rest.match(/^\/registrations\/([^/]+)\/registration-status$/);
    if (st && method === "GET") {
      if (!cf.status) return cfJson(null, 404, [{ code: 404, message: "not found" }]);
      const d = decodeURIComponent(st[1]);
      if (cf.status.state === "succeeded" && !cf.registrations.has(d)) cf.registrations.set(d, { status: "active", expires_at: new Date(Date.now() + 365 * DAY).toISOString(), auto_renew: true, created_at: new Date().toISOString() });
      return cfJson({ ...cf.status, context: { domain_name: d, ...(cf.status.state === "succeeded" ? { registration: cf.registrations.get(d) } : {}) } });
    }
    const one = rest.match(/^\/registrations\/([^/]+)$/);
    if (one) {
      const d = decodeURIComponent(one[1]);
      const r = cf.registrations.get(d);
      if (method === "GET" && cf.getFails) return new Response("oops", { status: 500 });
      if (method === "PATCH" && cf.patchFails) return new Response("oops", { status: 500 });
      if (!r) return cfJson(null, 404, [{ code: 404, message: "not found" }]);
      if (method === "GET") return cfJson({ domain_name: d, ...r, privacy_mode: "redaction", locked: true });
      if (method === "PATCH") {
        r.auto_renew = body.auto_renew;
        return cfJson({ state: "succeeded", completed: true, context: { domain_name: d } });
      }
    }
  }
  if (p === "/zones" && method === "GET") {
    const name = url.searchParams.get("name")!;
    assert.equal(url.searchParams.get("account.id"), REG_ACCOUNT);
    return cfJson(cf.zones.has(name) ? [{ id: cf.zones.get(name), name, status: "active" }] : []);
  }
  if (p === "/zones" && method === "POST") {
    assert.equal(body.account.id, REG_ACCOUNT, "the zone in the registrar account");
    const id = "z_" + body.name.replace(/\./g, "_");
    cf.zones.set(body.name, id);
    cf.dns.set(id, []);
    return cfJson({ id, status: "pending" });
  }
  const dr = p.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
  if (dr) {
    const list = cf.dns.get(dr[1]) || [];
    if (method === "GET") return cfJson(list);
    if (method === "POST") {
      const then = cf.onRecord;
      cf.onRecord = null;
      await then?.(body.name);
      const there = cf.dns.get(dr[1]) || [];
      if (body.type === "CNAME" && there.some((r) => r.type === "CNAME" && r.name === body.name)) return cfJson(null, 400, [{ code: 81058, message: "An identical record already exists." }]);
      const rec = { id: "rec_" + (list.length + 1) + "_" + Math.random().toString(36).slice(2, 6), ...body };
      list.push(rec);
      cf.dns.set(dr[1], list);
      return cfJson(rec);
    }
    if (method === "DELETE") {
      cf.dns.set(dr[1], list.filter((r) => r.id !== dr[2]));
      return cfJson({ id: dr[2] });
    }
    if (method === "PATCH") {
      const rec = list.find((r) => r.id === dr[2]);
      if (!rec) return cfJson(null, 404, [{ code: 81044, message: "Record does not exist." }]);
      Object.assign(rec, body);
      return cfJson(rec);
    }
  }
  throw new Error(`unexpected Cloudflare call ${method} ${p}`);
}) as typeof fetch;

// Stripe for domains: recorded, never the network
const stripeCalls: { op: string; args: any }[] = [];
const payments = new Map<string, StripePayment>();
let chargeMode: "succeeded" | "declined" | "network" | "requires_action" | "gone" = "succeeded";
/** Stripe's idempotency: the same key, the same PaymentIntent */
const chargedByKey = new Map<string, StripePayment>();
let refundFails = false;
let refundAlready = false;
let refundAmount: number | null = null;
domainStripe.customer = async () => "cus_ada";
/** Open Checkouts, and whether each keeps its card */
const sessions = new Map<string, { open: boolean; saves: boolean | null }>();
let expireFails = false;
domainStripe.session = async (_env, id) => ({ ...sessions.get(id)! });
/** Which company a payment was for: its own metadata, written at Checkout */
companyStripe.payment = async (_env, id) => {
  const p = payments.get(id);
  if (!p) throw Object.assign(new Error("No such payment"), { code: "resource_missing" });
  return { companyId: p.metadata?.company_id ?? null, card: typeof p.payment_method === "string" ? p.payment_method : null, customer: typeof p.customer === "string" ? p.customer : null };
};
companyStripe.alive = async () => true;
domainStripe.checkout = async (_env, o) => {
  stripeCalls.push({ op: "checkout", args: o });
  const id = `cs_${crypto.randomUUID().slice(0, 8)}`;
  sessions.set(id, { open: true, saves: !!o.saveCardFor });
  return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
};
domainStripe.expire = async (_env, id) => {
  stripeCalls.push({ op: "expire", args: id });
  if (expireFails) throw new Error("This Checkout Session can't be expired");
  sessions.set(id, { open: false, saves: sessions.get(id)?.saves ?? null });
};
domainStripe.payment = async (_env, id) => {
  const p = payments.get(id);
  if (!p) throw new Error("no such payment " + id);
  return p;
};
let taxFails: any = null;
domainStripe.charge = async (_env, o) => {
  stripeCalls.push({ op: "charge", args: o });
  if (o.vat && taxFails) throw Object.assign(new Error("no invoice"), { ...taxFails, notCharged: true });
  // By an invoice (invoice-charge.ts): 21% VAT on top
  const vat = o.vat ? Math.round(o.cents * 0.21) : 0;
  if (chargeMode === "declined") throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" });
  if (chargeMode === "network") throw Object.assign(new Error("connection"), { type: "StripeConnectionError" });
  if (chargeMode === "gone") throw Object.assign(new Error("No such PaymentMethod"), { type: "StripeInvalidRequestError", code: "resource_missing", param: "payment_method" });
  const before = chargedByKey.get(o.key);
  if (before) return before;
  const ra = chargeMode === "requires_action";
  const pi: StripePayment = { id: `pi_renew_${stripeCalls.length}`, status: ra ? "requires_action" : "succeeded", amount_received: ra ? 0 : o.cents + vat, currency: "usd", metadata: o.vat ? { ...o.metadata, invoice: "in_1", tax_cents: String(vat) } : o.metadata, customer: o.customer, payment_method: o.paymentMethod };
  payments.set(pi.id, pi);
  chargedByKey.set(o.key, pi);
  return pi;
};
domainStripe.cancel = async (_env, id) => void stripeCalls.push({ op: "cancel", args: id });
domainStripe.refund = async (_env, o) => {
  stripeCalls.push({ op: "refund", args: o });
  if (refundFails) throw Object.assign(new Error("Stripe is down"), { type: "StripeConnectionError" });
  if (refundAlready) throw Object.assign(new Error("Charge has already been refunded."), { type: "StripeInvalidRequestError", code: "charge_already_refunded" });
  return { id: `re_${o.key}`, status: "succeeded", ...(refundAmount !== null ? { amount: refundAmount } : {}) };
};
let cardLabels = 0;
walletStripe.cardLabel = async () => (cardLabels++, "Visa •••• 4242");

function envOf(d1: D1Database, extra: Record<string, unknown> = {}) {
  return {
    DB: d1,
    CF_REGISTRAR_TOKEN: "cf_test_token",
    CF_REGISTRAR_ACCOUNT_ID: REG_ACCOUNT,
    // The platform's own account: never used for registrations
    CF_ACCOUNT_ID: "acc_platform",
    CF_SAAS_TOKEN: "saas_test",
    CF_ZONE_ID: "zone_op",
    RESEND_API_KEY: "re_test",
    ADMIN_EMAILS: "owner@op.example",
    STRIPE_SECRET_KEY: "sk_test_domains",
    STRIPE_WEBHOOK_SECRET: "whsec_domains",
    BETTER_AUTH_URL: "https://openpolsia.com",
    ...extra
  } as any;
}

const authAs = (userId: string | null, email = "ada@acme.example") => ({ api: { getSession: async () => (userId ? { user: { id: userId, email } } : null) } }) as any;
const ORIGIN = "https://openpolsia.com";
async function route(env: any, method: string, path: string, form?: Record<string, string>, user: string | null = "u1", ip = "203.0.113.7") {
  const url = new URL(ORIGIN + path);
  const req = new Request(url, { method, ...(form ? { body: new URLSearchParams(form).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip } } : {}) });
  // As the worker does (company-path.ts): /dashboard/<slug>/domains, an id's GET on to it
  const dash = await dashboardRef(env.DB, req, url);
  if (dash instanceof Response) {
    assert.equal(dash.status, 301, path);
    return route(env, method, dash.headers.get("location")!, form, user, ip);
  }
  return handleDomainSalesRoutes(req, env, url, authAs(user), dash?.id);
}
/** The founder's confirm on /approvals of what this answer sent them to, with a passkey check */
async function confirmOff(env: any, res: Response, stepped = true): Promise<{ ok: boolean; location: string | null }> {
  const url = new URL(res.headers.get("location")!);
  assert.match(url.pathname, /^\/approvals\/cf_/);
  const id = url.pathname.split("/").pop()!;
  const row = (await env.DB.prepare(`SELECT * FROM confirmation WHERE id = ?`).bind(id).first()) as any;
  assert.deepEqual([row.kind, row.grant_id, row.asked_by], ["act", null, "you, on the domains page"]);
  const pk = "pk_u1";
  await env.DB.prepare(`INSERT OR IGNORE INTO account_passkey (id, user_id, rp_id, public_key, created_at, ready_at) VALUES (?, 'u1', 'openpolsia.com', 'x', '', 0)`).bind(pk).run();
  const secret = (env.BETTER_AUTH_SECRET ||= "test-secret");
  const headers: Record<string, string> = stepped ? { cookie: `${STEPUP_COOKIE}=${await stepupValue(secret, "u1", pk)}` } : {};
  const r = await handleApprovals(new Request(url, { method: "POST", headers, body: `decision=approve&seen=${await seenOf(row)}` }), env, url, authAs("u1") as any, { waitUntil: () => {} } as any);
  const location = r!.headers.get("location");
  return { ok: location === `/approvals?done=${id}` && ((await env.DB.prepare(`SELECT status FROM confirmation WHERE id = ?`).bind(id).first()) as any).status === "approved", location };
}
const FORM = {
  domain: "mybakery.com",
  years: "1",
  name: "Ada Lovelace",
  email: "ada@acme.example",
  phone: "+31 6 1234 5678",
  street: "Main St 1",
  city: "Haarlem", // not Amsterdam: the BV's address is in every mail's footer from 21 December 2026
  postal_code: "1011AA",
  country: "nl",
  state: "Noord-Holland",
  agree: "1"
};

const signer = new Stripe("sk_test_domains");
async function webhook(env: any, type: string, object: Record<string, unknown>) {
  const payload = JSON.stringify({ id: `evt_${crypto.randomUUID().slice(0, 8)}`, object: "event", type, created: Math.floor(Date.now() / 1000), data: { object } });
  const header = signer.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_WEBHOOK_SECRET });
  return handleWebhook(env, new Request("https://openpolsia.com/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": header }, body: payload }));
}
/** The founder pays the checkout of `domain`: Stripe's events as they come. */
async function pay(env: any, db: DatabaseSync, domain: string, opts: { cents?: number; customer?: string } = {}) {
  const row = reg(db, domain)!;
  const piId = `pi_${row.id.slice(3, 11)}`;
  payments.set(piId, { id: piId, status: "succeeded", amount_received: opts.cents ?? row.price_cents, currency: "usd", metadata: { op_kind: "domain_purchase", registration_id: row.id, company_id: row.company_id }, customer: opts.customer ?? "cus_ada", payment_method: "pm_card", setup_future_usage: "off_session" });
  const res = await webhook(env, "checkout.session.completed", { id: row.checkout_session_id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: piId, metadata: { op_kind: "domain_purchase", registration_id: row.id } });
  assert.equal(res.status, 200);
  return piId;
}
/** The link in the newest email to confirm this registrant's address, and opening it (signed out) */
const linkTo = (to: string) => emails.filter((m) => m.to === to && /^Confirm your email address for /.test(m.subject)).at(-1)?.text.match(/https:\/\/\S+\/domain-confirm\/\S+/)?.[0] ?? "";
const openLink = (env: any, link: string, method = "GET", now?: number) => handleRegistrantConfirm(new Request(link, { method }), env, new URL(link), now);
const registerCalls = () => cf.calls.filter((c) => c.method === "POST" && /\/registrations$/.test(c.path));

// ---------- Names and prices ----------

await test("names: the registrable domain itself, plain letters; subdomains, IDN and platform hosts refused; any other name may be bought, brand names too", () => {
  assert.deepEqual(cleanBuyName("https://www.MyBakery.com/"), { domain: "mybakery.com" });
  assert.deepEqual(cleanBuyName("bakker-amsterdam.co.uk"), { domain: "bakker-amsterdam.co.uk" });
  for (const bad of ["shop.mybakery.com", "xn--bcher-kva.com", "localhost", "acme.openpolsia.app"]) {
    assert.ok("error" in cleanBuyName(bad), bad);
  }
  for (const good of ["firmkit.io", "firmkit-shop.com", "openpolsia.org", "polsia.io", "my-apple-shop.com", "claude.dev"]) {
    assert.deepEqual(cleanBuyName(good), { domain: good }, good);
  }
});

await test("price: Cloudflare's (the higher of first year and renewal, every year) + 10% rounded up to the cent, one price a year; a domain bought before keeps + $3 until 21 Dec 2026, + 10% from then", () => {
  assert.deepEqual(priceFor(1000, 1000, 1), { costCents: 1000, priceCents: 1100, renewalPriceCents: 1100 });
  assert.deepEqual(priceFor(857, 1001, 2), { costCents: 2002, priceCents: 2204, renewalPriceCents: 1102 });
  assert.equal(DOMAIN_SALES.marginBps, 1000);
  assert.equal(renewalPriceCents({ renewal_cost_cents: 1044, margin_bps: 1000 }), 1149, "10.44 + 1.044, rounded up");
  const from = Date.parse(DOMAIN_SALES.legacyUntil);
  const before = from - 1000;
  assert.equal(renewalPriceCents({ renewal_cost_cents: 1044, margin_bps: null }, before), 1344, "bought before: + $3");
  assert.equal(renewalPriceCents({ renewal_cost_cents: 1044, margin_bps: null }, from), 1149, "bought before, from 21 Dec 2026: + 10% (the terms of 2027-02-01)");
  assert.equal(renewalPriceCents({ renewal_cost_cents: 5000, margin_bps: null }, from), 5500);
  assert.equal(renewalPriceCents({ renewal_cost_cents: 1044, margin_bps: 1000 }, before), 1149, "a margin of its own never changes");
  // Shown now: the price on the day it is charged (35 days before the end)
  const dec = Date.parse("2026-12-10T00:00:00Z");
  assert.equal(nextRenewalPriceCents({ renewal_cost_cents: 1044, margin_bps: null, expires_at: "2027-12-05T00:00:00.000Z" }, dec), 1149, "charged in October 2027: + 10%");
  assert.equal(nextRenewalPriceCents({ renewal_cost_cents: 1044, margin_bps: null, expires_at: "2027-01-20T00:00:00.000Z" }, dec), 1344, "charged 16 Dec 2026: + $3");
  assert.equal(nextRenewalPriceCents({ renewal_cost_cents: 1044, margin_bps: null, expires_at: null }, dec), 1344, "no end date: now");
});

await test("contact: name, email, E.164 phone, full address, two-letter country", () => {
  const ok = cleanContact(FORM);
  assert.ok("contact" in ok);
  assert.equal(ok.contact.phone, "+31612345678");
  assert.equal(ok.contact.countryCode, "NL");
  assert.ok("error" in cleanContact({ ...FORM, phone: "06 1234" }));
  assert.ok("error" in cleanContact({ ...FORM, email: "nope" }));
  assert.ok("error" in cleanContact({ ...FORM, country: "Netherlands" }));
  assert.ok("error" in cleanContact({ ...FORM, street: "" }));
});

// ---------- Without the registrar: nothing ----------

await test("without the registrar (token or account id): no page, no purchase, the webhook passes events on, checkDomain with a name says so; the tool list is the same", async () => {
  resetCf();
  const { d1 } = freshDb();
  for (const off of [envOf(d1, { CF_REGISTRAR_TOKEN: undefined }), envOf(d1, { CF_REGISTRAR_ACCOUNT_ID: undefined })]) {
    assert.equal(await route(off, "GET", "/dashboard/c1/domains?buy=mybakery.com"), null);
    assert.equal(await route(off, "POST", "/api/company/c1/registrations/checkout", FORM), null);
    assert.equal(await handleDomainSaleEvent(off, { type: "charge.refunded", data: { object: { payment_intent: "pi_x" } } }), false);
    const t = companyInfoTools({ db: d1, env: off, companyId: "c1", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any).checkDomain as any;
    assert.match((await t.execute({ name: "mybakery.com" })).error, /isn't available yet/);
  }
  assert.equal(cf.calls.length, 0, "no Cloudflare call");
  assert.deepEqual(toolNames(), [...MCP_TOOL_NAMES].sort());
  assert.ok(!toolNames().some((n) => /buy/i.test(n)), "no new tool");
});

// ---------- checkDomain with a name ----------

await test("checkDomain name: free with our price and the purchase link; taken with free alternatives; premium refused; no plan needed; ChatGPT gets no link", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("mybakery.com", { registrable: true, reg: "10.44", ren: "10.44" });
  cf.prices.set("taken.net", { registrable: true, reg: "11.00", ren: "11.00" });
  cf.prices.set("fancy.com", { registrable: true, tier: "premium" });
  const tool = companyInfoTools({ db: d1, env, companyId: "c1", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any).checkDomain as any;
  assert.ok(Object.keys(tool.inputSchema.shape).includes("name"));
  const free = await tool.execute({ name: "MyBakery.com", years: 2 });
  assert.equal(free.available, true);
  assert.equal(free.priceUsd, 22.98);
  assert.equal(free.renewalPerYearUsd, 11.49);
  assert.equal(free.buyUrl, `${ORIGIN}/dashboard/acme/domains?buy=mybakery.com&years=2`);
  assert.match(free.note, /Nothing is bought until they pay/);
  const taken = await tool.execute({ name: "taken.com" });
  assert.equal(taken.available, false);
  assert.equal(taken.reason, "taken");
  assert.deepEqual(taken.freeAlternatives.map((a: any) => a.domain), ["taken.net"]);
  assert.equal((await tool.execute({ name: "fancy.com" })).available, false);
  // A brand's name (ours too) is priced like any other
  cf.prices.set("firmkit.io", { registrable: true, reg: "70.00", ren: "70.00" });
  const brand = await tool.execute({ name: "firmkit.io" });
  assert.equal(brand.available, true);
  assert.equal(brand.priceUsd, 77);
  assert.equal(brand.buyUrl, `${ORIGIN}/dashboard/acme/domains?buy=firmkit.io&years=1`);
  // Without a subscription (pricing v3): the price and the link as well
  const freeCo = await checkNameForAi(env, { companyId: "c2", name: "mybakery.com", origin: ORIGIN });
  assert.notEqual((freeCo as any).canBuy, false, JSON.stringify(freeCo));
  assert.equal((freeCo as any).buyUrl, `${ORIGIN}/dashboard/free/domains?buy=mybakery.com&years=1`);
  const gpt = await checkNameForAi(env, { companyId: "c1", name: "mybakery.com", origin: ORIGIN, chatgpt: true });
  assert.equal((gpt as any).buyUrl, undefined);
  // Without a name: the old check
  const own = await tool.execute({});
  assert.ok(!("buyUrl" in own));
});

// ---------- The purchase ----------

await test("purchase page: the price per term, the registrar named, the agreement and registrants' rights linked, never ICANN accreditation of ours", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("mybakery.com", { registrable: true, reg: "10.00", ren: "10.00" });
  const res = await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com&years=3");
  assert.equal(res!.status, 200);
  assert.match(res!.headers.get("content-security-policy")!, /form-action 'self' https:\/\/checkout.stripe.com/);
  const html = await res!.text();
  assert.ok(html.includes(DRA_URL) && html.includes(REGISTRANT_RIGHTS_URL));
  assert.match(html, /<option value="3" selected>3 years: \$33\.00<\/option>/);
  assert.match(html, /Cloudflare, Inc\., the ICANN-accredited registrar/);
  assert.match(html, /we aren&#39;t a registrar|we aren't a registrar/);
  assert.match(html, /value="ada@acme.example"/, "the founder's email filled in");
  // Signed out: to sign-in; another founder's company: away
  assert.equal((await route(env, "POST", "/api/company/c1/registrations/checkout", FORM, null))!.status, 401);
  assert.equal((await route(env, "GET", "/dashboard/c1/domains", undefined, "u2"))!.status, 302);
});

await test("checkout: needs the agreement and a full contact; makes Stripe's page for the price; the webhook registers once, connects the website and emails the founder", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("mybakery.com", { registrable: true, reg: "10.00", ren: "10.00" });
  const noAgree = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, agree: "" });
  assert.equal(noAgree!.status, 400);
  assert.match(await noAgree!.text(), /accept the registration agreement/);
  assert.equal(stripeCalls.length, 0);
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, years: "2" });
  assert.equal(res!.status, 303);
  assert.match(res!.headers.get("location")!, /^https:\/\/checkout\.stripe\.com\//);
  const co = stripeCalls.find((c) => c.op === "checkout")!.args;
  assert.equal(co.cents, 2200);
  assert.equal(co.metadata.op_kind, "domain_purchase");
  let row = reg(db, "mybakery.com")!;
  assert.equal(row.state, "checkout");
  assert.equal(row.price_cents, 2200);
  assert.equal(row.cost_cents, 2000);
  assert.equal(JSON.parse(row.contact).phone, "+31612345678");
  assert.equal(registerCalls().length, 0, "nothing registered before payment");

  // Paid: the webhook (signed); a replay, and payment_intent.succeeded too, change nothing
  const pi = await pay(env, db, "mybakery.com");
  await pay(env, db, "mybakery.com");
  await webhook(env, "payment_intent.succeeded", { id: pi, object: "payment_intent", metadata: { op_kind: "domain_purchase", registration_id: row.id } });
  assert.equal(registerCalls().length, 1, "registered once");
  const body = registerCalls()[0].body;
  assert.equal(body.domain_name, "mybakery.com");
  assert.equal(body.years, 2);
  assert.equal(body.auto_renew, true);
  assert.equal(body.privacy_mode, "redaction");
  assert.equal(body.contacts.registrant.postal_info.name, "Ada Lovelace");
  assert.equal(body.contacts.registrant.postal_info.address.country_code, "NL");
  assert.ok(registerCalls()[0].path.startsWith(`/accounts/${REG_ACCOUNT}/registrar/`), "the real registrar in the registrar account, not the sandbox");
  row = reg(db, "mybakery.com")!;
  assert.equal(row.state, "registered");
  assert.equal(row.payment_method_id, "pm_card");
  assert.ok(row.expires_at && row.registered_at);
  assert.equal(row.auto_renew, 1);
  // Connected: zone, the two CNAMEs (DNS only), the domain itself on the website and www sent on to it
  assert.ok(row.connected_at, String(row.connect_error));
  const zone = cf.zones.get("mybakery.com")!;
  const recs = cf.dns.get(zone)!;
  assert.deepEqual(recs.map((r) => [r.type, r.name, r.content, (r as any).proxied]).sort(), [["CNAME", "mybakery.com", "fallback.openpolsia.com", false], ["CNAME", "www.mybakery.com", "fallback.openpolsia.com", false]]);
  // Each name's custom hostname before its record (a CNAME to us with no
  // hostname is Cloudflare's error 1014), and Cloudflare asked to check
  // again once the records are there
  const at = (f: (c: (typeof cf.calls)[number]) => boolean) => cf.calls.findIndex(f);
  for (const name of ["mybakery.com", "www.mybakery.com"]) {
    const hostname = at((c) => c.method === "POST" && c.path.endsWith("/custom_hostnames") && c.body?.hostname === name);
    const record = at((c) => c.method === "POST" && c.path.endsWith("/dns_records") && c.body?.name === name);
    assert.ok(hostname >= 0 && record > hostname, `${name}: its hostname, then its record`);
    const asked = cf.calls.findIndex((c, i) => i > record && c.method === "PATCH" && c.path.endsWith("/custom_hostnames/ch_" + name));
    assert.ok(asked > record, `${name}: checked again after its record`);
  }
  const cd = q(db, `SELECT * FROM custom_domain WHERE company_id = 'c1'`)[0];
  assert.equal(cd.hostname, "mybakery.com");
  assert.equal(cd.app_name, "site");
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain`)[0].n, 1);
  assert.ok(cd.verified_at && cd.cf_id);
  assert.equal(cd.setup_method, "cloudflare");
  const www = q(db, `SELECT * FROM domain_alias WHERE primary_hostname = 'mybakery.com'`)[0];
  assert.equal(www?.hostname, "www.mybakery.com");
  assert.ok(www.verified_at && www.cf_id && www.cf_id !== cd.cf_id, "a certificate of its own");
  assert.equal(q(db, `SELECT * FROM domain_payment WHERE kind = 'purchase'`).length, 1);
  assert.ok(emails.some((m) => m.to === "ada@acme.example" && /mybakery\.com is yours/.test(m.subject) && /may email you a link to confirm your address\. If you get one, click it within 15 days/.test(m.text)));
  assert.ok(!stripeCalls.some((c) => c.op === "refund"));
  // The page shows it, and checkDomain with its name gives its state
  const html = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(html, /mybakery\.com/);
  assert.match(html, /possible from \d{4}-\d{2}-\d{2} \(ICANN\)/);
  const st = (await checkNameForAi(env, { companyId: "c1", name: "mybakery.com", origin: ORIGIN })) as any;
  assert.equal(st.boughtHere.state, "registered");
  assert.equal(st.boughtHere.connected, true);
  // Another company can't buy it now
  const other = (await checkNameForAi(env, { companyId: "c2", name: "mybakery.com", origin: ORIGIN })) as any;
  assert.equal(other.available, false);
  // The "is yours" body doesn't name the domain: one registered minutes ago is on Spamhaus's ZRD list
  const yours = emails.find((m) => /mybakery\.com is yours/.test(m.subject))!;
  assert.doesNotMatch(yours.text, /mybakery/);
  // checkDomain on the website while its padlock is made: we set it up, no DNS steps for the founder
  const cdNow = (await checkDomainForAi(d1, "c1", "site")) as any;
  assert.equal(cdNow.boughtHere, true);
  assert.equal(cdNow.steps, undefined);
  assert.equal(cdNow.diagnosis, undefined);
  assert.match(cdNow.summary, /We set up mybakery\.com .*Nothing to do\. If it isn't live by .* UTC, email support@firmkit\.ai/);
  assert.doesNotMatch(JSON.stringify(cdNow), /CNAME|Proxy status|sign in at Cloudflare|DNS records? (at|in) /i);
  assert.match(cdNow.note, /Never ask the founder to change DNS/);
  // Only the two addresses we made records for: another app's address there keeps its steps
  assert.ok(await boughtHere(d1, "c1", { hostname: "mybakery.com", zone: "mybakery.com" }));
  assert.equal(await boughtHere(d1, "c1", { hostname: "shop.mybakery.com", zone: "mybakery.com" }), null);
  assert.equal(await boughtHere(d1, "c2", { hostname: "www.mybakery.com", zone: "mybakery.com" }), null, "another company's");
  db.prepare(`UPDATE domain_registration SET connected_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() - 49 * 3600_000).toISOString());
  assert.match(((await checkDomainForAi(d1, "c1", "site")) as any).summary, /on our side, not the founder's: email support@firmkit\.ai/);
  // Live within the day: the "is live" email waits until the domain is a day old (ZRD), then goes once
  db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active', active_at = ? WHERE hostname = 'mybakery.com'`).run(new Date().toISOString());
  const liveRow = () => q(db, `SELECT * FROM custom_domain WHERE hostname = 'mybakery.com'`)[0] as any;
  const liveMails = () => emails.filter((m) => /mybakery\.com is live/.test(m.subject)).length;
  await maybeEmailLive(env, liveRow());
  assert.equal(liveMails(), 0, "not on the day it was registered");
  assert.equal(liveRow().live_emailed_at, null, "the cron tries again");
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() - 27 * 3600_000).toISOString());
  await maybeEmailLive(env, liveRow());
  assert.equal(liveMails(), 1);
});

await test("a purchase whose www is on the company's website already (its DNS pointed here before): www stays the address, the bare domain goes to it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  db.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, created_at, updated_at, is_primary) VALUES ('www.mybakery.com', 'c1', 'site', 'production', 't', '2026-01-01', '2026-01-01', 1)`);
  await registered(db, env, "mybakery.com", 300);
  assert.deepEqual(q(db, `SELECT hostname FROM custom_domain`), [{ hostname: "www.mybakery.com" }]);
  assert.deepEqual(q(db, `SELECT hostname, primary_hostname FROM domain_alias`), [{ hostname: "mybakery.com", primary_hostname: "www.mybakery.com" }]);
});

await test("registration fails (refused, failed, gone, price up): refunded at once, once; founder and owner told", async () => {
  for (const mode of ["400", "failed", "gone", "price"] as const) {
    resetCf();
    emails.length = 0;
    stripeCalls.length = 0;
    const { db, d1 } = freshDb();
    const env = envOf(d1);
    cf.prices.set("mybakery.com", { registrable: true, reg: "10.00", ren: "10.00" });
    await route(env, "POST", "/api/company/c1/registrations/checkout", FORM);
    if (mode === "400" || mode === "failed") cf.register = mode;
    if (mode === "gone") cf.prices.set("mybakery.com", { registrable: false, reason: "domain_unavailable" });
    if (mode === "price") cf.prices.set("mybakery.com", { registrable: true, reg: "12.00", ren: "12.00" });
    const pi = await pay(env, db, "mybakery.com");
    await pay(env, db, "mybakery.com");
    const row = reg(db, "mybakery.com")!;
    assert.equal(row.state, "refunded", mode);
    const refunds = stripeCalls.filter((c) => c.op === "refund");
    assert.equal(refunds.length, 1, mode);
    assert.deepEqual(refunds[0].args, { paymentIntent: pi, key: `domain-refund-${row.id}` });
    if (mode === "gone" || mode === "price") assert.equal(registerCalls().length, 0, "never registered: " + mode);
    assert.ok(emails.some((m) => m.to === "ada@acme.example" && /couldn't be registered/.test(m.subject) && /refunded/.test(m.text)), mode);
    assert.ok(emails.some((m) => m.to === "owner@op.example" && /not registered, refunded/.test(m.subject)), mode);
    // The name is free again for anyone
    assert.equal(q(db, `SELECT COUNT(*) AS n FROM domain_registration WHERE state IN ('checkout','paid','registering','registered')`)[0].n, 0);
  }
});

await test("202: registering; the 15-minute tick (or the page) follows it until it succeeds; Cloudflare unreachable: tried again, refunded after 3 tries", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("mybakery.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", FORM);
  cf.register = "202";
  await pay(env, db, "mybakery.com");
  assert.equal(reg(db, "mybakery.com")!.state, "registering");
  cf.status = { state: "in_progress" };
  await domainSalesTick(env, Date.now() + 10 * 60_000);
  assert.equal(reg(db, "mybakery.com")!.state, "registering");
  cf.status = { state: "succeeded" };
  await domainSalesTick(env, Date.now() + 20 * 60_000);
  assert.equal(reg(db, "mybakery.com")!.state, "registered");
  assert.equal(registerCalls().length, 1, "a 202 is never sent again");

  // 502 with no workflow: back to paid, tried again; the third failure refunds
  resetCf();
  stripeCalls.length = 0;
  const b = freshDb();
  const env2 = envOf(b.d1);
  cf.prices.set("other.com", { registrable: true });
  await route(env2, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "other.com" });
  cf.register = "500";
  await pay(env2, b.db, "other.com");
  assert.equal(reg(b.db, "other.com")!.state, "registering");
  for (let i = 1; i <= 3; i++) await domainSalesTick(env2, Date.now() + i * 20 * 60_000);
  assert.equal(registerCalls().length, 3);
  assert.equal(reg(b.db, "other.com")!.state, "refunded");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 1);
});

await test("caps: 3 purchases a day per company; one checkout per name at a time; an open checkout of the same company is replaced (its Stripe page closed)", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const n of ["a1.com", "a2.com", "a3.com", "a4.com", "a5.com"]) cf.prices.set(n, { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "a1.com" });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "a1.com" });
  assert.equal(stripeCalls.filter((c) => c.op === "expire").length, 1, "the first page closed");
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM domain_registration WHERE domain = 'a1.com' AND state = 'checkout'`)[0].n, 1);
  // The caps count payments, not pages: five pages open fine
  for (const n of ["a2.com", "a3.com", "a4.com", "a5.com"]) assert.equal((await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: n }))!.status, 303, n);
  // The agreement: when, which text, from where
  const a1 = reg(db, "a1.com")!;
  assert.ok(a1.agreed_at && a1.agreed_version!.includes("domain-registration-agreement"));
  assert.equal(a1.agreed_ip, "203.0.113.7");
  for (const n of ["a1.com", "a2.com", "a3.com"]) await pay(env, db, n);
  assert.deepEqual(["a1.com", "a2.com", "a3.com"].map((n) => reg(db, n)!.state), ["registered", "registered", "registered"]);
  // A fourth paid the same day (its page was opened before): refunded
  await pay(env, db, "a4.com");
  assert.equal(reg(db, "a4.com")!.state, "refunded");
  assert.match(reg(db, "a4.com")!.error!, /limit of 3 domains a day/);
  // ... and a new page is refused now
  cf.prices.set("a6.com", { registrable: true });
  const sixth = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "a6.com" });
  assert.equal(sixth!.status, 400);
  assert.match(await sixth!.text(), /Limit: 3 domain purchases a day/);
  // No plan needed (pricing v3): a founder without a subscription opens a page too
  const free = await route(env, "POST", "/api/company/c2/registrations/checkout", { ...FORM, domain: "a6.com", email: "bob@free.example" }, "u2");
  assert.equal(free!.status, 303);
  // The platform's cap, at payment: 10 paid today for all
  const now = new Date().toISOString();
  for (let i = 0; i < 7; i++) db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, paid_at, created_at, updated_at) VALUES (?, ?, 'cx', 'ux', 1, 'registered', 1, 1, 1, '{}', ?, ?, ?, ?)`).run(`dr_x${i}`, `x${i}.com`, now, now, now, now);
  db.prepare(`UPDATE domain_registration SET company_id = 'c9' WHERE domain = 'a5.com'`).run();
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c9', 'u1', 'Nine', 'nine', 'manual', ?, 1)`).run(now);
  await pay(env, db, "a5.com");
  assert.equal(reg(db, "a5.com")!.state, "refunded");
  assert.match(reg(db, "a5.com")!.error!, /paused for today/);
});

// ---------- The review's races and edge cases ----------

/** A paid purchase left "registering" (as if the webhook's own call were
 *  still on its way), registering_at `ago` ms back. */
async function registeringRow(db: DatabaseSync, _env: any, domain: string, ago = 0) {
  cf.prices.set(domain, { registrable: true });
  const id = `dr_${crypto.randomUUID()}`;
  const at = new Date(Date.now() - ago).toISOString();
  const contact = JSON.stringify((cleanContact(FORM) as any).contact);
  db.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, attempts, paid_at, registering_at, payment_intent_id, created_at, updated_at)
     VALUES (?, ?, 'c1', 'u1', 1, 'registering', 1000, 1000, 1300, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).run(id, domain, contact, at, at, at, `pi_${id.slice(3, 11)}`, at, at);
  return reg(db, domain)!;
}

await test("B1: the domain page never registers, retries or refunds; a young registration with no workflow yet is left alone; only exact 404s (old) mean not started", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registeringRow(db, env, "race.com", 0);
  // The page while the webhook's call is in flight: Cloudflare has no workflow yet
  for (let i = 0; i < 3; i++) assert.equal((await route(env, "GET", "/dashboard/c1/domains"))!.status, 200);
  assert.equal(registerCalls().length, 0, "the page made no registration");
  assert.equal(reg(db, "race.com")!.state, "registering");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  // The tick on a young one: nothing
  await domainSalesTick(env, Date.now() + 60_000);
  assert.equal(registerCalls().length, 0);
  // Old, but Cloudflare's registration read fails (500): nothing decided
  cf.getFails = true;
  await domainSalesTick(env, Date.now() + 20 * 60_000);
  assert.equal(registerCalls().length, 0);
  assert.equal(reg(db, "race.com")!.state, "registering");
  cf.getFails = false;
  // The webhook's call went through meanwhile: the page finishes it (Cloudflare says succeeded)
  cf.status = { state: "succeeded" };
  await route(env, "GET", "/dashboard/c1/domains");
  assert.equal(reg(db, "race.com")!.state, "registered");
  assert.equal(registerCalls().length, 0);
});

await test("B1: a refund after a registration call asks Cloudflare first (registered after all: no refund); registered while our row was refunded: the owner is told", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  // A second try finds the name gone because the first registered it
  const row = await registeringRow(db, env, "late.com", 20 * 60_000);
  cf.registrations.set("late.com", { status: "active", expires_at: new Date(Date.now() + 365 * DAY).toISOString(), auto_renew: true, created_at: new Date().toISOString() });
  cf.prices.set("late.com", { registrable: false, reason: "domain_unavailable" });
  db.prepare(`UPDATE domain_registration SET state = 'paid' WHERE id = ?`).run(row.id);
  await domainSalesTick(env, Date.now() + 20 * 60_000);
  assert.equal(reg(db, "late.com")!.state, "registered");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0, "not refunded: it is ours");
  // 409 on the call, and it is in our account: registered, not refunded
  cf.prices.set("dup.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "dup.com" });
  cf.register = "409-ours";
  await pay(env, db, "dup.com");
  assert.equal(reg(db, "dup.com")!.state, "registered");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  // Gone, and Cloudflare can't say whether it is ours: no refund yet
  cf.register = "400";
  cf.getFails = true;
  cf.prices.set("unsure.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "unsure.com" });
  await pay(env, db, "unsure.com");
  assert.equal(reg(db, "unsure.com")!.state, "registering");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  cf.getFails = false;
  // A stale "registering" read while the row was refunded meanwhile: the owner hears of it
  const stale = await registeringRow(db, env, "orphan.com", 20 * 60_000);
  db.prepare(`UPDATE domain_registration SET state = 'refunded', refund_id = 're_x' WHERE id = ?`).run(stale.id);
  cf.status = { state: "succeeded" };
  await followRegistration(env, stale);
  assert.equal(reg(db, "orphan.com")!.state, "refunded");
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /orphan\.com is registered on our card, but its purchase is refunded/.test(m.subject)));
});

await test("429 and 5xx: tried again, never refunded on the spot", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("busy.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "busy.com" });
  cf.register = "429";
  await pay(env, db, "busy.com");
  assert.equal(reg(db, "busy.com")!.state, "registering");
  assert.match(reg(db, "busy.com")!.error!, /rate limited/);
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  cf.register = "201";
  await domainSalesTick(env, Date.now() + 20 * 60_000);
  assert.equal(reg(db, "busy.com")!.state, "registered");
});

await test("daily reconcile: a registration in the account without a live purchase, and a purchase Cloudflare doesn't list, alert the owner; 'missing' only from a complete list (result_info), paged by numbers or a cursor", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 300);
  assert.deepEqual(await reconcileRegistrations(env), { orphans: [], missing: [], complete: true, unclaimed: 0 });
  assert.ok(!emails.some((m) => /Domains:/.test(m.subject)));
  cf.registrations.set("stray.com", { status: "active", expires_at: new Date(Date.now() + 365 * DAY).toISOString(), auto_renew: true, created_at: new Date().toISOString() });
  cf.registrations.delete("mybakery.com");
  assert.deepEqual(await reconcileRegistrations(env), { orphans: ["stray.com"], missing: ["mybakery.com"], complete: true, unclaimed: 0 });
  const alert = emails.find((m) => m.to === "owner@op.example" && /Domains: 1 at the registrar without a row here, 1 purchases not at their registrar/.test(m.subject))!;
  assert.ok(/stray\.com \(Cloudflare\)/.test(alert.html!) && /mybakery\.com \(Cloudflare\)/.test(alert.html!) && !/\(Openprovider\)/.test(alert.html!), alert.html);
  // No result_info: the list may be cut short, so nothing is called missing
  cf.listMode = "none";
  assert.deepEqual(await reconcileRegistrations(env), { orphans: ["stray.com"], missing: [], complete: false, unclaimed: 0 });
  // 250 registrations: three pages by number, or a cursor, all collected
  for (let i = 0; i < 249; i++) cf.registrations.set(`bulk${i}.com`, { status: "active", expires_at: "2030-01-01T00:00:00.000Z", auto_renew: true, created_at: "2026-01-01T00:00:00.000Z" });
  for (const mode of ["pages", "cursor"] as const) {
    cf.listMode = mode;
    cf.calls.length = 0;
    const r = (await reconcileRegistrations(env))!;
    assert.equal(r.complete, true, mode);
    // Moved in (registered long ago, not renewing within 35 days): unclaimed, not alerted one by one
    assert.equal(r.orphans.length, 1, mode);
    assert.equal(r.unclaimed, 249, mode);
    assert.equal(cf.calls.filter((c) => c.method === "GET" && /\/registrations\?/.test(c.path)).length, 3, mode);
  }
});

await test("refresh: one 404 isn't enough; gone only when a complete list lacks it, or a second 404 on a later day", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 300);
  // 404, but the (complete) list still has it: a glitch, nothing changes
  cf.getFails = false;
  const keep = cf.registrations.get("mybakery.com")!;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = String(typeof input === "string" ? input : input.url);
    if (/\/registrar\/registrations\/mybakery\.com$/.test(new URL(u).pathname)) return new Response(JSON.stringify({ success: false, errors: [{ code: 404, message: "not found" }], result: null }), { status: 404 });
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    await refreshRegistrations(env);
    assert.equal(reg(db, "mybakery.com")!.state, "registered");
    assert.ok(reg(db, "mybakery.com")!.missing_since, "the first 404 remembered");
    // No usable list (no result_info) and gone from it: still one day only
    cf.listMode = "none";
    cf.registrations.delete("mybakery.com");
    await refreshRegistrations(env);
    assert.equal(reg(db, "mybakery.com")!.state, "registered", "same day: not yet");
    // The next day, still 404: gone
    await refreshRegistrations(env, Date.now() + DAY);
    assert.equal(reg(db, "mybakery.com")!.state, "lapsed");
  } finally {
    globalThis.fetch = realFetch;
  }
  // Found again before that: the 404 is forgotten
  const b = freshDb();
  resetCf();
  const env2 = envOf(b.d1);
  await registered(b.db, env2, "back.com", 300);
  b.db.prepare(`UPDATE domain_registration SET missing_since = '2020-01-01T00:00:00.000Z' WHERE domain = 'back.com'`).run();
  await refreshRegistrations(env2);
  assert.equal(reg(b.db, "back.com")!.missing_since, null);
  assert.ok(keep);
});

await test("paid twice (an old checkout paid after it was replaced): refunded; a refund that fails stays 'failed' and the tick retries it; 'already refunded' after Stripe's key window counts as done", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("twice.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "twice.com" });
  const first = reg(db, "twice.com")!;
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "twice.com" });
  const second = reg(db, "twice.com")!;
  assert.notEqual(first.id, second.id);
  // The old page is paid after all (Stripe's expire came too late)
  const pi = `pi_${first.id.slice(3, 11)}`;
  payments.set(pi, { id: pi, status: "succeeded", amount_received: first.price_cents, currency: "usd", metadata: { op_kind: "domain_purchase", registration_id: first.id }, customer: "cus_ada", payment_method: "pm_card" });
  refundFails = true;
  await webhook(env, "checkout.session.completed", { id: first.checkout_session_id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: pi, metadata: { op_kind: "domain_purchase", registration_id: first.id } });
  let row = q(db, `SELECT * FROM domain_registration WHERE id = ?`, first.id)[0];
  assert.equal(row.state, "failed");
  assert.equal(row.refund_id, null);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /refund pending/.test(m.subject) && /tried again every 15 minutes/.test(m.html || "")));
  assert.equal(registerCalls().length, 0, "never registered");
  // A day later Stripe says it was refunded already (the key's 24 hours are over): done
  refundFails = false;
  refundAlready = true;
  try {
    await domainSalesTick(env, Date.now() + 10 * 60_000);
  } finally {
    refundAlready = false;
  }
  row = q(db, `SELECT * FROM domain_registration WHERE id = ?`, first.id)[0];
  assert.equal(row.state, "refunded");
  assert.equal(row.refund_id, "already_refunded");
  assert.equal(reg(db, "twice.com")!.state, "checkout", "the new checkout is untouched");
});

await test("refunds record what Stripe refunded (VAT included)", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("vat.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "vat.com" });
  cf.register = "400";
  refundAmount = 1573;
  try {
    await pay(env, db, "vat.com", { cents: 1573 });
  } finally {
    refundAmount = null;
  }
  const r = q(db, `SELECT amount_cents FROM domain_payment WHERE kind = 'refund'`)[0];
  assert.equal(r.amount_cents, 1573);
});

await test("caps at the claim: two payments at once for the last place of the day: one registers, the other is refunded", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const n of ["p1.com", "p2.com", "p3.com", "p4.com"]) {
    cf.prices.set(n, { registrable: true });
    await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: n });
  }
  await pay(env, db, "p1.com");
  await pay(env, db, "p2.com");
  await Promise.all([pay(env, db, "p3.com"), pay(env, db, "p4.com")]);
  const states = ["p3.com", "p4.com"].map((n) => reg(db, n)!.state).sort();
  assert.deepEqual(states, ["refunded", "registered"]);
});

await test("DNS: a record of a domain that left (lapsed, transferred out) can't be deleted", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 300);
  const zone = cf.zones.get("mybakery.com")!;
  await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "add", type: "TXT", name: "@", content: "x=1" });
  const txt = cf.dns.get(zone)!.find((r) => r.type === "TXT")!;
  db.prepare(`UPDATE domain_registration SET state = 'transferred_out' WHERE domain = 'mybakery.com'`).run();
  const r = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "delete", id: txt.id });
  assert.equal(r!.status, 400);
  assert.ok(cf.dns.get(zone)!.some((x) => x.id === txt.id));
});

await test("DOMAIN_SALES_SANDBOX doesn't pause live rows: each row's calls go to its own registrar, from either worker", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  // A live domain, due for renewal
  const live = envOf(d1);
  await registered(db, live, "real.com", 34);
  // Then the worker runs in sandbox mode, and a sandbox purchase is running
  const box = envOf(d1, { DOMAIN_SALES_SANDBOX: "1" });
  cf.register = "202";
  cf.prices.set("box.com", { registrable: true });
  await route(box, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "box.com" });
  assert.equal(reg(db, "box.com")!.sandbox, 1);
  cf.calls.length = 0;
  // The sandbox worker still renews the live domain (live registrar), never charges the sandbox one
  assert.deepEqual(await runDomainRenewals(box), { charged: 1, failed: 0 });
  assert.equal(reg(db, "real.com")!.renewal_paid_for, reg(db, "real.com")!.expires_at);
  await refreshRegistrations(box);
  assert.ok(cf.calls.some((c) => c.path.includes("/registrar/registrations/real.com")), "the live row read from the live registrar");
  // The live worker follows the sandbox row, through the sandbox registrar only
  cf.calls.length = 0;
  cf.status = { state: "succeeded" };
  await domainSalesTick(live, Date.now() + 20 * 60_000);
  assert.equal(reg(db, "box.com")!.state, "registered");
  const boxCalls = cf.calls.filter((c) => c.path.includes("box.com"));
  assert.ok(boxCalls.length && boxCalls.every((c) => c.path.includes("/registrar-sandbox/")));
});

await test("registrar account: required, separate from the platform's; without it nothing runs, a domain's Stripe event answers 500 (retried) with an owner alert", async () => {
  emails.length = 0;
  const { d1 } = freshDb();
  const noAccount = envOf(d1, { CF_REGISTRAR_ACCOUNT_ID: undefined });
  assert.equal(await route(noAccount, "GET", "/dashboard/c1/domains"), null);
  const t = companyInfoTools({ db: d1, env: noAccount, companyId: "c1", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any).checkDomain as any;
  assert.match((await t.execute({ name: "mybakery.com" })).error, /isn't available yet/);
  // Someone else's event: passed on as before
  assert.equal(await handleDomainSaleEvent(noAccount, { type: "checkout.session.completed", data: { object: { metadata: { op_kind: "wallet_topup" } } } }), false);
  // A domain's: not acknowledged
  const res = await webhook(noAccount, "checkout.session.completed", { id: "cs_x", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_x", metadata: { op_kind: "domain_purchase", registration_id: "dr_x" } });
  assert.equal(res.status, 500);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /CF_REGISTRAR_TOKEN or CF_REGISTRAR_ACCOUNT_ID is missing/.test(m.subject)));
});

// ---------- Renewals ----------

async function registered(db: DatabaseSync, env: any, domain = "mybakery.com", daysLeft = 34) {
  cf.prices.set(domain, { registrable: true, reg: "10.00", ren: "11.00" });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain });
  await pay(env, db, domain);
  const expires = new Date(Date.now() + daysLeft * DAY).toISOString();
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = ?`).run(expires, domain);
  cf.registrations.get(domain)!.expires_at = expires;
  givenBefore(db);
  return reg(db, domain)!;
}
/** Its card was given before company_card existed: it pays the company's domains, not their renewals */
function givenBefore(db: DatabaseSync) {
  db.exec(`UPDATE company_card SET chosen_at = NULL, payment_method_id = NULL`);
}

await test("renewal: charged once 35 days before expiry (renewal price + 10%, idempotent key); not before; paid but not renewed at Cloudflare 25 days before: the owner looks", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const far = await registered(db, env, "later.com", 60);
  const row = await registered(db, env, "mybakery.com", 34);
  const r1 = await runDomainRenewals(env);
  assert.deepEqual(r1, { charged: 1, failed: 0 });
  const charge = stripeCalls.filter((c) => c.op === "charge");
  assert.equal(charge.length, 1);
  assert.equal(charge[0].args.cents, 1210);
  assert.equal(charge[0].args.key, `domain-renew-${row.id}-${row.expires_at}-1210`);
  assert.equal(charge[0].args.paymentMethod, "pm_card");
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
  assert.equal(reg(db, "later.com")!.renewal_paid_for, null, "60 days away: not yet");
  assert.ok(emails.some((m) => /renewal paid/.test(m.subject)));
  await runDomainRenewals(env);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 1, "once per expiry");
  // The same expiry in another form from Cloudflare: still the same renewal, no second charge
  cf.registrations.get("mybakery.com")!.expires_at = row.expires_at!.replace(/Z$/, "+00:00");
  await refreshRegistrations(env);
  assert.equal(reg(db, "mybakery.com")!.expires_at, row.expires_at);
  await runDomainRenewals(env);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 1, "the same expiry, once");
  // Cloudflare renewed: the new expiry read back; next year's charge waits for it
  const next = new Date(Date.parse(row.expires_at!) + 365 * DAY).toISOString();
  cf.registrations.get("mybakery.com")!.expires_at = next;
  await refreshRegistrations(env);
  assert.equal(reg(db, "mybakery.com")!.expires_at, next);
  // Paid, and still not renewed with 20 days left
  db.prepare(`UPDATE domain_registration SET expires_at = ?, renewal_paid_for = ? WHERE id = ?`).run(new Date(Date.now() + 20 * DAY).toISOString(), new Date(Date.now() + 20 * DAY).toISOString(), far.id);
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = expires_at WHERE id = ?`).run(far.id);
  await runDomainRenewals(env);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /paid but not renewed/.test(m.subject)));
});

await test("renewal fails: auto-renew off at Cloudflare at once, the founder emailed with the link to pay, the owner alerted, never charged again; paying by hand turns it back on", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env);
  chargeMode = "declined";
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  const now = reg(db, "mybakery.com")!;
  assert.equal(now.auto_renew, 0);
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false);
  assert.ok(cf.calls.some((c) => c.method === "PATCH" && c.body?.auto_renew === false));
  const mail = emails.find((m) => m.to === "ada@acme.example" && /wasn't renewed/.test(m.subject))!;
  assert.match(mail.text, /dashboard\/acme\/domains\?renew=mybakery\.com/);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /renewal charge failed/.test(m.subject)));
  await runDomainRenewals(env);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 1, "no second try");
  // The page's renewal by hand: Stripe's page for 1 year; paid: auto-renew back on
  const r = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/renew");
  assert.equal(r!.status, 303);
  const co = stripeCalls.filter((c) => c.op === "checkout").pop()!.args;
  assert.equal(co.cents, 1210);
  assert.equal(co.metadata.op_kind, "domain_renewal");
  payments.set("pi_manual", { id: "pi_manual", status: "succeeded", amount_received: 1210, currency: "usd", metadata: co.metadata, customer: "cus_ada", payment_method: "pm_new" });
  await webhook(env, "checkout.session.completed", { id: "cs_r", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_manual", metadata: co.metadata });
  const after = reg(db, "mybakery.com")!;
  assert.equal(after.renewal_paid_for, row.expires_at);
  assert.equal(after.auto_renew, 1);
  assert.equal(after.payment_method_id, "pm_card", "paid once with another card: not kept, nobody chose that");
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, true);
  chargeMode = "succeeded";
});

await test("renewal: Stripe unreachable is tried again tomorrow, but with 33 days left it counts as failed; a deleted company's domain isn't charged (and its email doesn't speak of a card)", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 34);
  chargeMode = "network";
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1);
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() + 32.5 * DAY).toISOString());
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  chargeMode = "succeeded";
  stripeCalls.length = 0;
  emails.length = 0;
  await registered(db, env, "gone.com", 34);
  db.prepare(`DELETE FROM "company" WHERE id = 'c1'`).run();
  await runDomainRenewals(env);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
  assert.equal(reg(db, "gone.com")!.auto_renew, 0);
  const mail = emails.find((m) => m.to === "ada@acme.example" && /gone\.com/.test(m.subject) && !/is yours/.test(m.subject))!;
  assert.match(mail.subject, /won't renew/);
  assert.doesNotMatch(mail.text, /charge|card/i);
});

await test("renewal: Cloudflare refuses turning auto-renew off: the owner is told to do it by hand, and the 15-minute tick keeps trying until it sticks", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env);
  chargeMode = "declined";
  cf.patchFails = true;
  await runDomainRenewals(env);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /TURN AUTO-RENEW OFF BY HAND/.test(m.subject)));
  await domainSalesTick(env);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1);
  cf.patchFails = false;
  await domainSalesTick(env);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false);
  chargeMode = "succeeded";
});

await test("renewal payments that can't count are refunded (per payment) with an alert: a second payment for the same year, an old expiry; the same payment's webhook again is not", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env);
  await runDomainRenewals(env);
  const charged = stripeCalls.find((c) => c.op === "charge")!;
  const chargedPi = [...payments.values()].find((p) => p.metadata?.op_kind === "domain_renewal_charge" && p.metadata.registration_id === row.id)!;
  // The charge's own webhook after its answer: nothing
  await webhook(env, "payment_intent.succeeded", { id: chargedPi.id, object: "payment_intent", metadata: chargedPi.metadata });
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  assert.ok(charged);
  // A renewal paid by hand for the same year as well: refunded
  const meta = { op_kind: "domain_renewal", registration_id: row.id, for_expiry: row.expires_at! };
  payments.set("pi_dup", { id: "pi_dup", status: "succeeded", amount_received: 1210, currency: "usd", metadata: meta, customer: "cus_ada", payment_method: "pm_card" });
  await webhook(env, "checkout.session.completed", { id: "cs_dup", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_dup", metadata: meta });
  let refunds = stripeCalls.filter((c) => c.op === "refund");
  assert.deepEqual(refunds.map((r) => r.args), [{ paymentIntent: "pi_dup", key: "domain-renew-refund-pi_dup" }]);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /renewal payment refunded/.test(m.subject)));
  // Again (a replay): no second refund
  await webhook(env, "checkout.session.completed", { id: "cs_dup", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_dup", metadata: meta });
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 1);
  // For an expiry that isn't the current one: refunded
  const old = { ...meta, for_expiry: "2020-01-01T00:00:00.000Z" };
  payments.set("pi_old", { id: "pi_old", status: "succeeded", amount_received: 1210, currency: "usd", metadata: old, customer: "cus_ada", payment_method: "pm_card" });
  await webhook(env, "checkout.session.completed", { id: "cs_old", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_old", metadata: old });
  refunds = stripeCalls.filter((c) => c.op === "refund");
  assert.equal(refunds.pop()!.args.key, "domain-renew-refund-pi_old");
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
});

await test("B2: the same renewal payment settled twice at once (the cron's charge answer and its webhook): counted once, never refunded, its VAT kept", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, { STRIPE_TAX: "1" });
  const row = await registered(db, env, "mybakery.com", 34);
  const meta = { op_kind: "domain_renewal_charge", registration_id: row.id, for_expiry: row.expires_at!, domain: row.domain, user_id: "u1", tax_cents: "294" };
  payments.set("pi_b2", { id: "pi_b2", status: "succeeded", amount_received: 1694, currency: "usd", metadata: meta, customer: "cus_ada", payment_method: "pm_card" });
  for (let round = 0; round < 3; round++) {
    await Promise.all([
      settleRenewal(env, row.id, "pi_b2", row.expires_at!),
      webhook(env, "payment_intent.succeeded", { id: "pi_b2", object: "payment_intent", metadata: meta }),
      settleRenewal(env, row.id, "pi_b2", row.expires_at!)
    ]);
  }
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0, "never refunded");
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
  const rows = q(db, `SELECT state, tax_cents FROM domain_payment WHERE payment_intent_id = 'pi_b2'`);
  assert.deepEqual(rows, [{ state: "succeeded", tax_cents: 294 }]);
  assert.equal(emails.filter((m) => /renewal paid/.test(m.subject)).length, 1);
  // Two different payments for the same year at once: one counts, the other is refunded (and the counted one never)
  payments.set("pi_b2_other", { id: "pi_b2_other", status: "succeeded", amount_received: 1694, currency: "usd", metadata: { ...meta, op_kind: "domain_renewal" }, customer: "cus_ada", payment_method: "pm_card" });
  await Promise.all([settleRenewal(env, row.id, "pi_b2_other", row.expires_at!), settleRenewal(env, row.id, "pi_b2", row.expires_at!)]);
  const refunds = stripeCalls.filter((c) => c.op === "refund").map((c) => c.args.paymentIntent);
  assert.deepEqual(refunds, ["pi_b2_other"]);
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
});

await test("B2: two different renewal payments for the same year settled at once: exactly one counts, the other is refunded", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "race2.com", 34);
  const meta = { op_kind: "domain_renewal", registration_id: row.id, for_expiry: row.expires_at!, domain: row.domain, user_id: "u1" };
  for (const id of ["pi_x1", "pi_x2"]) payments.set(id, { id, status: "succeeded", amount_received: 1210, currency: "usd", metadata: meta, customer: "cus_ada", payment_method: "pm_card" });
  await Promise.all([settleRenewal(env, row.id, "pi_x1", row.expires_at!), settleRenewal(env, row.id, "pi_x2", row.expires_at!)]);
  const counted = q(db, `SELECT payment_intent_id FROM domain_payment WHERE kind = 'renewal' AND state = 'succeeded'`).map((r) => r.payment_intent_id);
  const refunded = stripeCalls.filter((c) => c.op === "refund").map((c) => c.args.paymentIntent);
  assert.equal(counted.length, 1);
  assert.equal(refunded.length, 1);
  assert.notEqual(counted[0], refunded[0], "never the one that counted");
});

/** A renewal payment whose settle stopped half-way: its claim row, `ago` ms old. */
function stuckClaim(db: DatabaseSync, row: RegRow, pi: string, ago: number) {
  const at = new Date(Date.now() - ago).toISOString();
  db.prepare(
    `INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, cost_cents, payment_intent_id, for_expiry, claimed_at, created_at) VALUES (?, ?, 'renewal', 'claimed', 1694, 1100, ?, ?, ?, ?)`
  ).run(`dp_${pi}`, row.id, pi, row.expires_at, at, at);
}

await test("a stuck claim (the worker died between the claim and counting it): a fresh one is left alone, a stale one is taken over by the webhook's retry and counted", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "stuck.com", 34);
  const meta = { op_kind: "domain_renewal_charge", registration_id: row.id, for_expiry: row.expires_at!, domain: row.domain, user_id: "u1" };
  payments.set("pi_stuck", { id: "pi_stuck", status: "succeeded", amount_received: 1210, currency: "usd", metadata: meta, customer: "cus_ada", payment_method: "pm_card" });
  stuckClaim(db, row, "pi_stuck", 60_000);
  await webhook(env, "payment_intent.succeeded", { id: "pi_stuck", object: "payment_intent", metadata: meta });
  assert.equal(reg(db, "stuck.com")!.renewal_paid_for, null, "a fresh claim: another settle may still be running");
  db.prepare(`UPDATE domain_payment SET claimed_at = ? WHERE id = 'dp_pi_stuck'`).run(new Date(Date.now() - 10 * 60_000).toISOString());
  await webhook(env, "payment_intent.succeeded", { id: "pi_stuck", object: "payment_intent", metadata: meta });
  assert.equal(reg(db, "stuck.com")!.renewal_paid_for, row.expires_at);
  assert.equal(reg(db, "stuck.com")!.renewal_paid_pi, "pi_stuck");
  assert.equal(q(db, `SELECT state FROM domain_payment WHERE id = 'dp_pi_stuck'`)[0].state, "succeeded");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  // The cron charges nothing more this year
  await runDomainRenewals(env);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
});

await test("a stuck claim after it already counted (died before 'succeeded'): the tick takes it over, never refunds it, keeps its VAT; a 'domain left' refund finds it; still stuck after an hour, the owner is told", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, { STRIPE_TAX: "1" });
  const row = await registered(db, env, "half.com", 34);
  const meta = { op_kind: "domain_renewal_charge", registration_id: row.id, for_expiry: row.expires_at!, domain: row.domain, user_id: "u1", tax_cents: "294" };
  payments.set("pi_half", { id: "pi_half", status: "succeeded", amount_received: 1694, currency: "usd", metadata: meta, customer: "cus_ada", payment_method: "pm_card" });
  stuckClaim(db, row, "pi_half", 10 * 60_000);
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = expires_at, renewal_paid_pi = 'pi_half' WHERE id = ?`).run(row.id);
  // Its refund on purpose (the domain left) would find it even before the takeover
  await domainSalesTick(env);
  assert.deepEqual(q(db, `SELECT state, tax_cents FROM domain_payment WHERE id = 'dp_pi_half'`), [{ state: "succeeded", tax_cents: 294 }]);
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0, "the payment that counted is not refunded");
  await domainSalesTick(env);
  // Another domain: counted, stuck 'claimed', then it leaves our account: its renewal is refunded
  const r2 = await registered(db, env, "leaves.com", 34);
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE id = ?`).run(new Date(Date.now() - 400 * DAY).toISOString(), r2.id);
  payments.set("pi_leaves", { id: "pi_leaves", status: "succeeded", amount_received: 1694, currency: "usd", metadata: { ...meta, registration_id: r2.id, for_expiry: r2.expires_at!, domain: r2.domain }, customer: "cus_ada", payment_method: "pm_card" });
  stuckClaim(db, r2, "pi_leaves", 60_000);
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = expires_at, renewal_paid_pi = 'pi_leaves', transfer_state = 'requested' WHERE id = ?`).run(r2.id);
  cf.registrations.delete("leaves.com");
  await refreshRegistrations(env);
  assert.equal(reg(db, "leaves.com")!.state, "transferred_out");
  assert.ok(stripeCalls.some((c) => c.op === "refund" && c.args.paymentIntent === "pi_leaves"));
  // A claim that can't be finished (Stripe can't read the payment): after an hour, the owner hears of it
  const r3 = await registered(db, env, "lost.com", 300);
  stuckClaim(db, r3, "pi_lost", 2 * 3600_000);
  await domainSalesTick(env);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /renewal payment stuck: pi_lost/.test(m.subject)));
});

await test("the cron charged the card but settling fails (Stripe's read throws): no 'renewal failed', auto-renew stays on; the webhook settles it", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "flaky.com", 32);
  const realPayment = domainStripe.payment;
  domainStripe.payment = async (e, id) => {
    if (id.startsWith("pi_renew_")) throw Object.assign(new Error("Stripe read timed out"), { type: "StripeConnectionError" });
    return realPayment(e, id);
  };
  try {
    assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  } finally {
    domainStripe.payment = realPayment;
  }
  const r = reg(db, "flaky.com")!;
  assert.equal(r.auto_renew, 1);
  assert.equal(r.renewal_failed_for, null);
  assert.ok(!emails.some((m) => /wasn't renewed|renewal charge failed/.test(m.subject)));
  const pi = [...payments.values()].find((p) => p.metadata?.registration_id === r.id && p.metadata.op_kind === "domain_renewal_charge")!;
  await webhook(env, "payment_intent.succeeded", { id: pi.id, object: "payment_intent", metadata: pi.metadata });
  assert.equal(reg(db, "flaky.com")!.renewal_paid_for, r.expires_at);
});

await test("pricing v3: the renewal is taken from the owner's wallet 35 days before (no card per domain, no Stripe charge), once; above the limits or short: an email, tried again daily, at 33 days auto-renew off; the owner's click on the page pays from the wallet; no 'Add a card' prompt", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  const row = await registered(db, env, "mybakery.com", 34);
  const short = await registered(db, env, "short.com", 34);
  const limit = await registered(db, env, "limit.com", 34);
  const at = new Date().toISOString();
  // Ada's wallet: $15, a card, auto-recharge off (not auto-charge ready: the balance only)
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES ('u1', ?, ?, 0, 'pm_w', 'visa 4242')`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 15000000, 'pi:t1', ?)`).run(at);
  // limit.com waits for later; short.com: the first renewal takes the money
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() + 60 * DAY).toISOString(), limit.id);
  const r1 = await runDomainRenewals(v3);
  assert.deepEqual(r1, { charged: 1, failed: 0 }, "one paid, the other short");
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0, "no card charged");
  const debits = q(db, `SELECT ref, amount_micros FROM wallet_ledger WHERE kind = 'domain'`);
  assert.equal(debits.length, 1);
  assert.equal(debits[0].amount_micros, -1210 * 10_000);
  const paidRow = [row, short].map((r) => reg(db, r.domain)!).find((r) => r.renewal_paid_for)!;
  const shortRow = [row, short].map((r) => reg(db, r.domain)!).find((r) => !r.renewal_paid_for)!;
  assert.match(paidRow.renewal_paid_pi!, /^wallet:domain:renew:/);
  assert.ok(emails.some((m) => /renewal paid/.test(m.subject) && /usage wallet/.test(m.text)));
  const notice = emails.filter((m) => /Action needed: renewing/.test(m.subject));
  assert.equal(notice.length, 1);
  assert.match(notice[0].text, /\/billing/);
  await runDomainRenewals(v3);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 1, "once per expiry");
  assert.equal(emails.filter((m) => /Action needed: renewing/.test(m.subject)).length, 1, "one notice");
  // The owner's click on the page: from the wallet once it has the money
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 20000000, 'pi:t2', ?)`).run(at);
  const checkouts = stripeCalls.filter((c) => c.op === "checkout").length;
  const byHand = await route(v3, "POST", `/api/company/c1/registrations/${shortRow.domain}/renew`);
  assert.equal(byHand!.status, 303);
  assert.match(byHand!.headers.get("location") || "", /done=renewed/);
  assert.equal(stripeCalls.filter((c) => c.op === "checkout").length, checkouts, "no Stripe page");
  assert.ok(reg(db, shortRow.domain)!.renewal_paid_for);
  // Above the per-purchase limit (auto-charge ready, limit $10): not taken; at 33 days auto-renew off
  db.prepare(`UPDATE wallet SET auto_on = 1, purchase_limit_cents = 1000 WHERE user_id = 'u1'`).run();
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() + 34 * DAY).toISOString(), limit.id);
  emails.length = 0;
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 0 });
  assert.match(emails.find((m) => /Action needed: renewing limit\.com/.test(m.subject))!.text, /above your spending limits/);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 2, "not taken");
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() + 32 * DAY).toISOString(), limit.id);
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 1 });
  assert.equal(reg(db, "limit.com")!.auto_renew, 0, "we never pay Cloudflare for it");
  assert.equal(cf.registrations.get("limit.com")!.auto_renew, false);
  // The page and the AI: no card prompt (a domain without a card of its own)
  db.prepare(`UPDATE domain_registration SET payment_method_id = NULL WHERE id = ?`).run(limit.id);
  for (const billing of [true, false]) {
    const v = regView({ ...reg(db, "limit.com")!, auto_renew: 1, renewal_failed_for: null }, Date.now(), billing);
    assert.ok(!("needsCard" in v) && !("cardFirst" in v));
  }
});

await test("pricing v3 before the notice's date: a domain with its own card is charged on it as before; one without (handed over) from the owner's wallet; two runs at once take it once", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = env;
  const carded = await registered(db, env, "mybakery.com", 34);
  const bare = await registered(db, env, "handed.com", 34);
  db.prepare(`UPDATE domain_registration SET payment_method_id = NULL, handed_over_at = ? WHERE id = ?`).run(new Date().toISOString(), bare.id);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES ('u1', ?, ?, 0, 'pm_w', 'visa 4242')`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:t1', ?)`).run(at);
  // Two runs at once: one debit counts, nothing given back twice
  const [a, b] = await Promise.all([walletRenewal(v3, reg(db, "handed.com")!), walletRenewal(v3, reg(db, "handed.com")!, { founderId: "u1" })]);
  assert.ok(a.ok || b.ok);
  const net = q(db, `SELECT COALESCE(SUM(amount_micros), 0) AS s FROM wallet_ledger WHERE kind = 'domain'`)[0].s;
  assert.equal(net, -1210 * 10_000, "taken once");
  assert.match(reg(db, "handed.com")!.renewal_paid_pi!, /^wallet:/);
  const r = await runDomainRenewals(v3);
  assert.deepEqual(r, { charged: 1, failed: 0 }, "the card domain on its card");
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 1);
  assert.ok(!reg(db, carded.domain)!.renewal_paid_pi!.startsWith("wallet:"));
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = NULL WHERE id IN (?, ?)`).run(carded.id, bare.id);
  assert.doesNotMatch(String(regView(reg(db, "mybakery.com")!, Date.now(), false).renewal), /wallet/, "its card until the notice's date");
  assert.match(String(regView(reg(db, "handed.com")!, Date.now(), false).renewal), /owner's wallet/);
});

// ---------- A failed renewal: retried, reminded, the Retry button ----------

await test("a renewal failed because the wallet was short: retried by the daily run after a top-up (one debit, auto-renew on again, not turned off by the tick); limit and price-cap failures never retried; the owner reminded 14 and 3 days before the end, once each (not the 14-day one when it failed later); the Retry button on the domain page", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  // forgithub.com's case: first charged with 32 days left, the wallet empty, auto-recharge off
  const short = await registered(db, v3, "short.com", 32);
  const limit = await registered(db, v3, "limit.com", 32);
  const late = await registered(db, v3, "late.com", 10);
  adaWallet(db, 0);
  await renewalFailed(v3, limit, "over the spending limit");
  await renewalFailed(v3, late, "price above the confirmed one");
  assert.doesNotMatch(emails.find((m) => /late\.com wasn't renewed/.test(m.subject))!.text, /try again by ourselves/);
  emails.length = 0;
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 1 });
  const failMail = emails.find((m) => /short\.com wasn't renewed/.test(m.subject))!;
  assert.match(failMail.text, /click Retry next to it on your billing page: https:\/\/openpolsia\.com\/billing/);
  assert.match(failMail.text, /we try again by ourselves once a day until a week before it ends/);
  assert.match(failMail.text, /\?renew=short\.com/);
  assert.match(failMail.text, /Click "Let it end" next to Retry, and we stop retrying and reminding you/);
  for (const d of ["short.com", "limit.com", "late.com"]) assert.equal(reg(db, d)!.auto_renew, 0, `${d}: auto-renew off`);
  // The domain page: Retry instead of the auto-renew switch
  const page = await (await route(v3, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(page, /action="\/api\/company\/c1\/registrations\/short\.com\/renew"[^>]*><button class="small" type="submit">Retry the renewal<\/button><\/form> <form method="POST" action="\/api\/company\/c1\/registrations\/short\.com\/auto-renew"[^>]*><input type="hidden" name="on" value="0"><button class="small" type="submit">Let it end \(/);
  const debits = () => q(db, `SELECT ref, amount_micros FROM wallet_ledger WHERE kind = 'domain'`);
  // The next daily run, still short: nothing taken, no email (late.com failed 10 days before: no 14-day reminder)
  emails.length = 0;
  const T = Date.now();
  assert.deepEqual(await followFailedRenewals(v3, T + DAY), { paid: 0, reminded: 0 });
  assert.equal(debits().length, 0);
  assert.equal(emails.length, 0);
  // Topped up ($58): the next run pays it from the wallet, once; auto-renew on again here and at Cloudflare
  adaWallet(db, 58);
  assert.deepEqual(await followFailedRenewals(v3, T + 2 * DAY), { paid: 1, reminded: 0 });
  assert.equal(debits().length, 1);
  assert.equal(debits()[0].amount_micros, -1210 * 10_000);
  assert.match(debits()[0].ref, new RegExp(`^domain:renew:${short.id}:`));
  const after = reg(db, "short.com")!;
  assert.equal(after.renewal_paid_for, after.expires_at);
  assert.equal(after.auto_renew, 1);
  assert.equal(cf.registrations.get("short.com")!.auto_renew, true);
  assert.ok(emails.some((m) => /short\.com: renewal paid/.test(m.subject)));
  // Never charged twice: the next run, the owner's click, the 15-minute tick
  assert.deepEqual(await followFailedRenewals(v3, T + 3 * DAY), { paid: 0, reminded: 0 });
  assert.deepEqual(await walletRenewal(v3, reg(db, "short.com")!, { founderId: "u1" }), { ok: true });
  assert.equal(q(db, `SELECT COALESCE(SUM(amount_micros), 0) AS s FROM wallet_ledger WHERE kind = 'domain'`)[0].s, -1210 * 10_000, "taken once");
  await domainSalesTick(v3);
  assert.equal(reg(db, "short.com")!.auto_renew, 1, "paid: the tick leaves auto-renew on");
  assert.equal(cf.registrations.get("short.com")!.auto_renew, true);
  const page2 = await (await route(v3, "GET", "/dashboard/c1/domains"))!.text();
  assert.doesNotMatch(page2, /registrations\/short\.com\/renew/, "paid: no Retry");
  // Over the limit or the price cap: never retried, however much the wallet has
  assert.equal(debits().length, 1, "limit.com and late.com not taken");
  assert.equal(reg(db, "limit.com")!.renewal_paid_for, null);
  assert.equal(reg(db, "late.com")!.renewal_paid_for, null);
  // Reminders, to the owner, with /billing: late.com 3 days before its end (failed after the 14-day mark), limit.com 14 and 3 days before, once each
  emails.length = 0;
  const lateEnd = Date.parse(late.expires_at!);
  assert.deepEqual(await followFailedRenewals(v3, lateEnd - 3 * DAY + 60_000), { paid: 0, reminded: 1 });
  assert.deepEqual(await followFailedRenewals(v3, lateEnd - 2 * DAY), { paid: 0, reminded: 0 }, "once");
  const end = Date.parse(reg(db, "limit.com")!.expires_at!);
  assert.deepEqual(await followFailedRenewals(v3, end - 20 * DAY), { paid: 0, reminded: 0 }, "not yet; late.com ended");
  assert.deepEqual(await followFailedRenewals(v3, end - 14 * DAY + 60_000), { paid: 0, reminded: 1 });
  assert.deepEqual(await followFailedRenewals(v3, end - 13 * DAY), { paid: 0, reminded: 0 }, "once");
  assert.deepEqual(await followFailedRenewals(v3, end - 3 * DAY + 60_000), { paid: 0, reminded: 1 });
  assert.deepEqual(await followFailedRenewals(v3, end - 2 * DAY), { paid: 0, reminded: 0 }, "once");
  assert.deepEqual(await followFailedRenewals(v3, end + 60_000), { paid: 0, reminded: 0 }, "ended: nothing");
  const reminders = emails.filter((m) => /^Reminder: /.test(m.subject));
  assert.deepEqual(reminders.map((m) => m.subject.split(" ")[1]), ["late.com", "limit.com", "limit.com"]);
  for (const m of reminders) {
    assert.equal(m.to, "ada@acme.example");
    assert.match(m.text, /isn't paid, so it ends on \d{4}-\d{2}-\d{2}/);
    assert.match(m.text, /billing page: https:\/\/openpolsia\.com\/billing/);
    assert.doesNotMatch(m.text, /try again by ourselves/, "the owner's to pay");
    assert.match(m.text, /"Let it end"/);
  }
  assert.equal(debits().length, 1, "still not taken");
  // Turned off by the owner since, or a transfer out: no reminders
  db.prepare(`DELETE FROM billing_notice WHERE kind LIKE 'domain_renew_remind_%'`).run();
  db.prepare(`UPDATE domain_registration SET auto_renew_off_at = ? WHERE domain = 'limit.com'`).run(new Date().toISOString());
  assert.deepEqual(await followFailedRenewals(v3, end - 2 * DAY), { paid: 0, reminded: 0 });
  db.prepare(`UPDATE domain_registration SET auto_renew_off_at = NULL, transfer_state = 'requested', transfer_requested_at = ? WHERE domain = 'limit.com'`).run(new Date(end - 3 * DAY).toISOString());
  assert.deepEqual(await followFailedRenewals(v3, end - 2 * DAY), { paid: 0, reminded: 0 });
});

await test("a failed renewal: no automatic retry in the last 7 days (the owner's Retry only); Let it end stops retries and reminders; the tick turns auto-renew on again for one paid since (not the owner's choice, nor a transfer out)", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  await registered(db, v3, "a.com", 32);
  await registered(db, v3, "b.com", 32);
  adaWallet(db, 0);
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 2 });
  adaWallet(db, 58);
  const debits = () => q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length;
  // b.com: the owner lets it end (the auto-renew-off route): their choice, no more retries or reminders, no buttons
  const off = await route(v3, "POST", "/api/company/c1/registrations/b.com/auto-renew", { on: "0" });
  assert.equal(off!.status, 303);
  assert.equal(reg(db, "b.com")!.auto_renew_off_at, null, "it stops the retries too: the founder confirms it first");
  assert.equal((await confirmOff(v3, off!)).ok, true);
  assert.ok(reg(db, "b.com")!.auto_renew_off_at, "the owner's choice");
  const page = await (await route(v3, "GET", "/dashboard/c1/domains"))!.text();
  assert.doesNotMatch(page, /registrations\/b\.com\/renew/);
  // 7 days before the end, the wallet full: not taken by itself; the 14-day reminder (a.com only) has no "we try again"
  emails.length = 0;
  const end = Date.parse(reg(db, "a.com")!.expires_at!);
  assert.deepEqual(await followFailedRenewals(v3, end - DOMAIN_SALES.retryStopDays * DAY + 60_000), { paid: 0, reminded: 1 });
  assert.equal(debits(), 0, "the last week is the owner's");
  assert.deepEqual(emails.map((m) => m.subject.split(" ")[1]), ["a.com"]);
  assert.doesNotMatch(emails[0].text, /try again by ourselves/);
  assert.match(emails[0].text, /click Retry next to it on your billing page/);
  assert.deepEqual(await followFailedRenewals(v3, end - 3 * DAY + 60_000), { paid: 0, reminded: 1 }, "a.com's 3-day one; b.com none");
  assert.equal(debits(), 0);
  // The owner's Retry still pays in the last week
  const retry = await route(v3, "POST", "/api/company/c1/registrations/a.com/renew");
  assert.match(retry!.headers.get("location") || "", /done=renewed/);
  assert.equal(debits(), 1);
  assert.equal(reg(db, "a.com")!.auto_renew, 1);
  // The tick's repair: paid since, auto-renew off (an earlier tick, a race), not the owner's choice: on again
  db.prepare(`UPDATE domain_registration SET auto_renew = 0 WHERE domain = 'a.com'`).run();
  cf.registrations.get("a.com")!.auto_renew = false;
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = expires_at WHERE domain = 'b.com'`).run();
  await domainSalesTick(v3);
  assert.equal(reg(db, "a.com")!.auto_renew, 1, "on again");
  assert.equal(cf.registrations.get("a.com")!.auto_renew, true);
  assert.equal(reg(db, "b.com")!.auto_renew, 0, "the owner's choice stays");
  assert.notEqual(cf.registrations.get("b.com")!.auto_renew, true);
  // A transfer out requested: left off
  db.prepare(`UPDATE domain_registration SET auto_renew = 0, transfer_state = 'requested', transfer_requested_at = ? WHERE domain = 'a.com'`).run(new Date().toISOString());
  cf.registrations.get("a.com")!.auto_renew = false;
  await domainSalesTick(v3);
  assert.equal(reg(db, "a.com")!.auto_renew, 0, "transferring out: off");
});

// ---------- The renewal cap: above the confirmed price + 10%, only the owner's click pays ----------

/** A wallet for Ada with `usd` dollars and a card (auto-recharge off) */
function adaWallet(db: DatabaseSync, usd: number) {
  const at = new Date().toISOString();
  db.prepare(`INSERT OR IGNORE INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES ('u1', ?, ?, 0, 'pm_w', 'visa 4242')`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, ?, ?)`).run(usd * 1_000_000, `pi:t${crypto.randomUUID().slice(0, 6)}`, at);
}

await test("renewal cap: a price step within 10% of the confirmed one is read from Cloudflare and charged as usual (card and wallet), no email", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const card = await registered(db, env, "mybakery.com", 34);
  assert.equal(card.renewal_cost_cents, 1100);
  cf.domains.set("mybakery.com", { fees: { renewal_fee: 11.8, currency: "USD" } });
  assert.deepEqual(await checkRenewalPrices(env), { checked: 1, held: 0, unpriced: 0 });
  const r = reg(db, "mybakery.com")!;
  assert.equal(r.renewal_cost_cents, 1180, "Cloudflare's fee now");
  assert.equal(r.renewal_confirmed_cents, 1100, "the confirmed one kept");
  assert.equal(overRenewalCap(r), false);
  assert.equal(emails.filter((m) => /costs more to renew/.test(m.subject)).length, 0, "no email under the cap");
  // On its card (before the notice's date), at the new fee + 10%
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge")[0].args.cents, 1298);
  // Pricing v3: from the wallet, at the new fee too
  const { db: db2, d1: d2 } = freshDb();
  const v3 = envOf(d2, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  await registered(db2, envOf(d2), "wallet.com", 34);
  adaWallet(db2, 50);
  cf.domains.set("wallet.com", { fees: { renewal_fee: 12.1 } });
  assert.deepEqual(await checkRenewalPrices(v3), { checked: 1, held: 0, unpriced: 0 });
  assert.deepEqual(await runDomainRenewals(v3), { charged: 1, failed: 0 });
  assert.equal(q(db2, `SELECT amount_micros FROM wallet_ledger WHERE kind = 'domain'`)[0].amount_micros, -1331 * 10_000);
});

await test("renewal cap: above the confirmed price + 10% nothing is charged (neither card nor wallet); the owner is emailed once 60 days ahead with the renew link; not renewed by 33 days: auto-renew off and a second warning", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  await registered(db, env, "mybakery.com", 60);
  await registered(db, env, "wallet.com", 60);
  await registered(db, env, "far.com", 90);
  adaWallet(db, 100);
  for (const d of ["mybakery.com", "wallet.com", "far.com"]) cf.domains.set(d, { fees: { renewal_fee: "25.00" } });
  assert.deepEqual(await checkRenewalPrices(env), { checked: 2, held: 2, unpriced: 0 }, "far.com: more than 60 days out, not read");
  assert.equal(reg(db, "far.com")!.renewal_cost_cents, 1100);
  const mails = emails.filter((m) => /costs more to renew/.test(m.subject));
  assert.equal(mails.length, 2);
  const m = mails.find((x) => /mybakery\.com/.test(x.subject))!;
  assert.equal(m.to, "ada@acme.example");
  assert.match(m.text, /\$27\.50 a year, up from the \$12\.10 you agreed to/);
  assert.match(m.text, /dashboard\/acme\/domains\?renew=mybakery\.com/);
  assert.match(m.text, /we turn auto-renew off/);
  assert.match(String(regView(reg(db, "mybakery.com")!).renewal), /up from \$12\.10: not charged until renewed by hand/);
  await checkRenewalPrices(env);
  assert.equal(emails.filter((x) => /costs more to renew/.test(x.subject)).length, 2, "once per end date");
  // The charge day: not charged, on the card nor from the wallet (pricing v3)
  for (const d of ["mybakery.com", "wallet.com"]) db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = ?`).run(new Date(Date.now() + 34 * DAY).toISOString(), d);
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0, "no card charge");
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0, "no wallet debit");
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1, "still on: the owner may renew it until 33 days before");
  // 33 days before: auto-renew off at Cloudflare, the owner warned again with the link
  emails.length = 0;
  for (const d of ["mybakery.com", "wallet.com"]) db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = ?`).run(new Date(Date.now() + 32 * DAY).toISOString(), d);
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 2 });
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false, "we never pay Cloudflare for it");
  const warn = emails.find((x) => x.to === "ada@acme.example" && /mybakery\.com wasn't renewed/.test(x.subject))!;
  assert.match(warn.text, /more than the price you agreed to/);
  assert.match(warn.text, /\?renew=mybakery\.com/);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0);
});

await test("renewal cap: the owner's click on the renew link pays at the new price (Stripe's page before the charge day, or the wallet) and confirms it: next year's renewal at that price is automatic again", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "mybakery.com", 50);
  cf.domains.set("mybakery.com", { fees: { renewal_fee: 25 } });
  await checkRenewalPrices(env);
  // Not due yet (50 days), but held for the owner: the page renews it now
  const page = await route(env, "GET", "/dashboard/c1/domains?renew=mybakery.com");
  assert.match(await page!.text(), /\$27\.50/);
  const r = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/renew");
  assert.equal(r!.status, 303);
  const co = stripeCalls.filter((c) => c.op === "checkout").pop()!.args;
  assert.equal(co.cents, 2750);
  payments.set("pi_cap", { id: "pi_cap", status: "succeeded", amount_received: 2750, currency: "usd", metadata: co.metadata, customer: "cus_ada", payment_method: "pm_card" });
  await webhook(env, "checkout.session.completed", { id: "cs_cap", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_cap", metadata: co.metadata });
  let after = reg(db, "mybakery.com")!;
  assert.equal(after.renewal_paid_for, row.expires_at);
  assert.equal(after.renewal_confirmed_cents, 2500, "the price paid by hand is the confirmed one");
  assert.equal(overRenewalCap(after), false);
  // Next year at the same fee: charged by itself on the charge day
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() + 34 * DAY).toISOString(), row.id);
  emails.length = 0;
  await checkRenewalPrices(env);
  assert.equal(emails.filter((x) => /costs more to renew/.test(x.subject)).length, 0);
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").pop()!.args.cents, 2750);
  // Pricing v3: the click pays from the wallet and confirms the price too
  const { db: db2, d1: d2 } = freshDb();
  const v3 = envOf(d2, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  await registered(db2, envOf(d2), "wallet.com", 50);
  adaWallet(db2, 50);
  cf.domains.set("wallet.com", { fees: { renewal_fee: 25 } });
  await checkRenewalPrices(v3);
  assert.equal(overRenewalCap(reg(db2, "wallet.com")!), true);
  const w = await route(v3, "POST", "/api/company/c1/registrations/wallet.com/renew");
  assert.match(w!.headers.get("location") || "", /done=renewed/);
  after = reg(db2, "wallet.com")!;
  assert.ok(after.renewal_paid_for);
  assert.equal(after.renewal_confirmed_cents, 2500);
  assert.equal(q(db2, `SELECT amount_micros FROM wallet_ledger WHERE kind = 'domain'`)[0].amount_micros, -2750 * 10_000);
  // Not held (no price change): still only when due or failed
  const { db: db3, d1: d3 } = freshDb();
  await registered(db3, envOf(d3), "plain.com", 50);
  const early = await route(envOf(d3), "POST", "/api/company/c1/registrations/plain.com/renew");
  assert.match(await early!.text(), /Nothing to pay yet/);
});

const probes = () => cf.calls.filter((c) => c.method === "POST" && c.path.endsWith("/domain-check") && /^op[0-9a-f]{16}\./.test(c.body?.domains?.[0] || ""));

await test("renewal cap: no fee of the domain's own (moved-in domains): the ending's standard price, checked once per ending a run, only to raise the stored fee (never lowers an import's confirmed premium price); neither: counted as unpriced, the stored fee stays", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "a.com", 34);
  await registered(db, env, "b.com", 40);
  const gold = await registered(db, env, "gold.com", 40);
  db.prepare(`UPDATE domain_registration SET renewal_cost_cents = 90000 WHERE id = ?`).run(gold.id);
  // .com's standard renewal went up 4.5%: under the cap, charged at it
  cf.probeRen = "11.50";
  const before = probes().length;
  assert.deepEqual(await checkRenewalPrices(env), { checked: 3, held: 0, unpriced: 0 });
  assert.equal(probes().length - before, 1, "one check of the ending for three .com domains");
  assert.equal(reg(db, "a.com")!.renewal_cost_cents, 1150);
  assert.equal(reg(db, "a.com")!.renewal_confirmed_cents, 1100);
  assert.equal(reg(db, "gold.com")!.renewal_cost_cents, 90000, "the ending's price never lowers a domain's own");
  assert.equal(reg(db, "gold.com")!.renewal_confirmed_cents, null);
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge")[0].args.cents, 1265);
  // The ending far up: held, the owner emailed
  cf.probeRen = "30.00";
  assert.deepEqual(await checkRenewalPrices(env), { checked: 2, held: 1, unpriced: 0 }, "a.com is paid; gold.com stays");
  assert.equal(reg(db, "b.com")!.renewal_cost_cents, 3000);
  assert.ok(emails.some((m) => m.subject === "Action needed: b.com costs more to renew"));
  // No price from either source: unpriced, nothing changed
  cf.probeRen = null;
  db.prepare(`UPDATE domain_registration SET renewal_cost_cents = 1100, renewal_confirmed_cents = NULL WHERE domain = 'b.com'`).run();
  assert.deepEqual(await checkRenewalPrices(env), { checked: 0, held: 0, unpriced: 2 });
  assert.equal(reg(db, "b.com")!.renewal_cost_cents, 1100);
  assert.equal(reg(db, "gold.com")!.renewal_cost_cents, 90000);
});

await test("a fee under half a cent is never a $0 renewal: domainRenewalFee and toCents check the cents", () => {
  assert.equal(domainRenewalFee({ fees: { renewal_fee: 0.004 } }), null);
  assert.equal(domainRenewalFee({ renewal_fee: "0.001" }), null);
  assert.deepEqual(domainRenewalFee({ fees: { renewal_fee: 0.006 } }), { cents: 1, field: "fees.renewal_fee" });
  assert.equal(toCents("0.004"), null);
  assert.equal(toCents(0.004), null);
  assert.equal(toCents("10.44"), 1044);
});

await test("renewals: a domain that ended already is never charged (no card, no wallet), however its row looks", async () => {
  resetCf();
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  const row = await registered(db, env, "ended.com", 34);
  adaWallet(db, 50);
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 2 * DAY).toISOString(), row.id);
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0);
  assert.equal(reg(db, "ended.com")!.renewal_failed_for, null);
});

await test("renewal price check: skips auto-renew off (Cloudflare's or the owner's), a transfer out and an ended domain (no price read, no email); a price drop is passed on, the confirmed price kept", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const d of ["off.com", "chosen.com", "moving.com", "ended.com", "cheaper.com"]) {
    await registered(db, env, d, 34);
    // Out of today's purchase count (3 a day per company)
    db.prepare(`UPDATE domain_registration SET paid_at = '2026-01-01T00:00:00.000Z' WHERE domain = ?`).run(d);
    cf.domains.set(d, { fees: { renewal_fee: 25 } });
  }
  db.prepare(`UPDATE domain_registration SET auto_renew = 0 WHERE domain = 'off.com'`).run();
  db.prepare(`UPDATE domain_registration SET auto_renew_off_at = ? WHERE domain = 'chosen.com'`).run(new Date().toISOString());
  db.prepare(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = ? WHERE domain = 'moving.com'`).run(new Date().toISOString());
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = 'ended.com'`).run(new Date(Date.now() - DAY).toISOString());
  cf.domains.set("cheaper.com", { fees: { renewal_fee: 9 } });
  assert.deepEqual(await checkRenewalPrices(env), { checked: 1, held: 0, unpriced: 0 });
  for (const d of ["off.com", "chosen.com", "moving.com", "ended.com"]) {
    assert.ok(!cf.calls.some((c) => c.path.endsWith(`/registrar/domains/${d}`)), `${d}: no price read`);
    assert.equal(reg(db, d)!.renewal_cost_cents, 1100, d);
  }
  assert.equal(emails.filter((m) => /costs more to renew/.test(m.subject)).length, 0);
  const cheaper = reg(db, "cheaper.com")!;
  assert.equal(cheaper.renewal_cost_cents, 900, "the lower fee is passed on");
  assert.equal(cheaper.renewal_confirmed_cents, 1100);
  await runDomainRenewals(env);
  const charged = new Map(stripeCalls.filter((c) => c.op === "charge").map((c) => [c.args.metadata.domain, c.args.cents]));
  assert.equal(charged.get("cheaper.com"), 990, "at the lower fee + 10%");
  for (const d of ["off.com", "chosen.com", "moving.com", "ended.com"]) assert.ok(!charged.has(d), `${d}: not charged`);
});

await test("renewal price check: the email not sent (no email service, the day's cap) is tried again the next day, once sent never again; first seen above the cap after the 'renew by' date: no email with a past date, the failure email carries the link", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "retry.com", 50);
  cf.domains.set("retry.com", { fees: { renewal_fee: 25 } });
  const noMail = envOf(d1, { RESEND_API_KEY: undefined });
  assert.deepEqual(await checkRenewalPrices(noMail), { checked: 1, held: 1, unpriced: 0 });
  assert.equal(emails.filter((m) => /costs more to renew/.test(m.subject)).length, 0);
  assert.equal(q(db, `SELECT 1 FROM billing_notice WHERE kind = 'domain_renew_confirm'`).length, 0, "the claim given back");
  await checkRenewalPrices(env);
  await checkRenewalPrices(env);
  assert.equal(emails.filter((m) => m.subject === "Action needed: retry.com costs more to renew").length, 1);
  // Late: 32 days left when the higher price is first seen
  await registered(db, env, "late.com", 32);
  cf.domains.set("late.com", { fees: { renewal_fee: 25 } });
  emails.length = 0;
  assert.equal((await checkRenewalPrices(env)).held, 2);
  assert.equal(emails.filter((m) => /late\.com costs more/.test(m.subject)).length, 0, "no 'renew by' date in the past");
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  const warn = emails.find((m) => /late\.com wasn't renewed/.test(m.subject))!;
  assert.match(warn.text, /more than the price you agreed to/);
  assert.match(warn.text, /\?renew=late\.com/);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
});

await test("renewal by hand only when due or failed; none while a transfer out is requested", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 200);
  const early = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/renew");
  assert.equal(early!.status, 400);
  assert.match(await early!.text(), /Nothing to pay yet/);
  assert.equal(stripeCalls.filter((c) => c.op === "checkout" && c.args.metadata.op_kind === "domain_renewal").length, 0);
  db.prepare(`UPDATE domain_registration SET expires_at = ?, transfer_state = 'requested', transfer_requested_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() + 20 * DAY).toISOString(), new Date(Date.now() - 29 * DAY).toISOString());
  const moving = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/renew");
  assert.match(await moving!.text(), /transfer to another registrar was requested/);
  // A request older than 30 days stalled: renewed by hand as usual
  db.prepare(`UPDATE domain_registration SET transfer_requested_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() - 31 * DAY).toISOString());
  const stalled = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/renew");
  assert.doesNotMatch(await stalled!.text(), /transfer to another registrar was requested/);
});

await test("the daily renewal skips a domain being transferred out: no card or wallet charge, no failure, no email, also on its last days", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  const row = await registered(db, env, "mybakery.com", 34);
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE id = ?`).run(new Date(Date.now() - 400 * DAY).toISOString(), row.id);
  assert.equal((await requestTransferOut(env, { companyId: "c1", domain: "mybakery.com", userEmail: "ada@acme.example" })).ok, true);
  emails.length = 0;
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES ('u1', ?, ?, 0, 'pm_w', 'visa 4242')`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:t1', ?)`).run(at);
  for (const days of [34, 20, 2]) {
    db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() + days * DAY).toISOString(), row.id);
    assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 }, `card, ${days} days`);
    assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 0 }, `wallet, ${days} days`);
  }
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0, "no card charged");
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0, "no wallet charge");
  const after = reg(db, "mybakery.com")!;
  assert.equal(after.renewal_paid_for, null);
  assert.equal(after.renewal_failed_for, null);
  assert.equal(after.auto_renew, 1, "left as it is: the new registrar renews it");
  assert.equal(emails.filter((m) => m.to !== "owner@op.example").length, 0, "nothing to the founder");
  assert.match(await (await route(env, "GET", "/dashboard/c1/domains"))!.text(), /not charged: a transfer to another registrar was requested/);
  // From AUTO_RENEW_OFF_DAYS on: the owner is told once per end date (Cloudflare may renew it on our account)
  const open = emails.filter((m) => m.to === "owner@op.example" && /transfer out still open/.test(m.subject));
  assert.equal(open.length, 2, "one per end date (20 and 2 days left, none at 34), though each ran twice");
});

await test("a transfer out that stalled (over 30 days): renewed as usual and the owner told once per end date; asking again starts it anew", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "mybakery.com", 34);
  db.prepare(`UPDATE domain_registration SET registered_at = ?, transfer_state = 'requested', transfer_requested_at = ? WHERE id = ?`).run(new Date(Date.now() - 400 * DAY).toISOString(), new Date(Date.now() - 31 * DAY).toISOString(), row.id);
  const page = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(page, /stalled, renews as usual/);
  assert.match(page, /Request transfer out/, "the founder may ask again");
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
  await runDomainRenewals(env);
  assert.equal(emails.filter((m) => m.to === "owner@op.example" && /transfer out stalled/.test(m.subject)).length, 1);
  // Paid, then asked again: "paid but not renewed" still alerts while it is transferring out
  assert.equal((await requestTransferOut(env, { companyId: "c1", domain: "mybakery.com", userEmail: "ada@acme.example" })).ok, true);
  const again = reg(db, "mybakery.com")!;
  assert.ok(Date.parse(again.transfer_requested_at!) > Date.now() - 60_000, "a new request");
  db.prepare(`UPDATE domain_registration SET expires_at = ?, renewal_paid_for = ? WHERE id = ?`).run(new Date(Date.now() + 20 * DAY).toISOString(), new Date(Date.now() + 20 * DAY).toISOString(), row.id);
  await runDomainRenewals(env);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /paid but not renewed/.test(m.subject)));
});

await test("wallet renewal racing a transfer out request: not marked paid, the debit goes back", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  const row = await registered(db, env, "mybakery.com", 34);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES ('u1', ?, ?, 0, 'pm_w', 'visa 4242')`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:t1', ?)`).run(at);
  const before = reg(db, "mybakery.com")!;
  // The request lands between the run's read and its wallet charge
  db.prepare(`UPDATE domain_registration SET transfer_state = 'requested', transfer_requested_at = ? WHERE id = ?`).run(at, row.id);
  const w = await walletRenewal(v3, before);
  assert.equal(w.ok, false);
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, null);
  assert.equal(q(db, `SELECT COALESCE(SUM(amount_micros), 0) AS n FROM wallet_ledger WHERE kind = 'domain'`)[0].n, 0, "debit and its return");
});

await test("transfer out after this year's renewal was charged, before Cloudflare renewed: the renewal is refunded", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "mybakery.com", 34);
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE id = ?`).run(new Date(Date.now() - 400 * DAY).toISOString(), row.id);
  await runDomainRenewals(env);
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, row.expires_at);
  assert.equal((await requestTransferOut(env, { companyId: "c1", domain: "mybakery.com", userEmail: "ada@acme.example" })).ok, true);
  cf.registrations.delete("mybakery.com");
  await refreshRegistrations(env);
  assert.equal(reg(db, "mybakery.com")!.state, "transferred_out");
  const refund = stripeCalls.filter((c) => c.op === "refund");
  assert.equal(refund.length, 1);
  assert.match(refund[0].args.key, /^domain-renew-refund-pi_renew_/);
  assert.ok(emails.some((m) => m.to === "ada@acme.example" && /renewal payment refunded/.test(m.subject) && /moved to another registrar/.test(m.text)));
});

// ---------- Stripe Tax (STRIPE_TAX=1) ----------

await test("Stripe Tax: Checkout with automatic tax, billing address, VAT id and exclusive prices; nothing of it without the flag; the page says excl. VAT", async () => {
  const input = { customer: "cus_ada", cents: 1100, name: "Domain x.com, 1 year", description: "d", metadata: { op_kind: "domain_purchase" }, successUrl: "s", cancelUrl: "c", brand: {} as any };
  const on = checkoutParams({ STRIPE_TAX: "1" }, input) as any;
  assert.deepEqual(on.automatic_tax, { enabled: true });
  assert.equal(on.billing_address_collection, "required");
  assert.deepEqual(on.tax_id_collection, { enabled: true });
  assert.deepEqual(on.customer_update, { address: "auto", name: "auto" });
  assert.equal(on.line_items[0].price_data.tax_behavior, "exclusive");
  assert.equal(on.line_items[0].price_data.unit_amount, 1100);
  // The card is kept only when that was chosen on our page, and Stripe's page says which it is
  assert.equal(on.payment_intent_data.setup_future_usage, undefined);
  assert.match(on.custom_text.submit.message, /pays only this and isn't saved/);
  const kept = checkoutParams({}, { ...input, saveCardFor: "Acme" }) as any;
  assert.equal(kept.payment_intent_data.setup_future_usage, "off_session");
  assert.match(kept.custom_text.submit.message, /saved as Acme's own: its later domains and renewals can be charged to it, never another company's/);
  const off = checkoutParams({}, input) as any;
  for (const k of ["automatic_tax", "billing_address_collection", "tax_id_collection", "customer_update"]) assert.equal(off[k], undefined, k);
  assert.equal(off.line_items[0].price_data.tax_behavior, undefined);
  resetCf();
  const { d1 } = freshDb();
  cf.prices.set("mybakery.com", { registrable: true });
  const withTax = await (await route(envOf(d1, { STRIPE_TAX: "1" }), "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text();
  assert.match(withTax, /\$11\.00 a year, renews at \$11\.00 a year excl\. VAT/);
  assert.match(withTax, /1 year: \$11\.00 excl\. VAT<\/option>/);
  assert.match(withTax, /EU reverse charge/);
  const noTax = await (await route(envOf(d1), "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text();
  assert.doesNotMatch(noTax, /VAT/);
  const ai = (await checkNameForAi(envOf(d1, { STRIPE_TAX: "1" }), { companyId: "c1", name: "mybakery.com", origin: ORIGIN })) as any;
  assert.match(ai.vat, /excl\. VAT/);
});

await test("STRIPE_TAX on the off-session renewal: charged by an invoice with the VAT on top, the VAT kept with the payment; refunded whole when the domain left", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, { STRIPE_TAX: "1" });
  const row = await registered(db, env, "mybakery.com", 34);
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE id = ?`).run(new Date(Date.now() - 400 * DAY).toISOString(), row.id);
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  const charge = stripeCalls.find((c) => c.op === "charge")!.args;
  assert.deepEqual([charge.cents, charge.vat, charge.key], [1210, true, `domain-renew-${row.id}-${row.expires_at}-1210`], "the price without VAT: the invoice adds it");
  const pay = q(db, `SELECT * FROM domain_payment WHERE kind = 'renewal' AND state = 'succeeded'`)[0];
  assert.equal(pay.amount_cents, 1464);
  assert.equal(pay.tax_cents, 254);
  // Moved away before Cloudflare renewed: the renewal is refunded and Stripe lowers its VAT
  await requestTransferOut(env, { companyId: "c1", domain: "mybakery.com", userEmail: "ada@acme.example" });
  cf.registrations.delete("mybakery.com");
  await refreshRegistrations(env);
  assert.equal(stripeCalls.filter((c) => c.op === "refund" && c.args.paymentIntent === pay.payment_intent_id).length, 1);
  assert.equal(q(db, `SELECT tax_cents FROM domain_payment WHERE kind = 'refund'`)[0].tax_cents, 254, "the refund holds the payment's VAT: the builder share counts neither");
});

await test("the renewal's invoice can't be made (no address, Stripe Tax off, a balance at Stripe): still charged, without VAT, and we are told; a card that can't be used isn't asked twice", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, { STRIPE_TAX: "1" });
  await registered(db, env, "mybakery.com", 34);
  taxFails = { code: "stripe_tax_inactive", statusCode: 400 };
  try {
    assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
    const other = freshDb();
    const env2 = envOf(other.d1, { STRIPE_TAX: "1" });
    await registered(other.db, env2, "gone.com", 34);
    taxFails = { type: "StripeInvalidRequestError", code: "resource_missing", param: "payment_method", statusCode: 404 };
    const before = stripeCalls.filter((c) => c.op === "charge").length;
    assert.equal((await runDomainRenewals(env2)).charged, 0);
    assert.equal(stripeCalls.filter((c) => c.op === "charge").length, before + 1);
    stripeCalls.splice(stripeCalls.findLastIndex((c) => c.op === "charge"), 1);
  } finally {
    taxFails = null;
  }
  const charges = stripeCalls.filter((c) => c.op === "charge").map((c) => c.args);
  assert.deepEqual(charges.map((c) => [c.cents, !!c.vat]), [[1210, true], [1210, false]]);
  assert.equal(q(db, `SELECT amount_cents FROM domain_payment WHERE kind = 'renewal' AND state = 'succeeded'`)[0].amount_cents, 1210);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /no VAT on its renewal/.test(m.subject)));
});

await test("without STRIPE_TAX: no invoice and no VAT on renewals", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 34);
  await runDomainRenewals(env);
  assert.ok(!stripeCalls.find((c) => c.op === "charge")!.args.vat);
  assert.equal(stripeCalls.find((c) => c.op === "charge")!.args.cents, 1210);
});

// ---------- Transfer out, DNS ----------

await test("transfer out: refused in the first 60 days; then the owner gets the steps (5 days), the founder a confirmation; gone from the account: transferred out", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 300);
  const early = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/transfer-out");
  assert.equal(early!.status, 400);
  assert.match(await early!.text(), /60 days \(ICANN\)/);
  db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() - 61 * DAY).toISOString());
  const ok = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/transfer-out");
  assert.equal(ok!.status, 303);
  assert.equal(reg(db, "mybakery.com")!.transfer_state, "requested");
  const alert = emails.find((m) => m.to === "owner@op.example" && /Transfer out: mybakery\.com/.test(m.subject))!;
  assert.match(alert.html!, /authorization code/);
  assert.match(alert.html!, /ada@acme\.example/);
  assert.match(emails.find((m) => m.to === "ada@acme.example" && /transfer requested/.test(m.subject))!.text, /at mybakery\.com, without www\. Pick DNS that can point that to us/);
  // Another founder can't ask for it
  assert.equal((await requestTransferOut(env, { companyId: "c2", domain: "mybakery.com", userEmail: "bob@free.example" })).ok, false);
  cf.registrations.delete("mybakery.com");
  await refreshRegistrations(env);
  const row = reg(db, "mybakery.com")!;
  assert.equal(row.state, "transferred_out");
  assert.equal(row.transfer_state, "done");
});

await test("DNS: the page lists the zone's records; add and delete; the website's own CNAMEs stay", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 300);
  const add = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "add", type: "TXT", name: "@", content: "google-site-verification=abc" });
  assert.equal(add!.status, 303);
  const zone = cf.zones.get("mybakery.com")!;
  const txt = cf.dns.get(zone)!.find((r) => r.type === "TXT")!;
  assert.equal(txt.name, "mybakery.com");
  const bad = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "add", type: "A", name: "x", content: "not-an-ip" });
  assert.equal(bad!.status, 400);
  const ours = cf.dns.get(zone)!.find((r) => r.name === "www.mybakery.com")!;
  const keep = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "delete", id: ours.id });
  assert.equal(keep!.status, 400);
  const del = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/dns", { op: "delete", id: txt.id });
  assert.equal(del!.status, 303);
  assert.ok(!cf.dns.get(zone)!.some((r) => r.id === txt.id));
  const html = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(html, /www\.mybakery\.com/);
});

// ---------- Sandbox ----------

await test("sandbox: registrar-sandbox paths, no Stripe at all, no zone; registered on the click", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, { DOMAIN_SALES_SANDBOX: "1" });
  cf.prices.set("mybakery.com", { registrable: true });
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text();
  assert.match(page, /Register \(sandbox, no charge\)/);
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", FORM);
  assert.equal(res!.status, 303);
  assert.match(res!.headers.get("location")!, /\/dashboard\/acme\/domains\?done=bought&purchase=dr_[0-9a-f-]{36}$/);
  assert.equal(stripeCalls.length, 0);
  assert.ok(cf.calls.filter((c) => c.path.startsWith("/accounts/")).every((c) => c.path.startsWith(`/accounts/${REG_ACCOUNT}/registrar-sandbox/`)));
  const row = reg(db, "mybakery.com")!;
  assert.equal(row.state, "registered");
  assert.equal(row.sandbox, 1);
  assert.ok(!cf.calls.some((c) => c.path.startsWith("/zones")), "no zone or DNS in the sandbox");
  assert.deepEqual(await runDomainRenewals(env, Date.parse(row.expires_at!) - 10 * DAY), { charged: 0, failed: 0 });
});

// ---------- Records ----------

await test("records: domain rows and payments are never deleted (kept 2 years after expiry at least)", () => {
  const src = ["src/capabilities/domains/domain-sales.ts", "src/capabilities/domains/domain-sales-routes.ts", "src/worker.ts", "src/platform/trash.ts", "src/mcp/mcp-account.ts"]
    .map((f) => readFileSync(join(ROOT, f), "utf8"))
    .join("\n");
  assert.doesNotMatch(src, /DELETE FROM domain_(registration|payment)/);
});

// ---------- Follow-up: the live sandbox run (state, banner, phone, retry) ----------

await test("state or province is required (Cloudflare refuses an address without one), never sent empty; the phone goes as E.164 whatever the founder typed", async () => {
  const noState = cleanContact({ ...FORM, state: "" });
  assert.ok("error" in noState);
  assert.match((noState as any).error, /state or province/);
  assert.match((noState as any).error, /Noord-Holland/);
  for (const [typed, want] of [
    ["+31 6 12345678", "+31612345678"],
    ["+31 (0)6 1234-5678", "+31612345678"],
    ["0031 6 12345678", "+31612345678"],
    ["+1 (415) 555-0100", "+14155550100"],
    ["+44 20 7946 0958", "+442079460958"]
  ]) {
    const c = cleanContact({ ...FORM, phone: typed });
    assert.ok("contact" in c, typed);
    assert.equal((c as any).contact.phone, want, typed);
  }
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("mybakery.com", { registrable: true });
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text();
  assert.match(page, /State or province<input name="state" required/);
  assert.doesNotMatch(page, /State or province \(optional\)/);
  assert.match(page, /Noord-Holland/);
  const refused = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, state: " " });
  assert.equal(refused!.status, 400);
  assert.match(await refused!.text(), /Enter the state or province/);
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, phone: "+31 (0)6 1234 5678" });
  await pay(env, db, "mybakery.com");
  const reg0 = registerCalls()[0].body.contacts.registrant;
  assert.equal(reg0.phone, "+31.612345678");
  assert.equal(reg0.postal_info.address.state, "Noord-Holland");
});

await test("the registrar gets the phone dotted after the country code (+31.612345678), and its errors in full with the field they point at", () => {
  for (const [e164, want] of [
    ["+31612345678", "+31.612345678"],
    ["+14155550100", "+1.4155550100"],
    ["+442079460958", "+44.2079460958"],
    ["+79161234567", "+7.9161234567"],
    ["+35312345678", "+353.12345678"],
    ["+420601123456", "+420.601123456"],
    ["+5511912345678", "+55.11912345678"],
    ["+971501234567", "+971.501234567"],
    ["+31.612345678", "+31.612345678"]
  ]) assert.equal(eppPhone(e164), want, e164);
  assert.equal(
    errorText([{ code: 1001, message: "Invalid data", source: { pointer: "/contacts/registrant/phone" } }, { code: 1002, message: "Invalid data", source: { pointer: "/contacts/registrant/postal_info/address/state" } }], 400),
    "Invalid data (/contacts/registrant/phone); Invalid data (/contacts/registrant/postal_info/address/state)"
  );
  assert.equal(errorText([], 502), "Cloudflare returned 502");
});

await test("the banner after a purchase says what really happened: refused (sandbox) with why and 'Try again'; registered; being registered; refunded (live)", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const box = envOf(d1, { DOMAIN_SALES_SANDBOX: "1" });
  cf.prices.set("nope.com", { registrable: true });
  cf.register = "400";
  const res = await route(box, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "nope.com" });
  const back = new URL(res!.headers.get("location")!);
  assert.equal(reg(db, "nope.com")!.state, "failed");
  const html = await (await route(box, "GET", back.pathname + back.search))!.text();
  assert.doesNotMatch(html, /Registered \(sandbox\)/);
  assert.match(html, /nope\.com couldn&#39;t be registered \(sandbox\): contacts\.registrant\.phone is invalid\. Fix it below and try again\.|nope\.com couldn't be registered \(sandbox\): contacts\.registrant\.phone is invalid\. Fix it below and try again\./);
  assert.match(html, /class="box bad"/);
  assert.match(html, /href="\/dashboard\/acme\/domains\?buy=nope\.com&amp;years=1">Try again</);
  // The founder tries again: a new purchase of the same name works
  cf.register = "201";
  const again = await route(box, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "nope.com" });
  const back2 = new URL(again!.headers.get("location")!);
  const ok = await (await route(box, "GET", back2.pathname + back2.search))!.text();
  assert.match(ok, /nope\.com is registered \(sandbox\)\./);
  assert.match(ok, /class="box ok"/);
  // The old failed row no longer offers "Try again" (the newest one is registered)
  assert.doesNotMatch(ok, /Try again/);
  // Live: being registered (the webhook hasn't come yet), and refunded
  const live = envOf(d1);
  cf.prices.set("later.com", { registrable: true });
  await route(live, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "later.com" });
  const laterId = reg(db, "later.com")!.id;
  assert.match(await (await route(live, "GET", `/dashboard/c1/domains?done=paid&purchase=${laterId}`))!.text(), /Paid\. later\.com is being registered: this page shows it in a minute\./);
  cf.register = "400";
  await pay(live, db, "later.com");
  assert.match(await (await route(live, "GET", `/dashboard/c1/domains?done=paid&purchase=${laterId}`))!.text(), /Your payment is refunded\./);
  // Something that isn't a domain in the address: the plain banner, nothing echoed
  const odd = await (await route(live, "GET", "/dashboard/c1/domains?done=paid&domain=%3Cb%3E"))!.text();
  assert.doesNotMatch(odd, /&lt;b&gt;|%3Cb%3E/);
});

await test("what an ending asks from its holder is asked before paying (Cloudflare refuses without)", async () => {
  for (const answers of [true, false]) {
    resetCf();
    stripeCalls.length = 0;
    const { db, d1 } = freshDb();
    const env = envOf(d1);
    const buy = async (f: Record<string, string>) => {
      cf.prices.set(f.domain, { registrable: true });
      const res = (await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, ...f }))!;
      return res.status === 303 ? "ok" : res.text();
    };
    // (Cloudflare doesn't say: the endings we know)
    if (!answers) for (const k of Object.keys(EXT)) EXT[k] = null;
    for (const domain of ["first.co.uk", "first.io"]) assert.match(await buy({ domain }), /needs an organization/, domain);
    assert.match(await buy({ domain: "first.ai", organization: "Acme BV" }), /at least 2 years/);
    assert.match(await buy({ domain: "first.us", organization: "Acme BV" }), /can(&#39;|')t be bought here/);
    assert.match(await buy({ domain: "first.co.uk", organization: "Acme Ltd", country: "GB", state: "London" }), /holder in the UK/);
    assert.equal(q(db, `SELECT * FROM domain_registration`).length, 0);
    assert.equal(stripeCalls.filter((c) => /checkout/.test(JSON.stringify(c))).length, 0);
    assert.equal(await buy({ domain: "first.co.uk", organization: "Acme BV" }), "ok");
    assert.equal(await buy({ domain: "first.ai", organization: "Acme BV", years: "2" }), "ok");
  }
  // The page asks for it, and starts at the fewest years
  resetCf();
  const env = envOf(freshDb().d1);
  cf.prices.set("first.ai", { registrable: true });
  const html = await (await route(env, "GET", "/dashboard/c1/domains?buy=first.ai"))!.text();
  assert.match(html, /Organization \(or your own full name\)<input name="organization" required/);
  assert.doesNotMatch(html, /<option value="1"/);
  cf.prices.set("first.us", { registrable: true });
  assert.match(await (await route(env, "GET", "/dashboard/c1/domains?buy=first.us"))!.text(), /can(&#39;|')t be bought here/);
});

await test("a .uk registration says what kind of holder it is; others send nothing extra", async () => {
  const c = { name: "Ada Lovelace", email: "a@b.com", phone: "+31612345678", street: "x 1", city: "y", postalCode: "1", countryCode: "NL", state: "NH" };
  for (const [organization, kind] of [["Wilmake B.V.", "FCORP"], ["Acme GmbH", "FCORP"], ["Acme, Inc.", "FCORP"], ["ada  lovelace", "FIND"], ["Acme GmbH & Co. KG", "FCORP"], ["Acme Sàrl", "FCORP"], ["Stichting Acme", "FOTHER"], ["Alibaba", "FOTHER"], [undefined, "FIND"]] as const)
    assert.equal(ukHolder({ ...c, organization }), kind, String(organization));
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const domain of ["first.co.uk", "first.com"]) {
    cf.prices.set(domain, { registrable: true });
    await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain, organization: "Acme BV" });
    await pay(env, db, domain);
    assert.deepEqual(registerCalls().at(-1)!.body.contact_extensions, domain === "first.co.uk" ? { registrant_type: "FCORP" } : undefined, domain);
  }
  // Paid on a page from before: refunded with the reason, never sent
  resetCf();
  const old = freshDb();
  const oldEnv = envOf(old.d1);
  cf.prices.set("first.io", { registrable: true });
  await route(oldEnv, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "first.io", organization: "Acme BV" });
  old.db.exec(`UPDATE domain_registration SET contact = json_remove(contact, '$.organization')`);
  await pay(oldEnv, old.db, "first.io");
  assert.deepEqual([reg(old.db, "first.io")!.state, registerCalls().length], ["refunded", 0]);
  assert.match(reg(old.db, "first.io")!.error!, /needs an organization/);
});

// ---------- The company identity: buy again in one click ----------

await test("company identity: saved from the first purchase when they tick it (off by default), then the next purchase is a summary with one 'Buy for $X'; 'change' shows the full form prefilled", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("first.com", { registrable: true });
  const form0 = await (await route(env, "GET", "/dashboard/c1/domains?buy=first.com"))!.text();
  assert.match(form0, /name="save" value="1">Save these details/);
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "first.com", organization: "Acme BV", save: "1" });
  const saved = q(db, `SELECT * FROM company_identity WHERE company_id = 'c1'`)[0];
  assert.equal(saved.name, "Ada Lovelace");
  assert.equal(saved.organization, "Acme BV");
  assert.equal(saved.phone, "+31612345678");
  assert.equal(saved.state, "Noord-Holland");
  assert.equal(saved.country, "NL");
  assert.equal(saved.updated_by, "purchase");
  // Unticked: nothing saved (another company)
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Three', 'three', 'manual', ?, 1)`).run(new Date().toISOString());
  cf.prices.set("third.com", { registrable: true });
  await route(env, "POST", "/api/company/c3/registrations/checkout", { ...FORM, domain: "third.com" });
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c3'`)[0].n, 0);
  // The next purchase: the summary, one button (no saved card yet: Checkout)
  cf.prices.set("second.com", { registrable: true });
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=second.com&years=2"))!.text();
  assert.match(page, /<dt>Registrant<\/dt><dd>Ada Lovelace, Acme BV<\/dd>/);
  assert.match(page, /<button type="submit">Buy for \$22\.00<\/button>/);
  assert.doesNotMatch(page.split("<details")[0], /name="street"/, "no form to fill");
  assert.match(page, /edit=1">Change details or term/);
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", { domain: "second.com", years: "2", use_saved: "1", agree: "1" });
  assert.equal(res!.status, 303);
  assert.match(res!.headers.get("location")!, /checkout\.stripe\.com/);
  assert.equal(JSON.parse(reg(db, "second.com")!.contact).name, "Ada Lovelace");
  assert.equal(JSON.parse(reg(db, "second.com")!.contact).organization, "Acme BV");
  // "Change": the full form, prefilled
  cf.prices.set("second-b.com", { registrable: true });
  const edit = await (await route(env, "GET", "/dashboard/c1/domains?buy=second-b.com&edit=1"))!.text();
  assert.match(edit, /name="street" required maxlength="200" autocomplete="street-address" value="Main St 1"/);
  assert.match(edit, /name="state" required minlength="2"[^>]*value="Noord-Holland"/);
  // The agreement is still needed on the one-button form
  const noAgree = await route(env, "POST", "/api/company/c1/registrations/checkout", { domain: "second.com", years: "1", use_saved: "1" });
  assert.equal(noAgree!.status, 400);
});

await test("company identity: a company without its own has its owner's, saved for another company in their own name; never a client's, another founder's, or mixed into a partial update", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Three', 'three', 'manual', ?, 1), ('c4', 'u1', 'Client', 'client', 'manual', ?, 1)`).run(now, now);
  const mine = { name: "Ada Lovelace", email: "Ada@acme.example", phone: "+31612345678", street: "Main St 1", city: "Amsterdam", postalCode: "1011AA", state: "Noord-Holland", country: "NL" };
  // A client's details, saved for the client's company: nobody else's
  await saveIdentity(d1, "c4", { ...mine, name: "Carl Client", email: "carl@client.example" }, "page");
  assert.equal(await getIdentity(d1, "c3"), null);
  await saveIdentity(d1, "c1", mine, "page");
  const got = await getIdentity(d1, "c3");
  assert.equal(got!.street, "Main St 1");
  assert.equal(got!.sameAs, "Acme");
  assert.equal((await completeIdentity(d1, "c3"))!.name, "Ada Lovelace");
  assert.equal((await getIdentity(d1, "c4"))!.name, "Carl Client", "its own first");
  assert.equal((await getIdentity(d1, "c1"))!.sameAs, undefined);
  assert.equal(await getIdentity(d1, "c2"), null, "another founder's company");
  // The page: whose they are, nothing to delete; the purchase is one button
  const page = await (await route(env, "GET", "/dashboard/c3/domains"))!.text();
  assert.match(page, /the same as Acme/);
  assert.doesNotMatch(page, /Delete saved details/);
  cf.prices.set("third.com", { registrable: true });
  await route(env, "POST", "/api/company/c3/registrations/checkout", { domain: "third.com", years: "1", use_saved: "1", agree: "1" });
  assert.equal(JSON.parse(reg(db, "third.com")!.contact).name, "Ada Lovelace");
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c3'`)[0].n, 0, "read, not copied");
  // A partial update never mixes a client's name with the owner's address
  const tools = companyInfoTools({ db: d1, env, companyId: "c3", companySlug: "three", companyName: "Three", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any) as any;
  assert.match((await tools.updateCompany.execute({ identity: { name: "Bob Client", email: "bob@client.example" } })).error, /identity:.*no details of its own \(it uses those of Acme\)/);
  // "Change details or term" doesn't copy them by itself
  assert.doesNotMatch(await (await route(env, "GET", "/dashboard/c3/domains?buy=third-b.com&edit=1"))!.text(), /name="save" value="1" checked/);
  // Its own, then deleted: the owner's again
  await tools.updateCompany.execute({ identity: { ...mine, city: "Utrecht" } });
  assert.equal((await getIdentity(d1, "c3"))!.city, "Utrecht");
  const cleared = await tools.updateCompany.execute({ clearIdentity: true });
  assert.equal(cleared.identityCleared, true);
  assert.equal(cleared.identity.sameAs, "Acme");
  assert.match(cleared.note, /uses those of Acme/);
  // Handed over: the new owner's (none), not the old owner's
  db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c3'`);
  assert.equal(await getIdentity(d1, "c3"), null);
});

await test("company identity: the domains page edits and deletes it; updateCompany identity merges and checks it (the founder's agent), clearIdentity deletes; the company's deletion takes it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const box = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(box, /Company details/);
  assert.match(box, /not saved yet/);
  const bad = await route(env, "POST", "/api/company/c1/identity", { ...FORM, state: "" });
  assert.equal(bad!.status, 400);
  const ok = await route(env, "POST", "/api/company/c1/identity", { ...FORM });
  assert.equal(ok!.status, 303);
  assert.equal(q(db, `SELECT updated_by FROM company_identity WHERE company_id = 'c1'`)[0].updated_by, "page");
  // Another founder can't touch it
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, name: "Mallory" }, "u2"))!.status, 404);
  const tools = companyInfoTools({ db: d1, env, companyId: "c1", companySlug: "acme", companyName: "Acme", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any) as any;
  const r = await tools.updateCompany.execute({ identity: { phone: "+31 20 123 4567", organization: "Acme BV" } });
  assert.equal(r.identity.phone, "+31201234567");
  assert.equal(r.identity.name, "Ada Lovelace", "merged with what was saved");
  assert.equal(q(db, `SELECT updated_by FROM company_identity WHERE company_id = 'c1'`)[0].updated_by, "agent");
  const wrong = await tools.updateCompany.execute({ identity: { state: "" } });
  assert.match(wrong.error, /state or province/);
  // Not complete: not saved (c2 has nothing yet)
  const t2 = companyInfoTools({ db: d1, env, companyId: "c2", companySlug: "free", companyName: "Free", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any) as any;
  assert.match((await t2.updateCompany.execute({ identity: { name: "Bob" } })).error, /identity:/);
  // What a registration asks: shown, saved, kept by a save without them, refused when wrong, gone with another business
  const more = { legalForm: "company", registrationNumber: "12-3456789", tradeName: "Ada's <Bikes>", role: "CEO" };
  const saved = () => q(db, `SELECT legal_form, registration_number, trade_name, role FROM company_identity WHERE company_id = 'c1'`)[0];
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, organization: "Acme BV", ...more }))!.status, 303);
  assert.deepEqual({ ...saved() }, { legal_form: "company", registration_number: "12-3456789", trade_name: "Ada's <Bikes>", role: "CEO" });
  const shown = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(shown, /<option value="company" selected>/);
  assert.match(shown, /name="registrationNumber"[^>]* value="12-3456789"/);
  assert.match(shown, /name="role"[^>]* value="CEO"/);
  assert.doesNotMatch(shown, /<Bikes>/);
  assert.match(shown, /We keep these details until you delete them here\..*Twilio and the US carriers after your yes/);
  // Delete takes them too: no row, nothing shown, nothing back with a new save
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { op: "delete", confirm: "1" }))!.status, 303);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c1'`)[0].n, 0);
  assert.doesNotMatch(await (await route(env, "GET", "/dashboard/c1/domains"))!.text(), /12-3456789|Bikes|value="CEO"|value="company" selected/);
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, organization: "Acme BV" }))!.status, 303);
  assert.deepEqual({ ...saved() }, { legal_form: null, registration_number: null, trade_name: null, role: null });
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, organization: "Acme BV", ...more }))!.status, 303);
  await tools.updateCompany.execute({ identity: { city: "Utrecht" } });
  assert.equal(saved().registration_number, "12-3456789");
  for (const wrong of [{ legalForm: "guild" }, { registrationNumber: "123 45 6789" }]) assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, ...more, ...wrong }))!.status, 400);
  await tools.updateCompany.execute({ identity: { organization: "Another BV" } });
  assert.deepEqual({ ...saved() }, { legal_form: null, registration_number: null, trade_name: null, role: "CEO" });
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM, legalForm: "", registrationNumber: "", tradeName: "", role: "" }))!.status, 303);
  assert.ok(!saved().role, "emptied on the page: gone");
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c2'`)[0].n, 0);
  // checkDomain tells the agent whether it is saved
  cf.prices.set("x.com", { registrable: true });
  assert.match(((await checkNameForAi(env, { companyId: "c1", name: "x.com", origin: ORIGIN })) as any).registrant, /^saved/);
  // Delete: from the page, and through the agent
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { op: "delete", confirm: "1" }))!.status, 303);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity`)[0].n, 0);
  await tools.updateCompany.execute({ identity: { ...FORM, postalCode: "1011AA" } });
  assert.equal((await tools.updateCompany.execute({ clearIdentity: true })).identityCleared, true);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity`)[0].n, 0);
  const src = readFileSync(join(ROOT, "src/platform/companies.ts"), "utf8");
  assert.match(src, /await clearIdentity\(env\.DB, companyId\);\s*await env\.DB\.batch\(\[\s*env\.DB\.prepare\(`DELETE FROM "company"/);
});

/** A company with saved details, a first domain paid with pm_card (the saved card), and the price of `next`. */
async function withSavedCard(next: string[], extra: Record<string, unknown> = {}) {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1, extra);
  cf.prices.set("one.com", { registrable: true });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "one.com", save: "1" });
  await pay(env, db, "one.com");
  givenBefore(db);
  for (const n of next) cf.prices.set(n, { registrable: true });
  stripeCalls.length = 0;
  return { db, d1, env };
}
/** The one-button form of the page, as the founder's browser would send it. */
async function oneButton(env: any, domain: string) {
  const html = await (await route(env, "GET", `/dashboard/c1/domains?buy=${domain}`))!.text();
  const purchase = /name="purchase" value="(dr_[0-9a-f-]+)"/.exec(html)![1];
  const price = /name="price" value="(\d+)"/.exec(html)![1];
  return { html, form: { domain, years: "1", use_saved: "1", agree: "1", pay: "saved", purchase, price } };
}

await test("one click with a saved card: charged once with the founder on our page (no off_session; key = the form's purchase id), settled and registered; the success address names the purchase", async () => {
  const { db, env } = await withSavedCard(["two.com"]);
  const { html, form } = await oneButton(env, "two.com");
  assert.match(html, /<button type="submit" name="pay" value="saved">Buy for \$11\.00 with Visa •••• 4242<\/button>/);
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  assert.equal(res!.status, 303);
  assert.equal(new URL(res!.headers.get("location")!).search, `?done=paid&purchase=${form.purchase}`);
  const charge = stripeCalls.find((c) => c.op === "charge")!.args;
  assert.equal(charge.paymentMethod, "pm_card");
  assert.equal(charge.cents, 1100);
  assert.equal(charge.onSession, true, "the founder is on the page: not off-session");
  assert.equal(charge.key, `domain-buy-${form.purchase}`);
  assert.equal(reg(db, "two.com")!.id, form.purchase);
  assert.ok(!stripeCalls.some((c) => c.op === "checkout"), "no Checkout page");
  assert.equal(reg(db, "two.com")!.state, "registered");
  const banner = await (await route(env, "GET", `/dashboard/c1/domains?done=paid&purchase=${form.purchase}`))!.text();
  assert.match(banner, /two\.com is registered\./);
  // Another company's purchase id in the address: nothing of it shown
  const other = await (await route(env, "GET", `/dashboard/c2/domains?done=paid&purchase=${form.purchase}`, undefined, "u2"))!;
  assert.ok(!other || !/two\.com/.test(await other.text()));
  // The webhook of that payment later: nothing more
  const pi = [...payments.values()].find((p) => p.metadata?.registration_id === form.purchase)!;
  await webhook(env, "payment_intent.succeeded", { id: pi.id, object: "payment_intent", metadata: pi.metadata });
  assert.equal(registerCalls().filter((c) => c.body.domain_name === "two.com").length, 1);
});

await test("B1: a double click (the same form twice, at once or after) is one purchase and one payment; another purchase of the name is refused while a one-click payment is under way", async () => {
  const { db, env } = await withSavedCard(["dbl.com"]);
  const { form } = await oneButton(env, "dbl.com");
  const [a, b] = await Promise.all([route(env, "POST", "/api/company/c1/registrations/checkout", form), route(env, "POST", "/api/company/c1/registrations/checkout", form)]);
  const again = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  for (const r of [a, b, again]) assert.match(r!.headers.get("location") || (await r!.text()), new RegExp(`purchase=${form.purchase}|started already|under way`));
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM domain_registration WHERE domain = 'dbl.com'`)[0].n, 1, "one purchase");
  const pis = new Set(stripeCalls.filter((c) => c.op === "charge").map((c) => chargedByKey.get(c.args.key)!.id));
  assert.equal(pis.size, 1, "one payment");
  assert.equal(stripeCalls.filter((c) => c.op === "refund").length, 0);
  assert.equal(reg(db, "dbl.com")!.state, "registered");
  // A one-click payment in flight (Stripe didn't answer): a new form for the name is refused, not expired
  cf.prices.set("busy.com", { registrable: true });
  const f1 = (await oneButton(env, "busy.com")).form;
  chargeMode = "network";
  await route(env, "POST", "/api/company/c1/registrations/checkout", f1);
  chargeMode = "succeeded";
  // The page says so (no form), and a form opened before (another purchase id) is refused
  assert.match(await (await route(env, "GET", "/dashboard/c1/domains?buy=busy.com"))!.text(), /a payment for it is under way/);
  const f2 = { ...f1, purchase: "dr_00000000-0000-4000-8000-000000000002" };
  const refused = await route(env, "POST", "/api/company/c1/registrations/checkout", f2);
  assert.equal(refused!.status, 400);
  assert.match(await refused!.text(), /A payment for busy\.com is under way/);
  assert.equal(reg(db, "busy.com")!.id, f1.purchase);
  assert.equal(reg(db, "busy.com")!.state, "checkout", "not expired");
});

await test("B2: Stripe doesn't answer clearly: no Checkout (no second payment), the page says the payment is being confirmed; the webhook settles it; a second payment for a paid purchase is refunded (keyed) with an alert", async () => {
  const { db, env } = await withSavedCard(["unsure.com"]);
  emails.length = 0;
  const { form } = await oneButton(env, "unsure.com");
  chargeMode = "network";
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  chargeMode = "succeeded";
  assert.equal(new URL(res!.headers.get("location")!).search, `?done=pending&purchase=${form.purchase}`);
  assert.ok(!stripeCalls.some((c) => c.op === "checkout"), "no Checkout page: it could pay twice");
  assert.match(await (await route(env, "GET", `/dashboard/c1/domains?done=pending&purchase=${form.purchase}`))!.text(), /The payment for unsure\.com is being confirmed: this page updates in a minute\. Don&#39;t pay again\.|Don't pay again\./);
  // It did go through: the webhook settles it
  payments.set("pi_late", { id: "pi_late", status: "succeeded", amount_received: 1100, currency: "usd", metadata: { op_kind: "domain_purchase", registration_id: form.purchase }, customer: "cus_ada", payment_method: "pm_card" });
  await webhook(env, "payment_intent.succeeded", { id: "pi_late", object: "payment_intent", metadata: { op_kind: "domain_purchase", registration_id: form.purchase } });
  assert.equal(reg(db, "unsure.com")!.state, "registered");
  // And a second payment for it (say the founder also paid on a Checkout page): refunded once, the owner told
  payments.set("pi_second", { id: "pi_second", status: "succeeded", amount_received: 1100, currency: "usd", metadata: { op_kind: "domain_purchase", registration_id: form.purchase }, customer: "cus_ada", payment_method: "pm_other" });
  await webhook(env, "payment_intent.succeeded", { id: "pi_second", object: "payment_intent", metadata: { op_kind: "domain_purchase", registration_id: form.purchase } });
  await webhook(env, "payment_intent.succeeded", { id: "pi_second", object: "payment_intent", metadata: { op_kind: "domain_purchase", registration_id: form.purchase } });
  const refunds = stripeCalls.filter((c) => c.op === "refund");
  assert.deepEqual(refunds.map((r) => r.args), [{ paymentIntent: "pi_second", key: "domain-refund-second-pi_second" }]);
  assert.ok(emails.some((m) => m.to === "owner@op.example" && /a second payment for one purchase was refunded/.test(m.subject)));
  assert.equal(reg(db, "unsure.com")!.state, "registered");
});

await test("a decline, or 3D Secure needed: nothing charged (the PaymentIntent cancelled), Stripe's Checkout for the same purchase with a note", async () => {
  const { db, env } = await withSavedCard(["dec.com", "sca.com"]);
  chargeMode = "declined";
  const f1 = (await oneButton(env, "dec.com")).form;
  const r1 = await route(env, "POST", "/api/company/c1/registrations/checkout", f1);
  chargeMode = "requires_action";
  const f2 = (await oneButton(env, "sca.com")).form;
  const r2 = await route(env, "POST", "/api/company/c1/registrations/checkout", f2);
  chargeMode = "succeeded";
  for (const r of [r1, r2]) assert.match(r!.headers.get("location")!, /checkout\.stripe\.com/);
  assert.ok(stripeCalls.some((c) => c.op === "cancel"), "the 3D Secure one is cancelled");
  const cos = stripeCalls.filter((c) => c.op === "checkout").map((c) => c.args);
  assert.ok(cos.every((c) => /saved card couldn't be charged/.test(c.note)));
  assert.deepEqual(cos.map((c) => c.metadata.registration_id).sort(), [f1.purchase, f2.purchase].sort(), "the same purchases");
  assert.equal(reg(db, "dec.com")!.oneclick_at, null);
});

await test("the price on the button must still be the price: changed since, nothing is bought and the page shows the new one", async () => {
  const { db, env } = await withSavedCard(["dear.com"]);
  const { form } = await oneButton(env, "dear.com");
  cf.prices.set("dear.com", { registrable: true, reg: "11.00", ren: "11.00" });
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  assert.equal(res!.status, 400);
  const html = await res!.text();
  assert.match(html, /The price of dear\.com changed: now \$12\.10/);
  assert.match(html, /Buy for \$12\.10 with Visa/);
  assert.ok(!stripeCalls.some((c) => c.op === "charge"));
  assert.equal(reg(db, "dear.com"), undefined);
});

await test("one click is off while Stripe Tax is on (the total would differ from the button): Checkout, with the tax there", async () => {
  const { env } = await withSavedCard(["taxed.com"], { STRIPE_TAX: "1" });
  const html = await (await route(env, "GET", "/dashboard/c1/domains?buy=taxed.com"))!.text();
  assert.doesNotMatch(html, /name="pay" value="saved"/);
  assert.match(html, /Buy for \$11\.00 excl\. VAT/);
  const purchase = /name="purchase" value="(dr_[0-9a-f-]+)"/.exec(html)![1];
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", { domain: "taxed.com", years: "1", use_saved: "1", agree: "1", pay: "saved", purchase });
  assert.match(res!.headers.get("location")!, /checkout\.stripe\.com/);
  assert.ok(!stripeCalls.some((c) => c.op === "charge"));
});

await test("the founder's AI buys while Stripe Tax is on: the saved card charged off-session by an invoice with the VAT on top, registered, the receipt says the VAT", async () => {
  const { db, env } = await withSavedCard(["taxedai.com"], { STRIPE_TAX: "1" });
  // Auto-charge needs auto-recharge on (agent-spend.ts); the card is the latest purchase's
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'visa 4242', 2000, ?, ?)`).run(at, at);
  emails.length = 0;
  const r = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: "taxedai.com", years: 1, origin: ORIGIN, brand: "openpolsia" as any })) as any;
  assert.equal(r.charged, true, JSON.stringify(r));
  const charges = stripeCalls.filter((c) => c.op === "charge").map((c) => c.args);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].vat, true, "by an invoice");
  assert.equal(charges[0].onSession, false, "off-session");
  assert.ok(!stripeCalls.some((c) => c.op === "checkout"), "no Stripe page");
  assert.ok(["paid", "registering", "registered"].includes(reg(db, "taxedai.com")!.state), reg(db, "taxedai.com")!.state);
  const receipt = emails.find((e) => /^Receipt: /.test(e.subject));
  assert.ok(receipt, "a receipt");
  assert.match(receipt!.text, /\$11\.00 \+ \$2\.31 VAT = \$13\.31/);
});

await test("the founder's AI buys for a company with its owner's details: first whose name it would be in, nothing charged; saved there, or after a yes in the chat, it buys", async () => {
  const { db, d1, env } = await withSavedCard(["side.com", "side-b.com"], {});
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'visa 4242', 5000, ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c7', 'u1', 'Side', 'side', 'manual', ?, 1)`).run(at);
  const buy = (domain: string, yes?: boolean) => agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c7", domain, years: 1, origin: ORIGIN, brand: "openpolsia" as any, yes }) as any;
  // Whose name, and the owner's other company: only to the owner
  const check = async (mcp: object) => JSON.stringify(await (companyInfoTools({ db: d1, env, companyId: "c7", sql: { exec: () => [] }, mcp: { origin: ORIGIN, ...mcp } } as any).checkDomain as any).execute({ name: "side.com" }));
  assert.match(await check({ role: "owner" }), /the same as Acme: Ada Lovelace/);
  for (const role of ["member", "admin"]) {
    const seen = await check({ role });
    assert.match(seen, /"registrant":"saved: /);
    assert.doesNotMatch(seen, /Acme|Lovelace/, role);
  }
  stripeCalls.length = 0;
  const r = await buy("side.com");
  assert.equal(r.bought, false);
  assert.match(r.why, /registered to Ada Lovelace.*the same as Acme/);
  assert.ok(!stripeCalls.some((c) => c.op === "charge"), "nothing charged");
  assert.equal(reg(db, "side.com"), undefined);
  assert.equal((await buy("side-b.com", true)).charged, true, "the yes named the registrant");
  await saveIdentity(d1, "c7", (await completeIdentity(d1, "c7"))!, "agent");
  assert.equal((await buy("side.com")).charged, true);
});

await test("the founder's AI buys while Stripe Tax is on and the VAT invoice can't be made: nothing charged, Stripe's page instead", async () => {
  const { db, env } = await withSavedCard(["noaddr.com"], { STRIPE_TAX: "1" });
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'visa 4242', 2000, ?, ?)`).run(at, at);
  taxFails = { code: "customer_tax_location_invalid", statusCode: 400 };
  try {
    const r = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: "noaddr.com", years: 1, origin: ORIGIN, brand: "openpolsia" as any })) as any;
    assert.equal(r.bought, false, JSON.stringify(r));
    assert.match(r.url, /checkout\.stripe\.com/);
    assert.ok(stripeCalls.some((c) => c.op === "charge" && c.args.vat), "the invoice was tried");
    assert.match(r.why, /VAT couldn't be worked out/, "the real reason, not a declined card");
    assert.equal(reg(db, "noaddr.com")!.state, "checkout");
    assert.equal(reg(db, "noaddr.com")!.oneclick_at, null);
  } finally {
    taxFails = null;
  }
});

await test("a card given at Checkout for one company never pays for another: the other's domain is charged to the main card, also after such a mistake was made before; the AI hears which card before the yes", async () => {
  const { db, d1, env } = await withSavedCard(["other.com", "again.com", "mine.com"]);
  const at = new Date().toISOString();
  // pm_card (cus_ada) was given for Acme's one.com; the account's main card is pm_wallet
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'mastercard 5555', 5000, ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c7', 'u1', 'Side', 'side', 'manual', ?, 1)`).run(at);
  const buy = (companyId: string, domain: string) => agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId, domain, years: 1, origin: ORIGIN, brand: "openpolsia" as any, yes: true }) as any;
  const price = async (companyId: string, name: string, role = "owner") => JSON.stringify(await (companyInfoTools({ db: d1, env, companyId, sql: { exec: () => [] }, mcp: { origin: ORIGIN, role } } as any).checkDomain as any).execute({ name }));
  assert.match(await price("c7", "other.com"), /buyDomain charges the account's main card \(Mastercard •••• 5555\)/);
  assert.match(await price("c1", "mine.com"), /buyDomain charges Acme's own card \(Visa •••• 4242\)/);
  assert.doesNotMatch(await price("c1", "mine.com", "admin"), /4242/, "only to the owner");
  emails.length = 0;
  const r = await buy("c7", "other.com");
  assert.equal(r.charged, true, JSON.stringify(r));
  assert.equal(r.card, "the account's main card (Mastercard •••• 5555)");
  assert.match(emails.find((e) => /^Receipt: /.test(e.subject))!.text, /paid on the account's main card \(Mastercard •••• 5555\)/);
  const cards = () => stripeCalls.filter((c) => c.op === "charge").map((c) => c.args.paymentMethod);
  assert.deepEqual(cards(), ["pm_wallet"]);
  // Before this fix Side's row could hold Acme's card (we charged it there ourselves): still never used for Side
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_card', card_label = 'Visa •••• 4242' WHERE domain = 'other.com'`).run();
  assert.equal((await buy("c7", "again.com")).charged, true);
  assert.deepEqual(cards(), ["pm_wallet", "pm_wallet"]);
  // Acme keeps its own
  assert.equal((await buy("c1", "mine.com")).card, "Acme's own card (Visa •••• 4242)");
  assert.deepEqual(cards(), ["pm_wallet", "pm_wallet", "pm_card"]);
});

await test("a domain moved to another company: the card given for it still pays for the company it was given for, never the new one; Stripe doesn't answer: nothing is charged on a guess", async () => {
  const { db, env } = await withSavedCard(["next.com"]);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'mastercard 5555', 5000, ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c7', 'u1', 'Side', 'side', 'manual', ?, 1)`).run(at);
  // As a move before this release left it: the row names Side, and still holds the card given for Acme
  db.exec(`UPDATE domain_registration SET company_id = 'c7' WHERE domain = 'one.com'`);
  assert.deepEqual([(await savedCard(env, "u1", "c7"))!.paymentMethod, (await savedCard(env, "u1", "c1"))!.paymentMethod], ["pm_wallet", "pm_card"]);
  const r = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c7", domain: "next.com", years: 1, origin: ORIGIN, brand: "openpolsia" as any, yes: true })) as any;
  assert.equal(r.card, "the account's main card (Mastercard •••• 5555)", JSON.stringify(r));
  assert.deepEqual(stripeCalls.filter((c) => c.op === "charge").map((c) => c.args.paymentMethod), ["pm_wallet"]);
  // Side deleted: Acme's card on its row stays. Acme deleted: its card is taken off at Stripe, unless it's the main one too
  const { detach } = companyStripe;
  const off: string[] = [];
  companyStripe.detach = async (_e, pm) => void off.push(pm);
  try {
    await dropCompanyCard(env, "c7", "u1");
    assert.deepEqual(off, []);
    await dropCompanyCard(env, "c1", "u1");
    assert.deepEqual(off, ["pm_card"]);
    db.exec(`UPDATE wallet SET payment_method_id = 'pm_card'`);
    await dropCompanyCard(env, "c1", "u1");
    assert.deepEqual(off, ["pm_card"]);
    db.exec(`UPDATE wallet SET payment_method_id = 'pm_wallet'`);
  } finally {
    companyStripe.detach = detach;
  }
  // A card on the row that isn't the one that payment was made with proves nothing
  db.exec(`UPDATE domain_registration SET payment_method_id = 'pm_else' WHERE domain = 'one.com'`);
  assert.equal((await savedCard(env, "u1", "c1"))!.paymentMethod, "pm_wallet");
  const real = companyStripe.payment;
  companyStripe.payment = async () => Promise.reject(new Error("connection"));
  try {
    assert.equal(await savedCard(env, "u1", "c7"), null);
  } finally {
    companyStripe.payment = real;
  }
});

await test("back from Stripe's page with 'save this card' changed: the old page is closed first, then a new one; unchanged: the same page; it can't be closed: the old one stays; paid: its page", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("back.com", { registrable: true });
  const purchase = /name="purchase" value="(dr_[0-9a-f-]+)"/.exec(await (await route(env, "GET", "/dashboard/c1/domains?buy=back.com"))!.text())![1];
  const send = async (save: boolean) => (await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "back.com", purchase, ...(save ? { save_card: "1" } : {}) }))!;
  const url = async (save: boolean) => (await send(save)).headers.get("location")!;
  const ops = () => stripeCalls.splice(0).map((c) => (c.op === "checkout" ? `checkout:${!!c.args.saveCardFor}` : c.op));
  const first = await url(true);
  assert.equal(await url(true), first);
  assert.deepEqual(ops(), ["checkout:true"]);
  const second = await url(false);
  assert.notEqual(second, first);
  assert.deepEqual(ops(), ["expire", "checkout:false"]);
  // Stripe's event of the closed page doesn't end the purchase
  await webhook(env, "checkout.session.expired", { id: first.split("/").pop(), object: "checkout.session", metadata: { op_kind: "domain_purchase", registration_id: purchase } });
  assert.deepEqual([reg(db, "back.com")!.state, reg(db, "back.com")!.checkout_url], ["checkout", second]);
  const third = await url(true);
  assert.deepEqual(ops(), ["expire", "checkout:true"]);
  // Two at once: one new page
  const both = await Promise.all([url(false), url(false)]);
  assert.equal(new Set(both).size, 1);
  assert.deepEqual(ops(), ["expire", "checkout:false"]);
  assert.notEqual(both[0], third);
  expireFails = true;
  try {
    assert.equal((await send(true)).status, 400);
    assert.equal(reg(db, "back.com")!.checkout_url, both[0]);
    ops();
    sessions.get(both[0].split("/").pop()!)!.open = false;
    assert.match(await url(true), /purchase=dr_/);
    assert.deepEqual(ops(), []);
  } finally {
    expireFails = false;
  }
  // What Stripe is told
  const input = { customer: "c", cents: 1, name: "n", description: "d", metadata: { a: "b" }, successUrl: "s", cancelUrl: "c", brand: {} as any };
  assert.deepEqual([checkoutParams({}, input).metadata.save_card, checkoutParams({}, { ...input, saveCardFor: "Acme" }).metadata.save_card], ["0", "1"]);
});

await test("a company's own card, end to end: the AI names it, it is charged on the company's own customer; that customer deleted at Stripe: a new one, the card gone, no other charged; two first Checkouts at once: one customer", async () => {
  resetCf();
  stripeCalls.length = 0;
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'mastercard 5555', 5000, ?, ?)`).run(at, at);
  const old = { ...companyStripe };
  const oldCustomer = domainStripe.customer;
  const removed: string[] = [];
  let n = 0;
  companyStripe.create = async () => `cus_new${++n}`;
  companyStripe.remove = async (_e, id) => void removed.push(id);
  domainStripe.customer = companyCustomer;
  const who = { userId: "u1", email: "ada@acme.example", companyId: "c1", company: "Acme" };
  const buy = (domain: string) => (cf.prices.set(domain, { registrable: true }), agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain, years: 1, origin: ORIGIN, brand: "openpolsia" as any, yes: true }) as any);
  const price = async (name: string) => (cf.prices.set(name, { registrable: true }), JSON.stringify(await (companyInfoTools({ db: d1, env, companyId: "c1", sql: { exec: () => [] }, mcp: { origin: ORIGIN, role: "owner" } } as any).checkDomain as any).execute({ name })));
  try {
    const two = await Promise.all([companyCustomer(env, who), companyCustomer(env, who)]);
    assert.equal(new Set(two).size, 1);
    assert.deepEqual([(await companyCardRow(d1, "c1", "u1"))!.stripe_customer_id, removed.length], [two[0], 1]);
    assert.ok(!removed.includes(two[0]));
    // Acme's details for the registrant, then its own card
    await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "first.com", save: "1", ...(cf.prices.set("first.com", { registrable: true }), {}) });
    await saveOwnCard(d1, { companyId: "c1", userId: "u1", customer: two[0], paymentMethod: "pm_own", label: "Visa •••• 7777" });
    stripeCalls.length = 0;
    const r = await buy("own.com");
    assert.equal(r.card, "Acme's own card (Visa •••• 7777)", JSON.stringify(r));
    assert.deepEqual(stripeCalls.filter((c) => c.op === "charge").map((c) => [c.args.customer, c.args.paymentMethod]), [[two[0], "pm_own"]]);
    assert.equal(reg(db, "own.com")!.state, "registered");
    assert.match(emails.find((e) => /^Receipt: /.test(e.subject))!.text, /Acme's own card \(Visa •••• 7777\)/);
    // Deleted at Stripe
    companyStripe.alive = async (_e, id) => id !== two[0];
    const again = await companyCustomer(env, who);
    assert.notEqual(again, two[0]);
    assert.equal(await companyCustomer(env, who), again);
    assert.equal(await savedCard(env, "u1", "c1"), null, "gone, not the main card");
    assert.match(await price("after.com"), /Acme's own card \(Visa •••• 7777\) can't be charged, and no other card is used instead/);
    stripeCalls.length = 0;
    assert.equal((await buy("after.com")).bought, false);
    assert.deepEqual(stripeCalls.map((c) => [c.op, c.args.customer]), [["checkout", again]]);
  } finally {
    Object.assign(companyStripe, old);
    domainStripe.customer = oldCustomer;
  }
});

await test("a card is the company's own only when that was ticked; one paid with once is never used again, also after a refund made by hand in Stripe", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("once.com", { registrable: true });
  cf.prices.set("keep.com", { registrable: true });
  assert.match(await (await route(env, "GET", "/dashboard/c1/domains?buy=once.com"))!.text(), /<input type="checkbox" name="save_card" value="1" autocomplete="off">/, "never pre-ticked");
  const settle = async (domain: string, pm: string, kept: boolean) => {
    const row = reg(db, domain)!;
    payments.set(`pi_${pm}`, { id: `pi_${pm}`, status: "succeeded", amount_received: row.price_cents, currency: "usd", metadata: { op_kind: "domain_purchase", registration_id: row.id }, customer: "cus_acme", payment_method: pm, setup_future_usage: kept ? "off_session" : null });
    await webhook(env, "checkout.session.completed", { id: row.checkout_session_id, object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: `pi_${pm}`, metadata: { op_kind: "domain_purchase", registration_id: row.id } });
  };
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "once.com" });
  assert.equal(stripeCalls.find((c) => c.op === "checkout")!.args.saveCardFor, undefined);
  await settle("once.com", "pm_once", false);
  assert.equal(reg(db, "once.com")!.state, "registered");
  assert.equal(await savedCard(env, "u1", "c1"), null);
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "keep.com", save_card: "1" });
  assert.equal(stripeCalls.filter((c) => c.op === "checkout").pop()!.args.saveCardFor, "Acme");
  await settle("keep.com", "pm_keep", true);
  assert.equal((await savedCard(env, "u1", "c1"))!.paymentMethod, "pm_keep");
  assert.equal(await savedCard(env, "u1", "c2"), null, "no other company's");
});

await test("a purchase for one company never changes whose name is on another company's or the account's invoices: each company has its own Stripe customer; before migration 0205 too", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Bakery', 'bakery', 'manual', '2026-12-01T00:00:00Z', 1)`);
  const oldCustomer = domainStripe.customer;
  const oldCreate = companyStripe.create;
  const made: string[] = [];
  domainStripe.customer = companyCustomer;
  companyStripe.create = async (_env, o) => (made.push(o.company), `cus_${o.companyId}_${made.length}`);
  try {
    const buy = async (company: string, domain: string) => {
      cf.prices.set(domain, { registrable: true });
      const r = await route(env, "POST", `/api/company/${company}/registrations/checkout`, { ...FORM, domain });
      assert.match(r!.headers.get("location") || "", /checkout\.stripe\.com/);
      return stripeCalls.filter((c) => c.op === "checkout").pop()!.args.customer;
    };
    assert.equal(await buy("c1", "one.com"), "cus_c1_1");
    assert.equal(await buy("c1", "two.com"), "cus_c1_1", "the company's own, kept");
    assert.equal(await buy("c3", "three.com"), "cus_c3_2");
    assert.deepEqual(made, ["Acme", "Bakery"]);
    assert.equal(q(db, "SELECT stripe_customer_id AS c FROM user_billing WHERE user_id = 'u1'")[0].c, "cus_ada", "the account's stays its own");
    // A new owner never gets the old one's
    assert.equal(await companyCustomer(env, { userId: "u2", email: "bob@free.example", companyId: "c1", company: "Acme" }), "cus_c1_3");
    assert.equal(await companyCardRow(d1, "c1", "u1"), null);
    // Before the migration: one per purchase, never the account's
    db.exec("DROP TABLE company_card");
    assert.equal(await buy("c1", "four.com"), "cus_c1_4");
  } finally {
    domainStripe.customer = oldCustomer;
    companyStripe.create = oldCreate;
  }
});

await test("renewals: charged to the company's own card once its owner chose one, not the wallet; within the limits; declined or gone: no other card, no wallet, the owner emailed", async () => {
  resetCf();
  emails.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  for (const d of ["paid.com", "dear.com", "declined.com", "gone.com"]) {
    await registered(db, v3, d, d === "paid.com" ? 34 : 60);
    // (bought long ago: not today's most per company)
    db.exec(`UPDATE domain_registration SET paid_at = '2026-01-01T00:00:00Z'`);
  }
  adaWallet(db, 500);
  const due = (d: string) => db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = ?`).run(new Date(Date.now() + 34 * DAY).toISOString(), d);
  await saveOwnCard(d1, { companyId: "c1", userId: "u1", customer: "cus_c1", paymentMethod: "pm_own", label: "Visa •••• 7777" });
  const debits = () => q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length;
  stripeCalls.length = 0;
  assert.deepEqual(await runDomainRenewals(v3), { charged: 1, failed: 0 });
  assert.deepEqual(stripeCalls.filter((c) => c.op === "charge").map((c) => [c.args.customer, c.args.paymentMethod]), [["cus_c1", "pm_own"]]);
  assert.equal(debits(), 0);
  // Above the owner's limit: not charged, told
  due("dear.com");
  db.exec(`UPDATE wallet SET purchase_limit_cents = 100 WHERE user_id = 'u1'`);
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 0 });
  assert.ok(emails.some((m) => /renewing dear\.com/.test(m.subject)));
  db.exec(`UPDATE wallet SET purchase_limit_cents = 5000 WHERE user_id = 'u1'; UPDATE domain_registration SET auto_renew = 0 WHERE domain = 'dear.com'`);
  due("declined.com");
  chargeMode = "declined";
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 1 });
  chargeMode = "succeeded";
  await cardGone(d1, "pm_own");
  due("gone.com");
  stripeCalls.length = 0;
  assert.deepEqual(await runDomainRenewals(v3), { charged: 0, failed: 1 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
  assert.equal(debits(), 0, "never the wallet instead");
  for (const d of ["declined", "gone"]) assert.ok(emails.some((m) => new RegExp(d + "\\.com wasn't renewed").test(m.subject)), d);
});

const V3 = { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" };
await test("a Checkout opened on the account's customer before the release and paid after it: the card counts as given before, the account's customer never becomes the company's", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1, V3);
  cf.prices.set("old.com", { registrable: true, reg: "10.00", ren: "11.00" });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "old.com" });
  await pay(env, db, "old.com", { customer: "cus_ada" });
  assert.notEqual((await companyCardRow(d1, "c1", "u1"))?.stripe_customer_id, "cus_ada");
  assert.deepEqual([(await ownCard(env, "u1", "c1"))?.paymentMethod, (await ownCard(env, "u1", "c1"))?.chosenAt], ["pm_card", null]);
});

await test("a renewal that failed on a short wallet, then the company gets its own card: tried on that card, never taken from the wallet", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1, V3);
  await registered(db, env, "short.com", 20);
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  await new Promise((r) => setTimeout(r, 5));
  await saveOwnCard(d1, { companyId: "c1", userId: "u1", customer: "cus_c1", paymentMethod: "pm_own", label: "Visa •••• 7777" });
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at) VALUES ('u1', ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 100000000, 'pi:x', ?)`).run(at);
  stripeCalls.length = 0;
  await followFailedRenewals(env);
  assert.deepEqual(stripeCalls.filter((c) => c.op === "charge").map((c) => c.args.paymentMethod), ["pm_own"]);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0);
  // Gone meanwhile: still not the wallet
  db.exec(`UPDATE domain_registration SET renewal_paid_for = NULL, renewal_failed_for = expires_at; UPDATE company_card SET gone_at = 'x'`);
  await followFailedRenewals(env);
  assert.equal(q(db, `SELECT 1 FROM wallet_ledger WHERE kind = 'domain'`).length, 0);
});

await test("the company's own card gone at its renewal: the email says so and that no other was charged; a new card is tried once by itself, declined: said again, not every day", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1, V3);
  await registered(db, env, "again.com", 34);
  const own = (pm: string) => saveOwnCard(d1, { companyId: "c1", userId: "u1", customer: "cus_c1", paymentMethod: pm, label: "Visa •••• 7777" });
  const wait = () => new Promise((r) => setTimeout(r, 5));
  await own("pm_own");
  await cardGone(d1, "pm_own");
  emails.length = 0;
  stripeCalls.length = 0;
  assert.equal((await runDomainRenewals(env)).failed, 1);
  const said = emails.find((m) => /wasn't renewed/.test(m.subject))!.text;
  assert.match(said, /The company's own card \(Visa •••• 7777\) can't be charged any more, .*No other card was charged\./);
  assert.match(said, /change that card under Cards on your billing page/);
  assert.doesNotMatch(said, /No card is saved/);
  await followFailedRenewals(env);
  assert.equal(stripeCalls.length, 0, "the same card isn't tried again");
  const charges = () => stripeCalls.filter((c) => c.op === "charge");
  await wait();
  await own("pm_new");
  chargeMode = "declined";
  await wait();
  await followFailedRenewals(env);
  await followFailedRenewals(env);
  assert.equal(charges().length, 1, "once");
  assert.equal(emails.filter((m) => /couldn't be charged \(/.test(m.text)).length, 1);
  chargeMode = "succeeded";
  await wait();
  await own("pm_good");
  assert.equal((await followFailedRenewals(env)).paid, 1);
  assert.notEqual(charges()[0].args.key, charges()[1].args.key, "another card is another charge");
  const row = reg(db, "again.com")!;
  assert.deepEqual([row.renewal_paid_for, row.auto_renew], [row.expires_at, 1]);
});

await test("a company's own card that fails: Stripe's page, no other card tried; gone at Stripe: none is offered, not the main one", async () => {
  const { db, env } = await withSavedCard(["fails.com"]);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'mastercard 5555', 5000, ?, ?)`).run(at, at);
  chargeMode = "declined";
  const r = (await agentBuyDomain(env, { userId: "u1", userEmail: "ada@acme.example", companyId: "c1", domain: "fails.com", years: 1, origin: ORIGIN, brand: "openpolsia" as any })) as any;
  chargeMode = "succeeded";
  assert.equal(r.bought, false);
  assert.match(r.why, /Acme's own card \(Visa •••• 4242\) couldn't be charged .* No other card was tried\./);
  assert.deepEqual(stripeCalls.filter((c) => c.op === "charge").map((c) => c.args.paymentMethod), ["pm_card"]);
  db.prepare(`UPDATE domain_registration SET card_gone_at = ? WHERE domain = 'one.com'`).run(at);
  assert.equal(await savedCard(env, "u1", "c1"), null);
});

await test("the main card's name: one stored as \"card\" (Link and others have no card in them) is read from Stripe once, then kept", async () => {
  assert.equal(cardName({ id: "pm_1", type: "card", card: { brand: "visa", last4: "4242" } }), "Visa •••• 4242");
  assert.equal(cardName({ id: "pm_1", type: "link", link: { email: "a@b.example" } }), "Link");
  assert.equal(cardName({ id: "pm_1", type: "sepa_debit", sepa_debit: { last4: "3000" } }), "Sepa debit •••• 3000");
  assert.equal(cardName("pm_1"), null);
  const { d1, db, env } = await withSavedCard([], { STRIPE_SECRET_KEY: "sk_x" });
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'card', ?, ?)`).run(at, at);
  cardLabels = 0;
  for (let i = 0; i < 2; i++) assert.equal(((await accountView(env, "u1", ORIGIN + "/billing")) as any).autoCharge.card, "Visa •••• 4242");
  assert.equal(cardLabels, 1);
  assert.equal((await savedCard(envOf(d1), "u1", "c9"))!.label, "Visa •••• 4242");
});

await test("the saved card: the company's latest domain purchase's that wasn't refunded (its label read once, then kept), else the wallet's; never the plan's", async () => {
  const { db, d1, env } = await withSavedCard([]);
  cardLabels = 0;
  for (let i = 0; i < 3; i++) assert.equal((await savedCard(env, "u1", "c1"))!.label, "Visa •••• 4242");
  assert.equal(cardLabels, 1, "read from Stripe once");
  db.prepare(`UPDATE domain_registration SET refund_id = 're_x', state = 'refunded'`).run();
  assert.equal(await savedCard(env, "u1", "c1"), null, "a refunded purchase's card isn't offered");
  db.prepare(`INSERT INTO wallet (user_id, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 'pm_wallet', 'Mastercard 5555', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
  assert.deepEqual(await savedCard(envOf(d1), "u1", "c1"), { customer: "cus_ada", paymentMethod: "pm_wallet", label: "Mastercard 5555", own: false });
});

await test("a double click on 'Pay on Stripe' (no saved card): the same purchase, back to its one Checkout page; never the 'being confirmed' banner", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("twice.com", { registrable: true });
  const html = await (await route(env, "GET", "/dashboard/c1/domains?buy=twice.com"))!.text();
  const purchase = /name="purchase" value="(dr_[0-9a-f-]+)"/.exec(html)![1];
  const form = { ...FORM, domain: "twice.com", purchase };
  const [a, b] = await Promise.all([route(env, "POST", "/api/company/c1/registrations/checkout", form), route(env, "POST", "/api/company/c1/registrations/checkout", form)]);
  const later = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  const urls = [a, b, later].map((r) => r!.headers.get("location"));
  assert.equal(stripeCalls.filter((c) => c.op === "checkout").length, 1, "one Checkout page");
  assert.equal(new Set(urls).size, 1, "all back to it");
  assert.match(urls[0]!, /checkout\.stripe\.com/);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM domain_registration WHERE domain = 'twice.com'`)[0].n, 1);
  // Stripe's success address before the webhook: "Paid", not "being confirmed"
  assert.match(await (await route(env, "GET", `/dashboard/c1/domains?done=pending&purchase=${purchase}`))!.text(), /Paid\. twice\.com is being registered/);
  // Its Checkout page timed out: nothing was paid, a fresh page is needed
  db.prepare(`UPDATE domain_registration SET created_at = ? WHERE id = ?`).run(new Date(Date.now() - 40 * 60_000).toISOString(), purchase);
  const old = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  assert.equal(old!.status, 400);
  assert.match(await old!.text(), /timed out: nothing was paid/);
});

await test("one click with a card that's gone at Stripe (resource_missing): no payment, Stripe's Checkout instead, and that card isn't offered again", async () => {
  const { db, env } = await withSavedCard(["gone.com", "next.com"]);
  const { form } = await oneButton(env, "gone.com");
  chargeMode = "gone";
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  chargeMode = "succeeded";
  assert.match(res!.headers.get("location")!, /checkout\.stripe\.com/);
  assert.equal(reg(db, "gone.com")!.oneclick_at, null);
  assert.ok(q(db, `SELECT card_gone_at FROM domain_registration WHERE domain = 'one.com'`)[0].card_gone_at);
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=next.com"))!.text();
  assert.doesNotMatch(page, /name="pay" value="saved"/);
  assert.match(page, /<button type="submit">Buy for \$11\.00<\/button>/);
});

await test("a purchase that timed out without a payment: the banner says nothing was paid and offers to try again; the page's 'under way' ends with startPurchase's 30 minutes", async () => {
  const { db, env } = await withSavedCard(["late.com"]);
  const { form } = await oneButton(env, "late.com");
  chargeMode = "network";
  await route(env, "POST", "/api/company/c1/registrations/checkout", form);
  chargeMode = "succeeded";
  assert.match(await (await route(env, "GET", "/dashboard/c1/domains?buy=late.com"))!.text(), /a payment for it is under way/);
  // 31 minutes later, no webhook came: nothing was paid
  db.prepare(`UPDATE domain_registration SET oneclick_at = ? WHERE id = ?`).run(new Date(Date.now() - 31 * 60_000).toISOString(), form.purchase);
  const banner = await (await route(env, "GET", `/dashboard/c1/domains?done=pending&purchase=${form.purchase}`))!.text();
  assert.match(banner, /Nothing was paid for late\.com: the purchase timed out\. <a href="\/dashboard\/acme\/domains\?buy=late\.com&amp;years=1">Try again<\/a>/);
  assert.doesNotMatch(banner, /being confirmed/);
  // The page offers the purchase again (same window as startPurchase), and it goes through
  const again = await oneButton(env, "late.com");
  assert.match(again.html, /name="pay" value="saved"/);
  const res = await route(env, "POST", "/api/company/c1/registrations/checkout", again.form);
  assert.match(res!.headers.get("location")!, new RegExp(`done=paid&purchase=${again.form.purchase}`));
  assert.equal(reg(db, "late.com")!.state, "registered");
  assert.equal(q(db, `SELECT state FROM domain_registration WHERE id = ?`, form.purchase)[0].state, "expired");
  // An expired purchase's banner says the same
  assert.match(await (await route(env, "GET", `/dashboard/c1/domains?done=paid&purchase=${form.purchase}`))!.text(), /Nothing was paid for late\.com/);
});

await test("company details: deleting needs the tick; the trial refusal names them; the tool-call log masks them", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await route(env, "POST", "/api/company/c1/identity", { ...FORM });
  const page = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(page, /name="confirm" value="1" required>Yes, delete the saved details/);
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { op: "delete" }))!.status, 400);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity`)[0].n, 1);
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { op: "delete", confirm: "1" }))!.status, 303);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity`)[0].n, 0);
  assert.equal(trialArgsProblem("updateCompany", { identity: { name: "x" } }), "Saving the company's details");
  assert.equal(trialArgsProblem("updateCompany", { slug: "x" }), "Changing the slug");
  const logged = argsSummary({ identity: { name: "Ada Lovelace", phone: "+31612345678" }, name: "Acme" }, "updateCompany");
  assert.doesNotMatch(logged, /Lovelace|\+316/);
  assert.match(logged, /Acme/);
});

await test("updateCompany: a taken slug saves no company details either", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const tools = companyInfoTools({ db: d1, env, companyId: "c1", companySlug: "acme", companyName: "Acme", sql: { exec: () => [] }, mcp: { origin: ORIGIN } } as any) as any;
  const r = await tools.updateCompany.execute({ slug: "free", identity: { ...FORM, postalCode: "1011AA" } });
  assert.match(r.error, /taken/);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM company_identity`)[0].n, 0);
});

// ---------- In the client's name, and handed over (the agency model) ----------

/** A company handed over by a members transfer, as completeTransfer leaves it: the
 *  new owner (u2) owns the company and its domains, the old owner's card is gone */
function handOver(db: DatabaseSync, domain: string) {
  const now = new Date().toISOString();
  db.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
  db.prepare(
    `UPDATE domain_registration SET handed_over_from = user_id, handed_over_at = ?, user_id = 'u2', stripe_customer_id = NULL, payment_method_id = NULL, card_label = NULL WHERE domain = ?`
  ).run(now, domain);
}

await test("registrant: the page asks whose name; 'the client' keeps their email on the registration (any case); a value that isn't a choice is refused", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  cf.prices.set("klantbakkerij.com", { registrable: true, reg: "10.00", ren: "10.00" });
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=klantbakkerij.com"))!.text();
  assert.match(page, /Whose name is the domain in\?/);
  assert.match(page, /<input type="radio" name="registrant" value="self" checked>Yours/);
  assert.match(page, /value="client">The client&#39;s: the business&#39;s owner|value="client">The client's: the business's owner/);
  assert.match(page, /they confirm their email address first/);
  const bad = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "klantbakkerij.com", registrant: "agency" });
  assert.equal(bad!.status, 400);
  assert.match(await bad!.text(), /Choose whose name the domain is in/);
  const kims = { ...FORM, domain: "klantbakkerij.com", registrant: "client", name: "Kim Klant", email: "Kim@Klant.example" };
  assert.equal((await route(env, "POST", "/api/company/c1/registrations/checkout", kims))!.status, 200, "the client confirms their address first");
  assert.equal((await openLink(env, linkTo("kim@klant.example"), "POST")).status, 200);
  const r = await route(env, "POST", "/api/company/c1/registrations/checkout", kims);
  assert.equal(r!.status, 303);
  const row = reg(db, "klantbakkerij.com")!;
  assert.equal(row.registrant_email, "kim@klant.example");
  assert.equal(JSON.parse(row.contact).name, "Kim Klant", "the client's details go to the registrar");
  assert.equal(row.user_id, "u1", "the maker pays this purchase");
  // A failed form shows the choice as it was
  const again = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "klantbakkerij.com", registrant: "client", agree: "0" });
  assert.match(await again!.text(), /value="client" checked>/);
  // The client's own address only: not the founder's (Gmail dots and all, also from details saved as theirs),
  // not a mailbox whose mail comes into OpenPolsia (the registrar's confirmation must reach the client)
  cf.prices.set("klant2.com", { registrable: true, reg: "10.00", ren: "10.00" });
  db.prepare(`UPDATE "user" SET email = 'ada.lovelace@gmail.com' WHERE id = 'u1'`).run();
  const ownGmail = await handleDomainSalesRoutes(
    new Request(ORIGIN + "/api/company/c1/registrations/checkout", { method: "POST", body: new URLSearchParams({ ...FORM, domain: "klant2.com", registrant: "client", email: "AdaLovelace+x@gmail.com" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }),
    env,
    new URL(ORIGIN + "/api/company/c1/registrations/checkout"),
    authAs("u1", "ada.lovelace@gmail.com")
  );
  assert.match(await ownGmail!.text(), /is your own address: for the client as registrant, use their details and their own email/);
  db.prepare(`UPDATE "user" SET email = 'ada@acme.example' WHERE id = 'u1'`).run();
  db.prepare(`INSERT INTO mail_domain (domain, company_id, created_at) VALUES ('freeshop.com', 'c2', ?)`).run(new Date().toISOString());
  for (const email of ["acme@openpolsia.app", "kim@freeshop.com", "kim@klantbakkerij.com"]) {
    const r2 = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "klant2.com", registrant: "client", email });
    assert.equal(r2!.status, 400, email);
    assert.match(await r2!.text(), /use an address the client reads outside OpenPolsia \(e\.g\. their personal or existing work email\)/, email);
  }
  // An address at the very name being bought (its mail would run here): refused on the first try too
  for (const email of ["kim@klant2.com", "kim@mail.klant2.com"]) {
    const r3 = await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "klant2.com", registrant: "client", email });
    assert.equal(r3!.status, 400, email);
    assert.match(await r3!.text(), /is at klant2\.com itself, whose mail would run here: use an address the client reads outside OpenPolsia/, email);
  }
  assert.equal(reg(db, "klant2.com"), undefined, "nothing bought");
  // In the founder's own name: no registrant email
  cf.prices.set("mine.com", { registrable: true, reg: "10.00", ren: "10.00" });
  await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: "mine.com", registrant: "self" });
  assert.equal(reg(db, "mine.com")!.registrant_email, null);
  // Paid and registered: the domain page and checkDomain name the registrant
  await pay(env, db, "klantbakkerij.com");
  assert.equal(regView(reg(db, "klantbakkerij.com")!).registrant, "kim@klant.example (the business's owner)");
  const ai = (await checkNameForAi(env, { companyId: "c1", name: "klantbakkerij.com", origin: ORIGIN })) as any;
  assert.equal(ai.boughtHere.registrant, "kim@klant.example (the business's owner)");
  cf.prices.set("other.com", { registrable: true, reg: "10.00", ren: "10.00" });
  const offer = (await checkNameForAi(env, { companyId: "c1", name: "other.com", origin: ORIGIN })) as any;
  assert.match(offer.registrantChoice, /the founder's, or the client's .*comes along when the company is handed over to them/);
});

// ---------- The registrant's email address, confirmed first (registrant-email.ts) ----------

const CHECKOUT = "/api/company/c1/registrations/checkout";
/** A fresh company, one free name, nothing sent yet */
function confirmCase(extra: Record<string, unknown> = {}) {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  mailDown = 0;
  const { db, d1 } = freshDb();
  for (const n of ["mybakery.com", "second.com"]) cf.prices.set(n, { registrable: true });
  return { db, d1, env: envOf(d1, extra) };
}
const OTHER = { ...FORM, email: "Info@Bakery.example" };
const nothingBought = (db: DatabaseSync) => {
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM domain_registration`)[0].n, 0, "no row");
  assert.equal(stripeCalls.length, 0, "no Stripe call");
  assert.equal(registerCalls().length, 0);
};

await test("own account address, proven by the sign-in: bought at once, the proof kept; a sign-in that doesn't prove it, or the store reviewers' password login: a link first", async () => {
  const { db, env } = confirmCase();
  assert.equal((await route(env, "POST", CHECKOUT, { ...FORM, email: "Ada@Acme.example" }))!.status, 303);
  assert.equal(emails.length, 0);
  const row = reg(db, "mybakery.com")!;
  assert.deepEqual([row.registrant_confirmed_email, row.registrant_confirmed_by], ["ada@acme.example", "sign-in"]);
  assert.ok(Math.abs(Date.parse(row.registrant_confirmed_at!) - Date.now()) < 60_000);
  for (const how of ["unverified", "reviewer"]) {
    const c = confirmCase(how === "reviewer" ? { REVIEW_LOGIN: `ada@acme.example ${"a".repeat(64)}` } : {});
    if (how === "unverified") c.db.exec(`UPDATE "user" SET emailVerified = 0 WHERE id = 'u1'`);
    assert.equal((await route(c.env, "POST", CHECKOUT, FORM))!.status, 200, how);
    nothingBought(c.db);
    assert.ok(linkTo("ada@acme.example"), how);
  }
  // Someone else's account address isn't this buyer's
  const b = confirmCase();
  assert.equal((await route(b.env, "POST", CHECKOUT, { ...FORM, email: "bob@free.example" }))!.status, 200);
  nothingBought(b.db);
});

await test("another address: no row, no Stripe, a link; opening it (GET) confirms nothing; the button does, once; then the same form buys, and later purchases ask no more", async () => {
  const { db, env } = confirmCase();
  db.exec(`UPDATE "company" SET name = 'Acme <b>Bakers</b>' WHERE id = 'c1'`);
  const first = await route(env, "POST", CHECKOUT, { ...OTHER, years: "2", save: "1" });
  assert.equal(first!.status, 200);
  const page = await first!.text();
  assert.match(page, /Confirm info@bakery\.example first: we emailed a link there/);
  assert.match(page, /name="street"[^>]*value="Main St 1"/, "the form as typed");
  nothingBought(db);
  // The email: the domain, the company and the address, nothing else that was typed
  assert.equal(emails.length, 1);
  const mail = emails[0];
  assert.equal(mail.to, "info@bakery.example");
  assert.match(mail.text, /After the purchase, Cloudflare \(the registrar\) may email you a link .*If you get one, click it within 15 days.*No email\? Then usually nothing is needed/);
  const link = linkTo("info@bakery.example");
  assert.match(link, /^https:\/\/openpolsia\.com\/domain-confirm\/opdc_[A-Za-z0-9_-]{43}$/);
  const get = await openLink(env, link);
  const html = await get.text();
  assert.equal(get.status, 200);
  assert.match(html, /<form method="post"/);
  assert.ok(html.includes("mybakery.com") && html.includes("info@bakery.example") && !html.includes("<b>Bakers"));
  for (const secret of ["Lovelace", "31612345678", "6 1234 5678", "Main St", "Haarlem", "1011AA", "ada@acme"]) for (const s of [mail.text, mail.subject, mail.html || "", html]) assert.ok(!s.includes(secret), secret);
  assert.ok(!q(db, `SELECT token_hash FROM registrant_email_link`)[0].token_hash.includes(link.split("/").pop()!), "stored hashed");
  // Opened, not confirmed: still no purchase, and no second email so soon
  assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 200);
  nothingBought(db);
  assert.equal(emails.length, 1);
  const post = await openLink(env, link, "POST");
  assert.equal(post.status, 200);
  assert.match(await post.text(), /href="\/dashboard\/acme\/domains\?buy=mybakery\.com&amp;years=2&amp;confirmed=1"/);
  for (const m of ["GET", "POST"]) assert.equal((await openLink(env, link, m)).status, 410, "used: " + m);
  // The saved details: one button now; before it they said "not confirmed yet"
  assert.doesNotMatch(await (await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text(), /not confirmed yet/);
  assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 303);
  assert.equal((await route(env, "POST", CHECKOUT, { ...OTHER, domain: "second.com" }))!.status, 303);
  assert.equal(emails.length, 1);
  const at = q(db, `SELECT confirmed_at FROM registrant_email_link`)[0].confirmed_at;
  for (const d of ["mybakery.com", "second.com"]) {
    const row = reg(db, d)!;
    assert.deepEqual([row.registrant_confirmed_email, row.registrant_confirmed_at, row.registrant_confirmed_by], ["info@bakery.example", at, "link"]);
  }
  // Paid and registered as before
  await pay(env, db, "mybakery.com");
  assert.equal(reg(db, "mybakery.com")!.state, "registered");
  // This buyer's: another founder with that address asks its owner too
  assert.equal(await registrantProof(env, { userId: "u2", email: "info@bakery.example" }), null);
});

await test("a wrong, expired or never made link confirms nothing; links nobody clicked are pruned, the proof stays", async () => {
  const { db, env } = confirmCase();
  await route(env, "POST", CHECKOUT, OTHER);
  const link = linkTo("info@bakery.example");
  const base = ORIGIN + REGISTRANT_CONFIRM_PATH;
  for (const bad of [base, base + "nope", base + "opdc_" + "x".repeat(43), link.slice(0, -1), link + "/x"]) for (const m of ["GET", "POST"]) assert.equal((await openLink(env, bad, m)).status, 404, bad);
  assert.equal((await openLink(env, link, "PUT")).status, 405);
  const late = Date.now() + CONFIRM_DAYS * DAY + 1000;
  for (const m of ["GET", "POST"]) assert.equal((await openLink(env, link, m, late)).status, 410);
  assert.equal(q(db, `SELECT confirmed_at FROM registrant_email_link`)[0].confirmed_at, null);
  assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 200);
  nothingBought(db);
  await pruneRetention(env.DB, late, ["registrant_email_link"]);
  assert.equal(q(db, `SELECT * FROM registrant_email_link`).length, 1);
  assert.equal((await openLink(env, link, "POST")).status, 200);
  await pruneRetention(env.DB, late + 30 * DAY, ["registrant_email_link"]);
  assert.equal(q(db, `SELECT * FROM registrant_email_link`).length, 1, "confirmed: kept");
  db.exec(`UPDATE registrant_email_link SET confirmed_at = NULL`);
  await pruneRetention(env.DB, late + 30 * DAY, ["registrant_email_link"]);
  assert.equal(q(db, `SELECT * FROM registrant_email_link`).length, 0);
});

await test("the client as registrant confirms their own address; their page has no link to the maker's; with saved details the choice stays 'the client's'", async () => {
  const { db, env } = confirmCase();
  const kim = { ...FORM, registrant: "client", name: "Kim Klant", email: "kim@klant.example", save: "1" };
  const waits = await route(env, "POST", CHECKOUT, kim);
  assert.match(await waits!.text(), /value="client" checked>/);
  assert.deepEqual(emails.map((m) => m.to), ["kim@klant.example"], "never the founder");
  nothingBought(db);
  const back = await (await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.text();
  assert.match(back, /value="client" checked>/);
  assert.match(back, /Email not confirmed yet/);
  const one = await route(env, "POST", CHECKOUT, { domain: "mybakery.com", years: "1", agree: "1", use_saved: "1", registrant: "client" });
  assert.equal(one!.status, 200);
  assert.match(await one!.text(), /value="client" checked>/);
  const done = await (await openLink(env, linkTo("kim@klant.example"), "POST")).text();
  assert.doesNotMatch(done, /dashboard/);
  assert.equal((await route(env, "POST", CHECKOUT, { domain: "mybakery.com", years: "1", agree: "1", use_saved: "1", registrant: "client" }))!.status, 303);
  const row = reg(db, "mybakery.com")!;
  assert.deepEqual([row.registrant_email, row.registrant_confirmed_email, row.registrant_confirmed_by], ["kim@klant.example", "kim@klant.example", "link"]);
});

await test("the founder's AI: no charge until the registrant's address is confirmed; the answer says where the link went; then the same call buys; checkDomain says which it is", async () => {
  const { db, d1, env } = confirmCase();
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'visa 4242', ?, ?)`).run(at, at);
  assert.equal((await route(env, "POST", "/api/company/c1/identity", OTHER))!.status, 303);
  const tool = companyInfoTools({ db: d1, env, companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "ada@acme.example", sql: { exec: () => [] }, mcp: { origin: ORIGIN, userId: "u1", role: "owner", ownerId: "u1" } } as any).checkDomain as any;
  assert.match((await tool.execute({ name: "mybakery.com" })).registrantEmail, /^not confirmed yet/);
  const r = await tool.execute({ name: "mybakery.com", buy: true });
  assert.equal(r.bought, false);
  assert.equal(r.waitsForEmail, "info@bakery.example");
  assert.match(r.note, /Nothing was bought or charged\..*we emailed a link there/);
  nothingBought(db);
  assert.equal((await openLink(env, linkTo("info@bakery.example"), "POST")).status, 200);
  assert.equal((await tool.execute({ name: "mybakery.com" })).registrantEmail, "confirmed");
  const paid = await tool.execute({ name: "mybakery.com", buy: true });
  assert.equal(paid.charged, true, JSON.stringify(paid));
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 1);
  assert.equal(reg(db, "mybakery.com")!.registrant_confirmed_by, "link");
});

await test("the links' limits a day: per address, company, buyer and in all; a bounced address, one at the name itself, Resend refusing or down: no purchase, and why", async () => {
  const { db, env } = confirmCase({ OUTREACH_HASH_KEY: "k" });
  const day = new Date().toISOString().slice(0, 10);
  const again = () => db.exec(`UPDATE registrant_email_link SET sent_at = '${new Date(Date.now() - ASK_AGAIN_MS - 1000).toISOString()}'`);
  for (let i = 0; i < CONFIRM_LIMITS.address; i++) {
    assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 200, String(i));
    again();
  }
  assert.equal(emails.length, CONFIRM_LIMITS.address);
  const full = await route(env, "POST", CHECKOUT, OTHER);
  assert.equal(full!.status, 400);
  assert.match(await full!.text(), /Click the link we emailed info@bakery\.example before: no more emails today/);
  assert.equal(emails.length, CONFIRM_LIMITS.address);
  for (const [key, n] of [["domain_confirm:c1", CONFIRM_LIMITS.company], ["domain_confirm_user:u1", CONFIRM_LIMITS.user], ["domain_confirm_email", CONFIRM_LIMITS.all]] as const) {
    db.exec(`DELETE FROM daily_cap`);
    db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(day, key, n);
    const r = await route(env, "POST", CHECKOUT, { ...FORM, email: "new@bakery.example" });
    assert.equal(r!.status, 400, key);
    assert.match(await r!.text(), /No more emails to confirm an address today/, key);
  }
  db.exec(`DELETE FROM daily_cap`);
  const sent = emails.length;
  db.prepare(`INSERT INTO mail_suppression (address_hash, reason, at, expires_at) VALUES (?, 'bounced', ?, NULL)`).run((await addressHash("k", "gone@bakery.example"))!, new Date().toISOString());
  const gone = await route(env, "POST", CHECKOUT, { ...FORM, email: "gone@bakery.example" });
  assert.match(await gone!.text(), /We can(&#39;|')t email gone@bakery\.example/);
  assert.match(await (await route(env, "POST", CHECKOUT, { ...FORM, email: "info@mybakery.com" }))!.text(), /gets no email before mybakery\.com is registered/);
  assert.equal(emails.length, sent);
  for (const [status, why] of [[422, /We can(&#39;|')t email no@bakery\.example/], [500, /We couldn(&#39;|')t email no@bakery\.example just now/]] as const) {
    mailDown = status;
    const r = await route(env, "POST", CHECKOUT, { ...FORM, email: "no@bakery.example" });
    assert.equal(r!.status, 400);
    assert.match(await r!.text(), why);
  }
  mailDown = 0;
  nothingBought(db);
});

const DAILY = new Date().toISOString().slice(0, 10);
const capOf = (db: DatabaseSync, like: string) => q(db, `SELECT COALESCE(SUM(n), 0) AS n FROM daily_cap WHERE kind LIKE ?`, like)[0].n;
const savedEmail = (db: DatabaseSync) => q(db, `SELECT email FROM company_identity WHERE company_id = 'c1'`)[0]?.email;

await test("one mailbox, one limit: plus-addresses and Gmail dots count together, over companies and buyers", async () => {
  const { db, env } = confirmCase();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c9','u1','Nine','nine','manual','2026-01-01T00:00:00.000Z',1)`);
  for (let i = 0; i < CONFIRM_LIMITS.address + 3; i++) {
    const r = await route(env, "POST", `/api/company/${i % 2 ? "c1" : "c9"}/registrations/checkout`, { ...FORM, email: i % 3 ? `vic.tim+${i}@gmail.com` : `victim+${i}@googlemail.com` });
    assert.equal(r!.status, i < CONFIRM_LIMITS.address ? 200 : 400, String(i));
  }
  assert.equal(emails.length, CONFIRM_LIMITS.address);
});

await test("a limit per IP for the page (an IPv6 /64 is one), not for the founder's AI", async () => {
  const { db, d1, env } = confirmCase();
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'domain_confirm_ip:2001:db8:0:1::/64', ?), (?, 'domain_confirm_ip:agent', ?)`).run(DAILY, CONFIRM_LIMITS.ip, DAILY, CONFIRM_LIMITS.ip);
  const r = await route(env, "POST", CHECKOUT, OTHER, "u1", "2001:db8:0:1::99");
  assert.equal(r!.status, 400);
  assert.match(await r!.text(), /No more emails to confirm an address today/);
  assert.equal(emails.length, 0);
  assert.equal((await route(env, "POST", CHECKOUT, OTHER, "u1", "2001:db8:0:2::99"))!.status, 200);
  await route(env, "POST", "/api/company/c1/identity", { ...OTHER, email: "ai@bakery.example" });
  const tool = companyInfoTools({ db: d1, env, companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "ada@acme.example", sql: { exec: () => [] }, mcp: { origin: ORIGIN, userId: "u1", role: "owner", ownerId: "u1" } } as any).checkDomain as any;
  assert.equal((await tool.execute({ name: "mybakery.com", buy: true })).waitsForEmail, "ai@bakery.example");
  assert.equal(capOf(db, "domain_confirm_ip:%"), 2 * CONFIRM_LIMITS.ip + 1, "the AI's call counts for no IP");
});

await test("refused at one limit: no place of the others is used; the owner hears once that the global one is reached", async () => {
  const { db, env } = confirmCase();
  const { sha256Hex } = await import("../src/platform/encode");
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(DAILY, "domain_confirm_to:" + (await sha256Hex("info@bakery.example")).slice(0, 32), CONFIRM_LIMITS.address);
  for (let i = 0; i < CONFIRM_LIMITS.company; i++) assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 400);
  for (const k of ["domain_confirm:c1", "domain_confirm_user:u1", "domain_confirm_ip:%", "domain_confirm_email"]) assert.equal(capOf(db, k), 0, k);
  assert.equal((await route(env, "POST", CHECKOUT, { ...FORM, email: "fresh@bakery.example" }))!.status, 200);
  const told = () => emails.filter((m) => m.to === "owner@op.example" && /confirm a registrant: the daily cap is reached/.test(m.subject)).length;
  assert.equal(told(), 0);
  db.prepare(`UPDATE daily_cap SET n = ? WHERE kind = 'domain_confirm_email'`).run(CONFIRM_LIMITS.all);
  for (let i = 0; i < 3; i++) assert.equal((await route(env, "POST", CHECKOUT, { ...FORM, email: "late@bakery.example" }))!.status, 400);
  assert.equal(told(), 1);
  assert.equal(capOf(db, "domain_confirm:c1"), 1, "only the one that was sent");
});

await test("the company's name in the email and on the page: a domain as a name is one; a phone number, an address, two alphabets, or a name like ours, a registrar's or a bank's isn't shown", async () => {
  for (const name of ["Bakker.nl", "Bakkerij de Vries", "Café Zoë", "Studio 54", "Union Oslo", "African Nights", "Holding Amsterdam"]) assert.equal(whoOf(name), name);
  for (const name of ["", "Your account is locked, call 0900 123456", "Bel +31 (0)6 12-34-56-78", "Cloudflare Security", "C l o u d f l a r e", "Cl0udf1are", "Cloudflàre", "Ｃloudflare", "\u0421loudflare", "cloudflare.com", "Domain Registrar", "ICANN", "TransIP", "Rabobank", "ING", "ABN AMRO", "Bank of Holland", "Firmkit Support", "Open Polsia", "firmkit.ai", "See evil.example now", "a@b.example", "https://evil.example", "x".repeat(61)]) assert.equal(whoOf(name), "Someone", name);
  for (const [name, shown] of [["Bakker.nl", "Bakker.nl"], ["Cloudflare Security 0900 123456", "Someone"]]) {
    const { db, env } = confirmCase();
    db.prepare(`UPDATE "company" SET name = ? WHERE id = 'c1'`).run(name);
    await route(env, "POST", CHECKOUT, OTHER);
    assert.ok(emails[0].text.includes(`${shown} is buying the domain mybakery.com through OpenPolsia, with info@bakery.example as its owner's address.`), emails[0].text);
    const page = await (await openLink(env, linkTo("info@bakery.example"))).text();
    assert.ok(page.includes(`${shown} is buying the domain mybakery.com through OpenPolsia`));
    // One click covers later domains too: both say so
    for (const t of [emails[0].text, page]) assert.ok(t.includes("Your click also covers domains they buy later with this address."));
    assert.match(emails[0].text, /without your click, this domain isn't bought with your address/);
  }
  // On Firmkit: its name and its link
  const { env } = confirmCase();
  await askRegistrant(env, { email: "kim@klant.example", userId: "u1", company: { id: "c1", name: "Bakkerij de Vries" }, domain: "x.com", years: 1, client: true, origin: "https://firmkit.ai", brand: BRANDS.firmkit, ip: null });
  assert.match(emails[0].text, /^Bakkerij de Vries is buying the domain x\.com through Firmkit, with kim@klant\.example as its owner's address\./m);
  assert.doesNotMatch(emails[0].text + emails[0].html, /Open ?Polsia/i);
});

await test("saved details: no hidden or control characters, also from details saved before; the registrar gets them as people see them", async () => {
  const { db, env } = confirmCase();
  await route(env, "POST", "/api/company/c1/identity", { ...FORM, name: "Ada\u202e Love\u200blace\u0085", organization: "Ac\u2066me BV\u{e0041}", city: "Amster\u00addam\u009f" });
  const r = q(db, `SELECT name, organization, city FROM company_identity WHERE company_id = 'c1'`)[0];
  assert.deepEqual([r.name, r.organization, r.city], ["Ada Lovelace", "Acme BV", "Amsterdam"]);
  db.exec(`UPDATE company_identity SET name = 'Ada' || char(8238) || ' Lovelace'`);
  assert.equal((await completeIdentity(env.DB, "c1"))!.name, "Ada Lovelace");
});

await test("details saved before, the save box left empty: the purchase uses what was typed, and the saved details stay whole, number and role too; ticked: replaced as a whole", async () => {
  const { db, env } = confirmCase();
  await route(env, "POST", "/api/company/c1/identity", { ...FORM, organization: "Acme BV", legalForm: "company", registrationNumber: "12345678", role: "CEO", tradeName: "Acme" });
  const row = () => q(db, `SELECT * FROM company_identity WHERE company_id = 'c1'`)[0];
  const before = row();
  assert.equal(before.registration_number, "12345678");
  const page = await (await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com&edit=1"))!.text();
  assert.match(page, /name="save" value="1">Save these details/, "empty, also with details saved");
  assert.match(page, /name="name"[^>]* value="Ada Lovelace"/, "and still filled in");
  const typed = { ...OTHER, name: "Other Person", organization: "Other BV", city: "Utrecht" };
  const waits = await route(env, "POST", CHECKOUT, typed);
  assert.equal(waits!.status, 200);
  assert.deepEqual(row(), before, "nothing changed, deleted or half-updated");
  assert.equal((await route(env, "POST", CHECKOUT, { ...typed, phone: "x" }))!.status, 400);
  assert.deepEqual(row(), before, "nor by a refused form");
  await route(env, "POST", CHECKOUT, { ...typed, save: "1" });
  const after = row();
  assert.deepEqual([after.name, after.organization, after.city, String(after.email).toLowerCase()], ["Other Person", "Other BV", "Utrecht", "info@bakery.example"]);
  assert.equal((await getIdentity(env.DB, "c1"))!.registrationNumber, undefined, "another business: not the number of the one before");
});

await test("a refused address doesn't replace the saved details; one that gets a link does", async () => {
  const { db, env } = confirmCase();
  await route(env, "POST", "/api/company/c1/identity", FORM);
  assert.equal((await route(env, "POST", CHECKOUT, { ...FORM, email: "info@mybakery.com", save: "1" }))!.status, 400);
  assert.equal(savedEmail(db), "ada@acme.example");
  mailDown = 422;
  assert.equal((await route(env, "POST", CHECKOUT, { ...OTHER, save: "1" }))!.status, 400);
  mailDown = 0;
  assert.equal(savedEmail(db), "ada@acme.example");
  assert.equal((await route(env, "POST", CHECKOUT, { ...OTHER, save: "1" }))!.status, 200);
  assert.equal(savedEmail(db).toLowerCase(), "info@bakery.example");
});

await test("details not saved: after the click, Buy opens the form with the confirmed address, not the old saved details; saved ones: their one button", async () => {
  for (const save of [false, true]) {
    const { env } = confirmCase();
    await route(env, "POST", "/api/company/c1/identity", FORM);
    const waits = await (await route(env, "POST", CHECKOUT, { ...OTHER, name: "Other Person", ...(save ? { save: "1" } : {}) }))!.text();
    assert.equal(/name="save" value="1" checked/.test(waits), save, "the tick as it was");
    const done = await (await openLink(env, linkTo("info@bakery.example"), "POST")).text();
    const href = done.match(/href="(\/dashboard[^"]+)"/)![1].replace(/&amp;/g, "&");
    assert.ok(!href.includes("@"), "no address in the URL");
    const page = await (await route(env, "GET", href))!.text();
    const buy = page.split('/registrations/checkout">')[1].split("</form>")[0];
    assert.equal(/name="use_saved"/.test(buy), save);
    assert.ok(buy.includes("info@bakery.example"));
    assert.ok(!buy.includes("ada@acme.example") && !buy.includes("Ada Lovelace"), "not the old ones");
    // Another company's, or another buyer's: their own
    if (!save) assert.ok((await (await route(env, "GET", "/dashboard/c1/domains?buy=second.com&confirmed=1"))!.text()).includes('name="use_saved"'));
  }
});

await test("\"Yours\" changed to \"The client's\", soon after or later: none of the links shows the client the maker's dashboard", async () => {
  for (const later of [false, true]) {
    const { db, env } = confirmCase();
    const kim = { ...FORM, name: "Kim Klant", email: "kim@klant.example" };
    await route(env, "POST", CHECKOUT, kim);
    const first = linkTo("kim@klant.example");
    if (later) db.prepare(`UPDATE registrant_email_link SET sent_at = ?`).run(new Date(Date.now() - ASK_AGAIN_MS - 1000).toISOString());
    await route(env, "POST", CHECKOUT, { ...kim, registrant: "client" });
    assert.equal(emails.length, later ? 2 : 1);
    const done = await openLink(env, first, "POST");
    assert.equal(done.status, 200);
    assert.doesNotMatch(await done.text(), /\/dashboard\//);
  }
});

await test("the purchase keeps which terms it was bought on: those with the confirmed address", async () => {
  const { db, env } = confirmCase();
  await route(env, "POST", CHECKOUT, FORM);
  assert.match(reg(db, "mybakery.com")!.agreed_version!, /purchase-terms-2026-12-18$/);
});

await test("before migration 0181: the buyer's own proven address buys as before; any other buys nothing (it can't be checked)", async () => {
  const { db, env } = confirmCase();
  db.exec(`DROP TABLE registrant_email_link; ALTER TABLE domain_registration DROP COLUMN registrant_confirmed_email; ALTER TABLE domain_registration DROP COLUMN registrant_confirmed_at; ALTER TABLE domain_registration DROP COLUMN registrant_confirmed_by;`);
  const r = await route(env, "POST", CHECKOUT, OTHER);
  assert.equal(r!.status, 400);
  assert.match(await r!.text(), /We can(&#39;|')t check info@bakery\.example right now, so nothing was bought/);
  nothingBought(db);
  assert.equal(emails.length, 0);
  assert.equal((await route(env, "GET", "/dashboard/c1/domains?buy=mybakery.com"))!.status, 200);
  assert.equal((await route(env, "POST", CHECKOUT, FORM))!.status, 303);
  await pay(env, db, "mybakery.com");
  assert.equal(reg(db, "mybakery.com")!.state, "registered");
});

await test("a checkout opened before this, with an address never confirmed: paid and registered as before; a new form for it that waits for a link leaves its page open; the sandbox asks too", async () => {
  const { db, env } = confirmCase();
  assert.equal((await route(env, "POST", CHECKOUT, FORM))!.status, 303);
  db.exec(`UPDATE domain_registration SET contact = replace(contact, 'ada@acme.example', 'old@bakery.example'), registrant_confirmed_email = NULL, registrant_confirmed_at = NULL, registrant_confirmed_by = NULL`);
  assert.equal((await route(env, "POST", CHECKOUT, OTHER))!.status, 200);
  assert.equal(stripeCalls.filter((c) => c.op === "expire").length, 0);
  await pay(env, db, "mybakery.com");
  assert.equal(reg(db, "mybakery.com")!.state, "registered");
  const box = confirmCase({ DOMAIN_SALES_SANDBOX: "1" });
  assert.equal((await route(box.env, "POST", CHECKOUT, OTHER))!.status, 200);
  nothingBought(box.db);
  assert.equal((await openLink(box.env, linkTo("info@bakery.example"), "POST")).status, 200);
  assert.equal((await route(box.env, "POST", CHECKOUT, OTHER))!.status, 303);
  assert.equal(reg(box.db, "mybakery.com")!.registrant_confirmed_by, "link");
});

await test("handed over: the renewal never charges the maker's card; it comes from the new owner's wallet (no card per domain); short until 33 days before: the usual failure path (auto-renew off, the new owner emailed)", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const row = await registered(db, env, "mybakery.com", 34);
  assert.equal(row.payment_method_id, "pm_card", "the maker's card from the purchase");
  handOver(db, "mybakery.com");
  emails.length = 0;
  // Due, the new owner's wallet empty: not paid, the new owner told; no card asked for
  assert.equal((await runDomainRenewals(env)).failed, 0);
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0);
  assert.equal(reg(db, "mybakery.com")!.renewal_paid_for, null);
  const v = regView(reg(db, "mybakery.com")!);
  assert.ok(!("needsCard" in v) && !("cardFirst" in v));
  assert.match(String(v.renewal), /paid from the owner's wallet on \d{4}-\d{2}-\d{2}/);
  const ai = (await checkNameForAi(env, { companyId: "c1", name: "mybakery.com", origin: ORIGIN })) as any;
  assert.doesNotMatch(ai.note, /Add a card/);
  const page = await (await route(env, "GET", "/dashboard/c1/domains", undefined, "u2"))!.text();
  assert.doesNotMatch(page, /Add a card for renewals/);
  const notice = emails.find((m) => /Action needed: renewing mybakery\.com/.test(m.subject))!;
  assert.equal(notice.to, "bob@free.example", "the new owner");
  // 32 days left and still short: auto-renew off; the maker never charged
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() + 32 * DAY).toISOString());
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0, "never the maker's card");
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  assert.ok(!emails.some((m) => m.to === "ada@acme.example"), "nothing to the maker");
});

await test("handed over while the renewal run is under way (after it listed the domain): the row is read again before charging, the maker's card isn't charged", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  await registered(db, envOf(d1), "mybakery.com", 34);
  // The transfer lands right after the run's list query
  const racing = {
    ...d1,
    prepare: (sql: string) => {
      const st = d1.prepare(sql);
      if (!/company_alive/.test(sql)) return st;
      return {
        bind: (...a: unknown[]) => {
          const b = st.bind(...a);
          return { ...b, all: async () => { const r = await b.all(); handOver(db, "mybakery.com"); return r; } };
        }
      } as any;
    }
  } as any;
  assert.deepEqual(await runDomainRenewals(envOf(racing)), { charged: 0, failed: 0 });
  assert.equal(stripeCalls.filter((c) => c.op === "charge").length, 0, "never the maker's card");
  assert.equal(reg(db, "mybakery.com")!.renewal_failed_for, null, "not failed either: the next run sees the new owner");
});

await test("handed over: no /card page any more; the maker's late payment counts but never saves the maker's card", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 50);
  handOver(db, "mybakery.com");
  // The route is gone (renewals come from the wallet): no Checkout page
  const before = stripeCalls.length;
  const r = await route(env, "POST", "/api/company/c1/registrations/mybakery.com/card", {}, "u2");
  assert.equal(r, null, "not a route here any more (never the DNS form either)");
  assert.equal(stripeCalls.length, before);
  // Next year: a renewal page the old owner opened before the handover, paid late: it counts, but their card isn't saved
  const exp = new Date(Date.now() + 30 * DAY).toISOString();
  db.prepare(`UPDATE domain_registration SET expires_at = ?, renewal_paid_for = NULL, renewal_paid_pi = NULL, renewal_failed_for = ? WHERE domain = 'mybakery.com'`).run(exp, exp);
  const row = reg(db, "mybakery.com")!;
  payments.set("pi_maker_late", { id: "pi_maker_late", status: "succeeded", amount_received: 1210, currency: "usd", metadata: { op_kind: "domain_renewal", registration_id: row.id, for_expiry: exp, user_id: "u1" }, customer: "cus_ada", payment_method: "pm_card" });
  await webhook(env, "checkout.session.completed", { id: "cs_late", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_maker_late", metadata: { op_kind: "domain_renewal", registration_id: row.id, for_expiry: exp } });
  const after = reg(db, "mybakery.com")!;
  assert.equal(after.renewal_paid_for, exp);
  assert.deepEqual([after.payment_method_id, after.stripe_customer_id], [null, null], "never the maker's");
  // The new owner's own renewal by hand: paid once, their card not kept
  const exp2 = new Date(Date.now() + 31 * DAY).toISOString();
  db.prepare(`UPDATE domain_registration SET expires_at = ?, payment_method_id = NULL, stripe_customer_id = NULL WHERE domain = 'mybakery.com'`).run(exp2);
  payments.set("pi_bob_hand", { id: "pi_bob_hand", status: "succeeded", amount_received: 1210, currency: "usd", metadata: { op_kind: "domain_renewal", registration_id: row.id, for_expiry: exp2, user_id: "u2" }, customer: "cus_bob2", payment_method: "pm_bob2" });
  await webhook(env, "checkout.session.completed", { id: "cs_bob", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_bob_hand", metadata: { op_kind: "domain_renewal", registration_id: row.id, for_expiry: exp2 } });
  assert.deepEqual([reg(db, "mybakery.com")!.payment_method_id, reg(db, "mybakery.com")!.stripe_customer_id], [null, null]);
  // The old owner's one-click card no longer comes from this domain
  assert.equal(await savedCard(env, "u1", "c1").then((c) => c?.paymentMethod ?? null), null);
});

await test("handed over: the new owner hears which domains renew from their wallet, and by when to keep a card with auto-recharge", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 100);
  handOver(db, "mybakery.com");
  const regs = await domainsHandedOver(env, "c1", "u1", "u2");
  assert.deepEqual(regs.map((r) => r.domain), ["mybakery.com"]);
  await emailDomainHandover(env, regs, "Acme");
  const mail = emails.find((m) => m.to === "bob@free.example")!;
  assert.equal(mail.subject, "Acme: your domain renewals");
  assert.match(mail.text, /- mybakery\.com: ends \d{4}-\d{2}-\d{2}; \$12\.10 from your wallet on \d{4}-\d{2}-\d{2}/);
  assert.match(mail.text, /Keep a card with auto-recharge on your billing page before \d{4}-\d{2}-\d{2}, so the wallet has it: https:\/\/[^ ]+\/billing/);
  assert.match(mail.text, /If the wallet can't pay in time, we turn auto-renew off and email you/);
  assert.deepEqual(await domainsHandedOver(env, "c1", "u2", "u1"), []);
});

// ---------- Domains moved in: the import, the DNS copy, the founder's domains tool ----------

const admin = async (env: any, method: string, path: string, body?: unknown) => {
  const url = new URL(ORIGIN + path);
  const res = (await handleDomainsAdmin(new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), env, url))!;
  return { status: res.status, body: (await res.json()) as any };
};
const movedIn = (domain: string, daysLeft: number, autoRenew = true) =>
  cf.registrations.set(domain, { status: "active", expires_at: new Date(Date.now() + daysLeft * DAY).toISOString(), auto_renew: autoRenew, created_at: "2019-05-01T00:00:00.000Z" });
const founder = (userId = "u1") => ({ grant: { id: "g1", user_id: userId, client_name: "t" }, sessionHash: null, company: null, origin: ORIGIN }) as any;
const tool = async (a: Record<string, unknown>, userId = "u1", env?: any) => {
  const r = await runDomainsTool(env, founder(userId), a);
  const body = JSON.parse((r as any).content[0].text);
  // Auto-renew off waits for the founder's confirm with their passkey (confirmed-act.ts; its own checks:
  // delete-company-test.ts): here they confirm at once
  if (body.waiting) {
    const out = await confirmedAct(env, (await env.DB.prepare(`SELECT * FROM confirmation WHERE id = ?`).bind(body.confirmationId).first()) as any);
    return { error: !out.ok, body: out.ok ? { note: out.text } : { error: out.text } };
  }
  return { error: !!r.isError, body };
};

await test("import: a registration moved into the registrar account (no row) is unclaimed, not an alert; the admin attaches it to a company (owner = its owner) with Cloudflare's dates, + 10% on the ending's renewal price; again, or one not there: refused", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("oldshop.com", 200);
  // The daily reconcile: counted as unclaimed, no owner alert for it
  const rec = (await reconcileRegistrations(env))!;
  assert.deepEqual(rec.orphans, []);
  assert.equal(rec.unclaimed, 1);
  assert.ok(!emails.some((m) => /Domains:/.test(m.subject)));
  // One renewing on our card within 35 days, unclaimed: that one does alert
  movedIn("soon.com", 20);
  const rec2 = (await reconcileRegistrations(env))!;
  assert.equal(rec2.orphans.length, 1);
  assert.match(rec2.orphans[0], /^soon\.com \(auto-renew on, ends /);
  cf.registrations.delete("soon.com");
  const un = await admin(env, "GET", "/admin/api/domains/unclaimed");
  assert.deepEqual(un.body.unclaimed.map((x: any) => x.domain), ["oldshop.com"]);
  // Imported into Acme (slug), parked: no app
  const r = await admin(env, "POST", "/admin/api/domains/import", { domain: "oldshop.com", company: "acme", autoRenew: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = reg(db, "oldshop.com")!;
  assert.equal(row.state, "registered");
  assert.equal(row.company_id, "c1");
  assert.equal(row.user_id, "u1", "the company's owner");
  assert.ok(row.imported_at);
  assert.equal(row.margin_bps, 1000);
  assert.equal(row.renewal_cost_cents, 1044, "the ending's renewal price (a free name of .com checked)");
  assert.equal(renewalPriceCents(row), 1149);
  assert.equal(row.price_cents, 0);
  assert.equal(row.registered_at, "2019-05-01T00:00:00.000Z");
  assert.equal(row.expires_at, cf.registrations.get("oldshop.com")!.expires_at);
  assert.equal(row.auto_renew, 1);
  assert.equal(row.zone_id, "z_oldshop_com", "its zone in the registrar account");
  assert.equal(row.connected_at, null, "parked: no app");
  assert.ok(!cf.calls.some((c) => c.path.includes("custom_hostnames")), "no app address made");
  assert.ok(r.body.warnings.some((w: string) => /no card for renewals/.test(w)));
  assert.equal(r.body.imported.renewalPerYearUsd, 11.49);
  assert.deepEqual((await admin(env, "GET", "/admin/api/domains/unclaimed")).body.unclaimed, []);
  // Again: a row exists; a domain not in the account: 404; nothing bought, nothing charged
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "oldshop.com", company: "acme", autoRenew: true })).status, 409);
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "notmoved.com", company: "acme", autoRenew: true })).status, 404);
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "oldshop.com", company: "nope", autoRenew: true })).status, 404);
  assert.ok(!registerCalls().length && !stripeCalls.some((c) => c.op === "charge"));
  // An explicit renewal price (an ending the check can't price)
  movedIn("other.net", 200);
  const r2 = await admin(env, "POST", "/admin/api/domains/import", { domain: "other.net", company: "c1", autoRenew: true, renewalCostUsd: "12.50" });
  assert.equal(r2.status, 200);
  assert.equal(reg(db, "other.net")!.renewal_cost_cents, 1250);
});

await test("import in the sandbox registrar, and with an app: registrar-sandbox paths only; an app gets www and the bare domain like a purchase", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1, { DOMAIN_SALES_SANDBOX: "1" });
  movedIn("boxed.com", 200);
  const r = await admin(env, "POST", "/admin/api/domains/import", { domain: "boxed.com", company: "c1", autoRenew: true, sandbox: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(reg(db, "boxed.com")!.sandbox, 1);
  assert.equal(reg(db, "boxed.com")!.zone_id, null, "the sandbox makes no zone");
  assert.ok(cf.calls.filter((c) => c.path.includes("/registrar")).every((c) => c.path.includes("/registrar-sandbox/")), "sandbox paths only");
  // Live, with the website: its CNAMEs and custom hostnames as after a purchase
  movedIn("withsite.com", 200);
  const r2 = await admin(env, "POST", "/admin/api/domains/import", { domain: "withsite.com", company: "c1", autoRenew: true, app: "site" });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const row = reg(db, "withsite.com")!;
  assert.ok(row.connected_at, row.connect_error || "connected");
  const recs = cf.dns.get(row.zone_id!)!;
  assert.deepEqual(recs.map((x) => x.name).sort(), ["withsite.com", "www.withsite.com"]);
});

await test("an imported domain renews like a handed-over one: no card yet, no charge and no failure until 33 days before the end; then auto-renew off and the owner emailed; a card saved on the page, it is charged at + 10%", async () => {
  resetCf();
  emails.length = 0;
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("mine.com", 34);
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "mine.com", company: "c1", autoRenew: true })).status, 200);
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 }, "34 days: the owner may still add a card");
  assert.equal(reg(db, "mine.com")!.auto_renew, 1);
  // A card saved for the company's renewals: charged at Cloudflare's + 10%
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_mine', stripe_customer_id = 'cus_ada' WHERE domain = 'mine.com'`).run();
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(stripeCalls.find((c) => c.op === "charge")!.args.cents, 1149);
  // Another, without a card, 32 days before the end: the failure path
  movedIn("nocard.com", 32);
  await admin(env, "POST", "/admin/api/domains/import", { domain: "nocard.com", company: "c1", autoRenew: true });
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 1 });
  assert.equal(reg(db, "nocard.com")!.auto_renew, 0);
  assert.equal(cf.registrations.get("nocard.com")!.auto_renew, false);
  assert.ok(emails.some((m) => m.to === "ada@acme.example" && /nocard\.com wasn't renewed/.test(m.subject)));
});

await test("import keeps auto-renew as Cloudflare has it: off stays off (never turned on at Cloudflare, never charged, the refresh keeps it), on stays on; Cloudflare silent: off, with a warning", async () => {
  resetCf();
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("offone.com", 30, false);
  movedIn("onone.com", 200, true);
  cf.registrations.set("quiet.com", { status: "active", expires_at: new Date(Date.now() + 200 * DAY).toISOString(), created_at: "2019-05-01T00:00:00.000Z" });
  const off = await admin(env, "POST", "/admin/api/domains/import", { domain: "offone.com", company: "c1" });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(reg(db, "offone.com")!.auto_renew, 0, "off at Cloudflare: off here");
  assert.equal(off.body.autoRenewAtCloudflare, false);
  assert.equal(off.body.imported.autoRenew, false);
  assert.equal(off.body.imported.renewal, "off");
  const on = await admin(env, "POST", "/admin/api/domains/import", { domain: "onone.com", company: "c1", autoRenew: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(reg(db, "onone.com")!.auto_renew, 1, "on at Cloudflare: on here");
  assert.equal(on.body.autoRenewAtCloudflare, true);
  const quiet = await admin(env, "POST", "/admin/api/domains/import", { domain: "quiet.com", company: "c1" });
  assert.equal(quiet.status, 200, JSON.stringify(quiet.body));
  assert.equal(reg(db, "quiet.com")!.auto_renew, 0, "Cloudflare doesn't say: never on");
  assert.equal(quiet.body.autoRenewAtCloudflare, null);
  assert.ok(quiet.body.warnings.some((w: string) => /didn't say whether auto-renew is on/.test(w)));
  assert.ok(!cf.calls.some((c) => c.method === "PATCH"), "the import never changes auto-renew at Cloudflare");
  assert.equal(cf.registrations.get("offone.com")!.auto_renew, false);
  // In the renewal window with a card saved: off is never charged
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_off', stripe_customer_id = 'cus_ada' WHERE domain = 'offone.com'`).run();
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  assert.ok(!stripeCalls.some((c) => c.op === "charge"));
  // The daily refresh reads Cloudflare again: still off, still on
  await refreshRegistrations(env);
  assert.equal(reg(db, "offone.com")!.auto_renew, 0);
  assert.equal(reg(db, "onone.com")!.auto_renew, 1);
  assert.ok(!cf.calls.some((c) => c.method === "PATCH"));
});

await test("import after a move (shufflesite.com): Cloudflare's on says nothing (a move turns it on), so the source account's setting is given; off given: off here and at Cloudflare, kept by the refresh, never charged; not given: refused, nothing stored or changed", async () => {
  resetCf();
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  // Off in the source account; the registrar account says on right after the move
  movedIn("shuffle.com", 200, true);
  const blind = await admin(env, "POST", "/admin/api/domains/import", { domain: "shuffle.com", company: "c1" });
  assert.equal(blind.status, 409, JSON.stringify(blind.body));
  assert.match(blind.body.error, /moves between accounts: give autoRenew/);
  assert.equal(reg(db, "shuffle.com"), undefined, "nothing stored");
  assert.ok(!cf.calls.some((c) => c.method === "PATCH"), "nothing changed at Cloudflare");
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "shuffle.com", company: "c1", autoRenew: "no" })).status, 400);
  // Cloudflare refuses the change: nothing imported
  cf.patchFails = true;
  const stuck = await admin(env, "POST", "/admin/api/domains/import", { domain: "shuffle.com", company: "c1", autoRenew: false });
  assert.equal(stuck.status, 502, JSON.stringify(stuck.body));
  assert.equal(reg(db, "shuffle.com"), undefined);
  cf.patchFails = false;
  const off = await admin(env, "POST", "/admin/api/domains/import", { domain: "shuffle.com", company: "c1", autoRenew: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(reg(db, "shuffle.com")!.auto_renew, 0);
  assert.ok(reg(db, "shuffle.com")!.auto_renew_off_at, "the owner's own off, kept");
  assert.equal(off.body.imported.autoRenew, false);
  assert.equal(off.body.autoRenewAtCloudflare, true);
  assert.equal(off.body.autoRenewSetAtCloudflare, false);
  assert.equal(cf.registrations.get("shuffle.com")!.auto_renew, false, "off at Cloudflare too: never renewed on our card");
  // The daily refresh keeps it off; in the renewal window with a card: never charged
  await refreshRegistrations(env);
  assert.equal(reg(db, "shuffle.com")!.auto_renew, 0);
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_x', stripe_customer_id = 'cus_ada', expires_at = ? WHERE domain = 'shuffle.com'`).run(new Date(Date.now() + 20 * DAY).toISOString());
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  // On in the source account too: on, nothing changed at Cloudflare
  movedIn("stayson.com", 200, true);
  const calls = cf.calls.length;
  const on = await admin(env, "POST", "/admin/api/domains/import", { domain: "stayson.com", company: "c1", autoRenew: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(reg(db, "stayson.com")!.auto_renew, 1);
  assert.equal(reg(db, "stayson.com")!.auto_renew_off_at, null);
  assert.ok(!cf.calls.slice(calls).some((c) => c.method === "PATCH"));
  assert.ok(!stripeCalls.some((c) => c.op === "charge"));
});


await test("Cloudflare's own confirm link: the owner is reminded on day 7 and day 12 (once each, the address named), not after day 15, not for a moved-in or suspended one; a suspension tells us and the owner once", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const d of ["confirm.com", "movedin2.com"]) {
    cf.prices.set(d, { registrable: true });
    await route(env, "POST", "/api/company/c1/registrations/checkout", { ...FORM, domain: d });
    await pay(env, db, d);
    assert.equal(reg(db, d)!.state, "registered", d);
  }
  db.prepare(`UPDATE domain_registration SET imported_at = registered_at WHERE domain = 'movedin2.com'`).run();
  const at = (days: number) => db.prepare(`UPDATE domain_registration SET registered_at = ? WHERE domain IN ('confirm.com', 'movedin2.com')`).run(new Date(Date.now() - days * DAY).toISOString());
  const told = () => emails.filter((m) => /if Cloudflare emailed a link/.test(m.subject));
  emails.length = 0;
  at(3);
  assert.equal(await remindRegistrantConfirm(env), 0, "too early");
  at(8);
  assert.equal(await remindRegistrantConfirm(env), 1);
  assert.equal(await remindRegistrantConfirm(env), 0, "once");
  assert.equal(told().length, 1);
  assert.match(told()[0].subject, /^confirm\.com: if Cloudflare emailed a link, click it by /);
  assert.equal(told()[0].to, "ada@acme.example");
  assert.match(told()[0].text, /may have emailed[^]*suspends the domain[^]*No email, also not in spam\? Then usually nothing is needed/);
  const contactEmail = JSON.parse(reg(db, "confirm.com")!.contact).email;
  assert.ok(told()[0].text.includes(contactEmail), "the address the link went to");
  at(13);
  assert.equal(await remindRegistrantConfirm(env), 1, "day 12");
  assert.equal(await remindRegistrantConfirm(env), 0);
  at(16);
  assert.equal(await remindRegistrantConfirm(env), 0, "after day 15: the suspension mail instead");
  // Suspended at day 10 (missed both): no reminder, the refresh tells
  at(10);
  db.prepare(`DELETE FROM billing_notice`).run();
  db.prepare(`UPDATE domain_registration SET cf_status = 'suspended' WHERE domain = 'confirm.com'`).run();
  assert.equal(await remindRegistrantConfirm(env), 0, "suspended: none");
  db.prepare(`UPDATE domain_registration SET cf_status = 'active' WHERE domain = 'confirm.com'`).run();
  cf.registrations.set("confirm.com", { ...cf.registrations.get("confirm.com"), status: "suspended" });
  emails.length = 0;
  await refreshRegistrations(env);
  assert.equal(reg(db, "confirm.com")!.cf_status, "suspended");
  const founder = emails.filter((m) => /is suspended by the registrar/.test(m.subject));
  assert.equal(founder.length, 1);
  assert.equal(founder[0].to, "ada@acme.example");
  assert.match(founder[0].text, /wasn't clicked within 15 days/);
  assert.equal(emails.filter((m) => m.to === "owner@op.example" && /is suspended at Cloudflare/.test(m.subject)).length, 1, "we hear of it");
  await refreshRegistrations(env);
  assert.equal(emails.filter((m) => /is suspended by the registrar/.test(m.subject)).length, 1, "once per suspension");
  // Active again, then suspended again later: told again
  cf.registrations.set("confirm.com", { ...cf.registrations.get("confirm.com"), status: "active" });
  db.prepare(`UPDATE domain_registration SET checked_at = NULL`).run();
  await refreshRegistrations(env);
  cf.registrations.set("confirm.com", { ...cf.registrations.get("confirm.com"), status: "suspended" });
  db.prepare(`UPDATE domain_registration SET checked_at = NULL`).run();
  db.prepare(`DELETE FROM daily_cap`).run();
  await refreshRegistrations(env);
  assert.equal(emails.filter((m) => /is suspended by the registrar/.test(m.subject)).length, 2, "a new suspension");
  assert.ok(!emails.some((m) => /Reply to this/.test(m.text) && /suspended|Cloudflare emailed a link/.test(m.subject)), "no promise to read replies");
});

await test("imported with --auto-renew off: the owner still gets the email before the end, once; turned off here later by the founder: none", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("movedoff.com", 50, true);
  movedIn("wasoff.com", 50, false);
  for (const d of ["movedoff.com", "wasoff.com"]) assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: d, company: "c1", autoRenew: false })).status, 200, d);
  assert.ok(reg(db, "movedoff.com")!.auto_renew_off_at, "kept off by the refresh");
  emails.length = 0;
  assert.equal(await remindAutoRenewOff(env), 2);
  const told = emails.filter((m) => /auto-renew is off/.test(m.subject));
  assert.deepEqual(told.map((m) => m.subject.split(" ")[0]).sort(), ["movedoff.com", "wasoff.com"]);
  assert.ok(told.every((m) => m.to === "ada@acme.example"));
  // Once per end date
  assert.equal(await remindAutoRenewOff(env), 0);
  assert.equal(emails.filter((m) => /auto-renew is off/.test(m.subject)).length, 2);
  // The founder's own off later (on, then off on the domains page): their choice, no email for a new end date
  db.prepare(`UPDATE domain_registration SET auto_renew_off_at = ?, expires_at = ? WHERE domain = 'movedoff.com'`).run(new Date(Date.now() + 1000).toISOString(), new Date(Date.now() + 40 * DAY).toISOString());
  assert.equal(await remindAutoRenewOff(env), 0);
  assert.ok(!stripeCalls.length, "nothing charged");
});

await test("import prices the renewal from the domain's own fee at Cloudflare (+ 10%), and that price is what the card and the wallet are charged; the ending's standard price only when Cloudflare gives none of the domain's own (logged, with a warning); renewalCostUsd still wins", async () => {
  resetCf();
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  try {
    // The domain object's fees: a renewal fee above the ending's $10.44
    movedIn("pricey.com", 34);
    cf.domains.set("pricey.com", { auto_renew: true, fees: { icann_fee: 0.2, registration_fee: 10.44, renewal_fee: 25.5, transfer_fee: 10.44, redemption_fee: 80 } });
    const r = await admin(env, "POST", "/admin/api/domains/import", { domain: "pricey.com", company: "c1", autoRenew: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = reg(db, "pricey.com")!;
    assert.equal(row.renewal_cost_cents, 2550, "the domain's own renewal fee, not the ending's");
    assert.equal(renewalPriceCents(row), 2805, "+ 10%");
    assert.deepEqual(r.body.renewalPrice, { cloudflareUsd: 25.5, chargedUsd: 28.05, from: "the domain's fees.renewal_fee" });
    assert.ok(!(r.body.warnings || []).some((w: string) => /standard price/.test(w)));
    assert.ok(logs.some((l) => l === "domain import renewal price pricey.com 25.50 own the domain's fees.renewal_fee"), logs.join("\n"));
    assert.ok(cf.calls.some((c) => c.method === "GET" && c.path === `/accounts/${REG_ACCOUNT}/registrar/domains/pricey.com`));
    // A price on the registration object itself
    movedIn("onreg.com", 200);
    Object.assign(cf.registrations.get("onreg.com")!, { renewal_price: "48.00" });
    const r2 = await admin(env, "POST", "/admin/api/domains/import", { domain: "onreg.com", company: "c1", autoRenew: true });
    assert.equal(reg(db, "onreg.com")!.renewal_cost_cents, 4800);
    assert.equal(r2.body.renewalPrice.from, "the registration's renewal_price");
    // No price of its own (no domain object): the ending's, logged and warned
    movedIn("plain.com", 200);
    const r3 = await admin(env, "POST", "/admin/api/domains/import", { domain: "plain.com", company: "c1", autoRenew: true });
    assert.equal(r3.status, 200);
    assert.equal(reg(db, "plain.com")!.renewal_cost_cents, 1044, "the fallback: the .com standard price");
    assert.match(r3.body.renewalPrice.from, /^the \.com standard price/);
    assert.ok(r3.body.warnings.some((w: string) => /the ending's standard price \(US\$10\.44\): Cloudflare gave none of the domain's own/.test(w)));
    assert.ok(logs.some((l) => /^domain import renewal price plain\.com 10\.44 ending /.test(l)));
    // A fee in another currency is never taken as dollars: the fallback
    movedIn("euro.com", 200);
    cf.domains.set("euro.com", { fees: { renewal_fee: 9, currency: "EUR" } });
    await admin(env, "POST", "/admin/api/domains/import", { domain: "euro.com", company: "c1", autoRenew: true });
    assert.equal(reg(db, "euro.com")!.renewal_cost_cents, 1044);
    // renewalCostUsd (the admin's override) wins over Cloudflare's
    movedIn("given.com", 200);
    cf.domains.set("given.com", { fees: { renewal_fee: 30 } });
    const r5 = await admin(env, "POST", "/admin/api/domains/import", { domain: "given.com", company: "c1", autoRenew: true, renewalCostUsd: "12.00" });
    assert.equal(reg(db, "given.com")!.renewal_cost_cents, 1200);
    assert.equal(r5.body.renewalPrice.from, "renewalCostUsd (given)");
  } finally {
    console.log = log;
  }
  // The card: charged the stored price + 10%
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_p', stripe_customer_id = 'cus_ada' WHERE domain = 'pricey.com'`).run();
  assert.deepEqual(await runDomainRenewals(env), { charged: 1, failed: 0 });
  assert.equal(stripeCalls.find((c) => c.op === "charge")!.args.cents, 2805);
  // The wallet (pricing v3): the same price taken
  const v3 = envOf(d1, { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" });
  movedIn("walletfee.com", 34);
  cf.domains.set("walletfee.com", { fees: { renewal_fee: "25.50" } });
  await admin(env, "POST", "/admin/api/domains/import", { domain: "walletfee.com", company: "c1", autoRenew: true });
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on) VALUES ('u1', ?, ?, 0)`).run(at, at);
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 50000000, 'pi:t1', ?)`).run(at);
  assert.equal((await walletRenewal(v3, reg(db, "walletfee.com")!)).ok, true);
  const debit = q(db, `SELECT amount_micros FROM wallet_ledger WHERE kind = 'domain' AND ref LIKE '%' || ? || '%'`, reg(db, "walletfee.com")!.id);
  assert.deepEqual(debit.map((x: any) => x.amount_micros), [-2805 * 10_000]);
});

await test("renewal-prices: imported domains' stored renewal price against the domain's own at Cloudflare now (differ, unknown, same) and auto-renew here against Cloudflare's; a report only: nothing charged, stored or changed at Cloudflare", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const d of ["a-same.com", "b-differ.com", "c-unknown.com"]) {
    movedIn(d, 200);
    await admin(env, "POST", "/admin/api/domains/import", { domain: d, company: "c1", autoRenew: true });
  }
  // Imported with the ending's $10.44; Cloudflare's own fees now
  cf.domains.set("a-same.com", { fees: { renewal_fee: 10.44 } });
  cf.domains.set("b-differ.com", { fees: { renewal_fee: 31 } });
  // Turned off at Cloudflare since: reported, not changed
  cf.registrations.get("c-unknown.com")!.auto_renew = false;
  const before = JSON.stringify(q(db, `SELECT * FROM domain_registration ORDER BY domain`));
  const callsBefore = cf.calls.length;
  const rep = await admin(env, "GET", "/admin/api/domains/renewal-prices");
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal(rep.body.reportOnly, true);
  assert.equal(rep.body.checked, 3);
  assert.equal(rep.body.same, 1);
  assert.deepEqual(
    rep.body.differ.map((x: any) => [x.domain, x.storedUsd, x.chargedUsd, x.cloudflareUsd, x.wouldChargeUsd, x.from]),
    [["b-differ.com", 10.44, 11.49, 31, 34.1, "the domain's fees.renewal_fee"]]
  );
  assert.deepEqual(rep.body.unknown.map((x: any) => x.domain), ["c-unknown.com"], "no price of its own: never the ending's in the report");
  assert.deepEqual(rep.body.autoRenewDiffers.map((x: any) => [x.domain, x.autoRenew]), [["c-unknown.com", { here: true, cloudflare: false }]]);
  assert.equal(JSON.stringify(q(db, `SELECT * FROM domain_registration ORDER BY domain`)), before, "nothing stored");
  const made = cf.calls.slice(callsBefore);
  assert.ok(made.every((c) => c.method === "GET" || (c.method === "POST" && c.path.endsWith("/domain-check"))), "reads only: " + made.map((c) => c.method + " " + c.path).join(", "));
  assert.ok(!stripeCalls.length, "nothing charged");
  // Paging
  const p1 = await admin(env, "GET", "/admin/api/domains/renewal-prices?limit=2");
  assert.equal(p1.body.checked, 2);
  assert.equal(p1.body.nextOffset, 2);
  const p2 = await admin(env, "GET", "/admin/api/domains/renewal-prices?limit=2&offset=2");
  assert.equal(p2.body.checked, 1);
  assert.equal(p2.body.nextOffset, undefined);
});

await test("domainRenewalFee: fees.renewal_fee, then the other names; numbers or strings in dollars; another currency, zero or nothing: null", () => {
  assert.deepEqual(domainRenewalFee({ fees: { renewal_fee: 12.29 } }), { cents: 1229, field: "fees.renewal_fee" });
  assert.deepEqual(domainRenewalFee({ fees: { renewal_fee: "88.00" }, renewal_price: 1 }), { cents: 8800, field: "fees.renewal_fee" });
  assert.deepEqual(domainRenewalFee({ pricing: { currency: "USD", renewal_cost: "9.95" } }), { cents: 995, field: "pricing.renewal_cost" });
  assert.equal(domainRenewalFee({ fees: { renewal_fee: 9, currency: "EUR" } }), null);
  assert.equal(domainRenewalFee({ fees: { renewal_fee: 0 } }), null);
  assert.equal(domainRenewalFee({ auto_renew: true }), null);
  assert.equal(domainRenewalFee(null), null);
});

await test("domainRenewalFee never throws on an unexpected shape: arrays, strings, nested objects, negative, NaN, Infinity: null", () => {
  for (const o of [[], "fees", 42, true, { fees: "lots" }, { fees: [] }, { fees: { renewal_fee: { amount: 5 } } }, { fees: { renewal_fee: -3 } }, { fees: { renewal_fee: "NaN" } }, { fees: { renewal_fee: "Infinity" } }, { fees: { renewal_fee: "10.44 USD" } }, { fees: { renewal_fee: true } }, { fees: null }]) {
    assert.equal(domainRenewalFee(o), null, JSON.stringify(o));
  }
});

await test("import: an odd domain object (fees not an object, a fee that isn't a positive dollar amount) falls back to the ending's price, never throws; a price above US$100 a year (a premium's) isn't imported until renewalCostUsd confirms it", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const [d, shape] of [["odd1.com", { fees: "lots" }], ["odd2.com", { fees: { renewal_fee: { amount: 5 } } }], ["odd3.com", { fees: { renewal_fee: -3 } }], ["odd4.com", { fees: [] }]] as const) {
    movedIn(d, 200);
    cf.domains.set(d, shape as any);
    const r = await admin(env, "POST", "/admin/api/domains/import", { domain: d, company: "c1", autoRenew: true });
    assert.equal(r.status, 200, d + " " + JSON.stringify(r.body));
    assert.equal(reg(db, d)!.renewal_cost_cents, 1044, d);
  }
  // A premium's own price: not imported, nothing stored, nothing changed at Cloudflare
  for (const [d, fee] of [["premium.com", 2000], ["huge.com", "1e9"]] as const) {
    movedIn(d, 200);
    cf.domains.set(d, { fees: { renewal_fee: fee } });
    const r = await admin(env, "POST", "/admin/api/domains/import", { domain: d, company: "c1", autoRenew: true });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /above US\$100, so not imported.*renewalCostUsd/);
    assert.equal(reg(db, d), undefined);
  }
  assert.ok(!cf.calls.some((c) => c.method === "PATCH"));
  // The admin confirms it: imported at that price (+ 10% when charged)
  const ok = await admin(env, "POST", "/admin/api/domains/import", { domain: "premium.com", company: "c1", autoRenew: true, renewalCostUsd: 2000 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(reg(db, "premium.com")!.renewal_cost_cents, 200000);
  assert.equal(ok.body.renewalPrice.chargedUsd, 2200);
  // US$100 itself is still taken
  movedIn("hundred.com", 200);
  cf.domains.set("hundred.com", { fees: { renewal_fee: 100 } });
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "hundred.com", company: "c1", autoRenew: true })).status, 200);
  assert.ok(!stripeCalls.length, "the import charges nothing");
});

await test("renewal-prices: odd paging parameters never break it (Infinity, negative, text)", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  movedIn("p1.com", 200);
  await admin(env, "POST", "/admin/api/domains/import", { domain: "p1.com", company: "c1", autoRenew: true });
  for (const qs of ["limit=Infinity&offset=Infinity", "limit=-4&offset=-9", "limit=abc&offset=x", "offset=1e12"]) {
    const r = await admin(env, "GET", "/admin/api/domains/renewal-prices?" + qs);
    assert.equal(r.status, 200, qs + " " + JSON.stringify(r.body));
  }
});

await test("auto-renew off without the founder's choice (imported off, Cloudflare silent): the owner is emailed once, within 60 days of the end; not for an off the founder chose, a failed renewal, auto-renew on, or an end further out; nothing charged or changed", async () => {
  resetCf();
  stripeCalls.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("lapsing.com", 50, false);
  movedIn("late.com", 20, false);
  movedIn("far.com", 90, false);
  movedIn("renews.com", 50, true);
  movedIn("chosen.com", 50, false);
  movedIn("failedoff.com", 40, false);
  cf.registrations.set("silent.com", { status: "active", expires_at: new Date(Date.now() + 45 * DAY).toISOString(), created_at: "2019-05-01T00:00:00.000Z" });
  for (const d of ["lapsing.com", "late.com", "far.com", "renews.com", "chosen.com", "failedoff.com", "silent.com"]) {
    const r = await admin(env, "POST", "/admin/api/domains/import", { domain: d, company: "c1", ...(d === "renews.com" ? { autoRenew: true } : {}) });
    assert.equal(r.status, 200, d + " " + JSON.stringify(r.body));
  }
  // After the import, as a founder's choice always is: the same moment as imported_at means imported off
  db.prepare(`UPDATE domain_registration SET auto_renew_off_at = ? WHERE domain = 'chosen.com'`).run(new Date(Date.now() + 1000).toISOString());
  db.prepare(`UPDATE domain_registration SET renewal_failed_for = expires_at WHERE domain = 'failedoff.com'`).run();
  emails.length = 0;
  const before = JSON.stringify(q(db, `SELECT * FROM domain_registration ORDER BY domain`));
  const calls = cf.calls.length;
  assert.equal(await remindAutoRenewOff(env), 3);
  const told = emails.filter((m) => /auto-renew is off/.test(m.subject));
  assert.deepEqual(told.map((m) => m.subject.split(" ")[0]).sort(), ["lapsing.com", "late.com", "silent.com"]);
  assert.ok(told.every((m) => m.to === "ada@acme.example"), told.map((m) => m.to).join(","));
  const lapsing = told.find((m) => m.subject.startsWith("lapsing.com"))!;
  assert.match(lapsing.text, /turn auto-renew on on the domains page by \d{4}-\d{2}-\d{2}/);
  assert.match(lapsing.text, /renews for \$11\.49 a year/);
  // Past the day auto-renew can still be turned on: pay on the page
  assert.match(told.find((m) => m.subject.startsWith("late.com"))!.text, /renew it on the domains page \(\$11\.49 for a year\): .*\?renew=late\.com/);
  // Once per end date
  assert.equal(await remindAutoRenewOff(env), 0);
  assert.equal(emails.filter((m) => /auto-renew is off/.test(m.subject)).length, 3);
  assert.equal(JSON.stringify(q(db, `SELECT * FROM domain_registration ORDER BY domain`)), before, "nothing changed");
  assert.equal(cf.calls.length, calls, "no Cloudflare call");
  assert.ok(!stripeCalls.length, "nothing charged");
  // A new end date (renewed elsewhere, then refreshed): told again for that one
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = 'lapsing.com'`).run(new Date(Date.now() + 55 * DAY).toISOString());
  assert.equal(await remindAutoRenewOff(env), 1);
});

await test("copy-dns: a dry run lists the source zone's records against the registrar account's (nothing made); apply makes the zone and adds them (MX, SPF, DKIM kept for the mail); the source token is only read, never answered or logged", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  cf.source = {
    zone: "family.com",
    records: [
      { id: "s1", type: "NS", name: "family.com", content: "ns1.cloudflare.com" },
      { id: "s2", type: "MX", name: "family.com", content: "in1-smtp.messagingengine.com", priority: 10, ttl: 3600 },
      { id: "s3", type: "MX", name: "family.com", content: "in2-smtp.messagingengine.com", priority: 20, ttl: 3600 },
      { id: "s4", type: "TXT", name: "family.com", content: '"v=spf1 include:spf.messagingengine.com ?all"', ttl: 1 },
      { id: "s5", type: "CNAME", name: "fm1._domainkey.family.com", content: "fm1.family.com.dkim.fmhosted.com", proxied: false, ttl: 1 },
      { id: "s6", type: "A", name: "family.com", content: "192.0.2.10", proxied: true, ttl: 1, comment: "blog" },
      { id: "s7", type: "MX", name: "family.com", content: "route1.mx.cloudflare.net", priority: 5, meta: { email_routing: true, read_only: true } }
    ]
  };
  const logs: string[] = [];
  const [log, err] = [console.log, console.error];
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  console.error = console.log;
  try {
    const dry = await admin(env, "POST", "/admin/api/domains/copy-dns", { domain: "family.com", sourceToken: SRC_TOKEN });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.toAdd.length, 5);
    assert.ok(dry.body.toAdd.includes("MX family.com in1-smtp.messagingengine.com (10)"));
    assert.ok(dry.body.notCopied.some((x: string) => /^NS family\.com/.test(x)));
    assert.ok(dry.body.notCopied.some((x: string) => /Email Routing/.test(x)));
    assert.equal(dry.body.targetZone, "none yet: made on apply");
    assert.ok(!cf.calls.some((c) => c.method !== "GET" && c.token === "cf_test_token"), "a dry run writes nothing");
    const done = await admin(env, "POST", "/admin/api/domains/copy-dns", { domain: "family.com", sourceToken: SRC_TOKEN, apply: true });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.added.length, 5);
    const zone = cf.zones.get("family.com")!;
    const made = cf.dns.get(zone)!;
    assert.ok(made.some((x: any) => x.type === "MX" && x.priority === 20 && x.content === "in2-smtp.messagingengine.com"));
    assert.ok(made.some((x: any) => x.type === "A" && x.proxied === true && x.comment === "blog"));
    assert.ok(cf.calls.filter((c) => c.token === SRC_TOKEN).every((c) => c.method === "GET"));
    // Again: everything there already
    const again = await admin(env, "POST", "/admin/api/domains/copy-dns", { domain: "family.com", sourceToken: SRC_TOKEN });
    assert.deepEqual(again.body.toAdd, []);
    assert.equal(again.body.alreadyThere.length, 5);
    // A token the source refuses, a missing token, the registrar's own: refused
    const bad = await admin(env, "POST", "/admin/api/domains/copy-dns", { domain: "family.com", sourceToken: BAD_SRC_TOKEN });
    assert.equal(bad.status, 400);
    assert.equal((await admin(env, "POST", "/admin/api/domains/copy-dns", { domain: "family.com" })).status, 400);
    for (const t of [SRC_TOKEN, BAD_SRC_TOKEN]) {
      assert.ok(![dry, done, again, bad].some((x) => JSON.stringify(x.body).includes(t)), "never in an answer");
      assert.ok(!logs.some((l) => l.includes(t)), "never logged");
    }
  } finally {
    console.log = log;
    console.error = err;
  }
});

await test("domains tool: list across the founder's own companies (expiry, auto-renew, renewal price, apps); dns marks what the platform needs (app CNAMEs, the email's records) and never changes it; add, update and delete the rest", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  await registered(db, env, "mybakery.com", 200);
  movedIn("parked.com", 300);
  await admin(env, "POST", "/admin/api/domains/import", { domain: "parked.com", company: "side", autoRenew: true });
  const list = await tool({ action: "list" }, "u1", env);
  assert.deepEqual(list.body.domains.map((d: any) => [d.domain, d.company]), [["mybakery.com", "acme"], ["parked.com", "side"]]);
  const bakery = list.body.domains[0];
  assert.equal(bakery.renewalPerYearUsd, 12.1);
  assert.equal(bakery.autoRenew, true);
  assert.ok(bakery.apps.includes("mybakery.com -> site"));
  assert.equal(list.body.domains[1].needsCard, undefined, "imported, auto-renew on, no card: the owner's wallet renews it");
  assert.equal(list.body.domains[1].imported?.length, 10);
  // Bob sees none of them
  assert.deepEqual((await tool({ action: "list" }, "u2", env)).body.domains, []);
  assert.ok((await tool({ action: "dns", domain: "mybakery.com" }, "u2", env)).error);
  // Email on it: Resend's records, in the zone
  const row = reg(db, "mybakery.com")!;
  const mailRecs = [
    { purpose: "DKIM", type: "TXT", fqdn: "resend._domainkey.mybakery.com", value: "p=MIGfMA0GCSq", status: "verified" },
    { purpose: "SPF", type: "TXT", fqdn: "send.mybakery.com", value: "v=spf1 include:amazonses.com ~all", status: "verified" },
    { purpose: "Receiving", type: "MX", fqdn: "mybakery.com", value: "inbound-smtp.eu-west-1.amazonaws.com", priority: 10, status: "verified" }
  ];
  db.prepare(`INSERT INTO mail_domain (domain, company_id, resend_domain_id, status, records, created_at) VALUES ('mybakery.com', 'c1', 'rd_1', 'verified', ?, '2026-01-01')`).run(JSON.stringify(mailRecs));
  const zone = cf.dns.get(row.zone_id!)!;
  zone.push({ id: "m1", type: "TXT", name: "resend._domainkey.mybakery.com", content: '"p=MIGfMA0GCSq"' } as any);
  zone.push({ id: "m2", type: "MX", name: "mybakery.com", content: "inbound-smtp.eu-west-1.amazonaws.com", priority: 10 } as any);
  const dns = await tool({ action: "dns", domain: "mybakery.com" }, "u1", env);
  assert.equal(dns.error, false);
  const text = dns.body.records as string;
  assert.match(text, /CNAME www\.mybakery\.com fallback\.openpolsia\.com \[needed: keeps www\.mybakery\.com on its app\]/);
  assert.match(text, /m1 TXT resend\._domainkey\.mybakery\.com .*\[needed: the company's email \(DKIM\)\]/);
  assert.match(text, /m2 MX mybakery\.com .*\[needed: the company's email \(Receiving\)\]/);
  // Needed: never deleted or changed
  const www = zone.find((x: any) => x.name === "www.mybakery.com")!;
  for (const a of [{ action: "deleteRecord", id: www.id }, { action: "updateRecord", id: www.id, content: "evil.example.com" }, { action: "deleteRecord", id: "m1" }, { action: "updateRecord", id: "m2", content: "mx.evil.example" }]) {
    const r = await tool({ domain: "mybakery.com", ...a }, "u1", env);
    assert.ok(r.error, JSON.stringify(a));
    assert.match(r.body.error, /needed/);
  }
  assert.ok(zone.some((x: any) => x.id === www.id) && zone.some((x: any) => x.id === "m1"));
  // The rest: add, change, delete (a TXT for a site verification)
  const add = await tool({ action: "addRecord", domain: "mybakery.com", type: "TXT", name: "@", content: "google-site-verification=abc" }, "u1", env);
  assert.equal(add.error, false, JSON.stringify(add.body));
  const id = add.body.id;
  assert.ok(zone.some((x: any) => x.id === id && x.content === "google-site-verification=abc" && x.name === "mybakery.com"));
  const up = await tool({ action: "updateRecord", domain: "mybakery.com", id, content: "google-site-verification=xyz" }, "u1", env);
  assert.equal(up.error, false, JSON.stringify(up.body));
  assert.equal(zone.find((x: any) => x.id === id).content, "google-site-verification=xyz");
  assert.equal(zone.find((x: any) => x.id === id).type, "TXT", "the rest as it was");
  assert.equal((await tool({ action: "deleteRecord", domain: "mybakery.com", id }, "u1", env)).error, false);
  assert.ok(!cf.dns.get(row.zone_id!)!.some((x: any) => x.id === id));
  // A bad record: refused before Cloudflare
  assert.match((await tool({ action: "addRecord", domain: "mybakery.com", type: "A", name: "shop", content: "not-an-ip" }, "u1", env)).body.error, /IPv4/);
  // The parked one's DNS (imported): its zone
  assert.equal((await tool({ action: "addRecord", domain: "parked.com", type: "CNAME", name: "www", content: "parking.example.net" }, "u1", env)).error, false);
});

await test("domains tool: auto-renew off is the cancel (any time, not when this year's renewal is paid); on needs time before the charge (no card per domain); the page has the switch", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 200);
  const off = await tool({ action: "autoRenew", domain: "mybakery.com", on: false }, "u1", env);
  assert.equal(off.error, false, JSON.stringify(off.body));
  assert.match(off.body.note, /ends on \d{4}-\d{2}-\d{2} and isn't renewed/);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false);
  // On again: the purchase's card renews it
  const on = await tool({ action: "autoRenew", domain: "mybakery.com", on: true }, "u1", env);
  assert.equal(on.error, false, JSON.stringify(on.body));
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, true);
  // Imported, no card: on works (the owner's wallet renews it)
  movedIn("parked.com", 300, false);
  await admin(env, "POST", "/admin/api/domains/import", { domain: "parked.com", company: "c1" });
  const noCard = await tool({ action: "autoRenew", domain: "parked.com", on: true }, "u1", env);
  assert.equal(noCard.error, false, JSON.stringify(noCard.body));
  assert.equal(cf.registrations.get("parked.com")!.auto_renew, true);
  await tool({ action: "autoRenew", domain: "parked.com", on: false }, "u1", env);
  // Too close to the end for the automatic charge: pay by hand
  db.prepare(`UPDATE domain_registration SET payment_method_id = 'pm_x', stripe_customer_id = 'cus_ada', expires_at = ? WHERE domain = 'parked.com'`).run(new Date(Date.now() + 20 * DAY).toISOString());
  const late = await tool({ action: "autoRenew", domain: "parked.com", on: true }, "u1", env);
  assert.ok(late.error);
  assert.match(late.body.payUrl, /\?renew=parked\.com$/);
  // This year's renewal paid: off is refused (it renews at Cloudflare)
  const r = reg(db, "mybakery.com")!;
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = expires_at WHERE id = ?`).run(r.id);
  assert.match((await tool({ action: "autoRenew", domain: "mybakery.com", on: false }, "u1", env)).body.error, /paid already/);
  db.prepare(`UPDATE domain_registration SET renewal_paid_for = NULL WHERE id = ?`).run(r.id);
  // The page: the switch, and the needed records marked
  const page = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.match(page, /action="\/api\/company\/c1\/registrations\/mybakery\.com\/auto-renew"/);
  assert.match(page, /Turn auto-renew off \(it ends \d{4}-\d{2}-\d{2}\)/);
  assert.match(page, /<span class="muted" title="keeps www\.mybakery\.com on its app">needed<\/span>/);
  const res = (await route(env, "POST", "/api/company/c1/registrations/mybakery.com/auto-renew", { on: "0" }))!;
  // The session isn't enough (an AI can drive the founder's browser): their passkey, as over MCP
  assert.equal(res.status, 303);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1, "nothing changed yet");
  assert.match((await confirmOff(env, res, false)).location!, /^\/approvals\/verify\?next=/);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1);
  assert.equal((await confirmOff(env, res)).ok, true);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0);
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false);
  // Off already: nothing to confirm; on again: the session is enough
  assert.match((await route(env, "POST", "/api/company/c1/registrations/mybakery.com/auto-renew", { on: "0" }))!.headers.get("location")!, /done=renew_off/);
  assert.match((await route(env, "POST", "/api/company/c1/registrations/mybakery.com/auto-renew", { on: "1" }))!.headers.get("location")!, /done=renew_on/);
  // Not the owner: nothing
  assert.equal((await route(env, "POST", "/api/company/c1/registrations/mybakery.com/auto-renew", { on: "1" }, "u2"))!.status, 404);
});

/** Each company's own database in the fakes (the DO's sql.exec) */
const companySql = new Map<string, any>();
function sqlOf(id: string) {
  if (!companySql.has(id)) {
    const own = new DatabaseSync(":memory:");
    companySql.set(id, { exec: (sql: string, ...b: any[]) => (/^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(sql) ? (own.prepare(sql).all(...b) as any[]) : (own.exec(sql), [])) });
  }
  return companySql.get(id);
}

/** The company DOs a move asks (mcp-move.ts): which apps serve in each
 *  company (appsState), the reply copies of a domain's email (the real
 *  step on each company's own database), and the notes in their chats. */
function moveDOs(apps: Record<string, Record<string, { preview: boolean; production: boolean; off: boolean }>>, notes: string[] = []) {
  return {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      moveStep: async (companyId: string, step: string, a: any) => {
        assert.equal(companyId, id, "each step to its own company");
        if (step === "mailReplyCopy") return mailReplyCopyStep(sqlOf(id), a);
        assert.equal(step, "appsState", "a domain's move asks only which apps serve (and its email's reply copies)");
        return Object.fromEntries((a.names as string[]).map((n) => [n, apps[id]?.[n] ?? null]));
      },
      mcpAccountNote: async (what: string) => void notes.push(`${id}: ${what}`)
    })
  };
}
const LIVE = { preview: true, production: true, off: false };

/** The rows of a domain bought before the bare domain was the address: www
 *  is the address, the bare domain is sent on to it */
function boughtBefore(db: DatabaseSync, domain: string) {
  db.prepare(`UPDATE custom_domain SET hostname = 'www.' || ?1 WHERE hostname = ?1`).run(domain);
  db.prepare(`UPDATE domain_alias SET hostname = ?1, primary_hostname = 'www.' || ?1 WHERE hostname = 'www.' || ?1`).run(domain);
}

for (const [address, other] of [["mybakery.com", "www.mybakery.com"], ["www.mybakery.com", "mybakery.com"]])
await test(`move kind domain (${address}, with ${other} sent on to it): every address on a bought domain points at the other company's app at once (same Cloudflare hostname: no downtime), with its redirect, history and registration; the app there must serve; its email only to a company that may have it, "*" on it goes along as proven as it was (refused while both companies have one); dryRun; owner only; recorded in both`, async () => {
  resetCf();
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  const notes: string[] = [];
  const apps: Record<string, any> = { c1: { site: LIVE }, c3: {} };
  const env = envOf(d1, { COMPANY_DO: moveDOs(apps, notes) });
  await registered(db, env, "mybakery.com", 200);
  if (address.startsWith("www.")) boughtBefore(db, "mybakery.com");
  const main = () => db.prepare(`SELECT company_id, app_name, cf_id FROM custom_domain WHERE hostname = ?`).get(address) as any;
  const before = main();
  assert.equal(before.company_id, "c1");
  db.prepare(`UPDATE custom_domain SET status = 'active' WHERE hostname = ?`).run(address);
  const cfBefore = cf.calls.length;
  const move = (a: Record<string, unknown>, user = "u1") => runMoveTool(env, founder(user), { kind: "domain", name: "mybakery.com", from: "acme", to: "side", ...a }).then((r) => ({ error: !!r.isError, body: JSON.parse((r as any).content[0].text) }));
  // No site in Side: refused, nothing changed
  const none = await move({});
  assert.ok(none.error);
  assert.ok(none.body.error.includes(`side has no app "site" for ${address}`), none.body.error);
  // Side's site only on preview: not live yet
  apps.c3.site = { preview: true, production: false, off: false };
  assert.match((await move({})).body.error, /site in side isn't live yet: promoteApp/);
  apps.c3.site = LIVE;
  // Someone else's company, and not the owner of it
  assert.ok((await move({ to: "free" })).error);
  assert.ok((await move({}, "u2")).error);
  // Email on it goes along, but Side's owner doesn't pass the gate (no
  // card with a top-up): refused, with what to do, nothing changed
  db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', 'mybakery.com', 'verified', '2026-01-01')`).run();
  const mail = await move({});
  assert.ok(mail.error);
  assert.match(mail.body.error, /The email on mybakery\.com moves with the domain, but side can't have email on its own domain yet/);
  assert.match(mail.body.error, /setupEmail removeDomain/);
  assert.equal(main().company_id, "c1");
  assert.equal((db.prepare(`SELECT company_id FROM mail_domain`).get() as any).company_id, "c1");
  db.exec(`DELETE FROM mail_domain`);
  // "*" in both companies: refused, nothing changed
  const star = db.prepare(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, dns_ok_at, seen_at, created_at, updated_at) VALUES ('mybakery.com', ?, ?, '2026-01-02', 'txt', '2026-01-03', '2026-01-03', '2026-01-01', '2026-01-01')`);
  star.run("c1", "t1");
  star.run("c3", "t3");
  assert.match((await move({})).body.error, /acme and side both have "\*\.mybakery\.com": remove it in one of them first/);
  db.exec(`DELETE FROM domain_wildcard WHERE company_id = 'c3'; INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('*.mybakery.com', 'c1', '2026-01-01')`);
  assert.equal(main().company_id, "c1");
  // dryRun: what moves, nothing changed, nothing recorded
  const dry = await move({ dryRun: true });
  assert.equal(dry.error, false, JSON.stringify(dry.body));
  assert.equal(dry.body.dryRun, true);
  assert.ok(dry.body.moves.some((m: string) => /^the registration of mybakery\.com/.test(m)));
  assert.ok(dry.body.moves.some((m: string) => m === `${address}: site in acme -> site in side`), JSON.stringify(dry.body.moves));
  assert.ok(dry.body.moves.some((m: string) => /^"\*\.mybakery\.com": apps in side get names under it/.test(m)));
  assert.equal(q(db, `SELECT company_id FROM domain_wildcard`)[0].company_id, "c1");
  assert.equal(main().company_id, "c1");
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE ok = 1`).get() as any).n, 0, "a dry run is not recorded");
  assert.ok(q(db, `SELECT detail FROM company_audit WHERE ok = 0`).every((r) => /\(failed\)$/.test(r.detail)), "refusals are, as failed");
  // The move
  const moved = await move({});
  assert.equal(moved.error, false, JSON.stringify(moved.body));
  const after = main();
  assert.equal(after.company_id, "c3");
  assert.equal(after.app_name, "site");
  assert.equal(after.cf_id, before.cf_id, "the same Cloudflare hostname and certificate");
  assert.ok(!cf.calls.slice(cfBefore).some((c) => c.path.includes("custom_hostnames") && c.method !== "GET"), "nothing made or deleted at Cloudflare");
  assert.deepEqual(q(db, `SELECT hostname, primary_hostname, company_id FROM domain_alias`), [{ hostname: other, primary_hostname: address, company_id: "c3" }], "the redirect too");
  assert.deepEqual(
    q(db, `SELECT company_id, token, verified_at, proof, dns_ok_at, seen_at FROM domain_wildcard`),
    [{ company_id: "c3", token: "t1", verified_at: "2026-01-02", proof: "txt", dns_ok_at: "2026-01-03", seen_at: "2026-01-03" }],
    'its "*" as proven as it was'
  );
  assert.equal(q(db, `SELECT last_company_id FROM domain_history WHERE hostname = '*.mybakery.com'`)[0].last_company_id, "c3");
  const row = reg(db, "mybakery.com")!;
  assert.equal(row.company_id, "c3");
  assert.equal(row.user_id, "u1");
  assert.equal(row.stripe_customer_id, null, "it renews nothing by itself for the new company");
  assert.notEqual((await savedCard(env, "u1", "c3"))?.paymentMethod, "pm_card", "the card given for the old company doesn't come along");
  assert.ok(row.connected_at, "still connected (its address moved with it)");
  assert.ok(q(db, `SELECT last_company_id FROM domain_history WHERE hostname = ?`, address).every((r) => r.last_company_id === "c3"));
  const audit = q(db, `SELECT company_id, action, ok, detail FROM company_audit WHERE ok = 1 ORDER BY company_id`);
  assert.deepEqual(
    audit.map((a) => [a.company_id, a.action, a.ok]),
    [
      ["c1", "move", 1],
      ["c3", "move", 1]
    ]
  );
  assert.match(audit[0].detail, /domain mybakery\.com: acme -> side/);
  assert.equal(notes.length, 2);
  // The same company, and gone from acme now: refused
  assert.ok((await move({ from: "side" })).error);
  assert.match((await move({})).body.error, /isn't a domain or an app address of acme|is in side already/);
  // One address back, to another app: only that address moves; the registration stays in Side
  // (example.com is the whole domain: its address alone moves by the www that redirects to it)
  apps.c1.shop = LIVE;
  const back = await runMoveTool(env, founder(), { kind: "domain", name: "www.mybakery.com", from: "side", to: "acme", app: "shop" });
  assert.equal(back.isError, false, (back as any).content[0].text);
  assert.deepEqual({ ...main(), cf_id: undefined }, { company_id: "c1", app_name: "shop", cf_id: undefined });
  assert.equal(reg(db, "mybakery.com")!.company_id, "c3");
  // acme's shop has an address already: the moved one joins it (an app
  // has several addresses), its main address stays main
  apps.c3.blog = LIVE;
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, created_at, updated_at, is_primary) VALUES ('blog.example.org', 'c3', 'blog', 'production', 'active', 't', '2026-01-01', '2026-01-01', 1)`).run();
  const joined = await runMoveTool(env, founder(), { kind: "domain", name: "blog.example.org", from: "side", to: "acme", app: "shop" });
  assert.equal(joined.isError, false, (joined as any).content[0].text);
  assert.deepEqual(
    q(db, `SELECT hostname, is_primary FROM custom_domain WHERE company_id = 'c1' AND app_name = 'shop' ORDER BY hostname`),
    [
      { hostname: "blog.example.org", is_primary: null },
      { hostname: address, is_primary: 1 }
    ]
  );
});

await test("move kind domain with email: the mail domain and its rules go to the other company in the same switch (the same Resend domain and records: nothing verified again); forward addresses confirm again for the new company (consent is per company: one it has waiting stays waiting); emails the old one handled aren't handled again on a retry; mail to an app needs that app live there; the mail history stays; dryRun shows it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  setPaid(db, "u1");
  const apps: Record<string, any> = { c1: { site: LIVE, bot: LIVE }, c3: { site: LIVE } };
  const env = envOf(d1, { COMPANY_DO: moveDOs(apps) });
  await registered(db, env, "mybakery.com", 200);
  db.prepare(`UPDATE custom_domain SET status = 'active' WHERE hostname = 'mybakery.com'`).run();
  const records = JSON.stringify([{ purpose: "DKIM", type: "TXT", fqdn: "resend._domainkey.mybakery.com", value: "p=abc", status: "verified" }]);
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at, catch_all, catch_all_app, dmarc_set_at)
      VALUES ('c1', 'mybakery.com', 're_bakery', 'hello', 1, 'verified', 1, '${records}', '2026-01-01', '2026-01-02', 'app', 'site', '2026-01-03');
    INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('c1', 'acme.example', 're_acme', 'hi', 0, 'verified', 1, '2026-01-01', '2026-01-02');
    INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('c3', 'side.example', 're_side', 'hello', 1, 'verified', 1, '2026-01-01', '2026-01-02');
    INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, app, created_at) VALUES
      ('mybakery.com', 'sales', 'c1', 'forward', 'keep@out.example', NULL, '2026-01-01'),
      ('mybakery.com', 'info', 'c1', 'forward', 'wait@out.example', NULL, '2026-01-01'),
      ('mybakery.com', 'bot', 'c1', 'app', NULL, 'bot', '2026-01-01'),
      ('mybakery.com', 'spam', 'c1', 'drop', NULL, NULL, '2026-01-01'),
      ('acme.example', 'sales', 'c1', 'forward', 'keep@out.example', NULL, '2026-01-01');
    INSERT INTO mail_forward_dest (company_id, address, status, token_hash, created_at, sent_at, verified_at, domain) VALUES
      ('c1', 'keep@out.example', 'verified', 'h_keep', '2026-01-01', '2026-01-01', '2026-01-02', 'mybakery.com');
    -- Side forwards info@side.example to the same address, not confirmed for Side
    INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, app, created_at) VALUES ('side.example', 'info', 'c3', 'forward', 'keep@out.example', NULL, '2026-01-01');
    INSERT INTO mail_forward_dest (company_id, address, status, created_at) VALUES ('c3', 'keep@out.example', 'pending', '2026-01-01');
    INSERT INTO mail_sent_from (company_id, address, last_at) VALUES ('c1', 'orders@mybakery.com', '2026-01-05'), ('c1', 'hi@acme.example', '2026-01-05');
  `);
  // A destination waiting for its click, with a real link
  const token = "tok_" + "x".repeat(40);
  const { sha256Hex } = await import("../src/platform/encode");
  db.prepare(`INSERT INTO mail_forward_dest (company_id, address, status, token_hash, created_at, sent_at, domain) VALUES ('c1', 'wait@out.example', 'pending', ?, ?, ?, 'mybakery.com')`).run(await sha256Hex(token), now, now);
  const deletedBefore = cf.resendDeleted.length;
  // Inbound webhooks seen (inbound-mail.ts): e1 Acme handled on the domain;
  // e2 Acme's try failed (Resend tries again); e3 came to Side's own domain
  // too and Side's try failed; e4 is older than Resend's retries
  const old = new Date(Date.now() - 3 * DAY).toISOString();
  db.exec(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES ('e1:c1', '${now}'), ('e1>mybakery.com', '${now}'), ('e2>mybakery.com', '${now}'),
    ('e3:c1', '${now}'), ('e3>mybakery.com', '${now}'), ('e3>side.example', '${now}'), ('e4:c1', '${old}'), ('e4>mybakery.com', '${old}')`);
  // A reply copy (setupEmail replyCopy) in Acme's own database, one of another domain
  companySql.clear();
  mailReplyCopyStep(sqlOf("c1"), { domain: "mybakery.com", op: "add", addresses: ["orders@mybakery.com"] });
  mailReplyCopyStep(sqlOf("c1"), { domain: "acme.example", op: "add", addresses: ["hi@acme.example"] });
  const move = (a: Record<string, unknown> = {}) => runMoveTool(env, founder(), { kind: "domain", name: "mybakery.com", from: "acme", to: "side", ...a }).then((r) => ({ error: !!r.isError, body: JSON.parse((r as any).content[0].text) }));

  // Mail to the app bot: Side has no bot, refused with what to do
  const noBot = await move({ dryRun: true });
  assert.ok(noBot.error);
  assert.match(noBot.body.error, /Mail to bot@mybakery\.com goes to the app bot in acme/);
  assert.match(noBot.body.error, /setupEmail address \{domain: "mybakery\.com", address: "bot@mybakery\.com", goesTo: "inbox"\}/);
  apps.c3.bot = { preview: true, production: false, off: false };
  assert.match((await move({ dryRun: true })).body.error, /isn't live yet/);
  apps.c3.bot = LIVE;

  // dryRun: the email parts that move, what stays; nothing changed
  const dry = await move({ dryRun: true });
  assert.equal(dry.error, false, JSON.stringify(dry.body));
  const moves = dry.body.moves.join("\n");
  assert.match(moves, /email on mybakery\.com \(verified, receiving here\): the same sending setup at Resend and the same DKIM, SPF and MX records, so nothing is verified again/);
  assert.match(moves, /it was acme's default address, in side the default stays as it is/);
  assert.match(moves, /sales@mybakery\.com -> forward to keep@out\.example/);
  assert.match(moves, /bot@mybakery\.com -> the app bot in side/);
  assert.match(moves, /\*@mybakery\.com \(every other address\) -> the app site in side/);
  assert.match(moves, /forward address wait@out\.example: side asks it to confirm for itself \(a confirmation in acme counts only there\)/);
  assert.match(moves, /forward address keep@out\.example: side asks it to confirm for itself/);
  assert.match(dry.body.stays.join("\n"), /The mail history of mybakery\.com \(inbox, sent, threads\) stays in acme/);
  assert.match(dry.body.stays.join("\n"), /none is lost/);
  assert.equal((db.prepare(`SELECT company_id FROM mail_domain WHERE domain = 'mybakery.com'`).get() as any).company_id, "c1");

  // The move
  const emailsBefore = emails.length;
  const moved = await move();
  assert.equal(moved.error, false, JSON.stringify(moved.body));
  assert.match(moved.body.note, /Its email is side's now/);
  assert.deepEqual(moved.body.replyCopy, ["Replies to mail from orders@mybakery.com still also go to that address itself (reply copy, moved)."]);
  assert.deepEqual(replyCopyList(sqlOf("c3")), ["orders@mybakery.com"]);
  assert.deepEqual(replyCopyList(sqlOf("c1")), ["hi@acme.example"], "the other domain's stays");
  const m = db.prepare(`SELECT * FROM mail_domain WHERE domain = 'mybakery.com'`).get() as any;
  assert.deepEqual(
    { company: m.company_id, resend: m.resend_domain_id, status: m.status, receiving: m.receiving, records: m.records, verified: m.verified_at, dmarc: m.dmarc_set_at, def: m.is_default, catchAll: m.catch_all, app: m.catch_all_app },
    { company: "c3", resend: "re_bakery", status: "verified", receiving: 1, records, verified: "2026-01-02", dmarc: "2026-01-03", def: 0, catchAll: "app", app: "site" },
    "the same Resend domain, records and state; not the default where a default is"
  );
  assert.equal(cf.resendDeleted.length, deletedBefore, "nothing deleted at Resend");
  assert.equal((db.prepare(`SELECT is_default FROM mail_domain WHERE domain = 'acme.example'`).get() as any).is_default, 1, "acme's other domain is its default now");
  assert.equal((db.prepare(`SELECT is_default FROM mail_domain WHERE domain = 'side.example'`).get() as any).is_default, 1);
  assert.deepEqual(
    q(db, `SELECT domain, local_part, company_id, action, forward_to, app FROM mail_route ORDER BY domain, local_part`),
    [
      { domain: "acme.example", local_part: "sales", company_id: "c1", action: "forward", forward_to: "keep@out.example", app: null },
      { domain: "mybakery.com", local_part: "bot", company_id: "c3", action: "app", forward_to: null, app: "bot" },
      { domain: "mybakery.com", local_part: "info", company_id: "c3", action: "forward", forward_to: "wait@out.example", app: null },
      { domain: "mybakery.com", local_part: "sales", company_id: "c3", action: "forward", forward_to: "keep@out.example", app: null },
      { domain: "mybakery.com", local_part: "spam", company_id: "c3", action: "drop", forward_to: null, app: null },
      { domain: "side.example", local_part: "info", company_id: "c3", action: "forward", forward_to: "keep@out.example", app: null }
    ]
  );
  assert.deepEqual(
    q(db, `SELECT company_id, address, status, verified_at FROM mail_forward_dest ORDER BY company_id, address`),
    [
      { company_id: "c1", address: "keep@out.example", status: "verified", verified_at: "2026-01-02" },
      { company_id: "c3", address: "keep@out.example", status: "pending", verified_at: null },
      { company_id: "c3", address: "wait@out.example", status: "pending", verified_at: null }
    ],
    "never confirmed for Side by Acme's click; Acme keeps the one its other domain uses, forgets the other"
  );
  // Side's own confirmation links went out, one per address, naming the domain
  const asks = emails.slice(emailsBefore).filter((e) => /^Confirm forwarding of email for mybakery\.com$/.test(e.subject));
  assert.deepEqual(asks.map((e) => e.to).sort(), ["keep@out.example", "wait@out.example"]);
  assert.equal(moved.body.forwards.length, 2, JSON.stringify(moved.body.forwards));
  // Side's waiting forward (and the moved rules) don't start forwarding
  assert.equal((await routeFor(d1, "c3", "info@side.example"))?.confirmed, false);
  assert.equal((await routeFor(d1, "c3", "sales@mybakery.com"))?.confirmed, false);
  // Emails Acme handled on the domain: handled for Side too; not the others
  const seen = (k: string) => !!db.prepare(`SELECT 1 FROM mail_inbound_seen WHERE email_id = ?`).get(k);
  assert.deepEqual(["e1:c3", "e2:c3", "e3:c3", "e4:c3"].map(seen), [true, false, false, false]);
  assert.deepEqual(q(db, `SELECT company_id, address FROM mail_sent_from ORDER BY address`), [
    { company_id: "c1", address: "hi@acme.example" },
    { company_id: "c3", address: "orders@mybakery.com" }
  ]);
  // Mail now: Side's, by Side's rules
  assert.deepEqual((await companiesForRecipients(d1, ["x@mybakery.com"])).map((t) => t.company_id), ["c3"]);
  assert.equal((await routeFor(d1, "c3", "bot@mybakery.com"))?.app, "bot");
  assert.equal(await routeFor(d1, "c1", "bot@mybakery.com"), null);
  // Acme's old link confirms nothing for Side; Side's own link does
  const oldClick = await handleForwardConfirm(new Request(`https://openpolsia.com/mail-forward/confirm?t=${token}`, { method: "POST" }), env);
  assert.equal(oldClick.status, 400);
  assert.equal((await routeFor(d1, "c3", "info@mybakery.com"))?.confirmed, false);
  const fresh = /confirm\?t=([A-Za-z0-9_-]+)/.exec(asks.find((e) => e.to === "wait@out.example")!.text)![1];
  const click = await handleForwardConfirm(new Request(`https://openpolsia.com/mail-forward/confirm?t=${fresh}`, { method: "POST" }), env);
  assert.equal(click.status, 200);
  assert.match(await click.text(), /Confirmed/);
  assert.equal((await routeFor(d1, "c3", "info@mybakery.com"))?.confirmed, true);
  assert.equal((await routeFor(d1, "c3", "info@side.example"))?.confirmed, false, "another address's consent is its own");
});

// ---------- A domain registered elsewhere (domain-manage.ts outsideDomain) ----------

/** Acme's two domains registered elsewhere: letter.example with its DNS here
 *  (Use Firmkit DNS), post.example with only its email here; Side may have email */
async function outsideWorld() {
  resetCf();
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  setPaid(db, "u1");
  const apps: Record<string, any> = { c1: { site: LIVE }, c3: { site: LIVE } };
  const env = envOf(d1, { COMPANY_DO: moveDOs(apps) });
  companySql.clear();
  db.exec(`
    INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('letter.example', 'c1', 'registrar', 'z_letter', 'dns-move', '2026-01-01');
    INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, copied, created_at, activated_at) VALUES ('letter.example', 'c1', 'z_letter', '["a.ns","b.ns"]', 'active', '[]', '2026-01-01', '2026-01-01');
    INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at, dmarc_set_at)
      VALUES ('c1', 'letter.example', 're_letter', 'hello', 1, 'verified', 1, '[{"purpose":"DKIM"}]', '2026-01-01', '2026-01-02', '2026-01-03');
    INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at, verified_at)
      VALUES ('c1', 'post.example', 're_post', 'hi', 0, 'verified', 1, '2026-01-01', '2026-01-02');
    INSERT INTO mail_route (domain, local_part, company_id, action, app, created_at) VALUES ('letter.example', 'bot', 'c1', 'app', 'site', '2026-01-01'), ('post.example', 'bot', 'c1', 'app', 'site', '2026-01-01');
    INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('letter.example', 'c1', 't1', '2026-01-02', 'txt', '2026-01-01', '2026-01-01');
    INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('letter.example', 'c1', '2026-01-01'), ('*.letter.example', 'c1', '2026-01-01');
  `);
  const move = (name: string, a: Record<string, unknown> = {}, user = "u1") =>
    runMoveTool(env, founder(user), { kind: "domain", name, from: "acme", to: "side", ...a }).then((r) => ({ error: !!r.isError, body: JSON.parse((r as any).content[0].text) }));
  const holder = (table: string, col: string, v: string) => (db.prepare(`SELECT company_id FROM ${table} WHERE ${col} = ?`).get(v) as any)?.company_id;
  /** Everything of the domain, by company: never of two at once */
  const sides = (d: string) => [...new Set([holder("mail_domain", "domain", d), holder("mail_route", "domain", d), ...(d === "letter.example" ? [holder("owned_zone", "zone", d), holder("dns_move", "zone", d), holder("domain_wildcard", "zone", d)] : [])])];
  /** Mail to and from the domain now: who gets it, by which rule, who may send as it */
  const mail = async (d: string) => {
    const got = (await companiesForRecipients(d1, [`bot@${d}`])).map((t) => t.company_id);
    assert.equal(got.length, 1, "always one company gets it");
    assert.equal((await routeFor(d1, got[0], `bot@${d}`))?.app, "site", "by its rule");
    const row = db.prepare(`SELECT resend_domain_id, status, receiving FROM mail_domain WHERE domain = ?`).get(d) as any;
    assert.deepEqual({ ...row }, { resend_domain_id: d === "letter.example" ? "re_letter" : "re_post", status: "verified", receiving: 1 });
    return got[0];
  };
  return { db, d1, env, apps, move, sides, mail };
}

await test("move kind domain, registered elsewhere: its DNS zone here and its email go in one switch (same zone, same Resend domain, DKIM as it is; nothing asked of Cloudflare or Resend), its \"*\" too; the company's other domain stays until it moves itself; then its records are the new company's to change", async () => {
  const { db, d1, env, move, sides, mail } = await outsideWorld();
  const [cfBefore, deleted] = [cf.calls.length, cf.resendDeleted.length];
  const dry = await move("letter.example", { dryRun: true });
  assert.equal(dry.error, false, JSON.stringify(dry.body));
  assert.match(dry.body.moves.join("\n"), /the DNS of letter\.example \(the same zone, records and nameservers: nothing changes at the registrar\)/);
  assert.match(dry.body.moves.join("\n"), /email on letter\.example \(verified, receiving here\): the same sending setup at Resend and the same DKIM, SPF and MX records/);
  assert.deepEqual(sides("letter.example"), ["c1"]);
  const moved = await move("letter.example");
  assert.equal(moved.error, false, JSON.stringify(moved.body));
  assert.match(moved.body.note, /Its email is side's now/);
  assert.deepEqual(sides("letter.example"), ["c3"]);
  assert.equal(await mail("letter.example"), "c3");
  assert.equal(await mail("post.example"), "c1");
  assert.deepEqual({ ...(db.prepare(`SELECT records, dmarc_set_at, is_default FROM mail_domain WHERE domain = 'letter.example'`).get() as any) }, { records: '[{"purpose":"DKIM"}]', dmarc_set_at: "2026-01-03", is_default: 1 });
  assert.equal((db.prepare(`SELECT is_default FROM mail_domain WHERE domain = 'post.example'`).get() as any).is_default, 1, "acme's other one is its default now");
  assert.deepEqual(q(db, `SELECT DISTINCT last_company_id AS c FROM domain_history`), [{ c: "c3" }]);
  const { ownedDnsZone } = await import("../src/capabilities/domains/domain-manage");
  assert.equal((await ownedDnsZone(d1, "u1", "letter.example"))?.company.id, "c3");
  assert.equal(await ownedDnsZone(d1, "u2", "letter.example"), null);
  // The other one: only its email is here
  const post = await move("post.example");
  assert.equal(post.error, false, JSON.stringify(post.body));
  assert.ok(!post.body.moves.some((m: string) => /the DNS of/.test(m)), JSON.stringify(post.body.moves));
  assert.equal(await mail("post.example"), "c3");
  assert.equal((db.prepare(`SELECT is_default FROM mail_domain WHERE domain = 'letter.example'`).get() as any).is_default, 1, "side's default stays");
  assert.equal(cf.calls.slice(cfBefore).filter((c) => c.method !== "GET").length, 0, "no record changed");
  assert.equal(cf.resendDeleted.length, deleted, "nothing deleted at Resend");
  // And back
  assert.equal((await runMoveTool(env, founder(), { kind: "domain", name: "letter.example", from: "side", to: "acme" })).isError, false);
  assert.deepEqual(sides("letter.example"), ["c1"]);
  assert.match((await move("nothing.example")).body.error, /isn't a domain or an app address of acme/);
});

await test("move kind domain, registered elsewhere: refused with nothing changed while its DNS or its registration is on its way here, for someone else's company, when the target can't have email or lacks the app its mail goes to", async () => {
  const { db, move, sides, mail, apps } = await outsideWorld();
  const no = async (re: RegExp, a: Record<string, unknown> = {}, user = "u1") => {
    for (const dryRun of [true, false]) {
      const r = await move("letter.example", { ...a, dryRun }, user);
      assert.ok(r.error, JSON.stringify(r.body));
      assert.match(r.body.error, re);
      assert.deepEqual(sides("letter.example"), ["c1"]);
    }
  };
  db.exec(`UPDATE dns_move SET state = 'pending'`);
  await no(/DNS of letter\.example is still on its way here/);
  db.exec(`UPDATE dns_move SET state = 'active'`);
  db.exec(`INSERT INTO domain_transfer_in (id, domain, company_id, user_id, state, renewal_cents, cost_cents, agreed_at, agreed_version, created_at, updated_at) VALUES ('t1', 'letter.example', 'c1', 'u1', 'requested', 1000, 900, '2026-12-01', 'v', '2026-12-01', '2026-12-01')`);
  await no(/on its way here from its registrar/);
  // (one that got no answer may still arrive, for a week)
  db.exec(`UPDATE domain_transfer_in SET state = 'failed', no_answer = 1, created_at = '${new Date(Date.now() - 6 * DAY).toISOString()}'`);
  await no(/a week after a transfer that got no answer/);
  db.exec(`UPDATE domain_transfer_in SET created_at = '${new Date(Date.now() - 8 * DAY).toISOString()}'`);
  assert.equal((await move("letter.example", { dryRun: true })).error, false);
  db.exec(`DELETE FROM domain_transfer_in`);
  await no(/./, { to: "free" });
  await no(/./, {}, "u2");
  apps.c3 = {};
  await no(/Mail to bot@letter\.example goes to the app site in acme/);
  apps.c3 = { site: LIVE };
  db.exec(`DELETE FROM user_billing; DELETE FROM wallet`);
  await no(/can't have email on its own domain yet/);
  assert.equal(await mail("letter.example"), "c1");
});

await test("move kind domain, a refused switch that can't be put back: the answer says to look at both companies", async () => {
  const { db, env, move } = await outsideWorld();
  const batch = env.DB.batch;
  let cut = false;
  (env.DB as any).batch = async (list: any[]) => {
    // The zone is there, its DNS move is gone: what did move goes back
    if (q(db, `SELECT company_id FROM owned_zone`)[0].company_id === "c3") throw ((cut = true), new Error("D1_ERROR: Network connection lost."));
    // (the switch itself: the only batch this long)
    if (list.length > 4) db.exec(`DELETE FROM dns_move`);
    return batch.call(env.DB, list);
  };
  const r = await move("letter.example");
  assert.ok(cut);
  assert.match(r.body.error, /part of it may be in the new company now: look at both companies/);
});

await test("move kind domain, moved in from another registrar: its registration takes its DNS zone here along, and back", async () => {
  const { db, env, move, sides } = await outsideWorld();
  db.exec(`INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_in', 'letter.example', 'c1', 'u1', 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', '2026-01-01', '2026-01-01', '2026-01-01')`);
  // (it came by a second transfer in: the first got no answer)
  const at = new Date(Date.now() - DAY).toISOString();
  for (const [id, state, none] of [["t1", "failed", 1], ["t2", "done", 0]] as const)
    db.prepare(`INSERT INTO domain_transfer_in (id, domain, company_id, user_id, state, no_answer, renewal_cents, cost_cents, agreed_at, agreed_version, created_at, updated_at) VALUES (?, 'letter.example', 'c1', 'u1', ?, ?, 1000, 900, ?4, 'v', ?4, ?4)`.replaceAll("?4", `'${at}'`)).run(id, state, none);
  const { planDomainMove, applyDomainMove } = await import("../src/capabilities/domains/domain-manage");
  // As deleteCompany moves it: the registration, with its zone
  const [a, b] = [{ id: "c1", slug: "acme" }, { id: "c3", slug: "side" }];
  const only = (await planDomainMove(env.DB, { userId: "u1", from: a, to: b, name: "letter.example", targetApps: async () => ({}), onlyRegistration: true } as any)) as any;
  assert.deepEqual((await applyDomainMove(env, only, a, b)).ok, true);
  assert.deepEqual([reg(db, "letter.example")!.company_id, q(db, `SELECT company_id FROM owned_zone`)[0].company_id], ["c3", "c3"]);
  db.exec(`UPDATE domain_registration SET company_id = 'c1' WHERE id = 'dr_in'; UPDATE owned_zone SET company_id = 'c1'; UPDATE dns_move SET company_id = 'c1'; UPDATE domain_wildcard SET company_id = 'c1'`);
  const r = await move("letter.example");
  assert.equal(r.error, false, JSON.stringify(r.body));
  assert.equal(reg(db, "letter.example")!.company_id, "c3");
  assert.deepEqual(sides("letter.example"), ["c3"]);
  assert.equal((await runMoveTool(env, founder(), { kind: "domain", name: "letter.example", from: "side", to: "acme" })).isError, false);
  assert.deepEqual(sides("letter.example"), ["c1"]);
});

await test("move kind domain, registered elsewhere, its web address: www.x alone moves only the address; x moves all of it", async () => {
  const { db, move, sides } = await outsideWorld();
  const now = new Date().toISOString();
  const add = db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES (?, 'c1', 'site', 'production', 'active', 't', ?, ?, ?)`);
  add.run("letter.example", "cf_1", now, now);
  add.run("www.letter.example", "cf_2", now, now);
  add.run("app.letter.example", "cf_3", now, now);
  const at = () => Object.fromEntries(q(db, `SELECT hostname, company_id FROM custom_domain`).map((r) => [r.hostname, r.company_id]));
  assert.equal((await move("www.letter.example")).error, false);
  assert.deepEqual(at(), { "letter.example": "c1", "www.letter.example": "c3", "app.letter.example": "c1" });
  assert.deepEqual(sides("letter.example"), ["c1"]);
  assert.equal((await move("letter.example")).error, false);
  assert.deepEqual(new Set(Object.values(at())), new Set(["c3"]));
  assert.deepEqual(sides("letter.example"), ["c3"]);
});

for (const [what, change] of [
  ["its zone given away", `UPDATE owned_zone SET company_id = 'c2'`],
  ["its DNS move ended", `DELETE FROM dns_move`],
  ["a transfer in from its registrar begun", `INSERT INTO domain_transfer_in (id, domain, company_id, user_id, state, renewal_cents, cost_cents, agreed_at, agreed_version, created_at, updated_at) VALUES ('t1', 'letter.example', 'c1', 'u1', 'started', 1000, 900, '2026-12-01', 'v', '2026-12-01', '2026-12-01')`],
  ["its email removed", `DELETE FROM mail_domain WHERE domain = 'letter.example'`],
  ["the target handed over", `UPDATE company SET user_id = 'u2' WHERE id = 'c3'`],
  ["the target being deleted", `INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c3', 'delete x', 9e15)`]
] as const) {
  await test(`move kind domain, registered elsewhere, ${what} between the plan and the switch: nothing moves, what did is put back, mail keeps coming in`, async () => {
    const { db, env, sides, mail } = await outsideWorld();
    const { planDomainMove, applyDomainMove } = await import("../src/capabilities/domains/domain-manage");
    const [from, to] = [{ id: "c1", slug: "acme" }, { id: "c3", slug: "side" }];
    const plan = await planDomainMove(env.DB, { userId: "u1", from, to, name: "letter.example", targetApps: async () => ({ site: LIVE }), mail: (domains) => planMailMove(env, { from, to, domains }) });
    assert.ok(!("error" in plan), JSON.stringify(plan));
    assert.deepEqual(plan.zones, [{ zone: "letter.example", dnsMove: true }]);
    db.exec(change);
    const before = JSON.stringify([q(db, `SELECT * FROM owned_zone`), q(db, `SELECT * FROM dns_move`), q(db, `SELECT * FROM mail_domain ORDER BY domain`), q(db, `SELECT * FROM mail_route ORDER BY domain`), q(db, `SELECT zone, company_id FROM domain_wildcard`)]);
    const r = await applyDomainMove(env, plan as any, from, to);
    assert.equal(r.ok, false);
    assert.equal(JSON.stringify([q(db, `SELECT * FROM owned_zone`), q(db, `SELECT * FROM dns_move`), q(db, `SELECT * FROM mail_domain ORDER BY domain`), q(db, `SELECT * FROM mail_route ORDER BY domain`), q(db, `SELECT zone, company_id FROM domain_wildcard`)]), before);
    if (what !== "its email removed") assert.equal(await mail("letter.example"), "c1");
    assert.ok(!sides("letter.example").includes("c3"));
  });
}

await test("email in a domain's move: mail to an app follows the move's app, refusals for a full target and a forward into the target's own domain, and a forward the target has waiting stays waiting", async () => {
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  setPaid(db, "u1");
  const env = envOf(d1);
  const from = { id: "c1", slug: "acme" };
  const to = { id: "c3", slug: "side" };
  db.exec(`
    INSERT INTO mail_domain (company_id, domain, status, receiving, created_at, verified_at, catch_all, catch_all_app) VALUES ('c1', 'mybakery.com', 'verified', 1, '2026-01-01', '2026-01-02', 'app', 'site');
    INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, app, created_at) VALUES ('mybakery.com', 'bot', 'c1', 'app', NULL, 'bot', '2026-01-01'),
      ('mybakery.com', 'sales', 'c1', 'forward', 'me@out.example', NULL, '2026-01-01');
    INSERT INTO mail_forward_dest (company_id, address, status, created_at, verified_at) VALUES ('c1', 'me@out.example', 'verified', '2026-01-01', '2026-01-02'),
      ('c3', 'me@out.example', 'pending', '2026-01-01', NULL);
  `);
  const plan = await planMailMove(env, { from, to, domains: ["mybakery.com"] });
  assert.ok(!("error" in plan), JSON.stringify(plan));
  if ("error" in plan) return;
  assert.deepEqual(plan.dests.map((d) => [d.address, d.how, d.domain]), [["me@out.example", "ask", "mybakery.com"]]);
  // The site's addresses go to web: mail to the site does too; mail to bot stays bot
  const mapped = mapMailApps(plan, (a) => (a === "site" ? "web" : undefined));
  assert.deepEqual(mailApps(mapped).map((x) => [x.app, x.rule]), [["web", "*@mybakery.com"], ["bot", "bot@mybakery.com"]]);
  const may = "1 = 1";
  const st = mailMoveStatements(d1, mapped, from, to, may);
  const res = await d1.batch(st.map((x) => x.forward));
  assert.ok(res.every((r, i) => st[i].ok(r.meta?.changes ?? 0)), "every row switched once");
  assert.equal((db.prepare(`SELECT catch_all_app FROM mail_domain WHERE domain = 'mybakery.com'`).get() as any).catch_all_app, "web");
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest WHERE company_id = 'c3'`).get() as any).status, "pending", "never confirmed there by the click here");
  // ...and all of it undone exactly
  await d1.batch(st.map((x) => x.back));
  assert.deepEqual(q(db, `SELECT company_id, catch_all_app FROM mail_domain`), [{ company_id: "c1", catch_all_app: "site" }]);
  assert.deepEqual(q(db, `SELECT company_id, app FROM mail_route ORDER BY local_part`), [{ company_id: "c1", app: "bot" }, { company_id: "c1", app: null }]);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest WHERE company_id = 'c3'`).get() as any).status, "pending");
  // A forward into one of Side's own email domains: refused (a loop there)
  db.exec(`INSERT INTO mail_domain (company_id, domain, status, receiving, created_at) VALUES ('c3', 'out.example', 'verified', 1, '2026-01-01')`);
  const loop = await planMailMove(env, { from, to, domains: ["mybakery.com"] });
  assert.match((loop as any).error, /sales@mybakery\.com forwards to me@out\.example, and out\.example is one of side's own email domains/);
  // Side full: refused
  db.exec(`INSERT INTO mail_domain (company_id, domain, status, receiving, created_at) VALUES ('c3', 'b.example', 'verified', 1, '2026-01-01'), ('c3', 'c.example', 'pending', 0, '2026-01-01')`);
  assert.match((await planMailMove(env, { from, to, domains: ["mybakery.com"] }) as any).error, /side has 3 email domains and can have 3/);
});

await test("move kind domain: a bought domain with nothing on it moves alone; with app it is put on that app there (as after a purchase)", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  const env = envOf(d1, { COMPANY_DO: moveDOs({ c3: { site: LIVE } }) });
  await registered(db, env, "mybakery.com", 200);
  // Freed (what removeDomain does: the addresses go)
  db.exec(`DELETE FROM custom_domain WHERE company_id = 'c1'; DELETE FROM domain_alias WHERE company_id = 'c1';`);
  const moved = await tool({ action: "move", domain: "mybakery.com", company: "side", app: "site" }, "u1", env);
  assert.equal(moved.error, false, JSON.stringify(moved.body));
  const row = reg(db, "mybakery.com")!;
  assert.equal(row.company_id, "c3");
  assert.equal(row.user_id, "u1");
  assert.equal(row.stripe_customer_id, null, "it renews nothing by itself for the new company");
  assert.notEqual((await savedCard(env, "u1", "c3"))?.paymentMethod, "pm_card", "the card given for the old company doesn't come along");
  assert.ok(row.connected_at, row.connect_error || "put on Side's website");
  assert.equal((db.prepare(`SELECT company_id FROM custom_domain WHERE hostname = 'mybakery.com'`).get() as any).company_id, "c3");
  assert.deepEqual(q(db, `SELECT hostname, company_id FROM domain_alias`), [{ hostname: "www.mybakery.com", company_id: "c3" }]);
  // Someone else's company: not found for this founder; the same company: refused
  assert.ok((await tool({ action: "move", domain: "mybakery.com", company: "free" }, "u1", env)).error);
  assert.ok((await tool({ action: "move", domain: "mybakery.com", company: "side" }, "u1", env)).error);
});

await test("the owner's off is kept: Cloudflare still on (the change didn't stick) is sent off again by the daily refresh and never charged; on again clears it", async () => {
  resetCf();
  stripeCalls.length = 0;
  chargeMode = "succeeded";
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await registered(db, env, "mybakery.com", 34);
  // Cloudflare refuses the change: still kept off here
  cf.patchFails = true;
  assert.equal((await tool({ action: "autoRenew", domain: "mybakery.com", on: false }, "u1", env)).error, false);
  cf.patchFails = false;
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, true);
  assert.ok(reg(db, "mybakery.com")!.auto_renew_off_at);
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  await refreshRegistrations(env);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 0, "Cloudflare's on doesn't undo the owner's off");
  assert.equal(cf.registrations.get("mybakery.com")!.auto_renew, false, "sent again");
  assert.deepEqual(await runDomainRenewals(env), { charged: 0, failed: 0 });
  assert.ok(!stripeCalls.some((c) => c.op === "charge"));
  // On again (more than 33 days left): the cancel is over
  db.prepare(`UPDATE domain_registration SET expires_at = ? WHERE domain = 'mybakery.com'`).run(new Date(Date.now() + 40 * DAY).toISOString());
  assert.equal((await tool({ action: "autoRenew", domain: "mybakery.com", on: true }, "u1", env)).error, false);
  assert.equal(reg(db, "mybakery.com")!.auto_renew_off_at, null);
  assert.equal(reg(db, "mybakery.com")!.auto_renew, 1);
});

await test("review fixes: a premium or end-date-less import is refused; a moved-in name priced from its ending says so; off without a card shows no card button (no card per domain); another account's claim never locks the owner's records; a list without auto_renew alerts", async () => {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  movedIn("gold.com", 200);
  cf.prices.set("gold.com", { registrable: true, reg: "900.00", ren: "900.00", tier: "premium" } as any);
  const prem = await admin(env, "POST", "/admin/api/domains/import", { domain: "gold.com", company: "c1", autoRenew: true });
  assert.equal(prem.status, 400);
  assert.match(prem.body.error, /premium/);
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "gold.com", company: "c1", autoRenew: true, renewalCostUsd: "900" })).status, 200);
  cf.registrations.set("noend.com", { status: "active", auto_renew: true, created_at: "2019-01-01T00:00:00.000Z" } as any);
  assert.equal((await admin(env, "POST", "/admin/api/domains/import", { domain: "noend.com", company: "c1", autoRenew: true })).status, 409);
  movedIn("plain.com", 200, false);
  const plain = await admin(env, "POST", "/admin/api/domains/import", { domain: "plain.com", company: "c1" });
  assert.ok(plain.body.warnings.some((w: string) => /the ending's standard price \(US\$10\.44\)/.test(w)));
  // Imported with auto-renew off, no card: no card asked for (the owner's wallet renews it), the switch instead
  const page = await (await route(env, "GET", "/dashboard/c1/domains"))!.text();
  assert.doesNotMatch(page, /registrations\/plain\.com\/card"/);
  assert.match(page, /action="\/api\/company\/c1\/registrations\/plain\.com\/auto-renew"/);
  // A "*" claim by another account's company doesn't mark plain.com's records
  const row = reg(db, "plain.com")!;
  db.exec(`INSERT INTO domain_wildcard (zone, company_id, token, proof, created_at, updated_at) VALUES ('plain.com', 'c2', 't', 'new', '2026-01-01', '2026-01-01')`);
  cf.dns.get(row.zone_id!)!.push({ id: "w1", type: "CNAME", name: "*.plain.com", content: "fallback.openpolsia.com" } as any);
  const dns = await tool({ action: "dns", domain: "plain.com" }, "u1", env);
  assert.doesNotMatch(dns.body.records, /needed/);
  assert.equal((await tool({ action: "deleteRecord", domain: "plain.com", id: "w1" }, "u1", env)).error, false);
  // Cloudflare's list without auto_renew or an end date: alerted, not only counted
  cf.registrations.set("vague.com", { status: "active", created_at: "2019-01-01T00:00:00.000Z" } as any);
  const rec = (await reconcileRegistrations(env))!;
  assert.ok(rec.orphans.some((o) => o.startsWith("vague.com")), JSON.stringify(rec));
});

await test("domains tool: in the tool list once, owner-only role, writes audited; its texts name the same days as DOMAIN_SALES", () => {
  assert.equal(ACCOUNT_TOOL_NAMES.filter((n) => n === "domains").length, 1);
  assert.equal(TOOL_ROLES.domains, "self");
  assert.equal(isAuditedCall("domains", { action: "list" }), false);
  assert.equal(isAuditedCall("domains", { action: "dns" }), false);
  assert.equal(isAuditedCall("domains", { action: "autoRenew" }), true);
  assert.match(DOMAINS_TOOL.description!, new RegExp(`${DOMAIN_SALES.renewDays} days before the end`));
  assert.match(DOMAINS_TOOL.description!, new RegExp(`within ${DOMAIN_SALES.transferDays} days \\(not in the first ${DOMAIN_SALES.transferLockDays} days\\)`));
  assert.match(DOMAINS_TOOL.description!, new RegExp(`\\+ ${DOMAIN_SALES.marginBps / 100}%`));
});

// ---------- A name another company set up before it was bought ----------

/** c2 is another founder's company, c3 another one of the buyer's founder. */
function withOthers() {
  resetCf();
  emails.length = 0;
  const { db, d1 } = freshDb();
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Second', 'second', 'manual', '2026-01-01', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u2', 'cus_bob');`);
  return { db, d1, env: envOf(d1) };
}
const held = (db: DatabaseSync) =>
  q(
    db,
    `SELECT company_id AS c, hostname AS n FROM custom_domain UNION ALL SELECT company_id, hostname || ' -> ' || primary_hostname FROM domain_alias UNION ALL SELECT company_id, '*.' || zone FROM domain_wildcard
     UNION ALL SELECT company_id, 'catch-all ' || zone FROM domain_catchall UNION ALL SELECT company_id, 'mail ' || domain FROM mail_domain UNION ALL SELECT company_id, 'move ' || zone FROM dns_move UNION ALL SELECT company_id, 'zone ' || zone FROM owned_zone ORDER BY 1, 2`
  ).map((r) => `${r.c} ${r.n}`);
const BUYERS = ["c1 mybakery.com", "c1 www.mybakery.com -> mybakery.com"];
const cnames = () => (cf.dns.get(cf.zones.get("mybakery.com") || "") || []).filter((r) => r.type === "CNAME").map((r) => r.name).sort();
const activity = (db: DatabaseSync, company: string) => q(db, `SELECT detail FROM company_audit WHERE company_id = ? AND action = 'domain.released'`, company).map((r) => r.detail as string);
const alerts = () => emails.filter((m) => m.to === "owner@op.example" && /not connected/.test(m.subject));
const yours = () => emails.filter((m) => /is yours$/.test(m.subject)).map((m) => m.text);
const releasedAtCf = () => cf.calls.filter((c) => c.method === "DELETE" && c.path.includes("/custom_hostnames/")).map((c) => c.path.split("/").pop());
const servedBy = async (env: any, host: string) => {
  const r: any = await resolveCompanyHost(new Request(`https://${host}/`), env, host);
  return r instanceof Response ? r.headers.get("location") : r?.companyId || null;
};
const CLAIMS: [string, (env: any, db: DatabaseSync, c: string) => Promise<unknown>, string][] = [
  ["www", (env, _db, c) => setupDomain(env, c, "site", "mybakery.com", { www: true, bare: false }), "www.mybakery.com"],
  ["the bare name", (env, _db, c) => connectDomain(env, c, "mybakery.com", { app: "site", env: "production" }), "mybakery.com"],
  ["a subdomain", (env, _db, c) => connectDomain(env, c, "shop.mybakery.com", { app: "site", env: "production" }), "shop.mybakery.com"],
  ["the wildcard", (env, _db, c) => addWildcard(env, c, "mybakery.com"), "*.mybakery.com"],
  [
    "email",
    async (_env, db, c) =>
      db
        .prepare(`INSERT INTO mail_domain (domain, company_id, resend_domain_id, status, created_at) VALUES ('mybakery.com', ?, 'rd_old', 'pending', '2026-01-01T00:00:00.000Z')`)
        .run(c),
    "email on mybakery.com"
  ]
];

for (const company of ["c2", "c3"]) {
  for (const [what, claim, named] of CLAIMS) {
    await test(`a new registration releases what another company ${company === "c2" ? "" : "of the same founder "}set up on the name before: ${what}`, async () => {
      const at = `${what}, ${company}`;
      const { db, env } = withOthers();
      await claim(env, db, company);
      assert.ok(held(db).some((h) => h.startsWith(company)), "the claim is there: " + at);
      const row = await registered(db, env, "mybakery.com", 300);
      assert.ok(row.connected_at, at);
      assert.deepEqual(held(db), BUYERS, at);
      assert.deepEqual(cnames(), ["mybakery.com", "www.mybakery.com"], at);
      assert.equal(await servedBy(env, "mybakery.com"), "c1", at);
      assert.equal(await servedBy(env, "www.mybakery.com"), "https://mybakery.com/", at);
      assert.deepEqual(activity(db, company), [`mybakery.com was bought by another company, so it was removed here: ${named}.`], at);
      assert.deepEqual(activity(db, "c1"), [], at);
      if (what === "email") assert.deepEqual(cf.resendDeleted, ["rd_old"], at);
      else if (what !== "the wildcard") assert.deepEqual(releasedAtCf(), ["ch_" + named], "its certificate goes too: " + at);
      assert.equal(alerts().length, 0, at);
      assert.match(yours()[0], /on your website now, with and without www:/, at);
      // All before the first record
      const calls = cf.calls.map((c) => `${c.method} ${c.path}`);
      const first = calls.findIndex((c) => c.startsWith("POST /zones/z_"));
      assert.ok(calls.every((c, i) => !c.startsWith("DELETE") || i < first), at);
    });
  }
}

await test("a new registration releases another company's DNS move and catch-all on the name, with their records; other domains stay", async () => {
  const { db, env } = withOthers();
  const old = "2026-01-01T00:00:00.000Z";
  cf.zones.set("mybakery.com", "z_mybakery_com");
  cf.dns.set("z_mybakery_com", [{ id: "r1", type: "A", name: "www.mybakery.com", content: "192.0.2.1" }, { id: "r2", type: "CNAME", name: "*.mybakery.com", content: "fallback.openpolsia.com" }]);
  db.exec(`
    INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, created_at) VALUES ('mybakery.com', 'c2', 'z_mybakery_com', '[]', 'active', '${old}'), ('notmybakery.com', 'c2', 'z2', '[]', 'pending', '${old}');
    INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('mybakery.com', 'c2', 'registrar', 'z_mybakery_com', 'dns-move', '${old}');
    INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, dns_record_id, state, created_at, updated_at) VALUES ('mybakery.com', 'c2', 'site', 'registrar', 'z_mybakery_com', 'r2', 'active', '${old}', '${old}');`);
  await connectDomain(env, "c2", "www.notmybakery.com", { app: "site", env: "production" });
  const row = await registered(db, env, "mybakery.com", 300);
  assert.equal(row.connect_error, null);
  assert.deepEqual(held(db), [...BUYERS, "c2 move notmybakery.com", "c2 www.notmybakery.com"]);
  assert.deepEqual(cf.dns.get("z_mybakery_com")!.map((r) => `${r.type} ${r.name}`), ["CNAME mybakery.com", "CNAME www.mybakery.com"]);
  assert.equal(activity(db, "c2").length, 1);
});

await test("a release that fails halfway: no records, the founder and the owner hear it; the purchase job does the rest later", async () => {
  const { db, env } = withOthers();
  for (const [, claim] of CLAIMS) await claim(env, db, "c2");
  cf.releaseFails = true;
  const row = await registered(db, env, "mybakery.com", 300);
  assert.equal(row.state, "registered");
  assert.equal(row.connected_at, null);
  assert.equal(regView(row).connectProblem, "Another company here still has it set up.");
  assert.deepEqual(cnames(), [], "no record while another company holds a name");
  assert.ok(held(db).some((h) => h === "c2 www.mybakery.com" || h.startsWith("c2 mybakery.com")));
  assert.ok(!held(db).some((h) => h === "c2 *.mybakery.com"), "what could go went");
  assert.deepEqual(held(db).filter((h) => h.startsWith("c1")), []);
  assert.match(yours()[0], /It isn't on your website yet: Another company here still has it set up\. We try again every 15 minutes for a day\./);
  assert.doesNotMatch(yours()[0], /www/);
  assert.equal(alerts().length, 1);
  // Still failing: nothing made, no second alert that day
  await domainSalesTick(env, Date.now() + 10 * 60_000);
  assert.equal(reg(db, "mybakery.com")!.connected_at, null);
  assert.deepEqual(cnames(), []);
  assert.equal(alerts().length, 1);
  cf.releaseFails = false;
  // Set up since the registration in another company of the same owner: stays
  db.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, zone, created_at, updated_at, verified_at) SELECT 'blog.mybakery.com', 'c3', 'site', 'production', 't', 'mybakery.com', t, t, t FROM (SELECT '${new Date(Date.now() + 1000).toISOString()}' AS t)`);
  await domainSalesTick(env, Date.now() + 30 * 60_000);
  assert.deepEqual(held(db).filter((h) => h.startsWith("c3")), ["c3 blog.mybakery.com"]);
  db.exec(`DELETE FROM custom_domain WHERE company_id = 'c3'`);
  const done = reg(db, "mybakery.com")!;
  assert.ok(done.connected_at);
  assert.equal(done.connect_error, null);
  assert.deepEqual(held(db), BUYERS);
  assert.deepEqual(cnames(), ["mybakery.com", "www.mybakery.com"]);
  // Nothing left to do: the job makes nothing twice
  await domainSalesTick(env, Date.now() + 50 * 60_000);
  assert.deepEqual(cnames(), ["mybakery.com", "www.mybakery.com"]);
  assert.equal(yours().length, 1);
});

await test("a release that fails at Resend is tried again too", async () => {
  const { db, env } = withOthers();
  await CLAIMS[4][1](env, db, "c2");
  cf.resendFails = true;
  assert.equal((await registered(db, env, "mybakery.com", 300)).connected_at, null);
  assert.deepEqual([held(db), cnames()], [["c2 mail mybakery.com"], []]);
  cf.resendFails = false;
  await domainSalesTick(env, Date.now() + 10 * 60_000);
  assert.deepEqual(held(db), BUYERS);
});

await test("claimed at the same moment as the purchase: the claim goes", async () => {
  for (const [what, when] of [
    ["while Cloudflare registers it", "onRegister"],
    ["while the buyer's address is made", "onHostname"]
  ] as const) {
    for (const company of ["c2", "c3"]) {
      const { db, env } = withOthers();
      let claimed = "";
      cf[when] = async () => {
        await setupDomain(env, company, "site", "mybakery.com", { www: true, bare: false });
        claimed = held(db).filter((h) => h.startsWith(company)).join();
      };
      const row = await registered(db, env, "mybakery.com", 300);
      assert.equal(claimed, `${company} www.mybakery.com`, what);
      assert.ok(row.connected_at, what);
      assert.deepEqual(held(db), BUYERS, what);
      assert.deepEqual(cnames(), ["mybakery.com", "www.mybakery.com"], what);
      assert.equal(activity(db, company).length, 1, what);
    }
  }
  // Bought between the check for a proof and the row: the row needs the proof
  const { db, d1, env } = withOthers();
  await registered(db, env, "mybakery.com", 300);
  db.exec(`UPDATE domain_registration SET state = 'registering'`);
  const late = {
    ...d1,
    prepare: (sql: string) => {
      if (/INSERT INTO custom_domain/.test(sql)) db.exec(`UPDATE domain_registration SET state = 'registered'`);
      return d1.prepare(sql);
    }
  };
  const r = await connectDomain({ ...env, DB: late }, "c2", "shop.mybakery.com", { app: "site", env: "production" });
  assert.equal(r.ok, true);
  assert.deepEqual(q(db, `SELECT verified_at, cf_id FROM custom_domain WHERE hostname = 'shop.mybakery.com'`), [{ verified_at: null, cf_id: null }]);
});

await test("not a new registration, or connected again later: what another company has stays, nothing is made, the owner hears it", async () => {
  const { db, env } = withOthers();
  await setupDomain(env, "c2", "site", "mybakery.com", { www: true, bare: false });
  // In our account since before this payment
  cf.register = "409-ours";
  cf.onRegister = async () => {
    cf.registrations.set("mybakery.com", { status: "active", expires_at: new Date(Date.now() + 300 * DAY).toISOString(), auto_renew: true, created_at: "2025-06-01T00:00:00.000Z" });
  };
  const row = await registered(db, env, "mybakery.com", 300);
  const same = (what: string) => {
    assert.equal(reg(db, "mybakery.com")!.connected_at, null, what);
    assert.deepEqual(held(db), ["c2 www.mybakery.com"], what);
    assert.deepEqual(cnames(), [], what);
    assert.deepEqual(activity(db, "c2"), [], what);
    assert.equal(alerts().length, 1, what);
  };
  assert.equal(row.state, "registered");
  same("bought before");
  assert.match(yours()[0], /It isn't on your website yet/);
  await domainSalesTick(env, Date.now() + 10 * 60_000);
  same("the job");
  const again = await connectBought(env, reg(db, "mybakery.com")!);
  assert.deepEqual(again, { ok: false, error: "Another company here still has it set up." });
  same("connected again");
});

const d1Row = (env: any, host: string): Promise<CustomDomainRow | null> => env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(host).first();
const provenAt = (db: DatabaseSync, host: string) => (q(db, `SELECT verified_at FROM custom_domain WHERE hostname = ?`, host)[0]?.verified_at as string | null) ?? null;
const add = (env: any, c: string, host: string): Promise<any> => connectDomain(env, c, host, { app: "site", env: "production" });
/** A claim by company c on shop. and a.b. of the domain, and on "*" while the buyer has no addresses on it. */
async function claims(env: any, db: DatabaseSync, c: string) {
  const out: Record<string, boolean> = {};
  db.exec(`CREATE TEMP TABLE kept AS SELECT * FROM custom_domain; CREATE TEMP TABLE kept_alias AS SELECT * FROM domain_alias; DELETE FROM custom_domain; DELETE FROM domain_alias`);
  for (const host of ["shop.mybakery.com", "a.b.mybakery.com"]) {
    const r = await add(env, c, host);
    assert.equal(r.ok, true);
    out[host] = !!provenAt(db, host);
    assert.equal(!!r.row.cf_id, out[host], "only a proven one is made at Cloudflare");
    db.prepare(`DELETE FROM custom_domain`).run();
  }
  await addWildcard(env, c, "mybakery.com");
  out["*"] = !!q(db, `SELECT verified_at FROM domain_wildcard WHERE company_id = ?`, c)[0].verified_at;
  db.exec(`DELETE FROM domain_wildcard; INSERT INTO custom_domain SELECT * FROM kept; INSERT INTO domain_alias SELECT * FROM kept_alias; DROP TABLE kept; DROP TABLE kept_alias`);
  return out;
}
const PROVEN = { "shop.mybakery.com": true, "a.b.mybakery.com": true, "*": true };
const PROOF_NEEDED = { "shop.mybakery.com": false, "a.b.mybakery.com": false, "*": false };

await test("once bought here, another founder's claim on any name under it needs a proof; the buyer's own needs none, also where the name was used before", async () => {
  const { db, env } = withOthers();
  await add(env, "c2", "shop.mybakery.com");
  await registered(db, env, "mybakery.com", 300);
  assert.deepEqual(await claims(env, db, "c2"), PROOF_NEEDED);
  assert.deepEqual(await claims(env, db, "c1"), PROVEN, "the buyer's");
  // Other names, and a domain moved in, are as before
  await add(env, "c2", "shop.notmybakery.com");
  assert.ok(provenAt(db, "shop.notmybakery.com"));
  db.exec(`DELETE FROM domain_history; UPDATE domain_registration SET imported_at = '2026-01-01'`);
  await add(env, "c2", "shop.mybakery.com");
  assert.ok(provenAt(db, "shop.mybakery.com"));
});

await test("bought in one company: another company of the same owner needs no proof, also where the name was used before; what the buyer uses stays the buyer's", async () => {
  const { db, env } = withOthers();
  await add(env, "c3", "shop.mybakery.com");
  await registered(db, env, "mybakery.com", 300);
  assert.deepEqual(await claims(env, db, "c3"), PROVEN);
  assert.equal((await add(env, "c1", "shop.mybakery.com")).ok, true);
  for (const host of ["mybakery.com", "www.mybakery.com", "shop.mybakery.com"]) {
    const r = await add(env, "c3", host);
    assert.deepEqual([r.ok, r.status], [false, 409], host);
  }
  assert.equal(((await addWildcard(env, "c3", "mybakery.com")) as any).status, 409, "\"*\" next to the buyer's addresses: as before");
  // The buyer's own "*" claim: the second one doesn't take it
  db.exec(`DELETE FROM custom_domain; DELETE FROM domain_alias`);
  await addWildcard(env, "c1", "mybakery.com");
  db.exec(`UPDATE domain_wildcard SET seen_at = created_at, dns_ok_at = created_at`);
  await addWildcard(env, "c3", "mybakery.com");
  assert.deepEqual(q(db, `SELECT company_id AS c, proof FROM domain_wildcard ORDER BY c`), [{ c: "c1", proof: "new" }, { c: "c3", proof: null }]);
  assert.equal((await add(env, "c3", "new.mybakery.com")).status, 409);
});

await test("a member or admin of the buying company needs a proof for a company of their own; so does the owner where a client is the registrant", async () => {
  const { db, env } = withOthers();
  await registered(db, env, "mybakery.com", 300);
  for (const role of ["member", "admin"]) {
    db.exec(`DELETE FROM company_member; INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', '${role}', '2026-01-01')`);
    assert.deepEqual(await claims(env, db, "c2"), PROOF_NEEDED, role);
  }
  // The buyer's owner as an admin of the other company: that one isn't theirs either
  db.exec(`DELETE FROM company_member; INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u1', 'admin', '2026-01-01')`);
  assert.deepEqual(await claims(env, db, "c2"), PROOF_NEEDED);
  db.exec(`UPDATE domain_registration SET registrant_email = 'client@shop.example'`);
  assert.deepEqual(await claims(env, db, "c3"), PROOF_NEEDED, "the client's domain");
  assert.deepEqual(await claims(env, db, "c1"), PROVEN, "in the company it was bought for");
  // Their own address as the registrant (the client, once they own it)
  db.exec(`UPDATE domain_registration SET registrant_email = 'Ada@acme.example'`);
  assert.deepEqual(await claims(env, db, "c3"), PROVEN);
});

await test("the buying company handed over: a new claim by the old owner's other company needs a proof, also on a name it stopped using; existing ones stay", async () => {
  const { db, env } = withOthers();
  await registered(db, env, "mybakery.com", 300);
  for (const host of ["shop.mybakery.com", "old.mybakery.com"]) assert.equal((await add(env, "c3", host)).ok, true);
  const before = provenAt(db, "shop.mybakery.com");
  assert.ok(before);
  // What a handover does (handover.ts completeTransfer)
  db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'; UPDATE domain_registration SET handed_over_from = user_id, user_id = 'u2'; INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u1', 'admin', '2026-01-01')`);
  assert.deepEqual(await claims(env, db, "c3"), PROOF_NEEDED);
  // Set up again, as it is
  assert.equal((await add(env, "c3", "shop.mybakery.com")).ok, true);
  assert.equal(provenAt(db, "shop.mybakery.com"), before);
  assert.equal(await servedBy(env, "shop.mybakery.com"), "c3");
  assert.equal((await add(env, "c1", "shop.mybakery.com")).status, 409);
  await releaseDomain(env, (await d1Row(env, "old.mybakery.com"))!, false);
  assert.equal((await add(env, "c3", "old.mybakery.com")).ok, true);
  assert.equal(provenAt(db, "old.mybakery.com"), null);
  // The new owner's companies: no proof, except where the old owner's was last
  assert.deepEqual([(await add(env, "c2", "fresh.mybakery.com")).ok, !!provenAt(db, "fresh.mybakery.com")], [true, true]);
  assert.equal((await claims(env, db, "c2"))["shop.mybakery.com"], false);
  // Handed over between the check for a proof and the row: the row needs it
  db.exec(`DELETE FROM custom_domain WHERE company_id = 'c3'; UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'; UPDATE domain_registration SET user_id = 'u1'`);
  const base = env.DB;
  const late = {
    ...base,
    prepare: (sql: string) => {
      if (/INSERT INTO custom_domain/.test(sql)) db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
      return base.prepare(sql);
    }
  };
  assert.equal((await add({ ...env, DB: late }, "c3", "late.mybakery.com")).ok, true);
  assert.equal(provenAt(db, "late.mybakery.com"), null);
  // One owner again: set up again, the waiting one needs no proof anymore
  await add(env, "c3", "late.mybakery.com");
  assert.equal(provenAt(db, "late.mybakery.com"), null);
  db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
  await add(env, "c3", "late.mybakery.com");
  assert.ok(provenAt(db, "late.mybakery.com"));
});

const MIN = 60_000;
const reads = () => cf.calls.filter((c) => c.method === "GET" && /\/registrations\/mybakery\.com$/.test(c.path)).length;
const leftAlerts = () => emails.filter((m) => m.to === "owner@op.example" && /still has something on it/.test(m.subject));

await test("the registration's date: asked for when the first answer lacks it; unusable, and another company keeps a name under the domain: the owner hears which", async () => {
  const a = withOthers();
  await add(a.env, "c2", "shop.mybakery.com");
  cf.noDate = true;
  assert.ok((await registered(a.db, a.env, "mybakery.com", 300)).connected_at);
  assert.equal(reads(), 1);
  assert.deepEqual([held(a.db), leftAlerts().length], [BUYERS, 0], "the date was there the second time");

  const b = withOthers();
  await add(b.env, "c2", "shop.mybakery.com");
  await CLAIMS[4][1](b.env, b.db, "c2");
  await add(b.env, "c3", "blog.mybakery.com");
  cf.noDate = true;
  cf.getFails = true;
  assert.ok((await registered(b.db, b.env, "mybakery.com", 300)).connected_at);
  assert.deepEqual(held(b.db), [...BUYERS, "c2 mail mybakery.com", "c2 shop.mybakery.com", "c3 blog.mybakery.com"]);
  assert.equal(leftAlerts().length, 1);
  const said = leftAlerts()[0].html!;
  assert.match(said, /shop\.mybakery\.com \(company c2\), email on mybakery\.com \(company c2\)/);
  assert.doesNotMatch(said, /blog/, "the same owner's");
});

await test("the job can't read the registration: nothing done that time, the next time it goes on", async () => {
  const { db, env } = withOthers();
  await add(env, "c2", "shop.mybakery.com");
  cf.releaseFails = true;
  await registered(db, env, "mybakery.com", 300);
  cf.releaseFails = false;
  cf.getFails = true;
  await domainSalesTick(env, Date.now() + 10 * MIN);
  assert.deepEqual([held(db), cnames()], [["c2 shop.mybakery.com"], []]);
  assert.equal(reg(db, "mybakery.com")!.connected_at, null);
  assert.equal(regView(reg(db, "mybakery.com")!).connectProblem, "Another company here still has it set up.", "the reason stays");
  cf.getFails = false;
  await domainSalesTick(env, Date.now() + 30 * MIN);
  assert.ok(reg(db, "mybakery.com")!.connected_at);
  assert.deepEqual(held(db), BUYERS);
});

await test("the job never acts for a registration that moved to another company since, also when it moves while the job works", async () => {
  for (const keepsError of [true, false]) {
    const { db, env } = withOthers();
    await add(env, "c2", "shop.mybakery.com");
    cf.releaseFails = true;
    await registered(db, env, "mybakery.com", 300);
    cf.releaseFails = false;
    // With addresses the move keeps connect_error; without, its own connect writes one
    db.exec(`UPDATE domain_registration SET company_id = 'c3'`);
    if (!keepsError) {
      db.exec(`UPDATE domain_registration SET connect_error = NULL`);
      cf.dns.set("z_mybakery_com", [{ id: "r1", type: "A", name: "mybakery.com", content: "192.0.2.1" }]);
      cf.zones.set("mybakery.com", "z_mybakery_com");
      assert.equal((await connectBought(env, reg(db, "mybakery.com")!)).ok, false);
      cf.dns.set("z_mybakery_com", []);
    }
    const before = cf.calls.length;
    for (const m of [10, 30, 60]) await domainSalesTick(env, Date.now() + m * MIN);
    assert.equal(cf.calls.length, before, "nothing asked or made");
    assert.deepEqual(held(db), ["c2 shop.mybakery.com"]);
    assert.equal(regView(reg(db, "mybakery.com")!).connectProblem, keepsError ? undefined : "mybakery.com already has a DNS record.");
  }
  // During the work: no record is made, and the move's row stays as it is
  const { db, env } = withOthers();
  cf.onHostname = async () => void db.exec(`UPDATE domain_registration SET company_id = 'c3', connect_error = NULL`);
  await registered(db, env, "mybakery.com", 300);
  const row = reg(db, "mybakery.com")!;
  assert.deepEqual([row.company_id, row.connected_at, row.connect_error, cnames()], ["c3", null, null, []]);
});

await test("a purchase cut off right after it was registered: the job connects it, once the turn is old", async () => {
  const { db, env } = withOthers();
  const base = env.DB;
  let cut = true;
  // The work stops, and so does writing why: nothing but the mark is left
  env.DB = {
    ...base,
    prepare: (sql: string) => {
      if (cut && /domain_history SET last_company_id|SET connect_error = /.test(sql)) throw new Error("cut off");
      return base.prepare(sql);
    }
  };
  cf.prices.set("mybakery.com", { registrable: true, reg: "10.00", ren: "11.00" });
  await route(env, "POST", "/api/company/c1/registrations/checkout", FORM);
  await pay(env, db, "mybakery.com").catch(() => null);
  cut = false;
  const row = reg(db, "mybakery.com")!;
  assert.deepEqual([row.state, row.connected_at], ["registered", null]);
  assert.equal(regView(row).connectProblem, "It is being set up now.");
  assert.equal(regView(row, Date.now() + 60 * MIN).connectProblem, "It isn't set up yet.");
  await domainSalesTick(env, Date.now() + 10 * MIN);
  assert.equal(reg(db, "mybakery.com")!.connected_at, null, "its turn may still be running");
  await domainSalesTick(env, Date.now() + 16 * MIN);
  const done = reg(db, "mybakery.com")!;
  assert.ok(done.connected_at);
  assert.equal(done.connect_error, null);
  assert.deepEqual([held(db), cnames()], [BUYERS, ["mybakery.com", "www.mybakery.com"]]);
});

await test("two jobs at once: one works on a domain; a record that is there already as it should be is fine", async () => {
  const { db, env } = withOthers();
  await add(env, "c2", "www.mybakery.com");
  cf.releaseFails = true;
  await registered(db, env, "mybakery.com", 300);
  cf.releaseFails = false;
  const before = reads();
  await Promise.all([1, 2, 3].map(() => domainSalesTick(env, Date.now() + 10 * MIN)));
  assert.equal(reads() - before, 1, "one took the turn");
  assert.ok(reg(db, "mybakery.com")!.connected_at);
  assert.deepEqual([held(db), cnames()], [BUYERS, ["mybakery.com", "www.mybakery.com"]]);
  assert.equal(activity(db, "c2").length, 1);

  // The record made by something else right before ours
  for (const [content, ok] of [["fallback.openpolsia.com", true], ["elsewhere.example", false]] as const) {
    const b = withOthers();
    cf.onRecord = (name) => void cf.dns.get("z_mybakery_com")!.push({ id: "x", type: "CNAME", name, content });
    const row = await registered(b.db, b.env, "mybakery.com", 300);
    assert.equal(!!row.connected_at, ok, content);
    assert.deepEqual(cnames(), ok ? ["mybakery.com", "www.mybakery.com"] : ["mybakery.com"]);
    if (!ok) assert.match(regView(row).connectProblem!, /refused the DNS record for mybakery\.com/);
  }
});

await test("the purchase's email and checkDomain name www only when it works", async () => {
  const { db, d1, env } = withOthers();
  cf.refused.add("www.mybakery.com");
  const first = await registered(db, env, "mybakery.com", 300);
  // No custom hostname for www (Cloudflare refused it twice): no CNAME to
  // us for it either (Cloudflare's error 1014 for every visitor), only the
  // domain itself's; not connected, so the tick tries again
  assert.equal(first.connected_at, null);
  assert.deepEqual(cnames(), ["mybakery.com"]);
  assert.equal(cf.calls.filter((c) => c.method === "POST" && c.path.endsWith("/custom_hostnames") && c.body?.hostname === "www.mybakery.com").length, 2, "tried once more at once");
  assert.match(yours()[0], /isn't on your website yet: Cloudflare didn't set up www\.mybakery\.com yet\. We try again every 15 minutes/);
  // Cloudflare works again: the tick makes www's hostname, then its record
  cf.refused.clear();
  await domainSalesTick(env, Date.now() + 16 * MIN);
  const row = reg(db, "mybakery.com")!;
  assert.ok(row.connected_at, String(row.connect_error));
  assert.deepEqual([held(db), cnames()], [BUYERS, ["mybakery.com", "www.mybakery.com"]]);
  db.exec(`DELETE FROM domain_alias`);
  const r: any = await checkDomainForAi(d1, "c1", "site", "production", env);
  assert.equal(r.boughtHere, true);
  assert.doesNotMatch(JSON.stringify(r), /We set up www/);
  // Cloudflare keeps refusing www: each tick tries again, and still no record for it
  const c = withOthers();
  cf.refused.add("www.mybakery.com");
  await registered(c.db, c.env, "mybakery.com", 300);
  for (const m of [16, 32, 48]) await domainSalesTick(c.env, Date.now() + m * MIN);
  assert.ok(cf.calls.filter((c) => c.method === "POST" && c.body?.hostname === "www.mybakery.com").length >= 6, "asked again at each tick");
  assert.equal(reg(c.db, "mybakery.com")!.connected_at, null);
  assert.deepEqual(cnames(), ["mybakery.com"]);
  assert.equal(alerts().length, 1, "the owner hears it once a day");
  // The address itself refused: no record at all, then the tick connects both
  const d = withOthers();
  cf.refused.add("mybakery.com");
  assert.equal((await registered(d.db, d.env, "mybakery.com", 300)).connected_at, null);
  assert.deepEqual(cnames(), []);
  cf.refused.clear();
  await domainSalesTick(d.env, Date.now() + 16 * MIN);
  assert.ok(reg(d.db, "mybakery.com")!.connected_at);
  assert.deepEqual([held(d.db), cnames()], [BUYERS, ["mybakery.com", "www.mybakery.com"]]);
  // One that is another company's: no record for it
  const b = withOthers();
  cf.onHostname = async () => void b.db.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, zone, created_at, updated_at, verified_at) VALUES ('www.mybakery.com', 'c2', 'site', 'production', 't', 'mybakery.com', '2099-01-01', '2099-01-01', '2099-01-02')`);
  const row2 = await registered(b.db, b.env, "mybakery.com", 300);
  assert.equal(row2.connected_at, null);
  assert.deepEqual(cnames(), []);
  assert.equal(alerts().length, 1);
  assert.doesNotMatch(yours()[0], /www/);
});

// ---------- "Confirm in the chat" (confirm-in-chat.ts) ----------

await test("a domain above the limit for one purchase: with the founder's switch on, their yes buys that name at that price on the saved card, once; off, another price, over the month's limit or no card: the page", async () => {
  resetCf();
  stripeCalls.length = 0;
  emails.length = 0;
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', ?)`).run(at);
  db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, purchase_limit_cents, created_at, updated_at) VALUES ('u1', 1, 'pm_wallet', 'visa 4242', 1000, ?, ?)`).run(at, at);
  assert.equal((await route(env, "POST", "/api/company/c1/identity", { ...FORM }))!.status, 303);
  for (const n of ["one.com", "two.com", "three.com"]) cf.prices.set(n, { registrable: true });
  const grant = db.prepare(`SELECT * FROM mcp_grant`).get() as any;
  const tool = companyInfoTools({ db: d1, env, companyId: "c1", companySlug: "acme", companyName: "Acme", userEmail: "ada@acme.example", sql: { exec: () => [] }, mcp: { origin: ORIGIN, userId: "u1", role: "owner", ownerId: "u1" } } as any).checkDomain as any;
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as unknown as ExecutionContext;
  const buy = async (name: string) => {
    const args = { name, buy: true };
    const r = await tool.execute(args);
    const out = (await offerConfirm(env, ctx, { grant, origin: ORIGIN, tool: "checkDomain", args, company: "c1" }, { content: [{ type: "text", text: JSON.stringify(r) }], isError: false })) as any;
    return { r, c: out.content[1] ? JSON.parse(out.content[1].text).confirmInChat.actions[0] : null };
  };
  const confirm = async (code: string) => {
    const a = (await runConfirmTool(env, ctx, { grant, origin: ORIGIN }, { code })) as any;
    while (waits.length) await waits.shift();
    return { isError: a.isError, v: JSON.parse(a.content[0].text) };
  };
  const charged = () => stripeCalls.filter((c) => c.op === "charge");
  const off = await buy("one.com");
  assert.equal(off.r.bought, false, JSON.stringify(off.r));
  assert.match(off.r.why, /above the founder's limit for one purchase/);
  assert.equal(off.c, null, "off: only the page");
  await setConfirmInChat(env, "u1", true);
  const { c, r } = await buy("one.com");
  assert.ok(c, JSON.stringify(r));
  const price = r.why.match(/^\$(\d+\.\d\d)/)![1];
  for (const s of [`Buy one.com for Acme, 1 year: $${price}`, "In the name of Ada Lovelace", "Not refundable", "renews every year", "Cloudflare may then email ada@acme.example a link to confirm that address: if it comes, click it within 15 days", "No email? Then usually nothing is needed", "They confirm: I agree to Cloudflare's Domain Registration Agreement", DRA_URL, REGISTRANT_RIGHTS_URL]) assert.ok(c.what.includes(s), s + c.what);
  assert.equal(charged().length, 0);
  const done = await confirm(c.code);
  assert.equal(done.isError, false, JSON.stringify(done.v));
  assert.equal(charged().length, 1);
  assert.equal(charged()[0].args.cents, Math.round(Number(price) * 100));
  assert.ok((await confirm(c.code)).isError);
  assert.equal(charged().length, 1);
  assert.ok(emails.some((m) => /^Confirmed in the chat: Buy one\.com/.test(m.subject)));
  const log = q(db, `SELECT via, detail FROM company_audit WHERE action = 'confirm.domain'`)[0];
  assert.equal(log.via, "chat");
  assert.match(log.detail, /Buy one\.com for Acme/);
  assert.ok(c.what.includes("4242") && !log.detail.includes("4242"), "(S6) the team reads this: never the payer's card");
  // The price went up since they were asked
  const two = await buy("two.com");
  cf.prices.set("two.com", { registrable: true, reg: "40.00", ren: "40.00" });
  assert.ok((await confirm(two.c.code)).isError);
  assert.equal(charged().length, 1);
  // The month's limit still counts
  const three = await buy("three.com");
  db.prepare(`UPDATE wallet SET month_limit_cents = 1500`).run();
  const over = await confirm(three.c.code);
  assert.ok(over.isError, JSON.stringify(over.v));
  assert.match(over.v.url, /^https:/, "the page");
  assert.equal(charged().length, 1);
  // Without a saved card: no code
  db.prepare(`UPDATE wallet SET payment_method_id = NULL, month_limit_cents = NULL`).run();
  assert.equal((await buy("three.com")).c, null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
