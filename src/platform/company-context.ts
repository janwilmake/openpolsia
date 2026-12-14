// Company context (migration 0134): what a company is, its stage, the KPIs
// that matter and its momentum, in a few small fields on its D1 row,
// overwritten, never appended. The founder's AI writes them (updateCompany
// oneLiner, stage, kpis), from the chat or the company's data, never a
// guess; the daily ideas routine writes only KPI values. Which KPIs and
// milestones count is the founder's: our defaults are in the skills' text,
// nothing here. Momentum is counted by the company's object from its log
// (company-log.ts) and pushed here after every log write.
//
// Read by companyOverview, listCompanies, whoami, /dashboard, /admin/context
// and dailyIdeas: one read for many companies. Before the migration is
// applied every read gives nothing and a write says it isn't on yet.

export const LINE_MAX = 160;
export const STAGE_MAX = 60;
export const KPIS_MAX = 8;
/** The KPIs as stored (JSON), at most */
export const KPIS_CHARS = 1000;
const KPI_NAME_MAX = 40;
const KPI_VALUE_MAX = 40;
const KPI_PERIOD_MAX = 30;

/** Who wrote the fields last: the founder or a teammate in a chat, a
 *  routine (an unattended run), or a one-time pass over companies */
export type ContextSource = "founder" | "teammate" | "routine" | "pass";
/** What a call says it is (updateCompany and companyLog's source) */
export const RUN_SOURCES = ["chat", "routine", "pass"] as const;
export type RunSource = (typeof RUN_SOURCES)[number];

export interface Kpi {
  name: string;
  value: string | number;
  /** e.g. "last 7 days", "December 2026" */
  period?: string;
  /** The day the value was read, YYYY-MM-DD */
  asOf?: string;
}
export interface Momentum {
  /** ISO week, e.g. 2026-W51 */
  week: string;
  /** Log entries done that week by the founder and the team */
  founderAndTeam: number;
  /** ... by unattended runs: routines, scheduled tasks, agents */
  engine: number;
}
export interface CompanyContext {
  oneLiner: string | null;
  stage: string | null;
  kpis: Kpi[];
  /** This ISO week's, zero when nothing was done in it */
  momentum: Momentum;
  updatedAt: string | null;
  source: string | null;
}

/** A query on the columns before migration 0134 is applied */
export const contextMissing = (e: unknown): boolean => /no such column:? (\w+\.)?(context_|momentum_)/i.test(String((e as Error)?.message ?? e));

const DAY = 86400_000;

/** The ISO week of a moment (UTC), e.g. 2026-W51 */
export function isoWeek(ms: number): string {
  const d = new Date(ms);
  // The Thursday of its week says the year and the week
  const thu = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + (3 - ((d.getUTCDay() + 6) % 7)) * DAY;
  const year = new Date(thu).getUTCFullYear();
  const week = Math.floor((thu - Date.UTC(year, 0, 1)) / DAY / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}
/** Monday 00:00 UTC of the week a moment is in */
export const weekStart = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
};

const oneLine = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim();

/** The fields a call asks to change, checked; null where it asks nothing */
export type ContextChange = { oneLiner?: string | null; stage?: string | null; kpis?: Kpi[] | null };

/** Check updateCompany's context arguments: a change, or why not. An empty
 *  text or null clears a field. */
export function contextChange(a: { oneLiner?: unknown; stage?: unknown; kpis?: unknown }): ContextChange | { error: string } {
  const out: ContextChange = {};
  for (const [k, max] of [["oneLiner", LINE_MAX], ["stage", STAGE_MAX]] as const) {
    const v = a[k];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string") return { error: `${k}: text.` };
    const s = oneLine(v);
    if (s.length > max) return { error: `${k}: ${s.length} characters, at most ${max}.` };
    out[k] = s || null;
  }
  if (a.kpis !== undefined) {
    const k = kpisOf(a.kpis);
    if ("error" in k) return k;
    out.kpis = k.kpis.length ? k.kpis : null;
  }
  return out;
}

