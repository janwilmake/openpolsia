// The cache in front of an app with Cloudflare's own setting in its
// wrangler config, "cache": {"enabled": true} (or the same key in
// openpolsia.json): a hit is answered before any app code starts. It is
// Cloudflare's Workers Cache, switched on for this one entrypoint in our
// wrangler.json (exports.AppFront): Cloudflare looks in the cache first and
// runs fetch() below only on a miss. So TTLs, stale-while-revalidate, Vary,
// tiering and request collapsing are Cloudflare's.
//
//   AppEdge.serve: is the app there, on, within budget ─ no ─▶ its page
//        │ yes, GET or HEAD
//        ▼
//   AppFront (the cache) ─ hit ─▶ the stored answer
//        │ miss
//        ▼
//   AppEdge.front: the burst limit, the sandbox, what may be stored
//
// All of an entrypoint's entries are one store, so the props keep apps
// apart: Cloudflare has them in the cache key, with the path and query. See
// AppFrontProps. Every check of the platform comes before the cache, so an
// app that is turned off or out of budget stops with its cached pages.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { appEdge } from "./app-edge";
import type { AppEnv } from "./app-serve";
import { regionEnv } from "../../platform/region-files";

/** The cache key, besides the path and query: whose answer it is. Only
 *  what tells answers apart; how to run the app goes in the request
 *  (FRONT_HEADER), from the same record. */
export interface AppFrontProps {
  companyId: string;
  app: string;
  env: AppEnv;
  /** An app deleted and made again starts empty */
  incarnation: string;
  /** Cloudflare leaves the host out; here an app has several */
  host: string;
  /** The sandbox id: a deploy, a rollback or a changed secret starts with
   *  its own cache ("any" with cross_version_cache) */
  version: string;
  /** Moved on by each purge */
  gen: number;
}

export class AppFront extends WorkerEntrypoint<Env, AppFrontProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async fetch(request: Request): Promise<Response> {
    return appEdge.front(request, this.env, this.ctx as unknown as ExecutionContext, this.ctx.props);
  }
}
