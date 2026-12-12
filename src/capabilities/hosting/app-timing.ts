// Where a visit's time went: in a preview's answer as its Server-Timing
// header (the browser's network panel shows it; never a live app's), and of
// every visit as one data point (app-visits.ts). Fixed words and
// milliseconds: no names, ids or secrets. It adds no call and no wait: each
// part notes the clock around what it waits for anyway.
//
//   host           which app the address is (worker.ts, until serve)
//   record         which version, and from where (region, company; no source:
//                  this server had it, or was getting it already)
//   code           its code (copy, company)
//   load           until the app's handler began: its sandbox compiled, its
//                  modules run
//   app            the handler, until its answer's headers; in it:
//   objects        calls to env.DB, KV and queues, added up (not env.OBJECTS)
//   first          the first of those calls, and what it waited for:
//   first-isolate  our own worker between the app and the object
//   first-wake     the object's host: the way there and back, and its start
//   first-lease    its place among the company's busy objects
//   first-code     the app's code, there
//   first-run      the object itself ("started": its sandbox loaded first)
//   total          until the answer's headers
//
// load and what follows come from the sandbox's wrapper (TIMING_JS, runtime
// r33 on). On Cloudflare the clock stands still while code computes, so the
// time of opening the code's copy shows in load.

/** The wrapper's numbers (TIMING_HEADER), in this order. */
const PARTS = 11;

/** The runtime in a sandbox's id (apps.ts sandboxId: company, app,
 *  environment, content, plan, runtime, ...). */
export const runtimeOf = (loaderId: string | null | undefined): string => loaderId?.split(":")[5] || "";
/** Its wrapper knows TIMING_HEADER (r33 on); one before would hand it to the app. */
export const tellsTime = (loaderId: string): boolean => Number(runtimeOf(loaderId).slice(1)) >= 33;

export class Timing {
  private parts: { name: string; ms: number; desc?: string }[] = [];
  private last: number;
  /** The app's sandbox was asked, ... */
  ran = false;
  /** ... it was told to add its numbers (tellsTime) ... */
  asked = false;
  /** ... and the loader wanted its code: none was running here */
  loaded = false;
  /** The version that answered (app-visits.ts) */
  version?: { id: string; loaderId: string | null };
  constructor(
    private now: () => number,
    private began = now()
  ) {
    this.last = began;
  }

  private add(name: string, ms: number, desc?: string) {
    this.parts.push({ name, ms: Math.max(0, Math.round(ms)), desc });
  }

  /** What was waited for since the last step. */
  step(name: "host" | "record" | "code", from?: "region" | "company" | "copy") {
    const now = this.now();
    this.add(name, now - this.last, from);
    this.last = now;
  }

  /** The sandbox's own numbers: only numbers pass (app code runs there). */
  sandbox(header: string | null) {
    const n = (header || "").split(",").map(Number);
    if (!header || n.length > PARTS || !n.every(Number.isFinite)) return;
    const [at, app, calls, ms, first, host, own, lease, code, run, started] = n;
    this.add("load", at - this.last);
    this.add("app", app);
    if (!calls) return;
    this.add("objects", ms, `${Math.round(calls)} calls`);
    this.add("first", first);
    if (started === undefined) return;
    this.add("first-isolate", first - host);
    this.add("first-wake", host - own);
    this.add("first-lease", lease);
    this.add("first-code", code);
    this.add("first-run", run, started ? "started" : undefined);
  }

  /** A part's ms (0: it wasn't there); "total": until now. */
  ms(name: string): number {
    return name === "total" ? Math.max(0, Math.round(this.now() - this.began)) : this.parts.find((p) => p.name === name)?.ms || 0;
  }

  /** The first object's own code was loaded for this call. */
  get started(): boolean {
    return this.parts.some((p) => p.name === "first-run" && p.desc);
  }

  header(): string {
    return [...this.parts, { name: "total", ms: this.ms("total"), desc: "" }].map((p) => `${p.name};dur=${p.ms}${p.desc ? `;desc="${p.desc}"` : ""}`).join(", ");
  }
}
