// Which file of an app is its entry, and the names of its built modules:
// what a company's object needs of the builder (app-build.ts, which brings
// a TypeScript compiler) to serve an app and read its settings.

export const BUILD_DIR = "__openpolsia/";
/** The built entry module (the wrapper imports it instead of index.js). */
export const ENTRY_MODULE = "__openpolsia/entry.js";
export const SRC_DIR = "__openpolsia/build/";
export const NPM_DIR = "__openpolsia/npm/";
export const RUNTIME_MODULE = "__openpolsia.js";

/** A file that is JavaScript or TypeScript code. */
export const isCodePath = (p: string) => /\.(m?js|m?ts|tsx|jsx)$/i.test(p);

/** A specifier that points at a file of the app itself: relative ("./x.js",
 *  "../x.js") or from the app folder's root ("/node/buffer.mjs"). */
export const isAppFileImport = (spec: string) => /^\.\.?\//.test(spec) || /^\/[^/]/.test(spec);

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

/** A file of the version that a built copy replaces when the app runs. */
export function supersededBy(path: string, have: Set<string>): boolean {
  if (!have.has(ENTRY_MODULE)) return false;
  return path === "index.js" || have.has(SRC_DIR + path) || have.has(SRC_DIR + path + ".js");
}
