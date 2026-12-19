// Platform-wide daily caps (across all companies), stored in D1: a guard
// against one bad day costing a lot, for things that start without the
// founder (clones, domain emails) or that the AI does (Git commits, links).
// reserveDailyLimit is the same counter for any key, e.g. per company
// (outgoing fetches of free companies' apps, see apps.ts). DailyCounter
// counts on the same rows in batches: a high guard that nothing waits for.

export const DAILY_CAPS = {
  /** Git commits pushed to Artifacts (see repos.ts; also 50 per company). */
  repo_commit: 3000,
  /** Read-only clone links made (see repos.ts; also 20 per company). */
  repo_link: 1000,
  /** Pack requests (git-upload-pack POSTs) to the public clone proxy (see
   *  repos-host.ts; every Git request also counts per IP and per company). */
  repo_clone: 100_000,
  /** Emails to founders about their own domain (live, stuck, released; see domain-setup.ts). */
  domain_email: 300,
  /** The mail in of companies' email tests (setupEmail test, mail-test.ts;
   *  also MAIL_TESTS_PER_DAY per company) */
  mail_test_email: 1000,
  /** DNS checks from the public share page (/domain-steps/..., see domain-setup.ts). */
  domain_share_check: 5000,
  /** Domains bought (a Checkout page made) for all companies (domain-sales.ts;
   *  also 3 per company). Low until we know how it is used. */
  domain_buy: 10,
  /** Emails to founders about live refunds and disputes (stripe-connect.ts). */
  payment_email: 2000,
  /** Reminders to finish live Stripe onboarding (stripe-onboarding-reminder.ts;
   *  at most 2 per account) */
  payment_onboarding_email: 200,
  /** Emails to founders about their apps' monthly budget (80%, reached;
   *  once a month each per company, see usage.ts). */
  usage_email: 2000,
  /** Weekly updates the founders' weekly review routines email them
   *  (sendWeeklyUpdate; also 3 per company, see weekly-review.ts). */
  weekly_update_email: 3000,
  /** Reminders to set up the weekly review (weekly-review.ts; at most 4
   *  per company, one a week, one a day per founder). */
  weekly_nudge_email: 1000,
  /** Daily ideas emails (ideas/; one a day per founder) */
  ideas_email: 3000,
  /** Emails to founders whose apps' email was paused (app-mail.ts; once
   *  per pause) */
  app_mail_email: 500,
  /** Emails asking an outside address to confirm it takes forwarded mail
   *  (mail-routes.ts; also FORWARD_CONFIRMS_PER_DAY per company) */
  mail_forward_confirm: 500,
  /** Companies' incoming email sent on to their owners (owner-mail.ts; also
   *  OWNER_MAILS_PER_DAY per company). Low while it is new (review, 16 Dec 2026) */
  owner_mail: 300,
  /** Emails to owners about their sign-ups (signup-mail.ts) */
  signup_mail: 2000,
  /** New OAuth clients registered for MCP (dynamic client registration, see
   *  mcp-oauth.ts; also REGISTER_PER_IP per IP address or IPv6 /64; the same
   *  public client registered again counts nothing) */
  mcp_register: 20_000,
  /** Client ID metadata documents fetched for MCP (see mcp-oauth.ts; also
   *  30 per IP address or IPv6 /64) */
  mcp_cimd_fetch: 20_000,
  /** Posts to X from founders' accounts (social.ts; X bills each post;
   *  also POSTS_PER_DAY per company) */
  x_post: 2000,
  /** Posts read back from X for their numbers (social-posts.ts; X bills
   *  each read; cached an hour, also STATS_FETCHES_PER_DAY per company) */
  x_read: 5000,
  /** DM events read from X (inbox-x-dm.ts; X lists $0.010 each, so at most
   *  about $30 a day; also X_DM_READS_PER_DAY per company) */
  x_dm_read: 3000,
  /** Emails to founders whose scheduled post failed (social-posts.ts,
   *  company-do.ts; once per card and failure) */
  social_email: 1000,
  /** Uploads to YouTube from founders' channels (social-youtube.ts): the
   *  API project's own Video Uploads quota bucket (videos.insert: 1 unit a
   *  call, 100 a day and 100 a minute per project, apart from the 10,000
   *  units of the other endpoints; developers.google.com/youtube/v3/
   *  determine_quota_cost). More needs Google's quota extension (after the
   *  compliance audit): then raise this */
  youtube_upload: 100,
  /** Agent trials started without a sign-in (POST /trial, mcp-trial.ts;
   *  also TRIALS_PER_IP and TRIALS_PER_ASN). Reaching it alerts the owner */
  agent_trial: 300,
  /** Notices to every account (notices.ts: terms, prices, who runs the
   *  service; an admin call per batch). A day takes about
   *  this many accounts; the rest goes the next day */
  notice_email: 3000,
  /** Sign-in emails from the sign-in page, all addresses (sign-in.ts: a
   *  link, or which provider to use; also per IP, per address and IP, and
   *  per address). 80% alerts the owner; reached, the page says to use
   *  Google or Microsoft */
  signin_email: 3000,
  /** Messages, comments and posts sent through Unipile from founders' own
   *  accounts (unipile.ts; also UNIPILE_ACCOUNT_DAY per account) */
  unipile_send: 3000
} as const;
export type CapKind = keyof typeof DAILY_CAPS;

