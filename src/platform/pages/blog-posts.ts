// The blog's posts: blog/<slug>.md in the repo, bundled as text (the Text
// rule for **/*.md in wrangler.json, src/md.d.ts). Add a post: write the
// file (front matter: title, date YYYY-MM-DD, author, summary), import it
// here and add it to POSTS. Served by blog.ts at /blog/<slug>, listed
// newest first on /blog, in /blog/feed.xml and in the sitemap
// (guides.ts SITE_PATHS). No imports of the pages here, so guides.ts can
// read the paths without a cycle.

import cloudflareOnCloudflare from "../../../blog/we-built-cloudflare-on-top-of-cloudflare.md";
import movingFromCloudflare from "../../../blog/moving-from-cloudflare-to-firmkit.md";
import knowWhatRuns from "../../../blog/know-what-runs.md";
import { splitFrontMatter, type FrontMatter } from "./blog-md";

export interface Post {
  slug: string;
  meta: FrontMatter;
  /** The markdown after the front matter */
  body: string;
}

const SOURCES: Record<string, string> = {
  "we-built-cloudflare-on-top-of-cloudflare": cloudflareOnCloudflare,
  "moving-from-cloudflare-to-firmkit": movingFromCloudflare,
  "know-what-runs": knowWhatRuns
};

/** Every post, newest first */
export const POSTS: Post[] = Object.entries(SOURCES)
  .map(([slug, src]) => ({ slug, ...splitFrontMatter(src) }))
  .sort((a, b) => (a.meta.date < b.meta.date ? 1 : a.meta.date > b.meta.date ? -1 : a.slug.localeCompare(b.slug)));

/** The blog's pages for the sitemap */
export const BLOG_PATHS: string[] = ["/blog", ...POSTS.map((p) => `/blog/${p.slug}`)];
