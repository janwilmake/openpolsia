// A host for the MCP apps' views (src/mcp-apps/*.html) in the checks: it
// plays the host's side of the MCP Apps bridge (ui/initialize with a
// hostContext, ui/notifications/initialized, then the tool's result as
// ui/notifications/tool-result) and records what the view sends back.
// - viewInNode: the view's script in Node with a small DOM (no layout): what
//   it renders, the errors it throws, each size-changed it sends. Runs
//   everywhere.
//   It can click (act) and answer tools/call per tool (tools; {__lost:
//   true}: the host gives an error, as when no answer came in time).
// - viewInChrome: the view in an iframe of headless Chrome, sized by its
//   size-changed as a host does (real layout: the heights are real). null
//   when no Chrome is found (OP_CHROME names one). With csp, the view gets
//   the CSP a host makes from the resource's _meta.ui.csp (its violations
//   are recorded); media answers the requests for its images and videos
//   (none leave the machine); screenshot saves a PNG of the view. tools
//   answers tools/call per tool here, as in Node; act: scripts run in the
//   view one after the other (d: its document; click(label): its button).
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
  /** Its <video> and <img> elements (Chrome: readyState, the video's or image's width, the error code) */
  media: { tag: string; src: string; readyState?: number; width?: number; error?: number | null }[];
  /** Chrome with csp: what the CSP blocked ("<directive> <url>") */
  blocked?: string[];
  /** Chrome with media: the URLs the view requested */
  fetched?: string[];
}

