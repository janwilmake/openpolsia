// A host for the MCP apps' views (src/mcp-apps/*.html) in the checks: it
// plays the host's side of the MCP Apps bridge (ui/initialize with a
// hostContext, ui/notifications/initialized, then the tool's result as
// ui/notifications/tool-result) and records what the view sends back.
// - viewInNode: the view's script in Node with a small DOM (no layout): what
//   it renders, the errors it throws, each size-changed it sends. Runs
//   everywhere.
// - viewInChrome: the view in an iframe of headless Chrome, sized by its
//   size-changed as a host does (real layout: the heights are real). null
//   when no Chrome is found (OP_CHROME names one).
import vm from "node:vm";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

export interface ViewRun {
  /** The view's text, as shown (Node: the text of its DOM) */
  text: string;
  /** The labels of its buttons */
  buttons: string[];
  /** Uncaught errors in the view */
  errors: string[];
  /** Every size-changed it sent, in order */
  sizes: { width: number; height: number }[];
  /** Every message it sent the host */
  sent: any[];
  /** Node: the height of what it shows at the end (the stand-in layout's) */
  finalHeight?: number;
}

const HOST_CONTEXT = { theme: "light", displayMode: "inline", platform: "web", containerDimensions: { maxHeight: 6000 } };

// ---------- Node: a small DOM ----------

class FakeNode {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners: Record<string, ((e: any) => void)[]> = {};
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  className = "";
  value = "";
  disabled = false;
  private ownText = "";
  constructor(public tagName: string, public id = "") {}
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => void (self.className = [...new Set([...list(), c])].join(" ")),
      remove: (c: string) => void (self.className = list().filter((x) => x !== c).join(" ")),
      contains: (c: string) => list().includes(c)
    };
  }
  appendChild(n: FakeNode) {
    n.parent = this;
    this.children.push(n);
    return n;
  }
  set textContent(t: string) {
    this.children = [];
    this.ownText = String(t ?? "");
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    (this.listeners[type] ||= []).push(fn);
  }
  focus() {}
  setPointerCapture() {}
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  querySelector(sel: string): FakeNode | null {
    const classes = sel.split(".").filter(Boolean);
    return this.all().find((n) => n !== this && classes.every((c) => n.classList.contains(c))) || null;
  }
  /** No layout here: a stand-in height that grows with what is shown */
  getBoundingClientRect() {
    const lines = this.all().filter((n) => n.tagName !== "#text" && (n.children.length === 0 || n.ownText)).length;
    return { height: 28 + lines * 24, width: 600 };
  }
}

