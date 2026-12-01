// Own-domain checks (no Cloudflare needed): node scripts/check-domains.mjs
// Bundles scripts/domain-flow-test.ts (connect, the bare domain with www,
// the domain page, Connect with Cloudflare with stubbed Cloudflare: replace,
// keep, read-only Worker records and the guided step for them (the page's
// check and its own Try again, "Find the Worker" with the read-only scope,
// never a write to the Workers API), Try again, Cloudflare's own words, the
// ownership-proof attack, emails and release, the ticks of a new address
// (each on its own and all together, one Connect with Cloudflare for all of
// them, email included), "*" (its record, the TXT proof, the AI's
// assignDomain, and no other company using a domain with it) and runs it with Node's
// built-in SQLite as D1. DNS is real (DNS-over-HTTPS), so it needs internet.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds just-bash (kept external: its
// Node build has native optional parts; apps.ts reaches it via bash-sandbox.ts)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-domains-"));
process.chdir(root); // the test reads migrations/
try {
  await build({
    entryPoints: [join(root, "scripts/domain-flow-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash"],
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
