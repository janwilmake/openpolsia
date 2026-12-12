// What serving an app loads: node scripts/check.mjs app-part. Every server
// starts our whole Worker before it answers a visitor, and the part that
// serves apps must stay apart from the rest (dashboard, billing, ads, MCP),
// so that the rest can load later. This bundles that part alone: no npm
// package, none of the big files, under MAX_KB. The frozen runtimes are
// counted apart.
import assert from "node:assert/strict";
import { build } from "esbuild";

/** The app's own door and everything its sandbox calls (worker.ts exports) */
const PART = ["app-edge", "app-host", "app-region", "app-front", "app-files", "app-cache", "app-assets", "app-tail", "app-ai", "app-cron-runner", "app-import-runner"];
const MAX_KB = 650;

const r = await build({
  stdin: { contents: PART.map((f, i) => `export * as m${i} from "./src/capabilities/hosting/${f}";`).join("\n"), resolveDir: process.cwd(), sourcefile: "app-part" },
  bundle: true,
  write: false,
  metafile: true,
  format: "esm",
  platform: "node",
  mainFields: ["module", "main"],
  external: ["cloudflare:*"],
  loader: { ".md": "text", ".html": "text", ".png": "binary" },
  logLevel: "error"
});
const used = Object.entries(Object.values(r.metafile.outputs)[0].inputs).map(([path, v]) => ({ path, kb: v.bytesInOutput / 1000 }));
const frozen = (path: string) => /\/runtimes\/r\d+\.js$/.test(path);

/** Who imports it, up to the part itself */
function chain(path: string): string {
  const from = new Map<string, string>(), queue = ["app-part"];
  for (const at of queue) for (const i of r.metafile.inputs[at].imports) if (r.metafile.inputs[i.path] && !from.has(i.path)) from.set(i.path, at), queue.push(i.path);
  const out = [path];
  while (from.has(out.at(-1)!) && from.get(out.at(-1)!) !== "app-part") out.push(from.get(out.at(-1)!)!);
  return out.join(" <- ");
}

const strangers = used.filter((u) => u.path.includes("node_modules/") || /\/(apps|domains|mail|newsletter|cards)\.ts$|\/pages\//.test(u.path)).sort((a, b) => b.kb - a.kb);
assert.equal(strangers.length, 0, "serving an app loads more than it needs:\n" + strangers.slice(0, 3).map((u) => chain(u.path)).join("\n"));
console.log("ok   no npm package and none of the dashboard's files in the part that serves apps");

const own = used.filter((u) => !frozen(u.path));
const kb = Math.round(own.reduce((n, u) => n + u.kb, 0));
assert.ok(kb <= MAX_KB, `the part that serves apps is ${kb} KB, over ${MAX_KB}: ${own.sort((a, b) => b.kb - a.kb).slice(0, 8).map((u) => `${u.path} ${Math.round(u.kb)}`).join(", ")}`);
console.log(`ok   ${kb} KB (at most ${MAX_KB}), and ${Math.round(used.filter((u) => frozen(u.path)).reduce((n, u) => n + u.kb, 0))} KB of frozen runtimes`);
console.log("\n2 passed, 0 failed");
