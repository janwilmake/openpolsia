// A company under another one, per person (the agency model: a client or a
// sub-company; migration 0108): company_parent holds one row per (user,
// company). Each member has their own structure; nobody else sees it or is
// changed by it, and a new owner after a handover starts with none.
// - A row counts only while the user is in both companies (owner or
//   member): one they left, or that was deleted, leaves the child at the
//   top (read time; rows go with a deleted company and a deleted account).
// - Up to MAX_NESTING levels below a top-level company; no loops, never
//   under itself. Moving a company moves its subtree (children point to it).
// Set by updateCompany / createCompany parent (MCP) and the company page's
// "Under" select (worker.ts); /dashboard shows the tree (overview.ts).
import { accessSql, withMembers } from "./members";

/** Levels below a top-level company: top → child → grandchild → great-grandchild */
export const MAX_NESTING = 3;

/** Why a placement was refused: the page shows a fixed line per code */
export type PlacementCode = "company" | "parent" | "self" | "loop" | "depth" | "off";
export type PlacementResult = { ok: true; parent: { id: string; name: string; slug: string } | null } | { error: string; code: PlacementCode };

/** A query on company_parent before migration 0108 is applied */
export const parentsMissing = (e: unknown): boolean => /no such table: (main\.)?company_parent/i.test(String((e as Error)?.message ?? e));

type Row = { company_id: string; parent_id: string };

/** The user's own rows, child → parent, as stored (empty before 0108) */
export async function placementRows(db: D1Database, userId: string): Promise<Row[]> {
  try {
    const { results } = await db.prepare(`SELECT company_id, parent_id FROM company_parent WHERE user_id = ?`).bind(userId).all<Row>();
    return results || [];
  } catch (e) {
    if (!parentsMissing(e)) console.error("company parents not read", String(e).slice(0, 160));
    return [];
  }
}

/** The rows that count: both companies the user's now (ids) */
export function effectiveParents(rows: Row[], ids: Set<string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of rows) if (r.company_id !== r.parent_id && ids.has(r.company_id) && ids.has(r.parent_id)) map.set(r.company_id, r.parent_id);
  return map;
}

/** The list (in its own order, A to Z) as a tree: each company followed by
 *  its children in the same order, with its depth (0: top). A company a
 *  loop or a lost parent would hide shows at the top; deeper than
 *  MAX_NESTING (rows from before access came back) shows at MAX_NESTING. */
export function treeOrder<T extends { id: string }>(list: T[], parents: Map<string, string>): { item: T; depth: number }[] {
  const ids = new Set(list.map((c) => c.id));
  const children = new Map<string, T[]>();
  for (const c of list) {
    const p = parents.get(c.id);
    if (p && ids.has(p)) children.set(p, [...(children.get(p) || []), c]);
  }
  const out: { item: T; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (c: T, depth: number) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    out.push({ item: c, depth: Math.min(depth, MAX_NESTING) });
    for (const k of children.get(c.id) || []) walk(k, depth + 1);
  };
  for (const c of list) {
    const p = parents.get(c.id);
    if (!p || !ids.has(p)) walk(c, 0);
  }
  // Only a loop is left (never written: placementProblem refuses it)
  for (const c of list) walk(c, 0);
  return out;
}

/** As /dashboard orders companies (overview.ts: LOWER(name), then id) */
export function byDashboardOrder(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type Nested<T> = T & { companies?: Nested<T>[] };
/** The tree /dashboard shows (treeOrder on its order), nested: each company
 *  with the ones under it in companies (listCompanies) */
export function nestedTree<T extends { id: string; name: string }>(list: T[], parents: Map<string, string>): Nested<T>[] {
  const top: Nested<T>[] = [];
  const path: Nested<T>[] = [];
  for (const { item, depth } of treeOrder([...list].sort(byDashboardOrder), parents)) {
    const node: Nested<T> = { ...item };
    path.length = depth;
    const up = path[depth - 1];
    if (up) (up.companies ??= []).push(node);
    else top.push(node);
    path[depth] = node;
  }
  return top;
}

/** How many levels hang below the company (0: none) */
function heightOf(parents: Map<string, string>, companyId: string): number {
  const children = new Map<string, string[]>();
  for (const [c, p] of parents) children.set(p, [...(children.get(p) || []), c]);
  const seen = new Set<string>();
  const down = (id: string): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    return Math.max(0, ...(children.get(id) || []).map((k) => 1 + down(k)));
  };
  return down(companyId);
}

/** Why companyId (null: a company still to be made) can't go under
 *  parentId, or null when it can. parents: the user's effective rows. */
