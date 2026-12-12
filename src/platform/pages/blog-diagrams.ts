// The blog's diagrams: hand-made inline SVG, one function per diagram, put
// in a post with a line {{diagram:<name>}} (blog-md.ts). Styled by the
// page's CSS (DIAGRAM_CSS: the --d-* colours, light and dark), not by
// attributes, so they follow the reader's colour scheme. Each has a
// <title> and <desc> (role="img"), and scales with the column; on a narrow
// screen the figure scrolls sideways rather than shrinking the text past
// reading.
//
// The numbers drawn here are the measured ones, with their sources:
// prototypes/app-runtime/RESULTS.md (throughput, cold starts, the
// 10-sandbox limit), research/queues.md (queue rates, shards),
// src/capabilities/hosting/app-edge.ts (the record's timings).

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Tone = "cf" | "fk" | "app" | "n" | "bad" | "ghost";
type Pt = [number, number];

/** Colours of the diagrams, light and dark, and their parts */
export const DIAGRAM_CSS = `
:root{--d-cf:#fdf0e2;--d-cf-s:#d9822b;--d-fk:#e5efe8;--d-fk-s:#2f5d46;--d-app:#fbf1d6;--d-app-s:#b7791f;--d-n:#fffdf8;--d-n-s:rgba(20,19,15,.32);--d-bad:#fbe6e2;--d-bad-s:#c0392b;--d-ok:#2f9e63;--d-line:#7d7c73}
@media (prefers-color-scheme:dark){:root{--d-cf:#2b1f12;--d-cf-s:#e09a52;--d-fk:#15241b;--d-fk-s:#8fc3a5;--d-app:#2a2310;--d-app-s:#e3b55b;--d-n:#1b1e1a;--d-n-s:rgba(236,235,229,.3);--d-bad:#2e1714;--d-bad-s:#ec7b6b;--d-ok:#5cc98d;--d-line:#9a9a92}}
.fig{margin:34px 0 30px}
.fig-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--rule);border-radius:18px;background:var(--card);padding:18px 16px}
.dg{display:block;width:100%;height:auto;min-width:600px}
.dg text{font-family:var(--sans);fill:var(--ink);font-size:13px}
.dg .t-b{font-weight:650;font-size:14px}
.dg .t-s{fill:var(--muted);font-size:12px}
.dg .t-m{font-family:var(--mono);font-size:11.5px}
.dg .t-h{font-weight:700;font-size:15.5px;font-family:var(--serif);letter-spacing:-.01em}
.dg .t-k{fill:var(--muted);font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase}
.dg .t-bad{fill:var(--d-bad-s);font-weight:650}
.dg .t-ok{fill:var(--d-ok);font-weight:650}
.dg .t-w{fill:#fff;font-weight:650}
.dg .b{stroke-width:1.4}
.dg .b-cf{fill:var(--d-cf);stroke:var(--d-cf-s)}
.dg .b-fk{fill:var(--d-fk);stroke:var(--d-fk-s)}
.dg .b-app{fill:var(--d-app);stroke:var(--d-app-s)}
.dg .b-n{fill:var(--d-n);stroke:var(--d-n-s)}
.dg .b-bad{fill:var(--d-bad);stroke:var(--d-bad-s)}
.dg .b-ghost{fill:none;stroke:var(--d-n-s);stroke-dasharray:4 4}
.dg .ln{stroke:var(--d-line);stroke-width:1.6;fill:none}
.dg .ln.dash{stroke-dasharray:5 4}
.dg .ln.bad{stroke:var(--d-bad-s)}
.dg .ln.ok{stroke:var(--d-ok)}
.dg .ln.fk{stroke:var(--d-fk-s)}
.dg .hd{fill:var(--d-line)}
.dg .hd-bad{fill:var(--d-bad-s)}
.dg .hd-ok{fill:var(--d-ok)}
.dg .hd-fk{fill:var(--d-fk-s)}
.dg .f-cf{fill:var(--d-cf-s)}
.dg .f-fk{fill:var(--d-fk-s)}
.dg .f-app{fill:var(--d-app-s)}
.dg .f-n{fill:var(--d-line)}
.dg .f-bad{fill:var(--d-bad-s)}
.dg .f-ok{fill:var(--d-ok)}
.dg .grid{stroke:var(--rule);stroke-width:1}
.fig figcaption{color:var(--muted);font-size:14.5px;line-height:1.5;margin-top:12px;padding:0 4px}
.fig figcaption b{color:var(--ink);font-weight:650}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:8px;font-size:13px;color:var(--muted)}
.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px;border:1.4px solid}
.legend .cf{background:var(--d-cf);border-color:var(--d-cf-s)}
.legend .fk{background:var(--d-fk);border-color:var(--d-fk-s)}
.legend .app{background:var(--d-app);border-color:var(--d-app-s)}
.car{margin:30px 0}
.car-nav{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
.car-nav[hidden]{display:none}
.car-nav button{font:600 13.5px var(--sans);color:var(--muted);background:none;border:1px solid var(--rule);border-radius:99px;padding:7px 14px;cursor:pointer}
.car-nav button:hover{color:var(--ink)}
.car-nav button[aria-current=true]{background:var(--d-fk);border-color:var(--d-fk-s);color:var(--ink)}
.car-track{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;-webkit-overflow-scrolling:touch;scrollbar-width:none;border-radius:18px}
.car-track::-webkit-scrollbar{display:none}
.car-track:focus-visible{outline:2px solid var(--d-fk-s);outline-offset:3px}
.slide{flex:0 0 100%;box-sizing:border-box;scroll-snap-align:start;display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:24px;align-items:center;border:1px solid var(--rule);border-radius:18px;background:var(--card);padding:22px}
.slide .dg{min-width:0}
.slide .dg text{font-size:14px}
.slide .dg .t-s{font-size:13px}
.slide .dg .t-m{font-size:12.5px}
.slide b{display:block;font:700 22px/1.2 var(--serif);letter-spacing:-.01em}
.post .slide p{margin-top:10px;font-size:15.5px;line-height:1.55}
@media (max-width:680px){.fig-scroll{padding:12px 10px;border-radius:14px}.fig{margin:26px -6px 24px}.car{margin:24px -6px}.slide{flex-basis:94%;grid-template-columns:minmax(0,1fr);gap:16px;align-content:start;padding:14px}}
`;

// ---------- The kit ----------

/** A text line; `cls` from the t-* classes */
function txt(x: number, y: number, s: string, cls = "", anchor: "start" | "middle" | "end" = "middle"): string {
  return `<text x="${x}" y="${y}"${cls ? ` class="${cls}"` : ""}${anchor !== "start" ? ` text-anchor="${anchor}"` : ""}>${esc(s)}</text>`;
}

/** A box with lines of text centred in it: the first bold, the rest small.
 *  `top`: the lines start at the top (a container) instead of the middle. */
function box(x: number, y: number, w: number, h: number, tone: Tone, lines: string[] = [], o: { rx?: number; top?: boolean; first?: string; rest?: string; align?: "start" | "middle" } = {}): string {
  const rx = o.rx ?? 10;
  const lh = 17;
  const align = o.align ?? "middle";
  const tx = align === "middle" ? x + w / 2 : x + 14;
  const total = lines.length ? 18 + (lines.length - 1) * lh : 0;
  let ty = o.top ? y + 24 : y + h / 2 - total / 2 + 13;
  const parts = lines.map((l, k) => {
    const t = txt(tx, ty, l, k === 0 ? (o.first ?? "t-b") : (o.rest ?? "t-s"), align);
    ty += k === 0 ? 18 : lh;
    return t;
  });
  return `<rect class="b b-${tone}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}"/>${parts.join("")}`;
}

/** A small pill with one line of text; its width follows the text */
function chip(x: number, y: number, s: string, tone: Tone = "n", h = 28, mono = false): { svg: string; w: number } {
  const w = Math.round(s.length * (mono ? 7.1 : 6.6) + 20);
  return { svg: `<rect class="b b-${tone}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}"/>${txt(x + w / 2, y + h / 2 + 4.5, s, mono ? "t-m" : "")}`, w };
}

