// env.FILES of a worker app: an RPC stub of this entrypoint (from the
// ctx.exports of the edge worker or of the company DO, see sandboxBindings
// in app-serve.ts), made with props
// { companyId, app, env, tier } that the app can't see or change. Every call
// goes through ScopedFiles (files.ts) for <companyId>/apps/<app>/<env>/, so
// an app only ever reaches its own folder of its own environment:
//
//   const f = await env.FILES.get("videos/intro.mp4");      // or null
//   if (!f) return new Response("Not found", { status: 404 });
//   return new Response(f.body, { headers: { "Content-Type": f.contentType } });
//
//   await env.FILES.put("uploads/a.pdf", bytesOrText, { contentType: "application/pdf" });
//   await env.FILES.put("uploads/b.pdf", request.body, { size: Number(request.headers.get("content-length")) });
//   await env.FILES.head(path); await env.FILES.list({ prefix: "uploads/", cursor, limit }); await env.FILES.delete(path);

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { ScopedFiles, FilesError, type FilesTier, type FilesEnv } from "../files/files";
import { usageBuffer, companySink, type UsageMetric } from "../../platform/usage";

export interface AppFilesProps {
  companyId: string;
  app: string;
  env: FilesEnv;
  tier: FilesTier;
}

/** The ScopedFiles behind an app's env.FILES (throws when the props or the
 *  binding are missing). */
export function appFilesFor(env: Pick<Env, "DB" | "FILES">, props: Partial<AppFilesProps> | undefined, onSize?: (delta: number) => void): ScopedFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available here.");
  const p = props || {};
  if (!p.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) throw new FilesError(503, "Files aren't available for this app.");
  return new ScopedFiles({
    bucket: env.FILES,
    db: env.DB,
    companyId: p.companyId,
    tier: p.tier === "paid" ? "paid" : "free",
    scope: { kind: "app", app: p.app, env: p.env },
    onSize
  });
}

/** Files one company's apps store in 10 seconds (the FILES_RATE binding in
 *  wrangler.json; per Cloudflare location, about): each file is a write in
 *  the database every company shares. Above it a put waits its turn, a few
 *  tries long. Bulk imports (putMany) write in batches and aren't counted. */
export const FILES_RATE_LIMIT = { files: 500, periodSeconds: 10 } as const;
const PACE_TRIES = 6;

/** Wait until the company may store another file. */
export async function paceFiles(rate: Env["FILES_RATE"], companyId: string | undefined, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<void> {
  if (!rate || !companyId) return;
  for (let i = 0; i < PACE_TRIES; i++) {
    // The limiter failing holds nobody up
    if ((await rate.limit({ key: companyId }).catch(() => ({ success: true }))).success !== false) return;
    await sleep(1500 + Math.random() * 1500);
  }
  throw new FilesError(503, `This company's apps store more than ${FILES_RATE_LIMIT.files} files in ${FILES_RATE_LIMIT.periodSeconds} seconds: try again in a few seconds, with fewer at once.`);
}

/** Errors reach the app as a plain Error with our message. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof FilesError) throw new Error(e.message);
    console.error("app files failed", String((e as Error)?.stack || e).slice(0, 300));
    throw new Error("Files: something went wrong. Try again.");
  }
}

export class AppFiles extends WorkerEntrypoint<Env, AppFilesProps> {
  private files(): ScopedFiles {
    const p = (this.ctx.props || {}) as Partial<AppFilesProps>;
    // Its size changes go to the company DO with the usage (billed at once)
    return appFilesFor(this.env, p, (delta) => p.companyId && usageBuffer.addFiles(companySink(this.env), p.companyId, delta, (x) => this.ctx.waitUntil?.(x)));
  }
  /** One R2 operation, metered for the company's monthly budget (usage.ts:
   *  class A writes and listings, class B reads; deletes are free). */
  private meter(metric: UsageMetric) {
    const p = (this.ctx.props || {}) as Partial<AppFilesProps>;
    if (p.companyId) usageBuffer.add(companySink(this.env), p.companyId, String(p.app || ""), metric, 1, (x) => this.ctx.waitUntil?.(x));
  }
  async get(path: string, options?: { range?: { offset?: number; length?: number; suffix?: number } }) {
    this.meter("r2_class_b");
    return call(() => this.files().get(String(path), options || {}));
  }
  async head(path: string) {
    this.meter("r2_class_b");
    return call(() => this.files().head(String(path)));
  }
  async put(path: string, body: unknown, options?: { contentType?: string; size?: number }) {
    this.meter("r2_class_a");
    return call(async () => {
      await paceFiles(this.env.FILES_RATE, (this.ctx.props as Partial<AppFilesProps> | undefined)?.companyId);
      return this.files().put(String(path), body, options || {});
    });
  }
  async list(options?: { prefix?: string; cursor?: string; limit?: number; folders?: boolean }) {
    this.meter("r2_class_a");
    return call(() => this.files().list(options || {}));
  }
  async delete(path: string) {
    return call(() => this.files().delete(String(path)));
  }
}