/** Per account connected through Unipile and UTC day (unipile.ts, key
 *  unipile_<kind>:<account key>). Unipile logs in with the founder's own
 *  session, which the networks don't allow: far below what Unipile says
 *  they tolerate (about 100 actions a day on LinkedIn, 100 a day and 10 an
 *  hour on Instagram), so a founder's account doesn't stand out. Only
 *  answers to people who wrote first or commented, and the founder's own
 *  posts: no cold outreach. Connection invites, the main cause of LinkedIn
 *  restrictions, stay off (0: nothing sends them). reads: requests for the
 *  comments on its own posts (the inbox's own SOCIAL_READS_PER_DAY counts
 *  the polls: social/inbox-caps.ts). */
export const UNIPILE_ACCOUNT_DAY = { dm: 20, reply: 20, post: 3, invite: 0, reads: 40 } as const;

/** Per company and UTC day: the bytes outside agents may upload over MCP
 *  (uploadLink, mcp-upload.ts; the unpacked files counted, with
 *  reserveDailyAmount under the key mcp_upload:<companyId>). One upload
 *  may be as large as this too. */
export const MCP_UPLOAD_BYTES_PER_DAY = 50 * 1024 * 1024;
/** Photos from a chat made ready for a company's apps a day by the Images
 *  binding (files/photo.ts, key chat_photo:<companyId>; lifted when paid).
 *  Apart from the images API's count, which the live apps use */
export const CHAT_PHOTOS_PER_DAY = 100;
/** DNS record changes a company makes a day (the domains tool and the
 *  domain page alike, key domain_dns:<companyId>; ten times when paid) */
export const DNS_CHANGES_PER_DAY = 200;

/** Per grant and UTC day: earlier versions an outside agent's edits and
 *  uploads keep in the trash (key mcp_versions:<grantId>). Apart from the
 *  delete budget, so editing never blocks deleting. */
export const MCP_VERSIONS_PER_DAY = 1000;

const CREATE = `CREATE TABLE IF NOT EXISTS daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))`;

/** Take one place of today's cap. False when the cap is reached or D1 fails
 *  (these are optional extras, so they stop rather than run unbounded). */
export async function reserveDailyCap(db: D1Database, kind: CapKind): Promise<boolean> {
  return reserveDailyLimit(db, kind, DAILY_CAPS[kind]);
}

/** Take one of today's `limit` places for `key` (UTC day). False when they
 *  are used up or D1 fails. */
