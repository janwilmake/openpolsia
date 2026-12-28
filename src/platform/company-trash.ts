// A deleted company can come back for 7 days.
//
// It must look deleted to everything at once, so its row leaves "company"
// for company_trash (migration 0132): every list, host, slug, mail address,
// cron and member check asks that table and finds nothing. Its object
// (company-do.ts trashOn) answers as a wiped one, with its data inside.
// What is outside ends as with a real delete (companies.ts): ads, wallet,
// own domains, email domain, Stripe, social accounts, calls. The
// phone and bought domains went before (mcp/delete-keeps.ts).
// - Its own domains are free at once; its slug is held for it for a year
//   (slug-hold.ts), so nobody else gets its mail or hosts and a restore
//   keeps its slug (one taken anyway, from before the hold, or given by its
//   owner to another company of theirs, updateCompany: it gets a new one).
//   Own domains are connected again by the founder.
// - Restored: row first, then the object, then the trash row goes. Cut off
//   in between, the next restore or the cron (sweepCompanyTrash) finishes.
// - After TRASH_DAYS the cron deletes it for good (deleteCompanyEverything);
//   deleting the account does that at once (account.ts). No restore from
//   purge_at on: what is inside may be half gone then.
// Both take the company's lock (company-lock.ts).
import { endPayer } from "../capabilities/payments/payer";
import { LOST_COMPANY } from "../mcp/mcp-oauth";
import { beforeMigration } from "../capabilities/domains/host-routes";
import { recordAudit, type SignIn } from "./audit";
import { deleteCompanyEverything, endConnections, endMoney, releaseOutside } from "./companies";
import { lockCompany } from "./company-lock";
import { dropOwnHold, holdCurrentSlug, slugHeldByOther } from "./slug-hold";
import { newCompanySlug, toSlug } from "./slugs";
import { TRASH_DAYS } from "./trash";
import { monthOf } from "./usage";
import type { Env } from "./types";
import { companyDo } from "./company-region";

type WaitUntil = (p: Promise<unknown>) => void;

interface TrashRow {
  company_id: string;
  user_id: string;
  name: string;
  company: string;
  again: string;
  wallet_month: string | null;
  deleted_at: string;
  purge_at: string;
}
interface TrashStub {
  trashOn(): Promise<void>;
  trashOff(slug: string): Promise<void>;
}
const stubOf = (env: Env, id: string) => companyDo(env, id) as unknown as TrashStub;

/** What restoreFromTrash takes for a company */
export const COMPANY_TRASH_PREFIX = "company:";

export interface TrashedCompany {
  id: string;
  name: string;
  restoreUntil: string;
  notBack?: string[];
}
/** The user's own companies that can come back, the last one first. closed:
 *  what to call one that takes only its own organisation's AI (ai-access.ts;
 *  asked by a connection that isn't one) in place of its name. */
export async function trashedCompanies(db: D1Database, userId: string, closed?: string, now = Date.now()): Promise<TrashedCompany[]> {
  const { results } = await db
    .prepare(`SELECT company_id, name, again, purge_at, json_extract(company, '$.ai_access') AS ai FROM company_trash WHERE user_id = ? AND purge_at > ? ORDER BY deleted_at DESC`)
    .bind(userId, new Date(now).toISOString())
    .all<TrashRow & { ai: string | null }>();
  return (results ?? []).map((r) => {
    const again = JSON.parse(r.again) as string[];
    return { id: COMPANY_TRASH_PREFIX + r.company_id, name: closed && r.ai === "managed" ? closed : r.name, restoreUntil: r.purge_at, ...(again.length ? { notBack: again } : {}) };
  });
}

