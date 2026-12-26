// What changes many of a company's files in steps (a bash command, its undo)
// or takes a stored file away (deleteFile), one after the other: between the
// steps another one would see, or move, half of it. In the memory of the
// company's object. What an app or an upload writes meanwhile isn't held up:
// save.ts looks for that. The same for one stored file, one path, /sign.

/** Each waits this long for the one before it */
const QUEUE_MS = 20_000;
/** What to say after that */
export const STILL_RUNNING = "Another command is still running for this company. Nothing was done: try again in a moment.";

/** The same for one file or path */
export const FILE_BUSY = "The file is busy: something else is moving or storing it. Nothing was done to it: try again in a minute.";

const queues = new Map<string, Promise<unknown>>();

/** Run `work` after what runs for this key (a company, a stored file, a
 *  path); null when that takes too long: then `work` never runs, and
 *  whoever comes next still waits for the one that does. Not from within
 *  `work`: it would wait for itself. */
export async function oneAtATime<T>(key: string, work: () => Promise<T>, waitMs = QUEUE_MS): Promise<T | null> {
  const before = queues.get(key) ?? Promise.resolve();
  let open!: () => void;
  const mine = new Promise<void>((r) => (open = r));
  const tail = before.then(() => mine);
  queues.set(key, tail);
  void tail.then(() => queues.get(key) === tail && queues.delete(key));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await Promise.race([before.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), waitMs)))]);
    return first ? await work() : null;
  } finally {
    clearTimeout(timer);
    open();
  }
}

/** As after a restart of the object (the tests) */
export const forgetRunning = () => queues.clear();
