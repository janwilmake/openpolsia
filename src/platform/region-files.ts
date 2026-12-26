// Company files in their company's region (research/eu-region.md): env.FILES
// is Cloudflare's default bucket, env.FILES_EU a bucket in the EU
// jurisdiction. Every entry point (entry.ts, each Durable Object and
// WorkerEntrypoint class) takes its env through regionEnv, which puts a
// router in env.FILES: each call picks the bucket by the company its key
// belongs to. So everything after it (ScopedFiles, doc-files, the crons, the
// moves) uses env.FILES as before and lands in the right bucket.
// check:company-region fails on an entry point without regionEnv and on any
// other use of FILES_EU. regionEnv also puts the D1 read-only switch in
// env.DB while DB_READ_ONLY is on (db-read-only.ts).
//
// Keys: "<companyId>/..." (files.ts: files/, apps/<app>/<env>/, trash/) and
// "mcp-staging/<companyId>/<uuid>" (an MCP file upload, until it is saved)
// and "mcp-large/<companyId>/..." (a large upload's, until /done) are the
// company's. The rest is no company's and stays in the default
// bucket: "status/probe", "tools/<sha256>" (the cloud computers' tools), "mcp-staging/<uuid>" (uploads from before), and
// "account-exports/<hash>/" (an account's export, a few days) from before
// 24 Dec 2026, until it expires: account.ts puts every new one in the EU
// bucket (exportsBucket), whatever its companies' region (it holds their data).
// A list without one company's prefix sees the default bucket only: a sweep
// over every company uses filesEverywhere.

import { COMPANY_REGIONS, companyRegion, type CompanyRegion, type RegionEnv } from "./company-region";
import { isReadOnlyDb, readOnlyDb, readOnlyOn } from "./db-read-only";
import type { R2S3Env } from "./r2-presign";

export interface RegionFilesEnv extends RegionEnv {
  FILES?: R2Bucket;
  FILES_EU?: R2Bucket;
}

const COMPANY_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** Platform prefixes: never a company's id */
const NO_COMPANY = new Set(["account-exports", "status", "tools"]);
export const STAGING_FOLDER = "mcp-staging";
/** Large uploads' staging (mcp-large/<companyId>/<link>/<uuid>): a signed
 *  link writes there, /done copies it to its path (mcp-upload-large.ts).
 *  Not under mcp-staging/, whose sweep lists from the start: what is left
 *  of a link goes with its rows (pruneMcpUploads), in every bucket. */
// (a bucket rule, "expire-mcp-large", deletes what is under it after 1 day)
export const LARGE_STAGING_FOLDER = "mcp-large";
/** What a company's cloud computer keeps while it is off, and the results it
 *  has a link to (computer.ts, which deletes them itself after a week) */
export const COMPUTER_FOLDER = "computer";
/** The cloud computers' own tools (tools-cache.ts): no company's */
export const TOOLS_FOLDER = "tools";
/** Where a company's compressed videos wait to be posted (video-press.ts) */
export const pressPrefix = (companyId: string) => `${LARGE_STAGING_FOLDER}/${companyId}/press/`;

/** The company a key (or a list's prefix) belongs to, or null. */
export function companyOfR2Key(key: string): string | null {
  const parts = String(key).split("/");
  if (parts[0] === STAGING_FOLDER || parts[0] === LARGE_STAGING_FOLDER || parts[0] === COMPUTER_FOLDER) return parts.length > 2 && COMPANY_ID.test(parts[1]) ? parts[1] : null;
  if (parts.length < 2 || NO_COMPANY.has(parts[0]) || !COMPANY_ID.test(parts[0])) return null;
  return parts[0];
}

const ROUTER = Symbol("region files");

/** env.FILES after regionEnv: R2's calls, each in its company's bucket. */
export class RegionFiles {
  readonly [ROUTER] = true;
  constructor(private env: RegionFilesEnv & R2S3Env & { FILES: R2Bucket; FILES_EU: R2Bucket }) {}

