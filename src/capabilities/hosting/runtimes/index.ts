// The registry of app runtimes: the wrapper and the helper module
// (app-runtime.ts) as each released runtime built them. An app version is
// pinned to the runtime it was deployed with (app_version.runtime) and keeps
// it, like a Worker keeps its compatibility_date: a platform deploy that
// changes app-runtime.ts reaches only new deploys (and upgrades).
//
// Each released runtime is a frozen file, rNN.js: app-runtime.ts's
// wrapperSource and runtimeModuleSource bundled by `npm run runtime:freeze`
// (scripts/runtime-freeze.mjs) when RUNTIME_VERSION was bumped, and never
// edited (check:app-runtimes compares each file with its SHA-256 below).
// The rules (what is breaking, when to cut, when to retire) are at the top
// of app-runtime.ts.
//
// What the platform builds around a runtime (the wrapper's options, the
// helper module's files, APP_COMPAT_DATE) is hashed into the loader id
// (sandboxShapeParts) and recorded per frozen runtime in sandboxes.json:
// check:app-runtimes fails when it changes. After a freeze:
// OP_RECORD_SANDBOXES=1 npm run check:app-runtimes.

import type { WrapperOptions } from "../app-runtime";
import { RUNTIME_MODULE, WRAPPER_MODULE, CACHES_MODULE } from "../runtime-api";
import type { SandboxCode } from "../app-serve";

/** What a runtime builds for a version: its modules. */
export interface RuntimeBuild {
  RUNTIME_VERSION?: string;
  wrapperSource(o: WrapperOptions): string;
  runtimeModuleSource(files: Record<string, string>): string;
  /** The app's `caches` */
  cachesModuleSource(): string;
}

export interface RuntimeRegistry {
  /** New deploys and upgrades get this one */
  current: string;
  /** Versions deployed before runtimes were recorded (runtime NULL) */
  baseline: string;
  builds: Record<string, RuntimeBuild>;
  /** Runtimes with a security problem, and why: their versions move to
   *  `current` (runtimeFor, CompanyApps.settleRuntimes) */
  insecure: Record<string, string>;
}

// BEGIN FROZEN (scripts/runtime-freeze.mjs writes this block)
import * as r34 from "./r34.js";
import * as r35 from "./r35.js";
import * as r36 from "./r36.js";
import * as r37 from "./r37.js";
import * as r38 from "./r38.js";
import * as r39 from "./r39.js";
import * as r40 from "./r40.js";
import * as r41 from "./r41.js";
import * as r42 from "./r42.js";
import * as r43 from "./r43.js";
import * as r44 from "./r44.js";
export const FROZEN: Record<string, RuntimeBuild> = { r34, r35, r36, r37, r38, r39, r40, r41, r42, r43, r44 };
export const FROZEN_SHA256: Record<string, string> = {
  r34: "b0516b7cab660efbb7e2644c7675b099cfa9985b045269fd3ad6f59c9bc415b4",
  r35: "69c435fd4561de83d748f3c224c3757fe17ee0e53bcca517a29ee3e905a7dc14",
  r36: "e58e3d19b869b7ac040326bdbdece6fb4188bc4c3c3b4fb3d6ce2fdfec764f85",
  r37: "df035674e1d6efc729885283ca67ccc09cfc0995d4a0916169b0bd5c536d0453",
  r38: "c2b7a45931a89fd199c13ef14419cc0cde45397edf1183c8b57df197d68c9f8c",
  r39: "76dba508188524194f5d837f8dc1a3c5e6e36abbeb773a8bbf8f263f96e54b3d",
  r40: "9da5604e3dfe40e57546c7228c4ef12b9755f59704d4a6e19d1841a307728a4a",
  r41: "800c29eaf0a3a160fa49d003835ff3403fa1ff1449a1748e124b39e5adf4e63a",
  r42: "3fd9fbd4aa2860746c55a6b43002108bc16c7753a41472f805e4900a4bb34254",
  r43: "b5d6b3b6077bd79a96dae41c514f82df5ab6cab82f01acbc21e2180da243eedb",
  r44: "3e672569dc67bad27f4c7a8492384e63d67906b709aff997351d87c5e9fa2b94"
};
// END FROZEN

