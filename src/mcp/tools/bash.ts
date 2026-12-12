// bash and bashWrite: one shell command over the company's files
// (capabilities/shell/). bash only looks: what its command changed is told,
// not saved. bashWrite saves it.
//
//   tree.ts       the files as one tree, contents read when needed
//   run-shell.ts  the command, in an isolate of its own
//   plan.ts       what changed, by the rules of writeFile and the files
//   save.ts       all of it saved, or nothing; and the undo
//
// What bashWrite saves:
//
//   the command ended, whatever its exit code   what it did
//   a limit, the time or a crash stopped it     nothing
//   it couldn't read a file it asked for        nothing (what it wrote can lack
//                                               that file's content)
//   a text command garbled a file that isn't    nothing
//   UTF-8 text
//   one file can't be saved, or another call    nothing
//   changed one meanwhile
import { tool } from "ai";
import { z } from "zod/v4";
import { planChanges, type Planned } from "../../capabilities/shell/plan";
import { STILL_RUNNING, oneAtATime } from "../../capabilities/shell/queue";
import { COMMAND_MS, SHELL_LIMITS, ShellStopped, runInShell } from "../../capabilities/shell/run-shell";
import { agentMark, savePlan } from "../../capabilities/shell/save";
import { ROOT, type ShellOutcome } from "../../capabilities/shell/shell-types";
import { nameWithoutMarkers, wrapDocument } from "../../platform/cards";
import { MAX_READ_FILES, MAX_READ_FILE_BYTES, MAX_TREE_FILES, companyTree, readLog, treeReader, usedSources, type Tree } from "../../capabilities/shell/tree";
import { MCP_UPLOAD_BYTES_PER_DAY, MCP_VERSIONS_PER_DAY, capDay, releaseDailyAmount, reserveDailyAmount } from "../../platform/caps";
import { MCP_DOC_SOURCE, MEET_DOC_SOURCE, type NotSaved } from "../../platform/doc-store";
import { dailyLimit, isPaidCompany, payLifts } from "../../platform/paid-limits";
import { newDeleteBudget, spendDeletes } from "../../platform/trash";
import { oneLine, type ToolContext } from "./context";

const MAX_COMMAND = 100_000;
const MAX_LISTED = 50;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The start and the end of long output */
function shortened(s: string, head: number, tail: number): string {
  if (s.length <= head + tail) return s;
  let [a, b] = [head, s.length - tail];
  // Not inside a surrogate pair
  if (/[\ud800-\udbff]/.test(s[a - 1])) a--;
  if (/[\udc00-\udfff]/.test(s[b])) b++;
  return `${s.slice(0, a)}\n[... ${b - a} characters left out: use head, tail or grep ...]\n${s.slice(b)}`;
}

/** What a command printed; bytes that aren't text aren't shown */
function printed(s: string, head: number, tail: number, from: string | null): { text: string; left?: string | null } {
  if (!s) return { text: "" };
  if (s.includes("\0") || (s.match(/\ufffd/g)?.length ?? 0) > s.length / 20) return { text: `[${s.length} characters of binary data, not shown]` };
  const text = shortened(s, head, tail);
  return from ? wrapDocument(`files with text from outside (${from})`, text) : { text };
}

/** An answer with its file names as they may be shown (what was printed is
 *  done in printed()) */
function plainNames<T>(v: T): T {
  if (typeof v === "string") return nameWithoutMarkers(v) as T;
  if (Array.isArray(v)) return v.map(plainNames) as T;
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "stdout" || k === "stderr" ? x : plainNames(x)])) as T;
}

const listed = <T>(all: T[]): (T | string)[] => (all.length > MAX_LISTED ? [...all.slice(0, MAX_LISTED), `and ${all.length - MAX_LISTED} more`] : all);

/** The command's change in one line: for the trash, and no text of the command */
export function changeLine(r: Planned["report"]): string {
  const all = [...r.deleted.map((p) => `deleted ${p}`), ...r.moved.map((m) => `moved ${m.from} to ${m.to}`), ...r.changed.map((p) => `changed ${p}`), ...r.created.map((p) => `created ${p}`)];
  if (all.length === 1) return `bash ${oneLine(nameWithoutMarkers(all[0]), 240)}`;
  const n = [
    [r.deleted.length, "deleted"],
    [r.moved.length, "moved"],
    [r.changed.length, "changed"],
    [r.created.length, "created"]
  ] as const;
  return `bash: ${n.filter(([c]) => c).map(([c, w]) => `${c} ${w}`).join(", ")}`;
}

