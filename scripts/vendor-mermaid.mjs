// Puts Mermaid's browser build in static/mermaid/: node scripts/vendor-mermaid.mjs <version>
// The repo pages draw ```mermaid blocks with it (public/repo-mermaid.js.txt),
// served from our own origin (/repo/-/mermaid-<version>.min.js, a Workers
// static asset: never in the Worker's bundle, never from a CDN). This
// downloads the npm package, checks it against the registry's integrity,
// copies dist/mermaid.min.js and the licence, and prints the sha384 to put
// in MERMAID (src/capabilities/git/pages/repos-host.ts); the check
// repo-diagrams fails until the two agree. Delete the old version's file
// by its full path yourself.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || "")) {
  console.error("usage: node scripts/vendor-mermaid.mjs <version>, e.g. 12.4.1 (an exact release)");
  process.exit(1);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "mermaid-"));
const npm = (args) => execFileSync("npm", args, { cwd: work, encoding: "utf8" }).trim();
const want = npm(["view", `mermaid@${version}`, "dist.integrity"]);
const tgz = join(work, npm(["pack", `mermaid@${version}`, "--silent"]).split("\n").pop());
const [alg, b64] = want.split("-");
const got = createHash(alg).update(readFileSync(tgz)).digest("base64");
if (got !== b64) {
  console.error(`mermaid@${version}: the package isn't what the registry lists (${want})`);
  process.exit(1);
}
execFileSync("tar", ["-xzf", tgz, "-C", work]);
const out = join(root, "static", "mermaid");
mkdirSync(out, { recursive: true });
const file = `mermaid-${version}.min.js`;
copyFileSync(join(work, "package", "dist", "mermaid.min.js"), join(out, file));
copyFileSync(join(work, "package", "LICENSE"), join(out, "LICENSE"));
const sri = "sha384-" + createHash("sha384").update(readFileSync(join(out, file))).digest("base64");
console.log(`static/mermaid/${file} (${Math.round(readFileSync(join(out, file)).length / 1024)} KB, package ${want})\nMERMAID: { version: "${version}", integrity: "${sri}" }`);
