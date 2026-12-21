// Google Places API (New) for apps with "places": true (app-places.ts):
// AppGateway's answer to an app's fetch with the placeholder key. Only
// Places (New): places:searchText, places:searchNearby, places/{id}
// (details), places:autocomplete and places/{id}/photos/{ref}/media; any
// other Google host or path is refused (403).
//
// Billing: Google prices each call by its SKU, which the field mask
// (X-Goog-FieldMask, or ?fields= / ?$fields=) decides: the dearest field
// asked for sets it (placesSku). The mask is required for search and
// details, as Google requires it, and given once: Google gets exactly the
// mask we priced (its header; the query's mask taken out). A field we don't
// know (or "*") is charged at the endpoint's highest SKU; a mask with an
// empty part or no field the price list names is refused. Each call takes its price (+ PLACES_MARKUP_BPS) from the company's
// day (PLACES_LIMITS.dailyUsd, D1) and holds it in the monthly budget
// (CompanyApps.placesHold: the app is on and asks for "places", the
// founder's saved card, at most PLACES_LIMITS.perMinute calls a minute per
// app), runs with our real key, and is settled at that price when Google
// answered (an error costs nothing). The real key is never logged, never
// in an answer: what comes back from Google has it replaced.

import { requireDpa } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import type { AppEnv } from "./app-serve";
import { capDay, releaseDailyAmount, reserveDailyAmount } from "../../platform/caps";
import { APP_PLACES_KEY, PLACES_LIMITS, PLACES_OFF } from "./app-places";
import { companyDo } from "../../platform/company-region";

/** Our mark-up, in basis points (Jan, 7 Dec 2026: 10% on every resold service). */
export const PLACES_MARKUP_BPS = 1000;

type Tier = "ids" | "essentials" | "pro" | "enterprise" | "atmosphere";
const TIERS: Tier[] = ["ids", "essentials", "pro", "enterprise", "atmosphere"];
const TIER_NAMES: Record<Tier, string> = { ids: "Essentials (IDs Only)", essentials: "Essentials", pro: "Pro", enterprise: "Enterprise", atmosphere: "Enterprise + Atmosphere" };
export type PlacesEndpoint = "textSearch" | "nearbySearch" | "details" | "photo" | "autocomplete";

/** Google's list prices, USD per 1,000 calls, the first volume tier (0 to
 *  100,000 a month), before the mark-up. Source:
 *  https://developers.google.com/maps/billing-and-pricing/pricing, read 14
 *  Dec 2026. Google's free monthly calls per SKU are our account's, not
 *  passed on. Autocomplete is billed per request (Autocomplete Requests):
 *  we can't see a session end. */
export const PLACES_PRICES = {
  textSearch: { name: "Text Search", ids: 0, pro: 32, enterprise: 35, atmosphere: 40 },
  nearbySearch: { name: "Nearby Search", pro: 32, enterprise: 35, atmosphere: 40 },
  details: { name: "Place Details", ids: 0, essentials: 5, pro: 17, enterprise: 20, atmosphere: 25 },
  photo: { name: "Place Details Photos", pro: 7 },
  autocomplete: { name: "Autocomplete Requests", pro: 2.83 }
} as const;

/** Which SKU each place field calls for (Place Details' names; the same
 *  fields with "places." in the searches), from Google's pages per
 *  endpoint (place-details, text-search, nearby-search), 14 Dec 2026. */
const FIELDS: Record<Exclude<Tier, "ids">, string> & { ids: string } = {
  ids: "attributions consumerAlert id movedPlace movedPlaceId name photos",
  essentials: "addressComponents addressDescriptor adrFormatAddress formattedAddress location plusCode postalAddress shortFormattedAddress types viewport",
  pro: "accessibilityOptions businessStatus containingPlaces displayName googleMapsLinks googleMapsTypeLabel googleMapsUri iconBackgroundColor iconMaskBaseUri openingDate primaryType primaryTypeDisplayName pureServiceAreaBusiness subDestinations timeZone utcOffsetMinutes searchUri",
  enterprise: "currentOpeningHours currentSecondaryOpeningHours internationalPhoneNumber nationalPhoneNumber priceLevel priceRange rating regularOpeningHours regularSecondaryOpeningHours transitStation userRatingCount websiteUri",
  atmosphere:
    "allowsDogs curbsidePickup delivery dineIn editorialSummary evChargeAmenitySummary evChargeOptions fuelOptions generativeSummary goodForChildren goodForGroups goodForWatchingSports liveMusic menuForChildren neighborhoodSummary parkingOptions paymentOptions outdoorSeating reservable restroom reviews reviewSummary servesBeer servesBreakfast servesBrunch servesCocktails servesCoffee servesDessert servesDinner servesLunch servesVegetarianFood servesWine takeout"
};
const FIELD_TIER = new Map<string, Tier>(TIERS.flatMap((t) => FIELDS[t].split(" ").map((f): [string, Tier] => [f, t])));
const rank = (t: Tier) => TIERS.indexOf(t);

