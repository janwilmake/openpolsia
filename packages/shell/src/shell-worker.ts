// The shell's isolate: just-bash over the company's files. It runs in a
// Worker of its own (run-shell.ts loads it), with no network, no bindings
// and no secrets, so a command that hangs or fills its memory stops there
// and not in the company's object. It changes nothing itself: it answers
// what the command printed and how the tree differs (ShellOutcome).
//
// Bundled with just-bash into shell-worker.txt by scripts/build-shell.mjs.
import { WorkerEntrypoint } from "cloudflare:workers";
import { Bash, defineCommand, getCommandNames, InMemoryFs, MountableFs, type CommandName, type BashOptions } from "just-bash/browser";
import { CompanyFs, MAX_WRITTEN_BYTES } from "./shell-fs";
import { ROOT, type ShellInput, type ShellOutcome, type ShellReader } from "../../../src/capabilities/shell/shell-types";

const MB = 1024 * 1024;

/** just-bash's "hardened" limits, with room for a company of thousands of
 *  files (its work units count every file seen) */
const LIMITS: NonNullable<BashOptions["executionLimits"]> = {
  maxCommandCount: 20_000,
  maxLoopIterations: 20_000,
  // A line of a file each (awk: and all its loops together, build-shell.mjs)
  maxAwkIterations: 1_000_000,
  maxJqIterations: 200_000,
  maxWorkUnits: 2_000_000,
  maxTraversalWork: 500_000,
  maxGlobOperations: 500_000,
  maxInputBytes: 64 * MB,
  maxArchiveBytes: MAX_WRITTEN_BYTES,
  maxArchiveEntryBytes: MAX_WRITTEN_BYTES,
  maxArchiveEntries: 5_000,
  maxFileSystemBytes: 32 * MB
};

/** Not here: other languages, the network, and what just-bash's bundle for
 *  workers leaves out ("not available in browser environments") */
const NOT_HERE = ["python3", "python", "js-exec", "node", "sqlite3", "curl", "html-to-markdown", "tar", "yq", "xan"];
const COMMANDS = getCommandNames().filter((c) => !NOT_HERE.includes(c)) as CommandName[];

/** Set by just-bash's own errors for a limit and for its deadline, and the
 *  count of awk's loops (build-shell.mjs adds them): an exit code alone
 *  doesn't tell a limit from a command's failure, and a pipe hides it */
const limits = globalThis as unknown as { __shellLimit?: string; __shellLate?: boolean; __shellLoops?: number };

/** cp and mv to a folder that isn't there, written with a "/" at the end:
 *  the folder is made. The company's files have no empty folders, so one
 *  made by an earlier command is gone by now. */
const intoFolder = (name: "cp" | "mv") =>
  defineCommand(name, async (args, ctx) => {
    const to = args[args.length - 1] ?? "";
    if (args.length > 1 && to.endsWith("/")) {
      const path = ctx.fs.resolvePath(ctx.cwd, to);
      if (path.startsWith(ROOT + "/") && !(await ctx.fs.exists(path))) await ctx.fs.mkdir(path, { recursive: true }).catch(() => {});
    }
    return ctx.origCommand!(args);
  });

/** diff's work grows with the square of the lines that differ, with no limit
 *  of its own: files with more than this many between their first and last
 *  difference are refused */
const MAX_DIFF_LINES = 8_000;
const diff = defineCommand("diff", async (args, ctx) => {
  const texts: string[][] = [];
  for (const a of args) {
    if (a.startsWith("-") && a !== "-") continue;
    const text = a === "-" ? String(ctx.stdin ?? "") : await ctx.fs.readFile(ctx.fs.resolvePath(ctx.cwd, a)).catch(() => null);
    if (text !== null) texts.push(text.split("\n"));
  }
  if (texts.length === 2) {
    const [a, b] = texts;
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    if (a.length + b.length - 2 * (start + end) > MAX_DIFF_LINES) return { stdout: "", stderr: "diff: too many lines differ to compare here\n", exitCode: 2 };
  }
  return ctx.origCommand!(args);
});

