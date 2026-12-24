// How many parts the code has, so each PR can show whether it adds or takes
// away (CLAUDE.md, "Fewer parts"; the CI comment, .github/workflows/parts.yml):
//
//   node scripts/parts.mjs [dir]                 the tree in dir (default: here), as JSON
//   node scripts/parts.mjs [dir] --base <ref>    before → after → change, as Markdown:
//                                                <ref> is a folder, or a git ref whose
//                                                merge base with HEAD is unpacked
//                                                (git archive) in a temporary folder
//
// The parts:
// - paths: the cyclomatic complexity of src/ added up: 1 per function, plus 1
//   per if, ?:, case, catch, for, for-in, for-of, while, do, &&, || and ??
//   (the TypeScript compiler's own parser). Not src/vendor/ and not the frozen
//   app runtimes (src/capabilities/hosting/runtimes/): copies, not ours to shrink.
// - functions; lines of src/ (no tests) and of scripts/ (the tests and tools)
// - D1 tables: what migrations/ leaves, run in order on node:sqlite
// - MCP tools: the names an AI sees in tools/list with every edition's tools
//   (tool-surface.ts listedTools), and the tools that do the work behind
//   them (account, MCP app and company tools). Built from the tree's own
//   code with esbuild, as scripts/check.mjs does; null if that tree can't.
// - per subsystem (src/<folder>, src/capabilities/<folder>) the paths, and the
//   functions with the most.
// Settings and switches have no one place in this repo, so they aren't counted.
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const need = createRequire(join(REPO, "package.json"));
const ts = need("typescript");

const SKIP = ["src/vendor", "src/capabilities/hosting/runtimes"];
const TEXT = /\.(ts|js|mjs|cjs|html|css|md|json|txt|sql|sh)$/;
const TEST = /(-test|\.test)\.ts$/;

function files(tree, dir) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      const rel = relative(tree, p).split(sep).join("/");
      if (statSync(p).isDirectory()) {
        if (!SKIP.includes(rel) && f !== "node_modules") walk(p);
      } else out.push(rel);
    }
  };
  walk(join(tree, dir));
  return out;
}

const lineCount = (text) => (text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0);

const DECISION = new Set([ts.SyntaxKind.IfStatement, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.CaseClause, ts.SyntaxKind.CatchClause, ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.ForOfStatement, ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement]);
const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
const isFunction = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n);

