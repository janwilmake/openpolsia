// Checks for email on own domains (no Resend, Cloudflare or internet
// needed): node scripts/check-mail-domain.mjs
// Bundles scripts/mail-domain-test.ts (state transitions, From / Reply-To,
// the webhook signature, recipient -> company, an existing MX never touched,
// the eval dry run, the idempotent webhook) and runs it with Node's built-in
// SQLite standing in for D1, and Resend, Cloudflare and DNS stubbed.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds its packages (just-bash and
// stripe stay external: Node loads them as they are)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-mail-domain-"));
process.env.OP_ROOT = root;
try {
  await build({
    entryPoints: [join(root, "scripts/mail-domain-test.ts")],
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
