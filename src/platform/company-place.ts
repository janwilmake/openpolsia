// Where a new company's Durable Object (COMPANY_DO) is put: near the founder
// who makes it. Cloudflare makes an object near whoever asks for it first
// (often the founder's AI, on a server in the US), unless that first get()
// carries a locationHint. Only the first get() counts, the hint is best
// effort, and an object never moves after
// (https://developers.cloudflare.com/durable-objects/reference/data-location/).
// So: whatever inserts a "company" row takes its first stub from
// newCompanyObject. Every other get() stays without a hint.

/** Cloudflare's hint per country. Not here, so no hint: the US, Canada and
 *  Mexico (a country doesn't say east or west). No objects run in sam, afr
 *  and me yet: Cloudflare picks the nearest place that has them. */
const PLACES: Partial<Record<DurableObjectLocationHint, string>> = {
  weur: "AD AT AX BE CH DE DK DZ EH ES FI FO FR GB GG GI GL IE IM IS IT JE LI LU LY MA MC MT NL NO PT SE SJ SM TN VA",
  eeur: "AL AM AZ BA BG BY CY CZ EE GE GR HR HU KG KZ LT LV MD ME MK PL RO RS RU SI SK TJ TM TR UA UZ XK",
  me: "AE AF BH EG IL IQ IR JO KW LB OM PS QA SA SY YE",
  afr: "AO BF BI BJ BW CD CF CG CI CM CV DJ ER ET GA GH GM GN GQ GW KE KM LR LS MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TG TZ UG YT ZA ZM ZW",
  apac: "BD BT IN LK MV NP PK",
  "apac-ne": "CN HK JP KP KR MN MO TW",
  "apac-se": "BN ID KH LA MM MY PH SG TH TL VN",
  oc: "AS AU CK FJ FM GU KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV VU WF WS",
  sam: "AR BO BR CL CO EC FK GF GY PE PY SR UY VE",
  enam: "AG AI AW BB BL BM BQ BS BZ CR CU CW DM DO GD GP GT HN HT JM KN KY LC MF MQ MS NI PA PM PR SV SX TC TT VC VG VI"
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

/** The stub of a company made just now: the first get() of its object. */
export function newCompanyObject(env: { COMPANY_DO: DurableObjectNamespace }, companyId: string, place?: DurableObjectLocationHint): DurableObjectStub {
  const id = env.COMPANY_DO.idFromName(companyId);
  return place ? env.COMPANY_DO.get(id, { locationHint: place }) : env.COMPANY_DO.get(id);
}