/** Chips in a row from x, `gap` apart */
function chips(x: number, y: number, items: string[], tone: Tone = "n", gap = 8, h = 28, mono = false): string {
  let at = x;
  return items
    .map((s) => {
      const c = chip(at, y, s, tone, h, mono);
      at += c.w + gap;
      return c.svg;
    })
    .join("");
}

/** A line through points, with an arrow head at the end (and the start, `both`) */
function arrow(id: string, pts: Pt[], o: { dash?: boolean; kind?: "bad" | "ok" | "fk"; both?: boolean } = {}): string {
  const d = pts.map(([x, y], k) => `${k ? "L" : "M"}${x} ${y}`).join(" ");
  const head = `url(#${id}-h${o.kind ? "-" + o.kind : ""})`;
  return `<path class="ln${o.dash ? " dash" : ""}${o.kind ? " " + o.kind : ""}" d="${d}" marker-end="${head}"${o.both ? ` marker-start="${head}"` : ""}/>`;
}

/** The SVG around a diagram: its arrow heads, title and description */
function svg(id: string, w: number, h: number, title: string, desc: string, body: string): string {
  const heads = ["", "bad", "ok", "fk"]
    .map((k) => `<marker id="${id}-h${k ? "-" + k : ""}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="hd${k ? "-" + k : ""}" d="M0 0L10 5L0 10z"/></marker>`)
    .join("");
  return `<svg class="dg" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="${id}-t ${id}-d" xmlns="http://www.w3.org/2000/svg"><title id="${id}-t">${esc(title)}</title><desc id="${id}-d">${esc(desc)}</desc><defs>${heads}</defs>${body}</svg>`;
}

/** The figure: the SVG, its caption (HTML of ours) and an optional legend */
function figure(svgHtml: string, caption: string, legend?: ("cf" | "fk" | "app")[]): string {
  const names = { cf: "Cloudflare runs it", fk: "Our code (a Worker or Durable Objects)", app: "The founder's code" };
  const lg = legend?.length ? `<div class="legend">${legend.map((k) => `<span><i class="${k}"></i>${names[k]}</span>`).join("")}</div>` : "";
  return `<figure class="fig"><div class="fig-scroll">${svgHtml}</div><figcaption>${caption}${lg}</figcaption></figure>`;
}

// ---------- The diagrams ----------

/** Same engine, different car: who uses Cloudflare directly, who uses it
 *  through Firmkit */
function sameEngine(): string {
  const id = "dg-engine";
  const W = 760;
  const H = 440;
  const b: string[] = [];
  // Top row: the founder and their AI; the developer
  b.push(box(20, 24, 190, 60, "n", ["A founder", "no code, maybe no time"]));
  b.push(box(250, 24, 230, 60, "app", ["Their AI", "Claude, ChatGPT, Cursor…"]));
  b.push(arrow(id, [[210, 54], [248, 54]]));
  b.push(box(540, 24, 200, 60, "n", ["A developer", "knows Workers"]));
  // Their AI to the layer
  b.push(arrow(id, [[365, 84], [365, 128]], { kind: "fk" }));
  b.push(txt(375, 112, "one MCP connector", "t-s", "start"));
  // The layer
  b.push(box(20, 130, 460, 196, "fk", [], { rx: 14 }));
  b.push(txt(38, 158, "Firmkit: the car", "t-h", "start"));
  b.push(txt(38, 177, "one tenant = one company, not one account", "t-s", "start"));
  const items = [
    ["Accounts & keys", "zero for the founder"],
    ["Email, payments, domains", "included in every app"],
    ["Approvals", "money and posts wait for a yes"],
    ["Billing", "cost + 10%, a wallet, a budget stop"],
    ["Safety", "previews, rollbacks, 7-day trash"],
    ["Moving in", "the firmkit-move kit"]
  ];
  items.forEach(([h, s], k) => {
    const x = 36 + (k % 2) * 220;
    const y = 192 + Math.floor(k / 2) * 44;
    b.push(`<rect class="b b-n" x="${x}" y="${y}" width="208" height="38" rx="9"/>`);
    b.push(txt(x + 12, y + 16, h, "t-b", "start").replace('class="t-b"', 'class="t-b" style="font-size:12.5px"'));
    b.push(txt(x + 12, y + 31, s, "t-s", "start").replace('class="t-s"', 'class="t-s" style="font-size:11.5px"'));
  });
  // Down to the engine
  b.push(arrow(id, [[250, 326], [250, 352]], { kind: "fk" }));
  // The developer's road
  b.push(arrow(id, [[640, 84], [640, 352]]));
  b.push(txt(560, 182, "their own account,", "t-s"));
  b.push(txt(560, 199, "API keys, wrangler,", "t-s"));
  b.push(txt(560, 216, "a credit card", "t-s"));
  // The engine
  b.push(box(20, 354, 720, 72, "cf", [], { rx: 14 }));
  b.push(txt(38, 378, "Cloudflare: the engine", "t-h", "start"));
  b.push(chips(38, 388, ["Workers", "Worker Loader", "Durable Objects + SQLite", "R2", "D1", "Cloudflare for SaaS", "Workers AI"], "n", 7, 26));
  return figure(
    svg(id, W, H, "Same engine, different car", "Two stacks side by side. On the right, a developer uses Cloudflare directly with their own account, keys and card. On the left, a founder talks to their AI, which uses one MCP connector to Firmkit; Firmkit adds tenancy per company, included email, payments and domains, approvals, metered billing with a wallet, safety nets and a move kit, and runs on the same Cloudflare primitives at the bottom.", b.join("")),
    "<b>Same engine, different car.</b> Everything at the bottom is Cloudflare. What we add is the middle: a tenant that is a company, and a driver who is usually an AI.",
    ["cf", "fk", "app"]
  );
}

/** The whole picture: visitor, edge, sandboxes, AppHosts, the company DO */
function wholePicture(): string {
  const id = "dg-whole";
  const W = 760;
  const H = 400;
  const b: string[] = [];
  // Visitor
  b.push(box(16, 166, 112, 60, "n", ["Visitor", "or their browser"]));
  b.push(arrow(id, [[128, 196], [168, 196]]));
  // Edge
  b.push(box(170, 118, 178, 156, "fk", ["Edge Worker", "the Cloudflare location", "that got the request", "host → company, app", "record: 2 s fresh"]));
  // Top: stateless
  b.push(arrow(id, [[348, 160], [380, 160], [380, 100], [406, 100]]));
  b.push(box(408, 64, 166, 72, "app", ["Static or stateless app", "its own isolate,", "loaded by Worker Loader"]));
  // Bottom: AppHost + facet
  b.push(arrow(id, [[348, 232], [380, 232], [380, 262], [406, 262]]));
  b.push(box(408, 196, 166, 132, "fk", ["AppHost (a DO)", "one per object"], { top: true }));
  b.push(box(420, 250, 142, 62, "app", ["facet: class App", "+ its own SQLite"]));
  // Company DO
  b.push(box(636, 64, 112, 264, "fk", ["Company DO", "one per company", "", "apps, versions", "crons, the alarm", "usage, budget", "documents, email", "trash"], { top: true }));
  b.push(arrow(id, [[636, 300], [576, 300]], { dash: true }));
  b.push(txt(605, 276, "crons,", "t-s"));
  b.push(txt(605, 291, "tests", "t-s"));
  // Background: the record check and the reports
  b.push(arrow(id, [[259, 118], [259, 34], [692, 34], [692, 62]], { dash: true }));
  b.push(txt(470, 26, "“still this stamp?”  in the background of a visit", "t-s"));
  b.push(arrow(id, [[259, 274], [259, 360], [692, 360], [692, 330]], { dash: true }));
  b.push(txt(470, 378, "usage, logs and CPU: in batches after the response", "t-s"));
  return figure(
    svg(id, W, H, "How a request is served", "A visitor's request reaches an edge Worker at the nearest Cloudflare location. Static and stateless apps run right there in their own sandbox, loaded with the Worker Loader. Apps with a database go to an AppHost Durable Object holding one facet: the app's class with its own SQLite. The company's Durable Object sits beside the hot path: the edge asks it in the background whether its cached record is still current, and sends usage and logs in batches after the response. The company object also runs crons and tests.", b.join("")),
    "<b>The whole picture.</b> Solid arrows are a visitor's request. Dashed ones happen beside it: on a server that already runs the app, an ordinary visit doesn't wait for the company's object.",
    ["fk", "app"]
  );
}

