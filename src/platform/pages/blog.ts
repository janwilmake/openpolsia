// The blog on both brand sites: /blog (the posts, newest first), /blog/<slug>
// (a post) and /blog/feed.xml (Atom). Posts are markdown in the repo
// (blog/*.md, blog-posts.ts), rendered once per isolate (blog-md.ts) with
// their diagrams (blog-diagrams.ts), in the site's look (site-kit.ts page:
// its menu, footer, paper and ink, light or dark). No JavaScript of their
// own, no fonts or files from elsewhere.
//
// Posts name Firmkit; like every public page, their canonical address is
// on SEO_HOME on both brands (site-seo.ts sitePage); the page around them
// is in the host's brand (brandText in worker.ts), like every page.

import { SITE, page, esc } from "./site-kit";
import { FOOTER } from "./guides";
import { renderMarkdown, type Rendered } from "./blog-md";
import { CAROUSEL_JS, diagram, DIAGRAM_CSS } from "./blog-diagrams";
import { POSTS, type Post } from "./blog-posts";

/** The feed's ids (an Atom id never changes, so it stays on firmkit.ai) */
export const FEED_ID_ORIGIN = "https://firmkit.ai";
/** The blog's name and one line, for the index, the feed and meta tags */
export const BLOG_TITLE = "Firmkit blog";
export const BLOG_LINE = "How we build Firmkit: a platform for businesses run by their founders' AI, on Cloudflare.";
/** Words a minute, for the reading time */
const WPM = 230;