/** The KPIs, checked and in one shape */
export function kpisOf(v: unknown): { kpis: Kpi[] } | { error: string } {
  if (v === null) return { kpis: [] };
  if (!Array.isArray(v)) return { error: "kpis: a list of {name, value, period, asOf}." };
  if (v.length > KPIS_MAX) return { error: `kpis: at most ${KPIS_MAX}.` };
  const kpis: Kpi[] = [];
  for (const [i, raw] of v.entries()) {
    const x = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const name = oneLine(x?.name);
    if (!name || name.length > KPI_NAME_MAX) return { error: `kpis[${i}].name: 1 to ${KPI_NAME_MAX} characters.` };
    const value = typeof x?.value === "number" && Number.isFinite(x.value) ? x.value : oneLine(x?.value);
    if (value === "" || (typeof value === "string" && value.length > KPI_VALUE_MAX)) return { error: `kpis[${i}].value: a number, or up to ${KPI_VALUE_MAX} characters ("unknown" when it isn't known).` };
    const period = x?.period === undefined || x.period === null ? "" : oneLine(x.period);
    if (period.length > KPI_PERIOD_MAX) return { error: `kpis[${i}].period: at most ${KPI_PERIOD_MAX} characters.` };
    const asOf = x?.asOf === undefined || x.asOf === null ? "" : oneLine(x.asOf).slice(0, 10);
    if (asOf && (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || Number.isNaN(Date.parse(asOf)))) return { error: `kpis[${i}].asOf: a day, YYYY-MM-DD.` };
    if (kpis.some((k) => k.name.toLowerCase() === name.toLowerCase())) return { error: `kpis: "${name}" twice.` };
    kpis.push({ name, value, ...(period ? { period } : {}), ...(asOf ? { asOf } : {}) });
  }
  if (JSON.stringify(kpis).length > KPIS_CHARS) return { error: `kpis: too long (at most ${KPIS_CHARS} characters in all): fewer or shorter.` };
  return { kpis };
}

/** Who a call is: a person in a chat (the owner, or someone in the team),
 *  or an unattended run */
export const sourceOf = (run: RunSource | undefined, owner: boolean): ContextSource => (run === "routine" ? "routine" : run === "pass" ? "pass" : owner ? "founder" : "teammate");

/** Save a change: only the fields it names, with when and who */
export async function saveContext(db: D1Database, companyId: string, change: ContextChange, source: ContextSource, now = Date.now()): Promise<{ ok: true } | { error: string }> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (change.oneLiner !== undefined) sets.push("context_line = ?"), values.push(change.oneLiner);
  if (change.stage !== undefined) sets.push("context_stage = ?"), values.push(change.stage);
  if (change.kpis !== undefined) sets.push("context_kpis = ?"), values.push(change.kpis ? JSON.stringify(change.kpis) : null);
  if (!sets.length) return { ok: true };
  try {
    await db
      .prepare(`UPDATE "company" SET ${sets.join(", ")}, context_updated_at = ?, context_source = ? WHERE id = ?`)
      .bind(...values, new Date(now).toISOString(), source, companyId)
      .run();
    return { ok: true };
  } catch (e) {
    if (contextMissing(e)) return { error: "The company's context isn't on yet (a database change still has to be applied): nothing was saved." };
    throw e;
  }
}

/** The company object's count for this week, after a log write (company-log.ts) */
export async function saveMomentum(db: D1Database, companyId: string, m: Momentum): Promise<void> {
  try {
    await db.prepare(`UPDATE "company" SET momentum_week = ?, momentum_team = ?, momentum_engine = ? WHERE id = ?`).bind(m.week, m.founderAndTeam, m.engine, companyId).run();
  } catch (e) {
    if (!contextMissing(e)) console.error("momentum not saved", String(e).slice(0, 160));
  }
}

