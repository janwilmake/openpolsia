// Where a preview's time went, in its answer's Server-Timing header (the
// browser's network panel shows it): previews only, never a live app. Fixed
// words and milliseconds: no names, ids or secrets. It adds no call and no
// wait: each part notes the clock around what it waits for anyway.
//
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

export class Timing {
  private parts: string[] = [];
  private last: number;
  constructor(
    private now: () => number,
    private began = now()
  ) {
    this.last = began;
  }

  private add(name: string, ms: number, desc?: string) {
    this.parts.push(`${name};dur=${Math.max(0, Math.round(ms))}${desc ? `;desc="${desc}"` : ""}`);
  }

  /** What was waited for since the last step. */
  step(name: "record" | "code", from?: "region" | "company" | "copy") {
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

  header(): string {
    this.add("total", this.now() - this.began);
    return this.parts.join(", ");
  }
}
