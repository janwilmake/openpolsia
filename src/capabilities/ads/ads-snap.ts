// Snapchat through the Snap Marketing API, as our organization
// (SNAP_ADS_ORG_ID) with our OAuth app (SNAP_ADS_CLIENT_ID and _SECRET).
// The refresh token comes once from an admin's sign-in at Snap
// (/admin/api/ads/snapchat/connect, back at /api/ads/snapchat/callback:
// ads-admin.ts), kept sealed in D1 (ad_network_token); the secret
// SNAP_ADS_REFRESH_TOKEN, when set, wins.
//
// Accounts: one ad account per company in our organization, as an agency
// for its client (agency_representing_client), in USD, on our funding
// source and billing center.
//
// A campaign: campaign (traffic, its lifetime cap) and ad squad (daily
// budget, countries, ages), PAUSED. Every ad creative needs a Public
// Profile (since Feb 2024), and Snap's Public Profile API is allowlist-only:
// with SNAP_ADS_PROFILE_ID set (our profile, once allowlisted or made by
// hand) the image or video, creative (brand_name: the founder's business)
// and ad are made too; without it the campaign waits for its ad (a note),
// and ads on Snapchat can't go live yet. A video is sent in one upload up
// to 32 MB, else in 32 MB parts (multipart-upload-v2), its last part only
// if the bytes are the approved ones; the creative waits until its media
// is READY (past the launch's wait the tick goes on, ads.ts).
import type { AdNetwork, AdsEnv, AdExt, AdVideo, VideoRules } from "./ad-network";
import { AdRefused, adFetch, waitProcessed } from "./ad-network";
import { open, seal } from "../../platform/secrets";

const HOST = "https://adsapi.snapchat.com";
const API = `${HOST}/v1`;
export const SNAP_AUTH_URL = "https://accounts.snapchat.com/login/oauth2/authorize";
export const SNAP_TOKEN_URL = "https://accounts.snapchat.com/login/oauth2/access_token";
export const SNAP_DEFAULT_ORG = "810cbe8c-6bab-449e-8d40-9d060cda6782";
const SEAL_SCOPE = "platform";
const SEAL_NAME = "ads:snapchat";
const org = (env: AdsEnv) => String(env.SNAP_ADS_ORG_ID || SNAP_DEFAULT_ORG).trim();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let access: { refresh: string; value: string; exp: number } | null = null;

/** The refresh token: the secret, else the one an admin's sign-in stored. */
async function refreshToken(env: AdsEnv): Promise<string | null> {
  if (env.SNAP_ADS_REFRESH_TOKEN) return env.SNAP_ADS_REFRESH_TOKEN;
  const row = await env.DB.prepare(`SELECT sealed FROM ad_network_token WHERE network = 'snapchat'`).first<{ sealed: string }>();
  return row ? open(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, row.sealed) : null;
}

/** Store a refresh token from the admin's sign-in (sealed). */
export async function storeSnapRefreshToken(env: AdsEnv, token: string, now = Date.now()): Promise<void> {
  const sealed = await seal(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, token);
  await env.DB.prepare(`INSERT INTO ad_network_token (network, sealed, updated_at) VALUES ('snapchat', ?1, ?2) ON CONFLICT(network) DO UPDATE SET sealed = ?1, updated_at = ?2`)
    .bind(sealed, new Date(now).toISOString())
    .run();
  access = null;
}

/** Snap's sign-in page for the admin (state: one use, ads-admin.ts). */
export function snapAuthorizeUrl(env: AdsEnv, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: String(env.SNAP_ADS_CLIENT_ID || ""), redirect_uri: redirectUri, response_type: "code", scope: "snapchat-marketing-api", state });
  return `${SNAP_AUTH_URL}?${q.toString()}`;
}

