// Meta (Facebook, Instagram) through the Marketing API, with a system
// user's token (META_ADS_SYSTEM_TOKEN: system user "wilmake-admin" of the
// BV's business portfolio "Wilmake B.V.", app "Firmkit Ads BV").
//
// Accounts: our one ad account (META_ADS_ACCOUNT_ID, default
// act_1943156289737653, in USD; another currency is read from Meta and
// converted, ads-fx.ts) carries only our own
// company's ads (ADS_SHARED_ACCOUNT_COMPANY): Meta allows one end
// advertiser per ad account (Developer Policies 10.5). Meta's target is an ad
// account per company, but the API makes at most 5 ad accounts per
// business; beyond that Meta's 2-tier model (a child business per client,
// paid from our credit line) is "limited: contact your Meta
// representative". With 2-tier, account() would make the child business
// (with the founder's own Facebook login and Page) and its ad account on
// our credit line; nothing else here changes (research/ads-build.md).
//
// A campaign: campaign (traffic, no special categories, PAUSED), ad set
// (daily budget, countries, ages, Advantage+ audience when automated; the
// DSA fields: dsa_beneficiary is the founder's business, dsa_payor us),
// then, with a Facebook Page (META_ADS_PAGE_ID), per variation (1 to 3) an
// image, a link creative and an ad, so Meta favours the one that works.
// Videos instead of images: each uploaded once (advideos, file_url: Meta
// fetches it from our signed link, after its bytes were checked against
// the approval), waited for until Meta processed it (status.video_status
// ready; past the launch's wait the tick goes on, ads.ts), Meta's own
// thumbnail as an ad image, then a video creative (video_data) and its ad.
// Without a Page the campaign and ad set are made and the ads wait (a note).
import type { AdNetwork, AdsEnv, AdExt, VideoRules } from "./ad-network";
import { AdNotReady, AdRefused, adFetch, metaVariations, microsOfAmount, sharedAccountFor, waitProcessed } from "./ad-network";
import { ADS_PAYOR } from "./ads-const";

/** Graph API version (Dec 2026); META_API_VERSION overrides it, as for social. */
export const META_ADS_API_VERSION = "v27.0";
export const META_ADS_DEFAULT_ACCOUNT = "act_1943156289737653";
const graph = (env: AdsEnv & { META_API_VERSION?: string }) => `https://graph.facebook.com/${/^v\d{1,3}\.\d$/.test(env.META_API_VERSION || "") ? env.META_API_VERSION : META_ADS_API_VERSION}`;
const accountId = (env: AdsEnv) => {
  const a = String(env.META_ADS_ACCOUNT_ID || META_ADS_DEFAULT_ACCOUNT).trim();
  return a.startsWith("act_") ? a : `act_${a}`;
};