/** The same shell twice: `bash` only looks, `bashWrite` also saves. One
 *  command, one difference: what run() does with the changes at its end. */
export function bashTools(ctx: ToolContext) {
  const FILES = `The files are in ${ROOT}, where it starts: documents and stored files at the paths listFiles shows, e.g. "apps/site/index.html". An app's stored files are in apps/<app>/preview/; a live app's own data isn't here. `;
  const SHELL =
    "Each call is a new shell: the folder, variables and /tmp don't live on, so put steps that belong together in one command. " +
    `No network, no secrets, no python, node or git. At most ${COMMAND_MS / 1000} seconds, ${SHELL_LIMITS.cpuMs / 1000} of them computing, and ${MAX_READ_FILES} stored files read, each up to ${MAX_READ_FILE_BYTES / 1024 / 1024} MB (documents: all).`;
  const make = (save: boolean, description: string, example: string) =>
    tool({
      description,
      inputSchema: z.object({ command: z.string().describe(`The command or script, e.g. "${example}"`) }),
      execute: async ({ command }) => {
        if (ctx.mcp?.build) return { error: "Not with this connection: it works with listFiles, readFile, writeFile and editFile." };
        if (!command.trim()) return { error: "Give a command." };
        if (command.length > MAX_COMMAND) return { error: `A command can be at most ${MAX_COMMAND / 1000} KB: save long text with writeFile.` };
        const done = await oneAtATime(ctx.companyId, () => run(ctx, command, save));
        return done ? plainNames(done) : { error: STILL_RUNNING };
      }
    });
  return {
    bash: make(
      false,
      "Look through the company's files with a bash command: list, search, read, count and compare (ls, find, grep -rn, cat, head, awk, jq, diff, wc, pipes, loops). It saves nothing: a command that would change a file fails, and the answer names the file; bashWrite is the same shell that saves. Scratch files can go in /tmp. " +
        FILES +
        SHELL,
      "grep -rn --include='*.html' 'old name' ."
    ),
    bashWrite: make(
      true,
      "Change the company's files with a bash command, many at once: edit, move, copy, delete (sed -i, mv, cp, rm, >, tee, loops). To only look, use bash: the same shell, which saves nothing. " +
        FILES +
        "What the command changes is saved when it ends, all of it or nothing; the answer lists created, changed, moved, deleted and notSaved. restoreFromTrash with the answer's trashed id undoes the whole command at once (one that only made new files has no such id: rm them). A command that fails (exit code not 0) keeps what it did before that; one that is stopped by a limit, or couldn't read a file, changes nothing. Folders exist through their files: an empty one isn't kept. " +
        SHELL +
        " Changed app files are online after deployApp.",
      "grep -rl --include='*.html' 'old name' . | xargs sed -i 's/old name/new name/g'"
    )
  };
}

/** What a command would change, in words (bash) */
function wouldChange(tree: Tree, out: ShellOutcome): string[] {
  const at = new Set(out.changes.map((c) => c.path));
  const there = new Set(tree.entries.map((e) => e.path));
  return [
    ...out.gone.filter((ref) => !at.has(tree.entries[ref].path)).map((ref) => `delete ${tree.entries[ref].path}`),
    ...out.changes.map((c) => {
      const was = c.was === undefined ? undefined : tree.entries[c.was].path;
      if (was !== undefined && was !== c.path) return `move ${was} to ${c.path}`;
      return `${was !== undefined || there.has(c.path) ? "change" : "make"} ${c.path}`;
    }),
    ...out.emptyFolders.map((f) => `make the folder ${f}`)
  ];
}

/** One command. Without `save` it ends before anything is planned, taken from
 *  a limit or saved: savePlan, below that, is the only place that changes
 *  files. */
