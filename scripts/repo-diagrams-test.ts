// Mermaid diagrams on the repo pages: node scripts/check.mjs repo-diagrams.
// A ```mermaid block of a README or .md file page is rendered as code with
// a marker (repo-markdown.ts MERMAID_MARK) that only the renderer can
// write; a page with one loads Mermaid (static/mermaid/, from /repo/-/,
// with its integrity and the page's nonce) and public/repo-mermaid.js.txt,
// which draws each block as an <img> of its SVG; other pages load neither
// and their CSP is as before. Also: what a diagram's source may hold stays
// escaped (</code><script>, javascript: links, click directives), the caps,
// the vendored file against its integrity, the assets binding in
// wrangler.json (the Worker first, so no file is served by itself), the
// routes, and the drawing script run on a fake DOM (strict, no directives
// that loosen it, an image not markup, a failed parse keeps the code).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { renderRepoMarkdown, hasMermaid, MERMAID_MARK, MERMAID_MAX_CHARS, MERMAID_MAX_DIAGRAMS, MERMAID_MAX_TOTAL, MD_RENDER_MAX } from "../src/capabilities/git/pages/repo-markdown";
import { repoBlobPageHTML, repoTreePageHTML, mermaidRunAsset, MERMAID, MERMAID_ASSET, MERMAID_PATH, MERMAID_RUN_PATH, type ReposPageCtx } from "../src/capabilities/git/pages/repos-host";
import { handleRepoSite, repoPageCsp } from "../src/capabilities/git/repos-host";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 6).join("\n  "));
  }
}

const L = { repo: "r", dir: "" };
const RAW = "https://acme-repos.openpolsia.com";
const NONCE = "N0nce-123";
const ctx = (o: Partial<ReposPageCtx> = {}): ReposPageCtx => ({
  companyName: "Acme",
  slug: "acme",
  base: "/repo/acme",
  cloneBase: "https://firmkit.ai/repo/acme",
  raw: { origin: RAW, query: "" },
  api: "/api/repo/acme/r",
  member: false,
  admin: false,
  email: "",
  site: { name: "Firmkit", host: "firmkit.ai" },
  nonce: NONCE,
  path: "/repo/acme/r",
  ...o
});
const repo = { name: "r", folder: "", public: true, files: 1, last_commit: "abc", last_commit_at: "2026-12-01T00:00:00Z", last_message: "m" } as any;
const blob = (path: string, text: string, plain = false) =>
  repoBlobPageHTML(ctx(), { repo, path, sha: "s-" + path + text.length, size: text.length, content: Buffer.from(text).toString("base64") }, { plain });
const scriptTags = (html: string) => html.match(/<script\b[^>]*>/g) || [];

const FIRM = [
  "# Socialletter",
  "",
  "```mermaid",
  "flowchart LR",
  "  subgraph In[Inputs]",
  "    A[Founder<br/>writes] --> B{Review}",
  "  end",
  "  B -->|yes| C[Send]",
  "```",
  "",
  "```mermaid",
  "sequenceDiagram",
  "  Alice->>Bob: Hi <b>there</b>",
  "```",
  "",
  "```mermaid",
  "stateDiagram-v2",
  "  [*] --> Draft",
  "  Draft --> Sent",
  "```"
].join("\n");

const EVIL = [
  "```mermaid",
  "flowchart TD",
  '  A["</code></pre><script>alert(1)</script>"] --> B',
  '  click A "javascript:alert(2)"',
  "  click B callback",
  '  C["<img src=x onerror=alert(3)>"]',
  "  %%{init: {\"securityLevel\": \"loose\", \"themeCSS\": \"body{display:none}\"}}%%",
  "</code></pre><script>alert(4)</script>",
  "```"
].join("\n");

