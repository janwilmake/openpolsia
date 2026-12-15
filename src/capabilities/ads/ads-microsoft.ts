// Microsoft Advertising (Search) through its REST API v13 (SOAP ends
// 31 January 2027), as our account (customer MSADS_CUSTOMER_ID, account
// MSADS_ACCOUNT_ID) with our Entra app (MSADS_CLIENT_ID, _SECRET) and
// developer token (MSADS_DEVELOPER_TOKEN). The refresh token comes from an
// admin's one-time sign-in (/admin/api/ads/microsoft/connect, back at
// /api/ads/microsoft/callback: ads-admin.ts), kept sealed in D1
// (ad_network_token); Microsoft rolls it on every refresh, so the new one
// is stored each time. MSADS_REFRESH_TOKEN, when set, is only the first.
//
// Accounts: our one account, for our own company's ads only
// (ADS_SHARED_ACCOUNT_COMPANY: one advertiser per account). An account per
// company needs Microsoft's Aggregator role (Firmkit company files: research/ads.md): until then
// other companies get "not available for this company yet".
//
// A campaign: AddCampaigns (Search, PAUSED, daily budget, Max clicks, all
// languages), its countries (LocationIds from Microsoft's geo file, read
// once per isolate), an ad group, phrase keywords and a responsive search
// ad. Lifetime numbers: a Summary report from the campaign's creation to
// today (submit, poll, download a zip with one CSV). Microsoft shows the
// advertiser's verified name on ads.
import type { AdNetwork, AdsEnv, AdExt } from "./ad-network";
import { adFetch, sharedAccountFor } from "./ad-network";
import { open, seal } from "../../platform/secrets";
import { GOOGLE_COUNTRY_IDS } from "./ads-google";

const CAMPAIGN_API = "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13";
const REPORT_API = "https://reporting.api.bingads.microsoft.com/Reporting/v13";
const CUSTOMER_API = "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13";
export const MS_AUTH_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
export const MS_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const MS_SCOPE = "https://ads.microsoft.com/msads.manage offline_access";
export const MSADS_DEFAULT_CUSTOMER = "255200947";
export const MSADS_DEFAULT_ACCOUNT = "189418403";
const TIME_ZONE = "AmsterdamBerlinBernRomeStockholmVienna";
const SEAL_SCOPE = "platform";
const SEAL_NAME = "ads:microsoft";
const customer = (env: AdsEnv) => String(env.MSADS_CUSTOMER_ID || MSADS_DEFAULT_CUSTOMER).trim();
const account = (env: AdsEnv) => String(env.MSADS_ACCOUNT_ID || MSADS_DEFAULT_ACCOUNT).trim();
const ID = /^\d{1,20}$/;

/** The access token, for the stored refresh token it came from (its row's updated_at) */
let access: { version: string; value: string; exp: number } | null = null;

/** The stored refresh token and its version (the row's updated_at; "env" for the secret). */
async function storedRefresh(env: AdsEnv): Promise<{ token: string; version: string } | null> {
  const row = await env.DB.prepare(`SELECT sealed, updated_at FROM ad_network_token WHERE network = 'microsoft'`).first<{ sealed: string; updated_at: string }>();
  if (row) {
    const token = await open(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, row.sealed);
    return token ? { token, version: row.updated_at } : null;
  }
  return env.MSADS_REFRESH_TOKEN ? { token: env.MSADS_REFRESH_TOKEN, version: "env" } : null;
}

/** Store a refresh token, sealed. ifVersion: only when the stored one is
 *  still that version (a rolled token never overwrites a newer sign-in).
 *  The new version, or null when it lost. */
