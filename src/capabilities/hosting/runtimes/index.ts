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

import { RUNTIME_VERSION, RUNTIME_MODULE, WRAPPER_MODULE, CACHES_MODULE, wrapperSource, runtimeModuleSource, cachesModuleSource, type WrapperOptions } from "../app-runtime";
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
export const FROZEN: Record<string, RuntimeBuild> = { r34, r35 };
export const FROZEN_SHA256: Record<string, string> = {
  r34: "b0516b7cab660efbb7e2644c7675b099cfa9985b045269fd3ad6f59c9bc415b4",
  r35: "7f7421160ed8c7469e53aa81e5f2b88b2d6cf50dc70402727eeb06b00e3b764a"
};
// END FROZEN

/** NULL in app_version.runtime (deployed before runtimes were recorded):
 *  the oldest kept runtime. */
export const BASELINE_RUNTIME = runtimeOrder(Object.keys(FROZEN))[0];

/** A runtime marked insecure: every version on it runs on the current
 *  runtime from the next platform deploy (one log line per company when its
 *  rows move). Add the reason, e.g. r17: "the query rollback can be skipped". */
export const INSECURE_RUNTIMES: Record<string, string> = {};

/** The frozen runtimes, plus RUNTIME_VERSION built from app-runtime.ts
 *  itself while it isn't frozen yet (a bump before `npm run
 *  runtime:freeze`; check:app-runtimes fails until it is frozen). */
export const RUNTIMES: RuntimeRegistry = {
  current: RUNTIME_VERSION,
  baseline: BASELINE_RUNTIME,
  builds: RUNTIME_VERSION in FROZEN ? FROZEN : { ...FROZEN, [RUNTIME_VERSION]: { RUNTIME_VERSION, wrapperSource, runtimeModuleSource, cachesModuleSource } },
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