/** Before and after: one company object vs the edge split */
function beforeAfter(): string {
  const id = "dg-ba";
  const W = 760;
  const H = 330;
  const b: string[] = [];
  // Panels
  b.push(txt(20, 26, "BEFORE", "t-k", "start"));
  b.push(txt(20, 46, "Every request through one object per company", "t-b", "start"));
  b.push(txt(400, 26, "AFTER", "t-k", "start"));
  b.push(txt(400, 46, "The edge answers; objects only where data lives", "t-b", "start"));
  b.push(`<line class="grid" x1="380" y1="14" x2="380" y2="316"/>`);
  // Before: visitors -> company DO -> apps
  for (let k = 0; k < 4; k++) b.push(`<circle class="b b-n" cx="40" cy="${96 + k * 44}" r="13"/>`);
  for (let k = 0; k < 4; k++) b.push(arrow(id, [[54, 96 + k * 44], [98, 118 + k * 28]]));
  b.push(box(100, 84, 150, 152, "bad", ["Company DO", "every app, every visit"], { top: true }));
  b.push(chips(114, 140, ["site", "shop"], "app", 6, 24));
  b.push(chips(114, 170, ["api", "preview"], "app", 6, 24));
  b.push(chips(114, 200, ["app 5", "…"], "app", 6, 24));
  b.push(txt(268, 120, "600–750", "t-h", "start").replace('class="t-h"', 'class="t-h t-bad"'));
  b.push(txt(268, 138, "req/s for the", "t-s", "start"));
  b.push(txt(268, 154, "whole company", "t-s", "start"));
  b.push(txt(268, 192, "11th busy", "t-s", "start"));
  b.push(txt(268, 208, "sandbox:", "t-s", "start"));
  b.push(txt(268, 226, "instant 503", "t-bad", "start"));
  b.push(txt(185, 276, "p50 81 ms at 50 clients, 242 ms at 200", "t-s"));
  // After: visitors -> edges -> sandboxes / AppHosts
  for (let k = 0; k < 4; k++) b.push(`<circle class="b b-n" cx="414" cy="${96 + k * 44}" r="13"/>`);
  for (let k = 0; k < 4; k++) {
    const y = 96 + k * 44;
    b.push(arrow(id, [[428, y], [460, y]]));
    b.push(box(462, y - 15, 74, 30, "fk", ["edge"], { rx: 8 }));
    b.push(arrow(id, [[536, y], [566, y]]));
    b.push(box(568, y - 15, 78, 30, k < 2 ? "app" : "fk", [k < 2 ? "sandbox" : "AppHost"], { rx: 8 }));
  }
  b.push(txt(664, 106, "~4,300", "t-h", "start").replace('class="t-h"', 'class="t-h t-ok"'));
  b.push(txt(664, 124, "req/s: our", "t-s", "start"));
  b.push(txt(664, 140, "laptop's limit", "t-s", "start"));
  b.push(txt(664, 194, "~1,150", "t-h", "start").replace('class="t-h"', 'class="t-h t-ok"'));
  b.push(txt(664, 212, "req/s per", "t-s", "start"));
  b.push(txt(664, 228, "database", "t-s", "start"));
  b.push(txt(566, 276, "p50 24 ms at 50 clients: a plain Worker did 23", "t-s"));
  b.push(txt(566, 296, "100 databases: 4,363 req/s, 0 errors", "t-s"));
  return figure(
    svg(id, W, H, "Before and after the edge split", "Before: every visit of every app of a company went through one Durable Object, which topped out at 600 to 750 requests a second for the whole company and failed at once with 503 when an eleventh distinct app sandbox was busy in it. After: each request is answered by the edge Worker that received it, in the app's own sandbox, and apps with a database get one Durable Object per database; the edge path ran at about 4,300 requests a second, the limit of the laptop sending them, and one database at about 1,150.", b.join("")),
    "<b>The number that changed the design.</b> Measured on Cloudflare from one laptop, 30 Nov 2026 (<a href=\"https://github.com/janwilmake/openpolsia/blob/main/prototypes/app-runtime/RESULTS.md\">raw results</a>).",
    ["fk", "app"]
  );
}

/** An AppHost holding one facet: what goes in and what it forwards */
function appHost(): string {
  const id = "dg-host";
  const W = 760;
  const H = 360;
  const b: string[] = [];
  // Callers
  const callers: [string, string][] = [
    ["Visitor", "via the edge"],
    ["Company DO", "crons, scripts, tests"],
    ["Another object", "via env.OBJECTS"]
  ];
  callers.forEach(([h, s], k) => {
    const y = 64 + k * 92;
    b.push(box(16, y, 156, 56, "n", [h, s]));
    b.push(arrow(id, [[172, y + 28], [206, y + 28]]));
  });
  // The AppHost
  b.push(box(208, 22, 320, 320, "fk", [], { rx: 14 }));
  b.push(txt(226, 48, "AppHost", "t-h", "start"));
  b.push(txt(226, 66, "a Durable Object of ours, named", "t-s", "start"));
  b.push(txt(226, 82, "company:app:env:class:name", "t-m", "start"));
  b.push(box(226, 98, 284, 126, "app", ["facet “obj” = the app’s own class", "loaded with the Worker Loader", "its own SQLite and key-value API", "its own memory and WebSockets"]));
  b.push(box(226, 252, 134, 74, "n", ["Alarm", "the AppHost’s own:", "facets can’t set one"]));
  b.push(box(376, 252, 134, 74, "n", ["Meter", "requests, busy time,", "rows, size"]));
  b.push(arrow(id, [[318, 224], [318, 250]]));
  b.push(txt(310, 241, "setAlarm()", "t-m", "end"));
  b.push(arrow(id, [[342, 252], [342, 226]], { dash: true }));
  b.push(txt(350, 241, "alarm(info)", "t-m", "start"));
  // Bindings the AppHost makes
  const outs: [string, string, Tone][] = [
    ["env.FILES", "R2, the company’s prefix", "cf"],
    ["env.OBJECTS", "other objects of the app", "fk"],
    ["fetch()", "a metered gateway", "fk"],
    ["Company DO", "registers once; limits", "fk"]
  ];
  outs.forEach(([h, s, tone], k) => {
    const y = 34 + k * 78;
    b.push(arrow(id, [[528, y + 28], [566, y + 28]]));
    b.push(box(568, y, 176, 56, tone, [h, s]));
  });
  return figure(
    svg(id, W, H, "An AppHost and its facet", "An AppHost is a Durable Object of ours, named after the company, app, environment, class and object. Visitors through the edge, the company's object and other objects of the app call it. It holds exactly one facet: the app's own class, loaded with the Worker Loader, with its own SQLite database, memory and WebSockets. Facets can't set alarms, so a setAlarm call goes to the AppHost, which sets its own alarm and calls the facet's alarm method when it fires. The AppHost also meters the object and gives the facet its bindings: files in R2 under the company's prefix, other objects, and fetch through a metered gateway.", b.join("")),
    "<b>One object, one facet.</b> The app thinks it is a normal Durable Object. What it can’t do itself (alarms) or shouldn’t (reach other companies’ data) goes through the AppHost.",
    ["cf", "fk", "app"]
  );
}