async function appsecretProof(env: AdsEnv, token: string): Promise<string | null> {
  const secret = env.META_ADS_APP_SECRET;
  if (!secret) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One Graph call with the system user's token (form-encoded; objects as JSON). */
async function meta(env: AdsEnv, method: "GET" | "POST" | "DELETE", path: string, params: Record<string, unknown> = {}): Promise<any> {
  const token = String(env.META_ADS_SYSTEM_TOKEN || "");
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) p.set(k, typeof v === "string" ? v : JSON.stringify(v));
  const proof = await appsecretProof(env, token);
  if (proof) p.set("appsecret_proof", proof);
  const url = `${graph(env)}/${path}`;
  return method === "GET" || method === "DELETE"
    ? adFetch("Meta", `${url}?${p.toString()}`, { method, headers: { authorization: `Bearer ${token}` } })
    : adFetch("Meta", url, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" }, body: p.toString(), timeoutMs: 60_000 });
}

const idOf = (v: string | undefined, what: string) => {
  if (!/^\d+$/.test(v || "")) throw new Error(`Meta: no ${what} id`);
  return v as string;
};
/** The campaign's ads (ad, ad2, ad3: one per variation) */
const adsOf = (ext: AdExt) => ["ad", "ad2", "ad3"].map((k) => ext[k]).filter(Boolean);
const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

const MB = 1024 * 1024;
/** Meta's video specs for ads on Facebook and Instagram (the Ads Guide and
 *  the ads API's media requirements, Dec 2026): MP4 or MOV, H.264 or HEVC
 *  (the API names no codec; Meta's own refusal comes back as it is); feeds
 *  1.91:1 to 4:5, Stories and Reels 9:16 and taller (1% off allowed); at
 *  least 600 pixels wide. Sent by a link (file_url): Meta takes up to 1 GB
 *  and 20 minutes that way (4 GB by chunks; a company file is at most 100
 *  MB anyway). Placements a video doesn't fit (e.g. Facebook Stories past 3
 *  minutes) are left out by Meta itself. */
export const META_VIDEO: VideoRules = {
  codecs: ["avc1", "avc3", "hvc1", "hev1"],
  maxBytes: 1024 * MB,
  minSeconds: 1,
  maxSeconds: 20 * 60,
  shapes: [
    { name: "1.91:1 to 4:5 (feeds: 16:9, 4:3, 1:1, 4:5)", min: 0.8, max: 1.91 },
    { name: "9:16 and taller (Stories, Reels)", min: 0, max: 9 / 16 }
  ],
  minWidth: 600,
  minHeight: 314
};

/** A video Meta has finished processing (status.video_status ready), and
 *  its thumbnail as an ad image of ours (Meta says not to point a creative
 *  at its own CDN): Meta's preferred thumbnail, else its first, else the
 *  video's picture, uploaded to adimages. Not ready yet: AdNotReady; Meta's
 *  error: an Error. */
async function processedVideo(env: AdsEnv, act: string, id: string, path: string): Promise<string> {
  await waitProcessed(
    () => meta(env, "GET", idOf(id, "video"), { fields: "status" }),
    (v) => {
      const st = v?.status || {};
      if (st.video_status === "ready") return true;
      if (st.video_status !== "error") return false;
      const why = [st.processing_phase?.errors, st.uploading_phase?.errors].flat().filter(Boolean).map((x: any) => x?.message).filter(Boolean).join("; ");
      return `Meta refused the video ${path}: ${why ? String(why).slice(0, 300) : "it couldn't process it"}.`;
    },
    `Meta is still processing the video ${path}.`,
    env.adsPollMs
  );
  const t = await meta(env, "GET", `${id}/thumbnails`, { fields: "uri,is_preferred" });
  const list: any[] = Array.isArray(t?.data) ? t.data : [];
  let uri = String((list.find((x) => x?.is_preferred && x?.uri) || list.find((x) => x?.uri))?.uri || "");
  if (!uri) uri = String((await meta(env, "GET", id, { fields: "picture" }))?.picture || "");
  if (!/^https:\/\//.test(uri)) throw new AdNotReady(`Meta has no thumbnail for the video ${path} yet.`);
  const res = await fetch(uri, { signal: AbortSignal.timeout(30_000) });
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok || !/^image\//.test(res.headers.get("content-type") || "") || !bytes.byteLength || bytes.byteLength > 8 * MB) throw new AdNotReady(`Meta's thumbnail for the video ${path} couldn't be read (${res.status}).`);
  const up = await meta(env, "POST", `${act}/adimages`, { bytes: b64(bytes) });
  const hash = String((Object.values(up?.images || {})[0] as any)?.hash || "");
  if (!hash) throw new Error("Meta: no image hash came back for the video's thumbnail");
  return hash;
}

export const metaAds: AdNetwork = {
  id: "meta",
  label: "Meta (Facebook, Instagram)",
  video: META_VIDEO,
  unavailable(env) {
    return env.META_ADS_SYSTEM_TOKEN ? null : "not set up yet (Meta keys pending).";
  },
  // Meta allows one advertiser per ad account: ours carries only our own company's ads
  unavailableFor(env, companyId) {
    return sharedAccountFor(env, companyId) ? null : "not available for this company yet: Meta allows one advertiser per ad account, and an account of its own comes with Meta's 2-tier access (pending).";
  },
  notes(env) {
    return [
      "Link ads on Facebook and Instagram, Advantage+ audience by default (Meta's AI picks who sees it within the countries; youngest age 18 to 25): 1 to 3 headlines (40 characters), texts and images (1080x1080, 1080x1350 or 1200x628) or videos (MP4 or MOV, H.264; 1:1, 4:5, 9:16, 16:9), one ad per variation.",
      env.META_ADS_PAGE_ID ? "Each ad names the business it is for and who paid (EU)." : "Our Facebook Page isn't set up yet: campaigns are made without their ad until it is.",
      "Runs in our Meta ad account for now (an ad account per company once Meta gives us 2-tier access)."
    ];
  },
  async account(env, company) {
    if (!sharedAccountFor(env, company.id)) throw new Error("Meta isn't available for this company yet (an ad account of its own is needed).");
    const a = await meta(env, "GET", accountId(env), { fields: "currency,account_status" });
    if (Number(a?.account_status) !== 1) throw new Error(`Meta: the ad account isn't active (status ${a?.account_status})`);
    return { externalId: accountId(env), shared: true, currency: String(a?.currency || "USD") };
  },
  async create(env, account, c, ext0, save, image, video) {
    let ext: AdExt = { ...ext0 };
    const act = account.external_id;
    const name = `fk:${c.companySlug} ${c.name} ${c.id}`.slice(0, 250);
    const notes: string[] = [];
    if (!ext.campaign) {
      // Meta's lifetime cap, in the currency's cents (Meta's minimum is about 100 units)
      const cap = Math.floor(c.totalBudgetMicros / 10_000);
      const r = await meta(env, "POST", `${act}/campaigns`, {
        name,
        objective: "OUTCOME_TRAFFIC",
        status: "PAUSED",
        special_ad_categories: [],
        is_adset_budget_sharing_enabled: false,
        ...(cap >= 10_000 ? { spend_cap: cap } : {})
      });
      ext = { ...ext, campaign: idOf(r?.id, "campaign") };
      await save(ext);
    }
    if (!ext.adset) {
      const r = await meta(env, "POST", `${act}/adsets`, {
        name,
        campaign_id: ext.campaign,
        daily_budget: Math.max(100, Math.floor(c.dailyBudgetMicros / 10_000)),
        billing_event: "IMPRESSIONS",
        optimization_goal: "LINK_CLICKS",
        bid_strategy: "LOWEST_COST_WITHOUT_CAP",
        destination_type: "WEBSITE",
        // Advantage+ audience (automated): Meta's AI finds the people, within the countries and the youngest age (both hard limits)
        targeting: { geo_locations: { countries: c.spec.countries }, age_min: c.spec.ageMin, targeting_automation: { advantage_audience: c.spec.automated ? 1 : 0 } },
        status: "PAUSED",
        ...(c.startDate ? { start_time: `${c.startDate}T00:00:00+0000` } : {}),
        ...(c.endDate ? { end_time: `${c.endDate}T23:59:59+0000` } : {}),
        // EU Digital Services Act: on whose behalf, and who paid
        dsa_beneficiary: c.spec.advertiser,
        dsa_payor: ADS_PAYOR
      });
      ext = { ...ext, adset: idOf(r?.id, "ad set") };
      await save(ext);
    }
    const page = String(env.META_ADS_PAGE_ID || "").trim();
    if (!page) {
      notes.push("The ad itself waits for our Facebook Page (being set up); the campaign and ad set are made.");
      return { ext, notes };
    }
    // One ad per variation: the i-th image or video, headline and text (the first where there are fewer)
    const s = c.spec;
    const hashes = new Map<string, string>();
    const vids = s.videos || [];
    for (let i = 0; i < metaVariations(s); i++) {
      const k = i ? String(i + 1) : "";
      if (!ext[`creative${k}`]) {
        const link = c.spec.landingUrl;
        const headline = s.headlines[i] ?? s.headlines[0];
        const message = s.descriptions[i] ?? s.descriptions[0] ?? "";
        let spec: Record<string, unknown>;
        if (vids.length) {
          // The video: uploaded once (Meta fetches it from our signed link), processed, Meta's own thumbnail
          const n = vids[i] ? i : 0;
          const vk = `video${n ? n + 1 : ""}`;
          if (!ext[vk]) {
            const v = await video(vids[n]);
            const r = await meta(env, "POST", `${act}/advideos`, { file_url: await v.link(), name: `${name}${n ? ` v${n + 1}` : ""}`.slice(0, 250) });
            ext = { ...ext, [vk]: idOf(r?.id, "video") };
            await save(ext);
          }
          let thumb: string;
          try {
            thumb = await processedVideo(env, act, ext[vk], vids[n].path);
          } catch (e) {
            // Meta refused it: deleted there and forgotten (a new launch, after a fix, uploads it again)
            if (e instanceof AdRefused) {
              await meta(env, "DELETE", ext[vk]).catch(() => null);
              const { [vk]: _gone, ...rest } = ext;
              ext = rest;
              await save(ext);
            }
            throw e;
          }
          spec = { video_data: { video_id: ext[vk], image_hash: thumb, title: headline, message, call_to_action: { type: "LEARN_MORE", value: { link } } } };
        } else {
          const ref = s.images?.[i] || s.images?.[0];
          let hash = ref ? hashes.get(ref.path) : undefined;
          if (!hash) {
            const img = await image(ref);
            if (!img) throw new Error("Meta: the image couldn't be read from the company's files");
            const up = await meta(env, "POST", `${act}/adimages`, { bytes: b64(img.bytes) });
            const first: any = Object.values(up?.images || {})[0];
            hash = String(first?.hash || "");
            if (!hash) throw new Error("Meta: no image hash came back");
            if (ref) hashes.set(ref.path, hash);
          }
          spec = { link_data: { link, message, name: headline, image_hash: hash, call_to_action: { type: "LEARN_MORE", value: { link } } } };
        }
        const r = await meta(env, "POST", `${act}/adcreatives`, {
          name: `${name}${k ? ` v${k}` : ""}`.slice(0, 250),
          object_story_spec: { page_id: page, ...spec }
        });
        ext = { ...ext, [`creative${k}`]: idOf(r?.id, "creative") };
        await save(ext);
      }
      if (!ext[`ad${k}`]) {
        const r = await meta(env, "POST", `${act}/ads`, { name: `${name}${k ? ` v${k}` : ""}`.slice(0, 250), adset_id: ext.adset, creative: { creative_id: ext[`creative${k}`] }, status: "PAUSED" });
        ext = { ...ext, [`ad${k}`]: idOf(r?.id, "ad") };
        await save(ext);
      }
    }
    return { ext, notes };
  },
  async setStatus(env, _account, ext, on) {
    const status = on ? "ACTIVE" : "PAUSED";
    // On: the ad and ad set first (made paused), then the campaign. Off: the campaign stops them all
    if (on) {
      if (!ext.ad) throw new Error("Meta: the campaign has no ad yet (our Facebook Page is being set up)");
      for (const ad of adsOf(ext)) await meta(env, "POST", idOf(ad, "ad"), { status });
      await meta(env, "POST", idOf(ext.adset, "ad set"), { status });
    }
    await meta(env, "POST", idOf(ext.campaign, "campaign"), { status });
  },
  async remove(env, _account, ext) {
    try {
      await meta(env, "DELETE", idOf(ext.campaign, "campaign"));
    } finally {
      // Its videos out of our ad account's library too, also when the campaign's delete failed (best effort: the campaign is what spends)
      for (const v of ["video", "video2", "video3"].map((k) => ext[k]).filter((v) => /^\d+$/.test(v || ""))) await meta(env, "DELETE", v).catch(() => null);
    }
  },
  async stats(env, _account, ext) {
    const r = await meta(env, "GET", `${idOf(ext.campaign, "campaign")}/insights`, { fields: "spend,impressions,clicks,actions", date_preset: "maximum" });
    const d = r?.data?.[0] || {};
    const conversions = (Array.isArray(d.actions) ? d.actions : [])
      .filter((a: any) => /^(offsite_conversion\.|onsite_conversion\.lead|lead$|complete_registration$|purchase$)/.test(String(a?.action_type || "")))
      .reduce((s: number, a: any) => s + (Number(a?.value) || 0), 0);
    return { spendMicros: microsOfAmount(d.spend), impressions: Number(d.impressions) || 0, clicks: Number(d.clicks) || 0, conversions };
  },
  async state(env, _account, ext) {
    const read = (id: string | undefined) => (id ? meta(env, "GET", id, { fields: "status,effective_status" }).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 300) })) : null);
    const [c, a] = await Promise.all([read(idOf(ext.campaign, "campaign")), read(ext.ad ? idOf(ext.ad, "ad") : undefined)]);
    return { campaign: ext.campaign, status: c?.status, effectiveStatus: c?.effective_status, ...(c?.error ? { error: c.error } : {}), ...(a ? { ad: ext.ad, adStatus: a.status, adEffectiveStatus: a.effective_status, ...(a.error ? { adError: a.error } : {}) } : {}) };
  },
  async review(env, _account, ext) {
    // effective_status DISAPPROVED, its review feedback says why. (While the campaign is paused it says
    // CAMPAIGN_PAUSED: a rejection shows once it runs. Old feedback can stay after an appeal, so it alone isn't one.)
    // Each variation's ad: one disapproved is a rejection
    for (const ad of adsOf(ext)) {
      const r = await meta(env, "GET", idOf(ad, "ad"), { fields: "effective_status,ad_review_feedback" });
      if (r?.effective_status !== "DISAPPROVED") continue;
      const why = Object.values(r?.ad_review_feedback?.global || {}).map(String).join("; ");
      return { rejected: true, ...(why ? { reason: why.slice(0, 200) } : {}) };
    }
    return { rejected: false };
  }
};
