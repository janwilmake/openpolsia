// Checks for the audience pages taken down on 24 Dec 2026 (guides.ts
// REMOVED_FOR_PAGES): node scripts/check.mjs removed-pages. The real worker
// (src/worker.ts) with D1 on Node's SQLite, on both brand sites.
// - Each is no page any more (not in GUIDE_PAGES, the sitemap or llms.txt).
// - Each is a 301 (GUIDE_REDIRECTS): /for/agencies to /for/ai-agencies, the
//   others to the home page; the query string goes along.
// - No file in src/, public/, skills/ or blog/ links one, except the
//   redirect table itself (guides.ts). A link is the path as an href, an
//   absolute URL on a brand site, or a quoted path in code.
// - /for/teams and /for/ai-agencies are still there and link each other's
//   neighbours (/for/teams from /for/ai-agencies, /cofounder from it too).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { GUIDE_PAGES, GUIDE_REDIRECTS, REMOVED_FOR_PAGES, SITE_PATHS, llmsTxt, sitemapXml } from "../src/platform/pages/guides";

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
const stmt = (q: string, args: unknown[] = []): any => ({
  bind: (...a: unknown[]) => stmt(q, a),
  first: async () => {
    const r = (main.prepare(q).all(...(args as any[])) as any[])[0];
    return r ? { ...r } : null;
  },
  all: async () => ({ results: (main.prepare(q).all(...(args as any[])) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
  run: async () => {
    main.prepare(q).run(...(args as any[]));
    return { success: true, results: [], meta: {} };
  }
});
const DB = { prepare: (q: string) => stmt(q), batch: async () => [], exec: async (q: string) => main.exec(q) } as unknown as D1Database;
const env: any = { DB, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(url: string): Promise<Response> {
  const res = await worker.fetch(new Request(url, { redirect: "manual", headers: { "cf-connecting-ip": "203.0.113.1" } }), env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("unexpected fetch: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const SITES = ["openpolsia.com", "firmkit.ai"];
const TO = (p: string) => (p === "/for/agencies" ? "/for/ai-agencies" : "/");

await test("the removed pages: no page, not in the sitemap or llms.txt; a 301 each in GUIDE_REDIRECTS", () => {
  assert.equal(REMOVED_FOR_PAGES.length, 8);
  for (const p of REMOVED_FOR_PAGES) {
    assert.ok(!Object.hasOwn(GUIDE_PAGES, p), p);
    assert.ok(!SITE_PATHS.includes(p), p);
    assert.ok(!sitemapXml().includes(`${p}</loc>`), p);
    assert.ok(!llmsTxt("https://openpolsia.com").includes(p), p);
    assert.equal(GUIDE_REDIRECTS[p], TO(p), p);
  }
  // No redirect lands on a removed page (no chains)
  for (const [from, to] of Object.entries(GUIDE_REDIRECTS)) assert.ok(!(REMOVED_FOR_PAGES as readonly string[]).includes(to), `${from} → ${to}`);
});

await test("the removed pages: a 301 on both brands, the query string kept", async () => {
  for (const host of SITES)
    for (const p of REMOVED_FOR_PAGES) {
      const res = await call(`https://${host}${p}?ref=x&utm_source=y`);
      assert.equal(res.status, 301, `${host}${p}`);
      assert.equal(res.headers.get("location"), `https://${host}${TO(p)}?ref=x&utm_source=y`, `${host}${p}`);
    }
});

await test("no file in src/, public/, skills/ or blog/ links a removed page (only the redirect table names them)", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|js|mjs|html|md|txt|json|xml)$/.test(name)) files.push(full);
    }
  };
  for (const d of ["src", "public", "skills", "blog"]) walk(join(ROOT, d));
  const table = join(ROOT, "src/platform/pages/guides.ts");
  const found: string[] = [];
  for (const f of files) {
    if (f === table) continue;
    const text = readFileSync(f, "utf8");
    for (const p of REMOVED_FOR_PAGES) {
      // The path as a link or a string: after a quote, an equals sign, a
      // bracket or a brand's host; not followed by more of a path
      const re = new RegExp(`(["'\`(=]|(openpolsia\\.com|firmkit\\.(ai|cc)))${p.replace(/\//g, "\\/")}(?![a-z0-9-])`, "g");
      if (re.test(text)) found.push(`${relative(ROOT, f)}: ${p}`);
    }
  }
  assert.deepEqual(found, []);
});

await test("/for/teams and /for/ai-agencies stay, on both brands; /for/ai-agencies links /for/teams and /cofounder; /cofounder links both", async () => {
  for (const host of SITES)
    for (const p of ["/for/teams", "/for/ai-agencies", "/cofounder"]) {
      const res = await call(`https://${host}${p}`);
      assert.equal(res.status, 200, `${host}${p}`);
    }
  assert.ok(GUIDE_PAGES["/for/ai-agencies"].includes('href="/for/teams"') && GUIDE_PAGES["/for/ai-agencies"].includes('href="/cofounder"'));
  const cof = GUIDE_PAGES["/cofounder"].split("<main>")[1].split("</main>")[0];
  assert.ok(cof.includes('href="/for/ai-agencies"') && cof.includes('href="/for/teams"'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