/** Frozen runtimes: app versions keep the runtime they were deployed with */
function runtimes(): string {
  const id = "dg-rt";
  const W = 760;
  const H = 300;
  const b: string[] = [];
  const x0 = 150;
  const x1 = 740;
  b.push(txt(20, 50, "Platform deploys", "t-b", "start"));
  for (let x = x0 + 6; x < x1; x += 21) b.push(`<line class="ln fk" x1="${x}" y1="38" x2="${x}" y2="56"/>`);
  b.push(txt(20, 98, "Runtime released", "t-b", "start"));
  const rel: [number, string, string][] = [
    [164, "r18", "n"],
    [384, "r19", "app"],
    [584, "r20", "fk"]
  ];
  rel.forEach(([x, name, tone]) => {
    b.push(`<path class="f-${tone === "n" ? "n" : tone}" d="M${x} 82l11 11-11 11-11-11z"/>`);
    b.push(txt(x + 18, 98, name, "t-m", "start"));
  });
  const bar = (y: number, from: number, to: number, tone: Tone, label: string) => `<rect class="b b-${tone}" x="${from}" y="${y}" width="${to - from}" height="28" rx="7"/>${txt(from + 12, y + 18.5, label, "t-m", "start")}`;
  const dot = (x: number, y: number) => `<circle cx="${x}" cy="${y + 14}" r="6" class="f-fk"/>`;
  const lanes: [string, string][] = [
    ["App A", "deployed once"],
    ["App B", "deployed again"],
    ["App C", "new, later"]
  ];
  lanes.forEach(([h, s], k) => {
    const y = 136 + k * 50;
    b.push(txt(20, y + 12, h, "t-b", "start"));
    b.push(txt(20, y + 28, s, "t-s", "start"));
  });
  b.push(bar(136, 176, x1, "n", "r18, through every platform deploy"));
  b.push(dot(176, 136));
  b.push(bar(186, 206, 452, "n", "r18"));
  b.push(dot(206, 186));
  b.push(bar(186, 452, x1, "app", "r19 from its own deploy"));
  b.push(dot(452, 186));
  b.push(bar(236, 420, 622, "app", "r19"));
  b.push(dot(420, 236));
  b.push(bar(236, 622, x1, "fk", "r20"));
  b.push(dot(622, 236));
  b.push(`<circle cx="160" cy="${H - 18}" r="6" class="f-fk"/>`);
  b.push(txt(172, H - 14, "the founder (or their AI) deploys the app", "t-s", "start"));
  return figure(
    svg(id, W, H, "Frozen runtimes", "A timeline. The platform deploys many times. Runtimes r18, r19 and r20 are released at three moments. App A was deployed once on r18 and stays on r18 through every platform deploy. App B moves from r18 to r19 only when it is deployed again. App C was deployed on r19 and moves to r20 at its next deploy.", b.join("")),
    "<b>Like <code>compatibility_date</code>.</b> The code we add inside a founder’s sandbox is a frozen file per runtime; a platform deploy never changes it under a running app.",
    ["fk", "app"]
  );
}

/** Metering: where each number comes from, and the daily check */
function metering(): string {
  const id = "dg-meter";
  const W = 760;
  const H = 380;
  const b: string[] = [];
  const src: [string, string, Tone][] = [
    ["Tail Worker", "real cpuTime of each invocation", "cf"],
    ["AppHost", "requests, busy time (duration)", "fk"],
    ["Wrapper in the sandbox", "rows read and written, DB size", "app"],
    ["env.FILES, the gateway", "R2 operations and bytes, fetches", "fk"]
  ];
  src.forEach(([h, s, tone], k) => {
    const y = 24 + k * 74;
    b.push(box(16, y, 230, 56, tone, [h, s]));
    b.push(arrow(id, [[246, y + 28], [270, y + 28], [270, 150], [300, 150]]));
  });
  b.push(box(302, 72, 220, 156, "fk", ["Company DO: usage", "per app, day and month", "", "× Cloudflare’s list price", "storage: bytes × time,", "shown per MB-day"], { top: true }));
  b.push(arrow(id, [[522, 150], [556, 150]], { kind: "fk" }));
  b.push(box(558, 92, 186, 116, "fk", ["Wallet & budget", "above what’s included:", "price + 10%", "budget reached: stop,", "never delete"], { top: true }));
  // The daily check
  b.push(box(302, 300, 442, 62, "cf", ["Cloudflare’s GraphQL Analytics, daily at 07:00 UTC", "per object: active time, rows, requests: Cloudflare’s own count"]));
  b.push(arrow(id, [[412, 300], [412, 230]], { dash: true }));
  b.push(txt(420, 268, "compare, flag drift", "t-s", "start"));
  return figure(
    svg(id, W, H, "Where each usage number comes from", "Four sources feed the company's usage table: a tail Worker reports the real CPU time of each sandbox invocation, the AppHost counts requests and busy time, the wrapper inside the sandbox reports rows and database size, and the files binding and fetch gateway count R2 operations, bytes and fetches. The company object multiplies by Cloudflare's list prices, integrates storage over time, and charges the wallet above the included amount with 10 percent on top. Once a day, Cloudflare's own analytics per object are compared with our numbers and drift is flagged.", b.join("")),
    "<b>Count it where the app can’t touch it.</b> What the sandbox reports itself (rows, size) is checked daily against Cloudflare’s numbers.",
    ["cf", "fk", "app"]
  );
}

/** The move kit's steps across the two sides */
function moveKit(): string {
  const id = "dg-move";
  const W = 760;
  const H = 380;
  const b: string[] = [];
  b.push(`<rect class="b b-cf" x="16" y="22" width="728" height="132" rx="14"/>`);
  b.push(txt(32, 46, "The old Worker, on Cloudflare", "t-b", "start"));
  b.push(`<rect class="b b-fk" x="16" y="214" width="728" height="148" rx="14"/>`);
  b.push(txt(32, 238, "Firmkit", "t-b", "start"));
  const step = (x: number, y: number, w: number, n: string, h: string, s: string, tone: Tone) => {
    const out = box(x, y, w, 62, tone, [h, s]);
    return out + `<circle cx="${x}" cy="${y}" r="11" class="f-fk"/>` + txt(x, y + 4.5, n, "t-w").replace("<text", '<text style="font-size:12px"');
  };
  b.push(step(36, 256, 150, "1", "Deploy the code", "preview, no data yet", "n"));
  b.push(step(206, 70, 160, "2", "Add firmkit-move", "2 lines + one in each DO", "n"));
  b.push(step(206, 256, 160, "3", "importAppData", "page by page, checked", "n"));
  b.push(step(386, 70, 160, "4", "Freeze writes", "POST, PUT… answer 503", "n"));
  b.push(step(386, 256, 160, "5", "Second pass", "only changed objects", "n"));
  b.push(step(566, 256, 162, "6", "Switch the domain", "certificate first, then DNS", "n"));
  // Export: objects read themselves
  b.push(arrow(id, [[286, 132], [286, 254]], { kind: "fk" }));
  b.push(txt(294, 176, "POST /__firmkit/export", "t-m", "start"));
  b.push(txt(294, 192, "each object exports itself", "t-s", "start"));
  b.push(arrow(id, [[466, 132], [466, 254]], { kind: "fk" }));
  b.push(txt(474, 176, "digest first", "t-s", "start"));
  b.push(txt(474, 192, "then changed pages", "t-s", "start"));
  // Secrets
  b.push(box(566, 70, 162, 62, "n", ["/__firmkit/secrets", "value → one-time link"]));
  b.push(arrow(id, [[647, 132], [647, 212]], { kind: "fk", dash: true }));
  b.push(txt(655, 186, "server to server", "t-s", "start"));
  b.push(arrow(id, [[186, 287], [204, 287]]));
  b.push(arrow(id, [[546, 287], [564, 287]]));
  return figure(
    svg(id, W, H, "The move kit, step by step", "Two lanes: the old Worker on Cloudflare above, Firmkit below. 1: deploy the app's code on Firmkit, as a preview with no data. 2: add the firmkit-move package to the old Worker with two lines, plus one line in each Durable Object class, and deploy it. 3: importAppData pulls each object's storage page by page through POST /__firmkit/export, where each object exports itself. 4: freeze writes on the old Worker. 5: a second pass compares digests and copies only objects that changed. 6: switch the domain, certificate first. Secrets go from the old Worker straight to one-time links on Firmkit, server to server.", b.join("")),
    "<b>Durable Object storage can’t be read from outside Cloudflare, so the objects read themselves.</b> The kit has two routes behind one token; both answer 404 without it.",
    ["cf", "fk"]
  );
}

