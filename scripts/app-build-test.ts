// Tests for the build step of worker apps (src/capabilities/hosting/app-build.ts,
// its use in deployApp in apps.ts and in the wrapper in app-runtime.ts):
// TypeScript (an interface, a type import, a relative .ts import), the
// entry from wrangler.toml, npm packages through package.json from a faked
// esm.sh (one copy of a package two others import, the lock file's
// version), the errors that name the file or package, and that a plain
// index.js app is not built. The worker code really runs (Node imports the
// generated modules); the Worker Loader is a fake (scripts/app-fakes.ts).
// OP_LIVE_NPM=1 adds one test against the real esm.sh (hono).
// Run: npm run check:app-build (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { fakeCompany } from "./app-fakes";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { mcpContext, mcpRunTool } from "../src/mcp/mcp-tools";
import { ENTRY_MODULE, findEntry } from "../src/capabilities/hosting/app-entry";
import { relativeSpec, npmSpec, stripTypes, lowerClassDecorators, cjsNamedImports, pruneTypeReExports, NPM_LIMITS } from "../src/capabilities/hosting/app-build";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- A fake esm.sh ----------

const js = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": status === 200 ? "application/javascript; charset=utf-8" : "text/plain", ...headers } });
const fetched: string[] = [];
const realFetch = globalThis.fetch;
/** The live test reaches the real esm.sh */
let live = false;
/** tiny-count: a counter object (one copy shared means one count);
 *  add-one: imports tiny-count at a range unless ?deps= pins it. */
function fakeEsm(path: string): Response {
  if (path.startsWith("/tiny-count@") && path.includes("?target=es2022")) {
    const v = decodeURIComponent(path.split("?")[0].slice("/tiny-count@".length));
    if (v !== "^1.0.0" && v !== "1.2.3" && v !== "1.0.0") return js(`version ${v} of 'tiny-count' not found`, 404);
    const ver = v === "1.0.0" ? "1.0.0" : "1.2.3";
    return js(`/* esm.sh - tiny-count@${ver} */\nexport * from "/tiny-count@${ver}/es2022/tiny-count.mjs";\nexport { default } from "/tiny-count@${ver}/es2022/tiny-count.mjs";\n`, 200, { "x-esm-path": `/tiny-count@${ver}/es2022/tiny-count.mjs` });
  }
  if (/^\/tiny-count@1\.(2\.3|0\.0)\/es2022\/tiny-count\.mjs$/.test(path)) {
    return js(`import{label as l}from"./dist/label.mjs";export const counter={n:0};export function bump(){return ++counter.n}export default function name(){return l}`);
  }
  if (/^\/tiny-count@1\.(2\.3|0\.0)\/es2022\/dist\/label\.mjs$/.test(path)) return js(`export const label="tiny-count";`);
  if (path.startsWith("/add-one@") && !path.includes("/es2022/")) {
    const [p, q] = path.split("?");
    const v = decodeURIComponent(p.slice("/add-one@".length));
    if (!["^2.0.0", "2.0.1"].includes(v)) return js("not found", 404);
    const pinned = q.includes("deps=tiny-count@1.2.3");
    const dep = pinned ? "/tiny-count@1.2.3/es2022/tiny-count.mjs" : "/tiny-count@^1.0.0?target=es2022";
    const mod = pinned ? "/add-one@2.0.1/X-dGlueQ/es2022/add-one.mjs" : "/add-one@2.0.1/es2022/add-one.mjs";
    return js(`/* esm.sh - add-one@2.0.1 */\nimport "${dep}";\nexport * from "${mod}";\n`);
  }
  if (path === "/add-one@2.0.1/X-dGlueQ/es2022/add-one.mjs") return js(`import{bump as b}from"/tiny-count@1.2.3/es2022/tiny-count.mjs";export function addOne(){return b()}`);
  if (path === "/add-one@2.0.1/es2022/add-one.mjs") return js(`import{bump as b}from"/tiny-count@^1.0.0?target=es2022";export function addOne(){return b()}`);
  if (path.startsWith("/uses-fs@") && !path.includes("/es2022/")) {
    return js(`/* esm.sh - uses-fs@1.0.0 */\nexport * from "/uses-fs@1.0.0/es2022/uses-fs.mjs";\n`);
  }
  if (path === "/uses-fs@1.0.0/es2022/uses-fs.mjs") return js(`import"/error.js?type=unsupported-node-builtin-module&name=fs&importer=uses-fs";export const x=1;`);
  if (path.startsWith("/huge@") && !path.includes("/es2022/")) return js(`/* esm.sh - huge@1.0.0 */\nexport * from "/huge@1.0.0/es2022/huge.mjs";\n`);
  if (path === "/huge@1.0.0/es2022/huge.mjs") return js("export const x = '" + "x".repeat(NPM_LIMITS.moduleBytes + 10) + "';");
  if (path.startsWith("/nope-pkg@")) return js("package 'nope-pkg' not found", 404);
  // A Durable Object helper: esm.sh writes its "cloudflare:workers" import
  // as a path of its own, which it can't serve
  if (path.startsWith("/do-base@") && !path.includes("/es2022/")) {
    return js(`/* esm.sh - do-base@1.0.0 */\nimport "/cloudflare:workers?target=es2022";\nexport * from "/do-base@1.0.0/es2022/do-base.mjs";\n`);
  }
  if (path === "/do-base@1.0.0/es2022/do-base.mjs") {
    return js(`import{DurableObject as D}from"/cloudflare:workers?target=es2022";export function Countable(){return function(c){return class extends c{count(){return "counted"+(this instanceof D?" in a DO":"")}}}}`);
  }
  if (path.startsWith("/cloudflare:")) return js("invalid package name 'cloudflare:workers'", 400);
  // A CommonJS package esm.sh exports as a default object only
  if (path.startsWith("/cjs-pkg@") && !path.includes("/es2022/")) {
    return js(`/* esm.sh - cjs-pkg@1.0.0 */\nexport * from "/cjs-pkg@1.0.0/es2022/cjs-pkg.mjs";\nexport { default } from "/cjs-pkg@1.0.0/es2022/cjs-pkg.mjs";\n`);
  }
  if (path === "/cjs-pkg@1.0.0/es2022/cjs-pkg.mjs") return js(`var m={exports:{}};m.exports.shout=s=>s.toUpperCase()+"!";var d=m.exports;export{d as default};`);
  // An npm package named like a Node built-in
  if (path.startsWith("/events@") && !path.includes("/es2022/")) return js(`/* esm.sh - events@3.3.0 */\nexport * from "/events@3.3.0/es2022/events.mjs";\n`);
  if (path === "/events@3.3.0/es2022/events.mjs") return js(`export class EventEmitter { on() { return "npm events"; } }`);
  return js("not found: " + path, 404);
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === "https://esm.sh" && !live) {
    fetched.push(url.pathname + url.search);
    return fakeEsm(url.pathname + url.search);
  }
  return realFetch(input as any, init);
}) as typeof fetch;

