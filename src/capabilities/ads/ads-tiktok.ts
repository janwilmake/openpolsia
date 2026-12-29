// TikTok through the API for Business (v1.3), as our Business Center
// (TIKTOK_ADS_BC_ID) with our developer app (TIKTOK_ADS_APP_ID and _SECRET).
// The access token comes once from an admin's sign-in at TikTok
// (/admin/api/ads/tiktok/connect, back at firmkit.ai's
// /api/ads/tiktok/callback: ads-admin.ts), kept sealed in D1
// (ad_network_token). It has no end date; TikTok revokes it.
//
// NOT OPEN YET: until TIKTOK_ADS_OPEN is "1", founders see TikTok as not
// available, as before; only the admin API (env.adsAdmin) makes campaigns,
// and they stay paused, also with ADS_LIVE on (pausedOnly).
//
// Accounts: one ad account per company, made in our Business Center.
//
// A campaign: campaign (Traffic, its total budget) > ad group (daily
// budget, countries, ages, the TikTok placement) > one video ad, all made
// with operation_status DISABLE (TikTok's default is ENABLE). Traffic keeps
// the plain endpoints: from 1 January 2027 they refuse only Sales, App
// Promotion and Lead Generation, and Upgraded Smart+ doesn't take Traffic.
// An ad shows a TikTok account's name (its identity). Accounts made since
// 15 January 2026 can't use an invented one (CUSTOMIZED_USER) on TikTok, so
// a TikTok account is linked to the ad account by hand in the Business
// Center (its API needs a scope we don't have). Without one, the campaign
// and ad group are made, and it can't go live.
//
// MONEY: the Business Center is prepaid, and an ad account spends only what
// is transferred to it. fund() is the one place that transfers: only from
// setStatus(on), which the core calls after every approval and hold, and it
// checks the switches and the paid, approved row again itself. Once per
// campaign: its row in ad_transfer (migration 0221), written before the
// call and kept after a purge. What a campaign didn't spend stays in the
// company's ad account at TikTok (ours): moved back by hand in the Business
// Center; GET /admin/api/ads shows how much (transfersView).
//
// LOST ANSWERS: campaign/create and adgroup/create get a request_id of ours,
// the same on a retry (TikTok's SDK has the field; that a repeat makes
// nothing new is for the live test). bc/advertiser/create and ad/create have
// none: a lost answer there can leave an unused ad account, or a second
// disabled ad, at TikTok. Neither spends (an account has only what is
// transferred to it).
import type { AdAccountRow, AdExt, AdNetwork, AdsEnv, VideoRules } from "./ad-network";
import { AdNetworkError, adFetch, adsKilled, adsLive, microsOfAmount, waitProcessed } from "./ad-network";
import { usdPerUnit } from "./ads-fx";
import { SITES_DOMAINS } from "../../platform/hosts";
import { sha256Hex } from "../../platform/encode";
import { alertOwner } from "../../platform/owner-alert";
import { open, seal } from "../../platform/secrets";

const API = "https://business-api.tiktok.com/open_api/v1.3";
export const TIKTOK_AUTH_URL = "https://business-api.tiktok.com/portal/auth";
const SEAL_SCOPE = "platform";
const SEAL_NAME = "ads:tiktok";
/** What founders are told until TIKTOK_ADS_OPEN (their view stays as it was) */
const PENDING = "not available yet: TikTok's review of our developer access is pending.";
const PLACEMENTS = ["PLACEMENT_TIKTOK"];
const OBJECTIVE = "TRAFFIC";
/** TikTok's least budgets, in the ad account's currency (the same number for USD and EUR): an ad group a day, a campaign */
export const TIKTOK_MIN = { daily: 20, total: 50 };
/** Businesses registered here need their papers uploaded for an ad account */
const NEEDS_PAPERS = ["FR", "BR", "MX", "CN", "HK"];
/** TikTok targets ages only by these groups */
const AGES: [number, string][] = [
  [18, "AGE_18_24"],
  [25, "AGE_25_34"],
  [35, "AGE_35_44"],
  [45, "AGE_45_54"],
  [55, "AGE_55_100"]
];
/** The youngest ages an ad can start at: any other would run older than approved */
export const TIKTOK_AGE_MINS = AGES.map(([min]) => min);
const SPECIAL = { job: "EMPLOYMENT", housing: "HOUSING", credit: "CREDIT" } as const;

