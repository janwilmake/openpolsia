// Static files before code, as Cloudflare's Workers assets do: an app whose
// wrangler config (or openpolsia.json) has "assets" gets the files of that
// folder served before its code runs (app-serve.ts serveRecord), and, with
// assets.binding, env.ASSETS (or its own name) in its sandbox (AppAssets
// below). Settings are read at deploy (app-config.ts) and stored with the
// version; a version deployed without them is served as before.
//
// Cloudflare's rules, as followed here:
// - GET and HEAD of a path that matches a file of the folder: the file.
//   "/" is index.html, "/about" finds about.html or about/index.html,
//   "/blog/" blog/index.html (html_handling "auto-trailing-slash", without
//   its redirects). Other methods go to the code.
// - run_worker_first: true sends every request to the code first (it can
//   still answer with env.ASSETS.fetch(request)); a list of patterns
//   ("/api/*", "!/api/docs/*") only the paths that match.
// - not_found_handling: "single-page-application" answers a browser's page
//   load (Sec-Fetch-Mode: navigate) of a path without a file with
//   index.html; "404-page" the nearest 404.html (only where no code runs:
//   a static app, env.ASSETS); "none" (the default) a plain 404 there.
//   With code, a path without a file goes to the code.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { isBase64Title, imageBytes, imageBytesResponse } from "../files/images";
import { wasTextBefore } from "../files/image-types";
import { FILE_CACHE_FRONT, fileTag, notModified } from "./file-tag";
import { nearFile, nearOn } from "./app-copies";
import type { AppEnv } from "./app-serve";
import { companyDo, type CompanyRegion } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

export type NotFoundHandling = "none" | "404-page" | "single-page-application";

/** The assets settings stored with a version. `dir`: the folder in the app
 *  ("" is the app folder itself), without a trailing "/". */
export interface AssetsSetting {
  dir: string;
  /** run_worker_first */
  first?: boolean | string[];
  notFound?: NotFoundHandling;
  /** The env name of the binding (assets.binding), e.g. "ASSETS" */
  binding?: string;
}

/** A file path of the folder for a path inside it. */
export const inDir = (dir: string, rel: string) => (dir ? dir + "/" + rel : rel);

/** The URL path as a path inside the folder (decoded, no leading "/"), or
 *  null when it can't be decoded. */
function relPath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
}

/** The file of the folder a URL path asks for, or null. `has` says whether
 *  a file (its path in the app) may be served. */
export function findAsset(pathname: string, a: Pick<AssetsSetting, "dir">, has: (path: string) => boolean): string | null {
  const p = relPath(pathname);
  if (p === null) return null;
  const candidates = !p || p.endsWith("/") ? [p + "index.html"] : [p, p + ".html", p + "/index.html"];
  for (const c of candidates) {
    const path = inDir(a.dir, c);
    if (has(path)) return path;
  }
  return null;
}

/** What a path without a file gets where no code runs: index.html (200)
 *  for a single-page app, the nearest 404.html (404) for "404-page", else
 *  null (a plain 404). */
export function notFoundAsset(pathname: string, a: AssetsSetting, has: (path: string) => boolean): { path: string; status: number } | null {
  if (a.notFound === "single-page-application") {
    const index = inDir(a.dir, "index.html");
    return has(index) ? { path: index, status: 200 } : null;
  }
  if (a.notFound === "404-page") {
    const parts = (relPath(pathname) || "").split("/").slice(0, -1);
    for (let i = parts.length; i >= 0; i--) {
      const path = inDir(a.dir, [...parts.slice(0, i), "404.html"].join("/"));
      if (has(path)) return { path, status: 404 };
    }
  }
  return null;
}

/** A browser loading a page (not a fetch from a script). */
export function isNavigation(request: Request): boolean {
  return request.headers.get("sec-fetch-mode") === "navigate";
}

/** One run_worker_first pattern as a test of a path ("*" is anything). */
function patternTest(pattern: string): (path: string) => boolean {
  const re = new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
  return (path) => re.test(path);
}

/** Whether a request goes to the code before the files (run_worker_first):
 *  true, or a pattern that matches its path and no "!" pattern that does. */
export function workerFirst(a: Pick<AssetsSetting, "first">, pathname: string): boolean {
  if (a.first === true) return true;
  if (!Array.isArray(a.first) || !a.first.length) return false;
  const neg = a.first.filter((p) => p.startsWith("!")).map((p) => patternTest(p.slice(1)));
  if (neg.some((t) => t(pathname))) return false;
  return a.first.filter((p) => !p.startsWith("!")).some((p) => patternTest(p)(pathname));
}