export interface PlacesSku {
  /** Google's SKU name, e.g. "Text Search Enterprise" */
  sku: string;
  /** What one call costs the company (micro-dollars, with the mark-up) */
  micros: number;
}

const skuOf = (e: PlacesEndpoint, t: Tier): PlacesSku => {
  const p = PLACES_PRICES[e] as Record<string, number | string>;
  const per1000 = Number(p[t]);
  const single = e === "photo" || e === "autocomplete";
  return { sku: single ? String(p.name) : `${p.name} ${TIER_NAMES[t]}`, micros: Math.round(per1000 * (10_000 + PLACES_MARKUP_BPS) / 10) };
};

/** The SKU of a call by its field mask: the dearest field sets it; one we
 *  don't know (or "*"), the endpoint's highest. Search fields are
 *  "places.<field>" (sub-fields count as their field); in a search, every
 *  field above "IDs Only" is at least Pro (searches have no Essentials).
 *  Refused: an empty part, or not one field the price list names. */
export function placesSku(e: PlacesEndpoint, mask: string | null): PlacesSku | { error: string } {
  if (e === "photo" || e === "autocomplete") return skuOf(e, "pro");
  const search = e !== "details";
  let top: Tier = search && e === "nearbySearch" ? "pro" : "ids";
  let known = 0;
  let unknown = false;
  for (const raw of String(mask ?? "").split(",")) {
    const f = raw.trim();
    if (!f) return { error: "The field mask has an empty part: list fields separated by commas, like \"places.id,places.displayName\"." };
    if (f === "*" || (search && f === "places.*")) {
      known++;
      top = "atmosphere";
      continue;
    }
    let t: Tier | undefined;
    if (search && f === "nextPageToken") t = e === "textSearch" ? "ids" : undefined;
    else if (search && f === "routingSummaries") t = "atmosphere";
    else if (search ? f.startsWith("places.") : !f.includes("*")) {
      const name = (search ? f.slice(7) : f).split(".")[0];
      t = FIELD_TIER.get(name);
      // A search's photos are Pro; anything else above IDs Only, at least Pro
      if (t && search && (name === "photos" || rank(t) === rank("essentials"))) t = "pro";
    }
    if (!t) unknown = true;
    else {
      known++;
      if (rank(t) > rank(top)) top = t;
    }
  }
  if (!known) return { error: `The field mask names no field of ${PLACES_PRICES[e].name}${search ? ' (search fields start with "places.", like "places.displayName")' : ' (like "displayName")'}.` };
  return skuOf(e, unknown ? "atmosphere" : top);
}

/** The endpoint of a method and path, or null: not Places (New). */
export function placesEndpoint(method: string, rawPath: string): PlacesEndpoint | null {
  const path = rawPath.replace(/%3a/gi, ":");
  if (method === "POST") return path === "/v1/places:searchText" ? "textSearch" : path === "/v1/places:searchNearby" ? "nearbySearch" : path === "/v1/places:autocomplete" ? "autocomplete" : null;
  if (method !== "GET") return null;
  if (/^\/v1\/places\/[A-Za-z0-9_-]{1,400}$/.test(path)) return "details";
  if (/^\/v1\/places\/[A-Za-z0-9_-]{1,400}\/photos\/[A-Za-z0-9_-]{1,2000}\/media$/.test(path)) return "photo";
  return null;
}

export interface PlacesCaller {
  companyId: string;
  app: string;
  env: AppEnv;
}

