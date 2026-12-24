// The parts count of a PR (parts.mjs): paths, functions, lines, D1 tables
// on two small trees whose numbers are known; the comparison between them;
// and this repo itself, where the MCP tools must still be found.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const run = (...args: string[]) => execFileSync("node", ["scripts/parts.mjs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log("ok   " + name);
};

const A = `export function f(a: number, b?: number) {
  if (a > 1 && b) return 1;
  for (const x of [a]) void x;
  return (a ?? b) ? 2 : 3;
}
const g = () => {
  try {
    return 1;
  } catch {
    return 2;
  }
};
class C {
  constructor() {}
  get v() { return 1; }
  m() { switch (g()) { case 1: break; default: } }
}
function outer() {
  const inner = (x: number) => x || 1;
  return inner;
}
export { g, C, outer };
`;
// f 6, g 2, constructor 1, v 1, m 2, outer 1, inner 2: 15 paths in 7 functions
const B = "export const h = (a: boolean) => (a ? 1 : 2);\n"; // 2
const SKIPPED = "export function z(a: number) { if (a) return 1; return a && 2; }\n";

function tree(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "parts-test-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}
const lines = (...texts: string[]) => texts.reduce((n, t) => n + t.split("\n").length - 1, 0);

const baseFiles = {
  "src/a.ts": A,
  "src/capabilities/x/b.ts": B,
  "src/README.md": "# src\n\nTwo lines of words.\n",
  "src/a-test.ts": SKIPPED,
  "src/vendor/lib/z.ts": SKIPPED,
  "src/capabilities/hosting/runtimes/v1/z.ts": SKIPPED,
  "scripts/one-test.ts": "// a test\nconsole.log(1);\n",
  "migrations/0001_first.sql": "CREATE TABLE a (x TEXT);\nCREATE TABLE b (x TEXT);\n",
  "migrations/0002_rename.sql": "-- b becomes c\nCREATE TABLE c_new (x TEXT);\nDROP TABLE b;\nALTER TABLE c_new RENAME TO c;\n"
};
const base = tree(baseFiles);
const A2 = A.replace("  if (a > 1 && b) return 1;\n", "  if (a > 1 && b) return 1;\n  if (a === 2) return 4;\n");
const B2 = B + "export function k() {\n  return 1;\n}\n";
const head = tree({ ...baseFiles, "src/a.ts": A2, "src/capabilities/x/b.ts": B2, "migrations/0003_d.sql": "CREATE TABLE d (x TEXT);\n" });

try {
  test("one tree: the paths and functions of src/ (not vendor/, the frozen runtimes or tests), its lines, scripts' lines, the tables migrations/ leaves", () => {
    const p = JSON.parse(run(base));
    assert.equal(p.paths, 17);
    assert.equal(p.functions, 8);
    assert.equal(p.srcLines, lines(A, B, baseFiles["src/README.md"]));
    assert.equal(p.scriptLines, 2);
    assert.equal(p.tables, 2, "a and c: b dropped, c_new renamed");
    assert.equal(p.mcpTools, null, "no src/mcp here");
    assert.deepEqual(p.subsystems, { "(top)": 15, "capabilities/x": 2 });
    assert.deepEqual(
      p.top.map((f: any) => [f.name, f.paths, f.file, f.line]),
      [["f", 6, "src/a.ts", 1], ["g", 2, "src/a.ts", 6], ["m", 2, "src/a.ts", 16], ["inner", 2, "src/a.ts", 19], ["h", 2, "src/capabilities/x/b.ts", 1]]
    );
  });

  test("two trees: before → after → change per measure, the touched subsystems, the functions that grew most", () => {
    const md = run(head, "--base", base);
    assert.match(md, /^\| \| before \| after \| change \|\n\|---\|--:\|--:\|--:\|\n/);
    assert.match(md, /\n\| Paths \(cyclomatic complexity of src\/\) \| 17 \| 19 \| \+2 \|\n/);
    assert.match(md, /\n\| Functions in src\/ \| 8 \| 9 \| \+1 \|\n/);
    assert.match(md, /\n\| Lines of src\/ \| \d+ \| \d+ \| \+4 \|\n/);
    assert.match(md, /\n\| D1 tables \| 2 \| 3 \| \+1 \|\n/);
    assert.match(md, /\n\| MCP tools an AI sees \| \? \| \? \| \? \|\n/);
    assert.match(md, /\n\*\*Touched subsystems\*\* \(paths\): `\(top\)` 15 → 16 \(\+1\) · `capabilities\/x` 2 → 3 \(\+1\)\n/);
    assert.match(md, /\n\| `f` \| src\/a\.ts:1 \| 6 \| 7 \|\n\| `k` \| src\/capabilities\/x\/b\.ts:2 \| new \| 1 \|\n$/);
    // Fewer: the other way round
    const back = run(base, "--base", head);
    assert.match(back, /\| Paths \(cyclomatic complexity of src\/\) \| 19 \| 17 \| −2 \|/);
    assert.doesNotMatch(back, /Grew most/, "nothing grew");
    assert.match(run(base, "--base", base), /\*\*Touched subsystems\*\*: none in src\/\n$/);
  });

  test("this repo: every measure found, the MCP tools from its own code, against a git ref (its merge base, unpacked), in under 20 s", () => {
    const t = Date.now();
    const p = JSON.parse(run());
    assert.ok(p.paths > 10_000 && p.functions > 1_000 && p.srcLines > 10_000 && p.scriptLines > 10_000, JSON.stringify(p));
    assert.ok(p.tables > 50, "D1 tables");
    assert.ok(p.mcpTools > 30 && p.workingTools >= p.mcpTools, `MCP tools: ${p.mcpTools} listed, ${p.workingTools} working`);
    const md = run("--base", "HEAD");
    for (const label of ["MCP tools an AI sees", "MCP tools behind them", "D1 tables"]) assert.match(md, new RegExp(`\\| ${label} \\| [\\d,]+ \\| [\\d,]+ \\| `), label);
    assert.ok(Date.now() - t < 20_000, `${Date.now() - t} ms`);
  });
} finally {
  rmSync(base, { recursive: true, force: true });
  rmSync(head, { recursive: true, force: true });
}
console.log(`\n${passed} passed, 0 failed`);
