// Google for founders' apps (env.GOOGLE_MAPS_KEY, never called here):
// Places API (New) for apps with "places": true (app-places.ts,
// app-places-api.ts): the placeholder key, answered only for its own app
// and only on Places (New); the SKU from the field mask (an unknown field:
// the highest); the company's day, the budget's hold and its settlement at
// Google's price + 10%; no card, no "places", turned off, too many a
// minute: refused; the real key never in an answer, an error or our logs;
// appLogs' calls per SKU; appUsage's "Google Places". PageSpeed Insights
// after promoteApp: the answer parsed (field data, else lab), once a day per
// app, shown by testApp, promoteApp and getAnalytics. Google is a fake.
// Run: node scripts/check.mjs app-places
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { APP_PLACES_KEY, PLACES_LIMITS, isAppPlacesRequest, placesKeyEnv } from "../src/capabilities/hosting/app-places";
import { PLACES_PRICES, handleAppPlacesApi, placesEndpoint, placesSku, type PlacesDeps } from "../src/capabilities/hosting/app-places-api";
import { parsePageSpeed } from "../src/capabilities/hosting/app-pagespeed";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { USAGE_METRICS, USAGE_PRICES, markupOf } from "../src/platform/usage";
import { ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { companyInfoTools } from "../src/mcp/tools/company";
import { fakeCompany } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const REAL = "AIzaREAL-google-key-0123456789";
const CALLER = { companyId: "c1", app: "shop", env: "production" as const };

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))");
  const d1 = { prepare: (q: string) => ({ bind: (...a: any[]) => ({ first: async () => (db.prepare(q).get(...a) as any) ?? null, run: async () => db.prepare(q).run(...a) }) }) } as unknown as D1Database;
  return { d1, today: () => Number((db.prepare("SELECT SUM(n) AS n FROM daily_cap").get() as any).n ?? 0) };
}

/** Logs while fn runs */
async function captured<T>(fn: () => Promise<T>): Promise<{ out: T; logs: string }> {
  const lines: string[] = [];
  const keep = { error: console.error, log: console.log, warn: console.warn };
  for (const k of ["error", "log", "warn"] as const) (console as any)[k] = (...a: any[]) => lines.push(a.map(String).join(" "));
  try {
    return { out: await fn(), logs: lines.join("\n") };
  } finally {
    Object.assign(console, keep);
  }
}

/** The handler with Google played by `google`, a budget that remembers. */
function places(google: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ places: [] }), o: { key?: string; hold?: string | null } = {}) {
  const { d1, today } = fakeD1();
  const held = new Map<string, number>();
  const settled: { micros: number; sku: string }[] = [];
  const sent: { url: string; headers: Headers; body: string }[] = [];
  const deps: PlacesDeps = {
    key: "key" in o ? o.key : REAL,
    db: d1,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), headers: new Headers(init.headers), body: init.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "" });
      return google(String(url), init);
    }) as any,
    hold: async (id, micros) => (o.hold ? o.hold : (held.set(id, micros), null)),
    settle: async (id, micros, sku) => {
      if (held.delete(id)) settled.push({ micros, sku });
    }
  };
  const call = (url: string, init: RequestInit = {}) => handleAppPlacesApi(new Request(url, init), CALLER, deps);
  return { deps, held, settled, sent, today, call };
}
const search = (fields = "places.id,places.displayName,places.websiteUri", extra: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-goog-api-key": APP_PLACES_KEY, "x-goog-fieldmask": fields, ...extra },
  body: JSON.stringify({ textQuery: "bakery in Utrecht" })
});
const TEXT = "https://places.googleapis.com/v1/places:searchText";

// ---------- the key ----------

await test("the placeholder: only on Google's hosts, header or ?key=; the app's own key wins", () => {
  const req = (url: string, headers: Record<string, string> = {}) => isAppPlacesRequest(new Request(url, { headers }));
  assert.ok(req(TEXT, { "x-goog-api-key": APP_PLACES_KEY }));
  assert.ok(req(`https://places.googleapis.com/v1/places/abc?key=${APP_PLACES_KEY}`));
  assert.ok(req(`https://maps.googleapis.com/maps/api/geocode/json?key=${APP_PLACES_KEY}`), "another Google API: ours (to refuse)");
  assert.ok(!req(TEXT, { "x-goog-api-key": "AIza-the-founders-own" }), "the founder's own key: a normal fetch");
  assert.ok(!req(`https://places.googleapis.com.evil.com/v1/places:searchText?key=${APP_PLACES_KEY}`));
  assert.ok(!req(`https://example.com/?key=${APP_PLACES_KEY}`), "worthless anywhere else: not ours");
  assert.deepEqual(placesKeyEnv([]), { GOOGLE_MAPS_API_KEY: APP_PLACES_KEY });
  assert.deepEqual(placesKeyEnv(["GOOGLE_MAPS_API_KEY"]), {});
});