/** The admin's code for tokens: the refresh token is stored, never shown. */
export async function snapExchangeCode(env: AdsEnv, code: string, redirectUri: string): Promise<void> {
  const j = await adFetch("Snapchat auth", SNAP_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: String(env.SNAP_ADS_CLIENT_ID || ""), client_secret: String(env.SNAP_ADS_CLIENT_SECRET || "") }).toString()
  });
  if (!j?.refresh_token) throw new Error("Snapchat auth: no refresh token came back");
  await storeSnapRefreshToken(env, String(j.refresh_token));
}

async function token(env: AdsEnv, now = Date.now()): Promise<string> {
  const refresh = await refreshToken(env);
  if (!refresh) throw new Error("Snapchat: not signed in yet (an admin connects it once)");
  if (access && access.refresh === refresh && access.exp > now + 60_000) return access.value;
  const j = await adFetch("Snapchat auth", SNAP_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: String(env.SNAP_ADS_CLIENT_ID || ""), client_secret: String(env.SNAP_ADS_CLIENT_SECRET || "") }).toString()
  });
  if (!j?.access_token) throw new Error("Snapchat auth: no access token");
  // A new refresh token, when Snap rotates it (the secret, when set, stays as it is)
  if (j.refresh_token && j.refresh_token !== refresh && !env.SNAP_ADS_REFRESH_TOKEN) await storeSnapRefreshToken(env, String(j.refresh_token), now);
  access = { refresh: j.refresh_token && !env.SNAP_ADS_REFRESH_TOKEN ? String(j.refresh_token) : refresh, value: String(j.access_token), exp: now + (Number(j.expires_in) || 1800) * 1000 };
  return access.value;
}

