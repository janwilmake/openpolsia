// GET /api/github-stars: the star count of OpenPolsia's repo for the GitHub
// pill in the site's footer (pages/site-chrome.ts). The worker asks GitHub
// (no visitor's IP goes there) and keeps the answer an hour in the Cache API,
// far under GitHub's limit for requests without a token.

import { REPO } from "./brand";

export const GITHUB_STARS_PATH = "/api/github-stars";
const REPO_API = `https://api.github.com/repos/${REPO}`;
// GitHub limits requests without a token per IP, and Cloudflare's outgoing
// IPs are shared, so its answer is often a 403. ungh.cc (unjs) serves the
// same count from its own cache.
const FALLBACK_API = `https://ungh.cc/repos/${REPO}`;
const HOUR = 3600;
// A failed answer is kept 5 minutes, so an outage or a rate limit isn't asked
// again by every visitor
const FAILED = 300;

export async function githubStarsResponse(url: URL, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  // One key whatever the query, so ?x=1 can't reach GitHub past the cache
  const key = new Request(url.origin + GITHUB_STARS_PATH);
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return hit;

  const stars = (await askStars(REPO_API, (j) => j?.stargazers_count)) ?? (await askStars(FALLBACK_API, (j) => j?.repo?.stars));
  const answer = new Response(JSON.stringify({ stars }), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${stars === null ? FAILED : HOUR}` }
  });
  if (cache) waitUntil(cache.put(key, answer.clone()).catch(() => {}));
  return answer;
}

async function askStars(api: string, pick: (json: any) => unknown): Promise<number | null> {
  try {
    const res = await fetch(api, {
      headers: { "User-Agent": "openpolsia", Accept: "application/json" },
      signal: AbortSignal.timeout(5_000)
    });
    if (!res.ok) return null;
    const n = pick(await res.json());
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
