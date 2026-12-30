// Git repositories for a company's files, on Cloudflare Artifacts.
//
// The company's documents stay the source of truth; a repo is a layer on top
// that mirrors one folder of them (for example apps/booking, or apps/site), or
// all of them when the folder is empty. Committing snapshots the folder's
// files into a new commit (images as their real bytes); restoring writes a
// commit's files back into the documents (the AI does it directly: the
// current version is committed first, so a restore can be undone); a clone
// link hands a read-only, expiring copy to the founder or a customer. A link
// for a customer is a card the founder approves (the code leaves the
// company); the AI never sees a token.
//
// The AI deletes a repo itself (deleteRepo): the row goes to the trash
// (trash.ts) for TRASH_DAYS, the Artifacts repo and its history stay, its
// links stop; restoring puts the row back, purging deletes the Artifacts
// repo. The founder's "Delete repository" on the repo page is immediate.
//
// Every repo has a page on the brand's site, https://<site>/repo/<slug>/<name>
// (see repos-host.ts), private by default. The founder's team (an admin or
// the owner) makes a repo public or private again with the switch on its
// page, and the founder's agent with setRepoPublic (the same function; the
// repo of all documents only on the page); a public repo can be cloned
// from there without a token, through a read-only proxy that uses a server-side read token
// (gitReadCredentials).
//
// Two Artifacts namespaces for OpenPolsia, one of them in the EU
// (repo-store.ts); repo names in them are <companyId>--<name>. A repo's
// artifact_name says which one it is in; an EU company's new repos go to the
// EU one, and its repos from before are transferred there (transferToEu) and
// work as before until then. The binding creates repos, mints tokens and reads
// history and files; commits are pushed over Git smart HTTP (see git-pack.ts),
// because neither the binding nor the REST API can write files.
//
// Git, not only documents: importRepo brings an existing repository with
// its whole history (every branch and tag, from a public https url or an
// uploaded git bundle, see git-import.ts), and repoPushLink gives a
// short-lived write URL for `git push` straight to Artifacts. What comes in
// by git moves the branch without touching the documents, so the row keeps
// two commits: last_commit (the branch head the pages show, read again
// after pushes: syncHead) and docs_commit (what the documents match).
// commitFolder only builds on docs_commit, so it never undoes pushed work:
// when the branch moved, it first writes what git changed since docs_commit
// into the documents (mergePush, a three-way merge that refuses when a file
// changed on both sides, or when the base isn't known: after an import);
// restoreFromRepo of a pushed commit joins them too.

import { createHash } from "node:crypto";
import { countPack } from "./pack-count";
import { partsOf } from "./git-parts";
import { queueDeleteRetry } from "../../platform/delete-retry";
import { tool } from "ai";
import { z } from "zod/v4";
import { ZERO_SHA, advertisedRefs, blobSha, buildCommit, buildPack, buildTrees, gitObject, isValidGitPath, pushPack, pushRefs, type GitObject, type RefUpdate } from "./git-pack";
import { IMPORT_LIMITS, ImportError, TooLargeError, bundleSource, pickDefaultBranch, remoteSource, sourceUrl, type ImportSource } from "./git-import";
import { isBase64Title } from "../files/images";
import { docFilePathError, docFiles, filesPrefix, isDocFilePath, listDocFiles, noteEntryFiles, trashDocFilesInto } from "../files/doc-files";
import { fileIndex, prefixEnd } from "../files/file-index";
import { base64TypeOf } from "../files/image-types";
import { FilesError, ScopedFiles } from "../files/files";
import { MAX_SAVED_DOC_BYTES, strictUtf8 } from "../../platform/doc-store";
import { companyAddress } from "../../platform/hosts";
import { DEFAULT_BRAND, companyBrand } from "../../platform/brand";
import { MAX_PENDING_CARDS, cardProposer, formatCard, pendingCardCount, type Card, type CardActions } from "../../platform/cards";
import { addTrash, inTrash, trashData, trashDocuments, trashReplaced, trashRow, MAX_TRASH_DOCUMENTS, TRASH_DAYS, type TrashHandler, type Trashed } from "../../platform/trash";
import { reserveDailyCount, releaseDailyCount } from "../email/mail";
import { reserveDailyCap } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { b64url, fromB64url } from "../../platform/encode";
import { FOUNDER_LINK_DAYS, CUSTOMER_LINK_DAYS } from "./pages/repos";
import { decodeText, looksText } from "./pages/repo-markdown";
import { paywall, type PaywallFeature } from "../../platform/paywall";
import { filesRepoRoute } from "./files-repo";
import { euNameFor, isStorageOf, oldNameFor, storageName, storedInEu, type RepoStorage } from "./repo-store";
import { within } from "../hosting/app-copies";

/** Repos per company while the owner doesn't pass the card gate
 *  (pricing.ts); none once they do (Jan, 9 Dec 2026) */
export const FREE_REPO_LIMIT = 2;
/** Bytes in one commit. Artifacts takes 64 MiB per push; a document is at
 *  most 2 MB (Durable Object SQLite) and the DO has 128 MB of memory. The
 *  push is streamed (see git-pack.ts), but the files are held in memory
 *  together with their compressed copies, so this leaves a wide margin. */
export const MAX_COMMIT_BYTES = 16 * 1024 * 1024;
export const MAX_COMMIT_FILES = 5000;
/** Clone links: read-only, at most this long. */
export const MAX_LINK_DAYS = 30;
/** Per company per day (in the DO), and for all companies together (D1, caps.ts). */
export const COMMITS_PER_DAY = 50;
export const LINKS_PER_DAY = 20;
/** A new repo's branch (an imported one keeps its own: repo.branch) */
const BRANCH = "main";
/** Push links: write, at most this long (MCP: repoPushLink) */
export const MAX_PUSH_LINK_HOURS = 24;
/** Repo names: what is left for <name> in <companyId>--<name> */
const MAX_NAME = 25;

export const CLONE_LINK_CARD_KIND = "clone_link";
/** Its founder-only action (payload._action, see decideCard in cards.ts). */
export const REPO_CLONE_LINK_ACTION = "repo_clone_link";

export interface RepoCtx {
  sql: any;
  /** D1, for the platform-wide daily caps */
  db?: D1Database;
  artifacts?: RepoStorage;
  companyId: string;
  companySlug: string;
  companyName?: string;
  /** The owner passes the card gate (pricing.ts): no repo limit */
  paidSubscriber?: boolean;
  /** BETTER_AUTH_SECRET: encrypts the clone proxy's stored read token
   *  (without it the token is minted per request and not stored) */
  authSecret?: string;
  /** The worker's bindings: importRepo reads a bundle from the company files (FILES) */
  env?: { FILES?: R2Bucket; COMPANY_DO?: DurableObjectNamespace };
  /** The brand's site the repo pages in answers are on (firmkit.ai): the
   *  MCP connection's; OpenPolsia's when not given (repoPageUrl) */
  site?: string;
}

interface RepoRow {
  name: string;
  artifact_name: string;
  folder: string;
  remote: string;
  created_at: string;
  last_commit: string | null;
  last_commit_at: string | null;
  last_message: string | null;
  tree_sha: string | null;
  files: string | null;
  public?: number | null;
  branch?: string | null;
  docs_commit?: string | null;
  push_until?: number | null;
  exec?: string | null;
  /** The live source of this app (app-provenance.ts): written by the platform only */
  source_app?: string | null;
  links_until?: number | null;
}

const branchOf = (r: RepoRow) => r.branch || "main";
/** The commit the documents match: '' for none (see REPO_COLUMN_MIGRATIONS). */
const docsCommitOf = (r: RepoRow) => (r.docs_commit ?? r.last_commit) || "";

type Err = { error: string; paywall?: PaywallFeature };
const fail = (error: string): Err => ({ error });
const NO_BINDING = "Git repositories aren't available right now.";

// ---------- Names and folders ----------

/** "Booking App" -> "booking-app" (letters, digits, dot, dash, underscore). */
export function normalizeRepoName(name: string): string {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, MAX_NAME)
    .replace(/[-._]+$/g, "");
}

/** "/apps/booking/" -> "apps/booking"; "" is the whole company; null when invalid. */
export function normalizeFolder(folder: string | undefined): string | null {
  const f = String(folder || "").trim().replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
  if (!f) return "";
  return isValidGitPath(f) ? f : null;
}

/** SQL condition and arguments for the documents in a folder: a range on
 *  title ("0" is the character after "/"), so the title index can be used. */
function inFolder(folder: string): { where: string; args: string[] } {
  return folder ? { where: "title >= ? AND title < ?", args: [folder + "/", folder + "0"] } : { where: "1 = 1", args: [] };
}

function getRow(sql: any, name: string): RepoRow | undefined {
  return [...sql.exec("SELECT * FROM repo WHERE name = ?", normalizeRepoName(name))][0] as RepoRow | undefined;
}

/** Repos a company may have: no limit (null) when its owner passes the gate. */
export function repoLimit(paid?: boolean): number | null {
  return paid ? null : FREE_REPO_LIMIT;
}

/** Repos as the dashboard and the AI see them. */
export function listRepos(sql: any) {
  return ([...sql.exec("SELECT name, folder, created_at, last_commit, last_commit_at, last_message, public FROM repo ORDER BY created_at ASC")] as RepoRow[]).map(viewOf);
}
const viewOf = (r: RepoRow) => ({
  name: r.name,
  folder: r.folder,
  created_at: r.created_at,
  last_commit: r.last_commit,
  last_commit_at: r.last_commit_at,
  last_message: r.last_message,
  public: Number(r.public) === 1
});
export type RepoView = ReturnType<typeof listRepos>[number];

async function withRepo<T>(artifacts: RepoStorage, artifactName: string, fn: (repo: ArtifactsRepo) => Promise<T>): Promise<T> {
  const repo = await artifacts.get(artifactName);
  try {
    return await fn(repo);
  } finally {
    // RPC stub: release it before the request ends
    try {
      (repo as any)[(Symbol as any).dispose]?.();
    } catch {}
  }
}

function errText(e: unknown): string {
  const code = (e as any)?.code ? `${(e as any).code}: ` : "";
  return redactSecrets((code + String((e as any)?.message ?? e)).slice(0, 300));
}

/** Clone URLs carry a token (https://x:<token>@...), and so do raw Artifacts
 *  tokens (art_v1_...): blank them out of anything that is stored or shown
 *  to the AI. */
export const URL_CREDENTIALS = /(https?:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+@/gi;
export const ARTIFACTS_TOKEN = /art_v1_[A-Za-z0-9_-]+(\?expires=\d+)?/g;
export function redactSecrets(text: string): string {
  return text.replace(URL_CREDENTIALS, "$1[redacted]@").replace(ARTIFACTS_TOKEN, "art_v1_[redacted]");
}

// One commit or restore per repo at a time (tasks and chat share the DO).
// In memory: after a restart nothing is running, see resetInterruptedActionCards in cards.ts.
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next);
  next.finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  }).catch(() => {});
  return next;
}

/** fn under the lock of the storage a repo has (at: its artifact_name now;
 *  null when it is gone, the answer then too). A transfer to the EU that was
 *  waited for gave it another one: then under that one's lock, with that name. */
async function onStorage<T>(at: () => string | null | undefined, fn: (artifactName: string) => Promise<T>): Promise<T | null> {
  for (let name = at(); name; name = at()) {
    const locked = name;
    const out = await serialized(locked, async () => (at() === locked ? { did: await fn(locked) } : null));
    if (out) return out.did;
  }
  return null;
}

/** Take one place of today's per-company and platform-wide budget. */
export async function reserveToday(ctx: RepoCtx, kind: "repo_commit" | "repo_link"): Promise<Err | null> {
  const perCompany = kind === "repo_commit" ? COMMITS_PER_DAY : LINKS_PER_DAY;
  const what = kind === "repo_commit" ? "commits" : "clone links";
  const paid = !!ctx.db && (await isPaidCompany(ctx.db, ctx.companyId));
  // Paid: ten times, not lifted: the platform-wide cap below is shared
  if (!reserveDailyCount(ctx.sql, kind, paidCeiling(perCompany, paid))) return fail(`This company reached today's limit of ${paidCeiling(perCompany, paid)} ${what}. Try again tomorrow.${paid ? "" : payLifts(null, false, true)}`);
  if (ctx.db && !(await reserveDailyCap(ctx.db, kind))) {
    releaseDailyCount(ctx.sql, kind);
    return fail(`OpenPolsia reached today's limit for ${what}. Try again tomorrow.`);
  }
  return null;
}

// ---------- Files <-> documents ----------

const enc = new TextEncoder();

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The bytes an image, font, PDF or audio file may have to be a document:
 *  its base64 (4/3 of the bytes) within MAX_SAVED_DOC_BYTES, as uploads
 *  (planEntry). A larger one would pass the row limit (~2 MB). */
const MAX_BASE64_DOC_BYTES = Math.floor((MAX_SAVED_DOC_BYTES * 3) / 4);

/** Why a file from git can't be a document, or null: binary (not text, and
 *  not an image, font, PDF or audio file: those are company files at their
 *  path, doc-files.ts), a path such a file can't have, or one larger than a
 *  document held before (an app's folder: a deploy keeps it as base64) */
function gitDocProblem(title: string, bytes: Uint8Array): "binary" | "large" | "path" | null {
  if (!isBase64Title(title)) return strictUtf8(bytes) === null ? "binary" : null;
  if (docFilePathError(title)) return "path";
  return bytes.length > MAX_BASE64_DOC_BYTES ? "large" : null;
}

/** The company files that hold a repo folder's binary files (images,
 *  fonts, PDFs, audio: doc-files.ts); null without R2 (then they are
 *  base64 documents, as before) */
const binaryStore = (ctx: RepoCtx) => (ctx.env?.FILES && ctx.db ? { FILES: ctx.env.FILES, DB: ctx.db, COMPANY_DO: ctx.env.COMPANY_DO } : null);

/** The folder's binary files in R2 by path in the folder: title, size and
 *  etag. Only those of a size a document held before (as base64): a larger
 *  one was a company file then too, never in a repo, and a restore leaves
 *  it alone */
async function folderBinaries(ctx: RepoCtx, folder: string): Promise<Map<string, { title: string; size: number; etag: string }>> {
  const out = new Map<string, { title: string; size: number; etag: string }>();
  const env = binaryStore(ctx);
  if (!env) return out;
  for (const f of (await listDocFiles(env.FILES, ctx.companyId, folder, 5000)).files) {
    if (f.size <= MAX_BASE64_DOC_BYTES) out.set(folder ? f.path.slice(folder.length + 1) : f.path, { title: f.path, size: f.size, etag: f.etag });
  }
  return out;
}

// ---------- What stays in Files, not in git ----------
// Git holds code and small files: the folder's documents and its images,
// fonts, PDFs and audio up to MAX_BASE64_DOC_BYTES (folderBinaries). Every
// other company file under the folder (a larger one, a zip, a video) stays
// in Files only; a commit leaves it out and a restore leaves it alone. The
// answers of createRepo, commitFolder and restoreFromRepo say so
// (notInRepo), and the repo page has one line for the team.

/** Index rows read at most for that; past them: "more than" (or, when
 *  none of those was such a file, unchecked: how many weren't read) */
export const NOT_IN_REPO_SCAN = 10_000;
const KB = 1024;
const MiB = 1024 * 1024;
/** "0 bytes", "640 KB", "1.4 MB", "3.2 GB" */
export function bytesLabel(n: number): string {
  if (n < KB) return `${n} byte${n === 1 ? "" : "s"}`;
  if (n < MiB) return `${Math.round(n / KB)} KB`;
  if (n < 1024 * MiB) return `${Math.round((n / MiB) * 10) / 10} MB`;
  return `${Math.round((n / 1024 / MiB) * 10) / 10} GB`;
}

export type NotInRepo = { files: number; bytes: number; examples: string[]; more?: true; unchecked?: number };

/** The company files under a repo's folder that git doesn't hold, from
 *  the files index in the company's object (file-index.ts: no R2 listing),
 *  at most NOT_IN_REPO_SCAN rows read. Null: none, or the index can't be
 *  read now. */
export async function filesNotInRepo(ctx: RepoCtx, folder: string, scan = NOT_IN_REPO_SCAN): Promise<NotInRepo | null> {
  if (!ctx.db || !ctx.env?.COMPANY_DO) return null;
  const base = filesPrefix(ctx.companyId);
  const from = base + (folder ? folder.replace(/\/+$/, "") + "/" : "");
  const to = prefixEnd(from);
  const index = fileIndex({ DB: ctx.db, COMPANY_DO: ctx.env.COMPANY_DO }, ctx.companyId);
  const out: NotInRepo = { files: 0, bytes: 0, examples: [] };
  let after: string | undefined;
  let read = 0;
  try {
    // One row past the scan: whether there is more at all
    while (read <= scan) {
      const limit = Math.min(1000, scan + 1 - read);
      const rows = await index.range(from, to, limit, after);
      for (const r of rows.slice(0, scan - read)) {
        const path = r.key.slice(base.length);
        if (isDocFilePath(path) && r.size <= MAX_BASE64_DOC_BYTES) continue;
        out.files++;
        out.bytes += r.size;
        if (out.examples.length < 5) out.examples.push(path);
      }
      if (read + rows.length > scan) {
        // Past the scan: at least these; when none, how many weren't checked
        if (out.files) return { ...out, more: true };
        const all = await index.rangeTotal(from, to);
        return { ...out, unchecked: Math.max(1, all.files - scan) };
      }
      read += rows.length;
      if (rows.length < limit) break;
      after = rows[rows.length - 1].key;
    }
  } catch (e) {
    console.error("repo: files not in git not read", String((e as Error)?.message || e).slice(0, 200));
    return null;
  }
  return out.files ? out : null;
}

/** An answer's notInRepo: how many files stay in Files only, with a link
 *  to them; undefined when there are none */
export async function notInRepoAnswer(ctx: RepoCtx, folder: string, restore = false) {
  const n = await filesNotInRepo(ctx, folder);
  if (!n) return undefined;
  const link = filesPageUrl(ctx.companySlug, folder, true, ctx.site);
  const rule = `Files over ${bytesLabel(MAX_BASE64_DOC_BYTES)} and other files (zip, video, large CSV) stay in Files (${link}), not in git${restore ? ": a restore leaves them as they are" : ""}.`;
  if (n.unchecked) return { unchecked: n.unchecked, note: `The first ${NOT_IN_REPO_SCAN.toLocaleString("en")} files of the folder are all in git; ${n.unchecked.toLocaleString("en")} more weren't checked. ${rule}` };
  return { files: n.files, ...(n.more ? { more: true } : {}), bytes: n.bytes, examples: n.examples, note: rule };
}

/** folderFiles with the folder's binary files (a file wins over a document
 *  from before at its path) */
async function folderFilesAll(ctx: RepoCtx, folder: string): Promise<ReturnType<typeof folderFiles>> {
  const bins = await folderBinaries(ctx, folder);
  const loaded = folderFiles(ctx.sql, folder, bins);
  if ("error" in loaded || !bins.size) return loaded;
  const env = binaryStore(ctx)!;
  for (const [path, b] of bins) {
    if (!isValidGitPath(path)) {
      loaded.skipped.push(b.title);
      continue;
    }
    const o = await env.FILES.get(filesPrefix(ctx.companyId) + b.title);
    if (o) loaded.files.set(path, { title: b.title, bytes: new Uint8Array(await new Response(o.body).arrayBuffer()) });
  }
  const prefixes = folderPrefixes(loaded.files.keys());
  for (const path of [...loaded.files.keys()]) {
    if (prefixes.has(path)) {
      loaded.skipped.push(loaded.files.get(path)!.title);
      loaded.files.delete(path);
    }
  }
  return loaded;
}

/** folderTitles with the folder's binary files */
async function folderTitlesAll(ctx: RepoCtx, folder: string): Promise<Map<string, string>> {
  const out = folderTitles(ctx.sql, folder);
  for (const [path, b] of await folderBinaries(ctx, folder)) out.set(path, b.title);
  return out;
}

/** The folder's binary files' etags, to see later whether they changed */
async function binariesState(ctx: RepoCtx, folder: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [path, b] of await folderBinaries(ctx, folder)) out.set(path, b.etag);
  return out;
}
const binariesChanged = (before: Map<string, string>, now: Map<string, string>) => [...new Set([...before.keys(), ...now.keys()])].filter((p) => before.get(p) !== now.get(p));

function docBytes(title: string, content: string): Uint8Array {
  if (isBase64Title(title)) {
    try {
      return base64ToBytes(content);
    } catch {}
  }
  return enc.encode(content);
}

function titleFor(folder: string, path: string) {
  return folder ? `${folder}/${path}` : path;
}

/** Paths that are also a folder of another path (a path can't be both). */
function folderPrefixes(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return out;
}

/** The folder's documents as repo files (path relative to the folder). Sizes
 *  are checked in SQL before anything is loaded. The newest document wins
 *  when two share a title; titles that aren't valid Git paths, or that are
 *  both a file and a folder, are skipped. */
function folderFiles(
  sql: any,
  folder: string,
  /** The folder's binary files in R2 (folderBinaries): counted too, and a
   *  document from before at one of their paths is left out */
  bins?: Map<string, { size: number }>
): { files: Map<string, { title: string; bytes: Uint8Array }>; skipped: string[] } | Err {
  const f = inFolder(folder);
  const stats = [...sql.exec(`SELECT COUNT(*) AS n, SUM(length(CAST(content AS BLOB))) AS bytes FROM document WHERE ${f.where}`, ...f.args)][0] as any;
  let n = Number(stats?.n || 0);
  let size = Number(stats?.bytes || 0);
  for (const b of bins?.values() ?? []) {
    n++;
    size += b.size;
  }
  if (n > MAX_COMMIT_FILES) return fail(`Too many files for one commit (${n}, at most ${MAX_COMMIT_FILES}).`);
  if (size > MAX_COMMIT_BYTES) {
    return fail(`The folder is too large for one commit (${Math.ceil(size / 1048576)} MB, at most ${MAX_COMMIT_BYTES / 1048576} MB).`);
  }
  const files = new Map<string, { title: string; bytes: Uint8Array }>();
  const skipped: string[] = [];
  for (const r of sql.exec(`SELECT title, content FROM document WHERE ${f.where} ORDER BY created_at DESC`, ...f.args) as Iterable<any>) {
    const title = String(r.title);
    const path = folder ? title.slice(folder.length + 1) : title;
    if (files.has(path) || bins?.has(path)) continue;
    if (!isValidGitPath(path)) {
      skipped.push(title);
      continue;
    }
    files.set(path, { title, bytes: docBytes(title, String(r.content ?? "")) });
  }
  // A path can't be a file and a folder at once: keep the folder
  const prefixes = folderPrefixes(files.keys());
  for (const path of [...files.keys()]) {
    if (prefixes.has(path)) {
      skipped.push(files.get(path)!.title);
      files.delete(path);
    }
  }
  return { files, skipped };
}

/** Titles of the folder's documents by path, without their content. */
function folderTitles(sql: any, folder: string): Map<string, string> {
  const f = inFolder(folder);
  const out = new Map<string, string>();
  for (const r of sql.exec(`SELECT title FROM document WHERE ${f.where}`, ...f.args) as Iterable<any>) {
    const title = String(r.title);
    out.set(folder ? title.slice(folder.length + 1) : title, title);
  }
  return out;
}

