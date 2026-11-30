// Checks for deleting the old website documents (no Cloudflare needed):
// node scripts/check-site-cleanup.mjs
// Bundles scripts/site-cleanup-test.ts (the document rule, the skip
// conditions, dry run by default, idempotence, and the admin write guard)
// and runs it with Node's built-in SQLite standing in for the Durable
// Object's.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external: its
// Node build has native optional parts; apps.ts reaches it via bash-sandbox.ts)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-site-cleanup-"));
try {
  await build({
    entryPoints: [join(root, "scripts/site-cleanup-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash"],
    // site-migration.ts imports apps.ts, which needs the Workers runtime only
    // for its classes: a stub is enough here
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
