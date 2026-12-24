// A slug a company stopped using stays its own for SLUG_HOLD_DAYS
// (slug_hold, migration 0159): after a rename (updateCompany) and when the
// company is deleted (into the trash, or at once). A slug is the company's
// email address (<slug>@openpolsia.app, @firmkit.cloud) and its hosts
// (<slug>.openpolsia.app, <app>--<slug>), so another company taking it
// would get the old company's mail and links. Until it ends:
// - no other company gets it (updateCompany, createCompanyRecord);
// - at most SLUG_HOLDS_KEPT per company (the newest), and at most
//   SLUG_RENAMES_PER_DAY renames a day, so a company can't hoard slugs;
// - the company itself takes it back (updateCompany, a restore from the
//   trash keeps its slug);
// - a deleted company's slug (in the trash or wiped): its owner may give it
//   to another company they own (updateCompany; e.g. everything moved into
//   a new company in the EU, the old one deleted). The hold goes; a restore
//   of the deleted one then gets a new slug (company-trash.ts putBack).
//   Never for a team admin, never another user's (takeOverHold);
// - mail to a renamed company's old address bounces with the new one
//   (worker.ts email), and git URLs under the old slug go on to the new one
//   (repos-host.ts).
// Read before the migration: no table, nothing held.

export const SLUG_HOLD_DAYS = 365;
/** A company's newest old slugs held at once; an older one is free again */
export const SLUG_HOLDS_KEPT = 5;
/** Slug changes a company may make a day (updateCompany; paid: paidCeiling) */
export const SLUG_RENAMES_PER_DAY = 3;

export type SlugHoldReason = "rename" | "deleted";

const noTable = (e: unknown) => /no such table/i.test(String(e));
/** Before migration 0196: no owner_id */
const noColumn = (e: unknown) => /no such column/i.test(String(e));

const iso = (ms: number) => new Date(ms).toISOString();

/** The SQL that holds the company's current slug for it (its row in
 *  "company" must still be there): ?1 company id, ?2 reason, ?3 until, ?4 now.
 *  A hold another company had becomes this one's with no owner (migration
 *  0196): a deleted company's owner never follows the slug to the next one. */
const HOLD_CURRENT_SQL = `INSERT INTO slug_hold (slug, company_id, reason, held_until, created_at)
  SELECT slug, id, ?2, ?3, ?4 FROM "company" WHERE id = ?1
  ON CONFLICT(slug) DO UPDATE SET company_id = excluded.company_id, reason = excluded.reason, held_until = excluded.held_until, created_at = excluded.created_at, owner_id = NULL`;
/** The same before migration 0196 (no owner_id yet) */
const HOLD_CURRENT_SQL_0195 = HOLD_CURRENT_SQL.replace(", owner_id = NULL", "");

/** Hold the slug the company has now, for SLUG_HOLD_DAYS (before its row
 *  goes, or before it changes); its holds past the newest SLUG_HOLDS_KEPT go. */
export async function holdCurrentSlug(db: D1Database, companyId: string, reason: SlugHoldReason, now = Date.now()): Promise<void> {
  const hold = (sql: string) =>
    db.batch([
      db.prepare(sql).bind(companyId, reason, iso(now + SLUG_HOLD_DAYS * 86_400_000), iso(now)),
      db
        .prepare(`DELETE FROM slug_hold WHERE company_id = ?1 AND slug NOT IN (SELECT slug FROM slug_hold WHERE company_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)`)
        .bind(companyId, SLUG_HOLDS_KEPT)
    ]);
  await hold(HOLD_CURRENT_SQL)
    .catch((e) => {
      if (noColumn(e)) return hold(HOLD_CURRENT_SQL_0195);
      throw e;
    })
    .catch((e) => {
      if (!noTable(e)) throw e;
    });
  // Deleted: who owned it, on all its holds (migration 0196), for a handover
  // to another company of theirs. Not after its row went (the trash's wipe):
  // stamped at the delete already
  if (reason === "deleted") {
    await db
      .prepare(`UPDATE slug_hold SET owner_id = (SELECT user_id FROM "company" WHERE id = ?1) WHERE company_id = ?1 AND EXISTS (SELECT 1 FROM "company" WHERE id = ?1)`)
      .bind(companyId)
      .run()
      .catch((e) => {
        if (!noTable(e) && !noColumn(e)) throw e;
      });
  }
}

