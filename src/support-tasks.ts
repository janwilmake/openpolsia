// Tasks from OpenPolsia support (the admin API, admin.ts): shown as "via
// OpenPolsia support", never charged, and run whatever the plan, credits or
// active flag say. That privilege is for ONE run:
// - task.source = 'support' marks where it came from (the dashboard label);
// - task.scope says what its next run may do: support_read (read tools),
//   support_write (all tools), support_followup (all tools; a task the AI
//   made during a write-mode support chat or task, see createTask), and
//   support_done once that run finished (completed or failed for good). A
//   support_done task that runs again is a normal founder task: charged and
//   gated like any other.
// - when the founder or their AI changes a support task so it could run
//   again (editTask to todo, a new title, description or recurrence, Retry
//   on the tasks page), it becomes a normal task (source and scope cleared).
// - a support task never has a recurrence (the admin API makes none, and a
//   task the AI makes with a recurrence is a normal routine).
// No imports, so the checks can run it without the Workers runtime.

export const SUPPORT_SCOPE = {
  read: "support_read",
  write: "support_write",
  followUp: "support_followup",
  done: "support_done"
} as const;

/** What the next run of this task may do as a support task, or null when it
 *  is (now) a normal founder task. followUps: tasks it makes with
 *  createTask are support tasks too (not for follow-ups themselves). */
export function supportPrivilege(task: {
  source?: unknown;
  scope?: unknown;
  recurrence?: unknown;
}): { mode: "read" | "write"; followUps: boolean } | null {
  if (task.source !== "support" || task.recurrence) return null;
  if (task.scope === SUPPORT_SCOPE.read) return { mode: "read", followUps: false };
  if (task.scope === SUPPORT_SCOPE.write) return { mode: "write", followUps: true };
  if (task.scope === SUPPORT_SCOPE.followUp) return { mode: "write", followUps: false };
  return null;
}

/** After a support task's run finished (completed, or failed for good):
 *  the privilege is used up; the label stays. */
export function useUpSupportPrivilege(sql: { exec: (q: string, ...a: unknown[]) => unknown }, taskId: string) {
  sql.exec("UPDATE task SET scope = ? WHERE id = ? AND source = 'support'", SUPPORT_SCOPE.done, taskId);
}

/** The founder (or their AI) changed a support task so it could run again:
 *  from now on it is a normal task. */
export function makeNormalTask(sql: { exec: (q: string, ...a: unknown[]) => unknown }, taskId: string) {
  sql.exec("UPDATE task SET source = NULL, scope = NULL WHERE id = ? AND source = 'support'", taskId);
}

/** Whether an editTask change could make a task run again (anything but
 *  only marking it completed or pausing). */
export function editCouldRerun(edit: { title?: unknown; description?: unknown; recurrence?: unknown; status?: unknown }): boolean {
  return edit.title !== undefined || edit.description !== undefined || edit.recurrence !== undefined || edit.status === "todo";
}
