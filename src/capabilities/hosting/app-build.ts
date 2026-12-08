// The build step of a worker app at deploy (apps.ts deploy): TypeScript and
// npm packages, so a usual Cloudflare Worker repo (src/index.ts, a
// package.json with dependencies, wrangler.toml) deploys as it is.
//
// - The entry: index.js, else index.ts, else "main" of wrangler.toml /
//   wrangler.json(c), else "main" or "module" of package.json (not for a
//   folder with index.html: that is a static site).
// - TypeScript (.ts, .mts, .tsx) and JSX: types stripped with sucrase (no
//   type check). "./x", "./x.js" and "./x.ts" find x.ts, as tsc and wrangler do.
//   What wrangler's esbuild also does: class decorators become plain code
//   (lowerClassDecorators), `export { T } from "./x"` of a type of x goes,
//   and `assert { type: "json" }` becomes `with`.
// - npm: a bare import ("hono", "@scope/pkg/sub") must be in package.json
//   (dependencies or devDependencies; package-lock.json's exact version
//   when there is one, else the range). Its esm.sh build (target es2022)
//   and every module that imports, fetched now from esm.sh only, are stored
//   with the version: nothing is fetched while the app runs. Direct
//   dependencies that import each other share one copy (esm.sh's ?deps=).
//   A package's "cloudflare:workers" import stays the runtime's module, and
//   named imports of a CommonJS package that esm.sh gives a default only
//   read that default (as esbuild's interop does).
//
// Why not esbuild-wasm (what wrangler runs): its wasm is about 14 MB, more
// than the whole platform worker, and every deploy would compile it; the
// modules here stay one per file, so an error names the file and line. A
// survey of about 260 real Worker repos (scripts/app-build-survey.ts) is
// how the cases above were found; what still fails there is mostly not the
// build (files not in the repo, other workers' bindings, too many files).
//
// The output is a set of modules under __openpolsia/ (a prefix no app file
// can have): the entry at ENTRY_MODULE, changed app modules under
// __openpolsia/build/, npm modules under __openpolsia/npm/. Every import in
// them is rewritten to a relative path between module names (the Worker
// Loader resolves names like URLs). App files are kept as they are; a module
// that needs nothing changed stays where it is. An app with index.js that
// needs none of this isn't built at all (no output, same as before).
import { transform } from "sucrase";
import { parse as sucraseParse } from "sucrase/dist/esm/parser/index.js";
import { TokenType as tt } from "sucrase/dist/esm/parser/tokenizer/types.js";
import { init as lexerInit, parse as lexerParse } from "es-module-lexer/minimal/js";

export const BUILD_DIR = "__openpolsia/";
/** The built entry module (the wrapper imports it instead of index.js). */
export const ENTRY_MODULE = "__openpolsia/entry.js";
const SRC_DIR = "__openpolsia/build/";
const NPM_DIR = "__openpolsia/npm/";
const RUNTIME_MODULE = "__openpolsia.js";

export const NPM_ORIGIN = "https://esm.sh";
export const NPM_LIMITS = {
  /** Modules fetched from esm.sh for one deploy */
  modules: 400,
  /** Their total size */
  bytes: 6 * 1024 * 1024,
  /** One module (an app_file row stays far below SQLite's ~2 MB) */
  moduleBytes: 1536 * 1024,
  /** The whole npm step */
  totalMs: 60_000,
  /** One fetch */
  fetchMs: 25_000,
  concurrency: 8
};

/** A file that is JavaScript or TypeScript code. */
export const isCodePath = (p: string) => /\.(m?js|m?ts|tsx|jsx)$/i.test(p);
const isTsPath = (p: string) => /\.(m?ts|tsx|jsx)$/i.test(p);

// ---------- Imports ----------

// Imports are found with es-module-lexer (a real lexer: comments and
// strings don't count, linear time). A file it can't read (not valid
// JavaScript, e.g. JSX in a .js file) falls back to a regex, which can be
// fooled by a comment but never backtracks badly (no part of it that
// repeats can end in whitespace that the next part also matches).
let lexerReady = false;
const lexerLoaded = lexerInit().then(() => {
  lexerReady = true;
});