await test("a ```mermaid block: its code, escaped, in the marked <pre> the drawing script looks for", () => {
  const html = renderRepoMarkdown(FIRM, L);
  assert.equal(html.split(MERMAID_MARK).length - 1, 3, "three diagrams");
  assert.equal(MERMAID_MARK, '<pre data-lang="mermaid" data-mermaid>');
  assert.ok(html.includes(`${MERMAID_MARK}<code>flowchart LR\n  subgraph In[Inputs]\n    A[Founder&lt;br/&gt;writes] --&gt; B{Review}`), "the source as text");
  assert.ok(html.includes("Alice-&gt;&gt;Bob: Hi &lt;b&gt;there&lt;/b&gt;"));
  assert.ok(hasMermaid(html));
  // Mermaid, MERMAID, ~~~mermaid: the same
  assert.ok(hasMermaid(renderRepoMarkdown("~~~Mermaid\ngraph TD\nA-->B\n~~~", L)));
  assert.ok(hasMermaid(renderRepoMarkdown("```MERMAID title\ngraph TD\nA-->B\n```", L)));
  // Inside a list or a quote too
  assert.ok(hasMermaid(renderRepoMarkdown("- item\n\n  ```mermaid\n  graph TD\n  A-->B\n  ```", L)));
  assert.ok(hasMermaid(renderRepoMarkdown("> ```mermaid\n> graph TD\n> A-->B\n> ```", L)));
});

await test("what a diagram's source holds stays text: </code><script>, javascript: links, click directives, HTML labels, init directives", () => {
  const html = renderRepoMarkdown(EVIL, L);
  assert.ok(hasMermaid(html));
  assert.ok(!/<script|<img|<\/code><\/pre><script/i.test(html.replace(/<\/code><\/pre>\n$/, "")), html);
  assert.equal(html.split("<pre").length - 1, 1, "one block");
  assert.ok(html.includes("&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;alert(4)&lt;/script&gt;"));
  assert.ok(html.includes("click A &quot;javascript:alert(2)&quot;") && !html.includes('href="javascript'), "a click line is text");
  assert.ok(html.includes("&lt;img src=x onerror=alert(3)&gt;"));
  // Only the renderer writes the marker: typed in a file it is text
  const typed = renderRepoMarkdown(`${MERMAID_MARK}<code>graph TD</code></pre>\n\n\`${MERMAID_MARK}\`\n\n    ${MERMAID_MARK}`, L);
  assert.ok(!hasMermaid(typed), typed);
  // Another language with "mermaid" in it, or an info string trick: not a diagram
  for (const src of ["```mermaidx\ngraph TD\n```", "```js mermaid\nx\n```", "```\nmermaid\n```"]) assert.ok(!hasMermaid(renderRepoMarkdown(src, L)), src);
  // Quotes in the info string are dropped: the block is a diagram, no attribute gets out
  const quoted = renderRepoMarkdown('```mermaid" data-x="1\ngraph TD\n```', L);
  assert.ok(quoted.startsWith(MERMAID_MARK + "<code>") && !quoted.includes("data-x"), quoted);
});

await test("caps: at most MERMAID_MAX_DIAGRAMS a file, MERMAID_MAX_CHARS each; an empty block is code", () => {
  const many = Array.from({ length: MERMAID_MAX_DIAGRAMS + 5 }, (_, i) => "```mermaid\ngraph TD\nA" + i + "-->B\n```").join("\n\n");
  const html = renderRepoMarkdown(many, L);
  assert.equal(html.split(MERMAID_MARK).length - 1, MERMAID_MAX_DIAGRAMS);
  assert.equal(html.split('<pre data-lang="mermaid">').length - 1, 5, "the rest: code");
  const big = "```mermaid\ngraph TD\n" + "A-->B\n".repeat(Math.ceil(MERMAID_MAX_CHARS / 6)) + "```";
  assert.ok(!hasMermaid(renderRepoMarkdown(big, L)) && renderRepoMarkdown(big, L).includes('<pre data-lang="mermaid"><code>'), "too large: code");
  assert.ok(!hasMermaid(renderRepoMarkdown("```mermaid\n\n```", L)));
  // 100,000 characters of diagrams a file: the one that would pass it stays code, a smaller one after it fits
  const part = "```mermaid\ngraph TD\n" + "A-->B\n".repeat(4200) + "```";
  const file = [part, part, part, part, "```mermaid\ngraph TD\nA-->B\n```"].join("\n\n");
  assert.ok(file.length < MD_RENDER_MAX, "the file itself is rendered whole");
  const total = renderRepoMarkdown(file, L);
  assert.equal(total.split(MERMAID_MARK).length - 1, 4, "three of 25,208 and the small one");
  assert.equal(total.split('<pre data-lang="mermaid"><code>').length - 1, 1, "the fourth large one: code");
  assert.equal(MERMAID_MAX_TOTAL, 100_000);
  assert.equal(MERMAID_MAX_CHARS, 50_000);
  assert.ok(MERMAID_MAX_DIAGRAMS <= 20);
});