export interface PlacesDeps {
  /** Our real key (env.GOOGLE_MAPS_KEY); unset: off */
  key: string | undefined;
  db: D1Database;
  fetch: typeof fetch;
  /** The company's budget, the app's switch, the card and the per-minute
   *  limit (CompanyApps.placesHold): null, or why not */
  hold(id: string, micros: number, sku: string): Promise<string | null>;
  /** The call is over: what it cost (0: it failed), once */
  settle(id: string, micros: number, sku: string): Promise<void>;
  now?: () => number;
}

/** The company DO's part (company-do.ts). */
interface PlacesHolds {
  appPlacesHold(app: string, env: AppEnv, id: string, micros: number, sku: string): Promise<string | null>;
  appPlacesSettle(app: string, env: AppEnv, id: string, micros: number, sku: string): Promise<void>;
}

export function placesDeps(env: Env, p: PlacesCaller): PlacesDeps {
  const company = () => companyDo(env, p.companyId) as unknown as PlacesHolds;
  return {
    key: env.GOOGLE_MAPS_KEY || undefined,
    db: env.DB,
    fetch: (...a) => fetch(...a),
    hold: (id, micros, sku) => company().appPlacesHold(p.app, p.env, id, micros, sku),
    settle: async (id, micros, sku) => {
      for (let i = 0; ; i++) {
        try {
          return await company().appPlacesSettle(p.app, p.env, id, micros, sku);
        } catch (e) {
          // Not settled: the company counts it at its most once it is too old (expireHolds)
          if (i >= 3) return console.error(JSON.stringify({ app_places_not_settled: String(e).slice(0, 200), company: p.companyId, app: p.app }));
          await new Promise((r) => setTimeout(r, 250 * 2 ** i));
        }
      }
    }
  };
}

/** Google's error shape, our words. */
const fail = (code: number, message: string) => Response.json({ error: { code, message, status: code === 403 ? "PERMISSION_DENIED" : code === 429 ? "RESOURCE_EXHAUSTED" : code === 503 ? "UNAVAILABLE" : code === 402 ? "FAILED_PRECONDITION" : "INVALID_ARGUMENT" } }, { status: code });

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;
/** Request headers never passed on: the keys, the mask (ours is sent), a
 *  method override, who the app is, the edge's, Open Access's Firmkit-Pay */
const DROP = /^(x-goog-api-key|x-goog-fieldmask|authorization|cookie|host|x-goog-user-project|x-http-method-override|x-http-method|x-method-override|x-forwarded-.*|cf-.*|x-real-ip|forwarded|firmkit-pay)$/i;
/** Query parameters that set the field mask */
const MASK_PARAM = /^\$?fields$/i;

