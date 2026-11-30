// Checks for files in R2 (no Cloudflare needed): node scripts/check-files.mjs
// Bundles scripts/files-test.ts (path rules, prefix isolation, quota and
// daily caps, env.FILES of worker apps, the AI's files API through the real
// bash and guard, the founder's routes, cleanup) and runs it with an
// in-memory R2 and Node's built-in SQLite standing in for D1 and the
// Durable Object's.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external: its
// Node build has native optional parts)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-files-"));
try {
  await build({
    entryPoints: [join(root, "scripts/files-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash"],
    // apps.ts and app-files.ts need the Workers runtime only for their classes
    plugins: [
      {
        name: "cloudflare-workers-stub",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}\nexport class DurableObject {}\n", loader: "js" }));
        }
      }
    ]
  });
  await import(pathToFileURL(join(dir, "out.mjs")).href);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
