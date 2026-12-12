// When a company's Durable Object writes what visits bring (log lines,
// counts, usage): a row written costs the platform $1 per million, and
// every report of the edge used to write about seven.
// - Quiet (up to REPORTS of them in the last WINDOW_MS): at once. Nothing
//   waits in memory, so nothing can be lost, and no timer keeps the object
//   awake (its time costs more than the rows: 30 s is as much as 47 rows).
// - Busy: together, WINDOW_MS after the first. The object is awake anyway;
//   one that restarts meanwhile (a deploy, a crash) loses those seconds.

export const WINDOW_MS = 30_000;
export const REPORTS = 4;

export class WritePace {
  private start = 0;
  private count = 0;
  private busy = false;
  /** Something came in: true when it may wait for the rest. */
  wait(now = Date.now()): boolean {
    if (now - this.start >= WINDOW_MS || now < this.start) {
      this.busy = this.count > REPORTS && now - this.start < 2 * WINDOW_MS;
      this.start = now;
      this.count = 0;
    }
    return ++this.count > REPORTS || this.busy;
  }
}
