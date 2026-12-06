// The real CPU time of app code (metering, usage.ts). Every stateless app
// sandbox (Worker Loader) is loaded with this entrypoint as its tail
// (`tails` in its WorkerCode, via ctx.exports: sandboxBindings in
// app-serve.ts). After each invocation Cloudflare hands the tail the
// invocation's trace, with its real `cpuTime`, outside the sandbox: the
// app can't change it, and its props (company, app, environment) are fixed
// by OpenPolsia. Checked on Cloudflare: prototypes/tail-check/RESULTS.md
// (a CPU loop 895 ms, a 1.5 s wait 0 ms; facets traced too). Durable
// Object facets have no tail: Cloudflare bills them by duration, not CPU,
// and the AppHost measures that.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv } from "./app-serve";
import { usageBuffer, companySink } from "../../platform/usage";

export interface AppTailProps {
  companyId: string;
  app: string;
  env: AppEnv;
}

/** The CPU of a batch of traces (Durable Object invocations left out, they
 *  aren't billed for CPU), in ms. */
export function cpuOfTraces(events: unknown): { cpuMs: number; invocations: number } {
  let cpuMs = 0;
  let invocations = 0;
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== "object" || (e as { durableObjectId?: string }).durableObjectId) continue;
    const cpu = Number((e as { cpuTime?: number }).cpuTime);
    if (Number.isFinite(cpu) && cpu > 0) cpuMs += cpu;
    invocations++;
  }
  return { cpuMs, invocations };
}

export class AppTail extends WorkerEntrypoint<Env, AppTailProps> {
  async tail(events: unknown[]): Promise<void> {
    const p = (this.ctx.props || {}) as Partial<AppTailProps>;
    if (!p.companyId) return;
    const { cpuMs, invocations } = cpuOfTraces(events);
    if (!invocations) return;
    const wait = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    // The app's real CPU, and this tail's own invocation (a billed request)
    usageBuffer.add(companySink(this.env), p.companyId, String(p.app || ""), "cpu_ms", cpuMs, wait);
    usageBuffer.add(companySink(this.env), p.companyId, String(p.app || ""), "requests", 1, wait);
  }
}