// ---------- Create ----------

/** Check a new repo's name, folder and the repo limit, and take its place
 *  (its row, without a remote yet). */
function reserveRow(ctx: RepoCtx, rawName: string, rawFolder: string | undefined, sourceApp?: string): { name: string; artifactName: string } | Err {
  const name = normalizeRepoName(rawName);
  if (!name) return fail("name is required: letters, digits, dots, dashes or underscores (max 25).");
  if (name === FILES_REPO) return fail(`"${FILES_REPO}" is taken: it is the page of all the company's files. Pick another name.`);
  const folder = normalizeFolder(rawFolder);
  if (folder === null) return fail('folder must be a document folder such as "apps/booking" or "apps/site" (no "..", ".git" or empty parts), or empty for all files.');
  if (getRow(ctx.sql, name)) return fail(`A repo named "${name}" already exists.`);
  // Its history is still kept: a new repo would take it over
  const trashed = inTrash(ctx.sql, "repo", name);
  if (trashed) return fail(`A repo named "${name}" is in the trash (until ${trashed.purge_at.slice(0, 10)}). Restore it with restoreFromTrash {id: "${trashed.id}"}, or pick another name.`);
  const count = ([...ctx.sql.exec("SELECT COUNT(*) AS n FROM repo")][0] as any).n as number;
  // An app's live source (one per app with "source": "public") isn't the founder's repo to count
  const limit = sourceApp ? null : repoLimit(ctx.paidSubscriber);
  if (limit !== null && count >= limit) {
    const error = `This company has ${count} of ${limit} repos. With a saved card (a monthly top-up or auto-recharge): no limit. Or reuse an existing repo.`;
    return { error, ...paywall("more_repos") };
  }
  // Take the place before the network call (no await between the count and
  // this insert), so two runs at once can't both pass the limit
  const artifactName = storageName(ctx.artifacts, ctx.companyId, name);
  ctx.sql.exec(
    "INSERT INTO repo (name, artifact_name, folder, remote, created_at, source_app) VALUES (?, ?, ?, '', ?, ?)",
    name,
    artifactName,
    folder,
    new Date().toISOString(),
    sourceApp ?? null
  );
  return { name, artifactName };
}

export async function createRepo(ctx: RepoCtx, input: { name: string; folder?: string }, sourceApp?: string): Promise<{ repo: RepoView } | (Err & { taken?: true })> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  return makeRepo(ctx, input, sourceApp);
}

/** createRepo without the EU check: a move's copy (copyRepoFrom) */
async function makeRepo(ctx: RepoCtx, input: { name: string; folder?: string }, sourceApp?: string): Promise<{ repo: RepoView } | (Err & { taken?: true })> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const placed = reserveRow(ctx, input.name, input.folder, sourceApp);
  if ("error" in placed) return placed;
  const { name, artifactName } = placed;
  let remote: string;
  // A new repo: its first push is all new to the documents (EMPTY_BASE);
  // not one taken over, which may have commits
  let fresh = false;
  try {
    await clearStray(ctx, artifactName);
    const created = await ctx.artifacts.create(artifactName, { setDefaultBranch: BRANCH });
    remote = created.remote;
    fresh = true;
    // The initial token (write, 24 h) isn't used: every push mints its own
    await withRepo(ctx.artifacts, artifactName, (r) => r.revokeToken(created.token)).catch((e) =>
      console.log("initial repo token revoke failed", errText(e))
    );
  } catch (e) {
    try {
      // An app's live source never builds on storage it didn't make (its
      // history must be what ran): sourceRepo picks another name
      if (sourceApp && (e as any)?.code === "ALREADY_EXISTS") {
        ctx.sql.exec("DELETE FROM repo WHERE name = ?", name);
        return { error: `Storage for a repo named "${name}" exists already.`, taken: true };
      }
      // Created before, but the row was lost: take it over
      if ((e as any)?.code !== "ALREADY_EXISTS") throw e;
      remote = (await withRepo(ctx.artifacts, artifactName, (r) => r.info())).remote;
    } catch (e2) {
      ctx.sql.exec("DELETE FROM repo WHERE name = ?", name);
      return fail("Couldn't create the repo: " + errText(e2));
    }
  }
  ctx.sql.exec("UPDATE repo SET remote = ?, docs_commit = ? WHERE name = ?", remote, fresh ? EMPTY_BASE : null, name);
  return { repo: listRepos(ctx.sql).find((r) => r.name === name)! };
}

// ---------- Import (git-import.ts) ----------

/** History counted for the answer (first-parent commits on the branch) */
const IMPORT_COUNT_LIMIT = 1000;

export interface ImportResult {
  repo: RepoView;
  branch: string;
  branches: number;
  tags: number;
  /** Commits on the branch, first parent (at most IMPORT_COUNT_LIMIT, then commitsMore) */
  commits: number;
  commitsMore?: boolean;
  /** A move's copy: every ref and where it points (checked against the original) */
  refs?: Record<string, string>;
  page: string;
  note: string;
}

/** A new repo with an existing repository's whole history: every branch and
 *  tag from a public https url, or from a git bundle in the company files.
 *  Nothing is kept when it fails (the row, the Artifacts repo). */
export async function importRepo(
  ctx: RepoCtx,
  input: { name: string; url?: string; bundle?: string; folder?: string },
  fetcher: typeof fetch = (i, init) => fetch(i, init)
): Promise<ImportResult | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const url = String(input.url ?? "").trim();
  const bundle = String(input.bundle ?? "").trim();
  if (!url === !bundle) return fail("Give url (a public https repository) or bundle (the path of an uploaded git bundle in the company files): one of them.");
  let base: string | null = null;
  if (url) {
    const b = sourceUrl(url);
    if (typeof b !== "string") return fail(b.error);
    base = b;
  }
  if (bundle && (!ctx.env?.FILES || !ctx.db)) return fail("Company files aren't available here, so a bundle can't be read.");
  // No folder (or "") is repos/<name>: never all of the company's documents
  const placed = reserveRow(ctx, input.name, String(input.folder ?? "").trim() || `repos/${normalizeRepoName(input.name)}`);
  if ("error" in placed) return placed;
  const { name, artifactName } = placed;
  // The repo's lock from here on (taken before any await): a commit, a
  // delete or a push link waits until the import is done
  return serialized(artifactName, () => importInto(ctx, { name, artifactName, base, bundle, fetcher }));
}

async function importInto(
  ctx: RepoCtx,
  o: {
    name: string;
    artifactName: string;
    base: string | null;
    bundle: string;
    fetcher: typeof fetch;
    /** A move's copy (copyRepoFrom): after the push, every ref here must
     *  point where it points in the original, else nothing is kept */
    verify?: boolean;
    /** A move's copy: the original's public flag */
    public?: boolean;
  }
): Promise<ImportResult | Err> {
  const { name, artifactName, base, bundle, fetcher } = o;
  const artifacts = ctx.artifacts!;
  const capped = await reserveToday(ctx, "repo_commit");
  if (capped) {
    ctx.sql.exec("DELETE FROM repo WHERE name = ?", name);
    return capped;
  }
  let source: ImportSource | null = null;
  let created = false;
  try {
    if (base) source = await remoteSource(base, { fetch: fetcher, ofsDelta: true });
    else {
      const files = new ScopedFiles({ bucket: ctx.env!.FILES!, db: ctx.db!, companies: ctx.env?.COMPANY_DO, companyId: ctx.companyId, tier: ctx.paidSubscriber ? "paid" : "free", scope: { kind: "company" } });
      const f = await files.get(bundle);
      if (!f) {
        throw new ImportError(
          `No file "${bundle}" in the company files. Upload it first: uploadLink {folder: "", path: "${bundle}"}, then run its curl command with the bundle (git bundle create repo.bundle --all).`
        );
      }
      if (f.size > IMPORT_LIMITS.packBytes + IMPORT_LIMITS.bundleHeaderBytes) {
        await f.body?.cancel().catch(() => {});
        throw new ImportError(
          `The bundle is ${Math.ceil(f.size / 1048576)} MB; one import takes at most ${Math.round(IMPORT_LIMITS.packBytes / 1048576)} MB. Create the repo with createRepo and push its history in parts with repoPushLink.`
        );
      }
      if (!f.body) throw new ImportError("The bundle couldn't be read.");
      source = await bundleSource(f.body);
    }
    const branch = pickDefaultBranch(source.refs, source.head)!.slice("refs/heads/".length);
    let made: ArtifactsCreateRepoResult;
    try {
      await clearStray(ctx, artifactName);
      made = await artifacts.create(artifactName, { setDefaultBranch: branch });
      created = true;
    } catch (e) {
      if ((e as any)?.code === "ALREADY_EXISTS") throw new ImportError(`Storage for a repo named "${name}" exists already. Pick another name.`);
      throw e;
    }
    const target = { remote: made.remote, token: made.token };
    try {
      const { refs: existing, caps } = await advertisedRefs(target);
      if ([...existing.keys()].some((r) => r.startsWith("refs/"))) throw new ImportError(`Storage for a repo named "${name}" exists already. Pick another name.`);
      await pushRefs(
        target,
        source.refs.map((r) => ({ ref: r.name, oldSha: ZERO_SHA, newSha: r.sha })),
        source.pack,
        caps,
        IMPORT_LIMITS.timeoutMs
      );
      if (o.verify) {
        const { refs: now } = await advertisedRefs(target);
        const differ = source.refs.filter((r) => now.get(r.name) !== r.sha);
        if (differ.length) throw new ImportError(`The copy doesn't match the original (${differ.length} of ${source.refs.length} branches and tags differ).`);
      }
    } finally {
      // The initial token (write, 24 h) was only for this push
      await withRepo(artifacts, artifactName, (r) => r.revokeToken(made.token)).catch((e) => console.log("import token revoke failed", errText(e)));
    }
    ctx.sql.exec("UPDATE repo SET remote = ?, branch = ?, docs_commit = '' WHERE name = ?", made.remote, branch, name);
    if (o.public !== undefined) ctx.sql.exec("UPDATE repo SET public = ? WHERE name = ?", o.public ? 1 : 0, name);
    // The import is done: reading it back may fail (then the pages read it later)
    let row: RepoRow | undefined;
    try {
      row = await syncRow(ctx, name);
    } catch (e) {
      console.log("import sync failed", errText(e));
      ctx.sql.exec("UPDATE repo SET push_until = ? WHERE name = ?", Date.now(), name);
      row = getRow(ctx.sql, name);
    }
    let commits = 0;
    try {
      commits = (await withRepo(artifacts, artifactName, (r) => r.log({ ref: branch, limit: IMPORT_COUNT_LIMIT }))).length;
    } catch {}
    const tags = source.refs.filter((r) => r.name.startsWith("refs/tags/")).length;
    return {
      ...(o.verify ? { refs: Object.fromEntries(source.refs.map((r) => [r.name, r.sha])) } : {}),
      repo: listRepos(ctx.sql).find((r) => r.name === name)!,
      branch,
      branches: source.refs.length - tags,
      tags,
      commits,
      ...(commits >= IMPORT_COUNT_LIMIT ? { commitsMore: true } : {}),
      page: repoPageUrl(ctx.companySlug, name, ctx.site),
      note:
        `Imported with its history; it opens on ${branch}. Keep pushing to it with git: repoPushLink. ` +
        `The documents don't change: manageRepo restoreFiles puts a commit's files into ${row?.folder || "the folder"} if the AI should edit them there (then commitFolder works on it again).`
    };
  } catch (e) {
    await source?.pack.cancel().catch(() => {});
    if (created) await artifacts.delete(artifactName).catch((e2) => console.log("import cleanup failed", errText(e2)));
    ctx.sql.exec("DELETE FROM repo WHERE name = ?", name);
    releaseDailyCount(ctx.sql, "repo_commit");
    if (e instanceof ImportError || e instanceof FilesError) return fail(e.message);
    return fail("Import failed: " + errText(e));
  }
}

// ---------- A move to another company (mcp-move.ts) ----------

/** The source side: the repo's row and a read token (1 hour) on its whole
 *  history, for the new company's copy. The token never leaves the
 *  platform (the worker hands it from this DO to the other); repoMoveDone
 *  revokes it. */
export async function repoMoveSource(
  ctx: RepoCtx,
  rawName: string
): Promise<{ name: string; folder: string; public: boolean; empty: boolean; remote: string; secret: string; tokenId: string; artifactName: string; docsCommit: string } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, normalizeRepoName(rawName) || String(rawName || ""));
  if (!row) {
    const t = inTrash(ctx.sql, "repo", normalizeRepoName(rawName));
    return fail(t ? `${t.name} is in the trash (id ${t.id}): restoreFromTrash it first.` : `No repo named "${rawName}" here (listRepos).`);
  }
  try {
    const token = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.createToken("read", 3600));
    const remote = row.remote || (await withRepo(ctx.artifacts, row.artifact_name, (r) => r.info())).remote;
    let empty = !row.last_commit;
    if (empty) empty = !(await withRepo(ctx.artifacts, row.artifact_name, (r) => r.info())).lastPushAt;
    return {
      name: row.name,
      folder: row.folder,
      // An app's live source arrives private: there it is an ordinary repo
      // (the platform's commits stop), for the founder to make public
      public: Number(row.public) === 1 && !row.source_app,
      empty,
      remote,
      secret: token.plaintext.split("?expires=")[0],
      tokenId: token.id,
      artifactName: row.artifact_name,
      // What the documents here are based on: the copy takes it only where its documents match it (adoptDocsCommit)
      docsCommit: docsCommitOf(row)
    };
  } catch (e) {
    return fail("Couldn't read the repo for the move: " + errText(e));
  }
}

/** The target side: a new repo with the original's whole history (every
 *  branch and tag, checked ref by ref after the push), its folder and
 *  public flag. Nothing is kept when it fails. */
export async function copyRepoFrom(
  ctx: RepoCtx,
  input: { name: string; folder: string; public: boolean; empty: boolean; remote: string; secret: string; docsCommit?: string },
  fetcher: typeof fetch = (i, init) => fetch(i, init)
): Promise<{ repo: RepoView; branches: number; tags: number; commits: number; refs: Record<string, string> } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  if (input.empty) {
    const made = await makeRepo(ctx, { name: input.name, folder: input.folder });
    if ("error" in made) return made;
    if (input.public) ctx.sql.exec("UPDATE repo SET public = 1 WHERE name = ?", made.repo.name);
    return { repo: listRepos(ctx.sql).find((r) => r.name === made.repo.name)!, branches: 0, tags: 0, commits: 0, refs: {} };
  }
  const auth = "Basic " + btoa("x:" + input.secret);
  const authed: typeof fetch = (i, init) => fetcher(i, { ...init, headers: { ...((init?.headers as Record<string, string>) || {}), Authorization: auth } });
  const placed = reserveRow(ctx, input.name, input.folder);
  if ("error" in placed) return placed;
  const out = await serialized(placed.artifactName, async () => {
    const copied = await importInto(ctx, { name: placed.name, artifactName: placed.artifactName, base: input.remote.replace(/\/+$/, ""), bundle: "", fetcher: authed, verify: true, public: input.public });
    if (!("error" in copied) && input.docsCommit) await adoptDocsCommit(ctx, placed.name, input.docsCommit).catch((e) => console.log("move docs commit check failed", errText(e)));
    return copied;
  });
  if ("error" in out) return out;
  return { repo: out.repo, branches: out.branches, tags: out.tags, commits: out.commits, refs: out.refs || {} };
}

/** After a move's copy: the original's docs_commit, but only when this
 *  company's documents in the folder are exactly that commit's files (an
 *  app moved first, with them); else it stays unknown (''), and
 *  commitFolder won't merge a push into documents it can't place. */
async function adoptDocsCommit(ctx: RepoCtx, name: string, docsCommit: string): Promise<void> {
  const row = getRow(ctx.sql, name);
  if (!row || !ctx.artifacts || row.docs_commit !== "" || !/^[0-9a-f]{40}$/.test(docsCommit)) return;
  const loaded = await folderFilesAll(ctx, row.folder);
  if ("error" in loaded || !loaded.files.size) return;
  const shaByPath = new Map<string, string>();
  for (const [path, f] of loaded.files) shaByPath.set(path, await blobSha(f.bytes));
  const match = await withRepo(ctx.artifacts, row.artifact_name, async (repo) => {
    const c = await repo.readCommit(docsCommit);
    if (!c) return false;
    const t = await treeFiles(repo, row.artifact_name, c.treeHash, MAX_COMMIT_FILES);
    if (t.truncated || t.special.length || t.files.size !== shaByPath.size) return false;
    for (const [path, sha] of t.files) if (shaByPath.get(path) !== sha) return false;
    return true;
  });
  if (match) ctx.sql.exec("UPDATE repo SET docs_commit = ? WHERE name = ? AND docs_commit = ''", docsCommit, name);
}

/** A move's copy here taken back (the original changed during the copy):
 *  the row and its storage go for good (it was made a moment ago). */
export async function dropRepoCopy(ctx: RepoCtx, name: string): Promise<{ ok: true } | Err> {
  const row = getRow(ctx.sql, name);
  if (!row) return { ok: true };
  if (ctx.artifacts) {
    try {
      await ctx.artifacts.delete(row.artifact_name);
    } catch (e) {
      return fail("The copy couldn't be deleted: " + errText(e));
    }
  }
  ctx.sql.exec("DELETE FROM repo WHERE name = ?", name);
  return { ok: true };
}

/** Never committed or pushed to: no branches (a clone can't list them) */
async function emptyRepo(artifacts: NonNullable<RepoCtx["artifacts"]>, row: RepoRow): Promise<boolean> {
  return !row.last_commit && !(await withRepo(artifacts, row.artifact_name, (r) => r.info())).lastPushAt;
}

/** A repo's branches and tags (ref -> commit) and its default branch (head),
 *  read as a clone reads them, with a read token made for it and revoked
 *  after; and whether it is public: whether the repo of that name in the
 *  target is this one already (a move). */
export async function repoRefs(
  ctx: RepoCtx,
  rawName: string,
  fetcher: typeof fetch = (i, init) => fetch(i, init)
): Promise<{ refs: Record<string, string>; head: string | null; public: boolean } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, normalizeRepoName(rawName) || String(rawName || ""));
  if (!row) return fail(`No repo named "${rawName}" here (listRepos).`);
  const artifacts = ctx.artifacts;
  const isPublic = Number(row.public) === 1;
  try {
    if (await emptyRepo(artifacts, row)) return { refs: {}, head: null, public: isPublic };
    const token = await withRepo(artifacts, row.artifact_name, (r) => r.createToken("read", 600));
    try {
      const remote = row.remote || (await withRepo(artifacts, row.artifact_name, (r) => r.info())).remote;
      const auth = "Basic " + btoa("x:" + token.plaintext.split("?expires=")[0]);
      const now = await remoteSource(remote.replace(/\/+$/, ""), {
        fetch: (i, init) => fetcher(i, { ...init, headers: { ...((init?.headers as Record<string, string>) || {}), Authorization: auth } }),
        ofsDelta: false,
        refsOnly: true
      });
      return { refs: Object.fromEntries(now.refs.map((r) => [r.name, r.sha])), head: now.head, public: isPublic };
    } finally {
      await withRepo(artifacts, row.artifact_name, (r) => r.revokeToken(token.id)).catch((e) => console.log("refs token revoke failed", errText(e)));
    }
  } catch (e) {
    return fail("Couldn't read the repo's branches: " + errText(e));
  }
}

/** The source side after the copy: the read token revoked, and with
 *  trash, the repo to the trash (its history kept 7 days there). */
export async function repoMoveDone(
  ctx: RepoCtx,
  input: { name: string; tokenId: string; artifactName: string; trash: boolean; refs?: Record<string, string>; remote?: string; secret?: string },
  fetcher: typeof fetch = (i, init) => fetch(i, init)
): Promise<{ trashId?: string } | (Err & { changed?: true })> {
  // Before it goes: still what was copied (a push or a commit meanwhile
  // would be only in the trash)
  const at = getRow(ctx.sql, input.name)?.artifact_name;
  // (transferred to the EU meanwhile: what is there now wasn't copied)
  let changed = input.trash && !!at && at !== input.artifactName;
  // What was copied had no branches: still none (a clone can't list them)
  const row = input.trash && input.refs && !Object.keys(input.refs).length ? getRow(ctx.sql, input.name) : undefined;
  if (row && ctx.artifacts) {
    try {
      changed ||= !(await emptyRepo(ctx.artifacts, row));
    } catch (e) {
      changed = true;
      console.log("move empty check failed", errText(e));
    }
  } else if (input.trash && input.refs && input.remote && input.secret) {
    const auth = "Basic " + btoa("x:" + input.secret);
    try {
      const now = await remoteSource(input.remote.replace(/\/+$/, ""), {
        fetch: (i, init) => fetcher(i, { ...init, headers: { ...((init?.headers as Record<string, string>) || {}), Authorization: auth } }),
        ofsDelta: false,
        refsOnly: true
      });
      const want = input.refs;
      changed ||= now.refs.length !== Object.keys(want).length || now.refs.some((r) => want[r.name] !== r.sha);
    } catch (e) {
      changed = true;
      console.log("move refs check failed", errText(e));
    }
  }
  if (ctx.artifacts) await withRepo(ctx.artifacts, input.artifactName, (r) => r.revokeToken(input.tokenId)).catch((e) => console.log("move token revoke failed", errText(e)));
  if (changed) return { error: "It changed during the copy (a push or a commit), or couldn't be checked.", changed: true };
  if (!input.trash) return {};
  const t = await trashRepo(ctx, { repo: input.name }, "move");
  if ("error" in t) return { error: String(t.error) };
  return { trashId: String(t.trashId) };
}

// ---------- An EU company's repo from before the EU storage ----------

// (not "ENOTFOUND": a name that didn't resolve says nothing about a repo)
const isGone = (e: unknown): boolean => (e as any)?.code === "NOT_FOUND" || /(?<![a-z])not.?found/i.test(errText(e));

/** Is this storage a repo here, or kept in the trash? */
const storageUsed = (sql: any, artifactName: string): boolean =>
  !![...sql.exec("SELECT 1 FROM repo WHERE artifact_name = ? LIMIT 1", artifactName)].length ||
  !![...sql.exec("SELECT 1 FROM trash WHERE kind = 'repo' AND json_extract(data, '$.row.artifact_name') = ? LIMIT 1", artifactName)].length;

/** The storage a transferred repo had before, outside the EU: kept until it
 *  is deleted on purpose (deleteOldCopies), or with its repo or company */
const OLD_COPY_SQL = `CREATE TABLE IF NOT EXISTS repo_old_copy (
  artifact_name TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  moved_at TEXT NOT NULL,
  refs TEXT NOT NULL,
  links_off INTEGER NOT NULL DEFAULT 0
)`;
export interface OldCopy {
  artifact_name: string;
  repo: string;
  moved_at: string;
  /** Its refs at the switch (refsHash): any other now, and it was written to since */
  refs: string;
  /** A clone link from before the transfer may still read it until then
   *  (the longest one lives that long); null: Artifacts confirmed none does */
  links_until: string | null;
}
export function oldCopies(sql: any): OldCopy[] {
  // (made at the first transfer: most companies never have it)
  if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_old_copy'")].length) return [];
  return ([...sql.exec("SELECT artifact_name, repo, moved_at, refs, links_off FROM repo_old_copy ORDER BY moved_at")] as any[]).map(({ links_off, ...o }) => {
    const until = Date.parse(o.moved_at) + MAX_LINK_DAYS * 86400_000;
    return { ...o, links_until: links_off || until <= Date.now() ? null : new Date(until).toISOString() };
  });
}

