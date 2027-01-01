// The Worker's entry: everything a visit to a company's website or app, an
// app's cron and a company's object need. The rest (worker.ts: OpenPolsia's
// own pages, /mcp, the webhooks, the platform's crons and email) is in a
// second file, loaded when a request needs it (late.ts), so every server
// starts with the small part. check:app-part keeps it small.
import { forwardedRequest } from "./capabilities/domains/edge-forward";
import { isPlatformHost } from "./capabilities/domains/hostname";
import { aiLate } from "./capabilities/hosting/app-ai-catalog";
import { appEdge } from "./capabilities/hosting/app-edge";
import { hostLookup } from "./capabilities/hosting/host-near";
import { late } from "./late";
import { dbTroubleResponse, isDbTrouble } from "./platform/db-retry";
import { D1_READ_ONLY_MESSAGE, isReadOnlyError } from "./platform/db-read-only";
import { firstHere } from "./platform/fresh-server";
import { isSitesApex, onPlatformDomain, onSitesDomain, onTrialSitesDomain } from "./platform/hosts";
import { asksThis, withRelease } from "./platform/release-check";
import { regionEnv } from "./platform/region-files";
import { regionWaitUntil } from "./platform/company-region";
import * as workers from "cloudflare:workers";
import { setSelfHandler } from "./platform/self-fetch";
import type { Env } from "./platform/types";

// The region list's background refreshes outlive their request
// (company-region.ts): cloudflare:workers' waitUntil, for any request
regionWaitUntil((workers as { waitUntil?: (p: Promise<unknown>) => void }).waitUntil);

export { CompanyDO } from "./platform/company-do";
// The fetch() gateway of app sandboxes (globalOutbound, via ctx.exports)
export { AppGateway } from "./capabilities/hosting/apps";
// env.FILES of worker apps (their own folder in R2, via ctx.exports)
export { AppFiles } from "./capabilities/hosting/app-files";
// caches (the Cache API) of worker apps (app-cache.ts), and the cache in
// front of apps with cache.enabled (app-front.ts; wrangler.json "exports")
export { AppCache } from "./capabilities/hosting/app-cache";
export { AppFront } from "./capabilities/hosting/app-front";
// env.ASSETS of worker apps with a wrangler assets binding (app-assets.ts)
export { AppAssets } from "./capabilities/hosting/app-assets";
// env.AI (Workers AI) and env.BROWSER (Browser Rendering) of worker apps
// that ask for them in openpolsia.json (via ctx.exports)
export { AppAI } from "./capabilities/hosting/app-ai";
export { AppBrowser } from "./capabilities/hosting/app-browser";
// The cloud computer: env.COMPUTER of one app of ours, its object (a
// container each) and the container's way out (computer.ts)
export { AppComputer, Computer, ComputerWay } from "./capabilities/computer/computer";
// env.MEET (calls on RealtimeKit, a proxy) of worker apps that ask for it
export { AppMeet } from "./capabilities/meet/meet";
// env.COMPANY of worker apps with "auth": the company's own data for the
// signed-in team member (app-company.ts; the work is in the company DO)
export { AppCompany } from "./capabilities/hosting/app-company";
// The tail of stateless app sandboxes: their real CPU (metering, usage.ts)
export { AppTail } from "./capabilities/hosting/app-tail";
// Apps' Durable Objects: one AppHost per object, and env.OBJECTS of the
// app's sandbox (via ctx.exports), see app-host.ts
export { AppHost, AppObjects } from "./capabilities/hosting/app-host";
// Open Access (app-open-object.ts): one object per caller of an app with "open", and 16 counters for callers without a key
export { AppOpen } from "./capabilities/hosting/app-open-object";
// Which version of an app is live, near its visitors (app-region.ts)
export { AppRegion } from "./capabilities/hosting/app-region";
// The runners of apps' cron runs: one per app, environment, cron and slot,
// each runs a run from its own alarm (app-cron-runner.ts)
export { AppCronRunner } from "./capabilities/hosting/app-cron-runner";
// The runners of bulk R2 imports through the move kit: pages copied in
// parallel, each runner from its own alarm (app-import-runner.ts)
export { AppImportRunner } from "./capabilities/hosting/app-import-runner";
// The video compressor of posts: ffmpeg in a container (video-press.ts)
export { PressMirror, VideoPress } from "./capabilities/social/video-press";
export type { Env } from "./platform/types";

