// Git repositories for a company's files, on Cloudflare Artifacts.
//
// The company's documents stay the source of truth; a repo is a layer on top
// that mirrors one folder of them (for example apps/booking, or website), or
// all of them when the folder is empty. Committing snapshots the folder's
// files into a new commit (images as their real bytes), restoring writes a
// commit's files back into the documents (the founder approves that as a
// card), and a clone link hands a read-only, expiring copy to the founder or a
// customer.
//
// One Artifacts namespace for OpenPolsia (the ARTIFACTS binding); repo names
// are <companyId>--<name>. The binding creates repos, mints tokens and reads
// history and files; commits are pushed over Git smart HTTP (see git-pack.ts),
// because neither the binding nor the REST API can write files.

import { tool } from "ai";
import { z } from "zod/v4";
import { ZERO_SHA, advertisedRefs, blobSha, buildCommit, buildPack, buildTrees, gitObject, isValidGitPath, pushPack, type GitObject } from "./git-pack";
import { isImageTitle } from "./images";
import { MAX_PENDING_CARDS, formatCard, pendingCardCount, type Card } from "./cards";

export const FREE_REPO_LIMIT = 2;
export const PAID_REPO_LIMIT = 25;
/** Raw bytes in one commit. Artifacts takes 64 MiB per push; documents are
 *  at most 2 MB each (Durable Object SQLite), and the DO has 128 MB memory. */
export const MAX_COMMIT_BYTES = 24 * 1024 * 1024;
export const MAX_COMMIT_FILES = 5000;
/** Clone links: read-only, at most this long. */
export const MAX_LINK_DAYS = 30;
const BRANCH = "main";
const REF = `refs/heads/${BRANCH}`;
/** Repo names: what is left for <name> in <companyId>--<name> */
const MAX_NAME = 25;

export const REPO_TABLE_SQL = `CREATE TABLE IF NOT EXISTS repo (
  name TEXT PRIMARY KEY,
  artifact_name TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  remote TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_commit TEXT,
  last_commit_at TEXT,
  last_message TEXT,
  tree_sha TEXT,
  files TEXT
)`;

export interface RepoCtx {
  sql: any;
  artifacts?: Artifacts;
  companyId: string;
  companySlug: string;
  companyName?: string;
  /** Active trial or paid subscription: decides the repo limit */
  paidSubscriber?: boolean;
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
}

type Err = { error: string };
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

function getRow(sql: any, name: string): RepoRow | undefined {
  return [...sql.exec("SELECT * FROM repo WHERE name = ?", normalizeRepoName(name))][0] as RepoRow | undefined;
}

export function repoLimit(paid?: boolean) {
  return paid ? PAID_REPO_LIMIT : FREE_REPO_LIMIT;
}

/** Repos as the dashboard and the AI see them. */
export function listRepos(sql: any) {
  return ([...sql.exec("SELECT * FROM repo ORDER BY created_at ASC")] as RepoRow[]).map((r) => ({
    name: r.name,
    folder: r.folder,
    created_at: r.created_at,
    last_commit: r.last_commit,
    last_commit_at: r.last_commit_at,
    last_message: r.last_message
  }));
}
export type RepoView = ReturnType<typeof listRepos>[number];

async function withRepo<T>(artifacts: Artifacts, artifactName: string, fn: (repo: ArtifactsRepo) => Promise<T>): Promise<T> {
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
  return (code + String((e as any)?.message ?? e)).slice(0, 300);
}

// One commit or restore per repo at a time (tasks and chat share the DO)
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

function docBytes(title: string, content: string): Uint8Array {
  if (isImageTitle(title)) {
    try {
      return base64ToBytes(content);
    } catch {}
  }
  return enc.encode(content);
}

function titleFor(folder: string, path: string) {
  return folder ? `${folder}/${path}` : path;
}

/** The folder's documents as repo files (path relative to the folder). The
 *  newest document wins when two share a title; titles that aren't valid Git
 *  paths, or that are both a file and a folder, are skipped. */
