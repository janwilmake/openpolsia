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
export function appFilesFor(env: Pick<Env, "DB" | "FILES" | "COMPANY_DO">, props: Partial<AppFilesProps> | undefined, onSize?: (delta: number) => void): ScopedFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available here.");
  const p = props || {};
  if (!p.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) throw new FilesError(503, "Files aren't available for this app.");
  const { companyId, app } = p;
  return new ScopedFiles({
    bucket: env.FILES,
    db: env.DB,
    companyId,
    tier: p.tier === "paid" ? "paid" : "free",
    scope: { kind: "app", app, env: p.env },
    onSize,
    appGone: () => appGone(env, companyId, app)
  });
}

/** Asked of the company at most this often per app and isolate: well within
 *  the minute after a delete in which what is stored still goes with the
 *  app (files.ts CLEANUP_LATE_MS) */
const APP_SEEN_MS = 20_000;
const seen = new Map<string, number>();

/** Is the app in the trash? A request that was running goes on there, and
 *  an upload can take minutes. No answer: the put goes on. */
async function appGone(env: Pick<Env, "COMPANY_DO">, companyId: string, app: string): Promise<boolean> {
  const key = `${companyId}/${app}`;
  const now = Date.now();
  if (now - (seen.get(key) ?? 0) < APP_SEEN_MS) return false;
  try {
    const company = env.COMPANY_DO?.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { appTrashed(app: string): Promise<boolean> } | undefined;
    if (await company?.appTrashed(app)) return true;
  } catch (e) {
    console.error("app files: the company didn't answer", String(e).slice(0, 200));
  }
  if (seen.size > 5000) seen.clear();
  seen.set(key, now);
  return false;
}

/** Files one company's apps store or delete in 10 seconds (the FILES_RATE
 *  binding in wrangler.json; per Cloudflare location, about): each is a
 *  write in the database every company shares. Above it a call waits its
 *  turn, a few tries long. Bulk imports (putMany) write in batches and
 *  aren't counted. */
export const FILES_RATE_LIMIT = { files: 500, periodSeconds: 10 } as const;
const PACE_TRIES = 6;
/** Bodies that wait are held in this isolate's memory (128 MB, shared with
 *  everything else in it): more than this isn't let in to wait */
export const PACE_WAITING_BYTES = 24 * 1024 * 1024;
/** A call waits at most about 18 s. One whose request went away never goes
 *  on (no finally either): after this it no longer counts */
export const PACE_WAITING_MS = 20_000;
const waiting = new Set<{ bytes: number; until: number }>();

/** The bytes that wait now. */
function waitingBytes(): number {
  const now = Date.now();
  let sum = 0;
  for (const w of waiting) {
    if (now >= w.until) waiting.delete(w);
    else sum += w.bytes;
  }
  return sum;
}

/** What a waiting call holds, about: a stream isn't read yet. */
function heldBytes(body: unknown): number {
  const call = 16 * 1024;
  if (typeof body === "string") return call + body.length * 2;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return call + body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return call + body.size;
  return call;
}

/** Wait until the company may store or delete another file. `body`: what
 *  is to be stored; a stream that is refused is cancelled. */
export async function paceFiles(rate: Env["FILES_RATE"], companyId: string | undefined, body?: unknown, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<void> {
  if (!rate || !companyId) return;
  let held: { bytes: number; until: number } | undefined;
  try {
    for (let i = 0; i < PACE_TRIES; i++) {
      // The limiter failing holds nobody up
      if ((await rate.limit({ key: companyId }).catch(() => ({ success: true }))).success !== false) return;
      if (!held) {
        const bytes = heldBytes(body);
        if (waitingBytes() + bytes > PACE_WAITING_BYTES) break;
        waiting.add((held = { bytes, until: Date.now() + PACE_WAITING_MS }));
      }
      await sleep(1500 + Math.random() * 1500);
    }
  } finally {
    if (held) waiting.delete(held);
  }
  if (body instanceof ReadableStream) body.cancel().catch(() => {});
  throw new FilesError(503, `This company's apps store or delete more than ${FILES_RATE_LIMIT.files} files in ${FILES_RATE_LIMIT.periodSeconds} seconds: try again in a few seconds, with fewer at once.`);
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
  private pace(body?: unknown) {
    return paceFiles(this.env.FILES_RATE, (this.ctx.props as Partial<AppFilesProps> | undefined)?.companyId, body);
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
    return call(async () => {
      await this.pace(body);
      this.meter("r2_class_a");
      return this.files().put(String(path), body, options || {});
    });
  }
  async list(options?: { prefix?: string; cursor?: string; limit?: number; folders?: boolean }) {
    this.meter("r2_class_a");
    return call(() => this.files().list(options || {}));
  }
  async delete(path: string) {
    return call(async () => {
      await this.pace();
      return this.files().delete(String(path));
    });
  }
}