/** The domain switch, and the 522 gap */
function domainSwitch(): string {
  const id = "dg-switch";
  const W = 760;
  const H = 320;
  const b: string[] = [];
  // Phase bands
  b.push(box(16, 24, 244, 74, "n", ["Before: certificate first", "_acme-challenge CNAME → Cloudflare", "TXT validation, old site still serving"]));
  b.push(txt(280, 50, "t0  detach the old Worker’s route", "t-m", "start"));
  b.push(txt(280, 70, "t1  create the CNAME to Firmkit", "t-m", "start"));
  b.push(txt(280, 92, "two API calls: the gap is the time between them", "t-s", "start"));
  // The timeline
  const y = 170;
  b.push(`<line class="grid" x1="20" y1="${y}" x2="744" y2="${y}"/>`);
  const t0 = 430;
  const t1 = 478;
  b.push(`<rect class="b b-bad" x="${t0}" y="${y - 44}" width="${t1 - t0}" height="88" rx="6" style="opacity:.85"/>`);
  b.push(`<line class="ln dash" x1="${t0}" y1="${y - 56}" x2="${t0}" y2="${y + 56}"/>`);
  b.push(`<line class="ln dash" x1="${t1}" y1="${y - 56}" x2="${t1}" y2="${y + 56}"/>`);
  b.push(txt(t0, y - 62, "t0", "t-m"));
  b.push(txt(t1, y - 62, "t1", "t-m"));
  // Probe requests, one every ~2.4 s
  for (let x = 34; x < 740; x += 24) {
    const gap = x > t0 && x < t1;
    const cls = gap ? "f-bad" : x < t0 ? "f-cf" : "f-fk";
    b.push(`<rect class="${cls}" x="${x - 3}" y="${y - 14}" width="6" height="28" rx="2"/>`);
  }
  b.push(txt(220, y + 42, "answered by the old Worker", "t-s"));
  b.push(txt(t0 + (t1 - t0) / 2, y + 60, "522", "t-bad"));
  b.push(txt(610, y + 42, "answered by Firmkit", "t-s"));
  // The tally
  b.push(box(16, 254, 728, 52, "n", ["Night of 8 December: 25 switches, one at a time, probed every ~2.4 s", "23 with no failed request · 1 with one 522 · 1 with two 522s: over our limit, rolled back in 3 minutes"]));
  return figure(
    svg(id, W, H, "Switching a domain, and the 522 gap", "Before the switch, the certificate for the new host is made through a delegated _acme-challenge CNAME while the old site keeps serving. The switch itself is two API calls: detach the old Worker's route at t0, and create the DNS record pointing to Firmkit at t1. A timeline of probe requests every 2.4 seconds shows answers from the old Worker before t0, one 522 error in the gap between t0 and t1, and answers from Firmkit after t1. On the night of 8 December, 25 switches ran one at a time: 23 had no failed request, 1 had a single 522, and 1 had two 522s and was rolled back within three minutes.", b.join("")),
    "<b>Certificate first, then DNS.</b> The only failures we saw sit in the gap between two API calls.",
    ["cf", "fk"]
  );
}

/** Queue shards: producers, shard 0 and the width over time */
function queueShards(): string {
  const id = "dg-queue";
  const W = 760;
  const H = 320;
  const b: string[] = [];
  // Left: producers to shards
  b.push(box(16, 120, 110, 60, "app", ["Producers", "send / sendBatch"]));
  const names = ["jobs", "jobs#1", "jobs#2", "jobs#3"];
  names.forEach((n, k) => {
    const y = 40 + k * 60;
    b.push(arrow(id, [[126, 150], [150, 150], [150, y + 22], [178, y + 22]], { dash: k > 0 }));
    b.push(box(180, y, 150, 44, "fk", [n, k ? `shard ${k}` : "shard 0: keeps the width"], { rx: 8 }));
  });
  b.push(txt(255, 296, "a batch goes to a random shard", "t-s"));
  // Right: width over time (a step chart)
  const cx = 372;
  const cy = 260;
  const cw = 372;
  const ch = 200;
  b.push(`<line class="grid" x1="${cx}" y1="${cy}" x2="${cx + cw}" y2="${cy}"/>`);
  b.push(`<line class="grid" x1="${cx}" y1="${cy}" x2="${cx}" y2="${cy - ch}"/>`);
  const yOf = (w: number) => cy - (Math.log2(w) / 3) * (ch - 30) - 12;
  [1, 2, 4, 8].forEach((w) => {
    b.push(`<line class="grid" x1="${cx}" y1="${yOf(w)}" x2="${cx + cw}" y2="${yOf(w)}" style="opacity:.5"/>`);
    b.push(txt(cx - 8, yOf(w) + 4, String(w), "t-s", "end"));
  });
  b.push(txt(cx, cy - ch - 8, "objects (width)", "t-s", "start"));
  const steps: [number, number][] = [
    [0, 1],
    [70, 2],
    [100, 4],
    [130, 8],
    [250, 4],
    [300, 2],
    [350, 1]
  ];
  let d = "";
  steps.forEach(([t, w], k) => {
    const x = cx + t;
    const y = yOf(w);
    d += k === 0 ? `M${x} ${y}` : ` L${x} ${yOf(steps[k - 1][1])} L${x} ${y}`;
  });
  d += ` L${cx + cw} ${yOf(1)}`;
  b.push(`<path class="ln fk" style="stroke-width:2.4" d="${d}"/>`);
  b.push(`<rect class="b b-bad" x="${cx + 40}" y="${cy + 10}" width="100" height="8" rx="4" style="opacity:.8"/>`);
  b.push(txt(cx + 90, cy + 34, "burst: behind", "t-s"));
  b.push(txt(cx + 118, yOf(8) - 10, "×2, at most every 10 s", "t-s", "start"));
  b.push(txt(cx + 262, yOf(8) + 22, "÷2 after", "t-s", "start"));
  b.push(txt(cx + 262, yOf(8) + 38, "3 quiet minutes", "t-s", "start"));
  return figure(
    svg(id, W, H, "Queue shards grow and shrink", "Producers send each batch to a random shard of the queue: jobs, jobs#1, jobs#2 and so on. Shard 0 keeps the number of shards, the width. A step chart shows the width over time: it starts at 1, doubles to 2, 4 and 8 while a burst keeps the shards behind, at most every 10 seconds, and halves one step per 3 quiet minutes back to 1.", b.join("")),
    "<b>A queue is a Durable Object until it isn’t enough.</b> One object delivers ~2,000 messages a second at batch 100; under a burst it spreads over up to 8 (or <code>max_concurrency</code>, at most 32).",
    ["fk", "app"]
  );
}

/** Throughput, measured (bars) */
function perfChart(): string {
  const id = "dg-perf";
  const W = 760;
  const H = 300;
  const b: string[] = [];
  const rows: [string, string, number, Tone, string][] = [
    ["Plain Cloudflare Worker", "baseline, 200 at once", 3887, "cf", "3,887"],
    ["Firmkit app at the edge", "Worker Loader sandbox", 4302, "app", "4,302"],
    ["100 Firmkit databases", "100 AppHosts, reads", 4363, "fk", "4,363"],
    ["One Firmkit database", "one AppHost, reads", 1220, "fk", "1,220"],
    ["One company object", "the first design", 743, "bad", "743"]
  ];
  const x0 = 230;
  const max = 4600;
  const bw = 470;
  const xOf = (v: number) => x0 + (v / max) * bw;
  [0, 1000, 2000, 3000, 4000].forEach((v) => {
    b.push(`<line class="grid" x1="${xOf(v)}" y1="20" x2="${xOf(v)}" y2="${H - 44}" style="opacity:.6"/>`);
    b.push(txt(xOf(v), H - 26, v ? `${v / 1000}k` : "0", "t-s"));
  });
  b.push(txt(x0 + bw / 2, H - 6, "requests a second, 200 in flight, 0 errors in every run", "t-s"));
  rows.forEach(([h, s, v, tone, label], k) => {
    const y = 26 + k * 46;
    b.push(txt(16, y + 14, h, "t-b", "start"));
    b.push(txt(16, y + 30, s, "t-s", "start"));
    b.push(`<rect class="b b-${tone}" x="${x0}" y="${y + 4}" width="${xOf(v) - x0}" height="26" rx="6"/>`);
    b.push(txt(xOf(v) + 8, y + 22, label, "t-b", "start"));
  });
  b.unshift(`<line class="ln dash" x1="${xOf(4000)}" y1="16" x2="${xOf(4000)}" y2="${H - 44}"/>`);
  b.push(txt(xOf(4000) - 6, 14, "our laptop's ceiling", "t-s", "end"));
  return figure(
    svg(id, W, H, "Throughput by path", "Bars of requests a second with 200 requests in flight. A plain Cloudflare Worker: 3,887. A Firmkit app at the edge in a Worker Loader sandbox: 4,302. 100 Firmkit databases: 4,363. One Firmkit database: 1,220. One company object, the first design: 743. The first three hit the limit of the laptop sending the requests, about 4,000 a second.", b.join("")),
    "<b>The first three bars are the laptop, not Cloudflare.</b> One machine could send ~4,000 requests a second; within that, a sandboxed app is indistinguishable from a plain Worker.",
    ["cf", "fk", "app"]
  );
}