/** Content types of text files (an image's comes from images.ts). */
export function assetContentType(path: string): string {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  const types: Record<string, string> = {
    html: "text/html;charset=utf-8",
    htm: "text/html;charset=utf-8",
    css: "text/css;charset=utf-8",
    js: "application/javascript;charset=utf-8",
    mjs: "application/javascript;charset=utf-8",
    json: "application/json;charset=utf-8",
    map: "application/json;charset=utf-8",
    webmanifest: "application/manifest+json;charset=utf-8",
    svg: "image/svg+xml",
    xml: "application/xml;charset=utf-8",
    txt: "text/plain;charset=utf-8",
    md: "text/markdown;charset=utf-8",
    csv: "text/csv;charset=utf-8",
    wasm: "application/wasm"
  };
  return types[ext] || "text/plain;charset=utf-8";
}

// ---------- env.ASSETS ----------

/** What a sandbox's assets binding is made with (SandboxCode.assets): the
 *  version's files (by filesId) and which of them are public. */
export interface AssetsBinding extends AssetsSetting {
  binding: string;
  filesId: string;
  /** The paths it may serve */
  paths: string[];
  /** A 304 for a request that has the file's ETag. Every kept runtime
   *  (r41 and on) gets it; it stays a field as it is part of the loader id
   *  (sandboxShapeParts) */
  notModified?: true;
}

export interface AppAssetsProps extends AssetsBinding {
  companyId: string;
  env: AppEnv;
  /** The company's region (HostSpec, the record): copies near visitors
   *  only for null (app-copies.ts nearOn) */
  region?: CompanyRegion | null;
}

/** Files read through env.ASSETS, kept per isolate (a version's files never
 *  change): at most this many, and this many characters. */
const CACHE = { entries: 300, chars: 16 * 1024 * 1024 };
const cache = new Map<string, string>();
let cachedChars = 0;
function remember(key: string, content: string) {
  if (content.length > CACHE.chars / 4) return;
  cache.set(key, content);
  cachedChars += content.length;
  while (cache.size > CACHE.entries || cachedChars > CACHE.chars) {
    const k = cache.keys().next().value!;
    cachedChars -= cache.get(k)!.length;
    cache.delete(k);
  }
}

/** One file of a version from the company DO (appEdgeFile). */
type FileSource = { appEdgeFile(filesId: string, path: string): Promise<string | null> };

/**
 * env.ASSETS of a worker app (wrangler's assets.binding): fetch(request)
 * answers with the folder's file for the request's path, as Cloudflare's
 * assets binding does (not_found_handling applies; any host). Made by
 * sandboxBindings (app-serve.ts) with props the app can't change.
 */
export class AppAssets extends WorkerEntrypoint<Env, AppAssetsProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  async fetch(request: Request): Promise<Response> {
    const p = this.ctx.props as AppAssetsProps;
    const paths = new Set(p?.paths || []);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    const pathname = new URL(request.url).pathname;
    const has = (path: string) => paths.has(path);
    let file = findAsset(pathname, p, has);
    let status = 200;
    if (!file) {
      const nf = notFoundAsset(pathname, p, has);
      if (!nf) return new Response(null, { status: 404 });
      file = nf.path;
      status = nf.status;
    }
    const key = p.companyId + "\u0001" + p.filesId + "\u0001" + file;
    let content = cache.get(key) ?? null;
    if (content === null) {
      const control = companyDo(this.env, p.companyId) as unknown as FileSource;
      const path = file;
      const far = () => control.appEdgeFile(p.filesId, path);
      content = await (nearOn(this.env, p.companyId, p.region) ? nearFile(this.env, p.env, p.companyId, p.filesId, path, far, (q) => this.ctx.waitUntil(q)) : far());
      if (content === null) return new Response(null, { status: 404 });
      remember(key, content);
    }
    // As Cloudflare's binding: the file's ETag, a 304 when the request has
    // it (every kept runtime takes it: r41 and on);
    // the cache in front may keep it a minute, the browser not
    const bytes = isBase64Title(file) ? imageBytes(content) : null;
    const tag = status === 200 ? await fileTag(bytes || content, (bytes ? "img\u0000" : "") + p.filesId + "\u0000" + file) : undefined;
    const same = tag && p.notModified && notModified(request, tag, FILE_CACHE_FRONT);
    if (same) return same;
    if (isBase64Title(file) && (bytes || !wasTextBefore(file))) {
      const res = imageBytesResponse(bytes, file, status === 200 ? request.headers.get("Range") : null, tag, FILE_CACHE_FRONT);
      return status === 200 ? res : new Response(res.body, { status, headers: res.headers });
    }
    return new Response(request.method === "HEAD" ? null : content, { status, headers: { "Content-Type": assetContentType(file), "Cache-Control": FILE_CACHE_FRONT, ...(tag ? { ETag: tag } : {}) } });
  }
}