/** An old copy's links stop, and it is noted once Artifacts lists no other
 *  (it may not list all). The number stopped; throws when it couldn't. */
async function oldLinksOff(sql: any, store: RepoStorage, artifactName: string): Promise<number> {
  let n = 0;
  let off = true;
  try {
    n = await revokeReadTokens(store, artifactName, new Set(), true);
    const { tokens, total } = await withRepo(store, artifactName, (r) => r.listTokens());
    off = total <= tokens.length && !tokens.some((t) => t.state === "active");
  } catch (e) {
    if (!isGone(e)) throw e;
  }
  if (off) sql.exec("UPDATE repo_old_copy SET links_off = 1 WHERE artifact_name = ?", artifactName);
  return n;
}
/** ... of every one: a transfer that was cut off right after its switch, or
 *  whose revoke failed, left them working */
const allOldLinksOff = (sql: any, store: RepoStorage) => Promise.allSettled(oldCopies(sql).map((o) => oldLinksOff(sql, store, o.artifact_name)));

/** Gone, or it was already */
async function deleteStorage(artifacts: RepoStorage, artifactName: string): Promise<void> {
  await artifacts.delete(artifactName).catch((e) => {
    if (!isGone(e)) throw e;
  });
}

/** Copies in the EU that are being made: noted before, gone at the switch or
 *  with the copy. One still here was cut off: a repo of that name deletes it
 *  first, so it never starts with what was left there. */
const STRAY_SQL = "CREATE TABLE IF NOT EXISTS repo_stray (artifact_name TEXT PRIMARY KEY)";
const strays = (sql: any): string[] =>
  [...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_stray'")].length ? [...sql.exec("SELECT artifact_name AS n FROM repo_stray")].map((r: any) => r.n) : [];
async function clearStray(ctx: RepoCtx, artifactName: string): Promise<void> {
  if (!strays(ctx.sql).includes(artifactName)) return;
  await deleteStorage(ctx.artifacts!, artifactName);
  ctx.sql.exec("DELETE FROM repo_stray WHERE artifact_name = ?", artifactName);
}

/** A repo that goes for good takes its other storage along, before its own:
 *  the old copy of a transferred one, or what a transfer that was cut off
 *  left in the EU. Throws: then the repo stays as it is, for another try, so
 *  no delete of a name is left waiting that a new repo could take. */
async function dropOtherCopy(ctx: RepoCtx, artifactName: string): Promise<void> {
  const eu = euNameFor(ctx.artifacts, artifactName);
  const old = oldNameFor(artifactName);
  if (eu && !storageUsed(ctx.sql, eu)) await deleteStorage(ctx.artifacts!, eu);
  if (old && oldCopies(ctx.sql).some((o) => o.artifact_name === old)) {
    await deleteStorage(ctx.artifacts!, old);
    ctx.sql.exec("DELETE FROM repo_old_copy WHERE artifact_name = ?", old);
  }
}

/** More than this in one repo doesn't go to the EU */
export const WHOLE_LIMITS = { packBytes: 200 * 1024 * 1024, objects: 1_000_000 };
/** What one call of a transfer reads and counts at most, in bytes. It runs
 *  in the company's object, where a call gets 30 s of CPU (we set no
 *  limits.cpu_ms, which would be for every call of the platform). Measured
 *  on Cloudflare with 175 MB of packed text: 20 to 31 s to count it all, 2 s
 *  to only read it. So a larger repo takes several calls: each notes how
 *  far it came (Progress) and the next goes on there. */
export const CALL_LIMITS = { bytes: 64 * 1024 * 1024 };
/** This call did its part; ask again and the next goes on */
class NotYet extends Error {
  constructor() {
    super("it isn't read to the end yet: ask again, it goes on where it stopped");
  }
}
/** Before each step what it takes, as bytes counted: only read is an eighth,
 *  read and sent a quarter. The first one always goes. Less than none: it took less. */
function callRoom(): (bytes: number) => void {
  let used = 0;
  return (bytes) => {
    if (bytes > 0 && used && used + bytes > CALL_LIMITS.bytes) throw new NotYet();
    used += bytes;
  };
}
/** What one push takes (the tests make it less) */
export const PUSH_LIMITS: { packBytes: number; objects: number; refs: number; refUpdateBytes: number } = { ...IMPORT_LIMITS };

type Read = { fetcher: typeof fetch; remote: string; secret: string };
function cloneSource(at: Read, opts: Partial<Parameters<typeof remoteSource>[1]> = {}): Promise<ImportSource> {
  const auth = "Basic " + btoa("x:" + at.secret.split("?expires=")[0]);
  return remoteSource(at.remote.replace(/\/+$/, ""), {
    fetch: (i, init) => at.fetcher(i, { ...init, headers: { ...((init?.headers as Record<string, string>) || {}), Authorization: auth } }),
    ofsDelta: true,
    every: true,
    ...opts
  });
}
const refsOf = (s: ImportSource): Record<string, string> => Object.fromEntries(s.refs.map((r) => [r.name, r.sha]));
const sameRefs = (a: Record<string, string>, b: Record<string, string>): boolean => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);
const refsHash = (refs: Record<string, string>): string => createHash("sha256").update(Object.keys(refs).sort().map((k) => `${refs[k]} ${k}\n`).join("")).digest("hex");

/** How far a repo is, by its artifact_name. Only true for the refs in `at`:
 *  with any other ref or default branch it starts again. */
interface Progress {
  at: string;
  /** The commits to send first, when it is more than one push takes, and whether that is all of them */
  parts: string[];
  whole: boolean;
  /** Bytes of each pack: one per part, then the rest */
  sizes: number[];
  /** What was tried for the next part and is too much */
  over: string[];
  /** Objects in each pack of it, read to the end */
  was: number[];
  /** Its copy in the EU, once everything was sent there; how many packs of it were the same */
  remote: string | null;
  same: number;
  /** Why it can't go, as it is now: not read again */
  cant?: string;
  /** A try failed: after the company's others, until it has moved */
  failed?: boolean;
}
const PROGRESS_SQL = "CREATE TABLE IF NOT EXISTS repo_transfer (artifact_name TEXT PRIMARY KEY, data TEXT NOT NULL)";
const NEW_PROGRESS: Progress = { at: "", parts: [], whole: false, sizes: [], over: [], was: [], remote: null, same: 0 };
const failedBefore = (sql: any): Set<string> => {
  sql.exec(PROGRESS_SQL);
  const rows = [...sql.exec("SELECT artifact_name, data FROM repo_transfer")] as { artifact_name: string; data: string }[];
  return new Set(rows.filter((r) => ((p: Progress) => p.failed || p.cant)(JSON.parse(r.data))).map((r) => r.artifact_name));
};
const progressSaved = (sql: any, artifactName: string, p: Progress) => void sql.exec("INSERT OR REPLACE INTO repo_transfer (artifact_name, data) VALUES (?, ?)", artifactName, JSON.stringify(p));
const progressGone = (sql: any, artifactName: string) => {
  sql.exec(PROGRESS_SQL);
  sql.exec("DELETE FROM repo_transfer WHERE artifact_name = ?", artifactName);
};
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);
const tipsOf = (refs: Record<string, string>) => [...new Set(Object.values(refs))];
/** Pack i of a repo: what that part brings, or after them the rest. All of
 *  them together are all its objects. */
const packAt = async (at: Read, refs: Record<string, string>, parts: string[], i: number, limits: typeof PUSH_LIMITS | typeof WHOLE_LIMITS = PUSH_LIMITS) =>
  (await cloneSource(at, { want: i < parts.length ? [parts[i]] : tipsOf(refs), have: parts.slice(0, i), limits })).pack;

/** How many objects the whole repo has by its server: asked without `have`,
 *  so it leaves nothing out as "you have that", and only the start of the
 *  pack is read. Not the packs' sum: two of them may bring the same object. */
async function wholeCount(at: Read): Promise<number> {
  const src = await cloneSource(at, { limits: WHOLE_LIMITS });
  const pack = src.pack.getReader();
  try {
    const head = new Uint8Array(12);
    for (let n = 0; n < 12; ) {
      const { value, done } = await pack.read();
      if (done) throw new ImportError("The pack was cut off.");
      head.set(value.subarray(0, 12 - n), n);
      n += value.byteLength;
    }
    return new DataView(head.buffer).getUint32(8);
  } finally {
    await pack.cancel().catch(() => {});
  }
}

/** A repo as it is: every ref, the default branch, in which packs it goes,
 *  and all objects in them, each pack read to its end (countPack). Reads
 *  only. NotYet: this call did its part. */
async function readOriginal(ctx: RepoCtx, artifactName: string, at: Read, room: (bytes: number) => void): Promise<{ refs: Record<string, string>; head: string | null; p: Progress }> {
  const src = await cloneSource(at, { refsOnly: true });
  const refs = refsOf(src);
  const stamp = [refsHash(refs), src.head, ...Object.values(WHOLE_LIMITS), PUSH_LIMITS.packBytes, PUSH_LIMITS.objects].join(" ");
  ctx.sql.exec(PROGRESS_SQL);
  const row = [...ctx.sql.exec("SELECT data FROM repo_transfer WHERE artifact_name = ?", artifactName)][0] as { data: string } | undefined;
  let p: Progress | null = row ? JSON.parse(row.data) : null;
  if (p?.at !== stamp) p = { ...structuredClone(NEW_PROGRESS), at: stamp, whole: !Object.keys(refs).length, failed: p?.failed };
  const now = p;
  if (now.cant) throw new TooLargeError(now.cant);
  const tooLarge = () => new TooLargeError(`It is over ${WHOLE_LIMITS.packBytes / 1048576} MB or ${WHOLE_LIMITS.objects} objects, more than a transfer to the EU takes. It stays where it is and works as before.`);
  try {
    if (!now.whole)
      await withRepo(ctx.artifacts!, artifactName, (repo) =>
        partsOf(
          Object.entries(refs).map(([name, sha]) => ({ name, sha })),
          async (want, have) => {
            const what = want.join(" ");
            if (now.over.includes(what)) return false;
            room(PUSH_LIMITS.packBytes / 8);
            const pack = (await cloneSource(at, { want, have, limits: PUSH_LIMITS })).pack.getReader();
            let bytes = 0;
            try {
              for (let r = await pack.read(); !r.done; r = await pack.read()) bytes += r.value.byteLength;
            } catch (e) {
              if (!(e instanceof TooLargeError)) throw e;
              now.over.push(what);
              progressSaved(ctx.sql, artifactName, now);
              return false;
            } finally {
              await pack.cancel().catch(() => {});
              // What it really was
              room((bytes - PUSH_LIMITS.packBytes) / 8);
            }
            now.over = [];
            now.sizes.push(bytes);
            if (sum(now.sizes) > WHOLE_LIMITS.packBytes) throw tooLarge();
            return true;
          },
          (ref, offset) => repo.log({ ref, offset, limit: 1000 }),
          now.parts
        )
      );
    now.whole = true;
    for (let i = now.was.length; i < now.sizes.length; i++) {
      room(now.sizes[i]);
      now.was.push((await countPack(await packAt(at, refs, now.parts, i))).objects);
      if (sum(now.was) > WHOLE_LIMITS.objects) throw tooLarge();
      progressSaved(ctx.sql, artifactName, now);
    }
    progressSaved(ctx.sql, artifactName, now);
    return { refs, head: src.head, p: now };
  } catch (e) {
    if (e instanceof TooLargeError) now.cant = e.message;
    if (e instanceof NotYet || now.cant) progressSaved(ctx.sql, artifactName, now);
    else progressSaved(ctx.sql, artifactName, { ...NEW_PROGRESS, failed: now.failed });
    throw e;
  }
}
/** How far, in words */
function howFar(sql: any, artifactName: string): string {
  const p = JSON.parse(([...sql.exec("SELECT data FROM repo_transfer WHERE artifact_name = ?", artifactName)][0] as any).data) as Progress;
  if (!p.whole) return `looking in how many pushes it goes: ${p.parts.length} so far`;
  return p.remote ? `copied; compared ${p.same} of ${p.was.length}` : p.was.length < p.sizes.length ? `read ${p.was.length} of ${p.sizes.length}` : "read";
}

/** The branch of a commit that is sent before the rest, until the refs are
 *  there: never one of the repo's own, nor in the way of one ("a" and "a/b") */
function partRefs(refs: Record<string, string>): (i: number) => string {
  let base = "refs/heads/eu-transfer-part";
  while (Object.keys(refs).some((r) => r.startsWith(base))) base += "x";
  return (i) => `${base}-${i}`;
}

/** Everything of a repo into an empty one, in pushes that fit */
async function sendAll(at: Read, refs: Record<string, string>, parts: string[], target: { remote: string; token: string }): Promise<void> {
  const { caps } = await advertisedRefs(target);
  const partRef = partRefs(refs);
  const push = (updates: RefUpdate[], pack: Blob | ReadableStream<Uint8Array>) => pushRefs(target, updates, pack, caps, IMPORT_LIMITS.timeoutMs);
  for (const [i, sha] of parts.entries()) await push([{ ref: partRef(i), oldSha: ZERO_SHA, newSha: sha }], await packAt(at, refs, parts, i));
  // The refs, at most so many per push; the objects of all of them with the first
  const groups: RefUpdate[][] = [];
  let bytes = Infinity;
  for (const [ref, newSha] of Object.entries(refs)) {
    bytes += 90 + ref.length;
    if (bytes > PUSH_LIMITS.refUpdateBytes || groups[groups.length - 1].length >= PUSH_LIMITS.refs) {
      groups.push([]);
      bytes = 90 + ref.length;
    }
    groups[groups.length - 1].push({ ref, oldSha: ZERO_SHA, newSha });
  }
  for (const [i, updates] of groups.entries()) await push(updates, i ? await buildPack([]) : await packAt(at, refs, parts, parts.length));
  if (parts.length) await push(parts.map((sha, i) => ({ ref: partRef(i), oldSha: sha, newSha: ZERO_SHA })), new Blob([]));
}

/** A company's repo outside the EU: in use, or in the trash (its entry) */
interface OutsideRepo {
  name: string;
  artifact_name: string;
  trashId: string | null;
}
const everyRepo = (sql: any): OutsideRepo[] =>
  [
    ...sql.exec(
      "SELECT name, artifact_name, NULL AS trashId FROM repo UNION ALL SELECT json_extract(data, '$.row.name'), json_extract(data, '$.row.artifact_name'), id FROM trash WHERE kind = 'repo' AND json_extract(data, '$.row.artifact_name') IS NOT NULL ORDER BY 2"
    )
  ] as OutsideRepo[];
const outsideRepos = (ctx: RepoCtx): OutsideRepo[] => everyRepo(ctx.sql).filter((r) => euNameFor(ctx.artifacts, r.artifact_name));
const outsideRow = (ctx: RepoCtx, r: OutsideRepo): RepoRow | undefined => {
  if (!r.trashId) return getRow(ctx.sql, r.name);
  const t = trashRow(ctx.sql, r.trashId);
  return t && (trashData(t).row as RepoRow | undefined);
};

/** Why nothing may be copied now: a push could still reach the old storage.
 *  Artifacts doesn't list all of its links? Then one we don't see may work:
 *  until links_until (no push link lasts longer than MAX_PUSH_LINK_HOURS, so
 *  that long after the first time this was asked, or a newer link's end). */
async function pushesMayRun(ctx: RepoCtx, r: OutsideRepo, row: RepoRow): Promise<string | null> {
  const store = ctx.artifacts!;
  if (Number(row.push_until) + PUSH_GRACE_MS > Date.now()) return "a push link works";
  const { tokens, total } = await withRepo(store, row.artifact_name, (x) => x.listTokens());
  if (tokens.some((t) => t.scope === "write" && t.state === "active")) return "a push link works";
  if (total <= tokens.length) return null;
  let until = Number(row.links_until);
  if (!until) {
    until = Date.now() + MAX_PUSH_LINK_HOURS * 3600_000;
    if (r.trashId) ctx.sql.exec("UPDATE trash SET data = json_set(data, '$.row.links_until', ?) WHERE id = ?", until, r.trashId);
    else ctx.sql.exec("UPDATE repo SET links_until = ? WHERE name = ? AND links_until IS NULL", until, r.name);
  }
  until += PUSH_GRACE_MS;
  return until > Date.now() ? `${total - tokens.length} of its ${total} links aren't in Artifacts' list, so one may still work until ${new Date(until).toISOString()}` : null;
}

/** fn with read tokens that end with it */
async function withReadTokens<T>(store: RepoStorage, fn: (read: (artifactName: string) => Promise<string>) => Promise<T>): Promise<T> {
  const made: [string, string][] = [];
  try {
    return await fn(async (artifactName) => {
      const t = await withRepo(store, artifactName, (x) => x.createToken("read", 3600));
      made.push([artifactName, t.id]);
      return t.plaintext;
    });
  } finally {
    for (const [at, id] of made) await withRepo(store, at, (x) => x.revokeToken(id)).catch(() => {});
  }
}

/** linksUntil: old private clone links may still read the old copy until then (OldCopy.links_until) */
export type ToEu = { moved: string; branches: number; tags: number; objects: number; pushes: number; linksUntil: string | null } | { waits: string; why: string } | { failed: string; why: string } | { goesOn: string; far: string };
/** checkToEu's answer: what a transfer would do with it now */
export type EuCheck = { repo: string; branches: number; tags: number; objects: number; bytes: number; pushes: number; waits: string | null } | { repo: string; cant: string } | { goesOn: string; far: string };
const counts = (refs: Record<string, string>, p: Progress) => {
  const n = (kind: string) => Object.keys(refs).filter((x) => x.startsWith(kind)).length;
  const objects = sum(p.was);
  return { branches: n("refs/heads/"), tags: n("refs/tags/"), objects, pushes: objects ? p.was.length : 0 };
};

/** A new repo under a name whose repo was just deleted: Artifacts still has
 *  the name for a moment (2 s, measured) */
