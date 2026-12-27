// Google Ads (Performance Max or Search), through the REST API with a service account on the
// Google Cloud project "firmkit-social" (GOOGLE_ADS_SA_JSON), acting through
// our manager account (GOOGLE_ADS_LOGIN_CUSTOMER_ID, the login-customer-id
// header). Developer tokens were retired on 9 September 2026: API access is
// the Cloud project's access level, and the header isn't sent.
//
// Accounts: one client account per company under the manager
// (CreateCustomerClient, in USD). The project's Explorer access level
// can't create client accounts (Basic can; ours since 7 Dec 2026): when Google refuses for that,
// and GOOGLE_ADS_CUSTOMER_ID is set, the company's campaigns run in that
// one client account instead (only for ADS_SHARED_ACCOUNT_COMPANY, our own
// company: Google allows one end advertiser per account), named "fk:<slug> ...",
// and no new try is made for an hour. GOOGLE_ADS_PER_COMPANY "0": the
// shared account only. A new client account has no billing of its own
// yet: its campaigns are made, but serve only once billing is set up.
//
// A campaign: one GoogleAdsService.Mutate (atomic), every object PAUSED, no
// political ads in the EU, its countries. Performance Max (spec.automated,
// the default for small budgets): Maximize conversions, one asset group
// with the approved texts, images and logo, keywords as search themes, and
// Google's own text, landing pages and image edits opted out. Its headlines
// and descriptions are text assets made in a request of their own just
// before (Google counts no headline made in the same request: "Headline
// asset for a valid asset group is not enough"). Search: an ad group with
// phrase keywords and a responsive search ad (Maximize clicks). validate()
// sends the same Mutate with validateOnly (for Performance Max after making
// those text assets: they never serve or cost anything on their own).
// Google shows the advertiser's verified name on ads (advertiser
// verification, in the Ads UI; no API).
import type { AdNetwork, AdsEnv, AdExt, AdCampaignInput, AdImage, AdImageRef } from "./ad-network";
import { adFetch, AdNetworkError, imageShape, sharedAccountFor } from "./ad-network";
import { b64url } from "../../platform/encode";

/** The current API version (Dec 2026); GOOGLE_ADS_API_VERSION overrides it. */
export const GOOGLE_ADS_API_VERSION = "v26";
const base = (env: AdsEnv) => `https://googleads.googleapis.com/${/^v\d{2,3}$/.test(env.GOOGLE_ADS_API_VERSION || "") ? env.GOOGLE_ADS_API_VERSION : GOOGLE_ADS_API_VERSION}`;
const manager = (env: AdsEnv) => String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || "").replace(/-/g, "").trim();
const sharedAccount = (env: AdsEnv) => String(env.GOOGLE_ADS_CUSTOMER_ID || "").replace(/-/g, "").trim();
/** A client account per company (GOOGLE_ADS_PER_COMPANY "0" turns it off: the shared account only) */
const perCompany = (env: AdsEnv) => String(env.GOOGLE_ADS_PER_COMPANY ?? "1").trim() !== "0";
/** Google's answers when the Cloud project's access level doesn't allow making client accounts */
const ACCESS_REFUSED = /access level|not approved|explorer|PERMISSION_DENIED|permission|not allowed|NOT_ALLOWLISTED|CLOUD_PROJECT/i;
let explorerUntil = 0;