type Row = {
  id: string;
  context_line: string | null;
  context_stage: string | null;
  context_kpis: string | null;
  context_updated_at: string | null;
  context_source: string | null;
  momentum_week: string | null;
  momentum_team: number | null;
  momentum_engine: number | null;
};
export const CONTEXT_COLUMNS = "context_line, context_stage, context_kpis, context_updated_at, context_source, momentum_week, momentum_team, momentum_engine";

/** A row's fields as the readers show them; momentum of an earlier week is 0 now */
export function contextOf(r: Partial<Row> | null | undefined, now = Date.now()): CompanyContext {
  const week = isoWeek(now);
  let kpis: Kpi[] = [];
  try {
    const k = kpisOf(JSON.parse(r?.context_kpis || "[]"));
    if ("kpis" in k) kpis = k.kpis;
  } catch {}
  const current = r?.momentum_week === week;
  return {
    oneLiner: r?.context_line || null,
    stage: r?.context_stage || null,
    kpis,
    momentum: { week, founderAndTeam: current ? Number(r?.momentum_team) || 0 : 0, engine: current ? Number(r?.momentum_engine) || 0 : 0 },
    updatedAt: r?.context_updated_at || null,
    source: r?.context_source || null
  };
}

/** The fields of these companies, in one read; none when it fails */
export async function readContexts(db: D1Database, ids: string[], now = Date.now()): Promise<Map<string, CompanyContext>> {
  const out = new Map<string, CompanyContext>();
  if (!ids.length) return out;
  try {
    const { results } = await db.prepare(`SELECT id, ${CONTEXT_COLUMNS} FROM "company" WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<Row>();
    for (const r of results ?? []) out.set(r.id, contextOf(r, now));
  } catch (e) {
    if (!contextMissing(e)) console.error("company context not read", String(e).slice(0, 160));
  }
  return out;
}

/** The fields an answer shows: only what is set (momentum always) */
export function contextShown(c: CompanyContext | undefined, now = Date.now()): Record<string, unknown> {
  const x = c ?? contextOf(null, now);
  return {
    ...(x.oneLiner ? { oneLiner: x.oneLiner } : {}),
    ...(x.stage ? { stage: x.stage } : {}),
    ...(x.kpis.length ? { kpis: x.kpis } : {}),
    momentum: x.momentum,
    ...(x.updatedAt ? { updated: `${x.updatedAt.slice(0, 10)}${x.source ? `, ${x.source}` : ""}` } : {})
  };
}

/** Every company's fields for /admin/context (all of them: Jan decided
 *  /admin sees everything, for quality). Those with context first. */
export interface AdminContextRow {
  id: string;
  name: string;
  slug: string;
  owner: string | null;
  created: string;
  context: CompanyContext;
  /** Momentum as stored: the week of the last log write and its numbers */
  stored: { week: string | null; founderAndTeam: number | null; engine: number | null };
}
export async function allContexts(db: D1Database, limit = 5000): Promise<AdminContextRow[] | null> {
  try {
    const { results } = await db
      .prepare(
        `SELECT c.id, c.name, c.slug, c.created_at, u.email AS owner, ${CONTEXT_COLUMNS.split(", ").map((k) => `c.${k}`).join(", ")}
           FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id
          ORDER BY (c.context_updated_at IS NULL AND c.momentum_week IS NULL), c.context_updated_at DESC, c.created_at DESC LIMIT ?`
      )
      .bind(limit)
      .all<Row & { name: string; slug: string; created_at: string; owner: string | null }>();
    return (results ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      owner: r.owner,
      created: r.created_at,
      context: contextOf(r),
      stored: { week: r.momentum_week, founderAndTeam: r.momentum_team, engine: r.momentum_engine }
    }));
  } catch (e) {
    if (!contextMissing(e)) console.error("company contexts not read", String(e).slice(0, 160));
    return null;
  }
}
