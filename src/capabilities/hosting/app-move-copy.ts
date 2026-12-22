// The copy of an app coming in from a move, as the target keeps it
// (app_move_copy, app-move.ts): its beat (every step of its move) and
// whether it is alive or left over. Only the move's steps and listApps ask
// this, so it is behind late() (not in what every server starts).
import { companyDo } from "../../platform/company-region";
import { MOVE_LIMITS, type MovePort } from "./app-move";

/** A copy coming in, as the target sees it: alive (its move goes on, or a
 *  background move holds it) or left over (replaced by the next move). */
export interface CopyState {
  alive: boolean;
  from?: string;
  fromApp?: string;
  job?: string;
  /** When it counts as left over, if its move stays silent (ms) */
  until?: number;
}

/** A step of a move came for the copy of `name` here (incarnation: the
 *  copy's, when the step names it): its record is fresh again. from: the
 *  move says whose it is (the copy's start, and every step of a
 *  background move: one from before the record gets one this way). */
export function copyBeat(p: MovePort, name: string, o: { incarnation?: string; from?: string; fromApp?: string; job?: string } = {}): void {
  const a = p.app(name);
  if (!a || a.disabled_by !== "move" || (o.incarnation && o.incarnation !== a.created_at)) return;
  const now = Date.now();
  if (!o.from) {
    p.sql.exec("UPDATE app_move_copy SET beat = ? WHERE app = ? AND incarnation = ?", now, name, a.created_at);
    return;
  }
  // (Another incarnation's row is a copy replaced since: all of it new)
  const same = (col: string) => `CASE WHEN incarnation = excluded.incarnation THEN COALESCE(excluded.${col}, ${col}) ELSE excluded.${col} END`;
  p.sql.exec(
    `INSERT INTO app_move_copy (app, incarnation, from_company, from_app, job, beat) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(app) DO UPDATE SET from_company = ${same("from_company")}, from_app = ${same("from_app")}, job = ${same("job")}, incarnation = excluded.incarnation, beat = excluded.beat`,
    name,
    a.created_at,
    o.from,
    o.fromApp ?? null,
    o.job ?? null,
    now
  );
}

/** The copy of `name` coming in here (turned off, "move"), or null: alive
 *  while its move sends steps (copyBeatMs) or a background move in the old
 *  company holds it (running or paused: it goes on with this copy); else
 *  left over by a move that stopped, and the next move replaces it. A
 *  copy from before its record: as before, an hour from its start. */
export async function copyState(p: MovePort, name: string): Promise<CopyState | null> {
  const a = p.app(name);
  if (!a || a.disabled_by !== "move") return null;
  const r = [...p.sql.exec("SELECT * FROM app_move_copy WHERE app = ? AND incarnation = ?", name, a.created_at)][0] as
    | { from_company: string | null; from_app: string | null; job: string | null; beat: number }
    | undefined;
  if (!r) {
    const until = Date.parse(a.created_at) + MOVE_LIMITS.staleMs;
    return { alive: Date.now() < until, until };
  }
  const base: CopyState = { alive: true, ...(r.from_company ? { from: r.from_company } : {}), ...(r.from_app ? { fromApp: r.from_app } : {}), ...(r.job ? { job: r.job } : {}) };
  const until = Number(r.beat) + MOVE_LIMITS.copyBeatMs;
  if (Date.now() < until) return { ...base, until };
  if (!r.job || !r.from_company) return { ...base, alive: false };
  // A background move: asked in the old company (gone: nothing holds it;
  // this one, a new name inside it: its own table)
  try {
    const here = await p.companyId();
    let j: { status?: string; to?: string; error?: unknown } | null;
    if (r.from_company === here) {
      const row = [...p.sql.exec("SELECT status, to_company FROM app_move_job WHERE id = ?", r.job)][0] as { status: string; to_company: string } | undefined;
      j = row ? { status: row.status, to: row.to_company } : null;
    } else {
      if (!(await p.env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(r.from_company).first())) return { ...base, alive: false };
      // (A short wait: listApps and the move ask this; one that hangs is no answer)
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        j = await Promise.race([
          (companyDo(p.env, r.from_company) as unknown as { moveStep(c: string, s: string, a: Record<string, unknown>): Promise<any> }).moveStep(r.from_company, "jobStatus", { job: r.job }),
          new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer within ${MOVE_LIMITS.copyAskMs} ms`)), MOVE_LIMITS.copyAskMs)))
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (j && typeof j.error === "string") throw new Error(j.error);
    return { ...base, alive: !!j && (j.status === "running" || j.status === "paused") && j.to === here };
  } catch (e) {
    // Not known now: kept (a running move's copy is never taken)
    console.error("move: the old company not asked about its copy", String(e).slice(0, 200));
    return base;
  }
}