export async function storeMsRefreshToken(env: AdsEnv, token: string, now = Date.now(), ifVersion?: string): Promise<string | null> {
  const sealed = await seal(env.BETTER_AUTH_SECRET, SEAL_SCOPE, SEAL_NAME, token);
  // Unique per write, so two writes in one millisecond are told apart
  const version = `${new Date(now).toISOString()}#${crypto.randomUUID().slice(0, 8)}`;
  const r =
    ifVersion === undefined
      ? await env.DB.prepare(`INSERT INTO ad_network_token (network, sealed, updated_at) VALUES ('microsoft', ?1, ?2) ON CONFLICT(network) DO UPDATE SET sealed = ?1, updated_at = ?2`).bind(sealed, version).run()
      : ifVersion === "env"
        ? await env.DB.prepare(`INSERT OR IGNORE INTO ad_network_token (network, sealed, updated_at) VALUES ('microsoft', ?, ?)`).bind(sealed, version).run()
        : await env.DB.prepare(`UPDATE ad_network_token SET sealed = ?, updated_at = ? WHERE network = 'microsoft' AND updated_at = ?`).bind(sealed, version, ifVersion).run();
  return r.meta?.changes ? version : null;
}

/** Microsoft's sign-in page for the admin (state: one use, ads-admin.ts). */
export function msAuthorizeUrl(env: AdsEnv, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: String(env.MSADS_CLIENT_ID || ""), response_type: "code", redirect_uri: redirectUri, response_mode: "query", scope: `openid profile ${MS_SCOPE}`, state, prompt: "select_account" });
  return `${MS_AUTH_URL}?${q.toString()}`;
}

/** The admin's code for tokens: the refresh token stored, never shown. */
export async function msExchangeCode(env: AdsEnv, code: string, redirectUri: string): Promise<void> {
  const j = await adFetch("Microsoft auth", MS_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: String(env.MSADS_CLIENT_ID || ""), client_secret: String(env.MSADS_CLIENT_SECRET || ""), code, redirect_uri: redirectUri, grant_type: "authorization_code", scope: MS_SCOPE }).toString()
  });
  if (!j?.refresh_token) throw new Error("Microsoft auth: no refresh token came back");
  const version = await storeMsRefreshToken(env, String(j.refresh_token));
  access = j.access_token && version ? { version, value: String(j.access_token), exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 } : null;
}

async function token(env: AdsEnv, now = Date.now()): Promise<string> {
  const stored = await storedRefresh(env);
  if (!stored) throw new Error("Microsoft Advertising: not signed in yet (an admin connects it once)");
  // Only an access token of the stored sign-in (another isolate's reconnect makes it stale)
  if (access && access.version === stored.version && access.exp > now + 60_000) return access.value;
  const j = await adFetch("Microsoft auth", MS_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: String(env.MSADS_CLIENT_ID || ""), client_secret: String(env.MSADS_CLIENT_SECRET || ""), grant_type: "refresh_token", refresh_token: stored.token, scope: MS_SCOPE }).toString()
  });
  if (!j?.access_token) throw new Error("Microsoft auth: no access token");
  // Rolled: the new refresh token replaces the one it came from, unless a newer sign-in landed meanwhile
  let version = stored.version;
  if (j.refresh_token && j.refresh_token !== stored.token) version = (await storeMsRefreshToken(env, String(j.refresh_token), now, stored.version)) || stored.version;
  access = { version, value: String(j.access_token), exp: now + (Number(j.expires_in) || 3600) * 1000 };
  return access.value;
}

/** A download from Microsoft (the geo file, a report): https on Microsoft's own hosts only. */
function microsoftUrl(raw: unknown): string {
  let u: URL | null = null;
  try {
    u = new URL(String(raw || ""));
  } catch {}
  if (!u || u.protocol !== "https:" || !/(^|\.)(microsoft\.com|bingads\.microsoft\.com|blob\.core\.windows\.net)$/.test(u.hostname)) throw new Error("Microsoft Advertising: a download address that isn't Microsoft's");
  return u.toString();
}
const MAX_DOWNLOAD = 5 * 1024 * 1024;
const MAX_REPORT_TEXT = 20 * 1024 * 1024;
const MAX_GEO_LINE = 64 * 1024;

