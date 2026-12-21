// Cloudflare's Cache API for worker apps. The Worker Loader gives a sandbox
// no working `caches` ("Cache API is not yet supported for
// dynamically-loaded workers"), so the runtime puts its own in place
// (app-runtime.ts cachesModuleSource) that calls this entrypoint, from the
// ctx.exports of the edge worker or of an app's Durable Object
// (sandboxBindings in app-serve.ts). The cache itself is Cloudflare's, so
// its rules are too: one data centre, TTL by Cache-Control, no Set-Cookie,
// Range and If-None-Match answered on a match, 413 for what can't be kept.
//
// One store for all apps, so the key is never the app's own text: a SHA-256
// over the company, app and environment (the binding's props, which the app
// can't see or change), the cache's name and the URL. No app can name
// another's entry, whatever URL it uses, and a hostname that moves to
// another company brings nothing along. It is a named cache (caches.open),
// not caches.default, which fetch() shares.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { sha256Hex } from "../../platform/encode";
import type { AppEnv } from "./app-serve";
import { usageBuffer, companySink } from "../../platform/usage";
import { companyDo } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

export interface AppCacheProps {
  companyId: string;
  app: string;
  env: AppEnv;
}

const STORE = "app-cache-v1";
/** On a stored answer that has no body. The cache gives it back with an empty
 *  stream; an app that looks at the status only never reads that, and
 *  Cloudflare ends the call with "code had hung" (an exception per match, the
 *  app has its answer). So it is given back without one. Not the app's to
 *  set or see. */
const EMPTY = "x-openpolsia-empty";

/** The key of one entry (see the top). `name`: caches.open's, null for
 *  caches.default. */
export async function appCacheKey(p: AppCacheProps, name: string | null, url: string): Promise<string> {
  const u = new URL(url);
  u.hash = "";
  return `https://app-cache.openpolsia.com/${await sha256Hex(JSON.stringify([p.companyId, p.app, p.env, name, u.href]))}`;
}

export class AppCache extends WorkerEntrypoint<Env, AppCacheProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  private async request(name: string | null, url: string, headers: [string, string][] = []): Promise<Request> {
    const p = this.ctx.props;
    if (!p?.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) throw new Error("The Cache API isn't available here.");
    const key = await appCacheKey(p, name === null ? null : String(name), String(url));
    return new Request(key, { headers: headers.filter(([k]) => !/^(cookie|authorization|cf-.*|x-.*)$/i.test(k)) });
  }
  async match(name: string | null, url: string, headers: [string, string][]): Promise<Response | null> {
    const req = await this.request(name, url, headers);
    const res = await (await caches.open(STORE)).match(req);
    if (!res?.headers.has(EMPTY)) return res ?? null;
    const out = new Response(null, res);
    out.headers.delete(EMPTY);
    return out;
  }
  async put(name: string | null, url: string, headers: [string, string][], response: Response): Promise<void> {
    let keep = response;
    const empty = response.body === null;
    if (empty || response.headers.has(EMPTY)) {
      keep = new Response(response.body, response);
      if (empty) keep.headers.set(EMPTY, "1");
      else keep.headers.delete(EMPTY);
    }
    await (await caches.open(STORE)).put(await this.request(name, url, headers), keep);
  }
  async delete(name: string | null, url: string): Promise<boolean> {
    return (await caches.open(STORE)).delete(await this.request(name, url));
  }
  /** ctx.cache.purge() (CompanyApps.purgeCache); metered as a request */
  async purge(): Promise<{ success: true; errors: [] }> {
    const p = this.ctx.props;
    const company = companyDo(this.env, p.companyId) as unknown as { appCachePurge(app: string, env: AppEnv): Promise<void> };
    await company.appCachePurge(p.app, p.env);
    usageBuffer.add(companySink(this.env), p.companyId, p.app, "requests", 1, (x) => this.ctx.waitUntil?.(x));
    return { success: true, errors: [] };
  }
}