// ---------- the SKU ----------

await test("the SKU from the field mask: the dearest field; IDs Only free; searches start at Pro; an unknown field or * the highest", () => {
  const sku = (e: any, m: string | null) => placesSku(e, m);
  assert.deepEqual(sku("textSearch", "places.id,nextPageToken"), { sku: "Text Search Essentials (IDs Only)", micros: 0 });
  assert.deepEqual(sku("textSearch", "places.id,places.formattedAddress"), { sku: "Text Search Pro", micros: 35_200 });
  assert.deepEqual(sku("textSearch", "places.photos"), { sku: "Text Search Pro", micros: 35_200 }, "a search's photos are Pro");
  assert.deepEqual(sku("textSearch", "places.id, places.displayName.text ,places.websiteUri"), { sku: "Text Search Enterprise", micros: 38_500 });
  assert.deepEqual(sku("textSearch", "places.reviews"), { sku: "Text Search Enterprise + Atmosphere", micros: 44_000 });
  assert.deepEqual(sku("textSearch", "places.id,places.madeUpField"), { sku: "Text Search Enterprise + Atmosphere", micros: 44_000 }, "unknown: highest");
  assert.equal(sku("textSearch", "*").micros, 44_000);
  assert.equal(sku("textSearch", "places.*").micros, 44_000);
  assert.equal(sku("textSearch", "places.id,displayName").micros, 44_000, "a search field without places.: unknown, the highest");
  // Refused: an empty part, or no field the price list names
  for (const [e, m] of [["textSearch", ","], ["textSearch", "places.id,"], ["textSearch", "places.id,,places.reviews"], ["textSearch", "displayName"], ["textSearch", "places.madeUp"], ["details", "madeUp"], ["details", ""], ["nearbySearch", " "]] as const)
    assert.ok("error" in placesSku(e, m), `${e} ${JSON.stringify(m)}`);
  assert.deepEqual(sku("nearbySearch", "places.id"), { sku: "Nearby Search Pro", micros: 35_200 }, "Nearby has no IDs Only");
  assert.deepEqual(sku("details", "id,photos"), { sku: "Place Details Essentials (IDs Only)", micros: 0 });
  assert.deepEqual(sku("details", "id,formattedAddress,location"), { sku: "Place Details Essentials", micros: 5_500 });
  assert.deepEqual(sku("details", "displayName"), { sku: "Place Details Pro", micros: 18_700 });
  assert.deepEqual(sku("details", "rating,websiteUri"), { sku: "Place Details Enterprise", micros: 22_000 });
  assert.deepEqual(sku("details", "displayName,places.displayName"), { sku: "Place Details Enterprise + Atmosphere", micros: 27_500 });
  assert.deepEqual(sku("details", "*"), { sku: "Place Details Enterprise + Atmosphere", micros: 27_500 });
  assert.deepEqual(sku("photo", null), { sku: "Place Details Photos", micros: 7_700 });
  assert.deepEqual(sku("autocomplete", null), { sku: "Autocomplete Requests", micros: 3_113 });
  // Every price: Google's list price + 10%
  for (const [e, p] of Object.entries(PLACES_PRICES)) for (const [t, usd] of Object.entries(p)) if (typeof usd === "number") assert.ok(usd >= 0, `${e} ${t}`);
  assert.equal(placesEndpoint("POST", "/v1/places%3AsearchText"), "textSearch");
  assert.equal(placesEndpoint("GET", "/v1/places/ChIJ123/photos/AXCi2Q/media"), "photo");
  assert.equal(placesEndpoint("DELETE", "/v1/places/ChIJ123"), null);
  assert.equal(placesEndpoint("GET", "/v1/places:searchText"), null);
});

// ---------- the call ----------