/** viewInNode's act: the view as it is now, and clicks */
export interface ViewPage {
  text(): string;
  buttons(): { label: string; disabled: boolean }[];
  /** Clicks the (first enabled) button with this label; false: none there */
  click(label: string): boolean;
  /** Types in the (first) text box; false: none there */
  type(text: string): boolean;
  /** What the (first) text box holds */
  words(): string;
  /** Whether the text box typed in last is still there, with the focus (a redraw takes it) */
  typing(): boolean;
  /** The host gives the view a tool's result (again) */
  result(r: unknown): void;
  /** An event on the view's window: focus, when the person comes back */
  fire(type: string): void;
  sent: any[];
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
export async function viewInNode(
  html: string,
  toolResult: unknown,
  opts: { settleMs?: number; /** Its timers wait at most this long */ timerMs?: number; tools?: Record<string, (args: any) => unknown>; act?: (page: ViewPage) => Promise<void>; hostContext?: Record<string, unknown> } = {}
): Promise<ViewRun> {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
  const ids: Record<string, FakeNode> = {};
  const documentElement = new FakeNode("html");
  const body = documentElement.appendChild(new FakeNode("body"));
  // The static parts the views look up by id: <span id="count">, <div id="main">, ...
  for (const [, tag, id] of html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)) ids[id] = body.appendChild(new FakeNode(tag, id));
  const sent: any[] = [];
  const errors: string[] = [];
  const winListeners: ((e: any) => void)[] = [];
  const winEvents: Record<string, ((e: any) => void)[]> = {};
  const parent = {
    postMessage: (msg: any) => {
      sent.push(JSON.parse(JSON.stringify(msg)));
      setTimeout(() => answer(msg), 0);
    }
  };
  const deliver = (data: any) => winListeners.forEach((fn) => fn({ source: parent, data }));
  function answer(m: any) {
    if (m.method === "ui/initialize") deliver({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "check", version: "1" }, hostCapabilities: {}, hostContext: { ...HOST_CONTEXT, ...(opts.hostContext || {}) } } });
    else if (m.method === "ui/notifications/initialized") deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolResult });
    else if (m.method === "tools/call" && opts.tools?.[m.params?.name]) {
      Promise.resolve(opts.tools[m.params.name](m.params.arguments)).then((result: any) => deliver({ jsonrpc: "2.0", id: m.id, ...(result?.__lost ? { error: { code: -32001, message: "timed out" } } : { result }) }));
    } else if (m.method === "tools/call") deliver({ jsonrpc: "2.0", id: m.id, result: toolResult });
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
  // What was typed in or clicked last; the body once it is drawn anew
  let active: FakeNode = body;
  let typed: FakeNode | null = null;
  const document = {
    get activeElement() {
      return body.all().includes(active) ? active : body;
    },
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
      else (winEvents[type] ||= []).push(guard(fn));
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
    setTimeout: (fn: () => void, ms?: number) => setTimeout(guard(fn), Math.min(ms ?? 0, opts.timerMs ?? Infinity)),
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
    if (opts.act) {
      const buttons = () => body.all().filter((n) => n.tagName === "BUTTON");
      await opts.act({
        text: () => body.textContent,
        buttons: () => buttons().map((n) => ({ label: n.textContent, disabled: n.disabled })),
        click: (label) => {
          // A disabled button gets no click, as in a browser
          const b = buttons().find((n) => n.textContent === label && !n.disabled);
          // Leaving a box that was typed in: its change comes before the click, as in a browser
          if (b && typed && active === typed) (typed.listeners.change || []).forEach((fn) => guard(fn)({ target: active }));
          if (b) (typed = null), (active = b);
          if (b) (b.listeners.click || []).forEach((fn) => guard(fn)({ target: b }));
          return !!b;
        },
        type: (text) => {
          const t = body.all().find((n) => n.tagName === "TEXTAREA");
          if (t) (typed = active = t), (t.value = text), (t.listeners.input || []).forEach((fn) => guard(fn)({ target: t }));
          return !!t;
        },
        words: () => body.all().find((n) => n.tagName === "TEXTAREA")?.value ?? "",
        typing: () => document.activeElement.tagName === "TEXTAREA",
        result: (r) => deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: r }),
        fire: (type) => (winEvents[type] || []).forEach((fn) => fn({ type })),
        sent
      });
      await new Promise((r) => setTimeout(r, opts.settleMs ?? 50));
    }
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
    finalHeight: Math.ceil(documentElement.getBoundingClientRect().height),
    media: nodes.filter((n) => n.tagName === "VIDEO" || n.tagName === "IMG").map((n) => ({ tag: n.tagName.toLowerCase(), src: String((n as any).src || "") }))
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
/** The CSP a host gives a view from its _meta.ui.csp (the MCP Apps spec's
 *  default policy with the declared origins). */
export function hostCsp(csp: { resourceDomains?: string[]; connectDomains?: string[] }): string {
  const r = (csp.resourceDomains || []).join(" ");
  const c = (csp.connectDomains || []).join(" ");
  return `default-src 'none'; script-src 'self' 'unsafe-inline' ${r}; style-src 'self' 'unsafe-inline' ${r}; img-src 'self' data: ${r}; font-src 'self' ${r}; media-src 'self' data: ${r}; connect-src 'self' ${c}; frame-src 'none'; object-src 'none'; base-uri 'self'`.replace(/ +/g, " ");
}

