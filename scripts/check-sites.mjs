// Checks for company content on openpolsia.app (no Cloudflare needed): node
// scripts/check-sites.mjs. Bundles scripts/sites-domain-test.ts (the real
// worker with a fake D1: company hosts on openpolsia.com answer 404, the
// platform hosts still work, openpolsia.app serves companies and its bare
// name goes to openpolsia.com; company email on openpolsia.app only; slugs
// as host name labels and migration 0037, on Node's built-in SQLite).
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-sites-"));
process.chdir(root); // the test reads migrations/
try {
  await build({
    entryPoints: [join(root, "scripts/sites-domain-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash"],
    // The worker imports the public pages as text (src/html.d.ts)
    loader: { ".html": "text" },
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