await test("a search: held at its SKU's price + 10%, our key sent instead of the placeholder, settled once, the day counted", async () => {
  const p = places(() => Response.json({ places: [{ id: "ChIJ1", displayName: { text: "Bakker Bart" }, websiteUri: "https://bart.nl" }] }));
  const res = await p.call(`${TEXT}?key=${APP_PLACES_KEY}`, search());
  assert.equal(res.status, 200);
  assert.equal((await res.json()).places[0].id, "ChIJ1");
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0].headers.get("x-goog-api-key"), REAL);
  assert.ok(!p.sent[0].url.includes("key="), "no key in the address Google gets");
  assert.equal(p.sent[0].headers.get("x-goog-fieldmask"), "places.id,places.displayName,places.websiteUri");
  assert.match(p.sent[0].body, /bakery in Utrecht/);
  assert.deepEqual(p.settled, [{ micros: 38_500, sku: "Text Search Enterprise" }]);
  assert.equal(p.held.size, 0);
  assert.equal(p.today(), 38_500, "the company's day");
  assert.equal(USAGE_PRICES.places_micros * 38_500, 0.0385, "$35 per 1,000 + 10%");
});

await test("what Google never gets: the app's cookie, authorization, forwarding headers, Open Access's Firmkit-Pay", async () => {
  const p = places(() => Response.json({ places: [] }));
  const res = await p.call(TEXT, search(undefined, { cookie: "a=1", authorization: "Bearer x", "x-forwarded-for": "1.2.3.4", "Firmkit-Pay": "places.googleapis.com", "x-keep": "1" }));
  assert.equal(res.status, 200);
  const h = p.sent[0].headers;
  for (const k of ["cookie", "authorization", "x-forwarded-for", "firmkit-pay"]) assert.equal(h.get(k), null, k);
  assert.equal(h.get("x-keep"), "1", "the rest goes");
});

