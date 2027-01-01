// Checks for the move of company content to openpolsia.app (src/hosts.ts):
// node scripts/check.mjs sites. The real worker (src/worker.ts) with a fake
// D1 that records its queries: company hosts on openpolsia.com serve
// nothing (404, no lookup), the platform hosts still work, openpolsia.app
// serves companies and its bare name goes to openpolsia.com; company email
// on openpolsia.app only; slugs as host name labels (slugs.ts) and
// migration 0037 that rewrites the old ones, run on Node's SQLite.
// Firmkit (brand.ts): firmkit.ai (and the former firmkit.cc) a platform domain and firmkit.cloud an
// apps domain like openpolsia.app; brandText's rewrite and what it leaves.
import { CHATGPT_LISTING } from "../src/platform/pages/site-kit";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import {
  PLATFORM_DOMAIN,
  PLATFORM_DOMAINS,
  SITES_DOMAIN,
  SITES_DOMAINS,
  companyAddress,
  isOpenPolsiaHost,
  isPlatformApex,
  isSitesApex,
  onPlatformDomain,
  onSitesDomain,
  siteHostOf,
  siteLabel,
  slugOfCompanyAddress
} from "../src/platform/hosts";
import { platformAppUrl, websiteAddress } from "../src/capabilities/hosting/app-address";
import { BRANDS, DEFAULT_BRAND, OURS, OUR_COMPANY_ID, OUR_COMPANY_SLUG, namesCompany, appsBrandOf, brandJson, brandOf, brandOfHost, brandText, brandMail, brandSiteHost, formerSiteBrandOf, siteBrandOf } from "../src/platform/brand";
import { parseAppHost, outboundBlockReason } from "../src/capabilities/hosting/apps";
import { CLIENT_GUIDES, GUIDE_PAGES, SITE_PATHS, sitemapXml } from "../src/platform/pages/guides";
import { SITE_INDEXNOW_KEY, SITE_INDEXNOW_PATH } from "../src/platform/site-seo";
import { refreshSitePages, sitePageDays } from "../src/platform/site-pages";
import { connectDomain, isPlatformHost, normalizeHostname } from "../src/capabilities/domains/domains";
import { assignSubdomain, zoneOf } from "../src/capabilities/domains/domain-wildcard";
import { hostBlockReason } from "../src/platform/net-guard";
import { parseReposHost } from "../src/capabilities/git/repos-host";
import { mailIdentity } from "../src/capabilities/email/mail";
import { HOST_LABEL_MAX, MAX_NEW_APP_NAME_LENGTH, MAX_SLUG_LENGTH, RESERVED_SLUGS, isReservedSlug, isValidSlug, newCompanySlug, previewLabelLength, toSlug } from "../src/platform/slugs";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 6).join("\n  "));
  }
}

// ---------- A fake D1 that records every query ----------

interface Query {
  sql: string;
  args: unknown[];
}
function fakeDb(companies: { id: string; slug: string; brand?: string | null; inactive?: number }[], domains: Record<string, unknown>[] = []) {
  const queries: Query[] = [];
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => {
      queries.push({ sql, args });
      if (/FROM (agent_trial|custom_domain)/.test(sql)) return null;
      if (/FROM "company" WHERE slug = \?/.test(sql)) return companies.find((c) => c.slug === args[0]) || null;
      if (/FROM "company" WHERE id = \?/.test(sql)) return companies.find((c) => c.id === args[0]) || null;
      return null;
    },
    all: async () => {
      queries.push({ sql, args });
      if (/FROM custom_domain WHERE company_id = \?/.test(sql)) return { results: domains.filter((d) => d.company_id === args[0]) };
      return { results: [] };
    },
    run: async () => {
      queries.push({ sql, args });
      return { success: true, meta: {} };
    }
  });
  return { queries, db: { prepare: (sql: string) => stmt(sql), batch: async () => [] } };
}

/** A page without its addresses for search engines, which name openpolsia.com
 *  on every host (site-seo.ts SEO_HOME): the canonical and hreflang links,
 *  og:url, JSON-LD urls. Any other mention of OpenPolsia is left in. */
const withoutSeoTags = (html: string) => html.replace(/<link rel="canonical" href="https:\/\/openpolsia\.com[^"]*" \/>|<link rel="alternate" hreflang="[^"]+" href="https:\/\/openpolsia\.com[^"]*" \/>|<meta property="og:url" content="https:\/\/openpolsia\.com[^"]*" \/>|"(?:url|@id|item|mainEntityOfPage)":"https:\/\/openpolsia\.com[^"]*"/g, "");

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
function envWith(db: ReturnType<typeof fakeDb>) {
  return { DB: db.db, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "x".repeat(32) } as any;
}
const get = (env: any, url: string, init?: RequestInit) => worker.fetch(new Request(url, { redirect: "manual", ...init }), env, ctx);
const companyLookups = (q: Query[]) => q.filter((x) => /FROM "company"/.test(x.sql));

// ---------- The two domains ----------

