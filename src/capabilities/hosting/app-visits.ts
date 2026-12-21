// How fast every visit to every app was: one data point per visit in Workers
// Analytics Engine (binding APP_VISITS), read by scripts/speed.mjs.
// Writing one waits for nothing and is no request. Only numbers and fixed
// words, the company's id, the app's name and versions: no address, path,
// query, IP, country or anything else of the visitor. The binding is this
// worker's: a sandbox gets only what sandboxBindings gives it, never this.
// Analytics Engine keeps points for three months and samples per company
// (the index) when there are many: count with _sample_interval.

import type { Env } from "../../platform/types";
import type { AppTarget } from "./app-serve";
import { runtimeOf, type Timing } from "./app-timing";

declare module "../../platform/types" {
  interface Env {
    APP_VISITS?: AnalyticsEngineDataset;
    /** This release (wrangler.json version_metadata) */
    RELEASE?: WorkerVersionMetadata;
  }
}

/** double1, double2, ... in this order. Only ever add at the end (after
 *  these: double17, an Open Access call's cents). */
export const VISIT_NUMBERS = ["total", "host", "record", "code", "load", "app", "objects", "first", "first-isolate", "first-wake", "first-lease", "first-code", "first-run", "file", "front", "run"] as const;

/** What kind of answer it was. */
export function kindOf(res: Response): string {
  const type = res.headers.get("content-type") || "";
  if (res.status === 101) return "socket";
  if (res.status >= 500) return "error";
  if (res.status === 404) return "missing";
  if (res.status >= 300 && res.status < 400) return "redirect";
  return type.includes("html") ? "page" : type.includes("json") ? "api" : "file";
}

/** The step that took longest, of steps that don't overlap. "run": the app,
 *  where its sandbox doesn't tell its parts (live apps). "other": our own
 *  work between the steps. */
export function biggestStep(t: Timing): string {
  const ms = (name: string) => t.ms(name);
  const steps: Record<string, number> = { host: ms("host"), record: ms("record"), code: ms("code"), load: ms("load") };
  for (const name of ["file", "front"]) steps[name] = ms(name);
  steps.run = Math.max(0, ms("run") - ms("load") - ms("app"));
  steps.other = ms("total") - Object.values(steps).reduce((a, b) => a + b) - ms("app");
  // (calls side by side add up to more than the app took)
  steps.app = Math.max(0, ms("app") - ms("objects"));
  steps["later-calls"] = Math.min(ms("app"), ms("objects")) - ms("first");
  for (const name of VISIT_NUMBERS.slice(8, 13)) steps[name] = ms(name);
  return Object.entries(steps).reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/** One visit, after its answer is ready. Never throws. */
export function noteVisit(env: Env, target: AppTarget, t: Timing, request: Request, res: Response, fresh?: boolean): void {
  try {
    env.APP_VISITS?.writeDataPoint({
      indexes: [target.companyId],
      blobs: [
        target.app,
        target.env,
        kindOf(res),
        // "": no sandbox ran here (a file, a page from the cache in front, or
        // an app that is one object)
        t.loaded ? "cold" : t.started ? "cold object" : t.ran ? "warm" : "",
        biggestStep(t),
        String((request as { cf?: { colo?: string } }).cf?.colo || ""),
        runtimeOf(t.version?.loaderId),
        t.version?.id || "",
        env.RELEASE?.id || "",
        // This server's first event (fresh-server.ts). Its own start came
        // before the clock: it isn't in the numbers. "": not known
        fresh === undefined ? "" : fresh ? "fresh" : "running",
        // Open Access (app-open-gate.ts): the caller's kind and free, paid or
        // refused ("": not an app with "open"); its cents are the last number
        t.open?.kind || "",
        t.open?.how || ""
      ],
      doubles: [...VISIT_NUMBERS.map((name) => t.ms(name)), t.open?.cents || 0]
    });
  } catch (e) {
    console.error("app visits: not noted", String(e).slice(0, 200));
  }
}