await test("a page with a diagram loads Mermaid and the drawing script from our origin, with the nonce and Mermaid's integrity, in that order; other pages neither", () => {
  const page = blob("FIRM.md", FIRM);
  const tags = scriptTags(page);
  const run = mermaidRunAsset();
  assert.ok(page.includes(`<script src="${MERMAID_PATH}" integrity="${MERMAID.integrity}" nonce="${NONCE}" defer></script><script src="${MERMAID_RUN_PATH}?v=${run.version}" nonce="${NONCE}" defer></script>`), tags.join("\n"));
  assert.equal(MERMAID_PATH, `/repo/-/mermaid-${MERMAID.version}.min.js`);
  for (const t of tags) assert.ok(t.includes(`nonce="${NONCE}"`), "every script has the nonce: " + t);
  for (const t of tags) assert.ok(!/src="(https?:)?\/\//.test(t), "no script from elsewhere: " + t);
  // The README of a folder too
  const tree = repoTreePageHTML(ctx(), { repo, path: "", entries: [{ name: "README.md", dir: false }], entryTotal: 1, commits: [], commitsMore: false, readme: { path: "README.md", text: FIRM, size: FIRM.length, sha: "x" } } as any);
  assert.ok(tree.includes(MERMAID_PATH) && tree.includes(MERMAID_RUN_PATH));
  // No diagram, its code view (?plain=1), a code file, a .mmd file: no Mermaid
  for (const [what, html] of [
    ["no diagram", blob("a.md", "# Hi\n\n```js\nx\n```")],
    ["Code view", blob("FIRM.md", FIRM, true)],
    ["a JS file with the marker's text", blob("a.js", `"${MERMAID_MARK}"`)],
    ["a .mmd file", blob("a.mmd", "graph TD\nA-->B")],
    ["a README that is not Markdown", repoTreePageHTML(ctx(), { repo, path: "", entries: [], entryTotal: 0, commits: [], commitsMore: false, readme: { path: "README.txt", text: FIRM, size: 9, sha: "y" } } as any)]
  ] as const) {
    assert.ok(!html.includes("/repo/-/mermaid") && !html.includes(MERMAID_RUN_PATH) && !hasMermaid(html), what);
  }
});

await test("the CSP: as strict as before; blob: images only on a page with a diagram (its drawings), never scripts from anywhere but the nonce", () => {
  const withDiagram = repoPageCsp(blob("FIRM.md", FIRM), NONCE, RAW);
  const without = repoPageCsp(blob("a.md", "# Hi"), NONCE, RAW);
  assert.equal(
    without,
    `default-src 'none'; script-src 'nonce-${NONCE}'; style-src 'unsafe-inline'; img-src 'self' ${RAW}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
  );
  assert.equal(withDiagram, without.replace(`img-src 'self' ${RAW}`, `img-src 'self' ${RAW} blob:`));
  assert.ok(!/unsafe-eval|strict-dynamic|script-src[^;]*(self|https?:|blob:|data:)/.test(withDiagram), withDiagram);
  assert.ok(!/frame-src|worker-src|font-src|data:/.test(withDiagram));
  // A page without a nonce runs no script, diagram or not
  assert.ok(repoPageCsp(blob("FIRM.md", FIRM)).includes("script-src 'none'") && !repoPageCsp(blob("FIRM.md", FIRM)).includes("blob:"));
});

await test("Mermaid as vendored: the file matches the integrity the pages ask for; a Workers static asset the Worker serves itself (run_worker_first), not in its code", () => {
  const file = readFileSync("static" + MERMAID_ASSET);
  assert.equal("sha384-" + createHash("sha384").update(file).digest("base64"), MERMAID.integrity, "run node scripts/vendor-mermaid.mjs <version> and put its integrity in MERMAID");
  assert.ok(file.length > 1_000_000 && file.subarray(0, 4000).toString().includes("mermaid"));
  assert.ok(/^\d+\.\d+\.\d+$/.test(MERMAID.version), "an exact version");
  // What the drawing script relies on, in this build (a new version must keep it; the browser check runs it)
  const code = file.toString("utf8");
  assert.match(code, /\.dompurifyConfig\?\w+=\w+\.sanitize\(\w+\(\w+,\w+\),\w+\.dompurifyConfig\)/, "labels: sanitized with our dompurifyConfig (sanitizeText)");
  assert.ok(code.includes('secure:["secure","securityLevel","startOnLoad","maxTextSize","suppressErrorRendering","maxEdges"]'), "a diagram can't set the secure keys");
  assert.match(code, /setClickFun\(\w+,\w+,\w+\)\{if\(\w+\(\)\.securityLevel!=="loose"/, "click callbacks only with securityLevel loose");
  assert.ok(code.includes('securityLevel:"strict"'), "strict by default");
  const wr = JSON.parse(readFileSync("wrangler.json", "utf8"));
  assert.deepEqual(wr.assets, { directory: "./static", binding: "ASSETS", run_worker_first: true }, "every request reaches the Worker first: nothing in static/ is served by itself, on any host");
  for (const [name, env] of Object.entries(wr.env || {}) as [string, any][]) if (env.assets) assert.deepEqual(env.assets, wr.assets, name);
  // Only Mermaid and its licence, and the connect video's files (first-run.ts
  // CONNECT_VIDEO; first-run-test checks them), in static/ (each file there is uploaded)
  const video = ["video", "video/connect-claude.mp4", "video/connect-claude.jpg", "video/connect-claude.en.vtt"];
  assert.deepEqual(readdirSync("static", { recursive: true }).map(String).sort(), ["mermaid", "mermaid/LICENSE", "mermaid" + MERMAID_ASSET.slice("/mermaid".length), ...video].sort());
  // Never imported by the Worker's code
  const src = (readdirSync("src", { recursive: true }) as string[]).filter((f) => /\.(ts|js)$/.test(f));
  for (const f of src) assert.ok(!/(from\s+|import\(\s*|require\(\s*)["'](mermaid(\/[^"']*)?|[^"']*static\/mermaid[^"']*|[^"']*\/mermaid[^"'/]*\.m?js)["']/.test(readFileSync("src/" + f, "utf8")), "src/" + f + " imports Mermaid");
});

await test("the routes: Mermaid from the assets, cached for good (its version in its name); the drawing script like the highlighter; nothing without the binding", async () => {
  const asked: string[] = [];
  const env: any = { ASSETS: { fetch: async (r: Request) => (asked.push(r.url), new Response("/*mermaid*/", { headers: { "Content-Type": "application/octet-stream", "Set-Cookie": "x=1" } })) } };
  const deps: any = { viewer: async () => null, signIn: async () => null };
  const get = (path: string, e = env, method = "GET") => handleRepoSite(new Request("https://firmkit.ai" + path, { method }), e, new URL("https://firmkit.ai" + path), deps);
  const res = (await get(MERMAID_PATH))!;
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "/*mermaid*/");
  assert.deepEqual(asked, ["https://firmkit.ai" + MERMAID_ASSET]);
  assert.equal(res.headers.get("content-type"), "text/javascript;charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(res.headers.get("set-cookie"), null, "only our headers");
  assert.equal((await get(MERMAID_PATH, env, "HEAD"))!.status, 200);
  assert.equal((await get(MERMAID_PATH, {}))!.status, 404, "no binding (tests, a build without assets)");
  assert.equal((await get(MERMAID_PATH, { ASSETS: { fetch: async () => new Response("nope", { status: 404 }) } }))!.status, 404);
  const other = (await get("/repo/-/mermaid-1.0.0.min.js", env))!;
  assert.ok(other.status === 404 && !/javascript/.test(other.headers.get("content-type") || ""), "another version: not there");
  assert.equal(asked.length, 2, "nothing else asked of the assets");
  const run = mermaidRunAsset();
  const js = (await get(`${MERMAID_RUN_PATH}?v=${run.version}`))!;
  assert.equal(await js.text(), run.body);
  assert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal((await get(`${MERMAID_RUN_PATH}?v=old`))!.headers.get("cache-control"), "public, max-age=300");
  assert.equal(js.headers.get("content-type"), "text/javascript;charset=utf-8");
});

// ---------- The drawing script, on a fake DOM ----------

class El {
  kids: El[] = [];
  parentNode: El | null = null;
  attrs: Record<string, string> = {};
  hidden = false;
  className = "";
  text = "";
  [k: string]: any;
  constructor(public tag: string) {}
  get textContent(): string {
    return this.text + this.kids.map((k) => k.textContent).join("");
  }
  set textContent(v: string) {
    this.text = v;
    this.kids = [];
  }
  appendChild(n: El) {
    n.parentNode = this;
    this.kids.push(n);
    return n;
  }
  insertBefore(n: El, ref: El | null) {
    n.parentNode = this;
    const i = ref ? this.kids.indexOf(ref) : -1;
    if (i < 0) this.kids.push(n);
    else this.kids.splice(i, 0, n);
    return n;
  }
  listeners: Record<string, ((e: any) => void)[]> = {};
  addEventListener(t: string, f: (e: any) => void) {
    (this.listeners[t] ||= []).push(f);
  }
  fire(t: string, e: any = {}) {
    for (const f of this.listeners[t] || []) f(e);
  }
  setAttribute(n: string, v: string) {
    this.attrs[n] = v;
  }
  removeChild(n: El) {
    this.kids = this.kids.filter((k) => k !== n);
    n.parentNode = null;
    return n;
  }
  get nextSibling(): El | null {
    const k = this.parentNode?.kids || [];
    return k[k.indexOf(this) + 1] || null;
  }
  querySelector(q: string) {
    return q === "code" ? this.kids.find((k) => k.tag === "code") || null : null;
  }
  set innerHTML(_v: string) {
    throw new Error("innerHTML used");
  }
}

/** Runs the served drawing script on `sources` with a fake Mermaid; what it did */
async function runDrawing(sources: string[], mermaid: any, svgOk = true) {
  const article = new El("article");
  const pres = sources.map((s) => {
    const pre = new El("pre");
    const code = new El("code");
    code.text = s;
    pre.appendChild(code);
    article.appendChild(pre);
    return pre;
  });
  const blobs: { type: string; text: string }[] = [];
  const revoked: string[] = [];
  const images: any[] = [];
  const body = new El("body");
  const keys: ((e: any) => void)[] = [];
  const win: any = {
    mermaid,
    document: {
      body,
      querySelectorAll: (q: string) => (q === "pre[data-mermaid]" ? pres : []),
      createElement: (t: string) => new El(t),
      addEventListener: (t: string, f: (e: any) => void) => t === "keydown" && keys.push(f),
      removeEventListener: (t: string, f: (e: any) => void) => t === "keydown" && keys.splice(keys.indexOf(f), 1)
    },
    Image: class extends El {
      constructor() {
        super("img");
        images.push(this);
      }
    },
    Blob: class {
      constructor(parts: string[], o: { type: string }) {
        blobs.push({ type: o.type, text: parts.join("") });
      }
    },
    URL: { createObjectURL: () => "blob:https://firmkit.ai/" + blobs.length, revokeObjectURL: (u: string) => revoked.push(u) },
    DOMParser: class {
      parseFromString(s: string, type: string) {
        assert.equal(type, "text/html", "parsed as HTML (Mermaid's labels), serialized as XML");
        const ok = svgOk && /^<svg[\s>]/.test(s);
        const vb = /viewBox="([^"]*)"/.exec(s)?.[1] || "";
        const root: any = {
          nodeName: ok ? "svg" : "html",
          a: { viewBox: vb, style: "max-width: 100px;", width: "100%" } as Record<string, string>,
          getAttribute(n: string) {
            return this.a[n] ?? null;
          },
          setAttribute(n: string, v: string) {
            this.a[n] = v;
          },
          removeAttribute(n: string) {
            delete this.a[n];
          }
        };
        return { body: { firstElementChild: root } };
      }
    },
    XMLSerializer: class {
      serializeToString(r: any) {
        return `<svg ${Object.entries(r.a).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`;
      }
    },
    setTimeout: (f: () => void) => setImmediate(f),
    Promise,
    Array,
    String,
    Math,
    Number,
    Error
  };
  win.window = win;
  vm.runInNewContext(mermaidRunAsset().body, win);
  for (let i = 0; i < 400; i++) await new Promise((r) => setImmediate(r));
  return { article, pres, blobs, revoked, images, body, keys };
}

const fakeMermaid = (fail: (text: string) => string | null = () => null) => {
  const calls: any = { init: [] as any[], render: [] as string[], bind: 0 };
  return {
    calls,
    initialize: (c: any) => calls.init.push(c),
    parse: async (t: string) => {
      const why = fail(t);
      if (why) throw new Error(why + "\nmore lines");
      return { diagramType: "flowchart" };
    },
    render: async (id: string, t: string) => {
      calls.render.push(id + ":" + t);
      return { svg: `<svg id="${id}" viewBox="0 0 120.5 80" style="max-width: 120px;"><g/></svg>`, bindFunctions: () => calls.bind++ };
    }
  };
};

await test("the drawing script: Mermaid strict, not started by itself, and a diagram can't loosen it (secure keys)", async () => {
  const m = fakeMermaid();
  await runDrawing(["graph TD\nA-->B"], m);
  assert.equal(m.calls.init.length, 1);
  const c = m.calls.init[0];
  assert.equal(c.securityLevel, "strict");
  assert.equal(c.startOnLoad, false);
  assert.equal(c.suppressErrorRendering, true);
  assert.equal(c.maxTextSize, MERMAID_MAX_CHARS);
  for (const k of ["secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering", "dompurifyConfig", "themeCSS", "themeVariables", "fontFamily", "altFontFamily", "htmlLabels"]) assert.ok(c.secure.includes(k), k + " can't be set by a diagram");
  // Labels: nothing that loads or links, on top of Mermaid's strict pass
  for (const t of ["style", "img", "image", "picture", "source", "video", "audio", "iframe", "object", "embed", "a", "form", "use", "svg"]) assert.ok(c.dompurifyConfig.FORBID_TAGS.includes(t), t);
  for (const a of ["style", "src", "srcset", "href", "xlink:href", "background", "poster"]) assert.ok(c.dompurifyConfig.FORBID_ATTR.includes(a), a);
  assert.equal(c.dompurifyConfig.ADD_TAGS, undefined);
  assert.equal(c.dompurifyConfig.ADD_ATTR, undefined);
  assert.equal(m.calls.bind, 0, "no click callbacks bound");
});

await test("the drawing script: each diagram an <img> of its SVG (a blob: URL), sized, the code hidden; nothing put in the page as markup", async () => {
  const m = fakeMermaid();
  const { article, pres, blobs, images, revoked, body, keys } = await runDrawing(["%%{init: {}}%%\nflowchart LR\nA-->B", "sequenceDiagram\nA->>B: hi"], m);
  assert.deepEqual(m.calls.render, ["mmd-0:%%{init: {}}%%\nflowchart LR\nA-->B", "mmd-1:sequenceDiagram\nA->>B: hi"], "one after the other, with the source as text");
  assert.equal(blobs.length, 2);
  assert.equal(blobs[0].type, "image/svg+xml");
  assert.ok(blobs[0].text.includes('width="121"') && blobs[0].text.includes('height="80"') && !blobs[0].text.includes("max-width"), blobs[0].text);
  assert.equal(images.length, 2);
  assert.equal(images[0].src, "blob:https://firmkit.ai/1");
  assert.equal(images[0].alt, "Diagram (flowchart)");
  assert.equal(images[1].alt, "Diagram (sequenceDiagram)");
  assert.ok(pres.every((p) => p.hidden), "the code hidden");
  assert.deepEqual(article.kids.map((k) => k.tag), ["figure", "pre", "figure", "pre"]);
  assert.deepEqual(article.kids[0].kids.map((k) => k.tag), ["button"], "the image in a button");
  const button = article.kids[0].kids[0];
  assert.equal(button.type, "button");
  assert.equal(button.className, "mermaid-open");
  assert.equal(button.kids[0], images[0]);
  // A click: the same image full size over the page; a click or Esc closes it
  button.fire("click");
  assert.equal(body.kids.length, 1);
  const overlay = body.kids[0];
  assert.equal(overlay.className, "mermaid-overlay");
  assert.equal(overlay.attrs.role, "dialog");
  assert.equal(overlay.kids[0].src, "blob:https://firmkit.ai/1");
  assert.equal(overlay.kids[0].width, 121);
  keys.slice().forEach((f) => f({ key: "a" }));
  assert.equal(body.kids.length, 1, "another key: stays");
  keys.slice().forEach((f) => f({ key: "Escape" }));
  assert.equal(body.kids.length, 0, "Esc closes");
  assert.equal(keys.length, 0, "and stops listening");
  button.fire("click");
  body.kids[0].fire("click");
  assert.equal(body.kids.length, 0, "a click closes");
  assert.deepEqual(revoked, [], "kept for the full-size view");
  // An image that doesn't load: the code back, with a note
  images[1].onerror();
  assert.equal(pres[1].hidden, false);
  assert.deepEqual(revoked, ["blob:https://firmkit.ai/2"]);
  assert.deepEqual(article.kids.map((k) => k.tag), ["figure", "pre", "pre", "p"]);
});

await test("the drawing script: a diagram that doesn't parse stays its code, with a note in text; the next one is still drawn; no Mermaid: all code", async () => {
  const m = fakeMermaid((t) => (t.startsWith("bad") ? "Parse error on line 1: <img src=x onerror=alert(1)>" : null));
  const { article, pres, images } = await runDrawing(["bad diagram", "graph TD\nA-->B"], m);
  assert.equal(pres[0].hidden, false);
  const note = article.kids[1];
  assert.equal(note.tag, "p");
  assert.equal(note.className, "mermaid-note");
  assert.equal(note.textContent, "This diagram couldn't be drawn: Parse error on line 1: <img src=x onerror=alert(1)>. Here is its code.", "text, never markup");
  assert.equal(images.length, 1, "the second one drawn");
  // Rendering that throws, or an SVG that isn't one
  const thrower = { ...fakeMermaid(), render: async () => { throw new Error("boom"); } };
  const t = await runDrawing(["graph TD\nA-->B"], thrower);
  assert.equal(t.pres[0].hidden, false);
  assert.ok(t.article.kids[1].textContent.includes("boom"));
  const notSvg = await runDrawing(["graph TD\nA-->B"], fakeMermaid(), false);
  assert.equal(notSvg.pres[0].hidden, false);
  assert.equal(notSvg.images.length, 0);
  // Mermaid didn't load (blocked, offline): the code, with a note
  const none = await runDrawing(["graph TD\nA-->B"], undefined);
  assert.equal(none.pres[0].hidden, false);
  assert.ok(none.article.kids[1].textContent.includes("can't be drawn right now"));
});

await test("the drawing script: a diagram whose styles would load something, or with an image shape, stays code with a note", async () => {
  const bad = [
    "flowchart LR\n  classDef x fill:url(/a)",
    "flowchart LR\n  style A fill:URL ( /a )",
    "flowchart LR\n  style A background:image-set('/a' 1x)",
    "flowchart LR\n  style A background:-webkit-image-set('/a' 1x)",
    "%%{init: {\"themeCSS\": \"@import '/a';\"}}%%\nflowchart LR\n  A",
    "flowchart LR\n  classDef x fill:\\75 rl(/a)",
    "---\nconfig:\n  themeVariables:\n    primaryColor: \"red;background:\\x75rl(/a)\"\n---\nflowchart LR\n  A",
    '%%{init: {"themeVariables": {"primaryColor": "\\u0075rl(/a)"}}}%%\nflowchart LR\n  A',
    'flowchart TD\n  A@{ img: "/a", label: "x" }',
    'flowchart TD\n  A@{img:"/a"}'
  ];
  const m = fakeMermaid();
  const r = await runDrawing([...bad, "flowchart LR\n  A[Upload an image (png)] --> B[C:/users/x]\n  style A fill:#f9f,stroke:#333"], m);
  assert.equal(m.calls.render.length, 1, "only the last one");
  assert.ok(r.pres.slice(0, bad.length).every((p) => !p.hidden));
  assert.equal(r.article.kids.filter((k) => k.className === "mermaid-note").length, bad.length);
  assert.ok(r.article.kids[1].textContent.includes("asks for an image or an outside style"));
});

await test("the drawing script: 100,000 characters of diagrams a page at most; a pause between diagrams", async () => {
  const m = fakeMermaid();
  const big = "graph TD\n" + "A-->B\n".repeat(Math.floor(40_000 / 6));
  await runDrawing([big, big, big, "graph TD\nA-->B"], m);
  assert.deepEqual(m.calls.render.map((r: string) => r.split(":")[0]), ["mmd-0", "mmd-1", "mmd-3"], "the third would pass 100,000 and stays code; the small one after it still fits");
  assert.ok(/setTimeout\(function \(\) \{ draw\(i \+ 1\); \}, 0\)/.test(mermaidRunAsset().body), "a pause for the page between diagrams");
});

await test("the drawing script: at most 20 diagrams and 50,000 characters each; it builds nodes, never markup", async () => {
  const m = fakeMermaid();
  const r = await runDrawing([...Array.from({ length: 25 }, (_, i) => "graph TD\nA" + i), "x".repeat(MERMAID_MAX_CHARS + 1)], m);
  assert.equal(m.calls.render.length, 20);
  const big = await runDrawing(["graph TD\n" + "x".repeat(MERMAID_MAX_CHARS)], fakeMermaid());
  assert.equal(big.images.length, 0, "too large: left as code");
  assert.ok(r.images.length === 20);
  const body = mermaidRunAsset().body;
  const ours = body.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|bindFunctions|appendChild\(\s*out|\.svg\s*\)?\s*;?\s*pre\./.test(ours), "nodes and text only");
  assert.ok(/securityLevel:\s*"strict"/.test(ours) && /startOnLoad:\s*false/.test(ours));
});

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\n${passed} tests passed`);
if (failed) process.exit(1);