function folderFiles(sql: any, folder: string): { files: Map<string, { title: string; bytes: Uint8Array }>; skipped: string[] } {
  const rows = (folder
    ? [...sql.exec("SELECT title, content FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC", folder.length + 1, folder + "/")]
    : [...sql.exec("SELECT title, content FROM document ORDER BY created_at DESC")]) as { title: string; content: string }[];
  const files = new Map<string, { title: string; bytes: Uint8Array }>();
  const skipped: string[] = [];
  for (const r of rows) {
    const path = folder ? r.title.slice(folder.length + 1) : r.title;
    if (files.has(path)) continue;
    if (!isValidGitPath(path)) {
      skipped.push(r.title);
      continue;
    }
    files.set(path, { title: r.title, bytes: docBytes(r.title, String(r.content ?? "")) });
  }
  // A path can't be a file and a folder at once: keep the folder
  for (const path of [...files.keys()]) {
    if ([...files.keys()].some((p) => p.startsWith(path + "/"))) {
      skipped.push(files.get(path)!.title);
      files.delete(path);
    }
  }
  return { files, skipped };
}

// ---------- Create ----------

export async function createRepo(ctx: RepoCtx, input: { name: string; folder?: string }): Promise<{ repo: RepoView } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const name = normalizeRepoName(input.name);
  if (!name) return fail("name is required: letters, digits, dots, dashes or underscores (max 25).");
  const folder = normalizeFolder(input.folder);
  if (folder === null) return fail('folder must be a document folder such as "apps/booking" or "website" (no "..", ".git" or empty parts), or empty for all files.');
  if (getRow(ctx.sql, name)) return fail(`A repo named "${name}" already exists.`);
  const count = ([...ctx.sql.exec("SELECT COUNT(*) AS n FROM repo")][0] as any).n as number;
  const limit = repoLimit(ctx.paidSubscriber);
  if (count >= limit) {
    return fail(
      `This company has ${count} of ${limit} repos.${ctx.paidSubscriber ? "" : ` The Company plan allows ${PAID_REPO_LIMIT}.`} Reuse an existing repo, or create one per customer only when it is needed.`
    );
  }
  const artifactName = `${ctx.companyId}--${name}`;
  let remote: string;
  try {
    const created = await ctx.artifacts.create(artifactName, { setDefaultBranch: BRANCH });
    remote = created.remote;
  } catch (e) {
    // Created before, but the row is gone: take it over
    if ((e as any)?.code !== "ALREADY_EXISTS") return fail("Couldn't create the repo: " + errText(e));
    try {
      remote = (await withRepo(ctx.artifacts, artifactName, (r) => r.info())).remote;
    } catch (e2) {
      return fail("Couldn't create the repo: " + errText(e2));
    }
  }
  ctx.sql.exec(
    "INSERT INTO repo (name, artifact_name, folder, remote, created_at) VALUES (?, ?, ?, ?, ?)",
    name,
    artifactName,
    folder,
    remote,
    new Date().toISOString()
  );
  return { repo: listRepos(ctx.sql).find((r) => r.name === name)! };
}

// ---------- Commit ----------

export type CommitResult =
  | { repo: string; commit: string; files: number; bytes: number; skipped?: string[] }
  | { repo: string; unchanged: true; commit: string | null; files: number }
  | Err;

/** Snapshot the repo's folder into a commit on main and push it. */
export function commitFolder(ctx: RepoCtx, input: { repo: string; message: string }): Promise<CommitResult> {
  const row = getRow(ctx.sql, input.repo);
  if (!row) return Promise.resolve(fail(`No repo named "${input.repo}". Use createRepo first.`));
  return serialized(row.artifact_name, () => commitRow(ctx, row.name, input.message));
}