const IMPORT_RE =
  /(?:^|[;\s}/])import\s*(?:[\w*{},$](?:[\w*{}\s,$]*[\w*{},$])?\s*from\s*)?(["'])([^"'\n]+)\1|\bimport\s*\(\s*(["'])([^"'\n]+)\3\s*\)|\bexport\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])([^"'\n]+)\5/g;

type FoundImport = { spec: string; dynamic: boolean; start: number; end: number };

/** Each import with a string specifier: where the specifier's text is. */
function findImports(src: string): FoundImport[] {
  if (lexerReady) {
    try {
      const out: FoundImport[] = [];
      for (const i of lexerParse(src)[0]) {
        if (i.n === undefined || (i.t !== 1 && i.t !== 2)) continue;
        let start = i.s;
        let end = i.e;
        if (i.t === 2) {
          // A dynamic import's span is the string literal, quotes included
          const q = src[start];
          if (!(q === '"' || q === "'" || q === "`") || src[end - 1] !== q) continue;
          start++;
          end--;
        }
        if (src.slice(start, end) !== i.n) continue; // escapes in the text: left alone
        out.push({ spec: i.n, dynamic: i.t === 2, start, end });
      }
      return out;
    } catch {
      // Not valid JavaScript for the lexer: the regex below
    }
  }
  const out: FoundImport[] = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[2] || m[4] || m[6];
    if (!spec) continue;
    const end = m.index! + m[0].lastIndexOf(spec) + spec.length;
    out.push({ spec, dynamic: !!m[4], start: end - spec.length, end });
  }
  return out;
}

/** The module specifiers a JavaScript file imports (static, export ... from,
 *  and, with `dynamic`, import("...") with a string). */
export function importSpecifiers(src: string, dynamic = true): string[] {
  return findImports(src)
    .filter((i) => dynamic || !i.dynamic)
    .map((i) => i.spec);
}

/** Each import's specifier passed through f (null keeps it). */
function rewriteSpecifiers(src: string, f: (spec: string, dynamic: boolean) => string | null): string {
  let out = "";
  let at = 0;
  for (const i of findImports(src)) {
    const to = f(i.spec, i.dynamic);
    if (to === null || to === i.spec) continue;
    out += src.slice(at, i.start) + to;
    at = i.end;
  }
  return out + src.slice(at);
}

/** The line breaks of a piece of code replaced by one line: the code after
 *  it keeps its line numbers. */
const linesOf = (s: string) => "\n".repeat(s.split("\n").length - 1);

/** `import data from "./x.json" assert { type: "json" }`: the old keyword,
 *  which today's runtimes refuse as a syntax error, as `with`. */
export function importAssertToWith(src: string): string {
  if (!lexerReady || !/\bassert\s*\{/.test(src)) return src;
  let imports: ReturnType<typeof lexerParse>[0];
  try {
    imports = lexerParse(src)[0];
  } catch {
    return src;
  }
  let out = "";
  let at = 0;
  for (const i of imports) {
    // (the lexer doesn't see `assert` as attributes: right after the quote)
    if (i.t !== 1 || i.n === undefined) continue;
    const m = src.slice(i.e, i.e + 20).match(/^(["']\s*)assert(\s*\{)/);
    if (!m) continue;
    out += src.slice(at, i.e) + m[1] + "with" + m[2];
    at = i.e + m[0].length;
  }
  return at ? out + src.slice(at) : src;
}

/** The names a module exports; null when it also has `export * from`
 *  (those names aren't known here) or can't be read. */
export function exportNames(src: string): Set<string> | null {
  if (!lexerReady) return null;
  try {
    const [imports, exports] = lexerParse(src);
    if (imports.some((i) => i.t === 1 && /^export\s*\*/.test(src.slice(i.ss, i.se)))) return null;
    return new Set(exports.map((e) => e.n));
  } catch {
    return null;
  }
}

/** `export { A, B as C } from "spec"` without the names the module at spec
 *  doesn't export (names(spec) null: unknown, kept as it is). */
export function pruneTypeReExports(src: string, names: (spec: string) => Set<string> | null): string {
  if (!lexerReady || !/\bexport\s*\{/.test(src)) return src;
  let imports: ReturnType<typeof lexerParse>[0];
  try {
    imports = lexerParse(src)[0];
  } catch {
    return src;
  }
  let out = "";
  let at = 0;
  for (const i of imports) {
    if (i.t !== 1 || i.n === undefined) continue;
    const stmt = src.slice(i.ss, i.s);
    const m = stmt.match(/^export\s*\{([^}]*)\}\s*from\s*["']$/);
    if (!m) continue;
    const have = names(i.n);
    if (!have) continue;
    const parts = m[1].split(",").map((p) => p.trim()).filter(Boolean);
    const kept = parts.filter((p) => {
      const local = p.match(/^([A-Za-z_$][\w$]*)/)?.[1];
      return !local || have.has(local);
    });
    if (kept.length === parts.length) continue;
    // (as many line breaks as before: the lines after keep their numbers)
    out += src.slice(at, i.ss) + `export { ${kept.join(", ")} }` + linesOf(stmt) + " from " + stmt.slice(-1);
    at = i.s;
  }
  return at ? out + src.slice(at) : src;
}

/** The names an npm module exports, following its `export * from` to the
 *  other stored modules (null: one that can't be followed). */
function npmExportNames(name: string, modules: Map<string, string>, seen = new Set<string>()): Set<string> | null {
  if (seen.has(name)) return new Set();
  seen.add(name);
  const src = modules.get(name);
  if (src === undefined) return null;
  try {
    const [imports, exports] = lexerParse(src);
    const out = new Set(exports.map((e) => e.n));
    for (const i of imports) {
      if (i.t !== 1 || !/^export\s*\*\s*from/.test(src.slice(i.ss, i.se))) continue;
      const to = i.n === undefined ? null : resolvePath(name, i.n);
      const more = to === null ? null : npmExportNames(to, modules, seen);
      if (!more) return null;
      for (const n of more) if (n !== "default") out.add(n);
    }
    return out;
  } catch {
    return null;
  }
}

/** `import a, { b, c as d } from "pkg"` where pkg exports only a default
 *  (a CommonJS package as esm.sh builds it when it can't find the names):
 *  `import a from "pkg"; const { b, c: d } = a;` on the same line. */
export function cjsNamedImports(src: string, names: (spec: string) => Set<string> | null): string {
  if (!lexerReady) return src;
  let imports: ReturnType<typeof lexerParse>[0];
  try {
    imports = lexerParse(src)[0];
  } catch {
    return src;
  }
  let out = "";
  let at = 0;
  let n = 0;
  for (const i of imports) {
    if (i.t !== 1 || i.n === undefined) continue;
    const have = names(i.n);
    if (!have || !have.has("default")) continue;
    const head = src.slice(i.ss, i.s - 1);
    const m = head.match(/^import\s*(?:([A-Za-z_$][\w$]*)\s*,\s*)?\{([^}]*)\}\s*from\s*$/);
    if (!m) continue;
    const parts = m[2].split(",").map((p) => p.trim()).filter(Boolean);
    const pairs = parts.map((p) => p.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/));
    if (!parts.length || pairs.some((p) => !p) || pairs.some((p) => have.has(p![1]))) continue;
    const obj = m[1] || `__opCjs${++n}`;
    const quote = src[i.s - 1];
    const binds = pairs.map((p) => (p![2] && p![2] !== p![1] ? `${p![1]}: ${p![2]}` : p![1])).join(", ");
    // the statement up to the specifier's closing quote, then the binding
    const end = src[i.e] === quote ? i.e + 1 : i.e;
    const semi = src.slice(end).match(/^\s*;/)?.[0] ?? "";
    out += src.slice(at, i.ss) + `import ${obj} from ${quote}${i.n}${quote}; const { ${binds} } = ${obj};` + linesOf(src.slice(i.ss, end + semi.length));
    at = end + semi.length;
  }
  return at ? out + src.slice(at) : src;
}

/** A specifier that points at a file of the app itself: relative ("./x.js",
 *  "../x.js") or from the app folder's root ("/node/buffer.mjs"). */
export const isAppFileImport = (spec: string) => /^\.\.?\//.test(spec) || /^\/[^/]/.test(spec);

/** Where a specifier points from a module, as the Worker Loader resolves
 *  it (like a URL): an app path, or null. */
export function resolvePath(from: string, spec: string): string | null {
  try {
    return decodeURIComponent(new URL(spec, "file:///" + from).pathname.slice(1));
  } catch {
    return null;
  }
}

/** A relative specifier from one module name to another. */
export function relativeSpec(from: string, to: string): string {
  const a = from.split("/").slice(0, -1);
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  const up = a.length - i;
  return (up ? "../".repeat(up) : "./") + b.slice(i).join("/");
}

const NODE_BUILTINS = new Set(
  "assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib"
    .split(" ")
);

/** "pkg", "pkg/sub", "@scope/pkg/sub": the package and the subpath, or null
 *  for something that isn't an npm name. */
export function npmSpec(spec: string): { name: string; sub: string } | null {
  const m = spec.match(/^((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(\/[^?#]*)?$/i);
  if (!m) return null;
  return { name: m[1], sub: m[2] || "" };
}

// ---------- The entry ----------

/** JSON with comments and trailing commas (tsconfig.json, wrangler.jsonc). */
export function parseJsonc(text: string): any {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** "main" of wrangler.toml: a top-level key (before the first [table]). */
function tomlMain(text: string): string | null {
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*main\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (m) return m[1] ?? m[2] ?? null;
  }
  return null;
}

const normalizePath = (p: string) => p.trim().replace(/^\.?\/+/, "").replace(/^(\.\/)+/, "");

/** A worker app's entry module: index.js, index.ts, wrangler's "main", or
 *  package.json's (only without index.html). null: no entry (a static app
 *  when there is index.html). Next to index.html, index.ts or wrangler's
 *  main counts only when it exports a handler (export default or class
 *  App), and a broken wrangler file is ignored: a static site with such
 *  files stays static. */
export function findEntry(have: Map<string, string>): { entry: string } | { error: string } | null {
  if (have.has("index.js")) return { entry: "index.js" };
  const site = have.has("index.html");
  const handler = (path: string) => !site || /\bexport\s+(default\b|class\s+App\b)|\bexport\s*\{[^}]*\b(default|App)\b[^}]*\}/.test(have.get(path) || "");
  if (have.has("index.ts") && handler("index.ts")) return { entry: "index.ts" };
  for (const file of ["wrangler.toml", "wrangler.json", "wrangler.jsonc"]) {
    const text = have.get(file);
    if (text === undefined) continue;
    let main: string | null = null;
    try {
      main = file.endsWith(".toml") ? tomlMain(text) : (parseJsonc(text)?.main ?? null);
    } catch {
      if (site) continue;
      return { error: `${file} isn't valid JSON (with comments).` };
    }
    if (!main) continue;
    const path = normalizePath(String(main));
    if (!have.has(path) || !isCodePath(path)) {
      if (site) continue;
      return { error: have.has(path) ? `${file} main "${main}" isn't a .js or .ts file.` : `${file} says main = "${main}", but the app folder has no ${path}.` };
    }
    if (!handler(path)) continue;
    return { entry: path };
  }
  if (!site && have.has("package.json")) {
    let pkg: any;
    try {
      pkg = JSON.parse(have.get("package.json")!);
    } catch {
      return null;
    }
    for (const key of ["module", "main"]) {
      const v = pkg?.[key];
      if (typeof v !== "string") continue;
      const path = normalizePath(v);
      if (have.has(path) && isCodePath(path)) return { entry: path };
    }
  }
  return null;
}

/** The app's own code: the entry and every app file it imports, directly
 *  or not (static imports and import("...") with a literal path), as
 *  paths of code files. Files outside it are never imported by the code. */
export async function moduleGraph(have: Map<string, string>, entry: string): Promise<string[]> {
  await lexerLoaded;
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const path = queue.shift()!;
    if (seen.has(path) || !have.has(path) || !isCodePath(path)) continue;
    seen.add(path);
    for (const spec of importSpecifiers(have.get(path)!)) {
      if (!isAppFileImport(spec)) continue;
      const literal = resolvePath(path, spec);
      const found = literal === null ? null : findAppFile(literal, have);
      if (found) queue.push(found);
    }
  }
  return [...seen].sort();
}

// ---------- TypeScript ----------

/** The helper that applies class decorators (lowerClassDecorators): last
 *  one first, as TypeScript and esbuild do. A decorator gets the class and,
 *  for the standard (TC39) kind, its context; what it returns replaces the
 *  class. "experimentalDecorators" ones take the class alone and ignore
 *  the context. */
const DECORATE_HELPER =
  "\nfunction __opDecorate(ds, c, name) { const inits = []; const ctx = { kind: \"class\", name, metadata: {}, addInitializer(f) { inits.push(f); } }; for (let i = ds.length - 1; i >= 0; i--) { const r = ds[i](c, ctx); if (r !== undefined) c = r; } for (const f of inits) f.call(c); return c; }\n";

/**
 * Class decorators (`@Name`, `@Name.x`, `@Name(...)` before a class
 * statement, before or after `export`), which no Workers runtime can run
 * yet and sucrase leaves as they are, written as plain code with the same
 * effect:
 *
 *   @A @B(x) export class C extends D { ... }
 * becomes
 *   const __opDecorators1 = [ A, B(x),] export class C extends D { ... } C = __opDecorate(__opDecorators1, C, "C");
 *
 * (on the same lines: error lines stay right). A class binding can be
 * assigned, and an exported one is exported as it is then, so the module
 * exports the decorated class. The tokens are sucrase's (strings, template
 * literals, regexes and comments count right). Decorators on methods,
 * fields, accessors or parameters, or on a class expression: an error.
 */
export function lowerClassDecorators(path: string, src: string): { code: string } | { error: string } {
  if (!src.includes("@")) return { code: src };
  let tokens: ReturnType<typeof sucraseParse>["tokens"];
  try {
    tokens = sucraseParse(src, /\.[jt]sx$/i.test(path), !/\.jsx$/i.test(path), false).tokens;
  } catch {
    return { code: src }; // a syntax error: transform says where
  }
  const text = (i: number) => (i < tokens.length ? src.slice(tokens[i].start, tokens[i].end) : "");
  // By token type: "@" or "(" in a template string is text, not a token
  const is = (i: number, type: number) => i < tokens.length && tokens[i].type === type;
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  const fail = (at: number, why: string) => ({ error: `${path}:${lineOf(tokens[at].start)}: ${why}` });
  /** The index after the ")" that closes the "(" at i */
  const pastParens = (i: number) => {
    for (let depth = 0; i < tokens.length; i++) {
      if (is(i, tt.parenL)) depth++;
      else if (is(i, tt.parenR) && --depth === 0) return i + 1;
    }
    return i;
  };
  /** Each context id's last "}" (a class body's closing brace), found in
   *  one pass over the tokens, the first time a class needs it */
  let closes: Map<number, number> | null = null;
  const closeOf = () => {
    if (!closes) {
      closes = new Map();
      for (let b = 0; b < tokens.length; b++) if (tokens[b].contextId !== null && is(b, tt.braceR)) closes.set(tokens[b].contextId!, b);
    }
    return closes;
  };
  const edits: { at: number; end: number; text: string }[] = [];
  let n = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (!is(i, tt.at)) continue;
    // A run of decorators: each "@" expression, and where it ends
    const decs: { at: number; end: number }[] = [];
    let j = i;
    while (is(j, tt.at)) {
      let k = j + 1;
      if (is(k, tt.parenL)) k = pastParens(k);
      else {
        if (!is(k, tt.name)) return fail(j, "a decorator must be a name, like @Name or @Name(...)");
        k++;
        while (is(k, tt.dot) && is(k + 1, tt.name)) k += 2;
        if (is(k, tt.lessThan)) return fail(j, `a decorator with type arguments (@${text(k - 1)}<...>) isn't supported: write it without them, like @${text(k - 1)}(...)`);
        if (is(k, tt.parenL)) k = pastParens(k);
      }
      decs.push({ at: tokens[j].start, end: tokens[k - 1].end });
      j = k;
    }
    // After the decorators: [export [default]] [abstract] class
    const before: string[] = [];
    for (let b = i - 1; b >= 0 && (is(b, tt._export) || is(b, tt._default)); b--) before.unshift(text(b));
    let k = j;
    const mods: string[] = [];
    while (is(k, tt._export) || is(k, tt._default) || is(k, tt._abstract) || is(k, tt._declare)) mods.push(text(k++));
    if (!is(k, tt._class)) return fail(i, "decorators work on a class only (here: a method, field, accessor or parameter). Write that member without its decorator");
    if (tokens[k].isExpression) return fail(i, "decorators work on a class statement only (not a class expression): write `@Dec class Name { ... }`");
    if ([...before, ...mods].includes("declare")) {
      // A declared class has no code: its decorators go away
      edits.push({ at: tokens[i].start, end: tokens[j - 1].end, text: src.slice(tokens[i].start, tokens[j - 1].end).replace(/[^\n]/g, " ") });
      i = j - 1;
      continue;
    }
    // The class body: the closing brace sucrase gave the class's context id
    const close = tokens[k].contextId === null ? undefined : closeOf().get(tokens[k].contextId!);
    if (close === undefined || close <= k) return fail(i, "the class after this decorator has no body");
    const named = is(k + 1, tt.name) && text(k + 1) !== "implements";
    let name = named ? text(k + 1) : "";
    if (!name) {
      name = "__OpDecoratedClass" + (n + 1);
      edits.push({ at: tokens[k].end, end: tokens[k].end, text: " " + name });
    }
    const list = `__opDecorators${++n}`;
    let run = "";
    let from = tokens[i].start;
    for (const d of decs) {
      run += src.slice(from, d.at) + " " + src.slice(d.at + 1, d.end) + ",";
      from = d.end;
    }
    if (before.length) {
      // "export @A class C": the list goes before "export"
      const exportAt = tokens[i - before.length].start;
      edits.push({ at: exportAt, end: exportAt, text: `const ${list} = [${run}]; ` });
      edits.push({ at: tokens[i].start, end: tokens[j - 1].end, text: "" });
    } else edits.push({ at: tokens[i].start, end: tokens[j - 1].end, text: `const ${list} = [${run}];` });
    edits.push({ at: tokens[close].end, end: tokens[close].end, text: ` ${name} = __opDecorate(${list}, ${name}, ${JSON.stringify(name)});` });
    i = j - 1;
  }
  if (!edits.length) return { code: src };
  edits.sort((a, b) => a.at - b.at || a.end - b.end);
  let out = "";
  let at = 0;
  for (const e of edits) {
    out += src.slice(at, e.at) + e.text;
    at = Math.max(at, e.end);
  }
  return { code: out + src.slice(at) + (n ? DECORATE_HELPER : "") };
}

/** A .ts/.tsx/.jsx file as JavaScript (types stripped; JSX with the
 *  automatic runtime of `jsxImportSource`; class decorators as plain code). */
export function stripTypes(path: string, src: string, jsxImportSource = "react"): { code: string } | { error: string } {
  const transforms: ("typescript" | "jsx")[] = /\.tsx$/i.test(path) ? ["typescript", "jsx"] : /\.jsx$/i.test(path) ? ["jsx"] : ["typescript"];
  // What sucrase would drop without a word: namespaces with code
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  const ns = src.match(/(^|\n)[ \t]*(export[ \t]+)?(namespace|module)[ \t]+[A-Za-z_$][\w$.]*[ \t]*\{/);
  if (ns && ns.index !== undefined) return { error: `${path}:${lineOf(ns.index + ns[1].length)}: namespaces aren't supported (only "declare namespace" for types): use a module (a file with exports) instead` };
  // What sucrase leaves as it is: decorators (before the types go, so an
  // import used only in a decorator isn't dropped as a type)
  const lowered = lowerClassDecorators(path, src);
  if ("error" in lowered) return lowered;
  src = lowered.code;
  try {
    const out = transform(src, { transforms, disableESTransforms: true, jsxRuntime: "automatic", jsxImportSource, production: true, filePath: path });
    return { code: out.code };
  } catch (e) {
    return { error: `${path}: ${String((e as Error)?.message || e).slice(0, 300)}` };
  }
}

/** The app path an import of another app file finds: the file itself, or
 *  as TypeScript resolves it (./x, ./x.js -> x.ts, x.tsx, x/index.ts). */
function findAppFile(path: string, have: { has(p: string): boolean }): string | null {
  if (have.has(path)) return path;
  const cands: string[] = [];
  const m = path.match(/^(.*)\.(m?)(js|jsx)$/i);
  if (m) cands.push(`${m[1]}.${m[2]}ts`, `${m[1]}.tsx`);
  else if (!/\.[a-z0-9]+$/i.test(path.split("/").pop() || "")) {
    const base = path.replace(/\/$/, "");
    for (const ext of ["ts", "tsx", "js", "mjs", "mts", "jsx"]) cands.push(`${base}.${ext}`);
    for (const ext of ["ts", "tsx", "js", "mjs"]) cands.push(`${base}/index.${ext}`);
  }
  return cands.find((c) => have.has(c)) || null;
}

// ---------- npm ----------

type PackageInfo = { deps: Record<string, string>; lock: Record<string, string> };

function packageInfo(have: Map<string, string>): PackageInfo | { error: string } | null {
  const text = have.get("package.json");
  if (text === undefined) return null;
  let pkg: any;
  try {
    pkg = JSON.parse(text);
  } catch {
    return { error: "package.json isn't valid JSON." };
  }
  const deps: Record<string, string> = {};
  for (const key of ["devDependencies", "dependencies"]) {
    const d = pkg?.[key];
    if (d && typeof d === "object") for (const [k, v] of Object.entries(d)) if (typeof v === "string") deps[k] = v;
  }
  const lock: Record<string, string> = {};
  const lockText = have.get("package-lock.json");
  if (lockText) {
    try {
      const l = JSON.parse(lockText);
      for (const [k, v] of Object.entries<any>(l?.packages || {})) {
        if (k.startsWith("node_modules/") && !k.slice(13).includes("/node_modules/") && typeof v?.version === "string") lock[k.slice(13)] = v.version;
      }
    } catch {
      // A broken lock file: the ranges in package.json
    }
  }
  return { deps, lock };
}

/** The esm.sh name and version (exact or a range) for a package.json entry. */
function wantedVersion(name: string, info: PackageInfo): { name: string; version: string } | { error: string } {
  let range = info.deps[name].trim();
  let real = name;
  const alias = range.match(/^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/);
  if (alias) {
    if (!npmSpec(alias[1]) || npmSpec(alias[1])!.sub) return { error: `package.json: "${name}": "${info.deps[name]}" isn't a valid npm alias.` };
    real = alias[1];
    range = alias[2] || "latest";
  }
  if (/^(file|link|workspace|git|git\+[a-z]+|github|https?):/i.test(range) || /^[\w.-]+\/[\w.-]+(#.*)?$/.test(range)) {
    return { error: `package.json: "${name}": "${info.deps[name]}" isn't a version from npm (git, a folder or a link can't be installed here). Use a version like "^1.2.0".` };
  }
  const locked = info.lock[name];
  return { name: real, version: locked && /^\d+\.\d+\.\d+/.test(locked) ? locked : range || "latest" };
}

/** An esm.sh path as a module name under NPM_DIR (always .mjs or .js). */
function npmModuleName(esmPath: string): string {
  let p = esmPath.replace(/^\/+/, "").replace(/[^A-Za-z0-9@._\-/]/g, "_").replace(/\.\.+/g, "_");
  if (!/\.m?js$/.test(p)) p += ".mjs";
  return NPM_DIR + p;
}

/** esm.sh's resolved "name@version" from a stub module. */
function stubVersion(res: Response, text: string): string | null {
  const m = text.match(/^\/\* esm\.sh - ((?:@[^/@\s]+\/)?[^/@\s]+)@([^\s/]+)/);
  if (m) return m[2];
  const p = res.headers.get("x-esm-path") || "";
  const h = p.match(/^\/(?:@[^/@]+\/)?[^/@]+@([^/]+)\//);
  return h ? h[1] : null;
}

const BROWSERLESS_NODE = new Set(["fs", "fs/promises", "net", "tls", "child_process", "dgram", "cluster", "worker_threads", "http2", "dns", "readline", "repl", "vm", "inspector", "v8", "module"]);

class NpmError extends Error {}

/** Fetches esm.sh modules for one deploy: same origin only, with a time
 *  limit, the size limits and a few at a time. */
class EsmFetcher {
  private deadline = Date.now() + NPM_LIMITS.totalMs;
  bytes = 0;
  count = 0;
  async get(path: string, pkg: string): Promise<{ text: string; res: Response; url: string }> {
    let url = new URL(path, NPM_ORIGIN);
    if (url.origin !== NPM_ORIGIN) throw new NpmError(`${pkg}: esm.sh pointed outside esm.sh (${path.slice(0, 100)}).`);
    for (let hop = 0; ; hop++) {
      const left = this.deadline - Date.now();
      if (left <= 0) throw new NpmError(`Installing the npm packages took longer than ${NPM_LIMITS.totalMs / 1000} s (at ${pkg}). Try again, or use fewer packages.`);
      // Exact-version paths never change: kept in Cloudflare's cache
      const pinned = /@\d+\.\d+\.\d+[^/]*\//.test(url.pathname);
      let res: Response;
      try {
        res = await fetch(url.toString(), {
          redirect: "manual",
          signal: AbortSignal.timeout(Math.min(NPM_LIMITS.fetchMs, left)),
          headers: { "user-agent": "openpolsia-deploy" },
          ...(pinned ? { cf: { cacheEverything: true, cacheTtl: 30 * 86400 } } : {})
        } as RequestInit);
      } catch (e) {
        const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
        throw new NpmError(`${pkg}: esm.sh ${timeout ? "didn't answer in time" : "couldn't be reached"} (${url.pathname.slice(0, 100)}). Try the deploy again.`);
      }
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc && hop < 3) {
        res.body?.cancel().catch(() => {});
        url = new URL(loc, url);
        if (url.origin !== NPM_ORIGIN) throw new NpmError(`${pkg}: esm.sh redirected outside esm.sh.`);
        continue;
      }
      let text: string | null;
      try {
        text = await readText(res, NPM_LIMITS.moduleBytes, this.deadline);
      } catch (e) {
        throw new NpmError(`${pkg}: esm.sh ${(e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError" || e instanceof DeadlineError ? "didn't answer in time" : "broke off its answer"} (${url.pathname.slice(0, 100)}). Try the deploy again.`);
      }
      if (!res.ok) {
        const why = text === null ? "" : text.trim().slice(0, 200);
        throw new NpmError(`${pkg} couldn't be installed: esm.sh answered ${res.status}${why ? ` (${why})` : ""}. Check the name and version in package.json.`);
      }
      if (text === null) throw new NpmError(`${pkg}: one of its modules is over ${Math.round(NPM_LIMITS.moduleBytes / 1024)} KB (${url.pathname.slice(0, 100)}).`);
      if (!/javascript|typescript/i.test(res.headers.get("content-type") || "")) {
        throw new NpmError(`${pkg}: ${url.pathname.slice(0, 100)} isn't JavaScript (${res.headers.get("content-type") || "no type"}); only JavaScript modules can be imported from npm.`);
      }
      this.count++;
      this.bytes += text.length;
      if (this.count > NPM_LIMITS.modules) throw new NpmError(`The npm packages have more than ${NPM_LIMITS.modules} modules (at ${pkg}). Use fewer or smaller packages.`);
      if (this.bytes > NPM_LIMITS.bytes) throw new NpmError(`The npm packages are over ${NPM_LIMITS.bytes / 1024 / 1024} MB together (at ${pkg}). Use fewer or smaller packages.`);
      return { text, res, url: url.pathname + url.search };
    }
  }
}

class DeadlineError extends Error {}

/** A body as text, or null when it is over max bytes; throws after deadline. */
async function readText(res: Response, max: number, deadline: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const left = deadline - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DeadlineError("deadline")), Math.max(0, left));
      })
    ])
      .catch((e) => {
        reader.cancel().catch(() => {});
        throw e;
      })
      .finally(() => clearTimeout(timer));
    if (r.done) break;
    total += r.value.length;
    if (total > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(r.value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(all);
}

/** Run fn over items, a few at a time; the first error stops the rest. */
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  let failed: unknown = null;
  const run = async () => {
    while (!failed && i < items.length) {
      const x = items[i++];
      try {
        await fn(x);
      } catch (e) {
        failed ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
  if (failed) throw failed;
}

/** The npm imports (package + subpath) as modules: the entry module name
 *  of each, and every module they need, with imports rewritten. */
async function installNpm(
  imports: { name: string; sub: string }[],
  info: PackageInfo
): Promise<{ entries: Map<string, string>; modules: Map<string, string>; packages: { name: string; version: string }[]; notes: string[] }> {
  const f = new EsmFetcher();
  const q = "target=es2022";
  // 1. Each import's stub, at the wanted version: the exact version esm.sh chose
  const exact = new Map<string, string>();
  const stubs = new Map<string, { path: string; text: string; url: string }>();
  const key = (x: { name: string; sub: string }) => x.name + x.sub;
  await pool(imports, NPM_LIMITS.concurrency, async (x) => {
    const want = wantedVersion(x.name, info);
    if ("error" in want) throw new NpmError(want.error);
    const path = `/${want.name}@${encodeURIComponent(want.version)}${x.sub}?${q}`;
    const got = await f.get(path, x.name + x.sub);
    const v = stubVersion(got.res, got.text);
    if (!v) throw new NpmError(`${x.name}${x.sub}: esm.sh didn't say which version it chose.`);
    if (!exact.has(x.name)) exact.set(x.name, `${want.name}@${v}`);
    stubs.set(key(x), { path, text: got.text, url: got.url });
  });
  // 2. A stub that imports another direct dependency at a range: fetched
  //    again with ?deps= the exact versions, so both use one copy. Every
  //    stub is fetched at its exact version (a stub for a range may change).
  const realName = new Map([...exact.entries()].map(([n, nv]) => [n, nv.slice(0, nv.lastIndexOf("@"))]));
  await pool(imports, NPM_LIMITS.concurrency, async (x) => {
    const stub = stubs.get(key(x))!;
    const shared = new Set<string>();
    for (const spec of importSpecifiers(stub.text)) {
      for (const [dep, nv] of exact) {
        if (dep === x.name) continue;
        const real = realName.get(dep)!;
        if ((spec.startsWith(`/${real}@`) || spec.startsWith(`/${real}/`) || spec.startsWith(`/${real}?`)) && !spec.startsWith(`/${nv}/`)) shared.add(nv);
      }
    }
    const nv = exact.get(x.name)!;
    const path = `/${nv}${x.sub}?${q}${shared.size ? `&deps=${[...shared].sort().join(",")}` : ""}`;
    if (path === stub.path) return;
    const got = await f.get(path, x.name + x.sub);
    stubs.set(key(x), { path, text: got.text, url: got.url });
  });
  // 3. Everything the stubs import, from esm.sh only
  const modules = new Map<string, string>();
  const names = new Map<string, string>();
  const nameOf = (esmPath: string) => {
    let n = names.get(esmPath);
    if (!n) {
      n = npmModuleName(esmPath);
      const taken = new Set(names.values());
      for (let i = 2; taken.has(n); i++) n = n.replace(/(\.m?js)$/, `~${i}$1`);
      names.set(esmPath, n);
    }
    return n;
  };
  const notes = new Set<string>();
  const seen = new Set<string>();
  const texts = new Map<string, { text: string; url: string; pkg: string }>();
  let level: { path: string; pkg: string }[] = [];
  for (const x of imports) {
    const s = stubs.get(key(x))!;
    seen.add(s.path);
    texts.set(s.path, { text: s.text, url: s.url, pkg: x.name + x.sub });
    level.push(...nextLevel(s.path, s.text, s.url, x.name + x.sub));
  }
  function nextLevel(path: string, text: string, url: string, pkg: string): { path: string; pkg: string }[] {
    const out: { path: string; pkg: string }[] = [];
    for (const spec of importSpecifiers(text)) {
      const target = esmTarget(spec, url, pkg);
      if (target === null) continue;
      const node = target.match(/^\/node\/([a-z_/]+)\.mjs$/);
      if (node && BROWSERLESS_NODE.has(node[1])) notes.add(`${pkg} imports node:${node[1]}, which apps don't have: code that uses it fails when it runs.`);
      if (!seen.has(target)) {
        seen.add(target);
        out.push({ path: target, pkg });
      }
    }
    return out;
  }
  while (level.length) {
    const next: { path: string; pkg: string }[] = [];
    await pool(level, NPM_LIMITS.concurrency, async (m) => {
      const got = await f.get(m.path, m.pkg);
      texts.set(m.path, { text: got.text, url: got.url, pkg: m.pkg });
      next.push(...nextLevel(m.path, got.text, got.url, m.pkg));
    });
    level = next;
  }
  // 4. The modules with their imports pointing at each other's names
  for (const [path, t] of [...texts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const me = nameOf(path);
    modules.set(
      me,
      rewriteSpecifiers(t.text, (spec) => {
        const builtin = runtimeBuiltin(spec);
        if (builtin) return builtin;
        const target = esmTarget(spec, t.url, t.pkg);
        return target === null ? null : relativeSpec(me, nameOf(target));
      })
    );
  }
  const entries = new Map<string, string>();
  for (const x of imports) entries.set(key(x), nameOf(stubs.get(key(x))!.path));
  const packages = [...exact.entries()].map(([name, nv]) => ({ name, version: nv.slice(nv.lastIndexOf("@") + 1) })).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { entries, modules, packages, notes: [...notes] };
}

/** A module of the Workers runtime that an esm.sh module imports. esm.sh
 *  writes a package's `import ... from "cloudflare:workers"` (a Durable
 *  Object helper) as "/cloudflare:workers?target=es2022", a path it can't
 *  serve: the import becomes "cloudflare:workers" again. null: not one. */
export function runtimeBuiltin(spec: string): string | null {
  const m = (spec.startsWith(NPM_ORIGIN + "/") ? spec.slice(NPM_ORIGIN.length) : spec).match(/^\/(cloudflare:[a-z][a-z0-9-]*)(?:[?#].*)?$/);
  return m ? m[1] : null;
}

/** The esm.sh path an import inside an esm.sh module points at; null for
 *  one left as it is: "cloudflare:" modules, and the rest esm.sh never
 *  writes as an import (a bare name, another site: text in a string). */
function esmTarget(spec: string, from: string, pkg: string): string | null {
  if (runtimeBuiltin(spec)) return null;
  if (spec.startsWith(NPM_ORIGIN + "/")) spec = spec.slice(NPM_ORIGIN.length);
  if (/^\/error\.js/.test(spec)) {
    const u = new URL(spec, NPM_ORIGIN);
    const name = u.searchParams.get("name");
    const type = u.searchParams.get("type") || "";
    throw new NpmError(`${pkg} can't run in an app: esm.sh couldn't build it (${type}${name ? `: ${name}` : ""}).${/node/.test(type) ? " It needs Node.js built-ins that apps don't have." : ""}`);
  }
  if (spec.startsWith("/") && !spec.startsWith("//")) return spec;
  if (/^\.\.?\//.test(spec)) {
    const u = new URL(spec, NPM_ORIGIN + from);
    return u.pathname + u.search;
  }
  return null;
}

// ---------- The build ----------

export type BuildResult =
  | { built: false }
  | {
      built: true;
      /** Modules to store with the version (paths under BUILD_DIR) */
      modules: { path: string; content: string }[];
      /** The entry as JavaScript (for the export checks) */
      entrySource: string;
      /** The app's own modules as JavaScript (for the scheduled check) */
      appModules: { path: string; content: string }[];
      typescript: number;
      packages: { name: string; version: string }[];
      npmModules: number;
      npmBytes: number;
      notes: string[];
    };

/**
 * Build a worker app from its files and entry: nothing to do (built: false)
 * for index.js that is plain JavaScript importing only app files that
 * exist; else the modules to store with the version, or an error that
 * names the file or package. Fetches from esm.sh only for npm imports.
 */
export async function buildApp(files: { path: string; content: string }[], entry: string): Promise<BuildResult | { error: string }> {
  await lexerLoaded;
  const have = new Map(files.map((f) => [f.path, f.content]));
  let jsxImportSource = "react";
  const tsconfig = have.get("tsconfig.json");
  if (tsconfig) {
    try {
      const s = parseJsonc(tsconfig)?.compilerOptions?.jsxImportSource;
      if (typeof s === "string" && s) jsxImportSource = s;
    } catch {
      // tsconfig.json is only read for jsxImportSource
    }
  }
  type Target = { kind: "app"; path: string } | { kind: "npm"; key: string } | { kind: "keep" } | { kind: "runtime" };
  const mods = new Map<string, { code: string; ts: boolean; specs: Map<string, Target>; rewrite: boolean }>();
  const npmImports = new Map<string, { name: string; sub: string }>();
  let info: PackageInfo | null | undefined;
  const queue = [entry];
  while (queue.length) {
    const path = queue.shift()!;
    if (mods.has(path)) continue;
    const src = have.get(path)!;
    const ts = isTsPath(path);
    let code = src;
    if (ts) {
      const out = stripTypes(path, src, jsxImportSource);
      if ("error" in out) return { error: `${out.error} (TypeScript is turned into JavaScript without a type check; enums, parameter properties and class decorators work; decorators on members and namespaces don't.)` };
      code = out.code;
    }
    const specs = new Map<string, Target>();
    let rewrite = false;
    const withAttrs = importAssertToWith(code);
    if (withAttrs !== code) {
      code = withAttrs;
      rewrite = true;
    }
    const staticSpecs = new Set(importSpecifiers(code, false));
    for (const spec of new Set(importSpecifiers(code))) {
      const dynamic = !staticSpecs.has(spec);
      if (spec.startsWith("cloudflare:")) {
        specs.set(spec, { kind: "keep" });
        continue;
      }
      if (/(^|\/)__openpolsia(\.js)?$/.test(spec) && isAppFileImport(spec)) {
        specs.set(spec, { kind: "runtime" });
        if (resolvePath(path, spec) !== RUNTIME_MODULE) rewrite = true;
        continue;
      }
      if (isAppFileImport(spec)) {
        const literal = resolvePath(path, spec);
        const found = literal === null ? null : findAppFile(literal, have);
        if (!found) {
          if (dynamic) {
            specs.set(spec, { kind: "keep" });
            continue;
          }
          return { error: `${path} imports "${spec}", which isn't in the app folder (looked for ${literal}${literal && !/\.[a-z0-9]+$/i.test(literal) ? ".ts, .js, /index.ts" : ""}).` };
        }
        specs.set(spec, { kind: "app", path: found });
        if (found !== literal) rewrite = true;
        if (isCodePath(found)) queue.push(found);
        continue;
      }
      if (info === undefined) {
        const got = packageInfo(have);
        if (got && "error" in got) return got;
        info = got;
      }
      const listed = npmSpec(spec);
      if (spec.startsWith("node:") || (NODE_BUILTINS.has(spec.split("/")[0]) && !(listed && info && listed.name in info.deps))) {
        return { error: `${path} imports "${spec}": Node.js built-ins aren't available in apps (no nodejs_compat). Use the Web APIs instead (fetch, crypto.subtle, TextEncoder, URL, streams).` };
      }
      const npm = npmSpec(spec);
      if (!npm) return { error: `${path} imports "${spec.slice(0, 120)}": import app files ("./other.js"), "cloudflare:workers" or an npm package listed in package.json.` };
      if (!info) return { error: `${path} imports "${spec}", and the app has no package.json. Add one with the package in "dependencies", like {"dependencies": {"${npm.name}": "^1.0.0"}} (its real version).` };
      if (!(npm.name in info.deps)) return { error: `${path} imports "${spec}", but package.json doesn't list "${npm.name}" in "dependencies". Add it with a version (like "${npm.name}": "^1.0.0").` };
      npmImports.set(npm.name + npm.sub, npm);
      specs.set(spec, { kind: "npm", key: npm.name + npm.sub });
      rewrite = true;
    }
    mods.set(path, { code, ts, specs, rewrite });
  }
  if (entry === "index.js" && ![...mods.values()].some((m) => m.ts || m.rewrite)) return { built: false };

  // A TypeScript file's `export { A, B } from "./x"` where A is only a type
  // of x: A goes (sucrase can't know; tsc and esbuild drop it too)
  // (until nothing changes: a chain of such re-exports)
  for (let more = true, rounds = 0; more && rounds <= mods.size; rounds++) {
    more = false;
    for (const m of mods.values()) {
      if (!m.ts) continue;
      const code = pruneTypeReExports(m.code, (spec) => {
        const t = m.specs.get(spec);
        const target = t?.kind === "app" ? mods.get(t.path) : undefined;
        return target ? exportNames(target.code) : null;
      });
      if (code !== m.code) {
        m.code = code;
        more = true;
      }
    }
  }

  // npm packages, from esm.sh
  let npm: Awaited<ReturnType<typeof installNpm>> | null = null;
  if (npmImports.size) {
    try {
      npm = await installNpm([...npmImports.values()], info!);
    } catch (e) {
      if (e instanceof NpmError) return { error: e.message };
      throw e;
    }
    // A CommonJS package that esm.sh exports as default only: its named
    // imports read the default object, as wrangler's bundler does
    const npmNames = new Map<string, Set<string> | null>();
    for (const [key, mod] of npm.entries) npmNames.set(key, npmExportNames(mod, npm.modules));
    for (const m of mods.values()) {
      m.code = cjsNamedImports(m.code, (spec) => {
        const t = m.specs.get(spec);
        return t?.kind === "npm" ? (npmNames.get(t.key) ?? null) : null;
      });
    }
  }

  // Which app modules change: TypeScript, rewritten imports, the entry, and
  // (until nothing more changes) every module that imports a changed one
  const changed = new Set<string>([entry]);
  for (const [p, m] of mods) if (m.ts || m.rewrite) changed.add(p);
  for (let more = true; more; ) {
    more = false;
    for (const [p, m] of mods) {
      if (changed.has(p)) continue;
      if ([...m.specs.values()].some((t) => t.kind === "app" && changed.has(t.path))) {
        changed.add(p);
        more = true;
      }
    }
  }
  const outName = (p: string) => (p === entry ? ENTRY_MODULE : SRC_DIR + p + (isTsPath(p) ? ".js" : ""));
  const finalName = (p: string) => (changed.has(p) ? outName(p) : p);
  const out: { path: string; content: string }[] = [];
  const appModules: { path: string; content: string }[] = [];
  let entrySource = "";
  for (const p of [...changed].sort()) {
    const m = mods.get(p)!;
    const me = outName(p);
    const code = rewriteSpecifiers(m.code, (spec) => {
      const t = m.specs.get(spec);
      if (!t || t.kind === "keep") return null;
      if (t.kind === "runtime") return relativeSpec(me, RUNTIME_MODULE);
      if (t.kind === "npm") return relativeSpec(me, npm!.entries.get(t.key)!);
      return relativeSpec(me, finalName(t.path));
    });
    out.push({ path: me, content: code });
    appModules.push({ path: me, content: code });
    if (p === entry) entrySource = code;
  }
  let npmBytes = 0;
  if (npm) {
    for (const [path, content] of npm.modules) {
      out.push({ path, content });
      npmBytes += content.length;
    }
  }
  return {
    built: true,
    modules: out,
    entrySource,
    appModules,
    typescript: [...mods.values()].filter((m) => m.ts).length,
    packages: npm?.packages || [],
    npmModules: npm?.modules.size || 0,
    npmBytes,
    notes: npm?.notes || []
  };
}

/** An app script's source for a built version: its imports of app files
 *  point at the built copies (TypeScript, the entry, rewritten modules),
 *  as the app's own code does. `paths`: every file of the version. */
export function scriptSource(scriptPath: string, src: string, paths: string[]): string {
  const have = new Set(paths);
  if (!have.has(ENTRY_MODULE)) return src;
  return rewriteSpecifiers(src, (spec) => {
    if (!isAppFileImport(spec)) return null;
    const literal = resolvePath(scriptPath, spec);
    const found = literal === null ? null : findAppFile(literal, have);
    if (!found) return null;
    const copy = SRC_DIR + found + (isTsPath(found) ? ".js" : "");
    if (have.has(copy)) return relativeSpec(scriptPath, copy);
    if (isTsPath(found) || found === "index.js") return relativeSpec(scriptPath, ENTRY_MODULE);
    return found === literal ? null : relativeSpec(scriptPath, found);
  });
}

/** A file of the version that a built copy replaces when the app runs. */
export function supersededBy(path: string, have: Set<string>): boolean {
  if (!have.has(ENTRY_MODULE)) return false;
  return path === "index.js" || have.has(SRC_DIR + path) || have.has(SRC_DIR + path + ".js");
}