async function run(ctx: ToolContext, command: string, save: boolean): Promise<Record<string, unknown>> {
  const tree = await companyTree(ctx);
  const log = readLog();
  const reader = treeReader(ctx, tree, log);
  let out: ShellOutcome;
  try {
    out = await runInShell(ctx.env, ctx.companyId, { command, entries: tree.entries.map(({ path, size, mtime }) => ({ path, size, mtime })) }, reader);
  } catch (e) {
    if (e instanceof ShellStopped) return { error: `Nothing was saved: the command was stopped, ${e.message}. Do less in one command.` };
    throw e;
  }
  const from = usedSources(ctx, tree, out.used, (s) => (s === MCP_DOC_SOURCE ? "written by an outside agent (MCP)" : s === MEET_DOC_SOURCE ? "written from a call's transcript" : `downloaded from ${s}`));
  const stdout = printed(out.stdout, 22_000, 8_000, from);
  const stderr = printed(out.stderr, 3_000, 2_000, from);
  const left = [stdout.left, stderr.left && `${stderr.left} (in stderr)`].filter(Boolean).join("; ");
  const answer: Record<string, unknown> = {
    exitCode: out.exitCode,
    ...(left ? { leftOut: `Not shown here, but in the files: ${left}. Change such a file with bashWrite and sed -i: writing this text back would take them out.` } : {}),
    stdout: stdout.text,
    ...(out.stderr ? { stderr: stderr.text } : {}),
    ...(out.notRead.length ? { notRead: listed(out.notRead) } : {}),
    ...(tree.cut ? { filesNote: `Only the first ${MAX_TREE_FILES} stored files are here: listFiles pages through all.` } : {})
  };
  const nothing = (why: string, notSaved?: NotSaved[]) => ({ error: `Nothing was saved: ${why}`, ...(notSaved ? { notSaved: listed(notSaved) } : {}), ...answer });
  if (out.stopped) return nothing(`the command was stopped, ${out.stopped}. Do less in one command.`);
  if (!save) {
    const would = wouldChange(tree, out);
    if (!would.length) return answer;
    const more = would.length - 3;
    return { error: `Nothing was changed: bash only looks, and this command would ${would.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more` : ""}. bashWrite is the same shell that saves; scratch files can go in /tmp.`, wouldChange: listed(would), ...answer };
  }
  if (out.emptyFolders.length) answer.emptyFolders = { folders: listed(out.emptyFolders), note: "Not kept: a folder exists through its files. Writing to a path makes its folders." };
  if (!out.changes.length && !out.gone.length) return answer;
  if (out.notRead.length) {
    const [{ path, reason }, ...more] = out.notRead;
    return nothing(`the command couldn't read ${path} (${reason})${more.length ? ` and ${count(more.length, "other file")}` : ""}, so what it wrote can lack what is in there. Run it without ${more.length ? "those files" : "that file"}, e.g. in one folder or with grep --include='*.md'.`);
  }
  const inPlace = out.garbled.find((g) => !g.kept);
  if (inPlace) {
    const { path, of } = inPlace;
    return nothing(`${of} isn't UTF-8 text (an older export, or a binary file), and this command would garble its letters${path === of ? "" : ` in ${path}`}: sed, awk, grep, sort and tr can't keep them. cat, head, cut, cp, mv and >> can. To edit it, save it as UTF-8 first; or write to a new path and leave ${of} as it is.`);
  }

  const planned = await planChanges(ctx, tree, out, log, async (ref) => {
    const [r] = await reader([ref]);
    return "error" in r ? r.error : r.bytes;
  });
  const { plan, report, deletes, versions, bytes } = planned;
  // "can't save": the log ends there (mcp.ts errorSummary), before the name
  const cantSave = ({ path, reason }: NotSaved) => `${path === "(all)" ? "" : `can't save ${path}: `}${reason}.`;
  if (planned.refused.length) return nothing(cantSave(planned.refused[0]), planned.refused);
  const changes = report.created.length + report.changed.length + report.moved.length + report.deleted.length;
  if (!changes) return answer;

  // The limits of the other tools: taken now, given back when nothing is saved
  const budget = newDeleteBudget(ctx.sql, ctx.deleteBudgetId, ctx.deletesUnlocked);
  const back: (() => unknown)[] = [];
  const giveBack = () => Promise.all(back.map((b) => b()));
  for (const kind of ["documents", "files"] as const) {
    if (!deletes[kind]) continue;
    const over = spendDeletes(budget, kind, deletes[kind]);
    if (over) {
      await giveBack();
      return nothing(`it deletes ${count(deletes[kind], kind === "files" ? "stored file" : "document")}. ${over}`);
    }
    back.push(() => budget.give(kind, deletes[kind]));
  }
  const day = capDay();
  const reserve = async (key: string, amount: number, limit: number) => {
    if (!amount) return true;
    if (!(await reserveDailyAmount(ctx.db, key, amount, limit, day))) return false;
    back.push(() => releaseDailyAmount(ctx.db, key, amount, day));
    return true;
  };
  if (!(await reserve(`mcp_upload:${ctx.companyId}`, bytes, dailyLimit(MCP_UPLOAD_BYTES_PER_DAY, bytes > 0 && (await isPaidCompany(ctx.db, ctx.companyId)))))) {
    await giveBack();
    return nothing(`what is written and uploaded would pass ${MCP_UPLOAD_BYTES_PER_DAY / 1024 / 1024} MB today (UTC).${payLifts(ctx.mcp?.origin, ctx.mcp?.chatgpt)}`);
  }
  if (ctx.mcp && !(await reserve(`mcp_versions:${ctx.mcp.grantId}`, versions, MCP_VERSIONS_PER_DAY))) {
    await giveBack();
    return nothing(`earlier versions go to the trash, and this connection may keep ${MCP_VERSIONS_PER_DAY} a day (UTC). Try again tomorrow.`);
  }

  const saved = await savePlan(ctx, plan, { name: changeLine(report), by: ctx.mcp ? "mcp" : "ai", mark: agentMark(ctx) });
  if ("conflicts" in saved) {
    await giveBack();
    return nothing(`${cantSave(saved.conflicts[0])} Run it again on the files as they are now.`, saved.conflicts);
  }
  if ("error" in saved) {
    await giveBack();
    // (what couldn't be taken back is in the trash)
    ctx.onDataChange?.("trash");
    return nothing(saved.error);
  }
  const p = plan.docs;
  if (p.remove.length + p.move.length + p.write.length + p.add.length) ctx.onDataChange?.("document");
  if (plan.files.remove.length + plan.files.move.length + plan.files.put.length) ctx.onDataChange?.("files");
  if (saved.trashed) ctx.onDataChange?.("trash");
  const older = planned.olderCopies;
  const garbled = [...new Set(out.garbled.map((g) => g.path))];
  return {
    ...answer,
    ...(garbled.length ? { garbled: { files: listed(garbled), note: `Letters are lost in ${garbled.length === 1 ? "this file" : "these files"}: ${out.garbled[0].of}, which it was made of, isn't UTF-8 text (an older export, or a binary file), and sed, awk and grep can't keep that. ${out.garbled[0].of} is as it was: don't replace it with this. Save it as UTF-8 first, then run the command again.` } } : {}),
    ...(older.length ? { olderCopies: { ids: listed(older), note: `${older.length === 1 ? "An older document with the path of one of these" : `${older.length} older documents with the paths of these`} went to the trash too, or it would show up now; the undo brings ${older.length === 1 ? "it" : "them"} back.` } } : {}),
    ...Object.fromEntries(Object.entries(report).filter(([, list]) => list.length).map(([k, list]) => [k, listed(list as unknown[])])),
    ...(saved.trashed ? { trashed: [saved.trashed], undoNote: `restoreFromTrash {id: "${saved.trashed.id}"} undoes the command.` } : {})
  };
}