await test("refused before Google: off without our key, other hosts and paths, no field mask, two masks, the hold's no; nothing charged", async () => {
  const p = places(() => assert.fail("Google must not be called"));
  const off = places(() => assert.fail("off"), { key: undefined });
  const r = async (x: Promise<Response>) => {
    const res = await x;
    return { status: res.status, text: await res.text() };
  };
  const a = await r(off.call(TEXT, search()));
  assert.equal(a.status, 503);
  assert.match(a.text, /isn't available yet/);
  const geo = await r(p.call(`https://maps.googleapis.com/maps/api/geocode/json?address=x&key=${APP_PLACES_KEY}`));
  assert.equal(geo.status, 403);
  assert.match(geo.text, /places\.googleapis\.com only/);
  for (const [url, init] of [
    ["https://places.googleapis.com/v1/places:searchText", { method: "GET", headers: { "x-goog-api-key": APP_PLACES_KEY } }],
    ["https://places.googleapis.com/v1/other:thing", search()],
    ["https://places.googleapis.com/v2/places:searchText", search()]
  ] as const)
    assert.equal((await r(p.call(url, init as RequestInit))).status, 403, url);
  const noMask = await r(p.call(TEXT, { method: "POST", headers: { "x-goog-api-key": APP_PLACES_KEY }, body: "{}" }));
  assert.equal(noMask.status, 400);
  assert.match(noMask.text, /field mask is required/);
  assert.equal((await r(p.call(`${TEXT}?fields=places.id`, search("places.reviews")))).status, 400, "two masks");
  const card = places(() => assert.fail("no card"), { hold: "Google Places needs the founder's saved card: ..." });
  assert.equal((await r(card.call(TEXT, search()))).status, 402);
  const slow = places(() => assert.fail("too fast"), { hold: `More than ${PLACES_LIMITS.perMinute} Google Places calls a minute from shop: slow down.` });
  assert.equal((await r(slow.call(TEXT, search()))).status, 429);
  for (const x of [p, off, card, slow]) {
    assert.equal(x.today(), 0, "the day's count is back");
    assert.equal(x.settled.length, 0);
  }
});

await test("the mask, once: every second mask (repeated ?fields=, ?$fields=, any case, with the header) is refused; a mask with an empty part or no known field too", async () => {
  const p = places(() => assert.fail("Google must not be called"));
  const D = "https://places.googleapis.com/v1/places/ChIJ1";
  const H = { "x-goog-api-key": APP_PLACES_KEY };
  const cases: [string, RequestInit][] = [
    [`${D}?fields=id&fields=reviews`, { headers: H }],
    [`${D}?fields=id&$fields=*`, { headers: H }],
    [`${D}?fields=id&%24fields=reviews`, { headers: H }],
    [`${D}?Fields=reviews`, { headers: { ...H, "x-goog-fieldmask": "id" } }],
    [`${D}?$fields=reviews`, { headers: { ...H, "x-goog-fieldmask": "id" } }],
    [`${TEXT}?fields=places.id`, search("places.id")],
    [`${D}?fields=,`, { headers: H }],
    [`${D}?fields=id,`, { headers: H }],
    [`${D}?fields=notAField`, { headers: H }],
    [TEXT, search(",")],
    [TEXT, search("places.nothing")]
  ];
  for (const [url, init] of cases) {
    const res = await p.call(url, init);
    assert.equal(res.status, 400, url);
    assert.match((await res.json()).error.message, /field mask/i, url);
  }
  assert.equal(p.today(), 0);
  assert.equal(p.settled.length, 0);
});

await test("our key over https on its own port only; a method override never reaches Google", async () => {
  const p = places(() => Response.json({}));
  for (const url of [`http://places.googleapis.com/v1/places/ChIJ1?key=${APP_PLACES_KEY}`, `https://places.googleapis.com:8080/v1/places/ChIJ1?key=${APP_PLACES_KEY}`]) {
    const res = await p.call(url, { headers: { "x-goog-fieldmask": "id" } });
    assert.equal(res.status, 403, url);
  }
  assert.equal(p.sent.length, 0);
  const ok = await p.call(`https://places.googleapis.com:443/v1/places/ChIJ1?key=${APP_PLACES_KEY}`, {
    headers: { "x-goog-fieldmask": "id", "x-http-method-override": "DELETE", "X-HTTP-Method": "DELETE", "x-method-override": "DELETE", "x-goog-user-project": "theirs" }
  });
  assert.equal(ok.status, 200, "443 is https's own port");
  const h = p.sent[0].headers;
  for (const k of ["x-http-method-override", "x-http-method", "x-method-override", "x-goog-user-project"]) assert.equal(h.get(k), null, k);
  assert.equal(h.get("x-goog-api-key"), REAL);
});

await test("the company's day: past PLACES_LIMITS.dailyUsd the call is refused", async () => {
  const p = places(() => Response.json({}));
  const most = Math.floor((PLACES_LIMITS.dailyUsd * 1e6) / 44_000);
  for (let i = 0; i < most; i++) assert.equal((await p.call(TEXT, search("*"))).status, 200);
  const res = await p.call(TEXT, search("*"));
  assert.equal(res.status, 429);
  assert.match(await res.text(), /daily limit for Google Places/);
  assert.equal(p.sent.length, most);
});

await test("the real key never leaks: Google's errors and headers echoing it, a failed fetch, our logs; our account's 403 is ours", async () => {
  const echo = places(() => Response.json({ error: { code: 400, message: `Bad field for key ${REAL}` } }, { status: 400, headers: { "x-echo": REAL, "x-ok": "1" } }));
  const { out, logs } = await captured(async () => {
    const r1 = await echo.call(TEXT, search());
    const t1 = await r1.text();
    const thrower = places(() => {
      throw new Error(`connect failed to https://places.googleapis.com/?key=${REAL}`);
    });
    const r2 = await thrower.call(TEXT, search());
    const t2 = await r2.text();
    const denied = places(() => Response.json({ error: { code: 403, message: `API key ${REAL} not valid` } }, { status: 403 }));
    const r3 = await denied.call(TEXT, search());
    const t3 = await r3.text();
    return { r1, t1, r2, t2, r3, t3, thrower, denied };
  });
  assert.equal(out.r1.status, 400);
  assert.ok(!out.t1.includes(REAL) && out.t1.includes(APP_PLACES_KEY), out.t1);
  assert.equal(out.r1.headers.get("x-echo"), null);
  assert.equal(out.r1.headers.get("x-ok"), "1");
  assert.deepEqual(echo.settled, [{ micros: 0, sku: "" }], "an error costs nothing");
  assert.equal(echo.today(), 0);
  assert.equal(out.r2.status, 503);
  assert.ok(!out.t2.includes(REAL));
  assert.equal(out.r3.status, 503, "our key refused: our trouble, not the app's");
  assert.ok(!out.t3.includes(REAL));
  for (const r of [out.r1, out.r2, out.r3]) for (const [, v] of r.headers) assert.ok(!v.includes(REAL));
  assert.ok(!logs.includes(REAL), logs);
  assert.match(logs, /app_places/);
});

await test("a photo streams through; autocomplete without a mask; details by ?fields=", async () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const p = places((url) => (url.includes("/media") ? new Response(png, { headers: { "content-type": "image/png" } }) : Response.json({ suggestions: [] })));
  const photo = await p.call(`https://places.googleapis.com/v1/places/ChIJ1/photos/AXCi/media?maxWidthPx=400&key=${APP_PLACES_KEY}`);
  assert.equal(photo.status, 200);
  assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), png);
  assert.equal(new URL(p.sent[0].url).searchParams.get("maxWidthPx"), "400");
  assert.equal(new URL(p.sent[0].url).searchParams.get("key"), null);
  assert.equal((await p.call("https://places.googleapis.com/v1/places:autocomplete", { method: "POST", headers: { "x-goog-api-key": APP_PLACES_KEY }, body: JSON.stringify({ input: "bak" }) })).status, 200);
  assert.equal((await p.call(`https://places.googleapis.com/v1/places/ChIJ1?fields=id,displayName&languageCode=nl&key=${APP_PLACES_KEY}`)).status, 200);
  assert.deepEqual(p.settled.map((s) => s.sku), ["Place Details Photos", "Autocomplete Requests", "Place Details Pro"]);
  // Google gets the priced mask as its only mask: the header, no ?fields=
  const details = new URL(p.sent[2].url);
  assert.equal(details.searchParams.get("fields"), null);
  assert.equal(details.searchParams.get("languageCode"), "nl");
  assert.equal(p.sent[2].headers.get("x-goog-fieldmask"), "id,displayName");
});

