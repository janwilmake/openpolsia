// One read per key at a time in an isolate, its answer for everyone who asks
// meanwhile. In Workers the request that started the read can go away (its
// visitor left): its code then never goes on, no finally and no timer of it
// runs, and its promises never settle (waiting for one fails, or hangs). So
// the ones who wait do it on their own timers, a few seconds at most: then
// one of them, or the next to ask, reads itself. An earlier read that was
// just slow still counts when it answers first.

/** A read is waited for this long before someone else reads too. */
export const READ_ALONE_MS = 3_000;
/** A read that hasn't answered after this many of those isn't counted on
 *  anymore (its answer still counts when it comes first). */
const GIVEN_UP_AFTER = 10;

export type Answer<T> = { value: T } | { error: unknown };

/** It never rejects: one that does is of a request that is gone */
interface Read<T> {
  p: Promise<Answer<T>>;
  at: number;
}

interface Running<T> {
  /** Until then nobody else reads */
  until: number;
  /** The reads that may still answer */
  reads: Read<T>[];
  /** The first value; or an error when nobody else was reading anymore.
   *  Kept here for whoever wakes up after it */
  answer?: Answer<T>;
}

interface Options<T> {
  /** Called once, for the answer everyone gets */
  settled?: (a: Answer<T>) => void;
  /** ctx.waitUntil: the read outlives its request */
  keep?: (p: Promise<unknown>) => void;
}

export class OneAtATime<T> {
  private running = new Map<string, Running<T>>();
  constructor(private aloneMs = READ_ALONE_MS) {}

  /** How long the caller waits in all is up to the caller. It reads once at
   *  most, and may get another one's answer before its own. */
  async get(key: string, read: () => Promise<T>, o: Options<T> = {}): Promise<T> {
    let r = this.running.get(key);
    if (!r) this.running.set(key, (r = { until: 0, reads: [] }));
    let mine: Promise<Answer<T>> | undefined;
    let failed: { error: unknown } | undefined;
    for (;;) {
      if (r.answer) {
        if ("error" in r.answer) throw r.answer.error;
        return r.answer.value;
      }
      if (Date.now() >= r.until) {
        if (failed) throw failed.error;
        if (!mine) {
          mine = this.read(key, r, read, o);
          mine.then((a) => "error" in a && (failed = a));
        }
      }
      await this.wait(r);
    }
  }

  clear() {
    this.running.clear();
  }

  /** Until something answers, a read turns out to be gone, or the next one
   *  may read; on a timer of the one who waits. */
  private async wait(r: Running<T>): Promise<void> {
    const left = r.until - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, left > 0 ? left : Math.min(this.aloneMs, READ_ALONE_MS))));
    const answer = async (x: Read<T>) => {
      try {
        await x.p;
      } catch {
        r.reads = r.reads.filter((y) => y !== x);
        // Nobody reads anymore: the first to see it does
        if (!r.reads.length) r.until = 0;
      }
    };
    await Promise.race([late, ...r.reads.map(answer)]);
    clearTimeout(timer);
  }

  private read(key: string, r: Running<T>, read: () => Promise<T>, o: Options<T>): Promise<Answer<T>> {
    const now = Date.now();
    const over = (a: Answer<T>) => {
      r.reads = r.reads.filter((x) => x !== mine);
      if (r.answer) return a;
      // Someone else may still get it. Or that read hangs: the next one
      // tries soon, not only when this turn would have ended
      if ("error" in a && r.reads.some((x) => Date.now() < x.at + GIVEN_UP_AFTER * this.aloneMs)) {
        r.until = Math.min(r.until, Date.now() + READ_ALONE_MS);
        return a;
      }
      r.answer = a;
      if (this.running.get(key) === r) this.running.delete(key);
      o.settled?.(a);
      return a;
    };
    const mine: Read<T> = { p: (async () => read())().then((value) => over({ value }), (error) => over({ error })), at: now };
    r.until = now + this.aloneMs;
    r.reads = [...r.reads.filter((x) => now < x.at + GIVEN_UP_AFTER * this.aloneMs), mine];
    o.keep?.(mine.p);
    return mine.p;
  }
}
