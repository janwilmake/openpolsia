// The company website (the main app, slug.openpolsia.com): the anonymous
// visitor hash and the website's 7-day summary. Visits of every app are
// counted in analytics.ts. Sign-ups are saved by the app itself (the
// sign-up recipe in app-runtime.ts), not by OpenPolsia.
import { MAIN_APP } from "./analytics";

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

/** Website numbers for the last `days` days: page views, visitors, the top
 *  sources and AI crawlers (analytics of the main app, live), and sign-ups
 *  (saved by the website's sign-up form, see onSignup in company-do.ts). */
export function siteSummary(sql: any, days: number) {
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const totals = [...sql.exec(
    "SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors, COALESCE(SUM(ai), 0) AS ai FROM an_day WHERE app = ? AND env = 'production' AND day >= ?",
    MAIN_APP,
    since
  )][0] as any;
  const signups = ([...sql.exec("SELECT COALESCE(SUM(signups), 0) AS n FROM site_day WHERE day >= ?", since)][0] as any).n;
  const referrers = [...sql.exec(
    "SELECT key AS host, SUM(n) AS n FROM an_dim WHERE app = ? AND env = 'production' AND kind = 'src' AND day >= ? GROUP BY key ORDER BY n DESC LIMIT 5",
    MAIN_APP,
    since
  )];
  const aiCrawlers = [...sql.exec(
    "SELECT key AS name, SUM(n) AS n FROM an_dim WHERE app = ? AND env = 'production' AND kind = 'ai' AND day >= ? GROUP BY key ORDER BY n DESC LIMIT 3",
    MAIN_APP,
    since
  )];
  return { days, views: totals.views, visitors: totals.visitors, signups, referrers, aiRequests: totals.ai, aiCrawlers };
}