/** The kinds of files a log names; any other ending can be part of a name */
const KINDS = new Set("md txt csv json html htm css js mjs ts tsx jsx xml svg png jpg jpeg webp gif pdf docx xlsx pptx zip sql yml yaml toml sh".split(" "));

/** A bash call for the logs (mcp_call, the company's activity): how many
 *  files it changed, and which of those that were there. Of new ones only the
 *  kinds: their names can be text out of a file. Never the command or what it
 *  printed: they can hold a customer's details or a key. */
export function bashSummary(answer: unknown): { files: number; [k: string]: unknown } {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let files = 0;
  for (const k of ["deleted", "moved", "changed", "created"]) {
    if (!Array.isArray(a[k])) continue;
    const list = a[k] as (string | { from: string; to: string })[];
    const more = /^and (\d+) more$/.exec(String(list.at(-1)));
    const n = more ? list.length - 1 + Number(more[1]) : list.length;
    files += n;
    if (k === "created") {
      const kinds: Record<string, number> = {};
      for (const x of more ? list.slice(0, -1) : list) {
        const end = /\.([a-z]+)$/i.exec(String(x))?.[1].toLowerCase() ?? "";
        const kind = KINDS.has(end) ? end : "other";
        kinds[kind] = (kinds[kind] ?? 0) + 1;
      }
      out[k] = { ...(more ? { all: n } : {}), ...kinds };
    } else out[k] = list.slice(0, 3).map((x) => (typeof x === "string" ? x : x.from)).concat(n > 3 ? [`${n} in all`] : []);
  }
  return { files, ...out };
}