/** The company a slug is held for now, else null. */
export async function slugHeldFor(db: D1Database, slug: string, now = Date.now()): Promise<string | null> {
  const row = await db
    .prepare(`SELECT company_id FROM slug_hold WHERE slug = ? AND held_until > ?`)
    .bind(slug, iso(now))
    .first<{ company_id: string }>()
    .catch((e) => {
      if (noTable(e)) return null;
      throw e;
    });
  return row?.company_id ?? null;
}

/** Held for another company than this one. */
export async function slugHeldByOther(db: D1Database, slug: string, companyId: string, now = Date.now()): Promise<boolean> {
  const holder = await slugHeldFor(db, slug, now);
  return !!holder && holder !== companyId;
}

/** SQL for a WHERE: slug ?s isn't held for a company other than ?c (?t: now). */
export const NOT_HELD_BY_OTHER_SQL = (s: string, c: string, t: string) => `NOT EXISTS (SELECT 1 FROM slug_hold WHERE slug = ${s} AND company_id != ${c} AND held_until > ${t})`;

/** The owner of a deleted holder (not in "company"): the trash's, else the
 *  one stamped at the delete (migration 0196). ?h: the hold's alias. */
const DELETED_OWNER_SQL = (h: string) => `COALESCE((SELECT t.user_id FROM company_trash t WHERE t.company_id = ${h}.company_id), ${h}.owner_id)`;
/** Before migration 0196: the trash's only */
const DELETED_OWNER_SQL_0195 = (h: string) => `(SELECT t.user_id FROM company_trash t WHERE t.company_id = ${h}.company_id)`;

/** One that runs again without owner_id before migration 0196 (col: false). */
async function withOwnerColumn<T>(run: (owner: (h: string) => string, col: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(DELETED_OWNER_SQL, true);
  } catch (e) {
    if (!noColumn(e)) throw e;
    return run(DELETED_OWNER_SQL_0195, false);
  }
}

export interface DeletedHold {
  /** The deleted company it is held for */
  companyId: string;
  /** Its name while it is in the trash (restorable), else null */
  name: string | null;
  reason: SlugHoldReason;
  /** Its owner: the caller */
  ownerId: string;
}

/** The slug is held now for a deleted company (in the trash or wiped) whose
 *  owner was userId, and userId owns companyId, which wants it: else null.
 *  Nobody else learns whose it is (updateCompany answers "taken"). */
export async function ownDeletedHold(db: D1Database, slug: string, companyId: string, userId: string, now = Date.now()): Promise<DeletedHold | null> {
  if (!userId) return null;
  const row = await withOwnerColumn((owner) =>
    db
      .prepare(
        `SELECT h.company_id, h.reason, (SELECT t.name FROM company_trash t WHERE t.company_id = h.company_id) AS name FROM slug_hold h
          WHERE h.slug = ?1 AND h.held_until > ?2 AND h.company_id != ?3
            AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = h.company_id)
            AND ${owner("h")} = ?4
            AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?3 AND c.user_id = ?4)`
      )
      .bind(slug, iso(now), companyId, userId)
      .first<{ company_id: string; reason: SlugHoldReason; name: string | null }>()
  ).catch((e) => {
    if (noTable(e)) return null;
    throw e;
  });
  return row ? { companyId: row.company_id, name: row.name ?? null, reason: row.reason, ownerId: userId } : null;
}

/** The deleted company's hold on the slug becomes companyId's own, in one
 *  statement that checks ownDeletedHold's rule again (a restore, a delete or
 *  a change of owner in between: nothing moves). Its reason is 'deleted'
 *  meanwhile, so no mail bounces with companyId's slug of now (renamedTo),
 *  and no owner: it is a live company's hold now (holdCurrentSlug stamps one
 *  at a delete). The rename takes it then, and the hold goes (dropOwnHold). */