export async function viewInChrome(
  html: string,
  toolResult: unknown,
  opts: {
    width?: number;
    theme?: "light" | "dark";
    csp?: { resourceDomains?: string[]; connectDomains?: string[] };
    media?: (url: string) => { body: Uint8Array; contentType: string } | null;
    screenshot?: string;
    tools?: Record<string, (args: any) => unknown>;
    act?: string[];
  } = {}
): Promise<ViewRun | null> {
  const chrome = chromePath();
  if (!chrome) return null;
  // Errors in the view and what its CSP blocks reach the host (before the view's own script)
  const csp = opts.csp ? `<meta http-equiv="Content-Security-Policy" content="${hostCsp(opts.csp)}">` : "";
  const view = html.replace(
    "<head>",
    `<head>${csp}<script>window.onerror=function(m){parent.postMessage({__error:String(m)},"*")};window.onunhandledrejection=function(e){parent.postMessage({__error:String(e.reason&&e.reason.stack||e.reason)},"*")};document.addEventListener("securitypolicyviolation",function(e){parent.postMessage({__csp:e.effectiveDirective+" "+e.blockedURI},"*")});</script>`
  );
  const host = `<!DOCTYPE html><html><body style="margin:0">
<iframe id="v" style="width:${opts.width ?? 600}px;height:120px;border:0;display:block"></iframe>
<pre id="out">{}</pre>
<script>
var RESULT = ${JSON.stringify(toolResult).replace(/</g, "\\u003c")};
var CONTEXT = ${JSON.stringify({ ...HOST_CONTEXT, theme: opts.theme || HOST_CONTEXT.theme })};
var f = document.getElementById("v"), sent = [], errors = [], blocked = [];
function out() {
  var d = f.contentDocument, b = d && d.body;
  document.getElementById("out").textContent = JSON.stringify({
    sent: sent, errors: errors, blocked: blocked, frameHeight: f.getBoundingClientRect().height,
    text: b ? b.innerText : "", buttons: b ? [].map.call(b.querySelectorAll("button"), function (x) { return x.textContent; }) : [],
    media: b ? [].map.call(b.querySelectorAll("video, img"), function (x) {
      return { tag: x.tagName.toLowerCase(), src: x.getAttribute("src") || "", readyState: x.tagName === "VIDEO" ? x.readyState : x.complete ? 4 : 0, width: x.videoWidth || x.naturalWidth || 0, error: x.error ? x.error.code : null };
    }) : []
  });
}
function reply(m) { f.contentWindow.postMessage(m, "*"); }
window.addEventListener("message", function (e) {
  if (e.source !== f.contentWindow) return;
  var m = e.data;
  if (m && m.__error) { errors.push(m.__error); out(); return; }
  if (m && m.__csp) { blocked.push(m.__csp); out(); return; }
  sent.push(m);
  if (m.method === "ui/initialize") reply({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "check", version: "1" }, hostCapabilities: {}, hostContext: CONTEXT } });
  else if (m.method === "ui/notifications/initialized") reply({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: RESULT });
  else if (m.method === "ui/notifications/size-changed") f.style.height = m.params.height + "px";
  else if (m.method === "tools/call" && window.callTool) callTool(JSON.stringify(m));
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
  const proc = spawn(chrome, ["--headless=new", "--use-mock-keychain", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`, "--allow-file-access-from-files", "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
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
    const fetched: string[] = [];
    sock.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && waiting.has(m.id)) waiting.get(m.id)!(m);
      // A tool the view calls, answered here
      else if (m.method === "Runtime.bindingCalled" && m.params.name === "callTool") {
        const call = JSON.parse(m.params.payload);
        const tool = opts.tools?.[call.params.name];
        Promise.resolve(tool ? tool(call.params.arguments) : toolResult).then((result) => cdp("Runtime.evaluate", { expression: `reply(${JSON.stringify({ jsonrpc: "2.0", id: call.id, result })})` }, m.sessionId));
      }
      // The view's requests (only those its CSP lets through get here)
      else if (m.method === "Fetch.requestPaused") {
        const { requestId, request } = m.params;
        const web = /^https?:/.test(request.url);
        const file = web ? opts.media?.(request.url) : null;
        if (web) fetched.push(request.url);
        const headers = (h: Record<string, string>) => Object.entries(h).map(([name, value]) => ({ name, value }));
        // A video player asks for ranges: answered as the media link does (206)
        const range = file && /^bytes=(\d+)-(\d*)$/.exec(Object.entries(request.headers || {}).find(([k]) => k.toLowerCase() === "range")?.[1] as string || "");
        if (file && range) {
          const size = file.body.byteLength;
          const start = Number(range[1]);
          const end = Math.min(size - 1, range[2] ? Number(range[2]) : size - 1);
          const part = file.body.slice(start, end + 1);
          const h = headers({ "Content-Type": file.contentType, "Content-Length": String(part.byteLength), "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
          cdp("Fetch.fulfillRequest", { requestId, responseCode: 206, responseHeaders: h, body: Buffer.from(part).toString("base64") }, m.sessionId).catch(() => {});
        } else if (file) cdp("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: headers({ "Content-Type": file.contentType, "Content-Length": String(file.body.byteLength) }), body: Buffer.from(file.body).toString("base64") }, m.sessionId).catch(() => {});
        else if (web) cdp("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, m.sessionId).catch(() => {});
        else cdp("Fetch.continueRequest", { requestId }, m.sessionId).catch(() => {});
      }
    };
    const cdp = (method: string, params: object = {}, sessionId?: string) =>
      new Promise<any>((resolve, reject) => {
        const n = ++id;
        waiting.set(n, (m) => (m.error ? reject(new Error(method + ": " + m.error.message)) : resolve(m.result)));
        sock.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const { targetId } = await cdp("Target.createTarget", { url: "about:blank", newWindow: true, width: 800, height: 2000 });
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    // Nothing leaves the machine: media answered here, other http(s) requests fail
    if (opts.media) await cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
    if (opts.screenshot) await cdp("Emulation.setDeviceMetricsOverride", { width: 800, height: 2000, deviceScaleFactor: 2, mobile: false }, sessionId);
    if (opts.tools) {
      await cdp("Runtime.enable", {}, sessionId);
      await cdp("Runtime.addBinding", { name: "callTool" }, sessionId);
    }
    await cdp("Page.navigate", { url: "file://" + file }, sessionId);
    const read = async () => JSON.parse((await cdp("Runtime.evaluate", { expression: 'document.getElementById("out") ? document.getElementById("out").textContent : "{}"', returnByValue: true }, sessionId)).result.value);
    // Until the view has been quiet for half a second (at most 8 seconds)
    let o: any = {};
    const settle = async () => {
      let last = "";
      let quiet = 0;
      for (let t = 0; t < 80 && quiet < 5; t++) {
        await new Promise((r) => setTimeout(r, 100));
        o = await read();
        const now = JSON.stringify(o.sent || []) + (o.errors || []).length;
        // With media: until each video shows a frame (or failed)
        const loading = opts.media && (o.media || []).some((x: any) => x.tag === "video" && x.readyState < 2 && x.error == null);
        quiet = now === last && (o.sent || []).length && !loading ? quiet + 1 : 0;
        last = now;
      }
    };
    await settle();
    for (const script of opts.act || []) {
      const expression = `(function (d, click) { ${script} })(f.contentDocument, function (label) { var b = [].filter.call(f.contentDocument.querySelectorAll("button"), function (x) { return x.textContent === label; })[0]; if (!b || b.disabled) throw new Error("no button " + label); b.click(); })`;
      const { exceptionDetails } = await cdp("Runtime.evaluate", { expression }, sessionId);
      if (exceptionDetails) throw new Error(String(exceptionDetails.exception?.description || exceptionDetails.text));
      await settle();
    }
    if (opts.screenshot) {
      const shot = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: opts.width ?? 600, height: Math.ceil(o.frameHeight || 120), scale: 1 } }, sessionId);
      writeFileSync(opts.screenshot, Buffer.from(shot.data, "base64"));
    }
    return {
      text: o.text || "",
      buttons: o.buttons || [],
      errors: o.errors || [],
      sizes: (o.sent || []).filter((x: any) => x && x.method === "ui/notifications/size-changed").map((x: any) => x.params),
      sent: o.sent || [],
      media: o.media || [],
      blocked: o.blocked || [],
      fetched
    };
  } finally {
    try {
      ws?.close();
    } catch {}
    proc.kill();
    await new Promise((r) => (proc.exitCode !== null ? r(null) : proc.once("exit", r)));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