async function createFreed(store: RepoStorage, name: string, opts: { setDefaultBranch: string }) {
  for (let tries = 1; ; tries++) {
    try {
      return await store.create(name, opts);
    } catch (e) {
      if (tries === 20 || !((e as any)?.code === "ALREADY_EXISTS" || /ALREADY_EXISTS/.test(errText(e)))) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** One repo of an EU company, in use or in the trash, into the EU
 *  namespace: a copy with its whole history, read back and compared, then
 *  the switch; the old storage is kept (repo_old_copy). Under the repo's
 *  lock, and not while a push link works: no push or commit can reach the
 *  old storage during or after it. Not counted against the company's daily
 *  limits. Until the switch nothing of the repo changes and it works as
 *  before; when anything differs or fails, it stays where it is and the
 *  copy goes. After it, what is left is to stop the old copy's links: cut
 *  off there, it has moved and the next transfer stops them. Can run again.
 *  A large one takes several calls (goesOn). Between them it works as
 *  before; a push or commit then, and it starts again. */
async function repoToEu(ctx: RepoCtx, r: OutsideRepo, fetcher: typeof fetch, room: ReturnType<typeof callRoom>): Promise<ToEu | null> {
  const store = ctx.artifacts!;
  const old = r.artifact_name;
  const eu = euNameFor(store, old)!;
  return serialized(old, async (): Promise<ToEu | null> => {
    const row = outsideRow(ctx, r);
    if (!row || row.artifact_name !== old) return null;
    let made = false;
    try {
      const why = await pushesMayRun(ctx, r, row);
      if (why) return { waits: r.name, why };
      if (storageUsed(ctx.sql, eu)) return { failed: r.name, why: "another repo has its name in the EU" };
      const info = await withRepo(store, old, (x) => x.info());
      return await withReadTokens(store, async (read) => {
        // The original, read to the end first: nothing is made for one that can't be copied
        const from: Read = { fetcher, remote: row.remote || info.remote, secret: await read(old) };
        const { refs, head, p } = await readOriginal(ctx, old, from, room);

        if (!p.remote || !strays(ctx.sql).includes(eu)) {
          room(sum(p.sizes) / 4);
          p.remote = null;
          p.same = 0;
          progressSaved(ctx.sql, old, p);
          // What an earlier one that was cut off left there: no repo's (storageUsed)
          await deleteStorage(store, eu);
          ctx.sql.exec(STRAY_SQL);
          ctx.sql.exec("INSERT OR IGNORE INTO repo_stray (artifact_name) VALUES (?)", eu);
          const target = await createFreed(store, eu, { setDefaultBranch: info.defaultBranch || branchOf(row) });
          made = true;
          try {
            if (p.was.length) await sendAll(from, refs, p.parts, target);
          } finally {
            await withRepo(store, eu, (x) => x.revokeToken(target.token));
          }
          p.remote = target.remote;
          progressSaved(ctx.sql, old, p);
        }
        made = true;
        const remote = p.remote;
        // The copy read back: its refs, the same packs of it, and the original's refs once more
        const copy: Read = { fetcher, remote, secret: await read(eu) };
        const differs = () => new ImportError("The copy doesn't match the original.");
        const is = await cloneSource(copy, { refsOnly: true });
        if (!sameRefs(refs, refsOf(is)) || head !== is.head) throw differs();
        while (p.same < p.was.length) {
          room(p.sizes[p.same]);
          if ((await countPack(await packAt(copy, refs, p.parts, p.same, WHOLE_LIMITS))).objects !== p.was[p.same]) throw differs();
          p.same++;
          progressSaved(ctx.sql, old, p);
        }
        // Both were asked for the same packs, so an object their server left out would be missing twice
        const [had, has] = p.was.length ? [await wholeCount(from), await wholeCount(copy)] : [0, 0];
        const last = await cloneSource(from, { refsOnly: true });
        if (!sameRefs(refs, refsOf(last)) || head !== last.head) throw new ImportError("It changed during the copy.");
        if (had !== has) throw new ImportError(`The copy doesn't match the original: ${has} objects in all, not ${had}.`);
        ctx.sql.exec(OLD_COPY_SQL);

        // The switch (no await between): into the trash or out of it meanwhile? Then not now
        if (outsideRow(ctx, r)?.artifact_name !== old) throw new ImportError("It was deleted or put back during the copy.");
        if (r.trashId) ctx.sql.exec("UPDATE trash SET data = json_set(data, '$.row.artifact_name', ?, '$.row.remote', ?) WHERE id = ?", eu, remote, r.trashId);
        else ctx.sql.exec("UPDATE repo SET artifact_name = ?, remote = ? WHERE name = ? AND artifact_name = ?", eu, remote, r.name, old);
        ctx.sql.exec("INSERT OR REPLACE INTO repo_old_copy (artifact_name, repo, moved_at, refs) VALUES (?, ?, ?, ?)", old, r.name, new Date().toISOString(), refsHash(refs));
        ctx.sql.exec("DELETE FROM repo_stray WHERE artifact_name = ?", eu);
        progressGone(ctx.sql, old);
        made = false;
        forgetRepoCaches(old);
        // Its clone links and the public address's tokens are of the old copy
        ctx.sql.exec("DELETE FROM repo_proxy_token WHERE artifact_name = ?", old);
        await oldLinksOff(ctx.sql, store, old).catch((e) => console.log("old copy's links not revoked", errText(e)));
        return { moved: r.name, ...counts(refs, p), linksUntil: oldCopies(ctx.sql).find((o) => o.artifact_name === old)?.links_until ?? null };
      });
    } catch (e) {
      if (e instanceof NotYet) {
        // (the copy stays for the next call)
        made = false;
        return { goesOn: r.name, far: howFar(ctx.sql, old) };
      }
      if (!(e instanceof TooLargeError)) progressSaved(ctx.sql, old, { ...NEW_PROGRESS, failed: true });
      // (also the copy an earlier call left)
      made = true;
      return { failed: r.name, why: e instanceof ImportError ? e.message : errText(e) };
    } finally {
      if (made) await clearStray(ctx, eu).catch((e) => console.log("copy to the EU not cleaned up", errText(e)));
    }
  });
}

/** An EU company's repos from before, the ones in the trash too, one after
 *  another until one has moved or goes on in the next call (a call stays
 *  short: ask again while one did); the ones that failed last. left: how
 *  many are still outside. First the links of the old copies there are
 *  (allOldLinksOff). */
export async function transferToEu(ctx: RepoCtx, fetcher: typeof fetch = (i, init) => fetch(i, init)): Promise<{ done: ToEu[]; left: number }> {
  const done: ToEu[] = [];
  await allOldLinksOff(ctx.sql, ctx.artifacts!);
  // One call's work, whatever the repos: one that fails doesn't use up what the others need
  const room = callRoom();
  const last = failedBefore(ctx.sql);
  const repos = outsideRepos(ctx);
  for (const r of [...repos.filter((x) => !last.has(x.artifact_name)), ...repos.filter((x) => last.has(x.artifact_name))]) {
    const out = await repoToEu(ctx, r, fetcher, room);
    if (out) done.push(out);
    if (out && ("moved" in out || "goesOn" in out)) break;
  }
  return { done, left: outsideRepos(ctx).length };
}

/** What a transfer would do with one repo, or why it can't: reads all of it
 *  (with a read token that ends with the call), changes nothing in it. A
 *  large one in several calls (goesOn), and the transfer goes on from there. */
export async function checkToEu(ctx: RepoCtx, artifactName: string, fetcher: typeof fetch = (i, init) => fetch(i, init)): Promise<EuCheck | null> {
  const store = ctx.artifacts!;
  const r = outsideRepos(ctx).find((x) => x.artifact_name === artifactName);
  const row = r && outsideRow(ctx, r);
  if (!row) return null;
  try {
    return await withReadTokens(store, async (read) => {
      const from: Read = { fetcher, remote: row.remote || (await withRepo(store, artifactName, (x) => x.info())).remote, secret: await read(artifactName) };
      const { refs, p } = await readOriginal(ctx, artifactName, from, callRoom());
      return { repo: row.name, ...counts(refs, p), bytes: sum(p.sizes), waits: await pushesMayRun(ctx, r, row) };
    });
  } catch (e) {
    if (e instanceof NotYet) return { goesOn: row.name, far: howFar(ctx.sql, artifactName) };
    return { repo: row.name, cant: e instanceof ImportError ? e.message : errText(e) };
  }
}

/** What this company still has outside the EU (repos, and transferred ones'
 *  old copies), and its storage in the EU */
export const outsideState = (ctx: RepoCtx): { repos: OutsideRepo[]; old: OldCopy[]; eu: string[] } => ({
  repos: outsideRepos(ctx),
  old: oldCopies(ctx.sql),
  eu: everyRepo(ctx.sql).map((r) => r.artifact_name).filter(storedInEu)
});

/** Why this old copy has to stay: compared once more, both read for real */
async function oldCopyNeeded(ctx: RepoCtx, o: OldCopy, eu: string, fetcher: typeof fetch): Promise<string | null> {
  const store = ctx.artifacts!;
  return withReadTokens(store, async (read) => {
    const at = async (artifactName: string): Promise<Read> => ({ fetcher, remote: (await withRepo(store, artifactName, (x) => x.info())).remote, secret: await read(artifactName) });
    const was = refsOf(await cloneSource(await at(o.artifact_name), { refsOnly: true }));
    if (refsHash(was) !== o.refs) return "it changed after the transfer";
    // (a large one in several calls: NotYet says so)
    const is = await readOriginal(ctx, eu, await at(eu), callRoom());
    // (its packs together have each object at least once)
    if (is.p.was.length && sum(is.p.was) < (await wholeCount(await at(eu)))) return "not all of the EU one could be read";
    progressGone(ctx.sql, eu);
    return withRepo(store, eu, async (repo) => {
      // Work went on in the EU: what each branch and tag was then is still there
      for (const [ref, sha] of Object.entries(was)) if (is.refs[ref] !== sha && !(await repo.readCommit(sha).catch(() => null))) return `what ${ref} was isn't in the EU any more`;
      return null;
    });
  });
}

/** Old copies by name, for good: only what a transfer left, after the
 *  trash's days, and only when the comparison holds once more. */
export async function deleteOldCopies(ctx: RepoCtx, names: string[], now = Date.now(), fetcher: typeof fetch = (i, init) => fetch(i, init)): Promise<{ deleted: string[]; kept: { name: string; why: string }[] }> {
  const deleted: string[] = [];
  const kept: { name: string; why: string }[] = [];
  const one = async (name: string): Promise<string | null> => {
    const o = oldCopies(ctx.sql).find((x) => x.artifact_name === name);
    const eu = o && euNameFor(ctx.artifacts, name);
    if (!o || !eu) return "not an old copy here";
    const until = Date.parse(o.moved_at) + TRASH_DAYS * 86400_000;
    if (until > now) return `kept until ${new Date(until).toISOString()}`;
    if (storageUsed(ctx.sql, name) || !storageUsed(ctx.sql, eu)) return "its repo isn't the one in the EU";
    const why = await oldCopyNeeded(ctx, o, eu, fetcher);
    if (why) return why;
    await deleteStorage(ctx.artifacts!, name);
    ctx.sql.exec("DELETE FROM repo_old_copy WHERE artifact_name = ?", name);
    return null;
  };
  for (const name of names) {
    // (under the lock of the repo in the EU)
    const why = await serialized(euNameFor(ctx.artifacts, name) ?? name, () => one(name)).catch((e) => (e instanceof ImportError ? e.message : errText(e)));
    if (why) kept.push({ name, why });
    else deleted.push(name);
  }
  return { deleted, kept };
}

// ---------- Push links ----------

export interface PushLink {
  repo: string;
  branch: string;
  pushUrl: string;
  expiresAt: string;
  commands: { pushAll: string; addRemote: string };
  note: string;
}

/** A write URL for `git push` (the token in it, Basic auth), valid
 *  `hours`. The pages and commitFolder follow what is pushed (syncHead). */
export async function pushLink(ctx: RepoCtx, input: { repo: string; hours?: number }): Promise<PushLink | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const found = getRow(ctx.sql, input.repo);
  if (!found) return fail(`No repo named "${input.repo}".`);
  if (found.source_app) return fail(sourceRepoRefusal(found));
  // After a running import or commit (its lock): the row is complete then
  const link = await onStorage(() => getRow(ctx.sql, found.name)?.artifact_name, () => mintPushLink(ctx, getRow(ctx.sql, found.name)!, input.hours));
  return link ?? fail(`No repo named "${input.repo}".`);
}

async function mintPushLink(ctx: RepoCtx, row: RepoRow, rawHours?: number): Promise<PushLink | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  // (one hour before its transfer to the EU, which waits for push links: transferToEu)
  const hours = euNameFor(ctx.artifacts, row.artifact_name) ? 1 : Math.min(Math.max(Math.round(rawHours || 1), 1), MAX_PUSH_LINK_HOURS);
  const capped = await reserveToday(ctx, "repo_link");
  if (capped) return capped;
  try {
    const token = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.createToken("write", hours * 3600));
    const url = new URL(row.remote || (await withRepo(ctx.artifacts, row.artifact_name, (r) => r.info())).remote);
    url.username = "x";
    url.password = token.plaintext.split("?expires=")[0];
    const pushUrl = url.toString();
    const until = Date.parse(token.expiresAt) || Date.now() + hours * 3600_000;
    // (links_until stays NULL while it is: one from before could end later)
    ctx.sql.exec("UPDATE repo SET push_until = MAX(COALESCE(push_until, 0), ?1), links_until = MAX(links_until, ?1) WHERE name = ?2", until, row.name);
    return {
      repo: row.name,
      branch: branchOf(row),
      pushUrl,
      expiresAt: token.expiresAt,
      commands: {
        pushAll: `git push '${pushUrl}' --all && git push '${pushUrl}' --tags`,
        addRemote: `git remote add firmkit '${pushUrl}'   # then: git push firmkit ${branchOf(row)}`
      },
      note:
        `Works for ${hours} hour${hours === 1 ? "" : "s"}, then get a new one (git remote set-url firmkit '<new url>'). It can push, force-push and delete branches: it is a password, so keep it out of files, commits and chats. ` +
        `The repo page shows what was pushed. The documents${row.folder ? ` in ${row.folder}` : ""} don't change until the next commitFolder: it writes the pushed changes into them first (one undo step), and refuses when a file changed both in git and in the documents.`
    };
  } catch (e) {
    releaseDailyCount(ctx.sql, "repo_link");
    return fail("Couldn't create a push link: " + errText(e));
  }
}

// ---------- Commit ----------

/** fromGit: what came in by git (a push) that commitFolder first wrote into
 *  the documents (mergePush) */
type FromGit = { fromGit?: MergeResult };
export type CommitResult =
  | ({ repo: string; commit: string; files: number; bytes: number; skipped?: string[] } & FromGit)
  | ({ repo: string; unchanged: true; commit: string | null; files: number } & FromGit)
  | (Err & FromGit);

/** Snapshot the repo's folder into a commit on its branch and push it.
 *  When the branch has commits the documents don't (a git push), their
 *  changes are written into the documents first (mergePush), unless a
 *  file changed on both sides. */
export async function commitFolder(ctx: RepoCtx, input: { repo: string; message: string }): Promise<CommitResult> {
  const row = getRow(ctx.sql, input.repo);
  const none = fail(`No repo named "${input.repo}". Use createRepo first.`);
  if (!row) return none;
  if (row.source_app) return fail(sourceRepoRefusal(row));
  const out = await onStorage<CommitResult>(() => getRow(ctx.sql, row.name)?.artifact_name, async () => {
    // The branch's head now (one read), not up to SYNC_EVERY_MS late: else a
    // push just made looks "unchanged" to documents that match the commit before it
    await syncRow(ctx, row.name).catch((e) => console.log("repo sync failed", errText(e)));
    const first = await commitRow(ctx, row.name, input.message);
    if (!(first as OutOfSyncErr).outOfSync) return first;
    const merged = await mergePush(ctx, row.name);
    if ("error" in merged) return merged;
    const out = await commitRow(ctx, row.name, input.message);
    if ("error" in out) {
      // The documents changed all the same: say so, with the undo
      return {
        error: `${out.error} The documents have the changes of ${merged.commit.slice(0, 7)} now (${merged.written} written, ${merged.removed} removed); commitFolder again commits them. ${merged.undo || ""}`.trim(),
        fromGit: merged
      };
    }
    return { ...out, fromGit: merged };
  });
  return out ?? none;
}

class OutOfSync extends Error {
  constructor(public head: string) {
    super("out of sync");
  }
}
type OutOfSyncErr = Err & { outOfSync?: true };

/** commitFolder's refusal when the branch has commits the documents don't.
 *  why: what keeps it from bringing them in (mergePush); restorable: a
 *  restore of that commit would work (not with binary files or symlinks). */
function outOfSyncError(row: RepoRow, head: string, why?: string, restorable = true): OutOfSyncErr {
  const docs = `the documents${row.folder ? ` in ${row.folder}` : ""}`;
  return {
    error:
      `The branch ${branchOf(row)} has commits that ${docs} don't have (${head.slice(0, 7)}, from an import or a git push)` +
      (why ? `, and commitFolder can't bring them into the documents: ${why}. ` : `, so commitFolder would undo them. `) +
      (restorable
        ? `Keep working with git (repoPushLink). Or, only if ${docs} have no changes since that push worth keeping, put that commit's files into them with manageRepo restoreFiles {repo: "${row.name}", commit: "${head}"} (what it replaces goes to the trash), then edit and commitFolder.`
        : "Keep working on this repo with git (repoPushLink)."),
    ...(why ? {} : { outOfSync: true as const })
  };
}

/** A document's fingerprint: id, length and two 32-bit FNV-1a hashes of its
 *  content (a change made meanwhile shows; the content isn't held twice) */
function docPrint(id: unknown, content: unknown): string {
  const c = String(content ?? "");
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < c.length; i++) {
    const x = c.charCodeAt(i);
    a = Math.imul(a ^ x, 0x01000193);
    b = Math.imul(b ^ x, 0x01000193) ^ (b >>> 15);
  }
  return `${id}:${c.length}:${(a >>> 0).toString(36)}${(b >>> 0).toString(36)};`;
}

/** Each path's documents (fingerprints), to see later whether they changed. */
function folderState(sql: any, folder: string): Map<string, string> {
  const f = inFolder(folder);
  const out = new Map<string, string>();
  for (const r of sql.exec(`SELECT id, title, content FROM document WHERE ${f.where} ORDER BY id`, ...f.args) as Iterable<any>) {
    const title = String(r.title);
    const path = folder ? title.slice(folder.length + 1) : title;
    out.set(path, (out.get(path) ?? "") + docPrint(r.id, r.content));
  }
  return out;
}

/** The paths (all of the folder's, or only `paths`) whose documents differ from `before`. */
function changedSince(sql: any, folder: string, before: Map<string, string>, paths?: Iterable<string>): string[] {
  if (!paths) {
    const now = folderState(sql, folder);
    return [...new Set([...before.keys(), ...now.keys()])].filter((p) => before.get(p) !== now.get(p));
  }
  const out: string[] = [];
  for (const p of paths) {
    let s = "";
    for (const r of sql.exec("SELECT id, content FROM document WHERE title = ? ORDER BY id", titleFor(folder, p)) as Iterable<any>) s += docPrint(r.id, r.content);
    if ((before.get(p) ?? "") !== s) out.push(p);
  }
  return out;
}

/** docs_commit of a repo made here (createRepo): the documents are based on
 *  no commit, so all of a first push is new to them (the empty tree) */
const EMPTY_BASE = "empty";
/** mergePush: a document no commit holds (never a blob sha) */
const SKIPPED_DOC = "skipped";
/** Commits mergePush reads to find the base in the head's history */
const ANCESTOR_READS = 200;

/** Is `base` in `head`'s history? The first-parent chain in one read, then
 *  the other parents (a merge) one commit at a time, at most ANCESTOR_READS. */
async function inHistory(repo: ArtifactsRepo, head: string, base: string): Promise<boolean> {
  const chain = await repo.log({ ref: head, limit: 1000 });
  if (chain.some((c) => c.hash === base)) return true;
  const seen = new Set(chain.map((c) => c.hash));
  const todo = chain.flatMap((c) => c.parents.slice(1));
  let reads = 0;
  while (todo.length && reads < ANCESTOR_READS) {
    const h = todo.shift()!;
    if (h === base) return true;
    if (seen.has(h)) continue;
    seen.add(h);
    reads++;
    const c = await repo.readCommit(h);
    if (c) todo.push(...c.parents);
  }
  return false;
}

type MergeResult = { commit: string; written: number; removed: number; ids: string[]; undo?: string };

/** The branch has commits the documents don't (a git push): a three-way
 *  merge of the commit the documents are based on (docs_commit; the empty
 *  tree for a repo made here: EMPTY_BASE), the documents and the branch's
 *  head. Files only the head changed are written into the documents
 *  (added, replaced, removed: one trash entry undoes it); files only the
 *  documents changed stay. It refuses, writing nothing, when a file
 *  changed on both sides, when git's changes can't be documents, when the
 *  base isn't known (an import, a move) or not in the head's history, or
 *  when a document it would replace changed meanwhile. What it replaces is
 *  as the base has it (in git), so it doesn't count as deleting documents.
 *  Afterwards the documents are based on the head (docs_commit), so a
 *  commit of them builds on it. Under the repo's lock. */
async function mergePush(ctx: RepoCtx, name: string): Promise<MergeResult | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  // Read the head now, not up to SYNC_EVERY_MS late
  const known = getRow(ctx.sql, name);
  if (!known) return fail("The repo no longer exists.");
  let row: RepoRow | undefined;
  try {
    row = await syncRow(ctx, name);
  } catch (e) {
    return outOfSyncError(known, known.last_commit || "", "reading the branch failed (" + errText(e) + ")");
  }
  if (!row) return fail("The repo no longer exists.");
  const head = row.last_commit || "";
  const base = docsCommitOf(row);
  if (!head || head === base) return fail("The branch moved during the commit. Try commitFolder again.");
  if (!base) return outOfSyncError(row, head, "it isn't known which of its commits the documents are based on (they came by an import or a move)");
  const loaded = await folderFilesAll(ctx, row.folder);
  if ("error" in loaded) return loaded;
  const binsBefore = await binariesState(ctx, row.folder);
  const titlesBefore = await folderTitlesAll(ctx, row.folder);
  // No documents at all, based on a commit: emptied since (deleted, moved
  // away), not a choice to delete every file from git
  if (!titlesBefore.size && base !== EMPTY_BASE) {
    return outOfSyncError(row, head, `${row.folder || "the company"} has no documents, so it isn't clear the documents should delete every file of ${base.slice(0, 7)}`);
  }
  // Same step as the read: what the documents were, to check before writing
  const before = folderState(ctx.sql, row.folder);
  const ours = new Map<string, string>();
  // Documents a commit leaves out (a title that is also a folder, or not a
  // Git path) are the founder's all the same: any change git makes there clashes
  for (const path of titlesBefore.keys()) ours.set(path, SKIPPED_DOC);
  for (const [path, f] of loaded.files) ours.set(path, await blobSha(f.bytes));

  const contents = new Map<string, Uint8Array>();
  const take = new Map<string, string>();
  const remove = new Set<string>();
  const both: string[] = [];
  const binary: string[] = [];
  const large: string[] = [];
  const invalid: string[] = [];
  let special: string[] = [];
  let baseProblem = "";
  try {
    await withRepo(ctx.artifacts, row.artifact_name, async (repo) => {
      let baseFiles = new Map<string, string>();
      if (base !== EMPTY_BASE) {
        const b = await repo.readCommit(base);
        if (!b) {
          baseProblem = `the commit the documents are based on (${base.slice(0, 7)}) is no longer in the repo (a force push?)`;
          return;
        }
        if (!(await inHistory(repo, head, base))) {
          baseProblem = `the commit the documents are based on (${base.slice(0, 7)}) isn't in the history of ${head.slice(0, 7)} (a force push?)`;
          return;
        }
        baseFiles = (await treeFiles(repo, row.artifact_name, b.treeHash, MAX_COMMIT_FILES, true)).files;
      }
      const h = await repo.readCommit(head);
      if (!h) throw new Error(`Commit ${head.slice(0, 7)} isn't in the repo.`);
      const t = await treeFiles(repo, row.artifact_name, h.treeHash, MAX_COMMIT_FILES, true);
      // A commit of the documents would drop them
      special = t.special;
      if (special.length) return;
      const theirs = t.files;
      for (const path of new Set([...baseFiles.keys(), ...ours.keys(), ...theirs.keys()])) {
        const b = baseFiles.get(path);
        const o = ours.get(path);
        const th = theirs.get(path);
        // Git didn't change it, or the documents have it as git has it
        if (th === b || o === th) continue;
        if (o !== b) both.push(path);
        else if (th === undefined) remove.add(path);
        else if (!isValidGitPath(path)) invalid.push(path);
        else take.set(path, th);
      }
      if (both.length || invalid.length) return;
      // A path can't be a file and a folder at once
      const after = new Set([...ours.keys()].filter((p) => !remove.has(p) && ours.get(p) !== SKIPPED_DOC));
      for (const p of take.keys()) after.add(p);
      const prefixes = folderPrefixes(after);
      for (const p of after) if (prefixes.has(p)) both.push(p);
      if (both.length || take.size + remove.size > MAX_TRASH_DOCUMENTS) return;
      let total = 0;
      for (const [path, sha] of take) {
        const blob = await repo.readBlob(sha);
        if (!blob) throw new Error(`File ${path} is missing in the repo.`);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        total += bytes.length;
        if (total > MAX_COMMIT_BYTES) throw new Error("The changes are too large to bring into the documents.");
        const why = gitDocProblem(titleFor(row.folder, path), bytes);
        if (why === "binary") binary.push(path);
        else if (why === "large") large.push(path);
        else if (why === "path") invalid.push(path);
        contents.set(path, bytes);
      }
    });
  } catch (e) {
    return outOfSyncError(row, head, "reading the repo failed (" + errText(e) + ")");
  }
  const list = (a: string[]) => `${a.slice(0, 5).join(", ")}${a.length > 5 ? `, … (${a.length})` : ""}`;
  if (baseProblem) return outOfSyncError(row, head, baseProblem);
  if (special.length) return outOfSyncError(row, head, `it has symlinks or submodules, which documents can't hold: ${list(special)}`, false);
  if (invalid.length) return outOfSyncError(row, head, `these paths from git can't be documents: ${list(invalid)}`, false);
  if (both.length) return outOfSyncError(row, head, `these files changed both in git and in the documents: ${list(both.sort())}`);
  if (take.size + remove.size > MAX_TRASH_DOCUMENTS) return outOfSyncError(row, head, `it changes ${take.size + remove.size} files, more than one undo step holds (${MAX_TRASH_DOCUMENTS})`, false);
  if (binary.length) return outOfSyncError(row, head, `these files from git can't be documents (binary): ${list(binary)}`, false);
  if (large.length) return outOfSyncError(row, head, `these files from git are too large to be documents (at most ${Math.round(MAX_BASE64_DOC_BYTES / 1024)} KB each): ${list(large)}`, false);

  // (the binary files: read again just before; then no await from the
  // documents' check to their last write: one edited while the repo was
  // read is never replaced)
  const titlesNow = await folderTitlesAll(ctx, row.folder);
  const binsMoved = binariesChanged(binsBefore, await binariesState(ctx, row.folder));
  const changed = [...new Set([...binsMoved, ...changedSince(ctx.sql, row.folder, before, [...take.keys(), ...remove])])];
  if (changed.length) return fail(`The documents changed while commitFolder read the repo (${list(changed)}). Nothing was written or committed: try commitFolder again.`);
  const short = head.slice(0, 7);
  const w = await writeFolder(ctx, row, contents, remove, `bringing ${short} of ${row.name} into the documents`, titlesNow);
  if ("error" in w) return outOfSyncError(row, head, w.error);
  ctx.sql.exec("UPDATE repo SET docs_commit = ? WHERE name = ? AND last_commit = ?", head, row.name, head);
  return {
    commit: head,
    written: w.written,
    removed: w.removed,
    ids: w.ids,
    ...(w.trashed
      ? {
          undo: `restoreFromTrash {id: "${w.trashed[0].id}"} puts the documents back as they were before (the founder has an Undo button); a commitFolder after that undoes ${short}'s changes in git too.`
        }
      : {})
  };
}

/** onHead: build on the branch's head even when the documents don't come
 *  from it (a restore: the founder chose those files). exec: the
 *  executable files (default: the last commit's). */