await test("the database overloaded: a 503 (a page, or JSON for a client), never a 404, a 401 or an unclaimed trial's site; a bug still throws", async () => {
  const overloaded = () => {
    throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
  };
  const { db } = fakeDb([{ id: "t1", slug: "trialco" }]);
  const prepare = db.prepare;
  const failing = (re: RegExp) => ({ DB: { ...db, prepare: (sql: string) => (re.test(sql) ? { bind: () => ({ first: async () => overloaded(), all: async () => overloaded(), run: async () => overloaded() }) } : prepare(sql)) } });
  const html = { headers: { accept: "text/html" } };
  for (const url of ["https://down1.openpolsia.app/", "https://shop--down2.openpolsia.app/", "https://www.down3.example/"]) {
    const res = await get(failing(/./), url, html);
    assert.equal(res.status, 503, url);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(await res.text(), /Temporarily unavailable/);
  }
  // Only the trial lookup fails: its website isn't served on a guess
  assert.equal((await get(failing(/FROM agent_trial/), "https://trialco.openpolsia.app/", html)).status, 503);
  const mcp = await get(failing(/./), "https://openpolsia.com/mcp", { method: "POST", headers: { authorization: "Bearer opat_x", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  assert.equal(mcp.status, 503, "not a 401: the client would sign in again");
  assert.match(((await mcp.json()) as any).error, /try again/);
  const importing = { DB: { ...db, prepare: () => { throw new Error("D1_ERROR: Currently processing a long-running import."); } } };
  assert.equal((await get(importing, "https://down5.openpolsia.app/", html)).status, 503, "while a migration file runs");
  const wrong = { DB: { ...db, prepare: () => { throw new Error("D1_ERROR: no such column: nope: SQLITE_ERROR"); } } };
  await assert.rejects(() => get(wrong, "https://down4.openpolsia.app/", html), /no such column/);
});

await test("one value per domain: openpolsia.com is the platform, openpolsia.app the companies'", () => {
  assert.equal(PLATFORM_DOMAIN, "openpolsia.com");
  assert.equal(SITES_DOMAIN, "openpolsia.app");
  assert.equal(siteHostOf("acme"), "acme.openpolsia.app");
  assert.equal(platformAppUrl("site", "acme", "production"), "https://acme.openpolsia.app");
  assert.equal(platformAppUrl("shop", "my-shop", "production"), "https://shop--my-shop.openpolsia.app");
  assert.equal(platformAppUrl("shop", "acme", "preview", "tok12345"), "https://shop--preview-tok12345--acme.openpolsia.app");
  assert.equal(websiteAddress("acme", {}), "https://acme.openpolsia.app");
  assert.ok(onPlatformDomain("openpolsia.com") && onPlatformDomain("acme.openpolsia.com") && !onPlatformDomain("acme.openpolsia.app") && !onPlatformDomain("xopenpolsia.com"));
  assert.ok(onSitesDomain("openpolsia.app") && onSitesDomain("acme.openpolsia.app") && onSitesDomain("ACME.openpolsia.app.") && !onSitesDomain("openpolsia.apple.com") && !onSitesDomain("acme.openpolsia.com"));
  assert.ok(isSitesApex("openpolsia.app") && isSitesApex("www.openpolsia.app") && !isSitesApex("acme.openpolsia.app"));
  assert.equal(siteLabel("acme.openpolsia.app"), "acme");
  assert.equal(siteLabel("shop--acme.openpolsia.app"), "shop--acme");
  assert.equal(siteLabel("acme.localhost.localhost"), "acme");
  for (const h of ["acme.openpolsia.com", "a.b.openpolsia.app", "openpolsia.app", "acme.openpolsia.app.evil.com", "acme.example.com"]) assert.equal(siteLabel(h), null, h);
});

await test("app hosts exist on openpolsia.app only, with hyphenated slugs and never '--' inside a slug", () => {
  assert.deepEqual(parseAppHost("shop--acme.openpolsia.app"), { app: "shop", slug: "acme", env: "production" });
  assert.deepEqual(parseAppHost("shop--my-shop.openpolsia.app"), { app: "shop", slug: "my-shop", env: "production" });
  assert.deepEqual(parseAppHost("shop--preview-abcdefgh12--my-shop.openpolsia.app"), { app: "shop", slug: "my-shop", env: "preview", token: "abcdefgh12" });
  assert.deepEqual(parseAppHost("site--acme.localhost.localhost"), { app: "site", slug: "acme", env: "production" });
  for (const h of [
    "shop--acme.openpolsia.com",
    "shop--preview-abcdefgh12--acme.openpolsia.com",
    "shop--acme_co.openpolsia.app",
    "shop---acme.openpolsia.app",
    "shop--acme-.openpolsia.app",
    "shop--a--b.openpolsia.app",
    "shop--preview-abc--acme.openpolsia.app"
  ]) assert.equal(parseAppHost(h), null, h);
});

await test("own domains, outbound fetches and the AI's curl: openpolsia.app is OpenPolsia's too", () => {
  const env = { BETTER_AUTH_URL: "https://openpolsia.com" } as any;
  for (const h of ["openpolsia.app", "acme.openpolsia.app", "openpolsia.com", "acme.openpolsia.com"]) {
    assert.equal(isPlatformHost(h, env), true, h);
    assert.ok(hostBlockReason(h), h);
    assert.ok(outboundBlockReason(`https://${h}/`), h);
  }
  assert.equal(isPlatformHost("www.mybusiness.example", env), false);
  assert.match(String((normalizeHostname("acme.openpolsia.app") as any).error), /already runs on openpolsia\.app/);
  assert.match(String((normalizeHostname("www.openpolsia.com") as any).error), /OpenPolsia's own domain/);
  assert.deepEqual(normalizeHostname("www.mybusiness.nl"), { hostname: "www.mybusiness.nl" });
  // "_": only for routing a visitor's host (edge-forward.ts); never on our own domains, in the TLD or as an IP
  assert.ok("error" in normalizeHostname("a_b.mybusiness.nl"), "a name a founder registers stays strict");
  assert.deepEqual(normalizeHostname("A_B.mybusiness.nl", { underscore: true }), { hostname: "a_b.mybusiness.nl" });
  for (const h of ["a_b.openpolsia.app", "a_b.openpolsia.com", "a.b_c", "bad host.com", "a..b.com", "-x.com", "a_b.com:80", "1.2.3.4"]) assert.ok("error" in normalizeHostname(h, { underscore: true }), h);
});

await test("openpolsia.app and openpolsia.com can never be a founder's own domain, \"*\" zone or AI-assigned subdomain", async () => {
  const env = { DB: fakeDb([]).db, BETTER_AUTH_URL: "https://openpolsia.com" } as any;
  for (const h of ["openpolsia.app", "www.openpolsia.app", "acme.openpolsia.app", "shop--acme.openpolsia.app", "OpenPolsia.App.", "openpolsia.com", "fallback.openpolsia.com"]) {
    assert.equal(isOpenPolsiaHost(h), true, h);
    assert.ok("error" in normalizeHostname(h), `own domain: ${h}`);
    assert.ok("error" in (await zoneOf(h)), `"*" zone: ${h}`);
    const a = await assignSubdomain(env, "c1", "shop", "production", h);
    assert.equal(a.ok, false, `assignDomain: ${h}`);
    const c = await connectDomain(env, "c1", h, { app: "site", env: "production" });
    assert.equal(c.ok, false, `connect: ${h}`);
  }
  for (const h of ["*.openpolsia.app", "*.openpolsia.com"]) {
    assert.ok("error" in normalizeHostname(h), h);
    assert.ok("error" in (await zoneOf(h)), h);
  }
  assert.equal(isOpenPolsiaHost("openpolsia.apple.com"), false);
  assert.equal(isOpenPolsiaHost("mybusiness.nl"), false);
});

await test("the repos hosts stay on openpolsia.com (OpenPolsia's pages, the owner's cookie)", () => {
  assert.deepEqual(parseReposHost("my-shop-repos.openpolsia.com"), { slug: "my-shop", local: false });
  assert.equal(parseReposHost("acme-repos.openpolsia.app"), null);
});

// ---------- The worker ----------

await test("a company host on openpolsia.com serves nothing: 404, no redirect, not even a lookup", async () => {
  const d = fakeDb([{ id: "c1", slug: "acme" }]);
  const env = envWith(d);
  for (const url of [
    "https://acme.openpolsia.com/",
    "https://acme.openpolsia.com/pricing?ref=x",
    "https://shop--acme.openpolsia.com/",
    "https://site--acme.openpolsia.com/",
    "https://shop--preview-abcdefgh12--acme.openpolsia.com/",
    "https://unknown.openpolsia.com/dashboard",
    "https://fallback.openpolsia.com/"
  ]) {
    for (const method of ["GET", "POST"]) {
      const r = await get(env, url, { method, ...(method === "POST" ? { body: "email=a%40b.c" } : {}) });
      assert.equal(r.status, 404, `${method} ${url}`);
      assert.equal(r.headers.get("location"), null, url);
      assert.equal(await r.text(), "Not found", url);
    }
  }
  assert.equal(companyLookups(d.queries).length, 0, "no company was looked up");
});

await test("openpolsia.app serves the companies: the website, app hosts and their redirects", async () => {
  const fresh = new Date().toISOString();
  const d = fakeDb(
    [{ id: "c1", slug: "acme" }, { id: "c2", slug: "my-shop" }],
    [{ company_id: "c2", hostname: "www.myshop.example", app_name: "site", env: "production", verified_at: fresh, cf_id: "cf", status: "active", ssl_status: "active", updated_at: fresh }]
  );
  const env = envWith(d);
  // Unknown company on the sites domain: the company 404, after a lookup by slug
  let r = await get(env, "https://nobody.openpolsia.app/");
  assert.equal(r.status, 404);
  assert.equal(await r.text(), "Company not found");
  assert.deepEqual(companyLookups(d.queries).at(-1)!.args, ["nobody"]);
  // The website of a company with an active own domain: sent there (so served from here)
  r = await get(env, "https://my-shop.openpolsia.app/menu?x=1");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://www.myshop.example/menu?x=1");
  // site--<slug> is the website: to the subdomain, on openpolsia.app
  r = await get(env, "https://site--acme.openpolsia.app/about?y=2");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://acme.openpolsia.app/about?y=2");
});

await test("openpolsia.app itself goes to openpolsia.com; deeper names are nothing", async () => {
  const d = fakeDb([]);
  const env = envWith(d);
  for (const [url, to] of [
    ["https://openpolsia.app/", "https://openpolsia.com/"],
    ["https://openpolsia.app/pricing?x=1", "https://openpolsia.com/pricing?x=1"],
    ["https://www.openpolsia.app/dashboard", "https://openpolsia.com/dashboard"]
  ]) {
    const r = await get(env, url);
    assert.equal(r.status, 301, url);
    assert.equal(r.headers.get("location"), to, url);
  }
  // Never OpenPolsia's own pages on openpolsia.app
  for (const url of ["https://a.b.openpolsia.app/", "https://x.acme.openpolsia.app/api/auth/session", "https://a.b.openpolsia.app/pricing"]) {
    const r = await get(env, url);
    assert.equal(r.status, 404, url);
    assert.equal(await r.text(), "Not found", url);
  }
});

await test("the platform hosts still work: openpolsia.com, www (301 to it), stripe.openpolsia.com", async () => {
  const d = fakeDb([{ id: "c1", slug: "acme" }]);
  const env = envWith(d);
  let r = await get(env, "https://openpolsia.com/pricing");
  assert.equal(r.status, 200);
  r = await get(env, "https://openpolsia.com/favicon.svg");
  assert.equal(r.status, 200);
  // www goes on to openpolsia.com, path and query kept, so sign-in cookies
  // land on the host Google sends people back to
  r = await get(env, "https://www.openpolsia.com/dashboard?x=1");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://openpolsia.com/dashboard?x=1");
  // a trailing dot goes to the same address without it: 301 for GET, 308 keeps a POST
  r = await get(env, "https://openpolsia.com./pricing?x=1");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://openpolsia.com/pricing?x=1");
  r = await get(env, "https://firmkit.cc./mcp", { method: "POST", body: "{}" });
  assert.equal(r.status, 308);
  assert.equal(r.headers.get("location"), "https://firmkit.cc/mcp");
  r = await get(env, "https://acme.openpolsia.app./");
  assert.equal(r.headers.get("location"), "https://acme.openpolsia.app/");
  // OpenPolsia's Stripe API: refused from the internet, by its own handler (not the 404 above)
  const s = await get(env, "https://stripe.openpolsia.com/v1/products");
  assert.notEqual(await s.clone().text(), "Not found");
  assert.equal(companyLookups(d.queries).length, 0);
});

await test("a repos host under a slug from before migration 0037 sends Git and visitors on (301), path and query kept", async () => {
  const d = fakeDb([{ id: "c2", slug: "operate-ai" }]);
  const db = d.db as any;
  const prepare = db.prepare;
  db.prepare = (sql: string) =>
    /FROM slug_rename/.test(sql) ? { bind: (old: string) => ({ first: async () => (old === "operate_ai" ? { slug: "operate-ai" } : null) }) } : prepare(sql);
  const env = envWith(d);
  let r = await get(env, "https://operate_ai-repos.openpolsia.com/site.git/info/refs?service=git-upload-pack");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://operate-ai-repos.openpolsia.com/site.git/info/refs?service=git-upload-pack");
  r = await get(env, "https://gone_co-repos.openpolsia.com/");
  assert.equal(r.status, 404, "no rename: nothing there");
});

await test("the dashboard API refuses writes started on a company site (openpolsia.app is another site)", async () => {
  const env = envWith(fakeDb([]));
  for (const headers of [{ "sec-fetch-site": "cross-site", origin: "https://acme.openpolsia.app" }, { origin: "https://acme.openpolsia.app" }, { "sec-fetch-site": "same-site" }]) {
    const r = await get(env, "https://openpolsia.com/api/company/c1/stripe/onboard", { method: "POST", headers, body: "{}" });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
});

// ---------- Email ----------

await test("company email: <slug>@openpolsia.app only; openpolsia.com company addresses receive nothing", async () => {
  assert.equal(companyAddress("my-shop"), "my-shop@openpolsia.app");
  assert.equal(slugOfCompanyAddress("My-Shop@OpenPolsia.app"), "my-shop");
  for (const a of ["acme@openpolsia.com", "acme@x.openpolsia.app", "acme@openpolsia.app.evil.com", "@openpolsia.app", "openpolsia.app"]) assert.equal(slugOfCompanyAddress(a), null, a);
  assert.deepEqual(mailIdentity("acme", null), { address: "acme@openpolsia.app", replyTo: null });
  assert.deepEqual(mailIdentity("acme", { domain: "acme.com", local_part: "hi", status: "verified", receiving: 0 }), { address: "hi@acme.com", replyTo: "acme@openpolsia.app" });

  const d = fakeDb([]);
  const env = envWith(d);
  const message = (to: string) => {
    const m = { to, from: "x@example.org", rejected: "" as string, setReject(r: string) { m.rejected = r; } };
    return m;
  };
  // An old address: refused, nothing forwarded, the bounce names the new one
  const old = message("acme@openpolsia.com");
  await worker.email(old as any, env);
  assert.equal(old.rejected, "Unknown recipient", "no such company");
  const moved = fakeDb([{ id: "c1", slug: "acme" }, { id: "c2", slug: "operate-ai" }]);
  const renamed = { c2: "operate_ai" } as Record<string, string>;
  const movedDb = moved.db as any;
  const prepare = movedDb.prepare;
  movedDb.prepare = (sql: string) =>
    /FROM slug_rename/.test(sql)
      ? { bind: (old: string) => ({ first: async () => { const id = Object.keys(renamed).find((k) => renamed[k] === old); return id ? { slug: "operate-ai" } : null; } }) }
      : prepare(sql);
  const movedEnv = envWith(moved);
  for (const [to, now] of [["acme@openpolsia.com", "acme@openpolsia.app"], ["Operate_AI@openpolsia.com", "operate-ai@openpolsia.app"]]) {
    const m = message(to);
    await worker.email(m as any, movedEnv);
    assert.equal(m.rejected, `This address has moved. Please write to ${now}`, to);
  }
  const stranger = message("someone@openpolsia.com");
  await worker.email(stranger as any, movedEnv);
  assert.equal(stranger.rejected, "Unknown recipient");
  assert.equal(companyLookups(d.queries).length, 1, "the old address was looked up only for the bounce text");
  const unknown = message("nobody@openpolsia.app");
  await worker.email(unknown as any, env);
  assert.equal(unknown.rejected, "Unknown recipient");
  assert.deepEqual(companyLookups(d.queries).at(-1)!.args, ["nobody"], "an openpolsia.app address is");
});

// ---------- Firmkit: the second brand (brand.ts) ----------

await test("Firmkit's domains: firmkit.ai (and the former firmkit.cc) a platform domain, firmkit.cloud an apps domain; addresses on the company's apps domain", () => {
  assert.deepEqual(PLATFORM_DOMAINS, ["openpolsia.com", "firmkit.ai", "firmkit.cc"]);
  assert.ok(onPlatformDomain("firmkit.ai") && onPlatformDomain("www.firmkit.ai") && isPlatformApex("firmkit.ai") && !isPlatformApex("www.firmkit.ai") && !isPlatformApex("acme.firmkit.ai"));
  assert.deepEqual(SITES_DOMAINS, ["openpolsia.app", "firmkit.cloud"]);
  assert.ok(onPlatformDomain("firmkit.cc") && onPlatformDomain("www.firmkit.cc") && !onPlatformDomain("firmkit.cloud") && !onPlatformDomain("xfirmkit.cc"));
  assert.ok(isPlatformApex("firmkit.cc") && isPlatformApex("openpolsia.com") && !isPlatformApex("www.firmkit.cc") && !isPlatformApex("acme.firmkit.cc"));
  assert.ok(onSitesDomain("acme.firmkit.cloud") && onSitesDomain("firmkit.cloud") && !onSitesDomain("firmkit.cloudy.com"));
  assert.ok(isSitesApex("firmkit.cloud") && isSitesApex("www.firmkit.cloud") && !isSitesApex("acme.firmkit.cloud"));
  assert.equal(siteLabel("acme.firmkit.cloud"), "acme");
  assert.equal(siteLabel("shop--acme.firmkit.cloud"), "shop--acme");
  for (const h of ["acme.firmkit.cc", "a.b.firmkit.cloud", "firmkit.cloud", "acme.firmkit.cloud.evil.com"]) assert.equal(siteLabel(h), null, h);
  assert.deepEqual(parseAppHost("shop--preview-abcdefgh12--my-shop.firmkit.cloud"), { app: "shop", slug: "my-shop", env: "preview", token: "abcdefgh12" });
  assert.equal(parseAppHost("shop--acme.firmkit.cc"), null);
  assert.equal(siteHostOf("acme", "firmkit.cloud"), "acme.firmkit.cloud");
  assert.equal(platformAppUrl("shop", "acme", "preview", "tok12345", "firmkit.cloud"), "https://shop--preview-tok12345--acme.firmkit.cloud");
  assert.equal(websiteAddress("acme", {}, "firmkit.cloud"), "https://acme.firmkit.cloud");
  assert.equal(websiteAddress("acme", { site: { production: "acme.example" } } as any, "firmkit.cloud"), "https://acme.example", "an active own domain first");
  // Email: every company receives on both brands' addresses; a Firmkit company's is on firmkit.cloud
  assert.equal(slugOfCompanyAddress("Acme@FirmKit.cloud"), "acme");
  for (const a of ["acme@firmkit.cc", "acme@x.firmkit.cloud", "acme@firmkit.cloud.evil.com", "@firmkit.cloud"]) assert.equal(slugOfCompanyAddress(a), null, a);
  assert.equal(companyAddress("acme", BRANDS.firmkit), "acme@firmkit.cloud");
  assert.deepEqual(mailIdentity("acme", null, BRANDS.firmkit), { address: "acme@firmkit.cloud", replyTo: null });
  // Brands by host; stored brands
  assert.equal(siteBrandOf("firmkit.cc")?.id, "firmkit");
  assert.equal(siteBrandOf("FIRMKIT.CC."), BRANDS.firmkit);
  assert.equal(siteBrandOf("www.firmkit.cc"), null);
  assert.equal(siteBrandOf("firmkit.ai"), BRANDS.firmkit);
  assert.equal(siteBrandOf("www.firmkit.ai"), null);
  assert.equal(BRANDS.firmkit.siteDomain, "firmkit.ai", "the canonical site");
  // The former site: still Firmkit's, its own host where a host is bound (OAuth, sign-in)
  assert.equal(brandSiteHost("FIRMKIT.CC."), "firmkit.cc");
  assert.equal(brandSiteHost("firmkit.ai"), "firmkit.ai");
  assert.equal(brandSiteHost("openpolsia.com"), "openpolsia.com");
  for (const h of ["www.firmkit.cc", "acme.firmkit.cloud", "evil.example"]) assert.equal(brandSiteHost(h), null, h);
  assert.equal(formerSiteBrandOf("firmkit.cc"), BRANDS.firmkit);
  for (const h of ["firmkit.ai", "openpolsia.com", "www.firmkit.cc"]) assert.equal(formerSiteBrandOf(h), null, h);
  // Platform mail stays on the domain verified at Resend
  assert.equal(brandMail(BRANDS.firmkit).platformFrom, "noreply@firmkit.ai");
  assert.equal(brandMail(BRANDS.openpolsia).platformFrom, "noreply@openpolsia.com");
  assert.equal(siteBrandOf("openpolsia.com")?.id, "openpolsia");
  assert.equal(brandOfHost("localhost"), DEFAULT_BRAND);
  assert.equal(appsBrandOf("shop--acme.firmkit.cloud")?.id, "firmkit");
  assert.equal(brandOf(null), DEFAULT_BRAND);
  assert.equal(brandOf("firmkit"), BRANDS.firmkit);
  assert.equal(brandOf("toString"), DEFAULT_BRAND);
});

await test("brandText: OpenPolsia's texts unchanged; in Firmkit the name, site, apps domain and company addresses, never noreply@, fallback., repos, stripe. or internal names", () => {
  const text =
    "Open Polsia and OpenPolsia's site https://openpolsia.com/dashboard, (openpolsia.com). Add: connectorName=Open%20Polsia&connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp. " +
    "Apps: acme.openpolsia.app, <em>name</em>.openpolsia.app, shop--acme.openpolsia.app, the openpolsia.app address. " +
    "Mail: acme@openpolsia.app, <slug>@openpolsia.app. " +
    "Kept: noreply@openpolsia.com, fallback.openpolsia.com, acme-repos.openpolsia.com, stripe.openpolsia.com, openpolsia.json, x-openpolsia-busy, ui://openpolsia/overview.html, __openpolsia.js, _openpolsia_backups, github.com/janwilmake/openpolsia, openpolsia.company, a@openpolsia.application.";
  assert.equal(brandText(text, BRANDS.openpolsia), text);
  assert.equal(
    brandText(text, BRANDS.firmkit),
    "Firmkit and Firmkit's site https://firmkit.ai/dashboard, (firmkit.ai). Add: connectorName=Firmkit&connectorUrl=https%3A%2F%2Ffirmkit.ai%2Fmcp. " +
      "Apps: acme.firmkit.cloud, <em>name</em>.firmkit.cloud, shop--acme.firmkit.cloud, the firmkit.cloud address. " +
      "Mail: acme@firmkit.cloud, <slug>@firmkit.cloud. " +
      "Kept: noreply@openpolsia.com, fallback.openpolsia.com, acme-repos.openpolsia.com, stripe.openpolsia.com, openpolsia.json, x-openpolsia-busy, ui://openpolsia/overview.html, __openpolsia.js, _openpolsia_backups, github.com/janwilmake/openpolsia, openpolsia.company, a@openpolsia.application."
  );
  // Safe inside JSON
  const v = { a: 'say "OpenPolsia"', b: ["https://openpolsia.com/mcp"], n: 1 };
  assert.deepEqual(brandJson(v, BRANDS.firmkit), { a: 'say "Firmkit"', b: ["https://firmkit.ai/mcp"], n: 1 });
  assert.equal(brandJson(v, BRANDS.openpolsia), v);
});

await test("the worker on Firmkit's hosts: firmkit.cloud serves the companies like openpolsia.app; its bare name and www.firmkit.ai go to firmkit.ai, www.firmkit.cc to firmkit.cc; other firmkit.ai and firmkit.cc names are nothing", async () => {
  const fresh = new Date().toISOString();
  const d = fakeDb(
    [{ id: "c1", slug: "acme" }, { id: "c2", slug: "my-shop" }],
    [{ company_id: "c2", hostname: "www.myshop.example", app_name: "site", env: "production", verified_at: fresh, cf_id: "cf", status: "active", ssl_status: "active", updated_at: fresh }]
  );
  const env = envWith(d);
  let r = await get(env, "https://nobody.firmkit.cloud/");
  assert.equal(r.status, 404);
  assert.equal(await r.text(), "Company not found");
  assert.deepEqual(companyLookups(d.queries).at(-1)!.args, ["nobody"]);
  r = await get(env, "https://my-shop.firmkit.cloud/menu?x=1");
  assert.equal(r.status, 301, "an active own domain: sent there from either apps domain");
  assert.equal(r.headers.get("location"), "https://www.myshop.example/menu?x=1");
  // site--<slug>: to the subdomain on the apps domain it was asked on
  r = await get(env, "https://site--acme.firmkit.cloud/about?y=2");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://acme.firmkit.cloud/about?y=2");
  r = await get(env, "https://site--acme.openpolsia.app/about?y=2");
  assert.equal(r.headers.get("location"), "https://acme.openpolsia.app/about?y=2", "openpolsia.app as before");
  for (const [url, to] of [
    ["https://firmkit.cloud/", "https://firmkit.ai/"],
    ["https://www.firmkit.cloud/pricing?x=1", "https://firmkit.ai/pricing?x=1"],
    ["https://www.firmkit.ai/dashboard?x=1", "https://firmkit.ai/dashboard?x=1"],
    // www of the former site: to the former site itself (which keeps /mcp, OAuth and the callbacks)
    ["https://www.firmkit.cc/dashboard?x=1", "https://firmkit.cc/dashboard?x=1"],
    ["https://www.firmkit.cc/mcp", "https://firmkit.cc/mcp"],
    ["https://www.firmkit.cc/oauth/authorize?client_id=x", "https://firmkit.cc/oauth/authorize?client_id=x"],
    ["https://www.firmkit.cc/api/auth/callback/google?code=x", "https://firmkit.cc/api/auth/callback/google?code=x"],
    ["https://openpolsia.app/", "https://openpolsia.com/"]
  ]) {
    r = await get(env, url);
    assert.equal(r.status, 301, url);
    assert.equal(r.headers.get("location"), to, url);
  }
  const before = companyLookups(d.queries).length;
  for (const url of ["https://acme.firmkit.ai/", "https://acme.firmkit.cc/", "https://shop--acme.firmkit.cc/", "https://a.b.firmkit.cloud/"]) {
    r = await get(env, url);
    assert.equal(r.status, 404, url);
  }
  assert.equal(companyLookups(d.queries).length, before, "no company host on firmkit.ai or firmkit.cc");
  // firmkit.ai is a site of its own: its pages, in Firmkit
  // The landing page (with its shared parts, pages/landing.ts) in Firmkit
  r = await get(env, "https://firmkit.ai/");
  assert.equal(r.status, 200);
  const home = await r.text();
  assert.ok(home.includes('<form class="join" method="post" action="/waitlist"'), "the field (pages/join.ts)");
  // openpolsia.com only in its addresses for search engines (site-seo.ts)
  assert.doesNotMatch(withoutSeoTags(home), /Open ?Polsia|openpolsia\.com|(?<!@)openpolsia\.app/);
  assert.ok(home.includes('<link rel="canonical" href="https://openpolsia.com/" />'));
  r = await get(env, "https://firmkit.ai/pricing");
  assert.equal(r.status, 200);
  const pricing = await r.text();
  assert.match(pricing, /<title>Pricing — Firmkit<\/title>/);
  assert.doesNotMatch(pricing, /openpolsia\.app/);
  assert.doesNotMatch(pricing, /Open ?Polsia/);
  assert.equal((await get(env, "https://firmkit.ai/favicon.svg")).status, 200);
});

await test("the former site firmkit.cc: a browser's pages 301 to firmkit.ai (path and query kept); what clients hold stays (MCP, OAuth and its issuer, sign-in callbacks, API, webhooks, admin, connect links); never a POST", async () => {
  const env = envWith(fakeDb([]));
  const html = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
  for (const path of ["/", "/pricing?x=1&y=2", "/dashboard", "/dashboard/c1?payments=connected", "/blog/a-post", "/docs", "/repo/acme/site", "/sign-in?next=%2Fdashboard", "/sign-in", "/invite/opiv_x", "/mcp-not-really", "/mcp/secret/opsl_x", "/mcp/secret/opsl_x?signin=1", "/sign-in?next=%2Fmcp%2Fsecret%2Fopsl_x"]) {
    const r = await get(env, `https://firmkit.cc${path}`, { headers: html });
    assert.equal(r.status, 301, path);
    assert.equal(r.headers.get("location"), `https://firmkit.ai${path}`, path);
    // It depends on Accept: no cache keeps it
    assert.equal(r.headers.get("cache-control"), "no-store", path);
    assert.equal(r.headers.get("vary"), "Accept", path);
    const head = await get(env, `https://firmkit.cc${path}`, { method: "HEAD", headers: html });
    assert.equal(head.status, 301, `HEAD ${path}`);
  }
  // Kept: the MCP endpoint and its links, OAuth and its metadata, the API
  // (Better Auth's callbacks, webhooks), the admin, the networks' callbacks,
  // the apps' sign-in broker, trials; the sign-in page on its way to OAuth
  for (const path of [
    "/mcp",
    "/mcp?ref=mcp-so",
    "/mcp/approve/opap_x",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource/mcp",
    "/oauth/authorize?client_id=x",
    "/api/auth/callback/google?code=x&state=y",
    "/api/webhooks/stripe",
    "/webhooks/stripe-connect",
    "/admin",
    "/admin/access",
    "/connect/tiktok/callback?code=x",
    "/connect/linkedin/opsc_x",
    "/app-auth/google?x=1",
    "/trial",
    "/sign-in?next=%2Foauth%2Fauthorize%3Fclient_id%3Dx",
    "/sign-in?next=%2Fmcp%2Fapprove%2Fopap_x",
    "/sign-in?next=%2Fconnect%2Flinkedin%2Fopsc_x"
  ]) {
    // (the fake D1 can't answer every handler: a throw is past the redirect, so not one)
    const r = await get(env, `https://firmkit.cc${path}`, { headers: html }).catch(() => null);
    if (!r) continue;
    assert.notEqual(r.status, 301, path);
    if (r.status >= 300 && r.status < 400) assert.ok(!String(r.headers.get("location")).startsWith("https://firmkit.ai"), path);
  }
  // An emailed sign-in link: always firmkit.cc's (its token was minted
  // there; its next is only ever the dashboard and the like, sign-in.ts
  // linkNext), so the session lands where the connector signs in
  for (const path of ["/sign-in/link?token=x&next=%2Fdashboard", "/sign-in/link?token=x&next=%2Faccount", "/sign-in/link?token=x"]) {
    let r: Response | null = null;
    try {
      r = await get(env, `https://firmkit.cc${path}`, { headers: html });
    } catch {
      // the fake D1 threw in the handler: past the redirect, so not one
    }
    if (r) {
      assert.ok(r.status < 300 || r.status >= 400, `${path}: ${r.status}`);
    }
  }
  assert.equal((await get(env, "https://firmkit.cc/sign-in?next=%2Fdashboard", { headers: html })).headers.get("location"), "https://firmkit.ai/sign-in?next=%2Fdashboard", "the sign-in page on its way to the dashboard: on to firmkit.ai");
  // Not a browser's page: git, curl, API and MCP clients, any POST
  for (const [path, init] of [
    ["/", {}],
    ["/repo/acme/site/info/refs?service=git-upload-pack", { headers: { accept: "*/*" } }],
    ["/status.json", { headers: { accept: "application/json" } }],
    ["/pricing", { method: "POST", headers: html, body: "x=1" }]
  ] as [string, RequestInit][]) {
    const r = await get(env, `https://firmkit.cc${path}`, init).catch(() => null);
    if (!r) continue;
    assert.notEqual(r.status, 301, path);
    assert.notEqual(r.status, 308, path);
  }
  // firmkit.cc's OAuth server stays firmkit.cc's (tokens are bound to https://firmkit.cc/mcp); firmkit.ai is its own
  for (const host of ["firmkit.cc", "firmkit.ai"]) {
    const meta = (await (await get(env, `https://${host}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.equal(meta.issuer, `https://${host}`, host);
    assert.equal(meta.token_endpoint, `https://${host}/oauth/token`, host);
    const prm = (await (await get(env, `https://${host}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    assert.equal(prm.resource, `https://${host}/mcp`, host);
    assert.deepEqual(prm.authorization_servers, [`https://${host}`], host);
    assert.equal(prm.resource_name, "Firmkit", host);
  }
  // openpolsia.com: nothing moved
  const op = await get(env, "https://openpolsia.com/pricing", { headers: html });
  assert.equal(op.status, 200);
});

await test("the guides (/agents, /claude, ..., /alternatives/polsia) on both brands: OpenPolsia's on openpolsia.com, Firmkit's on firmkit.ai with its own connector URL", async () => {
  const env = envWith(fakeDb([]));
  assert.ok(Object.keys(GUIDE_PAGES).length >= 10);
  for (const path of Object.keys(GUIDE_PAGES)) {
    let r = await get(env, `https://openpolsia.com${path}`);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get("content-type") || "", /text\/html/);
    assert.match(await r.text(), /<title>[^<]*OpenPolsia[^<]*<\/title>/, path);
    r = await get(env, `https://firmkit.ai${path}`);
    assert.equal(r.status, 200, path);
    const html = await r.text();
    assert.match(html, /<title>[^<]*Firmkit[^<]*<\/title>/, path);
    // Email stays on openpolsia.app for every brand (brand.ts); openpolsia.com
    // only in the addresses for search engines (site-seo.ts)
    assert.doesNotMatch(withoutSeoTags(html), /Open ?Polsia|openpolsia\.com|(?<!@)openpolsia\.app/, path);
  }
  for (const g of CLIENT_GUIDES) {
    const html = await (await get(env, `https://firmkit.ai${g.path}`)).text();
    // (Dots: our listing in ChatGPT, no address of its own)
    if (g.ref === "dots") assert.ok(html.includes(CHATGPT_LISTING.url), g.path);
    else assert.ok(html.includes(`https://firmkit.ai/mcp?ref=${g.ref}`) || html.includes(`https%3A%2F%2Ffirmkit.ai%2Fmcp%3Fref%3D${g.ref}`), g.path);
    // Canonical, og:url and JSON-LD on openpolsia.com (SEO_HOME), the name Firmkit's
    assert.ok(html.includes(`<link rel="canonical" href="https://openpolsia.com${g.path}" />`), g.path);
    assert.ok(html.includes(`<meta property="og:url" content="https://openpolsia.com${g.path}" />`), g.path);
    assert.ok(html.includes(`"url":"https://openpolsia.com${g.path}"`), g.path);
    assert.match(html, /"name":"Firmkit"/, g.path);
  }
});

await test("search engines: every public page on every brand host names its openpolsia.com address (canonical, og:url, JSON-LD), without query", async () => {
  const env = envWith(fakeDb([]));
  const html = { headers: { Accept: "text/html" } };
  for (const host of ["openpolsia.com", "firmkit.ai"]) {
    for (const path of SITE_PATHS) {
      const r = await get(env, `https://${host}${path}?ref=claude&utm_source=x`, html);
      assert.equal(r.status, 200, `${host}${path}`);
      assert.equal(r.headers.get("x-robots-tag"), null, `${host}${path}: indexable`);
      const page = await r.text();
      const canon = [...page.matchAll(/<link rel="canonical" href="([^"]+)"/g)].map((x) => x[1]);
      assert.deepEqual(canon, [`https://openpolsia.com${path}`], `${host}${path}`);
      const og = page.match(/<meta property="og:url" content="([^"]+)"/)?.[1];
      if (og) assert.equal(og, canon[0], `${host}${path}: og:url`);
      for (const [, u] of page.matchAll(/"(?:url|@id|item|mainEntityOfPage)":"(https:\/\/(?:openpolsia\.com|firmkit\.(?:ai|cc))[^"]*)"/g)) assert.ok(u.startsWith("https://openpolsia.com/"), `${host}${path}: ${u}`);
    }
    // /mcp for a browser, with a store's or a guide's ?ref: the landing page, canonical / (not noindex: that would contradict it)
    const r = await get(env, `https://${host}/mcp?ref=claude`, html);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-robots-tag"), null);
    assert.ok((await r.text()).includes('<link rel="canonical" href="https://openpolsia.com/" />'), host);
  }
});

await test("search engines: one address per page (/pricing/, /pricing.html, /index.html redirect), a missing page is a real 404 with noindex", async () => {
  const env = envWith(fakeDb([]));
  const html = { headers: { Accept: "text/html" } };
  for (const [from, to] of [
    ["/pricing/", "/pricing"],
    ["/claude/?x=1", "/claude?x=1"],
    ["/pricing.html", "/pricing"],
    ["/index.html", "/"],
    ["/alternatives/polsia/", "/alternatives/polsia"]
  ]) {
    const r = await get(env, `https://firmkit.ai${from}`, html);
    assert.equal(r.status, 301, from);
    assert.equal(r.headers.get("location"), `https://firmkit.ai${to}`, from);
  }
  for (const path of ["/no-such-page", "/claude/extra", "/blog/no-such-post"]) {
    const r = await get(env, `https://openpolsia.com${path}`, html);
    assert.equal(r.status, 404, path);
  }
});

await test("search engines: the signed-in and private pages say noindex (dashboard, account, admin, sign-in, OAuth, /start)", async () => {
  const env = envWith(fakeDb([]));
  const html = { headers: { Accept: "text/html" } };
  let seen = 0;
  for (const host of ["openpolsia.com", "firmkit.ai"]) {
    for (const path of ["/dashboard", "/account", "/admin", "/sign-in", "/oauth/authorize?client_id=x&redirect_uri=https://x.test/cb&response_type=code", "/start", "/status"]) {
      const r = await get(env, `https://${host}${path}`, html).catch(() => null);
      if (!r || !/text\/html/.test(r.headers.get("content-type") || "")) continue;
      seen++;
      assert.match(r.headers.get("x-robots-tag") || "", /noindex/, `${host}${path} (${r.status})`);
    }
  }
  assert.ok(seen >= 6, `HTML pages checked: ${seen}`);
});

await test("search engines: the IndexNow key file on every brand host; robots.txt and sitemap.xml name openpolsia.com", async () => {
  const env = envWith(fakeDb([]));
  for (const host of ["openpolsia.com", "firmkit.ai"]) {
    const r = await get(env, `https://${host}${SITE_INDEXNOW_PATH}`);
    assert.equal(r.status, 200, host);
    assert.equal(await r.text(), SITE_INDEXNOW_KEY);
    assert.match(r.headers.get("content-type") || "", /text\/plain/);
  }
});

await test("site pages (site-pages.ts): the changed pages get today as lastmod and go to IndexNow once, on openpolsia.com only; nothing changed, nothing sent", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0137_site_page.sql", "utf8"));
  const d1 = {
    prepare: (sql: string) => {
      const s = (args: unknown[]) => ({
        bind: (...a: unknown[]) => s(a),
        all: async () => ({ results: sqlite.prepare(sql).all(...(args as any[])) }),
        run: async () => sqlite.prepare(sql).run(...(args as any[]))
      });
      return s([]);
    },
    batch: async (list: { run: () => Promise<unknown> }[]) => {
      for (const x of list) await x.run();
      return [];
    }
  } as any;
  const env = envWith(fakeDb([]));
  const serve = (request: Request) => worker.fetch(request, env, ctx);
  const posts: any[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(null, { status: 202 });
  }) as any;
  // First run: every page is new
  let sent = await refreshSitePages({ DB: d1 }, serve, { today: "2026-12-14", fetch });
  assert.equal(sent.length, SITE_PATHS.length);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://api.indexnow.org/indexnow");
  assert.equal(posts[0].body.host, "openpolsia.com");
  assert.equal(posts[0].body.key, SITE_INDEXNOW_KEY);
  assert.equal(posts[0].body.keyLocation, `https://openpolsia.com${SITE_INDEXNOW_PATH}`);
  assert.ok(posts[0].body.urlList.every((u: string) => u.startsWith("https://openpolsia.com/")));
  let days = await sitePageDays(d1);
  assert.equal(days["/claude"], "2026-12-14");
  // The next day, nothing changed: nothing sent, lastmod kept
  sent = await refreshSitePages({ DB: d1 }, serve, { today: "2026-12-15", fetch });
  assert.deepEqual(sent, []);
  assert.equal(posts.length, 1);
  // One page changed, one gone from the sitemap: those two, once
  sqlite.prepare(`UPDATE site_page SET hash = 'old' WHERE path = '/pricing'`).run();
  sqlite.prepare(`INSERT INTO site_page (path, hash, lastmod) VALUES ('/gone', 'x', '2026-12-01')`).run();
  sent = await refreshSitePages({ DB: d1 }, serve, { today: "2026-12-16", fetch });
  assert.deepEqual(sent.sort(), ["/gone", "/pricing"]);
  assert.deepEqual(posts[1].body.urlList.sort(), ["https://openpolsia.com/gone", "https://openpolsia.com/pricing"]);
  days = await sitePageDays(d1);
  assert.equal(days["/pricing"], "2026-12-16");
  assert.equal(days["/claude"], "2026-12-14");
  assert.equal(days["/gone"], undefined);
  // The sitemap carries them
  const xml = sitemapXml(days);
  assert.ok(xml.includes("<loc>https://openpolsia.com/pricing</loc><lastmod>2026-12-16</lastmod>"));
});

await test("the brand sites' robots.txt and sitemap.xml: the same on every host, every page on openpolsia.com (SEO_HOME)", async () => {
  const env = envWith(fakeDb([]));
  for (const site of ["openpolsia.com", "firmkit.ai"]) {
    let r = await get(env, `https://${site}/robots.txt`);
    assert.equal(r.status, 200, site);
    assert.match(r.headers.get("content-type") || "", /text\/plain/);
    const robots = await r.text();
    assert.ok(robots.includes("Sitemap: https://openpolsia.com/sitemap.xml"), robots);
    assert.ok(!robots.includes("firmkit"), robots);
    r = await get(env, `https://${site}/sitemap.xml`);
    assert.equal(r.status, 200, site);
    assert.match(r.headers.get("content-type") || "", /application\/xml/);
    const xml = await r.text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1]);
    for (const p of ["/", "/pricing", "/docs", "/terms", "/privacy", ...Object.keys(GUIDE_PAGES)]) assert.ok(locs.includes(`https://openpolsia.com${p}`), `${site}${p}`);
    assert.ok(locs.every((l) => l.startsWith("https://openpolsia.com/")), site);
    assert.equal(locs.length, SITE_PATHS.length);
  }
});

await test("Firmkit's domains are the platform's: never a founder's own domain, \"*\" zone, assigned subdomain, outbound fetch or bash target", async () => {
  const env = { DB: fakeDb([]).db, BETTER_AUTH_URL: "https://openpolsia.com" } as any;
  for (const h of ["firmkit.ai", "www.firmkit.ai", "firmkit.cc", "www.firmkit.cc", "firmkit.cloud", "acme.firmkit.cloud", "shop--acme.firmkit.cloud"]) {
    assert.equal(isOpenPolsiaHost(h), true, h);
    assert.equal(isPlatformHost(h, env), true, h);
    assert.ok(hostBlockReason(h), h);
    assert.ok(outboundBlockReason(`https://${h}/`), h);
    assert.ok("error" in normalizeHostname(h), `own domain: ${h}`);
    assert.ok("error" in (await zoneOf(h)), `"*" zone: ${h}`);
    assert.equal((await assignSubdomain(env, "c1", "shop", "production", h)).ok, false, `assignDomain: ${h}`);
  }
});

await test("the dashboard API on firmkit.cc refuses writes started on a company site (firmkit.cloud is another site)", async () => {
  const env = envWith(fakeDb([]));
  for (const headers of [{ "sec-fetch-site": "cross-site", origin: "https://acme.firmkit.cloud" }, { origin: "https://acme.firmkit.cloud" }, { origin: "https://openpolsia.com" }]) {
    const r = await get(env, "https://firmkit.cc/api/company/c1/stripe/onboard", { method: "POST", headers, body: "{}" });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
});

// ---------- Slugs ----------

await test("slugs are host name labels: single hyphens, no underscore, no '--', no hyphen at the ends", () => {
  for (const s of ["acme", "my-shop", "a1-b2-c3", "x"]) assert.equal(isValidSlug(s), true, s);
  for (const s of ["", "acme_co", "-acme", "acme-", "a--b", "Acme", "a.b", "a b", "x".repeat(20)]) assert.equal(isValidSlug(s), false, s);
  assert.equal(toSlug("Operate_AI"), "operate-ai");
  assert.equal(toSlug("  Joe's --- Pizza!! "), "joe-s-pizza");
  assert.equal(toSlug("abcdefghij-klm", 11), "abcdefghij", "a cut never leaves a hyphen at the end");
  assert.equal(toSlug("___"), "");
  assert.equal(isReservedSlug("no-reply"), true);
  assert.equal(isReservedSlug("No_Reply"), true);
  assert.equal(isReservedSlug("acme"), false);
});

await test("new companies get a hyphenated slug from their name and id", () => {
  const id = "1a2b3c4d-0000-4000-8000-000000000000";
  assert.equal(newCompanySlug("Acme Co.", id), "acme-co-1a2b");
  assert.equal(newCompanySlug("Joe's Super Pizza Place", id), "joe-s-super-1a2b");
  assert.equal(newCompanySlug("!!!", id), "1a2b3c4d-1a2b");
  assert.equal(newCompanySlug("My Company", id), "my-company-1a2b");
  for (const name of ["Acme", "a_b c-d", "x".repeat(40), "  ", "Über Café", "no reply"]) {
    const s = newCompanySlug(name, id);
    assert.ok(isValidSlug(s) && !isReservedSlug(s), `${name} -> ${s}`);
    assert.equal(parseAppHost(`shop--${s}.openpolsia.app`)?.slug, s, "always an app host's slug");
  }
});

await test("migration 0037 rewrites old slugs to hyphens, keeps them unique, and can run again", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, slug TEXT, name TEXT, created_at TEXT)`);
  db.exec(`CREATE UNIQUE INDEX "company_slug_unique" ON "company" ("slug")`);
  const add = db.prepare(`INSERT INTO "company" (id, slug, name, created_at) VALUES (?, ?, ?, ?)`);
  const rows: [string, string, string][] = [
    ["c01", "operate_ai", "2026-01-01"],
    ["c02", "acme_co_1a2b", "2026-01-02"],
    ["c03", "plain", "2026-01-03"],
    // "a_b" and "a__b" both become "a-b": the older one gets it
    ["c04", "a__b", "2026-01-05"],
    ["c05", "a_b", "2026-01-04"],
    // a company that already has the hyphenated slug keeps it
    ["c06", "taken-one", "2026-01-01"],
    ["c07", "taken_one", "2026-01-06"],
    // "x_2" becomes "x-2", which the second "x" would get as a number
    ["c08", "x_", "2026-01-07"],
    ["c09", "_x", "2026-01-08"],
    ["c10", "x_2", "2026-01-09"],
    ["c11", "__", "2026-01-10"],
    ["c12", "pizza_place_", "2026-01-11"],
    // never a reserved slug (RESERVED_SLUGS)
    ["c13", "www_", "2026-01-12"],
    ["c14", "help__", "2026-01-13"],
    // at most 19 characters, cut at a hyphen-free end, numbers included
    ["c15", "a_very_long_slug_name_x", "2026-01-14"],
    ["c16", "abcdefghijklmnopqrs_", "2026-01-15"],
    ["c17", "abcdefghijklmnopqrs__", "2026-01-16"]
  ];
  for (const [id, slug, at] of rows) add.run(id, slug, id, at);
  const sql = readFileSync("migrations/0037_hyphen_slugs.sql", "utf8");
  db.exec(sql);
  const slugs = () => Object.fromEntries((db.prepare(`SELECT id, slug FROM "company" ORDER BY id`).all() as { id: string; slug: string }[]).map((r) => [r.id, r.slug]));
  const after = slugs();
  assert.deepEqual(after, {
    c01: "operate-ai",
    c02: "acme-co-1a2b",
    c03: "plain",
    c04: "a-b-2",
    c05: "a-b",
    c06: "taken-one",
    c07: "taken-one-2",
    c08: "x",
    c09: "x-c09",
    c10: "x-2",
    c11: "co-c11",
    c12: "pizza-place",
    c13: "www-2",
    c14: "help-2",
    c15: "a-very-long-slug-na",
    c16: "abcdefghijklmnopqrs",
    c17: "abcdefghijklmnopq-2"
  });
  for (const s of Object.values(after)) assert.ok(isValidSlug(s), s);
  // old -> new is kept for support
  const log = db.prepare(`SELECT company_id, old_slug, new_slug FROM slug_rename WHERE company_id = 'c01'`).get() as any;
  assert.deepEqual({ ...log }, { company_id: "c01", old_slug: "operate_ai", new_slug: "operate-ai" });
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM slug_rename`).get() as any).n, 15, "only the slugs that needed it");
  // Again: nothing changes
  db.exec(sql);
  assert.deepEqual(slugs(), after);
  // A run that stopped half way left a stale new slug ("plain" is c03's
  // now): the next run works it out again instead of writing it
  add.run("c18", "late_one", "c18", "2026-01-20");
  add.run("c19", "plain_", "c19", "2026-01-21");
  db.exec(`INSERT INTO slug_rename (company_id, old_slug, base, n, new_slug) VALUES ('c18', 'late_one', 'late-one', 0, 'plain'), ('c19', 'plain_', 'plain', 0, 'plain')`);
  db.exec(sql);
  const repaired = slugs();
  assert.equal(repaired.c18, "late-one");
  assert.equal(repaired.c19, "plain-2");
  assert.equal(repaired.c03, "plain");
  for (const s of Object.values(repaired)) assert.ok(isValidSlug(s) && !isReservedSlug(s), s);
  assert.equal(new Set(Object.values(repaired)).size, Object.keys(repaired).length);
});

await test("our own company's id is in one place (brand.ts): the settings that mean it say @ours, which no company can have as its slug or id", () => {
  const vars = JSON.parse(readFileSync("wrangler.json", "utf8")).env.prod.vars;
  // (APP_NEAR lists companies as they are, ours like any other)
  for (const k of ["ADS", "ADS_SHARED_ACCOUNT_COMPANY", "WHATSAPP_TEST_COMPANIES"]) assert.equal(vars[k], OURS, k);
  for (const [k, v] of Object.entries(vars)) if (k !== "APP_NEAR") assert.ok(!String(v).includes(OUR_COMPANY_ID), k);
  for (const f of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (/\.tsx?$/.test(f) && f !== join("platform", "brand.ts")) assert.ok(!readFileSync(join("src", f), "utf8").includes(OUR_COMPANY_ID), f);
  }
  assert.ok(!isValidSlug(OURS) && toSlug(OURS) !== OURS);
  assert.ok(RESERVED_SLUGS.has(OUR_COMPANY_SLUG));
  assert.deepEqual([namesCompany(" @ours ", OUR_COMPANY_ID), namesCompany(OUR_COMPANY_ID, OUR_COMPANY_ID), namesCompany("c1", "c1")], [true, true, true]);
  assert.deepEqual([namesCompany(OURS, "c1"), namesCompany(OURS, OURS), namesCompany("", ""), namesCompany("", "c1"), namesCompany("c1", OUR_COMPANY_ID)], [false, false, false, false, false]);
  // /call goes to a page over https
  assert.equal(new URL(vars.CALL_URL).protocol, "https:");
});

await test("the migration's reserved slugs are all in RESERVED_SLUGS (more came later), and every new slug fits a preview host", () => {
  const sql = readFileSync("migrations/0037_hyphen_slugs.sql", "utf8");
  const list = sql.match(/base IN \(([\s\S]*?)\)/)![1].match(/'([^']+)'/g)!.map((s) => s.slice(1, -1));
  assert.deepEqual(list.filter((s) => !RESERVED_SLUGS.has(s)), []);
  // 15 Dec 2026 (security review D6): both brands, sign-in words, trusted mail addresses
  for (const s of ["firmkit", "openpolsia", "login", "signin", "auth", "oauth", "mcp", "accounts", "account", "admin", "mailer-daemon", "postmaster", "abuse", "dmarc", "noreply", "no-reply", "security", "support", "billing", "help", "www", "api", "mail"]) {
    assert.ok(RESERVED_SLUGS.has(s) && isValidSlug(s), s);
  }
  assert.equal(MAX_SLUG_LENGTH, 19);
  assert.equal(previewLabelLength("x".repeat(MAX_NEW_APP_NAME_LENGTH), "y".repeat(MAX_SLUG_LENGTH)), HOST_LABEL_MAX);
  assert.ok(!isValidSlug("y".repeat(MAX_SLUG_LENGTH + 1)));
});