// ---------- the company: "places", the card, the minute, the budget ----------

const SHOP = "export default { fetch: async (r, env) => Response.json({ key: env.GOOGLE_MAPS_API_KEY ?? null }) }";

await test("deploy: \"places\" only with our key set, only for worker apps; the placeholder in its env, the app's own wins", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/shop/index.js", SHOP);
    c.write("apps/shop/openpolsia.json", '{"places": true}');
    const off: any = await c.apps.deploy({ name: "shop" }, "acme");
    assert.match(off.error, /isn't available yet/);
    c.workerEnv.GOOGLE_MAPS_KEY = REAL;
    const d: any = await c.apps.deploy({ name: "shop" }, "acme");
    assert.ok(!d.error, d.error);
    assert.match(d.places, /X-Goog-FieldMask.*place_id.*google-places\.md/);
    assert.ok(!JSON.stringify(d).includes(REAL));
    const got = (name: string) => c.apps.test({ name, path: "/" }, "acme").then((r: any) => JSON.parse(r.body).key);
    assert.equal(await got("shop"), APP_PLACES_KEY);
    c.write("apps/plain/index.js", SHOP);
    assert.ok(!((await c.apps.deploy({ name: "plain" }, "acme")) as any).error);
    assert.equal(await got("plain"), null);
    c.write("apps/own/index.js", SHOP);
    c.write("apps/own/openpolsia.json", '{"places": true, "vars": {"GOOGLE_MAPS_API_KEY": "AIza-mine"}}');
    assert.ok(!((await c.apps.deploy({ name: "own" }, "acme")) as any).error);
    assert.equal(await got("own"), "AIza-mine");
    c.write("apps/stat/index.html", "<h1>x</h1>");
    c.write("apps/stat/openpolsia.json", '{"places": true}');
    assert.match(((await c.apps.deploy({ name: "stat" }, "acme")) as any).error, /only worker apps/);
    c.write("apps/bad/index.js", SHOP);
    c.write("apps/bad/openpolsia.json", '{"places": "yes"}');
    assert.match(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error, /"places" in openpolsia.json is true or false/);
  } finally {
    c.cleanup();
  }
});

/** A company with a live app "shop" ("places") and "plain" (none). */
async function shops() {
  const c = fakeCompany();
  c.workerEnv.GOOGLE_MAPS_KEY = REAL;
  // promote measures the live home page: never Google itself here
  c.apps.pageSpeedFetch = (async () => new Response("not here", { status: 503 })) as any;
  c.write("apps/shop/index.js", SHOP);
  c.write("apps/shop/openpolsia.json", '{"places": true}');
  c.write("apps/plain/index.js", SHOP);
  for (const name of ["shop", "plain"]) assert.ok(!((await c.apps.deploy({ name, goLive: true }, "acme")) as any).error);
  return c;
}