async function commitRow(ctx: RepoCtx, name: string, message: string, opts: { onHead?: boolean; exec?: Set<string> } = {}): Promise<CommitResult> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, name);
  if (!row) return fail(`No repo named "${name}".`);
  const loaded = await folderFilesAll(ctx, row.folder);
  if ("error" in loaded) return loaded;
  const { files, skipped } = loaded;
  if (!files.size) {
    // A new repo's empty folder after its first push (the row was just
    // synced): commitFolder brings the push in (mergePush). Not a folder
    // emptied since a commit: a merge would read that as deleting everything
    if (!opts.onHead && row.last_commit && docsCommitOf(row) === EMPTY_BASE) return outOfSyncError(row, row.last_commit);
    return fail(row.folder ? `The folder "${row.folder}" has no files to commit.` : "The company has no files to commit.");
  }
  let bytes = 0;
  for (const f of files.values()) bytes += f.bytes.length;

  // Objects: blobs and trees are content-addressed, so an unchanged folder
  // gives the same tree as the last commit, without asking the server
  const blobs: GitObject[] = [];
  const shaByPath = new Map<string, string>();
  for (const [path, f] of files) {
    const b = await gitObject("blob", f.bytes);
    blobs.push(b);
    shaByPath.set(path, b.sha);
  }
  // A document has no mode: files that were executable stay so
  if (unlisted(row) && !opts.exec) return fail("The repo's last commit couldn't be read right now. Please try again in a minute.");
  const exec = new Set([...(opts.exec || execOf(row))].filter((p) => shaByPath.has(p)));
  const { root, trees } = await buildTrees(shaByPath, exec);
  if (row.last_commit && row.tree_sha === root) {
    // The documents are that commit's files (again)
    if (docsCommitOf(row) !== row.last_commit) ctx.sql.exec("UPDATE repo SET docs_commit = ? WHERE name = ?", row.last_commit, row.name);
    return { repo: row.name, unchanged: true, commit: row.last_commit, files: files.size };
  }

  const capped = await reserveToday(ctx, "repo_commit");
  if (capped) return capped;
  const artifacts = ctx.artifacts;
  const ref = `refs/heads/${branchOf(row)}`;
  // The author: the company's address on its brand's mail domain
  const authorEmail = companyAddress(ctx.companySlug, await companyBrand(ctx.db, ctx.companyId));
  try {
    return await withRepo(artifacts, row.artifact_name, async (repo) => {
      const token = await repo.createToken("write", 600);
      try {
        const target = { remote: row.remote || (await repo.info()).remote, token: token.plaintext };
        const { refs, caps } = await advertisedRefs(target);
        const head = refs.get(ref) || ZERO_SHA;
        // The branch has commits the documents don't (an import, a git
        // push): a snapshot of the documents on top would undo them
        if (head !== ZERO_SHA && head !== docsCommitOf(row) && !opts.onHead) throw new OutOfSync(head);
        // Blobs the server has (ours from the last commit): left out of the pack
        let known = new Set<string>();
        if (head !== ZERO_SHA && head === row.last_commit) {
          try {
            known = new Set(Object.values(JSON.parse(row.files || "{}")) as string[]);
          } catch {}
        }
        const commit = await buildCommit({
          tree: root,
          parent: head,
          authorName: ctx.companyName || ctx.companySlug,
          authorEmail,
          message: message || "Update"
        });
        const pack = await buildPack([commit, ...trees, ...blobs.filter((b) => !known.has(b.sha))]);
        await pushPack(target, ref, head, commit.sha, pack, caps);
        ctx.sql.exec(
          "UPDATE repo SET last_commit = ?, docs_commit = ?, last_commit_at = ?, last_message = ?, tree_sha = ?, files = ?, exec = ?, remote = ? WHERE name = ?",
          commit.sha,
          commit.sha,
          new Date().toISOString(),
          String(message || "Update").split("\n")[0].slice(0, 200),
          root,
          JSON.stringify(Object.fromEntries(shaByPath)),
          JSON.stringify([...exec]),
          target.remote,
          row.name
        );
        return { repo: row.name, commit: commit.sha, files: files.size, bytes, ...(skipped.length ? { skipped } : {}) };
      } finally {
        // The write token was only for this push
        await repo.revokeToken(token.id).catch(() => {});
      }
    });
  } catch (e) {
    releaseDailyCount(ctx.sql, "repo_commit");
    if (e instanceof OutOfSync) return outOfSyncError(row, e.head);
    return fail("Commit failed: " + errText(e));
  }
}

// ---------- An app's live source (app-provenance.ts) ----------

/** Why commitFolder, restoreFiles and repoPushLink leave a live source repo
 *  alone: its history is the app's deploy history, one commit per live version */
function sourceRepoRefusal(row: RepoRow): string {
  return `${row.name} is the live source of the app ${row.source_app} ("source": "public"): the platform adds one commit per live version, so its history is what ran. Work in another repo (createRepo with the folder ${row.folder || "apps/" + row.source_app}); an older version comes back with promoteApp back: true.`;
}

/** The names an app's live source repo may get, in order */
export function sourceRepoNames(app: string): string[] {
  const base = normalizeRepoName(app);
  const short = base.slice(0, MAX_NAME - 9);
  return [...new Set([base, normalizeRepoName(`${base}-source`), normalizeRepoName(`${short}-source`), ...[2, 3, 4, 5].map((n) => normalizeRepoName(`${short}-source${n}`))])].filter(
    (n): n is string => !!n && n !== FILES_REPO
  );
}

/** The repo an app's live source has or would get now (deployApp's note) */
export function sourceRepoName(sql: any, app: string): string {
  const own = [...sql.exec("SELECT name FROM repo WHERE source_app = ? ORDER BY created_at LIMIT 1", app)][0] as { name: string } | undefined;
  return own?.name || sourceRepoNames(app).find((n) => !getRow(sql, n) && !inTrash(sql, "repo", n)) || `${app}-source`;
}

/** The repo of an app's live source: the one made for it before, else a new
 *  one named after the app (or <app>-source, ... when that name is taken,
 *  in the trash, or its storage exists: never one built on an old head),
 *  on the app's folder. Never the repo of all documents. */
export async function sourceRepo(ctx: RepoCtx, app: string, folder: string): Promise<{ name: string; created: boolean } | Err> {
  const own = [...ctx.sql.exec("SELECT name FROM repo WHERE source_app = ? ORDER BY created_at LIMIT 1", app)][0] as { name: string } | undefined;
  if (own) return { name: own.name, created: false };
  if (!normalizeFolder(folder)) return fail(`The app's folder "${folder}" can't be a repo's folder.`);
  const names = sourceRepoNames(app);
  for (const name of names) {
    if (getRow(ctx.sql, name) || inTrash(ctx.sql, "repo", name)) continue;
    const made = await createRepo(ctx, { name, folder }, app);
    if (!("error" in made)) return { name: made.repo.name, created: true };
    if (!made.taken) return made;
  }
  return fail(`No free repo name for ${app}'s live source (${names.join(", ")} are taken, in the trash or their storage exists).`);
}

/** One commit of exactly these files on the branch's head of an app's live
 *  source repo (not the documents: what the version runs), pushed. Each
 *  call is a commit, also when the files didn't change (a live version is
 *  one commit). */
export async function commitSourceFiles(
  ctx: RepoCtx,
  name: string,
  files: Map<string, Uint8Array>,
  message: string,
  stillWanted: () => boolean = () => true
): Promise<{ commit: string; files: number; bytes: number } | { superseded: true } | Err> {
  const found = getRow(ctx.sql, name);
  const none = fail(`No live source repo named "${name}".`);
  if (!found || !found.source_app) return none;
  if (!ctx.artifacts) return fail(NO_BINDING);
  const artifacts = ctx.artifacts;
  const done = await onStorage<{ commit: string; files: number; bytes: number } | { superseded: true } | Err>(() => getRow(ctx.sql, name)?.artifact_name, async () => {
    const row = getRow(ctx.sql, name)!;
    if (files.size > MAX_COMMIT_FILES) return fail(`Too many files for one commit (${files.size}, at most ${MAX_COMMIT_FILES}).`);
    const blobs: GitObject[] = [];
    const shaByPath = new Map<string, string>();
    let bytes = 0;
    for (const [path, b] of files) {
      if (!isValidGitPath(path)) return fail(`${path} can't be a path in git.`);
      const o = await gitObject("blob", b);
      blobs.push(o);
      shaByPath.set(path, o.sha);
      bytes += b.length;
    }
    if (bytes > MAX_COMMIT_BYTES) return fail(`The version is too large for one commit (${Math.ceil(bytes / 1048576)} MB, at most ${MAX_COMMIT_BYTES / 1048576} MB).`);
    const { root, trees } = await buildTrees(shaByPath, new Set());
    const capped = await reserveToday(ctx, "repo_commit");
    if (capped) return capped;
    const ref = `refs/heads/${branchOf(row)}`;
    const authorEmail = companyAddress(ctx.companySlug, await companyBrand(ctx.db, ctx.companyId));
    try {
      return await withRepo(artifacts, row.artifact_name, async (repo) => {
        const token = await repo.createToken("write", 600);
        try {
          const target = { remote: row.remote || (await repo.info()).remote, token: token.plaintext };
          const { refs, caps } = await advertisedRefs(target);
          const head = refs.get(ref) || ZERO_SHA;
          // Only on its own history: a new, empty repo, then the platform's commits
          if (head !== (row.last_commit || ZERO_SHA)) return fail(`The repo ${row.name} has commits the platform didn't make, so the live version isn't committed on top of them.`);
          let known = new Set<string>();
          if (head !== ZERO_SHA && head === row.last_commit) {
            try {
              known = new Set(Object.values(JSON.parse(row.files || "{}")) as string[]);
            } catch {}
          }
          const commit = await buildCommit({ tree: root, parent: head, authorName: ctx.companyName || ctx.companySlug, authorEmail, message });
          const pack = await buildPack([commit, ...trees, ...blobs.filter((b) => !known.has(b.sha))]);
          // Not live any more (promoted or rolled back meanwhile): nothing pushed
          if (!stillWanted()) return { superseded: true as const };
          await pushPack(target, ref, head, commit.sha, pack, caps);
          ctx.sql.exec(
            "UPDATE repo SET last_commit = ?, docs_commit = ?, last_commit_at = ?, last_message = ?, tree_sha = ?, files = ?, exec = '[]', remote = ? WHERE name = ?",
            commit.sha,
            commit.sha,
            new Date().toISOString(),
            message.split("\n")[0].slice(0, 200),
            root,
            JSON.stringify(Object.fromEntries(shaByPath)),
            target.remote,
            row.name
          );
          return { commit: commit.sha, files: files.size, bytes };
        } finally {
          await repo.revokeToken(token.id).catch(() => {});
        }
      }).then((out) => {
        if (!("commit" in out)) releaseDailyCount(ctx.sql, "repo_commit");
        return out;
      });
    } catch (e) {
      releaseDailyCount(ctx.sql, "repo_commit");
      return fail("Commit failed: " + errText(e));
    }
  });
  return done ?? none;
}

/** An app's live source repo public or private: only a repo the platform
 *  made for that app's source, never one of all documents or the files
 *  repo (whatever a row says). Going private drops the clone proxy's tokens. */
export async function setSourcePublic(ctx: RepoCtx, app: string, isPublic: boolean): Promise<{ repo: string; public: boolean } | null | Err> {
  const row = [...ctx.sql.exec("SELECT * FROM repo WHERE source_app = ? ORDER BY created_at LIMIT 1", app)][0] as RepoRow | undefined;
  if (!row) return null;
  if (isPublic && (!row.folder || row.name === FILES_REPO)) return fail(`${row.name} holds all of the company's documents: it is never made public for an app's source.`);
  if ((Number(row.public) === 1) === isPublic) return { repo: row.name, public: isPublic };
  const out = await setRepoPublic(ctx, row.name, isPublic);
  return "error" in out ? out : { repo: row.name, public: isPublic };
}

// ---------- Git pushes and imports: the row follows the branch ----------

/** Folders read at once from Artifacts: one after the other, a repo of 1,000
 *  folders took half a minute */
const TREE_READS = 16;
/** Entries walked at most for each file a list may hold (folders, links, submodules) */
const TREE_STEPS_PER_FILE = 20;
type TreeEntries = Awaited<ReturnType<ArtifactsRepo["readTree"]>>;
/** Folders by repo and hash (content-addressed, so never stale), recently
 *  used last: after a push only the folders it changed are read. In memory. */
const TREE_CACHE = new Map<string, NonNullable<TreeEntries>>();
const TREE_CACHE_MAX = 30_000;
let treeCacheEntries = 0;

function dropTree(key: string) {
  treeCacheEntries -= TREE_CACHE.get(key)?.length ?? 0;
  TREE_CACHE.delete(key);
}

function cachedTree(artifactName: string, hash: string): TreeEntries {
  const key = artifactName + ":" + hash;
  const hit = TREE_CACHE.get(key);
  if (!hit) return null;
  TREE_CACHE.delete(key);
  TREE_CACHE.set(key, hit);
  return hit;
}

/** A folder of the repo; null when Artifacts doesn't have it. */
async function readTreeCached(repo: ArtifactsRepo, artifactName: string, hash: string): Promise<TreeEntries> {
  const hit = cachedTree(artifactName, hash);
  if (hit) return hit;
  const key = artifactName + ":" + hash;
  const read = await repo.readTree(hash);
  if (!read) return null;
  // Only what is used, not the answer's own objects
  const entries = read.map((e) => ({ name: e.name, mode: e.mode, hash: e.hash, type: e.type })) as NonNullable<TreeEntries>;
  // Two reads of one folder at once: the second one doesn't count it again
  if (!TREE_CACHE.has(key) && entries.length <= TREE_CACHE_MAX) {
    TREE_CACHE.set(key, entries);
    treeCacheEntries += entries.length;
    for (const k of TREE_CACHE.keys()) {
      if (treeCacheEntries <= TREE_CACHE_MAX) break;
      dropTree(k);
    }
  }
  return entries;
}

/** The files of a commit: path -> blob sha (regular and executable files),
 *  which of them are executable, and the entries a document can't be
 *  (symlinks, submodules). At most `cap` files: more throws with strict,
 *  else the rest is left out (truncated). */
async function treeFiles(
  repo: ArtifactsRepo,
  artifactName: string,
  treeHash: string,
  cap: number,
  strict = false
): Promise<{ files: Map<string, string>; exec: Set<string>; special: string[]; truncated: boolean }> {
  // 1. Read the folders, TREE_READS at a time, until there are more than cap files
  const trees = new Map<string, NonNullable<TreeEntries>>();
  const queue = [treeHash];
  const asked = new Set(queue);
  let found = 0;
  await new Promise<void>((resolve, reject) => {
    let running = 0;
    let ended = false;
    const next = () => {
      if (ended) return;
      while (running < TREE_READS && queue.length && found <= cap) {
        const hash = queue.shift()!;
        running++;
        readTreeCached(repo, artifactName, hash).then(
          (read) => {
            running--;
            const entries = read || [];
            trees.set(hash, entries);
            for (const e of entries) {
              if (e.type === "blob" || e.type === "exec") found++;
              else if (e.type === "tree" && !asked.has(e.hash)) {
                asked.add(e.hash);
                queue.push(e.hash);
              }
            }
            next();
          },
          (e) => {
            ended = true;
            reject(e);
          }
        );
      }
      if (!running) {
        ended = true;
        resolve();
      }
    };
    next();
  });
  // 2. List them in Git's order
  const files = new Map<string, string>();
  const exec = new Set<string>();
  const special: string[] = [];
  let truncated = false;
  // A folder is walked once per place it is at: a made-up tree can hold few
  // files and still have millions of places, so the steps have an end too
  let steps = cap * TREE_STEPS_PER_FILE;
  const cut = () => {
    if (strict) throw new Error(`More than ${cap} files in that commit.`);
    truncated = true;
  };
  const walk = (hash: string, prefix: string) => {
    const entries = trees.get(hash);
    // Not read: there were enough files before it
    if (!entries) return cut();
    for (const e of entries) {
      if (files.size >= cap || --steps < 0) return cut();
      const path = prefix + e.name;
      if (e.type === "tree") walk(e.hash, path + "/");
      else if (e.type === "blob" || e.type === "exec") {
        files.set(path, e.hash);
        if (e.type === "exec") exec.add(path);
      } else special.push(path);
    }
  };
  walk(treeHash, "");
  return { files, exec, special, truncated };
}

/** The executable files of the last commit (exec column) */
function execOf(row: RepoRow): Set<string> {
  try {
    const a = JSON.parse(row.exec || "[]");
    return new Set(Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** Read the branch's head from Artifacts and, when it moved (a git push,
 *  an import), point the row at it: last commit and its tree. Its files
 *  are then NULL (not listed yet: listFiles). The documents don't change:
 *  docs_commit keeps the commit they match, so commitFolder won't build on
 *  what came by git. Run under the repo's lock (serialized). */
async function syncHead(ctx: RepoCtx, name: string): Promise<RepoRow | undefined> {
  const row = getRow(ctx.sql, name);
  if (!row || !ctx.artifacts) return row;
  const head = (await withRepo(ctx.artifacts, row.artifact_name, (r) => r.log({ ref: branchOf(row), limit: 1 })))[0] || null;
  if ((head?.hash ?? null) === (row.last_commit ?? null)) return row;
  ctx.sql.exec(
    "UPDATE repo SET docs_commit = COALESCE(docs_commit, last_commit, ''), last_commit = ?, last_commit_at = ?, last_message = ?, tree_sha = ?, files = NULL, exec = NULL WHERE name = ? AND artifact_name = ?",
    head?.hash ?? null,
    head ? new Date(head.committedAt * 1000).toISOString() : null,
    head ? head.message.split("\n")[0].slice(0, 200) : null,
    head?.treeHash ?? null,
    row.name,
    row.artifact_name
  );
  return getRow(ctx.sql, name);
}

/** syncHead, and the files of its commit */
async function syncRow(ctx: RepoCtx, name: string): Promise<RepoRow | undefined> {
  const row = await syncHead(ctx, name);
  if (!row || !unlisted(row) || !ctx.artifacts) return row;
  await listFiles(ctx, row);
  return getRow(ctx.sql, name);
}

/** A commit whose files aren't in the row yet (after syncHead) */
const unlisted = (r: RepoRow) => !!r.last_commit && !!r.tree_sha && r.files === null;

/** Lists this DO made itself (so a cut one says so), by repo and commit */
const recounted = new Set<string>();
/** The longest one list or head read may take: one that never answers
 *  (Artifacts, or an object reset in the middle) holds nothing up for longer */
export const READ_LIMIT = { listMs: 120_000, headMs: 10_000 };
/** The lists being made, by repo and commit, and until when they count */
const listing = new Map<string, { made: Promise<void>; until: number }>();
/** Put the files of the row's last commit in the row: one more than
 *  MAX_COMMIT_FILES means the list was cut off. Needs no lock: it
 *  writes only while that is still the last commit. */
function listFiles(ctx: RepoCtx, row: RepoRow): Promise<void> {
  const key = row.artifact_name + ":" + row.last_commit;
  const busy = listing.get(key);
  if (busy && busy.until > Date.now()) return busy.made;
  const read = withRepo(ctx.artifacts!, row.artifact_name, (r) => treeFiles(r, row.artifact_name, row.tree_sha!, MAX_COMMIT_FILES + 1));
  const made: Promise<void> = within(read, READ_LIMIT.listMs)
    .then((t) => {
      recounted.add(key);
      ctx.sql.exec(
        "UPDATE repo SET files = ?, exec = ? WHERE name = ? AND artifact_name = ? AND last_commit = ? AND files IS NULL",
        JSON.stringify(Object.fromEntries(t.files)),
        JSON.stringify([...t.exec]),
        row.name,
        row.artifact_name,
        row.last_commit
      );
    })
    .finally(() => {
      if (listing.get(key)?.made === made) listing.delete(key);
    });
  listing.set(key, { made, until: Date.now() + READ_LIMIT.listMs });
  return made;
}

/** When a list failed, by repo: the pages try again after a minute */
const listFailed = new Map<string, number>();
/** The lists the pages asked for, per company made one after the other:
 *  many repos pushed at once don't read all their folders at the same
 *  time. Per company, as objects of several can share this memory; and only
 *  until a time, as a queue whose object was reset never goes on. */
const listQueues = new Map<string, { last: Promise<void>; until: number }>();
/** The repos in those queues, and until when they count */
const listQueued = new Map<string, number>();
/** For the pages: listFiles without waiting for it (they read the folder
 *  they show: filesAt) */
function listLater(ctx: RepoCtx, row: RepoRow | undefined) {
  if (!row || !unlisted(row) || !ctx.artifacts) return;
  const { name, artifact_name: key } = row;
  const at = Date.now();
  if ((listQueued.get(key) || 0) > at || at - (listFailed.get(key) || 0) < 60_000) return;
  const q = listQueues.get(ctx.companyId);
  const running = q && q.until > at ? q : null;
  const until = (running ? running.until : at) + READ_LIMIT.listMs;
  listQueued.set(key, until);
  // .catch: the queue of an object that was reset fails
  const last = (running ? running.last.catch(() => {}) : Promise.resolve()).then(async () => {
    try {
      // Its commit now; deleted or listed meanwhile: nothing to do
      const now = getRow(ctx.sql, name);
      if (now?.artifact_name === key && unlisted(now)) await listFiles(ctx, now);
      listFailed.delete(key);
    } catch (e) {
      listFailed.set(key, Date.now());
      console.log("repo files not listed", errText(e));
    } finally {
      if (listQueued.get(key) === until) listQueued.delete(key);
      if (listQueues.get(ctx.companyId)?.last === last) listQueues.delete(ctx.companyId);
    }
  });
  listQueues.set(ctx.companyId, { last, until });
}

/** The pages' head reads that run now, by repo: a page joins one instead of
 *  showing the row from before it */
const syncing = new Map<string, Promise<RepoRow | undefined>>();
function readHead(key: string, read: () => Promise<RepoRow | undefined>): Promise<RepoRow | undefined> {
  const made = serialized(key, read).finally(() => syncing.delete(key));
  syncing.set(key, made);
  return made;
}

/** How often the pages read a pushed-to repo's head (per DO, in memory) */
const SYNC_EVERY_MS = 10_000;
/** A push started before its link expired may still be running */
const PUSH_GRACE_MS = 15 * 60_000;
const lastSync = new Map<string, number>();

/** syncHead while a push link may be in use (push_until, and one sync after
 *  it ended), at most every SYNC_EVERY_MS. Under the repo's lock. */
async function syncIfPushed(ctx: RepoCtx, name: string): Promise<RepoRow | undefined> {
  const row = getRow(ctx.sql, name);
  if (!row?.push_until || !ctx.artifacts) return row;
  const now = Date.now();
  if (now - (lastSync.get(row.artifact_name) || 0) < SYNC_EVERY_MS) return row;
  lastSync.set(row.artifact_name, now);
  try {
    const fresh = await syncHead(ctx, name);
    // The links have expired and this read came after: done until the next link
    if (now > Number(row.push_until) + PUSH_GRACE_MS) ctx.sql.exec("UPDATE repo SET push_until = NULL WHERE name = ? AND push_until = ?", name, row.push_until);
    return fresh;
  } catch (e) {
    console.log("repo sync failed", errText(e));
    return row;
  }
}

/** Repos refreshRepos reads at most per call (each is one log read) */
const REFRESH_MAX = 20;
/** Repos with no last commit whose branch was read once by this DO */
const checkedEmpty = new Set<string>();

/** Before listing repos (listRepos, the repos page): the branch head of
 *  every repo git may have moved without a commitFolder: a push link in
 *  use (syncIfPushed), or no last commit yet, read once per DO start (a
 *  push or an import whose read-back failed, from before push links kept
 *  push_until). commitFolder and syncHead are what set last_commit; this
 *  is the lazy fill for what came in by git. */
export async function refreshRepos(ctx: RepoCtx): Promise<void> {
  if (!ctx.artifacts) return;
  const rows = [...ctx.sql.exec("SELECT name, artifact_name, last_commit, push_until FROM repo WHERE push_until IS NOT NULL OR last_commit IS NULL ORDER BY created_at ASC")] as RepoRow[];
  // A repo under its lock (an import, a commit) is skipped: that reads it back itself
  const due = rows.filter((r) => !locks.has(r.artifact_name) && (r.push_until || !checkedEmpty.has(r.artifact_name))).slice(0, REFRESH_MAX);
  await Promise.all(
    due.map((r) =>
      readHead(r.artifact_name, async () => {
        const row = r.push_until ? await syncIfPushed(ctx, r.name) : await syncHead(ctx, r.name);
        if (!r.push_until) checkedEmpty.add(r.artifact_name);
        listLater(ctx, row);
        return row;
      }).catch((e) => console.log("repo sync failed", errText(e)))
    )
  );
}

/** A list of exactly MAX_COMMIT_FILES may be one that was cut off there
 *  (until 19 December 2026 the cut left no mark): emptied unless
 *  this DO made it, so it's made again and then says whether there is more. */
function recount(ctx: RepoCtx, row: RepoRow): RepoRow {
  const key = row.artifact_name + ":" + row.last_commit;
  if (!row.files || !row.tree_sha || !ctx.artifacts || recounted.has(key) || locks.has(row.artifact_name)) return row;
  if (Object.keys(JSON.parse(row.files)).length !== MAX_COMMIT_FILES) return row;
  ctx.sql.exec("UPDATE repo SET files = NULL, exec = NULL WHERE name = ? AND artifact_name = ? AND last_commit = ? AND files = ?", row.name, row.artifact_name, row.last_commit, row.files);
  return getRow(ctx.sql, row.name) || row;
}

/** For the pages and repoHistory: the row, after syncIfPushed. While a
 *  commit or restore holds the repo's lock, the row as it is: a page
 *  doesn't wait for those. */
async function freshRow(ctx: RepoCtx, row: RepoRow): Promise<RepoRow> {
  const key = row.artifact_name;
  let fresh: RepoRow | undefined = row;
  let sync = syncing.get(key);
  if (!sync && row.push_until && !locks.has(key)) sync = readHead(key, () => syncIfPushed(ctx, row.name));
  // One that takes too long: the row as it is
  if (sync) fresh = (await within(sync, READ_LIMIT.headMs).catch(() => undefined)) || row;
  fresh = recount(ctx, fresh);
  listLater(ctx, fresh);
  return fresh;
}

// ---------- History ----------

export async function repoHistory(ctx: RepoCtx, input: { repo: string; limit?: number }) {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const found = getRow(ctx.sql, input.repo);
  if (!found) return fail(`No repo named "${input.repo}".`);
  const row = await freshRow(ctx, found);
  if (!row.last_commit) return { repo: row.name, folder: row.folder, commits: [] };
  // The AI asks for at most 100 (its tool's schema); the repo pages for 101
  const limit = Math.min(Math.max(Math.floor(input.limit || 20), 1), 101);
  try {
    const log = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.log({ ref: branchOf(row), limit }));
    return {
      repo: row.name,
      folder: row.folder,
      branch: branchOf(row),
      commits: log.map((c) => ({
        commit: c.hash,
        message: c.message.slice(0, 500),
        at: new Date(c.committedAt * 1000).toISOString(),
        author: c.author.name
      }))
    };
  } catch (e) {
    return fail("Couldn't read the history: " + errText(e));
  }
}

// ---------- Cards the founder approves: restore, clone link for a customer ----------

function insertCard(ctx: RepoCtx, kind: string, title: string, body: string, payload: Record<string, unknown>): Card {
  const id = crypto.randomUUID();
  ctx.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at, proposed_by) VALUES (?, ?, ?, ?, ?, 'pending', 'operator', ?, ?)",
    id,
    kind,
    title.slice(0, 120),
    body.slice(0, 2000),
    JSON.stringify(payload),
    new Date().toISOString(),
    cardProposer()
  );
  return formatCard([...ctx.sql.exec("SELECT * FROM card WHERE id = ?", id)][0]);
}