/** Every function of one file: its name, line and paths (nested functions count on their own) */
function functionsOf(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const paths = (fn) => {
    let c = 1;
    const visit = (n) => {
      if (n !== fn && isFunction(n)) return;
      if (DECISION.has(n.kind) || (ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind))) c++;
      ts.forEachChild(n, visit);
    };
    visit(fn);
    return c;
  };
  const out = [];
  const visit = (n) => {
    if (isFunction(n)) {
      const named = n.name ?? n.parent?.name;
      out.push({ name: named ? named.getText(sf) : "(anonymous)", file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, paths: paths(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** src/mcp/x.ts → mcp; src/capabilities/hosting/x.ts → capabilities/hosting; src/worker.ts → (top) */
function subsystem(file) {
  const p = file.split("/").slice(1, -1);
  if (!p.length) return "(top)";
  return p[0] === "capabilities" && p[1] ? `capabilities/${p[1]}` : p[0];
}

function tables(tree) {
  const dir = join(tree, "migrations");
  if (!existsSync(dir)) return 0;
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  return db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").get().n;
}

/** The MCP tools, from the tree's own code (bundled and run like a check) */
async function mcpTools(tree) {
  if (!existsSync(join(tree, "src/mcp/tool-surface.ts"))) return null;
  const { build } = need("esbuild");
  mkdirSync(join(REPO, "node_modules/.cache"), { recursive: true });
  const dir = mkdtempSync(join(REPO, "node_modules/.cache/parts-"));
  try {
    const out = join(dir, "tools.mjs");
    await build({
      stdin: {
        contents: [
          `import { accountTools } from "./src/mcp/mcp-account";`,
          `import { appTools } from "./src/mcp/mcp-apps";`,
          `import { mcpToolListWithoutCompany } from "./src/mcp/mcp-tools";`,
          `import { listedTools } from "./src/mcp/tool-surface";`,
          `const working = [...accountTools(false, true, true), ...appTools(), ...(await mcpToolListWithoutCompany())];`,
          `console.log(JSON.stringify({ working: [...new Set(working.map((t) => t.name))], listed: [...new Set(listedTools(working).map((t) => t.name))] }));`,
          `process.exit(0);`
        ].join("\n"),
        resolveDir: tree,
        loader: "ts"
      },
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: out,
      logLevel: "silent",
      nodePaths: [join(REPO, "node_modules")],
      external: ["stripe", "miniflare", "esbuild", "sharp", "typescript"],
      loader: { ".html": "text", ".md": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" },
      target: `node${process.versions.node.split(".")[0]}`,
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
      plugins: [
        {
          name: "cloudflare-workers-stub",
          setup(b) {
            b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cloudflare:workers", namespace: "stub" }));
            b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {}\nexport class RpcTarget {}\nexport class DurableObject {}\nexport const env = {};\n", loader: "js" }));
          }
        }
      ]
    });
    const r = spawnSync(process.execPath, [out], { encoding: "utf8", cwd: tree, timeout: 30_000 });
    const { working, listed } = JSON.parse(r.stdout.trim().split("\n").pop() || "null") ?? {};
    if (!working) throw new Error(r.stderr.trim().split("\n").slice(-3).join(" ") || "no answer");
    return { listed: listed.length, working: working.length };
  } catch (e) {
    console.error(`parts: the MCP tools of ${tree} weren't counted: ${String(e.message ?? e).slice(0, 300)}`);
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function measure(tree) {
  const src = files(tree, "src");
  const fns = [];
  const sources = {};
  let srcLines = 0;
  for (const f of src) {
    if (TEST.test(f) || !TEXT.test(f)) continue;
    const text = readFileSync(join(tree, f), "utf8");
    srcLines += lineCount(text);
    if (f.endsWith(".ts") && !f.endsWith(".d.ts")) {
      sources[f] = text;
      fns.push(...functionsOf(f, text));
    }
  }
  const scriptLines = files(tree, "scripts").filter((f) => TEXT.test(f)).reduce((n, f) => n + lineCount(readFileSync(join(tree, f), "utf8")), 0);
  const bySubsystem = {};
  for (const f of fns) bySubsystem[subsystem(f.file)] = (bySubsystem[subsystem(f.file)] ?? 0) + f.paths;
  const tools = await mcpTools(tree);
  return {
    paths: fns.reduce((n, f) => n + f.paths, 0),
    functions: fns.length,
    srcLines,
    scriptLines,
    tables: tables(tree),
    mcpTools: tools?.listed ?? null,
    workingTools: tools?.working ?? null,
    subsystems: bySubsystem,
    top: [...fns].sort((a, b) => b.paths - a.paths).slice(0, 5),
    // for the comparison only
    fns,
    sources
  };
}

const ROWS = [
  ["paths", "Paths (cyclomatic complexity of src/)"],
  ["functions", "Functions in src/"],
  ["srcLines", "Lines of src/"],
  ["scriptLines", "Lines of scripts/ (tests)"],
  ["tables", "D1 tables"],
  ["mcpTools", "MCP tools an AI sees"],
  ["workingTools", "MCP tools behind them"]
];
const num = (n) => (n === null || n === undefined ? "?" : n.toLocaleString("en-US"));
const delta = (a, b) => (a === null || b === null ? "?" : b - a === 0 ? "0" : (b > a ? "+" : "−") + Math.abs(b - a).toLocaleString("en-US"));

/** Each function by file, name and its place among the file's functions of that name */
function keyed(fns) {
  const seen = new Map();
  const out = new Map();
  for (const f of fns) {
    const k = `${f.file} ${f.name}`;
    const i = seen.get(k) ?? 0;
    seen.set(k, i + 1);
    out.set(`${k} ${i}`, f);
  }
  return out;
}

function compare(before, after) {
  const lines = ["| | before | after | change |", "|---|--:|--:|--:|"];
  for (const [k, label] of ROWS) lines.push(`| ${label} | ${num(before[k])} | ${num(after[k])} | ${delta(before[k], after[k])} |`);

  const changed = new Set([...Object.keys(before.sources), ...Object.keys(after.sources)].filter((f) => before.sources[f] !== after.sources[f]).map(subsystem));
  const touched = [...changed].sort().map((s) => {
    const a = before.subsystems[s] ?? 0, b = after.subsystems[s] ?? 0;
    return `\`${s}\` ${num(a)} → ${num(b)} (${delta(a, b)})`;
  });
  lines.push("", touched.length ? `**Touched subsystems** (paths): ${touched.join(" · ")}` : "**Touched subsystems**: none in src/");

  const old = keyed(before.fns);
  const grew = [...keyed(after.fns)]
    .map(([k, f]) => ({ ...f, was: old.get(k)?.paths ?? 0 }))
    .filter((f) => f.paths > f.was)
    .sort((a, b) => b.paths - b.was - (a.paths - a.was) || b.paths - a.paths)
    .slice(0, 5);
  if (grew.length) {
    lines.push("", "**Grew most**", "", "| function | where | before | after |", "|---|---|--:|--:|");
    for (const f of grew) lines.push(`| \`${f.name.replace(/\|/g, "\\|").slice(0, 60)}\` | ${f.file}:${f.line} | ${f.was || "new"} | ${f.paths} |`);
  }
  return lines.join("\n");
}

function checkout(ref) {
  const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let sha;
  try {
    sha = git("merge-base", ref, "HEAD");
  } catch {
    sha = git("rev-parse", "--verify", `${ref}^{commit}`);
  }
  const dir = mkdtempSync(join(tmpdir(), "parts-base-"));
  const tar = execFileSync("git", ["archive", "--format=tar", sha], { cwd: REPO, maxBuffer: 1 << 30 });
  execFileSync("tar", ["-x", "-C", dir], { input: tar });
  return { dir, sha };
}

const args = process.argv.slice(2);
const at = args.indexOf("--base");
const baseArg = at >= 0 ? args[at + 1] : null;
if (at >= 0 && !baseArg) {
  console.error("usage: node scripts/parts.mjs [dir] [--base <dir or git ref>]");
  process.exit(2);
}
const tree = args.find((a, i) => at < 0 || (i !== at && i !== at + 1)) ?? process.cwd();
const after = await measure(tree);
if (!baseArg) {
  const { fns, sources, ...shown } = after;
  console.log(JSON.stringify(shown, null, 1));
} else {
  const isDir = existsSync(baseArg) && statSync(baseArg).isDirectory();
  const base = isDir ? { dir: baseArg, sha: null } : checkout(baseArg);
  try {
    const before = await measure(base.dir);
    console.log(compare(before, after));
  } finally {
    if (!isDir) rmSync(base.dir, { recursive: true, force: true });
  }
}
