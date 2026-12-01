// Checks for the chat's stored turns (no Cloudflare or AI provider needed):
// node scripts/check-chat.mjs
// Bundles scripts/chat-test.ts (what a streamed chat turn and a task run
// store: every text part in order, one row per tool call and per result
// with its call id, nothing left "streaming" after an error, the reply that
// is emailed) and runs it with Node's built-in SQLite standing in for D1
// and the Durable Object's, and a mock model; and scripts/chat-queue-test.ts
// (the founder's email queue and its turn's place in the chat, on the real
// CompanyDO methods).
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside node_modules, so the bundle finds its packages (just-bash and
// stripe stay external: Node loads them as they are)
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-chat-"));
let failed = false;
try {
  // Each test file in its own process (each ends with process.exit)
  for (const name of ["chat-test", "chat-queue-test"]) {
    const out = join(dir, name + ".mjs");
    await build({
      entryPoints: [join(root, `scripts/${name}.ts`)],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: out,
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
            b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: "export class WorkerEntrypoint {}\nexport class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n",
              loader: "js"
            }));
          }
        }
      ]
    });
    const r = spawnSync(process.execPath, [out], { stdio: "inherit", env: { ...process.env, OP_ROOT: root } });
    if (r.status !== 0) failed = true;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
