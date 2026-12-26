// The company's posts after the approval (social.ts posts them, cards.ts
// keeps what went out on the post card): listPosts, deletePost and
// reschedulePost, each post's numbers, and the line per network the
// overview shows ("LinkedIn: 1.2k views · 34 clicks · 2 sign-ups").
//
// - A post is a post card's network: posted (payload._posted, the URL;
//   payload._refs what deleting and the numbers need), scheduled (status
//   scheduled: the company's alarm posts it at payload.scheduledAt,
//   cards.ts postDueScheduled), failed (payload._errors) or deleted
//   (payload._deleted).
// - Numbers per post, where the network lets this connection read them:
//   X's public metrics, Bluesky's counts (its public AppView, no token),
//   Instagram's likes and comments, a Facebook Page post's reactions,
//   comments and shares; views only with each network's insights
//   permission (social-meta.ts metaStats). LinkedIn (member post analytics
//   need a permission LinkedIn reserves for partners) and TikTok (video.list
//   isn't asked) give none. Read only when asked (listPosts), fresh for an
//   hour in the company's own database (social_post_stats; deleted before
//   30 days, and with the account: social-retention.ts), STATS_FETCHES_PER_DAY
//   reads per company and day; X also counts each post read (caps.ts x_read),
//   which the company pays (x-costs.ts): so an older post is read again less
//   often (xStatsDue).
// - Clicks and sign-ups per network: the website's visits with ?ref=<network>
//   (analytics.ts src) and its form posts from such a page (fsrc).
// - Deleting: X, LinkedIn (a profile or a page), Bluesky, Mastodon, a Facebook Page and a Google
//   Business Profile update by their APIs (the post and the replies we posted), Threads only with threads_delete;
//   Instagram's and TikTok's APIs delete nothing: the founder deletes it in
//   the app. A scheduled post is cancelled instead. Only on the founder's
//   clear word (the tools' descriptions say so).
import { tool } from "ai";
import { hasParent, parentsState, withParents } from "./post-parent";
import { z } from "zod/v4";
import { capDay, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { POST_CHANNELS, channelNetwork, isAccountChannel, postSchedule, reschedulePost } from "../../platform/cards";
import { sourceCounts } from "../analytics/analytics-summary";
import { knownTimeZone, validTimeZone } from "./post-schedule";
import type { Env } from "../../platform/types";
import { siteOf, type ToolContext } from "../../mcp/tools/context";
import { unipileByChannel } from "./unipile";
import {
  BLUESKY,
  LINKEDIN,
  NETWORK_LABEL,
  X_API,
  accessToken,
  blueskySession,
  channelAccount,
  othersTiktok,
  call,
  connectedNetworks,
  isSocialNetwork,
  markReconnect,
  publicHttpsOrigin,
  reconnectLine,
  socialAvailable,
  tokenName,
  type AccountRow,
  type Answer,
  type SocialNetwork
} from "./social";
import { isMetaNetwork, metaDelete, metaStats } from "./social-meta";
import { mastodonDelete, mastodonStats } from "./social-mastodon";
import { deleteTelegram } from "./social-telegram";
import { deleteDiscord } from "./social-discord";
import { deleteMore } from "./social-more";
import { bookPostReads, xReadRefusal } from "./x-costs";
import { xPrice } from "./x-price";
import { X_READS_PER_DAY, withToken } from "./x-read";
import { open } from "../../platform/secrets";
import { emailColleagues } from "./social-team";

export const STATS_TTL_MS = 60 * 60_000;
/** Reads of numbers at the networks, per company and UTC day (a batch counts once) */
export const STATS_FETCHES_PER_DAY = 200;
/** Posts deleted at the networks, per company and UTC day */
export const DELETES_PER_DAY = 50;
/** The overview's line per network: this many days */
export const SUMMARY_DAYS = 30;

export const STATS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS social_post_stats (
  card_id TEXT NOT NULL,
  network TEXT NOT NULL,
  stats TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, network)
)`;

export interface PostStats {
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
}

export interface PostRow {
  card: string;
  /** The card's channel: a network (the founder's own account) or an account ("<network>:<key>") */
  channel: string;
  network: string;
  /** An account named on the card (its id, listSocialAccounts) */
  account?: string;
  status: "posted" | "scheduled" | "failed" | "deleted";
  /** posted: when; scheduled: when it goes out (ISO) */
  at: string;
  /** scheduled: as the founder reads it */
  when?: string;
  /** scheduled: for which other post it waits (post-parent.ts) */
  waits?: string;
  url: string | null;
  text: string;
  /** Replies posted after it (a thread, a first comment) */
  replies?: number;
  error?: string;
  stats?: PostStats | null;
}

const parse = (s: string) => {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? (v as Record<string, any>) : {};
  } catch {
    return {};
  }
};
const excerpt = (t: unknown) => {
  const s = String(t || "").replace(/\s+/g, " ").trim();
  return s.length > 80 ? s.slice(0, 79) + "…" : s;
};

/** The posts of the company's post cards, newest first. connected: the
 *  networks a scheduled card posts on (the rest are links). */
export function postRows(sql: any, connected: string[], opts: { card?: string; network?: string; account?: string } = {}): PostRow[] {
  const cards = [...sql.exec(
    `SELECT id, status, payload, decided_at, created_at FROM card WHERE kind = 'post' AND json_valid(payload) AND (status IN ('scheduled', 'done') OR json_extract(payload, '$._posted') IS NOT NULL OR json_extract(payload, '$._errors') IS NOT NULL)${opts.card ? " AND id = ?" : ""} ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 300`,
    ...(opts.card ? [opts.card] : [])
  )] as any[];
  const rows: PostRow[] = [];
  for (const c of cards) {
    const p = parse(c.payload);
    const posted: Record<string, string> = p._posted || {};
    const deleted: Record<string, string> = p._deleted || {};
    const errors: Record<string, string> = p._errors || {};
    const refs: Record<string, string[]> = p._refs || {};
    const channels: string[] = Array.isArray(p.channels) ? p.channels : [];
    const text = excerpt(p.text);
    const when = c.status === "scheduled" ? postSchedule(p) : null;
    const other = when && hasParent(p) ? parentsState(sql, p) : null;
    const waits = other && other.at !== "posted" ? other.why : "";
    for (const n of channels) {
      const net = channelNetwork(n) || n;
      if (opts.network && n !== opts.network && net !== opts.network) continue;
      if (opts.account && n !== opts.account) continue;
      const base = { card: String(c.id), channel: n, network: net, ...(isAccountChannel(n) ? { account: n } : {}), text };
      if (posted[n]) {
        const replies = Math.max(0, (refs[n]?.length || 1) - 1);
        rows.push({
          ...base,
          status: deleted[n] ? "deleted" : "posted",
          at: deleted[n] || c.decided_at || c.created_at,
          url: posted[n],
          ...(replies ? { replies } : {}),
          ...(errors[n] ? { error: errors[n] } : {})
        });
      } else if (when && (connected.includes(n) || (!isAccountChannel(n) && p._targets?.[n]))) rows.push({ ...base, status: "scheduled", at: when.at, when: when.label, ...(waits ? { waits } : {}), url: null });
      else if (errors[n]) rows.push({ ...base, status: "failed", at: c.decided_at || c.created_at, url: null, error: errors[n] });
    }
  }
  // Scheduled first (soonest first), then the rest newest first
  return rows.sort((a, b) => (a.status === "scheduled") !== (b.status === "scheduled") ? (a.status === "scheduled" ? -1 : 1) : a.status === "scheduled" ? a.at.localeCompare(b.at) : b.at.localeCompare(a.at));
}

// ---------- The networks: what a post's ref is, its numbers, deleting ----------

/** The post's own ref (the first of payload._refs), or one read from its
 *  URL for posts from before refs were kept (X, LinkedIn, Bluesky,
 *  Facebook, Mastodon; Threads' and Instagram's URLs don't carry it). */
export function rootRef(network: string, url: string, refs: string[] | undefined, row?: Pick<AccountRow, "account_id"> | null): string | null {
  if (refs?.length) return refs[0];
  if (network === "x") return url.match(/\/status\/(\d{1,25})(\/|$|\?)/)?.[1] || null;
  if (network === "mastodon") return url.match(/^https:\/\/[^/]+\/@[^/]+\/([A-Za-z0-9_-]{1,64})$/)?.[1] || null;
  if (network === "linkedin" || network === "linkedin_page") return url.match(/\/feed\/update\/(urn:li:(?:share|ugcPost):\d{1,30})\/?$/)?.[1] || null;
  if (network === "facebook") return url.match(/facebook\.com\/(\d{1,30}(?:_\d{1,30})?)$/)?.[1] || null;
  if (network === "bluesky" && row) {
    const rkey = url.match(/\/post\/([A-Za-z0-9._~:-]{1,512})$/)?.[1];
    return rkey ? `at://${row.account_id}/app.bsky.feed.post/${rkey}` : null;
  }
  return null;
}
const atUri = (ref: string) => {
  const m = ref.split(" ")[0].match(/^at:\/\/(did:[a-z0-9:._-]{1,200})\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,512})$/);
  return m ? { uri: m[0], repo: m[1], rkey: m[2] } : null;
};