// ---------- Search engines (app-seo.ts), through the worker ----------

await test("search engines: the host's company says the canonical address (its brand's apps domain) read with the company lookup", async () => {
  const d = fakeDb([
    { id: "s1", slug: "seo-op", brand: null, inactive: 0 },
    { id: "s2", slug: "seo-fk", brand: "firmkit", inactive: 0 }
  ]);
  const env = envWith(d);
  // The company DO as the edge uses it (app-edge.ts EdgeControl): a live
  // static website with two pages
  const rec = (id: string, app: string) => ({
    app,
    env: "production",
    found: true,
    main: app === "site",
    disabled: false,
    previewToken: null,
    tier: "free",
    overLimit: false,
    version: { id: "v1", filesId: "v1", hash: "h", kind: "static", database: false, files: ["index.html", "about.html"], serverModules: [], loaderId: null },
    stamp: "seo-" + id + app
  });
  env.COMPANY_DO = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      appEdgeRecord: async (app: string) => rec(id, app),
      appEdgeFile: async (_: string, path: string) => `<h1>${path}</h1>`,
      appEdgeReport: async () => ({ overLimit: false })
    })
  };
  // An OpenPolsia company on firmkit.cloud: served, and says where it is canonical
  let r = await get(env, "https://seo-op.firmkit.cloud/about?x=1");
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "<h1>about.html</h1>");
  assert.equal(r.headers.get("link"), '<https://seo-op.openpolsia.app/about?x=1>; rel="canonical"');
  assert.ok(companyLookups(d.queries).some((q) => /\bbrand\b/.test(q.sql)), "the brand comes with the company lookup");
  r = await get(env, "https://seo-op.openpolsia.app/robots.txt");
  assert.equal(await r.text(), "User-agent: *\nAllow: /\n\nSitemap: https://seo-op.openpolsia.app/sitemap.xml\n");
  r = await get(env, "https://seo-op.openpolsia.app/");
  assert.equal(r.headers.get("link"), null);
  // A Firmkit company: firmkit.cloud is its address
  r = await get(env, "https://seo-fk.openpolsia.app/");
  assert.equal(r.headers.get("link"), '<https://seo-fk.firmkit.cloud/>; rel="canonical"');
  r = await get(env, "https://shop--seo-fk.openpolsia.app/");
  assert.equal(r.headers.get("link"), '<https://shop--seo-fk.firmkit.cloud/>; rel="canonical"', "app hosts too (resolveAppHost)");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
