// Checks for the repos host (no Cloudflare needed): node scripts/check-repos.mjs
// Bundles scripts/repos-host-test.ts (host parsing, private repos hidden,
// the clone proxy allowing only upload-pack, owner sign-in, escaping, what
// the AI is told) and runs it with Node's built-in SQLite standing in for
// the Durable Object's and for D1.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "op-repos-"));
try {
  await build({
    entryPoints: [join(root, "scripts/repos-host-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    // apps.ts (for parseAppHost) needs the Workers runtime only for its classes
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
