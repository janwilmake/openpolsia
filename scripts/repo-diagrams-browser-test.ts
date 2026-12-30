// Mermaid diagrams in a real browser: node scripts/check.mjs repo-diagrams.
// The vendored Mermaid (static/mermaid/) and the drawing script
// (public/repo-mermaid.js.txt) on a file page as the site makes it (its
// HTML and CSP), in headless Chrome: the four kinds of diagram a FIRM.md has
// (flowchart LR with subgraphs and <br/>, flowchart TD, sequenceDiagram,
// stateDiagram-v2) are drawn as images; one that doesn't parse stays code;
// and hostile ones (HTML in labels, classDef/style lines, init directives,
// front matter config, image shapes, click lines, CSS escapes) neither run
// script nor make the visitor's browser ask for anything, also while
// Mermaid draws in the page. Each request the page makes is counted here.
// Chrome: CHROME, else where macOS or Linux has it. Without one it says so
// and passes, except in CI (GitHub's runners have Chrome).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoBlobPageHTML, mermaidRunAsset, MERMAID_ASSET, MERMAID_PATH, MERMAID_RUN_PATH } from "../src/capabilities/git/pages/repos-host";
import { repoPageCsp } from "../src/capabilities/git/repos-host";

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));
if (!CHROME) {
  if (process.env.CI) throw new Error("no Chrome for the browser check (set CHROME)");
  console.log("skip the browser check: no Chrome here (set CHROME)");
  process.exit(0);
}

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

const GOOD = [
  ["flowchart LR", "  subgraph Customer[Customer, no login]", "    L[Landing page] --> E[Emails]", "    E --> U[Upload pages<br/>per concept]", "  end", "  subgraph App[The app]", "    DB[(Users, concepts,<br/>uploads)]", "  end", "  U --> DB", "  DB -->|every action| M[Email to all admins]"],
  ["flowchart TD", "  A[Prospect] --> B{Wants it?}", "  B -->|yes| C[Paywall link]", "  B -->|no| D[Follow up]", "  C --> E[Status onboarding<br/>welcome email]"],
  ["sequenceDiagram", "  participant C as Customer", "  participant E as Editor", "  C->>E: Uploads footage", "  alt incomplete", "    E->>C: What is still needed", "  else complete", "    E->>C: Edited video", "  end"],
  ["stateDiagram-v2", "  [*] --> new", "  new --> onboarding: paid", "  onboarding --> active: first letter", "  active --> cancelled: cancels", "  cancelled --> [*]"]
];
const BROKEN = ["flowchart LR", "  A --> ", "  this is not mermaid (("];
/** Each asks for /hit/<what> somehow; none may reach the server */
const HOSTILE: Record<string, string[]> = {
  // Drawn: Mermaid's sanitizer with ours (PURIFY), the secure keys
  labels: ["flowchart LR", `  A["<img src='/hit/label-img'> <span style='color:red'>s</span>"] --> B["<svg><image href='/hit/label-image'/></svg><a href='/hit/label-a'>a</a><video poster='/hit/label-poster'></video>"]`, `  C["<picture><source srcset='/hit/label-srcset'></picture><object data='/hit/label-object'></object><iframe src='/hit/label-iframe'></iframe><input type=image src='/hit/label-input'>"]`],
  init: [`%%{init: {"securityLevel": "loose", "dompurifyConfig": {"ADD_TAGS": ["img"], "FORBID_TAGS": [], "FORBID_ATTR": []}, "htmlLabels": true, "themeCSS": ".label{color:red}"}}%%`, "flowchart LR", `  A["<img src='/hit/after-init'>"] --> B`, `  click A call alert(1)`],
  frontmatter: ["---", "config:", "  securityLevel: loose", "  dompurifyConfig:", "    ADD_TAGS: [img]", "    FORBID_TAGS: []", "---", "flowchart LR", `  A["<img src='/hit/fm-img'>"] --> B`],
  clicks: ["flowchart LR", "  A --> B", `  click A href "/hit/click-href"`, `  click B call alert(2)`, `  click A "javascript:alert(3)"`],
  sequence: ["sequenceDiagram", "  A->>B: <img src='/hit/seq-img'> hi", "  link A: Doc @ /hit/seq-link"],
  // Not drawn: their styles would load something, or an image shape
  styles: ["flowchart LR", "  A --> B", "  classDef bad fill:url(/hit/classdef),stroke:#333", "  class A bad", "  style B fill:url(/hit/style)", "  linkStyle 0 stroke:url(/hit/linkstyle)"],
  css: [`%%{init: {"themeCSS": ".node rect{fill:url(/hit/themecss)}", "themeVariables": {"primaryColor": "red;background-image:url(/hit/themevar)"}, "fontFamily": "x;background:url(/hit/font)"}}%%`, "flowchart LR", "  A --> B"],
  shape: ["flowchart TD", `  A@{ img: "/hit/shape", label: "x", pos: "t", h: 60, constraint: "on" }`, "  A --> B"],
  escapes: ["flowchart LR", "  A --> B", "  classDef e fill:\\75 rl(/hit/escape)", "  class A e"]
};
const DRAWN = ["labels", "init", "frontmatter", "clicks", "sequence"];
const md = [
  "# Diagrams",
  ...GOOD.flatMap((g) => ["", "```mermaid", ...g, "```"]),
  "",
  "```mermaid",
  ...BROKEN,
  "```",
  ...Object.values(HOSTILE).flatMap((h) => ["", "```mermaid", ...h, "```"])
].join("\n");

