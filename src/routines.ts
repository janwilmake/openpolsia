// Routines: tasks with a recurrence (hourly, daily, weekly). The founder can
// pause one from the dashboard (Routines tab) or ask the AI (editTask with
// paused). A paused routine never runs: the alarm's "next due" queries leave
// it out (RUNNABLE_TASK_SQL), so there is no AI call, no credit and no alarm
// for it until it is turned on again.

/** SQL condition for a task the alarm may run (or wait for). */
export const RUNNABLE_TASK_SQL = "status = 'todo' AND paused = 0";

export function recurrenceMs(recurrence: string | null | undefined): number | null {
  switch (recurrence) {
    case "hourly": return 60 * 60 * 1000;
    case "daily": return 24 * 60 * 60 * 1000;
    case "weekly": return 7 * 24 * 60 * 60 * 1000;
    default: return null;
  }
}

/**
 * Pause or resume a routine. Turning one back on keeps its next run when that
 * is still ahead; when that time passed while it was paused, the next run is
 * one interval from now. So turning a routine on never starts an AI run (and
 * a credit) on the spot, and a short pause doesn't shift its schedule.
 */
export function setRoutinePaused(
  sql: SqlStorage,
  id: string,
  paused: boolean,
  now = Date.now()
): { ok: true; paused: boolean; next_run_at: string | null } | { ok: false; status: number; error: string } {
  const task = sql.exec("SELECT recurrence, next_run_at, paused FROM task WHERE id = ?", id).toArray()[0] as
    | { recurrence: string | null; next_run_at: string | null; paused: number }
    | undefined;
  if (!task) return { ok: false, status: 404, error: "Task not found" };
  const interval = recurrenceMs(task.recurrence);
  if (!interval) return { ok: false, status: 400, error: "Only routines (tasks that repeat) can be paused" };
  let next = task.next_run_at;
  // Already in that state: nothing changes (no new schedule)
  if ((task.paused === 1) === paused) return { ok: true, paused, next_run_at: next };
  if (paused) {
    sql.exec("UPDATE task SET paused = 1 WHERE id = ?", id);
  } else {
    if (!next || new Date(next).getTime() <= now) next = new Date(now + interval).toISOString();
    sql.exec("UPDATE task SET paused = 0, next_run_at = ? WHERE id = ?", next, id);
  }
  return { ok: true, paused, next_run_at: next };
}