/** One call: path under /v1, or a path Snap gave from its host on ("/us/v1/..."). */
async function snap(env: AdsEnv, method: string, path: string, body?: unknown, raw?: BodyInit): Promise<any> {
  const headers: Record<string, string> = { authorization: `Bearer ${await token(env)}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const url = path.startsWith("/") ? `${HOST}${path}` : `${API}/${path}`;
  return adFetch("Snapchat", url, { method, headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined), timeoutMs: 120_000 });
}
const form = (fields: Record<string, string | Blob>, fileName?: string) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) typeof v === "string" ? f.append(k, v) : f.append(k, v, fileName);
  return f;
};

const MB = 1024 * 1024;
/** Snap's Top Snap video specs (businesshelp.snapchat.com top-snap-specs,
 *  developers.snap.com Ads-API media, Dec 2026): MP4 or MOV, H.264, 9:16
 *  full screen at 1080x1920, 3 to 180 seconds, up to 1 GB. */
export const SNAP_VIDEO: VideoRules = { codecs: ["avc1", "avc3"], maxBytes: 1024 * MB, minSeconds: 3, maxSeconds: 180, shapes: [{ name: "9:16 (1080x1920)", min: 9 / 16, max: 9 / 16 }], minWidth: 1080, minHeight: 1920 };
/** One upload call takes up to 32 MB; a bigger video goes in parts of
 *  that size (multipart-upload-v2, at most 32 parts). Tests make it small. */
export const snapUpload = { partBytes: 32_000_000 };

/** A video sent as Snap media: one upload, or in parts (INIT, ADD each, FINALIZE). Its last part goes only if the bytes are the approved ones. */
async function uploadVideo(env: AdsEnv, mid: string, v: AdVideo): Promise<void> {
  const part = snapUpload.partBytes;
  if (v.size <= part) {
    for await (const b of v.parts(part)) await snap(env, "POST", `media/${mid}/upload`, undefined, form({ file: new Blob([b], { type: v.contentType }) }, v.name));
    return;
  }
  const count = Math.ceil(v.size / part);
  const init = await snap(env, "POST", `media/${mid}/multipart-upload-v2?action=INIT`, undefined, form({ file_name: v.name, file_size: String(v.size), number_of_parts: String(count) }));
  const { upload_id: uploadId, add_path: add, finalize_path: fin } = init || {};
  if (!uploadId || !/^\/[\w/.-]+(\?[\w=&-]*)?$/.test(add || "") || !/^\/[\w/.-]+(\?[\w=&-]*)?$/.test(fin || "")) throw new Error("Snapchat: the video's upload couldn't start");
  let n = 0;
  for await (const b of v.parts(part)) await snap(env, "POST", add, undefined, form({ file: new Blob([b], { type: v.contentType }), part_number: String(++n), upload_id: String(uploadId) }, v.name));
  await snap(env, "POST", fin, undefined, form({ upload_id: String(uploadId) }));
}

/** The one object of a Snap list answer ({campaigns: [{sub_request_status, campaign}]}), or why not. */
function one(r: any, list: string, item: string): any {
  const x = r?.[list]?.[0];
  if (!x || (x.sub_request_status && x.sub_request_status !== "SUCCESS")) throw new Error(`Snapchat: ${String(x?.sub_request_error_reason || r?.request_status || "refused").slice(0, 300)}`);
  return x[item];
}
const idOf = (v: string | undefined, what: string) => {
  if (!UUID.test(v || "")) throw new Error(`Snapchat: no ${what} id`);
  return v as string;
};

/** Set one object's status: Snap updates with the whole object (PUT), so it is read first. */
async function putStatus(env: AdsEnv, kind: "campaigns" | "adsquads" | "ads", id: string, parentPath: string, status: string) {
  const item = kind === "campaigns" ? "campaign" : kind === "adsquads" ? "adsquad" : "ad";
  const cur = one(await snap(env, "GET", `${kind}/${id}`), kind, item);
  if (cur?.status === status) return;
  one(await snap(env, "PUT", `${parentPath}/${kind}`, { [kind]: [{ ...cur, status }] }), kind, item);
}

export const snapAds: AdNetwork = {
  id: "snapchat",
  label: "Snapchat",
  video: SNAP_VIDEO,
  unavailable(env) {
    if (!env.SNAP_ADS_CLIENT_ID || !env.SNAP_ADS_CLIENT_SECRET || !UUID.test(org(env))) return "not set up yet (Snapchat keys pending).";
    return null;
  },
  notes(env) {
    return [
      "Full-screen ads: a headline (34 characters) and a portrait image (1080x1920, up to 5 MB) or video (MP4 or MOV, H.264, 1080x1920, 3 to 180 seconds) from the company's files; the ad shows the business's name.",
      env.SNAP_ADS_PROFILE_ID ? "" : "Snap still has to allow our Public Profile: campaigns are made without their ad until then, and can't go live."
    ].filter(Boolean);
  },
  async account(env, company) {
    const fs = (await snap(env, "GET", `organizations/${org(env)}/fundingsources`))?.fundingsources?.map((x: any) => x?.fundingsource).find((f: any) => f?.status === "ACTIVE");
    if (!fs?.id) throw new Error("Snapchat: our organization has no active funding source");
    const bc = (await snap(env, "GET", `organizations/${org(env)}/billingcenters`))?.billingcenters?.map((x: any) => x?.billingcenter)?.[0];
    if (!bc?.id) throw new Error("Snapchat: our organization has no billing center");
    const r = await snap(env, "POST", `organizations/${org(env)}/adaccounts`, {
      adaccounts: [
        {
          name: `${company.advertiser} (fk:${company.slug})`.slice(0, 375),
          type: "PARTNER",
          organization_id: org(env),
          funding_source_ids: [fs.id],
          currency: "USD",
          timezone: "Europe/Amsterdam",
          advertiser: company.advertiser.slice(0, 100),
          billing_type: "REVOLVING",
          billing_center_id: bc.id,
          agency_representing_client: true,
          client_paying_invoices: false,
          regulations: { restricted_delivery_signals: false }
        }
      ]
    });
    const a = one(r, "adaccounts", "adaccount");
    return { externalId: idOf(a?.id, "ad account"), shared: false, currency: String(a?.currency || "USD") };
  },
  async create(env, account, c, ext0, save, image, video) {
    let ext: AdExt = { ...ext0 };
    const acct = idOf(account.external_id, "ad account");
    const name = `${c.name} ${c.id}`.slice(0, 375);
    const start = c.startDate ? `${c.startDate}T00:00:00.000Z` : new Date().toISOString();
    if (!ext.campaign) {
      const x = one(
        await snap(env, "POST", `adaccounts/${acct}/campaigns`, {
          campaigns: [
            {
              name,
              ad_account_id: acct,
              status: "PAUSED",
              start_time: start,
              ...(c.endDate ? { end_time: `${c.endDate}T23:59:59.000Z` } : {}),
              objective_v2_properties: { objective_v2_type: "TRAFFIC" },
              lifetime_spend_cap_micro: Math.floor(c.totalBudgetMicros)
            }
          ]
        }),
        "campaigns",
        "campaign"
      );
      ext = { ...ext, campaign: idOf(x?.id, "campaign") };
      await save(ext);
    }
    if (!ext.adsquad) {
      const x = one(
        await snap(env, "POST", `campaigns/${ext.campaign}/adsquads`, {
          adsquads: [
            {
              name,
              campaign_id: ext.campaign,
              type: "SNAP_ADS",
              status: "PAUSED",
              placement_v2: { config: "AUTOMATIC" },
              billing_event: "IMPRESSION",
              optimization_goal: "SWIPES",
              bid_strategy: "AUTO_BID",
              // Snap's minimum is 5 a day
              daily_budget_micro: Math.max(5_000_000, Math.floor(c.dailyBudgetMicros)),
              start_time: start,
              targeting: { geos: c.spec.countries.map((cc) => ({ country_code: cc.toLowerCase() })), demographics: [{ min_age: String(c.spec.ageMin) }] }
            }
          ]
        }),
        "adsquads",
        "adsquad"
      );
      ext = { ...ext, adsquad: idOf(x?.id, "ad squad") };
      await save(ext);
    }
    const profile = String(env.SNAP_ADS_PROFILE_ID || "").trim();
    if (!profile) return { ext, notes: ["The ad itself waits for Snap to allow our Public Profile; the campaign and ad squad are made."] };
    const vid = c.spec.videos?.[0];
    if (!ext.media) {
      if (vid) {
        // The approved video (read in parts, its last part only if unchanged)
        const v = await video(vid);
        const m = one(await snap(env, "POST", `adaccounts/${acct}/media`, { media: [{ name, type: "VIDEO", ad_account_id: acct }] }), "media", "media");
        const mid = idOf(m?.id, "media");
        await uploadVideo(env, mid, v);
        ext = { ...ext, media: mid };
      } else {
        const img = await image();
        if (!img) throw new Error("Snapchat: the image couldn't be read from the company's files");
        const m = one(await snap(env, "POST", `adaccounts/${acct}/media`, { media: [{ name, type: "IMAGE", ad_account_id: acct }] }), "media", "media");
        const mid = idOf(m?.id, "media");
        await snap(env, "POST", `media/${mid}/upload`, undefined, form({ file: new Blob([img.bytes], { type: img.contentType }) }, img.name));
        ext = { ...ext, media: mid };
      }
      await save(ext);
    }
    // A video: Snap has it once its media is READY (no creative before that)
    if (vid && !ext.creative) {
      await waitProcessed(
        () => snap(env, "GET", `media/${idOf(ext.media, "media")}`),
        (r) => {
          const x = r?.media?.[0];
          const st = String(x?.media?.media_status || "");
          if (st === "READY") return true;
          if (x?.sub_request_status && x.sub_request_status !== "SUCCESS") return `Snapchat refused the video ${vid.path}: ${String(x.sub_request_error_reason || "it couldn't take it").slice(0, 300)}.`;
          return false;
        },
        `Snapchat is still processing the video ${vid.path}.`,
        env.adsPollMs
      ).catch(async (e) => {
        // Snap refused it: forgotten (a new launch, after a fix, uploads it again). Snap's API has no
        // delete for media (Ads-API media: create, upload, copy, get, preview, thumbnail), so it stays
        // in the company's ad account, unused
        if (e instanceof AdRefused) {
          const { media: _gone, ...rest } = ext;
          ext = rest;
          await save(ext);
        }
        throw e;
      });
    }
    if (!ext.creative) {
      const x = one(
        await snap(env, "POST", `adaccounts/${acct}/creatives`, {
          creatives: [
            {
              ad_account_id: acct,
              name,
              type: "WEB_VIEW",
              headline: c.spec.headlines[0].slice(0, 34),
              // On whose behalf (EU): the business's name on the ad
              brand_name: c.spec.advertiser.slice(0, 32),
              shareable: true,
              top_snap_media_id: ext.media,
              call_to_action: "MORE",
              web_view_properties: { url: c.spec.landingUrl },
              profile_properties: { profile_id: profile }
            }
          ]
        }),
        "creatives",
        "creative"
      );
      ext = { ...ext, creative: idOf(x?.id, "creative") };
      await save(ext);
    }
    if (!ext.ad) {
      const x = one(await snap(env, "POST", `adsquads/${ext.adsquad}/ads`, { ads: [{ ad_squad_id: ext.adsquad, creative_id: ext.creative, name, type: "REMOTE_WEBPAGE", status: "PAUSED" }] }), "ads", "ad");
      ext = { ...ext, ad: idOf(x?.id, "ad") };
      await save(ext);
    }
    return { ext, notes: [] };
  },
  async setStatus(env, account, ext, on) {
    const status = on ? "ACTIVE" : "PAUSED";
    if (on) {
      if (!ext.ad) throw new Error("Snapchat: the campaign has no ad yet (our Public Profile is pending)");
      await putStatus(env, "ads", idOf(ext.ad, "ad"), `adsquads/${idOf(ext.adsquad, "ad squad")}`, status);
      await putStatus(env, "adsquads", idOf(ext.adsquad, "ad squad"), `campaigns/${idOf(ext.campaign, "campaign")}`, status);
    }
    await putStatus(env, "campaigns", idOf(ext.campaign, "campaign"), `adaccounts/${idOf(account.external_id, "ad account")}`, status);
  },
  async remove(env, _account, ext) {
    await snap(env, "DELETE", `campaigns/${idOf(ext.campaign, "campaign")}`);
  },
  async stats(env, _account, ext) {
    const r = await snap(env, "GET", `campaigns/${idOf(ext.campaign, "campaign")}/stats?granularity=TOTAL&fields=impressions,swipes,spend,conversion_purchases,conversion_sign_ups`);
    const s = r?.total_stats?.[0]?.total_stat?.stats || {};
    // spend is in millionths already
    return {
      spendMicros: Math.max(0, Math.round(Number(s.spend) || 0)),
      impressions: Number(s.impressions) || 0,
      clicks: Number(s.swipes) || 0,
      conversions: (Number(s.conversion_purchases) || 0) + (Number(s.conversion_sign_ups) || 0)
    };
  },
  async state(env, _account, ext) {
    const r = await snap(env, "GET", `campaigns/${idOf(ext.campaign, "campaign")}`).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 300) }));
    const c = r?.campaigns?.[0]?.campaign;
    const why = r?.error || r?.campaigns?.[0]?.sub_request_error_reason || r?.request_status;
    return c ? { campaign: c.id, status: c.status } : { campaign: ext.campaign, found: false, ...(why ? { error: String(why).slice(0, 300) } : {}) };
  },
  async review(env, _account, ext) {
    // review_status REJECTED, with its reasons
    const r = await snap(env, "GET", `ads/${idOf(ext.ad, "ad")}`);
    const ad = r?.ads?.[0]?.ad || {};
    const why = (Array.isArray(ad.review_status_reasons) ? ad.review_status_reasons : []).map(String).join("; ");
    return { rejected: ad.review_status === "REJECTED", ...(why ? { reason: why.slice(0, 200) } : {}) };
  }
};