/** What a restore doesn't bring back, as far as this company has it. */
export async function notBack(db: D1Database, companyId: string): Promise<string[]> {
  const of = async (sql: string) => ((await db.prepare(sql).bind(companyId).all<{ x: string }>()).results ?? []).map((r) => r.x);
  const [hosts, mail, social, stripe, ads, repos, payer, users, catchalls] = await Promise.all([
    of(`SELECT hostname AS x FROM custom_domain WHERE company_id = ? AND added_by IS NULL ORDER BY hostname`),
    of(`SELECT domain AS x FROM mail_domain WHERE company_id = ? ORDER BY domain`),
    of(`SELECT network AS x FROM social_account WHERE company_id = ? LIMIT 1`),
    of(`SELECT account_id AS x FROM stripe_account WHERE company_id = ?1 AND mode = 'live' UNION ALL SELECT account_id FROM stripe_shared_company WHERE company_id = ?1 AND ended_at IS NULL`),
    of(`SELECT id AS x FROM ad_campaign WHERE company_id = ? AND status IN ('approved', 'launching', 'active', 'paused') LIMIT 1`),
    of(`SELECT name AS x FROM company_repo WHERE company_id = ? LIMIT 1`),
    of(`SELECT user_id AS x FROM company_payer WHERE company_id = ? AND ended_at IS NULL`),
    // The ones its apps added for their users (app-user-domains.ts)
    of(`SELECT app_name AS x FROM custom_domain WHERE company_id = ? AND added_by IS NOT NULL LIMIT 1`),
    of(`SELECT '*.' || zone AS x FROM domain_catchall WHERE company_id = ? AND state != 'removing' ORDER BY zone`).catch(beforeMigration([] as string[]))
  ]);
  return [
    hosts.length ? `own domains (${hosts.join(", ")}): connect them again` : "",
    catchalls.length ? `every subdomain to one app (${catchalls.join(", ")}): turn it on again` : "",
    users.length ? "the domains its apps' users connected: they connect them again" : "",
    mail.length ? `email on ${mail.join(", ")}: set it up again` : "",
    stripe.length ? "the Stripe connection: set up payments again (the money and history stay in Stripe)" : "",
    social.length ? "social accounts: connect them again" : "",
    ads.length ? "ads: they end for good" : "",
    repos.length ? "clone and push links of repos: make new ones" : "",
    payer.length ? "who pays for it: the owner again" : ""
  ].filter(Boolean);
}

/** A deleted company goes to the trash. The caller has the lock and has read
 *  the owner; gone: the second read, in the same statement, found another
 *  one. lost: what the founder's choice ended before (its phone number).
 *  again: all that an undo doesn't bring back. */