/** Runs a view's script in Node with the host's side played here. */
export async function viewInNode(html: string, toolResult: unknown, opts: { settleMs?: number } = {}): Promise<ViewRun> {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
  const ids: Record<string, FakeNode> = {};
  const documentElement = new FakeNode("html");
  const body = documentElement.appendChild(new FakeNode("body"));
  // The static parts the views look up by id: <span id="count">, <div id="main">, ...
  for (const [, tag, id] of html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)) ids[id] = body.appendChild(new FakeNode(tag, id));
  const sent: any[] = [];
  const errors: string[] = [];
  const winListeners: ((e: any) => void)[] = [];
  const parent = {
    postMessage: (msg: any) => {
      sent.push(JSON.parse(JSON.stringify(msg)));
      setTimeout(() => answer(msg), 0);
    }
  };
  const deliver = (data: any) => winListeners.forEach((fn) => fn({ source: parent, data }));
  function answer(m: any) {
    if (m.method === "ui/initialize") deliver({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "check", version: "1" }, hostCapabilities: {}, hostContext: HOST_CONTEXT } });
    else if (m.method === "ui/notifications/initialized") deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolResult });
    else if (m.method === "tools/call") deliver({ jsonrpc: "2.0", id: m.id, result: toolResult });
    else if (m.id != null && m.method) deliver({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  const guard =
    (fn: (...a: any[]) => void) =>
    (...a: any[]) => {
      try {
        fn(...a);
      } catch (e) {
        errors.push(String((e as Error)?.stack || e));
      }
    };
  const observers: (() => void)[] = [];
  const document = {
    documentElement,
    body,
    getElementById: (id: string) => ids[id] || null,
    createElement: (tag: string) => new FakeNode(tag.toUpperCase()),
    createTextNode: (t: string) => Object.assign(new FakeNode("#text"), { textContent: t }),
    fonts: { ready: Promise.resolve() }
  };
  const window: any = {
    parent,
    innerWidth: 600,
    addEventListener: (type: string, fn: (e: any) => void) => {
      if (type === "message") winListeners.push((e) => guard(fn)(e));
      else if (type === "load") setTimeout(guard(fn), 0);
    }
  };
  const sandbox: any = {
    window,
    document,
    console,
    Promise,
    JSON,
    Date,
    Math,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(guard(fn), ms),
    clearTimeout,
    // A frame, then the observers see the DOM as changed (as layout would)
    requestAnimationFrame: (fn: () => void) => setTimeout(guard(fn), 1),
    ResizeObserver: class {
      constructor(fn: () => void) {
        observers.push(fn);
      }
      observe() {}
      disconnect() {}
    }
  };
  window.document = document;
  window.window = window;
  sandbox.self = window;
  const ctx = vm.createContext(sandbox);
  // Promise callbacks of the view (its .then chains) run in Node's own job
  // queue: their errors come back as rejections, caught here as well
  const onRejection = (e: unknown) => errors.push(String((e as Error)?.stack || e));
  process.on("unhandledRejection", onRejection);
  try {
    guard(() => vm.runInContext(script, ctx))();
    await new Promise((r) => setTimeout(r, opts.settleMs ?? 50));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  const nodes = body.all();
  return {
    text: body.textContent,
    buttons: nodes.filter((n) => n.tagName === "BUTTON").map((n) => n.textContent),
    errors,
    sizes: sent.filter((m) => m.method === "ui/notifications/size-changed").map((m) => m.params),
    sent,
    finalHeight: Math.ceil(documentElement.getBoundingClientRect().height)
  };
}

// ---------- Chrome: real layout ----------

function chromePath(): string | null {
  const candidates = [
    process.env.OP_CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean) as string[];
  return candidates.find((p) => existsSync(p)) || null;
}

/** The view in an iframe (600px wide, 120px tall at first, then as it
 *  says) of a host page in headless Chrome. null: no Chrome here. */
export async function viewInChrome(html: string, toolResult: unknown, opts: { width?: number } = {}): Promise<ViewRun | null> {
  const chrome = chromePath();
  if (!chrome) return null;
  // Errors in the view reach the host (a line before the view's own script)
  const view = html.replace("<head>", '<head><script>window.onerror=function(m){parent.postMessage({__error:String(m)},"*")};window.onunhandledrejection=function(e){parent.postMessage({__error:String(e.reason&&e.reason.stack||e.reason)},"*")};</script>');
  const host = `<!DOCTYPE html><html><body style="margin:0">
<iframe id="v" style="width:${opts.width ?? 600}px;height:120px;border:0;display:block"></iframe>
<pre id="out">{}</pre>
<script>
var RESULT = ${JSON.stringify(toolResult).replace(/</g, "\\u003c")};
var CONTEXT = ${JSON.stringify(HOST_CONTEXT)};
var f = document.getElementById("v"), sent = [], errors = [];
function out() {
  var d = f.contentDocument, b = d && d.body;
  document.getElementById("out").textContent = JSON.stringify({
    sent: sent, errors: errors, frameHeight: f.getBoundingClientRect().height,
    text: b ? b.innerText : "", buttons: b ? [].map.call(b.querySelectorAll("button"), function (x) { return x.textContent; }) : []
  });
}
function reply(m) { f.contentWindow.postMessage(m, "*"); }
window.addEventListener("message", function (e) {
  if (e.source !== f.contentWindow) return;
  var m = e.data;
  if (m && m.__error) { errors.push(m.__error); out(); return; }
  sent.push(m);
  if (m.method === "ui/initialize") reply({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "check", version: "1" }, hostCapabilities: {}, hostContext: CONTEXT } });
  else if (m.method === "ui/notifications/initialized") reply({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: RESULT });
  else if (m.method === "ui/notifications/size-changed") f.style.height = m.params.height + "px";
  else if (m.method === "tools/call") reply({ jsonrpc: "2.0", id: m.id, result: RESULT });
  else if (m.id != null && m.method) reply({ jsonrpc: "2.0", id: m.id, result: {} });
  out();
});
f.srcdoc = ${JSON.stringify(view).replace(/</g, "\\u003c")};
setInterval(out, 100);
</script></body></html>`;
  const dir = mkdtempSync(join(tmpdir(), "op-view-"));
  const file = join(dir, "host.html");
  writeFileSync(file, host);
  // The DevTools protocol (real time and real frames: --dump-dom runs no
  // animation frames, and the views measure in one)
  const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`, "--allow-file-access-from-files", "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let ws: WebSocket | null = null;
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let err = "";
      const timer = setTimeout(() => reject(new Error("Chrome didn't start: " + err.slice(0, 500))), 30_000);
      proc.stderr!.on("data", (d) => {
        err += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on("exit", () => reject(new Error("Chrome exited: " + err.slice(0, 500))));
    });
    const sock = (ws = new WebSocket(endpoint));
    await new Promise((resolve, reject) => {
      sock.onopen = resolve;
      sock.onerror = reject;
    });
    let id = 0;
    const waiting = new Map<number, (m: any) => void>();
    sock.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && waiting.has(m.id)) waiting.get(m.id)!(m);
    };
    const cdp = (method: string, params: object = {}, sessionId?: string) =>
      new Promise<any>((resolve, reject) => {
        const n = ++id;
        waiting.set(n, (m) => (m.error ? reject(new Error(method + ": " + m.error.message)) : resolve(m.result)));
        sock.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const { targetId } = await cdp("Target.createTarget", { url: "file://" + file, newWindow: true, width: 800, height: 2000 });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const read = async () => JSON.parse((await cdp("Runtime.evaluate", { expression: 'document.getElementById("out") ? document.getElementById("out").textContent : "{}"', returnByValue: true }, sessionId)).result.value);
    // Until the view has been quiet for half a second (at most 8 seconds)
    let o: any = {};
    let last = "";
    let quiet = 0;
    for (let t = 0; t < 80 && quiet < 5; t++) {
      await new Promise((r) => setTimeout(r, 100));
      o = await read();
      const now = JSON.stringify(o.sent || []) + (o.errors || []).length;
      quiet = now === last && (o.sent || []).length ? quiet + 1 : 0;
      last = now;
    }
    return {
      text: o.text || "",
      buttons: o.buttons || [],
      errors: o.errors || [],
      sizes: (o.sent || []).filter((x: any) => x && x.method === "ui/notifications/size-changed").map((x: any) => x.params),
      sent: o.sent || []
    };
  } finally {
    try {
      ws?.close();
    } catch {}
    proc.kill();
    await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once("exit", r)));
    rmSync(dir, { recursive: true, force: true });
  }
}
