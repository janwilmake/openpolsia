// Checks for payments through Stripe Connect (no Stripe, Cloudflare or
// internet needed): node scripts/check-stripe.mjs
// Bundles scripts/stripe-test.ts (keys and accounts, the API at
// stripe.openpolsia.com, webhooks to apps, the AI's $STRIPE_KEY) and runs it
// with a fake Stripe, Node's SQLite standing in for D1 and the company DO,
// and the fake Worker Loader of scripts/app-fakes.ts running real app code.
// The real stripe package (kept external) checks that signatures and the
// SDK work unchanged.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds its packages
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-stripe-"));
process.env.OP_ROOT = root;
try {
  await build({
    entryPoints: [join(root, "scripts/stripe-test.ts")],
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