/** Numbers of several posts on one network ({ref: stats}; null: the
 *  network gives this connection none), or why not. */
async function fetchStats(env: Env, companyId: string, row: AccountRow, refs: string[], paid: (micros: number) => void): Promise<Record<string, PostStats | null> | { error: string }> {
  const n = row.network;
  const out: Record<string, PostStats | null> = {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  if (n === "x") {
    const ids = refs.filter((r) => /^\d{1,25}$/.test(r)).slice(0, 100);
    for (const r of refs) out[r] = null;
    if (!ids.length) return out;
    const poor = await xReadRefusal(env, companyId, ids.length);
    if (poor) return { error: `${poor} The numbers shown may be older.` };
    // X bills each post read: per company, then the platform's day
    for (let i = 0; i < ids.length; i++) {
      if (!(await reserveDailyLimit(env.DB, `x_read:${row.company_id}`, X_READS_PER_DAY))) return { error: `X: ${X_READS_PER_DAY} posts read today, the most a day for a company; the numbers shown may be older.` };
      if (!(await reserveDailyCap(env.DB, "x_read"))) return { error: "Reading numbers from X is paused for today on our side." };
    }
    const r = await withToken(env, row, (token) => call(`${X_API.tweets}?ids=${ids.join(",")}&tweet.fields=public_metrics`, { headers: { Authorization: `Bearer ${token}` } }));
    if ("error" in r) return r;
    if (r.status !== 200) return { error: `X didn't give the numbers (${r.status || "no answer"}).` };
    const got: any[] = Array.isArray(r.json?.data) ? r.json.data : [];
    paid(await bookPostReads(env, companyId, row.account_id, got.map((t) => String(t?.id || "")).filter((id) => /^\d{1,25}$/.test(id)), "a post's numbers"));
    for (const t of got) {
      const m = t?.public_metrics;
      if (typeof t?.id !== "string" || !m) continue;
      out[t.id] = { views: num(m.impression_count), likes: num(m.like_count), comments: num(m.reply_count), shares: num(m.retweet_count) + num(m.quote_count) };
    }
    return out;
  }
  if (n === "bluesky") {
    const uris = refs.map((r) => atUri(r)?.uri).filter((u): u is string => !!u).slice(0, 25);
    for (const r of refs) out[r] = null;
    if (!uris.length) return out;
    const r = await call(`${BLUESKY.getPosts}?${uris.map((u) => `uris=${encodeURIComponent(u)}`).join("&")}`, { headers: { Accept: "application/json" } });
    if (r.status !== 200) return { error: `Bluesky didn't give the numbers (${r.status || "no answer"}).` };
    const byUri = new Map<string, any>((Array.isArray(r.json?.posts) ? r.json.posts : []).map((p: any) => [String(p?.uri), p]));
    for (const ref of refs) {
      const p = byUri.get(atUri(ref)?.uri || "");
      if (p) out[ref] = { likes: num(p.likeCount), comments: num(p.replyCount), shares: num(p.repostCount) + num(p.quoteCount) };
    }
    return out;
  }
  if (isMetaNetwork(n)) {
    for (const ref of refs.slice(0, 25)) {
      const s = await metaStats(env, row, ref);
      if (s && "error" in s) return { error: String(s.error) };
      out[ref] = s as PostStats | null;
    }
    return out;
  }
  if (n === "mastodon") {
    // Public posts, read without a token
    for (const ref of refs.slice(0, 25)) out[ref] = await mastodonStats(row, ref);
    return out;
  }
  // LinkedIn (a profile's or a page's), TikTok: none with this connection
  for (const r of refs) out[r] = null;
  return out;
}

/** Delete one post (its refs: the post, then its replies) at the network. */
async function deleteAt(env: Env, row: AccountRow, refs: string[]): Promise<{ ok: true } | { error: string }> {
  const n = row.network;
  const label = NETWORK_LABEL[n];
  if (n === "tiktok") return { error: "TikTok's API can't delete videos: delete it in the TikTok app." };
  if (isMetaNetwork(n)) return metaDelete(env, row, refs);
  if (n === "mastodon") return mastodonDelete(env, row, refs);
  if (n === "telegram") return deleteTelegram(env, row, refs);
  if (n === "discord") return deleteDiscord(env, row, refs);
  if (n === "gbp") return (await deleteMore(env, row, refs, (force) => accessToken(env, row, force)))!;
  if (n === "youtube" || n === "reddit" || n === "pinterest") return { error: `${label} posts aren't deleted from here yet: delete it on ${label}.` };
  if (n === "x") {
    // The replies first, then the post
    for (const id of [...refs].reverse()) {
      if (!/^\d{1,25}$/.test(id)) return { error: "X: this post's id isn't known." };
      const r = await withToken(env, row, (token) => call(`${X_API.tweets}/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }));
      if ("error" in r) return r;
      if (!(r.status === 200 && r.json?.data?.deleted !== false) && r.status !== 404) return { error: `X didn't delete it (${r.status || "no answer"}).` };
    }
    return { ok: true };
  }
  if (n === "linkedin" || n === "linkedin_page") {
    // The post (its comments go with it)
    const urn = refs[0];
    if (!/^urn:li:(share|ugcPost):\d{1,30}$/.test(urn || "")) return { error: "LinkedIn: this post's id isn't known." };
    const r = await withToken(env, row, (token) =>
      call(`${LINKEDIN.posts}/${encodeURIComponent(urn)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}`, "LinkedIn-Version": env.LINKEDIN_API_VERSION || LINKEDIN.version, "X-Restli-Protocol-Version": "2.0.0", "X-RestLi-Method": "DELETE" }
      })
    );
    if ("error" in r) return r;
    if (r.status !== 204 && r.status !== 200 && r.status !== 404) return { error: `LinkedIn didn't delete it (${r.status || "no answer"}).` };
    return { ok: true };
  }
  if (n === "bluesky") {
    const password = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName("bluesky", "token"), row.token_enc);
    const pds = publicHttpsOrigin(row.pds);
    if (!password || !pds) return { error: reconnectLine("bluesky") };
    const s = await blueskySession(pds, row.account_id, password);
    if ("error" in s) {
      if (s.status === 401) await markReconnect(env.DB, row);
      return { error: s.status === 401 ? reconnectLine("bluesky") : `Bluesky didn't answer (${s.status || "no answer"}).` };
    }
    for (const ref of [...refs].reverse()) {
      const at = atUri(ref);
      if (!at || at.repo !== row.account_id) return { error: "Bluesky: this post isn't the connected account's." };
      const r = await call(`${pds}/xrpc/com.atproto.repo.deleteRecord`, {
        method: "POST",
        headers: { Authorization: `Bearer ${s.accessJwt}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ repo: row.account_id, collection: "app.bsky.feed.post", rkey: at.rkey })
      });
      if (r.status !== 200) return { error: `Bluesky didn't delete it (${r.status || "no answer"}).` };
    }
    return { ok: true };
  }
  return { error: `${label ?? n} can't delete posts here.` };
}

// ---------- The numbers, cached ----------

function cachedStats(sql: any, keys: { card: string; channel: string }[]): Map<string, { stats: PostStats | null; at: number }> {
  const out = new Map<string, { stats: PostStats | null; at: number }>();
  if (!keys.length) return out;
  sql.exec(STATS_TABLE_SQL);
  for (const r of [...sql.exec(`SELECT * FROM social_post_stats WHERE card_id IN (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => k.card))] as any[]) {
    out.set(`${r.card_id} ${r.network}`, { stats: r.stats ? (parse(r.stats) as PostStats) : null, at: Number(r.fetched_at) });
  }
  return out;
}

const DAY_MS = 86400_000;
/** Whether an X post's numbers are read again. X counts a post once a UTC
 *  day, so again on the same day is free; on a new day it costs: every day
 *  in its first three, then once a week, after a month once a month. */
export function xStatsDue(readAt: number, postedAt: number, now: number): boolean {
  if (capDay(readAt) === capDay(now)) return now - readAt > STATS_TTL_MS;
  const age = now - postedAt;
  return now - readAt > (age < 3 * DAY_MS ? STATS_TTL_MS : (age < 30 * DAY_MS ? 7 : 28) * DAY_MS);
}

/** Numbers for these posted rows: cached ones under an hour old, the rest
 *  read now (one batch per network, within the day's reads). Rows get
 *  stats (null: the network gives none); a note says what couldn't be read. */
export async function withStats(env: Env, sql: any, companyId: string, rows: PostRow[], refresh = true): Promise<string[]> {
  const posted = rows.filter((r) => r.status === "posted");
  const cache = cachedStats(sql, posted);
  const now = Date.now();
  const stale: PostRow[] = [];
  for (const r of posted) {
    const c = cache.get(`${r.card} ${r.channel}`);
    if (c) r.stats = c.stats;
    if (!c || (r.network === "x" ? xStatsDue(c.at, Date.parse(r.at) || now, now) : now - c.at > STATS_TTL_MS)) stale.push(r);
  }
  const notes: string[] = [];
  if (!refresh || !stale.length || !env?.DB) return notes;
  const cards = new Map(([...sql.exec(`SELECT id, payload, proposed_by FROM card WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(stale.map((r) => r.card))]))] as any[]).map((c) => [String(c.id), { by: (c.proposed_by as string) || "", p: parse(c.payload) }]));
  // One batch per account (each reads with its own token): its channel, and
  // for a bare network whose card it is (social.ts channelAccount)
  const byChannel = new Map<string, PostRow[]>();
  let cost = 0;
  for (const r of stale) {
    const k = JSON.stringify([r.channel, isAccountChannel(r.channel) ? "" : cards.get(r.card)?.by || ""]);
    byChannel.set(k, [...(byChannel.get(k) || []), r]);
  }
  for (const [k, list] of byChannel) {
    const [ch, by] = JSON.parse(k) as [string, string];
    const n = channelNetwork(ch) || ch;
    if (!isSocialNetwork(n) || !socialAvailable(env, n)) continue;
    const row = await channelAccount(env.DB, companyId, ch, by).catch(() => null);
    if (!row || row.last_error === "reconnect") continue;
    // The networks that give no numbers cost nothing to ask
    const free = n === "linkedin" || n === "linkedin_page" || n === "tiktok";
    if (!free && !(await reserveDailyLimit(env.DB, `social_stats:${companyId}`, STATS_FETCHES_PER_DAY))) {
      notes.push(`Numbers: ${STATS_FETCHES_PER_DAY} reads today, the most a day; the ones shown may be older.`);
      break;
    }
    const refOf = new Map<PostRow, string>();
    for (const r of list) {
      const p = cards.get(r.card)?.p || {};
      const ref = rootRef(n, String(p._posted?.[ch] || ""), p._refs?.[ch], row);
      if (ref) refOf.set(r, ref);
    }
    const got = refOf.size ? await fetchStats(env, companyId, row, [...new Set(refOf.values())], (m) => (cost += m)).catch(() => ({ error: `${NETWORK_LABEL[n]} didn't answer.` })) : {};
    if ("error" in got) {
      notes.push(`${NETWORK_LABEL[n]}: ${got.error}`);
      continue;
    }
    for (const r of list) {
      const ref = refOf.get(r);
      const stats = ref && ref in got ? (got as Record<string, PostStats | null>)[ref] : null;
      r.stats = stats;
      sql.exec(
        "INSERT INTO social_post_stats (card_id, network, stats, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(card_id, network) DO UPDATE SET stats = excluded.stats, fetched_at = excluded.fetched_at",
        r.card,
        ch,
        stats ? JSON.stringify(stats) : null,
        now
      );
    }
  }
  if (cost) notes.push(`X: reading these numbers cost ${xPrice(cost)} from the wallet (X's price + 10%).`);
  return notes;
}

