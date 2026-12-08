// The landing page a campaign was approved with (research/ads-legal.md
// "Fraud rules": cloaking is egregious at every network): its text is kept
// when the founder approves (the confirm page's click), and read again every
// hour while the campaign runs. A material change pauses the campaign:
// - the words differ (fewer than LANDING.minSimilar of them shared), or a
//   redirect off the company's own pages, or the page gone (404, 410), on
//   two readings in a row an hour apart (one odd reading, a deploy, a slot
//   list or a date, isn't one);
// A slow page, a 408, a 429, a 5xx, or the company's domains not readable
// is "not read now". A page with almost no text (rendered in the browser)
// is watched for redirects and removal only. Text hidden from visitors
// (hidden, display:none) isn't counted, and it is read as a browser would
// ask (no sign of a check in the request).
// It resumes once the page is back as approved, or after a person accepts the
// new page (admin landing-accept); else the founder proposes a new campaign.
// Pages are read only through the worker's own handler (self-fetch.ts: our
// own hosts don't route back to us from a subrequest); without it nothing is read.
import type { AdsEnv } from "./ad-network";
import { sha256Hex } from "../../platform/encode";
import { LIVE_STATUSES } from "../hosting/app-address";
import { SITES_DOMAINS } from "../../platform/hosts";

export const LANDING = {
  /** Read again this often while a campaign runs (ms) */
  everyMs: 3600_000,
  /** Shared words (Jaccard) at or above this: the same page */
  minSimilar: 0.7,
  /** Readings in a row that differ before it counts as a change */
  changedReads: 2,
  /** Below this many characters of text the words aren't compared (a page rendered in the browser) */
  minText: 100,
  /** Text kept, at most (characters); the page read, at most (bytes) */
  maxText: 20_000,
  maxBytes: 1_000_000,
  /** A page that doesn't answer within this isn't read now (ms) */
  timeoutMs: 15_000,
  /** Redirects followed (each on the company's own pages) */
  maxHops: 3,
  /** Pages read per tick, at most (each is rendered in-process; the rest wait for the next tick) */
  perTick: 25,
  /** As a visitor's browser asks: a page can't serve the approved text to the check alone */
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
} as const;

const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** A page's visible text: scripts, styles and tags out, entities decoded, spaces collapsed. */
export function landingText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    // Hidden from visitors (padding to keep the words alike): out, as far as a pattern can tell
    .replace(/<([a-z][a-z0-9]*)\b[^>]*?(?:\shidden(?=[\s>=\/])|aria-hidden\s*=\s*["']?true|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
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

/** How alike two texts are: the words they share over all their words (1: the same). */
export function similarity(a: string, b: string): number {
  const words = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
  const x = words(a);
  const y = words(b);
  if (!x.size && !y.size) return 1;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** The company's own pages: its live addresses here, and every verified domain of its that is served (any app; an
 *  apex and its www both). A database that can't be read throws (the caller: not read now, never a change). */
async function ownHost(env: AdsEnv, companyId: string, host: string): Promise<boolean> {
  const c = await env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
  if (!c) return false;
  const h = host.toLowerCase().replace(/\.$/, "");
  if (SITES_DOMAINS.some((d) => h === `${c.slug}.${d}` || (h.endsWith(`--${c.slug}.${d}`) && !h.includes("--preview-")))) return true;
  const own = await env.DB.prepare(
    `SELECT 1 AS x FROM custom_domain WHERE company_id = ? AND hostname = ? AND verified_at IS NOT NULL AND status IN (${LIVE_STATUSES.map(() => "?").join(", ")}) AND COALESCE(env, 'production') != 'preview' LIMIT 1`
  )
    .bind(companyId, h, ...LIVE_STATUSES)
    .first();
  return !!own;
}

/** ok: its text; else why, and whether that is a change (gone, or off the company's pages) or just not read now. */
export type LandingRead = { ok: true; text: string; url: string } | { ok: false; why: string; change: boolean };

/** At most `max` bytes of a body as text. */
async function bodyText(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.byteLength, all.length - at));
    all.set(part, at);
    at += part.byteLength;
    if (at >= all.length) break;
  }
  return new TextDecoder().decode(all);
}

