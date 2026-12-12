// Is the runtime of app-runtime.ts the one that was frozen? Production has
// only the frozen files (runtimes/index.ts), so a change that isn't frozen
// would not be in it. Wrangler runs this before each production build
// (wrangler.json, env prod), which stops when it fails; check:app-runtimes
// uses the same cases.
//   node scripts/runtime-frozen.mjs
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KV = "__KV", D1 = "__D1", QUEUE = "__Queue";
/** wrapperSource options that reach every branch of the wrapper */
export const OPTION_CASES = [
  { soft: 1, hard: 2, classes: [], appClass: false },
  { soft: 100_000, hard: 300_000, classes: ["App"], appClass: true },
  { soft: 100_000, hard: 300_000, classes: ["App", "Room"], appClass: true, scriptPath: "scripts/s.js", entry: "__openpolsia/index.js" },
  { soft: 5, hard: 6, classes: ["Counter", "default", "Main", "bad-name"], appClass: false, aliases: { COUNTER: "Counter", OBJECTS: "Counter", X: "Missing" } },
  { soft: 5, hard: 6, classes: ["Counter", KV], appClass: false, kv: ["CACHE", "FILES", "COUNTER"], aliases: { COUNTER: "Counter" } },
  { soft: 5, hard: 6, classes: ["Counter", KV, D1], appClass: false, kv: ["CACHE"], d1: ["DB", "FILES", "CACHE", "COUNTER"], aliases: { COUNTER: "Counter" } },
  { soft: 5, hard: 6, classes: [], appClass: false, r2: { FILES: "my-bucket", MEDIA: "media", BAD: "No_Caps" } },
  {
    soft: 5,
    hard: 6,
    classes: [QUEUE, KV],
    appClass: false,
    kv: ["LOG"],
    queues: { producers: { JOBS: { queue: "jobs", delay: 30 }, LOG: { queue: "x" } }, consumers: { jobs: { batchSize: 3, timeout: 2, retries: 2, dlq: "jobs-dlq" } } }
  },
  { soft: 5, hard: 6, classes: [], appClass: false, caches: true, cache: true },
  { soft: 5, hard: 6, classes: ["App"], appClass: true, caches: true }
];
export const FILE_CASES = [{}, { "index.html": "<h1>Hi \"there\" ${x} `y`</h1>", "style.css": "a{}", "data/x.json": '{"a":1}' }];

/** Why `source` (app-runtime.ts as it is) isn't the frozen runtime of its
 *  version, or null when it is */
export function notFrozen(source, frozen) {
  const id = source.RUNTIME_VERSION;
  const newest = Object.keys(frozen).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
  if (!frozen[id]) return `${id} isn't frozen yet: run npm run runtime:freeze and commit it.`;
  if (id !== newest) return `app-runtime.ts builds ${id}, but the newest frozen runtime is ${newest}.`;
  const differs =
    OPTION_CASES.some((o) => source.wrapperSource(o) !== frozen[id].wrapperSource(o)) ||
    FILE_CASES.some((f) => source.runtimeModuleSource(f) !== frozen[id].runtimeModuleSource(f)) ||
    source.cachesModuleSource() !== frozen[id].cachesModuleSource();
  return differs ? `app-runtime.ts changed what ends up in the sandbox, but its version is still ${id}, which is frozen. Bump RUNTIME_VERSION, then npm run runtime:freeze.` : null;
}

async function main() {
  const hosting = join(dirname(fileURLToPath(import.meta.url)), "../src/capabilities/hosting");
  const out = await build({
    stdin: { contents: `export * as source from "./app-runtime"; export { FROZEN, FROZEN_SHA256 } from "./runtimes/index";`, resolveDir: hosting, loader: "ts" },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "error"
  });
  const { source, FROZEN, FROZEN_SHA256 } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].contents).toString("base64"));
  const edited = Object.keys(FROZEN).find((id) => createHash("sha256").update(readFileSync(join(hosting, `runtimes/${id}.js`))).digest("hex") !== FROZEN_SHA256[id]);
  const why = edited ? `runtimes/${edited}.js was edited: a frozen runtime never changes.` : notFrozen(source, FROZEN);
  if (why) {
    console.error("The app runtime isn't ready for production. " + why);
    process.exit(1);
  }
  console.log(`The app runtime ${source.RUNTIME_VERSION} is frozen as app-runtime.ts builds it.`);
}
// (Only as itself, not bundled in a test)
if (process.argv[1]?.endsWith("runtime-frozen.mjs")) await main();
