// The landing page a campaign was approved with (research/ads-legal.md
// "Fraud rules": cloaking is egregious at every network): its text is kept
// when the founder approves (the confirm page's click), and read again every
// hour while the campaign runs. A material change (the words differ by more
// than LANDING.minSimilar, or a redirect off the company's own pages, or the
// page gone) pauses the campaign; it resumes once the page is back as
// approved, or after a person accepts the new page (admin landing-accept),
// else the founder proposes a new campaign.
// Pages are read through the worker's own handler (self-fetch.ts), since our
// own hosts don't route back to us from inside the worker.
import type { AdsEnv } from "./ad-network";
import { sha256Hex } from "../../platform/encode";
import { activeOwnDomains } from "../hosting/app-address";
import { SITES_DOMAINS } from "../../platform/hosts";

export const LANDING = {
  /** Read again this often while a campaign runs (ms) */
  everyMs: 3600_000,
  /** Shared word triples (Jaccard) at or above this: the same page */
  minSimilar: 0.8,
  /** Text kept, at most (characters) */
  maxText: 20_000,
  /** Redirects followed (each on the company's own pages) */
  maxHops: 3,
  userAgent: "FirmkitAdsCheck/1.0 (bot; landing page check; +https://firmkit.cc/report)"
} as const;

const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** A page's visible text: scripts, styles and tags out, entities decoded, spaces collapsed. */
export function landingText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(title|h[1-6]|p|li|a|button|div|section|span|td|th|label|option)\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) % 0x110000))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LANDING.maxText);
}

/** How alike two texts are: shared word triples over all (1: the same). */
export function similarity(a: string, b: string): number {
  const grams = (t: string) => {
    const w = t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const s = new Set<string>();
    if (w.length < 3) s.add(w.join(" "));
    for (let i = 0; i + 2 < w.length; i++) s.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
    return s;
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const g of x) if (y.has(g)) both++;
  return both / (x.size + y.size - both);
}

/** The company's own pages (its addresses here, live; its own domains). */
async function ownHost(env: AdsEnv, companyId: string, host: string): Promise<boolean> {
  const c = await env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
  if (!c) return false;
  const h = host.toLowerCase();
  if (SITES_DOMAINS.some((d) => h === `${c.slug}.${d}` || (h.endsWith(`--${c.slug}.${d}`) && !h.includes("--preview-")))) return true;
  const own = await activeOwnDomains(env.DB, companyId);
  return Object.values(own).some((x) => String(x?.production || "").toLowerCase() === h);
}

export type LandingRead = { ok: true; text: string; url: string } | { ok: false; why: string; offsite?: boolean };

/** Read a landing page: GET, redirects followed while they stay on the company's pages. */
export async function readLanding(env: AdsEnv, companyId: string, url: string): Promise<LandingRead> {
  const fetcher = env.adsPageFetch || ((r: Request) => fetch(r));
  let at = url;
  for (let hop = 0; hop <= LANDING.maxHops; hop++) {
    let u: URL;
    try {
      u = new URL(at);
    } catch {
      return { ok: false, why: "not a valid address" };
    }
    if (u.protocol !== "https:" || !(await ownHost(env, companyId, u.hostname))) return { ok: false, why: `it leads to ${u.hostname}, not the company's own pages`, offsite: true };
    let res: Response;
    try {
      res = await fetcher(new Request(u.toString(), { method: "GET", redirect: "manual", headers: { "user-agent": LANDING.userAgent, accept: "text/html" }, signal: AbortSignal.timeout(15_000) }));
    } catch (e) {
      return { ok: false, why: `it didn't load (${String((e as Error)?.message || e).slice(0, 100)})` };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      at = new URL(res.headers.get("location")!, u).toString();
      continue;
    }
    if (!res.ok) return { ok: false, why: `it answered ${res.status}` };
    const text = landingText((await res.text()).slice(0, 2_000_000));
    return { ok: true, text, url: u.toString() };
  }
  return { ok: false, why: "too many redirects" };
}