/** One call of an app to Google Places. Never throws. */
export async function handleAppPlacesApi(request: Request, caller: PlacesCaller, deps: PlacesDeps): Promise<Response> {
  const key = deps.key;
  // Whatever goes wrong below: the real key is never in what the app gets
  const scrub = (s: string) => (key ? s.split(key).join(APP_PLACES_KEY) : s);
  try {
    if (!key) return fail(503, PLACES_OFF);
    // A company that holds customer data: Google's APIs only with a DPA (subprocessors.ts)
    const noDpa = await requireDpa(deps.db, caller.companyId, "google-apis");
    if (noDpa) return fail(403, noDpa);
    const url = new URL(request.url);
    // Our key goes out over https on its own port only
    if (url.protocol !== "https:" || url.port !== "") return fail(403, "Firmkit's Google key goes to https://places.googleapis.com only (https, no port).");
    if (url.hostname.toLowerCase().replace(/\.$/, "") !== "places.googleapis.com") return fail(403, `Firmkit's Google key works for Places API (New) on places.googleapis.com only; for ${url.hostname}, use a key of your own (a secret).`);
    const e = placesEndpoint(request.method, url.pathname);
    if (!e) return fail(403, `Firmkit's Google key works for places:searchText, places:searchNearby, places/{id}, places:autocomplete and places/{id}/photos/{photo}/media only, not ${request.method} ${url.pathname.slice(0, 120)}.`);
    // The mask, once: the header or one ?fields= / ?$fields=. Google gets
    // exactly the one priced here
    const masks: string[] = [];
    const header = request.headers.get("x-goog-fieldmask");
    if (header !== null) masks.push(header);
    for (const [k, v] of url.searchParams) if (MASK_PARAM.test(k)) masks.push(v);
    if (masks.length > 1) return fail(400, "Give the field mask once: one X-Goog-FieldMask header, or one ?fields=.");
    const mask = masks.length ? masks[0] : null;
    for (const k of [...new Set(url.searchParams.keys())]) if (MASK_PARAM.test(k)) url.searchParams.delete(k);
    if (!mask?.trim() && e !== "photo" && e !== "autocomplete") return fail(400, 'A field mask is required (it sets the price): an X-Goog-FieldMask header such as "places.id,places.displayName,places.websiteUri".');
    const priced = placesSku(e, mask);
    if ("error" in priced) return fail(400, priced.error);
    const { sku, micros } = priced;
    let body: ArrayBuffer | undefined;
    if (request.method === "POST") {
      const declared = Number(request.headers.get("content-length") || 0);
      if (declared > MAX_BODY) return fail(400, `The request body is over ${MAX_BODY / 1024} KB.`);
      body = await request.arrayBuffer();
      if (body.byteLength > MAX_BODY) return fail(400, `The request body is over ${MAX_BODY / 1024} KB.`);
    }
    // The company's day, then its month (and the app's switch, the card, the minute)
    const day = capDay(deps.now?.());
    const dayKey = `app_places:${caller.companyId}`;
    const dayMax = PLACES_LIMITS.dailyUsd * 1e6;
    if (!(await reserveDailyAmount(deps.db, dayKey, micros, dayMax, day))) return fail(429, `The company's daily limit for Google Places ($${PLACES_LIMITS.dailyUsd}) is reached. It resets at 00:00 UTC.`);
    const id = crypto.randomUUID();
    let no: string | null;
    try {
      no = await deps.hold(id, micros, sku);
    } catch (err) {
      await releaseDailyAmount(deps.db, dayKey, micros, day);
      console.error(JSON.stringify({ app_places_hold_failed: String((err as Error)?.name || "Error"), company: caller.companyId, app: caller.app }));
      return fail(503, "Google Places isn't available right now. Try again in a moment.");
    }
    if (no) {
      await releaseDailyAmount(deps.db, dayKey, micros, day);
      return fail(/a minute/.test(no) ? 429 : /card|budget/.test(no) ? 402 : 403, no);
    }
    let res: Response;
    try {
      url.searchParams.delete("key");
      const headers = new Headers();
      for (const [k, v] of request.headers) if (!DROP.test(k)) headers.set(k, v);
      headers.set("x-goog-api-key", key);
      if (mask !== null) headers.set("x-goog-fieldmask", mask);
      res = await deps.fetch(url.toString(), { method: request.method, headers, body, redirect: "manual" });
    } catch {
      await deps.settle(id, 0, "");
      await releaseDailyAmount(deps.db, dayKey, micros, day);
      console.error(JSON.stringify({ app_places: e, status: "failed", company: caller.companyId, app: caller.app }));
      return fail(503, "Google Places didn't answer. Try again in a moment.");
    }
    const ok = res.status < 400;
    await deps.settle(id, ok ? micros : 0, ok ? sku : "");
    if (!ok) await releaseDailyAmount(deps.db, dayKey, micros, day);
    console.log(JSON.stringify({ app_places: e, sku, status: res.status, company: caller.companyId, app: caller.app }));
    // Our account's trouble (a key refused, billing): ours, not the app's
    if (res.status === 401 || res.status === 403) {
      res.body?.cancel().catch(() => {});
      return fail(503, "Google Places isn't available right now. Try again later.");
    }
    const headers = new Headers();
    for (const [k, v] of res.headers) if (!/^(set-cookie|content-length|content-encoding|transfer-encoding)$/i.test(k) && !v.includes(key)) headers.set(k, v);
    const type = res.headers.get("content-type") || "";
    // A photo streams as it comes; text is read and the key taken out
    if (/^image\//i.test(type)) return new Response(res.body, { status: res.status, headers });
    const text = (await res.text()).slice(0, MAX_TEXT);
    return new Response(res.status === 204 || res.status === 304 ? null : scrub(text), { status: res.status, headers });
  } catch (err) {
    console.error("app places failed", String((err as Error)?.name || "Error"));
    return fail(500, scrub("Google Places: something went wrong. Try again."));
  }
}
