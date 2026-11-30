// Own-domain checks (no Cloudflare needed): node scripts/check-domains.mjs
// Bundles scripts/domain-flow-test.ts (connect, the bare domain with www,
// the domain page, Connect with Cloudflare with stubbed Cloudflare: replace,
// keep, read-only Worker records, Try again, Cloudflare's own words, the
// ownership-proof attack, emails and release) and runs it with Node's
// built-in SQLite as D1. DNS is real (DNS-over-HTTPS), so it needs internet.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "op-domains-"));
process.chdir(root); // the test reads migrations/
try {
  await build({
    entryPoints: [join(root, "scripts/domain-flow-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    // apps.ts needs the Workers runtime only for its classes: a stub is enough here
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
