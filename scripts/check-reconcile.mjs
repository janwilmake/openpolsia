// Checks for reconciliation with Cloudflare's own numbers (no Cloudflare
// needed): node scripts/check-reconcile.mjs. Bundles scripts/reconcile-test.ts
// (mapping object ids to companies, complete days, drift and flags, the
// budget counting the higher of ours and Cloudflare's, the RECONCILE_OK gate,
// runs against a fake GraphQL server) and runs it with Node's built-in SQLite
// standing in for the Durable Objects' databases and D1, and the fakes of
// scripts/app-fakes.ts.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-reconcile-"));
try {
  await build({
    entryPoints: [join(root, "scripts/reconcile-test.ts")],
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
