// From how the tree differs after a command (the shell's answer) to what to
// save (save.ts), by the rules of the other file tools: writeFile's and an
// upload's (what can be a document, an app folder's limits) and the files'.
// It changes nothing. One refusal and the command saves nothing.
//
//   the same file, other content      updated, its id stays
//   moved                             the same document elsewhere; what was
//                                     there goes to the trash
//   removed and written again         updated (rm a; echo > a)
//   gone                              deleted, from the delete budget
//   older copies at a path it touched to the trash too, or they would show up
//
// A document stays a document and a stored file a stored file, except where
// the new path can't hold it (an app's folder holds documents, its preview/
// files).
import type { ToolContext } from "../../mcp/tools/context";
import { appFolderLimit, planEntry } from "../../mcp/mcp-upload";
import { MAX_IMAGE_BYTES, newTitleError, sqlDocStore, type NotSaved } from "../../platform/doc-store";
import { filePathError, type FileScope } from "../files/files";
import { binaryFitsPath } from "../files/image-types";
import { isBase64Title } from "../files/images";
import { docFilePathError } from "../files/doc-files";
import { emptyPlan, fileKey, type DocContent, type FilePlace, type Plan } from "./save";
import type { ShellChange, ShellOutcome } from "./shell-types";
import { fileShown, OTHER, type DocAt, type ReadLog, type Tree, type TreeEntry } from "./tree";

const MB = 1024 * 1024;
/** What one command may change (its trash entry holds at most this many documents) */
export const MAX_CHANGES = 500;
/** Stored files one command may move, copy, write or delete: each is streamed */
export const MAX_FILE_STEPS = 50;
export const MAX_FILE_STEP_BYTES = 200 * MB;

export interface Report {
  created: string[];
  changed: string[];
  moved: { from: string; to: string }[];
  deleted: string[];
}
export interface Planned {
  plan: Plan;
  report: Report;
  refused: NotSaved[];
  /** Earlier versions that go to the trash */
  versions: number;
  /** New bytes: written or copied */
  bytes: number;
  /** Documents (ids) that go too: older ones with a changed file's title */
  olderCopies: string[];
}

type Doc = TreeEntry & { at: DocAt };
type Held = { doc: DocContent; size: number } | { file: { data: Uint8Array } | { copy: FilePlace }; size: number; why: string } | { reason: string };