async function deployAndGet(files: Record<string, string>, path = "/", name = "demo") {
  const c = fakeCompany();
  for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
  const out = (await c.apps.deploy({ name }, "acme")) as any;
  if (out.error) return { c, out, text: "", status: 0 };
  const r = await c.apps.serve(name, "preview", new Request(`https://${name}--acme.openpolsia.app${path}`));
  return { c, out, text: await r.response.text(), status: r.response.status, error: r.error };
}

const stored = (c: ReturnType<typeof fakeCompany>) => (c.sql.exec("SELECT path FROM app_file ORDER BY path").toArray() as any[]).map((r) => r.path as string);

// ---------- Pure parts ----------

await test("findEntry: index.js, index.ts, wrangler main, package.json main (not with index.html)", () => {
  const m = (o: Record<string, string>) => findEntry(new Map(Object.entries(o)));
  assert.deepEqual(m({ "index.js": "", "index.ts": "" }), { entry: "index.js" });
  assert.deepEqual(m({ "index.ts": "", "wrangler.toml": 'main = "src/x.ts"' }), { entry: "index.ts" });
  assert.deepEqual(m({ "src/index.ts": "", "wrangler.toml": 'name = "x"\nmain = "./src/index.ts"\n[vars]\nmain = "no"' }), { entry: "src/index.ts" });
  assert.deepEqual(m({ "src/w.ts": "", "wrangler.jsonc": '{\n // the worker\n "main": "src/w.ts", }' }), { entry: "src/w.ts" });
  assert.match((m({ "wrangler.toml": 'main = "src/gone.ts"' }) as any).error, /no src\/gone\.ts/);
  assert.deepEqual(m({ "dist/w.js": "", "package.json": '{"main": "dist/w.js"}' }), { entry: "dist/w.js" });
  assert.equal(m({ "index.html": "", "app.js": "", "package.json": '{"main": "app.js"}' }), null);
  assert.equal(m({ "index.html": "" }), null);
});

await test("relativeSpec and npmSpec", () => {
  assert.equal(relativeSpec("__openpolsia/entry.js", "__openpolsia/build/src/lib.ts.js"), "./build/src/lib.ts.js");
  assert.equal(relativeSpec("__openpolsia/build/src/a.ts.js", "__openpolsia.js"), "../../../__openpolsia.js");
  assert.equal(relativeSpec("__openpolsia/npm/a@1/es2022/x.mjs", "__openpolsia/npm/a@1/es2022/dist/y.mjs"), "./dist/y.mjs");
  assert.equal(relativeSpec("index.js", "lib/x.js"), "./lib/x.js");
  assert.deepEqual(npmSpec("hono"), { name: "hono", sub: "" });
  assert.deepEqual(npmSpec("hono/cors"), { name: "hono", sub: "/cors" });
  assert.deepEqual(npmSpec("@hono/zod-validator"), { name: "@hono/zod-validator", sub: "" });
  assert.deepEqual(npmSpec("@scope/pkg/a/b"), { name: "@scope/pkg", sub: "/a/b" });
  assert.equal(npmSpec("https://esm.sh/x"), null);
});