/** "Put it on example.com": the sequence of an own domain, from the
 *  founder's words to the "is live" email (domain-setup.ts, domains.ts,
 *  domain-guide.ts, domain-cloudflare.ts, checkPendingDomains) */
function domainSequence(): string {
  const id = "dg-dseq";
  const W = 760;
  const H = 478;
  const b: string[] = [];
  const lanes: [string, string, Tone][] = [
    ["Founder", "", "n"],
    ["Their AI", "", "app"],
    ["Firmkit", "", "fk"],
    ["Cloudflare", "for SaaS", "cf"],
    ["Their DNS", "any provider", "n"]
  ];
  const X = [76, 222, 380, 532, 684];
  lanes.forEach(([name, sub, tone], k) => {
    b.push(`<line class="ln dash" x1="${X[k]}" y1="64" x2="${X[k]}" y2="${H - 14}"/>`);
    b.push(box(X[k] - 62, 16, 124, 48, tone, sub ? [name, sub] : [name]));
  });
  const msgs: [number, number, string, ("fk" | "ok")?, boolean?][] = [
    [0, 1, "“put it on example.com”"],
    [1, 2, "setupDomain()", undefined, true],
    [2, 4, "who hosts it? what's there now?", "fk"],
    [2, 3, "hostnames www + bare", "fk"],
    [2, 1, "the records, in the provider's words", "fk"],
    [0, 4, "adds a CNAME for www, or one “Connect with Cloudflare” sign-in"],
    [3, 4, "sees it, validates"],
    [3, 2, "certificate issued"],
    [2, 0, "the 15-minute check: email “www.example.com is live”", "ok"]
  ];
  msgs.forEach(([from, to, label, kind, mono], k) => {
    const y = 104 + k * 42;
    const dir = to > from ? 1 : -1;
    const mid = (X[from] + X[to]) / 2;
    const w = Math.round(label.length * (mono ? 7.1 : 6.4) + 12);
    b.push(arrow(id, [[X[from] + dir * 4, y], [X[to] - dir * 6, y]], kind ? { kind } : {}));
    // The label on the card's colour, so the lifelines behind it don't cross it
    b.push(`<rect x="${mid - w / 2}" y="${y - 22}" width="${w}" height="18" rx="4" style="fill:var(--card)"/>`);
    b.push(txt(mid, y - 8, label, mono ? "t-m" : "t-s"));
  });
  return figure(
    svg(id, W, H, "What happens when a founder says “put it on example.com”", "A sequence between five parties: the founder, their AI, Firmkit, Cloudflare for SaaS and the domain's DNS provider. The founder asks their AI to put the site on example.com. The AI calls setupDomain. Firmkit reads the domain's live DNS to find its provider and what it points to now, and creates custom hostnames at Cloudflare for www and the bare domain. Firmkit gives the AI the records in the provider's own field names. The founder adds a CNAME for www, or signs in once with Cloudflare so Firmkit adds the records. Cloudflare sees the record, validates the hostname and issues the certificate. A check every 15 minutes notices the domain is live, and the founder gets an email.", b.join("")),
    "<b>One sentence from the founder, one record at their DNS.</b> Everything else is a call we make, and a check every 15 minutes that tells them when it's live.",
    ["cf", "fk", "app"]
  );
}

/** Hostname to (company, app, environment): the order the edge tries
 *  (worker.ts resolveCompanyHost) */
function domainRouting(): string {
  const id = "dg-droute";
  const W = 760;
  const H = 430;
  const b: string[] = [];
  b.push(txt(16, 22, "HOSTNAME", "t-k", "start"));
  b.push(txt(372, 22, "HOW IT'S FOUND, IN THIS ORDER", "t-k"));
  b.push(txt(504, 22, "COMPANY · APP · ENVIRONMENT", "t-k", "start"));
  const rows: [string, string, string, Tone][] = [
    ["shop--yourco.firmkit.cloud", "app--company", "yourco · shop · production", "fk"],
    ["yourco.firmkit.cloud", "the company's name", "yourco · site · production", "fk"],
    ["www.example.com", "a custom hostname row", "yourco · site · production", "fk"],
    ["preview.example.com", "a custom hostname row", "yourco · site · preview", "fk"],
    ["example.com", "the bare domain of www", "301 → www.example.com", "n"],
    ["anything.example.com", "the catch-all, on our DNS", "yourco · an app · production", "fk"],
    ["anything else", "", "404", "bad"]
  ];
  rows.forEach(([host, how, target, tone], k) => {
    const y = 38 + k * 54;
    b.push(`<rect class="b b-n" x="16" y="${y}" width="226" height="40" rx="9"/>`);
    b.push(txt(30, y + 25, host, host === "anything else" ? "t-s" : "t-m", "start"));
    b.push(arrow(id, [[244, y + 20], [500, y + 20]], tone === "bad" ? { kind: "bad", dash: true } : tone === "n" ? { dash: true } : {}));
    if (how) {
      b.push(`<rect class="b b-n" x="${372 - 92}" y="${y + 8}" width="184" height="24" rx="12"/>`);
      b.push(txt(372, y + 24.5, how, "t-s"));
    }
    b.push(`<rect class="b b-${tone}" x="502" y="${y}" width="242" height="40" rx="9"/>`);
    b.push(txt(623, y + 25, target, tone === "bad" ? "t-bad" : "t-b"));
  });
  return figure(
    svg(id, W, H, "From a hostname to a company, an app and an environment", "Seven example hostnames and how the edge Worker resolves each, in order. shop--yourco.firmkit.cloud: the app and company in the name, the shop app in production. yourco.firmkit.cloud: the company's name, its website in production. www.example.com and preview.example.com: a custom hostname row, the website in production or preview. example.com: the bare domain of a www address, redirected with a 301. anything.example.com: the catch-all on a zone whose DNS we host, one app in production. Anything else: 404.", b.join("")),
    "<b>Every hostname ends up as three names.</b> The edge resolves it once and keeps the answer for a few seconds per isolate; after that it's the same record and the same serving path for every app.",
    ["fk"]
  );
}

/** Everything is a Durable Object: a periodic table of the primitives we
 *  rebuilt on objects (app-runtime.ts KV and queues, app-crons.ts,
 *  app-host.ts, the company DO), and the strip of what still needs
 *  Cloudflare itself. */