function cardRoom(sql: any): Err | null {
  return pendingCardCount(sql) >= MAX_PENDING_CARDS
    ? fail(`There are already ${MAX_PENDING_CARDS} cards waiting for the founder. Don't add more until they handle some.`)
    : null;
}

/** restoreFromRepo: put a repo's folder back to an earlier commit, now.
 *  The current version is committed first, so this can be undone the
 *  same way (restoring to that commit). */
export async function restoreFromRepo(ctx: RepoCtx, input: { repo: string; commit: string }): Promise<{ restored: string; undo?: string; trashed?: Trashed[] } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  if (row.source_app) return fail(sourceRepoRefusal(row));
  const hash = String(input.commit || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) return fail("commit must be a full 40-character commit hash from listRepos history.");
  const out = (await onStorage(() => getRow(ctx.sql, row.name)?.artifact_name, () => restoreRow(ctx, row.name, hash))) ?? fail(`No repo named "${input.repo}".`);
  if ("error" in out) return out;
  return {
    restored: out.summary,
    ...(out.trashed
      ? {
          trashed: out.trashed,
          undo: `The documents it replaced or removed are in the trash: restoreFromTrash {id: "${out.trashed[0].id}"} puts them back as they were (the founder has an Undo button).`
        }
      : {}),
    ...(out.before ? { beforeCommit: out.before } : {})
  };
}

/** Propose a read-only clone link for a customer, as a card: the token is
 *  only made when the founder approves, and only the founder sees the link. */
export function proposeCloneLink(ctx: RepoCtx, input: { repo: string; customer: string; expiresInDays?: number }): { card: Card; note: string } | Err {
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  if (!row.last_commit) return fail("This repo has no commits yet. Use commitFolder first.");
  const customer = String(input.customer || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
  if (!customer) return fail("customer is required: who the link is for (a name or email).");
  const days = Math.min(Math.max(Math.round(input.expiresInDays || 14), 1), MAX_LINK_DAYS);
  const room = cardRoom(ctx.sql);
  if (room) return room;
  const card = insertCard(
    ctx,
    CLONE_LINK_CARD_KIND,
    `Create a read-only clone link for ${customer} for repo ${row.name} (${days} days)`,
    `${customer} gets a link to download the code of ${row.name} (${row.folder || "all files"}). It only allows reading and works for ${days} day${days === 1 ? "" : "s"}. The link is shown to you when you approve; send it only to them.`,
    { repo: row.name, customer, days, _action: REPO_CLONE_LINK_ACTION }
  );
  return { card, note: "The founder creates the link from listApprovals and sends it to the customer themselves. You don't get the link." };
}

export interface CloneLink {
  repo: string;
  cloneUrl: string;
  command: string;
  readOnly: true;
  expiresAt: string;
}

/** What approving a clone-link card does (only the founder's dashboard
 *  passes these to decideCard). The link comes back in `reply` only: it is
 *  never stored and never reaches the AI. */
export function repoCardActions(ctx: RepoCtx): CardActions {
  const repoOf = (p: Record<string, unknown>) => getRow(ctx.sql, String(p.repo || ""));
  return {
    [REPO_CLONE_LINK_ACTION]: async (p) => {
      const repo = repoOf(p);
      if (!repo) return { error: "The repo no longer exists.", close: true };
      const link = await mintCloneLink(ctx, repo, Number(p.days) || 14);
      if ("error" in link) return { error: link.error };
      const customer = String(p.customer || "the customer");
      return {
        result: `Link created for ${customer}, works until ${link.expiresAt.slice(0, 10)}. It is only shown once; make a new one if it gets lost.`,
        status: "done",
        reply: { link: { ...link, customer } }
      };
    }
  };
}

async function restoreRow(ctx: RepoCtx, name: string, hash: string): Promise<{ summary: string; before?: string; trashed?: Trashed[] } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const sql = ctx.sql;
  // The branch's head now, as commitFolder reads it
  const row = await syncRow(ctx, name).catch((e) => (console.log("repo sync failed", errText(e)), getRow(ctx.sql, name)));
  if (!row) return fail("The repo no longer exists.");
  if (!/^[0-9a-f]{40}$/.test(hash)) return fail("That isn't a valid commit.");
  const short = hash.slice(0, 7);

  // 1. Save the current version, so the restore itself can be undone. Not
  // when the branch has commits the documents don't have (an import, a git
  // push): a commit of the documents would undo those; the documents this
  // restore replaces still go to the trash (step 3).
  const loaded = await folderFilesAll(ctx, row.folder);
  if ("error" in loaded) return fail(`Didn't restore: ${loaded.error}`);
  const current = loaded.files;
  // What the documents were (same step), to check before writing
  const state = folderState(sql, row.folder);
  const binsBefore = await binariesState(ctx, row.folder);
  let before: string | undefined;
  if (current.size && docsCommitOf(row) === (row.last_commit || "")) {
    const saved = await commitRow(ctx, row.name, `Before restoring to ${short}`);
    if ("error" in saved) return fail(`Didn't restore: saving the current version failed first (${saved.error}).`);
    before = saved.commit || undefined;
  }

  // 2. Read the commit's files; only blobs that differ from the documents
  let wanted = new Map<string, string>();
  let wantedExec = new Set<string>();
  let special: string[] = [];
  const contents = new Map<string, Uint8Array>();
  // Files a document can't hold as they are (binary, not an image): written
  // back as text they would break, and the restore's commit with them
  const binary: string[] = [];
  // Images, fonts, PDFs, audio too large for an app's folder
  const large: string[] = [];
  // ... or at a path a file can't have
  const badPath: string[] = [];
  try {
    await withRepo(ctx.artifacts, row.artifact_name, async (repo) => {
      const commit = await repo.readCommit(hash);
      if (!commit) throw new Error("That commit isn't in this repo.");
      const t = await treeFiles(repo, row.artifact_name, commit.treeHash, MAX_COMMIT_FILES, true);
      wanted = t.files;
      wantedExec = t.exec;
      special = t.special;
      if (special.length) return;
      const have = new Map<string, string>();
      for (const [path, f] of current) have.set(path, await blobSha(f.bytes));
      let total = 0;
      for (const [path, sha] of wanted) {
        if (!isValidGitPath(path) || have.get(path) === sha) continue;
        const blob = await repo.readBlob(sha);
        if (!blob) throw new Error(`File ${path} is missing in the repo.`);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        total += bytes.length;
        if (total > MAX_COMMIT_BYTES) throw new Error("That version is too large to restore.");
        const why = gitDocProblem(titleFor(row.folder, path), bytes);
        if (why === "binary") binary.push(path);
        else if (why === "large") large.push(path);
        else if (why === "path") badPath.push(path);
        contents.set(path, bytes);
      }
    });
  } catch (e) {
    return fail("Restore failed: " + errText(e));
  }
  if (badPath.length) {
    return fail(`Didn't restore: ${badPath.length} file${badPath.length === 1 ? "" : "s"} in that commit can't be a company file at that path (letters, digits, spaces and . _ - ( ) + , = @ ~ only): ${badPath.slice(0, 5).join(", ")}${badPath.length > 5 ? ", …" : ""}. Work on this repo with git instead (repoPushLink).`);
  }
  if (special.length) {
    return fail(
      `Didn't restore: that commit has symlinks or submodules, which documents can't hold: ${special.slice(0, 5).join(", ")}${special.length > 5 ? ", …" : ""}. Work on this repo with git instead (repoPushLink).`
    );
  }
  if (binary.length) {
    return fail(
      `Didn't restore: ${binary.length} file${binary.length === 1 ? "" : "s"} in that commit can't be documents (binary): ${binary.slice(0, 5).join(", ")}${binary.length > 5 ? ", …" : ""}. ` +
        "Work on this repo with git instead (repoPushLink)."
    );
  }
  if (large.length) {
    return fail(
      `Didn't restore: ${large.length} file${large.length === 1 ? "" : "s"} in that commit ${large.length === 1 ? "is" : "are"} too large to be documents (at most ${Math.round(MAX_BASE64_DOC_BYTES / 1024)} KB each): ${large.slice(0, 5).join(", ")}${large.length > 5 ? ", …" : ""}. ` +
        "Work on this repo with git instead (repoPushLink)."
    );
  }

  // 3. Write them back: changed and missing files, and remove files added
  // since (every document in the folder that the commit doesn't have). The
  // documents it replaces or removes go to the trash first, as one entry
  // whose restore undoes this (not every one of them is in the commit made
  // in step 1: a file Git can't hold, a change made meanwhile).
  // A document edited while the repo was read isn't in the commit of step 1
  const titlesNow = await folderTitlesAll(ctx, row.folder);
  const binsMoved = binariesChanged(binsBefore, await binariesState(ctx, row.folder));
  const moved = [...new Set([...binsMoved, ...changedSince(sql, row.folder, state)])];
  if (moved.length) return fail(`Didn't restore: the documents changed meanwhile (${moved.slice(0, 5).join(", ")}${moved.length > 5 ? ", …" : ""}). Try again.`);
  const remove = new Set([...titlesNow.keys()].filter((path) => !wanted.has(path)));
  const w = await writeFolder(ctx, row, contents, remove, `restoring ${row.name} to ${short}`, titlesNow);
  if ("error" in w) return fail(`Didn't restore: ${w.error}`);
  const { written, removed, trashed } = w;
  // Same step as the writes: the documents are the restore, on top of the
  // head step 4 builds on, also when that commit fails (else the next
  // commitFolder's merge would take git's version back)
  const headNow = getRow(sql, row.name)?.last_commit;
  if (headNow) sql.exec("UPDATE repo SET docs_commit = ? WHERE name = ?", headNow, row.name);

  // 4. Record the restore as a commit, so the repo matches the documents again
  const after = await commitRow(ctx, row.name, `Restore to ${short}`, { onHead: true, exec: wantedExec });
  const note = "error" in after ? ` (The repo wasn't updated: ${after.error})` : "";
  return {
    summary: `Restored ${row.folder || "all files"} to ${short}: ${written} file${written === 1 ? "" : "s"} written, ${removed} removed.${note}`,
    ...(before ? { before } : {}),
    ...(trashed ? { trashed } : {})
  };
}

/** Write files into the repo's folder (path -> bytes) and remove the
 *  documents at `remove` (paths). What it replaces or removes goes to the
 *  trash first, as one entry whose restore undoes this (also when it only
 *  adds: the entry then holds no documents, its restore removes the added
 *  ones). The documents in one atomic step, before any await; then the
 *  binary files (images, fonts, PDFs, audio: company files at their paths,
 *  doc-files.ts), what they replace or remove into the same entry.
 *  titlesNow: folderTitlesAll, read before the caller's check. */
async function writeFolder(
  ctx: RepoCtx,
  row: RepoRow,
  contents: Map<string, Uint8Array>,
  remove: Set<string>,
  why: string,
  titlesNow: Map<string, string>
): Promise<{ written: number; removed: number; ids: string[]; trashed?: Trashed[] } | Err> {
  const sql = ctx.sql;
  const dec = new TextDecoder();
  const now = new Date().toISOString();
  const env = binaryStore(ctx);
  const writes: { id: string; title: string; content: string }[] = [];
  const fileWrites: { title: string; bytes: Uint8Array }[] = [];
  const replaced = new Set<string>();
  for (const [path, bytes] of contents) {
    const title = titleFor(row.folder, path);
    if (env && isBase64Title(title)) fileWrites.push({ title, bytes });
    else writes.push({ id: crypto.randomUUID(), title, content: isBase64Title(title) ? bytesToBase64(bytes) : dec.decode(bytes) });
    if (titlesNow.has(path)) replaced.add(title);
  }
  let removed = 0;
  for (const path of remove) {
    const title = titlesNow.get(path);
    if (!title || contents.has(path)) continue;
    replaced.add(title);
    removed++;
  }
  const ids: string[] = [];
  for (const title of replaced) for (const d of [...sql.exec("SELECT id FROM document WHERE title = ?", title)] as any[]) ids.push(String(d.id));
  let trashed: Trashed[] | undefined;
  if (ids.length) {
    const t = trashDocuments(sql, { ids }, "ai", {
      name: `${ids.length} document${ids.length === 1 ? "" : "s"} replaced by ${why}`,
      replace: true,
      added: writes.map((w) => w.id)
    });
    if ("error" in t) return fail(t.error);
    trashed = t.trashed;
  } else if (writes.length) {
    const t = trashReplaced(sql, { moved: [], versions: [], added: writes.map((w) => w.id) }, "ai", why);
    if ("error" in t) return fail(t.error);
    trashed = t.trashed;
  } else if (fileWrites.length || replaced.size) {
    const e = addTrash(sql, { kind: "document", name: `files replaced by ${why}`, data: { count: 0, titles: [], replace: true, added: [] }, by: "ai" });
    trashed = [{ id: e.id, line: e.line }];
  }
  for (const w of writes) sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", w.id, w.title, w.content, now);
  if (env && trashed) {
    // The binary files it replaces or removes, then its own: whatever is
    // at a path it writes goes into the entry first, whatever its size (a
    // larger file is in no commit, so folderTitlesAll doesn't name it)
    const entryId = trashed[0].id;
    const aside = await trashDocFilesInto(env, ctx.companyId, entryId, [...new Set([...[...replaced].filter((t) => isBase64Title(t)), ...fileWrites.map((f) => f.title)])]);
    const files = docFiles(env, ctx.companyId, { tier: ctx.paidSubscriber ? "paid" : "free" });
    const put: string[] = [];
    for (const f of fileWrites) {
      try {
        await files.put(f.title, f.bytes, { contentType: base64TypeOf(f.title) });
        put.push(f.title);
      } catch (e) {
        noteEntryFiles(sql, entryId, { files: aside.length, addedFiles: put });
        return fail(`${f.title} couldn't be stored (${e instanceof FilesError ? e.message : errText(e)}); what was written before it stays, and restoreFromTrash {id: "${entryId}"} undoes it.`);
      }
    }
    noteEntryFiles(sql, entryId, { files: aside.length, addedFiles: put });
  }
  return { written: writes.length + fileWrites.length, removed, ids: writes.map((w) => w.id), ...(trashed ? { trashed } : {}) };
}

// ---------- Clone links ----------

/** A read-only, expiring clone URL. The token is in it, so it is a password:
 *  only for the founder's browser, never for the AI or storage. */
async function mintCloneLink(ctx: RepoCtx, row: RepoRow, days: number): Promise<CloneLink | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  if (!row.last_commit) return fail("This repo has no commits yet.");
  const capped = await reserveToday(ctx, "repo_link");
  if (capped) return capped;
  const d = Math.min(Math.max(Math.round(days || 7), 1), MAX_LINK_DAYS);
  try {
    const token = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.createToken("read", d * 86400));
    const url = new URL(row.remote || (await withRepo(ctx.artifacts, row.artifact_name, (r) => r.info())).remote);
    // Basic auth form: any username, the token secret (before ?expires=) as password
    url.username = "x";
    url.password = token.plaintext.split("?expires=")[0];
    const cloneUrl = url.toString();
    // Copied to the EU meanwhile (transferToEu): this one would be of the old copy
    if (getRow(ctx.sql, row.name)?.artifact_name !== row.artifact_name) {
      releaseDailyCount(ctx.sql, "repo_link");
      return fail("The repo's storage changed just now. Try again.");
    }
    return { repo: row.name, cloneUrl, command: `git clone ${cloneUrl} ${row.name}`, readOnly: true, expiresAt: token.expiresAt };
  } catch (e) {
    releaseDailyCount(ctx.sql, "repo_link");
    return fail("Couldn't create a clone link: " + errText(e));
  }
}

/** For the founder on the dashboard (the owner API). */
export async function cloneLink(ctx: RepoCtx, input: { repo: string; expiresInDays?: number }): Promise<CloneLink | Err> {
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  return mintCloneLink(ctx, row, input.expiresInDays || 7);
}

/** Revoke every clone link and push link of a repo. Not the clone proxy's
 *  tokens (a public repo's permanent address isn't a link; going private
 *  revokes those). Under the repo's lock, so no commit's own push token is
 *  in use. */
export async function revokeCloneLinks(ctx: RepoCtx, input: { repo: string }): Promise<{ repo: string; revoked: number } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const artifacts = ctx.artifacts;
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  const done = await onStorage<{ repo: string; revoked: number } | Err>(() => getRow(ctx.sql, row.name)?.artifact_name, async (artifactName) => {
    try {
      const proxy = new Set(([...ctx.sql.exec("SELECT id FROM repo_proxy_token WHERE artifact_name = ?", artifactName)] as { id: string }[]).map((t) => t.id));
      const old = oldCopies(ctx.sql).find((o) => o.artifact_name === oldNameFor(artifactName));
      return { repo: row.name, revoked: (await revokeReadTokens(artifacts, artifactName, proxy, true)) + (old ? await oldLinksOff(ctx.sql, artifacts, old.artifact_name) : 0) };
    } catch (e) {
      return fail("Couldn't revoke the links: " + errText(e));
    }
  });
  return done ?? fail(`No repo named "${input.repo}".`);
}

/** Revoke a repo's active read tokens (with writeToo, push links too)
 *  except `keep`, a page at a time. */
async function revokeReadTokens(artifacts: RepoStorage, artifactName: string, keep: Set<string>, writeToo = false): Promise<number> {
  return withRepo(artifacts, artifactName, async (r) => {
    let n = 0;
    for (let page = 0; page < 20; page++) {
      const active = (await r.listTokens()).tokens.filter((t) => (t.scope === "read" || writeToo) && t.state === "active" && !keep.has(t.id));
      if (!active.length) break;
      for (const t of active) if (await r.revokeToken(t.id)) n++;
    }
    return n;
  });
}

// ---------- The repo pages (https://<site>/repo/<slug>/<name>, see repos-host.ts) ----------

/** Where the repo pages are on a brand's site */
export const REPO_PATH = "/repo";

/** The page of a company's repos, or of one repo, on a brand's site
 *  (firmkit.ai; OpenPolsia's when not given). A public repo clones from it
 *  with ".git" added (repoCloneUrl). */
export function repoPageUrl(slug: string, repo?: string, site: string = DEFAULT_BRAND.siteDomain): string {
  return `https://${site}${REPO_PATH}/${slug}${repo ? "/" + repo : ""}`;
}

/** A company file's page (blob) or a folder's (tree) on the files repo
 *  (files-repo.ts), at its path in the company's tree (shell/tree.ts); ""
 *  is the top folder. Only the team sees it: anyone else gets the 404 with
 *  "Sign in", which comes back here only when the path has safeRepoPath's
 *  characters, so "'" is encoded too. */
