// One read per key at a time in an isolate, its answer for everyone who asks
// meanwhile. In Workers the request that started the read can go away (its
// visitor left): its code then never goes on, no finally and no timer of it
// runs, and its promises never settle (waiting for one fails, or hangs). So
// the ones who wait do it on their own timers, a few seconds at most: then
// one of them, or the next to ask, reads itself. An earlier read that was
// just slow still counts when it answers first.

/** A read is waited for this long before someone else reads too. */
export const READ_ALONE_MS = 3_000;

export type Answer<T> = { value: T } | { error: unknown };

interface Running<T> {
  until: number;
  /** The reads that may still answer, the last few. They never reject: one
   *  that does is of a request that is gone */
  reads: Promise<Answer<T>>[];
}

interface Options<T> {
  /** Called once, for the first answer or error */
  settled?: (a: Answer<T>) => void;
  /** ctx.waitUntil: the read outlives its request */
  keep?: (p: Promise<unknown>) => void;
}

export class OneAtATime<T> {
  private running = new Map<string, Running<T>>();
  constructor(private aloneMs = READ_ALONE_MS) {}

  /** How long the caller waits in all is up to the caller. */
  async get(key: string, read: () => Promise<T>, o: Options<T> = {}): Promise<T> {
    for (;;) {
      const r = this.running.get(key);
      const a = !r || Date.now() >= r.until ? await this.lead(key, r, read, o) : await this.follow(r);
      if (!a) continue;
      if ("error" in a) throw a.error;
      return a.value;
    }
  }

  clear() {
    this.running.clear();
  }

  private async follow(r: Running<T>): Promise<Answer<T> | null> {
    const until = r.until;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), until - Date.now())));
    const answer = async (p: Promise<Answer<T>>) => {
      try {
        return await p;
      } catch {
        r.reads = r.reads.filter((x) => x !== p);
        return null;
      }
    };
    const a = await Promise.race([late, ...r.reads.map(answer)]);
    clearTimeout(timer);
    // Too late, or the last one who read is gone: the first to see it reads
    if (!a && r.until === until && (Date.now() >= until || !r.reads.length)) r.until = 0;
    return a;
  }

  private lead(key: string, before: Running<T> | undefined, read: () => Promise<T>, o: Options<T>): Promise<Answer<T>> {
    const r: Running<T> = before ?? { until: 0, reads: [] };
    const over = (a: Answer<T>) => {
      if (this.running.get(key) === r) {
        this.running.delete(key);
        o.settled?.(a);
      }
      return a;
    };
    const mine = (async () => read())().then((value) => over({ value }), (error) => over({ error }));
    r.until = Date.now() + this.aloneMs;
    r.reads = [...r.reads.slice(-2), mine];
    this.running.set(key, r);
    o.keep?.(mine);
    return mine;
  }
}
