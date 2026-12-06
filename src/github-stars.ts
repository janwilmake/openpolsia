// GET /api/github-stars: the star count of OpenPolsia's repo for the GitHub
// pill in the menu of the landing and pricing pages. The worker asks GitHub
// (no visitor's IP goes there) and keeps the answer an hour in the Cache API,
// far under GitHub's limit for requests without a token.

export const GITHUB_STARS_PATH = "/api/github-stars";
const REPO_API = "https://api.github.com/repos/janwilmake/openpolsia";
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

  let stars: number | null = null;
  try {
    const res = await fetch(REPO_API, {
      headers: { "User-Agent": "openpolsia", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5_000)
    });
    if (res.ok) {
      const n = ((await res.json()) as { stargazers_count?: unknown }).stargazers_count;
      if (typeof n === "number" && Number.isFinite(n)) stars = n;
    }
  } catch {
    // stays null: the pill shows without a count
  }
  const answer = new Response(JSON.stringify({ stars }), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${stars === null ? FAILED : HOUR}` }
  });
  if (cache) waitUntil(cache.put(key, answer.clone()).catch(() => {}));
  return answer;
}
