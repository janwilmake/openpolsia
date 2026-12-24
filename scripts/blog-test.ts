// Checks for the blog: node scripts/check.mjs blog. The real worker
// (src/worker.ts) with D1 on Node's SQLite, on both brand sites.
// - /blog lists every post of blog/*.md, newest first, with its date and
//   summary; /blog/ redirects to /blog.
// - /blog/<slug>: the post, its title, meta description, canonical on
//   openpolsia.com (SEO_HOME) on both hosts, Open Graph and Twitter tags, JSON-LD, the "On this page"
//   list, every diagram (an SVG with a title and desc, its arrow heads
//   defined in the same SVG), no leftover {{diagram:...}}, no markdown
//   left unrendered; in the host's brand around it.
// - An unknown post: 404.
// - /blog/feed.xml: well-formed Atom with an entry per post.
// - The sitemap lists /blog and every post; the site footer and the
//   landing page's footer link to /blog.
// - The markdown renderer: escaping, links (only http(s), / and #),
//   tables, lists, code, and a diagram name that doesn't exist throws.
// - Every link in a post to the repo points to a file that exists.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { POSTS } from "../src/platform/pages/blog-posts";
import { renderMarkdown, splitFrontMatter } from "../src/platform/pages/blog-md";
import { diagram, DIAGRAM_NAMES } from "../src/platform/pages/blog-diagrams";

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
async function call(url: string, method = "GET"): Promise<Response> {
  const res = await worker.fetch(new Request(url, { method, redirect: "manual", headers: { "cf-connecting-ip": "203.0.113.1" } }), env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("unexpected fetch: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

const SITES = ["openpolsia.com", "firmkit.ai"];

await test("there is a post, every post has its front matter, newest first", () => {
  assert.ok(POSTS.length >= 1);
  for (const p of POSTS) {
    assert.ok(p.meta.title && p.meta.summary && p.meta.author, p.slug);
    assert.match(p.meta.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(p.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  }
  for (let k = 1; k < POSTS.length; k++) assert.ok(POSTS[k - 1].meta.date >= POSTS[k].meta.date, "newest first");
});

await test("/blog on both brands: every post with its date, summary and link; in the host's brand; /blog/ redirects", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/blog`);
    assert.equal(res.status, 200, host);
    assert.match(res.headers.get("content-type") || "", /^text\/html/);
    const html = await res.text();
    for (const p of POSTS) {
      assert.ok(html.includes(`href="/blog/${p.slug}"`), `${host}: link to ${p.slug}`);
      assert.ok(html.includes(`datetime="${p.meta.date}"`));
    }
    assert.ok(html.includes('<link rel="canonical" href="https://openpolsia.com/blog" />'));
    assert.ok(html.includes('href="/blog/feed.xml"'));
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
    const slash = await call(`https://${host}/blog/`);
    assert.equal(slash.status, 301);
    assert.equal(slash.headers.get("location"), `https://${host}/blog`);
  }
});

await test("/blog/<slug>: title, meta, canonical on openpolsia.com (SEO_HOME) on both hosts, Open Graph, JSON-LD, the list of sections, every diagram rendered", async () => {
  for (const host of SITES) {
    for (const p of POSTS) {
      const res = await call(`https://${host}/blog/${p.slug}`);
      assert.equal(res.status, 200, `${host} ${p.slug}`);
      const html = await res.text();
      const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      assert.ok(html.includes(`<title>${esc(p.meta.title)}</title>`));
      assert.ok(html.includes(`<meta name="description" content="${esc(p.meta.summary)}" />`));
      assert.ok(html.includes(`<link rel="canonical" href="https://openpolsia.com/blog/${p.slug}" />`));
      assert.ok(html.includes(`<meta property="og:url" content="https://openpolsia.com/blog/${p.slug}" />`));
      assert.ok(html.includes('<meta property="og:type" content="article" />'));
      assert.ok(html.includes(`<meta property="article:published_time" content="${p.meta.date}T00:00:00Z" />`));
      assert.ok(html.includes('<meta name="twitter:card" content="summary" />'));
      const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]);
      assert.equal(ld["@graph"][0]["@type"], "BlogPosting");
      assert.equal(ld["@graph"][0].datePublished, p.meta.date);
      if (p.meta.author_url) {
        assert.ok(html.includes(`<a href="${p.meta.author_url}" rel="author noopener"><b>${esc(p.meta.author)}</b></a>`), "the author links to their page");
        assert.equal(ld["@graph"][0].author.url, p.meta.author_url);
        if (p.meta.author_photo) {
          assert.ok(html.includes(`<img src="${p.meta.author_photo}" alt="${esc(p.meta.author)}"`), "the author's photo is shown");
          const photo = await call("https://firmkit.ai" + p.meta.author_photo);
          assert.equal(photo.headers.get("content-type"), "image/png");
        }
        if (p.meta.author_org_url) assert.ok(html.includes(` at <a href="${p.meta.author_org_url}" rel="noopener">${esc(p.meta.author_org)}</a>`), "the role links to the company");
      }
      assert.ok(html.includes('aria-label="On this page"'));
      assert.ok(!html.includes("{{diagram:"), "no diagram left as text");
      assert.ok(!/<p>\s*(#{1,4} |```|\|)/.test(html), "no markdown left unrendered");
      assert.ok(!/\*\*[^*\n]+\*\*/.test(html.replace(/<pre>[\s\S]*?<\/pre>/g, "")), "no **bold** left");
      assert.ok(!/\]\((?:https?:|\/)/.test(html.replace(/<pre>[\s\S]*?<\/pre>/g, "")), "no [text](link) left");
      // Each diagram: an SVG with its title and desc, and its own arrow heads
      const svgs = [...html.matchAll(/<svg class="dg"[\s\S]*?<\/svg>/g)].map((m) => m[0]);
      const used = [...p.body.matchAll(/^\{\{diagram:([a-z0-9-]+)\}\}$/gm)].reduce((n, m) => n + (diagram(m[1]).match(/<svg /g) || []).length, 0);
      assert.equal(svgs.length, used, "every diagram's SVGs (a carousel has several)");
      assert.equal(html.includes('querySelectorAll(".car")'), html.includes('class="car"'), "the carousel's script only with a carousel");
      for (const s of svgs) {
        const id = s.match(/aria-labelledby="([\w-]+)-t /)![1];
        assert.ok(s.includes(`<title id="${id}-t">`) && s.includes(`<desc id="${id}-d">`), id);
        for (const ref of s.matchAll(/url\(#([\w-]+)\)/g)) assert.ok(s.includes(`id="${ref[1]}"`), `${id}: ${ref[1]} defined in the same SVG`);
      }
      if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
    }
  }
});

await test("an unknown post is a 404", async () => {
  assert.equal((await call("https://openpolsia.com/blog/no-such-post")).status, 404);
  assert.equal((await call("https://openpolsia.com/blog/a/b")).status, 404);
});

await test("/blog/feed.xml: well-formed Atom, one entry per post, links on the host", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/blog/feed.xml`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /^application\/atom\+xml/);
    const xml = await res.text();
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">'));
    assert.equal((xml.match(/<entry>/g) || []).length, POSTS.length);
    for (const p of POSTS) assert.ok(xml.includes(`<link rel="alternate" type="text/html" href="https://${host}/blog/${p.slug}"/>`));
    // Well-formed: every tag closes in order, no bare & or <
    const stack: string[] = [];
    for (const m of xml.replace(/^<\?xml[^>]*\?>/, "").matchAll(/<(\/?)([a-zA-Z:]+)[^>]*?(\/?)>/g)) {
      if (m[3]) continue;
      if (m[1]) assert.equal(stack.pop(), m[2], `closes ${m[2]}`);
      else stack.push(m[2]);
    }
    assert.equal(stack.length, 0, "every tag closed");
    assert.ok(!/&(?!amp;|lt;|gt;|quot;|#)/.test(xml), "no bare &");
  }
});

await test("the sitemap lists the blog and its posts; the footers link to /blog", async () => {
  const sitemap = await (await call("https://firmkit.ai/sitemap.xml")).text();
  assert.ok(sitemap.includes("<loc>https://openpolsia.com/blog</loc>"));
  for (const p of POSTS) assert.ok(sitemap.includes(`<loc>https://openpolsia.com/blog/${p.slug}</loc><lastmod>${p.meta.date}</lastmod>`));
  const docs = await (await call("https://openpolsia.com/docs")).text();
  assert.ok(docs.includes('<a href="/blog">Blog</a>'), "the site footer");
  const landing = await (await call("https://openpolsia.com/")).text();
  assert.ok(landing.includes('<a href="/blog">Blog</a>'), "the landing page's footer");
});

await test("/cofounder: 200 on both brands, in the sitemap, linked from the post and the footer", async () => {
  for (const host of SITES) {
    const res = await call(`https://${host}/cofounder`);
    assert.equal(res.status, 200, host);
    const html = await res.text();
    assert.ok(html.includes("Looking for an AI agency as co-founder"), host);
    if (host === "firmkit.ai") assert.ok(!/Open ?Polsia/.test(html), "Firmkit's brand");
  }
  const sitemap = await (await call("https://firmkit.ai/sitemap.xml")).text();
  assert.ok(sitemap.includes("<loc>https://openpolsia.com/cofounder</loc>"));
  const post = await (await call("https://firmkit.ai/blog/we-built-cloudflare-on-top-of-cloudflare")).text();
  assert.ok(post.includes('<a href="/cofounder">tell me</a>'), "the post links it");
  assert.ok(post.includes(`<a href="/cofounder">We're looking for an AI agency as co-founder</a>`), "the site footer");
});

await test("the renderer: escaping, safe links, tables, lists, code; an unknown diagram throws", () => {
  const r = renderMarkdown(
    [
      "## A <b>title</b>",
      "",
      "Text with `<code>`, **bold**, *em*, [ok](https://x.dev), [local](/blog) and [bad](javascript:alert(1)).",
      "",
      "| a | b |",
      "|---|--:|",
      "| 1 | 2 |",
      "",
      "- one",
      "  more",
      "- two",
      "",
      "```js",
      "const a = 1 < 2;",
      "```",
      "",
      "{{diagram:perf}}"
    ].join("\n"),
    diagram
  );
  assert.ok(r.html.includes('<h2 id="a-b-title-b">') || r.html.includes('<h2 id="a-title">'), r.html.slice(0, 200));
  assert.ok(r.html.includes("&lt;b&gt;title&lt;/b&gt;"));
  assert.ok(r.html.includes("<code>&lt;code&gt;</code>"));
  assert.ok(r.html.includes("<strong>bold</strong>") && r.html.includes("<em>em</em>"));
  assert.ok(r.html.includes('<a href="https://x.dev" rel="noopener">ok</a>') && r.html.includes('<a href="/blog">local</a>'));
  assert.ok(!r.html.includes("javascript:"), "no javascript: link");
  assert.ok(r.html.includes('<td style="text-align:right">2</td>'));
  assert.ok(r.html.includes("<li>one more</li><li>two</li>"));
  assert.ok(r.html.includes("const a = 1 &lt; 2;"));
  assert.ok(r.html.includes('<svg class="dg"'));
  assert.equal(r.sections.length, 1);
  assert.throws(() => renderMarkdown("{{diagram:nope}}", diagram), /no diagram "nope"/);
  assert.throws(() => splitFrontMatter("no front matter"), /front matter/);
  assert.throws(() => splitFrontMatter("---\ntitle: x\n---\n"), /date is missing/);
});

await test("every diagram renders alone, with unique ids", () => {
  const ids = new Set<string>();
  for (const name of DIAGRAM_NAMES) {
    const html = diagram(name);
    for (const [, id] of html.matchAll(/aria-labelledby="([\w-]+)-t /g)) {
      assert.ok(!ids.has(id), `${name}: id ${id} used twice`);
      ids.add(id);
    }
    assert.ok(!/NaN|undefined/.test(html), `${name}: no NaN or undefined`);
  }
});

await test("every link to the repo in a post points to a file or folder that exists", () => {
  for (const p of POSTS) {
    for (const m of p.body.matchAll(/https:\/\/github\.com\/janwilmake\/openpolsia\/(?:blob|tree)\/main\/([^)"#\s]+)/g)) {
      assert.ok(existsSync(join(ROOT, m[1])), `${p.slug}: ${m[1]}`);
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