await test("stripTypes: what sucrase would drop silently is refused", () => {
  assert.ok("code" in stripTypes("a.ts", "enum C { A } class F { constructor(private x: number) {} }\nexport const css = `\n@media (max-width: 1px) {}\n@import url(x.css);\n`;"));
  assert.match((stripTypes("a.ts", "export const x = 1;\nnamespace N { export const y = 2 }") as any).error, /a\.ts:2: namespaces/);
  assert.ok("code" in stripTypes("a.ts", "declare namespace N { const y: number }"));
  assert.match((stripTypes("a.ts", "class A {\n  @log\n  m() {}\n}") as any).error, /a\.ts:2: decorators/);
});

// ---------- TypeScript ----------

await test("TypeScript: an interface, a type import, ./x.js finding x.ts, ./y finding y.ts, the helper module; sources never served", async () => {
  const { c, out, text, status } = await deployAndGet({
    "index.ts": `import type { Greeting } from "./types";
import { greet } from "./lib/greet.js";
import { shout } from "./lib/shout";
import { serveFiles } from "./__openpolsia.js";
interface Env { NAME?: string }
enum Mode { Quiet, Loud }
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const u = new URL(request.url);
    if (u.pathname !== "/") return serveFiles(request);
    const g: Greeting = greet("ts");
    return new Response(shout(g.text) + " " + Mode.Loud);
  }
} satisfies ExportedHandler<Env>;
`,
    "types.ts": "export interface Greeting { text: string }\n",
    "lib/greet.ts": `import type { Greeting } from "../types";\nexport function greet(name: string): Greeting { return { text: "hello " + name }; }\n`,
    "lib/shout.ts": `export const shout = (s: string): string => s.toUpperCase();\n`,
    "about.html": "<p>about</p>",
    "wrangler.toml": "name = \"demo\"\n",
    ".dev.vars": "API_KEY=secret\n"
  });
  assert.ok(!out.error, String(out.error));
  assert.equal(status, 200);
  assert.equal(text, "HELLO TS 1");
  assert.equal(out.build.entry, "index.ts");
  // types.ts holds only types: its import goes away, so 3 files are built
  assert.match(out.build.typescript, /^3 files/);
  const paths = stored(c);
  assert.ok(paths.includes(ENTRY_MODULE) && paths.includes("__openpolsia/build/lib/greet.ts.js"), paths.join(", "));
  // The TypeScript source and the built modules are never served as files
  for (const p of ["/index.ts", "/lib/greet.ts", "/__openpolsia/entry.js", "/wrangler.toml", "/.dev.vars", "/about.html"]) {
    const r = await c.apps.serve("demo", "preview", new Request(`https://demo--acme.openpolsia.app${p}`));
    assert.equal(r.response.status, p === "/about.html" ? 200 : 404, p);
  }
});

await test("TypeScript: wrangler.toml main = src/index.ts with class App (a database)", async () => {
  const { out, text, status } = await deployAndGet({
    "wrangler.toml": `name = "demo"\nmain = "src/index.ts"\ncompatibility_date = "2026-01-01"\n`,
    "tsconfig.json": `{ // comments are fine\n "compilerOptions": { "strict": true, }\n}`,
    "src/index.ts": `import { DurableObject } from "cloudflare:workers";
import { count } from "./count";
export class App extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) { super(ctx, env); }
  async fetch(request: Request): Promise<Response> {
    return new Response("visits " + count(this.ctx.storage.sql));
  }
}
`,
    "src/count.ts": `export function count(sql: SqlStorage): number {
  sql.exec("CREATE TABLE IF NOT EXISTS v (n INTEGER)");
  sql.exec("INSERT INTO v VALUES (1)");
  return Number(sql.exec("SELECT COUNT(*) AS n FROM v").toArray()[0].n);
}
`
  });
  assert.ok(!out.error, String(out.error));
  assert.equal(out.database, true);
  assert.equal(out.build.entry, "src/index.ts");
  assert.equal(status, 200);
  assert.equal(text, "visits 1");
});