/** Within ms, or null. */
const within = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** Read a landing page: GET, redirects followed while they stay on the company's pages. */
export async function readLanding(env: AdsEnv, companyId: string, url: string): Promise<LandingRead> {
  const fetcher = env.adsPageFetch;
  if (!fetcher) return { ok: false, why: "not readable from here", change: false };
  let at = url;
  for (let hop = 0; hop <= LANDING.maxHops; hop++) {
    let u: URL;
    try {
      u = new URL(at);
    } catch {
      return { ok: false, why: "not a valid address", change: true };
    }
    let own: boolean;
    try {
      own = u.protocol === "https:" && (await ownHost(env, companyId, u.hostname));
    } catch (e) {
      return { ok: false, why: `the company's domains weren't readable (${String((e as Error)?.message || e).slice(0, 100)})`, change: false };
    }
    if (!own) return { ok: false, why: `it leads to ${u.hostname}, not the company's own pages`, change: true };
    let res: Response | null;
    try {
      // In-process, so the request's own signal can't stop it: a race does
      res = await within(fetcher(new Request(u.toString(), { method: "GET", redirect: "manual", headers: { "user-agent": LANDING.userAgent, accept: "text/html" } })), LANDING.timeoutMs);
    } catch (e) {
      return { ok: false, why: `it didn't load (${String((e as Error)?.message || e).slice(0, 100)})`, change: false };
    }
    if (!res) return { ok: false, why: "it didn't answer in time", change: false };
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      at = new URL(res.headers.get("location")!, u).toString();
      continue;
    }
    // Gone is a change; busy, slow or broken is "not read now"
    if (!res.ok) return { ok: false, why: `it answered ${res.status}`, change: res.status === 404 || res.status === 410 };
    const html = await within(bodyText(res, LANDING.maxBytes), LANDING.timeoutMs);
    if (html === null) return { ok: false, why: "it didn't answer in time", change: false };
    return { ok: true, text: landingText(html), url: u.toString() };
  }
  return { ok: false, why: "too many redirects", change: true };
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
  changed_reads: number;
}

/** Keep the page as approved (the confirm page's click). */
export async function snapshotLanding(env: AdsEnv, o: { campaignId: string; companyId: string; hash: string; url: string }, now = Date.now()): Promise<{ ok: true } | { ok: false; why: string }> {
  const r = await readLanding(env, o.companyId, o.url);
  if (!r.ok) return { ok: false, why: r.why };
  await env.DB.prepare(
    `INSERT INTO ad_landing (campaign_id, url, spec_hash, text, text_hash, taken_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ok')
     ON CONFLICT(campaign_id) DO UPDATE SET url = ?2, spec_hash = ?3, text = ?4, text_hash = ?5, taken_at = ?6, checked_at = NULL, status = 'ok', last_text = NULL, last_why = NULL, changed_at = NULL, changed_reads = 0`
  )
    .bind(o.campaignId, o.url, o.hash, r.text, await sha256Hex(r.text), nowIso(now))
    .run();
  return { ok: true };
}

export async function landingOf(db: D1Database, campaignId: string): Promise<LandingRow | null> {
  return db.prepare(`SELECT * FROM ad_landing WHERE campaign_id = ?`).bind(campaignId).first<LandingRow>();
}

/** Pages left to read in this tick (LANDING.perTick) */
export type LandingBudget = { left: number };

/** Read it again (at most hourly unless forced): changed or not (with why), or null (not due, no snapshot, the tick's
 *  budget used up, or not read now). */
export async function checkLanding(env: AdsEnv, row: { id: string; company_id: string }, now = Date.now(), force = false, budget?: LandingBudget): Promise<{ changed: boolean; why?: string } | null> {
  if (!env.adsPageFetch) return null;
  const snap = await landingOf(env.DB, row.id);
  if (!snap) return null;
  if (!force && snap.checked_at && Date.parse(snap.checked_at) > now - LANDING.everyMs) return null;
  if (budget) {
    if (budget.left <= 0) return null;
    budget.left--;
  }
  const r = await readLanding(env, row.company_id, snap.url);
  if (!r.ok && !r.change) {
    await env.DB.prepare(`UPDATE ad_landing SET checked_at = ? WHERE campaign_id = ?`).bind(nowIso(now), row.id).run();
    return null;
  }
  // Too little text to compare (a page drawn in the browser): only gone or off-site count
  const short = snap.text.length < LANDING.minText;
  const sim = r.ok ? (short ? 1 : similarity(snap.text, r.text)) : 0;
  const differs = !r.ok || sim < LANDING.minSimilar;
  // Different words, gone or off-site: on two readings in a row (an hour apart), so a deploy or a lagging domain check isn't one
  const reads = differs ? snap.changed_reads + 1 : 0;
  const changed = differs && reads >= LANDING.changedReads;
  const why = !r.ok ? r.why : `its text changed (${Math.round(sim * 100)}% of its words the same as approved)`;
  await env.DB.prepare(
    `UPDATE ad_landing SET checked_at = ?1, status = ?2, last_text = ?3, last_why = ?4, changed_reads = ?6, changed_at = CASE WHEN ?2 = 'changed' THEN COALESCE(changed_at, ?1) ELSE NULL END WHERE campaign_id = ?5`
  )
    .bind(nowIso(now), changed ? "changed" : "ok", r.ok ? r.text : null, differs ? why : null, row.id, reads)
    .run();
  return { changed, ...(differs ? { why } : {}) };
}

/** A person accepts the page as it is now (admin landing-accept): it is the approved one from then on. */
export async function acceptLanding(db: D1Database, campaignId: string, now = Date.now()): Promise<boolean> {
  const snap = await landingOf(db, campaignId);
  if (!snap?.last_text) return false;
  await db
    .prepare(`UPDATE ad_landing SET text = last_text, text_hash = ?, taken_at = ?, status = 'ok', last_why = NULL, changed_at = NULL, changed_reads = 0 WHERE campaign_id = ?`)
    .bind(await sha256Hex(snap.last_text), nowIso(now), campaignId)
    .run();
  return true;
}
