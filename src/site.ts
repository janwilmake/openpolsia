// The company website (the main app, slug.openpolsia.com): cookie-free
// visitor counts. Sign-ups are saved by the app itself (the sign-up recipe in
// app-runtime.ts), not by OpenPolsia.

const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|curl|wget|python|httpclient|headless|lighthouse|monitor|uptime|scan|fetch/i;

/** Requests that shouldn't count as a visit: bots, prefetches. */
export function isCountable(request: Request): boolean {
  const ua = request.headers.get("user-agent") || "";
  if (!ua || BOT_RE.test(ua)) return false;
  const purpose = request.headers.get("sec-purpose") || request.headers.get("purpose") || "";
  if (/prefetch|prerender/i.test(purpose)) return false;
  // Only top-level page loads (not the dashboard's preview iframe)
  const dest = request.headers.get("sec-fetch-dest");
  if (dest && dest !== "document") return false;
  // The owner opening their site from the OpenPolsia dashboard isn't a visitor
  const ref = request.headers.get("referer") || "";
  if (/^https?:\/\/(www\.)?openpolsia\.com(\/|$)/i.test(ref)) return false;
  return true;
}

/** Anonymous visitor id: a hash of IP + browser that changes every day, so
 *  visits can be counted without cookies and can't be linked across days. */
export async function visitorHash(request: Request, companyId: string, pepper: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${pepper}|${companyId}|${day}|${ip}|${ua}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** An IPv4 address as is; an IPv6 address cut to its /64 prefix (one
 *  household or server usually has a whole /64). */
export function ipPrefix(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

/** Like visitorHash but from the IP alone (any browser), for limits that a
 *  changed user agent shouldn't get around. */
export async function ipHash(request: Request, companyId: string, pepper: string): Promise<string> {
  const ip = ipPrefix(request.headers.get("cf-connecting-ip") || "");
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${pepper}|ip|${companyId}|${day}|${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The site that sent the visitor, or null for direct visits and own pages.
 *  A source tag in the link (?ref=x, added to links in post cards) wins
 *  over the Referer header, which many apps strip. */
export function referrerHost(request: Request): string | null {
  const tag = (new URL(request.url).searchParams.get("ref") || "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(tag)) return tag;
  const ref = request.headers.get("referer");
  if (!ref) return null;
  try {
    const host = new URL(ref).hostname.replace(/^www\./, "").toLowerCase();
    if (host === new URL(request.url).hostname.toLowerCase()) return null;
    return host || null;
  } catch {
    return null;
  }
}

/** Website numbers for the last `days` days: page views, visitors,
 *  sign-ups (saved by the website's sign-up form, see onSignup in
 *  company-do.ts) and the top sources. */
export function siteSummary(sql: any, days: number) {
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const totals = [...sql.exec(
    "SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors, COALESCE(SUM(signups), 0) AS signups FROM site_day WHERE day >= ?",
    since
  )][0] as any;
  const referrers = [...sql.exec(
    "SELECT host, SUM(n) AS n FROM site_ref WHERE day >= ? GROUP BY host ORDER BY n DESC LIMIT 5",
    since
  )];
  return { days, views: totals.views, visitors: totals.visitors, signups: totals.signups, referrers };
}
