// Where a new company's Durable Object (COMPANY_DO) is put: near the founder
// who makes it. Cloudflare makes an object near whoever asks for it first
// (often the founder's AI, on a server in the US), unless that first get()
// carries a locationHint. Only the first get() counts, the hint is best
// effort, and an object never moves after
// (https://developers.cloudflare.com/durable-objects/reference/data-location/).
// So: whatever inserts a "company" row takes its first stub from
// newCompanyObject. Every other get() stays without a hint.
//
// A founder in Europe (weur, eeur) gets a company in the EU (region 'eu',
// company-region.ts) from EU_REGION_FROM on (empty: off): its row says so
// before the object's first get(), and that get() is of the EU id (the EU
// jurisdiction places it; no hint).

import { canBeEu, inRegion, type CompanyRegion } from "./company-region";

/** Cloudflare's hint per country, for Europe, the Middle East and Africa: near
 *  the founder and near D1 (Western Europe), which the object reads. Other
 *  countries get none: an object in Asia or Oceania is far from D1, and "US"
 *  doesn't say east or west. No objects run in afr and me yet: Cloudflare
 *  picks the nearest place that has them. */
const PLACES: Partial<Record<DurableObjectLocationHint, string>> = {
  weur: "AD AT AX BE CH DE DK DZ EH ES FI FO FR GB GG GI GL IE IM IS IT JE LI LU LY MA MC MT NL NO PT SE SJ SM TN VA",
  eeur: "AL AM AZ BA BG BY CY CZ EE GE GR HR HU KG KZ LT LV MD ME MK PL RO RS RU SI SK TJ TM TR UA UZ XK",
  me: "AE AF BH EG IL IQ IR JO KW LB OM PS QA SA SY YE",
  afr: "AO BF BI BJ BW CD CF CG CI CM CV DJ ER ET GA GH GM GN GQ GW KE KM LR LS MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TG TZ UG YT ZA ZM ZW"
};

/** The hint for a two-letter country; undefined: none. */
export function placeOf(country: string | null | undefined): DurableObjectLocationHint | undefined {
  if (!country) return undefined;
  return (Object.keys(PLACES) as DurableObjectLocationHint[]).find((p) => PLACES[p]!.split(" ").includes(country));
}

/** The hint for a company this user makes (user.country, founder-country.ts).
 *  Never throws: without a country it is made as before. */
export async function placeForFounder(db: D1Database, userId: string): Promise<DurableObjectLocationHint | undefined> {
  try {
    return placeOf(await db.prepare(`SELECT country FROM "user" WHERE id = ?`).bind(userId).first<string>("country"));
  } catch (e) {
    console.log("founder's country not read", String(e).slice(0, 120));
    return undefined;
  }
}

/** New companies made in the EU: from EU_REGION_FROM (ISO time, UTC;
 *  unset, empty or not a time: off) */
export function euRegionOn(env: { EU_REGION_FROM?: string }, now = Date.now()): boolean {
  const from = Date.parse(String(env.EU_REGION_FROM || "").trim());
  return Number.isFinite(from) && now >= from;
}

/** Founders whose new companies are made in the EU before EU_REGION_FROM
 *  (EU_REGION_USERS: user ids, comma-separated), to prove the EU on
 *  Cloudflare with a real company before it is on for everyone */
export function euTestFounder(env: { EU_REGION_USERS?: string }, userId: string | undefined): boolean {
  if (!userId) return false;
  return String(env.EU_REGION_USERS || "").split(",").map((s) => s.trim()).filter(Boolean).includes(userId);
}

/** The region of a company made from this place: the EU for Europe, once
 *  EU_REGION_FROM has come (a test founder: already, from any place). Null:
 *  the default (also where the namespace can't hold EU objects: a test's
 *  fake, workerd on this machine). */
export function regionForPlace(env: { COMPANY_DO: DurableObjectNamespace; EU_REGION_FROM?: string; EU_REGION_USERS?: string }, place: DurableObjectLocationHint | undefined, now = Date.now(), userId?: string): CompanyRegion | null {
  const on = euTestFounder(env, userId) || ((place === "weur" || place === "eeur") && euRegionOn(env, now));
  return on && canBeEu(env.COMPANY_DO) ? "eu" : null;
}

/** May an owner choose the EU for a new company (createCompany region
 *  "eu", only on /mcp/latest: unreleased.ts)? Where the namespace holds EU
 *  objects, once EU companies are on: EU_REGION_FROM has come, or a test
 *  founder (EU_REGION_USERS). From any place. */
export function euChoiceOpen(env: { COMPANY_DO: DurableObjectNamespace; EU_REGION_FROM?: string; EU_REGION_USERS?: string }, userId?: string, now = Date.now()): boolean {
  return (euRegionOn(env, now) || euTestFounder(env, userId)) && canBeEu(env.COMPANY_DO);
}

/** The stub of a company made just now: the first get() of its object.
 *  region: what its row says (written before this). */
export function newCompanyObject(env: { COMPANY_DO: DurableObjectNamespace }, companyId: string, place?: DurableObjectLocationHint, region: CompanyRegion | null = null): DurableObjectStub {
  if (region) return env.COMPANY_DO.get(inRegion(env.COMPANY_DO, region).idFromName(companyId));
  const id = env.COMPANY_DO.idFromName(companyId);
  return place ? env.COMPANY_DO.get(id, { locationHint: place }) : env.COMPANY_DO.get(id);
}
