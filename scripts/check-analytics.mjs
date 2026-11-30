// Analytics checks (no Cloudflare needed): node scripts/check-analytics.mjs
// Bundles scripts/analytics-test.ts (classification, aggregation, caps,
// retention, the one-time move of the old website numbers) and runs it with
// Node's built-in SQLite standing in for the Durable Object's.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "op-analytics-"));
try {
  await build({
    entryPoints: [join(root, "scripts/analytics-test.ts")],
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