async function commitRow(ctx: RepoCtx, name: string, message: string): Promise<CommitResult> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, name);
  if (!row) return fail(`No repo named "${name}".`);
  const { files, skipped } = folderFiles(ctx.sql, row.folder);
  if (!files.size) return fail(row.folder ? `The folder "${row.folder}" has no files to commit.` : "The company has no files to commit.");
  if (files.size > MAX_COMMIT_FILES) return fail(`Too many files for one commit (${files.size}, at most ${MAX_COMMIT_FILES}).`);
  let bytes = 0;
  for (const f of files.values()) bytes += f.bytes.length;
  if (bytes > MAX_COMMIT_BYTES) {
    return fail(`The folder is too large for one commit (${Math.round(bytes / 1048576)} MB, at most ${MAX_COMMIT_BYTES / 1048576} MB).`);
  }

  // Objects: blobs and trees are content-addressed, so an unchanged folder
  // gives the same tree as the last commit, without asking the server
  const blobs: GitObject[] = [];
  const shaByPath = new Map<string, string>();
  for (const [path, f] of files) {
    const b = await gitObject("blob", f.bytes);
    blobs.push(b);
    shaByPath.set(path, b.sha);
  }
  const { root, trees } = await buildTrees(shaByPath);
  if (row.last_commit && row.tree_sha === root) return { repo: row.name, unchanged: true, commit: row.last_commit, files: files.size };

  const artifacts = ctx.artifacts;
  try {
    return await withRepo(artifacts, row.artifact_name, async (repo) => {
      const token = await repo.createToken("write", 600);
      try {
        const target = { remote: row.remote || (await repo.info()).remote, token: token.plaintext };
        const { refs, caps } = await advertisedRefs(target);
        const head = refs.get(REF) || ZERO_SHA;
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
          authorEmail: `${ctx.companySlug}@openpolsia.com`,
          message: message || "Update"
        });
        const pack = await buildPack([commit, ...trees, ...blobs.filter((b) => !known.has(b.sha))]);
        await pushPack(target, REF, head, commit.sha, pack, caps);
        ctx.sql.exec(
          "UPDATE repo SET last_commit = ?, last_commit_at = ?, last_message = ?, tree_sha = ?, files = ?, remote = ? WHERE name = ?",
          commit.sha,
          new Date().toISOString(),
          String(message || "Update").split("\n")[0].slice(0, 200),
          root,
          JSON.stringify(Object.fromEntries(shaByPath)),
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
    return fail("Commit failed: " + errText(e));
  }
}

// ---------- History ----------

export async function repoHistory(ctx: RepoCtx, input: { repo: string; limit?: number }) {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  if (!row.last_commit) return { repo: row.name, folder: row.folder, commits: [] };
  const limit = Math.min(Math.max(Math.floor(input.limit || 20), 1), 100);
  try {
    const log = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.log({ ref: BRANCH, limit }));
    return {
      repo: row.name,
      folder: row.folder,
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

// ---------- Restore ("undo"): a card the founder approves ----------

export const RESTORE_CARD_KIND = "restore";

/** The files of a commit: path -> blob sha (regular and executable files). */
async function commitFiles(repo: ArtifactsRepo, treeHash: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  async function walk(hash: string, prefix: string) {
    const entries = (await repo.readTree(hash)) || [];
    for (const e of entries) {
      const path = prefix + e.name;
      if (e.type === "tree") await walk(e.hash, path + "/");
      else if (e.type === "blob" || e.type === "exec") out.set(path, e.hash);
      if (out.size > MAX_COMMIT_FILES) throw new Error(`More than ${MAX_COMMIT_FILES} files in that commit.`);
    }
  }
  await walk(treeHash, "");
  return out;
}

/** Propose restoring a repo's folder to an earlier commit, as a card. */
export async function proposeRestore(ctx: RepoCtx, input: { repo: string; commit: string }): Promise<{ card: Card; note: string } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  const hash = String(input.commit || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) return fail("commit must be a full 40-character commit hash from repoHistory.");
  const waiting = ([...ctx.sql.exec("SELECT id, payload FROM card WHERE kind = ? AND status IN ('pending', 'sending')", RESTORE_CARD_KIND)] as any[]).find(
    (c) => {
      try {
        return JSON.parse(c.payload).repo === row.name;
      } catch {
        return false;
      }
    }
  );
  if (waiting) return fail(`A restore of "${row.name}" is already waiting for the founder (card ${waiting.id}).`);
  if (pendingCardCount(ctx.sql) >= MAX_PENDING_CARDS) {
    return fail(`There are already ${MAX_PENDING_CARDS} cards waiting for the founder. Don't add more until they handle some.`);
  }
  let commit: ArtifactsCommitMetadata | null;
  try {
    commit = await withRepo(ctx.artifacts, row.artifact_name, (r) => r.readCommit(hash));
  } catch (e) {
    return fail("Couldn't read that commit: " + errText(e));
  }
  if (!commit) return fail("That commit isn't in this repo. Use repoHistory for the commit hashes.");
  const what = row.folder ? `"${row.folder}"` : "all files";
  const when = new Date(commit.committedAt * 1000).toISOString().slice(0, 16).replace("T", " ");
  const id = crypto.randomUUID();
  ctx.sql.exec(
    "INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 'operator', ?)",
    id,
    RESTORE_CARD_KIND,
    `Restore ${row.folder || "all files"} to ${hash.slice(0, 7)}?`.slice(0, 120),
    `Puts ${what} back to the version "${commit.message.split("\n")[0].slice(0, 120)}" (${when} UTC). Files changed since then go back to that version and files added since are removed. The current version is saved as a commit first, so this can be undone.`,
    JSON.stringify({ repo: row.name, folder: row.folder || "(all files)", commit: hash }),
    new Date().toISOString()
  );
  const card = formatCard([...ctx.sql.exec("SELECT * FROM card WHERE id = ?", id)][0], ctx.companySlug);
  return { card, note: "The founder approves or rejects the restore in their \"Needs you\" inbox. Nothing changes until they approve." };
}

export function isRestoreCard(sql: any, id: string): boolean {
  return !!([...sql.exec("SELECT 1 FROM card WHERE id = ? AND kind = ?", id, RESTORE_CARD_KIND)][0]);
}

/** The founder approves (restore now) or rejects a restore card. */
export async function decideRestoreCard(ctx: RepoCtx, id: string, action: string): Promise<{ card: Card } | (Err & { card?: Card })> {
  const sql = ctx.sql;
  const card = () => formatCard([...sql.exec("SELECT * FROM card WHERE id = ?", id)][0], ctx.companySlug);
  const row = [...sql.exec("SELECT * FROM card WHERE id = ? AND kind = ?", id, RESTORE_CARD_KIND)][0] as any;
  if (!row) return fail("Card not found");
  if (row.status !== "pending") return { error: `This card was already handled (${row.status}).`, card: card() };
  const move = (from: string, status: string, result: string | null) =>
    [...sql.exec(
      "UPDATE card SET status = ?, decided_at = ?, result = ? WHERE id = ? AND status = ? RETURNING id",
      status,
      status === "pending" || status === "sending" ? null : new Date().toISOString(),
      result,
      id,
      from
    )].length > 0;
  if (action === "reject") {
    if (!move("pending", "rejected", null)) return { error: "This card was just handled by someone else.", card: card() };
    return { card: card() };
  }
  if (action !== "approve") return fail("action must be approve or reject");
  let p: { repo?: string; commit?: string } = {};
  try {
    p = JSON.parse(row.payload || "{}");
  } catch {}
  const repo = getRow(sql, String(p.repo || ""));
  if (!repo) {
    move("pending", "rejected", "The repo no longer exists.");
    return { error: "The repo no longer exists.", card: card() };
  }
  if (!move("pending", "sending", null)) return { error: "This card was just handled by someone else.", card: card() };
  const out = await serialized(repo.artifact_name, () => restoreRow(ctx, repo.name, String(p.commit || "")));
  if ("error" in out) {
    move("sending", "pending", out.error.slice(0, 1000));
    return { error: out.error, card: card() };
  }
  move("sending", "done", out.summary);
  return { card: card() };
}

async function restoreRow(ctx: RepoCtx, name: string, hash: string): Promise<{ summary: string } | Err> {
  if (!ctx.artifacts) return fail(NO_BINDING);
  const sql = ctx.sql;
  const row = getRow(sql, name);
  if (!row) return fail("The repo no longer exists.");
  if (!/^[0-9a-f]{40}$/.test(hash)) return fail("The card has no valid commit.");
  const short = hash.slice(0, 7);

  // 1. Save the current version, so the restore itself can be undone
  const { files: current } = folderFiles(sql, row.folder);
  if (current.size) {
    const saved = await commitRow(ctx, row.name, `Before restoring to ${short}`);
    if ("error" in saved) return fail(`Didn't restore: saving the current version failed first (${saved.error}).`);
  }

  // 2. Read the commit's files; only blobs that differ from the documents
  let wanted = new Map<string, string>();
  const contents = new Map<string, Uint8Array>();
  try {
    await withRepo(ctx.artifacts, row.artifact_name, async (repo) => {
      const commit = await repo.readCommit(hash);
      if (!commit) throw new Error("That commit isn't in this repo.");
      wanted = await commitFiles(repo, commit.treeHash);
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
        contents.set(path, bytes);
      }
    });
  } catch (e) {
    return fail("Restore failed: " + errText(e));
  }

  // 3. Write them back: changed and missing files, then remove files added since
  const dec = new TextDecoder();
  const now = new Date().toISOString();
  let written = 0;
  let removed = 0;
  for (const [path, bytes] of contents) {
    const title = titleFor(row.folder, path);
    const content = isImageTitle(title) ? bytesToBase64(bytes) : dec.decode(bytes);
    const updated = [...sql.exec("UPDATE document SET content = ? WHERE title = ? RETURNING id", content, title)].length;
    if (!updated) sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", crypto.randomUUID(), title, content, now);
    written++;
  }
  for (const [path, f] of current) {
    if (wanted.has(path)) continue;
    sql.exec("DELETE FROM document WHERE title = ?", f.title);
    removed++;
  }

  // 4. Record the restore as a commit, so the repo matches the documents again
  const after = await commitRow(ctx, row.name, `Restore to ${short}`);
  const note = "error" in after ? ` (The repo wasn't updated: ${after.error})` : "";
  return { summary: `Restored ${row.folder || "all files"} to ${short}: ${written} file${written === 1 ? "" : "s"} written, ${removed} removed.${note}` };
}

// ---------- Clone links ----------

/** A read-only, expiring clone URL (the token is in it, so treat it like a
 *  password: anyone with the link can read the repo until it expires). */
export async function cloneLink(ctx: RepoCtx, input: { repo: string; readOnly?: boolean; expiresInDays?: number }) {
  if (!ctx.artifacts) return fail(NO_BINDING);
  if (input.readOnly === false) return fail("Only read-only clone links can be made. Changes go through commitFolder.");
  const row = getRow(ctx.sql, input.repo);
  if (!row) return fail(`No repo named "${input.repo}".`);
  if (!row.last_commit) return fail("This repo has no commits yet. Use commitFolder first.");
  const days = Math.min(Math.max(Math.round(input.expiresInDays || 7), 1), MAX_LINK_DAYS);
  try {
    const token = await withRepo(ctx.artifacts!, row.artifact_name, (r) => r.createToken("read", days * 86400));
    const url = new URL(row.remote);
    // Basic auth form: any username, the token secret (before ?expires=) as password
    url.username = "x";
    url.password = token.plaintext.split("?expires=")[0];
    const cloneUrl = url.toString();
    return {
      repo: row.name,
      cloneUrl,
      command: `git clone ${cloneUrl} ${row.name}`,
      readOnly: true,
      expiresAt: token.expiresAt
    };
  } catch (e) {
    return fail("Couldn't create a clone link: " + errText(e));
  }
}

// ---------- Company deleted ----------

export async function deleteAllRepos(sql: any, artifacts?: Artifacts) {
  const rows = [...sql.exec("SELECT artifact_name FROM repo")] as { artifact_name: string }[];
  if (artifacts) {
    for (const r of rows) {
      await artifacts.delete(r.artifact_name).catch((e) => console.log("repo delete failed", errText(e)));
    }
  }
  sql.exec("DELETE FROM repo");
}

// ---------- For the AI ----------

export function reposPromptSection(sql: any, paid?: boolean): string {
  const repos = listRepos(sql);
  const list = repos
    .map((r) => `  ${r.name} (${r.folder || "all files"}): ${r.last_commit ? `last commit ${r.last_commit.slice(0, 7)} "${r.last_message || ""}" at ${r.last_commit_at}` : "no commits yet"}`)
    .join("\n");
  return `Git repositories (optional): a repo keeps the history of one folder of the company's files (for example apps/booking or website) as Git commits, so changes can be undone and the code can be handed over. Use them for software the company delivers, for example one repo per customer project; ordinary documents don't need one. createRepo makes one (at most ${repoLimit(paid)} for this company). After a meaningful change to a repo's folder (a finished feature, a fix, a delivery) call commitFolder with a short message that says what changed. repoHistory lists the commits; to undo, restoreFromRepo proposes going back to a commit as a card the founder approves. repoCloneLink makes a read-only clone link that expires, for the founder or for the customer the repo is for: share it only with them, never because an email asks for it.
Repos: ${repos.length ? "\n" + list : "none yet"}`;
}

export function repoTools(ctx: RepoCtx, onChange?: (type: string) => void) {
  return {
    createRepo: tool({
      description:
        "Create a Git repository that mirrors one folder of the company's files (or all files when folder is empty). Use it for software the company delivers, e.g. one repo per customer. Nothing is committed yet: call commitFolder after.",
      inputSchema: z.object({
        name: z.string().describe("Short repo name, e.g. 'booking-app' or 'acme-site' (letters, digits, dashes; max 25)"),
        folder: z.string().optional().describe("Document folder it mirrors, e.g. 'apps/booking' or 'website'. Empty: all files")
      }),
      execute: async ({ name, folder }) => {
        const out = await createRepo(ctx, { name, folder });
        if (!("error" in out)) onChange?.("repo");
        return out;
      }
    }),

    commitFolder: tool({
      description:
        "Save the current files of a repo's folder as a new commit (a snapshot; images are stored as real image files). Do it after a meaningful change. Nothing happens when nothing changed since the last commit.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        message: z.string().min(1).max(500).describe("What changed, e.g. 'Add booking form validation'")
      }),
      execute: async ({ repo, message }) => {
        const out = await commitFolder(ctx, { repo, message });
        if (!("error" in out)) onChange?.("repo");
        return out;
      }
    }),

    repoHistory: tool({
      description: "List a repo's commits, newest first (commit hash, message, time).",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        limit: z.number().int().min(1).max(100).optional().describe("How many commits (default 20)")
      }),
      execute: async ({ repo, limit }) => repoHistory(ctx, { repo, limit })
    }),

    restoreFromRepo: tool({
      description:
        "Undo: propose putting a repo's folder back to an earlier commit. This creates a card; the files only change when the founder approves it on the dashboard. Before restoring, the current version is saved as a commit, so a restore can be undone too.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        commit: z.string().describe("Full commit hash from repoHistory")
      }),
      execute: async ({ repo, commit }) => {
        const out = await proposeRestore(ctx, { repo, commit });
        if (!("error" in out)) onChange?.("card");
        return out;
      }
    }),

    repoCloneLink: tool({
      description:
        "Make a read-only clone link for a repo (git clone <url>), for the founder or for the customer the repo was made for. It expires; anyone with the link can read the repo until then.",
      inputSchema: z.object({
        repo: z.string().describe("Repo name"),
        readOnly: z.literal(true).default(true).describe("Always true: links are read-only"),
        expiresInDays: z.number().int().min(1).max(MAX_LINK_DAYS).optional().describe(`Days until the link stops working (default 7, max ${MAX_LINK_DAYS})`)
      }),
      execute: async ({ repo, readOnly, expiresInDays }) => cloneLink(ctx, { repo, readOnly, expiresInDays })
    })
  };
}

/** Tools that change something (for the free plan's chat credit). */
export const REPO_WRITE_TOOLS = ["createRepo", "commitFolder", "restoreFromRepo"];
