// Checks for waking companies when a plan becomes active (no Cloudflare or
// Stripe account needed): node scripts/check-plan-wake.mjs
// Bundles scripts/plan-wake-test.ts (planActive and the Stripe webhook with
// a test signature) and runs it with Node's built-in SQLite standing in for
// D1 and a fake Durable Object namespace.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds its packages (just-bash and
// stripe stay external: Node loads them as they are)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-plan-wake-"));
process.env.OP_ROOT = root;
try {
  await build({
    entryPoints: [join(root, "scripts/plan-wake-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error",
    external: ["just-bash", "stripe"],
    // Some bundled CommonJS packages (the AI SDK's) require Node built-ins
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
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