/** The REST API names some derived types other than their SOAP classes: each try in turn while it says "Unsupported Type value". */
async function typeFallback<T>(tries: (() => Promise<T>)[]): Promise<T> {
  let last: unknown;
  for (const t of tries) {
    try {
      return await t();
    } catch (e) {
      last = e;
      if (!/Unsupported Type value/i.test(String((e as Error)?.message))) throw e;
    }
  }
  throw last;
}

async function ms(env: AdsEnv, base: string, method: string, path: string, body?: unknown): Promise<any> {
  const j = await adFetch("Microsoft Advertising", `${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(env)}`,
      DeveloperToken: String(env.MSADS_DEVELOPER_TOKEN || ""),
      CustomerId: customer(env),
      CustomerAccountId: account(env),
      "content-type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: 60_000
  });
  const errs = (j?.PartialErrors || j?.Errors || []).filter(Boolean);
  if (errs.length) throw new Error(`Microsoft Advertising: ${String(errs[0]?.Message || errs[0]?.ErrorCode || "refused").slice(0, 300)}`);
  return j;
}
const firstId = (ids: unknown, what: string) => {
  const id = String((Array.isArray(ids) ? ids[0] : "") ?? "");
  if (!ID.test(id)) throw new Error(`Microsoft Advertising: no ${what} id came back`);
  return id;
};

// ---------- Countries (Microsoft's geo file, read once) ----------

let countries: Record<string, string> | null = null;
/** For the checks: a fixed table instead of Microsoft's file. */
export function setMsCountriesForTests(map: Record<string, string> | null): void {
  countries = map;
}

/** ISO country code -> Microsoft LocationId, from the geo locations file (its Country rows). */
async function countryIds(env: AdsEnv): Promise<Record<string, string>> {
  if (countries) return countries;
  const r = await ms(env, CAMPAIGN_API, "POST", "/GeoLocationsFileUrl/Query", { Version: "2.0", LanguageLocale: "en" });
  const res = await fetch(microsoftUrl(r?.FileUrl), { signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error(`Microsoft Advertising: geo locations file ${res.status}`);
  const out: Record<string, string> = {};
  const byGoogleId = Object.fromEntries(Object.entries(GOOGLE_COUNTRY_IDS).map(([cc, id]) => [String(id), cc]));
  let header: string[] | null = null;
  let rest = "";
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    const lines = (rest + (value || "")).split(/\r?\n/);
    rest = done ? "" : lines.pop() || "";
    if (rest.length > MAX_GEO_LINE) throw new Error("Microsoft Advertising: the geo locations file isn't CSV");
    for (const l of lines) {
      const cells = csvLine(l);
      if (!header) {
        header = cells.map((c) => c.toLowerCase());
        continue;
      }
      const at = (n: string) => cells[header!.indexOf(n)] || "";
      // The file has no ISO codes: its Google Ads location id names the country (ads-google.ts)
      if (at("location type") === "Country" && at("status") === "Active") {
        const code = byGoogleId[at("adwords location id")];
        const id = at("location id");
        if (code && ID.test(id)) out[code] = id;
      }
    }
    if (done) break;
  }
  if (!Object.keys(out).length) throw new Error("Microsoft Advertising: no countries in the geo locations file");
  countries = out;
  return out;
}

/** One CSV line (quotes, doubled quotes). */
export function csvLine(l: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < l.length; i++) {
    const ch = l[i];
    if (q) {
      if (ch === '"' && l[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") out.push(cur), (cur = "");
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// ---------- The report (lifetime numbers) ----------

/** The one file of a zip (stored or deflated), as text. */
export async function unzipOne(bytes: Uint8Array): Promise<string> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== 0x04034b50) throw new Error("Microsoft Advertising: the report isn't a zip");
  const method = v.getUint16(8, true);
  const nameLen = v.getUint16(26, true);
  const extraLen = v.getUint16(28, true);
  let size = v.getUint32(18, true);
  const start = 30 + nameLen + extraLen;
  // Sizes in a data descriptor (flag bit 3): take them from the central directory
  if (v.getUint16(6, true) & 8 || !size) {
    for (let i = bytes.length - 22; i >= 0; i--) {
      if (v.getUint32(i, true) === 0x06054b50) {
        const cd = v.getUint32(i + 16, true);
        size = v.getUint32(cd + 20, true);
        break;
      }
    }
  }
  const data = bytes.subarray(start, start + size);
  if (method === 0) return new TextDecoder().decode(data);
  if (method !== 8) throw new Error("Microsoft Advertising: the report's zip method isn't known");
  // Inflated in pieces, never past MAX_REPORT_TEXT (a zip bomb can't fill the isolate)
  const reader = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPORT_TEXT) {
      await reader.cancel().catch(() => {});
      throw new Error("Microsoft Advertising: the report is too large");
    }
    parts.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const p of parts) all.set(p, at), (at += p.byteLength);
  return new TextDecoder().decode(all);
}

/** For the admin: who the signed-in user is at Microsoft Advertising and
 *  which customers and accounts it may use (GetUser, GetAccountsInfo). */
export async function msProbe(env: AdsEnv): Promise<Record<string, unknown>> {
  const u = await ms(env, CUSTOMER_API, "POST", "/User/Query", { UserId: null }).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 300) }));
  const a = await ms(env, CUSTOMER_API, "POST", "/AccountsInfo/Query", { CustomerId: customer(env), OnlyParentAccounts: false }).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 300) }));
  return {
    user: u?.User ? { userName: u.User.UserName, customerId: u.User.CustomerId, lifeCycleStatus: u.User.UserLifeCycleStatus } : u,
    roles: u?.CustomerRoles ?? null,
    accounts: Array.isArray(a?.AccountsInfo) ? a.AccountsInfo.map((x: any) => ({ id: x.Id, name: x.Name, status: x.AccountLifeCycleStatus, pause: x.PauseReason })) : a
  };
}

