// Checks for the one-time export of the old website sign-ups (no Cloudflare
// needed): node scripts/check-old-signups.mjs
// Bundles scripts/old-signups-test.ts (CSV, one document or numbered parts,
// the tables dropped in the same transaction, dry run by default,
// idempotence, the routes) and runs it with Node's built-in SQLite standing
// in for the Durable Object's.
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "node_modules/.cache"), { recursive: true });
const dir = mkdtempSync(join(root, "node_modules/.cache/op-old-signups-"));
process.chdir(root); // the test reads src/worker.ts and src/admin.ts
try {
  await build({
    entryPoints: [join(root, "scripts/old-signups-test.ts")],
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
