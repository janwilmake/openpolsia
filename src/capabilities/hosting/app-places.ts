// Google Places for apps (the first part: what the gateway and a deploy
// need; the price table and the call itself are in app-places-api.ts,
// behind late()). An app with "places": true in openpolsia.json has
// env.GOOGLE_MAPS_API_KEY, a placeholder like AI's (app-ai-api.ts): worth
// nothing in another app or anywhere else. AppGateway answers this app's
// fetches to https://places.googleapis.com/v1/* that carry it (header
// X-Goog-Api-Key or ?key=) with our real key (env.GOOGLE_MAPS_KEY), billed
// to the company per SKU; the placeholder sent to any other Google host or
// path gets a 403. Any other key (the founder's own) is a normal fetch.

/** The value of env.GOOGLE_MAPS_API_KEY in an app with "places": true. */
export const APP_PLACES_KEY = "firmkit-places";
export const PLACES_ENV_NAME = "GOOGLE_MAPS_API_KEY";

export const PLACES_LIMITS = {
  /** Calls per app a minute: more is bulk scraping (Google's terms forbid it) */
  perMinute: 60,
  /** What a company's apps may spend on Places a day (USD, with the mark-up) */
  dailyUsd: 10
} as const;

export const PLACES_OFF = "Google Places isn't available yet on Firmkit.";

/** The placeholder key in an app's env, unless the app names that key itself
 *  (its vars, its secrets: its own key wins, a normal fetch). */
export function placesKeyEnv(own: Iterable<string>): Record<string, string> {
  return new Set(own).has(PLACES_ENV_NAME) ? {} : { [PLACES_ENV_NAME]: APP_PLACES_KEY };
}

/** A call to a Google API with our placeholder key. */
export function isAppPlacesRequest(request: Request): boolean {
  let u: URL;
  try {
    u = new URL(request.url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!/(^|\.)(googleapis\.com|google\.com)$/.test(host)) return false;
  return request.headers.get("x-goog-api-key") === APP_PLACES_KEY || u.searchParams.getAll("key").includes(APP_PLACES_KEY);
}