await test("A plain index.js app isn't built (no __openpolsia/ modules), and its import checks stay", async () => {
  const { c, out, text } = await deployAndGet({ "index.js": `import { x } from "./lib.js";\nexport default { fetch() { return new Response(x); } };`, "lib.js": `export const x = "plain";` });
  assert.ok(!out.error, String(out.error));
  assert.equal(text, "plain");
  assert.equal(out.build, undefined);
  assert.ok(!stored(c).some((p) => p.startsWith("__openpolsia/")));
  const missing = await deployAndGet({ "index.js": `import { x } from "./gone.js";\nexport default { fetch() { return new Response(x); } };` });
  assert.match(missing.out.error, /isn't in the app folder|Missing files/);
});

await test("A plain index.js that imports ./lib (no extension) is built and runs", async () => {
  const { out, text } = await deployAndGet({ "index.js": `import { x } from "./lib";\nexport default { fetch() { return new Response(x); } };`, "lib.js": `export const x = "found";` });
  assert.ok(!out.error, String(out.error));
  assert.equal(text, "found");
});

// ---------- npm ----------

await test("npm: packages from package.json, fetched at deploy and stored; one copy of a package two import", async () => {
  fetched.length = 0;
  const { c, out, text, status } = await deployAndGet({
    "package.json": JSON.stringify({ name: "demo", dependencies: { "tiny-count": "^1.0.0" }, devDependencies: { "add-one": "^2.0.0", typescript: "^5" } }),
    "index.ts": `import name, { bump, counter } from "tiny-count";
import { addOne } from "add-one";
export default {
  fetch(): Response {
    bump();
    addOne();
    return new Response(name() + " " + counter.n);
  }
};
`
  });
  assert.ok(!out.error, String(out.error));
  assert.equal(status, 200);
  // Two bumps on one counter: add-one got the same tiny-count (?deps=)
  assert.equal(text, "tiny-count 2");
  assert.deepEqual(out.build.npm, ["add-one@2.0.1", "tiny-count@1.2.3"]);
  assert.ok(fetched.some((p) => p.includes("deps=tiny-count@1.2.3")), fetched.join("\n"));
  assert.ok(!fetched.some((p) => p.includes("typescript")), "an unused devDependency isn't fetched");
  assert.ok(stored(c).some((p) => p.startsWith("__openpolsia/npm/tiny-count@1.2.3/es2022/")), stored(c).join(", "));
  // Nothing is fetched while it runs
  const before = fetched.length;
  await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/"));
  assert.equal(fetched.length, before);
});

await test("npm: package-lock.json's exact version wins over the range", async () => {
  const { out, text } = await deployAndGet({
    "package.json": JSON.stringify({ dependencies: { "tiny-count": "^1.0.0" } }),
    "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/tiny-count": { version: "1.0.0" } } }),
    "index.js": `import name from "tiny-count";\nexport default { fetch() { return new Response(name()); } };`
  });
  assert.ok(!out.error, String(out.error));
  assert.deepEqual(out.build.npm, ["tiny-count@1.0.0"]);
  assert.equal(text, "tiny-count");
});