/** Google's location criteria of the countries (geotargets 2026-10-06, Target Type Country). */
export const GOOGLE_COUNTRY_IDS: Record<string, number> = Object.fromEntries(
  "AF:2004,AL:2008,AQ:2010,DZ:2012,AS:2016,AD:2020,AO:2024,AG:2028,AZ:2031,AR:2032,AU:2036,AT:2040,BS:2044,BH:2048,BD:2050,AM:2051,BB:2052,BE:2056,BT:2064,BO:2068,BA:2070,BW:2072,BR:2076,BZ:2084,SB:2090,BN:2096,BG:2100,MM:2104,BI:2108,BY:2112,KH:2116,CM:2120,CA:2124,CV:2132,CF:2140,LK:2144,TD:2148,CL:2152,CN:2156,CX:2162,CC:2166,CO:2170,KM:2174,CG:2178,CD:2180,CK:2184,CR:2188,HR:2191,CY:2196,CZ:2203,BJ:2204,DK:2208,DM:2212,DO:2214,EC:2218,SV:2222,GQ:2226,ET:2231,ER:2232,EE:2233,GS:2239,FJ:2242,FI:2246,FR:2250,PF:2258,TF:2260,DJ:2262,GA:2266,GE:2268,GM:2270,DE:2276,GH:2288,KI:2296,GR:2300,GD:2308,GU:2316,GT:2320,GN:2324,GY:2328,HT:2332,HM:2334,VA:2336,HN:2340,HU:2348,IS:2352,IN:2356,ID:2360,IQ:2368,IE:2372,IL:2376,IT:2380,CI:2384,JM:2388,JP:2392,KZ:2398,JO:2400,KE:2404,KR:2410,KW:2414,KG:2417,LA:2418,LB:2422,LS:2426,LV:2428,LR:2430,LY:2434,LI:2438,LT:2440,LU:2442,MG:2450,MW:2454,MY:2458,MV:2462,ML:2466,MT:2470,MR:2478,MU:2480,MX:2484,MC:2492,MN:2496,MD:2498,ME:2499,MA:2504,MZ:2508,OM:2512,NA:2516,NR:2520,NP:2524,NL:2528,CW:2531,SX:2534,BQ:2535,NC:2540,VU:2548,NZ:2554,NI:2558,NE:2562,NG:2566,NU:2570,NF:2574,NO:2578,MP:2580,UM:2581,FM:2583,MH:2584,PW:2585,PK:2586,PA:2591,PG:2598,PY:2600,PE:2604,PH:2608,PN:2612,PL:2616,PT:2620,GW:2624,TL:2626,QA:2634,RO:2642,RU:2643,RW:2646,BL:2652,SH:2654,KN:2659,LC:2662,MF:2663,PM:2666,VC:2670,SM:2674,ST:2678,SA:2682,SN:2686,RS:2688,SC:2690,SL:2694,SG:2702,SK:2703,VN:2704,SI:2705,SO:2706,ZA:2710,ZW:2716,ES:2724,SS:2728,SD:2736,SR:2740,SZ:2748,SE:2752,CH:2756,SY:2760,TJ:2762,TH:2764,TG:2768,TK:2772,TO:2776,TT:2780,AE:2784,TN:2788,TR:2792,TM:2795,TV:2798,UG:2800,UA:2804,MK:2807,EG:2818,GB:2826,GG:2831,JE:2832,IM:2833,TZ:2834,US:2840,BF:2854,UY:2858,UZ:2860,VE:2862,WF:2876,WS:2882,YE:2887,ZM:2894"
    .split(",")
    .map((p) => {
      const [cc, id] = p.split(":");
      return [cc, Number(id)];
    })
);
export const googleCountryId = (cc: string): number | null => GOOGLE_COUNTRY_IDS[String(cc).toUpperCase()] ?? null;

interface ServiceAccount {
  client_email: string;
  private_key: string;
}
let token: { key: string; value: string; exp: number } | null = null;

function serviceAccount(env: AdsEnv): ServiceAccount | null {
  try {
    const sa = JSON.parse(env.GOOGLE_ADS_SA_JSON || "") as ServiceAccount;
    return sa?.client_email && sa?.private_key ? sa : null;
  } catch {
    return null;
  }
}

/** An access token for the service account (JWT bearer, RS256), kept until a minute before it ends. */
export async function googleToken(env: AdsEnv, now = Date.now()): Promise<string> {
  const sa = serviceAccount(env);
  if (!sa) throw new Error("Google Ads: GOOGLE_ADS_SA_JSON isn't a service account key.");
  if (token && token.key === sa.client_email && token.exp > now + 60_000) return token.value;
  const iat = Math.floor(now / 1000);
  const enc = new TextEncoder();
  const part = (o: unknown) => b64url(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/adwords", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 })}`;
  const pem = sa.private_key.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(unsigned)));
  const j = await adFetch("Google Ads auth", "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${b64url(sig)}` }).toString()
  });
  if (!j?.access_token) throw new Error("Google Ads auth: no access token");
  token = { key: sa.client_email, value: String(j.access_token), exp: now + (Number(j.expires_in) || 3600) * 1000 };
  return token.value;
}

/** One call to the API as our manager. */
async function gads(env: AdsEnv, path: string, body: unknown): Promise<any> {
  return adFetch("Google Ads", `${base(env)}/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${await googleToken(env)}`, "content-type": "application/json", "login-customer-id": manager(env) },
    body: JSON.stringify(body)
  });
}