function doTable(): string {
  const id = "dg-do";
  const W = 760;
  const H = 456;
  const b: string[] = [];
  const cells: [string, string, string[], boolean?][] = [
    ["Db", "App database", ["a facet in its own AppHost:", "the app's class, its SQLite"]],
    ["Kv", "KV", ["one object per namespace; list", "is a key range, expiry a column"]],
    ["D1", "D1 databases", ["env.DB with D1's own API on", "one object's SQLite per binding"]],
    ["Qu", "Queues", ["one object per queue, or shards;", "its alarm delivers each batch"]],
    ["Cr", "Crons", ["the company object's alarm finds", "them; a runner object runs each"]],
    ["Al", "Alarms for facets", ["facets can't set one: the AppHost", "sets its own and forwards it"]],
    ["Co", "The company", ["one object per company: apps,", "versions, documents, email, trash"]],
    ["Us", "Usage and quotas", ["counters per app and day, the", "mail quota, analytics aggregates"]],
    ["Ed", "The edge record", ["built by the company object,", "cached at the edge with a stamp"]]
  ];
  const cw = 236;
  const ch = 98;
  cells.forEach(([sym, name, lines, pending], k) => {
    const x = 16 + (k % 3) * (cw + 10);
    const y = 16 + Math.floor(k / 3) * (ch + 10);
    b.push(`<rect class="b ${pending ? "b-ghost" : "b-fk"}" x="${x}" y="${y}" width="${cw}" height="${ch}" rx="10"/>`);
    b.push(txt(x + 14, y + 36, sym, "t-h", "start").replace('class="t-h"', 'class="t-h" style="font-size:24px"'));
    b.push(txt(x + 56, y + 32, name, "t-b", "start"));
    lines.forEach((l, n) => b.push(txt(x + 14, y + 62 + n * 17, l, "t-s", "start")));
  });
  // What isn't an object
  const sy = 16 + 3 * (ch + 10) + 8;
  b.push(box(16, sy, 728, 90, "cf", [], { rx: 14 }));
  b.push(txt(34, sy + 28, "Not Durable Objects: what we still need Cloudflare for", "t-b", "start"));
  b.push(chips(34, sy + 44, ["R2: bytes", "edge + certificates", "Worker Loader", "Tail Workers: CPU", "D1: cross-company"], "n", 8, 28));
  return figure(
    svg(id, W, H, "Everything is a Durable Object", "A grid of nine primitives and the Durable Object shape behind each. App database: a facet in its own AppHost. KV: one object per namespace; list is a key range on its SQLite table, expiry a column. D1: env.DB with D1's API on one object's SQLite per binding. Queues: one object per queue or several shards, whose alarm delivers batches. Crons: the company object's alarm finds due crons and a runner object runs each. Alarms for facets: the AppHost sets its own alarm and forwards it. The company: one object per company with apps, versions, documents, email and trash. Usage and quotas: counters per app and day, the mail quota and analytics aggregates in the company object. The edge record: built by the company object and cached at the edge with a stamp. Below, what is not built from objects: R2 for bytes, the edge network and certificates, the Worker Loader, Tail Workers for CPU time, and D1 for our own data that spans companies.", b.join("")),
    "<b>A periodic table with one element.</b> Every primitive above is a Durable Object: SQLite, an alarm and a single thread. The strip at the bottom is what an object can't be.",
    ["cf", "fk"]
  );
}

/** One visit with everything asleep, part by part (Server-Timing of a test
 *  app's preview on production, 12 December 2026: 3,069 ms in all) */
function slowStart(): string {
  const id = "dg-slow";
  const W = 760;
  const H = 300;
  const b: string[] = [];
  const rows: [string, string, number, Tone][] = [
    ["Which version is live?", "asked far away", 900, "bad"],
    ["Fetch the app's code", "1.2 MB", 366, "fk"],
    ["Wake the database", "it was asleep", 617, "fk"],
    ["Load the app's code again", "for the database", 927, "bad"],
    ["Ask for a free place", "", 90, "fk"],
    ["The rest", "the app itself included", 170, "app"]
  ];
  const x0 = 220;
  const xOf = (ms: number) => x0 + (ms / 3200) * 500;
  [0, 1000, 2000, 3000].forEach((v) => {
    b.push(`<line class="grid" x1="${xOf(v)}" y1="12" x2="${xOf(v)}" y2="${H - 28}"/>`);
    b.push(txt(xOf(v), H - 8, v ? `${v / 1000} s` : "0", "t-s"));
  });
  let at = 0;
  rows.forEach(([h, s, ms, tone], k) => {
    const y = 16 + k * 43;
    b.push(txt(16, s ? y + 14 : y + 22, h, "t-b", "start"));
    if (s) b.push(txt(16, y + 30, s, "t-s", "start"));
    b.push(`<rect class="b b-${tone}" x="${xOf(at)}" y="${y + 4}" width="${xOf(at + ms) - xOf(at)}" height="26" rx="5"/>`);
    const label = `${(ms / 1000).toFixed(2)} s`;
    // The last bars end near the edge: their label goes before them
    if (at + ms > 2700) b.push(txt(xOf(at) - 8, y + 22, label, "t-b", "end"));
    else b.push(txt(xOf(at + ms) + 8, y + 22, label, "t-b", "start"));
    at += ms;
  });
  return figure(
    svg(id, W, H, "One slow visit, part by part", "A visit of 3.07 seconds to a test app with everything asleep. Asking far away which version is live: 0.90 seconds. Fetching the app's code: 0.37. Waking the database: 0.62. Loading the app's code again for the database: 0.93. Asking for a free place: 0.09. The rest, the app itself included: 0.17.", b.join("")),
    "<b>3.07 seconds, the worst case.</b> One measured visit. With the app running, the same page took 0.04 to 0.17 seconds."
  );
}

// ---------- The carousel: what is built from a Durable Object ----------

/** A small table drawn in an object: a header and rows of text at the
 *  columns' x; the rows in `on` are marked */
function rows(x: number, y: number, w: number, cols: number[], head: string[], list: string[][], on: number[] = []): string {
  const h = 26;
  const out = [`<rect class="b b-n" x="${x}" y="${y}" width="${w}" height="${h * (list.length + 1)}" rx="8"/>`];
  list.forEach((_, k) => {
    const ry = y + h * (k + 1);
    if (on.includes(k)) out.push(`<rect class="b-app" style="stroke:none" x="${x + 1}" y="${ry + 1}" width="${w - 2}" height="${h - 2}"/>`);
    out.push(`<line class="grid" x1="${x}" y1="${ry}" x2="${x + w}" y2="${ry}"/>`);
  });
  [head, ...list].forEach((r, k) => r.forEach((c, n) => out.push(txt(x + cols[n], y + h * k + 18, c, k ? "t-m" : "t-k", "start"))));
  return out.join("");
}

/** The primitives on Durable Objects, one slide each: name, title, text
 *  (HTML of ours) and drawing. Sources: app-host.ts; app-runtime.ts (KV,
 *  D1, queues); app-crons.ts and app-cron-runner.ts; research/queues.md for
 *  the queue's rate. */
