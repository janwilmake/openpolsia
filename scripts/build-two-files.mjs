// The Worker in two parts: node scripts/build-two-files.mjs [outdir]
// What every server starts (src/entry.ts and what it needs) and what it loads
// when a request asks for it (src/late-part.ts), so a fresh server answers an
// app's visitor sooner. Wrangler builds it as it builds one file, with one
// setting more (split-build.cjs). Writes <outdir> with a wrangler.json that
// runs or deploys those files as they are. One file again: npm run deploy:one-file
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, process.argv[2] || "dist");
const metaFile = join(dist, "..", `.${dist.split("/").at(-1)}-meta.json`);
const fail = (why) => {
  rmSync(dist, { recursive: true, force: true });
  console.error("build-two-files: " + why);
  process.exit(1);
};
rmSync(dist, { recursive: true, force: true });
// (Wrangler runs it too, but what it says is lost here)
if (spawnSync(process.execPath, [join(root, "scripts/runtime-frozen.mjs")], { stdio: "inherit" }).status !== 0) fail("the app runtime isn't frozen");
const wrangler = join(root, "node_modules/wrangler/wrangler-dist/cli.js");
execFileSync(process.execPath, ["--require", join(root, "scripts/split-build.cjs"), wrangler, "deploy", "--env", "prod", "--dry-run", "--outdir", dist], {
  cwd: root,
  env: { ...process.env, OP_SPLIT_META: metaFile },
  stdio: ["ignore", "ignore", "inherit"]
});
if (!existsSync(metaFile)) fail("wrangler didn't build the Worker with esbuild's splitting (a new wrangler version?)");
const meta = JSON.parse(readFileSync(metaFile, "utf8"));
rmSync(metaFile);

// ---------- What the build must be ----------

const outputs = Object.entries(meta.outputs).filter(([f]) => f.endsWith(".js")).map(([f, o]) => ({ ...o, file: f.split("/").at(-1) }));
const byFile = new Map(outputs.map((o) => [o.file, o]));
const first = new Set(["entry.js"]);
if (!byFile.has("entry.js")) fail("no entry.js");
for (const f of first) for (const i of byFile.get(f).imports) if (!i.external && i.kind !== "dynamic-import") first.add(i.path.split("/").at(-1));
const late = outputs.find((o) => /(^|\/)late-part\.ts$/.test(o.entryPoint || ""));
if (!late) fail("src/late-part.ts isn't a file of its own");
if (first.has(late.file)) fail("the first part loads src/late-part.ts at once");
// One memory: a module in two files would have its caches and counters twice
const seen = new Map();
for (const o of outputs) for (const [m, { bytesInOutput }] of Object.entries(o.inputs)) if (bytesInOutput) seen.set(m, [...(seen.get(m) || []), o.file]);
const twice = [...seen].filter(([, f]) => f.length > 1);
if (twice.length) fail("in two files: " + twice.map(([m, f]) => `${m} (${f.join(", ")})`).join("; "));
if (seen.has("src/capabilities/hosting/app-runtime.ts")) fail("app-runtime.ts is in it: production has the frozen runtimes only (import from runtime-api.ts)");

// Every file the code imports must be there, else each request is a 500.
// Wrangler writes some paths as the source file had them (./mcp-apps/x.html
// from src/mcp/): those go where the built code looks
rmSync(join(dist, "README.md"), { force: true });
const files = readdirSync(dist, { recursive: true }).map(String).filter((f) => statSync(join(dist, f)).isFile());
for (const { file, imports } of outputs)
  for (const { path, external } of imports) {
    const want = external ? path : relative(dist, resolve(root, path));
    if ((external && !path.startsWith("./")) || existsSync(join(dist, want))) continue;
    const found = files.filter((f) => f.endsWith("/" + want.replace(/^\.\//, "")));
    if (found.length !== 1) fail(`${file} imports ${path}: ${found.length} files fit`);
    cpSync(join(dist, found[0]), join(dist, want), { recursive: true });
  }

const config = JSON.parse(readFileSync(join(root, "wrangler.json"), "utf8"));
delete config.$schema;
delete config.minify; // done
delete config.env.prod.define;
delete config.env.prod.build;
const up = relative(dist, root) || ".";
const migrations = (o) => (o.d1_databases || []).forEach((d) => d.migrations_dir && (d.migrations_dir = join(up, d.migrations_dir)));
migrations(config);
Object.values(config.env || {}).forEach(migrations);
// Static assets (static/: Mermaid for the repo pages): the same folder, from dist
const assets = (o) => o.assets?.directory && (o.assets.directory = join(up, o.assets.directory));
assets(config);
Object.values(config.env || {}).forEach(assets);
writeFileSync(
  join(dist, "wrangler.json"),
  JSON.stringify(
    {
      ...config,
      main: "entry.js",
      no_bundle: true,
      find_additional_modules: true,
      base_dir: ".",
      // import() of a file during a request
      compatibility_flags: [...config.compatibility_flags, "new_module_registry"],
      rules: [{ type: "ESModule", globs: ["**/*.js"] }, { type: "Text", globs: ["**/*.html", "**/*.txt"], fallthrough: true }, ...config.rules]
    },
    null,
    2
  )
);
const kb = (fs) => Math.round(fs.reduce((n, f) => n + byFile.get(f).bytes, 0) / 1000) + " KB";
console.log(`first part ${kb([...first])} (${[...first].join(", ")})\nlater      ${kb(outputs.map((o) => o.file).filter((f) => !first.has(f)))} (${outputs.length - first.size} files)`);