/** The request that makes a company's client account: account() sends it, googleAccountCheck() has Google only check it. */
const createClientPath = (env: AdsEnv) => `customers/${manager(env)}:createCustomerClient`;
const createClientBody = (company: { advertiser: string; slug: string }) => ({
  customerClient: { descriptiveName: `${company.advertiser} (fk:${company.slug})`.slice(0, 100), currencyCode: "USD", timeZone: "Europe/Amsterdam" }
});

/** For the admin: would Google let our manager make a client account? The same request as account(), always with
 *  validateOnly (Google checks the request and the manager, and makes nothing). Takes no input and touches no
 *  database; the hour's pause after a refusal (explorerUntil) stays as it is. */
export async function googleAccountCheck(env: AdsEnv): Promise<Record<string, unknown>> {
  const asked = { validateOnly: true, manager: manager(env) };
  try {
    const answer = await gads(env, createClientPath(env), { ...createClientBody({ advertiser: "Account check", slug: "account-check" }), validateOnly: true });
    return { ...asked, allowed: true, answer };
  } catch (e) {
    const known = e instanceof AdNetworkError ? { status: e.status, codes: e.codes } : { codes: [] };
    // Only Google's own refusal is a no; anything else (sign-in, a time-out, a bad request) says nothing about it
    return { ...asked, allowed: known.codes.some((c) => c.startsWith("customerError.CREATION_DENIED_")) ? false : null, ...known, error: String((e as Error)?.message || e).slice(0, 500) };
  }
}

const customerOf = (ext: AdExt, account: { external_id: string }) => {
  const id = String(ext.account || account.external_id).replace(/-/g, "");
  if (!/^\d{6,12}$/.test(id)) throw new Error("Google Ads: no account id");
  return id;
};
const campaignOf = (ext: AdExt) => {
  if (!/^\d+$/.test(ext.campaign || "")) throw new Error("Google Ads: no campaign id");
  return ext.campaign;
};

const idOf = (v: string) => {
  if (!/^\d+$/.test(v || "")) throw new Error("Google Ads: no asset group id");
  return v;
};

/** Performance Max opts out of what would show the founder's customers
 *  anything not on the card: text Google writes, landing pages it picks,
 *  images it changes. Its short videos made of the approved texts and
 *  images stay (the card says so). */
const PMAX_OPT_OUT = ["TEXT_ASSET_AUTOMATION", "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION", "GENERATE_IMAGE_ENHANCEMENT", "GENERATE_ENHANCED_YOUTUBE_VIDEOS"];

/** Performance Max's headlines and descriptions as text assets, made before its Mutate: Google
 *  doesn't count headlines made in the same request as the asset group (its own example makes
 *  these "repeated assets" first). Text to the asset's resource name. */
async function textAssets(env: AdsEnv, cid: string, c: AdCampaignInput): Promise<Map<string, string>> {
  if (!c.spec.automated) return new Map();
  const list = [...new Set([...c.spec.headlines, ...c.spec.descriptions])];
  const r = await gads(env, `customers/${cid}/assets:mutate`, { operations: list.map((text) => ({ create: { textAsset: { text } } })) });
  const names: string[] = (r?.results || []).map((x: any) => String(x?.resourceName || ""));
  if (names.length !== list.length || names.some((n) => !new RegExp(`^customers/${cid}/assets/\\d+$`).test(n))) throw new Error("Google Ads: the text assets didn't come back");
  return new Map(list.map((t, i) => [t, names[i]]));
}

/** The campaign as one atomic Mutate (temporary ids): Search, or Performance Max when the spec is
 *  automated (made: its headlines and descriptions, made before: textAssets). */