function objectSlides(): { name: string; title: string; text: string[]; svg: string }[] {
  const W = 400;
  const H = 286;
  const draw = (key: string, title: string, desc: string, f: (id: string) => string[]) => svg(`dg-obj-${key}`, W, H, title, desc, f(`dg-obj-${key}`).join(""));
  return [
    {
      name: "App",
      title: "An object in an object",
      text: ["The app thinks it’s an ordinary Durable Object. Ours sits around it, counts what it uses and swaps the code on a deploy.", "A facet can’t set an alarm, so ours sets it and passes it on."],
      svg: draw("app", "An app's database", "A visitor reaches our Durable Object, the AppHost. Inside it is one facet: the app's own class with its own SQLite, memory and WebSockets. The AppHost has the alarm and the meter. The facet asks it to set an alarm, and it calls the facet when the alarm fires.", (id) => [
        box(2, 92, 82, 46, "n", ["Visitor"]),
        box(112, 6, 284, 274, "fk", [], { rx: 14 }),
        txt(130, 32, "AppHost", "t-h", "start"),
        txt(130, 50, "our Durable Object", "t-s", "start"),
        box(130, 66, 248, 98, "app", ["Facet: the app’s own class", "its own SQLite", "memory and WebSockets"]),
        arrow(id, [[84, 115], [128, 115]]),
        box(130, 212, 116, 52, "n", ["Alarm"]),
        box(262, 212, 116, 52, "n", ["Meter"]),
        arrow(id, [[172, 164], [172, 210]]),
        arrow(id, [[204, 212], [204, 166]], { dash: true }),
        txt(164, 192, "set", "t-s", "end"),
        txt(212, 192, "ring", "t-s", "start"),
        arrow(id, [[320, 164], [320, 210]])
      ])
    },
    {
      name: "KV",
      title: "KV is a table",
      text: ["One object per namespace, one row per key. Listing a prefix reads one range of rows, and expiry is a column.", "You always read your own last write. The price: every read goes to that one place."],
      svg: draw("kv", "KV is a table", "The app calls env.KV.list with the prefix user:. One Durable Object per namespace has a table with the columns key, value and expires. The three rows whose key starts with user: lie next to each other and are the answer.", (id) => [
        box(60, 4, 280, 40, "app", ["env.KV.list({ prefix: \"user:\" })"], { first: "t-m" }),
        arrow(id, [[200, 44], [200, 72]]),
        box(4, 74, 392, 206, "fk", [], { rx: 14 }),
        txt(22, 100, "One object per namespace", "t-b", "start"),
        rows(22, 114, 356, [14, 130, 258], ["key", "value", "expires"], [["session:9f", "{…}", "in 1 hour"], ["user:1", "{…}", ""], ["user:2", "{…}", ""], ["user:3", "{…}", ""], ["zip:1017", "{…}", "tomorrow"]], [1, 2, 3])
      ])
    },
    {
      name: "D1",
      title: "D1 is SQLite with manners",
      text: ["An object already has SQLite. We put D1’s own API in front, so your code doesn’t notice.", "A test runs the same statements on ours and on Cloudflare’s local D1, and wants the same answers, errors included."],
      svg: draw("d1", "D1 on one object's SQLite", "The app calls env.DB.prepare and batch as it would with D1. One Durable Object per database takes the call through D1's API, rebuilt by us, and runs it on the object's own SQLite. One test compares it with Cloudflare's local D1.", (id) => [
        box(60, 4, 280, 40, "app", ["env.DB.prepare(sql).bind(…).all()"], { first: "t-m" }),
        arrow(id, [[200, 44], [200, 72]]),
        box(4, 74, 392, 144, "fk", [], { rx: 14 }),
        txt(22, 100, "One object per database", "t-b", "start"),
        box(22, 118, 160, 78, "n", ["D1’s API", "prepare, batch,", "the same errors"]),
        arrow(id, [[182, 157], [216, 157]]),
        box(218, 118, 160, 78, "n", ["SQLite", "the object’s own"]),
        txt(200, 256, "same test, same answers: ours and Cloudflare’s", "t-s")
      ])
    },
    {
      name: "Queue",
      title: "A queue is a table and an alarm",
      text: ["The alarm notes what it’s about to deliver, then delivers. If it crashes halfway, that counts as a failed try, not a lost message.", "One object delivered about 2,000 messages a second in our test, 100 at a time. A busy queue spreads over up to 32."],
      svg: draw("queue", "A queue is a table and an alarm", "The app sends messages to a Durable Object, which stores each as a row with the time it may go out and its tries. The object's alarm goes off, writes down the batch it is about to deliver, and calls the app's queue handler. A message that fails goes back into the table with one more try.", (id) => [
        box(4, 4, 150, 40, "app", ["env.JOBS.send()"], { first: "t-m" }),
        arrow(id, [[79, 44], [79, 72]]),
        box(4, 74, 392, 138, "fk", [], { rx: 14 }),
        rows(18, 90, 214, [12, 92, 158], ["job", "when", "tries"], [["resize 41", "now", "0"], ["resize 42", "now", "0"], ["mail 7", "in 30 s", "1"]], [0, 1]),
        box(276, 90, 106, 104, "n", ["Alarm", "1. note it", "2. deliver"]),
        arrow(id, [[232, 142], [274, 142]]),
        arrow(id, [[329, 212], [329, 238]]),
        box(258, 240, 138, 40, "app", ["queue(batch)"], { first: "t-m" }),
        arrow(id, [[258, 260], [125, 260], [125, 214]], { dash: true }),
        txt(190, 252, "failed: try again", "t-s")
      ])
    },
    {
      name: "Cron",
      title: "A cron is an alarm clock",
      text: ["The company’s alarm only hands out work. Each run gets an object of its own.", "So a job can take 15 minutes while the others start on time."],
      svg: draw("cron", "A cron is an alarm and a runner", "The company's Durable Object has one alarm, set for the earliest job. When it goes off it hands each due job to a runner, a Durable Object of its own, which calls the app's scheduled handler for at most 15 minutes and reports back.", (id) => [
        box(4, 66, 120, 150, "fk", ["The company", "its one alarm is", "set for the", "next job"], { rx: 14 }),
        ...["newsletter", "backup", "cleanup"].flatMap((n, k) => {
          const y = 10 + k * 94;
          return [arrow(id, [[124, 141], [146, 141], [146, y + 37], [166, y + 37]]), box(168, y, 100, 74, "fk", ["Runner", n]), arrow(id, [[268, y + 37], [292, y + 37]]), box(294, y + 16, 104, 42, "app", ["scheduled()"], { first: "t-m" })];
        })
      ])
    },
    {
      name: "Company",
      title: "Even the company is one",
      text: ["Its apps, documents, email and tasks live together in one object.", "The mail limit is one line of SQL. Nothing else runs in between, so two emails can’t both take the last place."],
      svg: draw("company", "A company is one Durable Object", "One Durable Object per company holds its apps and versions, documents, email, tasks, usage and trash. It makes a small record of each live app. Copies of that record are kept on the servers near visitors, so a visit doesn't go through the company's object.", (id) => [
        box(4, 4, 392, 138, "fk", [], { rx: 14 }),
        txt(22, 32, "One object per company", "t-b", "start"),
        ...["apps", "documents", "email", "tasks", "usage", "trash"].map((n, k) => box(22 + (k % 3) * 122, 46 + Math.floor(k / 3) * 44, 112, 36, "n", [n], { first: "" })),
        arrow(id, [[200, 142], [200, 178]]),
        txt(210, 166, "what’s live now", "t-s", "start"),
        box(60, 180, 280, 40, "fk", ["Copies on servers near visitors"]),
        ...[110, 200, 290].map((x) => arrow(id, [[x, 250], [x, 222]])),
        txt(200, 272, "visitors", "t-s")
      ])
    }
  ];
}

function objects(): string {
  const list = objectSlides();
  const nav = list.map((s, k) => `<button type="button"${k ? "" : ' aria-current="true"'}>${s.name}</button>`).join("");
  const slides = list.map((s) => `<div class="slide" role="group" aria-label="${s.name}">${s.svg}<div><b>${s.title}</b>${s.text.map((t) => `<p>${t}</p>`).join("")}</div></div>`).join("");
  return `<div class="car" role="region" aria-label="What we built from Durable Objects"><div class="car-nav" hidden>${nav}</div><div class="car-track" tabindex="0">${slides}</div></div>`;
}

/** The carousel's buttons, for a page that has one. Without it the slides
 *  still swipe and scroll. */
export const CAROUSEL_JS = `document.querySelectorAll(".car").forEach(function (c) {
  var nav = c.querySelector(".car-nav"), track = c.querySelector(".car-track"), slides = track.children, buttons = nav.children;
  var calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  nav.hidden = false;
  for (var i = 0; i < buttons.length; i++) (function (k) {
    buttons[k].addEventListener("click", function () { track.scrollTo({ left: slides[k].offsetLeft - slides[0].offsetLeft, behavior: calm ? "auto" : "smooth" }); });
  })(i);
  track.addEventListener("scroll", function () {
    var at = Math.round(track.scrollLeft / (slides[1].offsetLeft - slides[0].offsetLeft));
    if (track.scrollLeft + track.clientWidth >= track.scrollWidth - 4) at = slides.length - 1;
    for (var k = 0; k < buttons.length; k++) buttons[k].setAttribute("aria-current", String(k === at));
  }, { passive: true });
});`;

const DIAGRAMS: Record<string, () => string> = {
  "do-table": doTable,
  "objects": objects,
  "domain-sequence": domainSequence,
  "domain-routing": domainRouting,
  "same-engine": sameEngine,
  "whole-picture": wholePicture,
  "before-after": beforeAfter,
  "apphost": appHost,
  "runtimes": runtimes,
  "metering": metering,
  "move-kit": moveKit,
  "domain-switch": domainSwitch,
  "queue-shards": queueShards,
  "perf": perfChart,
  "slow-start": slowStart
};

export const DIAGRAM_NAMES = Object.keys(DIAGRAMS);

/** A diagram's figure by name; throws for a name that isn't one */
export function diagram(name: string): string {
  const d = DIAGRAMS[name];
  if (!d) throw new Error(`blog: no diagram "${name}" (blog-diagrams.ts has ${DIAGRAM_NAMES.join(", ")})`);
  return d();
}
