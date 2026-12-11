// Differential run: the same random money events through one version of the code; prints a digest of every Stripe call and the database after it.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleConnectWebhook, stripeSignatureHeader, syncRecentCharges, forgetChargeReads, ensureLiveAccount, removeCompanyStripe } from "../src/capabilities/payments/stripe-connect";
import { runFeeRebates } from "../src/capabilities/payments/stripe-fee-rebates";
import { seal } from "../src/platform/secrets";
import { insertInvite, acceptInvite, transferBlockers } from "../src/platform/members";
import { runMembersTool } from "../src/mcp/mcp-members";
import { sha256Hex } from "../src/platform/encode";

const MIG = process.env.MIG!, UPTO = Number(process.env.UPTO), SEEDS = Number(process.env.SEEDS || 60), OUT = process.env.OUT!;
// Time and randomness the same for every version
let clock = Date.UTC(2027, 0, 20, 12);
const RealDate = Date;
(globalThis as any).Date = class extends RealDate { constructor(...a: any[]) { a.length ? super(...(a as [any])) : super(clock); } static now() { return clock; } };
let uu = 0;
Object.defineProperty(globalThis.crypto, "randomUUID", { value: () => `uuid-${++uu}` });
Object.defineProperty(globalThis.crypto, "getRandomValues", { value: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = (++uu * 7 + i) & 255; return a; } });
console.log = console.warn = console.error = () => {};

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): any {
  const stmt = (q: string, args: any[] = []): any => {
    const exec = () => {
      const p = db.prepare(q);
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) return { success: true, results: [], meta: { changes: Number(p.run(...args).changes) } };
      return { success: true, results: (p.all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(q, a.map(conv)), first: async (c?: string) => { const r = exec().results[0] as any; return r ? (c ? r[c] : r) : null; }, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => { db.exec("BEGIN"); try { const o = l.map((s) => s._exec()); db.exec("COMMIT"); return o; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}
const rng = (s: number) => () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const SECRET = "x".repeat(40), WH = "whsec_x";

async function one(seed: number) {
  const r = rng(seed), int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1)), pick = <T,>(l: T[]) => l[int(0, l.length - 1)];
  clock = Date.UTC(2027, 0, 20, 12);
  forgetChargeReads();
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIG).filter((f) => f.endsWith(".sql") && Number(f.slice(0, 4)) <= UPTO).sort()) db.exec(readFileSync(join(MIG, f), "utf8"));
  // Migration-time rows say the real clock: pinned
  for (const t of ["stripe_fee_return_start", "stripe_dispute_fee_start", "fee_flat_start"]) try { db.exec(`UPDATE ${t} SET at = '2026-11-01T00:00:00.000Z'`); } catch {}
  const now = "2026-11-15T00:00:00.000Z";
  db.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1','Ada','ada@o.example',1,'${now}','${now}'),('u2','Bob','bob@o.example',1,'${now}','${now}');`);
  for (const [c, u] of [["A", "u1"], ["B", "u1"], ["C", "u2"]]) {
    db.exec(`INSERT INTO "company" (id,user_id,name,slug,method,created_at,active${c === "C" ? ",fee_bps" : ""}) VALUES ('${c}','${u}','Co ${c}','co-${c.toLowerCase()}','manual','${now}',1${c === "C" ? "," + int(300, 900) : ""})`);
    db.exec(`INSERT INTO stripe_account (company_id,mode,account_id,charges_enabled,payouts_enabled,details_submitted,created_at,updated_at) VALUES ('${c}','live','acct_${c}',1,1,1,'${now}','${now}')`);
  }
  db.exec(`INSERT INTO "company" (id,user_id,name,slug,method,created_at,active) VALUES ('N','u1','New','new','manual','${now}',1)`);
  const DB = d1(db);
  db.prepare(`INSERT INTO stripe_connect_webhook (mode,endpoint_id,secret_enc,url,created_at) VALUES ('live','we_1',?,'x',?)`).run(await seal(SECRET, "platform", "stripe:connect-webhook:live", WH), now);
  const env: any = { DB, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re", STRIPE_CONNECT_LIVE_KEY: "sk_live_fake", SHARED_STRIPE: "", FEE_TIERS_FROM: "2026-12", FEE_FLAT_FROM: pick(["", "2026-12-15T00:00:00Z", "2027-01-05T00:00:00Z"]), FEE_RETURNS_FROM: "2026-11-01T00:00:00Z",
    COMPANY_DO: { idFromName: (i: string) => i, get: () => ({ fetch: async () => Response.json({ targets: [] }), teamNote: async () => null, outreachContact: async () => null, outreachForgetPayments: async () => null }) } };
  // Stripe
  const charges: any[] = [], fees: Record<string, any> = {}, refunds: any[] = [], disputes: any[] = [];
  const seen = new Map<string, any>(); let k = 0;
  const n = pick([3, 12, 40, 130]);
  for (let i = 0; i < n; i++) {
    const acc = pick(["acct_A", "acct_A", "acct_A", "acct_B", "acct_C"]), amount = int(50, 90000), cur = r() < 0.85 ? "eur" : pick(["usd", "gbp", "jpy"]);
    const created = Math.floor(Date.UTC(2026, 11, 1) / 1000) + int(0, 49 * 86400);
    const ok = r() < 0.93, id = `ch_${seed}_${i}`, fa = Math.ceil(amount * pick([0.2, 0.2, 0.1]));
    const ch: any = { id, object: "charge", amount, amount_captured: ok ? amount : 0, amount_refunded: 0, currency: cur, created, livemode: true, paid: ok, status: ok ? "succeeded" : "failed", disputed: false, payment_intent: "pi_" + id, metadata: r() < 0.2 ? { openpolsia_company: "B", openpolsia_ref: "x" } : {}, _a: acc, balance_transaction: { currency: pick([cur, "eur"]), amount: Math.round(amount * (cur === "eur" ? 1 : 0.9)) } };
    if (ok && r() < 0.95) { const f = { id: "fee_" + id, object: "application_fee", amount: fa, amount_refunded: 0, currency: cur, charge: id, account: acc, balance_transaction: { currency: "eur", amount: Math.round(fa * (cur === "eur" ? 1 : 0.9)) }, _r: [] as any[] }; fees[f.id] = f; ch.application_fee = f.id; if (r() < 0.6) ch.application_fee_amount = fa; }
    charges.push(ch);
  }
  const doRefund = (ch: any) => { const left = ch.amount_captured - ch.amount_refunded; if (left <= 0) return null; const a = r() < 0.5 ? left : int(1, left); ch.amount_refunded += a; const re = { id: `re_${++k}`, object: "refund", charge: ch.id, amount: a, currency: ch.currency, status: pick(["succeeded", "succeeded", "succeeded", "pending"]), created: Math.floor(clock / 1000), metadata: r() < 0.2 ? { openpolsia_fee: "stripe" } : {} }; refunds.push(re); return re; };
  const log: string[] = [];
  let failP = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const q = new Request(input, init), u = new URL(q.url), body = q.method === "POST" ? await q.text() : "", acc = q.headers.get("stripe-account");
    log.push(`${q.method} ${u.host}${u.pathname}${decodeURIComponent(u.search)} acc=${acc} key=${q.headers.get("idempotency-key")} v=${q.headers.get("stripe-version")} ${decodeURIComponent(body)}`);
    if (u.host === "api.resend.com") return Response.json({ id: "em" });
    if (r() < failP) return Response.json({ error: { message: "try" } }, { status: pick([500, 429, 400]) });
    const p = u.pathname.replace("/v1/", "").split("/"), s = u.searchParams, lim = Number(s.get("limit") || 10);
    const list = (l: any[]) => { const at = s.get("starting_after") ? l.findIndex((x) => x.id === s.get("starting_after")) + 1 : 0; return Response.json({ object: "list", data: l.slice(at, at + lim), has_more: at + lim < l.length }); };
    const view = (ch: any, exp: boolean) => ({ ...ch, refunds: exp ? { object: "list", data: refunds.filter((x) => x.charge === ch.id), has_more: false } : undefined, application_fee: exp && ch.application_fee && u.search.includes("application_fee") ? { ...fees[ch.application_fee], refunds: { object: "list", data: fees[ch.application_fee]._r, has_more: false } } : ch.application_fee });
    if (p[0] === "charges" && !p[1]) return list(charges.filter((c) => c._a === acc && (!s.get("created[gte]") || c.created >= Number(s.get("created[gte]"))) && (!s.get("created[lt]") || c.created < Number(s.get("created[lt]")))).sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1)).map((c) => view(c, u.search.includes("expand"))));
    if (p[0] === "charges") { const c = charges.find((x) => x.id === p[1] && x._a === acc); return c ? Response.json(view(c, false)) : Response.json({ error: { message: "no" } }, { status: 404 }); }
    if (p[0] === "refunds") return list(refunds.filter((x) => x.charge === s.get("charge")));
    if (p[0] === "disputes") return list(disputes.filter((x) => x.charge === s.get("charge")));
    if (p[0] === "application_fees" && !p[1]) return list(Object.values(fees).filter((f) => f.charge === s.get("charge")));
    if (p[0] === "application_fees" && p[2] === "refunds") {
      const f = fees[p[1]]; if (q.method === "GET") return list(f._r);
      const key = q.headers.get("idempotency-key"); if (key && seen.has(key)) return Response.json(seen.get(key));
      const b = new URLSearchParams(body), a = Number(b.get("amount")); if (a > f.amount - f.amount_refunded) return Response.json({ error: { message: "too much" } }, { status: 400 });
      f.amount_refunded += a; const fr = { id: "fr_" + ++k, object: "fee_refund", amount: a, metadata: Object.fromEntries([...b].filter(([x]) => x.startsWith("metadata[")).map(([x, v]) => [x.slice(9, -1), v])) }; f._r.push(fr); if (key) seen.set(key, fr); return Response.json(fr);
    }
    if (p[0] === "application_fees") return Response.json({ ...fees[p[1]], _r: undefined });
    if (p[0] === "accounts" && q.method === "POST" && !p[1]) return Response.json({ id: "acct_made_" + new URLSearchParams(body).get("metadata[openpolsia_company]"), object: "account" });
    if (p[0] === "accounts") return Response.json({ object: "list", data: [], has_more: false });
    return Response.json({ error: { message: "no " + u.pathname } }, { status: 404 });
  }) as any;
  const waits: Promise<unknown>[] = [];
  const send = async (type: string, o: any, acc: string, id = `evt_${seed}_${++k}`) => {
    const payload = JSON.stringify({ id, object: "event", type, livemode: true, account: acc, created: Math.floor(clock / 1000), data: { object: o } });
    const res = await handleConnectWebhook(new Request("https://f.cc/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WH) }, body: payload }), env, "live", (x) => void waits.push(x));
    log.push(`-> ${type} ${o.id} ${res.status} ${await res.text()}`);
    while (waits.length) await waits.shift();
    return id;
  };
  const plain = (c: any) => ({ ...c, _a: undefined });
  for (const ch of charges) if (r() < 0.8) { const id = await send(ch.paid ? "charge.succeeded" : "charge.failed", plain(ch), ch._a); if (r() < 0.1) await send("charge.succeeded", plain(ch), ch._a, id); }
  await send("charge.succeeded", { ...plain(charges[0]), id: "ch_other" }, "acct_unknown");
  failP = pick([0, 0, 0.05]);
  for (const ch of charges.filter(() => r() < 0.3)) { const re = doRefund(ch); if (re) { await send("charge.refunded", plain(ch), ch._a); if (r() < 0.5) await send("refund.updated", re, ch._a); } }
  for (const ch of charges.filter((c) => c.paid && r() < 0.08)) { ch.disputed = true; const d: any = { id: `dp_${++k}`, object: "dispute", charge: ch.id, amount: ch.amount_captured, currency: ch.currency, status: "needs_response", payment_intent: ch.payment_intent, balance_transactions: [], created: Math.floor(clock / 1000) }; disputes.push(d); await send("charge.dispute.created", d, ch._a); d.status = pick(["lost", "won"]); await send("charge.dispute.closed", d, ch._a); }
  await send("account.updated", { id: "acct_A", object: "account", charges_enabled: r() < 0.5, payouts_enabled: true, details_submitted: true, requirements: { currently_due: [] } }, "acct_A");
  for (const c of ["A", "B", "C", "N"]) log.push("sync " + JSON.stringify(await syncRecentCharges(env, c, { minAgeMs: 0 })));
  const made = await ensureLiveAccount(env, "N", { country: "NL" } as any).catch((e: any) => String(e)); log.push("live " + JSON.stringify(made));
  // Every hour-ish run until the months are through
  for (let i = 0; i < 14; i++) { if (i === 8) failP = 0; log.push("rebates " + JSON.stringify(await runFeeRebates(env))); clock += pick([3600_000, 6 * 3600_000, 86400_000, 8 * 86400_000]); if (i === 5) for (const ch of charges.filter(() => r() < 0.1)) { const re = doRefund(ch); if (re) await send("charge.refunded", plain(ch), ch._a); } if (i === 9) await removeCompanyStripe(env, "B"); }
  // Invites, a join, a handover's checks
  await insertInvite(DB, { id: "i1", tokenHash: await sha256Hex("t"), companyId: "A", email: "bob@o.example", role: "member", invitedBy: "u1" } as any);
  log.push("join " + (await acceptInvite(DB, await sha256Hex("t"), { id: "u2" } as any)));
  const state: any = { grant: { id: "g1", user_id: "u1", company_id: "N", client_id: "cl", client_name: "Claude" }, sessionHash: null, company: { id: "N", name: "New", slug: "new", role: "owner", owner_id: "u1", user_id: "u1", active: 1 }, origin: "https://firmkit.cc" };
  for (const role of ["member", "admin", "owner"]) { log.push("invite " + JSON.stringify(await runMembersTool(env, (x) => void waits.push(x), state, { action: "invite", email: `${role}@x.example`, role } as any))); while (waits.length) await waits.shift(); }
  log.push("transfer " + JSON.stringify(await transferBlockers(DB, "A", "u2")), "transfer " + JSON.stringify(await transferBlockers(DB, "N", "u2")));
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as any[]).map((t) => t.name).filter((t) => !/^stripe_(owner_account|shared_|held_)/.test(t));
  for (const t of tables) log.push(`T ${t} ` + JSON.stringify((db.prepare(`SELECT * FROM "${t}"`).all() as any[]).map((x) => JSON.stringify(x)).sort()));
  return { log, refunded: Object.values(fees).reduce((s: number, f: any) => s + f.amount_refunded, 0) };
}
const { writeFileSync } = await import("node:fs");
const all: string[] = []; let calls = 0, refunded = 0;
for (let s = 1; s <= SEEDS; s++) { const o = await one(s); all.push(`#${s}`, ...o.log); calls += o.log.filter((l) => /^(GET|POST)/.test(l)).length; refunded += o.refunded; }
writeFileSync(OUT, all.join("\n"));
process.stdout.write(`${process.env.NAME}: ${SEEDS} worlds, ${calls} calls, ${refunded} cents of fees returned, sha ${createHash("sha256").update(all.join("\n")).digest("hex").slice(0, 16)}\n`);
process.exit(0);