async function operations(cid: string, c: AdCampaignInput, image: (ref?: AdImageRef) => Promise<AdImage | null>, made = new Map<string, string>()): Promise<any[]> {
  const rn = (kind: string, n: number) => `customers/${cid}/${kind}/-${n}`;
  const name = `fk:${c.companySlug} ${c.name} ${c.id}`.slice(0, 255);
  const geos = c.spec.countries.map(googleCountryId);
  if (geos.some((g) => g === null)) throw new Error("Google Ads: one of the countries isn't one Google targets");
  // Budgets in whole cents (Google refuses fractions of the smallest unit)
  const budget = { campaignBudgetOperation: { create: { resourceName: rn("campaignBudgets", 1), name, deliveryMethod: "STANDARD", amountMicros: String(Math.max(10_000, Math.floor(c.dailyBudgetMicros / 10_000) * 10_000)), explicitlyShared: false } } };
  const where = geos.map((g) => ({ campaignCriterionOperation: { create: { campaign: rn("campaigns", 2), location: { geoTargetConstant: `geoTargetConstants/${g}` } } } }));
  if (!c.spec.automated) {
    return [
      budget,
      {
        campaignOperation: {
          create: {
            resourceName: rn("campaigns", 2),
            name,
            status: "PAUSED",
            advertisingChannelType: "SEARCH",
            campaignBudget: rn("campaignBudgets", 1),
            targetSpend: {},
            networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
            geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" },
            containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING"
          }
        }
      },
      ...where,
      { adGroupOperation: { create: { resourceName: rn("adGroups", 3), campaign: rn("campaigns", 2), name: `${c.name} ${c.id}`.slice(0, 255), status: "ENABLED", type: "SEARCH_STANDARD" } } },
      ...c.spec.keywords.map((k) => ({ adGroupCriterionOperation: { create: { adGroup: rn("adGroups", 3), status: "ENABLED", keyword: { text: k, matchType: "PHRASE" } } } })),
      {
        adGroupAdOperation: {
          create: {
            adGroup: rn("adGroups", 3),
            status: "ENABLED",
            ad: { finalUrls: [c.spec.landingUrl], responsiveSearchAd: { headlines: [...new Set(c.spec.headlines)].map((text) => ({ text })), descriptions: c.spec.descriptions.map((text) => ({ text })) } }
          }
        }
      }
    ];
  }
  // Performance Max: Maximize conversions (the only bidding it takes without conversion values), brand
  // guidelines off (business name and logo in the asset group), the assets made in the same request
  const group = rn("assetGroups", 3);
  const ops: any[] = [
    budget,
    {
      campaignOperation: {
        create: {
          resourceName: rn("campaigns", 2),
          name,
          status: "PAUSED",
          advertisingChannelType: "PERFORMANCE_MAX",
          campaignBudget: rn("campaignBudgets", 1),
          maximizeConversions: {},
          brandGuidelinesEnabled: false,
          assetAutomationSettings: PMAX_OPT_OUT.map((t) => ({ assetAutomationType: t, assetAutomationStatus: "OPTED_OUT" })),
          geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" },
          containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING"
        }
      }
    },
    ...where,
    { assetGroupOperation: { create: { resourceName: group, campaign: rn("campaigns", 2), name: `${c.name} ${c.id}`.slice(0, 255), finalUrls: [c.spec.landingUrl], status: "ENABLED" } } }
  ];
  let n = 10;
  const link = (asset: string, fieldType: string) => ops.push({ assetGroupAssetOperation: { create: { assetGroup: group, asset, fieldType } } });
  // One text asset per text, linked as each field it is used for (headlines and descriptions made before)
  const texts = new Map<string, string>(made);
  const text = (t: string, fieldType: string) => {
    let a = texts.get(t);
    if (!a) {
      a = rn("assets", n++);
      texts.set(t, a);
      ops.push({ assetOperation: { create: { resourceName: a, textAsset: { text: t } } } });
    }
    link(a, fieldType);
  };
  for (const t of new Set(c.spec.headlines)) text(t, "HEADLINE");
  for (const t of new Set(c.spec.longHeadlines || [])) text(t, "LONG_HEADLINE");
  for (const t of new Set(c.spec.descriptions)) text(t, "DESCRIPTION");
  text(String(c.spec.businessName || c.spec.advertiser).slice(0, 25), "BUSINESS_NAME");
  const FIELD: Record<string, string> = { landscape: "MARKETING_IMAGE", square: "SQUARE_MARKETING_IMAGE", portrait: "PORTRAIT_MARKETING_IMAGE" };
  const pictures: [AdImageRef, string][] = [...(c.spec.images || []).map((r) => [r, FIELD[imageShape(r.width, r.height) || ""]] as [AdImageRef, string]), ...(c.spec.logo ? [[c.spec.logo, "LOGO"] as [AdImageRef, string]] : [])];
  for (const [ref, fieldType] of pictures) {
    if (!fieldType) throw new Error(`Google Ads: ${ref.path} isn't landscape, square or portrait`);
    const img = await image(ref);
    if (!img) throw new Error(`Google Ads: the image ${ref.path} couldn't be read from the company's files`);
    const a = rn("assets", n++);
    ops.push({ assetOperation: { create: { resourceName: a, name: `${c.id} ${ref.path}`.slice(0, 128), type: "IMAGE", imageAsset: { data: b64(img.bytes) } } } });
    link(a, fieldType);
  }
  // Keywords as search themes: a signal, not a limit
  for (const k of c.spec.keywords) ops.push({ assetGroupSignalOperation: { create: { assetGroup: group, searchTheme: { text: k } } } });
  return ops;
}

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

