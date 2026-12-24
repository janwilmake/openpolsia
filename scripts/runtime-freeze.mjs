// Freezes the app runtime that app-runtime.ts builds now (RUNTIME_VERSION):
//   npm run runtime:freeze              writes src/capabilities/hosting/runtimes/<id>.js
//   npm run runtime:freeze -- --retire r44 [r45 ...]   removes runtimes: their versions run on the current one
// The frozen file is app-runtime.ts's wrapperSource, runtimeModuleSource and
// cachesModuleSource bundled on their own (esbuild, not minified); app versions pinned to that
// runtime run exactly it. A frozen runtime is never written again: change
// the wrapper, bump RUNTIME_VERSION, freeze. The block between BEGIN FROZEN
// and END FROZEN in runtimes/index.ts (imports and SHA-256s) is rewritten
// here. The rules are at the top of app-runtime.ts.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hosting = join(root, "src/capabilities/hosting");
const dir = join(hosting, "runtimes");
const indexPath = join(dir, "index.ts");
const index = readFileSync(indexPath, "utf8");
const BLOCK = /\/\/ BEGIN FROZEN[^\n]*\n[\s\S]*?\/\/ END FROZEN\n/;
if (!BLOCK.test(index)) throw new Error("runtimes/index.ts has no BEGIN FROZEN ... END FROZEN block");

const hashes = Object.fromEntries([...index.match(BLOCK)[0].matchAll(/^\s+(r\d+): "([0-9a-f]{64})"/gm)].map((m) => [m[1], m[2]]));
const order = (ids) => ids.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function writeBlock() {
  const ids = order(Object.keys(hashes));
  const block = `// BEGIN FROZEN (scripts/runtime-freeze.mjs writes this block)
${ids.map((id) => `import * as ${id} from "./${id}.js";`).join("\n")}
export const FROZEN: Record<string, RuntimeBuild> = { ${ids.join(", ")} };
export const FROZEN_SHA256: Record<string, string> = {
${ids.map((id) => `  ${id}: "${hashes[id]}"`).join(",\n")}
};
// END FROZEN
`;
  writeFileSync(indexPath, index.replace(BLOCK, () => block));
}

const args = process.argv.slice(2);
if (args[0] === "--retire") {
  const ids = args.slice(1);
  const current = readFileSync(join(hosting, "app-runtime.ts"), "utf8").match(/export const RUNTIME_VERSION = "(r\d+)"/)?.[1];
  for (const id of ids.length ? ids : ["(none)"]) {
    if (!hashes[id]) throw new Error(`${id} isn't a frozen runtime`);
    if (id === current) throw new Error(`${id} is the current runtime: it can't be retired`);
  }
  const sandboxesPath = join(dir, "sandboxes.json");
  const sandboxes = JSON.parse(readFileSync(sandboxesPath, "utf8"));
  for (const id of ids) {
    rmSync(join(dir, `${id}.js`), { force: true });
    rmSync(join(dir, `${id}.d.ts`), { force: true });
    delete hashes[id];
    delete sandboxes[id];
  }
  writeBlock();
  writeFileSync(sandboxesPath, JSON.stringify(sandboxes, null, 2) + "\n");
  console.log(`Retired ${ids.join(", ")}. Before it merges, no app's live or preview version may still be on one: scripts/opadmin.sh runtime-upgrade`);
  process.exit(0);
}

const src = readFileSync(join(hosting, "app-runtime.ts"), "utf8");
const id = src.match(/export const RUNTIME_VERSION = "(r\d+)"/)?.[1];
if (!id) throw new Error('app-runtime.ts has no `export const RUNTIME_VERSION = "rNN"`');
if (hashes[id] || existsSync(join(dir, `${id}.js`))) {
  throw new Error(`${id} is frozen already and never changes. Bump RUNTIME_VERSION in app-runtime.ts for a new runtime.`);
}
const out = await build({
  stdin: {
    contents: `export { RUNTIME_VERSION, wrapperSource, runtimeModuleSource, cachesModuleSource } from "./app-runtime";`,
    resolveDir: hosting,
    loader: "ts",
    sourcefile: "runtime-freeze-entry.ts"
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  write: false,
  legalComments: "none",
  logLevel: "error"
});
let rev = "";
try {
  rev = execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim();
} catch {}
const text = `// Frozen app runtime ${id}: wrapperSource, runtimeModuleSource and
// cachesModuleSource of app-runtime.ts as released${rev ? ` (on top of ${rev})` : ""}, written by scripts/runtime-freeze.mjs.
// Never edit this file: app versions pinned to ${id} run exactly this code.
// The rules are at the top of app-runtime.ts.
${out.outputFiles[0].text}`;
writeFileSync(join(dir, `${id}.js`), text);
writeFileSync(
  join(dir, `${id}.d.ts`),
  `// Types of the frozen runtime ${id}.js (scripts/runtime-freeze.mjs)
import type { RuntimeBuild } from "./index";
export declare const RUNTIME_VERSION: string;
export declare const wrapperSource: RuntimeBuild["wrapperSource"];
export declare const runtimeModuleSource: RuntimeBuild["runtimeModuleSource"];
export declare const cachesModuleSource: RuntimeBuild["cachesModuleSource"];
`
);
hashes[id] = sha256(text);
writeBlock();
console.log(`Froze ${id}: runtimes/${id}.js (${Math.round(text.length / 1024)} KB). Record its sandboxes (OP_RECORD_SANDBOXES=1 npm run check:app-runtimes) and commit it with runtimes/index.ts and runtimes/sandboxes.json.`);
