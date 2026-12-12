// Whether this server (isolate) had just started, for the visits' numbers
// (app-visits.ts). Every way in asks, so a visit after a company's object, a
// cron or an email here isn't a first one: worker.ts and the Durable Objects.
let used = false;

/** true for the first event of this server, false for every later one. */
export function firstHere(): boolean {
  const first = !used;
  used = true;
  return first;
}