export interface LandingRow {
  campaign_id: string;
  url: string;
  spec_hash: string;
  text: string;
  text_hash: string;
  taken_at: string;
  checked_at: string | null;
  status: "ok" | "changed";
  last_text: string | null;
  last_why: string | null;
  changed_at: string | null;
}

/** Keep the page as approved (the confirm page's click; an admin's approval). */
export async function snapshotLanding(env: AdsEnv, o: { campaignId: string; companyId: string; hash: string; url: string }, now = Date.now()): Promise<{ ok: true } | { ok: false; why: string }> {
  const r = await readLanding(env, o.companyId, o.url);
  if (!r.ok) return { ok: false, why: r.why };
  if (r.text.length < 20) return { ok: false, why: "it shows almost no text" };
  await env.DB.prepare(
    `INSERT INTO ad_landing (campaign_id, url, spec_hash, text, text_hash, taken_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ok')
     ON CONFLICT(campaign_id) DO UPDATE SET url = ?2, spec_hash = ?3, text = ?4, text_hash = ?5, taken_at = ?6, checked_at = NULL, status = 'ok', last_text = NULL, last_why = NULL, changed_at = NULL`
  )
    .bind(o.campaignId, o.url, o.hash, r.text, await sha256Hex(r.text), nowIso(now))
    .run();
  return { ok: true };
}

export async function landingOf(db: D1Database, campaignId: string): Promise<LandingRow | null> {
  return db.prepare(`SELECT * FROM ad_landing WHERE campaign_id = ?`).bind(campaignId).first<LandingRow>();
}

/** Read it again (at most hourly unless forced): "same", "changed" (with why), or null (not due, no snapshot, or not read now). */
export async function checkLanding(env: AdsEnv, row: { id: string; company_id: string }, now = Date.now(), force = false): Promise<{ changed: boolean; why?: string } | null> {
  const snap = await landingOf(env.DB, row.id);
  if (!snap) return null;
  if (!force && snap.checked_at && Date.parse(snap.checked_at) > now - LANDING.everyMs) return null;
  const r = await readLanding(env, row.company_id, snap.url);
  // Not read now (a timeout, a 5xx): tried again next hour; a redirect off the company's pages is a change
  if (!r.ok && !r.offsite && !/answered 4\d\d/.test(r.why)) {
    await env.DB.prepare(`UPDATE ad_landing SET checked_at = ? WHERE campaign_id = ?`).bind(nowIso(now), row.id).run();
    return null;
  }
  const sim = r.ok ? similarity(snap.text, r.text) : 0;
  const changed = !r.ok || sim < LANDING.minSimilar;
  const why = !r.ok ? r.why : `its text changed (${Math.round(sim * 100)}% the same as approved)`;
  await env.DB.prepare(
    `UPDATE ad_landing SET checked_at = ?1, status = ?2, last_text = ?3, last_why = ?4, changed_at = CASE WHEN ?2 = 'changed' THEN COALESCE(changed_at, ?1) ELSE NULL END WHERE campaign_id = ?5`
  )
    .bind(nowIso(now), changed ? "changed" : "ok", r.ok ? r.text : null, changed ? why : null, row.id)
    .run();
  return { changed, ...(changed ? { why } : {}) };
}

/** A person accepts the page as it is now (admin landing-accept): it is the approved one from then on. */
export async function acceptLanding(db: D1Database, campaignId: string, now = Date.now()): Promise<boolean> {
  const snap = await landingOf(db, campaignId);
  if (!snap?.last_text) return false;
  await db
    .prepare(`UPDATE ad_landing SET text = last_text, text_hash = ?, taken_at = ?, status = 'ok', last_why = NULL, changed_at = NULL WHERE campaign_id = ?`)
    .bind(await sha256Hex(snap.last_text), nowIso(now), campaignId)
    .run();
  return true;
}