export async function reserveDailyLimit(db: D1Database, key: string, limit: number): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const reserve = () =>
    db
      .prepare(
        `INSERT INTO daily_cap (day, kind, n) VALUES (?1, ?2, 1)
         ON CONFLICT(day, kind) DO UPDATE SET n = n + 1 WHERE n < ?3
         RETURNING n`
      )
      .bind(day, key, limit)
      .first();
  try {
    return !!(await reserve());
  } catch (e) {
    // The table comes with migrations/0013_daily_caps.sql; create it if
    // that hasn't run yet
    try {
      await db.prepare(CREATE).run();
      return !!(await reserve());
    } catch (e2) {
      console.error("reserveDailyCap failed", String(e2).slice(0, 200));
      return false;
    }
  }
}

/** One at a time for `what` (a charge of one user): its release, or null
 *  while another one runs. Ends by itself after FOR_MS: a call that died, or
 *  one that keeps it on purpose. A row of daily_cap: day "lock-<what>" (the
 *  daily prune never reaches that), n since when (ms). Throws when D1 fails. */
const FOR_MS = 5 * 60_000;
export async function lockFor(db: D1Database, what: string): Promise<(() => Promise<void>) | null> {
  const day = `lock-${what}`;
  const at = Date.now();
  const got = await db
    .prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?1, 'lock', ?2) ON CONFLICT(day, kind) DO UPDATE SET n = ?2 WHERE n < ?3 RETURNING n`)
    .bind(day, at, at - FOR_MS)
    .first();
  if (!got) return null;
  return async () => {
    await db.prepare(`DELETE FROM daily_cap WHERE day = ? AND n = ?`).bind(day, at).run().catch((e) => console.error("lock not released", String(e).slice(0, 120)));
  };
}

/** Today's UTC day, the day key of daily_cap ("2026-12-06"). */
export function capDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Add `amount` to the day's total for `key` (default today, UTC) when it
 *  stays within `limit`. False when it wouldn't, or D1 fails. */
export async function reserveDailyAmount(db: D1Database, key: string, amount: number, limit: number, day: string = capDay()): Promise<boolean> {
  if (!(amount >= 0) || amount > limit) return false;
  try {
    return !!(await db
      .prepare(
        `INSERT INTO daily_cap (day, kind, n) VALUES (?1, ?2, ?3)
         ON CONFLICT(day, kind) DO UPDATE SET n = n + ?3 WHERE n + ?3 <= ?4
         RETURNING n`
      )
      .bind(day, key, amount, limit)
      .first());
  } catch (e) {
    console.error("reserveDailyAmount failed", String(e).slice(0, 200));
    return false;
  }
}

/** Give back part of an amount reserved with reserveDailyAmount, on the
 *  day it was reserved (the reservation was an upper bound: app-ai.ts
 *  reserves the most a call can cost, then returns what it didn't use).
 *  Never below 0; errors logged. */
export async function releaseDailyAmount(db: D1Database, key: string, amount: number, day: string): Promise<void> {
  if (!(amount > 0)) return;
  try {
    await db.prepare(`UPDATE daily_cap SET n = MAX(0, n - ?1) WHERE day = ?2 AND kind = ?3`).bind(amount, day, key).run();
  } catch (e) {
    console.error("releaseDailyAmount failed", String(e).slice(0, 200));
  }
}

/** Add `amount` to the day's total for `key` with no limit: what was used
 *  beyond a reservation (app-ai.ts: a model's own token count over the
 *  estimate) still counts, so the next reservation sees it. The day's new
 *  total, or null when D1 failed (logged). */
export async function addDailyAmount(db: D1Database, key: string, amount: number, day: string): Promise<number | null> {
  if (!(amount > 0)) return null;
  try {
    const row = await db
      .prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, kind) DO UPDATE SET n = n + ?3 RETURNING n`)
      .bind(day, key, amount)
      .first<{ n: number }>();
    return row ? Number(row.n) : null;
  } catch (e) {
    console.error("addDailyAmount failed", String(e).slice(0, 200));
    return null;
  }
}