  /** The bucket of a region */
  bucket(region: CompanyRegion | null): R2Bucket {
    return region === "eu" ? this.env.FILES_EU : this.env.FILES;
  }
  private async regionOf(key: string): Promise<CompanyRegion | null> {
    const companyId = companyOfR2Key(key);
    return companyId ? await companyRegion(this.env, companyId) : null;
  }
  private async of(key: string): Promise<R2Bucket> {
    return this.bucket(await this.regionOf(key));
  }
  /** For R2's own copy of an object (copy-object.ts): the region both keys
   *  are in, with the env its S3 keys are in; null: they are in different
   *  regions' buckets, between which R2 copies nothing */
  async sameBucket(a: string, b: string): Promise<{ env: R2S3Env; region: CompanyRegion | null } | null> {
    const region = await this.regionOf(a);
    return region === (await this.regionOf(b)) ? { env: this.env, region } : null;
  }
  async head(key: string) {
    return (await this.of(key)).head(key);
  }
  async get(key: string, options?: R2GetOptions) {
    return (await this.of(key)).get(key, options);
  }
  async put(key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
    return (await this.of(key)).put(key, value, options);
  }
  async delete(keys: string | string[]) {
    const all = Array.isArray(keys) ? keys : [keys];
    const by = new Map<R2Bucket, string[]>();
    for (const k of all) {
      const b = await this.of(k);
      by.set(b, [...(by.get(b) ?? []), k]);
    }
    for (const [b, ks] of by) await b.delete(Array.isArray(keys) ? ks : ks[0]);
  }
  async list(options?: R2ListOptions) {
    return (await this.of(options?.prefix ?? "")).list(options);
  }
  async createMultipartUpload(key: string, options?: R2MultipartOptions) {
    return (await this.of(key)).createMultipartUpload(key, options);
  }
  resumeMultipartUpload(): R2MultipartUpload {
    throw new Error("resumeMultipartUpload: not routed by region (nothing here uses it)");
  }
}

const wrapped = new WeakMap<object, object>();

/** The env with env.FILES routed by region (the same env for the same env).
 *  Without FILES_EU (tests, a Worker without the binding) FILES is as it
 *  is: wrangler.json binds it in every environment (check:company-region).
 *  With DB_READ_ONLY = "1" also env.DB refuses every write (db-read-only.ts:
 *  the platform's D1 being copied); the router reads D1 through the env as
 *  it came, reads only. */
export function regionEnv<E extends object>(env: E): E {
  const e = env as unknown as RegionFilesEnv & { DB_READ_ONLY?: string };
  if (!e) return env;
  const files = !!e.FILES && !!e.FILES_EU && !isRegionFiles(e.FILES);
  const db = !!e.DB && readOnlyOn(e) && !isReadOnlyDb(e.DB);
  if (!files && !db) return env;
  let w = wrapped.get(env);
  if (!w) {
    w = { ...env };
    if (files) (w as RegionFilesEnv).FILES = new RegionFiles(e as RegionFilesEnv & { FILES: R2Bucket; FILES_EU: R2Bucket }) as unknown as R2Bucket;
    if (db) (w as RegionFilesEnv).DB = readOnlyDb(e.DB);
    wrapped.set(env, w);
  }
  return w as E;
}

export function isRegionFiles(b: unknown): b is RegionFiles {
  return !!b && typeof b === "object" && ROUTER in b;
}

/** Where account exports go (account.ts): the EU bucket, for every account. */
export function exportsBucket(bucket: R2Bucket): R2Bucket {
  return isRegionFiles(bucket) ? bucket.bucket("eu") : bucket;
}

/** Every bucket behind env.FILES: for what must see all of them (a deleted
 *  company's folder, whose row is gone; the staging sweep). */
export function filesEverywhere(bucket: R2Bucket): R2Bucket[] {
  return isRegionFiles(bucket) ? [bucket.bucket(null), ...COMPANY_REGIONS.map((r) => bucket.bucket(r))] : [bucket];
}