await test("the placeholder works only for its own app: through AppGateway, an app without \"places\" is refused and Google never called", async () => {
  const c = await shops();
  try {
    const { d1 } = fakeD1();
    const google: string[] = [];
    const keep = globalThis.fetch;
    globalThis.fetch = (async (u: any, init: any) => (google.push(new Headers(init?.headers).get("x-goog-api-key") || ""), Response.json({ places: [] }))) as any;
    const env = {
      DB: d1,
      GOOGLE_MAPS_KEY: REAL,
      COMPANY_DO: {
        idFromName: (n: string) => n,
        get: () => ({
          appPlacesHold: (app: string, e: any, id: string, m: number) => c.apps.placesHold(app, e, id, m),
          appPlacesSettle: (app: string, e: any, id: string, m: number, sku: string) => c.apps.placesSettle(app, e, id, m, sku),
          appEdgeReport: async () => ({})
        })
      }
    } as any;
    const gateway = (app: string) => Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "c1", app, tier: "paid", env: "production" }, waitUntil() {} } }) as AppGateway;
    try {
      const mine = await gateway("shop").fetch(new Request(TEXT, search()));
      assert.equal(mine.status, 200);
      const other = await gateway("plain").fetch(new Request(TEXT, search()));
      assert.equal(other.status, 403);
      assert.match((await other.json()).error.message, /"places": true/);
      const geo = await gateway("shop").fetch(new Request(`https://maps.googleapis.com/maps/api/geocode/json?key=${APP_PLACES_KEY}`));
      assert.equal(geo.status, 403);
      assert.deepEqual(google, [REAL], "our key, once");
      // Its own key to Google: a normal fetch, not ours
      const own = await gateway("plain").fetch(new Request(TEXT, search(undefined, { "x-goog-api-key": "AIza-founders-own" })));
      assert.equal(own.status, 200);
      assert.deepEqual(google, [REAL, "AIza-founders-own"]);
    } finally {
      globalThis.fetch = keep;
    }
  } finally {
    c.cleanup();
  }
});

await test("no card: refused; turned off or gone: refused; more than perMinute a minute: refused", async () => {
  const c = await shops();
  try {
    assert.match((await c.apps.placesHold("plain", "production", "p", 0))!, /"places": true/);
    // The account stopped passing the card gate (its deployed app stays)
    (c.apps as any).paidCache = { value: false, at: Date.now(), known: true };
    assert.match((await c.apps.placesHold("shop", "production", "f1", 0))!, /saved card/);
    (c.apps as any).paidCache = { value: true, at: Date.now(), known: true };
    assert.match((await c.apps.placesHold("gone", "production", "g", 0))!, /no longer here/);
    c.sql.exec("UPDATE app SET disabled_at = 'now' WHERE name = 'shop'");
    assert.match((await c.apps.placesHold("shop", "production", "off", 0))!, /turned off/);
    c.sql.exec("UPDATE app SET disabled_at = NULL WHERE name = 'shop'");
    // Calls at once can't pass the minute together
    const at = await Promise.all([...Array(PLACES_LIMITS.perMinute + 15)].map((_, i) => c.apps.placesHold("shop", "production", `m${i}`, 0)));
    assert.equal(at.filter((x) => x === null).length, PLACES_LIMITS.perMinute);
    assert.ok(at.filter((x) => x).every((x) => /a minute/.test(x!)));
    assert.match((await c.apps.placesHold("shop", "production", "over", 0))!, /a minute/);
    assert.equal(await c.apps.placesHold("plain", "production", "x", 0) !== null, true, "another app's minute is its own (and it has no places)");
  } finally {
    c.cleanup();
  }
});

await test("no card through the handler: 402, nothing charged (a company that isn't paid)", async () => {
  // A paid company that stops paying keeps its deployed app: the hold refuses
  const c = await shops();
  try {
    (c.apps as any).paidCache = { value: false, at: Date.now(), known: true };
    const { d1 } = fakeD1();
    const deps: PlacesDeps = { key: REAL, db: d1, fetch: (() => assert.fail("no card")) as any, hold: (id, m) => c.apps.placesHold("shop", "production", id, m), settle: (id, m, sku) => c.apps.placesSettle("shop", "production", id, m, sku) };
    const res = await handleAppPlacesApi(new Request(TEXT, search()), CALLER, deps);
    assert.equal(res.status, 402);
    assert.match(await res.text(), /saved card/);
  } finally {
    c.cleanup();
  }
});