export function placementProblem(parents: Map<string, string>, companyId: string | null, parentId: string): { code: PlacementCode; error: string } | null {
  if (companyId && parentId === companyId) return { code: "self", error: "A company can't be under itself." };
  // The parent's level: how many companies are above it
  let level = 0;
  const seen = new Set<string>([parentId]);
  for (let p = parents.get(parentId); p; p = parents.get(p)) {
    if (p === companyId) return { code: "loop", error: "That parent is under this company: it would make a loop." };
    if (seen.has(p)) break;
    seen.add(p);
    level++;
  }
  const below = companyId ? heightOf(parents, companyId) : 0;
  if (level + 1 + below > MAX_NESTING) {
    return { code: "depth", error: `Too deep: at most ${MAX_NESTING} levels under a top-level company${below ? `, counting the ${below === 1 ? "level" : "levels"} under this company` : ""}.` };
  }
  return null;
}

type Company = { id: string; name: string; slug: string };

/** The user's companies (owner or member) */
async function companiesOf(db: D1Database, userId: string): Promise<Company[]> {
  const { results } = await withMembers(
    () => db.prepare(`SELECT c.id, c.name, c.slug FROM "company" c WHERE ${accessSql("?1")}`).bind(userId).all<Company>(),
    () => db.prepare(`SELECT c.id, c.name, c.slug FROM "company" c WHERE c.user_id = ?1`).bind(userId).all<Company>()
  );
  return results || [];
}

const refOf = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Check a placement for the user: companyId (null: one still to be made)
 *  under parentRef (id or slug of one of theirs; null or "": the top).
 *  Saves nothing. */
export async function checkPlacement(
  db: D1Database,
  userId: string,
  companyId: string | null,
  parentRef: unknown
): Promise<{ parent: Company | null } | { error: string; code: PlacementCode }> {
  const ref = refOf(parentRef);
  const mine = await companiesOf(db, userId);
  if (companyId && !mine.some((c) => c.id === companyId)) return { code: "company", error: "Not one of your companies." };
  if (!ref) return { parent: null };
  const parent = ref.length <= 200 ? mine.find((c) => c.id === ref) || mine.find((c) => c.slug === ref.toLowerCase()) : undefined;
  if (!parent) return { code: "parent", error: "parent: not one of your companies (its id or slug: listCompanies)." };
  const problem = placementProblem(effectiveParents(await placementRows(db, userId), new Set(mine.map((c) => c.id))), companyId, parent.id);
  return problem || { parent };
}

/** Save it: under parent, or at the top (null). Only this user's row. */
export async function savePlacement(db: D1Database, userId: string, companyId: string, parentId: string | null): Promise<{ ok: true } | { error: string; code: PlacementCode }> {
  try {
    if (!parentId) await db.prepare(`DELETE FROM company_parent WHERE user_id = ? AND company_id = ?`).bind(userId, companyId).run();
    else
      await db
        .prepare(`INSERT INTO company_parent (user_id, company_id, parent_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, company_id) DO UPDATE SET parent_id = excluded.parent_id, updated_at = excluded.updated_at`)
        .bind(userId, companyId, parentId, new Date().toISOString())
        .run();
    return { ok: true };
  } catch (e) {
    if (parentsMissing(e)) return { code: "off", error: "Placing a company under another one isn't on yet. Try again later." };
    throw e;
  }
}

/** Check and save: companyId under parentRef for this user. */
export async function setCompanyParent(db: D1Database, userId: string, companyId: string, parentRef: unknown): Promise<PlacementResult> {
  const checked = await checkPlacement(db, userId, companyId, parentRef);
  if ("error" in checked) return checked;
  const saved = await savePlacement(db, userId, companyId, checked.parent?.id ?? null);
  if ("error" in saved) return saved;
  return { ok: true, parent: checked.parent };
}

/** The company page's "Under" select: the user's current parent of this
 *  company (null: the top) and the companies it may go under (theirs, not
 *  itself or one under it), A to Z. */
export async function parentChoices(db: D1Database, userId: string, companyId: string): Promise<{ parentId: string | null; options: Company[] }> {
  const mine = await companiesOf(db, userId);
  const parents = effectiveParents(await placementRows(db, userId), new Set(mine.map((c) => c.id)));
  const under = (id: string) => {
    const seen = new Set<string>();
    for (let p = parents.get(id); p && !seen.has(p); p = parents.get(p)) {
      if (p === companyId) return true;
      seen.add(p);
    }
    return false;
  };
  const options = mine
    .filter((c) => c.id !== companyId && !under(c.id))
    .sort(byDashboardOrder);
  return { parentId: parents.get(companyId) ?? null, options };
}

/** A deleted company's rows: as a child and as a parent, for everyone */
export async function forgetCompanyParents(db: D1Database, companyId: string): Promise<void> {
  await db
    .prepare(`DELETE FROM company_parent WHERE company_id = ?1 OR parent_id = ?1`)
    .bind(companyId)
    .run()
    .catch((e) => {
      if (!parentsMissing(e)) throw e;
    });
}