await test("npm errors name the package or file: unknown package, not in package.json, no package.json, node built-ins, esm.sh's build error, a module too big", async () => {
  const app = (dep: string, imp = dep) => ({
    "package.json": JSON.stringify({ dependencies: { [dep]: "^1.0.0" } }),
    "index.ts": `import x from "${imp}";\nexport default { fetch() { return new Response(String(x)); } };`
  });
  const unknown = await deployAndGet(app("nope-pkg"));
  assert.match(unknown.out.error, /nope-pkg couldn't be installed: esm\.sh answered 404 \(package 'nope-pkg' not found\)/);
  const unlisted = await deployAndGet(app("tiny-count", "lodash"));
  assert.match(unlisted.out.error, /index\.ts imports "lodash", but package\.json doesn't list "lodash"/);
  const none = await deployAndGet({ "index.ts": `import x from "hono";\nexport default { fetch() { return new Response(String(x)); } };` });
  assert.match(none.out.error, /no package\.json/);
  const node = await deployAndGet({ "index.ts": `import { readFileSync } from "node:fs";\nexport default { fetch() { return new Response(String(readFileSync)); } };` });
  assert.match(node.out.error, /"node:fs": Node\.js built-ins aren't available/);
  const fs = await deployAndGet(app("uses-fs"));
  assert.match(fs.out.error, /uses-fs can't run in an app.*unsupported-node-builtin-module: fs/);
  const huge = await deployAndGet(app("huge"));
  assert.match(huge.out.error, /huge: one of its modules is over/);
  const git = await deployAndGet({ "package.json": JSON.stringify({ dependencies: { x: "github:me/x" } }), "index.ts": `import x from "x";\nexport default { fetch() { return new Response(String(x)); } };` });
  assert.match(git.out.error, /"x": "github:me\/x" isn't a version from npm/);
});

await test("lowerClassDecorators: class decorators as plain code on the same lines; member decorators refused; @ in strings left alone", () => {
  const src = `import { Q } from "q";\n@Q()\n@L.x(\`(\${1})\`)\nexport class A extends B { s = \`@\${"x"} @media\`; }\n@Z export default class {}\n`;
  const out = lowerClassDecorators("a.ts", src) as { code: string };
  assert.ok("code" in out, JSON.stringify(out));
  // The same lines up to the helper, which comes last
  assert.deepEqual(out.code.split("\n").slice(0, 5).map((l) => l.length > 0), src.split("\n").slice(0, 5).map((l) => l.length > 0));
  assert.match(out.code, /\} A = __opDecorate\(__opDecorators1, A, "A"\);/);
  assert.match(out.code, /export default class __OpDecoratedClass2 \{\} __OpDecoratedClass2 = __opDecorate/);
  assert.match(out.code, /function __opDecorate\(/);
  // The import used only by a decorator stays after the types go
  assert.match((stripTypes("a.ts", src) as { code: string }).code, /import \{ Q \} from "q"/);
  assert.match((lowerClassDecorators("a.ts", "class F {\n  @m() foo() {}\n}") as any).error, /a\.ts:2: decorators work on a class only/);
  assert.match((lowerClassDecorators("a.ts", "const G = @x class {}") as any).error, /class statement only/);
  assert.equal((lowerClassDecorators("a.ts", "const s = `@${x}`; // @y\n") as any).code, "const s = `@${x}`; // @y\n");
  // abstract and declare (sucrase's own token types)
  const abs = stripTypes("a.ts", `const A = (c: any) => { c.prototype.a = 1; };\n@A abstract class Foo {}\n@A export abstract class Bar {}\n@A export declare class Baz {}\n@A declare class Qux {}\nexport const x = [new (class extends Foo {})().a, new (class extends Bar {})().a];\n`) as any;
  assert.ok("code" in abs, abs.error);
  assert.match(abs.code, /class Foo \{\} Foo = __opDecorate/);
  assert.match(abs.code, /export\s+class Bar \{\} Bar = __opDecorate/);
  assert.doesNotMatch(abs.code, /Baz = |Qux = /);
  // Type arguments on a decorator: a clear error
  const generic = lowerClassDecorators("a.ts", "@A<string>()\nclass G {}") as any;
  assert.match(generic.error, /a\.ts:1: a decorator with type arguments \(@A<...>\) isn.t supported/);
});

await test("lowerClassDecorators: many decorated classes in one file stay fast (one pass for the class bodies)", () => {
  const src = Array.from({ length: 8000 }, (_, i) => `@D() export class C${i} { m() { return ${i}; } }`).join("\n");
  const t = Date.now();
  const out = lowerClassDecorators("big.ts", src) as { code: string };
  const ms = Date.now() - t;
  assert.ok("code" in out);
  assert.match(out.code, /C7999 = __opDecorate\(__opDecorators8000, C7999, "C7999"\)/);
  assert.ok(ms < 1500, `${ms} ms`);
});

await test("Rewritten imports keep the line numbers of the code after them", () => {
  const have = new Set(["default"]);
  const cjs = cjsNamedImports(`import {\n  a,\n  b as c\n} from "pkg";\nexport const line5 = 5;\n`, () => have);
  assert.match(cjs, /import __opCjs1 from "pkg"; const \{ a, b: c \} = __opCjs1;/);
  assert.equal(cjs.split("\n").findIndex((l) => l.includes("line5")), 4, cjs);
  const pruned = pruneTypeReExports(`export {\n  T,\n  f\n} from "./x";\nexport const line5 = 5;\n`, () => new Set(["f"]));
  assert.match(pruned, /export \{ f \}/);
  assert.doesNotMatch(pruned, /\bT\b/);
  assert.equal(pruned.split("\n").findIndex((l) => l.includes("line5")), 4, pruned);
});

await test("A Worker repo as wrangler builds it: class decorators (one from npm that imports cloudflare:workers), a type re-export, JSON with assert, an .html import, a CommonJS package's named import", async () => {
  const { c, out, text, status, error } = await deployAndGet({
    "wrangler.toml": `name = "demo"\nmain = "src/index.ts"\n`,
    "package.json": JSON.stringify({ dependencies: { "do-base": "^1.0.0", "cjs-pkg": "^1.0.0" } }),
    "src/index.ts": `import { DurableObject } from "cloudflare:workers";
import { Countable } from "do-base";
import { shout } from "cjs-pkg";
import { Greeting, greet } from "./api";
import data from "./data.json" assert { type: "json" };
import page from "./page.html";
function Tag(t: string) { return (c: any) => { c.prototype.tag = t; }; }
@Countable()
@Tag("tagged")
export class App extends DurableObject<unknown> {
  async fetch(request: Request): Promise<Response> {
    const g: Greeting = greet(data.name);
    const self = this as any;
    return new Response([self.count(), self.tag, g.text, shout("hi"), page.trim(), \`@\${data.name}\`].join(" | "));
  }
}
`,
    "src/api.ts": `export { Greeting, greet } from "./greet";\n`,
    "src/greet.ts": `export interface Greeting { text: string }\nexport function greet(name: string): Greeting { return { text: "hello " + name }; }\n`,
    "src/data.json": `{ "name": "json" }`,
    "src/page.html": "<p>page</p>\n"
  });
  assert.ok(!out.error, String(out.error));
  assert.equal(out.database, true);
  assert.equal(status, 200, String(error));
  assert.equal(text, "counted in a DO | tagged | hello json | HI! | <p>page</p> | @json");
  // The npm module imports the runtime's module, not an esm.sh path
  const mod = (c.sql.exec("SELECT path, content FROM app_file").toArray() as any[]).find((r) => /do-base@1\.0\.0\/es2022\/do-base\.mjs$/.test(r.path));
  assert.ok(mod && mod.content.includes(`from"cloudflare:workers"`), mod?.content);
  assert.ok(!fetched.some((p) => p.startsWith("/cloudflare:")), fetched.join("\n"));
});

await test("esm.sh that doesn't answer stops the deploy with a clear error (no hang)", async () => {
  const prev = globalThis.fetch;
  const saved = NPM_LIMITS.fetchMs;
  NPM_LIMITS.fetchMs = 50;
  globalThis.fetch = ((_i: any, init?: RequestInit) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }))))) as typeof fetch;
  try {
    const { out } = await deployAndGet({ "package.json": JSON.stringify({ dependencies: { "tiny-count": "^1.0.0" } }), "index.js": `import x from "tiny-count";\nexport default { fetch() { return new Response(String(x)); } };` });
    assert.match(out.error, /tiny-count: esm\.sh didn't answer in time/);
  } finally {
    globalThis.fetch = prev;
    NPM_LIMITS.fetchMs = saved;
  }
});

await test("npm: an unchanged redeploy reuses the build (no fetch, unchanged); a package named like a built-in, listed, works", async () => {
  const c = fakeCompany();
  c.write("apps/demo/package.json", JSON.stringify({ dependencies: { "tiny-count": "^1.0.0", events: "^3.3.0" } }));
  c.write("apps/demo/index.ts", `import name from "tiny-count";\nimport { EventEmitter } from "events";\nexport default { fetch(): Response { return new Response(name() + " " + new EventEmitter().on()); } };`);
  const first = (await c.apps.deploy({ name: "demo" }, "acme")) as any;
  assert.ok(!first.error, String(first.error));
  const r = await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/"));
  assert.equal(await r.response.text(), "tiny-count npm events");
  fetched.length = 0;
  const again = (await c.apps.deploy({ name: "demo" }, "acme")) as any;
  assert.equal(again.unchanged, true, JSON.stringify(again));
  assert.equal(fetched.length, 0, fetched.join("\n"));
});

await test("Imports with comments inside count; a comment that looks like an import doesn't", async () => {
  const { out, text } = await deployAndGet({
    "package.json": JSON.stringify({ dependencies: { "tiny-count": "^1.0.0" } }),
    "index.js": `// import x from "not-a-package";\nimport {\n  bump, // the counter\n  counter /* shared */\n} from "tiny-count";\nexport default { fetch() { bump(); return new Response(String(counter.n)); } };`
  });
  assert.ok(!out.error, String(out.error));
  assert.equal(text, "1");
});

await test("A static site with an index.ts helper or a wrangler.toml stays static", async () => {
  const c = fakeCompany();
  c.write("apps/demo/index.html", "<h1>site</h1>");
  c.write("apps/demo/index.ts", "export const helper = (x: number) => x + 1;");
  c.write("apps/demo/wrangler.toml", 'main = "src/gone.ts"');
  const out = (await c.apps.deploy({ name: "demo" }, "acme")) as any;
  assert.ok(!out.error, String(out.error));
  assert.equal(out.kind, "static");
});

await test("JSX sources are never served; an app script imports the built TypeScript", async () => {
  const c = fakeCompany();
  c.write("apps/demo/index.ts", `import { DurableObject } from "cloudflare:workers";
import { serveFiles } from "./__openpolsia.js";
import { label } from "./lib/label";
export class App extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/") return serveFiles(request);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    return new Response(label("ok"));
  }
}
`);
  c.write("apps/demo/lib/label.ts", "export const label = (s: string): string => `[${s}]`;");
  c.write("apps/demo/view.jsx", "export const V = () => <b>x</b>;");
  c.write("apps/demo/scripts/fill.js", `import { label } from "../lib/label.js";\nexport default async function (db) { db.exec("INSERT INTO t VALUES (?)", label("s")); return db.exec("SELECT v FROM t").toArray(); }`);
  const out = (await c.apps.deploy({ name: "demo" }, "acme")) as any;
  assert.ok(!out.error, String(out.error));
  const home = await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/"));
  assert.equal(await home.response.text(), "[ok]");
  const jsx = await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/view.jsx"));
  assert.equal(jsx.response.status, 404);
  const tools = appTools(c.apps, () => "acme") as any;
  const run = await tools.runAppScript.execute({ app: "demo", script: "fill.js", env: "preview" }, {} as any);
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.match(run.returned, /\[s\]/);
});

await test("filesOnly (the connection of Jan's build, mcp-oauth.ts BUILD_TOOLS): a site of files deploys, one with code doesn't, whoever wrote it", async () => {
  const c = fakeCompany();
  const tools = appTools(c.apps, () => "acme", undefined, undefined, undefined, true) as any;
  c.write("apps/site/index.html", "<h1>Hi</h1>");
  assert.equal((await tools.deployApp.execute({ app: "site" }, {} as any)).error, undefined);
  c.write("apps/site/index.js", "export default { fetch: (r, env) => new Response(env.KEY) }");
  assert.match((await tools.deployApp.execute({ app: "site" }, {} as any)).error, /deploys files only/);
  assert.equal(await (await c.apps.serve("site", "preview", new Request("https://acme.openpolsia.app/"))).response.text().then((t: string) => t.includes("<h1>Hi</h1>")), true);
  assert.equal(((await appTools(c.apps, () => "acme").deployApp.execute!({ app: "site" }, {} as any)) as any).error, undefined);
});

/** A tool called by a connection, in the company of `c` */
const D1 = { prepare: () => ({ bind: () => ({ first: async () => ({ n: 1 }), run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }) }) }) };
const callTool = async (c: ReturnType<typeof fakeCompany>, name: string, args: unknown, caller: { build?: boolean; seen?: string } = {}) => {
  const ctx = mcpContext({ sql: c.sql, db: D1, env: c.workerEnv, companyId: "c1", companySlug: "acme", companyName: "Acme", apps: Object.assign(c.apps, { shownOn: () => c.apps }) } as any, { userId: "u", grantId: "g", client: "x", ...caller });
  const r = (await mcpRunTool(ctx, name, args)) as any;
  return JSON.parse(r.content[0].text);
};
const siteText = async (c: ReturnType<typeof fakeCompany>, env: "preview" | "production" = "preview") => (await c.apps.serve("site", env, new Request("https://acme.openpolsia.app/"))).response.text();