export const microsoftAds: AdNetwork = {
  id: "microsoft",
  label: "Microsoft Advertising",
  unavailable(env) {
    if (!env.MSADS_CLIENT_ID || !env.MSADS_CLIENT_SECRET || !env.MSADS_DEVELOPER_TOKEN || !ID.test(customer(env)) || !ID.test(account(env))) return "not set up yet (Microsoft keys pending).";
    return null;
  },
  // One advertiser per account: ours carries only our own company's ads (an account per company needs the Aggregator role)
  unavailableFor(env, companyId) {
    return sharedAccountFor(env, companyId) ? null : "not available for this company yet: an account of its own needs Microsoft's agency (Aggregator) access (pending).";
  },
  notes() {
    return ["Search ads on Bing: 3 to 15 headlines (30 characters), 2 to 4 descriptions (90), and keywords.", "Runs in our Microsoft Advertising account, for our own company's ads only for now."];
  },
  async account(env, company) {
    if (!sharedAccountFor(env, company.id)) throw new Error("Microsoft Advertising isn't available for this company yet (an account of its own is needed).");
    const r = await ms(env, CUSTOMER_API, "POST", "/Account/Query", { AccountId: account(env) });
    const currency = String(r?.Account?.CurrencyCode || "");
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error("Microsoft Advertising: the account's currency couldn't be read");
    return { externalId: account(env), shared: true, currency };
  },
  async create(env, acct, c, ext0, save) {
    let ext: AdExt = { ...ext0 };
    const aid = acct.external_id;
    const name = `fk:${c.companySlug} ${c.name} ${c.id}`.slice(0, 128);
    const geo = !ext.campaign || !ext.targets ? await countryIds(env) : {};
    const ids = c.spec.countries.map((cc) => geo[cc]);
    if ((!ext.campaign || !ext.targets) && ids.some((x) => !x)) throw new Error("Microsoft Advertising: one of the countries isn't one Microsoft targets");
    if (!ext.campaign) {
      const campaign = (scheme: string) => ({
        Name: name,
        CampaignType: "Search",
        Status: "Paused",
        BudgetType: "DailyBudgetStandard",
        // In the account's currency, whole cents
        DailyBudget: Math.max(1, Math.floor(c.dailyBudgetMicros / 10_000) / 100),
        TimeZone: TIME_ZONE,
        Languages: ["All"],
        BiddingScheme: { Type: scheme }
      });
      // The REST API's name for the scheme ("MaxClicks"; the SOAP class name as a fallback)
      const r = await typeFallback(["MaxClicks", "MaxClicksBiddingScheme"].map((s) => () => ms(env, CAMPAIGN_API, "POST", "/Campaigns", { AccountId: aid, Campaigns: [campaign(s)] })));
      ext = { ...ext, campaign: firstId(r?.CampaignIds, "campaign") };
      await save(ext);
    }
    // The countries, before anything else is made (a campaign without them would show everywhere: kept paused until they are set)
    if (!ext.targets) {
      const body = (crit: string, loc: string) => ({
        CriterionType: "Targets",
        CampaignCriterions: ids.map((LocationId) => ({ Type: crit, CampaignId: ext.campaign, Criterion: { Type: loc, LocationId }, CriterionBid: { Type: "BidMultiplier", Multiplier: 0 } }))
      });
      const r = await typeFallback(
        [
          ["BiddableCampaignCriterion", "LocationCriterion"],
          ["BiddableCampaignCriterion", "Location"]
        ].map(([crit, loc]) => () => ms(env, CAMPAIGN_API, "POST", "/CampaignCriterions", body(crit, loc)))
      );
      const errs = (r?.NestedPartialErrors || r?.PartialErrors || []).filter(Boolean);
      if (errs.length) throw new Error(`Microsoft Advertising: the countries weren't set: ${JSON.stringify(errs).slice(0, 300)}`);
      ext = { ...ext, targets: "1" };
      await save(ext);
    }
    if (!ext.adGroup) {
      const r = await ms(env, CAMPAIGN_API, "POST", "/AdGroups", { CampaignId: ext.campaign, AdGroups: [{ Name: `${c.name} ${c.id}`.slice(0, 256), Status: "Active" }] });
      ext = { ...ext, adGroup: firstId(r?.AdGroupIds, "ad group") };
      await save(ext);
      await ms(env, CAMPAIGN_API, "POST", "/Keywords", { AdGroupId: ext.adGroup, Keywords: c.spec.keywords.map((Text) => ({ Text, MatchType: "Phrase", Status: "Active" })) });
    }
    if (!ext.ad) {
      const r = await ms(env, CAMPAIGN_API, "POST", "/Ads", {
        AdGroupId: ext.adGroup,
        Ads: [
          {
            Type: "ResponsiveSearch",
            FinalUrls: [c.spec.landingUrl],
            Status: "Active",
            Headlines: [...new Set(c.spec.headlines)].map((Text) => ({ Asset: { Type: "TextAsset", Text } })),
            Descriptions: c.spec.descriptions.map((Text) => ({ Asset: { Type: "TextAsset", Text } }))
          }
        ]
      });
      ext = { ...ext, ad: firstId(r?.AdIds, "ad") };
      await save(ext);
    }
    return { ext, notes: [] };
  },
  async setStatus(env, acct, ext, on) {
    if (!ID.test(ext.campaign || "")) throw new Error("Microsoft Advertising: no campaign id");
    await ms(env, CAMPAIGN_API, "PUT", "/Campaigns", { AccountId: acct.external_id, Campaigns: [{ Id: ext.campaign, Status: on ? "Active" : "Paused" }] });
  },
  async remove(env, acct, ext) {
    if (!ID.test(ext.campaign || "")) throw new Error("Microsoft Advertising: no campaign id");
    await ms(env, CAMPAIGN_API, "DELETE", "/Campaigns", { AccountId: acct.external_id, CampaignIds: [ext.campaign] });
  },
  async state(env, acct, ext) {
    if (!ID.test(ext.campaign || "")) throw new Error("Microsoft Advertising: no campaign id");
    // A deleted campaign comes back as null with a partial error, which ms() throws: not found, with Microsoft's words
    try {
      const r = await ms(env, CAMPAIGN_API, "POST", "/Campaigns/QueryByIds", { AccountId: acct.external_id, CampaignIds: [ext.campaign], CampaignType: "Search" });
      const c = Array.isArray(r?.Campaigns) ? r.Campaigns[0] : undefined;
      return c ? { campaign: c.Id, status: c.Status } : { campaign: ext.campaign, found: false };
    } catch (e) {
      return { campaign: ext.campaign, found: false, error: String((e as Error)?.message || e).slice(0, 300) };
    }
  },
  async stats(env, acct, ext) {
    if (!ID.test(ext.campaign || "")) throw new Error("Microsoft Advertising: no campaign id");
    const day = (d: Date) => ({ Day: d.getUTCDate(), Month: d.getUTCMonth() + 1, Year: d.getUTCFullYear() });
    const sub = await ms(env, REPORT_API, "POST", "/GenerateReport/Submit", {
      ReportRequest: {
        Type: "CampaignPerformanceReportRequest",
        Format: "Csv",
        ReportName: `fk ${ext.campaign}`,
        ExcludeReportHeader: true,
        ExcludeReportFooter: true,
        ReturnOnlyCompleteData: false,
        Aggregation: "Summary",
        Columns: ["CampaignId", "Spend", "Impressions", "Clicks", "Conversions"],
        Scope: { Campaigns: [{ AccountId: acct.external_id, CampaignId: ext.campaign }] },
        Time: { CustomDateRangeStart: day(new Date("2026-01-01T00:00:00Z")), CustomDateRangeEnd: day(new Date()), ReportTimeZone: TIME_ZONE }
      }
    });
    const reqId = String(sub?.ReportRequestId || "");
    if (!reqId) throw new Error("Microsoft Advertising: no report id");
    for (let i = 0; i < 10; i++) {
      const p = await ms(env, REPORT_API, "POST", "/GenerateReport/Poll", { ReportRequestId: reqId });
      const st = p?.ReportRequestStatus || {};
      if (st.Status === "Error") throw new Error("Microsoft Advertising: the report failed");
      if (st.Status === "Success") {
        const zeros = { spendMicros: 0, impressions: 0, clicks: 0, conversions: 0 };
        if (!st.ReportDownloadUrl) return zeros;
        const res = await fetch(microsoftUrl(st.ReportDownloadUrl), { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`Microsoft Advertising: report download ${res.status}`);
        if (Number(res.headers.get("content-length") || 0) > MAX_DOWNLOAD) throw new Error("Microsoft Advertising: the report is too large");
        const text = (await unzipOne(new Uint8Array(await res.arrayBuffer()))).replace(/^﻿/, "");
        const rows = text.split(/\r?\n/).filter(Boolean).map(csvLine);
        const head = (rows[0] || []).map((h) => h.trim());
        const sum = (col: string) => rows.slice(1).reduce((s, r) => s + (Number(String(r[head.indexOf(col)] || "0").replace(/,/g, "")) || 0), 0);
        return { spendMicros: Math.round(sum("Spend") * 1_000_000), impressions: sum("Impressions"), clicks: sum("Clicks"), conversions: sum("Conversions") };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error("Microsoft Advertising: the report isn't ready yet");
  },
  async review(env, _acct, ext) {
    // GetAdsByIds: EditorialStatus "Disapproved" is rejected
    if (!ID.test(ext.ad || "") || !ID.test(ext.adGroup || "")) return { rejected: false };
    const r = await ms(env, CAMPAIGN_API, "POST", "/Ads/QueryByIds", { AdGroupId: ext.adGroup, AdIds: [ext.ad], AdTypes: ["ResponsiveSearch"] });
    const ad = (r?.Ads || [])[0] || {};
    return { rejected: ad.EditorialStatus === "Disapproved" };
  }
};