/** 1234 -> "1.2k" */
export const compactNumber = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n)).replace(/\.0([kM])$/, "$1");
const plural = (n: number, one: string, many = one + "s") => `${compactNumber(n)} ${n === 1 ? one : many}`;

export interface NetworkSummary {
  network: string;
  label: string;
  posts: number;
  /** Sums of the cached numbers (null: the network gives none) */
  views: number | null;
  likes: number | null;
  /** Visits to the website with ?ref=<network>, and sign-ups from them */
  clicks: number;
  signups: number;
  line: string;
}

/** Per network the company posted on in the last SUMMARY_DAYS days: its
 *  posts, the cached numbers (never read now), the clicks and sign-ups
 *  ?ref=<network> brought. Reads only the company's own database. */
export function networkSummary(sql: any, now = Date.now()): NetworkSummary[] {
  let rows: PostRow[];
  try {
    rows = postRows(sql, []).filter((r) => r.status === "posted" && Date.parse(r.at) >= now - SUMMARY_DAYS * 86400_000);
  } catch {
    return [];
  }
  const networks = POST_CHANNELS.filter((n) => rows.some((r) => r.network === n));
  if (!networks.length) return [];
  let cache = new Map<string, { stats: PostStats | null; at: number }>();
  try {
    cache = cachedStats(sql, rows);
  } catch {}
  const visits = sourceCounts(sql, networks, SUMMARY_DAYS, now);
  return networks.map((n) => {
    const mine = rows.filter((r) => r.network === n);
    const stats = mine.map((r) => cache.get(`${r.card} ${r.channel}`)?.stats).filter((s): s is PostStats => !!s);
    const sum = (k: keyof PostStats) => (stats.some((s) => typeof s[k] === "number") ? stats.reduce((a, s) => a + (s[k] || 0), 0) : null);
    const views = sum("views");
    const likes = sum("likes");
    const v = visits[n] || { clicks: 0, signups: 0 };
    const label = NETWORK_LABEL[n as SocialNetwork] || ({ reddit: "Reddit" } as Record<string, string>)[n] || n;
    const parts = [plural(mine.length, "post"), ...(views !== null ? [plural(views, "view")] : likes !== null ? [plural(likes, "like")] : []), plural(v.clicks, "click"), plural(v.signups, "sign-up")];
    return { network: n, label, posts: mine.length, views, likes, clicks: v.clicks, signups: v.signups, line: `${label}: ${parts.join(" · ")}` };
  });
}

