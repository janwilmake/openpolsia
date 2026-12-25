// The cloud computer: a temporary Linux machine for one app of ours, one per
// company that calls it (research/cloud-computer.md). The app
// (of our company ComputerPlease, not in this repo) is the product: routes, prices,
// texts. Here is only what an app can't do itself:
//
//   env.COMPUTER (AppComputer)  the app's binding: who calls (from the
//     platform's own caller token, so the app can't name another company),
//     whether they may, then one call to that company's object
//   Computer                    the object: starts and stops the container,
//     runs jobs, moves files, counts time against the minutes the app
//     granted, and stops when they are used up
//   ComputerWay                 the container's only way out: HTTP and HTTPS
//     to public hosts; nothing else leaves it (enableInternet is off)
//
// The container never gets a key, a token or a link: files go in and out
// through the object, as streams. One company never reaches another's: the
// object's name has the calling company in it, and nothing the caller sends
// names an object.
//
// Time: from ready to stopped, idle time too, by the millisecond, never
// beyond what was granted. Starting and saving aren't counted (a start
// counts for a minute at least). runs and grants always agree:
//   granted = left + used
//
// These classes only pass on: the work is in computer-work.ts, behind late().
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { late } from "../../late";
import { boxOf } from "../../platform/container";
import { firstHere } from "../../platform/fresh-server";
import { regionEnv } from "../../platform/region-files";
import type { Env } from "../../platform/types";
import type { ComputerWork } from "./computer-work";

declare module "../../platform/types" {
  interface Env {
    /** The cloud computers */
    COMPUTERS?: DurableObjectNamespace;
  }
}

/** The container stays this long between our calls. (Here, not in
 *  computer-rules.ts: that is of the work only, and would load with every app) */
export const BOX_IDLE_MS = 10 * 60_000;

/** "computer" in openpolsia.json: who may use it. "owner": only companies of
 *  the app's own owner; "open": every company that calls */
export type ComputerAccess = "owner" | "open";
export interface AppComputerProps {
  companyId: string;
  app: string;
  env: "preview" | "production";
  access: ComputerAccess;
}
/** Whose computer sends a request (ComputerWay): its company and its object */
export interface WayProps {
  company: string;
  id: string;
}
/** Who calls: the platform's caller token with the request it came with, or
 *  "own": the app's own company, whose person the app signed in */
export type Who = "own" | { token: string | null; host: string; method: string; path: string };
export type Answer = Record<string, unknown> & { error?: string; code?: string };
type Args<K extends keyof ComputerWork> = ComputerWork[K] extends (...a: infer A) => unknown ? A : never;

export class AppComputer extends WorkerEntrypoint<Env, AppComputerProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async call(who: Who, op: string, args?: Record<string, unknown>): Promise<Answer> {
    return (await late()).computerCall(this.env, this.ctx.props, who, op, args);
  }
  async file(token: string, range?: string | null): Promise<Response> {
    return (await late()).computerFile(this.env, this.ctx.props, token, range);
  }
}

export class ComputerWay extends WorkerEntrypoint<Env, WayProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async fetch(request: Request): Promise<Response> {
    return (await late()).wayOut(request, this.env, this.ctx.props, (p) => this.ctx.waitUntil(p));
  }
}

export class Computer extends DurableObject<Env> {
  private made?: Promise<ComputerWork>;
  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
    // A restarted object has no timeout: without it the container may stop between two alarms
    const box = boxOf(ctx);
    if (box?.running) void ctx.blockConcurrencyWhile(() => box.setInactivityTimeout(BOX_IDLE_MS).catch(() => {}));
  }
  private work(): Promise<ComputerWork> {
    return (this.made ??= late().then((l) => new l.ComputerWork(this.ctx, this.env)));
  }
  async op(...a: Args<"op">) {
    return (await this.work()).op(...a);
  }
  async linked(...a: Args<"linked">) {
    return (await this.work()).linked(...a);
  }
  async way(...a: Args<"way">) {
    return (await this.work()).way(...a);
  }
  async wayLeft(...a: Args<"wayLeft">) {
    return (await this.work()).wayLeft(...a);
  }
  async enter(...a: Args<"enter">) {
    return (await this.work()).enter(...a);
  }
  async leave(...a: Args<"leave">) {
    return (await this.work()).leave(...a);
  }
  async snapshot(...a: Args<"snapshot">) {
    return (await this.work()).snapshot(...a);
  }
  async alarm(): Promise<void> {
    return (await this.work()).alarm();
  }
}
