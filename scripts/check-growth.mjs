// Growth routine checks (no Cloudflare needed): node scripts/check-growth.mjs
// Bundles scripts/growth-test.ts (when the weekly growth routine is added
// and scheduled, the free-plan skip, its procedure and run context, ?ref=
// sources) and runs it with Node's built-in SQLite standing in for the
// Durable Object's.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// The test reads src/company-do.ts from here (the bundle runs elsewhere)
process.env.OP_ROOT = root;
const dir = mkdtempSync(join(tmpdir(), "op-growth-"));
try {
  await build({
    entryPoints: [join(root, "scripts/growth-test.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: join(dir, "out.mjs"),
    logLevel: "error"
  });
  await import(pathToFileURL(join(dir, "out.mjs")).href);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