/**
 * A day's count (UTC) that nothing waits for, for a high guard on a hot
 * path: each isolate counts in memory, and adds its count to the shared row
 * after `every` of them or `everyMs` (the first at once), which tells it
 * the total of all isolates. So the limit may be passed, per isolate, by
 * `every` plus what it lets through while D1 answers. With D1 slow or down
 * an isolate goes by what it knows and counted itself: nothing is refused
 * for it, and a loop in one isolate still stops. A batch whose write failed
 * isn't sent again (it may have arrived).
 */
export class DailyCounter {
  private day = "";
  /** Per key: the most the total is known to be (with this isolate's own),
   *  what isn't in D1 yet, and when it last went there */
  private counts = new Map<string, { seen: number; unsent: number; at: number }>();
  constructor(private o: { every?: number; everyMs?: number; now?: () => number } = {}) {}

  /** Forget all (tests: as a new isolate) */
  reset() {
    this.counts.clear();
  }

  /** Count one; false when the limit is reached (then nothing is counted).
   *  `onTotal` hears each new total and the one before that batch: of all
   *  isolates, one sees a given number passed. */
  take(db: D1Database, key: string, limit: number, waitUntil?: (p: Promise<unknown>) => void, onTotal?: (before: number, total: number) => unknown): boolean {
    const now = this.o.now?.() ?? Date.now();
    const day = capDay(now);
    if (day !== this.day) {
      this.day = day;
      this.counts.clear();
    }
    let c = this.counts.get(key);
    if (!c) this.counts.set(key, (c = { seen: 0, unsent: 0, at: -Infinity }));
    if (c.seen >= limit) return false;
    c.seen++;
    c.unsent++;
    if (c.unsent >= (this.o.every ?? 1000) || now - c.at >= (this.o.everyMs ?? 5_000)) {
      const sent = this.send(db, key, day, c, onTotal);
      c.at = now;
      waitUntil?.(sent);
    }
    return true;
  }

  private async send(db: D1Database, key: string, day: string, c: { seen: number; unsent: number }, onTotal?: (before: number, total: number) => unknown): Promise<void> {
    const n = c.unsent;
    c.unsent = 0;
    const total = await addDailyAmount(db, key, n, day);
    if (total === null) return;
    c.seen = Math.max(c.seen, total + c.unsent);
    try {
      await onTotal?.(total - n, total);
    } catch (e) {
      console.error("DailyCounter: onTotal failed", String(e).slice(0, 200));
    }
  }
}

/** Drop the counters of earlier days (the per-IP ones of the clone proxy add
 *  rows every day); run by the daily cron. */
export async function pruneDailyCaps(db: D1Database, keepDays = 7): Promise<void> {
  const before = new Date(Date.now() - keepDays * 86400000).toISOString().slice(0, 10);
  await db.prepare("DELETE FROM daily_cap WHERE day < ?").bind(before).run();
}

/** A company's owner (company.user_id), kept per isolate for a few minutes:
 *  the free limits that hold per account (an account can make many free
 *  companies) are keyed by it. Null when D1 doesn't say. */
const OWNER_MS = 5 * 60_000;
const owners = new Map<string, { id: string | null; at: number }>();
export async function companyOwner(db: D1Database | undefined, companyId: string): Promise<string | null> {
  const got = owners.get(companyId);
  if (got && Date.now() - got.at < OWNER_MS) return got.id;
  if (!db) return null;
  try {
    const row = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string | null }>();
    const id = row?.user_id ? String(row.user_id) : null;
    if (owners.size > 5000) owners.clear();
    if (id) owners.set(companyId, { id, at: Date.now() });
    return id;
  } catch (e) {
    console.error("companyOwner failed", String(e).slice(0, 200));
    return got?.id ?? null;
  }
}
/** The day's key of a free limit: per owner account when D1 says who that
 *  is, else per company. */
export async function freeKey(db: D1Database | undefined, kind: string, companyId: string): Promise<string> {
  const owner = await companyOwner(db, companyId);
  return owner ? `${kind}_acct:${owner}` : `${kind}:${companyId}`;
}
