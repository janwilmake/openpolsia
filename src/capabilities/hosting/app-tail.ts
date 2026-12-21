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

import { firstHere } from "../../platform/fresh-server";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { APP_LIMITS, cpuPart, stoppedText, type AppEnv, type SandboxCpu } from "./app-serve";
import { appEdge } from "./app-edge";
import { OP_HEADER } from "./runtime-api";
import { usageBuffer, companySink } from "../../platform/usage";
import { regionEnv } from "../../platform/region-files";

export interface AppTailProps extends SandboxCpu {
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

/** Runs Cloudflare stopped at a limit. One stopped after its answer had
 *  begun cut the visitor's page off, and nobody else saw an error. One
 *  stopped before that failed its fetch, which is logged there too
 *  (plainStop): the trace doesn't tell them apart (event.response is only
 *  there once a streamed body ended), so the company DO keeps one of the
 *  two lines (recordLogs). OpenPolsia's own operations (a cron's run) say
 *  it themselves. */
export function cutOffs(events: unknown): { why: "cpu" | "memory"; cpuTime: number }[] {
  const out: { why: "cpu" | "memory"; cpuTime: number }[] = [];
  for (const e of Array.isArray(events) ? events : []) {
    const why = e?.outcome === "exceededCpu" ? "cpu" : e?.outcome === "exceededMemory" ? "memory" : null;
    if (why && !e.durableObjectId && e.event?.request && !e.event.request.headers?.[OP_HEADER]) out.push({ why, cpuTime: Number(e.cpuTime) || 0 });
  }
  return out;
}

export class AppTail extends WorkerEntrypoint<Env, AppTailProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async tail(events: unknown[]): Promise<void> {
    firstHere();
    const p = (this.ctx.props || {}) as Partial<AppTailProps>;
    if (!p.companyId) return;
    const { cpuMs, invocations } = cpuOfTraces(events);
    if (!invocations) return;
    const wait = (x: Promise<unknown>) => this.ctx.waitUntil?.(x);
    // The app's real CPU, and this tail's own invocation (a billed request)
    usageBuffer.add(companySink(this.env), p.companyId, String(p.app || ""), "cpu_ms", cpuMs, wait);
    usageBuffer.add(companySink(this.env), p.companyId, String(p.app || ""), "requests", 1, wait);
    for (const { why, cpuTime } of cutOffs(events)) {
      // Stopped before its own limit: it ran with the default (runCpu)
      const cpu: SandboxCpu = { ...cpuPart(p), ...(p.cpuMs && cpuTime < p.cpuMs && p.cpuMs > APP_LIMITS.cpuMs ? { cut: true as const } : {}) };
      const sent = appEdge.cutOff(this.env, { companyId: p.companyId, app: String(p.app || ""), env: p.env === "preview" ? "preview" : "production" }, stoppedText(why, cpu));
      if (sent) wait(sent);
    }
  }
}
