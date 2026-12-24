// Notices about ads and hosted pages (DSA art. 16; Firmkit company files: research/ads-legal.md
// "Ad content and liability": a notice channel, a pause within 24 hours of a
// credible complaint, then a decision told to both sides).
// - GET /report: the form (art. 16(2): why it is illegal, the exact
//   addresses, the notifier's name and email (not needed for child sexual
//   abuse material), a statement of good faith). POST stores it, emails the
//   notifier a receipt (art. 16(4)) with a link to confirm their address,
//   and the admins.
// - The campaigns it concerns: those whose landing page is on one of its
//   addresses' hosts. A person decides (admin notice-decide): pause now
//   (credible), upheld (the campaigns stop), rejected (they may run again).
//   Not decided within 24 hours: a notice whose notifier confirmed their
//   address pauses them meanwhile (anyone could file one, so an unconfirmed
//   one only reminds the admins, once).
// - Hosted pages themselves: the admins decide about the page by hand.
// - Answers go to support (reply-to), never to a no-reply address.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { sha256Hex } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { sendPlatformEmail } from "../email/mail";
import { brandOf, type Brand } from "../../platform/brand";
import { b64url } from "../../platform/encode";
import { ADS_SELLER } from "./ads-const";
import { SITES_DOMAINS } from "../../platform/hosts";
import { LIVE_STATUSES } from "../hosting/app-address";

export const NOTICE_PATH = "/report";
export const NOTICE = { pauseAfterMs: 24 * 3600_000, perIpPerDay: 5, perDay: 200, perRecipientPerDay: 10, maxText: 5000, maxUrls: 10, maxBody: 20_000 } as const;
const nowIso = (now = Date.now()) => new Date(now).toISOString();

export interface NoticeRow {
  id: number;
  kind: "ad" | "page";
  urls: string;
  explanation: string;
  name: string | null;
  email: string | null;
  csam: number;
  hosts: string;
  site_keys: string;
  status: "open" | "paused" | "upheld" | "rejected";
  brand: string | null;
  confirmed_at: string | null;
  reminded_at: string | null;
  tried_at: string | null;
  stop_pending: number;
  created_at: string;
  paused_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision: string | null;
}

/** The hosts of the notice's addresses (lower case, deduplicated). */
export function noticeHosts(urls: string[]): string[] {
  const out = new Set<string>();
  for (const u of urls) {
    try {
      const h = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
      // A host has a dot: a word of the explanation pasted in isn't one
      if (h.includes(".")) out.add(h);
    } catch {}
  }
  return [...out];
}

/** Site keys already looked up (per call: one notice, one tick). */
export type SiteKeyCache = Map<string, Promise<string>>;

/** The site a host serves: "<company id>:<app>" for a company's app on any of its addresses (each brand's apps domain,
 *  previews, its own domains), so a notice about one address holds the others too; else "host:<host>". */
export function siteKeyOf(db: D1Database, host: string, cache: SiteKeyCache = new Map()): Promise<string> {
  const h = host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  let p = cache.get(h);
  if (!p) {
    p = (async () => {
      const d = SITES_DOMAINS.find((x) => h.endsWith(`.${x}`));
      if (d) {
        // <slug>, <app>--<slug>, <app>--preview-<token>--<slug>
        const parts = h.slice(0, -d.length - 1).split("--");
        const slug = parts[parts.length - 1];
        const app = parts.length > 1 ? parts[0] : "site";
        const c = await db.prepare(`SELECT id FROM "company" WHERE slug = ?`).bind(slug).first<{ id: string }>();
        return c ? `${c.id}:${app}` : `host:${h}`;
      }
      // Only a domain that is proven and served (a pending row of another company can't claim it), the exact name first
      const own = await db
        .prepare(
          `SELECT company_id, app_name FROM custom_domain WHERE hostname IN (?1, ?2) AND verified_at IS NOT NULL AND status IN (${LIVE_STATUSES.map((_, i) => `?${i + 3}`).join(", ")}) AND COALESCE(env, 'production') != 'preview' AND added_by IS NULL
            ORDER BY hostname = ?1 DESC, created_at DESC LIMIT 1`
        )
        .bind(h, `www.${h}`, ...LIVE_STATUSES)
        .first<{ company_id: string; app_name: string | null }>();
      return own ? `${own.company_id}:${own.app_name || "site"}` : `host:${h}`;
    })();
    cache.set(h, p);
  }
  return p;
}

