// Tests for first-party ads (src/capabilities/ads/): drafting and its
// checks, the card's action (approve exactly what it said, then launch),
// the wallet reservation and its release, the networks' calls (Google,
// Meta, Snapchat faked with fetch stubs; any other request fails), the
// 15-minute tick (numbers, fee, the cap, the kill switch, ADS_LIVE off,
// closes after the settle wait), the account's currency (EUR at a fixed
// rate), interrupted launches, TikTok's paused test and transfers, the tools' roles, and Snap's
// one-time sign-in storing a sealed refresh token.
// Node's SQLite stands in for D1, with every migration applied.
// Run: node scripts/check.mjs ads
import { BRANDS, OUR_COMPANY_ID } from "../src/platform/brand";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { createHash } from "node:crypto";
import { campaignMoney, payCampaign, returnUnused, sweepUnused, markEnded, setBusinessNumbers, closeMonth, closeMonths, balanceView } from "../src/capabilities/ads/ads-balance";
import { handleAdsStripeWebhook } from "../src/capabilities/ads/ads-stripe-hook";
import { handleAdsAdmin } from "../src/capabilities/ads/ads-admin";
import { handleMetaMedia } from "../src/capabilities/social/social-meta";
import { balanceCleared } from "../src/capabilities/ads/ads-balance";
import { debitDispute } from "../src/capabilities/payments/wallet";
import { accountStripe, refundClosedWallets, walletRefundPlan } from "../src/platform/account";
import { getStripe } from "../src/capabilities/payments/stripe";
import { WALLET_REFUND_DELAY_MS } from "../src/capabilities/payments/credit-lots";
import { creditDisputeWon, debitRefund } from "../src/capabilities/payments/wallet";
import { moneyByWeek } from "../src/platform/pages/admin-metrics";
import { recordKey, founderStanding, normEmail, linkedUsers } from "../src/capabilities/ads/ads-risk";
import { landingText, similarity, snapshotLanding, checkLanding, landingOf, acceptLanding, ourSite } from "../src/capabilities/ads/ads-landing";
import { handleNotice, ipBucket, siteKeyOf } from "../src/capabilities/ads/ads-notice";
import { startKyc, loadSanctionList, loadSanctionText, listsReady, ofacState, ofacStaleAlert, screenName, screenFounder, ageOn, blockedRegion } from "../src/capabilities/ads/ads-kyc";
import { adsApprovalView, adsApprovalPageHTML, recordApproval, statusKey } from "../src/capabilities/ads/ads-approval";
import { endCompanyAds, holdAndStop, finishAd } from "../src/capabilities/ads/ads";
import { decideNotice, noticeOpenFor, reportMonth, recordSuspension, walletDispute, adsTick, approveCampaign, draftCampaign, getCampaign, launchCampaign, pauseCampaign, resumeCampaign, stopCampaign, adsReport, adsStatus, stopForTransfer, ownLanding, NETWORKS, campaignView } from "../src/capabilities/ads/ads";
import { adsCardActions, adsTools } from "../src/capabilities/ads/ads-tools";
import { ADS, ADS_CAMPAIGN_ACTION, ADS_FEE_BPS } from "../src/capabilities/ads/ads-const";
import { setSelfHandler } from "../src/platform/self-fetch";
import { offerConfirm, runConfirmTool } from "../src/mcp/confirm-in-chat";
import { setConfirmInChat } from "../src/platform/confirm-switch";
import { makeApprovalLink } from "../src/capabilities/payments/stripe-approval-link";
import { setRatesForTests } from "../src/capabilities/ads/ads-fx";
import { snapExchangeCode, snapUpload } from "../src/capabilities/ads/ads-snap";
import { tiktokExchangeCode } from "../src/capabilities/ads/ads-tiktok";
import { adProcessing } from "../src/capabilities/ads/ad-network";
import { mp4Details } from "../src/capabilities/social/social-youtube";
import { msExchangeCode, storeMsRefreshToken, unzipOne, csvLine } from "../src/capabilities/ads/ads-microsoft";
import { deflateRawSync } from "node:zlib";
import { googleCountryId } from "../src/capabilities/ads/ads-google";
import { CARD_REJECTED } from "../src/platform/cards";
import { LINK_ONLY_ACTIONS } from "../src/capabilities/payments/stripe-approval-link";
import { toolRole } from "../src/platform/tool-roles";
import { toolNames } from "../src/mcp/tools";
import { setPaid } from "./paid-fixture";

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

// ---------- D1 on Node's SQLite ----------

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
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

class FakeR2 {
  /** size: what R2 says, when a test fakes a file bigger than its bytes */
  objects = new Map<string, { bytes: Uint8Array; contentType?: string; size?: number }>();
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string; size?: number }) {
    // R2's etag: another one for other bytes (FNV-1a of them, quoted as in HTTP)
    let h = 0x811c9dc5;
    for (const b of o.bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    return { key, size: o.size ?? o.bytes.byteLength, uploaded: new Date("2026-12-01T10:00:00Z"), httpMetadata: { contentType: o.contentType }, etag: h.toString(16), httpEtag: `"${h.toString(16)}"` };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  ranges: { key: string; offset: number; length: number }[] = [];
  async get(key: string, opts?: { range?: { offset: number; length: number }; onlyIf?: Headers }) {
    const o = this.objects.get(key);
    if (!o) return null;
    // A precondition that fails: R2 answers the object without its body
    const match = opts?.onlyIf?.get("if-match");
    if (match && match !== this.meta(key, o).httpEtag) return this.meta(key, o);
    const r = opts?.range;
    if (r) this.ranges.push({ key, ...r });
    const bytes = r ? o.bytes.slice(r.offset, r.offset + r.length) : o.bytes;
    // In chunks, as R2 streams a body (1 KB here)
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (at >= bytes.length) return c.close();
        c.enqueue(bytes.slice(at, (at += 1024)));
      }
    });
    return { ...this.meta(key, o), body };
  }
}

/** An MP4 (or MOV) of this length, picture and codec: ftyp, moov (mvhd, a
 *  sound track, the picture's track: tkhd, stsd), then mdat to the size.
 *  turned: stored landscape with a quarter turn (a phone's portrait video). */
function mp4(seconds: number, width: number, height: number, size: number, o: { codec?: string; turned?: boolean } = {}): Uint8Array {
  const box = (type: string, ...body: Uint8Array[]) => {
    const len = 8 + body.reduce((n, b) => n + b.length, 0);
    const b = new Uint8Array(len);
    new DataView(b.buffer).setUint32(0, len);
    b.set(new TextEncoder().encode(type), 4);
    let off = 8;
    for (const x of body) b.set(x, (off += x.length) - x.length);
    return b;
  };
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(12, 1000);
  new DataView(mvhd.buffer).setUint32(16, Math.round(seconds * 1000));
  const tkhd = (w: number, h: number) => {
    const t = new Uint8Array(84);
    const v = new DataView(t.buffer);
    // The matrix: none, or a quarter turn (a = d = 0, b = 1, c = -1)
    if (o.turned) {
      v.setInt32(44, 0x10000);
      v.setInt32(52, -0x10000);
    } else {
      v.setInt32(40, 0x10000);
      v.setInt32(56, 0x10000);
    }
    v.setUint32(72, 0x40000000);
    v.setUint32(76, w * 65536);
    v.setUint32(80, h * 65536);
    return t;
  };
  const stsd = (codec: string) => {
    const t = new Uint8Array(8 + 16);
    new DataView(t.buffer).setUint32(4, 1);
    new DataView(t.buffer).setUint32(8, 16);
    t.set(new TextEncoder().encode(codec), 12);
    return box("stsd", t);
  };
  const track = (w: number, h: number, codec: string) => box("trak", box("tkhd", tkhd(w, h)), box("mdia", box("minf", box("stbl", stsd(codec)))));
  const [w, h] = o.turned ? [height, width] : [width, height];
  const head = [box("ftyp", new TextEncoder().encode("isom0000")), box("moov", box("mvhd", mvhd), track(0, 0, "mp4a"), track(w, h, o.codec || "avc1"))];
  const used = head.reduce((n, b) => n + b.length, 0);
  const mdat = new Uint8Array(Math.max(8, size - used));
  new DataView(mdat.buffer).setUint32(0, mdat.length);
  mdat.set(new TextEncoder().encode("mdat"), 4);
  // Distinct bytes, so a changed file has another SHA-256
  for (let i = 8; i < mdat.length; i += 4096) mdat[i] = (i / 4096) & 0xff;
  const out = new Uint8Array(used + mdat.length);
  let off = 0;
  for (const x of [...head, mdat]) out.set(x, (off += x.length) - x.length);
  return out;
}

function fresh(walletUsd = 500, walletAgeDays = 10) {
  const db = new DatabaseSync(":memory:");
  // The ECB's rate for euro top-ups and the tiers (a test that needs another sets its own)
  setRatesForTests({ USD: 1.1 });
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada');
    INSERT INTO company_identity (company_id, name, organization, country, updated_at) VALUES ('c1', 'Ada Lovelace', 'Acme B.V.', 'NL', '${now}');
    -- The founder verified who they are (ads-kyc.ts), and the sanctions lists are loaded (no one on them here)
    INSERT INTO ad_kyc (user_id, status, method, name, country, verified_at, updated_at) VALUES ('u1', 'verified', 'identity', 'Ada Lovelace', 'NL', '${new Date(Date.now() - 130 * DAY).toISOString()}', '${now}');
    -- Their history (ads-risk.ts): verified 130 days ago, $1,200 of settled network spend: Tier 3, a card limit of €1,000
    INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, funding, spent_micros, charged_micros, launched_at, closed_at, created_at, updated_at)
      VALUES ('adc_history', 'c_old', 'u1', 'google', 'old', 'closed', '{}', 'h', 1000, 150000, 1000, 'balance', 1200000000, 1320000000, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z');
    INSERT INTO ad_sanction_source (source, version, names, loaded_at) VALUES ('ofac', '2026-01-01T00:00:00.000Z', 1, '${now}'), ('ofac_alt', '2026-01-01T00:00:00.000Z', 1, '${now}'), ('eu', '2026-01-01T00:00:00.000Z', 1, '${now}'), ('uk', '2026-01-01T00:00:00.000Z', 1, '${now}'), ('un', '2026-01-01T00:00:00.000Z', 1, '${now}');
  `);
  setPaid(db, "u1");
  // Held for the company's ads already (ads-balance.ts): its campaigns reserve from it first, then from the founder's balance
  if (walletUsd) db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'topup', ?, 'topup:cs_test', ?)`).run(walletUsd * 1_000_000, new Date(Date.now() - walletAgeDays * DAY).toISOString());
  const r2 = new FakeR2();
  r2.objects.set("c1/files/ads/hero.jpg", { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), contentType: "image/jpeg" });
  return { db, d1: fakeD1(db), r2 };
}
const balance = (db: DatabaseSync) => Number((db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS b FROM ad_balance_ledger WHERE user_id = 'u1' AND company_id = 'c1'`).get() as any).b) / 1e6;
/** The ads ledger: the campaign's reservation, then all of it back, once */
const reservedThenReleased = (d: { db: DatabaseSync }) => {
  const l = ledger(d.db);
  assert.deepEqual(l.map((x) => x.kind), ["reserve", "release"]);
  assert.ok(l[0].amount_micros < 0 && l[1].amount_micros === -l[0].amount_micros, "reserved, then released once");
};
const ledger = (db: DatabaseSync) => (db.prepare(`SELECT kind, amount_micros, ref FROM ad_balance_ledger WHERE kind IN ('reserve', 'release') ORDER BY id`).all() as any[]).map((r) => ({ ...r }));

// A real RSA key for the service account (the JWT is signed)
const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
const SA = JSON.stringify({ client_email: "ads@test.iam.gserviceaccount.com", private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n` });

function env(d: ReturnType<typeof fresh>, more: Record<string, string> = {}) {
  return {
    DB: d.d1,
    FILES: d.r2 as unknown as R2Bucket,
    BETTER_AUTH_SECRET: "test-auth-secret",
    ADS: "acme,beta",
    ADS_SHARED_ACCOUNT_COMPANY: "c1",
    ADS_STRIPE_SECRET_KEY: "sk_test_bv",
    BV_FROM: "2026-01-01T00:00:00Z",
    GOOGLE_ADS_SA_JSON: SA,
    GOOGLE_ADS_LOGIN_CUSTOMER_ID: "6346555786",
    GOOGLE_ADS_CUSTOMER_ID: "6154542647",
    META_ADS_SYSTEM_TOKEN: "meta-system-token",
    // An EUR account (the conversion path); the default (the BV's) is USD
    META_ADS_ACCOUNT_ID: "act_377489783302502",
    SNAP_ADS_CLIENT_ID: "snap-client",
    SNAP_ADS_CLIENT_SECRET: "snap-secret",
    ...more
  } as any;
}

// ---------- The networks, faked ----------

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  /** The body's bytes (a multipart upload's file) */
  raw: Uint8Array;
}
/** A multipart body's fields (and files) */
const formOf = (x: Call) => new Response(x.raw, { headers: { "content-type": String(x.headers.get("content-type")) } }).formData();
let calls: Call[] = [];
const emails: any[] = [];
const stripe: { calls: { method: string; path: string; form: URLSearchParams; key: string | null }[]; refunds: any[]; cutOff?: boolean; identity?: any; docCountry?: string; card?: { fingerprint: string; funding: string }; docNumber?: string } = { calls: [], refunds: [] };
/** A Stripe-signed webhook request for the BV's endpoint */
async function stripeHook(event: unknown, secret = "whsec_bv"): Promise<Request> {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`))).toString("hex");
  return new Request("https://openpolsia.com/api/webhooks/ads-stripe", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: payload });
}
const ms: { refreshes: string[]; calls: { method: string; path: string; body: any }[] } = { refreshes: [], calls: [] };
/** A zip with one deflated file (what Microsoft's reports come as) */
function zipOf(name: string, text: string): Uint8Array {
  const data = Buffer.from(text);
  const comp = deflateRawSync(data);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(0, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26); local.writeUInt16LE(0, 28);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28);
  const cdOffset = 30 + n.length + comp.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(cdOffset, 16);
  return new Uint8Array(Buffer.concat([local, n, comp, central, n, end]));
}
let net: {
  googleSpend: number;
  googleCurrency: string;
  metaSpend: string;
  snapSpend: number;
  failMutate: boolean;
  snapRefresh: string;
  clientAccounts: boolean;
  /** Google's error code for a client account under a manager that may not make any */
  clientDenied?: string;
  googleApproval?: string;
  googleCampaignPaused?: boolean;
  msEditorial?: string;
  googleMutates: any[];
  googleTextAssets: any[];
  googleInvalid?: string;
  metaCreatives: number;
  metaAds: number;
  metaDisapproved?: string;
  /** Meta's video uploads (advideos), and each video's status: processing, ready (the default) or error */
  metaVideos: URLSearchParams[];
  metaVideoStatus: Record<string, string>;
  /** Snap's media status (default READY) */
  snapMediaStatus?: string;
  metaFailDelete?: string;
  snapMediaRefused?: string;
} = { googleSpend: 0, googleCurrency: "USD", metaSpend: "0", snapSpend: 0, failMutate: false, snapRefresh: "", clientAccounts: false, googleMutates: [], googleTextAssets: [], metaCreatives: 0, metaAds: 0, metaVideos: [], metaVideoStatus: {} };
const reset = () => {
  calls = [];
  net = { googleSpend: 0, googleCurrency: "USD", metaSpend: "0", snapSpend: 0, failMutate: false, snapRefresh: "", clientAccounts: net?.clientAccounts ?? false, googleMutates: [], googleTextAssets: [], metaCreatives: 0, metaAds: 0, metaVideos: [], metaVideoStatus: {} };
};
const SNAP_IDS = {
  account: "11111111-1111-4111-8111-111111111111",
  campaign: "22222222-2222-4222-8222-222222222222",
  squad: "33333333-3333-4333-8333-333333333333",
  media: "44444444-4444-4444-8444-444444444444",
  creative: "55555555-5555-4555-8555-555555555555",
  ad: "66666666-6666-4666-8666-666666666666",
  profile: "77777777-7777-4777-8777-777777777777"
};
const TT_IDS = { account: "7100000000000000001", campaign: "7100000000000000002", adgroup: "7100000000000000003", ad: "7100000000000000004" };
const TT0 = { currency: "USD", balance: 500, linked: true, processing: false, spend: "", denied: false, failStatus: false, transfer: "" as "" | "lost" | "refused" | "down", accounts: 1, failOff: false, failReport: false, failBalance: false, onTransfer: null as null | (() => Promise<void>) };
let tt = { ...TT0 };
/** Meta's thumbnail of a video, on its CDN */
const THUMB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7, 7]);
let snapStatus: Record<string, string> = {};

globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const raw = req.method === "GET" ? new Uint8Array() : new Uint8Array(await req.arrayBuffer());
  const body = new TextDecoder().decode(raw);
  calls.push({ method: req.method, url, headers: req.headers, body, raw });
  if (url.hostname === "oauth2.googleapis.com") {
    const f = new URLSearchParams(body);
    assert.equal(f.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, p, s] = String(f.get("assertion")).split(".");
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", kp.publicKey, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
    assert.ok(ok, "the JWT is signed with the service account's key");
    assert.equal(JSON.parse(Buffer.from(p, "base64url").toString()).scope, "https://www.googleapis.com/auth/adwords");
    return Response.json({ access_token: "g-token", expires_in: 3600 });
  }
  if (url.hostname === "googleads.googleapis.com") {
    assert.equal(req.headers.get("authorization"), "Bearer g-token");
    assert.equal(req.headers.get("login-customer-id"), "6346555786");
    assert.equal(req.headers.get("developer-token"), null, "no developer token (retired)");
    const j = body ? JSON.parse(body) : {};
    if (url.pathname === "/v26/customers/6346555786:createCustomerClient") {
      if (net.clientDenied) return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Request contains an invalid argument.", details: [{ errors: [{ errorCode: { customerError: net.clientDenied }, message: "Manager account is ineligible to create new accounts." }] }] } }, { status: 400 });
      if (!net.clientAccounts) return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message: "The caller does not have permission", details: [{ errors: [{ message: "The Google Cloud project's API access level doesn't allow this operation (Explorer)." }] }] } }, { status: 403 });
      assert.equal(j.customerClient.currencyCode, "USD");
      // A check: Google answers without a result
      if (j.validateOnly === true) return Response.json({});
      assert.match(j.customerClient.descriptiveName, /^(Acme B\.V\. \(fk:acme\)|Beta B\.V\. \(fk:beta\))$/);
      return Response.json({ resourceName: "customers/7777777777" });
    }
    if (url.pathname.endsWith("/googleAds:search")) {
      if (String(j.query).includes("FROM asset_group_asset")) return Response.json({ results: [{ assetGroupAsset: { policySummary: { approvalStatus: "DISAPPROVED", policyTopicEntries: [{ topic: "TRADEMARKS_IN_AD_TEXT" }] } } }] });
      if (String(j.query).includes("FROM asset_group")) return Response.json({ results: [{ assetGroup: { id: "95", primaryStatus: net.googleApproval === "DISAPPROVED" || net.googleCampaignPaused ? "NOT_ELIGIBLE" : "ELIGIBLE", primaryStatusReasons: [...(net.googleCampaignPaused ? ["CAMPAIGN_PAUSED"] : []), ...(net.googleApproval === "DISAPPROVED" ? ["ASSET_GROUP_DISAPPROVED"] : [])] } }] });
      if (String(j.query).includes("FROM ad_group_ad")) return Response.json({ results: [{ adGroupAd: { policySummary: { approvalStatus: net.googleApproval || "APPROVED", policyTopicEntries: net.googleApproval === "DISAPPROVED" ? [{ topic: "MISLEADING" }] : [] } } }] });
      if (String(j.query).includes("FROM customer")) return Response.json({ results: [{ customer: { currencyCode: net.googleCurrency } }] });
      return Response.json({ results: [{ metrics: { costMicros: String(net.googleSpend), impressions: "1000", clicks: "40", conversions: 2 } }] });
    }
    if (url.pathname.endsWith("/assets:mutate")) {
      // Performance Max's headlines and descriptions, made before its Mutate (never validateOnly)
      assert.equal(j.validateOnly, undefined);
      assert.ok(j.operations.every((o: any) => typeof o.create?.textAsset?.text === "string"));
      net.googleTextAssets.push(j);
      const cid = url.pathname.split("/")[3];
      return Response.json({ results: j.operations.map((_: any, i: number) => ({ resourceName: `customers/${cid}/assets/${500 + i}` })) });
    }
    if (url.pathname.endsWith("/googleAds:mutate")) {
      net.googleMutates.push(j);
      // Google doesn't count a headline made in the same request as its asset group
      if (j.mutateOperations?.some((o: any) => o.assetGroupOperation)) {
        const inline = new Set(j.mutateOperations.filter((o: any) => o.assetOperation?.create?.textAsset).map((o: any) => o.assetOperation.create.resourceName));
        if (j.mutateOperations.some((o: any) => o.assetGroupAssetOperation?.create?.fieldType === "HEADLINE" && inline.has(o.assetGroupAssetOperation.create.asset)))
          return Response.json({ error: { message: "Request contains an invalid argument.", details: [{ errors: [{ message: "Headline asset for a valid asset group is not enough." }] }] } }, { status: 400 });
      }
      if (j.validateOnly) return net.googleInvalid ? Response.json({ error: { message: "Request contains an invalid argument.", details: [{ errors: [{ message: net.googleInvalid }] }] } }, { status: 400 }) : Response.json({});
      if (j.mutateOperations?.some((o: any) => o.assetGroupOperation))
        return Response.json({ mutateOperationResponses: [{ campaignBudgetResult: { resourceName: "customers/6154542647/campaignBudgets/91" } }, { campaignResult: { resourceName: "customers/6154542647/campaigns/92" } }, { assetGroupResult: { resourceName: "customers/6154542647/assetGroups/95" } }] });
      if (net.failMutate) return Response.json({ error: { message: "Request contains an invalid argument.", details: [{ errors: [{ message: "The customer account can't be accessed because it is not yet enabled." }] }] } }, { status: 400 });
      return Response.json({
        mutateOperationResponses: [
          { campaignBudgetResult: { resourceName: "customers/6154542647/campaignBudgets/91" } },
          { campaignResult: { resourceName: "customers/6154542647/campaigns/92" } },
          { adGroupResult: { resourceName: "customers/6154542647/adGroups/93" } },
          { adGroupAdResult: { resourceName: "customers/6154542647/adGroupAds/93~94" } }
        ]
      });
    }
    if (url.pathname.endsWith("/campaigns:mutate")) return net.failMutate ? Response.json({ error: { message: "down" } }, { status: 503 }) : Response.json({ results: [{}] });
    return Response.json({ error: { message: "unknown" } }, { status: 404 });
  }
  if (url.hostname === "graph.facebook.com") {
    const p = url.pathname.replace(/^\/v\d+\.\d+\//, "");
    assert.equal(req.headers.get("authorization"), "Bearer meta-system-token");
    assert.equal(url.searchParams.get("access_token"), null, "the token never in the address");
    if (p === "act_377489783302502" && req.method === "GET") return Response.json({ currency: "EUR", account_status: 1 });
    if (p === "act_1943156289737653" && req.method === "GET") return Response.json({ currency: "USD", account_status: 1 });
    if (p === "act_377489783302502/campaigns") return Response.json({ id: "601" });
    if (p === "act_377489783302502/adsets") return Response.json({ id: "602" });
    if (p === "act_377489783302502/adimages") return Response.json({ images: { "hero.jpg": { hash: "imghash" } } });
    if (p === "act_377489783302502/advideos") {
      net.metaVideos.push(new URLSearchParams(body));
      return Response.json({ id: String(700 + net.metaVideos.length) });
    }
    if (/^70\d$/.test(p) && req.method === "GET" && url.searchParams.get("fields") === "status") {
      const st = net.metaVideoStatus[p] || "ready";
      return Response.json({ id: p, status: st === "error" ? { video_status: "error", processing_phase: { status: "error", errors: [{ code: 1363008, message: "Unsupported video codec" }] } } : { video_status: st, processing_progress: st === "ready" ? 100 : 40 } });
    }
    if (/^70\d\/thumbnails$/.test(p)) return Response.json({ data: [{ uri: "https://scontent.xx.fbcdn.net/other.jpg", is_preferred: false }, { uri: `https://scontent.xx.fbcdn.net/${p.split("/")[0]}.jpg`, is_preferred: true }] });
    if (/^70\d$/.test(p) && req.method === "DELETE") return Response.json({ success: true });
    if (p === "act_377489783302502/adcreatives") return Response.json({ id: String(603 + 10 * net.metaCreatives++) });
    if (p === "act_377489783302502/ads") return Response.json({ id: String(604 + 10 * net.metaAds++) });
    if (p === "601/insights") return Response.json({ data: [{ spend: net.metaSpend, impressions: "500", clicks: "25", actions: [{ action_type: "offsite_conversion.fb_pixel_lead", value: "3" }, { action_type: "link_click", value: "25" }] }] });
    if (/^6\d\d$/.test(p) && req.method === "GET") return Response.json({ effective_status: net.metaDisapproved === p ? "DISAPPROVED" : "ACTIVE", ...(net.metaDisapproved === p ? { ad_review_feedback: { global: { "Misleading": "The ad makes a claim it can't back." } } } : {}) });
    if (/^6\d\d$/.test(p) && req.method === "DELETE" && net.metaFailDelete === p) return Response.json({ error: { message: "Service temporarily unavailable" } }, { status: 500 });
    if (/^6\d\d$/.test(p)) return Response.json({ success: true });
    return Response.json({ error: { message: "unknown " + p } }, { status: 400 });
  }
  if (url.hostname === "scontent.xx.fbcdn.net") return new Response(THUMB, { headers: { "content-type": "image/jpeg" } });
  if (url.hostname === "accounts.snapchat.com") {
    const f = new URLSearchParams(body);
    if (f.get("grant_type") === "authorization_code") return Response.json({ access_token: "s-access", refresh_token: "snap-refresh-from-code", expires_in: 1800 });
    assert.equal(f.get("grant_type"), "refresh_token");
    net.snapRefresh = String(f.get("refresh_token"));
    return Response.json({ access_token: "s-access", expires_in: 1800 });
  }
  if (url.hostname === "adsapi.snapchat.com") {
    assert.equal(req.headers.get("authorization"), "Bearer s-access");
    const p = url.pathname.replace(/^\/v1\//, "");
    const j = body && !body.startsWith("--") ? JSON.parse(body) : {};
    if (p.endsWith("/fundingsources")) return Response.json({ fundingsources: [{ fundingsource: { id: "fs1", status: "ACTIVE" } }] });
    if (p.endsWith("/billingcenters")) return Response.json({ billingcenters: [{ billingcenter: { id: "bc1" } }] });
    if (p.endsWith("/adaccounts") && req.method === "POST") {
      assert.equal(j.adaccounts[0].agency_representing_client, true);
      return Response.json({ adaccounts: [{ sub_request_status: "SUCCESS", adaccount: { id: SNAP_IDS.account, currency: "USD" } }] });
    }
    if (p === `adaccounts/${SNAP_IDS.account}/campaigns` && req.method === "POST") return Response.json({ campaigns: [{ sub_request_status: "SUCCESS", campaign: { id: SNAP_IDS.campaign } }] });
    if (p === `campaigns/${SNAP_IDS.campaign}/adsquads` && req.method === "POST") return Response.json({ adsquads: [{ sub_request_status: "SUCCESS", adsquad: { id: SNAP_IDS.squad } }] });
    if (p === `campaigns/${SNAP_IDS.campaign}` && req.method === "GET") return Response.json({ campaigns: [{ sub_request_status: "SUCCESS", campaign: { id: SNAP_IDS.campaign, name: "x", status: snapStatus[SNAP_IDS.campaign] || "PAUSED" } }] });
    if (p === `adaccounts/${SNAP_IDS.account}/campaigns` && req.method === "PUT") {
      snapStatus[SNAP_IDS.campaign] = j.campaigns[0].status;
      assert.equal(j.campaigns[0].name, "x", "the whole object is sent back");
      return Response.json({ campaigns: [{ sub_request_status: "SUCCESS", campaign: j.campaigns[0] }] });
    }
    if (p === `campaigns/${SNAP_IDS.campaign}/stats`) return Response.json({ total_stats: [{ total_stat: { stats: { spend: net.snapSpend, impressions: 10, swipes: 2 } } }] });
    if (p === `campaigns/${SNAP_IDS.campaign}` && req.method === "DELETE") return Response.json({ request_status: "SUCCESS" });
    // Media (an image or a video), its upload (one call, or INIT, ADD each part, FINALIZE), its status; the creative and the ad
    if (p === `adaccounts/${SNAP_IDS.account}/media` && req.method === "POST") return Response.json({ media: [{ sub_request_status: "SUCCESS", media: { id: SNAP_IDS.media, type: j.media[0].type, media_status: "PENDING_UPLOAD" } }] });
    if (p === `media/${SNAP_IDS.media}/upload`) return Response.json({ request_status: "SUCCESS", result: { id: SNAP_IDS.media, media_status: "READY" } });
    if (p === `media/${SNAP_IDS.media}/multipart-upload-v2` && url.searchParams.get("action") === "INIT")
      return Response.json({ request_status: "SUCCESS", upload_id: "up1", add_path: `/us/v1/media/${SNAP_IDS.media}/multipart-upload-v2?action=ADD`, finalize_path: `/us/v1/media/${SNAP_IDS.media}/multipart-upload-v2?action=FINALIZE` });
    if (url.pathname === `/us/v1/media/${SNAP_IDS.media}/multipart-upload-v2`) return Response.json({ request_status: "SUCCESS" });
    if (p === `media/${SNAP_IDS.media}` && req.method === "GET") return Response.json({ request_status: "SUCCESS", media: [{ sub_request_status: "SUCCESS", media: { id: SNAP_IDS.media, media_status: net.snapMediaStatus || "READY" }, ...(net.snapMediaRefused ? { sub_request_status: "ERROR", sub_request_error_reason: net.snapMediaRefused } : {}) }] });
    if (p === `adaccounts/${SNAP_IDS.account}/creatives` && req.method === "POST") return Response.json({ creatives: [{ sub_request_status: "SUCCESS", creative: { id: SNAP_IDS.creative } }] });
    if (p === `adsquads/${SNAP_IDS.squad}/ads` && req.method === "POST") return Response.json({ ads: [{ sub_request_status: "SUCCESS", ad: { id: SNAP_IDS.ad } }] });
    if (p === `ads/${SNAP_IDS.ad}` && req.method === "GET") return Response.json({ ads: [{ sub_request_status: "SUCCESS", ad: { id: SNAP_IDS.ad, review_status: "PENDING_REVIEW" } }] });
    return Response.json({ request_status: "ERROR", debug_message: "unknown " + p }, { status: 400 });
  }
  if (url.hostname === "business-api.tiktok.com") {
    const p = url.pathname.replace("/open_api/v1.3/", "").replace(/\/$/, "");
    const no = (message: string, code = 40002) => Response.json({ code, message, request_id: "r", data: {} });
    const ok = (data: unknown) => Response.json({ code: 0, message: "OK", request_id: "r", data });
    if (p === "oauth2/access_token") return ok({ access_token: "tt-access", advertiser_ids: [] });
    assert.equal(req.headers.get("access-token"), "tt-access");
    const j = body.startsWith("{") ? JSON.parse(body) : {};
    const q = (k: string) => url.searchParams.get(k);
    if (p === "bc/balance/get" && tt.failBalance) return no("Internal balance words", 50002);
    if (p === "bc/balance/get") return ok({ currency: tt.currency, cash_balance: tt.balance, valid_cash_balance: tt.balance });
    if (p === "bc/advertiser/create") return ok({ advertiser_id: TT_IDS.account });
    if (p === "bc/transfer") {
      if (tt.transfer === "lost") throw new Error("connection reset");
      if (tt.transfer === "refused") return no("Insufficient balance");
      if (tt.transfer === "down") return no("System error", 50000);
      await tt.onTransfer?.();
      return ok({});
    }
    if (p === "tool/region") return ok({ region_info: [{ region_code: "NL", level: "COUNTRY", location_id: "2750405" }, { region_code: "BE", level: "COUNTRY", location_id: "2802361" }] });
    if (p === "campaign/create") return ok({ campaign_id: TT_IDS.campaign });
    if (p === "adgroup/create") return ok({ adgroup_id: TT_IDS.adgroup });
    if (p === "identity/get") return ok({ identity_list: tt.linked ? ["id-abc", "id-def"].slice(0, tt.accounts).map((identity_id) => ({ identity_id, identity_type: q("identity_type"), display_name: "Acme", available_status: "AVAILABLE" })) : [] });
    if (p === "file/video/ad/upload") return ok([{ video_id: "v10033" }]);
    if (p === "file/video/ad/info") return ok({ list: [{ video_id: "v10033", ...(tt.processing ? {} : { video_cover_url: "https://p16.tiktokcdn.example/cover.jpg" }) }] });
    if (p === "file/image/ad/upload") return ok({ image_id: "ad-site/cover1" });
    if (p === "ad/create") return ok({ ad_ids: [TT_IDS.ad] });
    if (/^(campaign|adgroup|ad)\/status\/update$/.test(p)) return (tt.failStatus && j.operation_status === "ENABLE") || (tt.failOff && j.operation_status === "DISABLE") ? no("Try again", 50000) : ok({});
    if (p === "report/integrated/get" && tt.failReport) return no("No report", 50000);
    if (p === "report/integrated/get") return ok({ list: tt.spend ? [{ dimensions: { campaign_id: "999999" }, metrics: { spend: "777" } }, { dimensions: { campaign_id: TT_IDS.campaign }, metrics: { spend: tt.spend, impressions: "1000", clicks: "20", conversion: "0" } }] : [] });
    if (p === "campaign/get") return ok({ list: [{ campaign_id: TT_IDS.campaign, operation_status: "DISABLE", secondary_status: "CAMPAIGN_STATUS_DISABLE" }] });
    if (p === "ad/get") return ok({ list: [{ ad_id: TT_IDS.ad, secondary_status: tt.denied ? "AD_STATUS_AUDIT_DENY" : "AD_STATUS_AUDIT" }] });
    return no("unknown " + p);
  }
  if (url.hostname === "login.microsoftonline.com") {
    const f = new URLSearchParams(body);
    assert.equal(f.get("scope"), "https://ads.microsoft.com/msads.manage offline_access");
    if (f.get("grant_type") === "authorization_code") return Response.json({ access_token: "m-access-0", refresh_token: "ms-refresh-1", expires_in: 1 });
    ms.refreshes.push(String(f.get("refresh_token")));
    // Microsoft rolls the refresh token on every refresh
    return Response.json({ access_token: "m-access", refresh_token: `ms-refresh-${ms.refreshes.length + 1}`, expires_in: 3600 });
  }
  if (url.hostname.endsWith(".api.bingads.microsoft.com")) {
    assert.match(String(req.headers.get("authorization")), /^Bearer m-access/);
    assert.equal(req.headers.get("DeveloperToken"), "ms-dev-token");
    assert.equal(req.headers.get("CustomerId"), "255200947");
    assert.equal(req.headers.get("CustomerAccountId"), "189418403");
    const j = body ? JSON.parse(body) : {};
    const p = url.pathname;
    ms.calls.push({ method: req.method, path: p, body: j });
    if (p.endsWith("/Account/Query")) return Response.json({ Account: { Id: "189418403", CurrencyCode: "EUR" } });
    if (p.endsWith("/GeoLocationsFileUrl/Query")) return Response.json({ FileUrl: "https://geofiles.bingads.microsoft.com/geo/locations.csv" });
    if (p.endsWith("/Campaigns") && req.method === "POST") return Response.json({ CampaignIds: ["5551"], PartialErrors: [] });
    if (p.endsWith("/CampaignCriterions")) return Response.json({ CampaignCriterionIds: ["1"], PartialErrors: [] });
    if (p.endsWith("/AdGroups")) return Response.json({ AdGroupIds: ["5552"], PartialErrors: [] });
    if (p.endsWith("/Keywords")) return Response.json({ KeywordIds: ["1", "2"], PartialErrors: [] });
    if (p.endsWith("/Ads/QueryByIds")) return Response.json({ Ads: [{ Id: "5553", EditorialStatus: net.msEditorial || "Active" }] });
    if (p.endsWith("/Ads")) return Response.json({ AdIds: ["5553"], PartialErrors: [] });
    if (p.endsWith("/Campaigns") && (req.method === "PUT" || req.method === "DELETE")) return Response.json({ PartialErrors: [] });
    if (p.endsWith("/GenerateReport/Submit")) return Response.json({ ReportRequestId: "r1" });
    if (p.endsWith("/GenerateReport/Poll")) return Response.json({ ReportRequestStatus: { Status: "Success", ReportDownloadUrl: "https://bingadsreports.blob.core.windows.net/r1.zip" } });
    return Response.json({ PartialErrors: [{ Message: "unknown " + p }] }, { status: 400 });
  }
  if (url.hostname === "geofiles.bingads.microsoft.com") {
    return new Response('Location Id,Bing Display Name,Location Type,Replaces,Status,AdWords Location Id\n190,United States,Country,,Active,2840\n160,Netherlands,Country,,Active,2528\n9999,"Amsterdam|Noord-Holland|Netherlands",City,,Active,1010543\n');
  }
  if (url.hostname === "bingadsreports.blob.core.windows.net") return new Response(zipOf("report.csv", `\uFEFF"CampaignId","Spend","Impressions","Clicks","Conversions"\n"5551","12.50","300","9","1"\n`));
  if (url.hostname === "api.stripe.com") {
    assert.equal(req.headers.get("authorization"), "Bearer sk_test_bv");
    assert.equal(req.headers.get("stripe-version"), "2025-03-31.basil");
    const f = new URLSearchParams(req.method === "POST" ? body : url.search.slice(1));
    stripe.calls.push({ method: req.method, path: url.pathname, form: f, key: req.headers.get("idempotency-key") });
    const p = url.pathname;
    if (p === "/v1/identity/verification_sessions") return Response.json({ id: "vs_1", url: "https://verify.stripe.com/x" });
    if (p === "/v1/identity/verification_sessions/vs_1") return Response.json({ id: "vs_1", status: "verified", verified_outputs: stripe.identity, last_verification_report: { document: { issuing_country: stripe.docCountry || "NL", ...(stripe.docNumber ? { number: stripe.docNumber } : {}) } } });
    if (p === "/v1/identity/verification_sessions/vs_1/redact") return Response.json({ id: "vs_1", redaction: { status: "processing" } });
    if (p === "/v1/checkout/sessions") return Response.json({ id: `cs_${stripe.calls.length}`, url: "https://checkout.stripe.com/c/pay/x" });
    if (p === "/v1/refunds" && req.method === "POST") {
      const r = { id: `re_${stripe.refunds.length + 1}`, amount: Number(f.get("amount")), payment_intent: f.get("payment_intent"), status: "succeeded", metadata: { ads_pending: f.get("metadata[ads_pending]") } };
      stripe.refunds.push(r);
      // A worker cut off after Stripe took the refund (the answer never arrives)
      if (stripe.cutOff) throw new Error("network lost");
      return Response.json(r);
    }
    if (p === "/v1/refunds" && req.method === "GET") return Response.json({ data: stripe.refunds.filter((r) => !url.searchParams.get("payment_intent") || r.payment_intent === url.searchParams.get("payment_intent")) });
    if (p.startsWith("/v1/payment_intents/")) return Response.json({ id: p.split("/").pop(), metadata: p.includes("ads") ? { ads_topup: "1" } : {}, latest_charge: { id: "ch_x", payment_method_details: { type: "card", card: stripe.card || { fingerprint: "fp_test", funding: "credit" } } } });
    return Response.json({ error: { message: "unknown " + p } }, { status: 400 });
  }
  if (url.hostname === "api.resend.com") {
    emails.push(JSON.parse(body));
    return Response.json({ id: "em_1" });
  }
  throw new Error("no internet in tests: " + url.hostname);
}) as typeof fetch;

const googleDraft = {
  network: "google",
  name: "Invoices NL",
  countries: ["nl", "BE"],
  landingUrl: "https://acme.example/invoices",
  headlines: ["Invoice App for Freelancers", "Get Paid in 2 Days", "Start Free Today"],
  descriptions: ["Send invoices in a minute and get paid by card.", "Free to start. No card needed."],
  keywords: ["invoice app freelancer", "send invoice online"],
  dailyBudgetUsd: 10,
  totalCapUsd: 110,
  // Search (Performance Max, the default for small budgets, is tested apart)
  automated: false,
  notRestricted: true
};
const company = { id: "c1", slug: "acme" };

async function approved(e: any, input: Record<string, unknown> = googleDraft, opts: { click?: boolean; company?: { id: string; slug: string } } = {}) {
  const d = await draftCampaign(e, opts.company || company, input);
  assert.ok(d.ok, (d as any).error);
  const row = (d as any).row;
  e.DB.prepare(`UPDATE ad_campaign SET status = 'proposed', card_id = 'card1' WHERE id = ?`).bind(row.id).runNow();
  // The founder's click on the confirm page with the declarations ticked (ads-approval.ts)
  if (opts.click !== false) e.DB.prepare(`INSERT INTO ad_approval (campaign_id, spec_hash, company_id, user_id, declarations, consumer, created_at) VALUES (?, ?, ?, (SELECT user_id FROM "company" WHERE id = ?), '[]', 0, ?)`).bind(row.id, row.spec_hash, row.company_id, row.company_id, new Date().toISOString()).runNow();
    e.DB.prepare(`UPDATE ad_approval SET emailed_at = created_at WHERE campaign_id = ?`).bind(row.id).runNow();
  return row;
}

// ---------- Drafting ----------

await test("a draft with the owner's details of another company: the owner hears whose, a member doesn't", async () => {
  const d = fresh();
  const at = new Date().toISOString();
  d.db.exec(`DELETE FROM company_identity;
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c8', 'u1', 'Other Shop', 'other-shop', 'manual', '${at}', 1);
    INSERT INTO company_identity (company_id, name, organization, email, country, updated_at) SELECT 'c8', 'Ada Lovelace', 'Hidden B.V.', email, 'NL', '${at}' FROM "user" WHERE id = 'u1'`);
  const draft = async (role: string) => JSON.stringify(await (adsTools({ env: env(d), db: (env(d) as any).DB, companyId: "c1", companySlug: company.slug, sql: { exec: () => [] }, apps: { knownOwnDomains: () => ({ site: { production: "acme.example" } }), sitesDomain: () => undefined }, mcp: { role } } as any).adCampaign as any).execute({ action: "draft", ...googleDraft }));
  assert.match(await draft("owner"), /The advertiser is Hidden B\.V\., the same as Other Shop/);
  const seen = await draft("member");
  assert.match(seen, /comes from the owner's details/);
  assert.doesNotMatch(seen, /Hidden|Other Shop|Lovelace/);
});

await test("draft: the restricted list attested, the company's identity, each network's text rules, budgets and dates", async () => {
  reset();
  const d = fresh();
  const e = env(d);
  const no = async (input: Record<string, unknown>, re: RegExp) => {
    const r = await draftCampaign(e, company, input);
    assert.equal(r.ok, false);
    assert.match((r as any).error, re);
  };
  await no({ ...googleDraft, notRestricted: undefined }, /notRestricted: true.*political.*gambling.*dating and escort/);
  await no({ ...googleDraft, network: "x" }, /network: one of/);
  await no({ ...googleDraft, network: "tiktok" }, /TikTok isn't available: not available yet/);
  await no({ ...googleDraft, network: "microsoft" }, /Microsoft Advertising isn't available/);
  await no({ ...googleDraft, headlines: ["One", "Two"] }, /headlines: 3 to 15 lines of at most 30/);
  await no({ ...googleDraft, headlines: ["A headline that is far too long for Google", "b", "c"] }, /at most 30/);
  await no({ ...googleDraft, keywords: [] }, /keywords: 1 to 50/);
  await no({ ...googleDraft, landingUrl: "http://acme.example" }, /landingUrl: an https address/);
  await no({ ...googleDraft, countries: ["Netherlands"] }, /countries/);
  await no({ ...googleDraft, dailyBudgetUsd: 500 }, /dailyBudgetUsd/);
  await no({ ...googleDraft, totalCapUsd: 10.5 }, /must cover at least one day/);
  await no({ ...googleDraft, totalCapUsd: 5000 }, /totalCapUsd/);
  await no({ ...googleDraft, startDate: "2020-01-01" }, /startDate and endDate/);
  await no({ ...googleDraft, network: "meta", headlines: ["Hi"], descriptions: ["Text"] }, /images: 1 to 3 images for Meta/);
  await no({ ...googleDraft, network: "meta", headlines: ["Hi"], descriptions: ["Text"], image: "ads/none.jpg" }, /No image ads\/none.jpg in the company.s files or documents/);
  // An uploaded .jpg is a document: read in the company's DO
  const docs = { ...e, adsDocs: (p: string) => (p === "brand/hero.jpg" ? { contentType: "image/jpeg", base64: Buffer.from([0xff, 0xd8, 0xff, 1]).toString("base64") } : null) };
  const fromDoc = await draftCampaign(docs, company, { ...googleDraft, network: "meta", headlines: ["Hi"], descriptions: ["Text"], keywords: undefined, image: "brand/hero.jpg" });
  assert.ok(fromDoc.ok, (fromDoc as any).error);
  assert.match(JSON.parse((fromDoc as any).row.spec).images[0].sha256, /^[0-9a-f]{64}$/);
  e.DB.prepare(`DELETE FROM ad_campaign`).bind().runNow();
  // No identity: no ads (DSA: whose ad it is)
  d.db.exec(`DELETE FROM company_identity`);
  await no(googleDraft, /identity first/);
  d.db.exec(`INSERT INTO company_identity (company_id, organization, country, updated_at) VALUES ('c1', 'Acme B.V.', 'NL', 'x')`);
  const ok = await draftCampaign(e, company, googleDraft);
  assert.ok(ok.ok);
  const spec = JSON.parse((ok as any).row.spec);
  assert.deepEqual(spec.countries, ["NL", "BE"]);
  assert.equal(spec.advertiser, "Acme B.V.");
  assert.equal((ok as any).row.fee_bps, ADS_FEE_BPS);
  assert.equal(ADS_FEE_BPS, 1000, "10% on network spend");
  // A change makes a new hash; a proposed campaign changed is a draft again
  const id = (ok as any).row.id;
  e.DB.prepare(`UPDATE ad_campaign SET status = 'proposed', card_id = 'k' WHERE id = ?`).bind(id).runNow();
  const ch = await draftCampaign(e, company, { name: "Invoices NL 2" }, id);
  assert.ok(ch.ok);
  assert.equal((ch as any).row.status, "draft");
  assert.notEqual((ch as any).row.spec_hash, (ok as any).row.spec_hash);
  assert.equal(calls.length, 0, "drafting calls no network");
});

// ---------- Google: an account per company ----------

await test("Google: a client account per company under our manager when the access level allows it (campaigns in it); GOOGLE_ADS_PER_COMPANY 0 uses the shared account", async () => {
  reset();
  net.clientAccounts = true;
  const d = fresh(500);
  const e = env(d);
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(JSON.parse(c.ext).account, "7777777777");
  assert.ok(calls.some((x) => x.url.pathname === "/v26/customers/7777777777/googleAds:mutate"));
  assert.deepEqual({ ...(d.db.prepare(`SELECT external_id, shared FROM ad_account WHERE company_id = 'c1'`).get() as any) }, { external_id: "7777777777", shared: 0 });
  await stopCampaign(e, c, "founder");
  reset();
  const d2 = fresh(500);
  const e2 = env(d2, { GOOGLE_ADS_PER_COMPANY: "0" });
  const r2 = await approved(e2);
  await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  assert.ok(!calls.some((x) => x.url.pathname.endsWith(":createCustomerClient")));
  assert.equal(JSON.parse((await getCampaign(e2.DB, "c1", r2.id))!.ext).account, "6154542647");
  net.clientAccounts = false;
});

await test("Google: the admin's account check sends the adapter's request with validateOnly always on, gives Google's answer or error code, and never touches the database", async () => {
  reset();
  net.clientAccounts = true;
  const d = fresh(500);
  const e = env(d);
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const real = JSON.parse(calls.find((x) => x.url.pathname.endsWith(":createCustomerClient"))!.body);
  assert.ok(!("validateOnly" in real), "a launch makes the account");
  // Any use of the database fails the check
  const noDb = { ...e, DB: new Proxy({}, { get: () => assert.fail("the check used the database") }) };
  const url = new URL("https://openpolsia.com/admin/api/ads/campaign");
  const check = async (more: Record<string, unknown> = {}, on: any = noDb) => {
    calls = [];
    const res = (await handleAdsAdmin(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "google-account-check", ...more }) }), on, url, { userId: "u1", label: "token:t1" }))!;
    const text = await res.text();
    assert.doesNotMatch(text, /g-token|PRIVATE KEY|client_email/, "no secrets in the answer");
    return { status: res.status, body: JSON.parse(text), sent: calls.filter((x) => x.url.hostname === "googleads.googleapis.com") };
  };
  // Also when the caller asks otherwise: nothing of the body is used
  for (const more of [{}, { validateOnly: false, validate_only: false, company: "acme", customerClient: { descriptiveName: "x" } }]) {
    const ok = await check(more);
    assert.deepEqual(ok.body, { validateOnly: true, manager: "6346555786", allowed: true, answer: {} });
    assert.equal(ok.sent.length, 1);
    assert.equal(ok.sent[0].url.pathname, "/v26/customers/6346555786:createCustomerClient");
    const { validateOnly, ...sent } = JSON.parse(ok.sent[0].body);
    assert.equal(validateOnly, true);
    assert.deepEqual(sent, { customerClient: { ...real.customerClient, descriptiveName: "Account check (fk:account-check)" } }, "the adapter's request");
  }
  net.clientDenied = "CREATION_DENIED_INELIGIBLE_MCC";
  const no = await check();
  assert.deepEqual(no.body, { validateOnly: true, manager: "6346555786", allowed: false, status: 400, codes: ["customerError.CREATION_DENIED_INELIGIBLE_MCC"], error: "Google Ads: Manager account is ineligible to create new accounts." });
  assert.equal(no.sent.length, 1);
  // Another error says nothing about it: neither yes nor no
  net.clientDenied = "INTERNAL_ERROR";
  assert.equal((await check()).body.allowed, null);
  net.clientDenied = undefined;
  // Without the keys: nothing sent
  const off = await check({}, { ...noDb, GOOGLE_ADS_SA_JSON: "" });
  assert.equal(off.status, 400);
  assert.equal(off.sent.length, 0);
  net.clientAccounts = false;
});

// ---------- The card ----------

await test("the card is link-only and owner-only; its action approves exactly what it said, a changed campaign is refused, a rejection makes it a draft", async () => {
  reset();
  const d = fresh();
  const e = env(d);
  assert.ok(LINK_ONLY_ACTIONS.includes(ADS_CAMPAIGN_ACTION));
  const row = await approved(e);
  const actions = adsCardActions({ env: e, companyId: async () => "c1" });
  const bad = await actions[ADS_CAMPAIGN_ACTION]({ _campaign: row.id, _hash: "other" });
  assert.match((bad as any).error, /changed after this card was made/);
  assert.equal((bad as any).close, true);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "proposed");
  // Another company's campaign id: not found
  const other = await adsCardActions({ env: e, companyId: async () => "c2" })[ADS_CAMPAIGN_ACTION]({ _campaign: row.id, _hash: row.spec_hash });
  assert.match((other as any).error, /doesn't exist/);
  await actions[ADS_CAMPAIGN_ACTION + CARD_REJECTED]({ _campaign: row.id, _hash: row.spec_hash });
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "draft");
  assert.equal(toolRole("adCampaign", { action: "draft" }), "member");
  assert.equal(toolRole("adCampaign", { action: "propose" }), "owner");
  assert.equal(toolRole("adCampaign", { action: "launch" }), "owner");
  assert.equal(toolRole("ads", {}), "member");
  assert.equal(toolRole("ads", { action: "report" }), "member");
  assert.equal(toolRole("ads", { action: "stop" }), "admin");
  assert.equal(toolRole("ads", { action: "resume" }), "owner");
  assert.ok(toolNames().includes("ads") && toolNames().includes("adCampaign"));
});

// ---------- Google: launch paused (ADS_LIVE off), reservation, stop, release ----------

await test("Google, ADS_LIVE off: approval reserves the total cap, makes the campaign PAUSED in the shared account (EU political field, countries, keywords), waits; stop releases it all and removes it", async () => {
  reset();
  const d = fresh(500);
  const e = env(d);
  const row = await approved(e);
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /paused, \$110\.00 set aside from your balance.*go live once we enable them/);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused");
  assert.equal(c.pause_reason, "waiting");
  assert.equal(c.live, 0);
  assert.equal(c.reserved_micros, 110_000_000);
  assert.equal(balance(d.db), 390);
  const ext = JSON.parse(c.ext);
  assert.deepEqual(ext, { account: "6154542647", campaign: "92", budget: "91", adGroup: "93", ad: "94" });
  const mutate = calls.find((x) => x.url.pathname.endsWith("/googleAds:mutate"))!;
  assert.equal(mutate.url.pathname, "/v26/customers/6154542647/googleAds:mutate");
  const ops = JSON.parse(mutate.body).mutateOperations;
  const camp = ops.find((o: any) => o.campaignOperation).campaignOperation.create;
  assert.equal(camp.status, "PAUSED");
  assert.equal(camp.containsEuPoliticalAdvertising, "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
  assert.match(camp.name, /^fk:acme Invoices NL adc_/);
  assert.equal(ops.find((o: any) => o.campaignBudgetOperation).campaignBudgetOperation.create.amountMicros, "10000000");
  assert.deepEqual(ops.filter((o: any) => o.campaignCriterionOperation).map((o: any) => o.campaignCriterionOperation.create.location.geoTargetConstant), ["geoTargetConstants/2528", "geoTargetConstants/2056"]);
  assert.equal(ops.filter((o: any) => o.adGroupCriterionOperation).length, 2);
  assert.ok(!calls.some((x) => x.url.pathname.endsWith("/campaigns:mutate")), "never switched on");
  assert.equal((d.db.prepare(`SELECT external_id, shared FROM ad_account WHERE company_id = 'c1'`).get() as any).shared, 1, "Explorer access refused a client account: the shared one");
  assert.equal(calls.filter((x) => x.url.pathname.endsWith(":createCustomerClient")).length, 1);
  // Resume refused while ads aren't live
  assert.match(((await resumeCampaign(e, c)) as any).error, /Ads aren't live yet/);
  // Stop: never ran, so closed at once, all of it back, removed at Google
  const s = await stopCampaign(e, c, "founder");
  assert.ok(s.ok);
  assert.equal((s as any).row.status, "closed");
  assert.equal(balance(d.db), 500);
  assert.deepEqual(ledger(d.db).map((l) => [l.amount_micros, l.ref]), [[-110_000_000, `reserve:${row.id}`], [110_000_000, `release:${row.id}`]]);
  const rm = calls.filter((x) => x.url.pathname.endsWith("/campaigns:mutate")).map((x) => JSON.parse(x.body).operations[0]);
  assert.deepEqual(rm.at(-1), { remove: "customers/6154542647/campaigns/92" });
});

await test("the wallet short: nothing reserved or made, approved with the reason; launch again once there is credit", async () => {
  reset();
  const d = fresh(50);
  const e = env(d);
  const row = await approved(e);
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /Approved\. It didn't launch yet: The balance has \$0\.00 that can pay for ads, and this campaign needs \$60\.00/);
  assert.equal(calls.filter((x) => x.url.hostname === "googleads.googleapis.com").length, 0);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "approved");
  assert.equal(c.reserved_micros, 0);
  assert.equal(balance(d.db), 50);
  d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'topup', 100000000, 'topup:cs_2', ?)`).run(new Date(Date.now() - 10 * DAY).toISOString());
  const again = await launchCampaign(e, "c1", row.id);
  assert.ok(again.ok);
  assert.equal(balance(d.db), 40);
  // A free company (no plan): refused before money
  const free = await draftCampaign(env(d, { ADS: "1" }), { id: "c2", slug: "free" }, googleDraft);
  assert.equal(free.ok, false, "no identity, no ads");
});

await test("a network that refuses keeps the reservation once, a retry goes on; an interrupted launch is approved again by the tick; stopping an approved one gives the money back", async () => {
  reset();
  const d = fresh(500);
  const e = env(d);
  const row = await approved(e);
  net.failMutate = true;
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /not yet enabled/);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "approved");
  assert.equal(c.reserved_micros, 110_000_000);
  assert.equal(balance(d.db), 390);
  // Retry: reserved once (no second ledger row)
  const r2 = await launchCampaign(e, "c1", row.id);
  assert.equal(r2.ok, false);
  assert.equal(ledger(d.db).length, 1);
  // Interrupted (status launching for long): the tick sets it back
  d.db.prepare(`UPDATE ad_campaign SET status = 'launching', updated_at = ? WHERE id = ?`).run(new Date(Date.now() - 20 * 60_000).toISOString(), row.id);
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "approved");
  assert.match(c.last_error || "", /interrupted/);
  // Given up: stop gives it all back
  const s = await stopCampaign(e, c, "founder");
  assert.ok(s.ok);
  assert.equal((s as any).row.status, "closed");
  assert.equal(balance(d.db), 500);
});

await test("the company deleted while the network refuses the stop, then restored before the next tick: the tick still stops the campaign", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  net.failMutate = true;
  assert.equal(await endCompanyAds(e, "c1", "company deleted"), 1);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, c.live], ["stopped", "ended", 1]);
  assert.match((campaignView(c) as any).stillOn, /may still run/);
  // As a restore does (company-trash.ts)
  d.db.exec(`UPDATE ad_profile SET ended_at = NULL, ended_reason = NULL`);
  net.failMutate = false;
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, "stillOn" in campaignView(c)], ["stopped", "ended", false]);
  const ops = calls.filter((x) => x.url.pathname.endsWith("/campaigns:mutate")).map((x) => JSON.parse(x.body).operations[0]);
  assert.equal(ops.at(-1).update.status, "PAUSED");
});

// ---------- Live: on, numbers, fee, cap, kill switch, close ----------

await test("ADS_LIVE on: switched on; the tick reads the cost and charges network spend + 10% of the reservation; the cap stops it early; closed after the settle wait with the rest back", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "active");
  assert.equal(c.live, 1);
  const on = calls.filter((x) => x.url.pathname.endsWith("/campaigns:mutate")).map((x) => JSON.parse(x.body).operations[0]);
  assert.equal(on[0].update.status, "ENABLED");
  // Spend over many days here (the overspend stop has its own test): today's start well above
  const manyDays = () => d.db.exec(`UPDATE ad_campaign SET spend_day = '${new Date().toISOString().slice(0, 10)}', spend_day_start_micros = 10000000000 WHERE id = '${row.id}'`);
  manyDays();
  net.googleSpend = 20_000_000;
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.spent_micros, 20_000_000);
  assert.equal(c.charged_micros, 22_000_000);
  assert.equal(c.clicks, 40);
  const rep = await adsReport(e, "c1", row.id);
  assert.deepEqual(rep.totals.networkCostUsd, 20);
  assert.deepEqual(rep.totals.feeUsd, 2);
  assert.equal((rep.campaigns[0] as any).networkAccountId, "6154542647", "the customer gets their account id (Google's third-party policy)");
  // Near the cap (110 reserved; stops 6 hours of the $11 day early): 97/1.1 at the network
  net.googleSpend = 98_000_000;
  manyDays();
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "stopped");
  assert.equal(c.pause_reason, "cap");
  // Late numbers past the reservation: the founder pays at most the cap
  net.googleSpend = 105_000_000;
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "stopped", "waits for the numbers to settle");
  assert.equal(c.charged_micros, 110_000_000);
  assert.equal(c.overage_micros, 5_500_000);
  await adsTick(e, Date.now() + (ADS.settleDays + 1) * DAY);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "closed");
  assert.equal(balance(d.db), 390, "the whole cap used, nothing back, never more");
});

await test("the kill switch and ADS_LIVE off pause running campaigns; a new wallet's credit isn't live for its first days; a wallet below zero pauses", async () => {
  reset();
  const d = fresh(500, 1);
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused", "credit 1 day old: not live yet");
  assert.match(((await resumeCampaign(e, c)) as any).error, /Money added in the last 3 days/);
  d.db.exec(`UPDATE ad_balance_ledger SET created_at = '2026-01-01T00:00:00.000Z' WHERE kind = 'topup'`);
  assert.ok((await resumeCampaign(e, c)).ok);
  await adsTick(env(d, { ADS_LIVE: "1", ADS_KILL: "1" }));
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused");
  assert.equal(c.pause_reason, "kill");
  assert.match(((await resumeCampaign(env(d, { ADS_LIVE: "1", ADS_KILL: "1" }), c)) as any).error, /switched off/);
  assert.match(((await launchCampaign(env(d, { ADS_KILL: "1" }), "c1", c.id)) as any).error, /It is paused/);
  assert.ok((await resumeCampaign(e, c)).ok);
  await adsTick(env(d));
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.pause_reason, "waiting", "ADS_LIVE turned off: paused");
  assert.ok((await resumeCampaign(e, c)).ok);
  d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'dispute', -900000000, 'dispute:x', '2026-12-01')`);
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.pause_reason, "wallet");
  assert.match(((await resumeCampaign(e, c)) as any).error, /below zero/);
  assert.ok((await pauseCampaign(e, c, "founder")).ok);
});

// ---------- Meta: EUR account, DSA fields, the Page ----------

await test("Meta: our EUR account at a fixed rate (budgets in EUR cents, spend back in dollars), the DSA fields, no ad without our Page; with a Page the image, creative and ad", async () => {
  reset();
  const d = fresh(500);
  setRatesForTests({ USD: 1.25 });
  const metaDraft = { ...googleDraft, automated: undefined, network: "meta", headlines: ["Your first invoice in 5 minutes"], descriptions: ["Chasing payments again? Try it free."], keywords: undefined, image: "ads/hero.jpg" };
  const e = env(d);
  const row = await approved(e, metaDraft);
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /set aside/);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.match(c.last_error || "", /waits for our Facebook Page/);
  const adset = new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/adsets"))!.body);
  assert.equal(adset.get("daily_budget"), "800", "$10 at 1.25 dollars a euro: 8 euros");
  assert.equal(adset.get("dsa_beneficiary"), "Acme B.V.");
  assert.equal(adset.get("dsa_payor"), "Wilmake B.V.");
  assert.equal(adset.get("status"), "PAUSED");
  assert.deepEqual(JSON.parse(adset.get("targeting")!).geo_locations.countries, ["NL", "BE"]);
  assert.equal(JSON.parse(adset.get("targeting")!).targeting_automation.advantage_audience, 1, "Advantage+ audience by default at $10 a day");
  assert.equal(JSON.parse(adset.get("targeting")!).age_min, 18);
  const camp = new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/campaigns"))!.body);
  assert.equal(camp.get("objective"), "OUTCOME_TRAFFIC");
  assert.equal(camp.get("special_ad_categories"), "[]");
  assert.equal(camp.get("status"), "PAUSED");
  assert.ok(!calls.some((x) => x.url.pathname.endsWith("/ads")));
  // With ADS_LIVE on it still can't run without its ad
  assert.match(((await resumeCampaign(env(d, { ADS_LIVE: "1" }), c)) as any).error, /ad isn't made yet/);
  // Numbers: 40 euros spent is 50 dollars, plus 10%
  net.metaSpend = "40.00";
  d.db.prepare(`UPDATE ad_campaign SET live = 1 WHERE id = ?`).run(row.id);
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.spent_micros, 50_000_000);
  assert.equal(c.charged_micros, 55_000_000);
  assert.equal(c.conversions, 3);
  // With our Page: the rest is made, PAUSED
  reset();
  const d2 = fresh(500);
  const e2 = env(d2, { META_ADS_PAGE_ID: "999" });
  const r2 = await approved(e2, metaDraft);
  await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  const c2 = (await getCampaign(e2.DB, "c1", r2.id))!;
  assert.deepEqual(JSON.parse(c2.ext), { account: "act_377489783302502", campaign: "601", adset: "602", creative: "603", ad: "604" });
  // The default account (the BV's) is in dollars: its currency is read from Meta, not assumed
  assert.deepEqual(await NETWORKS.meta.account({ ...e2, META_ADS_ACCOUNT_ID: "" }, { id: "c1", slug: "acme", name: "Acme", user_id: "u1", advertiser: "Acme B.V.", country: "NL" } as any), { externalId: "act_1943156289737653", shared: true, currency: "USD" });
  const creative = JSON.parse(new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/adcreatives"))!.body).get("object_story_spec")!);
  assert.equal(creative.page_id, "999");
  assert.equal(creative.link_data.image_hash, "imghash");
  assert.equal(new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/ads"))!.body).get("status"), "PAUSED");
  setRatesForTests(null);
});

// ---------- The networks' AI: Google Performance Max, Meta Advantage+, variations ----------

/** A PNG's first bytes: enough for its size (the IHDR) */
function png(w: number, h: number): Uint8Array {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return new Uint8Array(b);
}
const pmaxDraft = {
  ...googleDraft,
  automated: undefined,
  longHeadlines: ["Send an invoice in a minute and get paid by card or iDEAL"],
  images: ["ads/wide.png", "ads/square.png"],
  logo: "ads/logo.png"
};
function pmaxFiles(d: ReturnType<typeof fresh>) {
  d.r2.objects.set("c1/files/ads/wide.png", { bytes: png(1200, 628), contentType: "image/png" });
  d.r2.objects.set("c1/files/ads/square.png", { bytes: png(1200, 1200), contentType: "image/png" });
  d.r2.objects.set("c1/files/ads/logo.png", { bytes: png(512, 512), contentType: "image/png" });
  d.r2.objects.set("c1/files/ads/story.png", { bytes: png(1080, 1920), contentType: "image/png" });
  d.r2.objects.set("c1/files/ads/tiny.png", { bytes: png(200, 200), contentType: "image/png" });
}

await test("Google: Performance Max by default for small budgets (images landscape and square, a logo, long headlines, a short description); Search on keywords above $50 a day or with automated false", async () => {
  reset();
  const d = fresh(500);
  pmaxFiles(d);
  const e = env(d);
  const no = async (input: Record<string, unknown>, re: RegExp) => {
    const r = await draftCampaign(e, company, input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.match((r as any).error, re);
  };
  // The default at $10 a day: Performance Max, which needs its images
  await no({ ...googleDraft, automated: undefined }, /Google Performance Max \(the default up to \$50 a day: Google's AI picks who sees it\) needs images: a landscape .* a square logo, and 1 to 5 long headlines.*Or automated: false for a Search campaign/);
  await no({ ...pmaxDraft, images: ["ads/wide.png", "ads/story.png"] }, /ads\/story.png is 1080x1920; Performance Max takes landscape/);
  await no({ ...pmaxDraft, images: ["ads/wide.png", "ads/tiny.png"] }, /ads\/tiny.png is 200x200/);
  await no({ ...pmaxDraft, images: ["ads/wide.png", "ads/wide.png"] }, /images: a landscape/);
  await no({ ...pmaxDraft, images: ["ads/wide.png", "ads/hero.jpg"] }, /hero.jpg is not readable/);
  await no({ ...pmaxDraft, logo: undefined }, /logo: the business's square logo/);
  await no({ ...pmaxDraft, logo: "ads/wide.png" }, /logo: square, at least 128x128/);
  await no({ ...pmaxDraft, longHeadlines: undefined }, /longHeadlines: 1 to 5 lines of at most 90/);
  await no({ ...pmaxDraft, descriptions: ["A description that is longer than sixty characters, as some are.", "Another description that is longer than sixty characters too."] }, /descriptions: one of at most 60 characters/);
  // Search has no images
  await no({ ...googleDraft, images: ["ads/wide.png"] }, /images: none for Google Ads/);
  // Keywords are optional search themes
  const ok = await draftCampaign(e, company, { ...pmaxDraft, keywords: undefined });
  assert.ok(ok.ok, (ok as any).error);
  const spec = JSON.parse((ok as any).row.spec);
  assert.equal(spec.automated, true);
  assert.deepEqual(spec.images.map((i: any) => [i.path, i.width, i.height]), [["ads/wide.png", 1200, 628], ["ads/square.png", 1200, 1200]]);
  assert.equal(spec.logo.width, 512);
  assert.equal(spec.businessName, "Acme");
  const view = (await import("../src/capabilities/ads/ads")).campaignView((ok as any).row);
  assert.equal(view.format, "Performance Max");
  const card = Object.fromEntries((await import("../src/capabilities/ads/ads")).cardLines((ok as any).row));
  assert.match(card.Format, /Google Performance Max: Google picks who sees it and where.*may make a short video of them, on this landing page only/);
  assert.match(card.Logo, /ads\/logo.png/);
  const themed = Object.fromEntries((await import("../src/capabilities/ads/ads")).cardLines({ ...(ok as any).row, spec: JSON.stringify({ ...spec, keywords: ["invoice app"] }) }));
  assert.equal(themed.Keywords, undefined);
  assert.equal(themed["Search themes"], "invoice app (a hint for Google, not a limit)");
  assert.match(card["Image 2"], /ads\/square.png \(1200x1200\)/);
  // Above $50 a day the default is Search; asked for, Performance Max at any budget
  const big = await draftCampaign(e, company, { ...googleDraft, automated: undefined, dailyBudgetUsd: 60, totalCapUsd: 600 });
  assert.ok(big.ok, (big as any).error);
  assert.equal(JSON.parse((big as any).row.spec).automated, false);
  assert.equal((await import("../src/capabilities/ads/ads")).campaignView((big as any).row).format, "Search");
  const bigPmax = await draftCampaign(e, company, { ...pmaxDraft, automated: true, dailyBudgetUsd: 60, totalCapUsd: 600 });
  assert.ok(bigPmax.ok, (bigPmax as any).error);
  assert.equal(calls.length, 0, "drafting calls no network");
});

await test("Google Performance Max: one atomic Mutate, everything PAUSED, Maximize conversions, Google's own text, landing pages and image edits opted out, the approved assets linked, keywords as search themes; headlines and descriptions made just before; validate makes only those text assets; review reads the asset group", async () => {
  reset();
  const d = fresh(500);
  pmaxFiles(d);
  const e = env(d);
  const row = await approved(e, pmaxDraft);
  // The network checks it first (validateOnly): nothing made, nothing reserved
  const { validateCampaign } = await import("../src/capabilities/ads/ads");
  assert.deepEqual(await validateCampaign(e, row), { ok: true });
  assert.equal(net.googleMutates.length, 1);
  assert.equal(net.googleMutates[0].validateOnly, true);
  // Its headlines and descriptions made first, in a request of their own (they never serve alone)
  assert.equal(net.googleTextAssets.length, 1);
  assert.deepEqual(net.googleTextAssets[0].operations.map((o: any) => o.create.textAsset.text).sort(), [
    "Free to start. No card needed.",
    "Get Paid in 2 Days",
    "Invoice App for Freelancers",
    "Send invoices in a minute and get paid by card.",
    "Start Free Today"
  ]);
  net.googleInvalid = "Asset group needs a square image.";
  assert.deepEqual(await validateCampaign(e, row), { ok: false, error: "Google Ads: Asset group needs a square image." });
  net.googleInvalid = undefined;
  assert.equal(ledger(d.db).length, 0);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "proposed");
  net.googleMutates = [];
  net.googleTextAssets = [];
  // Approved: reserved, made PAUSED, waits (ADS_LIVE off)
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /set aside/);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused");
  assert.equal(c.pause_reason, "waiting");
  assert.deepEqual(JSON.parse(c.ext), { account: "6154542647", campaign: "92", budget: "91", assetGroup: "95", ad: "95" });
  assert.equal(net.googleMutates.length, 1, "one atomic request");
  assert.equal(net.googleTextAssets.length, 1, "the headlines and descriptions made just before");
  const premade = new Map<string, string>(net.googleTextAssets[0].operations.map((o: any, i: number) => [`customers/6154542647/assets/${500 + i}`, o.create.textAsset.text]));
  const ops: any[] = net.googleMutates[0].mutateOperations;
  assert.equal(net.googleMutates[0].validateOnly, undefined);
  const camp = ops.find((o) => o.campaignOperation).campaignOperation.create;
  assert.equal(camp.advertisingChannelType, "PERFORMANCE_MAX");
  assert.equal(camp.status, "PAUSED");
  assert.deepEqual(camp.maximizeConversions, {});
  assert.equal(camp.targetSpend, undefined);
  assert.equal(camp.networkSettings, undefined);
  assert.equal(camp.brandGuidelinesEnabled, false);
  assert.equal(camp.containsEuPoliticalAdvertising, "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
  assert.deepEqual(
    camp.assetAutomationSettings.map((x: any) => `${x.assetAutomationType}:${x.assetAutomationStatus}`).sort(),
    ["FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION:OPTED_OUT", "GENERATE_ENHANCED_YOUTUBE_VIDEOS:OPTED_OUT", "GENERATE_IMAGE_ENHANCEMENT:OPTED_OUT", "TEXT_ASSET_AUTOMATION:OPTED_OUT"]
  );
  assert.equal(ops.find((o) => o.campaignBudgetOperation).campaignBudgetOperation.create.explicitlyShared, false);
  assert.deepEqual(ops.filter((o) => o.campaignCriterionOperation).map((o) => o.campaignCriterionOperation.create.location.geoTargetConstant), ["geoTargetConstants/2528", "geoTargetConstants/2056"]);
  const group = ops.find((o) => o.assetGroupOperation).assetGroupOperation.create;
  assert.deepEqual(group.finalUrls, ["https://acme.example/invoices"]);
  // Every asset made before it is linked (headlines and descriptions in the request before), each linked as its field
  const made = new Map<string, any>([...premade].map(([name, text]) => [name, { resourceName: name, textAsset: { text } }]));
  const fields: string[] = [];
  for (const o of ops) {
    if (o.assetOperation) made.set(o.assetOperation.create.resourceName, o.assetOperation.create);
    if (o.assetGroupAssetOperation) {
      const a = made.get(o.assetGroupAssetOperation.create.asset);
      assert.ok(a, "the asset is made before its link");
      assert.equal(o.assetGroupAssetOperation.create.assetGroup, group.resourceName);
      fields.push(`${o.assetGroupAssetOperation.create.fieldType}:${a.textAsset ? a.textAsset.text : a.name}`);
    }
  }
  assert.deepEqual(fields.sort(), [
    "BUSINESS_NAME:Acme",
    "DESCRIPTION:Free to start. No card needed.",
    "DESCRIPTION:Send invoices in a minute and get paid by card.",
    "HEADLINE:Get Paid in 2 Days",
    "HEADLINE:Invoice App for Freelancers",
    "HEADLINE:Start Free Today",
    `LOGO:${row.id} ads/logo.png`,
    "LONG_HEADLINE:Send an invoice in a minute and get paid by card or iDEAL",
    `MARKETING_IMAGE:${row.id} ads/wide.png`,
    `SQUARE_MARKETING_IMAGE:${row.id} ads/square.png`
  ]);
  assert.equal([...made.values()].find((a) => a.name === `${row.id} ads/wide.png`).imageAsset.data, Buffer.from(png(1200, 628)).toString("base64"));
  assert.deepEqual(ops.filter((o) => o.assetGroupSignalOperation).map((o) => o.assetGroupSignalOperation.create.searchTheme.text), ["invoice app freelancer", "send invoice online"]);
  assert.ok(!ops.some((o) => o.adGroupOperation || o.adGroupCriterionOperation || o.adGroupAdOperation));
  // The tick: the asset group's review; disapproved pauses it (only support resumes)
  d.db.prepare(`UPDATE ad_campaign SET status = 'active', live = 1, pause_reason = NULL, reviewed_at = NULL WHERE id = ?`).run(row.id);
  net.googleApproval = "DISAPPROVED";
  const review = await NETWORKS.google.review!(e, { external_id: "6154542647" } as any, JSON.parse(c.ext));
  assert.deepEqual(review, { rejected: true, reason: "TRADEMARKS_IN_AD_TEXT" });
  net.googleApproval = "APPROVED";
  assert.deepEqual(await NETWORKS.google.review!(e, { external_id: "6154542647" } as any, JSON.parse(c.ext)), { rejected: false });
  // A paused campaign (waiting to go live) makes its asset group NOT_ELIGIBLE (CAMPAIGN_PAUSED): not a rejection, no strike
  net.googleCampaignPaused = true;
  assert.deepEqual(await NETWORKS.google.review!(e, { external_id: "6154542647" } as any, JSON.parse(c.ext)), { rejected: false });
  net.googleApproval = "DISAPPROVED";
  assert.deepEqual(await NETWORKS.google.review!(e, { external_id: "6154542647" } as any, JSON.parse(c.ext)), { rejected: true, reason: "TRADEMARKS_IN_AD_TEXT" });
  net.googleApproval = "APPROVED";
  net.googleCampaignPaused = false;
  // A changed image after the approval: not made
  reset();
  const d2 = fresh(500);
  pmaxFiles(d2);
  const e2 = env(d2);
  const r2 = await approved(e2, pmaxDraft);
  d2.r2.objects.set("c1/files/ads/square.png", { bytes: png(1000, 1000), contentType: "image/png" });
  assert.match(((await approveCampaign(e2, "c1", r2.id, r2.spec_hash)) as any).result, /ads\/square.png changed after the founder approved it/);
  assert.equal(net.googleMutates.length, 0);
});

await test("Meta: Advantage+ audience by default (youngest age 18 to 25), off when asked or for an older audience; 2 to 3 variations, one ad each, all switched on together; one disapproved is a rejection", async () => {
  reset();
  const d = fresh(500);
  pmaxFiles(d);
  setRatesForTests({ USD: 1.25 });
  const e = env(d, { META_ADS_PAGE_ID: "999", ADS_LIVE: "1" });
  const base = { ...googleDraft, automated: undefined, network: "meta", keywords: undefined };
  const no = async (input: Record<string, unknown>, re: RegExp) => {
    const r = await draftCampaign(e, company, input);
    assert.equal(r.ok, false);
    assert.match((r as any).error, re);
  };
  await no({ ...base, headlines: ["a", "b", "c", "d"], descriptions: ["x"], image: "ads/hero.jpg" }, /headlines: 1 to 3 lines of at most 40/);
  await no({ ...base, headlines: ["a"], descriptions: ["x"], images: ["ads/hero.jpg", "ads/wide.png", "ads/square.png", "ads/logo.png"] }, /images: 1 to 3 images for Meta/);
  await no({ ...base, headlines: ["a"], descriptions: ["x"], image: "ads/hero.jpg", ageMin: 30, automated: true }, /Advantage\+ audience keeps a youngest age of 25 at most; for an older audience, automated: false/);
  // An older audience: manual by default
  const older = await draftCampaign(e, company, { ...base, headlines: ["a"], descriptions: ["x"], image: "ads/hero.jpg", ageMin: 30 });
  assert.ok(older.ok, (older as any).error);
  assert.equal(JSON.parse((older as any).row.spec).automated, false);
  e.DB.prepare(`DELETE FROM ad_campaign WHERE id = ?`).bind((older as any).row.id).runNow();
  // Three variations: three headlines, two texts, two images
  const row = await approved(e, { ...base, headlines: ["Invoices in 5 minutes", "Get paid in 2 days", "No monthly fee"], descriptions: ["Chasing payments? Try it free.", "Made for freelancers."], images: ["ads/square.png", "ads/wide.png"] });
  const card = Object.fromEntries((await import("../src/capabilities/ads/ads")).cardLines(row));
  assert.match(card.Format, /Meta Advantage\+ audience: Meta picks who sees it, within the countries and the youngest age/);
  assert.match(card.Ads, /^3 variations/);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "active", c.last_error || "");
  const { on: _on, ...made } = JSON.parse(c.ext);
  assert.deepEqual(made, { account: "act_377489783302502", campaign: "601", adset: "602", creative: "603", ad: "604", creative2: "613", ad2: "614", creative3: "623", ad3: "624" });
  const creatives = calls.filter((x) => x.url.pathname.endsWith("/adcreatives")).map((x) => JSON.parse(new URLSearchParams(x.body).get("object_story_spec")!).link_data);
  assert.deepEqual(creatives.map((l) => [l.name, l.message]), [
    ["Invoices in 5 minutes", "Chasing payments? Try it free."],
    ["Get paid in 2 days", "Made for freelancers."],
    ["No monthly fee", "Chasing payments? Try it free."]
  ]);
  assert.equal(calls.filter((x) => x.url.pathname.endsWith("/adimages")).length, 2, "each image uploaded once");
  const targeting = JSON.parse(new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/adsets"))!.body).get("targeting")!);
  assert.equal(targeting.targeting_automation.advantage_audience, 1);
  assert.equal(targeting.age_max, undefined);
  // On: every ad, then the ad set, then the campaign
  const on = calls.filter((x) => x.method === "POST" && /^\/v[\d.]+\/6\d\d$/.test(x.url.pathname)).map((x) => x.url.pathname.split("/").pop());
  assert.deepEqual(on, ["604", "614", "624", "602", "601"]);
  // Review: the third ad disapproved is a rejection
  net.metaDisapproved = "624";
  assert.deepEqual(await NETWORKS.meta.review!(e, {} as any, JSON.parse(c.ext)), { rejected: true, reason: "The ad makes a claim it can't back." });
  net.metaDisapproved = undefined;
  assert.deepEqual(await NETWORKS.meta.review!(e, {} as any, JSON.parse(c.ext)), { rejected: false });
  // Asked for a manual audience: advantage_audience 0
  reset();
  const d2 = fresh(500);
  const e2 = env(d2, { META_ADS_PAGE_ID: "999" });
  const r2 = await approved(e2, { ...base, automated: false, headlines: ["Hi"], descriptions: ["Text"], image: "ads/hero.jpg" });
  await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  assert.equal(JSON.parse(new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/adsets"))!.body).get("targeting")!).targeting_automation.advantage_audience, 0);
  assert.equal(calls.filter((x) => x.url.pathname.endsWith("/ads")).length, 1, "one variation, one ad");
  setRatesForTests(null);
});

await test("a campaign drafted before variations (one image, image and imageSha256) still reads, shows and launches as its one image", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { META_ADS_PAGE_ID: "999" });
  // Before variations Meta took up to 5 headlines and texts ("the first shows"): still one ad
  const row = await approved(e, { ...googleDraft, automated: false, network: "meta", headlines: ["Hi", "Hello", "Hey"], descriptions: ["Text", "Other text"], keywords: undefined, image: "ads/hero.jpg" });
  const spec = JSON.parse(row.spec);
  const legacy = { ...spec, image: spec.images[0].path, imageSha256: spec.images[0].sha256 };
  delete legacy.images;
  delete legacy.automated;
  d.db.prepare(`UPDATE ad_campaign SET spec = ? WHERE id = ?`).run(JSON.stringify(legacy), row.id);
  const after = (await getCampaign(e.DB, "c1", row.id))!;
  const legacyCard = Object.fromEntries((await import("../src/capabilities/ads/ads")).cardLines(after));
  assert.match(legacyCard.Image, /^ads\/hero.jpg \(sha256 [0-9a-f]{16}\)$/);
  assert.equal(legacyCard.Ads, undefined, "no variations on an old card");
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const legacyExt = JSON.parse((await getCampaign(e.DB, "c1", row.id))!.ext);
  assert.equal(legacyExt.ad, "604");
  assert.equal(legacyExt.ad2, undefined, "one ad, as approved");
  assert.equal(calls.filter((x) => x.url.pathname.endsWith("/ads")).length, 1);
  assert.equal(JSON.parse(new URLSearchParams(calls.find((x) => x.url.pathname.endsWith("/adsets"))!.body).get("targeting")!).targeting_automation.advantage_audience, 0, "no automated in the spec: as before");
});

// ---------- Snapchat: the sign-in, an account per company, no Public Profile yet ----------

await test("Snapchat: the admin's code gives a refresh token stored sealed; an ad account per company as an agency; campaign and ad squad PAUSED; without our Public Profile no ad, and nothing goes live", async () => {
  reset();
  snapStatus = {};
  const d = fresh(500);
  const e = env(d);
  await snapExchangeCode(e, "the-code", "https://openpolsia.com/api/ads/snapchat/callback");
  const stored = d.db.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'snapchat'`).get() as any;
  assert.ok(stored?.sealed && !String(stored.sealed).includes("snap-refresh-from-code"), "sealed, not in the clear");
  const snapDraft = { ...googleDraft, network: "snapchat", headlines: ["Invoices done in 5 minutes"], descriptions: [], keywords: undefined, image: "ads/hero.jpg", dailyBudgetUsd: 10 };
  const row = await approved(e, snapDraft);
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /set aside/);
  assert.equal(net.snapRefresh, "snap-refresh-from-code", "the stored refresh token is used");
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused");
  assert.match(c.last_error || "", /Public Profile/);
  const acct = JSON.parse(calls.find((x) => x.url.pathname.endsWith("/adaccounts") && x.method === "POST")!.body).adaccounts[0];
  assert.equal(acct.currency, "USD");
  assert.equal(acct.funding_source_ids[0], "fs1");
  assert.equal(acct.advertiser, "Acme B.V.");
  const camp = JSON.parse(calls.find((x) => x.url.pathname.endsWith("/campaigns") && x.method === "POST")!.body).campaigns[0];
  assert.equal(camp.status, "PAUSED");
  assert.equal(camp.objective_v2_properties.objective_v2_type, "TRAFFIC");
  const sq = JSON.parse(calls.find((x) => x.url.pathname.endsWith("/adsquads"))!.body).adsquads[0];
  assert.equal(sq.daily_budget_micro, 10_000_000);
  assert.deepEqual(sq.targeting.geos, [{ country_code: "nl" }, { country_code: "be" }]);
  // Stop: closed, all back, deleted at Snap
  const s = await stopCampaign(e, c, "founder");
  assert.equal((s as any).row.status, "closed");
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith(SNAP_IDS.campaign)));
  assert.equal(balance(d.db), 500);
  // A second campaign reuses the company's account
  const before = calls.filter((x) => x.url.pathname.endsWith("/adaccounts") && x.method === "POST").length;
  const r2 = await approved(e, snapDraft);
  await approveCampaign(e, "c1", r2.id, r2.spec_hash);
  assert.equal(calls.filter((x) => x.url.pathname.endsWith("/adaccounts") && x.method === "POST").length, before);
});

// ---------- Videos: Meta and Snapchat ----------

// The networks' processing: read twice in a launch, no waiting
adProcessing.waits = [1];
adProcessing.budgetMs = 1;
adProcessing.sleep = async () => {};

/** The same file with its moov box after the pictures (as a phone writes it) */
function moovLast(b: Uint8Array): Uint8Array {
  const boxes: Uint8Array[] = [];
  for (let off = 0; off < b.length; ) {
    const len = new DataView(b.buffer, b.byteOffset).getUint32(off);
    boxes.push(b.slice(off, off + len));
    off += len;
  }
  const type = (x: Uint8Array) => new TextDecoder().decode(x.slice(4, 8));
  const order = [...boxes.filter((x) => type(x) !== "moov"), ...boxes.filter((x) => type(x) === "moov")];
  const out = new Uint8Array(b.length);
  let o = 0;
  for (const x of order) out.set(x, (o += x.length) - x.length);
  return out;
}

/** Videos in the company's files: portrait 9:16, a phone's portrait (stored landscape, a quarter turn), square, and wrong ones */
function videoFiles(d: ReturnType<typeof fresh>) {
  const put = (path: string, bytes: Uint8Array, contentType = "video/mp4", size?: number) => d.r2.objects.set(`c1/files/${path}`, { bytes, contentType, ...(size ? { size } : {}) });
  put("ads/story.mp4", mp4(15, 1080, 1920, 10_000));
  put("ads/phone.mov", mp4(12.5, 1080, 1920, 9_000, { turned: true }), "video/quicktime");
  put("ads/square.mp4", mp4(20, 1080, 1080, 8_000));
  put("ads/wide.mp4", mp4(30, 1920, 1080, 8_000), "application/octet-stream");
  put("ads/hevc.mov", mp4(10, 1080, 1920, 8_000, { codec: "hvc1" }), "video/quicktime");
  put("ads/long.mp4", mp4(1300, 1080, 1920, 8_000));
  put("ads/short.mp4", mp4(2, 1080, 1920, 8_000));
  put("ads/four-three.mp4", mp4(10, 1440, 1080, 8_000));
  put("ads/screen.mp4", mp4(10, 886, 1920, 8_000));
  put("ads/moov-last.mp4", moovLast(mp4(15, 1080, 1920, 10_000)));
  put("ads/two-one.mp4", mp4(10, 2160, 1080, 8_000));
  put("ads/two-three.mp4", mp4(10, 1080, 1620, 8_000));
  put("ads/small.mp4", mp4(10, 720, 1280, 8_000));
  put("ads/tiny.mp4", mp4(10, 360, 640, 8_000));
  put("ads/huge.mp4", mp4(10, 1080, 1920, 8_000), "video/mp4", 1100 * 1024 * 1024);
  put("ads/clip.webm", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]), "video/webm");
  put("ads/broken.mp4", new Uint8Array(64));
}

await test("videos: the MP4 parser reads length, picture as shown (a quarter turn) and codec; drafts refuse what Meta or Snapchat don't take, with the reason", async () => {
  reset();
  const d = fresh(500);
  videoFiles(d);
  const read = (b: Uint8Array) => async (o: number, l: number) => b.slice(o, o + l);
  const phone = d.r2.objects.get("c1/files/ads/phone.mov")!.bytes;
  assert.deepEqual(await mp4Details(read(phone), phone.length), { seconds: 12.5, width: 1080, height: 1920, codec: "avc1" }, "stored 1920x1080, turned: portrait");
  const e = env(d, { META_ADS_PAGE_ID: "999", SNAP_ADS_PROFILE_ID: SNAP_IDS.profile });
  const meta = { ...googleDraft, automated: undefined, network: "meta", keywords: undefined, headlines: ["Invoices in 5 minutes"], descriptions: ["Chasing payments? Try it free."] };
  const snapD = { ...googleDraft, network: "snapchat", keywords: undefined, headlines: ["Invoices done in 5 minutes"], descriptions: [] };
  const no = async (input: Record<string, unknown>, re: RegExp) => {
    const r = await draftCampaign(e, company, input);
    assert.equal(r.ok, false, `refused: ${re}`);
    assert.match((r as any).error, re);
  };
  // Format, size, codec, length, shape, pixels
  await no({ ...meta, videos: ["ads/clip.webm"] }, /^video ads\/clip\.webm: Meta \(Facebook, Instagram\) takes MP4 or MOV videos; this is video\/webm\.$/);
  await no({ ...meta, videos: ["ads/huge.mp4"] }, /^video ads\/huge\.mp4: it is 1\.1 GB; Meta \(Facebook, Instagram\) takes videos up to 1 GB from here\.$/);
  await no({ ...snapD, videos: ["ads/hevc.mov"] }, /^video ads\/hevc\.mov: it is encoded as HEVC \(H\.265\); Snapchat takes H\.264: export it again as MP4 \(H\.264\)\.$/);
  await no({ ...meta, videos: ["ads/long.mp4"] }, /it is 1300 seconds long; Meta \(Facebook, Instagram\) takes 1 to 1200 seconds\./);
  const metaShapes = "Meta \\(Facebook, Instagram\\) takes 1\\.91:1 to 4:5 \\(feeds: 16:9, 4:3, 1:1, 4:5\\) or 9:16 and taller \\(Stories, Reels\\)\\.$";
  await no({ ...meta, videos: ["ads/two-one.mp4"] }, new RegExp(`it is 2160x1080; ${metaShapes}`));
  await no({ ...meta, videos: ["ads/two-three.mp4"] }, new RegExp(`it is 1080x1620; ${metaShapes}`));
  // Meta's ranges: 4:3, a phone's screen recording (886x1920) and HEVC are taken
  const shapes = await draftCampaign(e, company, { ...meta, videos: ["ads/four-three.mp4", "ads/screen.mp4", "ads/hevc.mov"] });
  assert.ok(shapes.ok, (shapes as any).error);
  assert.deepEqual(JSON.parse((shapes as any).row.spec).videos.map((v: any) => [v.width, v.height]), [[1440, 1080], [886, 1920], [1080, 1920]]);
  // Its moov after the pictures: read on to it in the same pass, hashed whole
  const last = d.r2.objects.get("c1/files/ads/moov-last.mp4")!.bytes;
  const ml = await draftCampaign(e, company, { ...snapD, videos: ["ads/moov-last.mp4"] });
  assert.ok(ml.ok, (ml as any).error);
  const mv = JSON.parse((ml as any).row.spec).videos[0];
  assert.deepEqual([mv.width, mv.height, mv.seconds, mv.size], [1080, 1920, 15, 10_000]);
  assert.equal(mv.sha256, createHash("sha256").update(last).digest("hex"));
  await no({ ...meta, videos: ["ads/tiny.mp4"] }, /it is 360x640; Meta \(Facebook, Instagram\) takes at least 600x314\./);
  await no({ ...meta, videos: ["ads/broken.mp4"] }, /its length and picture size can't be read: export it again as MP4 \(H\.264\)/);
  await no({ ...meta, videos: ["ads/nothing.mp4"] }, /^video ads\/nothing\.mp4: no such file in the company's files \(listFiles; uploadLink adds one/);
  await no({ ...snapD, videos: ["ads/short.mp4"] }, /it is 2 seconds long; Snapchat takes 3 to 180 seconds\./);
  await no({ ...snapD, videos: ["ads/square.mp4"] }, /it is 1080x1080; Snapchat takes 9:16 \(1080x1920\)\./);
  await no({ ...snapD, videos: ["ads/small.mp4"] }, /it is 720x1280; Snapchat takes at least 1080x1920\./);
  // How many, and where
  await no({ ...meta, videos: ["ads/story.mp4", "ads/phone.mov", "ads/square.mp4", "ads/wide.mp4"] }, /^videos: 1 to 3 for Meta \(Facebook, Instagram\), one ad each\.$/);
  await no({ ...snapD, videos: ["ads/story.mp4", "ads/phone.mov"] }, /^videos: one for Snapchat\.$/);
  await no({ ...meta, videos: ["ads/story.mp4"], image: "ads/hero.jpg" }, /^images or videos, not both/);
  await no({ ...googleDraft, videos: ["ads/story.mp4"] }, /^videos: Meta and Snapchat only; Google Ads takes images \(Performance Max\) or keywords \(Search\)\.$/);
  await no({ ...meta }, /images: 1 to 3 images for Meta.*or 1 to 3 videos \(videos\)/);
  // Taken: each video measured and hashed; the card says it is a video, which one, exactly
  const ok = await draftCampaign(e, company, { ...meta, headlines: ["Invoices in 5 minutes", "Get paid in 2 days"], videos: ["ads/story.mp4", "ads/phone.mov", "ads/wide.mp4"] });
  assert.ok(ok.ok, (ok as any).error);
  const row = (ok as any).row;
  const spec = JSON.parse(row.spec);
  assert.equal(spec.images, undefined);
  assert.deepEqual(spec.videos.map((v: any) => [v.path, v.width, v.height, v.seconds, v.size]), [
    ["ads/story.mp4", 1080, 1920, 15, 10_000],
    ["ads/phone.mov", 1080, 1920, 12.5, 9_000],
    ["ads/wide.mp4", 1920, 1080, 30, 8_000]
  ]);
  assert.equal(spec.videos[0].sha256, createHash("sha256").update(d.r2.objects.get("c1/files/ads/story.mp4")!.bytes).digest("hex"));
  // One read per video (measured and hashed from the same bytes): no ranges, no second read
  assert.equal(d.r2.ranges.filter((r) => r.key === "c1/files/ads/story.mp4").length, 0);
  const { cardLines } = await import("../src/capabilities/ads/ads");
  const card = Object.fromEntries(cardLines(row));
  assert.equal(card["Video 1"], `ads/story.mp4: a video ad, 1080x1920, 15 seconds, 0.0 MB (sha256 ${spec.videos[0].sha256.slice(0, 16)})`);
  assert.match(card["Video 2"], /^ads\/phone\.mov: a video ad, 1080x1920, 12\.5 seconds/);
  assert.match(card.Ads, /^3 variations \(the i-th headline, text and video;/);
  assert.equal(card.Image, undefined);
  // The confirm page shows the card's lines (as adCampaign propose stores them): each video, as a video
  const payload = { ...Object.fromEntries(cardLines(row).map(([k, v]) => [k.toLowerCase().replace(/\s+/g, "_"), v])), _campaign: row.id, _hash: row.spec_hash };
  const view = (await adsApprovalView(e.DB, { id: "c1", name: "Acme" }, { title: "Ad campaign", payload }))!;
  assert.deepEqual(view.rows.filter(([k]) => /^Video/.test(k)).map(([k, v]) => [k, v.split(":")[0], /: a video ad, /.test(v)]), [
    ["Video 1", "ads/story.mp4", true],
    ["Video 2", "ads/phone.mov", true],
    ["Video 3", "ads/wide.mp4", true]
  ]);
  // Another video is another approval
  const other = await draftCampaign(e, company, { videos: ["ads/story.mp4", "ads/square.mp4"] }, row.id);
  assert.ok(other.ok);
  assert.notEqual((other as any).row.spec_hash, row.spec_hash);
  // Images given again: the videos are dropped (and the other way round)
  const back = await draftCampaign(e, company, { image: "ads/hero.jpg" }, row.id);
  assert.ok(back.ok, (back as any).error);
  assert.equal(JSON.parse((back as any).row.spec).videos, undefined);
  const again = await draftCampaign(e, company, { videos: ["ads/story.mp4"] }, row.id);
  assert.ok(again.ok, (again as any).error);
  assert.equal(JSON.parse((again as any).row.spec).images, undefined);
  // Snapchat: one portrait video
  const s = await draftCampaign(e, company, { ...snapD, videos: ["ads/phone.mov"] });
  assert.ok(s.ok, (s as any).error);
  assert.match(Object.fromEntries(cardLines((s as any).row)).Video, /^ads\/phone\.mov: a video ad, 1080x1920, 12\.5 seconds/);
});

await test("Meta video: sent by our signed link once its bytes match the approval, waited for while Meta processes it (the tick goes on), Meta's thumbnail as an ad image, a video creative per variation", async () => {
  reset();
  const d = fresh(500);
  videoFiles(d);
  setRatesForTests({ USD: 1.25 });
  const e = env(d, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com" });
  const meta = { ...googleDraft, automated: undefined, network: "meta", keywords: undefined, headlines: ["Invoices in 5 minutes", "Get paid in 2 days"], descriptions: ["Chasing payments? Try it free."], videos: ["ads/story.mp4", "ads/square.mp4"] };
  const row = await approved(e, meta);
  // Meta is still processing the first video: approved, its upload kept, no creative yet
  net.metaVideoStatus["701"] = "processing";
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.equal((out as any).result, "Approved. Meta is still processing the video ads/story.mp4. It goes on by itself within 15 minutes.");
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "approved");
  assert.ok(c.reserved_micros > 0, "the money is reserved");
  const ext = JSON.parse(c.ext);
  assert.equal(ext.video, "701");
  assert.match(ext.wait, /^\d{4}-/);
  assert.equal(net.metaVideos.length, 1);
  const up = net.metaVideos[0];
  assert.match(String(up.get("file_url")), /^https:\/\/openpolsia\.com\/connect\/meta\/media\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/, "our signed, short-lived link");
  assert.equal(up.get("source"), null, "no bytes through Graph");
  // The link serves the approved bytes; once the file is replaced, not the new ones
  const link = new URL(String(up.get("file_url")));
  const fetchLink = (method = "GET") => handleMetaMedia(new Request(link, { method }), e as any, link);
  const okRes = await fetchLink();
  assert.equal(okRes.status, 200);
  assert.deepEqual(new Uint8Array(await okRes.arrayBuffer()), d.r2.objects.get("c1/files/ads/story.mp4")!.bytes);
  const approvedBytes = d.r2.objects.get("c1/files/ads/story.mp4")!;
  const swapped = new Uint8Array(approvedBytes.bytes);
  swapped[swapped.length - 1] ^= 0xff;
  d.r2.objects.set("c1/files/ads/story.mp4", { bytes: swapped, contentType: "video/mp4" });
  assert.equal((await fetchLink()).status, 404, "a replaced file: not served");
  assert.equal((await fetchLink("HEAD")).status, 404);
  const ranged = await handleMetaMedia(new Request(link, { headers: { range: "bytes=0-99" } }), e as any, link);
  assert.equal(ranged.status, 404, "nor a part of it");
  d.r2.objects.set("c1/files/ads/story.mp4", approvedBytes);
  assert.ok(!calls.some((x) => x.url.pathname.endsWith("/adcreatives")));
  // Still processing at the next tick: waits on; ready: made, the first video not sent again
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "approved");
  net.metaVideoStatus["701"] = "ready";
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused", c.last_error || "");
  assert.equal(c.pause_reason, "waiting");
  assert.deepEqual(JSON.parse(c.ext), { account: "act_377489783302502", campaign: "601", adset: "602", video: "701", creative: "603", ad: "604", video2: "702", creative2: "613", ad2: "614" });
  assert.equal(net.metaVideos.length, 2, "each video once");
  // Meta's preferred thumbnail, from its CDN, as our ad image; the video creative
  assert.ok(calls.some((x) => x.url.href === "https://scontent.xx.fbcdn.net/701.jpg"));
  const thumbUp = calls.find((x) => x.url.pathname.endsWith("/adimages"))!;
  assert.equal(new URLSearchParams(thumbUp.body).get("bytes"), Buffer.from(THUMB).toString("base64"));
  const creatives = calls.filter((x) => x.url.pathname.endsWith("/adcreatives")).map((x) => JSON.parse(new URLSearchParams(x.body).get("object_story_spec")!));
  assert.deepEqual(creatives[0], {
    page_id: "999",
    video_data: { video_id: "701", image_hash: "imghash", title: "Invoices in 5 minutes", message: "Chasing payments? Try it free.", call_to_action: { type: "LEARN_MORE", value: { link: "https://acme.example/invoices" } } }
  });
  assert.equal(creatives[1].video_data.video_id, "702");
  assert.equal(creatives[1].video_data.title, "Get paid in 2 days");
  assert.equal(creatives[1].link_data, undefined);
  // Removed at the close: the campaign, and its videos from our library
  const s = await stopCampaign(e, c, "founder");
  assert.equal((s as any).row.status, "closed");
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/701")));
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/702")));

  // Meta refuses it at once: its words, the upload deleted there, nothing waits, the campaign stopped (its money back)
  reset();
  const d2 = fresh(500);
  videoFiles(d2);
  const e2 = env(d2, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com", RESEND_API_KEY: "re_test" });
  const r2 = await approved(e2, { ...meta, headlines: ["Hi"], videos: ["ads/story.mp4"] });
  net.metaVideoStatus["701"] = "error";
  const o2 = await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  assert.match((o2 as any).result, /^Approved, but it didn't start: Meta refused the video ads\/story\.mp4: Unsupported video codec\. Export the video again \(MP4, H\.264\) and propose a new campaign with it\. The campaign is stopped; its money went back to the founder's balance\.$/);
  const c2 = (await getCampaign(e2.DB, "c1", r2.id))!;
  assert.equal(c2.status, "closed");
  assert.equal(c2.pause_reason, "video");
  assert.match(c2.last_error || "", /^Meta refused the video ads\/story\.mp4: Unsupported video codec\./);
  assert.equal(JSON.parse(c2.ext).video, undefined);
  assert.equal(JSON.parse(c2.ext).wait, undefined);
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/701")), "the refused upload deleted at Meta");
  reservedThenReleased(d2);

  // Processing first, then refused at a tick: the same (not uploaded again every tick)
  reset();
  emails.length = 0;
  const d5 = fresh(500);
  videoFiles(d5);
  const e5 = env(d5, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com", RESEND_API_KEY: "re_test" });
  const r5 = await approved(e5, { ...meta, headlines: ["Hi"], videos: ["ads/story.mp4"] });
  net.metaVideoStatus["701"] = "processing";
  await approveCampaign(e5, "c1", r5.id, r5.spec_hash);
  assert.match(JSON.parse((await getCampaign(e5.DB, "c1", r5.id))!.ext).wait, /^\d{4}-/);
  net.metaVideoStatus["701"] = "error";
  await adsTick(e5);
  const c5 = (await getCampaign(e5.DB, "c1", r5.id))!;
  assert.equal(c5.status, "closed");
  assert.match(c5.last_error || "", /^Meta refused the video ads\/story\.mp4: Unsupported video codec\./);
  assert.equal(JSON.parse(c5.ext).wait, undefined);
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/701")));
  reservedThenReleased(d5);
  const told = emails.filter((m) => /stopped: its video/.test(m.subject));
  assert.equal(told.length, 1, "the owner told once");
  assert.match(told[0].text, /Meta refused the video ads\/story\.mp4: Unsupported video codec\./);
  const uploads = net.metaVideos.length;
  await adsTick(e5);
  await adsTick(e5);
  assert.equal(net.metaVideos.length, uploads, "not uploaded again");

  // Processing for longer than 6 hours: stopped, its reservation back, the owner told why
  reset();
  emails.length = 0;
  const d3 = fresh(500);
  videoFiles(d3);
  const e3 = env(d3, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com", RESEND_API_KEY: "re_test" });
  const r3 = await approved(e3, { ...meta, headlines: ["Hi"], videos: ["ads/story.mp4"] });
  net.metaVideoStatus["701"] = "processing";
  await approveCampaign(e3, "c1", r3.id, r3.spec_hash);
  await adsTick(e3, Date.now() + 7 * 3600_000);
  const c3 = (await getCampaign(e3.DB, "c1", r3.id))!;
  assert.equal(c3.status, "closed");
  assert.equal(c3.pause_reason, "video");
  assert.match(c3.last_error || "", /^Meta \(Facebook, Instagram\) didn't finish processing the video in 6 hours\. Export it again/);
  reservedThenReleased(d3);
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/701")), "its upload removed with the campaign");
  assert.equal(emails.filter((m) => /stopped: its video/.test(m.subject) && /didn't finish processing the video in 6 hours/.test(m.text)).length, 1);

  // The campaign's delete fails at Meta: its videos are deleted all the same
  reset();
  const d6 = fresh(500);
  videoFiles(d6);
  const e6 = env(d6, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com" });
  const r6 = await approved(e6, { ...meta, headlines: ["Hi"], videos: ["ads/story.mp4"] });
  await approveCampaign(e6, "c1", r6.id, r6.spec_hash);
  net.metaFailDelete = "601";
  await stopCampaign(e6, (await getCampaign(e6.DB, "c1", r6.id))!, "founder");
  net.metaFailDelete = undefined;
  assert.match((await getCampaign(e6.DB, "c1", r6.id))!.last_error || "", /^Not removed at the network/);
  assert.ok(calls.some((x) => x.method === "DELETE" && x.url.pathname.endsWith("/701")), "the video deleted though the campaign's delete failed");

  // The file changed after the approval: never sent
  reset();
  const d4 = fresh(500);
  videoFiles(d4);
  const e4 = env(d4, { META_ADS_PAGE_ID: "999", BETTER_AUTH_URL: "https://openpolsia.com" });
  const r4 = await approved(e4, { ...meta, headlines: ["Hi"], videos: ["ads/story.mp4"] });
  const changed = mp4(15, 1080, 1920, 10_000);
  changed[changed.length - 1] ^= 0xff;
  d4.r2.objects.set("c1/files/ads/story.mp4", { bytes: changed, contentType: "video/mp4" });
  const o4 = await approveCampaign(e4, "c1", r4.id, r4.spec_hash);
  assert.match((o4 as any).result, /The video ads\/story\.mp4 changed after the founder approved it: propose the campaign again\./);
  assert.equal(net.metaVideos.length, 0);
  setRatesForTests(null);
});

await test("Snapchat video: VIDEO media sent in one upload (up to 32 MB) or in parts (INIT, ADD, FINALIZE), READY before the creative; a file changed after the approval never gets its last part", async () => {
  reset();
  snapStatus = {};
  const d = fresh(500);
  videoFiles(d);
  const e = env(d, { SNAP_ADS_REFRESH_TOKEN: "snap-refresh", SNAP_ADS_PROFILE_ID: SNAP_IDS.profile });
  const snapD = { ...googleDraft, network: "snapchat", keywords: undefined, headlines: ["Invoices done in 5 minutes"], descriptions: [], videos: ["ads/story.mp4"] };
  const row = await approved(e, snapD);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused", c.last_error || "");
  assert.deepEqual(JSON.parse(c.ext), { account: SNAP_IDS.account, campaign: SNAP_IDS.campaign, adsquad: SNAP_IDS.squad, media: SNAP_IDS.media, creative: SNAP_IDS.creative, ad: SNAP_IDS.ad });
  const media = JSON.parse(calls.find((x) => x.url.pathname.endsWith("/media") && x.method === "POST")!.body).media[0];
  assert.equal(media.type, "VIDEO");
  const upload = calls.find((x) => x.url.pathname.endsWith(`/media/${SNAP_IDS.media}/upload`))!;
  const file = (await formOf(upload)).get("file") as File;
  assert.equal(file.size, 10_000);
  assert.equal(file.name, "story.mp4");
  assert.equal(file.type, "video/mp4");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), d.r2.objects.get("c1/files/ads/story.mp4")!.bytes, "the approved bytes");
  assert.ok(!calls.some((x) => x.url.search.includes("action=INIT")), "one upload up to 32 MB");
  const cr = JSON.parse(calls.find((x) => x.url.pathname.endsWith("/creatives"))!.body).creatives[0];
  assert.equal(cr.top_snap_media_id, SNAP_IDS.media);
  assert.equal(cr.type, "WEB_VIEW");
  assert.equal(cr.profile_properties.profile_id, SNAP_IDS.profile);

  // In parts: INIT (name, size, count), each part numbered, FINALIZE; Snap still processing: waits, the tick goes on
  reset();
  snapStatus = {};
  const d2 = fresh(500);
  videoFiles(d2);
  const e2 = env(d2, { SNAP_ADS_REFRESH_TOKEN: "snap-refresh", SNAP_ADS_PROFILE_ID: SNAP_IDS.profile });
  snapUpload.partBytes = 4096;
  net.snapMediaStatus = "PENDING_UPLOAD";
  const r2 = await approved(e2, snapD);
  const o2 = await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  assert.equal((o2 as any).result, "Approved. Snapchat is still processing the video ads/story.mp4. It goes on by itself within 15 minutes.");
  const init = await formOf(calls.find((x) => x.url.search === "?action=INIT")!);
  assert.deepEqual([init.get("file_name"), init.get("file_size"), init.get("number_of_parts")], ["story.mp4", "10000", "3"]);
  const adds = calls.filter((x) => x.url.pathname.startsWith("/us/v1/") && x.url.search === "?action=ADD");
  const parts = await Promise.all(adds.map(formOf));
  assert.deepEqual(parts.map((f) => [f.get("part_number"), f.get("upload_id"), (f.get("file") as File).size]), [["1", "up1", 4096], ["2", "up1", 4096], ["3", "up1", 1808]]);
  assert.equal(calls.filter((x) => x.url.search === "?action=FINALIZE").length, 1);
  assert.ok(!calls.some((x) => x.url.pathname.endsWith("/creatives")), "no creative before READY");
  net.snapMediaStatus = "READY";
  const sent = calls.length;
  await adsTick(e2);
  const c2 = (await getCampaign(e2.DB, "c1", r2.id))!;
  assert.equal(c2.status, "paused", c2.last_error || "");
  assert.equal(JSON.parse(c2.ext).ad, SNAP_IDS.ad);
  assert.ok(!calls.slice(sent).some((x) => /multipart-upload|\/upload$/.test(x.url.pathname)), "not sent again");

  // Processing, then refused by Snap at a tick: its reason, stopped (the money back), not uploaded again
  reset();
  snapStatus = {};
  emails.length = 0;
  const d4 = fresh(500);
  videoFiles(d4);
  const e4 = env(d4, { SNAP_ADS_REFRESH_TOKEN: "snap-refresh", SNAP_ADS_PROFILE_ID: SNAP_IDS.profile, RESEND_API_KEY: "re_test" });
  net.snapMediaStatus = "PENDING_UPLOAD";
  const r4 = await approved(e4, snapD);
  await approveCampaign(e4, "c1", r4.id, r4.spec_hash);
  net.snapMediaRefused = "The video's audio track can't be read";
  await adsTick(e4);
  net.snapMediaRefused = undefined;
  const c4 = (await getCampaign(e4.DB, "c1", r4.id))!;
  assert.equal(c4.status, "closed");
  assert.match(c4.last_error || "", /^Snapchat refused the video ads\/story\.mp4: The video's audio track can't be read\./);
  assert.equal(JSON.parse(c4.ext).media, undefined);
  assert.equal(JSON.parse(c4.ext).wait, undefined);
  reservedThenReleased(d4);
  assert.equal(emails.filter((m) => /stopped: its video/.test(m.subject)).length, 1);
  const before = calls.length;
  await adsTick(e4);
  assert.ok(!calls.slice(before).some((x) => /\/media$|multipart-upload|\/upload$/.test(x.url.pathname)), "not uploaded again");
  net.snapMediaStatus = undefined;

  // Changed after the approval (same size): the parts before the last may go, never the last, never FINALIZE
  reset();
  snapStatus = {};
  const d3 = fresh(500);
  videoFiles(d3);
  const e3 = env(d3, { SNAP_ADS_REFRESH_TOKEN: "snap-refresh", SNAP_ADS_PROFILE_ID: SNAP_IDS.profile });
  const r3 = await approved(e3, snapD);
  const changed = new Uint8Array(d3.r2.objects.get("c1/files/ads/story.mp4")!.bytes);
  changed[9_999] ^= 0xff;
  d3.r2.objects.set("c1/files/ads/story.mp4", { bytes: changed, contentType: "video/mp4" });
  const o3 = await approveCampaign(e3, "c1", r3.id, r3.spec_hash);
  assert.match((o3 as any).result, /The video ads\/story\.mp4 changed after the founder approved it/);
  assert.equal(calls.filter((x) => x.url.search === "?action=ADD").length, 2);
  assert.equal(calls.filter((x) => x.url.search === "?action=FINALIZE").length, 0);
  snapUpload.partBytes = 32_000_000;
});

// ---------- What the security review asked for ----------

await test("an approval is for the owner who gave it and lasts 24 hours; a transfer stops what the old owner paid for (the rest back to them)", async () => {
  reset();
  const d = fresh(500);
  const e = env(d);
  // Approved, launch failed (wallet short), a day later: proposed again
  const row = await approved(e);
  d.db.exec(`UPDATE ad_balance_ledger SET amount_micros = 50000000 WHERE kind = 'topup'`);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.exec(`UPDATE ad_balance_ledger SET amount_micros = 500000000 WHERE kind = 'topup'`);
  d.db.prepare(`UPDATE ad_campaign SET approved_at = ? WHERE id = ?`).run(new Date(Date.now() - 25 * 3600_000).toISOString(), row.id);
  assert.match(((await launchCampaign(e, "c1", row.id)) as any).error, /more than 24 hours old/);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "draft");
  // Approved by Ada, then the company is Bob's: not launched on Bob's wallet
  const r2 = await approved(e);
  d.db.exec(`UPDATE ad_balance_ledger SET amount_micros = 50000000 WHERE kind = 'topup'`);
  await approveCampaign(e, "c1", r2.id, r2.spec_hash);
  d.db.exec(`UPDATE ad_balance_ledger SET amount_micros = 500000000 WHERE kind = 'topup'; UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  setPaid(d.db, "u2");
  assert.match(((await launchCampaign(e, "c1", r2.id)) as any).error, /from another owner/);
  d.db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
  // Running on Ada's money, the company moves: stopped, all back to Ada
  const r3 = await approved(e);
  await approveCampaign(e, "c1", r3.id, r3.spec_hash);
  assert.equal(balance(d.db), 390);
  d.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  assert.equal(await stopForTransfer(e, "c1"), 1);
  assert.equal((await getCampaign(e.DB, "c1", r3.id))!.status, "closed");
  assert.equal(balance(d.db), 500);
  // ... and the cron does it too, for one the transfer step missed
  d.db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
  const r4 = await approved(e);
  await approveCampaign(e, "c1", r4.id, r4.spec_hash);
  d.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", r4.id))!.status, "closed");
  assert.equal(balance(d.db), 500);
});

await test("cleared funds: credit from the last 3 days doesn't put ads live, whatever older credit there is", async () => {
  reset();
  const d = fresh(5, 30);
  d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'topup', 500000000, 'topup:cs_new', ?)`).run(new Date().toISOString());
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "paused");
  assert.equal(c.pause_reason, "waiting");
});

await test("a running campaign whose numbers can't be read for 2 hours is switched off; the image approved is the image launched", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  // Google can't be read: fine for now, off after 2 hours
  const prev = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => (String(new Request(i, init).url).includes("googleAds:search") ? Response.json({ error: { message: "backend error" } }, { status: 500 }) : prev(i, init))) as typeof fetch;
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  await adsTick(e, Date.now() + 3 * 3600_000);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  globalThis.fetch = prev;
  assert.equal(c.status, "paused");
  assert.equal(c.pause_reason, "stale");
  // Meta: the file changed after the approval: not launched
  reset();
  const d2 = fresh(500);
  setRatesForTests({ USD: 1.25 });
  const e2 = env(d2, { META_ADS_PAGE_ID: "999" });
  const r2 = await approved(e2, { ...googleDraft, network: "meta", headlines: ["Hi there"], descriptions: ["Text"], keywords: undefined, image: "ads/hero.jpg" });
  assert.match(JSON.parse(r2.spec).images[0].sha256, /^[0-9a-f]{64}$/);
  d2.r2.objects.set("c1/files/ads/hero.jpg", { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]), contentType: "image/jpeg" });
  const out = await approveCampaign(e2, "c1", r2.id, r2.spec_hash);
  assert.match((out as any).result, /changed after the founder approved it/);
  assert.ok(!calls.some((x) => x.url.pathname.endsWith("/adcreatives")));
  setRatesForTests(null);
});

await test("a hold booked without its row is found and released; a paused campaign stops at its end date; a stopped one that may run is switched off by the tick", async () => {
  reset();
  const d = fresh(500);
  const e = env(d);
  const row = await approved(e);
  d.db.prepare(`UPDATE ad_campaign SET status = 'approved', approved_at = ?, approved_by = 'u1' WHERE id = ?`).run(new Date(Date.now() - 30 * 3600_000).toISOString(), row.id);
  d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, note, created_at) VALUES ('c1', 'u1', 'reserve', -110000000, ?, 'x', ?)`).run(`reserve:${row.id}`, new Date().toISOString());
  assert.equal(balance(d.db), 390);
  // The approval is old, but money is held: not a draft, its hold found; stop gives it back
  await launchCampaign(e, "c1", row.id);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.reserved_micros, 110_000_000);
  assert.notEqual(c.status, "draft");
  assert.ok((await stopCampaign(e, c, "founder")).ok);
  assert.equal(balance(d.db), 500);
  // Paused past its end date: stopped
  const r2 = await approved(e);
  await approveCampaign(e, "c1", r2.id, r2.spec_hash);
  d.db.prepare(`UPDATE ad_campaign SET end_date = '2026-01-01' WHERE id = ?`).run(r2.id);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", r2.id))!.status, "closed");
  // Stopped, and maybe on there (ext.on): switched off by the tick
  const r3 = await approved(e);
  await approveCampaign(e, "c1", r3.id, r3.spec_hash);
  d.db.prepare(`UPDATE ad_campaign SET status = 'stopped', live = 1, ext = json_set(ext, '$.on', 'on 2026-01-01T00:00:00.000Z x'), stopped_at = ? WHERE id = ?`).run(new Date().toISOString(), r3.id);
  calls = [];
  await adsTick(e);
  assert.ok(calls.some((x) => x.url.pathname.endsWith("/campaigns:mutate") && JSON.parse(x.body).operations[0].update?.status === "PAUSED"));
  assert.equal((await getCampaign(e.DB, "c1", r3.id))!.status, "stopped");
});

await test("ads land only on the company's own pages (its live addresses, its own domains), never a preview or another site", async () => {
  assert.ok(ownLanding("acme.openpolsia.app", "acme", []));
  assert.ok(ownLanding("acme.firmkit.cloud", "acme", []));
  assert.ok(ownLanding("shop--acme.openpolsia.app", "acme", []));
  assert.ok(ownLanding("acme.example", "acme", ["acme.example"]));
  assert.ok(!ownLanding("shop--preview-abc--acme.openpolsia.app", "acme", []));
  assert.ok(!ownLanding("evil.example", "acme", ["acme.example"]));
  assert.ok(!ownLanding("other.openpolsia.app", "acme", []));
  const d = fresh();
  const out = await draftCampaign(env(d), company, { ...googleDraft, landingUrl: "https://evil.example/x" }, undefined, Date.now(), ["acme.example"]);
  assert.match((out as any).error, /company's own site/);
  assert.ok((await draftCampaign(env(d), company, { ...googleDraft, landingUrl: "https://acme.openpolsia.app/x" }, undefined, Date.now(), [])).ok);
});

await test("our own company (ADS_SHARED_ACCOUNT_COMPANY) also lands on firmkit.ai itself; no other company does, and no other host of ours", async () => {
  const d = fresh();
  const draft = (e: any, landingUrl: string) => draftCampaign(e, company, { ...googleDraft, landingUrl }, undefined, Date.now(), []);
  assert.ok((await draft(env(d), "https://firmkit.ai/?ref=google-ad-1")).ok);
  for (const other of ["beta", ""]) assert.match(((await draft(env(d, { ADS_SHARED_ACCOUNT_COMPANY: other }), "https://firmkit.ai/")) as any).error, /company's own site/);
  for (const host of ["www.firmkit.ai", "mail.firmkit.ai", "firmkit.cc", "openpolsia.com", "firmkit.ai.evil.example", "other.firmkit.cloud"]) {
    assert.ok(!ourSite(env(d), "c1", host), host);
    assert.match(((await draft(env(d), `https://${host}/`)) as any).error, /company's own site/, host);
  }
  // The same at approval and in the hourly reading; a redirect to another host of ours is off its pages
  const pages: Record<string, () => Response> = { "https://firmkit.ai/?ref=google-ad-1": () => new Response("<p>Run your business with the AI you already use.</p>") };
  const reads = (more: Record<string, string> = {}) => Object.assign(env(d, more), { adsPageFetch: async (r: Request) => pages[r.url]?.() ?? new Response("not found", { status: 404 }) });
  const o = { campaignId: "adc_ours", companyId: "c1", hash: "h", url: "https://firmkit.ai/?ref=google-ad-1" };
  assert.match(((await snapshotLanding(reads({ ADS_SHARED_ACCOUNT_COMPANY: "beta" }), o)) as any).why, /not the company's own pages/);
  pages["https://firmkit.ai/?ref=google-ad-1"] = () => new Response(null, { status: 302, headers: { location: "https://firmkit.cc/" } });
  assert.match(((await snapshotLanding(reads(), o)) as any).why, /firmkit\.cc, not the company's own pages/);
  pages["https://firmkit.ai/?ref=google-ad-1"] = () => new Response("<p>Run your business with the AI you already use.</p>");
  assert.ok((await snapshotLanding(reads(), o)).ok);
});

await test("an admin's test approval never spends, also with ADS_LIVE on: made paused, and neither the founder's agent nor an admin resumes it; the owner's click on the confirm page does go live", async () => {
  reset();
  const d = fresh(500, 30);
  const e = env(d, { ADS_LIVE: "1", ADMIN_EMAILS: String((d.db.prepare(`SELECT email FROM "user" WHERE id = 'u1'`).get() as any).email) });
  const url = new URL("https://openpolsia.com/admin/api/ads/campaign");
  const admin = async (body: unknown) => (await handleAdsAdmin(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), e, url, { userId: "u1", label: "token:t1" }))!;
  const made = ((await draftCampaign(e, company, googleDraft)) as any).row;
  assert.equal((await admin({ action: "approve", id: made.id })).status, 200);
  const row = (await getCampaign(e.DB, "c1", made.id))!;
  assert.deepEqual([row.status, row.pause_reason, row.live], ["paused", "waiting", 0]);
  for (const by of ["founder", "admin"] as const) assert.match(((await resumeCampaign(e, row, Date.now(), by)) as any).error, /didn't approve this version on its confirm page/);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", made.id))!.status, "paused");
  // An older click that never launched (over 24 hours ago: a draft again) doesn't make an admin's test go live either
  const old = await approved(e);
  d.db.prepare(`UPDATE ad_approval SET created_at = ?1, emailed_at = ?1 WHERE campaign_id = ?2`).run(new Date(Date.now() - 2 * DAY).toISOString(), old.id);
  d.db.prepare(`UPDATE ad_campaign SET status = 'draft' WHERE id = ?`).run(old.id);
  assert.equal((await admin({ action: "approve", id: old.id })).status, 200);
  assert.equal((await getCampaign(e.DB, "c1", old.id))!.status, "paused");
  const clicked = await approved(e);
  assert.ok((await approveCampaign(e, "c1", clicked.id, clicked.spec_hash) as any).result);
  assert.equal((await getCampaign(e.DB, "c1", clicked.id))!.status, "active");
});

await test("production: real ad spend (ADS_LIVE) is on for our own company only", () => {
  const vars = JSON.parse(readFileSync("wrangler.json", "utf8")).env.prod.vars;
  assert.deepEqual([vars.ADS_LIVE, vars.ADS, vars.ADS_SHARED_ACCOUNT_COMPANY], ["1", OUR_COMPANY_ID, OUR_COMPANY_ID]);
});

// ---------- One advertiser per account; suspensions ----------

await test("our shared accounts carry only our own company's ads: another company gets its own account or a clear no; a suspended advertiser gets no new account (nor its owner's other companies)", async () => {
  reset();
  const d = fresh(500);
  const now = new Date().toISOString();
  d.db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c3', 'u1', 'Beta', 'beta', 'manual', '${now}', 1);
    INSERT INTO company_identity (company_id, organization, country, updated_at) VALUES ('c3', 'Beta B.V.', 'NL', '${now}');
    INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c3', 'u1', 'topup', 500000000, 'topup:cs_c3', '2026-01-01T00:00:00.000Z')`);
  const e = env(d);
  const beta = { id: "c3", slug: "beta" };
  // Meta: refused before anything is made
  const m = await draftCampaign(e, beta, { ...googleDraft, network: "meta", headlines: ["Hi"], descriptions: ["Text"], keywords: undefined, image: "ads/hero.jpg" });
  assert.match((m as any).error, /Meta.*isn't available: not available for this company yet: Meta allows one advertiser per ad account/);
  const s = await adsStatus(e, beta);
  assert.equal(s.networks.find((n) => n.network === "meta")!.available, false);
  // Google: its own client account refused (Explorer): no fallback to ours
  const g = await draftCampaign(e, beta, googleDraft);
  assert.ok(g.ok);
  e.DB.prepare(`UPDATE ad_campaign SET status = 'proposed' WHERE id = ?`).bind((g as any).row.id).runNow();
  e.DB.prepare(`INSERT INTO ad_approval (campaign_id, spec_hash, company_id, user_id, declarations, consumer, created_at, emailed_at) VALUES (?, ?, 'c3', 'u1', '[]', 0, ?, ?)`).bind((g as any).row.id, (g as any).row.spec_hash, new Date().toISOString(), new Date().toISOString()).runNow();
  const out = await approveCampaign(e, "c3", (g as any).row.id, (g as any).row.spec_hash);
  assert.match((out as any).result, /isn't available for this company yet: Google allows one advertiser per ad account/);
  assert.ok(!calls.some((x) => x.url.pathname.includes("6154542647")), "never our shared account");
  assert.equal(d.db.prepare(`SELECT COUNT(*) AS n FROM ad_account WHERE company_id = 'c3'`).get()!.n, 0);
  // With client accounts allowed it gets its own
  net.clientAccounts = true;
  const l3 = await launchCampaign(e, "c3", (g as any).row.id);
  assert.ok(l3.ok, (l3 as any).error);
  assert.equal(JSON.parse((await getCampaign(e.DB, "c3", (g as any).row.id))!.ext).account, "7777777777");
  net.clientAccounts = false;
  // Suspended on Google: stopped, and no new Google account for its owner's other company either
  const sus = await recordSuspension(e, "c3", "google", "policy: circumvention test", "admin");
  assert.equal(sus.stopped, 1);
  assert.equal((await getCampaign(e.DB, "c3", (g as any).row.id))!.status, "closed");
  d.db.exec(`DELETE FROM ad_account WHERE company_id = 'c1'`);
  const r = await approved(e);
  // The person is held for a review first (every campaign paused, Tier 0)
  assert.match(((await approveCampaign(e, "c1", r.id, r.spec_hash)) as any).result, /paused for a person's review \(Google Ads suspended or warned/);
  d.db.exec(`UPDATE ad_hold SET cleared_at = '${new Date().toISOString()}'`);
  const again = await launchCampaign(e, "c1", r.id);
  assert.match((again as any).error, /Google Ads suspended this advertiser.*new account would get around the suspension/);
  assert.equal(balance(d.db) <= 500, true);
  // The same person under another account (a shared card): no Google account there either
  d.db.exec(`UPDATE ad_suspension SET user_id = 'u9', company_id = 'c9'`);
  assert.ok((await launchCampaign(e, "c1", r.id)).ok, "another person's suspension doesn't block");
  const r2 = await approved(e);
  d.db.exec(`DELETE FROM ad_account WHERE company_id = 'c1'`);
  await recordKey(e, "u9", "card", "fp_shared");
  await recordKey(e, "u1", "card", "fp_shared");
  assert.match(((await approveCampaign(e, "c1", r2.id, r2.spec_hash)) as any).result, /Google Ads suspended this advertiser/);
});

// ---------- Microsoft Advertising ----------

await test("Microsoft: the admin's code gives a refresh token stored sealed, rolled at each refresh; our account for our own company only; campaign PAUSED with countries from the geo file, ad group, keywords, responsive search ad; numbers from the zipped report; pause and delete", async () => {
  reset();
  const d = fresh(500);
  setRatesForTests({ USD: 1.25 });
  const e = env(d, { MSADS_CLIENT_ID: "ms-app", MSADS_CLIENT_SECRET: "ms-secret", MSADS_DEVELOPER_TOKEN: "ms-dev-token" });
  assert.equal((await adsStatus(env(d), company)).networks.find((n) => n.network === "microsoft")!.available, false);
  await msExchangeCode(e, "the-code", "https://openpolsia.com/api/ads/microsoft/callback");
  const sealed = (d.db.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'microsoft'`).get() as any).sealed;
  assert.ok(sealed && !sealed.includes("ms-refresh"), "sealed");
  // Another company: not on our account
  d.db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c4', 'u1', 'Gamma', 'gamma', 'manual', '2026-12-01', 1); INSERT INTO company_identity (company_id, organization, country, updated_at) VALUES ('c4', 'Gamma B.V.', 'NL', 'x')`);
  assert.match(((await draftCampaign(e, { id: "c4", slug: "gamma" }, { ...googleDraft, network: "microsoft" })) as any).error, /Aggregator/);
  const row = await approved(e, { ...googleDraft, network: "microsoft", countries: ["NL", "US"] });
  // The first access token expired at once: a refresh with the stored token, which rolls
  await new Promise((r) => setTimeout(r, 1100));
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /set aside/, JSON.stringify(out));
  assert.deepEqual(ms.refreshes.slice(0, 1), ["ms-refresh-1"]);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual(JSON.parse(c.ext), { account: "189418403", campaign: "5551", adGroup: "5552", ad: "5553", targets: "1" });
  const camp = ms.calls.find((x) => x.path.endsWith("/Campaigns") && x.method === "POST")!.body;
  assert.equal(camp.Campaigns[0].Status, "Paused");
  assert.equal(camp.Campaigns[0].BiddingScheme.Type, "MaxClicks", "the REST name");
  assert.equal(camp.Campaigns[0].DailyBudget, 8, "$10 a day at 1.25 dollars a euro");
  assert.match(camp.Campaigns[0].Name, /^fk:acme /);
  const crit = ms.calls.find((x) => x.path.endsWith("/CampaignCriterions"))!.body;
  assert.deepEqual(crit.CampaignCriterions.map((x: any) => x.Criterion.LocationId), ["160", "190"]);
  const ad = ms.calls.find((x) => x.path.endsWith("/Ads"))!.body.Ads[0];
  assert.equal(ad.Type, "ResponsiveSearch");
  assert.equal(ad.Headlines.length, 3);
  assert.equal(ms.calls.find((x) => x.path.endsWith("/Keywords"))!.body.Keywords[0].MatchType, "Phrase");
  // Numbers: the summary report (12.50 euros = 15.63 dollars)
  d.db.prepare(`UPDATE ad_campaign SET live = 1 WHERE id = ?`).run(row.id);
  await adsTick(e);
  d.db.prepare(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = ?`).run(row.id);
  const n = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(n.spent_micros, 15_625_000);
  assert.equal(n.clicks, 9);
  const rep = ms.calls.find((x) => x.path.endsWith("/GenerateReport/Submit"))!.body.ReportRequest;
  assert.equal(rep.Aggregation, "Summary");
  assert.deepEqual(rep.Scope.Campaigns, [{ AccountId: "189418403", CampaignId: "5551" }]);
  // Pause and stop (removed after the settle wait)
  assert.ok((await pauseCampaign(e, n, "founder")).ok);
  assert.deepEqual(ms.calls.filter((x) => x.method === "PUT").at(-1)!.body.Campaigns, [{ Id: "5551", Status: "Paused" }]);
  const st = await stopCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder");
  assert.ok(st.ok);
  await adsTick(e, Date.now() + 4 * DAY);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "closed");
  assert.ok(ms.calls.some((x) => x.method === "DELETE" && x.body.CampaignIds[0] === "5551"));
  // The rolled refresh token is the one kept
  assert.notEqual((d.db.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'microsoft'`).get() as any).sealed, sealed);
  // A rolled token never overwrites a newer sign-in (compare-and-set on the version)
  assert.equal(await storeMsRefreshToken(e, "stale-roll", Date.now(), "an-old-version"), null);
  assert.deepEqual(csvLine('"a,b","c""d",e'), ["a,b", 'c"d', "e"]);
  assert.equal(await unzipOne(zipOf("x.csv", "hello")), "hello");
  setRatesForTests(null);
});

// ---------- VAT, and the month's end ----------

// "Now" is in December 2026: the first reading is that month's, the test's next ones are of January and February
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });
await test("no VAT on ads (it was paid with the credit): network cost + 10%, also in the Netherlands with VAT on credit; the month's end fixes what ran, cost and fee apart, once, without Stripe", async () => {
  reset();
  stripe.calls = [];
  const d = fresh(500);
  const e = env(d, { ADS_STRIPE_SECRET_KEY: "sk_test_bv", STRIPE_TAX: "1" });
  assert.ok((await setBusinessNumbers(e.DB, "c1", { registrationNumber: "12345678" })).ok);
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.prepare(`UPDATE ad_campaign SET live = 1 WHERE id = ?`).run(row.id);
  net.googleSpend = 10_000_000;
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.charged_micros, 11_000_000);
  // Nothing before the month is over; the first reading in January keeps December's
  assert.equal(await closeMonth(e.DB, "c1", "2026-11"), null);
  const jan = Date.parse("2027-01-01T01:00:00Z");
  net.googleSpend = 12_000_000;
  await adsTick(e, jan);
  const snap = d.db.prepare(`SELECT period, billable_micros FROM ad_campaign_period WHERE campaign_id = ?`).all(row.id).map((r: any) => ({ ...r }));
  assert.deepEqual(snap, [{ period: "2026-12", billable_micros: 10_000_000 }], "December's, not January's");
  // Cut off half-way: nothing of it is booked; the next day does it all
  const broken = { ...e, DB: { ...e.DB, prepare: (s: string) => e.DB.prepare(s), batch: async () => { throw new Error("gone"); } } } as any;
  assert.equal(await closeMonths(broken, jan), 0);
  assert.deepEqual([d.db.prepare(`SELECT COUNT(*) AS n FROM ad_invoice`).get(), (await getCampaign(e.DB, "c1", row.id))!.invoiced_micros].map((x: any) => x.n ?? x), [0, 0]);
  // Two runs at the same moment: one
  assert.equal((await closeMonths(e, jan)) + (await closeMonths(e, jan)), 1);
  assert.deepEqual({ ...(d.db.prepare(`SELECT period, media_micros, fee_micros, total_cents, tax_cents, status FROM ad_invoice`).get() as any) }, { period: "2026-12", media_micros: 10_000_000, fee_micros: 1_000_000, total_cents: 1100, tax_cents: 0, status: "paid" });
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.invoiced_micros, 10_000_000);
  assert.equal(await closeMonth(e.DB, "c1", "2026-12"), null, "once");
  // January's: only what ran since
  await adsTick(e, Date.parse("2027-02-01T01:00:00Z"));
  assert.deepEqual(await closeMonth(e.DB, "c1", "2027-01"), { mediaUsd: 2, feeUsd: 0.2 });
  assert.ok(!stripe.calls.some((c) => /invoice|customer/.test(c.path)), "no invoice of its own: the purchase of the credit has it");
});
mock.timers.reset();

// ---------- The confirm page, the declarations, the email (PR B) ----------

await test("the confirm page: seller, price with VAT, the ad-library notice, the declarations (required), the consumer's start-now box when there is no registration number, \"Confirm and pay up to $X\"; the click stores them; the card's action needs that record; the confirmation email with the withdrawal form; UK and Swiss consumers refused", async () => {
  reset();
  emails.length = 0;
  const d = fresh(500);
  const e = env(d, { RESEND_API_KEY: "re_test" });
  const row = await approved(e, googleDraft, { click: false });
  const card = { title: "Ad campaign: Invoices NL on Google Ads", payload: { network: "Google Ads", total_cap: "$110.00", _action: ADS_CAMPAIGN_ACTION, _campaign: row.id, _hash: row.spec_hash } };
  const v = (await adsApprovalView(e.DB, { id: "c1", name: "Acme" }, card))!;
  assert.equal(v.consumer, true, "no registration number: a consumer");
  const html = adsApprovalPageHTML((t, b) => `<title>${t}</title>${b}`, v, "/mcp/approve/x");
  assert.match(html, /Confirm and pay up to \$110\.00/);
  assert.match(html, /KvK 42216559/);
  assert.match(html, /paid for by <strong>Wilmake B\.V\.<\/strong>/);
  assert.match(html, /public ad library/);
  assert.match(html, /name="declare" value="yes" required/);
  assert.match(html, /not political advertising \(EU Regulation 2024\/900\)/);
  assert.match(html, /name="start_now" value="yes" required/);
  assert.match(html, /formnovalidate/);
  assert.doesNotMatch(html, /right of withdrawal ends once it starts/);
  // The card's action without the click's record: nothing approved
  assert.match(((await approveCampaign(e, "c1", row.id, row.spec_hash)) as any).error, /confirm page, with the declarations/);
  // The click: both boxes needed for a consumer
  const click = (f: string) => recordApproval(e.DB, { companyId: "c1", campaignId: row.id, hash: row.spec_hash, userId: "u1", form: new URLSearchParams(f + "&status=" + encodeURIComponent(statusKey(v))), ip: "203.0.113.9", userAgent: "test" });
  assert.match(((await click("decision=approve")) as any).error, /Tick the declarations/);
  assert.match(((await click("decision=approve&declare=yes")) as any).error, /Start now/);
  assert.ok((await click("decision=approve&declare=yes&start_now=yes")).ok);
  const rec = d.db.prepare(`SELECT * FROM ad_approval WHERE campaign_id = ?`).get(row.id) as any;
  assert.equal(rec.consumer, 1);
  assert.match(rec.consumer_text, /Start now/);
  assert.match(rec.declarations, /sanctions list/);
  assert.equal(rec.ip, "203.0.113.9");
  const out = await approveCampaign(e, "c1", row.id, row.spec_hash);
  assert.match((out as any).result, /set aside/);
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Your ad campaign "Invoices NL": approved/);
  assert.match(emails[0].text, /Model withdrawal form/);
  assert.match(emails[0].text, /Start now/);
  assert.match(emails[0].text, /KvK 42216559/);
  assert.ok((d.db.prepare(`SELECT emailed_at FROM ad_approval WHERE campaign_id = ?`).get(row.id) as any).emailed_at);
  // A business: no consumer box, the Google guide line
  d.db.exec(`INSERT INTO ad_profile (company_id, registration_number, updated_at) VALUES ('c1', '12345678', 'x') ON CONFLICT(company_id) DO UPDATE SET registration_number = '12345678'`);
  const v2 = (await adsApprovalView(e.DB, { id: "c1", name: "Acme" }, card))!;
  assert.equal(v2.consumer, false);
  assert.doesNotMatch(adsApprovalPageHTML((t, b) => b, v2, "/x"), /start_now/);
  // UK consumers: no ads (the page, the click, the payment)
  d.db.exec(`DELETE FROM ad_profile; UPDATE company_identity SET country = 'GB' WHERE company_id = 'c1'`);
  const v3 = (await adsApprovalView(e.DB, { id: "c1", name: "Acme" }, card))!;
  assert.match(adsApprovalPageHTML((t, b) => b, v3, "/x"), /businesses only/);
  assert.match(((await click("decision=approve&declare=yes&start_now=yes")) as any).error, /businesses only/);
  assert.match(((await campaignMoney(env(d), { companyId: "c1", userId: "u1", micros: 100e6 })) as any).error, /businesses only/);
  // A job ad reaches all adults
  d.db.exec(`UPDATE company_identity SET country = 'NL' WHERE company_id = 'c1'`);
  const job = await draftCampaign(e, company, { ...googleDraft, category: "job", ageMin: 30 });
  assert.equal(JSON.parse((job as any).row.spec).ageMin, 18);
  // No email could be sent: approved, but nothing starts (not even by the AI's launch) until it is
  const r2 = await approved(e, googleDraft);
  d.db.prepare(`UPDATE ad_approval SET emailed_at = NULL WHERE campaign_id = ?`).run(r2.id);
  assert.match(((await approveCampaign(env(d), "c1", r2.id, r2.spec_hash)) as any).result, /starts once we could email you/);
  assert.match(((await launchCampaign(env(d), "c1", r2.id)) as any).error, /confirmation email/);
  assert.equal((await getCampaign(e.DB, "c1", r2.id))!.reserved_micros, 0);
});

// ---------- KYC and sanctions (PR C) ----------

await test("KYC before the first campaign (a verified live Stripe Connect account, else Stripe Identity; 18+; not a blocked country); the sanctions lists parsed and loaded; a possible match freezes and pauses until a person decides; blocked countries refused", async () => {
  reset();
  stripe.calls = [];
  const d = fresh(500);
  const e = env(d, { ADS_STRIPE_SECRET_KEY: "sk_test_bv", ADS_STRIPE_WEBHOOK_SECRET: "whsec_bv" });
  // Not verified: no launch; the identity link
  d.db.exec(`DELETE FROM ad_kyc`);
  const row = await approved(e);
  assert.match(((await approveCampaign(e, "c1", row.id, row.spec_hash)) as any).result, /verifies who they are first/);
  const k = await startKyc(e, "u1", "https://openpolsia.com/?v");
  assert.equal((k as any).url, "https://verify.stripe.com/x");
  const vs = stripe.calls.find((x) => x.path === "/v1/identity/verification_sessions")!.form;
  assert.equal(vs.get("options[document][require_matching_selfie]"), "true");
  // Stripe says verified: the session read back; under 18 fails, an adult passes
  stripe.identity = { first_name: "Ada", last_name: "Lovelace", dob: { year: 2015, month: 1, day: 1 }, address: { country: "NL" } };
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u1" } } } }), e);
  assert.equal((d.db.prepare(`SELECT status, reason FROM ad_kyc`).get() as any).reason, "under 18");
  // A Russian document with a Dutch address: refused
  d.db.exec(`UPDATE ad_kyc SET status = 'pending', reason = NULL`);
  stripe.identity = { first_name: "Ada", last_name: "Lovelace", dob: { year: 1990, month: 5, day: 1 }, address: { country: "NL" } };
  stripe.docCountry = "RU";
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u1" } } } }), e);
  assert.equal((d.db.prepare(`SELECT reason FROM ad_kyc`).get() as any).reason, "a blocked country");
  stripe.docCountry = "NL";
  // Someone else's ID: a person reviews it
  d.db.exec(`UPDATE ad_kyc SET status = 'pending', reason = NULL`);
  stripe.identity = { first_name: "Bob", last_name: "Stranger", dob: { year: 1990, month: 5, day: 1 }, address: { country: "NL" } };
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u1" } } } }), e);
  assert.deepEqual({ ...(d.db.prepare(`SELECT status, reason FROM ad_kyc`).get() as any) }, { status: "review", reason: "the ID's name doesn't match the account" });
  d.db.exec(`UPDATE ad_kyc SET status = 'pending', reason = NULL`);
  stripe.identity = { first_name: "Ada", last_name: "Lovelace", dob: { year: 1990, month: 5, day: 1 }, address: { country: "NL" } };
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u1" } } } }), e);
  assert.deepEqual({ ...(d.db.prepare(`SELECT status, name, birth_year FROM ad_kyc`).get() as any) }, { status: "verified", name: "Ada Lovelace", birth_year: 1990 });
  assert.ok(stripe.calls.some((x) => x.path === "/v1/identity/verification_sessions/vs_1/redact"), "the images go at Stripe");
  // A redelivered event (the session now redacted) changes nothing
  stripe.identity = { first_name: "", last_name: "" };
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u1" } } } }), e);
  assert.equal((d.db.prepare(`SELECT status FROM ad_kyc`).get() as any).status, "verified");
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  assert.equal(ageOn(2008, 12, 9, Date.parse("2026-12-08T12:00:00Z")), 17, "the day before the 18th birthday");
  assert.equal(ageOn(2008, 12, 8, Date.parse("2026-12-08T12:00:00Z")), 18);
  assert.ok(blockedRegion("UA", "43") && blockedRegion("UA", "Crimea") && !blockedRegion("UA", "30"));
  // The lists: each format parsed into names
  const lines = (text: string) => async function* () { for (const l of text.split("\n")) yield l; };
  const many = (f: (i: number) => string) => Array.from({ length: 250 }, (_, i) => f(i)).join("\n");
  assert.equal(await loadSanctionList(e, "ofac", Date.now(), lines(many((i) => `${i},"PERSON${i}, Bad",individual`)) as any), 250);
  assert.equal(await loadSanctionList(e, "ofac_alt", Date.now(), lines(many((i) => `${i},1,"aka","Wagner Group${i}x",-0-`)) as any), 250);
  assert.equal(await loadSanctionList(e, "eu", Date.now(), lines("Entity_Id;NameAlias_WholeName\n" + many((i) => `${i};Evil Corp ${i}x`)) as any), 250);
  assert.equal(await loadSanctionList(e, "uk", Date.now(), lines("Last Updated,x\nName 6,Name 1,Name 2,Name 3,Name 4,Name 5\n" + many((i) => `SMITH${i},John,,,,`)) as any), 250);
  assert.equal(await loadSanctionList(e, "un", Date.now(), lines(many((i) => `<INDIVIDUAL><FIRST_NAME>Ivan${i}</FIRST_NAME><SECOND_NAME>Petrov</SECOND_NAME></INDIVIDUAL>`)) as any), 250);
  await assert.rejects(loadSanctionList(e, "ofac", Date.now(), lines("1,ONLY, One,x") as any), /not OFAC's SDN.CSV/);
  assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_sanction_name WHERE source = 'ofac'`).get() as any).n, 250, "a broken download keeps the last list");
  assert.ok(await listsReady(e.DB));
  assert.equal((await screenName(e.DB, "Bad Person7"))[0].source, "ofac");
  assert.equal((await screenName(e.DB, "Ada Lovelace")).length, 0);
  // A business with a legal form, a listed group inside its name
  assert.equal((await screenName(e.DB, "Wagner Group7x Trading LLC"))[0].source, "ofac_alt");
  // Legal forms out of both sides; a listed name inside a longer business name
  assert.equal((await screenName(e.DB, "Evil 7x Trading BV"))[0].source, "eu");
  // A founder on a list: frozen, paused by the tick, no refund, until a person clears it
  d.db.exec(`UPDATE "user" SET name = 'John Smith3' WHERE id = 'u1'`);
  const r2 = await approved(e);
  assert.match(((await approveCampaign(e, "c1", r2.id, r2.spec_hash)) as any).result, /sanctions check needs a person/);
  assert.equal((d.db.prepare(`SELECT frozen_reason FROM ad_profile WHERE company_id = 'c1'`).get() as any).frozen_reason, "sanctions");
  await assert.rejects(returnUnused(e, "c1", "u1", { reason: "ended" }), /frozen/);
  // A person clears it: not raised again for the same pair
  d.db.exec(`UPDATE ad_sanction_hit SET status = 'cleared'; UPDATE ad_profile SET frozen_at = NULL, frozen_reason = NULL`);
  assert.ok((await screenFounder(e, "u1", "c1")).ok);
  // Blocked countries: the identity's
  d.db.exec(`UPDATE "user" SET name = 'Ada' WHERE id = 'u1'; DELETE FROM ad_sanction_hit; UPDATE ad_profile SET frozen_at = NULL; UPDATE company_identity SET country = 'RU'`);
  assert.match(((await screenFounder(e, "u1", "c1")) as any).why, /Russia/);
  assert.match(((await campaignMoney(e, { companyId: "c1", userId: "u1", micros: 50e6 })) as any).error, /Russia/);
});

await test("OFAC interim: the EU, UN and UK lists are required, OFAC isn't; a pushed SDN.CSV (multi-line records), ALT.CSV or SDN.XML loads and screens; only OFAC's lists are pushed; a daily admin alert while OFAC is stale", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADMIN_EMAILS: "admin@firmkit.ai", RESEND_API_KEY: "re_test" });
  // No OFAC copy at all: launches still pass the gate (EU, UN, UK fresh)
  d.db.exec(`DELETE FROM ad_sanction_source WHERE source IN ('ofac', 'ofac_alt')`);
  assert.ok(await listsReady(e.DB));
  assert.ok((await screenFounder(e, "u1", "c1")).ok);
  // A required list older than 3 days: nothing launches
  d.db.exec(`UPDATE ad_sanction_source SET loaded_at = '${new Date(Date.now() - 4 * DAY).toISOString()}' WHERE source = 'uk'`);
  assert.equal(await listsReady(e.DB), false);
  assert.match(((await screenFounder(e, "u1", "c1")) as any).why, /aren't loaded yet/);
  d.db.exec(`UPDATE ad_sanction_source SET loaded_at = '${new Date().toISOString()}' WHERE source = 'uk'`);
  // OFAC missing: one admin email a day, "OFAC list stale"
  emails.length = 0;
  assert.equal((await ofacState(e.DB)).fresh, false);
  assert.equal(await ofacStaleAlert(e), true);
  assert.equal(await ofacStaleAlert(e), false, "once a day");
  assert.equal(emails[0].subject, "Ads: OFAC list stale");
  assert.match(emails[0].html, /never loaded/);
  // Pushed: SDN.CSV with a record over two lines (a quoted remark) and OFAC's end-of-file mark
  const rows = Array.from({ length: 249 }, (_, i) => `${i},"PERSON${i}, Bad",individual,-0- ,"SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- `);
  rows.push(`999,"NORTHWIND TRADING",-0- ,"RUSSIA-EO14024",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"a.k.a. 'NW';\nLinked To: SOMEONE."`, "\x1a");
  assert.deepEqual(await loadSanctionText(e, "ofac", "﻿" + rows.join("\r\n")), { ofac: 250 });
  assert.equal((await screenName(e.DB, "Northwind Trading LLC"))[0].source, "ofac");
  assert.equal((await screenName(e.DB, "Bad Person7"))[0].name, "Bad PERSON7");
  // The aliases (ALT.CSV) still missing: stale, and the email says which
  assert.deepEqual((await ofacState(e.DB)).stale, ["ofac_alt"]);
  d.db.exec(`DELETE FROM alert_log`);
  emails.length = 0;
  assert.equal(await ofacStaleAlert(e), true);
  assert.match(emails[0].html, /ALT\.CSV was never loaded/);
  // ALT.CSV
  const alt = Array.from({ length: 250 }, (_, i) => `${i},${i},"aka","Wagner Group${i}x",-0- `).join("\n");
  assert.deepEqual(await loadSanctionText(e, "ofac_alt", alt), { ofac_alt: 250 });
  assert.equal((await ofacState(e.DB)).fresh, true);
  d.db.exec(`DELETE FROM alert_log`);
  assert.equal(await ofacStaleAlert(e), false, "fresh: no alert");
  // The wrong file for a list (ALT.CSV as ofac, SDN.CSV as ofac_alt, ids for names): refused, the copy stays
  await assert.rejects(loadSanctionText(e, "ofac", alt), /not OFAC's SDN\.CSV/);
  await assert.rejects(loadSanctionText(e, "ofac_alt", rows.join("\n")), /not OFAC's ALT\.CSV/);
  await assert.rejects(loadSanctionText(e, "ofac", Array.from({ length: 300 }, (_, i) => `${i},"${100000 + i}",individual`).join("\n")), /without letters/);
  // A stray quote that never closes: refused
  await assert.rejects(loadSanctionText(e, "ofac", rows.join("\n") + `\n1000,"BROKEN,individual\n` + "x,".repeat(60_000)), /never ends/);
  // ... and a load that stopped half-way leaves no rows behind
  assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_sanction_name WHERE source = 'ofac' AND version != (SELECT version FROM ad_sanction_source WHERE source = 'ofac')`).get() as any).n, 0);
  assert.equal((await screenName(e.DB, "Bad Person7"))[0].name, "Bad PERSON7");
  // SDN.XML fills both: names as SDN.CSV's, aliases as ALT.CSV's (so a CSV push after it still compares)
  const xml = [`<?xml version="1.0" standalone="yes"?>`, `<sdnList xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML">`];
  for (let i = 0; i < 250; i++) xml.push(`<sdnEntry><uid>${i}</uid><firstName>Ivan${i}</firstName><lastName>PETROV</lastName><sdnType>Individual</sdnType>`, `<akaList><aka><uid>${1000 + i}</uid><type>a.k.a.</type><lastName>SMITH &amp; SONS${i} &#x41;G</lastName></aka></akaList></sdnEntry>`);
  xml.push(`</sdnList>`);
  assert.deepEqual(await loadSanctionText(e, "ofac", xml.join("\n")), { ofac: 250, ofac_alt: 250 });
  assert.equal((await screenName(e.DB, "Ivan7 Petrov"))[0].source, "ofac");
  assert.deepEqual({ ...(await screenName(e.DB, "Smith & Sons7"))[0] }, { source: "ofac_alt", name: "SMITH & SONS7 AG" });
  await assert.rejects(loadSanctionText(e, "ofac_alt", xml.join("\n")), /pushed as ofac/);
  assert.deepEqual(await loadSanctionText(e, "ofac", rows.join("\n")), { ofac: 250 });
  // Far fewer names than last time: the old copy stays
  const more = Array.from({ length: 400 }, (_, i) => `${i},"MORE${i}, Bad",individual`);
  assert.deepEqual(await loadSanctionText(e, "ofac", more.join("\n")), { ofac: 400 });
  await assert.rejects(loadSanctionText(e, "ofac", more.slice(0, 300).join("\n")), /only 300 names \(last time 400\)/);
  assert.equal((await screenName(e.DB, "Bad More350"))[0].source, "ofac");
  assert.deepEqual(await loadSanctionText(e, "ofac", rows.concat(more.slice(0, 150)).join("\n")), { ofac: 400 });
  // Only OFAC's lists are pushed
  await assert.rejects(loadSanctionText(e, "eu", rows.join("\n")), /Only OFAC/);
  // Two loads at once: the later one stays whole, the earlier one's rows go
  const t0 = Date.now();
  const slow = (async function* () {
    for (const l of rows.concat(more.slice(0, 150))) {
      await new Promise((r) => setTimeout(r, 0));
      yield l;
    }
  })();
  const early = loadSanctionList(e, "ofac", t0 + 1000, () => slow);
  const late = await loadSanctionList(e, "ofac", t0 + 2000, () => (async function* () { for (const l of rows.concat(more.slice(0, 150))) yield l; })());
  assert.equal(late, 400);
  await assert.rejects(early, /a later load replaced this one/);
  const live = d.db.prepare(`SELECT version FROM ad_sanction_source WHERE source = 'ofac'`).get() as any;
  assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_sanction_name WHERE source = 'ofac'`).get() as any).n, 400);
  assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_sanction_name WHERE source = 'ofac' AND version != ?`).get(live.version) as any).n, 0);
  // Stale after 7 days: the alert again, and the old copy still screens
  d.db.exec(`UPDATE ad_sanction_source SET loaded_at = '${new Date(Date.now() - 8 * DAY).toISOString()}' WHERE source = 'ofac'; DELETE FROM alert_log`);
  emails.length = 0;
  assert.equal(await ofacStaleAlert(e), true);
  assert.match(emails[0].html, /SDN\.CSV was last loaded .* more than 7 days ago/);
  assert.equal((await screenName(e.DB, "Bad Person7"))[0].source, "ofac");
  assert.ok(await listsReady(e.DB));
  // The admin's action: the file, the audit line, everyone screened again
  const admin = (body: unknown) => handleAdsAdmin(new Request("https://openpolsia.com/admin/api/ads/campaign", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), e, new URL("https://openpolsia.com/admin/api/ads/campaign"), { userId: "u1", label: "token:t1" });
  const ok = await (await admin({ action: "sanctions-upload", source: "ofac_alt", text: alt }))!.json();
  assert.deepEqual({ loaded: ok.loaded, screened: ok.screened }, { loaded: { ofac_alt: 250 }, screened: { screened: 1, hits: 0 } });
  const audit = d.db.prepare(`SELECT actor, detail FROM admin_audit ORDER BY rowid DESC LIMIT 1`).get() as any;
  assert.equal(audit.actor, "token:t1");
  assert.match(audit.detail, /"action":"sanctions-upload","source":"ofac_alt","loaded":\{"ofac_alt":250\},"chars":\d+,"sha256":"[0-9a-f]{64}"/);
  const bad = await admin({ action: "sanctions-upload", source: "uk", text: alt });
  assert.equal(bad!.status, 400);
  assert.match((await bad!.json()).error, /Only OFAC/);
  assert.equal((await admin({ action: "sanctions-upload", source: "ofac" }))!.status, 400);
});

// ---------- The fraud rules (PR D: tiers, funding, bans, automatic stops) ----------

await test("tiers rise with history: none before the ID check, €20 a day and €200 open at first, €75 after 30 days and €150 settled, €200 after 90 days and €1,000; a dispute or a rejected ad keeps a founder down", async () => {
  reset();
  const d = fresh(500);
  const e = env(d);
  // The seed: 130 days, $1,200 settled (= €1,091 at 1.1): Tier 3
  assert.equal((await founderStanding(e, "u1")).tier, 3);
  // New: verified today, nothing settled
  d.db.exec(`UPDATE ad_kyc SET verified_at = '${new Date().toISOString()}'; DELETE FROM ad_campaign WHERE id = 'adc_history'`);
  let st = await founderStanding(e, "u1");
  assert.deepEqual([st.tier, st.dailyEur, st.openEur, st.cardCapEur, st.dailyUsd], [1, 20, 200, 50, 22]);
  assert.match(String(st.next), /Tier 2.*30 days.*€150/);
  // 30 days and €150 settled (closed campaigns' network cost, or invoiced): Tier 2
  d.db.exec(`UPDATE ad_kyc SET verified_at = '${new Date(Date.now() - 31 * DAY).toISOString()}'`);
  d.db.exec(`INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, funding, spent_micros, charged_micros, invoiced_micros, launched_at, created_at, updated_at)
    VALUES ('adc_h2', 'c_old', 'u1', 'google', 'h', 'paused', '{}', 'h', 1000, 50000, 1000, 'balance', 400000000, 440000000, 170000000, '2026-01-01', '2026-01-01', '2026-01-01')`);
  st = await founderStanding(e, "u1");
  assert.deepEqual([st.tier, st.dailyEur, st.cardCapEur], [2, 75, 50]);
  // 60 days without a dispute: €250 by card
  d.db.exec(`UPDATE ad_kyc SET verified_at = '${new Date(Date.now() - 61 * DAY).toISOString()}'`);
  assert.equal((await founderStanding(e, "u1")).cardCapEur, 250);
  // A rejected ad in the last 30 days: back to Tier 1
  d.db.exec(`INSERT INTO ad_strike (user_id, company_id, campaign_id, network, kind, created_at) VALUES ('u1', 'c1', 'adc_x', 'google', 'rejected', '${new Date().toISOString()}')`);
  assert.equal((await founderStanding(e, "u1")).tier, 1);
  d.db.exec(`DELETE FROM ad_strike`);
  // A dispute ever: Tier 1 and the €50 card limit
  d.db.exec(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'dispute', -1000000, 'dispute:dp_old', '2026-01-01')`);
  st = await founderStanding(e, "u1");
  assert.deepEqual([st.tier, st.cardCapEur], [1, 50]);
  d.db.exec(`DELETE FROM wallet_ledger WHERE kind = 'dispute'; DELETE FROM ad_campaign WHERE id = 'adc_h2'`);
  // Tier 1 at launch: the company's daily budgets together within €20, the founder's open money within €200
  const big = await approved(e, { ...googleDraft, dailyBudgetUsd: 25, totalCapUsd: 100 });
  assert.match(((await approveCampaign(e, "c1", big.id, big.spec_hash)) as any).result, /Tier 1: a company's running campaigns may spend €20/);
  const wide = await approved(e, { ...googleDraft, dailyBudgetUsd: 10, totalCapUsd: 300 });
  assert.match(((await approveCampaign(e, "c1", wide.id, wide.spec_hash)) as any).result, /Tier 1: at most €200/);
  const fits = await approved(e, { ...googleDraft, dailyBudgetUsd: 15, totalCapUsd: 150 });
  assert.match(((await approveCampaign(e, "c1", fits.id, fits.spec_hash)) as any).result, /Approved/);
  const second = await approved(e, { ...googleDraft, dailyBudgetUsd: 10, totalCapUsd: 50 });
  assert.match(((await approveCampaign(e, "c1", second.id, second.spec_hash)) as any).result, /€20 \(about \$22\.00\) a day together/, "15 + 10 a day is over €20");
  // Not verified: Tier 0
  d.db.exec(`UPDATE ad_kyc SET status = 'pending'`);
  assert.equal((await founderStanding(e, "u1")).tier, 0);
  // The tools show it
  d.db.exec(`UPDATE ad_kyc SET status = 'verified'`);
  assert.equal(((await adsStatus(e, company)) as any).limits.tier, 1);
});

await test("automatic stops: a dispute or a fraud warning stops every campaign of the founder (Tier 0 until a person clears it), a lost dispute bans the person (their ID, cards and email under any account); 2 rejected ads in 7 days stop them; spend over 1.5x the daily budget pauses", async () => {
  reset();
  // (a new session)
  stripe.refunds = [];
  const d = fresh(500);
  const e = env(d, { ADS_STRIPE_SECRET_KEY: "sk_test_bv", ADS_STRIPE_WEBHOOK_SECRET: "whsec_bv", ADS_LIVE: "1", ADMIN_EMAILS: "admin@firmkit.ai", RESEND_API_KEY: "re_test" });
  d.db.prepare(`UPDATE ad_balance_ledger SET created_at = ? WHERE ref = 'topup:cs_test'`).run(new Date(Date.now() - 10 * DAY).toISOString());
  const live = async (input: Record<string, unknown> = googleDraft) => {
    const r = await approved(e, input);
    await approveCampaign(e, "c1", r.id, r.spec_hash);
    const c = (await getCampaign(e.DB, "c1", r.id))!;
    assert.equal(c.status, "active", c.last_error || "");
    return c;
  };
  // Rejected by the network: paused, a strike; the founder can't resume it
  const a = await live();
  net.googleApproval = "DISAPPROVED";
  emails.length = 0;
  await adsTick(e);
  let ca = (await getCampaign(e.DB, "c1", a.id))!;
  assert.deepEqual([ca.status, ca.pause_reason], ["paused", "rejected"]);
  assert.match(String(ca.last_error), /MISLEADING/);
  assert.match(((await resumeCampaign(e, ca)) as any).error, /only support resumes it/);
  assert.ok(emails.some((m) => /rejected/.test(m.subject)));
  assert.equal((await founderStanding(e, "u1")).tier, 1, "a rejected ad in 30 days: Tier 1");
  // A second rejection within 7 days: every campaign stops, Tier 0 pending review
  net.googleApproval = "APPROVED";
  d.db.exec(`DELETE FROM ad_strike`);
  d.db.exec(`INSERT INTO ad_strike (user_id, company_id, campaign_id, network, kind, created_at) VALUES ('u1', 'c1', 'adc_other', 'google', 'rejected', '${new Date().toISOString()}')`);
  const b = await approved(e, { ...googleDraft, dailyBudgetUsd: 5, totalCapUsd: 60 });
  d.db.exec(`UPDATE ad_kyc SET verified_at = '${new Date(Date.now() - 130 * DAY).toISOString()}'`);
  // (launched before the strike came in)
  d.db.exec(`DELETE FROM ad_strike`);
  await approveCampaign(e, "c1", b.id, b.spec_hash);
  d.db.exec(`INSERT INTO ad_strike (user_id, company_id, campaign_id, network, kind, created_at) VALUES ('u1', 'c1', 'adc_other', 'google', 'rejected', '${new Date().toISOString()}')`);
  // The network rejects the first campaign's ad again (read hourly: due for it, not for the new one)
  d.db.exec(`UPDATE ad_campaign SET pause_reason = NULL, status = 'active', reviewed_at = NULL WHERE id = '${a.id}'; UPDATE ad_campaign SET reviewed_at = '${new Date().toISOString()}' WHERE id = '${b.id}'`);
  net.googleApproval = "DISAPPROVED";
  await adsTick(e);
  net.googleApproval = "APPROVED";
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.pause_reason, "strikes");
  assert.equal((await getCampaign(e.DB, "c1", a.id))!.pause_reason, "rejected", "a reason only support resumes stays");
  assert.ok(d.db.prepare(`SELECT 1 FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get(), "held");
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.status, "paused");
  assert.equal((await founderStanding(e, "u1")).tier, 0);
  assert.match(((await resumeCampaign(e, (await getCampaign(e.DB, "c1", b.id))!)) as any).error, /person's review/);
  assert.match(((await campaignMoney(e, { companyId: "c1", userId: "u1", micros: 50e6 })) as any).error, /review/);
  // An admin clears it: the founder resumes what was only paused
  const admin = (body: unknown) => handleAdsAdmin(new Request("https://openpolsia.com/admin/api/ads/campaign", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), e, new URL("https://openpolsia.com/admin/api/ads/campaign"), { userId: "u1", label: "token:t1" });
  assert.equal((await (await admin({ action: "hold-clear", user: "u1" }))!.json()).cleared, 1);
  d.db.exec(`DELETE FROM ad_strike`);
  assert.ok((await resumeCampaign(e, (await getCampaign(e.DB, "c1", b.id))!)).ok);
  // Spend over 1.5x the daily budget since the day began: paused, the founder can't resume, an admin can
  net.googleSpend = 8_000_000;
  await adsTick(e);
  const cb = (await getCampaign(e.DB, "c1", b.id))!;
  assert.deepEqual([cb.status, cb.pause_reason], ["paused", "overspend"]);
  assert.match(((await resumeCampaign(e, cb)) as any).error, /only support/);
  // A hold meanwhile keeps the overspend reason (only support resumes it)
  await (await admin({ action: "stop-founder", user: "u1", reason: "Meta warned this advertiser" }))!.json();
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.pause_reason, "overspend");
  assert.equal((await (await admin({ action: "hold-clear", user: "u1" }))!.json()).cleared, 1);
  assert.ok((await resumeCampaign(e, cb, Date.now(), "admin")).ok);
  // Resumed by an admin: today's spend counts from now (the next tick doesn't pause it again)
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.status, "active");
  // A dispute of a payment for the balance that paid for ads (the wallet's webhook): every campaign of the founder paused, held
  d.db.exec(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 100000000, 'pi:pi_d', 'pi_d', '2026-01-01'), ('u1', 'topup', 100000000, 'pi:pi_w', 'pi_w', '2026-01-01');
    INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, paid_at, method) VALUES ('wallet:adc_d', 'c1', 'u1', 10000, 'usd', 'paid', '2026-01-01', '2026-01-01', 'wallet')`);
  await walletDispute(e, { id: "dp_9", payment: "pi_d", lost: false });
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.pause_reason, "dispute");
  assert.equal((d.db.prepare(`SELECT reason FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get() as any).reason.includes("disputed"), true);
  // Lost: the person is banned; another account of theirs (the same email, Gmail dots aside) too
  await walletDispute(e, { id: "dp_9", payment: "pi_d", lost: true });
  assert.match(String((await founderStanding(e, "u1")).why), /lost dispute/);
  d.db.exec(`UPDATE "user" SET email = 'ada.lovelace+ads@gmail.com' WHERE id = 'u1'`);
  await recordKey(e, "u1", "email", "ada.lovelace+ads@gmail.com");
  assert.equal(normEmail("Ada.Lovelace+x@googlemail.com"), "adalovelace@gmail.com");
  await recordKey(e, "u2", "email", "adalovelace@gmail.com");
  assert.deepEqual((await linkedUsers(e.DB, "u2")).sort(), ["u1", "u2"]);
  const s2 = await founderStanding(e, "u2");
  assert.equal(s2.tier, 0);
  assert.match(String(s2.why), /the same person as a banned account/);
  // Their ID under another account: the identity check goes to a person
  d.db.exec(`DELETE FROM ad_person_key WHERE user_id = 'u2'`);
  await recordKey(e, "u1", "id", "doc:NL:XY1234567");
  d.db.exec(`INSERT INTO ad_kyc (user_id, status, method, session_id, updated_at) VALUES ('u2', 'pending', 'identity', 'vs_1', '${new Date().toISOString()}')`);
  stripe.identity = { first_name: "Bob", last_name: "Free", dob: { year: 1990, month: 5, day: 1 }, address: { country: "NL" } };
  stripe.docNumber = "XY 1234567";
  d.db.exec(`UPDATE "user" SET name = 'Bob Free' WHERE id = 'u2'`);
  await handleAdsStripeWebhook(await stripeHook({ type: "identity.verification_session.verified", data: { object: { id: "vs_1", status: "verified", metadata: { ads_kyc: "1", user_id: "u2" } } } }), e);
  assert.match((d.db.prepare(`SELECT status, reason FROM ad_kyc WHERE user_id = 'u2'`).get() as any).reason, /banned from ads/);
  stripe.docNumber = undefined;
  // A fraud warning on a payment for the balance: every campaign paused, held; on another charge of the BV's: nothing
  d.db.exec(`DELETE FROM ad_ban; DELETE FROM ad_hold; UPDATE ad_profile SET frozen_at = NULL, frozen_reason = NULL`);
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = '${b.id}'`);
  assert.equal((await handleAdsStripeWebhook(await stripeHook({ type: "radar.early_fraud_warning.created", data: { object: { id: "issfr_0", payment_intent: "pi_other", charge: "ch_o" } } }), e)).status, 200);
  assert.equal(d.db.prepare(`SELECT 1 FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get(), undefined);
  // (an unsigned one does nothing)
  assert.equal((await handleAdsStripeWebhook(await stripeHook({ type: "radar.early_fraud_warning.created", data: { object: { id: "issfr_1", payment_intent: "pi_w" } } }, "whsec_wrong"), e)).status, 400);
  assert.equal((await getCampaign(e.DB, "c1", b.id))!.status, "active");
  await handleAdsStripeWebhook(await stripeHook({ type: "radar.early_fraud_warning.created", data: { object: { id: "issfr_1", payment_intent: "pi_w", charge: "ch_w" } } }), e);
  assert.deepEqual([(await getCampaign(e.DB, "c1", b.id))!.status, (await getCampaign(e.DB, "c1", b.id))!.pause_reason], ["paused", "fraud"]);
  assert.ok(d.db.prepare(`SELECT 1 FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get());
  // A network's suspension or warning recorded by an admin: held too (the suspension test covers the account)
  const ban = await (await admin({ action: "ban", user: "u2", reason: "fake documents" }))!.json();
  assert.equal(ban.banned, true);
  assert.match(String((await (await admin({ action: "standing", user: "u2" }))!.json()).banned), /fake documents/);
});
await test("the fraud rules' review cases: a ban stops the same person's other account on the next tick; a redelivered fraud warning after a person cleared it changes nothing; Microsoft's review", async () => {
  reset();
  stripe.calls = [];
  stripe.refunds = [];
  const d = fresh(500);
  const e = env(d, { ADS_STRIPE_SECRET_KEY: "sk_test_bv", ADS_STRIPE_WEBHOOK_SECRET: "whsec_bv", ADS_LIVE: "1", ADMIN_EMAILS: "admin@firmkit.ai", RESEND_API_KEY: "re_test" });
  // A fraud warning: held; cleared by a person; the same warning again changes nothing
  d.db.exec(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 10000000, 'pi:pi_f', 'pi_f', '2026-01-01')`);
  const efw = { type: "radar.early_fraud_warning.created", data: { object: { id: "issfr_9", payment_intent: "pi_f" } } };
  await handleAdsStripeWebhook(await stripeHook(efw), e);
  assert.ok(d.db.prepare(`SELECT 1 FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get());
  d.db.exec(`UPDATE ad_hold SET cleared_at = '${new Date().toISOString()}'`);
  await handleAdsStripeWebhook(await stripeHook(efw), e);
  assert.equal(d.db.prepare(`SELECT 1 FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get(), undefined);
  // A ban of another account of the same person: this account's running campaign stops on the next tick
  const r = await approved(e);
  await approveCampaign(e, "c1", r.id, r.spec_hash);
  d.db.prepare(`UPDATE ad_balance_ledger SET created_at = ? WHERE kind = 'topup'`).run(new Date(Date.now() - 10 * DAY).toISOString());
  await resumeCampaign(e, (await getCampaign(e.DB, "c1", r.id))!).catch(() => null);
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = '${r.id}'`);
  await recordKey(e, "u1", "id", "doc:NL:SAME1");
  await recordKey(e, "u2", "id", "doc:NL:SAME1");
  d.db.exec(`INSERT INTO ad_ban (user_id, reason, actor, created_at) VALUES ('u2', 'fraud', 'admin', '${new Date().toISOString()}')`);
  await adsTick(e);
  assert.deepEqual([(await getCampaign(e.DB, "c1", r.id))!.status, (await getCampaign(e.DB, "c1", r.id))!.pause_reason], ["paused", "banned"]);
});

await test("a wallet payment as Stripe has it: its charge's id comes along (without it a refund the ledger lacks is never booked)", async () => {
  // (Stripe's library asks over node:https here, not fetch)
  const intents = Object.getPrototypeOf(getStripe({ STRIPE_SECRET_KEY: "sk_test_w" } as any).paymentIntents);
  const had = intents.retrieve;
  intents.retrieve = async (id: string, o: any) => {
    assert.deepEqual([id, o], ["pi_w0", { expand: ["latest_charge"] }]);
    return { id, amount_received: 12100, latest_charge: { id: "ch_w0", amount_refunded: 6050 } };
  };
  try {
    assert.deepEqual(await accountStripe.walletPayment({ STRIPE_SECRET_KEY: "sk_test_w" } as any, "pi_w0"), { received: 12100, refunded: 6050, charge: "ch_w0" });
  } finally {
    intents.retrieve = had;
  }
});

await test("Microsoft's review: Disapproved is rejected", async () => {
  reset();
  const d = fresh(0);
  const e = env(d, { MSADS_CLIENT_ID: "ms-app", MSADS_CLIENT_SECRET: "ms-secret", MSADS_DEVELOPER_TOKEN: "ms-dev-token" });
  await msExchangeCode(e, "the-code", "https://openpolsia.com/api/ads/microsoft/callback");
  const ext = { campaign: "5551", adGroup: "5552", ad: "5553" };
  assert.deepEqual(await NETWORKS.microsoft.review!(e, { external_id: "189418403" } as any, ext), { rejected: false });
  net.msEditorial = "Disapproved";
  assert.deepEqual(await NETWORKS.microsoft.review!(e, { external_id: "189418403" } as any, ext), { rejected: true });
  net.msEditorial = undefined;
});
// ---------- PR D part 2: the landing page, notices, reports ----------

await test("the landing page: its text kept at approval, read hourly while it runs; a material change or a redirect off the company's pages pauses it; back as approved it may resume; an admin can accept the new page", async () => {
  reset();
  const d = fresh(500);
  const pages: Record<string, Response | (() => Response)> = {};
  const page = (title: string, body: string) => new Response(`<html><head><title>${title}</title><script>var x = Date.now()</script></head><body><h1>${title}</h1><p>${body}</p></body></html>`, { headers: { "content-type": "text/html" } });
  const copy = "Send invoices in a minute and get paid by card. Free to start, no card needed. Built for freelancers in the Netherlands and Belgium who want to get paid in two days.";
  pages["https://acme.openpolsia.app/invoices"] = () => page("Acme invoices", copy);
  const e = env(d, { ADS_LIVE: "1", RESEND_API_KEY: "re_test", ADMIN_EMAILS: "admin@firmkit.ai" });
  e.adsPageFetch = async (r: Request) => {
    const p = pages[r.url];
    if (!p) return new Response("not found", { status: 404 });
    return typeof p === "function" ? p() : p.clone();
  };
  assert.equal(landingText(`<p>a&amp;b</p><script>x()</script><style>p{}</style> <b>c</b>`), "a&b c");
  assert.ok(similarity(copy, copy + " Today only.") > 0.8);
  assert.ok(similarity(copy, "Buy cheap watches now, best replica prices online, limited stock.") < 0.2);
  // Not the company's own page: refused
  assert.match(((await snapshotLanding(e, { campaignId: "x", companyId: "c1", hash: "h", url: "https://elsewhere.example/" })) as any).why, /not the company's own pages/);
  const row = await approved(e, { ...googleDraft, landingUrl: "https://acme.openpolsia.app/invoices" });
  assert.ok((await snapshotLanding(e, { campaignId: row.id, companyId: "c1", hash: row.spec_hash, url: "https://acme.openpolsia.app/invoices" })).ok);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.prepare(`UPDATE ad_balance_ledger SET created_at = ? WHERE kind = 'topup'`).run(new Date(Date.now() - 10 * DAY).toISOString());
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL, live = 1 WHERE id = '${row.id}'`);
  // Read now (the first time), the same: runs on; within the hour it isn't read again
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  pages["https://acme.openpolsia.app/invoices"] = () => page("Replica watches", "Buy cheap watches now, best replica prices online, limited stock, order today.");
  await adsTick(e, Date.now() + 10 * 60_000);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active", "not due yet");
  // An hour later: different once (a passing change isn't one); a busy page (429) isn't read
  await adsTick(e, Date.now() + 61 * 60_000);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active", "one differing reading");
  const changedPage = pages["https://acme.openpolsia.app/invoices"];
  pages["https://acme.openpolsia.app/invoices"] = new Response("busy", { status: 429 });
  await adsTick(e, Date.now() + 122 * 60_000);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active", "a 429 isn't a change");
  // Different again on the next reading: changed, paused; the founder can't resume while it differs
  pages["https://acme.openpolsia.app/invoices"] = changedPage;
  emails.length = 0;
  await adsTick(e, Date.now() + 183 * 60_000);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "landing"]);
  assert.ok(emails.some((m) => /paused/.test(m.subject)));
  assert.match(((await resumeCampaign(e, c)) as any).error, /still differs/);
  // Changed back: read again an hour later, then it may resume
  pages["https://acme.openpolsia.app/invoices"] = () => page("Acme invoices", copy);
  await adsTick(e, Date.now() + 244 * 60_000);
  assert.equal((await landingOf(e.DB, row.id))!.status, "ok");
  assert.ok((await resumeCampaign(e, (await getCampaign(e.DB, "c1", row.id))!)).ok);
  // A redirect off the company's pages: a change (cloaking)
  pages["https://acme.openpolsia.app/invoices"] = new Response(null, { status: 302, headers: { location: "https://elsewhere.example/offer" } });
  assert.match(String((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.why), /elsewhere\.example/);
  // A redirect within the company's pages is followed
  pages["https://acme.openpolsia.app/invoices"] = new Response(null, { status: 301, headers: { location: "/invoices/" } });
  pages["https://acme.openpolsia.app/invoices/"] = () => page("Acme invoices", copy);
  assert.deepEqual(await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true), { changed: false });
  // An admin accepts a new page: it is the approved one from then on
  pages["https://acme.openpolsia.app/invoices/"] = () => page("Acme invoicing", "A completely new page about our invoicing app with other words and other offers for small firms.");
  assert.equal((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.changed, false, "the first differing reading");
  assert.equal((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.changed, true);
  assert.equal(await acceptLanding(e.DB, row.id), true);
  // Without the worker's own handler (an admin's tick), nothing is read
  assert.equal(await checkLanding({ ...e, adsPageFetch: undefined }, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true), null);
  assert.equal((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.changed, false);
  // A server error isn't a change (read again next hour)
  pages["https://acme.openpolsia.app/invoices/"] = new Response("down", { status: 503 });
  assert.equal(await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true), null);
  // Gone (404): a change only on the second reading in a row (a deploy isn't one)
  pages["https://acme.openpolsia.app/invoices/"] = new Response("gone", { status: 404 });
  assert.equal((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.changed, false, "the first reading of a 404");
  assert.equal((await checkLanding(e, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true))?.changed, true);
  // Text hidden from visitors isn't counted (nested too); the word "hidden" in a value is just text
  assert.equal(landingText(`<p>shown</p><div style="display:none">padding <div>words</div> more</div><span hidden>more</span><p aria-hidden="true">x</p><img alt="a hidden gem"><p title="the hidden truth">kept</p>`), "shown kept");
  assert.equal(landingText(`<p>a<br hidden>b</p><script>never closed`), "a b");
  // Turkish capitals before a script, ">" in a quoted value, a doctype, an empty comment, a paragraph a new one closes,
  // a non-void "self-closing" tag, an escaped entity
  assert.equal(landingText(`${"İ".repeat(12)}<SCRIPT>x()</Script>KEEP<b>bold</b>`), `${"İ".repeat(12)} KEEP bold`);
  assert.equal(landingText(`<!DOCTYPE html><a title="x>y">link</a><div data-x="a>b" hidden>SECRET</div>`), "link");
  assert.equal(landingText(`<p>a</p><!--><p>b</p>`), "a b");
  assert.equal(landingText(`<p hidden>a<p>b</p><div hidden/>c</div>d`), "b d");
  assert.equal(landingText(`&amp;lt; &lt; &#65;`), "&lt; < A");
  // In one pass: a megabyte of hidden void tags or unclosed tags reads fast
  // An apostrophe in an unquoted value isn't a quote; "</scripts>" doesn't end a script
  assert.equal(landingText(`<img alt=Jan's photo><p>Our offer. Don't miss it.</p>`), "Our offer. Don't miss it.");
  assert.equal(landingText(`<script>a("</scripts>")</script>shown`), "shown");
  // One tag with a megabyte of quoted values: read once
  const t1 = performance.now();
  assert.equal(landingText(`<a ${'x="" '.repeat(200_000)}>ok</a>`), "ok");
  assert.ok(performance.now() - t1 < 500, `one long tag: ${Math.round(performance.now() - t1)} ms`);
  for (const junk of ["<br hidden>", "<img aria-hidden=\"true\">", "<script>", "<a<a<a", "<!--", '<a x="" y="" z="">', "<a style='style='"]) {
    const t0 = performance.now();
    landingText(`<p>${"x ".repeat(1000)}</p>` + junk.repeat(Math.floor(1_000_000 / junk.length)));
    assert.ok(performance.now() - t0 < 500, `${junk}: ${Math.round(performance.now() - t0)} ms`);
  }
});

await test("the landing page on the company's own domain: every verified domain of it (an apex to www redirect too); a database that can't be read isn't a change; a redirect off its pages pauses it in the tick, on the second reading", async () => {
  reset();
  const d = fresh(500);
  const now = new Date().toISOString();
  // Two domains of the company's website, checked by Cloudflare long ago (ownership doesn't age)
  d.db.exec(`INSERT INTO custom_domain (hostname, company_id, token, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES
    ('acme.example', 'c1', 't', '${now}', 'cf1', 'active', 'active', '${now}', '2026-01-01T00:00:00Z'), ('www.acme.example', 'c1', 't2', '${now}', 'cf2', 'active', 'active', '${now}', '2026-01-01T00:00:00Z')`);
  const copy = "Send invoices in a minute and get paid by card. Free to start, no card needed. Built for freelancers in the Netherlands and Belgium who want to get paid in two days.";
  const pages: Record<string, () => Response> = {
    "https://acme.example/invoices": () => new Response(null, { status: 301, headers: { location: "https://www.acme.example/invoices" } }),
    "https://www.acme.example/invoices": () => new Response(`<p>${copy}</p>`)
  };
  const e = env(d, { ADS_LIVE: "1", RESEND_API_KEY: "re_test", ADMIN_EMAILS: "admin@firmkit.ai" });
  e.adsPageFetch = async (r: Request) => (pages[r.url] ? pages[r.url]() : new Response("not found", { status: 404 }));
  const row = await approved(e, { ...googleDraft, landingUrl: "https://acme.example/invoices" });
  assert.ok((await snapshotLanding(e, { campaignId: row.id, companyId: "c1", hash: row.spec_hash, url: "https://acme.example/invoices" })).ok, "apex to www, both the company's");
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL, live = 1 WHERE id = '${row.id}'`);
  // D1 can't be read: not read now
  const broken = { ...e, DB: { prepare: (q: string) => (/custom_domain/.test(q) ? { bind: () => ({ first: async () => { throw new Error("D1 unavailable"); } }) } : e.DB.prepare(q)) } };
  assert.equal(await checkLanding(broken as any, (await getCampaign(e.DB, "c1", row.id))!, Date.now(), true), null);
  // Off the company's pages: the first tick reads it once, the next hour's pauses it
  pages["https://acme.example/invoices"] = () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/offer" } });
  await adsTick(e, Date.now() + 61 * 60_000);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active", "one reading");
  await adsTick(e, Date.now() + 122 * 60_000);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "landing"]);
});

await test("notices (DSA art. 16): the form's fields checked, stored, a receipt to the notifier and the admins told; undecided after 24 hours the ads on that page pause; a person decides (upheld: stopped; rejected: may run again) and both sides hear why", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1", ADMIN_EMAILS: "admin@firmkit.ai", RESEND_API_KEY: "re_test" });
  const brand = BRANDS.firmkit;
  const post = (fields: Record<string, string>, ip = "1.2.3.4") =>
    handleNotice(new Request("https://firmkit.cc/report", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip }, body: new URLSearchParams(fields).toString() }), e, brand);
  const form = await handleNotice(new Request("https://firmkit.cc/report?url=https://acme.example/x"), e, brand);
  assert.match(await form.text(), /https:\/\/acme\.example\/x[\s\S]*good faith/);
  const good = { kind: "ad", urls: "https://www.acme.example/invoices", why: "This ad promises payment in two days, which is false and misleading.", name: "Eve", email: "eve@example.com", good_faith: "1" };
  assert.equal((await post({ ...good, good_faith: "" })).status, 400);
  assert.equal((await post({ ...good, email: "" })).status, 400);
  assert.equal((await post({ ...good, email: "", name: "", csam: "1" })).status, 200, "anonymous only for CSAM");
  assert.equal((await post({ ...good, why: "bad" })).status, 400);
  assert.equal((await post({ ...good, website: "spam" })).status, 200);
  assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM dsa_notice`).get() as any).n, 1, "the honeypot's isn't stored");
  // A running campaign on that page
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL, live = 1 WHERE id = '${row.id}'`);
  emails.length = 0;
  const res = await post(good);
  assert.match(await res.text(), /received your report \(#2\)/);
  assert.ok(emails.some((m) => m.to === "eve@example.com" || (Array.isArray(m.to) && m.to.includes("eve@example.com"))), "a receipt");
  assert.ok(emails.some((m) => /DSA notice #2/.test(m.subject) && /adc_/.test(m.html)), "the admins, with the campaigns it concerns");
  // The receipt's link confirms the notifier's address (a wrong token doesn't)
  const receipt = emails.find((m) => /We received your report \(#2\)/.test(m.subject))!;
  assert.equal(receipt.reply_to, "support@firmkit.ai");
  // Nothing the sender chose but the host: no name, no addresses
  assert.ok(!/Eve|\/invoices/.test(receipt.text) && /acme\.example/.test(receipt.text), receipt.text);
  const link = String(receipt.text).match(/https:\/\/firmkit\.cc\/report\/confirm\?n=2&t=[A-Za-z0-9_-]+/)![0];
  // Opening the link (a mail scanner too) only shows the button; the button confirms
  assert.match(await (await handleNotice(new Request(link), e, brand)).text(), /<button type="submit">Confirm/);
  assert.equal((d.db.prepare(`SELECT confirmed_at FROM dsa_notice WHERE id = 2`).get() as any).confirmed_at, null);
  assert.equal((await handleNotice(new Request(link.replace(/t=.*/, "t=wrong"), { method: "POST" }), e, brand)).status, 400);
  assert.equal((await handleNotice(new Request(link, { method: "POST" }), e, brand)).status, 200);
  // Within 24 hours: runs on; after, the confirmed one pauses it (only support resumes it), the business told;
  // the unconfirmed (anonymous) one only reminds the admins, once
  await adsTick(e, Date.now() + 3600_000);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  emails.length = 0;
  await adsTick(e, Date.now() + 25 * 3600_000);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "notice"]);
  assert.match(((await resumeCampaign(e, c)) as any).error, /only support/);
  assert.ok(emails.some((m) => /A report about your ads/.test(m.subject)));
  assert.ok(emails.some((m) => /DSA notices about CSAM undecided: 1/.test(m.subject) && /#1/.test(m.html)), "CSAM (no notifier): the admins, every 6 hours, one email for all");
  assert.equal((d.db.prepare(`SELECT status FROM dsa_notice WHERE id = 1`).get() as any).status, "open");
  // While a report about its page waits, a new campaign there doesn't launch
  const r2 = await approved(e, { ...googleDraft, name: "Second" });
  assert.match(((await approveCampaign(e, "c1", r2.id, r2.spec_hash)) as any).result, /report about its landing page \(#2\)/);
  await stopCampaign(e, (await getCampaign(e.DB, "c1", r2.id))!, "founder");
  // Rejected: it may run again, both sides told why
  emails.length = 0;
  assert.deepEqual(await decideNotice(e, 2, "rejected", "Payment within two days is what the app offers.", "admin"), { ok: true, campaigns: 1 });
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.pause_reason, "founder");
  assert.ok(emails.some((m) => /Our decision on your report \(#2\)/.test(m.subject) && /two days is what the app offers/.test(m.text)));
  assert.match(((await decideNotice(e, 2, "upheld", "", "admin")) as any).error, /Decided already/);
  // Another report, upheld at once: the campaign stops
  await post(good, "5.6.7.8");
  // Confirmed and undecided: whatever paused the campaign, the founder can't resume it meanwhile
  d.db.exec(`UPDATE dsa_notice SET confirmed_at = '${new Date().toISOString()}' WHERE id = 3`);
  assert.match(((await resumeCampaign(e, (await getCampaign(e.DB, "c1", row.id))!)) as any).error, /report about its landing page \(#3\)/);
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = '${row.id}'`);
  assert.equal(((await decideNotice(e, 3, "upheld", "Misleading claim.", "admin")) as any).ok, true);
  assert.ok(["stopped", "closed"].includes((await getCampaign(e.DB, "c1", row.id))!.status));
  // Upheld: no new campaign launches to that page
  const r3 = await approved(e, { ...googleDraft, name: "Third" });
  assert.match(((await approveCampaign(e, "c1", r3.id, r3.spec_hash)) as any).result, /report about its landing page \(#3\)/);
  await stopCampaign(e, (await getCampaign(e.DB, "c1", r3.id))!, "founder");
  // At most 5 reports a day from one address
  for (let i = 0; i < 5; i++) await post({ ...good, email: `x${i}@example.com` }, "9.9.9.9");
  assert.equal((await post(good, "9.9.9.9")).status, 429);
  // An IPv6 address counts by its /64
  assert.equal(ipBucket("2001:db8:1:2:aaaa::1"), ipBucket("2001:0db8:0001:0002:ffff:1:2:3"));
  assert.notEqual(ipBucket("2001:db8:1:2::1"), ipBucket("2001:db8:1:3::1"));
  for (let i = 0; i < 5; i++) await post({ ...good, email: `y${i}@example.com` }, `2001:db8:7:7::${i + 1}`);
  assert.equal((await post(good, "2001:db8:7:7:abcd::9")).status, 429);
  // One address gets at most 10 receipts a day (the report itself is still taken, and the page says so)
  emails.length = 0;
  let last = "";
  for (let i = 0; i < 11; i++) last = await (await post({ ...good, email: "victim@example.com" }, `7.7.${i}.1`)).text();
  assert.equal(emails.filter((m) => m.to === "victim@example.com" || (Array.isArray(m.to) && m.to.includes("victim@example.com"))).length, 10);
  assert.match(last, /couldn't email you a receipt/);
});

await test("notices, the edges: stale reminded ones don't hold a confirmed one back; a launching campaign keeps the notice open; an upheld stop the network refused is tried again; a report about one address of a site holds its others; the reason from before comes back", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1", ADMIN_EMAILS: "admin@firmkit.ai", RESEND_API_KEY: "re_test" });
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  // The company's own domain serves its website, as acme.openpolsia.app and acme.firmkit.cloud do
  d.db.exec(`INSERT INTO custom_domain (hostname, company_id, token, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES ('www.acme.example', 'c1', 't', '${now}', 'cf1', 'active', 'active', '${now}', '${now}')`);
  assert.equal(await siteKeyOf(e.DB, "acme.openpolsia.app"), "c1:site");
  assert.equal(await siteKeyOf(e.DB, "www.acme.firmkit.cloud"), "c1:site");
  assert.equal(await siteKeyOf(e.DB, "acme.example"), "c1:site");
  assert.equal(await siteKeyOf(e.DB, "shop--preview-abc--acme.openpolsia.app"), "c1:shop");
  assert.equal(await siteKeyOf(e.DB, "unknown.example"), "host:unknown.example");
  // 25 unconfirmed notices, reminded already, and one confirmed about acme.openpolsia.app (another address of the same site)
  // Another company's pending (never live) domain for the apex doesn't take the site over
  d.db.exec(`INSERT INTO custom_domain (hostname, company_id, token, created_at, updated_at) VALUES ('acme.example', 'c2', 't9', '${new Date(Date.now() + 1000).toISOString()}', '${now}')`);
  assert.equal(await siteKeyOf(e.DB, "acme.example"), "c1:site");
  const ins0 = d.db.prepare(`INSERT INTO dsa_notice (kind, urls, explanation, good_faith, hosts, site_keys, status, created_at, confirmed_at, reminded_at) VALUES ('ad', ?, 'junk junk junk junk junk', 1, ?, ?, 'open', ?, ?, ?)`);
  const ins = { run: (urls: string, hosts: string, created: string, confirmedAt: string | null, reminded: string | null) => ins0.run(urls, hosts, JSON.stringify(JSON.parse(hosts).map((h: string) => (/acme/.test(h) ? "c1:site" : `host:${h}`))), created, confirmedAt, reminded) };
  for (let i = 0; i < 25; i++) ins.run(`["https://x${i}.example/"]`, `["x${i}.example"]`, old, null, old);
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  // It was paused for another reason before (the founder's "waiting"): that comes back when the notice is rejected
  d.db.exec(`UPDATE ad_campaign SET status = 'paused', pause_reason = 'waiting', live = 1 WHERE id = '${row.id}'`);
  const confirmed = Number((ins.run(`["https://acme.openpolsia.app/"]`, `["acme.openpolsia.app"]`, old, now, null) as any).lastInsertRowid);
  // A second campaign launching right now: the notice stays open until it is paused too
  const r2 = await approved(e, { ...googleDraft, name: "Second" });
  d.db.exec(`UPDATE ad_campaign SET status = 'launching', updated_at = '${new Date().toISOString()}' WHERE id = '${r2.id}'`);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.pause_reason, "notice", "paused, though 25 older notices wait");
  assert.equal((d.db.prepare(`SELECT status FROM dsa_notice WHERE id = ?`).get(confirmed) as any).status, "open", "a launch in flight: tried again");
  d.db.exec(`UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = '${r2.id}'`);
  await adsTick(e);
  assert.equal((d.db.prepare(`SELECT status FROM dsa_notice WHERE id = ?`).get(confirmed) as any).status, "paused");
  assert.equal((await getCampaign(e.DB, "c1", r2.id))!.pause_reason, "notice");
  // Rejected: each gets back the reason it had before
  assert.equal(((await decideNotice(e, confirmed, "rejected", "", "admin")) as any).ok, true);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.pause_reason, "waiting");
  assert.equal((await getCampaign(e.DB, "c1", r2.id))!.pause_reason, "founder");
  // Upheld, the network refusing the stop: pending, the admins told, tried again in the tick
  const n2 = Number((ins.run(`["https://www.acme.example/x"]`, `["acme.example"]`, now, now, null) as any).lastInsertRowid);
  const realStop = NETWORKS.google.remove;
  const realStatus = NETWORKS.google.setStatus;
  (NETWORKS.google as any).remove = async () => {
    throw new Error("network down");
  };
  (NETWORKS.google as any).setStatus = async () => {
    throw new Error("network down");
  };
  emails.length = 0;
  // They ran, and may be on there
  d.db.exec(`UPDATE ad_campaign SET live = 1, ext = json_set(ext, '$.on', 'on 2026-01-01T00:00:00.000Z x') WHERE id IN ('${row.id}', '${r2.id}')`);
  await decideNotice(e, n2, "upheld", "", "admin");
  assert.equal((d.db.prepare(`SELECT stop_pending FROM dsa_notice WHERE id = ?`).get(n2) as any).stop_pending, 1);
  assert.ok(emails.some((m) => /campaigns not stopped/.test(m.subject)));
  (NETWORKS.google as any).remove = realStop;
  (NETWORKS.google as any).setStatus = realStatus;
  await adsTick(e);
  assert.equal((d.db.prepare(`SELECT stop_pending FROM dsa_notice WHERE id = ?`).get(n2) as any).stop_pending, 0);
  assert.ok(["stopped", "closed"].includes((await getCampaign(e.DB, "c1", row.id))!.status));
  // The company renamed afterwards: the upheld notice (kept by its site, not its old address) still holds new campaigns
  d.db.exec(`UPDATE "company" SET slug = 'acme2' WHERE id = 'c1'`);
  const e4 = { ...e, ADS: "acme,acme2" };
  const r4 = await approved(e4, { ...googleDraft, name: "Fourth", landingUrl: "https://acme2.openpolsia.app/x" }, { company: { id: "c1", slug: "acme2" } });
  assert.match(((await approveCampaign(e4, "c1", r4.id, r4.spec_hash)) as any).result, /report about its landing page/);
  await stopCampaign(e4, (await getCampaign(e.DB, "c1", r4.id))!, "founder");
  // Its domain moved to another app since: the reported host itself still holds it
  d.db.exec(`UPDATE custom_domain SET app_name = 'shop' WHERE hostname = 'www.acme.example'`);
  const r5 = await approved(e4, { ...googleDraft, name: "Fifth", landingUrl: "https://www.acme.example/x" }, { company: { id: "c1", slug: "acme2" } });
  assert.match(((await approveCampaign(e4, "c1", r5.id, r5.spec_hash)) as any).result, /report about its landing page/);
  // Another company took the domain over later: the notice about it was about c1, not them
  d.db.exec(`UPDATE custom_domain SET company_id = 'c2', app_name = NULL WHERE hostname = 'www.acme.example'`);
  assert.equal(await noticeOpenFor(e.DB, "https://www.acme.example/x", 0, true, Date.now(), "c2"), null);
  assert.ok(await noticeOpenFor(e.DB, "https://www.acme.example/x", 0, true, Date.now(), "c1"));
});

await test("reports per network: lifetime and per month (the month's end less the month before's), network cost apart from our fee, clicks, impressions, the account id; the monthly email once per company", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { RESEND_API_KEY: "re_test" });
  const mk = (id: string, network: string, spent: number, charged: number, imp: number, clicks: number) =>
    d.db.exec(`INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, funding, spent_micros, charged_micros, impressions, clicks, ext, launched_at, created_at, updated_at)
      VALUES ('${id}', 'c1', 'u1', '${network}', '${id}', 'active', '{}', 'h', 1000, 50000, 1000, 'balance', ${spent}, ${charged}, ${imp}, ${clicks}, '{"account":"acct-${network}"}', '2026-10-01', '2026-10-01', '2026-10-01')`);
  mk("g1", "google", 30_000_000, 33_000_000, 3000, 90);
  mk("m1", "meta", 10_000_000, 11_000_000, 5000, 40);
  // Month-end numbers: October (g1 20 spent, 2000 impressions, 60 clicks); November (g1 30, m1 10)
  d.db.exec(`INSERT INTO ad_campaign_period (campaign_id, period, billable_micros, spent_micros, charged_micros, impressions, clicks, has_numbers) VALUES
    ('g1', '2026-10', 20000000, 20000000, 22000000, 2000, 60, 1), ('g1', '2026-11', 30000000, 30000000, 33000000, 3000, 90, 1), ('m1', '2026-11', 10000000, 10000000, 11000000, 5000, 40, 1)`);
  // A campaign whose October row is from before the numbers were kept: not in November's report, named
  mk("g2", "google", 50_000_000, 55_000_000, 9000, 300);
  d.db.exec(`INSERT INTO ad_campaign_period (campaign_id, period, billable_micros) VALUES ('g2', '2026-10', 40000000), ('g2', '2026-11', 45000000)`);
  const life = await adsReport(e, "c1");
  const g = life.byNetwork.find((x) => x.network === "google")!;
  assert.deepEqual([g.networkCostUsd, g.feeUsd, g.impressions, g.clicks, g.accounts], [80, 8, 12000, 390, ["acct-google"]]);
  assert.equal(life.byNetwork.find((x) => x.network === "meta")!.feeUsd, 1);
  assert.equal(life.totals.networkCostUsd, 90);
  const nov = await adsReport(e, "c1", undefined, "2026-11");
  const gn = nov.byNetwork.find((x) => x.network === "google")!;
  assert.deepEqual([gn.networkCostUsd, gn.feeUsd, gn.impressions, gn.clicks], [10, 1, 1000, 30], "November = its end less October's");
  assert.equal(nov.byNetwork.find((x) => x.network === "meta")!.networkCostUsd, 10);
  assert.match(String(nov.notInThisMonth), /g2/);
  const oct = await adsReport(e, "c1", undefined, "2026-10");
  assert.deepEqual(oct.byNetwork.map((x) => x.network), ["google"]);
  // More than 50 campaigns: all of them counted
  for (let i = 0; i < 55; i++) {
    mk(`o${i}`, "google", 0, 0, 0, 0);
    d.db.exec(`UPDATE ad_campaign SET status = 'closed', closed_at = '2026-09-15', created_at = '2026-11-20' WHERE id = 'o${i}'`);
  }
  assert.deepEqual((await adsReport(e, "c1", undefined, "2026-11")).byNetwork.find((x) => x.network === "google")!.networkCostUsd, 10);
  // A campaign that ran in November, its month-end numbers not read yet: the email waits (until day 10, then names it)
  mk("g3", "google", 5_000_000, 5_500_000, 100, 5);
  d.db.exec(`UPDATE ad_campaign SET live = 1, synced_at = '2026-11-28T10:00:00Z' WHERE id = 'g3'`);
  // One that never ran (a start date ahead, never synced), and one first read in December: count as nothing, don't hold the email
  mk("g4", "google", 0, 0, 0, 0);
  mk("g5", "google", 0, 0, 0, 0);
  d.db.exec(`UPDATE ad_campaign SET live = 1, synced_at = '2026-12-01T10:00:00Z' WHERE id = 'g5'`);
  emails.length = 0;
  assert.equal(await reportMonth(e, Date.parse("2026-12-03T08:00:00Z")), 0, "waits for g3's numbers");
  // The monthly email, once
  assert.equal(await reportMonth(e, Date.parse("2026-12-10T08:00:00Z")), 1);
  assert.equal(await reportMonth(e, Date.parse("2026-12-10T09:00:00Z")), 0);
  const m = emails.find((x) => /Your ads in 2026-11/.test(x.subject))!;
  assert.match(m.text, /g3: the month-end numbers aren't read yet/);
  assert.match(m.text, /Google Ads \(account acct-google\): network cost \$10\.00, 1000 impressions, 30 clicks; our fee \$1\.00/);
  assert.match(m.text, /support\.google\.com\/adspolicy\/answer\/9457109/);
});
// ---------- TikTok: not open to founders; the admin's paused test; the prepaid balance ----------

const TT_ENV = { TIKTOK_ADS_APP_ID: "tt-app", TIKTOK_ADS_APP_SECRET: "tt-secret", TIKTOK_ADS_BC_ID: "7000000000000000001", TIKTOK_ADS_INDUSTRY_ID: "290101", BETTER_AUTH_URL: "https://openpolsia.com" };
const tiktokDraft = { ...googleDraft, automated: undefined, network: "tiktok", keywords: undefined, headlines: ["Invoices done in 5 minutes"], descriptions: [], videos: ["ads/story.mp4"], dailyBudgetUsd: 20 };
const ttPath = (x: Call) => (x.url.hostname === "business-api.tiktok.com" ? x.url.pathname.replace("/open_api/v1.3/", "").replace(/\/$/, "") : "");
const ttCalls = (p: string) => calls.filter((x) => ttPath(x) === p);
const transfers = () => ttCalls("bc/transfer").map((x) => JSON.parse(x.body));
/** Proposed, confirmed by the founder: approved, not launched yet */
async function ttApproved(e: any, input: Record<string, unknown>) {
  const row = await approved(e, input);
  e.DB.prepare(`UPDATE ad_campaign SET status = 'approved', approved_at = ?1, approved_by = 'u1' WHERE id = ?2`).bind(new Date().toISOString(), row.id).runNow();
  return row;
}
/** The admin API, as an admin: its answer */
const ttAdmin = (e: any) => async (method: "GET" | "POST", body?: unknown): Promise<any> => {
  const url = new URL(`https://openpolsia.com/admin/api/ads${method === "POST" ? "/campaign" : ""}`);
  return (await handleAdsAdmin(new Request(url, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), e, url, { userId: "u1", label: "token:t1" }))!.json();
};
async function ttFresh(more: Record<string, unknown> = {}) {
  reset();
  tt = { ...TT0 };
  const d = fresh(500);
  videoFiles(d);
  const e = env(d, { ...TT_ENV, ...(more as any) });
  await tiktokExchangeCode(e, "code");
  return { d, e };
}

await test("TikTok: founders see it as not available, as before, also with the keys set; the admin API makes a campaign with every object DISABLE, which stays paused with ADS_LIVE on; no money moves", async () => {
  const { d, e } = await ttFresh({ ADS_LIVE: "1" });
  const WHY = "not available yet: TikTok's review of our developer access is pending.";
  const seen = (x: any) => adsStatus(x, company).then((s) => s.networks.find((n) => n.network === "tiktok"));
  assert.deepEqual(await seen(e), { network: "tiktok", label: "TikTok", available: false, why: WHY, notes: [] });
  assert.deepEqual(await seen(env(d)), await seen(e), "the same without keys");
  const refused = await draftCampaign(e, company, tiktokDraft);
  assert.equal((refused as any).error, `TikTok isn't available: ${WHY}`);
  // The admin's path; without keys not there either
  const admin = { ...e, adsAdmin: true };
  assert.match(String((await draftCampaign({ ...admin, TIKTOK_ADS_BC_ID: "" }, company, tiktokDraft) as any).error), /not set up yet \(TikTok keys pending\)/);
  const no = async (input: Record<string, unknown>, re: RegExp) => assert.match(String((await draftCampaign(admin, company, { ...tiktokDraft, ...input }) as any).error), re);
  await no({ dailyBudgetUsd: 19 }, /at least 20 on TikTok, and totalCapUsd at least \$55\.00/);
  await no({ totalCapUsd: 54 }, /at least \$55\.00/);
  const vids = async (x: any) => String((await draftCampaign(x, company, { ...googleDraft, videos: ["ads/story.mp4"] }) as any).error);
  assert.match(await vids(e), /^videos: Meta and Snapchat only; /, "founders read what they did before");
  assert.match(await vids({ ...e, TIKTOK_ADS_OPEN: "1" }), /^videos: Meta, Snapchat and TikTok only; /);
  await no({ videos: [] }, /^videos: one for TikTok: MP4 or MOV \(H\.264\), 9:16 or 1:1 or 16:9, at least 540x540, 5 to 600 seconds/);
  for (const ageMin of [21, 60]) await no({ ageMin }, new RegExp(`^ageMin: 18, 25, 35, 45, 55 on TikTok \\(its age groups\\), not ${ageMin}\\.$`));
  const row = await ttApproved(admin, { ...tiktokDraft, ageMin: 25 });
  assert.match(String((await launchCampaign(e, "c1", row.id) as any).error), /TikTok isn't available: not available yet/, "not outside the admin API");
  const out = await launchCampaign(admin, "c1", row.id);
  assert.ok(out.ok, (out as any).error);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, c.live], ["paused", "waiting", 0]);
  assert.deepEqual(JSON.parse(c.ext), { account: TT_IDS.account, campaign: TT_IDS.campaign, adgroup: TT_IDS.adgroup, identity: "id-abc", identityName: "Acme", video: "v10033", cover: "ad-site/cover1", ad: TT_IDS.ad });
  // The account: ours to make, for the founder's business
  const a = JSON.parse(ttCalls("bc/advertiser/create")[0].body);
  assert.equal(a.bc_id, TT_ENV.TIKTOK_ADS_BC_ID);
  assert.deepEqual(a.customer_info, { company: "Acme B.V.", industry: 290101, registered_area: "NL" });
  assert.equal(a.advertiser_info.currency, "USD");
  // Every object made DISABLE (TikTok's default is ENABLE), Traffic on the plain endpoints
  const cam = JSON.parse(ttCalls("campaign/create")[0].body);
  assert.deepEqual([cam.objective_type, cam.budget_mode, cam.budget, cam.operation_status], ["TRAFFIC", "BUDGET_MODE_TOTAL", 100, "DISABLE"]);
  const g = JSON.parse(ttCalls("adgroup/create")[0].body);
  assert.deepEqual([g.budget_mode, g.budget, g.operation_status], ["BUDGET_MODE_DAY", 20, "DISABLE"]);
  assert.deepEqual(g.location_ids, ["2750405", "2802361"]);
  assert.deepEqual(g.age_groups, ["AGE_25_34", "AGE_35_44", "AGE_45_54", "AGE_55_100"], "never younger than asked");
  const ad = JSON.parse(ttCalls("ad/create")[0].body).creatives[0];
  assert.deepEqual([ad.operation_status, ad.identity_type, ad.identity_id, ad.dark_post_status, ad.landing_page_url], ["DISABLE", "BC_AUTH_TT", "id-abc", "ON", tiktokDraft.landingUrl]);
  // Our own id on both creates that take one: a whole number of 64 bits, another one per object
  assert.match(cam.request_id, /^\d{1,19}$/);
  assert.match(g.request_id, /^\d{1,19}$/);
  assert.notEqual(cam.request_id, g.request_id);
  const up = await formOf(ttCalls("file/video/ad/upload")[0]);
  assert.match(String(up.get("video_url")), /^https:\/\/openpolsia\.com\/connect\/meta\/media\//, "our signed link to the approved file");
  // Nothing switches it on: not a founder, not an admin
  for (const [x, by] of [[e, "founder"], [admin, "admin"]] as const) assert.match(String((await resumeCampaign(x, c, Date.now(), by) as any).error), /TikTok isn't open yet/);
  await assert.rejects(NETWORKS.tiktok.setStatus(admin, { company_id: "c1", network: "tiktok", external_id: TT_IDS.account, shared: 0, currency: "USD", status: "active" }, JSON.parse(c.ext), true), /ads aren't live, so no money moves/);
  await adsTick(e);
  assert.equal(calls.filter((x) => /"ENABLE"/.test(x.body)).length, 0);
  assert.equal(transfers().length, 0);
  // Stop: removed there, all of the money back
  c = (await getCampaign(e.DB, "c1", row.id))!;
  await stopCampaign(e, c, "admin");
  assert.equal(JSON.parse(ttCalls("campaign/status/update").at(-1)!.body).operation_status, "DELETE");
  reservedThenReleased(d);
  assert.equal(transfers().length, 0);
});

await test("TikTok: without a linked TikTok account the campaign waits for its ad; a video still processing goes on where it stopped; a refusal inside a 200 answer is one", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1" });
  tt.linked = false;
  const row = await ttApproved(e, tiktokDraft);
  await launchCampaign(e, "c1", row.id);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.live], ["paused", 0]);
  assert.match(c.last_error || "", /waits for a TikTok account linked/);
  assert.equal(ttCalls("file/video/ad/upload").length + transfers().length, 0);
  const { e: e2 } = await ttFresh({ TIKTOK_ADS_OPEN: "1" });
  tt.processing = true;
  // TikTok's least: $55 with our fee is 50 there
  const r2 = await ttApproved(e2, { ...tiktokDraft, totalCapUsd: 55 });
  assert.equal((await launchCampaign(e2, "c1", r2.id) as any).waiting, true);
  assert.equal(JSON.parse(ttCalls("campaign/create")[0].body).budget, 50);
  tt.processing = false;
  await adsTick(e2);
  assert.equal(JSON.parse((await getCampaign(e2.DB, "c1", r2.id))!.ext).ad, TT_IDS.ad);
  for (const p of ["campaign/create", "adgroup/create", "file/video/ad/upload", "ad/create"]) assert.equal(ttCalls(p).length, 1, `${p} once`);
  const { e: e3 } = await ttFresh({ TIKTOK_ADS_OPEN: "1" });
  tt.currency = "";
  const r3 = await ttApproved(e3, tiktokDraft);
  assert.match(String((await launchCampaign(e3, "c1", r3.id) as any).error), /something on our side has to be settled first/);
  assert.equal(ttCalls("bc/advertiser/create").length, 0);
});

await test("TikTok money: a transfer only when ads are live, TikTok is open and the campaign is approved, paid and switched on; the reserved amount less our fee, in the account's currency, once", async () => {
  // Not live, or killed later: made paused, nothing transferred
  const { e: off } = await ttFresh({ TIKTOK_ADS_OPEN: "1" });
  const r0 = await ttApproved(off, tiktokDraft);
  assert.ok((await launchCampaign(off, "c1", r0.id)).ok);
  assert.equal((await getCampaign(off.DB, "c1", r0.id))!.status, "paused");
  assert.equal(transfers().length, 0, "ADS_LIVE off");
  const on = { ...off, ADS_LIVE: "1" };
  const account = { company_id: "c1", network: "tiktok" as const, external_id: TT_IDS.account, shared: 0, currency: "USD", status: "active" };
  const ext = JSON.parse((await getCampaign(off.DB, "c1", r0.id))!.ext);
  const direct = (x: any) => NETWORKS.tiktok.setStatus(x, account, ext, true);
  // Called past the core: a paused row, no approval, no reservation, the kill switch, another company
  await assert.rejects(direct(on), /isn't approved, paid and switched on/);
  const NOT_LIVE = { message: "TikTok: ads aren't live, so no money moves" };
  const before = calls.length;
  await assert.rejects(direct({ ...on, ADS_KILL: "1" }), NOT_LIVE, "the kill switch");
  await assert.rejects(direct(off), NOT_LIVE, "ADS_LIVE off");
  await assert.rejects(direct({ ...on, TIKTOK_ADS_OPEN: "" }), NOT_LIVE, "not open");
  assert.equal(calls.length, before, "TikTok isn't even asked");
  await assert.rejects(NETWORKS.tiktok.setStatus(on, { ...account, company_id: "c2" }, ext, true), /nothing is reserved/);
  const sql = (q: string) => (off.DB as any).prepare(q).bind(r0.id).runNow();
  sql(`UPDATE ad_campaign SET live = 1, status = 'active' WHERE id = ?`);
  sql(`UPDATE ad_approval SET spec_hash = 'other' WHERE campaign_id = ?`);
  await assert.rejects(direct(on), /isn't approved, paid and switched on/);
  sql(`UPDATE ad_approval SET spec_hash = (SELECT spec_hash FROM ad_campaign WHERE id = ad_approval.campaign_id) WHERE campaign_id = ?`);
  sql(`UPDATE ad_balance_ledger SET ref = 'x' WHERE ref = 'reserve:' || ?`);
  await assert.rejects(direct(on), /isn't approved, paid and switched on/);
  assert.equal(transfers().length, 0);

  // Money added too recently (cleared funds): the core's hold keeps it paused
  reset();
  tt = { ...TT0 };
  const young = fresh(500, 0);
  videoFiles(young);
  const ye = env(young, { ...TT_ENV, ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1" });
  await tiktokExchangeCode(ye, "code");
  const yr = await ttApproved(ye, tiktokDraft);
  await launchCampaign(ye, "c1", yr.id);
  assert.equal((await getCampaign(ye.DB, "c1", yr.id))!.status, "paused");
  assert.equal(transfers().length, 0, "not cleared");

  // Everything passed: one transfer, before anything is switched on; ad, ad group, campaign
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1" });
  tt.currency = "EUR";
  setRatesForTests({ USD: 1.25 });
  const row = await ttApproved(e, { ...tiktokDraft, dailyBudgetUsd: 30 });
  const out = await launchCampaign(e, "c1", row.id);
  assert.ok(out.ok, (out as any).error);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.live], ["active", 1]);
  assert.deepEqual(transfers(), [{ bc_id: TT_ENV.TIKTOK_ADS_BC_ID, advertiser_id: TT_IDS.account, transfer_type: "RECHARGE", cash_amount: 80, request_id: row.id }], "$110 less 10% is $100: 80 euros");
  const order = calls.map(ttPath).filter((p) => /transfer|status/.test(p));
  assert.deepEqual(order, ["bc/transfer", "ad/status/update", "adgroup/status/update", "campaign/status/update"]);
  // Spend: euros in, dollars kept
  tt.spend = "8.40";
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.spent_micros, c.charged_micros, c.impressions, c.clicks], [10_500_000, 11_550_000, 1000, 20]);
  // Paused and resumed: not paid again
  await pauseCampaign(e, c, "founder");
  assert.equal(JSON.parse(ttCalls("campaign/status/update").at(-1)!.body).operation_status, "DISABLE");
  const again = await resumeCampaign(e, (await getCampaign(e.DB, "c1", row.id))!);
  assert.ok(again.ok, (again as any).error);
  assert.equal(transfers().length, 1);
  tt.denied = true;
  assert.equal((await NETWORKS.tiktok.review!(e, account, JSON.parse(c.ext))).rejected, true);
  setRatesForTests({ USD: 1.1 });
});

await test("TikTok money: refused, a later try may ask again; an answer that got lost is never sent again; paid but not switched on isn't paid twice; a balance too low sends nothing", async () => {
  const live = { ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", RESEND_API_KEY: "re", ADMIN_EMAILS: "admin@example.com" };
  const { e } = await ttFresh(live);
  const row = await ttApproved(e, tiktokDraft);
  tt.balance = 99;
  const NEUTRAL = /^TikTok can't start this campaign yet: something on our side has to be settled first\. We look at it; nothing is needed from you\./;
  const refused = async (x: any, id: string) => {
    const error = String((await launchCampaign(x, "c1", id) as any).error);
    assert.match(error, NEUTRAL);
    // Nothing of ours in what the founder reads
    const seen = JSON.stringify(campaignView((await getCampaign(x.DB, "c1", id))!)) + error;
    assert.doesNotMatch(seen, /Business Center|Finance|Insufficient|balance doesn't|got lost|propose/i);
  };
  const alerts = () => emails.filter((m) => /TikTok's money needs a look/.test(m.subject)).map((m) => String(m.text));
  const states = (x: any) => x.DB.prepare(`SELECT campaign_id, state, amount_micros, currency, account_id FROM ad_transfer`).all().then((y: any) => y.results);
  emails.length = 0;
  await refused(e, row.id);
  assert.match(alerts()[0], /our Business Center's balance doesn't cover this campaign's 100 USD/);
  assert.deepEqual(await states(e), []);
  assert.equal(transfers().length, 0);
  tt.balance = 500;
  tt.transfer = "refused";
  await refused(e, row.id);
  assert.ok(alerts().some((t) => /TikTok refused the transfer of 100 USD \(TikTok: Insufficient balance\)\. Nothing moved/.test(t)));
  assert.equal((await states(e))[0].state, "refused");
  tt.transfer = "";
  tt.failStatus = true;
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  assert.equal(transfers().length, 2, "the refused one, then the one that went");
  tt.failStatus = false;
  const third = await launchCampaign(e, "c1", row.id);
  assert.ok(third.ok, (third as any).error);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  assert.equal(transfers().length, 2, "not paid twice");
  assert.deepEqual(await states(e), [{ campaign_id: row.id, state: "sent", amount_micros: 100_000_000, currency: "USD", account_id: TT_IDS.account }]);

  const { e: e2 } = await ttFresh(live);
  const r2 = await ttApproved(e2, tiktokDraft);
  tt.transfer = "lost";
  emails.length = 0;
  await refused(e2, r2.id);
  tt.transfer = "";
  await refused(e2, r2.id);
  assert.equal(transfers().length, 1);
  assert.equal((await getCampaign(e2.DB, "c1", r2.id))!.status, "approved", "off there");
  assert.equal((await states(e2))[0].state, "lost");
  assert.equal(alerts().length, 1, "once in 6 hours");
  assert.match(alerts()[0], /may have arrived.*transfer-settle.*Don't just stop the campaign and propose a new one: a new campaign gets its own full transfer, a second one if this one did arrive/s);
  // Stopped and proposed again all the same: nothing more goes to that ad account until an admin settled it
  await stopCampaign(e2, (await getCampaign(e2.DB, "c1", r2.id))!, "founder");
  const r3 = await ttApproved(e2, { ...tiktokDraft, name: "Again" });
  await refused(e2, r3.id);
  assert.equal(transfers().length, 1, "no second full transfer");
  const admin = ttAdmin(e2);
  const view = (await admin("GET")).transfers;
  assert.deepEqual(view.perCompany, [{ company: "c1", network: "tiktok", account: TT_IDS.account, currency: "USD", transferred: 0, spent: 0, left: 0, maybeTransferred: 100 }]);
  assert.deepEqual([view.notSent[0].campaign, view.notSent[0].state], [r2.id, "answer lost"]);
  assert.match((await admin("POST", { action: "transfer-settle", id: r2.id })).error, /moved: true/);
  // (its campaign purged meanwhile)
  await (e2.DB as any).prepare(`DELETE FROM ad_campaign WHERE id = ?`).bind(r2.id).run();
  assert.deepEqual(await admin("POST", { action: "transfer-settle", id: r2.id, moved: true }), { settled: "sent" });
  assert.match((await admin("POST", { action: "transfer-settle", id: r2.id, moved: false })).error, /No transfer/, "settled once");
  assert.ok((await launchCampaign(e2, "c1", r3.id)).ok);
  assert.equal(transfers().length, 2);
  assert.equal((await admin("GET")).transfers.perCompany[0].transferred, 200);
  // Settled as not arrived: the same campaign asks once more
  const { e: e4 } = await ttFresh(live);
  const r4 = await ttApproved(e4, tiktokDraft);
  tt.transfer = "lost";
  await refused(e4, r4.id);
  tt.transfer = "";
  assert.deepEqual(await ttAdmin(e4)("POST", { action: "transfer-settle", id: r4.id, moved: false }), { settled: "refused" });
  assert.ok((await launchCampaign(e4, "c1", r4.id)).ok);
  assert.equal(transfers().length, 2);
});

await test("TikTok money: two launches at once transfer once, whatever the second one read before the first; so does the claim alone; what was transferred and spent outlives a purge", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1" });
  const row = await ttApproved(e, tiktokDraft);
  // A first try took the money aside and made nothing at TikTok yet
  tt.currency = "";
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  tt.currency = "USD";
  // B reads the approved row (its ext empty), then stands still until A is done
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  let reads = 0;
  const late = { ...e, DB: { ...e.DB, prepare: (sql: string) => {
    const wrap = (st: any): any => ({ ...st, bind: (...a: unknown[]) => wrap(st.bind(...a)), first: async (...a: unknown[]) => {
      const x = await st.first(...a);
      if (/FROM ad_campaign WHERE/.test(sql) && !reads++) await gate;
      return x;
    } });
    return wrap((e.DB as any).prepare(sql));
  } } } as any;
  const b = launchCampaign(late, "c1", row.id);
  await new Promise((r) => setTimeout(r, 5));
  // A: the money goes, TikTok refuses to switch it on, the row is approved again
  tt.failStatus = true;
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "approved");
  assert.equal(transfers().length, 1);
  tt.failStatus = false;
  go();
  const out = await b;
  assert.ok(out.ok, (out as any).error);
  assert.equal(reads > 1, true);
  assert.equal(transfers().length, 1, "never twice");
  assert.equal(ttCalls("campaign/create").length, 1, "B goes on with what A made");
  // The claim alone: a transfer that is being made (asked a moment ago) isn't made again
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  const account = { company_id: "c1", network: "tiktok" as const, external_id: TT_IDS.account, shared: 0, currency: "USD", status: "active" };
  const racing = { ...e, DB: { ...e.DB, prepare: (sql: string) => {
    // Both read "no transfer yet" before either wrote it
    if (/^SELECT (state|campaign_id) FROM ad_transfer/.test(sql.trim())) return { bind: () => ({ first: async () => null }) };
    return (e.DB as any).prepare(sql);
  } } } as any;
  await assert.rejects(NETWORKS.tiktok.setStatus(racing, account, JSON.parse(c.ext), true), { message: "TikTok: the campaign isn't approved, paid and switched on (or its transfer is being made), so no money moves" });
  assert.equal(transfers().length, 1);
  // Spend beside it, and both after the campaign's row is purged
  tt.spend = "30";
  await adsTick(e);
  const admin = ttAdmin(e);
  const sums = { company: "c1", network: "tiktok", account: TT_IDS.account, currency: "USD", transferred: 100, spent: 30, left: 70, maybeTransferred: 0 };
  assert.deepEqual((await admin("GET")).transfers.perCompany, [sums]);
  await admin("POST", { action: "stop", id: row.id });
  await admin("POST", { action: "close", id: row.id });
  assert.deepEqual(await admin("POST", { action: "purge", id: row.id }), { purged: 1 });
  assert.deepEqual((await admin("GET")).transfers, { perCompany: [sums], notSent: [] });
});

await test("TikTok: closed again (TIKTOK_ADS_OPEN unset), the tick pauses what runs there; other networks run on", async () => {
  const { d, e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1" });
  const row = await ttApproved(e, tiktokDraft);
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  const g = await approved(e);
  await approveCampaign(e, "c1", g.id, g.spec_hash);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active", "open: it runs");
  const closed = env(d, { ...TT_ENV, ADS_LIVE: "1" });
  await adsTick(closed);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "waiting"]);
  assert.deepEqual(JSON.parse(ttCalls("campaign/status/update").at(-1)!.body).operation_status, "DISABLE");
  assert.equal((await getCampaign(e.DB, "c1", g.id))!.status, "active", "Google's goes on");
});

await test("TikTok: an admin's paused test whose video is still processing goes on by itself; TikTok stays closed to founders", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1" });
  const admin = { ...e, adsAdmin: true as const };
  const row = await ttApproved(admin, tiktokDraft);
  tt.processing = true;
  const first = (await launchCampaign(admin, "c1", row.id)) as any;
  assert.equal(first.waiting, true);
  assert.match(first.error, /goes on by itself within 15 minutes/);
  tt.processing = false;
  // The cron's env has no adsAdmin
  await adsTick(e);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, c.live, JSON.parse(c.ext).ad], ["paused", "waiting", 0, TT_IDS.ad]);
  assert.equal(transfers().length + calls.filter((x) => /"ENABLE"/.test(x.body)).length, 0);
  assert.match(String((await draftCampaign(e, company, tiktokDraft) as any).error), /not available yet/);
  assert.match(String((await launchCampaign(e, "c1", (await ttApproved(admin, { ...tiktokDraft, name: "Two" })).id) as any).error), /not available yet/);
});

await test("TikTok: finish-ad makes the ad of the same approved campaign once its TikTok account is linked, switched off, once; more than one account: none is chosen; a changed video or approval: refused", async () => {
  const { d, e } = await ttFresh({ ADS_LIVE: "1" });
  const admin = ttAdmin(e);
  const as = { ...e, adsAdmin: true as const };
  tt.linked = false;
  const row = await ttApproved(as, tiktokDraft);
  const made = await launchCampaign(as, "c1", row.id);
  assert.ok(made.ok, (made as any).error);
  const finish = () => admin("POST", { action: "finish-ad", id: row.id });
  const now = async () => (await getCampaign(e.DB, "c1", row.id))!;
  assert.match((await finish()).error, /waits for a TikTok account linked/);
  tt.linked = true;
  tt.accounts = 2;
  assert.match((await finish()).error, /more than one TikTok account is linked to this ad account, so none is chosen/);
  assert.deepEqual([(await now()).status, (await now()).pause_reason], ["paused", "waiting"]);
  assert.equal(ttCalls("file/video/ad/upload").length + ttCalls("ad/create").length, 0);
  tt.accounts = 1;
  // Only what was approved: the version, and the video's bytes
  const sql = (q: string) => (e.DB as any).prepare(q).bind(row.id).runNow();
  sql(`UPDATE ad_approval SET spec_hash = 'other' WHERE campaign_id = ?`);
  assert.match((await finish()).error, /No approval of the owner for this version/);
  sql(`UPDATE ad_approval SET spec_hash = (SELECT spec_hash FROM ad_campaign WHERE id = ad_approval.campaign_id) WHERE campaign_id = ?`);
  const key = "c1/files/ads/story.mp4";
  const good = d.r2.objects.get(key)!;
  const bytes = good.bytes.slice();
  bytes[bytes.length - 1] ^= 1;
  d.r2.objects.set(key, { ...good, bytes });
  assert.match((await finish()).error, /changed/);
  d.r2.objects.set(key, good);
  assert.equal(ttCalls("ad/create").length, 0);
  // Still processing: said so, and it goes on where it stopped
  tt.processing = true;
  const waits = adProcessing.budgetMs;
  adProcessing.budgetMs = 0;
  assert.match((await finish()).error, /still processing the video.*Run finish-ad again/);
  adProcessing.budgetMs = waits;
  tt.processing = false;
  // One at a time
  sql(`UPDATE ad_campaign SET pause_reason = 'finishing', ext = json_set(ext, '$.was', 'waiting'), updated_at = '${new Date().toISOString()}' WHERE id = ?`);
  assert.match((await finish()).error, /being made already/);
  sql(`UPDATE ad_campaign SET updated_at = '${new Date(Date.now() - 16 * 60_000).toISOString()}' WHERE id = ?`);
  const out = await finish();
  assert.equal(out.campaign?.showsAs, "Acme", out.error);
  const c = await now();
  assert.deepEqual([c.status, c.pause_reason, c.live, c.last_error, JSON.parse(c.ext).ad, c.spec_hash], ["paused", "waiting", 0, null, TT_IDS.ad, row.spec_hash]);
  assert.equal(JSON.parse(ttCalls("ad/create")[0].body).creatives[0].operation_status, "DISABLE");
  for (const p of ["campaign/create", "adgroup/create", "file/video/ad/upload", "ad/create"]) assert.equal(ttCalls(p).length, 1, `${p} once`);
  assert.match((await finish()).error, /made already/);
  assert.equal(transfers().length + calls.filter((x) => /"ENABLE"/.test(x.body)).length, 0);
  assert.equal((await admin("GET")).campaigns.find((x: any) => x.id === row.id).showsAs, "Acme");
  assert.equal("showsAs" in campaignView(c), false, "not for founders");
  // Open and live later: it resumes as any other, and is paid then
  assert.ok((await resumeCampaign({ ...e, TIKTOK_ADS_OPEN: "1" }, c)).ok);
  assert.equal(transfers().length, 1);
  // Not for the other networks
  const g = await approved(e);
  assert.match((await admin("POST", { action: "finish-ad", id: g.id })).error, /Only for a TikTok campaign/);
});

// ---------- Off means off: a network that refuses a pause, a report that fails, a stop during a resume ----------

const stillOnMails = () => emails.filter((m) => /^Ads: campaigns .* didn't switch off$/.test(m.subject)).map((m) => String(m.text));
const ALERTS = { RESEND_API_KEY: "re", ADMIN_EMAILS: "admin@example.com" };

await test("switched off (ADS_KILL, a network closed): paused before the numbers are read, so a failing report doesn't keep it running", async () => {
  const { d, e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS });
  const row = await ttApproved(e, tiktokDraft);
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  tt.failReport = true;
  await adsTick(env(d, { ...TT_ENV, ...ALERTS, ADS_LIVE: "1" } as any));
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "waiting"]);
  assert.ok((await resumeCampaign(e, c)).ok);
  await adsTick({ ...e, ADS_KILL: "1" });
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "kill"]);
});

await test("the network refuses the pause: an admin hears of it once in 6 hours per campaign, every tick tries again, and its spend is still read (TikTok closed; Google with ADS_KILL)", async () => {
  const { d, e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS });
  const row = await ttApproved(e, tiktokDraft);
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  const g = await approved(e);
  await approveCampaign(e, "c1", g.id, g.spec_hash);
  assert.equal((await getCampaign(e.DB, "c1", g.id))!.status, "active");
  emails.length = 0;
  const closed = env(d, { ...TT_ENV, ...ALERTS, ADS_LIVE: "1" } as any);
  tt.failOff = true;
  tt.spend = "7";
  const tries = () => ttCalls("campaign/status/update").filter((x) => /DISABLE/.test(x.body)).length;
  await adsTick(closed);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, c.spent_micros], ["paused", "waiting", 7_000_000]);
  assert.match((campaignView(c) as any).stillOn, /may still run/);
  assert.equal(stillOnMails().length, 1);
  assert.match(stillOnMails()[0], new RegExp(`TikTok.*${row.id}.*Try again`, "s"));
  tt.spend = "9";
  const before = tries();
  await adsTick(closed);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.spent_micros, 9_000_000, "still read");
  assert.ok(tries() > before, "tried again");
  assert.equal(stillOnMails().length, 1, "not every tick");
  await adsTick(closed, Date.now() + 7 * 3600_000);
  assert.equal(stillOnMails().length, 2, "again after a while");
  tt.failOff = false;
  await adsTick(closed);
  assert.equal("stillOn" in campaignView((await getCampaign(e.DB, "c1", row.id))!), false);
  // Google, the kill switch
  net.failMutate = true;
  await adsTick({ ...e, ADS_KILL: "1" });
  assert.match((campaignView((await getCampaign(e.DB, "c1", g.id))!) as any).stillOn, /may still run/);
  assert.equal(stillOnMails().filter((t) => t.includes(g.id)).length, 1);
  net.failMutate = false;
  await adsTick({ ...e, ADS_KILL: "1" });
  assert.equal((await getCampaign(e.DB, "c1", g.id))!.pause_reason, "kill");
});

await test("a stopped campaign the network won't switch off: its spend is still read, it isn't closed (its money kept), an admin hears of it and can close it by hand", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS });
  const row = await ttApproved(e, tiktokDraft);
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  emails.length = 0;
  tt.failOff = true;
  assert.ok((await stopCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder")).ok);
  tt.spend = "5";
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.spent_micros, 5_000_000);
  assert.equal(stillOnMails().length, 1);
  (e.DB as any).prepare(`UPDATE ad_campaign SET stopped_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).bind(row.id).runNow();
  tt.spend = "6";
  await adsTick(e);
  let c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.spent_micros], ["stopped", 6_000_000]);
  tt.failOff = false;
  await adsTick(e);
  c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.equal(c.status, "closed");
});

await test("a stop, or a pause, while a resume is on its way (TikTok: during the transfer) wins: never switched on after it", async () => {
  for (const how of ["stop", "pause"] as const) {
    const { e } = await ttFresh({ TIKTOK_ADS_OPEN: "1", ...ALERTS });
    const row = await ttApproved(e, tiktokDraft);
    assert.ok((await launchCampaign(e, "c1", row.id)).ok);
    const on = { ...e, ADS_LIVE: "1" };
    tt.onTransfer = async () => {
      const cur = (await getCampaign(e.DB, "c1", row.id))!;
      assert.ok((how === "stop" ? await stopCampaign(on, cur, "founder") : await pauseCampaign(on, cur, "founder")).ok);
    };
    const out = await resumeCampaign(on, (await getCampaign(e.DB, "c1", row.id))!).catch((x) => ({ ok: false, error: String(x.message) }));
    assert.equal(out.ok, false, how);
    const c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, c.pause_reason], [how === "stop" ? "stopped" : "paused", "founder"]);
    assert.equal(calls.filter((x) => /"ENABLE"/.test(x.body)).length, 0, `${how}: nothing is switched on`);
  }
});

await test("any network: a stop that lands while the network switches on is followed by an off", async () => {
  reset();
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1" });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  await pauseCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder");
  const real = NETWORKS.google.setStatus;
  const seen: boolean[] = [];
  NETWORKS.google.setStatus = async (x, a, ext, on) => {
    // The stop's own off reaches the network first, the on after it; its row says stopped by then
    if (on) assert.ok((await stopCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder")).ok);
    seen.push(on);
    return real(x, a, ext, on);
  };
  try {
    const out = await resumeCampaign(e, (await getCampaign(e.DB, "c1", row.id))!);
    assert.match(String((out as any).error), /stopped or paused meanwhile/);
    assert.deepEqual(seen, [false, true, false]);
    assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "stopped");
  } finally {
    NETWORKS.google.setStatus = real;
  }
});

/** Google as a switch we can look at: is it on there, and does it refuse an off or an on? */
async function googleSwitch(e: any, run: (g: { on: boolean; offs: number; refuse: boolean; during?: (on: boolean) => Promise<void> }) => Promise<void>) {
  const real = { set: NETWORKS.google.setStatus, remove: NETWORKS.google.remove, prepare: e.DB.prepare };
  const g: { on: boolean; offs: number; refuse: boolean; during?: (on: boolean) => Promise<void> } = { on: false, offs: 0, refuse: false };
  NETWORKS.google.setStatus = async (_e, _a, _x, on) => {
    if (!on) g.offs++;
    await g.during?.(on);
    if (!on && g.refuse) throw new Error("503");
    g.on = on;
  };
  try {
    await run(g);
  } finally {
    NETWORKS.google.setStatus = real.set;
    NETWORKS.google.remove = real.remove;
    e.DB.prepare = real.prepare;
  }
}
async function googleLive() {
  reset();
  emails.length = 0;
  const d = fresh(500);
  const e = env(d, { ADS_LIVE: "1", ...ALERTS } as any);
  const row = await approved(e);
  const read = async () => (await getCampaign(e.DB, "c1", row.id))!;
  return { d, e, row, read };
}

await test("what the row says must be true: a founder's stop or pause the network refuses stays on the row, is said truthfully, and the next tick finishes it", async () => {
  for (const how of ["stop", "pause"] as const) {
    const { e, row, read } = await googleLive();
    await googleSwitch(e, async (g) => {
      await approveCampaign(e, "c1", row.id, row.spec_hash);
      assert.equal(g.on, true);
      g.refuse = true;
      const out: any = how === "stop" ? await stopCampaign(e, await read(), "founder") : await pauseCampaign(e, await read(), "founder");
      assert.ok(out.ok);
      assert.match(out.stillOn, /503/);
      const view: any = campaignView(await read());
      assert.equal(view.status, how === "stop" ? "stopped" : "paused");
      assert.match(view.stillOn, /hasn't switched it off yet.*may still run/);
      net.googleSpend = 3_000_000;
      await adsTick(e);
      assert.equal((await read()).spent_micros, 3_000_000, "still read");
      g.refuse = false;
      await adsTick(e);
      assert.equal(g.on, false);
      assert.equal("stillOn" in campaignView(await read()), false);
      const n = g.offs;
      await adsTick(e);
      assert.equal(g.offs, n, "off there: not asked again");
    });
  }
});

await test("a pause during a resume whose last off is refused, or a worker that dies between the on and the look at the row: the ticks switch it off, also with ADS_KILL", async () => {
  for (const how of ["refused", "died"] as const) {
    const { e, row, read } = await googleLive();
    await googleSwitch(e, async (g) => {
      await approveCampaign(e, "c1", row.id, row.spec_hash);
      await pauseCampaign(e, await read(), "founder");
      g.during = async (on) => {
        if (!on) return;
        g.during = undefined;
        await pauseCampaign(e, await read(), "founder");
        if (how === "refused") g.refuse = true;
        else {
          g.on = true;
          // The worker is gone: nothing after the network's answer happens
          const real = e.DB.prepare.bind(e.DB);
          (e.DB as any).prepare = (q: string) => {
            (e.DB as any).prepare = real;
            throw new Error(`worker stopped ${q.length}`);
          };
        }
      };
      const out: any = await resumeCampaign(e, await read()).catch((x) => ({ ok: false, error: x.message }));
      assert.equal(out.ok, false);
      assert.deepEqual([(await read()).status, (await read()).pause_reason, g.on], ["paused", "founder", true], how);
      g.refuse = false;
      await adsTick({ ...e, ADS_KILL: "1" });
      assert.equal(g.on, false, how);
      assert.equal((await read()).status, "paused");
    });
  }
});

await test("a resume the network answers with an error, though it took effect, and whose off is refused too: paused for us, its spend read, off with the next tick that can", async () => {
  const { e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    await pauseCampaign(e, await read(), "founder");
    g.during = async (on) => {
      if (!on) return;
      g.on = true;
      g.refuse = true;
      throw new Error("timeout");
    };
    await assert.rejects(resumeCampaign(e, await read()), /timeout/);
    assert.deepEqual([(await read()).status, (await read()).pause_reason, g.on], ["paused", "founder", true]);
    await adsTick(e);
    assert.equal(stillOnMails().length, 1);
    g.during = undefined;
    g.refuse = false;
    await adsTick(e);
    assert.equal(g.on, false);
    // The on may arrive late: asked off again until its call is surely over
    g.on = true;
    await adsTick(e);
    assert.equal(g.on, false);
    await adsTick(e, Date.now() + 20 * 60_000);
    const n = g.offs;
    await adsTick(e, Date.now() + 20 * 60_000);
    assert.equal(g.offs, n);
  });
});

await test("a campaign that never ran is stopped while the network hangs and a tick closes it: its money goes back once, it stays closed and can't be resumed", async () => {
  const { e, row, read } = await googleLive();
  const off = { ...e, ADS_LIVE: "" };
  await googleSwitch(e, async (g) => {
    await approveCampaign(off, "c1", row.id, row.spec_hash);
    const before = await read();
    assert.deepEqual([before.status, before.live], ["paused", 0]);
    let fail!: () => void;
    const hang = new Promise<void>((_r, j) => (fail = () => j(new Error("timeout"))));
    hang.catch(() => {});
    NETWORKS.google.remove = () => hang;
    g.during = (on) => (on ? Promise.resolve() : hang);
    const stop = stopCampaign(off, before, "founder");
    await new Promise((r) => setTimeout(r, 20));
    const ticks = Promise.all([adsTick(off), adsTick(off)]);
    await new Promise((r) => setTimeout(r, 20));
    fail();
    assert.ok((await stop).ok);
    await ticks;
    assert.equal((await read()).status, "closed");
    const back = await (e.DB as any).prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE ref = 'release:' || ?`).bind(row.id).first();
    assert.equal(back.n, 1);
    assert.equal((await resumeCampaign(e, before)).ok, false, "from what was read before the stop");
    assert.equal(g.on, false);
  });
});

await test("a close cut off after the network removed it: closed by the next tick, though the network refuses to switch a removed campaign off", async () => {
  const { e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    await stopCampaign(e, await read(), "founder");
    const real = e.DB.prepare.bind(e.DB);
    NETWORKS.google.remove = async () => {
      if (g.refuse) throw new Error("already removed");
      g.refuse = true;
      (e.DB as any).prepare = (q: string) => {
        if (/closed_at = \?/.test(q)) throw new Error("worker stopped");
        return real(q);
      };
    };
    const later = Date.now() + 5 * DAY;
    await adsTick(e, later);
    (e.DB as any).prepare = real;
    assert.equal((await read()).status, "stopped");
    emails.length = 0;
    await adsTick(e, later);
    assert.equal((await read()).status, "closed");
    assert.equal(stillOnMails().length, 0);
  });
});

await test("a stop refused during a resume's transfer (TikTok): the stop still wins", async () => {
  const { e } = await ttFresh({ TIKTOK_ADS_OPEN: "1", ...ALERTS });
  const row = await ttApproved(e, tiktokDraft);
  await launchCampaign(e, "c1", row.id);
  const on = { ...e, ADS_LIVE: "1" };
  const read = async () => (await getCampaign(e.DB, "c1", row.id))!;
  tt.onTransfer = async () => {
    tt.failOff = true;
    assert.ok((await stopCampaign(on, await read(), "founder")).ok);
    tt.failOff = false;
  };
  const out = await resumeCampaign(on, await read()).catch((x) => ({ ok: false, error: String(x.message) }));
  assert.equal(out.ok, false);
  await adsTick(on);
  assert.equal((await read()).status, "stopped");
  assert.equal(calls.filter((x) => /"ENABLE"/.test(x.body)).length, 0);
});

await test("a stop while a launch switches on, and a launch that outlives its row (the tick set it back): not left on", async () => {
  const { d, e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    g.during = async (on) => {
      if (!on) return;
      g.during = undefined;
      d.db.exec(`UPDATE ad_campaign SET updated_at = '2026-01-01' WHERE id = '${row.id}'`);
      await adsTick(e, Date.now());
      assert.equal((await read()).status, "approved");
    };
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    assert.equal(g.on, false);
    assert.equal((await read()).status, "approved");
  });
});

await test("a worker that dies after a stop or pause is on the row, before the network is asked: the next tick switches it off", async () => {
  for (const how of ["stop", "pause"] as const) {
    const { e, row, read } = await googleLive();
    await googleSwitch(e, async (g) => {
      await approveCampaign(e, "c1", row.id, row.spec_hash);
      const c = await read();
      const real = e.DB.prepare.bind(e.DB);
      let dead = false;
      (e.DB as any).prepare = (q: string) => {
        if (dead) throw new Error("worker stopped");
        if (/^UPDATE ad_campaign SET ext = CASE WHEN status = 'active'/.test(q)) dead = true;
        return real(q);
      };
      await assert.rejects(how === "stop" ? stopCampaign(e, c, "founder") : pauseCampaign(e, c, "founder"), /worker stopped/);
      (e.DB as any).prepare = real;
      assert.deepEqual([(await read()).status, g.on], [how === "stop" ? "stopped" : "paused", true]);
      await adsTick(e);
      assert.equal(g.on, false, how);
    });
  }
});

await test("a launch set back while its on was out, and its off refused: approved, and the ticks still switch it off", async () => {
  const { d, e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    g.during = async (on) => {
      if (!on) return;
      g.during = undefined;
      d.db.exec(`UPDATE ad_campaign SET status = 'approved' WHERE id = '${row.id}'`);
      g.refuse = true;
    };
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    assert.deepEqual([(await read()).status, g.on], ["approved", true]);
    await adsTick(e);
    assert.equal(stillOnMails().length, 1);
    g.refuse = false;
    await adsTick(e);
    assert.equal(g.on, false);
  });
});

await test("two ticks at once on a campaign that has to go off: off, one email", async () => {
  const { e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    g.refuse = true;
    const kill = { ...e, ADS_KILL: "1" };
    await Promise.all([adsTick(kill), adsTick(kill)]);
    assert.equal(stillOnMails().length, 1);
    assert.deepEqual([(await read()).status, (await read()).pause_reason], ["paused", "kill"]);
    g.refuse = false;
    await Promise.all([adsTick(kill), adsTick(kill)]);
    assert.equal(g.on, false);
  });
});

await test("a network that is down: one email for all its campaigns, not one each; a new one is told at once, the known ones again after 6 hours", async () => {
  const { e, row } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    const two = await approved(e, { ...googleDraft, name: "Two" });
    await approveCampaign(e, "c1", two.id, two.spec_hash);
    g.refuse = true;
    const kill = { ...e, ADS_KILL: "1" };
    await adsTick(kill);
    assert.equal(stillOnMails().length, 1);
    assert.ok([row.id, two.id].every((id) => stillOnMails()[0].includes(id)));
    await adsTick(kill);
    assert.equal(stillOnMails().length, 1);
    await adsTick(kill, Date.now() + 7 * 3600_000);
    assert.equal(stillOnMails().length, 2);
  });
});

await test("ticks cut off by a hanging network: the next one mails first, also when no refusal was recorded, and keeps to one email per 6 hours; what is switched off in time is never mailed", async () => {
  for (const how of ["refused", "no answer"] as const) {
    const { e, row, read } = await googleLive();
    const stats = NETWORKS.google.stats;
    await googleSwitch(e, async (g) => {
      await approveCampaign(e, "c1", row.id, row.spec_hash);
      if (how === "refused") {
        g.refuse = true;
        NETWORKS.google.stats = () => new Promise(() => {});
      } else g.during = () => new Promise(() => {});
      const kill = { ...e, ADS_KILL: "1" };
      const t = Date.now();
      try {
        // The runtime ends each of them while the network hangs
        const cut = async (i: number) => void (await Promise.race([adsTick(kill, t + i * 15 * 60_000), new Promise((r) => setTimeout(r, 120))]));
        await cut(0);
        assert.equal(stillOnMails().length, 0, how);
        for (const i of [1, 2, 3]) await cut(i);
        assert.equal(stillOnMails().length, 1, how);
        assert.ok(stillOnMails()[0].includes(row.id));
        assert.match(stillOnMails()[0], how === "refused" ? /It said: 503/ : /No answer since/);
        await cut(26);
        assert.equal(stillOnMails().length, 2, `${how}: again after 6 hours`);
      } finally {
        NETWORKS.google.stats = stats;
      }
      // It answers again: off, and nothing more is mailed
      g.during = undefined;
      g.refuse = false;
      await adsTick(kill, t + 60 * 15 * 60_000);
      const n = stillOnMails().length;
      await adsTick(kill, t + 90 * 15 * 60_000);
      assert.deepEqual([g.on, stillOnMails().length, (await read()).status], [false, n, "paused"]);
    });
  }
  // An on whose answer got lost, switched off each time: nobody is mailed
  const { e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    await pauseCampaign(e, await read(), "founder");
    g.during = async (on) => {
      if (on) throw new Error("timeout");
    };
    await assert.rejects(resumeCampaign(e, await read()), /timeout/);
    for (const min of [5, 20, 35]) await adsTick(e, Date.now() + min * 60_000);
    assert.equal(stillOnMails().length, 0);
  });
});

await test("a launch cut off while the network hangs on its off: an admin hears of it from the next ticks", async () => {
  const { d, e, row } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    d.db.exec(`UPDATE ad_campaign SET status = 'launching', updated_at = '2026-01-01' WHERE id = '${row.id}'`);
    g.during = () => new Promise(() => {});
    const t = Date.now();
    for (const i of [0, 1, 2]) await Promise.race([adsTick(e, t + i * 15 * 60_000), new Promise((r) => setTimeout(r, 120))]);
    assert.equal(stillOnMails().length, 1);
  });
});

await test("a campaign that ran before we kept the mark (paused or stopped): switched off until one off is confirmed, then not asked again", async () => {
  for (const how of ["paused", "stopped"] as const) {
    const { d, e, row, read } = await googleLive();
    await googleSwitch(e, async (g) => {
      await approveCampaign(e, "c1", row.id, row.spec_hash);
      d.db.exec(`UPDATE ad_campaign SET status = '${how}', pause_reason = 'founder', stopped_at = '${how === "stopped" ? new Date().toISOString() : ""}', ext = json_remove(ext, '$.on') WHERE id = '${row.id}'`);
      g.refuse = true;
      await adsTick(e);
      assert.equal(stillOnMails().length, 1, how);
      assert.match((campaignView(await read()) as any).stillOn, /may still run/);
      g.refuse = false;
      await adsTick(e);
      assert.equal(g.on, false, how);
      const n = g.offs;
      await adsTick(e);
      await adsTick(e);
      assert.equal(g.offs, n, how);
    });
  }
  // By hand, without a tick in between
  const { d, e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    d.db.exec(`UPDATE ad_campaign SET status = 'paused', pause_reason = 'founder', ext = json_remove(ext, '$.on') WHERE id = '${row.id}'`);
    assert.ok((await stopCampaign(e, await read(), "founder")).ok);
    assert.equal(g.on, false);
  });
});

await test("our own reason for a pause stays when the founder (or an admin) pauses it too; the founder's own pause still replaces a start date's", async () => {
  for (const why of ["overspend", "rejected", "banned", "notice", "landing", "dispute", "ended"]) {
    const { e, row, read } = await googleLive();
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    // Read while it ran: our pause may land in between
    const before = await read();
    await pauseCampaign(e, before, why);
    for (const by of ["founder", "admin"]) {
      assert.ok((await pauseCampaign(e, await read(), by)).ok);
      assert.ok((await pauseCampaign(e, before, by)).ok);
      assert.equal((await read()).pause_reason, why, by);
    }
    if (["overspend", "rejected", "banned", "notice"].includes(why)) assert.match(((await resumeCampaign(e, await read())) as any).error, /only support resumes it/);
  }
  const { d, e, row, read } = await googleLive();
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  await pauseCampaign(e, await read(), "landing");
  await pauseCampaign(e, await read(), "rejected");
  assert.equal((await read()).pause_reason, "rejected", "one only support resumes wins");
  for (const from of ["start", "waiting", "stale"]) {
    d.db.exec(`UPDATE ad_campaign SET pause_reason = '${from}' WHERE id = '${row.id}'`);
    await pauseCampaign(e, await read(), "founder");
    assert.equal((await read()).pause_reason, "founder", from);
  }
});

await test("the founder's email about a pause doesn't promise that nothing is spent: the network is told to stop, what it spends until then counts", async () => {
  const { e, row } = await googleLive();
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  await holdAndStop(e, "u1", "review", "a test", Date.now());
  const mail = emails.find((m) => /paused for a review/.test(m.subject))!;
  assert.match(String(mail.text), /told the network to switch them off.*until they are off still counts/);
  assert.doesNotMatch(String(mail.text), /nothing (more )?is spent/);
  assert.doesNotMatch(readFileSync("src/capabilities/ads/ads.ts", "utf8"), /nothing (more )?is spent/);
});

await test("a resume that crosses an earlier off: the admin sees that it may be off there; nothing is switched on by itself; a pause and resume settles it", async () => {
  const { e, row, read } = await googleLive();
  await googleSwitch(e, async (g) => {
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    let land!: () => void;
    const wait = new Promise<void>((r) => (land = r));
    let ons = 0;
    g.during = async (on) => {
      if (on) ons++;
      else await wait;
    };
    const paused = pauseCampaign(e, await read(), "founder");
    await new Promise((r) => setTimeout(r, 20));
    assert.ok((await resumeCampaign(e, await read())).ok);
    land();
    await paused;
    assert.deepEqual([(await read()).status, g.on], ["active", false]);
    const seen = async () => ((await ttAdmin(e)("GET")).campaigns as any[]).find((c) => c.id === row.id).mayBeOff;
    assert.match(await seen(), /may be off.*pause and resume/);
    assert.equal("mayBeOff" in campaignView(await read()), false, "not in the founder's view");
    await adsTick(e);
    assert.equal(ons, 1);
    assert.match(await seen(), /may be off/);
    await pauseCampaign(e, await read(), "admin");
    assert.equal(await seen(), undefined);
    assert.ok((await resumeCampaign(e, await read(), Date.now(), "admin")).ok);
    assert.equal(await seen(), undefined);
    assert.equal(g.on, true);
  });
});

/** A running Google campaign, `n` copies of it with other fields, and TikTok beside it. A call that hangs never answers:
 *  the runtime ends that tick (cut). */
async function crowd(run: (x: { d: any; e: any; row: any; read: (id?: string) => any; clone: (prefix: string, n: number, sets: string) => void; google: { offs: string[]; stats: string[] }; tiktok: { asked: string[]; hangs: boolean }; cut: (e: any, i: number, ms?: number) => Promise<void> }) => Promise<void>) {
  const { d, e, row } = await googleLive();
  const G = NETWORKS.google;
  const T = NETWORKS.tiktok;
  const was = { g: { setStatus: G.setStatus, stats: G.stats, review: G.review }, t: { setStatus: T.setStatus, stats: T.stats, review: T.review } };
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  d.db.exec(`INSERT OR IGNORE INTO ad_account (company_id, network, external_id, shared, currency, status, created_at, updated_at) VALUES ('c1', 'tiktok', '7100000000000000001', 0, 'USD', 'active', 'x', 'x')`);
  d.db.exec(`UPDATE ad_campaign SET ext = json_set(ext, '$.me', id), synced_at = '2026-01-02' WHERE id = '${row.id}'`);
  const cols = (d.db.prepare(`PRAGMA table_info(ad_campaign)`).all() as any[]).map((c) => c.name);
  const clone = (prefix: string, n: number, sets: string) => {
    for (let i = 0; i < n; i++) {
      d.db.exec(`INSERT INTO ad_campaign (${cols.join(",")}) SELECT ${cols.map((c) => (c === "id" ? `'${prefix}${i}'` : c)).join(",")} FROM ad_campaign WHERE id = '${row.id}'`);
      d.db.exec(`UPDATE ad_campaign SET ext = json_set(ext, '$.me', id) WHERE id = '${prefix}${i}'`);
      d.db.exec(`UPDATE ad_campaign SET ${sets} WHERE id = '${prefix}${i}'`);
    }
  };
  const google = { offs: [] as string[], stats: [] as string[] };
  const tiktok = { asked: [] as string[], hangs: true };
  G.setStatus = async (_e, _a, x, on) => void (on || google.offs.push(x.me));
  G.stats = async (_e, _a, x) => (google.stats.push(x.me), { spendMicros: 0, impressions: 0, clicks: 0, conversions: 0 });
  G.review = undefined;
  const hang = (x: any): Promise<any> => (tiktok.asked.push(x.me), tiktok.hangs ? new Promise(() => {}) : Promise.resolve({ spendMicros: 0, impressions: 0, clicks: 0, conversions: 0 }));
  T.setStatus = (_e, _a, x) => hang(x);
  T.stats = (_e, _a, x) => hang(x);
  T.review = (_e, _a, x) => hang(x);
  const t0 = Date.now();
  const cut = async (env: any, i: number, ms = 400) => void (await Promise.race([adsTick(env, t0 + i * 15 * 60_000), new Promise((r) => setTimeout(r, ms))]));
  try {
    await run({ d, e, row, read: (id = row.id) => d.db.prepare(`SELECT * FROM ad_campaign WHERE id = ?`).get(id), clone, google, tiktok, cut });
  } finally {
    Object.assign(G, was.g);
    Object.assign(T, was.t);
  }
}

await test("ADS_KILL behind a hanging network: the healthy one's campaigns are off in the first tick, whatever is queued before them", async () => {
  const cases: [string, (clone: any) => void][] = [
    ["20 running", (clone) => clone("h", 20, `network = 'tiktok', synced_at = '2026-01-01'`)],
    ["8 approved, maybe on", (clone) => clone("h", 8, `network = 'tiktok', status = 'approved', approved_at = '2099-01-01'`)],
    ["a launch cut off", (clone) => clone("h", 3, `network = 'tiktok', status = 'launching', updated_at = '2026-01-01'`)],
    ["200 never run", (clone) => clone("h", 200, `status = 'paused', pause_reason = 'waiting', live = 0, synced_at = NULL, ext = json_remove(ext, '$.on')`)],
    ["40 never run, their review hangs", (clone) => clone("h", 40, `network = 'tiktok', status = 'paused', pause_reason = 'waiting', live = 0, synced_at = NULL, ext = json_remove(ext, '$.on')`)]
  ];
  for (const [what, seed] of cases)
    await crowd(async ({ e, row, clone, google, cut, read, tiktok }) => {
      seed(clone);
      await cut({ ...e, ADS_KILL: "1" }, 0, 1500);
      assert.deepEqual([google.offs.includes(row.id), read().status, read().pause_reason], [true, "paused", "kill"], what);
      if (/never run/.test(what)) assert.deepEqual(tiktok.asked, [], "no reviews while everything is off");
    });
});

await test("one network closed (TIKTOK_ADS_OPEN unset) while another hangs: its campaigns are off in the first tick, the other's stay on", async () => {
  await crowd(async ({ d, e, row, clone, google, tiktok, cut, read }) => {
    clone("t", 3, `network = 'tiktok'`);
    clone("g", 5, `status = 'paused', pause_reason = 'founder', synced_at = '2026-01-01'`);
    NETWORKS.google.setStatus = async (_e, _a, x) => (google.offs.push(x.me), new Promise<void>(() => {}));
    tiktok.hangs = false;
    await cut(e, 0);
    assert.deepEqual(new Set(tiktok.asked), new Set(["t0", "t1", "t2"]));
    assert.deepEqual([read("t0").status, read("t0").pause_reason, JSON.parse(read("t0").ext).on, read().status], ["paused", "waiting", undefined, "active"]);
    assert.ok(!google.offs.includes(row.id));
    assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_campaign WHERE network = 'tiktok' AND status = 'active'`).get() as any).n, 0);
  });
});

await test("ticks cut off by one campaign that hangs: the next tick starts with another, so every one of that network gets its turn", async () => {
  await crowd(async ({ e, clone, tiktok, cut, read }) => {
    clone("t", 4, `network = 'tiktok'`);
    NETWORKS.tiktok.setStatus = (_e, _a, x) => (tiktok.asked.push(x.me), x.me === "t0" ? new Promise<void>(() => {}) : Promise.resolve());
    const kill = { ...e, TIKTOK_ADS_OPEN: "1", ADS_KILL: "1" };
    for (const i of [0, 1, 2]) await cut(kill, i, 200);
    for (const id of ["t1", "t2", "t3"]) assert.equal(JSON.parse(read(id).ext).on, undefined, id);
    assert.ok(JSON.parse(read("t0").ext).on, "the one that hangs is still to do");
    assert.ok(stillOnMails().some((t) => t.includes("t0")), "and told");
  });
});

await test("everything that must be off is asked in one tick, also more than the tick reads; over the call limit the rest is first next time, and on the row at once", async () => {
  await crowd(async ({ d, e, clone, google, cut }) => {
    clone("g", 260, `synced_at = '2026-01-01'`);
    const kill = { ...e, ADS_KILL: "1" };
    await adsTick(kill);
    assert.equal(new Set(google.offs).size, 261);
    // More than one tick may ask
    google.offs.length = 0;
    clone("x", 640, `status = 'active', pause_reason = NULL, ext = json_set(ext, '$.on', 'on 2026-01-01T00:00:00.000Z x')`);
    await cut(kill, 1, 60_000);
    assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_campaign WHERE status = 'active'`).get() as any).n, 0);
    assert.ok(new Set(google.offs).size >= 600 && new Set(google.offs).size <= 640);
    await cut(kill, 2, 60_000);
    assert.equal(new Set(google.offs).size, 640);
  });
});

await test("a network that answers slowly stops being asked after its share of the tick; the numbers are still read", async () => {
  await crowd(async ({ e, clone, google, tiktok, row }) => {
    clone("t", 12, `network = 'tiktok', status = 'paused', pause_reason = 'founder'`);
    tiktok.hangs = false;
    const real = Date.now;
    let offs = 0;
    let ahead = 0;
    Date.now = () => real() + ahead;
    NETWORKS.tiktok.setStatus = async (_e, _a, x) => {
      tiktok.asked.push(x.me);
      offs++;
      ahead += 60_000;
      throw new Error("timeout");
    };
    try {
      await adsTick({ ...e, TIKTOK_ADS_OPEN: "1" });
    } finally {
      Date.now = real;
    }
    assert.ok(offs >= 5 && offs < 12, String(offs));
    assert.ok(google.stats.includes(row.id));
  });
});

await test("200 campaigns that never ran don't keep the running ones from being read and stopped at their cap", async () => {
  await crowd(async ({ e, row, clone, google, cut, read }) => {
    clone("h", 200, `network = 'tiktok', status = 'paused', pause_reason = 'waiting', live = 0, synced_at = NULL, ext = json_remove(ext, '$.on')`);
    NETWORKS.google.stats = async (_e, _a, x) => (google.stats.push(x.me), { spendMicros: 99_000_000, impressions: 0, clicks: 0, conversions: 0 });
    await cut({ ...e, TIKTOK_ADS_OPEN: "1" }, 0);
    assert.ok(google.stats.includes(row.id));
    assert.equal(read().status, "stopped");
  });
});

await test("a tick that hangs on one campaign's numbers: the next one reads the others first", async () => {
  await crowd(async ({ e, clone, tiktok, cut }) => {
    clone("t", 3, `network = 'tiktok', synced_at = '2026-01-01'`);
    for (const i of [0, 1, 2]) await cut({ ...e, TIKTOK_ADS_OPEN: "1" }, i, 200);
    assert.equal(new Set(tiktok.asked).size, 3);
  });
});

await test("two ticks at once: every campaign ends off, a settled stop is closed and its money given back once", async () => {
  await crowd(async ({ d, e, row, clone, google }) => {
    clone("g", 6, `status = 'active'`);
    d.db.exec(`UPDATE ad_campaign SET status = 'stopped', pause_reason = 'founder', stopped_at = '2026-01-01T00:00:00.000Z' WHERE id = '${row.id}'`);
    NETWORKS.google.setStatus = async (_e, _a, x) => {
      google.offs.push(x.me);
      await new Promise((r) => setTimeout(r, 15));
    };
    const kill = { ...e, ADS_KILL: "1" };
    const now = Date.now();
    const before = (d.db.prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE kind = 'release'`).get() as any).n;
    await Promise.all([adsTick(kill, now), adsTick(kill, now + 1)]);
    await adsTick(kill, now + 2);
    assert.equal((d.db.prepare(`SELECT status FROM ad_campaign WHERE id = '${row.id}'`).get() as any).status, "closed");
    assert.equal((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE ref = 'release:${row.id}'`).get() as any).n, 1);
    assert.ok((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE kind = 'release'`).get() as any).n <= before + 1);
    assert.equal(balance(d.db), 500);
    assert.equal(new Set(google.offs).size, 7);
    assert.equal(emails.filter((m) => /switch off/.test(m.subject)).length, 0);
  });
});

await test("a stopped campaign whose off another tick is still asking isn't closed meanwhile", async () => {
  await crowd(async ({ d, e, row, read }) => {
    d.db.exec(`UPDATE ad_campaign SET status = 'stopped', pause_reason = 'founder', stopped_at = '2026-01-01T00:00:00.000Z' WHERE id = '${row.id}'`);
    let fail!: () => void;
    NETWORKS.google.setStatus = () => new Promise<void>((_r, j) => (fail = () => j(new Error("503"))));
    const now = Date.now();
    const one = adsTick(e, now);
    await new Promise((r) => setTimeout(r, 50));
    const own = fail;
    NETWORKS.google.setStatus = async () => {
      throw new Error("503");
    };
    // The same millisecond: the second sees the first's attempt as its own
    await adsTick(e, now);
    assert.equal(read().status, "stopped");
    own();
    await one;
    assert.equal(read().status, "stopped");
  });
});

await test("a mail provider that hangs doesn't hold the switch up", async () => {
  await crowd(async ({ e, row, clone, google, cut }) => {
    clone("t", 1, `network = 'tiktok', status = 'paused', pause_reason = 'founder', ext = json_set(ext, '$.refused', '503')`);
    const real = globalThis.fetch;
    globalThis.fetch = ((u: any, i: any) => (/resend/.test(String(u?.url || u)) ? new Promise(() => {}) : real(u, i))) as any;
    try {
      await cut({ ...e, ADS_KILL: "1" }, 0);
    } finally {
      globalThis.fetch = real;
    }
    assert.ok(google.offs.includes(row.id));
  });
});

await test("finish-ad cut off on a campaign the founder paused: it stays the founder's pause, and doesn't start by itself on its start date", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS });
  tt.linked = false;
  const startDate = new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10);
  const row = await ttApproved(e, { ...tiktokDraft, startDate, endDate: undefined });
  await launchCampaign(e, "c1", row.id);
  const read = async () => (await getCampaign(e.DB, "c1", row.id))!;
  await pauseCampaign(e, await read(), "founder");
  // The worker stops right after the claim
  const real = e.DB.prepare.bind(e.DB);
  let dead = false;
  (e.DB as any).prepare = (q: string) => {
    if (dead) throw new Error("worker stopped");
    if (/'finishing'/.test(q)) dead = true;
    return real(q);
  };
  await finishAd(e, "c1", row.id).catch(() => null);
  (e.DB as any).prepare = real;
  assert.equal((await read()).pause_reason, "finishing");
  (e.DB as any).prepare(`UPDATE ad_campaign SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).bind(row.id).runNow();
  tt.linked = true;
  assert.ok((await finishAd(e, "c1", row.id)).ok);
  assert.equal((await read()).pause_reason, "founder");
  await adsTick(e, Date.now() + 4 * DAY);
  assert.equal((await read()).status, "paused");
  assert.equal(transfers().length, 0);
});

await test("TikTok: an admin hears that a campaign waits for a linked TikTok account, and sees it; not in the founder's view", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", ...ALERTS });
  const as = { ...e, adsAdmin: true as const };
  tt.linked = false;
  emails.length = 0;
  const row = await ttApproved(as, tiktokDraft);
  assert.ok((await launchCampaign(as, "c1", row.id)).ok);
  const mails = () => emails.filter((m) => /waits for a TikTok account/.test(m.subject));
  assert.equal(mails().length, 1);
  assert.match(String(mails()[0].text), new RegExp(`${row.id}.*${TT_IDS.account}.*finish-ad`, "s"));
  const admin = ttAdmin(e);
  const view = async () => (await admin("GET")).campaigns.find((x: any) => x.id === row.id);
  assert.match((await view()).waitsFor, /linked TikTok account/);
  assert.equal("waitsFor" in campaignView((await getCampaign(e.DB, "c1", row.id))!), false);
  await admin("POST", { action: "finish-ad", id: row.id });
  assert.equal(mails().length, 1, "once a day");
  tt.linked = true;
  assert.equal((await admin("POST", { action: "finish-ad", id: row.id })).error, undefined);
  assert.equal("waitsFor" in (await view()), false);
});

await test("TikTok money: only a 4xxxx answer counts as refused; a transfer that is being made blocks its own campaign and can't be settled yet; a cut off one is told; a balance that can't be read stays ours", async () => {
  const live = { ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS };
  const { e } = await ttFresh(live);
  const row = await ttApproved(e, tiktokDraft);
  const state = async () => (await (e.DB as any).prepare(`SELECT state FROM ad_transfer WHERE campaign_id = ?`).bind(row.id).first())?.state;
  const money = () => emails.filter((m) => /TikTok's money needs a look/.test(m.subject)).map((m) => String(m.text));
  emails.length = 0;
  tt.failBalance = true;
  assert.doesNotMatch(String((await launchCampaign(e, "c1", row.id) as any).error), /Internal balance words/);
  assert.match(money()[0], /Internal balance words/);
  tt.failBalance = false;
  tt.transfer = "down";
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  assert.equal(await state(), "lost", "a 5xxxx answer may have moved it");
  tt.transfer = "";
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  assert.equal(transfers().length, 1, "never sent again by itself");
  // Being made a moment ago
  const sql = (q: string, ...v: unknown[]) => (e.DB as any).prepare(q).bind(...v, row.id).runNow();
  sql(`UPDATE ad_transfer SET state = 'asked', updated_at = ? WHERE campaign_id = ?`, new Date().toISOString());
  assert.equal((await launchCampaign(e, "c1", row.id)).ok, false);
  assert.equal(transfers().length, 1);
  const admin = ttAdmin(e);
  assert.match((await admin("POST", { action: "transfer-settle", id: row.id, moved: false })).error, /No transfer/);
  // The worker died while it was asked: the tick says so
  emails.length = 0;
  (e.DB as any).prepare(`DELETE FROM alert_log`).bind().runNow();
  await adsTick(e);
  assert.equal(money().length, 0, "not while it may still be on its way");
  sql(`UPDATE ad_transfer SET updated_at = ? WHERE campaign_id = ?`, new Date(Date.now() - 16 * 60_000).toISOString());
  await adsTick(e);
  assert.equal(money().length, 1);
  assert.match(money()[0], /transfer-settle/);
  assert.deepEqual(await admin("POST", { action: "transfer-settle", id: row.id, moved: false }), { settled: "refused" });
});

await test("TikTok: finish-ad does nothing while the kill switch is on; a campaign with a start date ahead starts on it afterwards", async () => {
  const { e } = await ttFresh({ ADS_LIVE: "1", TIKTOK_ADS_OPEN: "1", ...ALERTS });
  tt.linked = false;
  const startDate = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
  const row = await ttApproved(e, { ...tiktokDraft, startDate, endDate: undefined });
  assert.ok((await launchCampaign(e, "c1", row.id)).ok);
  tt.linked = true;
  assert.match(String((await finishAd({ ...e, ADS_KILL: "1" }, "c1", row.id) as any).error), /switched off platform-wide/);
  const out = await finishAd(e, "c1", row.id);
  assert.ok(out.ok, (out as any).error);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.pause_reason, "start");
});

// ---------- Status ----------

await test("status: networks with why not, the fee, the switches; country ids", async () => {
  reset();
  const d = fresh();
  const s = await adsStatus(env(d, { SNAP_ADS_CLIENT_ID: "" }), company);
  assert.equal(s.feePercent, 10);
  assert.equal(s.live, false);
  const by = Object.fromEntries(s.networks.map((n) => [n.network, n]));
  assert.equal(by.google.available, true);
  assert.equal(by.snapchat.available, false);
  assert.match(String(by.microsoft.why), /Microsoft keys pending/);
  assert.match(String(by.tiktok.why), /^not available yet/);
  assert.equal(googleCountryId("US"), 2840);
  assert.equal(googleCountryId("nl"), 2528);
  assert.equal(googleCountryId("XX"), null);
  assert.equal((await adsStatus(env(d, { ADS: "" }), company)).open, false);
});

// ---------- "Confirm in the chat" (confirm-in-chat.ts) ----------

await test("a campaign confirmed in the chat: with the switch on, what the page says (the amount, each declaration) and a code; the yes stores the declarations as the click does; without a known country, or in a blocked one, it stays on the page", async () => {
  reset();
  emails.length = 0;
  const d = fresh(500);
  const row = await approved(env(d), { ...googleDraft, landingUrl: "https://acme.openpolsia.app/invoices" }, { click: false });
  const card = { id: "card1", status: "pending", title: "Ad campaign: Invoices NL on Google Ads", payload: { network: "Google Ads", total_cap: "$110.00", _action: ADS_CAMPAIGN_ACTION, _campaign: row.id, _hash: row.spec_hash } };
  const decided: any[] = [];
  // The landing page is read through the worker with the request's own ctx (its exports serve the apps)
  let served = 0;
  setSelfHandler(async (_r, _e, c) => {
    assert.ok((c as any).exports);
    served++;
    return new Response("<html><body><h1>Invoices</h1><p>Send invoices in a minute and get paid by card. Free to start, no card needed. Built for freelancers in the Netherlands.</p></body></html>", { headers: { "content-type": "text/html" } });
  });
  const e = {
    ...env(d, { RESEND_API_KEY: "re_test" }),
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: () => ({ mcpAppData: async () => ({ cards: [card] }), mcpLinkCardDecision: async (...a: any[]) => (decided.push(a), { status: 200, body: { card: { ...card, status: "approved", result: "Approved." } } }) })
    }
  } as any;
  d.db.exec(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', 'x')`);
  const grant = d.db.prepare(`SELECT * FROM mcp_grant`).get() as any;
  const origin = "https://firmkit.cc";
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), exports: {} } as unknown as ExecutionContext;
  const propose = async () => {
    const l = (await makeApprovalLink(e.DB, { grantId: "g1", userId: "u1", origin, companyId: "c1", cardId: "card1" })) as any;
    const out = (await offerConfirm(e, ctx, { grant, origin, tool: "adCampaign", args: { action: "propose" }, company: "c1" }, { content: [{ type: "text", text: JSON.stringify({ approvalUrl: l.url }) }], isError: false })) as any;
    return out.content[1] ? JSON.parse(out.content[1].text).confirmInChat.actions[0] : null;
  };
  const country = (c: string | null) => d.db.prepare(`UPDATE "user" SET country = ? WHERE id = 'u1'`).run(c);
  country("NL");
  assert.equal(await propose(), null, "off");
  await setConfirmInChat(e, "u1", true);
  country(null);
  assert.equal(await propose(), null, "only the link");
  country("UA");
  assert.equal(await propose(), null);
  const confirm = async (code: string) => {
    const a = (await runConfirmTool(e, ctx, { grant, origin }, { code })) as any;
    while (waits.length) await waits.shift();
    return { isError: a.isError, v: JSON.parse(a.content[0].text) };
  };
  for (const c of ["UA", "RU"]) {
    country("NL");
    const a = (await propose())!;
    country(c);
    assert.ok((await confirm(a.code)).isError, c);
  }
  assert.equal(decided.length, 0);
  assert.equal(d.db.prepare(`SELECT COUNT(*) AS n FROM ad_approval WHERE campaign_id = ?`).get(row.id)!.n, 0);
  country("NL");
  const a = (await propose())!;
  for (const re of [/\$110\.00/, /They confirm: /, /not political advertising/, /Start now/, /paid for by Wilmake B\.V\./]) assert.match(a.what, re);
  const done = await confirm(a.code);
  assert.equal(done.isError, false, JSON.stringify(done.v));
  assert.equal(decided.length, 1);
  assert.ok(served > 0);
  const rec = d.db.prepare(`SELECT * FROM ad_approval WHERE campaign_id = ?`).get(row.id) as any;
  assert.equal(rec.consumer, 1);
  assert.match(rec.declarations, /not on a sanctions list/);
  assert.equal(rec.ip, null, "not the AI's address");
  assert.match(rec.user_agent, /^Confirmed in the chat/);

  // What the AI reads out, and the founder's email keeps: word for word as on the page, one line each, for a consumer and a business
  const says = (who: string[], after: string) => [
    "Approve this ad campaign",
    "Made by your AI for Acme. Check every line: you approve exactly this.",
    "Ad campaign: Invoices NL on Google Ads",
    "- Network: Google Ads",
    "- Total cap: $110.00",
    "Seller: Wilmake B.V. (KvK 42216559), the Netherlands. We buy the ads from Google Ads in our own name and run them on our own ad account.",
    "Price: what Google Ads charges us + 10%, at most $110.00 in total. Nothing is added for VAT: where it applies, you paid it when you bought the credit. We set $110.00 aside from your balance now. What the campaign doesn't use comes back to your balance after it ends. With auto-recharge on, your card is charged as usual when your balance gets low. You can pause or stop it at any time.",
    "Shown on each ad: for Acme B.V. · paid for by Wilmake B.V. The ad, these names and its targeting are published in the network's public ad library until at least a year after the ad last runs.",
    "They confirm: I declare that:",
    "- this ad is for my business Acme B.V., and I may act for it;",
    ...who,
    "- everything it says is true, and I can prove it;",
    "- I have the rights to its texts, images, videos (and their music), brands and any person shown;",
    "- it is not political advertising (EU Regulation 2024/900) and not a social-issue ad;",
    "- it is not for gambling, medicines or health claims, financial products or crypto, tobacco, e-cigarettes or alcohol, weapons, dating or adult content;",
    "- a job, housing or credit ad reaches all adults (18+);",
    "- I, my business and its owners are not on a sanctions list, and my business is not established in Russia or Belarus.",
    "The Ads terms (https://firmkit.cc/terms) apply.",
    after
  ];
  const consumer = says(["- I buy as a consumer, living in NL;"], "They confirm: Start now. I ask Wilmake B.V. to start this campaign now, within my 14-day withdrawal period. If I withdraw while it runs, I pay for what has run until then (the network's charge + 10%). Once the campaign has fully run, I can no longer withdraw. How to withdraw (https://firmkit.cc/terms)");
  const business = says(["- I buy for my business, registration number 12345678, established in NL;"], "Confirming says that you act for your business. Working with a third party on Google Ads: Google's guide (https://support.google.com/adspolicy/answer/9457109).");
  const check = (what: string, lines: string[]) => {
    const read = what.split("\n").slice(1, -1);
    assert.deepEqual(read, lines);
    assert.doesNotMatch(read.join("\n"), /[{}<]|Reject|Confirm and pay/);
    // (the ones not done, above, have another subject)
    const mail = emails.filter((m) => m.subject === "Confirmed in the chat: Approve this ad campaign");
    assert.equal(mail.length, 1, emails.map((m) => m.subject).join());
    const [first, record, result] = mail[0].text.split("\n\n");
    assert.match(first, /^Confirmed through Claude, with your yes in the chat, on /);
    assert.deepEqual(record.split("\n"), lines, "the record of the yes: the same words");
    assert.match(result, /^Result: Approved/);
  };
  check(a.what, consumer);
  emails.length = 0;
  d.db.exec(`INSERT INTO ad_profile (company_id, registration_number, updated_at) VALUES ('c1', '12345678', 'x') ON CONFLICT(company_id) DO UPDATE SET registration_number = '12345678'`);
  const b = (await propose())!;
  assert.equal((await confirm(b.code)).isError, false);
  check(b.what, business);
});

// ---------- The founder's balance pays for the campaigns (payCampaign, returnUnused) ----------

/** Wallet lines of u1, the first made `days` ago (each next one a minute later) */
function credit(d: ReturnType<typeof fresh>, lines: [kind: string, usd: number, days: number][]) {
  d.db.exec(`DELETE FROM wallet_ledger WHERE user_id = 'u1'`);
  lines.forEach(([kind, usd, days], i) => {
    const paid = ["topup", "recharge", "monthly"].includes(kind);
    d.db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', ?, ?, ?, ?, ?)`).run(kind, usd * 1e6, paid ? `pi:pi_w${i}` : `t:${i}`, paid ? `pi_w${i}` : null, new Date(Date.now() - days * DAY + i * 60_000).toISOString());
  });
}
const walletUsd = (d: ReturnType<typeof fresh>) => Number((d.db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM wallet_ledger WHERE user_id = 'u1'`).get() as any).n) / 1e6;
/** The BV's account: both made under it (BV_FROM long ago) */
const bvEnv = (d: ReturnType<typeof fresh>, more: Record<string, string> = {}) => env(d, { ADS_STRIPE_SECRET_KEY: "sk_test_bv", ADS_STRIPE_WEBHOOK_SECRET: "whsec_bv", BV_FROM: "2026-01-01T00:00:00Z", STRIPE_TAX: "", ...more });
const paidLeft = async (d: ReturnType<typeof fresh>) => (await walletRefundPlan(d.d1, "u1")).micros / 1e6;
let nth = 0;
/** Pays for a campaign of $usd (each call another one, or the one named) */
const pay = (e: any, usd: number, now?: number, campaignId = `adc_t${++nth}`) => payCampaign(e, { companyId: "c1", userId: "u1", campaignId, micros: usd * 1e6, note: "x" }, now);
/** What the campaigns reserved and didn't release (USD) */
const setAside = (d: ReturnType<typeof fresh>) => 0 - Number((d.db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE user_id = 'u1' AND kind IN ('reserve', 'release')`).get() as any).n) / 1e6;
/** A closed campaign's unused part, as closeCampaign books it before it goes on to the balance */
const unused = (d: ReturnType<typeof fresh>, usd: number, campaign: string, at = new Date().toISOString()) => void d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'release', ?, ?, ?)`).run(usd * 1e6, `release:${campaign}`, at);
const back = (e: any, campaignId?: string) => returnUnused(e, "c1", "u1", { reason: "not used", campaignId });

await test("one balance: the founder confirms, the total cap leaves their balance and is set aside; the campaign closes, what it didn't use is on the balance again; no payment page, no refund, no second balance", async () => {
  reset();
  stripe.calls = [];
  stripe.refunds = [];
  const d = fresh(0);
  const e = bvEnv(d, { ADS_LIVE: "1" });
  credit(d, [["topup", 200, 10]]);
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.funding, c.reserved_micros], ["active", "balance", 110e6], c.last_error || "");
  assert.deepEqual([walletUsd(d), setAside(d), balance(d.db)], [90, 110, 0]);
  const view = (await balanceView(e, "c1", "u1")) as any;
  assert.deepEqual([view.setAsideForCampaignsUsd, view.canPayForAdsUsd, view.onItsWayBackUsd], [110, 90, undefined]);
  // Launched again (a retry): paid once
  assert.deepEqual(await payCampaign(e, { companyId: "c1", userId: "u1", campaignId: row.id, micros: 110e6, note: "x" }), { ok: true, dup: true });
  assert.equal(walletUsd(d), 90);
  net.googleSpend = 10_000_000;
  await adsTick(e);
  await stopCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder");
  assert.equal(walletUsd(d), 90, "not before the network's numbers are final");
  await adsTick(e, Date.now() + 4 * DAY);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "closed");
  assert.deepEqual([walletUsd(d), balance(d.db)], [189, 0], "$10 + 10% spent");
  await adsTick(e, Date.now() + 5 * DAY);
  assert.equal(walletUsd(d), 189, "once");
  assert.equal(await paidLeft(d), 189, "paid credit again: refundable as before");
  assert.equal(stripe.refunds.length, 0);
  assert.ok(!stripe.calls.some((x) => /checkout|refunds|payment_intents/.test(x.path)), "no payment or refund at Stripe");
});

await test("one balance: a launch the network refuses gives everything back at once; a former owner's unused money goes to their own balance, never the new owner's", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  assert.ok((await pay(e, 50, undefined, "adc_f")).ok);
  d.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  unused(d, 30, "adc_f");
  await adsTick(e);
  assert.deepEqual([walletUsd(d), balance(d.db)], [80, 0]);
  assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM wallet_ledger WHERE user_id = 'u2'`).get() as any).n), 0);
  // Never launched: all of it
  const d2 = fresh(0);
  const e2 = bvEnv(d2);
  credit(d2, [["topup", 200, 10]]);
  const row = await approved(e2);
  await approveCampaign(e2, "c1", row.id, row.spec_hash);
  assert.equal(walletUsd(d2), 90);
  await stopCampaign(e2, (await getCampaign(e2.DB, "c1", row.id))!, "founder");
  await adsTick(e2, Date.now() + 4 * DAY);
  assert.deepEqual([walletUsd(d2), balance(d2.db)], [200, 0]);
});

await test("one balance: a return that was cut off reaches the balance with the cron; an admin's correction stays for the next campaign", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  assert.ok((await pay(e, 60, undefined, "adc_v")).ok);
  d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'release', 7000000, 'release:adc_old', 'x'), ('c1', 'u1', 'adjustment', 20000000, 'adj:1', 'x')`);
  assert.equal(await sweepUnused(e), 1);
  assert.deepEqual([walletUsd(d), balance(d.db)], [47, 20]);
  assert.equal(await sweepUnused(e, Date.now() + DAY), 0);
  // The next campaign uses the $20 first, then the balance
  assert.ok((await pay(e, 50)).ok);
  assert.deepEqual([walletUsd(d), balance(d.db)], [17, 0]);
});

await test("a launch the network keeps refusing: the founder hears that the money stays set aside, and a day after the approval it comes back by itself", async () => {
  reset();
  emails.length = 0;
  const d = fresh(0);
  const e = bvEnv(d, { RESEND_API_KEY: "re_test" });
  credit(d, [["topup", 200, 10]]);
  const row = await approved(e);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => (new Request(i, init).url.includes("googleads.googleapis.com") ? Response.json({ error: { message: "backend error" } }, { status: 500 }) : realFetch(i, init))) as typeof fetch;
  try {
    const out = (await approveCampaign(e, "c1", row.id, row.spec_hash)) as any;
    assert.match(out.result, /didn't launch yet: .*Its \$110\.00 stays set aside for another try; not launched within 24 hours of the approval, it comes back to the balance by itself/);
    assert.equal(walletUsd(d), 90);
    await adsTick(e, Date.now() + 3600_000);
    assert.deepEqual([(await getCampaign(e.DB, "c1", row.id))!.status, walletUsd(d)], ["approved", 90], "the day isn't over");
    await adsTick(e, Date.now() + 25 * 3600_000);
  } finally {
    globalThis.fetch = realFetch;
  }
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason, walletUsd(d), balance(d.db)], ["closed", "launch", 200, 0]);
  assert.ok(emails.some((m) => m.subject.includes("didn't start") && /goes back to your balance/.test(m.text)));
});

await test("a launch cut off right after the money left: the next tick records it; shown as set aside", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 200, 10]]);
  const row = await approved(e);
  // The worker stops when the launch records the reservation
  const dies = { ...e, DB: { ...e.DB, batch: (l: any[]) => e.DB.batch(l), prepare: (s: string) => { if (/^UPDATE ad_campaign SET reserved_micros/.test(s)) throw new Error("gone"); return e.DB.prepare(s); } } };
  await approveCampaign(dies, "c1", row.id, row.spec_hash).catch(() => null);
  assert.equal(walletUsd(d), 90);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.reserved_micros, 0);
  d.db.exec(`UPDATE ad_campaign SET status = 'launching', updated_at = '2026-01-01' WHERE id = '${row.id}'`);
  await adsTick(e);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.reserved_micros, c.user_id, c.funding], ["approved", 110e6, "u1", "balance"]);
  assert.equal(((await balanceView(e, "c1", "u1")) as any).setAsideForCampaignsUsd, 110);
  await stopCampaign(e, c, "founder");
  assert.deepEqual([walletUsd(d), balance(d.db)], [200, 0]);
});

await test("a correction we gave: spent first, and once a campaign used it, it holds back nothing of the founder's own money", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 300, 10]]);
  d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'adjustment', 50000000, 'adj:g', 'x')`);
  assert.ok((await pay(e, 100, undefined, "adc_ga")).ok);
  assert.equal(walletUsd(d), 250, "$50 of it is the gift");
  // It didn't run: the founder's $50 back, the gift stays for the next one
  unused(d, 100, "adc_ga");
  await back(e, "adc_ga");
  assert.deepEqual([walletUsd(d), balance(d.db)], [300, 50]);
  // The next one spends it all; one more that never runs gives everything back
  assert.ok((await pay(e, 100, undefined, "adc_gb")).ok);
  assert.ok((await pay(e, 100, undefined, "adc_gc")).ok);
  assert.equal(walletUsd(d), 150);
  unused(d, 100, "adc_gc");
  await back(e, "adc_gc");
  assert.deepEqual([walletUsd(d), balance(d.db)], [250, 0]);
  // One taken back again holds nothing
  d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'adjustment', -5000000, 'adj:a', 'x'), ('c1', 'u1', 'adjustment', 5000000, 'adj:b', 'x')`);
  assert.ok((await pay(e, 50, undefined, "adc_gd")).ok);
  unused(d, 50, "adc_gd");
  await back(e, "adc_gd");
  assert.deepEqual([walletUsd(d), balance(d.db)], [250, 0]);
  // A correction the other way: the real reason, before the founder is asked
  d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'adjustment', -5000000, 'adj:n', 'x')`);
  assert.match(((await campaignMoney(e, { companyId: "c1", userId: "u1", micros: 50e6 })) as any).error, /below zero: write to support/);
});

await test("a launch cut off while it was switched on at the network: off there before anything else, its spend read, its money back only when the numbers are final; when the network won't take it off, it counts as running", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d, { ADS_LIVE: "1" });
  credit(d, [["topup", 200, 10]]);
  const real = NETWORKS.google.setStatus;
  const asked: boolean[] = [];
  let offFails = false;
  // On, but its answer is lost
  NETWORKS.google.setStatus = (async (_e: any, _a: any, _x: any, on: boolean) => {
    asked.push(on);
    if (on || offFails) throw new Error("timeout");
  }) as any;
  try {
    const row = await approved(e);
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    let c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, c.live, asked], ["approved", 1, [true, false]], "switched off at once");
    // A day later: stopped, its numbers read (it ran for a moment), the rest back after the settle days
    net.googleSpend = 2_000_000;
    const t1 = Date.now() + 25 * 3600_000;
    await adsTick(e, t1);
    c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, c.charged_micros, walletUsd(d)], ["stopped", 2_200_000, 90]);
    await adsTick(e, t1 + 4 * DAY);
    assert.deepEqual([(await getCampaign(e.DB, "c1", row.id))!.status, walletUsd(d)], ["closed", 197.8]);
    // The worker stopped right there, and the network refuses to switch it off: running for us, so every stop works
    net.googleSpend = 0;
    const two = await approved(e);
    await approveCampaign(e, "c1", two.id, two.spec_hash);
    offFails = true;
    d.db.exec(`UPDATE ad_campaign SET status = 'launching', live = 1, updated_at = '2026-01-01' WHERE id = '${two.id}'`);
    await adsTick(e);
    c = (await getCampaign(e.DB, "c1", two.id))!;
    assert.deepEqual([c.status, c.live], ["active", 1]);
    assert.ok(c.launched_at);
  } finally {
    NETWORKS.google.setStatus = real;
  }
});

await test("a launch set back while it was still busy doesn't switch on; a resume whose answer is lost is switched off again, and paused with its off still to do when even that fails", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d, { ADS_LIVE: "1" });
  credit(d, [["topup", 400, 10]]);
  const real = { create: NETWORKS.google.create, status: NETWORKS.google.setStatus };
  const asked: boolean[] = [];
  let fails: boolean[] = [];
  NETWORKS.google.setStatus = (async (_e: any, _a: any, _x: any, on: boolean) => {
    asked.push(on);
    if (fails.shift()) throw new Error("timeout");
  }) as any;
  try {
    // It took over 15 minutes: the tick set it back to approved meanwhile
    NETWORKS.google.create = (async (...a: any[]) => {
      const made = await (real.create as any)(...a);
      d.db.exec(`UPDATE ad_campaign SET status = 'approved' WHERE status = 'launching'`);
      return made;
    }) as any;
    const row = await approved(e);
    await approveCampaign(e, "c1", row.id, row.spec_hash);
    let c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, c.live, asked], ["approved", 0, []], "never switched on");
    // Launched again: it runs; paused, and resumed with the answer lost
    NETWORKS.google.create = real.create;
    assert.ok((await launchCampaign(e, "c1", row.id)).ok);
    const pausedRow = async () => (await pauseCampaign(e, (await getCampaign(e.DB, "c1", row.id))!, "founder"), (await getCampaign(e.DB, "c1", row.id))!);
    let p = await pausedRow();
    assert.equal(p.status, "paused");
    asked.length = 0;
    fails = [true, false];
    await assert.rejects(resumeCampaign(e, p));
    c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, asked], ["paused", [true, false]]);
    // Not even off: paused is what must be true; it may run, so its spend is read and the tick switches it off
    asked.length = 0;
    fails = [true, true];
    await assert.rejects(resumeCampaign(e, c));
    c = (await getCampaign(e.DB, "c1", row.id))!;
    assert.deepEqual([c.status, c.live, asked], ["paused", 1, [true, false]]);
    asked.length = 0;
    await adsTick(e);
    assert.deepEqual(asked, [false]);
  } finally {
    NETWORKS.google.create = real.create;
    NETWORKS.google.setStatus = real.status;
  }
});

await test("a stop cut off before the money went back, nothing made at the network: the next tick gives it back", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 200, 10]]);
  const row = await approved(e);
  assert.ok((await pay(e, 110, undefined, row.id)).ok);
  d.db.exec(`UPDATE ad_campaign SET status = 'stopped', stopped_at = 'x', live = 0, ext = '{}', reserved_micros = 110000000, user_id = 'u1', funding = 'balance' WHERE id = '${row.id}'; DELETE FROM ad_account`);
  await adsTick(e);
  assert.deepEqual([(await getCampaign(e.DB, "c1", row.id))!.status, walletUsd(d)], ["closed", 200]);
});

await test("a dispute booked while a campaign was being paid: the next tick stops the ads, once (not again after a person cleared it)", async () => {
  reset();
  const d = fresh(0);
  const e = bvEnv(d, { ADS_LIVE: "1" });
  credit(d, [["topup", 100, 10], ["topup", 200, 9]]);
  // Stripe's message looked before the campaign was paid, and is booked after
  await walletDispute(e, { id: "dp_r", payment: "pi_w0", lost: false });
  const row = await approved(e);
  await approveCampaign(e, "c1", row.id, row.spec_hash);
  await debitDispute(d.d1, { paymentIntent: "pi_w0", dispute: "dp_r", cents: 10000 });
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
  await adsTick(e);
  const c = (await getCampaign(e.DB, "c1", row.id))!;
  assert.deepEqual([c.status, c.pause_reason], ["paused", "dispute"]);
  assert.match((d.db.prepare(`SELECT reason FROM ad_hold WHERE user_id = 'u1'`).get() as any).reason, /\(dp_r\)/);
  d.db.exec(`UPDATE ad_hold SET cleared_at = '${new Date(Date.now() + 1000).toISOString()}'; UPDATE ad_campaign SET status = 'active', pause_reason = NULL WHERE id = '${row.id}'`);
  await adsTick(e);
  assert.equal((await getCampaign(e.DB, "c1", row.id))!.status, "active");
});

await test("what may pay for ads: only an account with the BV, also with VAT on the credit, and only the owner's balance", async () => {
  const d = fresh(0);
  // Made before the BV took accounts, and before every older one moves
  d.db.exec(`UPDATE "user" SET createdAt = '2026-03-01T00:00:00Z' WHERE id = 'u1'`);
  const older = bvEnv(d, { BV_FROM: "2026-12-16T00:00:00Z" });
  credit(d, [["topup", 100, 400]]);
  assert.match(((await pay(older, 50, Date.parse("2026-12-20T23:59:00Z"))) as any).error, /with Wilmake B\.V\., from 21 December 2026/);
  assert.match(((await pay(bvEnv(d, { BV_FROM: "" }), 50)) as any).error, /with Wilmake B\.V\./, "nothing was sold yet: W's");
  assert.ok((await campaignMoney(bvEnv(d, { STRIPE_TAX: "1" }), { companyId: "c1", userId: "u1", micros: 50e6 })).ok, "VAT was paid with the credit: ads add none");
  assert.match(((await pay(bvEnv(d, { ADS_STRIPE_SECRET_KEY: "" }), 50)) as any).error, /isn't set up yet/);
  assert.match(((await payCampaign(bvEnv(d), { companyId: "c1", userId: "u2", campaignId: "adc_o", micros: 50e6, note: "x" })) as any).error, /balance of the company's owner/);
  assert.deepEqual([walletUsd(d), setAside(d)], [100, 0]);
  const r = await pay(older, 50, Date.parse("2026-12-21T00:00:00Z"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([walletUsd(d), setAside(d)], [50, 50]);
});

await test("what may pay for ads: never a bonus, nor credit paid in the last days; the bonus stays and isn't refundable", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["card_bonus", 30, 20], ["topup", 50, 10], ["topup", 40, 1]]);
  assert.equal(await paidLeft(d), 90);
  assert.match(((await pay(e, 51)) as any).error, /has \$50\.00 that can pay for ads, and this campaign needs \$51\.00.*3 days after the payment.*wallet topup/);
  assert.ok((await pay(e, 50, undefined, "adc_b")).ok);
  assert.equal(await paidLeft(d), 40, "the paid credit went, not the bonus: what can be refunded to a card fell by all of it");
  // Spent since (the bonus first), then back: to the paid credit it came from
  d.db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'phone', -20000000, 'phone:x', ?)`).run(new Date().toISOString());
  assert.equal(await paidLeft(d), 40);
  unused(d, 50, "adc_b");
  assert.equal((await back(e, "adc_b")).returnedUsd, 50);
  assert.equal(await paidLeft(d), 90);
  assert.deepEqual([walletUsd(d), balance(d.db)], [100, 0]);
});

await test("the limit: a new founder's ads use €50 of the balance per 120 days; the answer says how far the total cap must come down; what came back counts no more; two at once can't pass it", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  d.db.exec(`UPDATE ad_kyc SET verified_at = '${new Date().toISOString()}'; DELETE FROM ad_campaign WHERE id = 'adc_history'`);
  assert.match(((await pay(e, 60)) as any).error, /limit for ads: €50 \(about \$55\.00\) per 120 days, \$0\.00 of it used\. The limit rises with history\. Lower the total cap to at most \$55\.00\./);
  const two = await Promise.all([pay(e, 30, undefined, "adc_1"), pay(e, 30, undefined, "adc_2")]);
  assert.equal(two.filter((r) => r.ok).length, 1, JSON.stringify(two));
  assert.deepEqual([walletUsd(d), setAside(d)], [70, 30]);
  assert.ok(await balanceCleared(d.d1, "c1", "u1", ADS.holdDays), "no second wait for credit that waited on the balance");
  assert.match(((await pay(e, 30)) as any).error, /\$30\.00 of it used/);
  const first = two[0].ok ? "adc_1" : "adc_2";
  unused(d, 20, first);
  assert.equal((await back(e, first)).returnedUsd, 20);
  assert.ok((await pay(e, 30)).ok, "$10 used, $30 more");
  // Not what the apps hold
  const d2 = fresh(0);
  credit(d2, [["topup", 70, 10]]);
  d2.db.exec(`INSERT INTO wallet_month (company_id, month, user_id, held_micros, booked_micros, closed, updated_at) VALUES ('c1', '2026-12', 'u1', 60000000, 0, 0, '2026-12-01T00:00:00Z')`);
  assert.ok(!(await pay(bvEnv(d2), 20)).ok);
  assert.equal(walletUsd(d2), 70);
});

await test("the same campaign asked twice at the same moment is paid once", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  const two = await Promise.all([pay(e, 30, undefined, "adc_s"), pay(e, 30, undefined, "adc_s")]);
  assert.ok(two.some((r) => r.ok), JSON.stringify(two));
  assert.deepEqual([walletUsd(d), setAside(d), balance(d.db)], [70, 30, 0]);
});

await test("frozen or ended pays for nothing; what isn't used goes back once, also after the end, and not while frozen", async () => {
  reset();
  stripe.refunds = [];
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  d.db.exec(`INSERT INTO ad_profile (company_id, frozen_at, updated_at) VALUES ('c1', 'x', 'x')`);
  assert.match(((await pay(e, 50)) as any).error, /frozen/);
  d.db.exec(`UPDATE ad_profile SET frozen_at = NULL`);
  assert.ok((await pay(e, 50, undefined, "adc_e")).ok);
  assert.equal((await back(e)).returnedUsd, 0, "reserved: nothing to give back");
  unused(d, 30, "adc_e");
  d.db.exec(`UPDATE ad_profile SET frozen_at = 'x'`);
  await assert.rejects(back(e), /frozen/);
  assert.equal(await sweepUnused(e), 0);
  d.db.exec(`UPDATE ad_profile SET frozen_at = NULL`);
  const both = await Promise.all([back(e), back(e)]);
  assert.equal(both[0].returnedUsd + both[1].returnedUsd, 30, "once");
  assert.deepEqual([walletUsd(d), balance(d.db)], [80, 0]);
  assert.equal((d.db.prepare(`SELECT refunded_cents AS n FROM ad_topup`).get() as any).n, 3000);
  // Ended later, with $5 still to come: the cron brings it back as well
  unused(d, 5, "adc_e2");
  await markEnded(d.d1, "c1", "ended by the founder");
  assert.match(((await pay(e, 20)) as any).error, /ended/);
  await sweepUnused(e);
  assert.deepEqual([walletUsd(d), balance(d.db)], [85, 0]);
  assert.equal(stripe.refunds.length, 0);
});

await test("a disputed payment for the balance stops the founder's ads; lost, they are banned; without ads nothing happens; a past dispute lowers their tier", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10]]);
  const held = () => Number((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_hold WHERE user_id = 'u1' AND cleared_at IS NULL`).get() as any).n);
  await walletDispute(e, { id: "dp_0", payment: "pi_w0", lost: false });
  assert.equal(held(), 0);
  assert.equal((await founderStanding(e, "u1")).tier, 3);
  assert.ok((await pay(e, 50)).ok);
  await walletDispute(e, { id: "dp_1", payment: "pi_other", lost: false });
  assert.equal(held(), 0, "another payment");
  await walletDispute(e, { id: "dp_1", payment: "pi_w0", lost: false });
  assert.equal(held(), 1);
  assert.equal((await founderStanding(e, "u1")).tier, 0);
  // Cleared by a person, then Stripe sends it again (booked by the wallet meanwhile)
  d.db.exec(`UPDATE ad_hold SET cleared_at = 'x'`);
  await debitDispute(d.d1, { paymentIntent: "pi_w0", dispute: "dp_1", cents: 10000 });
  assert.equal((await founderStanding(e, "u1")).tier, 1, "a dispute ever: Tier 1");
  await walletDispute(e, { id: "dp_1", payment: "pi_w0", lost: false });
  assert.equal(held(), 0);
  await walletDispute(e, { id: "dp_1", payment: "pi_w0", lost: true });
  assert.equal(held(), 1);
  assert.match(((await pay(e, 10)) as any).error, /aren't possible for this account/);
  // A person lifts the ban, and Stripe sends the lost dispute again: not banned again; another lost one: yes
  d.db.exec(`UPDATE ad_ban SET lifted_at = 'x', lifted_by = 'jan'; UPDATE ad_hold SET cleared_at = 'x'`);
  await walletDispute(e, { id: "dp_1", payment: "pi_w0", lost: true });
  assert.equal(held(), 0);
  assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_ban WHERE lifted_at IS NULL`).get() as any).n), 0);
  await walletDispute(e, { id: "dp_2", payment: "pi_w0", lost: true });
  assert.equal(held(), 1);
});

/** The env whose database something happens to just before the next batch (the payment's or the return's own transaction) */
const before = (e: any, what: () => void) => {
  let todo: (() => void) | null = what;
  return { ...e, DB: { prepare: (s: string) => e.DB.prepare(s), batch: async (l: any[]) => (todo?.(), (todo = null), e.DB.batch(l)) } };
};

await test("no ads while a payment for the balance is disputed or the dispute was lost; won, they can again", async () => {
  const d = fresh(0);
  const e = bvEnv(d);
  credit(d, [["topup", 100, 10], ["topup", 100, 9]]);
  await debitDispute(d.d1, { paymentIntent: "pi_w0", dispute: "dp_9", cents: 10000 });
  assert.match(((await pay(e, 50)) as any).error, /disputed at the bank/);
  assert.deepEqual([walletUsd(d), setAside(d)], [100, 0]);
  await creditDisputeWon(d.d1, { dispute: "dp_9" });
  assert.ok((await pay(e, 50)).ok);
  // Booked between the check and the payment's reading of the ledger: the statement itself refuses it
  const two = fresh(0);
  const e2 = bvEnv(two);
  credit(two, [["topup", 100, 10], ["topup", 100, 9]]);
  const racing = {
    ...e2,
    DB: {
      batch: (l: any[]) => two.d1.batch(l),
      prepare: (s: string) => {
        if (/^SELECT COALESCE\(MAX\(id\), 0\) AS n FROM wallet_ledger/.test(s)) two.db.exec(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'dispute', -100000000, 'dispute:dp_r', 'pi_w0', 'x')`);
        return two.d1.prepare(s);
      }
    }
  };
  assert.ok(!(await pay(racing, 50)).ok);
  assert.deepEqual([walletUsd(two), setAside(two)], [100, 0]);
});

await test("paying for a campaign: each check holds in the transaction itself (something changes after it was checked), and nothing is left half-done", async () => {
  const now = new Date().toISOString();
  const cases: [string, string][] = [
    ["the ledger changed", `INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'card_bonus', 1000000, 'b:1', '${now}')`],
    ["the apps drew it", `INSERT INTO wallet_month (company_id, month, user_id, held_micros, booked_micros, closed, updated_at) VALUES ('c1', '2026-12', 'u1', 60000000, 0, 0, '${now}')`],
    ["the cap per founder", `INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c9', 'u1', 'adjustment', 4960000000, 'adj:x', '${now}')`],
    ["the limit", `INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, paid_at, method) VALUES ('wallet:x', 'c9', 'u1', 108000, 'usd', 'paid', '${now}', '${now}', 'wallet')`],
    ["frozen", `INSERT INTO ad_profile (company_id, frozen_at, updated_at) VALUES ('c1', 'x', 'x') ON CONFLICT(company_id) DO UPDATE SET frozen_at = 'x'`],
    ["ended", `INSERT INTO ad_profile (company_id, ended_at, updated_at) VALUES ('c1', 'x', 'x') ON CONFLICT(company_id) DO UPDATE SET ended_at = 'x'`],
    ["what was held already went", `INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'reserve', -10000000, 'reserve:other', '${now}')`]
  ];
  for (const [what, sql] of cases) {
    const d = fresh(0);
    credit(d, [["topup", 100, 10]]);
    if (what.startsWith("what was held")) d.db.exec(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'adjustment', 10000000, 'adj:h', '2026-01-01')`);
    const r = await pay(before(bvEnv(d), () => d.db.exec(sql)), 50, undefined, "adc_r");
    assert.match((r as any).error || "paid", /Nothing was paid/, what);
    assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'ads_balance'`).get() as any).n), 0, what);
    assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE ref IN ('reserve:adc_r', 'topup:wallet:adc_r')`).get() as any).n), 0, what);
    assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_topup WHERE id = 'wallet:adc_r'`).get() as any).n), 0, what);
  }
});

await test("what may pay for ads: not credit that expired and isn't booked yet", async () => {
  const d = fresh(0);
  credit(d, [["topup", 100, 10]]);
  const late = Date.now() + 400 * DAY;
  assert.match(((await pay(bvEnv(d), 50, late)) as any).error, /has \$0\.00 that can pay for ads/);
});

await test("what wasn't used, back to the balance: each check holds in the transaction itself", async () => {
  for (const [what, sql] of [
    ["a campaign reserved it", `INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'reserve', -50000000, 'reserve:r', 'x')`],
    ["it went back already", `UPDATE ad_topup SET refunded_cents = 5000`]
  ] as const) {
    const d = fresh(0);
    const e = bvEnv(d);
    credit(d, [["topup", 100, 10]]);
    assert.ok((await pay(e, 50, undefined, "adc_c")).ok);
    unused(d, 50, "adc_c");
    const r = await back(before(e, () => d.db.exec(sql)), "adc_c");
    assert.equal(r.returnedUsd, 0, what);
    assert.equal(walletUsd(d), 50, what);
    assert.equal(Number((d.db.prepare(`SELECT COUNT(*) AS n FROM ad_balance_ledger WHERE kind = 'credit_back'`).get() as any).n), 0, what);
  }
});

await test("usage credit back from ads after the account was deleted and its wallet refunded: refunded too, its usual delay later, with another key", async () => {
  const d = fresh(0);
  const e = { ...bvEnv(d), STRIPE_SECRET_KEY: "sk_test_w" } as any;
  credit(d, [["topup", 100, 10]]);
  assert.ok((await pay(e, 50, undefined, "h")).ok);
  // Handed over, then the account deleted
  const t0 = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  d.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  d.db.prepare(`INSERT INTO account_deletion (user_id, brand, started_at, done_at, wallet_refund_after) VALUES ('u1', 'openpolsia', ?, ?, ?)`).run(iso(t0), iso(t0), iso(t0 + WALLET_REFUND_DELAY_MS));
  const had = { pay: accountStripe.walletPayment, refund: accountStripe.refund };
  const out: { cents: number; key: string }[] = [];
  accountStripe.walletPayment = async () => ({ received: 10000, refunded: out.reduce((n, r) => n + r.cents, 0) });
  accountStripe.refund = async (_env: any, _pi: string, cents: number, key: string) => void out.push({ cents, key });
  try {
    assert.equal(await refundClosedWallets(e, t0 + WALLET_REFUND_DELAY_MS + 1), 1);
    assert.deepEqual(out.map((r) => r.cents), [5000]);
    await debitRefund(d.d1, { paymentIntent: "pi_w0", charge: "ch_w0", refundedCents: 5000 } as any);
    assert.equal(walletUsd(d), 0);
    // A day later the campaign settles: $40 unused
    const t1 = t0 + WALLET_REFUND_DELAY_MS + DAY;
    d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'release', 40000000, 'release:h', ?)`).run(iso(t1));
    await sweepUnused(e, t1);
    assert.equal(walletUsd(d), 40);
    assert.equal(await refundClosedWallets(e, t1 + 3600_000), 0, "not at once: the first refund may not be booked yet");
    assert.equal(await refundClosedWallets(e, t1 + WALLET_REFUND_DELAY_MS + 1), 1);
    assert.deepEqual(out.map((r) => r.cents), [5000, 4000]);
    assert.notEqual(out[0].key, out[1].key, "Stripe refuses another amount under the same key");
    assert.equal((d.db.prepare(`SELECT wallet_refund_cents AS n FROM account_deletion`).get() as any).n, 9000);
    assert.equal(await refundClosedWallets(e, t1 + 2 * WALLET_REFUND_DELAY_MS + 1), 0, "once");
  } finally {
    accountStripe.walletPayment = had.pay;
    accountStripe.refund = had.refund;
  }
});

await test("the same, while Stripe's webhook for the first refund never came: what was refunded isn't refunded again", async () => {
  // (and the webhook landing while the second run reads Stripe)
  for (const [cents, midway] of [[10000, false], [12100, false], [10000, true]] as const) {
    const d = fresh(0);
    const e = { ...bvEnv(d), STRIPE_SECRET_KEY: "sk_test_w" } as any;
    credit(d, [["topup", 100, 10]]);
    assert.ok((await pay(e, 50, undefined, "h")).ok);
    // $10 of the $50 was spent on ads
      const t0 = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    d.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
    d.db.prepare(`INSERT INTO account_deletion (user_id, brand, started_at, done_at, wallet_refund_after) VALUES ('u1', 'openpolsia', ?, ?, ?)`).run(iso(t0), iso(t0), iso(t0 + WALLET_REFUND_DELAY_MS));
    const had = { pay: accountStripe.walletPayment, refund: accountStripe.refund };
    const out: number[] = [];
    const sum = () => out.reduce((n, c) => n + c, 0);
    accountStripe.walletPayment = async () => {
      if (midway && out.length) await debitRefund(d.d1, { paymentIntent: "pi_w0", charge: "ch_w0", refundedCents: sum(), paidCents: cents });
      return { received: cents, refunded: sum(), charge: "ch_w0" };
    };
    accountStripe.refund = async (_env: any, _pi: string, c: number) => void out.push(c) as any;
    try {
      await refundClosedWallets(e, t0 + WALLET_REFUND_DELAY_MS + 1);
      const t1 = t0 + WALLET_REFUND_DELAY_MS + DAY;
      d.db.prepare(`INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, created_at) VALUES ('c1', 'u1', 'release', 40000000, 'release:h', ?)`).run(iso(t1));
      await sweepUnused(e, t1);
      await refundClosedWallets(e, t1 + WALLET_REFUND_DELAY_MS + 1);
      assert.deepEqual(out, [(5000 * cents) / 10000, (4000 * cents) / 10000], "$90 of the $100, with its VAT");
      // The webhook after all: the first refund is booked already, only the second is new
      for (const c of [out[0], sum()]) await debitRefund(d.d1, { paymentIntent: "pi_w0", charge: "ch_w0", refundedCents: c, paidCents: cents });
      assert.equal(walletUsd(d), 0);
    } finally {
      accountStripe.walletPayment = had.pay;
      accountStripe.refund = had.refund;
    }
  }
});

await test("the admin's money by week: credit moved to ads and back is neither paid in nor used", async () => {
  const d = fresh(0);
  credit(d, [["topup", 100, 0]]);
  d.db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'ads_balance', -50000000, 'ads:m', ?)`).run(new Date().toISOString());
  const w = (await moneyByWeek(d.d1)) as any[];
  assert.deepEqual([w.reduce((n, x) => n + x.walletIn, 0), w.reduce((n, x) => n + x.walletUsed, 0)], [100, 0]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