const CSS = `
.blog-wrap{padding-top:40px}
.blog-head{max-width:44rem;margin:0 auto 8px}
.kicker{font:600 12.5px var(--sans);letter-spacing:.08em;text-transform:uppercase;color:var(--forest)}
.kicker a{text-decoration:none}
.blog-head h1{font-size:clamp(36px,5vw,58px);line-height:1.04;margin-top:12px;text-wrap:balance}
.dek{font-size:clamp(18px,2vw,21px);line-height:1.5;color:var(--muted);margin-top:16px;text-wrap:pretty}
.byline{display:flex;align-items:center;gap:14px;margin-top:22px;font-size:14.5px;line-height:1.45;color:var(--muted)}
.byline img{width:52px;height:52px;border-radius:50%;object-fit:cover;flex:none}
.byline .line{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px}
.byline .role{display:block;margin-top:2px}
.byline b{color:var(--ink);font-weight:600}
.byline a{color:var(--ink);text-decoration-thickness:1px;text-underline-offset:3px}
.byline .dot{opacity:.5}
.post-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,44rem) minmax(0,1fr);column-gap:40px;margin-top:34px}
.post-grid .toc{grid-column:1;justify-self:end;width:200px}
.post-grid .post{grid-column:2}
.toc{position:sticky;top:24px;align-self:start;font-size:13.5px;padding-top:4px}
.toc b{display:block;font:600 12px var(--sans);text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:10px}
.toc ol{list-style:none;border-left:1px solid var(--rule)}
.toc a{display:block;padding:5px 0 5px 14px;margin-left:-1px;border-left:2px solid transparent;color:var(--muted);text-decoration:none;line-height:1.35}
.toc a:hover{color:var(--ink);border-left-color:var(--forest)}
.post{font-size:18px;line-height:1.72;min-width:0}
.post>:first-child{margin-top:0}
.post p,.post ul,.post ol,.post blockquote,.post .code,.post .tbl{margin-top:18px}
.post h2{font-size:clamp(26px,3vw,34px);line-height:1.15;margin-top:64px;scroll-margin-top:20px;text-wrap:balance;position:relative}
.post h3{font-size:clamp(20px,2.2vw,23px);line-height:1.3;margin-top:38px;scroll-margin-top:20px;position:relative}
.post h2+p,.post h3+p{margin-top:12px}
.post .anchor{position:absolute;left:-1.1em;width:1em;color:var(--muted);text-decoration:none;opacity:0;font-weight:400;transition:opacity .15s}
.post h2:hover .anchor,.post h3:hover .anchor{opacity:.7}
.post a{color:var(--forest);text-decoration-thickness:1px}
.post strong{font-weight:650}
.post ul,.post ol{padding-left:24px;display:grid;gap:8px}
.post li::marker{color:var(--forest)}
.post hr{border:0;border-top:1px solid var(--rule);margin:48px 0}
.post blockquote{border-left:3px solid var(--forest);padding:4px 0 4px 20px;color:var(--ink);font-family:var(--serif);font-size:21px;line-height:1.5}
.post blockquote p{margin:0}
.post blockquote p+p{margin-top:10px}
.post code{font-size:.84em}
.code{position:relative;background:var(--code);color:var(--codeink);border-radius:14px;border:1px solid rgba(127,127,127,.18);overflow:hidden}
.code pre{padding:16px 18px;overflow-x:auto;font:13.5px/1.65 var(--mono);tab-size:2}
.code pre code{background:none;padding:0;font-size:inherit;color:inherit}
.code-lang{position:absolute;top:8px;right:12px;font:600 11px var(--mono);color:#8b8b84;text-transform:uppercase;letter-spacing:.06em}
.code-src{display:block;font-size:13.5px;color:var(--muted);margin-top:8px}
.code-src a{color:var(--muted)}
.post .tbl{border-radius:14px}
.post table{font-size:15px;line-height:1.5;font-variant-numeric:tabular-nums}
.post th,.post td{padding:10px 14px}
.callout{background:var(--leaf);border:1px solid var(--rule);border-radius:16px;padding:18px 22px;margin-top:24px;font-size:16.5px;line-height:1.6}
.callout>b:first-child{display:block;font:600 12px var(--sans);text-transform:uppercase;letter-spacing:.07em;color:var(--forest);margin-bottom:6px}
.callout p{margin-top:8px}
.callout ul{margin-top:10px}
.lessons{counter-reset:l;list-style:none;padding:0!important;gap:14px!important}
.lessons li{counter-increment:l;position:relative;padding-left:44px}
.lessons li:before{content:counter(l);position:absolute;left:0;top:2px;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font:600 13.5px var(--sans);color:var(--forest);background:var(--leaf);border:1px solid var(--rule)}
.code-box{margin-top:56px;background:var(--card);border:1px solid var(--rule);border-radius:20px;padding:26px 28px;box-shadow:var(--shadow)}
.code-box h2{margin-top:0!important;font-size:26px}
.code-box ul{list-style:none;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 22px;margin-top:16px;font-size:15.5px;line-height:1.45}
.code-box li a{font-family:var(--mono);font-size:13.5px;font-weight:600}
.code-box li span{display:block;color:var(--muted);font-size:14px}
.me{display:flex;gap:28px;align-items:flex-start;margin-top:22px}
.me img{width:144px;height:144px;border-radius:50%;object-fit:cover;flex:none}
.me p:first-child{margin-top:0}
.post-end{margin-top:40px;padding-top:24px;border-top:1px solid var(--rule);display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;font-size:15px;color:var(--muted)}
.post-end a{color:var(--forest)}
.posts{list-style:none;max-width:44rem;margin:28px auto 0;display:grid;gap:14px}
.posts a{display:block;text-decoration:none;background:var(--card);border:1px solid var(--rule);border-radius:20px;padding:24px 26px;box-shadow:var(--shadow);transition:border-color .15s ease,transform .15s ease}
.posts a:hover{border-color:var(--forest);transform:translateY(-1px)}
.posts time{font-size:13.5px;color:var(--muted)}
.posts h2{font-size:clamp(24px,2.8vw,30px);line-height:1.15;margin-top:6px}
.posts p{color:var(--muted);margin-top:10px;font-size:16px;line-height:1.55}
.posts .more{display:inline-block;margin-top:12px;color:var(--forest);font-weight:600;font-size:15px}
.feed-link{display:inline-flex;align-items:center;gap:6px;margin-top:14px;font-size:14px;color:var(--muted)}
@media (max-width:1100px){
  .post-grid{grid-template-columns:minmax(0,1fr);max-width:46rem;margin-left:auto;margin-right:auto}
  .post-grid .toc,.post-grid .post{grid-column:1}
  .post-grid .toc{justify-self:stretch;width:auto;position:static;margin-bottom:22px}
  .toc ol{display:flex;flex-wrap:wrap;gap:6px;border:0}
  .toc a{border:1px solid var(--rule);border-radius:999px;padding:3px 10px;margin:0;background:var(--card)}
}
@media (max-width:680px){
  .blog-wrap{padding-top:24px}
  /* On a phone the post itself is the first screen, not the list of sections */
  .post-grid .toc{display:none}
  .post{font-size:17px}
  .post h2{margin-top:48px}
  .post .anchor{display:none}
  .code-box{padding:20px}
  .code-box ul{grid-template-columns:minmax(0,1fr)}
  .post blockquote{font-size:19px}
  .me{flex-direction:column;gap:18px}
}
${DIAGRAM_CSS}`;