await test("the budget: held, settled at Google's price + 10% once, no second mark-up; appLogs per SKU; appUsage says Google Places", async () => {
  const c = await shops();
  try {
    const cost = async () => (await c.apps.usageStatus(true)).cost;
    const before = await cost();
    assert.equal(await c.apps.placesHold("shop", "production", "h1", 38_500), null);
    assert.equal(await c.apps.placesHold("shop", "production", "h2", 35_200), null);
    await Promise.all([c.apps.placesSettle("shop", "production", "h1", 38_500, "Text Search Enterprise"), c.apps.placesSettle("shop", "production", "h1", 38_500, "Text Search Enterprise")]);
    await c.apps.placesSettle("shop", "production", "h2", 35_200, "Text Search Pro");
    assert.ok(Math.abs((await cost()) - before - 0.0737) < 1e-9, "told twice, counted once");
    assert.equal(markupOf({ total: 1, byMetric: { places_micros: 1 } }, 0, true), 0, "its price holds the 10% already");
    // A hold in a marked-up month: AI's gets the 10% on top, Places' doesn't
    const meter = (c.apps as any).usage;
    meter.markupFrom = 0;
    const month = new Date().toISOString().slice(0, 7);
    const st = { wallet: {}, month, cost: 100, included: 0 } as any;
    assert.ok(Math.abs((c.apps as any).heldCost(st, 1, true) - 1) < 1e-9, "a new Places call: no mark-up on top");
    assert.ok(Math.abs((c.apps as any).heldCost(st, 1) - 1.1) < 1e-9, "a new AI call: + 10%");
    meter.addHold("hp", "shop", 1_000_000, Date.now(), "places_micros");
    assert.ok(Math.abs((c.apps as any).heldCost(st, 0) - 1) < 1e-9, "a Places hold: $1, no more");
    meter.addHold("ha", "shop", 1 / USAGE_PRICES.ai_neurons, Date.now(), "ai_neurons");
    assert.ok(Math.abs((c.apps as any).heldCost(st, 0) - 2.1) < 1e-9, "and an AI hold of $1: $1.10");
    meter.settleHold("hp", 0);
    meter.settleHold("ha", 0);
    const logs: any = c.apps.logs({ app: "shop" });
    assert.deepEqual(logs.googlePlaces.map((r: any) => [r.sku, r.calls]), [["Text Search Enterprise", 1], ["Text Search Pro", 1]]);
    assert.equal(USAGE_METRICS.places_micros, "Google Places");
    const usage: any = await c.apps.usageReport();
    const row = usage.uses.find((u: any) => u.what === "Google Places");
    assert.ok(row, JSON.stringify(usage.uses));
    assert.equal(row.amount, "$0.07");
  } finally {
    c.cleanup();
  }
});

// ---------- PageSpeed Insights ----------

const LAB = {
  lighthouseResult: {
    categories: { performance: { score: 0.63 } },
    audits: {
      "largest-contentful-paint": { numericValue: 4810 },
      "cumulative-layout-shift": { numericValue: 0.031 },
      "total-blocking-time": { numericValue: 420 },
      "render-blocking-resources": { title: "Eliminate render-blocking resources", score: 0.2, details: { type: "opportunity", overallSavingsMs: 1520 } },
      "unused-javascript": { title: "Reduce unused JavaScript", score: 0.4, details: { type: "opportunity", overallSavingsMs: 2300 } },
      "modern-image-formats": { title: "Serve images in [next-gen formats](https://web.dev/x)", score: 0.5, details: { type: "opportunity", overallSavingsMs: 600 } },
      "uses-text-compression": { title: "Enable text compression", score: 0.7, details: { type: "opportunity", overallSavingsMs: 50 } },
      "font-display": { title: "Ensure text remains visible", score: 1, details: { type: "opportunity", overallSavingsMs: 9000 } }
    }
  }
};
const FIELD = {
  ...LAB,
  loadingExperience: { metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 12 }, INTERACTION_TO_NEXT_PAINT: { percentile: 640 } } }
};