/** printf and echo -e with a byte above 127 (\\377, \\xff): just-bash makes
 *  a character of it, so it would be stored as two bytes. Given the
 *  arguments as bytes, what comes out is the bytes. */
const HIGH_BYTE = /\\(?:0?[2-3][0-7]{2}|x[89a-fA-F][0-9a-fA-F])/;
const asBytes = (s: string) => Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join("");
const byteEscapes = (name: "printf" | "echo") =>
  defineCommand(name, async (args, ctx) => {
    const high = args.some((a) => HIGH_BYTE.test(a)) && !args.some((a) => /\\[uU]/.test(a)) && (name === "echo" ? /^-[nE]*e/.test(args[0] ?? "") : args[0] !== "-v");
    if (!high) return ctx.origCommand!(args);
    return { ...(await ctx.origCommand!(args.map(asBytes))), stdoutKind: "bytes" as const };
  });

export async function runShell(input: ShellInput, reader: ShellReader): Promise<ShellOutcome> {
  const files = new CompanyFs(input.entries, reader);
  const base = new InMemoryFs({}, { maxTotalBytes: LIMITS.maxFileSystemBytes });
  base.mkdirSync("/tmp");
  const bash = new Bash({
    fs: new MountableFs({ base, mounts: [{ mountPoint: ROOT, filesystem: files }] }),
    cwd: ROOT,
    env: { HOME: ROOT, TMPDIR: "/tmp", LANG: "C.UTF-8" },
    commands: COMMANDS,
    customCommands: [intoFolder("cp"), intoFolder("mv"), byteEscapes("printf"), byteEscapes("echo"), diff],
    executionLimitProfile: "hardened",
    executionLimits: { ...LIMITS, maxExecutionTimeMs: input.timeMs },
    defenseInDepth: false
  });
  limits.__shellLimit = limits.__shellLate = limits.__shellLoops = undefined;
  const late = new AbortController();
  const began = Date.now();
  const timer = setTimeout(() => {
    limits.__shellLate = true;
    late.abort();
  }, input.timeMs);
  let out: { stdout: string; stderr: string; exitCode: number };
  try {
    out = await bash.exec(input.command, { rawScript: true, signal: late.signal });
  } catch (e) {
    out = { stdout: "", stderr: `bash: ${String((e as Error)?.message || e).slice(0, 500)}\n`, exitCode: 1 };
    // (>> to a file that couldn't be read ends it too: notRead tells that)
    if (!files.notRead.size) limits.__shellLimit ??= "the shell itself failed";
  } finally {
    clearTimeout(timer);
  }
  // just-bash's deadline is the same one, and may be first. Where it stopped
  // only a subshell or one side of a pipe, the command went on or ended well
  const stopped = limits.__shellLate || Date.now() - began >= input.timeMs ? `it ran longer than ${input.timeMs / 1000} seconds` : (files.stopped ?? limits.__shellLimit);
  return {
    stdout: out.stdout,
    // (just-bash's words for what its bundle for workers leaves out)
    stderr: out.stderr.replace(/: command not available in browser environments\. Exclude .*$/gm, ": command not found"),
    exitCode: out.exitCode,
    ...(stopped ? { stopped, changes: [], gone: [], emptyFolders: [] } : files.outcome()),
    used: [...files.used],
    garbled: stopped ? [] : files.garbled(),
    notRead: [...files.notRead].slice(0, 100).map(([path, reason]) => ({ path, reason }))
  };
}

export class Shell extends WorkerEntrypoint {
  run(input: ShellInput, reader: ShellReader): Promise<ShellOutcome> {
    return runShell(input, reader);
  }
}

export default {
  fetch: () => new Response("Not found", { status: 404 })
};
