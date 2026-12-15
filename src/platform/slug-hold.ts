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

const iso = (ms: number) => new Date(ms).toISOString();

/** The SQL that holds the company's current slug for it (its row in
 *  "company" must still be there): ?1 company id, ?2 reason, ?3 until, ?4 now. */
const HOLD_CURRENT_SQL = `INSERT INTO slug_hold (slug, company_id, reason, held_until, created_at)
  SELECT slug, id, ?2, ?3, ?4 FROM "company" WHERE id = ?1
  ON CONFLICT(slug) DO UPDATE SET company_id = excluded.company_id, reason = excluded.reason, held_until = excluded.held_until, created_at = excluded.created_at`;

/** Hold the slug the company has now, for SLUG_HOLD_DAYS (before its row
 *  goes, or before it changes); its holds past the newest SLUG_HOLDS_KEPT go. */
export async function holdCurrentSlug(db: D1Database, companyId: string, reason: SlugHoldReason, now = Date.now()): Promise<void> {
  await db
    .batch([
      db.prepare(HOLD_CURRENT_SQL).bind(companyId, reason, iso(now + SLUG_HOLD_DAYS * 86_400_000), iso(now)),
      db
        .prepare(`DELETE FROM slug_hold WHERE company_id = ?1 AND slug NOT IN (SELECT slug FROM slug_hold WHERE company_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2)`)
        .bind(companyId, SLUG_HOLDS_KEPT)
    ])
    .catch((e) => {
      if (!noTable(e)) throw e;
    });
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