await test("PageSpeed's answer: field data when Google has it, else the lab's; the top 3 fixes in plain words", () => {
  const f = parsePageSpeed(FIELD, "https://shop.example/", "2026-12-14T10:00:00.000Z")!;
  assert.equal(f.score, 63);
  assert.match(f.data, /real visitors/);
  assert.equal(f.lcp, "2.1 s (good)");
  assert.equal(f.cls, "0.12 (needs work)");
  assert.equal(f.inp, "640 ms (poor)");
  assert.deepEqual(f.fixFirst, ["Reduce unused JavaScript (about 2.3 s faster)", "Eliminate render-blocking resources (about 1.5 s faster)", "Serve images in next-gen formats (about 0.6 s faster)"]);
  const l = parsePageSpeed(LAB, "https://shop.example/", "2026-12-14T10:00:00.000Z")!;
  assert.match(l.data, /lab/);
  assert.equal(l.lcp, "4.8 s (poor)");
  assert.equal(l.cls, "0.03 (good)");
  assert.match(l.inp!, /no real visitors yet; blocking time in the test 420 ms/);
  assert.equal(parsePageSpeed({ error: {} }, "x", "y"), null);
});

await test("after promoteApp: measured once a day per app in the background, with our key; shown by testApp, promoteApp and getAnalytics; the key never logged", async () => {
  const c = await shops();
  try {
    const asked: string[] = [];
    let answer: () => Response = () => Response.json(FIELD);
    const keys: (string | null)[] = [];
    c.apps.pageSpeedFetch = (async (u: any, init: any) => (asked.push(String(u)), keys.push(new Headers(init?.headers).get("x-goog-api-key")), answer())) as any;
    // (the deploys' promote measured already, and failed: today again)
    c.sql.exec("DELETE FROM mail_quota WHERE kind LIKE 'pagespeed:%'");
    const first = c.apps.pageSpeedLater("shop", "https://shop.example/pricing");
    assert.ok(first);
    assert.equal(c.apps.pageSpeedLater("shop", "https://shop.example/"), null, "once a day");
    await first;
    assert.equal(asked.length, 1);
    const u = new URL(asked[0]);
    assert.equal(u.origin + u.pathname, "https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
    assert.equal(u.searchParams.get("url"), "https://shop.example/");
    assert.equal(u.searchParams.get("strategy"), "mobile");
    assert.equal(u.searchParams.get("key"), null, "never in the address");
    assert.ok(!asked[0].includes(REAL));
    assert.deepEqual(keys, [REAL], "in its header");
    const shown: any = await c.apps.test({ name: "shop", path: "/" }, "acme");
    assert.equal(shown.pageSpeed.score, 63);
    assert.equal(shown.pageSpeed.inp, "640 ms (poor)");
    assert.ok(!JSON.stringify(shown).includes(REAL));
    // promoteApp shows the last one (today's run was used)
    c.write("apps/shop/index.js", SHOP + "\n// v2");
    assert.ok(!((await c.apps.deploy({ name: "shop" }, "acme")) as any).error);
    const promoted: any = c.apps.promote("shop", "acme");
    assert.equal(promoted.pageSpeed.score, 63);
    assert.equal(asked.length, 1, asked.join("\n") + JSON.stringify([...c.sql.exec("SELECT * FROM mail_quota WHERE kind LIKE 'pagespeed:%'")]));
    // getAnalytics (production)
    ensureAnalytics(c.sql);
    const tools: any = companyInfoTools({ sql: c.sql, apps: c.apps, companyId: "c1" } as any);
    const a = await tools.getAnalytics.execute({ app: "shop", range: "7d", env: "production" }, {} as any);
    assert.equal(a.pageSpeed.lcp, "2.1 s (good)");
    assert.deepEqual(a.pageSpeed.fixFirst.length, 3);
    const none = await tools.getAnalytics.execute({ app: "plain", range: "7d", env: "production" }, {} as any);
    assert.equal(none.pageSpeed, undefined);
    // A failure: logged without the address (it holds the key); another app tomorrow's
    answer = () => new Response("no", { status: 500 });
    const { logs } = await captured(async () => void (await c.apps.pageSpeedLater("plain", "https://plain.example/")));
    assert.match(logs, /pagespeed_failed/);
    assert.ok(!logs.includes(REAL));
    assert.equal(c.apps.pageSpeedOf("plain"), null);
    // Without our key: nothing runs
    c.workerEnv.GOOGLE_MAPS_KEY = undefined;
    c.sql.exec("DELETE FROM mail_quota WHERE kind LIKE 'pagespeed:%'");
    assert.equal(c.apps.pageSpeedLater("shop", "https://shop.example/"), null);
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