const utf8 = new TextEncoder();
const ext = (t: string) => (/\.([^./]+)$/.exec(t)?.[1] || "").toLowerCase();
const sizeText = (n: number) => (n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

export async function planChanges(ctx: ToolContext, tree: Tree, out: ShellOutcome, log: ReadLog, bytesOf: (ref: number) => Promise<Uint8Array | string>): Promise<Planned> {
  const { entries } = tree;
  const plan = emptyPlan();
  const expect = { docs: new Map<string, { rev: number; title: string }>(), free: [] as string[], files: new Map<string, { ver: string; path: string }>() };
  plan.expect = expect;
  const report: Report = { created: [], changed: [], moved: [], deleted: [] };
  const refused: NotSaved[] = [];
  const no = (path: string, reason: string) => void refused.push({ path, reason });
  const olderCopies: string[] = [];
  let versions = 0;
  let bytes = 0;
  let fileBytes = 0;

  const refAt = new Map(entries.map((e, i) => [e.path, i]));
  // Documents and files that show under another path (_other/): theirs is taken
  const docRef = new Map<string, number>();
  const fileRef = new Map<string, number>();
  entries.forEach((e, i) => (e.at.kind === "document" ? docRef.set(e.at.title, i) : fileRef.set(fileKey(ctx.companyId, e.at), i)));
  const gone = new Set(out.gone);
  const movedAway = new Set(out.changes.filter((c) => c.was !== undefined && entries[c.was].path !== c.path).map((c) => c.was!));
  const deleted = new Set(gone);

  const look = (ref: number) => {
    const e = entries[ref];
    if (e.at.kind === "file") expect.files.set(fileKey(ctx.companyId, e.at), { ver: e.at.ver, path: e.path });
    else expect.docs.set(e.at.id, { rev: log.revs.get(ref) ?? e.at.rev, title: e.path });
  };
  /** Older copies at a document's title: to the trash with it */
  const older = (d: Doc) => {
    for (const o of d.at.older) {
      if (plan.docs.remove.includes(o.id)) continue;
      expect.docs.set(o.id, { rev: o.rev, title: d.path });
      plan.docs.remove.push(o.id);
      olderCopies.push(o.id);
      versions++;
    }
  };
  const remove = (ref: number) => {
    const e = entries[ref];
    look(ref);
    if (e.at.kind === "file") plan.files.remove.push({ scope: e.at.scope, path: e.at.path });
    else {
      plan.docs.remove.push(e.at.id);
      older(e as Doc);
    }
  };

  /** Where a stored file at this path is kept, or why it can't be there */
  const filePlace = (path: string): FilePlace | { reason: string } => {
    const app = /^apps\/([^/]+)\/(.+)$/.exec(path);
    let place: FilePlace;
    if (path.startsWith("apps/")) {
      if (!app) return { reason: "a stored file can't be directly in apps/: put it in an app's folder" };
      const rest = /^preview\/(.+)$/.exec(app[2])?.[1];
      // An app folder's image, font, PDF or audio: a company file at its path (doc-files.ts)
      if (!rest && isBase64Title(path) && !docFilePathError(path)) place = { scope: { kind: "company" }, path };
      else if (!rest) return { reason: `an app's folder holds text, images, fonts, PDFs and audio; other files go in apps/${app[1]}/preview/, the files its preview reads with env.FILES (copyFile puts one in the live app)` };
      else if (!ctx.apps?.hasApp(app[1])) return { reason: `there is no app ${app[1]} yet: deployApp makes it, then it has files` };
      else place = { scope: { kind: "app", app: app[1], env: "preview" } as FileScope, path: rest };
    } else place = { scope: { kind: "company" }, path };
    const bad = filePathError(place.path);
    return bad ? { reason: bad } : place;
  };

  /** This content as a document with this title, or as a file */
  const hold = async (title: string, c: ShellChange["content"]): Promise<Held> => {
    let data: Uint8Array;
    if ("ref" in c) {
      const src = entries[c.ref];
      // (a text document's copy is a document; binary content is a file: doc-files.ts)
      if (src.at.kind === "document" && !isBase64Title(title) && !isBase64Title(src.at.title)) {
        look(c.ref);
        const r = [...ctx.sql.exec("SELECT octet_length(content) AS n FROM document WHERE id = ?", src.at.id)][0] as { n: number } | undefined;
        return { doc: { doc: src.at.id }, size: Number(r?.n) || 0 };
      }
      if (src.at.kind === "file" && src.size > 2 * MB) return { file: { copy: src.at }, size: src.size, why: `${sizeText(src.size)}: more than a document holds` };
      const got = await bytesOf(c.ref);
      if (typeof got === "string") return { reason: got };
      look(c.ref);
      data = got;
    } else data = c.bytes;
    const p = planEntry(title, title, data);
    if ("reason" in p) return p;
    if (p.to === "file") return { file: { data }, size: data.byteLength, why: p.why };
    if (p.kind === "text") {
      // A name whose content is kept as base64: text there would be read as that
      if (isBase64Title(title)) return binaryFitsPath(title, data) ? { file: { data }, size: data.byteLength, why: "binary" } : { reason: `not a valid .${ext(title)} file` };
      // (strictUtf8 leaves a byte order mark out: the file keeps it)
      const text = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? "\ufeff" + p.content : p.content;
      return { doc: { text }, size: utf8.encode(text).byteLength };
    }
    return { doc: { text: p.content }, size: p.content.length };
  };
  /** A change's content for a stored file */
  const fileData = async (c: ShellChange["content"]): Promise<{ data: Uint8Array } | { copy: FilePlace; size: number } | { reason: string }> => {
    if ("bytes" in c) return { data: c.bytes };
    const src = entries[c.ref];
    if (src.at.kind === "file") {
      look(c.ref);
      return { copy: { scope: src.at.scope, path: src.at.path }, size: src.size };
    }
    const got = await bytesOf(c.ref);
    if (typeof got === "string") return { reason: got };
    look(c.ref);
    return { data: got };
  };
  const put = async (to: FilePlace, path: string, c: ShellChange["content"]): Promise<boolean> => {
    const d = await fileData(c);
    if ("reason" in d) return no(path, d.reason), false;
    const size = "data" in d ? d.data.byteLength : d.size;
    // An app folder's image, font, PDF or audio: a deploy keeps it in the app
    if (to.scope.kind === "company" && to.path.startsWith("apps/") && size > MAX_IMAGE_BYTES) return no(path, `${Math.round(size / 1024)} KB: a file in an app's folder can be at most ${Math.round(MAX_IMAGE_BYTES / 1024)} KB`), false;
    bytes += size;
    fileBytes += size;
    plan.files.put.push({ to, ..."data" in d ? { data: d.data } : { copy: d.copy } });
    return true;
  };

  // The app folders' documents after the command, for their limits
  const folders = new Map<string, { before: Map<string, number>; after: Map<string, number>; path: string }>();
  const resize = (title: string, size: number | null, path: string) => {
    const limit = appFolderLimit(title);
    if (!limit) return;
    let f = folders.get(limit.folder);
    if (!f) {
      const before = sqlDocStore(ctx.sql).folderSizes(limit.folder);
      folders.set(limit.folder, (f = { before, after: new Map(before), path }));
    }
    if (size === null) f.after.delete(title);
    else {
      f.after.set(title, size);
      f.path = path;
    }
  };
  const leaves: string[] = [];
  const lands: [string, number, string][] = [];

  for (const c of out.changes) {
    const { path } = c;
    const at = refAt.get(path);
    // The file this is: the one it was, else the removed one at its path
    const was = c.was ?? (at !== undefined && gone.has(at) ? at : undefined);
    const inPlace = was !== undefined && entries[was].path === path;
    if (inPlace) {
      const e = entries[was];
      deleted.delete(was);
      if ("ref" in c.content && c.content.ref === was) continue;
      look(was);
      if (e.at.kind === "file") {
        if (!(await put({ scope: e.at.scope, path: e.at.path }, path, c.content))) continue;
        versions++;
      } else {
        const held = await hold(e.at.title, c.content);
        if ("reason" in held) {
          no(path, held.reason);
          continue;
        }
        if ("file" in held) {
          // An image, font, PDF or audio document from before: its file now
          const place = isBase64Title(e.at.title) ? filePlace(path) : null;
          if (!place || "reason" in place) {
            no(path, `${held.why}, so it can't be this document's content: write it to another path`);
            continue;
          }
          remove(was);
          if (!(await put(place, path, c.content))) continue;
          versions++;
          report.changed.push(path);
          continue;
        }
        plan.docs.write.push({ id: e.at.id, content: held.doc });
        lands.push([e.at.title, held.size, path]);
        bytes += held.size;
        versions++;
        older(e as Doc);
      }
      report.changed.push(path);
      continue;
    }

    // ---------- A path it wasn't at: moved, copied or new ----------
    const title = newTitleError(path);
    if (path.startsWith(OTHER) || (title && path.split("/").some((s) => s.trim() !== s || !s))) {
      no(path, title || "this can't be a path");
      continue;
    }
    if (/^apps\/[^/]+\/production\//.test(path)) {
      no(path, "a live app's files are its own data, not changed from here: copyFile puts one there");
      continue;
    }
    const preview = /^apps\/[^/]+\/preview\/./.test(path);
    const src = "ref" in c.content ? entries[c.content.ref] : null;
    const moving = was !== undefined ? entries[was] : null;
    // What was at this path and isn't moved elsewhere: to the trash
    const over = at !== undefined && gone.has(at) ? at : undefined;
    const taken = (ref: number | undefined) => ref !== undefined && ref !== was && ref !== over && !gone.has(ref) && !movedAway.has(ref);

    let held: Held | null = null;
    if (!preview && !(src?.at.kind === "file" && !path.startsWith("apps/"))) {
      held = title ? { reason: title } : await hold(path, c.content);
      if ("reason" in held) {
        no(path, held.reason);
        continue;
      }
    }
    if (held && "doc" in held) {
      if (taken(docRef.get(path))) {
        no(path, `a document with this name is shown as ${entries[docRef.get(path)!].path}: move or delete that one first`);
        continue;
      }
      if (!docRef.has(path)) expect.free.push(path);
      if (moving?.at.kind === "document") {
        look(was!);
        older(moving as Doc);
        plan.docs.move.push({ id: moving.at.id, title: path });
        leaves.push(moving.at.title);
        if (!("doc" in held.doc) || held.doc.doc !== moving.at.id) {
          plan.docs.write.push({ id: moving.at.id, content: held.doc });
          bytes += held.size;
          versions++;
        }
      } else {
        if (moving) remove(was!);
        plan.docs.add.push({ id: crypto.randomUUID(), title: path, content: held.doc });
        bytes += held.size;
      }
      lands.push([path, held.size, path]);
    } else {
      const place = filePlace(path);
      if ("reason" in place) {
        no(path, held ? `${held.why}; ${place.reason}` : place.reason);
        continue;
      }
      const there = fileRef.get(fileKey(ctx.companyId, place));
      if (taken(there)) {
        no(path, `a file with this name is shown as ${entries[there!].path}: move or delete that one first`);
        continue;
      }
      if (moving?.at.kind === "file" && "ref" in c.content && c.content.ref === was) {
        if (place.scope.kind === "company" && place.path.startsWith("apps/") && moving.size > MAX_IMAGE_BYTES) {
          no(path, `${Math.round(moving.size / 1024)} KB: a file in an app's folder can be at most ${Math.round(MAX_IMAGE_BYTES / 1024)} KB`);
          continue;
        }
        look(was!);
        plan.files.move.push({ from: { scope: moving.at.scope, path: moving.at.path }, to: place });
        fileBytes += moving.size;
      } else {
        if (moving) {
          remove(was!);
          if (moving.at.kind === "document") leaves.push(moving.at.title);
        }
        if (!(await put(place, path, c.content))) continue;
      }
    }
    if (over !== undefined) {
      deleted.delete(over);
      remove(over);
      versions++;
      const o = entries[over].at;
      if (o.kind === "document" && !(held && "doc" in held)) leaves.push(o.title);
    }
    if (moving) report.moved.push({ from: moving.path, to: path });
    else report.created.push(path);
  }

  for (const ref of deleted) {
    const e = entries[ref];
    remove(ref);
    if (e.at.kind === "document") leaves.push(e.at.title);
    report.deleted.push(e.path);
  }
  report.deleted.sort();

  for (const t of leaves) resize(t, null, t);
  for (const [t, n, p] of lands) resize(t, n, p);
  for (const [folder, f] of folders) {
    const limit = appFolderLimit(`${folder}/x`)!;
    const sum = (m: Map<string, number>) => [...m.values()].reduce((n, b) => n + b, 0);
    const [b, a] = [sum(f.before), sum(f.after)];
    if (f.after.size > limit.maxFiles && f.after.size > f.before.size) no(f.path, `${folder}/ would have ${f.after.size} files; an app can have at most ${limit.maxFiles}`);
    else if (a > limit.maxBytes && a > b) no(f.path, `${folder}/ would be ${Math.round(a / 1024)} KB; the limit is ${Math.round(limit.maxBytes / MB)} MB`);
  }
  const docs = new Set([...plan.docs.remove, ...plan.docs.write.map((w) => w.id), ...plan.docs.move.map((m) => m.id), ...plan.docs.add.map((d) => d.id)]).size;
  const steps = plan.files.remove.length + plan.files.move.length + plan.files.put.length;
  if (docs > MAX_CHANGES) no("(all)", `it changes ${docs} documents; one command can change ${MAX_CHANGES}: do it in parts`);
  if (steps > MAX_FILE_STEPS) no("(all)", `it changes ${steps} stored files; one command can change ${MAX_FILE_STEPS}: do it in parts`);
  // (one larger file goes on its own: R2 copies it, copy-object.ts)
  if (steps > 1 && fileBytes > MAX_FILE_STEP_BYTES) no("(all)", `it moves or copies ${sizeText(fileBytes)} of stored files; one command can do ${MAX_FILE_STEP_BYTES / MB} MB: do it in parts`);
  return { plan, report, refused, versions, bytes, olderCopies };
}

/** The shown path of a place (for tests and messages) */
export const placeShown = (f: FilePlace) => fileShown(f.scope, f.path);
