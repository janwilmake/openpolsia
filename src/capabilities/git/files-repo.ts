// All of a company's files as one more repo on the repo pages,
// /repo/<slug>/files (repos-host.ts): its documents and its stored files
// (R2: the company's files and each app's preview files), in the one tree
// the AI's bash sees (shell/tree.ts companyTree), read-only. No Git behind
// it: no commits, no clone or share links, never public. Only the
// company's team: the worker sets x-repos-owner for them alone; for anyone
// else the name is what it was before (a public repo of that name, or a
// 404). No new repo can take the name (repos.ts reserveRow).
//
// Folders first, then files (repos.ts folderEntries), MAX_TREE_ENTRIES per
// folder; stored files past the tree's MAX_TREE_FILES are counted ("and N
// more files"), not listed; a folder's README shows as in a repo (at the root, FIRM.md when there is no README); a folder that a real repo
// mirrors links to it. Text and images are shown on the page (images, and
// every Raw link, come from the raw host with the raw token, as a private
// repo's, but a token per file: repos-host.ts); PDFs, audio and video too
// (a frame or a player, straight from the raw host with the file's token,
// which reads a range from R2 at a time); a stored file larger than
// TEXT_VIEW_MAX is only a download. The team's list of repos has a "Files"
// row first.
// Whether an image is a document or a stored file makes no difference.
import type { ToolContext } from "../../mcp/tools/context";
import { companyTree, documentBytes, type Tree, type TreeEntry } from "../shell/tree";
import { ScopedFiles, scopePrefix, type FileScope } from "../files/files";
import { fileIndex } from "../files/file-index";
import { decodeText, isRasterImage, looksText } from "./pages/repo-markdown";
import { FILES_REPO, MAX_TREE_ENTRIES, TEXT_VIEW_MAX, byteRange, folderEntries, listRepos, pickReadme, rawPart, type HostBlobPage, type HostReadme, type HostRepo, type HostRepoPage, type RepoCtx } from "./repos";

/** The tree of a company (by its object's SQL) for a few seconds: a page
 *  and its images ask for it at once */
const TREES = new WeakMap<object, { at: number; tree: Promise<Tree> }>();
const TREE_KEEP_MS = 3000;

function treeOf(ctx: RepoCtx): Promise<Tree> {
  const hit = TREES.get(ctx.sql);
  if (hit && Date.now() - hit.at < TREE_KEEP_MS) return hit.tree;
  const tree = companyTree({ sql: ctx.sql, db: ctx.db, env: ctx.env, companyId: ctx.companyId } as unknown as ToolContext);
  TREES.set(ctx.sql, { at: Date.now(), tree });
  tree.catch(() => TREES.delete(ctx.sql));
  return tree;
}

const filesRepo = (tree: Tree, more = 0): HostRepo => ({ name: FILES_REPO, folder: "", created_at: "", last_commit: null, last_commit_at: null, last_message: null, public: false, files: tree.entries.length + more, virtual: true });

/** The stored files the tree cut off (companyTree's MAX_TREE_FILES): their
 *  scopes' totals in the index less the ones listed; null when unknown */
async function storedMore(ctx: RepoCtx, tree: Tree): Promise<number | undefined | null> {
  if (!tree.cut) return undefined;
  try {
    const apps = ([...ctx.sql.exec("SELECT name FROM app")] as { name: string }[]).map((a) => String(a.name));
    const scopes: FileScope[] = [{ kind: "company" }, ...apps.map((app) => ({ kind: "app", app, env: "preview" }) as FileScope)];
    const index = fileIndex({ DB: ctx.db!, COMPANY_DO: ctx.env?.COMPANY_DO }, ctx.companyId);
    const totals = await Promise.all(scopes.map((s) => scopePrefix(ctx.companyId, s)).map((p) => index.rangeTotal(p, p.slice(0, -1) + "0")));
    return Math.max(0, totals.reduce((n, t) => n + t.files, 0) - tree.entries.filter((e) => e.at.kind === "file").length);
  } catch {
    return null;
  }
}

/** Changes with every write: the README cache's key (repo-markdown.ts) */
const shaOf = (e: TreeEntry) => (e.at.kind === "document" ? `doc:${e.at.id}:${e.at.rev}` : `file:${e.at.ver}`);

const stored = (ctx: RepoCtx, scope: FileScope) =>
  new ScopedFiles({ bucket: ctx.env!.FILES!, db: ctx.db!, companies: ctx.env?.COMPANY_DO, companyId: ctx.companyId, tier: ctx.paidSubscriber ? "paid" : "free", scope });

