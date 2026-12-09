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

import { RUNTIME_VERSION, wrapperSource, runtimeModuleSource, type WrapperOptions } from "../app-runtime";

/** What a runtime builds for a version: its two modules. */
export interface RuntimeBuild {
  RUNTIME_VERSION?: string;
  wrapperSource(o: WrapperOptions): string;
  runtimeModuleSource(files: Record<string, string>): string;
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
import * as r18 from "./r18.js";
import * as r19 from "./r19.js";
import * as r20 from "./r20.js";
import * as r21 from "./r21.js";
import * as r22 from "./r22.js";
import * as r23 from "./r23.js";
import * as r24 from "./r24.js";
import * as r25 from "./r25.js";
import * as r26 from "./r26.js";
export const FROZEN: Record<string, RuntimeBuild> = { r18, r19, r20, r21, r22, r23, r24, r25, r26 };
export const FROZEN_SHA256: Record<string, string> = {
  r18: "ee2c593b44dff9f4a81df8ae81cc7e7501a0073b0abb7087650fde32bd2e95fb",
  r19: "e9459cd06aee507cae7580c191bf50cbafee45d6a7a08be1d8ebfa5997c1ba2c",
  r20: "2e5924d369cc9137c4d84a805095f2dd2897cbcdef8f1e89ae2d27704bd1f698",
  r21: "ac52f1d3128ac64c570cd089ba7720e068dc91aa3d8687161ed7f189ea9698d3",
  r22: "7500f6a537c9f3852af5bf24fa6dda8e3b5d7bc675d4d55652cff0cf1f07c74f",
  r23: "d196298535ca4f2a2b2a8ec0fc276eb3ef29df0f762cdbf3bff0e57ca0fa3d2f",
  r24: "f15a46a36bb05df1bd2610c27243f86ff3c9aaa9811c069fabd8cd9e169d20a3",
  r25: "9f2574e96af3f37bdad1260be8702b5c13d78aa4b3859d2c0e691ddaa38e6500",
  r26: "3841aaa54c17336a02c7181a5c64a8c111cd70768045bfdd504fc639d1fcde61"
};
// END FROZEN

/** NULL in app_version.runtime: the runtime that was current when runtimes
 *  started being recorded. Never changes. */
export const BASELINE_RUNTIME = "r18";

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
  builds: RUNTIME_VERSION in FROZEN ? FROZEN : { ...FROZEN, [RUNTIME_VERSION]: { RUNTIME_VERSION, wrapperSource, runtimeModuleSource } },
  insecure: INSECURE_RUNTIMES
};

/** The runtime a version with this stored value runs on: its own, or the
 *  current one when its own is insecure or no longer kept (`moved` says
 *  why). */
export function runtimeFor(reg: RuntimeRegistry, stored: string | null | undefined): { id: string; build: RuntimeBuild; moved?: "insecure" | "unknown"; from?: string } {
  const pinned = stored || reg.baseline;
  const build = reg.builds[pinned];
  if (build && !reg.insecure[pinned]) return { id: pinned, build };
  return { id: reg.current, build: reg.builds[reg.current], moved: build ? "insecure" : "unknown", from: pinned };
}

/** Runtimes in age order (r9 before r18). */
export function runtimeOrder(ids: string[]): string[] {
  const n = (id: string) => Number(id.replace(/^\D+/, "")) || 0;
  return [...ids].sort((a, b) => n(a) - n(b) || (a < b ? -1 : 1));
}