/** Is TikTok open to founders (and may its campaigns run)? */
const isOpen = (env: AdsEnv) => env.TIKTOK_ADS_OPEN === "1";
const bc = (env: AdsEnv) => String(env.TIKTOK_ADS_BC_ID || "").trim();
/** TikTok's ids: digits, always as text (past what a number holds) */
const idOf = (v: unknown, what: string) => {
  const s = String(v ?? "");
  if (!/^\d{5,25}$/.test(s)) throw new Error(`TikTok: no ${what} id`);
  return s;
};
/** Micros as an amount with cents, rounded down (a millionth lost to the fee's division doesn't cost a cent: $55 pays for 50, TikTok's least) */
const amountOf = (micros: number) => Math.floor((micros + 2) / 10_000) / 100;

/** Our id of one create call, the same on every try: a 64-bit whole number as text (the SDK's type) */
const requestId = async (what: string, id: string) => String(BigInt(`0x${(await sha256Hex(`${what}:${id}`)).slice(0, 15)}`));

/** TikTok's sign-in page for the admin (state: one use, ads-admin.ts). */
export function tiktokAuthorizeUrl(env: AdsEnv, redirectUri: string, state: string): string {
  return `${TIKTOK_AUTH_URL}?${new URLSearchParams({ app_id: String(env.TIKTOK_ADS_APP_ID || ""), state, redirect_uri: redirectUri }).toString()}`;
}

/** TikTok answers 200 with its own code: anything but 0 is a refusal. */
async function call(url: string, init: RequestInit): Promise<any> {
  const j = await adFetch("TikTok", url, { ...init, timeoutMs: 120_000 });
  if (j?.code !== 0) throw new AdNetworkError("TikTok", 200, String(j?.message || "no answer"), [String(j?.code ?? "")]);
  return j.data ?? {};
}