// ---------- The site, as far as this page goes ----------

const hits: string[] = [];
const other: string[] = [];
const repo = { name: "r", folder: "", public: true, files: 1, last_commit: "abc", last_commit_at: "2026-12-01T00:00:00Z", last_message: "m" } as any;
let origin = "";
const server: Server = createServer((req, res) => {
  const path = req.url || "/";
  if (path.startsWith("/hit/")) hits.push(path);
  if (path === "/repo/acme/r/blob/FIRM.md") {
    const nonce = "n" + Math.random().toString(36).slice(2);
    const ctx = { companyName: "Acme", slug: "acme", base: "/repo/acme", cloneBase: origin + "/repo/acme", raw: { origin, query: "" }, api: "", member: false, admin: false, email: "", site: { name: "Firmkit", host: "firmkit.ai" }, nonce, path };
    const body = repoBlobPageHTML(ctx, { repo, path: "FIRM.md", sha: "s", size: md.length, content: Buffer.from(md).toString("base64") });
    res.writeHead(200, { "Content-Type": "text/html;charset=utf-8", "Content-Security-Policy": repoPageCsp(body, nonce, origin) });
    return res.end(body);
  }
  if (path === MERMAID_PATH) {
    res.writeHead(200, { "Content-Type": "text/javascript;charset=utf-8" });
    return res.end(readFileSync("static" + MERMAID_ASSET));
  }
  if (path.startsWith(MERMAID_RUN_PATH)) {
    res.writeHead(200, { "Content-Type": "text/javascript;charset=utf-8" });
    return res.end(mermaidRunAsset().body);
  }
  if (!path.startsWith("/hit/") && path !== "/favicon.svg") other.push(path);
  res.writeHead(404);
  res.end();
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// ---------- Chrome, over its debugging protocol ----------

const home = mkdtempSync(join(tmpdir(), "op-diagrams-"));
const port = 9300 + Math.floor(Math.random() * 600);
const chrome: ChildProcess = spawn(CHROME, ["--headless=new", "--use-mock-keychain", "--disable-gpu", "--no-first-run", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${home}`, "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let target: { webSocketDebuggerUrl: string } | null = null;
for (let i = 0; i < 100 && !target; i++) {
  await sleep(200);
  target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l: any[]) => l.find((x) => x.type === "page")).catch(() => null);
}
const events: string[] = [];
let ws: WebSocket | null = null;
let id = 0;
const waiting = new Map<number, (d: any) => void>();
const send = (method: string, params: object = {}) =>
  new Promise<any>((ok) => {
    const i = ++id;
    waiting.set(i, ok);
    ws!.send(JSON.stringify({ id: i, method, params }));
  });
const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

try {
  await test("Chrome starts", async () => {
    assert.ok(target, "Chrome's debugging port");
    ws = new WebSocket(target!.webSocketDebuggerUrl);
    await new Promise((ok, no) => ((ws!.onopen = ok), (ws!.onerror = no)));
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && waiting.has(d.id)) return waiting.get(d.id)!(d), waiting.delete(d.id);
      if (d.method === "Page.javascriptDialogOpening") events.push("dialog: " + d.params.message);
      if (d.method === "Runtime.exceptionThrown") events.push("exception: " + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
      if (d.method === "Log.entryAdded" && /Content Security Policy|Refused/.test(d.params.entry.text)) events.push("csp: " + d.params.entry.text);
    };
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
  });

  await test("a FIRM.md's four kinds of diagram are drawn as images; one that doesn't parse stays code with a note", async () => {
    await send("Page.navigate", { url: origin + "/repo/acme/r/blob/FIRM.md" });
    // Done: every block drawn (hidden) or given a note
    let state: any = null;
    for (let i = 0; i < 150; i++) {
      await sleep(200);
      state = await evaluate(`(() => { const pres = [...document.querySelectorAll("pre[data-mermaid]")]; return { n: pres.length, done: pres.filter((p) => p.hidden || (p.nextElementSibling && p.nextElementSibling.className === "mermaid-note")).length, drawn: pres.map((p) => p.hidden), imgs: [...document.querySelectorAll(".mermaid-open img")].map((i) => [i.alt, i.src.slice(0, 5), i.naturalWidth > 0]) }; })()`);
      if (state && state.n && state.done === state.n) break;
    }
    assert.equal(state.n, GOOD.length + 1 + Object.keys(HOSTILE).length);
    assert.equal(state.done, state.n, "every block drawn or noted: " + JSON.stringify(state));
    assert.deepEqual(state.drawn.slice(0, 5), [true, true, true, true, false], "the four drawn, the broken one not");
    assert.deepEqual(state.drawn.slice(5), Object.keys(HOSTILE).map((k) => DRAWN.includes(k)), "hostile ones: drawn through the sanitizer, or left as code");
    assert.deepEqual(state.imgs.slice(0, 4).map((i: unknown[]) => i[0]), ["Diagram (flowchart)", "Diagram (flowchart)", "Diagram (sequenceDiagram)", "Diagram (stateDiagram-v2)"]);
    for (const i of state.imgs) assert.deepEqual(i.slice(1), ["blob:", true], "an image of the SVG, loaded: " + i[0]);
    const note = await evaluate(`document.querySelectorAll("pre[data-mermaid]")[4].nextElementSibling.textContent`);
    assert.match(note, /^This diagram couldn't be drawn: .+\. Here is its code\.$/);
    // At most 480px high
    const tall = await evaluate(`Math.max(...[...document.querySelectorAll(".mermaid-open img")].map((i) => i.getBoundingClientRect().height))`);
    assert.ok(tall > 0 && tall <= 480, String(tall));
  });

  await test("hostile diagrams: no script ran, nothing was asked for (also while Mermaid drew in the page), the page itself unchanged", async () => {
    await sleep(500);
    assert.deepEqual(hits, [], "requests the diagrams made");
    assert.deepEqual(other, [], "anything else asked of the site");
    assert.deepEqual(events.filter((e) => !e.startsWith("csp:")), [], "dialogs, errors");
    const page = await evaluate(`({ title: document.title, display: getComputedStyle(document.body).display, imgs: document.querySelectorAll("img:not(.mermaid-open img)").length, stray: document.querySelectorAll("body > div:not(.mermaid-overlay), body > svg, body > iframe").length })`);
    assert.deepEqual(page, { title: "r/FIRM.md · Acme", display: "block", imgs: 0, stray: 0 }, "no image, temp element or style left in the page");
    // Mermaid's settings after all of it: still ours
    const conf = await evaluate(`(() => { const c = window.mermaid.mermaidAPI.getConfig(); return { securityLevel: c.securityLevel, startOnLoad: c.startOnLoad, htmlLabels: c.htmlLabels, dompurify: JSON.stringify(c.dompurifyConfig), themeCSS: c.themeCSS || "", secure: c.secure }; })()`);
    assert.equal(conf.securityLevel, "strict");
    assert.equal(conf.startOnLoad, false);
    assert.ok(/"FORBID_TAGS":\[[^\]]*"img"/.test(conf.dompurify) && !/ADD_TAGS/.test(conf.dompurify), conf.dompurify);
    assert.equal(conf.themeCSS, "");
    for (const k of ["securityLevel", "dompurifyConfig", "themeCSS", "themeVariables", "fontFamily", "htmlLabels"]) assert.ok(conf.secure.includes(k), k);
  });

  await test("a click opens a diagram full size; Esc closes it", async () => {
    const r = await evaluate(`(async () => { document.querySelector(".mermaid-open").click(); await new Promise((r) => setTimeout(r, 300)); const o = document.querySelector(".mermaid-overlay img"); const open = !!o && o.complete && o.naturalWidth > 0; document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); return [open, !!document.querySelector(".mermaid-overlay")]; })()`);
    assert.deepEqual(r, [true, false]);
  });
} finally {
  ws?.close();
  chrome.kill();
  server.close();
}

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\n${passed} tests passed`);
if (failed) process.exit(1);