// ---------- The tools ----------

const statsText = (s: PostStats | null | undefined) =>
  s ? [s.views !== undefined ? plural(s.views, "view") : "", s.likes !== undefined ? plural(s.likes, "like") : "", s.comments !== undefined ? plural(s.comments, "comment") : "", s.shares !== undefined ? plural(s.shares, "share") : ""].filter(Boolean).join(" · ") : "";

export function socialPostTools(ctx: ToolContext) {
  const site = () => siteOf(ctx);
  const networks = z.enum(POST_CHANNELS);
  /** A channel of a card's: a network, or one account ("<network>:<key>") */
  const channelOf = z.string().describe('A network (all its accounts) or an account id, e.g. "linkedin:3fa9c2d1e0"');
  return {
    listPosts: tool({
      description:
        "The posts per network (posted with link and numbers, scheduled, failed, deleted), and per network for 30 days: posts, views, clicks and sign-ups.",
      inputSchema: z.object({
        network: networks.optional().describe("Only this network"),
        account: z.string().optional().describe("Only this account id"),
        card: z.string().optional().describe("Only this post card"),
        status: z.enum(["posted", "scheduled", "failed", "deleted"]).optional(),
        stats: z.boolean().default(true).describe("Read the numbers (cached an hour); false: cached only"),
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional().describe("next from the last page")
      }),
      execute: async ({ network, account, card, status, stats, limit, cursor }) => {
        const connected = ctx.env ? await connectedNetworks(ctx.env, ctx.companyId) : [];
        let rows = postRows(ctx.sql, connected, { card, network, account: account?.trim().toLowerCase() });
        if (status) rows = rows.filter((r) => r.status === status);
        const start = Math.max(0, Number(cursor) || 0);
        const page = rows.slice(start, start + limit);
        const notes = ctx.env ? await withStats(ctx.env, ctx.sql, ctx.companyId, page, stats) : [];
        const summary = networkSummary(ctx.sql).map((s) => s.line);
        return {
          posts: page.map(({ channel: _c, ...r }) => ({ ...r, ...(r.stats !== undefined ? { stats: r.stats ? statsText(r.stats) || "none yet" : "not given by this network" } : {}) })),
          ...(start + limit < rows.length ? { next: String(start + limit) } : {}),
          total: rows.length,
          last30Days: summary,
          ...(notes.length ? { notes } : {}),
          ...(rows.some((r) => r.status === "scheduled" && /UTC$/.test(r.when || "")) ? { timeZone: "Times are UTC: the founder's time zone isn't known (changePost reschedule timeZone, or requestApproval payload.timeZone)." } : {})
        };
      }
    }),

    deletePost: tool({
      description:
        "Delete a published post at the network (with its thread and first comment), or cancel a scheduled one. Not on Instagram, TikTok, YouTube, Reddit or Pinterest: the founder deletes it there. Can't be undone: only when the founder clearly asks for this post to go.",
      inputSchema: z.object({
        card: z.string().describe("The post card's id (socialMedia posts)"),
        network: channelOf.optional().describe("Only there (default: everywhere it went or is scheduled)")
      }),
      execute: async ({ card, network }) => {
        const row = [...ctx.sql.exec("SELECT * FROM card WHERE id = ? AND kind = 'post'", card)][0] as any;
        if (!row) return { error: "No post card with this id (socialMedia posts lists them)." };
        const p = parse(row.payload);
        if (row.status === "sending") return { error: "This post is going out right now: try again in a minute (socialMedia posts shows it)." };
        // A network names its every account on the card; an account's id, that one
        const matches = (ch: string) => !network || ch === network || channelNetwork(ch) === network;
        if (row.status === "scheduled") {
          const channels: string[] = Array.isArray(p.channels) ? p.channels : [];
          const gone = channels.filter(matches);
          if (network && !gone.length) return { error: `This scheduled post isn't for ${network}.` };
          if (network && gone.length < channels.length) {
            const left = channels.filter((c) => !gone.includes(c));
            // Only its channels and its approved accounts for those change
            const done = [...ctx.sql.exec(
              `UPDATE card SET payload = json_remove(json_set(payload, '$.channels', json(?)), ${gone.map(() => "?").join(", ")}) WHERE id = ? AND status = 'scheduled' RETURNING id`,
              JSON.stringify(left),
              ...gone.map((ch) => `$._targets."${ch}"`),
              card
            )].length > 0;
            if (!done) return { error: "This post changed just now: socialMedia posts shows it." };
            return { cancelled: gone, stillScheduled: left, when: postSchedule(p)?.label };
          }
          const done = [...ctx.sql.exec("UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE id = ? AND status = 'scheduled' RETURNING id", new Date().toISOString(), "Cancelled before it was posted.", card)].length > 0;
          if (!done) return { error: "This post changed just now: socialMedia posts shows it." };
          ctx.onDataChange?.("schedule");
          return { cancelled: channels, note: "Cancelled: nothing was posted." };
        }
        const posted: Record<string, string> = p._posted || {};
        const deleted: Record<string, string> = { ...(p._deleted || {}) };
        const targets = Object.keys(posted).filter((n) => !deleted[n] && matches(n));
        if (!targets.length) return { error: network ? `It isn't on ${network} (or was deleted already).` : "Nothing of this card is posted (or it was deleted already)." };
        if (!ctx.env) return { error: "Deleting isn't available here." };
        const results: Record<string, string> = {};
        for (const ch of targets) {
          const n = channelNetwork(ch) || ch;
          if (!isSocialNetwork(n)) {
            results[ch] = "posted by hand: delete it there.";
            continue;
          }
          if (n === "instagram" || n === "tiktok") {
            results[ch] = `${NETWORK_LABEL[n]}'s API can't delete posts: the founder deletes it in the ${NETWORK_LABEL[n]} app (${posted[ch]}).`;
            continue;
          }
          // The account it was posted from (an account's channel), or the founder's own
          const acct = await channelAccount(ctx.db, ctx.companyId, ch, row.proposed_by).catch(() => null);
          if (!acct && isAccountChannel(ch) && (await unipileByChannel(ctx.db, ctx.companyId, ch).catch(() => null))) {
            results[ch] = `posted through Unipile, which can't delete it: the founder deletes it on ${NETWORK_LABEL[n]} (${posted[ch]}).`;
            continue;
          }
          if (!acct || !socialAvailable(ctx.env, n)) {
            results[ch] = `No ${NETWORK_LABEL[n]} account is connected${isAccountChannel(ch) ? ` as ${ch}` : ""}: delete it there (${posted[ch]}).`;
            continue;
          }
          const refs: string[] | undefined = p._refs?.[ch];
          const root = rootRef(n, posted[ch], refs, acct);
          if (!root) {
            results[ch] = `its id wasn't kept: delete it on ${NETWORK_LABEL[n]} (${posted[ch]}).`;
            continue;
          }
          if (!(await reserveDailyLimit(ctx.db, `social_deletes:${ctx.companyId}`, DELETES_PER_DAY))) {
            results[ch] = `${DELETES_PER_DAY} deletes today, the most a day. Try again tomorrow.`;
            continue;
          }
          const out = await deleteAt(ctx.env, acct, refs?.length ? refs : [root]);
          if ("error" in out) results[ch] = out.error;
          else {
            deleted[ch] = new Date().toISOString();
            results[ch] = "deleted";
          }
        }
        // Stored with the card (cards.ts keeps _deleted through edits): only
        // $._deleted changes, merged into what the card holds now
        const now = Object.fromEntries(Object.entries(deleted).filter(([n]) => !(p._deleted || {})[n]));
        if (Object.keys(now).length) {
          ctx.sql.exec(
            "UPDATE card SET payload = json_set(payload, '$._deleted', json_patch(COALESCE(json_extract(payload, '$._deleted'), '{}'), json(?))) WHERE id = ? AND json_valid(payload)",
            JSON.stringify(now),
            card
          );
        }
        const gone = Object.entries(results).filter(([, v]) => v === "deleted").map(([k]) => k);
        return { deleted: gone, ...(gone.length < targets.length ? { notDeleted: Object.fromEntries(Object.entries(results).filter(([, v]) => v !== "deleted")) } : {}) };
      }
    }),

    reschedulePost: tool({
      description:
        'Move a scheduled post to another time, or unschedule it (scheduledAt ""): then it waits for approval again. Only on the founder\'s word.',
      inputSchema: z.object({
        card: z.string().describe("The post card's id (socialMedia posts)"),
        scheduledAt: z.string().describe('ISO with offset, at most 90 days ahead; "" unschedules'),
        timeZone: z.string().optional().describe("The founder's time zone, e.g. Europe/Amsterdam")
      }),
      execute: async ({ card, scheduledAt, timeZone }) => {
        if (timeZone !== undefined && timeZone !== "" && !validTimeZone(timeZone)) return { error: 'timeZone: an IANA time zone, e.g. "Europe/Amsterdam".' };
        // On somebody's own TikTok, approved or now moved by anyone else: it waits for them again (social.ts tiktokOwnYes)
        const row = [...ctx.sql.exec("SELECT payload, proposed_by FROM card WHERE id = ? AND kind = 'post' AND status = 'scheduled'", card)][0] as { payload: string; proposed_by: string | null } | undefined;
        const p = row && scheduledAt.trim() ? parse(row.payload) : null;
        const theirs = p && ((await othersTiktok(ctx.db, ctx.companyId, p.channels || [], row!.proposed_by, ctx.mcp?.userId)) || (await othersTiktok(ctx.db, ctx.companyId, p.channels || [], row!.proposed_by, p._approver)));
        const out = reschedulePost(ctx.sql, site(), card, scheduledAt.trim() ? scheduledAt.trim() : null, timeZone || undefined, theirs?.name);
        if ("error" in out) return out;
        ctx.onDataChange?.("schedule");
        if (out.reapprove && theirs) {
          ctx.onDataChange?.("card");
          return { card, waitsForApproval: true, note: `The new time (${postSchedule(out.card.payload)?.label}) waits for approval again. ${theirs.line}` };
        }
        // A colleague approved the old time: they are asked again (social-team.ts)
        if (out.reapprove) {
          const sent = await emailColleagues(ctx, { ...out.card, payload: withParents(ctx.sql, out.card.payload) }).catch(() => ({ emailed: [] as string[] }));
          ctx.onDataChange?.("card");
          return {
            card,
            waitsForApproval: true,
            note: `${out.reapprove} approved it for the old time, so the new time (${postSchedule(out.card.payload)?.label}) waits for approval again: theirs${sent.emailed.length ? " (emailed now)" : ""} or the founder's (listApprovals).`
          };
        }
        const when = postSchedule(out.card.payload);
        return when
          ? { card, scheduled: when.label, at: when.at, ...(when.zoneKnown ? {} : { note: "In UTC: give timeZone to show the founder's time." }) }
          : { card, unscheduled: true, note: "It waits in the approvals (listApprovals) again." };
      }
    })
  };
}

/** The founder's time zone, when it is known (whoami). */
export const companyTimeZone = (sql: any) => knownTimeZone(sql);