/** 9 December 2026 */
export function longDate(iso: string): string {
  const d = new Date(iso + "T00:00:00Z");
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

const rendered = new Map<string, Rendered>();
function renderOf(p: Post): Rendered {
  let r = rendered.get(p.slug);
  if (!r) {
    r = renderMarkdown(p.body, diagram);
    rendered.set(p.slug, r);
  }
  return r;
}

/** The author's own page (front matter author_url, optional): https only */
const authorUrl = (p: Post) => (/^https:\/\/[^\s"<>]+$/.test(p.meta.author_url || "") ? p.meta.author_url : "");
const byAuthor = (p: Post) => (authorUrl(p) ? `<a href="${esc(authorUrl(p))}" rel="author noopener"><b>${esc(p.meta.author)}</b></a>` : `<b>${esc(p.meta.author)}</b>`);

/** Under the name (all optional): author_role, author_org with its
 *  author_org_url (https only), and author_photo, a file of ours (logo.ts) */
const roleLine = (p: Post) => {
  const { author_role: role, author_org: org, author_org_url: url } = p.meta;
  if (!role) return "";
  const at = org ? ` at ${/^https:\/\/[^\s"<>]+$/.test(url || "") ? `<a href="${esc(url)}" rel="noopener">${esc(org)}</a>` : esc(org)}` : "";
  return `<span class="role">${esc(role)}${at}</span>`;
};
const authorPhoto = (p: Post) => (/^\/[a-z0-9-]+\.png$/.test(p.meta.author_photo || "") ? `<img src="${p.meta.author_photo}" alt="${esc(p.meta.author)}" width="52" height="52" />` : "");

/** Minutes to read a post */
export const readingMinutes = (p: Post) => Math.max(1, Math.round(renderOf(p).words / WPM));

/** The tags in <head> of a blog page (ours; the worker puts the canonical on SEO_HOME) */
function headTags(o: { title: string; description: string; url: string; type: "website" | "article"; date?: string; author?: string }): string {
  return [
    `<title>${esc(o.title)}</title>`,
    `<meta name="description" content="${esc(o.description)}" />`,
    `<link rel="canonical" href="${o.url}" />`,
    `<link rel="alternate" type="application/atom+xml" title="${BLOG_TITLE}" href="/blog/feed.xml" />`,
    `<meta property="og:type" content="${o.type}" />`,
    `<meta property="og:site_name" content="Firmkit" />`,
    `<meta property="og:title" content="${esc(o.title)}" />`,
    `<meta property="og:description" content="${esc(o.description)}" />`,
    `<meta property="og:url" content="${o.url}" />`,
    `<meta property="og:image" content="${SITE}/logo-1024.png" />`,
    o.date ? `<meta property="article:published_time" content="${o.date}T00:00:00Z" />` : "",
    o.author ? `<meta name="author" content="${esc(o.author)}" />` : "",
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${esc(o.title)}" />`,
    `<meta name="twitter:description" content="${esc(o.description)}" />`
  ]
    .filter(Boolean)
    .join("\n  ");
}

/** /blog: the posts, newest first */
export function blogIndexHtml(): string {
  const items = POSTS.map(
    (p) => `<li><a href="/blog/${p.slug}"><time datetime="${p.meta.date}">${longDate(p.meta.date)} · ${readingMinutes(p)} min read</time><h2>${esc(p.meta.title)}</h2><p>${esc(p.meta.summary)}</p><span class="more">Read it →</span></a></li>`
  ).join("");
  const body = `<div class="wrap blog-wrap">
  <header class="blog-head"><div class="kicker">Blog</div><h1>Notes from building Firmkit</h1><p class="dek">${esc(BLOG_LINE)}</p><a class="feed-link" href="/blog/feed.xml">Atom feed</a></header>
  <ol class="posts">${items}</ol>
</div>`;
  return page({
    path: "/blog",
    title: BLOG_TITLE,
    description: BLOG_LINE,
    head: headTags({ title: BLOG_TITLE, description: BLOG_LINE, url: `${SITE}/blog`, type: "website" }),
    body,
    footer: FOOTER,
    css: CSS
  });
}

/** /blog/<slug>, or null when there is no such post */
export function blogPostHtml(slug: string): string | null {
  const p = POSTS.find((x) => x.slug === slug);
  if (!p) return null;
  const r = renderOf(p);
  const url = `${SITE}/blog/${p.slug}`;
  const toc = r.sections.length >= 4 ? `<nav class="toc" aria-label="On this page"><b>On this page</b><ol>${r.sections.map((s) => `<li><a href="#${s.id}">${esc(s.text)}</a></li>`).join("")}</ol></nav>` : "";
  const body = `<div class="wrap blog-wrap">
  <header class="blog-head">
    <div class="kicker"><a href="/blog">Blog</a></div>
    <h1>${esc(p.meta.title)}</h1>
    <p class="dek">${esc(p.meta.summary)}</p>
    <div class="byline">${authorPhoto(p)}<div class="who"><div class="line">${byAuthor(p)}<span class="dot">·</span><time datetime="${p.meta.date}">${longDate(p.meta.date)}</time><span class="dot">·</span><span>${readingMinutes(p)} min read</span></div>${roleLine(p)}</div></div>
  </header>
  <div class="post-grid">${toc}<article class="post">
${r.html}
  <div class="post-end"><a href="/blog">← All posts</a><a href="/blog/feed.xml">Atom feed</a></div>
  </article></div>
</div>${r.html.includes('class="car"') ? `\n<script>${CAROUSEL_JS}</script>` : ""}`;
  const ld = {
    "@type": "BlogPosting",
    headline: p.meta.title,
    description: p.meta.summary,
    datePublished: p.meta.date,
    author: { "@type": "Person", name: p.meta.author, ...(authorUrl(p) ? { url: authorUrl(p) } : {}), ...(p.meta.author_role ? { jobTitle: p.meta.author_role } : {}), ...(p.meta.author_org ? { worksFor: { "@type": "Organization", name: p.meta.author_org, ...(p.meta.author_org_url ? { url: p.meta.author_org_url } : {}) } } : {}) },
    publisher: { "@type": "Organization", name: "Firmkit", url: SITE },
    mainEntityOfPage: url,
    url
  };
  return page({
    path: `/blog/${p.slug}`,
    title: p.meta.title,
    description: p.meta.summary,
    head: headTags({ title: p.meta.title, description: p.meta.summary, url, type: "article", date: p.meta.date, author: p.meta.author }),
    body,
    ld: [ld],
    footer: FOOTER,
    css: CSS
  });
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** /blog/feed.xml: an Atom feed of the posts, with their summaries (the
 *  diagrams need the page's CSS, so readers get a link to the page) */
export function blogFeedXml(origin: string): string {
  const updated = POSTS.length ? `${POSTS[0].meta.date}T00:00:00Z` : "2026-12-09T00:00:00Z";
  const entries = POSTS.map(
    (p) => `  <entry>
    <title>${xml(p.meta.title)}</title>
    <link rel="alternate" type="text/html" href="${origin}/blog/${p.slug}"/>
    <id>${FEED_ID_ORIGIN}/blog/${p.slug}</id>
    <published>${p.meta.date}T00:00:00Z</published>
    <updated>${p.meta.date}T00:00:00Z</updated>
    <author><name>${xml(p.meta.author)}</name></author>
    <summary>${xml(p.meta.summary)}</summary>
  </entry>`
  ).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${xml(BLOG_TITLE)}</title>
  <subtitle>${xml(BLOG_LINE)}</subtitle>
  <link rel="self" type="application/atom+xml" href="${origin}/blog/feed.xml"/>
  <link rel="alternate" type="text/html" href="${origin}/blog"/>
  <id>${FEED_ID_ORIGIN}/blog</id>
  <updated>${updated}</updated>
${entries}
</feed>
`;
}