/** Where domain-reach.ts answers on a company's host (REACH_PATH) */
const REACH_PATH = "/.well-known/firmkit-reach/";

/** Hosts that can only be a company's: a name on the apps domains, or a
 *  domain of its own. worker.ts has the steps for every other host first
 *  (and for all of them in wrangler dev, where they share one domain). */
function companysHost(url: URL, env: Env): string | null {
  const host = url.hostname.toLowerCase();
  if (env.LOCAL_DEV === "1" || host.endsWith(".") || url.pathname.startsWith(REACH_PATH)) return null;
  if (onTrialSitesDomain(host)) return host;
  if (onSitesDomain(host)) return isSitesApex(host) ? null : host;
  return onPlatformDomain(host) || isPlatformHost(host, env) ? null : host;
}

async function answer(request: Request, env: Env, ctx: ExecutionContext, seen: { companyId?: string } = {}): Promise<Response> {
  const began = Date.now();
  const fresh = firstHere();
  // From the catch-all's edge worker: the visitor's own request (edge-forward.ts)
  const fwd = await forwardedRequest(request, env);
  if (fwd && "response" in fwd) return fwd.response;
  if (fwd) request = fwd.request;
  const host = companysHost(new URL(request.url), env);
  if (host) {
    const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
    const { resolve, near } = hostLookup(request, env, host, waitUntil);
    const target = await appEdge.target(host, resolve, { request, waitUntil, near });
    if (target instanceof Response) return target;
    if (target) seen.companyId = target.companyId;
    if (target) return appEdge.serve(request, env, ctx, target, began, fresh);
  }
  return (await late()).worker.fetch(request, env, ctx, began, fresh);
}
// Open Access (app-open-gate.ts): the 402, an agent's top-up and the pages under /.firmkit/
appEdge.openHooks = {
  refused: async (env, a) => (await late()).openHooks.refused(env, a),
  autoPay: async (env, a) => (await late()).openHooks.autoPay(env, a),
  payOrder: async (env, a) => (await late()).openHooks.payOrder(env, a),
  refundOrder: async (env, a) => (await late()).openHooks.refundOrder(env, a)
};
appEdge.openPages = async (request, env, ctx, target, rec) => (await late()).openPages(request, env, ctx, target, rec);
// env.AI: what only some calls need (app-ai-catalog.ts aiLate)
aiLate.refresh = async (env, doFetch, now) => (await late()).refreshAiCatalog(env, doFetch, now);
aiLate.zdr = async (env, id, region) => (await late()).zdrFor(env, id, region);
// For our own pages read from inside the Worker (self-fetch.ts)
setSelfHandler((request, env, ctx) => answer(request, env, ctx));

export default {
  // The database in trouble: a 503 instead of Cloudflare's error 1101
  // (db-retry.ts). Any other error is a bug and stays one. (Logged without
  // what follows /mcp/<name>/, /invite/ or /transfer/: that is a link's key)
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // env.FILES: each key in its company's bucket (region-files.ts), here
    // and in every Durable Object and WorkerEntrypoint's constructor
    env = regionEnv(env);
    try {
      const seen: { companyId?: string } = {};
      const res = await answer(request, env, ctx, seen);
      return asksThis(request, env) ? await withRelease(res, env, seen.companyId) : res;
    } catch (e) {
      if (!isDbTrouble(e)) throw e;
      console.error("database trouble: answered 503", new URL(request.url).pathname.replace(/^(\/(?:mcp\/[^/]*|invite|transfer)\/).*/, "$1…").slice(0, 100), String(e).slice(0, 200));
      // DB_READ_ONLY (db-read-only.ts): a write refused while D1 is copied
      return isReadOnlyError(e) ? dbTroubleResponse(request, D1_READ_ONLY_MESSAGE, D1_READ_ONLY_MESSAGE) : dbTroubleResponse(request);
    }
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    firstHere();
    return (await late()).worker.scheduled(controller, regionEnv(env), ctx);
  },
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    firstHere();
    return (await late()).worker.email(message, regionEnv(env), ctx);
  }
};
