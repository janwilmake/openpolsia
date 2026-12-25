// What changes many of a company's files in steps (a bash command, its undo)
// or takes a stored file away (deleteFile), one after the other: between the
// steps another one would see, or move, half of it. In the memory of the
// company's object. What an app or an upload writes meanwhile isn't held up:
// save.ts looks for that.

/** Each waits this long for the one before it */
const QUEUE_MS = 20_000;
/** What to say after that */
export const STILL_RUNNING = "Another command is still running for this company. Nothing was done: try again in a moment.";

const queues = new Map<string, Promise<unknown>>();

/** Run `work` after what the company has running; null when that takes too
 *  long. Not from within `work`: it would wait for itself. */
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

/** Run `work` after what runs for this key (a stored file's, a path's, an
 *  upload's /sign), however long that takes. Not from within that. */
const turns = new Map<string, Promise<unknown>>();
export async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const mine = (turns.get(key) ?? Promise.resolve()).then(work);
  const settled = mine.catch(() => {});
  turns.set(key, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === settled) turns.delete(key);
  }
}

/** As after a restart of the object (the tests) */
export const forgetRunning = () => (queues.clear(), turns.clear());
