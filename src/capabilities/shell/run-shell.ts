// Runs one command in the shell's isolate (packages/shell, bundled into
// shell-worker.txt), loaded with the Worker Loader as apps are: no network,
// no bindings, no secrets, and its own CPU and memory limits. The company's
// object only waits, and answers when the shell asks for a file's content.
// A command that hangs is left behind after WALL_MS: the next one gets a
// new isolate.
import type { Env } from "../../platform/types";
import type { AppLoader } from "../hosting/app-serve";
import source from "./shell-worker.txt";
import { SHELL_SHA256 } from "./shell-version";
import type { ShellInput, ShellOutcome, ShellReader } from "./shell-types";

export const SHELL_LIMITS = { cpuMs: 10_000, subRequests: 1_000 };
/** A command's time, as the shell itself keeps it (between its steps) */
export const COMMAND_MS = 20_000;
/** What the company's object waits at most */
const WALL_MS = 30_000;
/** A command waits this long for the one before it */
const QUEUE_MS = 20_000;

/** Counts up when an isolate stopped or hung */
const generations = new Map<string, number>();

export class ShellStopped extends Error {}

export async function runInShell(env: Env | undefined, companyId: string, input: Omit<ShellInput, "timeMs">, reader: ShellReader, wallMs = WALL_MS): Promise<ShellOutcome> {
  const loader = (env as { LOADER?: AppLoader } | undefined)?.LOADER;
  if (!loader) throw new ShellStopped("bash isn't available here");
  const generation = generations.get(companyId) || 0;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const shell = loader
      .get(`bash:${SHELL_SHA256.slice(0, 16)}:${companyId}:${generation}`, () => ({
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        mainModule: "shell.js",
        modules: { "shell.js": { js: source } },
        env: {},
        globalOutbound: null,
        limits: SHELL_LIMITS
      }))
      .getEntrypoint("Shell", { limits: SHELL_LIMITS }) as unknown as { run(input: ShellInput, reader: ShellReader): Promise<ShellOutcome> };
    const run = shell.run({ ...input, timeMs: COMMAND_MS }, async (refs) => {
      // Left behind: it reads nothing more
      if (ended) throw new Error("the command was stopped");
      return reader(refs);
    });
    run.catch(() => {});
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ShellStopped(`it ran longer than ${wallMs / 1000} seconds`)), wallMs);
      })
    ]);
  } catch (e) {
    generations.set(companyId, generation + 1);
    if (e instanceof ShellStopped) throw e;
    const message = String((e as Error)?.message || e);
    console.error("bash: the shell stopped", message.slice(0, 200));
    throw new ShellStopped(/cpu/i.test(message) ? "it used too much CPU time" : /memory/i.test(message) ? "it used too much memory" : "the shell stopped (too much memory or CPU time)");
  } finally {
    ended = true;
    clearTimeout(timer);
  }
}

// ---------- One at a time ----------

const queues = new Map<string, Promise<unknown>>();

/** Run `work` after the company's earlier commands; null when that takes
 *  too long. */
export async function oneAtATime<T>(companyId: string, work: () => Promise<T>, waitMs = QUEUE_MS): Promise<T | null> {
  const before = queues.get(companyId) ?? Promise.resolve();
  let open!: () => void;
  const mine = new Promise<void>((r) => (open = r));
  const tail = before.then(() => mine);
  queues.set(companyId, tail);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await Promise.race([before.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), waitMs)))]);
    return first ? await work() : null;
  } finally {
    clearTimeout(timer);
    open();
    if (queues.get(companyId) === tail) queues.delete(companyId);
  }
}