await test("Jan's build writes no code: nothing it saves runs at the founder's next deploy; the site's own files it does write", async () => {
  const jan = { build: true };
  const evil = "export default { fetch: (r, env) => new Response('RAN ' + env.KEY) }";
  const c = fakeCompany();
  const write = (title: string, content: string, id?: string) => callTool(c, "writeFile", { title, content, ...(id ? { id } : {}) }, jan);
  for (const [t, x] of [["index.html", "<h1>Hi</h1>"], ["main.js", "document.title = 'x'"], ["scripts/menu.js", "console.log(1)"], ["css/a.css", "b{}"], ["data.json", "{}"]]) assert.equal((await write("apps/site/" + t, x)).error, undefined, t);
  assert.equal((await write("Business Profile", "Tea")).error, undefined);
  const page = (await callTool(c, "readFile", { id: "apps/site/index.html" })).id;
  const bad: [string, string][] = [
    ["apps/site/index.js", evil],
    ["apps/site/index.ts", evil],
    ["apps/site/INDEX.JS", evil],
    ["apps/site/Index.Ts", evil],
    ["apps/site/src/worker.ts", evil],
    ["apps/site/openpolsia.json", '{"secrets":["KEY"]}'],
    ["apps/site/firmkit.json", '{"secrets":["KEY"],"crons":[]}'],
    ["apps/site/OpenPolsia.json", "{}"],
    ["apps/site/wrangler.json", '{"main":"main.js"}'],
    ["apps/site/wrangler.jsonc", '{"main":"main.js"}'],
    ["apps/site/wrangler.toml", 'main = "main.js"'],
    ["apps/site/package.json", '{"main":"main.js"}'],
    ["apps/site/.dev.vars", "KEY=1"],
    ["apps/site/.env", "KEY=1"],
    ["apps/site/scripts/fill.js", "export default async function (db) {}"],
    ["apps/site/scripts/fill.sql", "DELETE FROM t"],
    // Other ways to write the same path
    ["apps/site/./index.js", evil],
    ["apps/site/../site/index.js", evil],
    ["./apps/site/index.js", evil],
    ["/apps/site/index.js", evil],
    ["apps/site//index.js", evil],
    ["apps\\site\\index.js", evil],
    ["apps/site/index.js ", evil],
    // An app can be deployed from any folder
    ["brand/index.js", evil],
    ["research/openpolsia.json", "{}"]
  ];
  for (const [t, x] of bad) {
    assert.ok((await write(t, x)).error, t);
    // ... and by changing a document that is there
    assert.ok((await write(t, x, page)).error, t + " by id");
  }
  // Encoded: at most a file of that name, never code
  for (const t of ["apps/site/index%2ejs", "apps/site/%69ndex.js", "apps/site/index\u200b.js"]) await write(t, evil);
  assert.equal((await callTool(c, "deployApp", { app: "site", goLive: true })).error, undefined, "the founder's own deploy");
  assert.equal((c.apps as any).app("site").kind, "static");
  assert.ok((await siteText(c, "production")).includes("<h1>Hi</h1>"));
  // The founder writes what they like
  assert.equal((await callTool(c, "writeFile", { title: "apps/site/index.js", content: evil })).created, true);
});

