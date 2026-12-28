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
// campaign. What a campaign didn't spend stays in the company's ad account
// at TikTok (ours): moved back by hand in the Business Center.
import type { AdAccountRow, AdExt, AdNetwork, AdsEnv, VideoRules } from "./ad-network";
import { AdNetworkError, adFetch, adsKilled, adsLive, microsOfAmount, waitProcessed } from "./ad-network";
import { usdPerUnit } from "./ads-fx";
import { SITES_DOMAINS } from "../../platform/hosts";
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
export const TIKTOK_MAX_AGE_MIN = 55;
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

/** The TikTok account linked to this ad account through our Business Center, or null */
async function linkedAccount(env: AdsEnv, acct: string): Promise<string | null> {
  const d = await get(env, "identity/get", { advertiser_id: acct, identity_type: "BC_AUTH_TT", identity_authorized_bc_id: bc(env) });
  const x = (Array.isArray(d.identity_list) ? d.identity_list : []).find((i: any) => i?.identity_id && i.can_push_video !== false && (!i.available_status || i.available_status === "AVAILABLE"));
  return x ? String(x.identity_id) : null;
}

/**
 * The campaign's money, from our Business Center's prepaid balance to the
 * company's ad account: once per campaign, what its reservation pays for
 * less our fee. Real money, so everything is asked again here, in one
 * claim on its row: switched on by the core (live, launching or active,
 * which it sets only after the approval, identity, sanctions, tier and
 * cleared-funds checks), approved as it is, and reserved from the founder's
 * balance. "asked" is written before the call: when TikTok's answer gets
 * lost, it is never sent a second time.
 */
async function fund(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<void> {
  if (!adsLive(env) || adsKilled(env) || !isOpen(env)) throw new Error("TikTok: ads aren't live, so no money moves");
  const campaign = idOf(ext.campaign, "campaign");
  const mine = `company_id = ?1 AND network = 'tiktok' AND json_extract(ext, '$.campaign') = ?2`;
  const row = await env.DB.prepare(`SELECT id, reserved_micros, fee_bps, json_extract(ext, '$.funded') AS funded FROM ad_campaign WHERE ${mine}`)
    .bind(account.company_id, campaign)
    .first<{ id: string; reserved_micros: number; fee_bps: number; funded: string | null }>();
  if (row?.funded === "yes") return;
  if (row?.funded) throw new Error("TikTok: the answer to this campaign's transfer got lost, so it isn't sent again. Look in the Business Center (Finance, transactions), then stop the campaign and propose a new one.");
  const amount = row ? amountOf(row.reserved_micros / (1 + row.fee_bps / 10_000) / (await usdPerUnit(account.currency))) : 0;
  if (!row || !(amount > 0)) throw new Error("TikTok: nothing is reserved for this campaign, so no money moves");
  const b = await get(env, "bc/balance/get", { bc_id: bc(env) });
  if (b.currency && b.currency !== account.currency) throw new Error("TikTok: the ad account has another currency than our Business Center");
  if (!(Number(b.valid_cash_balance ?? b.cash_balance) >= amount)) throw new Error("TikTok: our Business Center's balance doesn't cover this campaign yet");
  const claim = await env.DB.prepare(
    `UPDATE ad_campaign SET ext = json_set(ext, '$.funded', 'asked') WHERE id = ?3 AND ${mine} AND json_extract(ext, '$.funded') IS NULL
       AND live = 1 AND status IN ('launching', 'active') AND funding = 'balance' AND reserved_micros = ?4
       AND EXISTS (SELECT 1 FROM ad_balance_ledger l WHERE l.ref = 'reserve:' || ad_campaign.id AND l.amount_micros = -?4)
       AND EXISTS (SELECT 1 FROM ad_approval p WHERE p.campaign_id = ad_campaign.id AND p.spec_hash = ad_campaign.spec_hash)`
  )
    .bind(account.company_id, campaign, row.id, row.reserved_micros)
    .run();
  if (!claim.meta?.changes) throw new Error("TikTok: the campaign isn't approved, paid and switched on, so no money moves");
  const mark = (v: "yes" | null) => env.DB.prepare(v ? `UPDATE ad_campaign SET ext = json_set(ext, '$.funded', 'yes') WHERE id = ?` : `UPDATE ad_campaign SET ext = json_remove(ext, '$.funded') WHERE id = ?`).bind(row.id).run();
  try {
    await post(env, "bc/transfer", { bc_id: bc(env), advertiser_id: idOf(account.external_id, "ad account"), transfer_type: "RECHARGE", cash_amount: amount, request_id: row.id });
  } catch (e) {
    // Refused by TikTok (its 4xxxx codes): nothing moved, a new try may ask again. Anything else may have moved it
    if (e instanceof AdNetworkError && /^4\d{4}$/.test(e.codes[0] || "")) await mark(null);
    throw e;
  }
  await mark("yes");
}

export const tiktokAds: AdNetwork = {
  id: "tiktok",
  label: "TikTok",
  video: TIKTOK_VIDEO,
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
    const currency = String((await get(env, "bc/balance/get", { bc_id: bc(env) })).currency || "");
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error("TikTok: our Business Center's currency couldn't be read");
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
    if (daily < TIKTOK_MIN.daily || total < TIKTOK_MIN.total) throw new Error(`TikTok takes at least ${TIKTOK_MIN.daily} ${account.currency} a day and ${TIKTOK_MIN.total} ${account.currency} in total for a campaign: raise its budgets.`);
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
        operation_status: "DISABLE"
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
        // Only groups wholly at or above the youngest age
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
        operation_status: "DISABLE"
      });
      ext = { ...ext, adgroup: idOf(d.adgroup_id, "ad group") };
      await save(ext);
    }
    if (ext.ad) return { ext, notes: [] };
    const identity = await linkedAccount(env, acct);
    if (!identity) return { ext, notes: ["The ad itself waits for a TikTok account linked to this ad account in our Business Center; the campaign and ad group are made."] };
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
          identity_id: identity,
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