export async function takeOverHold(db: D1Database, slug: string, from: string, companyId: string, userId: string, now = Date.now()): Promise<boolean> {
  if (!userId || from === companyId) return false;
  const r = await withOwnerColumn((owner, col) =>
    db
      .prepare(
        `UPDATE slug_hold SET company_id = ?3, reason = 'deleted'${col ? ", owner_id = NULL" : ""} WHERE slug = ?1 AND company_id = ?2 AND held_until > ?5
           AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?2)
           AND ${owner("slug_hold")} = ?4
           AND EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?3 AND c.user_id = ?4)`
      )
      .bind(slug, from, companyId, userId, iso(now))
      .run()
  ).catch((e) => {
    if (noTable(e)) return null;
    throw e;
  });
  return !!r?.meta?.changes;
}

/** The rename didn't go through after takeOverHold: the hold is the deleted
 *  company's again, as it was, with its owner. */
export async function giveBackHold(db: D1Database, slug: string, to: DeletedHold, companyId: string): Promise<void> {
  await withOwnerColumn((_, col) =>
    db
      .prepare(`UPDATE slug_hold SET company_id = ?3, reason = ?4${col ? ", owner_id = ?5" : ""} WHERE slug = ?1 AND company_id = ?2`)
      .bind(slug, companyId, to.companyId, to.reason, ...(col ? [to.ownerId] : []))
      .run()
  ).catch((e) => {
    if (!noTable(e)) throw e;
  });
}

/** The company uses its held slug again: the hold goes. */
export async function dropOwnHold(db: D1Database, slug: string, companyId: string): Promise<void> {
  await db
    .prepare(`DELETE FROM slug_hold WHERE slug = ? AND company_id = ?`)
    .bind(slug, companyId)
    .run()
    .catch((e) => {
      if (!noTable(e)) throw e;
    });
}

/** The slug now of the company that had this one before (a rename held
 *  now, or migration 0037's "_" to "-"), else null. */
export async function renamedTo(db: D1Database, oldSlug: string, now = Date.now()): Promise<string | null> {
  if (!/^[a-z0-9_-]{1,63}$/.test(oldSlug)) return null;
  const held = await db
    .prepare(`SELECT c.slug FROM slug_hold h JOIN "company" c ON c.id = h.company_id WHERE h.slug = ? AND h.reason = 'rename' AND h.held_until > ?`)
    .bind(oldSlug, iso(now))
    .first<{ slug: string }>()
    .catch((e) => {
      if (noTable(e)) return null;
      throw e;
    });
  if (held?.slug && held.slug !== oldSlug) return held.slug;
  const old = await db
    .prepare(`SELECT c.slug FROM slug_rename r JOIN "company" c ON c.id = r.company_id WHERE r.old_slug = ? AND r.renamed_at IS NOT NULL`)
    .bind(oldSlug)
    .first<{ slug: string }>()
    .catch((e) => {
      if (noTable(e)) return null;
      throw e;
    });
  return old?.slug && old.slug !== oldSlug ? old.slug : null;
}

/** A few slugs to try instead of a taken one, made from it alone (nothing
 *  about other companies' slugs is read): valid, not reserved, at most
 *  `max` characters. */
export function slugSuggestions(slug: string, max: number, ok: (s: string) => boolean): string[] {
  const base = slug.slice(0, max);
  const cut = (s: string) => s.slice(0, max).replace(/-+$/, "");
  const room = (suffix: string) => cut(base.slice(0, Math.max(1, max - suffix.length)).replace(/-+$/, "") + suffix);
  const out = [room("-hq"), room("-co"), cut("get-" + base), room("-app"), room("-team"), room("-2")];
  return [...new Set(out)].filter((s) => s !== slug && ok(s)).slice(0, 4);
}