export function filesPageUrl(slug: string, path: string, folder: boolean, site?: string): string {
  const p = path.replace(/^\/+|\/+$/g, "");
  const at = p.split("/").map((s) => encodeURIComponent(s).replace(/'/g, "%27")).join("/");
  return repoPageUrl(slug, FILES_REPO, site) + (p ? `/${folder ? "tree" : "blob"}/${at}` : "");
}

/** A public repo's permanent clone address. */
export const repoCloneUrl = (slug: string, repo: string, site?: string) => repoPageUrl(slug, repo, site) + ".git";

/** A repo by the name in a URL: exactly, else without a trailing ".git"
 *  (git clone .../booking.git). */
function findRepo(sql: any, name: string): RepoRow | undefined {
  const n = String(name || "");
  if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(n)) return undefined;
  return (
    ([...sql.exec("SELECT * FROM repo WHERE name = ?", n)][0] as RepoRow | undefined) ||
    (n.endsWith(".git") ? ([...sql.exec("SELECT * FROM repo WHERE name = ?", n.slice(0, -4))][0] as RepoRow | undefined) : undefined)
  );
}

/** Visible on the repo pages: every repo for the company's people (owner:
 *  the worker's x-repos-owner), public ones for anyone else (a private repo
 *  is "not found", as if it didn't exist). */
const visible = (r: RepoRow | undefined, owner: boolean): r is RepoRow => !!r && (owner || Number(r.public) === 1);

/** files: how many the last commit has (null: not counted yet);
 *  filesCut: the list stops there, the repo has more */
function hostRepoOf(r: RepoRow): HostRepo {
  const n = unlisted(r) ? null : repoFiles(r).size;
  return { ...viewOf(r), files: n, ...(n !== null && n > MAX_COMMIT_FILES ? { files: MAX_COMMIT_FILES, filesCut: true } : {}) };
}

export function hostRepoList(sql: any, owner: boolean): HostRepo[] {
  return ([...sql.exec("SELECT * FROM repo ORDER BY created_at ASC")] as RepoRow[]).filter((r) => visible(r, owner)).map(hostRepoOf);
}
/** virtual: the company's files (files-repo.ts), no Git behind it */
export type HostRepo = RepoView & { files: number | null; filesCut?: boolean; virtual?: boolean };
/** The name of that one, at /repo/<slug>/files: no real repo can take it (reserveRow) */
export const FILES_REPO = "files";

/** What the repo pages show and read. The files of the last commit are the
 *  repo row's `files` (path -> blob sha), so folder listings need no
 *  Artifacts call; not listed yet (just pushed) or too many for the row: the
 *  folder itself is read (filesAt). File contents are read from Artifacts by
 *  blob sha (readBlob) and kept in memory a while (content-addressed, so a
 *  cached blob never goes stale). */
export const MAX_TREE_ENTRIES = 1000;
/** Commits read for the pages (once per head commit) */
export const HISTORY_LIMIT = 100;
/** Text shown on a file page or as a README; larger files: "view raw" */
export const TEXT_VIEW_MAX = 512 * 1024;
/** The raw endpoint serves files up to this size (a document is at most 2 MB) */
export const RAW_MAX = 2 * 1024 * 1024;
const BLOB_CACHE_MAX = 8 * 1024 * 1024;

/** A Range header (one range of bytes: a-b, a- or -n) on a file of `size`
 *  bytes: the bytes it asks for (end included), "unsatisfiable" (416), or
 *  null for the whole file (none, several ranges, or not understood). */
export function byteRange(header: string | null | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(String(header || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const n = Number(m[2]);
    if (!n) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  if (m[2] && end < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

/** The DO's answer to the raw host: the file's size, the range it holds
 *  (x-raw-range), or 416 */
export function rawPart(body: Uint8Array | Blob, size: number, range: string | null, headers: Record<string, string>): Response {
  const r = byteRange(range, size);
  if (r === "unsatisfiable") return new Response(null, { status: 416, headers: { "x-raw-size": String(size) } });
  const part = !r ? body : body instanceof Blob ? body.slice(r.start, r.end + 1) : body.subarray(r.start, r.end + 1);
  return new Response(part as Uint8Array<ArrayBuffer> | Blob, { headers: { ...headers, "Content-Type": "application/octet-stream", "x-raw-size": String(size), ...(r ? { "x-raw-range": `${r.start}-${r.end}` } : {}) } });
}
const BLOB_CACHE_ENTRY_MAX = 1024 * 1024;

export interface HostCommit {
  commit: string;
  message: string;
  at: string;
  author: string;
}
export interface HostEntry {
  name: string;
  dir: boolean;
  /** The files repo: the real repo that mirrors this folder */
  repo?: string;
}
export interface HostReadme {
  path: string;
  /** Its blob (rendered READMEs are cached by it) */
  sha: string;
  size: number;
  /** null: see `problem` */
  text: string | null;
  problem?: "large" | "binary" | "unavailable";
}
/** A folder of a repo (the repo page is its top folder). */
export interface HostRepoPage {
  repo: HostRepo;
  /** "" for the top folder */
  path: string;
  /** Folders first, then files, by name */
  entries: HostEntry[];
  entryTotal: number;
  readme: HostReadme | null;
  /** Newest first; null when the history couldn't be read */
  commits: HostCommit[] | null;
  /** The history has more than `commits` */
  commitsMore: boolean;
  /** The files repo: the real repo that mirrors this folder */
  folderRepo?: string;
  /** The files repo: stored files too many to list (null: how many unknown) */
  filesMore?: number | null;
  /** The top folder, for the team: company files under the repo's folder
   *  that git doesn't hold (filesNotInRepo); more: at least that many */
  inFilesOnly?: { files: number; bytes: number; more?: true; unchecked?: number };
}
/** One file of a repo. */
export interface HostBlobPage {
  repo: HostRepo;
  path: string;
  sha: string;
  size: number;
  /** base64, when asked for and at most TEXT_VIEW_MAX; null otherwise */
  content: string | null;
  /** The file couldn't be read from Artifacts right now */
  unavailable?: boolean;
  /** The files repo: a stored file not shown here, only its download (raw) */
  download?: boolean;
}
export type HostRedirect = { redirect: "tree" | "blob"; repo: string };

/** The last commit's files: path -> blob sha. */
function repoFiles(row: RepoRow): Map<string, string> {
  try {
    const o = JSON.parse(row.files || "{}");
    return new Map(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return new Map();
  }
}

/** The files couldn't be read from Artifacts (503) */
export class RepoUnavailable extends Error {}

/** What a page at `path` needs of the last commit's files: the row's list,
 *  or, when that isn't there yet or was cut off, what the repo itself has
 *  at that path: the folder's files and folders, or the file. A folder in
 *  it is listed as "<folder>/.", which is no path a visitor can ask for
 *  (folderEntries leaves the "." out). */
async function filesAt(ctx: RepoCtx, row: RepoRow, path: string): Promise<Map<string, string>> {
  const list = repoFiles(row);
  if (!row.last_commit || !row.tree_sha || (!unlisted(row) && list.size <= MAX_COMMIT_FILES)) return list;
  if (list.has(path)) return list;
  const isFile = (e: { type: string }) => e.type === "blob" || e.type === "exec";
  /** null: a folder on the way couldn't be read by `read` */
  const look = async (read: (hash: string) => TreeEntries | Promise<TreeEntries>): Promise<Map<string, string> | null> => {
    const out = new Map<string, string>();
    let entries = await read(row.tree_sha!);
    const parts = path ? path.split("/") : [];
    for (const [i, part] of parts.entries()) {
      const e = entries?.find((x) => x.name === part);
      if (e && isFile(e) && i === parts.length - 1) return out.set(path, e.hash);
      if (entries && e?.type !== "tree") return out;
      entries = e ? await read(e.hash) : null;
    }
    if (!entries) return null;
    const prefix = path ? path + "/" : "";
    // The folder is there, also when nothing in it can be listed (only submodules or links)
    out.set(prefix + ".", "");
    for (const e of entries) {
      if (isFile(e)) out.set(prefix + e.name, e.hash);
      else if (e.type === "tree") out.set(prefix + e.name + "/.", e.hash);
    }
    return out;
  };
  try {
    const known = await look((hash) => cachedTree(row.artifact_name, hash));
    if (known) return known;
    if (!ctx.artifacts) throw new Error(NO_BINDING);
    const read = await withRepo(ctx.artifacts, row.artifact_name, (repo) => look((hash) => readTreeCached(repo, row.artifact_name, hash)));
    if (!read) throw new Error("a folder is missing in the repo");
    return read;
  } catch (e) {
    console.log("repo folder read failed", errText(e));
    throw new RepoUnavailable();
  }
}

/** "" (the top folder) or a valid Git path; null otherwise. Lookups are by
 *  exact path in the row's file list, so nothing outside it can be named. */
function pagePath(p: unknown): string | null {
  const s = String(p ?? "");
  return s === "" || isValidGitPath(s) ? s : null;
}

/** The folder's direct entries; null when `path` isn't a folder of the repo. */
export function folderEntries(files: Map<string, unknown>, path: string): HostEntry[] | null {
  const prefix = path ? path + "/" : "";
  const dirs = new Set<string>();
  const out: HostEntry[] = [];
  let found = !path;
  for (const p of files.keys()) {
    if (!p.startsWith(prefix)) continue;
    found = true;
    const rest = p.slice(prefix.length);
    if (rest === ".") continue;
    const i = rest.indexOf("/");
    if (i < 0) out.push({ name: rest, dir: false });
    else if (!dirs.has(rest.slice(0, i))) {
      dirs.add(rest.slice(0, i));
      out.push({ name: rest.slice(0, i), dir: true });
    }
  }
  if (!found) return null;
  const byName = (a: HostEntry, b: HostEntry) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.name < b.name ? -1 : 1);
  return [...out.filter((e) => e.dir).sort(byName), ...out.filter((e) => !e.dir).sort(byName)];
}

/** The README a folder shows: README.md (any case), then .markdown, README, README.txt. */
export function pickReadme(entries: HostEntry[]): string | null {
  const files = entries.filter((e) => !e.dir).map((e) => e.name);
  for (const want of ["readme.md", "readme.markdown", "readme", "readme.txt"]) {
    const hit = files.find((f) => f.toLowerCase() === want);
    if (hit) return hit;
  }
  return null;
}

/** File contents by repo and blob sha, recently used last (in memory). */
const BLOB_CACHE = new Map<string, Uint8Array>();
let blobCacheBytes = 0;

function cacheBlob(key: string, bytes: Uint8Array) {
  // Two misses for one blob at once: the second one doesn't count it again
  if (bytes.length > BLOB_CACHE_ENTRY_MAX || BLOB_CACHE.has(key)) return;
  BLOB_CACHE.set(key, bytes);
  blobCacheBytes += bytes.length;
  for (const [k, v] of BLOB_CACHE) {
    if (blobCacheBytes <= BLOB_CACHE_MAX) break;
    BLOB_CACHE.delete(k);
    blobCacheBytes -= v.length;
  }
}

/** A blob of the repo: its size, and its bytes when at most `max`. With
 *  `stream`, a blob too large for the cache comes back as the Blob itself
 *  (served as it is, not copied into a buffer). null when it can't be read
 *  (Artifacts down, or missing). */
async function readRepoBlob(
  ctx: RepoCtx,
  row: RepoRow,
  sha: string,
  max: number,
  stream = false
): Promise<{ size: number; bytes: Uint8Array | null; blob?: Blob } | null> {
  const key = row.artifact_name + ":" + sha;
  const hit = BLOB_CACHE.get(key);
  if (hit) {
    BLOB_CACHE.delete(key);
    BLOB_CACHE.set(key, hit);
    return { size: hit.length, bytes: hit.length <= max ? hit : null };
  }
  if (!ctx.artifacts) return null;
  try {
    return await withRepo(ctx.artifacts, row.artifact_name, async (r) => {
      const blob = await r.readBlob(sha);
      if (!blob) return null;
      if (blob.size > max) return { size: blob.size, bytes: null };
      if (stream && blob.size > BLOB_CACHE_ENTRY_MAX) return { size: blob.size, bytes: null, blob };
      const bytes = new Uint8Array(await blob.arrayBuffer());
      cacheBlob(key, bytes);
      return { size: bytes.length, bytes };
    });
  } catch (e) {
    console.log("repo blob read failed", errText(e));
    return null;
  }
}

/** The recent history of a repo, by Artifacts repo, for its head commit (in
 *  memory; one log() call per head and DO start; a failed read is retried
 *  after a minute). Every commit goes through commitRow, which moves last_commit. */
const HISTORY_CACHE = new Map<string, { head: string; commits: HostCommit[] | null; at: number }>();

async function hostHistory(ctx: RepoCtx, row: RepoRow): Promise<HostCommit[] | null> {
  if (!row.last_commit) return [];
  const key = row.artifact_name;
  const hit = HISTORY_CACHE.get(key);
  if (hit && hit.head === row.last_commit && (hit.commits || Date.now() - hit.at < 60_000)) return hit.commits;
  // One more than shown: "100+" only when there are more
  const h = await repoHistory(ctx, { repo: row.name, limit: HISTORY_LIMIT + 1 }).catch(() => null);
  const commits =
    h && "commits" in h ? h.commits.map((c) => ({ commit: c.commit, message: c.message.split("\n")[0].slice(0, 200), at: c.at, author: String(c.author || "").slice(0, 80) })) : null;
  HISTORY_CACHE.set(key, { head: row.last_commit, commits, at: Date.now() });
  return commits;
}

/** A folder page (the repo page is its top folder), a redirect when the
 *  path is a file, or null when it isn't there for this visitor. */
export async function hostRepoPage(ctx: RepoCtx, name: string, owner: boolean, path = ""): Promise<HostRepoPage | HostRedirect | null> {
  const found = findRepo(ctx.sql, name);
  if (!visible(found, owner)) return null;
  const row = await freshRow(ctx, found);
  const p = pagePath(path);
  if (p === null) return null;
  const files = await filesAt(ctx, row, p);
  if (p && files.has(p)) return { redirect: "blob", repo: row.name };
  const entries = folderEntries(files, p);
  if (!entries) return null;
  const readmeOf = async (): Promise<HostReadme | null> => {
    const readmeName = pickReadme(entries);
    if (!readmeName) return null;
    const rp = p ? `${p}/${readmeName}` : readmeName;
    const sha = files.get(rp)!;
    const b = await readRepoBlob(ctx, row, sha, TEXT_VIEW_MAX);
    const text = b?.bytes ? decodeText(b.bytes) : null;
    return { path: rp, sha, size: b?.size ?? 0, text, ...(text === null ? { problem: !b ? "unavailable" : !b.bytes ? "large" : "binary" } : {}) };
  };
  // Only for the team (the Files page is theirs alone), on the top folder
  const filesOnly = async () => (owner && !p ? await filesNotInRepo(ctx, row.folder) : null);
  const [readme, history, only] = await Promise.all([readmeOf(), pageHistory(ctx, row), filesOnly()]);
  return {
    repo: pageRepo(ctx, row),
    path: p,
    entries: entries.slice(0, MAX_TREE_ENTRIES),
    entryTotal: entries.length,
    readme,
    ...history,
    ...(only ? { inFilesOnly: { files: only.files, bytes: only.bytes, ...(only.more ? { more: true as const } : {}), ...(only.unchecked ? { unchecked: only.unchecked } : {}) } } : {})
  };
}

/** The repo as its page shows it: with the file count when that came in
 *  while the page was read (listLater) */
function pageRepo(ctx: RepoCtx, row: RepoRow): HostRepo {
  const now = unlisted(row) ? getRow(ctx.sql, row.name) : undefined;
  return hostRepoOf(now && now.artifact_name === row.artifact_name && now.last_commit === row.last_commit ? now : row);
}

/** The commits a page shows, and whether there are more. */
async function pageHistory(ctx: RepoCtx, row: RepoRow): Promise<{ commits: HostCommit[] | null; commitsMore: boolean }> {
  const all = await hostHistory(ctx, row);
  return { commits: all ? all.slice(0, HISTORY_LIMIT) : null, commitsMore: !!all && all.length > HISTORY_LIMIT };
}

/** A file page (content only when asked for and small enough), a redirect
 *  when the path is a folder, or null when it isn't there for this visitor. */
export async function hostBlobPage(ctx: RepoCtx, name: string, owner: boolean, path: string, withContent: boolean): Promise<HostBlobPage | HostRedirect | null> {
  const found = findRepo(ctx.sql, name);
  if (!visible(found, owner)) return null;
  const row = await freshRow(ctx, found);
  const p = pagePath(path);
  if (!p) return null;
  const files = await filesAt(ctx, row, p);
  const sha = files.get(p);
  if (!sha) return folderEntries(files, p) ? { redirect: "tree", repo: row.name } : null;
  const b = await readRepoBlob(ctx, row, sha, withContent ? TEXT_VIEW_MAX : 0);
  return { repo: pageRepo(ctx, row), path: p, sha, size: b?.size ?? 0, content: b?.bytes ? bytesToBase64(b.bytes) : null, ...(b ? {} : { unavailable: true }) };
}

/** A file for the raw endpoint: its bytes (small, cached) or the Blob
 *  itself (streamed), and whether it looks like text (from its first bytes). */
export async function hostRawFile(
  ctx: RepoCtx,
  name: string,
  owner: boolean,
  path: string
): Promise<{ repo: string; body: Uint8Array | Blob; text: boolean } | { tooLarge: true; size: number } | { unavailable: true } | null> {
  const found = findRepo(ctx.sql, name);
  if (!visible(found, owner)) return null;
  const row = await freshRow(ctx, found);
  const p = pagePath(path);
  const sha = p ? (await filesAt(ctx, row, p)).get(p) : undefined;
  if (!sha) return null;
  const b = await readRepoBlob(ctx, row, sha, RAW_MAX, true);
  if (!b) return { unavailable: true };
  if (b.bytes) return { repo: row.name, body: b.bytes, text: looksText(b.bytes.subarray(0, 8192)) };
  if (b.blob) {
    try {
      return { repo: row.name, body: b.blob, text: looksText(new Uint8Array(await b.blob.slice(0, 8192).arrayBuffer())) };
    } catch {
      return { unavailable: true };
    }
  }
  return { tooLarge: true, size: b.size };
}

/** The commits page. */
export async function hostCommits(ctx: RepoCtx, name: string, owner: boolean): Promise<{ repo: HostRepo; commits: HostCommit[] | null; commitsMore: boolean } | null> {
  const found = findRepo(ctx.sql, name);
  if (!visible(found, owner)) return null;
  const row = await freshRow(ctx, found);
  return { repo: pageRepo(ctx, row), ...(await pageHistory(ctx, row)) };
}

/** The Public switch on the repo page (an admin or the owner: the worker
 *  checks that) and the agent's setRepoPublic (an admin or the owner:
 *  tool-roles.ts TOOL_ROLES). Making the repo of all documents public needs
 *  its name typed (confirmName; the agent never sends it). Going private
 *  revokes every read token the proxy minted, so the permanent clone address stops working at once. */
export async function setRepoPublic(ctx: RepoCtx, name: string, isPublic: boolean, confirmName?: string): Promise<{ repo: HostRepo } | Err> {
  const row = findRepo(ctx.sql, name);
  if (!row) return fail("Repo not found.");
  if (isPublic && !row.folder && confirmName !== row.name) {
    return fail(`This repo holds all of the company's documents. Type its name (${row.name}) to make it public.`);
  }
  ctx.sql.exec("UPDATE repo SET public = ? WHERE name = ?", isPublic ? 1 : 0, row.name);
  if (!isPublic) await revokeProxyTokens(ctx, row.artifact_name);
  return { repo: hostRepoOf(getRow(ctx.sql, row.name)!) };
}

/** "Delete repository" on the repo page (an admin or the owner: the worker
 *  checks that; the AI deletes into the trash instead), with the repo's
 *  name typed. Deletes
 *  the Artifacts repo (its whole history and every token made for it, so
 *  clone links and the public address stop at once), then the row, the
 *  clone proxy's stored tokens, what is cached in memory and the cards that
 *  still wait for this repo. The documents stay. Waits for a commit or
 *  restore that is running. If Artifacts fails, nothing is removed. */
export async function deleteRepo(ctx: RepoCtx, name: string, confirmName?: string): Promise<{ deleted: string } | Err> {
  const row = findRepo(ctx.sql, name);
  if (!row || row.name !== name) return fail("Repo not found.");
  if (confirmName !== row.name) return fail(`Type the repo's name (${row.name}) to delete it.`);
  if (!ctx.artifacts) return fail(NO_BINDING);
  const artifacts = ctx.artifacts;
  const done = await onStorage<{ deleted: string } | Err>(() => getRow(ctx.sql, row.name)?.artifact_name, async (artifactName) => {
    try {
      await dropOtherCopy(ctx, artifactName);
      // (gone already: Artifacts deleted it, but its answer was lost)
      await deleteStorage(artifacts, artifactName);
    } catch (e) {
      console.log("repo delete failed", errText(e));
      return fail("The repository couldn't be deleted right now. Please try again in a minute.");
    }
    const sql = ctx.sql;
    sql.exec("DELETE FROM repo WHERE name = ?", row.name);
    sql.exec("DELETE FROM repo_proxy_token WHERE artifact_name = ?", artifactName);
    closeRepoCards(sql, row.name);
    forgetRepoCaches(artifactName);
    return { deleted: row.name };
  });
  return done ?? fail("Repo not found.");
}

/** Waiting clone-link cards of a deleted repo close. One being carried out
 *  ('sending') finishes on its own: a link made meanwhile dies with the
 *  repo's tokens, and one approved later answers "The repo no longer
 *  exists." */
function closeRepoCards(sql: any, name: string) {
  sql.exec(
    "UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE status = 'pending' AND kind = ? AND json_valid(payload) AND json_extract(payload, '$.repo') = ?",
    new Date().toISOString(),
    "The repo was deleted.",
    CLONE_LINK_CARD_KIND,
    name
  );
}

// ---------- The trash (trash.ts) ----------

/** deleteRepo (the AI): the repo goes to the trash. Its row goes (its page,
 *  commits and clone address stop), its links stop (clone links and the
 *  public address's tokens are revoked); the Artifacts repo and its whole
 *  history stay until the purge. The documents never change. */
export async function trashRepo(ctx: RepoCtx, input: { repo: string }, by = "ai"): Promise<Record<string, unknown> | Err> {
  const row = getRow(ctx.sql, input.repo);
  if (!row) {
    const t = inTrash(ctx.sql, "repo", normalizeRepoName(input.repo));
    return fail(t ? `${t.name} is already in the trash (id ${t.id}).` : `No repo named "${input.repo}".`);
  }
  const done = await onStorage<Record<string, unknown> | Err>(() => getRow(ctx.sql, row.name)?.artifact_name, async () => {
    const cur = getRow(ctx.sql, row.name)!;
    ctx.sql.exec("DELETE FROM repo WHERE name = ?", cur.name);
    closeRepoCards(ctx.sql, cur.name);
    forgetRepoCaches(cur.artifact_name);
    const item = addTrash(ctx.sql, { kind: "repo", name: cur.name, data: { row: cur }, by });
    // Its links stop (best effort: the row is already gone, so nothing
    // serves the repo any more)
    let linksLeft = false;
    try {
      await revokeProxyTokens(ctx, cur.artifact_name);
      // Push links too (no commit runs: this holds the repo's lock)
      if (ctx.artifacts) await revokeReadTokens(ctx.artifacts, cur.artifact_name, new Set(), true);
    } catch (e) {
      linksLeft = true;
      console.log("repo links not revoked", errText(e));
    }
    const trashed: Trashed[] = [{ id: item.id, line: item.line }];
    return {
      deleted: cur.name,
      trashId: item.id,
      trashed,
      restoreUntil: item.purgeAt,
      note:
        `In the trash until ${item.purgeAt.slice(0, 10)} with its whole history; restoreFromTrash {id: "${item.id}"} brings it back. Its page and clone links stopped${linksLeft ? " (some links may work a little longer)" : ""}. ` +
        "The documents it mirrored are unchanged (deleteFile deletes those)."
    };
  });
  return done ?? fail("The repo was deleted meanwhile.");
}

/** The trash's handler for repos: restore puts the row back (its history
 *  is still there); purge deletes the Artifacts repo, only this company's. */
export function repoTrashHandler(ctx: RepoCtx): TrashHandler {
  const rowOf = (data: Record<string, any>): RepoRow | null => {
    const r = data?.row as RepoRow | undefined;
    if (!r || typeof r.name !== "string" || normalizeRepoName(r.name) !== r.name) return null;
    // Only ever this company's repository
    return isStorageOf(String(r.artifact_name), ctx.companyId, r.name) ? r : null;
  };
  return {
    restore(t) {
      const r = rowOf(trashData(t));
      if (!r) return { error: "This trash entry isn't a repo of this company." };
      if (getRow(ctx.sql, r.name)) return { error: `A repo named "${r.name}" exists again; it can't be restored next to it.`, keep: true };
      // An app's live source comes back as one (the platform's alone),
      // private until its app's live version makes it public again
      // (sourceCheck); unless the app has another source repo by now: then
      // also private, for the founder to decide
      const sourceApp = typeof r.source_app === "string" && r.source_app ? r.source_app : null;
      const relink = sourceApp && ![...ctx.sql.exec("SELECT 1 FROM repo WHERE source_app = ? LIMIT 1", sourceApp)].length ? sourceApp : null;
      const count = ([...ctx.sql.exec("SELECT COUNT(*) AS n FROM repo")][0] as any).n as number;
      const limit = relink ? null : repoLimit(ctx.paidSubscriber);
      if (limit !== null && count >= limit) return { error: `Not restored: this company has ${count} of ${limit} repos. Delete one first.`, keep: true };
      ctx.sql.exec(
        "INSERT INTO repo (name, artifact_name, folder, remote, created_at, last_commit, last_commit_at, last_message, tree_sha, files, public, branch, docs_commit, push_until, exec, source_app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        r.name,
        r.artifact_name,
        r.folder || "",
        r.remote || "",
        r.created_at,
        r.last_commit ?? null,
        r.last_commit_at ?? null,
        r.last_message ?? null,
        r.tree_sha ?? null,
        r.files ?? null,
        Number(r.public) === 1 && !sourceApp ? 1 : 0,
        typeof r.branch === "string" && r.branch ? r.branch : BRANCH,
        r.docs_commit ?? null,
        // Pushed to before it went to the trash: the pages read its head once
        r.push_until ? Date.now() : null,
        typeof r.exec === "string" ? r.exec : null,
        relink
      );
      return {
        restored: `repo ${r.name}`,
        page: repoPageUrl(ctx.companySlug, r.name, ctx.site),
        note: "Its history is back. Clone links made before the delete stay revoked: make new ones if needed."
      };
    },
    async purge(t) {
      const at = () => {
        const r = rowOf(trashData(trashRow(ctx.sql, t.id) ?? t));
        // Not this company's, or a repo of that name uses it again: nothing to delete
        return r && getRow(ctx.sql, r.name)?.artifact_name !== r.artifact_name ? r.artifact_name : null;
      };
      if (!at()) return;
      if (!ctx.artifacts) throw new Error(NO_BINDING);
      const artifacts = ctx.artifacts;
      // (throws: its entry stays, and it is tried again)
      await onStorage(at, async (artifactName) => {
        await dropOtherCopy(ctx, artifactName);
        await deleteStorage(artifacts, artifactName);
        ctx.sql.exec("DELETE FROM repo_proxy_token WHERE artifact_name = ?", artifactName);
        forgetRepoCaches(artifactName);
      });
    }
  };
}

/** Drop a deleted repo's history, folders and file contents from memory. */
function forgetRepoCaches(artifactName: string) {
  HISTORY_CACHE.delete(artifactName);
  listFailed.delete(artifactName);
  for (const k of [...TREE_CACHE.keys()]) if (k.startsWith(artifactName + ":")) dropTree(k);
  for (const [k, v] of BLOB_CACHE) {
    if (!k.startsWith(artifactName + ":")) continue;
    BLOB_CACHE.delete(k);
    blobCacheBytes -= v.length;
  }
}

async function revokeProxyTokens(ctx: RepoCtx, artifactName: string) {
  const ids = ([...ctx.sql.exec("SELECT id FROM repo_proxy_token WHERE artifact_name = ?", artifactName)] as { id: string }[]).map((t) => t.id);
  ctx.sql.exec("DELETE FROM repo_proxy_token WHERE artifact_name = ?", artifactName);
  if (!ids.length || !ctx.artifacts) return;
  await withRepo(ctx.artifacts, artifactName, async (r) => {
    for (const id of ids) await r.revokeToken(id).catch((e) => console.log("proxy token revoke failed", errText(e)));
  }).catch((e) => console.log("proxy token revoke failed", errText(e)));
}

const PROXY_TOKEN_TTL_S = 6 * 3600;
const PROXY_TOKEN_MIN_LEFT_MS = 30 * 60 * 1000;

const tokEnc = new TextEncoder();
async function proxyTokenKey(secret: string) {
  const base = await crypto.subtle.importKey("raw", tokEnc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: tokEnc.encode("openpolsia-repo-proxy-token"), info: tokEnc.encode("read-token") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}
async function sealToken(secret: string, artifactName: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: tokEnc.encode(artifactName) }, await proxyTokenKey(secret), tokEnc.encode(token)));
  return "v1." + b64url(iv) + "." + b64url(ct);
}
async function openToken(secret: string, artifactName: string, sealed: string): Promise<string | null> {
  try {
    const [v, iv, ct] = sealed.split(".");
    if (v !== "v1") return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: tokEnc.encode(artifactName) }, await proxyTokenKey(secret), fromB64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/** Where the read-only clone proxy fetches a PUBLIC repo from, and with
 *  which read token; null for a private, missing or empty repo. Only the
 *  worker's proxy (repos-host.ts) asks, and it never passes the token on.
 *  A token is reused while it has more than 30 minutes left (stored
 *  encrypted, so restarts don't mint new ones); refresh: it was refused. */
export async function gitReadCredentials(ctx: RepoCtx, name: string, refresh = false): Promise<{ remote: string; token: string } | null> {
  const row = findRepo(ctx.sql, name);
  if (!row || Number(row.public) !== 1 || !row.last_commit || !ctx.artifacts) return null;
  const artifacts = ctx.artifacts;
  const sql = ctx.sql;
  try {
    const remote = row.remote || (await withRepo(artifacts, row.artifact_name, (r) => r.info())).remote;
    sql.exec("DELETE FROM repo_proxy_token WHERE exp < ?", Date.now());
    if (!refresh && ctx.authSecret) {
      const cur = [...sql.exec("SELECT id, token_enc FROM repo_proxy_token WHERE artifact_name = ? AND exp > ? ORDER BY exp DESC LIMIT 1", row.artifact_name, Date.now() + PROXY_TOKEN_MIN_LEFT_MS)][0] as
        | { id: string; token_enc: string }
        | undefined;
      const token = cur ? await openToken(ctx.authSecret, row.artifact_name, cur.token_enc) : null;
      if (token) return { remote, token };
    }
    const t = await withRepo(artifacts, row.artifact_name, (r) => r.createToken("read", PROXY_TOKEN_TTL_S));
    sql.exec(
      "INSERT OR REPLACE INTO repo_proxy_token (id, artifact_name, exp, token_enc) VALUES (?, ?, ?, ?)",
      t.id,
      row.artifact_name,
      Date.parse(t.expiresAt) || Date.now() + PROXY_TOKEN_TTL_S * 1000,
      // Without a secret only the id is kept (to revoke it and leave it out of the count)
      ctx.authSecret ? await sealToken(ctx.authSecret, row.artifact_name, t.plaintext) : ""
    );
    return { remote, token: t.plaintext };
  } catch (e) {
    console.log("proxy token failed", errText(e));
    return null;
  }
}

/** The company DO's /repos-host/* routes. Only the worker calls them;
 *  x-repos-owner ("may see private repos and do this action") is set by the
 *  worker alone, after it checked who asks (repos-host.ts). */
export async function handleRepoHostRoute(ctx: RepoCtx, request: Request, url: URL, onChange?: () => void): Promise<Response> {
  try {
    return await repoHostRoute(ctx, request, url, onChange);
  } catch (e) {
    if (e instanceof RepoUnavailable) return Response.json({ error: "Unavailable" }, { status: 503 });
    throw e;
  }
}

async function repoHostRoute(ctx: RepoCtx, request: Request, url: URL, onChange?: () => void): Promise<Response> {
  const sql = ctx.sql;
  const owner = request.headers.get("x-repos-owner") === "1";
  const route = url.pathname.slice("/repos-host/".length);
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
  const body = async () => (await request.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>;
  if (route === "list" && request.method === "GET") {
    await refreshRepos(ctx);
    return Response.json({ repos: hostRepoList(sql, owner) });
  }
  const q = (k: string) => url.searchParams.get(k) || "";
  // The company's files (files-repo.ts): only for the company's people
  if (owner && request.method === "GET" && q("name") === FILES_REPO && /^(repo|blob|raw|commits)$/.test(route)) return filesRepoRoute(ctx, route, q("path"), q("content") === "1", q("range") || null);
  if (route === "repo" && request.method === "GET") {
    const page = await hostRepoPage(ctx, q("name"), owner, q("path"));
    return page ? Response.json(page) : notFound();
  }
  if (route === "blob" && request.method === "GET") {
    const page = await hostBlobPage(ctx, q("name"), owner, q("path"), q("content") === "1");
    return page ? Response.json(page) : notFound();
  }
  if (route === "raw" && request.method === "GET") {
    const f = await hostRawFile(ctx, q("name"), owner, q("path"));
    if (!f) return notFound();
    if ("body" in f) return rawPart(f.body, f.body instanceof Blob ? f.body.size : f.body.byteLength, q("range") || null, { "x-repo": f.repo, "x-raw-text": f.text ? "1" : "0" });
    if ("tooLarge" in f) return Response.json({ error: "Too large", size: f.size }, { status: 413 });
    return Response.json({ error: "Unavailable" }, { status: 503 });
  }
  if (route === "commits" && request.method === "GET") {
    const page = await hostCommits(ctx, q("name"), owner);
    return page ? Response.json(page) : notFound();
  }
  if (route === "git-auth" && request.method === "POST") {
    const b = await body();
    const cred = await gitReadCredentials(ctx, String(b.name || ""), b.refresh === true);
    return cred ? Response.json(cred) : notFound();
  }
  // The team's actions on a repo page (the worker checked the role)
  const action = route.match(/^action\/(public|clone-link|share-link|revoke-links|delete)$/);
  if (action && request.method === "POST") {
    if (!owner) return Response.json({ error: "Not allowed." }, { status: 403 });
    const b = await body();
    const row = getRow(sql, String(b.name || ""));
    if (!row || row.name !== b.name) return Response.json({ error: "Repo not found." }, { status: 404 });
    let out;
    if (action[1] === "delete") {
      out = await deleteRepo(ctx, row.name, typeof b.confirmName === "string" ? b.confirmName : undefined);
      if (!("error" in out)) onChange?.();
    } else if (action[1] === "public") {
      if (typeof b.public !== "boolean") return Response.json({ error: "public must be true or false" }, { status: 400 });
      out = await setRepoPublic(ctx, row.name, b.public, typeof b.confirmName === "string" ? b.confirmName : undefined);
      onChange?.();
    } else if (action[1] === "revoke-links") out = await revokeCloneLinks(ctx, { repo: row.name });
    else out = await cloneLink(ctx, { repo: row.name, expiresInDays: action[1] === "share-link" ? CUSTOMER_LINK_DAYS : FOUNDER_LINK_DAYS });
    return Response.json(out, { status: "error" in out ? 400 : 200 });
  }
  return notFound();
}

// ---------- Company deleted ----------

/** The company goes to the trash: every clone and push link stops, the
 *  repos stay (transferred ones' old copies too). Throws when one didn't
 *  (it is tried again). */
export async function revokeAllRepoLinks(sql: any, artifacts?: RepoStorage): Promise<void> {
  sql.exec("DELETE FROM repo_proxy_token");
  if (!artifacts) return;
  const rows = [...sql.exec("SELECT artifact_name FROM repo")] as { artifact_name: string }[];
  const out = [...(await Promise.allSettled(rows.map((r) => revokeReadTokens(artifacts, r.artifact_name, new Set(), true)))), ...(await allOldLinksOff(sql, artifacts))];
  const bad = out.find((o) => o.status === "rejected");
  if (bad) throw (bad as PromiseRejectedResult).reason;
}

/** Someone left the team, was removed or got a lower role (team-shrank.ts
 *  teamLinksOff): every clone link and push link of every repo stops (the
 *  tokens aren't per person, so the team's too: anyone in it makes a new
 *  one). A public repo's permanent address (the clone proxy's tokens)
 *  stays. Each repo under its lock (a commit's own push token isn't in
 *  use), and transferred ones' old copies. The number revoked; throws when a repo couldn't be done (the
 *  caller says so). */
export async function revokeTeamRepoLinks(sql: any, artifacts?: RepoStorage): Promise<number> {
  if (!artifacts) return 0;
  const rows = [...sql.exec("SELECT name FROM repo")] as { name: string }[];
  const out = await Promise.allSettled(
    rows.map(async (r) => {
      const n = await onStorage(() => getRow(sql, r.name)?.artifact_name, (artifactName) => {
        const proxy = new Set(([...sql.exec("SELECT id FROM repo_proxy_token WHERE artifact_name = ?", artifactName)] as { id: string }[]).map((t) => t.id));
        return revokeReadTokens(artifacts, artifactName, proxy, true);
      });
      return n ?? 0;
    })
  );
  out.push(...(await allOldLinksOff(sql, artifacts)));
  const bad = out.find((o) => o.status === "rejected");
  if (bad) throw (bad as PromiseRejectedResult).reason;
  return out.reduce((n, o) => n + (o.status === "fulfilled" ? o.value : 0), 0);
}

/** A deleted company's repos; one Artifacts doesn't delete now is kept in
 *  D1 and tried until it is gone (delete-retry.ts) */
export async function deleteAllRepos(sql: any, artifacts?: RepoStorage, db?: D1Database, companyId?: string) {
  if (artifacts) {
    const drop = async (name: string) => {
      try {
        await deleteStorage(artifacts, name);
      } catch (e) {
        if (companyId) await queueDeleteRetry(db, companyId, "repo", name, e);
        else console.log("repo delete failed", errText(e));
      }
    };
    // (the ones in the trash that couldn't be purged too; what a transfer
    // to the EU that was cut off left there; and the transferred ones' old copies)
    for (const r of everyRepo(sql))
      await onStorage(
        () => everyRepo(sql).find((x) => x.name === r.name && x.trashId === r.trashId)?.artifact_name,
        async (name) => {
          for (const n of [name, euNameFor(artifacts, name)]) if (n) await drop(n);
        }
      );
    for (const o of oldCopies(sql)) await drop(o.artifact_name);
    for (const n of strays(sql)) await drop(n);
  }
  sql.exec("DELETE FROM repo");
  sql.exec("DELETE FROM repo_proxy_token");
  sql.exec("DROP TABLE IF EXISTS repo_old_copy");
  sql.exec("DROP TABLE IF EXISTS repo_stray");
  sql.exec("DROP TABLE IF EXISTS repo_transfer");
}

// ---------- For the AI ----------

export function repoTools(ctx: RepoCtx, onChange?: (type: string) => void) {
  return {
    createRepo: tool({
      description:
        "Keep the code of an app or one folder in a Git repo, e.g. one per customer. Nothing is committed yet: commitFolder after.",
      inputSchema: z.object({
        name: z.string().describe("Short repo name, e.g. 'booking-app' (letters, digits, dashes; max 25)"),
        folder: z.string().optional().describe("Folder it mirrors, e.g. 'apps/booking' (empty: all files)")
      }),
      execute: async ({ name, folder }) => {
        const out = await createRepo(ctx, { name, folder });
        if ("error" in out) return out;
        onChange?.("repo");
        const notInRepo = await notInRepoAnswer(ctx, out.repo.folder);
        return notInRepo ? { ...out, notInRepo } : out;
      }
    }),

    importRepo: tool({
      description:
        "url (a public https repo) or bundle (an uploaded git bundle, for a private one): bring an existing repo here with its whole history. " +
        `At most ${Math.round(IMPORT_LIMITS.packBytes / 1048576)} MB packed and ${IMPORT_LIMITS.objects} objects. How to make a bundle: readSkill start-my-business, file apps.md.`,
      inputSchema: z.object({
        name: z.string().describe("Short repo name (letters, digits, dashes; max 25)"),
        url: z.string().optional().describe("Public https address of the repository"),
        bundle: z.string().optional().describe("An uploaded git bundle's path, e.g. 'imports/shop.bundle'"),
        folder: z.string().optional().describe("Where manageRepo restoreFiles writes its files (default repos/<name>)")
      }),
      execute: async (input) => {
        const out = await importRepo(ctx, input);
        if (!("error" in out)) onChange?.("repo");
        return out;
      }
    }),

    repoPushLink: tool({
      description:
        "Push to a repo from a shell with git: a short-lived write URL. It holds a token: use it in commands, never in files or messages.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        hours: z.number().int().min(1).max(MAX_PUSH_LINK_HOURS).optional().describe(`Hours the URL works (default 1, max ${MAX_PUSH_LINK_HOURS})`)
      }),
      execute: async ({ repo, hours }) => pushLink(ctx, { repo, hours })
    }),

    commitFolder: tool({
      description:
        "Save the files of a repo's folder as a new commit, after a meaningful change. After a git push it first writes the pushed changes into the documents (unless a file changed on both sides).",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        message: z.string().min(1).max(500).describe("What changed, e.g. 'Add booking form'")
      }),
      execute: async ({ repo, message }) => {
        const out = await commitFolder(ctx, { repo, message });
        if (!("error" in out)) onChange?.("repo");
        // Written into the documents also when the commit after it failed
        if (out.fromGit) {
          onChange?.("document");
          if (out.fromGit.undo) onChange?.("trash");
        }
        const row = "error" in out ? undefined : getRow(ctx.sql, out.repo);
        const notInRepo = row ? await notInRepoAnswer(ctx, row.folder) : undefined;
        return notInRepo ? { ...out, notInRepo } : out;
      }
    }),

    repoHistory: tool({
      description: "A repo's commits, newest first.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        limit: z.number().int().min(1).optional().describe("How many commits (default 20, max 100)")
      }),
      execute: async ({ repo, limit }) => repoHistory(ctx, { repo, limit: limit === undefined ? undefined : Math.min(limit, 100) })
    }),

    restoreFromRepo: tool({
      description:
        "Put a repo's folder back to an earlier commit, at once: files added since are removed. restoreFromTrash with the returned id undoes it.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        commit: z.string().describe("Full commit hash (listRepos history)")
      }),
      execute: async ({ repo, commit }) => {
        const out = await restoreFromRepo(ctx, { repo, commit });
        if ("error" in out) return out;
        onChange?.("document");
        onChange?.("repo");
        if (out.trashed) onChange?.("trash");
        const row = getRow(ctx.sql, repo);
        const notInRepo = row ? await notInRepoAnswer(ctx, row.folder, true) : undefined;
        return notInRepo ? { ...out, notInRepo } : out;
      }
    }),

    deleteRepo: tool({
      description:
        `Delete a repo: its page and links stop; in the trash ${TRASH_DAYS} days with its history (restoreFromTrash). The documents it mirrored stay.`,
      inputSchema: z.object({ repo: z.string().describe("Repo name") }),
      execute: async ({ repo }) => {
        const out = await trashRepo(ctx, { repo });
        if (!("error" in out)) {
          onChange?.("repo");
          onChange?.("trash");
        }
        return out;
      }
    }),

    setRepoPublic: tool({
      description:
        "Make a repo public (anyone can see and clone it) or private again. " +
        "Before making code public, check it holds no secrets (.env, .dev.vars, keys), and tell the founder which repo went public.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        public: z.boolean().describe("true: public; false: private")
      }),
      execute: async ({ repo, public: isPublic }) => {
        const row = getRow(ctx.sql, repo);
        if (!row) return fail(`No repo named "${repo}".`);
        const page = repoPageUrl(ctx.companySlug, row.name, ctx.site);
        // No confirmName: the repo of all documents stays for the founder, typing its name on the page
        const out = await setRepoPublic(ctx, row.name, isPublic);
        if ("error" in out) return !row.folder ? fail(`${row.name} holds all of the company's documents: only the founder makes it public, on its page ${page}.`) : out;
        onChange?.("repo");
        return {
          repo: row.name,
          public: out.repo.public,
          page,
          ...(out.repo.public ? { cloneCommand: `git clone ${repoCloneUrl(ctx.companySlug, row.name, ctx.site)}` } : {}),
          message: out.repo.public ? `${row.name} is public: anyone can see ${page} and clone it.` : `${row.name} is private: only the company's team sees it.`
        };
      }
    }),

    repoCloneLink: tool({
      description:
        "How someone gets a read-only copy of a repo. A public repo: anyone clones it with its permanent address (returned; no card needed). For the founder: returns the repo page, where they click Clone. For a customer of a private repo: proposes a card; the founder creates the expiring link and sends it. You never get a link with a token; manageRepo visibility makes a repo public.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        for: z.enum(["founder", "customer"]).default("founder").describe("Who the link is for"),
        customer: z.string().optional().describe("For a customer: their name or email (shown on the card)"),
        readOnly: z.literal(true).default(true).describe("Always true: links are read-only"),
        expiresInDays: z.number().int().min(1).max(MAX_LINK_DAYS).optional().describe(`Days the link works (default 14, max ${MAX_LINK_DAYS})`)
      }),
      execute: async (input) => {
        const row = getRow(ctx.sql, input.repo);
        if (!row) return fail(`No repo named "${input.repo}".`);
        const page = repoPageUrl(ctx.companySlug, row.name, ctx.site);
        if (Number(row.public) === 1) {
          const clone = repoCloneUrl(ctx.companySlug, row.name, ctx.site);
          return {
            public: true,
            page,
            cloneCommand: `git clone ${clone}`,
            message: `${row.name} is public: anyone can clone it read-only with "git clone ${clone}" (permanent, no token). Its page: ${page}.`
          };
        }
        if (input.for === "founder") {
          return {
            page,
            message: `Tell the founder to open ${page} (signed in on ${new URL(page).host}) and click "Clone": it shows a read-only git clone command that works for 7 days. The page also has "Share a read-only link" for a customer and the Public switch.`
          };
        }
        const out = proposeCloneLink(ctx, { repo: input.repo, customer: input.customer || "", expiresInDays: input.expiresInDays });
        if (!("error" in out)) onChange?.("card");
        return out;
      }
    })
  };
}