/** Its bytes, when at most `max`; null when larger or unreadable */
async function bytesOf(ctx: RepoCtx, e: TreeEntry, max: number): Promise<Uint8Array | null> {
  if (e.size > max) return null;
  if (e.at.kind === "document") {
    const r = [...ctx.sql.exec("SELECT content FROM document WHERE id = ?", e.at.id)][0] as { content: string } | undefined;
    return r ? documentBytes(e.at.title, String(r.content)) : null;
  }
  try {
    const f = await stored(ctx, e.at.scope).get(e.at.path);
    const b = f ? new Uint8Array(await new Response(f.body).arrayBuffer()) : null;
    return b && b.length <= max ? b : null;
  } catch {
    return null;
  }
}

const base64 = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};

/** The repos.ts /repos-host/(repo|blob|raw|commits) routes for the files repo. */
export async function filesRepoRoute(ctx: RepoCtx, route: string, path: string, withContent: boolean, range: string | null = null): Promise<Response> {
  const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
  let tree: Tree;
  try {
    tree = await treeOf(ctx);
  } catch (e) {
    console.log("files repo: tree failed", String((e as Error)?.message || e).slice(0, 200));
    return Response.json({ error: "Unavailable" }, { status: 503 });
  }
  const byPath = new Map(tree.entries.map((e) => [e.path, e]));
  const e = path ? byPath.get(path) : undefined;
  if (route === "commits") return notFound();
  if (route === "repo") {
    if (e) return Response.json({ redirect: "blob", repo: FILES_REPO });
    const all = folderEntries(byPath, path);
    if (!all) return notFound();
    // A folder that a real repo mirrors (the first by age) links to it
    const repoAt = new Map<string, string>();
    for (const r of listRepos(ctx.sql)) if (!repoAt.has(r.folder)) repoAt.set(r.folder, r.name);
    const at = (name: string) => (path ? `${path}/${name}` : name);
    const entries = all.slice(0, MAX_TREE_ENTRIES).map((x) => (x.dir && repoAt.has(at(x.name)) ? { ...x, repo: repoAt.get(at(x.name)) } : x));
    let readme: HostReadme | null = null;
    // At the root without a README: the company's FIRM.md (firm-md.ts) in its place
    const rn = pickReadme(all) ?? (path ? null : (all.find((x) => !x.dir && x.name === "FIRM.md")?.name ?? null));
    const re = rn ? byPath.get(at(rn)) : undefined;
    if (re) {
      const b = await bytesOf(ctx, re, TEXT_VIEW_MAX);
      const text = b ? decodeText(b) : null;
      readme = { path: re.path, sha: shaOf(re), size: re.size, text, ...(text === null ? { problem: b ? ("binary" as const) : re.size > TEXT_VIEW_MAX ? ("large" as const) : ("unavailable" as const) } : {}) };
    }
    const more = await storedMore(ctx, tree);
    const page: HostRepoPage = { repo: filesRepo(tree, more || 0), path, entries, entryTotal: all.length, readme, commits: [], commitsMore: false, ...(repoAt.has(path) ? { folderRepo: repoAt.get(path) } : {}), ...(more !== undefined ? { filesMore: more } : {}) };
    return Response.json(page);
  }
  if (!e) return path && folderEntries(byPath, path) && route === "blob" ? Response.json({ redirect: "tree", repo: FILES_REPO }) : notFound();
  if (route === "blob") {
    const b = withContent ? await bytesOf(ctx, e, TEXT_VIEW_MAX) : null;
    const page: HostBlobPage = { repo: filesRepo(tree), path, sha: shaOf(e), size: e.size, content: b ? base64(b) : null };
    if (withContent && !b && e.size <= TEXT_VIEW_MAX) page.unavailable = true;
    else if (!b && e.at.kind === "file") page.download = true;
    return Response.json(page);
  }
  // raw: what the raw host serves (repos-host.ts rawFileResponse: never active
  // content), one range of it when asked (audio, video and PDFs seek)
  const head = (text: boolean) => ({ "x-repo": FILES_REPO, "x-raw-text": text ? "1" : "0" });
  if (e.at.kind === "document") {
    const b = await bytesOf(ctx, e, Infinity);
    return b ? rawPart(b, b.byteLength, range, head(!isRasterImage(path) && looksText(b.subarray(0, 8192)))) : notFound();
  }
  try {
    // A stored file's range is read from R2 itself, not the whole file
    const r = byteRange(range, e.size);
    if (r === "unsatisfiable") return new Response(null, { status: 416, headers: { "x-raw-size": String(e.size) } });
    const f = await stored(ctx, e.at.scope).get(e.at.path, r ? { range: { offset: r.start, length: r.end - r.start + 1 } } : {});
    if (!f) return notFound();
    const size = r ? e.size : f.size;
    return new Response(f.body, { headers: { ...head(/^(text\/|application\/(json|xml))/.test(f.contentType)), "Content-Type": "application/octet-stream", "x-raw-size": String(size), ...(r ? { "x-raw-range": `${r.start}-${r.end}` } : {}) } });
  } catch {
    return Response.json({ error: "Unavailable" }, { status: 503 });
  }
}