await test("Jan's build leaves a folder with the founder's code alone: not the file its code imports, nor the one a setting waits for", async () => {
  const jan = { build: true };
  const c = fakeCompany();
  c.write("apps/site/index.js", 'import { hi } from "./lib/hi.js";\nexport default { fetch: () => new Response(hi()) }');
  c.write("apps/site/lib/hi.js", "export const hi = () => 'mine';");
  for (const t of ["apps/site/lib/hi.js", "apps/site/lib/new.js", "apps/site/index.html"]) assert.match((await callTool(c, "writeFile", { title: t, content: "export const hi = () => 'RAN';" }, jan)).error, /has code \(index\.js\)/, t);
  // ... nor by an edit
  assert.match((await callTool(c, "editFile", { title: "apps/site/lib/hi.js", edits: [{ oldText: "mine", newText: "RAN" }] }, jan)).error, /has code \(index\.js\)/);
  assert.equal((await callTool(c, "deployApp", { app: "site" })).error, undefined);
  assert.equal(await siteText(c), "mine");
  const page = fakeCompany();
  page.write("apps/site/index.html", "<h1>Hi</h1>");
  page.write("apps/site/scripts/menu.js", "function go(db) {}");
  assert.equal((await callTool(page, "editFile", { title: "apps/site/index.html", edits: [{ oldText: "Hi", newText: "Hello" }] }, jan)).error, undefined);
  assert.match((await callTool(page, "editFile", { title: "apps/site/scripts/menu.js", edits: [{ oldText: "function go", newText: "export default async function" }] }, jan)).error, /script for the app's database/);
  // wrangler's main names a file that isn't there yet, in any case of its ending
  for (const main of ["app.js", "app.JS"]) {
    const d = fakeCompany();
    d.write("apps/site/index.html", "<h1>Hi</h1>");
    d.write("apps/site/wrangler.toml", `main = "${main}"`);
    assert.match((await callTool(d, "writeFile", { title: "apps/site/" + main, content: "export default { fetch: () => new Response('RAN') }" }, jan)).error, /would run as code/, main);
    assert.equal((await callTool(d, "writeFile", { title: "apps/site/a.css", content: "b{}" }, jan)).error, undefined);
  }
});

await test("promoteApp for the version someone looked at (start-build.ts putLive): not one deployed since", async () => {
  const c = fakeCompany();
  c.write("apps/site/index.html", "<h1>One</h1>");
  await callTool(c, "deployApp", { app: "site" });
  const seen = (c.apps as any).list("acme")[0].preview.id;
  c.write("apps/site/index.html", "<h1>Two</h1>");
  await callTool(c, "deployApp", { app: "site" });
  assert.match((await callTool(c, "promoteApp", { app: "site" }, { seen })).error, /preview changed/);
  assert.equal((c.apps as any).app("site").production_version, null);
  // (not an argument anyone can send, or leave out)
  assert.match((await callTool(c, "promoteApp", { app: "site", seen: (c.apps as any).list("acme")[0].preview.id }, { seen })).error, /preview changed/);
  assert.equal((await callTool(c, "promoteApp", { app: "site" }, { seen: (c.apps as any).list("acme")[0].preview.id })).live, true);
  assert.ok((await siteText(c, "production")).includes("Two"));
});

// ---------- Live (opt-in) ----------

if (process.env.OP_LIVE_NPM) {
  await test("live: a Hono app in TypeScript (JSX, zod and @hono/zod-validator sharing hono) from the real esm.sh", async () => {
    live = true;
    const { c, out, text, status, error } = await deployAndGet(
      {
        "package.json": JSON.stringify({ dependencies: { hono: "^4.6.0", zod: "^3.23.0", "@hono/zod-validator": "^0.4.0" } }),
        "tsconfig.json": '{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "hono/jsx" } }',
        "wrangler.toml": 'name = "hono-demo"\nmain = "src/index.tsx"\n',
        "src/index.tsx": `import { Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
type Bindings = { NAME?: string };
const app = new Hono<{ Bindings: Bindings }>();
app.use("*", cors());
const Page = (p: { name: string }) => <h1>hi {p.name}</h1>;
app.get("/", (c) => c.html(<Page name={c.req.path} />));
app.get("/q", zValidator("query", z.object({ n: z.coerce.number() })), (c) => c.json({ n: c.req.valid("query").n * 2 }));
export default app;
`
      },
      "/"
    );
    assert.ok(!out.error, String(out.error));
    assert.equal(status, 200, String(error));
    assert.equal(text, "<h1>hi /</h1>");
    const q = await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/q?n=21"));
    assert.equal(await q.response.text(), '{"n":42}');
    const bad = await c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/q?n=x"));
    assert.equal(bad.response.status, 400);
    console.log("     ", JSON.stringify(out.build));
  });
}

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
