// Checks for app scripts (no Cloudflare needed): node scripts/check-app-scripts.mjs
// Bundles scripts/app-scripts-test.ts (SQL and JS scripts, rollback, preview
// first by hash, run records, restore points and the founder restore) and
// runs it with Node's built-in SQLite standing in for the Durable Objects'
// and a fake Worker Loader that imports the generated modules
// (scripts/app-fakes.ts).
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-app-scripts-"));
try {
  await build({
    entryPoints: [join(root, "scripts/app-scripts-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash"],
    // apps.ts needs the Workers runtime only for its classes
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