export async function trashCompany(env: Env, o: { companyId: string; userId: string; lost?: string[]; via: string; signedIn: SignIn | null }, now = Date.now()): Promise<{ name: string; until: string; again: string[] } | { gone: true }> {
  const { companyId, userId } = o;
  const db = env.DB;
  const again = [...(o.lost ?? []), ...(await notBack(db, companyId))];
  // The money first: it reads who pays from the company's row. The wallet's
  // month closes with the row below: cut off before that, nothing is closed
  await endMoney(env, companyId, true);
  await endPayer(env, companyId, "deleted", { tell: false }).catch((e) => console.log("payer end on company trash failed", String(e).slice(0, 120)));
  const row = await db.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, userId).first<Record<string, unknown>>();
  if (!row) return { gone: true };
  const at = new Date(now).toISOString();
  const until = new Date(now + TRASH_DAYS * 86_400_000).toISOString();
  // Its slug stays its own for a year (before the row goes: read from it)
  await holdCurrentSlug(db, companyId, "deleted", now);
  const [, , left] = await db.batch([
    db
      .prepare(
        `INSERT OR REPLACE INTO company_trash (company_id, user_id, name, company, again, wallet_month, deleted_at, purge_at)
         SELECT id, user_id, name, ?3, ?4, (SELECT month FROM wallet_month WHERE company_id = ?1 AND month = ?5 AND closed = 0), ?6, ?7 FROM "company" WHERE id = ?1 AND user_id = ?2`
      )
      .bind(companyId, userId, JSON.stringify(row), JSON.stringify(again), monthOf(now), at, until),
    db
      .prepare(`UPDATE wallet_month SET closed = 1, updated_at = ?2 WHERE company_id = ?1 AND closed = 0 AND EXISTS (SELECT 1 FROM "company" WHERE id = ?1 AND user_id = ?3)`)
      .bind(companyId, at, userId),
    db.prepare(`DELETE FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, userId),
    // No deleteCompany code made before (also one made while a confirm link waited) counts after a restore (delete-company.ts spendCodes)
    db.prepare(`UPDATE company_delete_code SET used_at = ?2 WHERE company_id = ?1 AND used_at IS NULL`).bind(companyId, now)
  ]);
  if (!left?.meta?.changes) return { gone: true };
  // From here on nobody finds it
  await recordAudit(db, { companyId, kind: "user", actorId: userId, via: o.via, signedIn: o.signedIn, action: "company.delete" });
  await endOutside(env, companyId).catch((e) => console.error("company trash: not all ended, the cron goes on", companyId, String(e).slice(0, 200)));
  return { name: String(row.name), until, again };
}

/** What still runs ends, the object failing or not. Can run again. */
async function endOutside(env: Env, companyId: string): Promise<void> {
  const [object] = await Promise.allSettled([stubOf(env, companyId).trashOn()]);
  await endConnections(env, companyId, true);
  await releaseOutside(env, companyId);
  if (object.status === "rejected") throw object.reason;
  await env.DB.prepare(`UPDATE company_trash SET ended_at = ? WHERE company_id = ?`).bind(new Date().toISOString(), companyId).run();
}

/** slugTo: the owner's company that has its old slug now (they gave it) */
export type Restored = { company: { id: string; name: string; slug: string }; slugWas?: string; slugTo?: string; again: string[] } | { error: string };

/** Put a deleted company back, for its owner, until its days are over. */
export async function restoreCompany(env: Env, companyId: string, userId: string, by: { via: string; signedIn: SignIn }, now = Date.now()): Promise<Restored> {
  const read = () => env.DB.prepare(`SELECT * FROM company_trash WHERE company_id = ? AND user_id = ? AND purge_at > ?`).bind(companyId, userId, new Date(now).toISOString()).first<TrashRow>();
  const none = { error: "No deleted company of yours has this id (a company can come back for 7 days)." };
  if (!(await read())) return none;
  const lock = await lockCompany(env.DB, companyId, "delete");
  if ("busy" in lock) return { error: "It is being deleted or restored right now. Try again in a minute." };
  try {
    const t = await read();
    return t ? await putBack(env, t, by, now) : none;
  } finally {
    await lock.release();
  }
}

async function putBack(env: Env, t: TrashRow, by: { via: string; signedIn: SignIn }, now: number): Promise<Restored> {
  const db = env.DB;
  const id = t.company_id;
  // First: no deleteCompany code from before the delete counts for it again
  await db.prepare(`UPDATE company_delete_code SET used_at = ? WHERE company_id = ? AND used_at IS NULL`).bind(now, id).run();
  const was = JSON.parse(t.company) as Record<string, unknown> & { slug: string; name: string };
  const here = () => db.prepare(`SELECT id, name, slug FROM "company" WHERE id = ?`).bind(id).first<{ id: string; name: string; slug: string }>();
  const cols = Object.keys(was);
  // Its slug while it is free, else a new one: the first of these nobody has or holds
  const slugs = [was.slug, newCompanySlug(t.name, id), `co-${toSlug(id).replace(/-/g, "").slice(0, 12)}`];
  for (const slug of slugs) {
    if (await here()) break;
    if (await slugHeldByOther(db, slug, id)) continue;
    const row: Record<string, unknown> = { ...was, slug, last_used_at: new Date(now).toISOString() };
    await db
      .prepare(
        `INSERT INTO "company" (${cols.map((c) => `"${c}"`).join(", ")}) SELECT ${cols.map(() => "?").join(", ")}
         WHERE NOT EXISTS (SELECT 1 FROM "company" WHERE slug = ?) AND EXISTS (SELECT 1 FROM company_trash WHERE company_id = ?) ON CONFLICT DO NOTHING`
      )
      .bind(...cols.map((c) => row[c] ?? null), slug, id)
      .run();
  }
  const company = await here();
  if (!company) return { error: "It couldn't be put back. Try again in a minute." };
  // Its slug in use again: no longer held
  await dropOwnHold(db, company.slug, id);
  // The wallet goes on with the month it closed, nothing held
  if (t.wallet_month === monthOf(now)) {
    await db.prepare(`UPDATE wallet_month SET closed = 0, held_micros = booked_micros, updated_at = ? WHERE company_id = ? AND month = ? AND closed = 1`).bind(new Date(now).toISOString(), id, t.wallet_month).run();
  }
  // New ads are possible again (the old ones ended)
  await db.prepare(`UPDATE ad_profile SET ended_at = NULL, ended_reason = NULL WHERE company_id = ? AND ended_reason = 'company deleted'`).bind(id).run();
  await stubOf(env, id).trashOff(company.slug);
  await db.batch([
    db.prepare(`DELETE FROM company_trash WHERE company_id = ?`).bind(id),
    // The chats that worked on it do again (mcp-oauth.ts forgetMcpCompany)
    db.prepare(`UPDATE mcp_grant SET company_id = ?1 WHERE company_id = ?2 || ?1`).bind(id, LOST_COMPANY),
    db.prepare(`UPDATE mcp_session SET company_id = ?1 WHERE company_id = ?2 || ?1`).bind(id, LOST_COMPANY)
  ]);
  await recordAudit(db, { companyId: id, kind: "user", actorId: t.user_id, ...by, action: "company.restore" });
  // Its slug went to another company of the owner's (slug-hold.ts): that one's name, theirs to see
  const to = company.slug !== was.slug ? await db.prepare(`SELECT name FROM "company" WHERE slug = ? AND user_id = ?`).bind(was.slug, t.user_id).first<{ name: string }>() : null;
  return { company, ...(company.slug !== was.slug ? { slugWas: was.slug } : {}), ...(to ? { slugTo: to.name } : {}), again: JSON.parse(t.again) as string[] };
}

/** A few at a time, from the 15-minute cron: companies past their days go
 *  for good; a delete or a restore that was cut off is finished. */
export async function sweepCompanyTrash(env: Env, waitUntil: WaitUntil, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT t.*, c.id AS back FROM company_trash t LEFT JOIN "company" c ON c.id = t.company_id
      WHERE c.id IS NOT NULL OR t.purge_at <= ?1 OR (t.ended_at IS NULL AND t.deleted_at < ?2) ORDER BY random() LIMIT 5`
  )
    .bind(new Date(now).toISOString(), new Date(now - 10 * 60_000).toISOString())
    .all<TrashRow & { back: string | null }>();
  let n = 0;
  for (const t of results ?? []) {
    const lock = await lockCompany(env.DB, t.company_id, "delete");
    if ("busy" in lock) continue;
    try {
      // As it is now: the ones before it took a while, and it can have been
      // restored, and deleted again with new days
      const still = await env.DB.prepare(`SELECT c.id AS back FROM company_trash t LEFT JOIN "company" c ON c.id = t.company_id WHERE t.company_id = ? AND t.purge_at = ?`)
        .bind(t.company_id, t.purge_at)
        .first<{ back: string | null }>();
      if (!still) continue;
      if (still.back) await putBack(env, t, { via: "cron", signedIn: "system" }, now);
      else if (t.purge_at <= new Date(now).toISOString()) await deleteCompanyEverything(env, waitUntil, { id: t.company_id }, t.user_id);
      else await endOutside(env, t.company_id);
      n++;
    } catch (e) {
      console.error("company trash: not done, tried again", t.company_id, String(e).slice(0, 200));
    } finally {
      await lock.release();
    }
  }
  return n;
}