/** The site key of a page's address, or null (not an address). */
export async function siteKeyOfUrl(db: D1Database, url: string, cache?: SiteKeyCache): Promise<string | null> {
  let host = "";
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    return null;
  }
  return host ? siteKeyOf(db, host, cache) : null;
}

/** The sites these hosts serve (deduplicated): kept with a notice when it is made, so a renamed company or a removed
 *  domain doesn't unlink it. */
export async function siteKeysOf(db: D1Database, hosts: string[], cache: SiteKeyCache = new Map()): Promise<string[]> {
  return [...new Set(await Promise.all(hosts.map((h) => siteKeyOf(db, h, cache))))];
}

/** A page's host as notices keep it (lower case, no www.), or null. */
export function noticeHostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** The campaigns, not closed, whose landing page is on one of these sites (any of its addresses), or on one of the
 *  hosts named (so a site whose domain moved to another app since still matches its old address): by host only for the
 *  companies the notice named, or campaigns made before it (a host another company took over later isn't theirs).
 *  One query for the candidates (the companies named, or a landing address on a host), then each checked exactly. */
export async function campaignsForKeys(db: D1Database, keys: string[], cache: SiteKeyCache = new Map(), named: string[] = [], since = ""): Promise<{ id: string; company_id: string; status: string; pause_reason: string | null }[]> {
  const companies = [...new Set(keys.filter((k) => !k.startsWith("host:")).map((k) => k.slice(0, k.indexOf(":"))))];
  const hosts = [...new Set([...keys.filter((k) => k.startsWith("host:")).map((k) => k.slice(5)), ...named])].filter((h) => h.includes("."));
  const where = [
    ...(companies.length ? [`company_id IN (${companies.map(() => "?").join(", ")})`] : []),
    // "//host" or ".host" (www. and other subdomains): narrowed exactly below
    ...hosts.map(() => `(instr(lower(json_extract(spec, '$.landingUrl')), '//' || ?) > 0 OR instr(lower(json_extract(spec, '$.landingUrl')), '.' || ?) > 0)`)
  ];
  if (!where.length) return [];
  const { results } = await db
    .prepare(`SELECT id, company_id, status, pause_reason, created_at, json_extract(spec, '$.landingUrl') AS url FROM ad_campaign WHERE status IN ('approved', 'launching', 'active', 'paused') AND (${where.join(" OR ")}) LIMIT 5000`)
    .bind(...companies, ...hosts.flatMap((h) => [h, h]))
    .all<{ id: string; company_id: string; status: string; pause_reason: string | null; created_at: string; url: string | null }>();
  const want = new Set(keys);
  const wantHosts = new Set(named);
  const theirs = new Set(companies);
  const out: { id: string; company_id: string; status: string; pause_reason: string | null }[] = [];
  for (const r of results ?? []) {
    const url = String(r.url || "");
    const host = noticeHostOf(url);
    const byHost = !!host && wantHosts.has(host) && (theirs.has(r.company_id) || !since || r.created_at < since);
    const k = byHost ? null : await siteKeyOfUrl(db, url, cache);
    if (byHost || (k && want.has(k))) out.push({ id: r.id, company_id: r.company_id, status: r.status, pause_reason: r.pause_reason });
  }
  return out;
}

/** The hosts a notice named. */
export const noticeHostsOf = (n: { hosts?: string | null }): string[] => {
  try {
    const h = JSON.parse(n.hosts || "[]");
    return Array.isArray(h) ? h.map(String) : [];
  } catch {
    return [];
  }
};

/** The keys a notice was made with ([] for none). */
export const noticeKeys = (n: { site_keys?: string | null }): string[] => {
  try {
    const k = JSON.parse(n.site_keys || "[]");
    return Array.isArray(k) ? k.map(String) : [];
  } catch {
    return [];
  }
};

/** The key a client's address is counted by: an IPv6 address by its /64 (one connection often holds a whole /64). */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const v = ip.toLowerCase().split("%")[0];
  const [head, tail = ""] = v.split("::");
  const a = head ? head.split(":") : [];
  const b = v.includes("::") && tail ? tail.split(":") : [];
  const groups = v.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

const page = (brand: Brand, title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · ${escapeHtml(brand.name)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#111}label{display:block;margin:1rem 0 .3rem;font-weight:600}input[type=text],input[type=email],textarea,select{width:100%;padding:.5rem;border:1px solid #bbb;border-radius:6px;font:inherit;box-sizing:border-box}textarea{min-height:8rem}.check{font-weight:400;display:flex;gap:.5rem;align-items:flex-start}.hp{position:absolute;left:-9999px}button{margin-top:1.2rem;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#111;color:#fff;font:inherit;cursor:pointer}small{color:#555}</style>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } }
  );

/** The form. */
export function noticeFormPage(brand: Brand, prefill = ""): Response {
  return page(
    brand,
    "Report an ad or a page",
    `<p>Report an ad we run, or a page hosted by ${escapeHtml(brand.name)}, that you believe is illegal. We look at every report, pause what it concerns within 24 hours when it is credible, and tell you what we decided.</p>
<form method="post" action="${NOTICE_PATH}">
<label for="kind">What is it?</label><select id="kind" name="kind"><option value="ad">An ad</option><option value="page">A page or website hosted here</option></select>
<label for="urls">Where exactly? (the addresses, one per line)</label><textarea id="urls" name="urls" required maxlength="3000" style="min-height:4rem">${escapeHtml(prefill)}</textarea>
<label for="why">Why is it illegal?</label><textarea id="why" name="why" required minlength="20" maxlength="${NOTICE.maxText}"></textarea>
<label for="name">Your name</label><input type="text" id="name" name="name" maxlength="200" autocomplete="name">
<label for="email">Your email</label><input type="email" id="email" name="email" maxlength="200" autocomplete="email">
<label class="check"><input type="checkbox" name="csam" value="1"> It concerns child sexual abuse material (then your name and email aren't needed)</label>
<label class="check"><input type="checkbox" name="good_faith" value="1" required> I believe in good faith that the information and allegations in this report are accurate and complete.</label>
<input class="hp" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<button type="submit">Send the report</button>
</form>
<p><small>We keep your report to handle it and to answer you (EU Digital Services Act, art. 16). The business concerned learns what was reported, not who reported it, unless the law requires it.</small></p>`
  );
}

/** GET /report/confirm?n=<id>&t=<token>: the notifier's address confirmed (then the notice may pause ads by itself). */
async function confirmNotice(request: Request, db: D1Database, brand: Brand, now: number): Promise<Response> {
  const url = new URL(request.url);
  const id = Number(url.searchParams.get("n")) || 0;
  const token = url.searchParams.get("t") || "";
  // A button, not the link itself: mail scanners that open links don't confirm anything
  if (request.method !== "POST")
    return page(brand, "Confirm your report", `<form method="post" action="${NOTICE_PATH}/confirm?n=${id}&amp;t=${escapeHtml(encodeURIComponent(token))}"><p>Confirm that you sent report #${id} from this email address.</p><button type="submit">Confirm</button></form>`);
  const r = token
    ? await db.prepare(`UPDATE dsa_notice SET confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ? AND confirm_hash = ? RETURNING id`).bind(nowIso(now), id, await sha256Hex(`dsa-notice:${token}`)).first()
    : null;
  return r ? page(brand, "Confirmed", `<p>Thank you: your report #${id} is confirmed.</p>`) : page(brand, "Link not valid", "<p>This link isn't valid; your report stays as it is.</p>", 400);
}

/** POST /report: checked, stored, a receipt to the notifier (with the link to confirm their address), the admins told. */
export async function handleNotice(request: Request, env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">, brand: Brand, now = Date.now()): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === `${NOTICE_PATH}/confirm`) return confirmNotice(request, env.DB, brand, now);
  if (path !== NOTICE_PATH) return page(brand, "Not found", "<p>Nothing here.</p>", 404);
  if (request.method === "GET") return noticeFormPage(brand, new URL(request.url).searchParams.get("url")?.slice(0, 500) || "");
  if (request.method !== "POST") return page(brand, "Not here", "<p>Use the form.</p>", 405);
  if (Number(request.headers.get("content-length") || 0) > NOTICE.maxBody) return page(brand, "Not sent", "<p>The report is too long.</p>", 413);
  const body = await request.text().catch(() => "");
  const f = new URLSearchParams(body.length <= NOTICE.maxBody ? body : "");
  const back = `<p><a href="${NOTICE_PATH}">Back to the form</a></p>`;
  // A form filled by a bot: thanked, not stored
  if (f.get("website")) return page(brand, "Thank you", "<p>Your report was received.</p>");
  const kind = f.get("kind") === "page" ? "page" : "ad";
  const urls = String(f.get("urls") || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, NOTICE.maxUrls);
  const hosts = noticeHosts(urls);
  const why = String(f.get("why") || "").trim().slice(0, NOTICE.maxText);
  const name = String(f.get("name") || "").trim().slice(0, 200);
  const email = String(f.get("email") || "").trim().slice(0, 200);
  const csam = f.get("csam") === "1";
  if (!hosts.length) return page(brand, "Not sent", `<p>Give the exact address of the ad's page or of the hosted page.</p>${back}`, 400);
  if (why.length < 20) return page(brand, "Not sent", `<p>Say why it is illegal (a few sentences).</p>${back}`, 400);
  if (!csam && (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return page(brand, "Not sent", `<p>Your name and email are needed (except for child sexual abuse material).</p>${back}`, 400);
  if (f.get("good_faith") !== "1") return page(brand, "Not sent", `<p>Tick the statement of good faith.</p>${back}`, 400);
  const ip = ipBucket(request.headers.get("cf-connecting-ip") || "");
  const ipHash = (await sha256Hex(`notice-ip:${ip}`)).slice(0, 32);
  if (!(await reserveDailyLimit(env.DB, `dsa_notice:${ipHash}`, NOTICE.perIpPerDay)) || !(await reserveDailyLimit(env.DB, "dsa_notice", NOTICE.perDay)))
    return page(brand, "Not sent", `<p>Too many reports today; try again tomorrow or write to ${escapeHtml(ADS_SELLER.support)}.</p>`, 429);
  const token = email ? b64url(crypto.getRandomValues(new Uint8Array(24))) : "";
  const cache: SiteKeyCache = new Map();
  const keys = await siteKeysOf(env.DB, hosts, cache);
  const r = await env.DB.prepare(
    `INSERT INTO dsa_notice (kind, urls, explanation, name, email, csam, good_faith, hosts, site_keys, ip_hash, status, brand, confirm_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'open', ?, ?, ?) RETURNING id`
  )
    .bind(kind, JSON.stringify(urls), why, name || null, email || null, csam ? 1 : 0, JSON.stringify(hosts), JSON.stringify(keys), ipHash, brand.id ?? null, token ? await sha256Hex(`dsa-notice:${token}`) : null, nowIso(now))
    .first<{ id: number }>();
  const id = Number(r?.id);
  const matched = await campaignsForKeys(env.DB, keys, cache, hosts);
  if (env.ADMIN_EMAILS && env.RESEND_API_KEY)
    await alertOwner(
      env,
      null,
      `DSA notice #${id}: ${kind === "ad" ? "an ad" : "a hosted page"}${csam ? " (CSAM)" : ""}`,
      `<p>${escapeHtml(urls.join(", "))}</p><p>${escapeHtml(why)}</p><p>From ${escapeHtml(name || "(anonymous)")} ${escapeHtml(email)}. Campaigns on these hosts: ${matched.length ? escapeHtml(matched.map((m) => m.id).join(", ")) : "none"}.</p><p>Decide within 24 hours (admin notice-decide {id: ${id}, decision: pause | upheld | rejected, note}); undecided, the campaigns are paused then if the notifier confirmed their address. A hosted page itself: decide by hand.</p>`
    ).catch(() => {});
  // The receipt carries nothing the sender chose but the hosts (no name, no addresses: it can't carry a message to a
  // stranger), and goes to one address at most a few times a day
  const receipt =
    !!email && !!env.RESEND_API_KEY && (await reserveDailyLimit(env.DB, `dsa_notice_to:${(await sha256Hex(`notice-to:${email.toLowerCase()}`)).slice(0, 32)}`, NOTICE.perRecipientPerDay));
  if (receipt)
    await sendPlatformEmail(
      env.RESEND_API_KEY!,
      {
        to: email,
        subject: `We received your report (#${id})`,
        textIsData: true,
        text: [
          "Hi,",
          "",
          `We received your report #${id} about pages on:`,
          ...hosts.map((h) => `- ${h}`),
          "",
          `Please confirm your email address: ${new URL(request.url).origin}${NOTICE_PATH}/confirm?n=${id}&t=${token}`,
          "",
          "We look at it and pause what it concerns within 24 hours when it is credible. We'll email you our decision and why. Answer this email to add anything.",
          "",
          brand.name
        ].join("\n"),
        look: { links: [{ url: `${new URL(request.url).origin}${NOTICE_PATH}/confirm?n=${id}&t=${token}`, button: "Confirm your email address", full: true }] },
        brand,
        replyTo: ADS_SELLER.support
      },
      `dsa-notice-${id}`
    ).catch(() => false);
  const noReceipt = !!email && !receipt ? ` We couldn't email you a receipt now (many reports to this address today): write to ${escapeHtml(ADS_SELLER.support)} with the number to confirm it.` : "";
  return page(brand, "Thank you", `<p>We received your report (#${id})${receipt ? " and emailed you a receipt with a link to confirm your address" : ""}. We look at it within 24 hours${email ? " and tell you what we decided" : ""}.${noReceipt}</p>`);
}

/** The company owners of these campaigns, with their email and brand. */
export async function ownersOf(db: D1Database, companyIds: string[]): Promise<{ company_id: string; email: string | null; brand: string | null; name: string }[]> {
  if (!companyIds.length) return [];
  const { results } = await db
    .prepare(`SELECT c.id AS company_id, u.email, u.brand, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id IN (${companyIds.map(() => "?").join(", ")})`)
    .bind(...companyIds)
    .all<{ company_id: string; email: string | null; brand: string | null; name: string }>();
  return results ?? [];
}

/** An email to each side about a notice (the statement of reasons to the business, the outcome to the notifier). Each
 *  business sees only the reported addresses on its own sites, as reported (never rebranded). */
export async function tellNotice(env: { DB: D1Database; RESEND_API_KEY?: string }, n: NoticeRow, companyIds: string[], toBusiness: string[], toNotifier: string[] | null, stage: "paused" | "decided"): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  const cache: SiteKeyCache = new Map();
  const urls: string[] = JSON.parse(n.urls || "[]");
  const keyed = await Promise.all(urls.map(async (u) => ({ u, k: await siteKeyOfUrl(env.DB, u, cache) })));
  for (const o of await ownersOf(env.DB, [...new Set(companyIds)])) {
    if (!o.email) continue;
    const own = keyed.filter((x) => x.k?.startsWith(`${o.company_id}:`)).map((x) => x.u);
    const b = brandOf(o.brand);
    await sendPlatformEmail(
      env.RESEND_API_KEY,
      { to: o.email, subject: `A report about your ads (${o.name})`, textIsData: true, text: ["Hi,", "", ...toBusiness, "", "Reported:", ...own.map((u) => `- ${u}`), "", `What was said: ${n.explanation}`, "", "You can answer this email to give your side.", "", b.name].join("\n"), brand: b, replyTo: ADS_SELLER.support },
      `dsa-notice-${n.id}-${o.company_id}-${stage}`
    ).catch(() => false);
  }
  if (toNotifier && n.email)
    await sendPlatformEmail(env.RESEND_API_KEY, { to: n.email, subject: `Our decision on your report (#${n.id})`, textIsData: true, text: ["Hi,", "", ...toNotifier, "", brandOf(n.brand).name].join("\n"), brand: brandOf(n.brand), replyTo: ADS_SELLER.support }, `dsa-notice-${n.id}-decided`).catch(() => false);
}