/** NULL in app_version.runtime (deployed before runtimes were recorded):
 *  the oldest kept runtime. */
export const BASELINE_RUNTIME = runtimeOrder(Object.keys(FROZEN))[0];

/** A runtime marked insecure: every version on it runs on the current
 *  runtime from the next platform deploy (one log line per company when its
 *  rows move). Add the reason, e.g. r17: "the query rollback can be skipped". */
const ROLLBACK = "an app could schedule a rollback of its object (r44 blocks it)";
export const INSECURE_RUNTIMES: Record<string, string> = { r34: ROLLBACK, r35: ROLLBACK, r36: ROLLBACK, r37: ROLLBACK, r38: ROLLBACK, r39: ROLLBACK, r40: ROLLBACK, r41: ROLLBACK, r42: ROLLBACK, r43: ROLLBACK };

/** Set by the production build only (wrangler.json, env prod): app-runtime.ts
 *  isn't in it, as the frozen files have all it needs. Both deploys refuse
 *  when the two differ (scripts/runtime-frozen.mjs). */
declare const FROZEN_ONLY: true | undefined;
declare function require(path: "../app-runtime"): typeof import("../app-runtime");
/** The runtime app-runtime.ts builds now (development and tests). With
 *  require() esbuild leaves the file out of a build that never gets here; an
 *  import would stay. */
const source = typeof FROZEN_ONLY === "undefined" ? require("../app-runtime") : null;
const current = source ? source.RUNTIME_VERSION : runtimeOrder(Object.keys(FROZEN)).at(-1)!;

/** The frozen runtimes, plus, in development and tests, RUNTIME_VERSION
 *  built from app-runtime.ts itself while it isn't frozen yet (a bump before
 *  `npm run runtime:freeze`; check:app-runtimes fails until it is frozen). */
export const RUNTIMES: RuntimeRegistry = {
  current,
  baseline: BASELINE_RUNTIME,
  builds: source && !(current in FROZEN) ? { ...FROZEN, [current]: source } : FROZEN,
  insecure: INSECURE_RUNTIMES
};

/** The runtime a version with this stored value runs on: its own, or the
 *  current one when its own is insecure, retired (older than the current
 *  one and no longer kept) or unknown (never released here, e.g. after a
 *  platform rollback). `moved` says which. */
export function runtimeFor(reg: RuntimeRegistry, stored: string | null | undefined): { id: string; build: RuntimeBuild; moved?: "insecure" | "retired" | "unknown"; from?: string } {
  const pinned = stored || reg.baseline;
  const build = reg.builds[pinned];
  if (build && !reg.insecure[pinned]) return { id: pinned, build };
  const older = /^r\d+$/.test(pinned) && runtimeOrder([pinned, reg.current])[0] === pinned;
  return { id: reg.current, build: reg.builds[reg.current], moved: build ? "insecure" : older ? "retired" : "unknown", from: pinned };
}

/** Runtimes in age order (r9 before r18). */
export function runtimeOrder(ids: string[]): string[] {
  const n = (id: string) => Number(id.replace(/^\D+/, "")) || 0;
  return [...ids].sort((a, b) => n(a) - n(b) || (a < b ? -1 : 1));
}

/** What of a sandbox the platform shapes, for the loader id
 *  (CompanyApps.sandboxShape): the compat date, the main module, every
 *  module's path and kind, the wrapper and helper module as built, and the
 *  assets binding. The app's own files are in the version's hash. */
export function sandboxShapeParts(code: Omit<SandboxCode, "env" | "uses">): string[] {
  const parts = [code.compatibilityDate, code.mainModule, JSON.stringify(code.assets ?? null)];
  for (const [path, m] of Object.entries(code.modules)) {
    const kind = typeof m === "string" ? "js" : Object.keys(m).join(",");
    const own = path === WRAPPER_MODULE || path === RUNTIME_MODULE || path === CACHES_MODULE;
    parts.push(path, kind, own ? (typeof m === "string" ? m : String(m.js)) : "");
  }
  return parts;
}