/** The admin's code for the access token: stored sealed, never shown. */
export async function tiktokExchangeCode(env: AdsEnv, code: string): Promise<void> {
  const d = await call(`${API}/oauth2/access_token/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: String(env.TIKTOK_ADS_APP_ID || ""), secret: String(env.TIKTOK_ADS_APP_SECRET || ""), auth_code: code })
  });
  if (!d.access_token) throw new Error("TikTok: no access token came back");
  const sealed = await seal(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, String(d.access_token));
  await env.DB.prepare(`INSERT INTO ad_network_token (network, sealed, updated_at) VALUES ('tiktok', ?1, ?2) ON CONFLICT(network) DO UPDATE SET sealed = ?1, updated_at = ?2`)
    .bind(sealed, new Date().toISOString())
    .run();
}

async function token(env: AdsEnv): Promise<string> {
  const row = await env.DB.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'tiktok'`).first<{ sealed: string }>();
  const value = row ? await open(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, row.sealed) : null;
  if (!value) throw new Error("TikTok: not signed in yet (an admin connects it once)");
  return value;
}
/** Lists and objects in a GET's query are JSON */
async function get(env: AdsEnv, path: string, params: Record<string, unknown>): Promise<any> {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  return call(`${API}/${path}/?${q.toString()}`, { headers: { "access-token": await token(env) } });
}
async function post(env: AdsEnv, path: string, body: Record<string, unknown>): Promise<any> {
  return call(`${API}/${path}/`, { method: "POST", headers: { "access-token": await token(env), "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function upload(env: AdsEnv, path: string, fields: Record<string, string>): Promise<any> {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  const d = await call(`${API}/${path}/`, { method: "POST", headers: { "access-token": await token(env) }, body: f });
  return Array.isArray(d) ? d[0] : d;
}

/** TikTok's in-feed video specs (ads.tiktok.com "TikTok Auction In-Feed
 *  Ads", Dec 2026; it names no codec: H.264, which it surely takes). */
export const TIKTOK_VIDEO: VideoRules = {
  codecs: ["avc1", "avc3"],
  maxBytes: 500 * 1024 * 1024,
  minSeconds: 5,
  maxSeconds: 600,
  shapes: [
    { name: "9:16", min: 9 / 16, max: 9 / 16 },
    { name: "1:1", min: 1, max: 1 },
    { name: "16:9", min: 16 / 9, max: 16 / 9 }
  ],
  minWidth: 540,
  minHeight: 540
};

/** The countries' ids at TikTok, for this ad account */
async function locations(env: AdsEnv, acct: string, countries: string[]): Promise<string[]> {
  const d = await get(env, "tool/region", { advertiser_id: acct, placements: PLACEMENTS, objective_type: OBJECTIVE, level_range: "TO_COUNTRY" });
  const list: any[] = Array.isArray(d.region_info) ? d.region_info : [];
  const ids = countries.map((c) => list.find((r) => r?.region_code === c && (!r.level || r.level === "COUNTRY"))?.location_id);
  const missing = countries.filter((_, i) => !ids[i]);
  if (missing.length) throw new Error(`TikTok can't show ads in ${missing.join(", ")} from this account: leave ${missing.length > 1 ? "them" : "it"} out.`);
  return ids.map((i) => idOf(i, "location"));
}

/** The TikTok account linked to this ad account through our Business Center: whose name the ad shows. None yet, or
 *  more than one (we can't tell which is the company's, so none is chosen): why the ad waits.
 *  For the live test: that this list holds only what is linked to this ad account, not every account of our Business Center. */
async function linkedAccount(env: AdsEnv, acct: string): Promise<{ id: string; name: string } | { why: string }> {
  const d = await get(env, "identity/get", { advertiser_id: acct, identity_type: "BC_AUTH_TT", identity_authorized_bc_id: bc(env), page_size: 100 });
  const all: any[] = Array.isArray(d.identity_list) ? d.identity_list : [];
  const usable = all.filter((i) => i?.identity_id && i.can_push_video !== false && (!i.available_status || i.available_status === "AVAILABLE"));
  if (usable.length > 1 || Number(d.page_info?.total_number) > all.length) return { why: "The ad itself waits: more than one TikTok account is linked to this ad account, so none is chosen; the campaign and ad group are made." };
  if (!usable.length) return { why: "The ad itself waits for a TikTok account linked to this ad account in our Business Center; the campaign and ad group are made." };
  return { id: String(usable[0].identity_id), name: String(usable[0].display_name || usable[0].user_name || "").slice(0, 100) || "(no name)" };
}

/** What founders read when the money on our side is the problem (their campaign's last_error, their AI) */
const OURS = "TikTok can't start this campaign yet: something on our side has to be settled first. We look at it; nothing is needed from you.";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** A money problem of ours: an admin gets the detail (each at most every 6 hours), the founder the neutral text. */
async function ours(env: AdsEnv, about: string, what: string, detail: string): Promise<Error> {
  console.error("ads: TikTok money", about, detail.slice(0, 200));
  await alertOwner(env, `ads_tiktok:${what}:${about}`, "Ads: TikTok's money needs a look", `<p>${esc(about)}: ${esc(detail)}</p>`);
  return new Error(OURS);
}
/** An "asked" row this old is a call that was cut off: its answer is lost too */
const ASKED_MS = 15 * 60_000;
const AGAIN = "Once that is settled, launch it again within 24 hours of the founder's approval (a running one: resume it); after that it is stopped and its money goes back to the founder.";
const LOST_NEXT =
  "Look in the Business Center (Finance, transactions) whether it arrived, then settle it: admin transfer-settle {id, moved: true or false}. Until then nothing more is sent to this ad account. Don't just stop the campaign and propose a new one: a new campaign gets its own full transfer, a second one if this one did arrive.";

/**
 * The campaign's money, from our Business Center's prepaid balance to the
 * company's ad account: once per campaign, what its reservation pays for
 * less our fee. Real money, so everything is asked again here, in the one
 * statement that writes its ad_transfer row: switched on by the core (live,
 * launching or active, which it sets only after the approval, identity,
 * sanctions, tier and cleared-funds checks), approved as it is, and reserved
 * from the founder's balance. The row (its primary key is the campaign) is
 * there before the call: two launches at once, or a lost answer, never send
 * it a second time.
 */
async function fund(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<void> {
  if (!adsLive(env) || adsKilled(env) || !isOpen(env)) throw new Error("TikTok: ads aren't live, so no money moves");
  const campaign = idOf(ext.campaign, "campaign");
  const acct = idOf(account.external_id, "ad account");
  const row = await env.DB.prepare(`SELECT id, reserved_micros, fee_bps FROM ad_campaign WHERE company_id = ?1 AND network = 'tiktok' AND json_extract(ext, '$.campaign') = ?2`)
    .bind(account.company_id, campaign)
    .first<{ id: string; reserved_micros: number; fee_bps: number }>();
  const amount = row ? amountOf(row.reserved_micros / (1 + row.fee_bps / 10_000) / (await usdPerUnit(account.currency))) : 0;
  if (!row || !(amount > 0)) throw new Error("TikTok: nothing is reserved for this campaign, so no money moves");
  const about = `campaign ${row.id}, company ${account.company_id}, ad account ${acct}`;
  const before = await env.DB.prepare(`SELECT state FROM ad_transfer WHERE campaign_id = ?`).bind(row.id).first<{ state: string }>();
  if (before?.state === "sent") return;
  // This campaign's, or another one's on the same ad account, with an answer that got lost
  const unsettled = await env.DB.prepare(
    `SELECT campaign_id FROM ad_transfer WHERE network = 'tiktok' AND account_id = ?1 AND (state = 'lost' OR (state = 'asked' AND (campaign_id = ?2 OR updated_at < ?3))) ORDER BY campaign_id = ?2 DESC LIMIT 1`
  )
    .bind(acct, row.id, new Date(Date.now() - ASKED_MS).toISOString())
    .first<{ campaign_id: string }>();
  if (unsettled) throw await ours(env, about, "lost", `the answer to the transfer for campaign ${unsettled.campaign_id} got lost, so nothing is sent again. ${LOST_NEXT}`);
  const b = await get(env, "bc/balance/get", { bc_id: bc(env) }).catch(async (e) => {
    throw await ours(env, about, "read", `our Business Center's balance couldn't be read (${String((e as Error)?.message || e).slice(0, 300)}). Nothing was sent. ${AGAIN}`);
  });
  if (b.currency !== account.currency) throw await ours(env, about, "currency", `the ad account is in ${account.currency}, our Business Center in ${b.currency || "an unknown currency"}: nothing was sent.`);
  if (!(Number(b.valid_cash_balance ?? b.cash_balance) >= amount)) throw await ours(env, about, "balance", `our Business Center's balance doesn't cover this campaign's ${amount} ${account.currency}: add money there. Nothing was sent. ${AGAIN}`);
  const now = new Date().toISOString();
  const claim = await env.DB.prepare(
    `INSERT INTO ad_transfer (campaign_id, company_id, network, account_id, currency, amount_micros, state, created_at, updated_at)
     SELECT a.id, a.company_id, 'tiktok', ?3, ?4, ?5, 'asked', ?6, ?6 FROM ad_campaign a
      WHERE a.id = ?1 AND a.live = 1 AND a.status IN ('launching', 'active') AND a.funding = 'balance' AND a.reserved_micros = ?2
        AND EXISTS (SELECT 1 FROM ad_balance_ledger l WHERE l.ref = 'reserve:' || a.id AND l.amount_micros = -?2)
        AND EXISTS (SELECT 1 FROM ad_approval p WHERE p.campaign_id = a.id AND p.spec_hash = a.spec_hash)
     ON CONFLICT(campaign_id) DO UPDATE SET account_id = ?3, currency = ?4, amount_micros = ?5, state = 'asked', detail = NULL, updated_at = ?6 WHERE ad_transfer.state = 'refused'`
  )
    .bind(row.id, row.reserved_micros, acct, account.currency, Math.round(amount * 1_000_000), now)
    .run();
  if (!claim.meta?.changes) throw new Error("TikTok: the campaign isn't approved, paid and switched on (or its transfer is being made), so no money moves");
  const mark = (state: "sent" | "refused" | "lost", detail: string | null) =>
    env.DB.prepare(`UPDATE ad_transfer SET state = ?2, detail = ?3, updated_at = ?4 WHERE campaign_id = ?1 AND state = 'asked'`).bind(row.id, state, detail, new Date().toISOString()).run();
  try {
    await post(env, "bc/transfer", { bc_id: bc(env), advertiser_id: acct, transfer_type: "RECHARGE", cash_amount: amount, request_id: row.id });
  } catch (e) {
    const words = String((e as Error)?.message || e).slice(0, 300);
    // Refused by TikTok (its 4xxxx codes): nothing moved, a new try may ask again. Anything else may have moved it
    const refused = e instanceof AdNetworkError && /^4\d{4}$/.test(e.codes[0] || "");
    await mark(refused ? "refused" : "lost", words);
    throw refused
      ? await ours(env, about, "refused", `TikTok refused the transfer of ${amount} ${account.currency} (${words}). Nothing moved. ${AGAIN}`)
      : await ours(env, about, "lost", `the answer to the transfer of ${amount} ${account.currency} got lost (${words}): it may have arrived. ${LOST_NEXT}`);
  }
  await mark("sent", null);
}

/** A stop or a pause while the money was on its way: nothing is switched on after it. */
async function stillOn(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<void> {
  const row = await env.DB.prepare(`SELECT 1 AS x FROM ad_campaign WHERE company_id = ?1 AND network = 'tiktok' AND json_extract(ext, '$.campaign') = ?2 AND live = 1 AND (status = 'launching' OR (status = 'active' AND pause_reason IS NULL))`)
    .bind(account.company_id, String(ext.campaign))
    .first();
  if (!row) throw new Error("It was stopped or paused meanwhile, so it stays off.");
}

/** Transfers still "asked" after 15 minutes (the worker stopped while it asked): their answer is lost, an admin settles them (the tick). */
export async function cutOffTransfers(env: AdsEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT campaign_id, company_id, account_id FROM ad_transfer WHERE network = 'tiktok' AND state = 'asked' AND updated_at < ? LIMIT 20`)
    .bind(new Date(now - ASKED_MS).toISOString())
    .all<{ campaign_id: string; company_id: string; account_id: string }>();
  for (const t of results ?? []) await ours(env, `campaign ${t.campaign_id}, company ${t.company_id}, ad account ${t.account_id}`, "lost", `the transfer for this campaign was cut off while it was asked: it may have arrived. ${LOST_NEXT}`);
}

/** An admin looked in the Business Center: a transfer whose answer got lost did arrive (sent: never again) or didn't (refused: the campaign's next launch asks once more). */
export async function settleTransfer(db: D1Database, campaignId: string, moved: boolean, actor: string): Promise<boolean> {
  const now = Date.now();
  const r = await db
    .prepare(`UPDATE ad_transfer SET state = ?2, detail = ?3, updated_at = ?4 WHERE campaign_id = ?1 AND (state = 'lost' OR (state = 'asked' AND updated_at < ?5))`)
    .bind(campaignId, moved ? "sent" : "refused", `${moved ? "arrived" : "didn't arrive"}, says ${actor}`.slice(0, 300), new Date(now).toISOString(), new Date(now - ASKED_MS).toISOString())
    .run();
  return !!r.meta?.changes;
}

/** For the admin: per ad account what was transferred, what its campaigns spent and what is left there (in its currency), and the transfers to settle. */
export async function transfersView(db: D1Database) {
  const usd = (n: unknown) => Math.round((Number(n) || 0) / 10_000) / 100;
  const { results: sums } = await db
    .prepare(
      `SELECT company_id, network, account_id, currency, SUM(CASE WHEN state = 'sent' THEN amount_micros ELSE 0 END) AS sent, SUM(CASE WHEN state IN ('asked', 'lost') THEN amount_micros ELSE 0 END) AS unsure, SUM(spent_micros) AS spent
         FROM ad_transfer GROUP BY company_id, network, account_id, currency ORDER BY MAX(updated_at) DESC LIMIT 200`
    )
    .all<Record<string, any>>();
  const { results: open } = await db.prepare(`SELECT campaign_id, company_id, state, amount_micros, currency, detail, updated_at FROM ad_transfer WHERE state != 'sent' ORDER BY updated_at DESC LIMIT 100`).all<Record<string, any>>();
  return {
    // left: what our records say. Money moved back by hand in the Business Center isn't in it
    perCompany: (sums ?? []).map((r) => ({ company: r.company_id, network: r.network, account: r.account_id, currency: r.currency, transferred: usd(r.sent), spent: usd(r.spent), left: usd(r.sent - r.spent), maybeTransferred: usd(r.unsure) })),
    notSent: (open ?? []).map((r) => ({ campaign: r.campaign_id, company: r.company_id, state: r.state === "lost" ? "answer lost" : r.state, amount: usd(r.amount_micros), currency: r.currency, detail: r.detail, at: r.updated_at }))
  };
}

export const tiktokAds: AdNetwork = {
  id: "tiktok",
  label: "TikTok",
  video: TIKTOK_VIDEO,
  prepaid: true,
  unavailable(env) {
    if (!isOpen(env) && !env.adsAdmin) return PENDING;
    if (!env.TIKTOK_ADS_APP_ID || !env.TIKTOK_ADS_APP_SECRET || !bc(env) || !(Number(env.TIKTOK_ADS_INDUSTRY_ID) > 0)) return "not set up yet (TikTok keys pending).";
    return null;
  },
  pausedOnly: (env) => (isOpen(env) ? null : "TikTok isn't open yet: its campaigns are made paused and stay paused."),
  notes(env) {
    if (tiktokAds.unavailable(env)) return [];
    return [
      "One video ad (MP4 or MOV, H.264; 9:16 is best, 5 to 600 seconds) from the company's files, with one line of text (100 characters).",
      "A TikTok account has to be linked to the company's ad account: until then campaigns are made without their ad, and can't go live."
    ];
  },
  async account(env, company) {
    if (NEEDS_PAPERS.includes(company.country)) throw new Error(`TikTok wants the business's registration papers for an ad account from ${company.country}: not possible from here yet.`);
    // The account's currency has to be our Business Center's
    const balance = await get(env, "bc/balance/get", { bc_id: bc(env) }).catch(async (e) => {
      throw await ours(env, `company ${company.id}`, "read", `our Business Center couldn't be read (${String((e as Error)?.message || e).slice(0, 300)}), so no ad account was made. ${AGAIN}`);
    });
    const currency = String(balance.currency || "");
    if (!/^[A-Z]{3}$/.test(currency)) throw await ours(env, `company ${company.id}`, "currency", "our Business Center's currency couldn't be read, so no ad account was made.");
    const d = await post(env, "bc/advertiser/create", {
      bc_id: bc(env),
      advertiser_info: { name: `${company.advertiser.slice(0, 60)} (fk:${company.slug})`.slice(0, 100), currency, timezone: "Europe/Amsterdam", type: "AUCTION" },
      // On whose behalf (EU): the founder's business
      customer_info: { company: company.advertiser.slice(0, 255), industry: Number(env.TIKTOK_ADS_INDUSTRY_ID), registered_area: company.country },
      qualification_info: { promotion_link: `https://${company.slug}.${SITES_DOMAINS[0]}` }
    });
    return { externalId: idOf(d.advertiser_id, "ad account"), shared: false, currency };
  },
  async create(env, account, c, ext0, save, _image, video) {
    let ext: AdExt = { ...ext0 };
    const acct = idOf(account.external_id, "ad account");
    const name = `${c.name} ${c.id}`;
    const total = amountOf(c.totalBudgetMicros);
    const daily = amountOf(c.dailyBudgetMicros);
    if (!ext.adgroup && (daily < TIKTOK_MIN.daily || total < TIKTOK_MIN.total)) throw new Error(`TikTok takes at least ${TIKTOK_MIN.daily} ${account.currency} a day and ${TIKTOK_MIN.total} ${account.currency} in total for a campaign: raise its budgets.`);
    const vid = c.spec.videos?.[0];
    if (!vid) throw new Error("TikTok: the campaign has no video");
    if (!ext.campaign) {
      const d = await post(env, "campaign/create", {
        advertiser_id: acct,
        campaign_name: name,
        objective_type: OBJECTIVE,
        budget_mode: "BUDGET_MODE_TOTAL",
        budget: total,
        ...(c.spec.category ? { special_industries: [SPECIAL[c.spec.category]] } : {}),
        operation_status: "DISABLE",
        request_id: await requestId("campaign", c.id)
      });
      ext = { ...ext, campaign: idOf(d.campaign_id, "campaign") };
      await save(ext);
    }
    if (!ext.adgroup) {
      // UTC, not in the past
      const now = new Date().toISOString().slice(0, 19);
      const from = c.startDate && `${c.startDate}T00:00:00` > now ? `${c.startDate}T00:00:00` : now;
      const d = await post(env, "adgroup/create", {
        advertiser_id: acct,
        campaign_id: ext.campaign,
        adgroup_name: name,
        promotion_type: "WEBSITE",
        placement_type: "PLACEMENT_TYPE_NORMAL",
        placements: PLACEMENTS,
        location_ids: await locations(env, acct, c.spec.countries),
        // The groups from the youngest age (one of TIKTOK_AGE_MINS, checked at the draft)
        age_groups: AGES.filter(([min]) => min >= c.spec.ageMin).map(([, g]) => g),
        budget_mode: "BUDGET_MODE_DAY",
        budget: daily,
        schedule_type: c.endDate ? "SCHEDULE_START_END" : "SCHEDULE_FROM_NOW",
        schedule_start_time: from.replace("T", " "),
        ...(c.endDate ? { schedule_end_time: `${c.endDate} 23:59:59` } : {}),
        optimization_goal: "CLICK",
        billing_event: "CPC",
        bid_type: "BID_TYPE_NO_BID",
        pacing: "PACING_MODE_SMOOTH",
        operation_status: "DISABLE",
        request_id: await requestId("adgroup", c.id)
      });
      ext = { ...ext, adgroup: idOf(d.adgroup_id, "ad group") };
      await save(ext);
    }
    if (ext.ad) return { ext, notes: [] };
    const identity = await linkedAccount(env, acct);
    if ("why" in identity) {
      // Only we can link one: an admin hears of it (once a day per campaign), and sees it (GET /admin/api/ads: waitsFor)
      await alertOwner(
        env,
        `ads_tiktok:link:${c.id}`,
        "Ads: a TikTok campaign waits for a TikTok account",
        `<p>Campaign ${esc(c.id)} (${esc(c.name)}, company ${esc(c.companySlug)}): ${esc(identity.why)} Link the company's TikTok account, and only that one, to ad account ${esc(acct)} in our Business Center, then run admin finish-ad {id}. The founder's money stays set aside meanwhile.</p>`,
        86_400_000
      );
      return { ext, notes: [identity.why] };
    }
    // Shown to the admin (GET /admin/api/ads: showsAs)
    ext = { ...ext, identity: identity.id, identityName: identity.name };
    await save(ext);
    if (!ext.video) {
      // TikTok fetches the approved file by our signed link
      const v = await video(vid);
      const d = await upload(env, "file/video/ad/upload", { advertiser_id: acct, upload_type: "UPLOAD_BY_URL", video_url: await v.link(), file_name: `${c.id} ${v.name}`.slice(0, 100) });
      if (!d?.video_id) throw new Error("TikTok: no video id came back");
      ext = { ...ext, video: String(d.video_id) };
      await save(ext);
    }
    if (!ext.cover) {
      // Processed once TikTok has a cover for it, which the ad needs as an image
      const d = await waitProcessed(
        () => get(env, "file/video/ad/info", { advertiser_id: acct, video_ids: [ext.video] }),
        (r) => /^https?:\/\//.test(String(r.list?.[0]?.video_cover_url || "")),
        `TikTok is still processing the video ${vid.path}.`,
        env.adsPollMs
      );
      const img = await upload(env, "file/image/ad/upload", { advertiser_id: acct, upload_type: "UPLOAD_BY_URL", image_url: String(d.list[0].video_cover_url), file_name: `${c.id} cover` });
      if (!img?.image_id) throw new Error("TikTok: no image id came back for the video's cover");
      ext = { ...ext, cover: String(img.image_id) };
      await save(ext);
    }
    const d = await post(env, "ad/create", {
      advertiser_id: acct,
      adgroup_id: ext.adgroup,
      creatives: [
        {
          ad_name: name,
          ad_format: "SINGLE_VIDEO",
          ad_text: c.spec.headlines[0].slice(0, 100),
          video_id: ext.video,
          image_ids: [ext.cover],
          identity_type: "BC_AUTH_TT",
          identity_id: identity.id,
          identity_authorized_bc_id: bc(env),
          // Only as an ad, never a post on the TikTok account's profile
          dark_post_status: "ON",
          call_to_action: "LEARN_MORE",
          landing_page_url: c.spec.landingUrl,
          operation_status: "DISABLE"
        }
      ]
    });
    ext = { ...ext, ad: idOf(d.ad_ids?.[0], "ad") };
    await save(ext);
    return { ext, notes: [] };
  },
  async setStatus(env, account, ext, on) {
    const advertiser_id = idOf(account.external_id, "ad account");
    const operation_status = on ? "ENABLE" : "DISABLE";
    if (on) {
      const ad_ids = [idOf(ext.ad, "ad")];
      const adgroup_ids = [idOf(ext.adgroup, "ad group")];
      await fund(env, account, ext);
      await stillOn(env, account, ext);
      await post(env, "ad/status/update", { advertiser_id, ad_ids, operation_status });
      await post(env, "adgroup/status/update", { advertiser_id, adgroup_ids, operation_status });
    }
    await post(env, "campaign/status/update", { advertiser_id, campaign_ids: [idOf(ext.campaign, "campaign")], operation_status });
  },
  async remove(env, account, ext) {
    await post(env, "campaign/status/update", { advertiser_id: idOf(account.external_id, "ad account"), campaign_ids: [idOf(ext.campaign, "campaign")], operation_status: "DELETE" });
  },
  async stats(env, account, ext) {
    const id = idOf(ext.campaign, "campaign");
    const d = await get(env, "report/integrated/get", {
      advertiser_id: idOf(account.external_id, "ad account"),
      report_type: "BASIC",
      data_level: "AUCTION_CAMPAIGN",
      dimensions: ["campaign_id"],
      metrics: ["spend", "impressions", "clicks", "conversion"],
      query_lifetime: true,
      filtering: [{ field_name: "campaign_ids", filter_type: "IN", filter_value: JSON.stringify([id]) }]
    });
    // An answer without a list isn't "no spend": the core pauses what it can't read
    if (!Array.isArray(d.list)) throw new Error("TikTok: the report has no rows field");
    const m = d.list.find((x: any) => String(x?.dimensions?.campaign_id) === id)?.metrics || {};
    // spend is an amount in the account's currency
    return { spendMicros: microsOfAmount(m.spend), impressions: Number(m.impressions) || 0, clicks: Number(m.clicks) || 0, conversions: Number(m.conversion) || 0 };
  },
  async state(env, account, ext) {
    const id = idOf(ext.campaign, "campaign");
    const c = (await get(env, "campaign/get", { advertiser_id: idOf(account.external_id, "ad account"), filtering: { campaign_ids: [id] } })).list?.[0];
    return c ? { campaign: id, status: c.operation_status, secondary: c.secondary_status } : { campaign: id, found: false };
  },
  async review(env, account, ext) {
    const ad = (await get(env, "ad/get", { advertiser_id: idOf(account.external_id, "ad account"), filtering: { ad_ids: [idOf(ext.ad, "ad")] } })).list?.[0];
    return { rejected: ad?.secondary_status === "AD_STATUS_AUDIT_DENY" };
  }
};