export const googleAds: AdNetwork = {
  id: "google",
  label: "Google Ads",
  unavailable(env) {
    if (!serviceAccount(env) || !/^\d{10}$/.test(manager(env))) return "not set up yet (Google Ads keys pending).";
    return null;
  },
  notes(env) {
    return [
      "Performance Max by default (Google's AI picks who sees it and where): 3 to 15 headlines (30 characters), 1 to 5 long headlines (90), 2 to 5 descriptions (90, one of at most 60), a landscape and a square image, the logo; keywords optional (search themes).",
      "Search (automated: false): 3 to 15 headlines (30 characters), 2 to 4 descriptions (90), and keywords.",
      perCompany(env)
        ? "Each company gets its own Google Ads account under our manager account (in our shared account while Google's API access doesn't allow that yet)."
        : "Runs in our Google Ads account (campaigns named per company)."
    ];
  },
  async account(env, company) {
    // Only our own company's ads in the shared account (one advertiser per account)
    const shared = sharedAccountFor(env, company.id) ? sharedAccount(env) : "";
    let refused = "";
    if (perCompany(env) && !(explorerUntil > Date.now() && shared)) {
      try {
        const r = await gads(env, createClientPath(env), createClientBody(company));
        const id = String(r?.resourceName || "").split("/")[1];
        if (!/^\d+$/.test(id)) throw new Error("Google Ads: no account id came back");
        return { externalId: id, shared: false, currency: "USD" };
      } catch (e) {
        // The project's access level can't make client accounts (Explorer):
        // our shared account, and no new try for an hour
        if (!(e instanceof AdNetworkError) || !ACCESS_REFUSED.test(e.message)) throw e;
        if (!shared) throw new Error("Google Ads isn't available for this company yet: Google allows one advertiser per ad account, and making the company's own account needs Google's approval of our API access (pending).");
        explorerUntil = Date.now() + 3600_000;
        refused = e.message;
        console.log("ads: google client accounts refused, shared account used", e.message.slice(0, 200));
      }
    }
    if (!shared) throw new Error("Google Ads isn't available for this company yet: an account of its own is needed (client accounts are off).");
    if (!/^\d{10}$/.test(shared)) throw new Error("Google Ads: GOOGLE_ADS_CUSTOMER_ID isn't a 10-digit account id");
    const r = await gads(env, `customers/${shared}/googleAds:search`, { query: "SELECT customer.currency_code FROM customer" }).catch((e) => {
      throw new Error(`${String((e as Error)?.message || e)}${refused ? ` (shared account ${shared}; a client account of our own was refused first: ${refused})` : ` (shared account ${shared})`}`);
    });
    return { externalId: shared, shared: true, currency: String(r?.results?.[0]?.customer?.currencyCode || "USD") };
  },
  async create(env, account, c, ext, _save, image) {
    if (ext.campaign) return { ext, notes: [] };
    const cid = customerOf(ext, account);
    const r = await gads(env, `customers/${cid}/googleAds:mutate`, { mutateOperations: await operations(cid, c, image, await textAssets(env, cid, c)) });
    const res: any[] = r?.mutateOperationResponses || [];
    const pick = (k: string) => String(res.find((x) => x?.[k])?.[k]?.resourceName || "").split("/").pop() || "";
    const campaign = pick("campaignResult");
    if (!campaign) throw new Error("Google Ads: no campaign id came back");
    // Performance Max: the asset group stands for the ad (it is what serves, and what is reviewed)
    const assetGroup = pick("assetGroupResult");
    return {
      ext: assetGroup
        ? { ...ext, account: cid, campaign, budget: pick("campaignBudgetResult"), assetGroup, ad: assetGroup }
        : { ...ext, account: cid, campaign, budget: pick("campaignBudgetResult"), adGroup: pick("adGroupResult"), ad: pick("adGroupAdResult").split("~").pop() || "" },
      notes: []
    };
  },
  async validate(env, account, c, image) {
    // validateOnly: Google checks every operation and makes nothing (Performance Max: only its text assets, made first)
    const cid = customerOf({}, account);
    try {
      await gads(env, `customers/${cid}/googleAds:mutate`, { mutateOperations: await operations(cid, c, image, await textAssets(env, cid, c)), validateOnly: true });
      return null;
    } catch (e) {
      return String((e as Error)?.message || e);
    }
  },
  async setStatus(env, account, ext, on) {
    const cid = customerOf(ext, account);
    await gads(env, `customers/${cid}/campaigns:mutate`, { operations: [{ update: { resourceName: `customers/${cid}/campaigns/${campaignOf(ext)}`, status: on ? "ENABLED" : "PAUSED" }, updateMask: "status" }] });
  },
  async remove(env, account, ext) {
    const cid = customerOf(ext, account);
    await gads(env, `customers/${cid}/campaigns:mutate`, { operations: [{ remove: `customers/${cid}/campaigns/${campaignOf(ext)}` }] });
  },
  async stats(env, account, ext) {
    const cid = customerOf(ext, account);
    const today = new Date().toISOString().slice(0, 10);
    // All days so far: a date range without segments.date selected sums them
    const r = await gads(env, `customers/${cid}/googleAds:search`, {
      query: `SELECT campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE campaign.id = ${campaignOf(ext)} AND segments.date BETWEEN '2026-01-01' AND '${today}'`
    });
    const out = { spendMicros: 0, impressions: 0, clicks: 0, conversions: 0 };
    for (const row of r?.results || []) {
      out.spendMicros += Number(row?.metrics?.costMicros) || 0;
      out.impressions += Number(row?.metrics?.impressions) || 0;
      out.clicks += Number(row?.metrics?.clicks) || 0;
      out.conversions += Number(row?.metrics?.conversions) || 0;
    }
    return out;
  },
  async state(env, account, ext) {
    const cid = customerOf(ext, account);
    const r = await gads(env, `customers/${cid}/googleAds:search`, { query: `SELECT campaign.id, campaign.status, campaign.serving_status FROM campaign WHERE campaign.id = ${campaignOf(ext)}` });
    const c = r?.results?.[0]?.campaign;
    return c ? { campaign: c.id, status: c.status, servingStatus: c.servingStatus } : { campaign: campaignOf(ext), found: false };
  },
  async review(env, account, ext) {
    const cid = customerOf(ext, account);
    if (ext.assetGroup) {
      // Performance Max: the asset group disapproved is rejected; its disapproved assets' topics say why.
      // Only ASSET_GROUP_DISAPPROVED: NOT_ELIGIBLE alone is also a paused, pending or ended campaign
      // (CAMPAIGN_PAUSED etc.), which every campaign waiting to go live is, and isn't a rejection
      const g = await gads(env, `customers/${cid}/googleAds:search`, { query: `SELECT asset_group.id, asset_group.primary_status, asset_group.primary_status_reasons FROM asset_group WHERE asset_group.id = ${idOf(ext.assetGroup)}` });
      const group = g?.results?.[0]?.assetGroup;
      const rejected = (group?.primaryStatusReasons || []).includes("ASSET_GROUP_DISAPPROVED");
      if (!rejected) return { rejected: false };
      const a = await gads(env, `customers/${cid}/googleAds:search`, {
        query: `SELECT asset_group_asset.policy_summary.approval_status, asset_group_asset.policy_summary.policy_topic_entries FROM asset_group_asset WHERE asset_group.id = ${idOf(ext.assetGroup)} AND asset_group_asset.policy_summary.approval_status = 'DISAPPROVED'`
      }).catch(() => null);
      const topics = [...new Set((a?.results || []).flatMap((x: any) => (x?.assetGroupAsset?.policySummary?.policyTopicEntries || []).map((t: any) => String(t?.topic || ""))).filter(Boolean))];
      return { rejected: true, reason: (topics.length ? topics.join(", ") : (group?.primaryStatusReasons || []).join(", ") || "not eligible").slice(0, 200) };
    }
    // Search: the ad's policy review, DISAPPROVED is rejected (its topics say why)
    const r = await gads(env, `customers/${cid}/googleAds:search`, {
      query: `SELECT ad_group_ad.ad.id, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.policy_topic_entries FROM ad_group_ad WHERE campaign.id = ${campaignOf(ext)} AND ad_group_ad.status != 'REMOVED'`
    });
    const bad = (r?.results || []).find((x: any) => x?.adGroupAd?.policySummary?.approvalStatus === "DISAPPROVED");
    const topics = (bad?.adGroupAd?.policySummary?.policyTopicEntries || []).map((t: any) => String(t?.topic || "")).filter(Boolean);
    return { rejected: !!bad, ...(topics.length ? { reason: topics.join(", ").slice(0, 200) } : {}) };
  }
};
