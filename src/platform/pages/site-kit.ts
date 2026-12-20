// The design kit of the guide pages (pages/guides.ts): one layout, one
// stylesheet and the parts every page is built from (the hero in a
// client's colour, the window mock, step cards, copy boxes, FAQ with its
// JSON-LD). The landing page's brand: paper and ink, the forest green,
// Georgia headings, the "open box" mark; light or dark with the system.
//
// Written naming OpenPolsia and openpolsia.com; the worker serves every
// page through brandText, so firmkit.ai shows Firmkit, its site and apps
// domain (also in canonical, og: and JSON-LD addresses). Own links stay
// relative. No external images or fonts: logos are inline SVG
// (brand-icons.ts) or monograms. Works with JS off:
// scripts only add the Copy buttons and the GitHub star count.

import { JOIN_FORM_CSS, JOIN_SCRIPT, SIGN_IN_WINDOW_CSS, signInWindow } from "./join";
import { CLIENT_ICONS, SIMPLE_ICONS, VSCODE_SVG } from "./brand-icons";

export const SITE = "https://openpolsia.com";
export const MCP_URL = `${SITE}/mcp`;
export const urlFor = (ref: string) => `${MCP_URL}?ref=${ref}`;
/** Claude's own form, filled in (claude.com/docs/connectors/building/directory-vs-custom).
 *  On an iPhone and an iPad the Claude app takes this address and shows no
 *  form; Claude's apple-app-site-association leaves every address with this
 *  ending to the browser (read 13 Dec 2026). Elsewhere it is an anchor that
 *  names nothing, so a page that can't know the device carries it too. */
export const IN_BROWSER = "#no_universal_links";
export const claudeAddUrl = (ref = ""): string =>
  `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Open%20Polsia&connectorUrl=${encodeURIComponent(ref ? urlFor(ref) : MCP_URL)}${IN_BROWSER}`;
/** A server entry for a one-click link: base64 of its JSON, for ?config=
 *  (brandText renames inside it: brand.ts inConfig) */
export const configFor = (ref: string): string => encodeURIComponent(btoa(JSON.stringify({ url: urlFor(ref) })));
export const ONE_LINER = "The company MCP: your AI starts and runs a company with you.";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Text of a bit of our own HTML (for JSON-LD and meta) */
export const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

// ---------- Icons ----------

export const MARK =
  '<svg class="mark" aria-hidden="true" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/><path d="M76 10 H90 V24"/><circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/><circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/><path d="M36 64 Q50 74 64 64"/></svg>';

const GH_PATH =
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12";
const GH_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${GH_PATH}"/></svg>`;

/** Line icons of what the company gets (our own drawings, 24x24, stroke) */
const LINE: Record<string, string> = {
  site: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.4 2.6 3.7 5.6 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.6-3.7-9S9.6 5.6 12 3z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.8 6.8 12 13l8.2-6.2"/>',
  domain: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  pay: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 15h3"/>',
  social: '<path d="M4 10v4a1 1 0 0 0 1 1h2l5 4V5L7 9H5a1 1 0 0 0-1 1z"/><path d="M16 9a4 4 0 0 1 0 6M18.6 6.4a7.6 7.6 0 0 1 0 11.2"/>',
  files: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  chart: '<path d="M4 4v16h16"/><path d="M8 15l3.5-4 3 2.5L20 7"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M3 10h18M8 3v4M16 3v4M8 14h3"/>',
  git: '<circle cx="6" cy="5.5" r="2.5"/><circle cx="6" cy="18.5" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8v8M18 10.5c0 3.5-3.5 4.5-9.5 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  lock: '<rect x="4.5" y="10" width="15" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14.5 8.5l2 2"/>',
  bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  send: '<path d="M21 3L10.5 13.5"/><path d="M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'
};
export const icon = (name: keyof typeof LINE | string, cls = "ico") =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LINE[name] || LINE.check}</svg>`;

/** A brand's logo: its path (brand-icons.ts) in its colour, or a monogram.
 *  A black one takes the text's colour: black on a tile, light on dark.
 *  `mono` is [letters, background]; letters are white. */
export interface LogoSpec {
  si?: string;
  mono?: [string, string];
  /** The logo's colour when the brand colour is too dark to see on dark tiles */
  hex?: string;
}
const VSCODE_SRC = `data:image/svg+xml,${VSCODE_SVG.replace(/"/g, "'").replace(/[#<>]/g, encodeURIComponent)}`;
export function logo(l: LogoSpec, label = ""): string {
  const aria = label ? ` role="img" aria-label="${esc(label)}"` : ' aria-hidden="true"';
  if (l.si === "vscode") return `<img class="logo" src="${VSCODE_SRC}" alt="${esc(label)}">`;
  const s = l.si ? (SIMPLE_ICONS[l.si] ?? CLIENT_ICONS[l.si]) : null;
  if (s) {
    const hex = l.hex || s.hex;
    return `<svg class="logo" viewBox="0 0 24 24"${aria} style="--lc:${hex === "#000000" ? "currentColor" : hex}"><path d="${s.path}"/></svg>`;
  }
  const [t, bg] = l.mono || ["?", "#555"];
  const k = [0.56, 0.56, 0.44, 0.34][Math.min(t.length, 3)];
  return `<span class="logo mono" style="--mb:${bg};--k:${k}"${aria}><b>${esc(t)}</b></span>`;
}
/** A logo in a white rounded tile */
export const tile = (l: LogoSpec, label = "", cls = "") => `<span class="tile ${cls}" title="${esc(label)}">${logo(l, label)}</span>`;

/** The networks a company posts to (social.ts SOCIAL_NETWORKS), for logos */
export const NETWORK_LOGOS: Record<string, { name: string; logo: LogoSpec }> = {
  linkedin: { name: "LinkedIn", logo: { mono: ["in", "#0A66C2"] } },
  x: { name: "X", logo: { si: "x" } },
  bluesky: { name: "Bluesky", logo: { si: "bluesky" } },
  threads: { name: "Threads", logo: { si: "threads" } },
  mastodon: { name: "Mastodon", logo: { si: "mastodon" } },
  tiktok: { name: "TikTok", logo: { si: "tiktok" } },
  instagram: { name: "Instagram", logo: { si: "instagram" } },
  facebook: { name: "Facebook", logo: { si: "facebook" } },
  youtube: { name: "YouTube", logo: { si: "youtube" } },
  reddit: { name: "Reddit", logo: { si: "reddit" } },
  pinterest: { name: "Pinterest", logo: { si: "pinterest" } },
  telegram: { name: "Telegram", logo: { si: "telegram" } },
  discord: { name: "Discord", logo: { si: "discord" } }
};
export const STRIPE_LOGO: LogoSpec = { si: "stripe" };

// ---------- Blocks ----------

/** A box to copy from: a terminal bar with dots, a label and Copy */
export function copyBox(label: string, text: string, cls = ""): string {
  return `<div class="term ${cls}"><div class="term-bar"><i></i><i></i><i></i><span>${esc(label)}</span><button type="button" class="copy">Copy</button></div><pre>${esc(text)}</pre></div>`;
}

/** A chat exchange: the founder's ask, the assistant's answer and the tools
 *  it called (real tool names) */
export function exchange(o: { ask: string; reply: string; tools: string[]; via?: string }): string {
  return `<div class="ex">
        <p class="bubble me">${o.ask}</p>
        <div class="bubble ai"><p>${o.reply}</p><p class="via">${MARK}<span>via OpenPolsia</span>${o.tools.map((t) => `<code>${t}</code>`).join("")}</p></div>
      </div>`;
}

/** The colours of a client's own UI, for its window mock */
export interface ClientUi {
  /** chat: a chat app; ide: an editor with an agent panel; terminal: a CLI */
  kind: "chat" | "ide" | "terminal";
  bg: string;
  panel: string;
  ink: string;
  muted: string;
  accent: string;
  /** The founder's bubble */
  me: string;
}

/** The hero's picture: the client's window, the founder asks, the
 *  company's parts come back as tool cards, network and capability tiles
 *  floating around it */
export type MockRow = [icon: string, tool: string, what: string, value: string, state: "ok" | "wait"];
export type Float = [logoOrIcon: LogoSpec | string, label: string, x: number, y: number];
/** Where the floating tiles sit around the window (% of the visual): on
 *  its edges and corners, clear of the tool cards. The last two hide on
 *  phones. */
export const FLOAT_SPOTS: [number, number][] = [
  [1, 16],
  [99, 9],
  [100, 47],
  [0, 57],
  [97, 91],
  [5, 95],
  [52, 101],
  [40, -1]
];
const spot = (i: number) => FLOAT_SPOTS[i % FLOAT_SPOTS.length];
export const DEFAULT_FLOATS: Float[] = (
  [
    ["site", "Website"],
    [NETWORK_LOGOS.linkedin.logo, "LinkedIn"],
    [STRIPE_LOGO, "Stripe"],
    ["mail", "Email"],
    [NETWORK_LOGOS.x.logo, "X"],
    ["domain", "Your domain"],
    [NETWORK_LOGOS.bluesky.logo, "Bluesky"],
    [NETWORK_LOGOS.threads.logo, "Threads"]
  ] as [LogoSpec | string, string][]
).map(([l, label], i) => [l, label, ...spot(i)]);
/** Floating tiles of these logos, in the usual spots */
export const floatsOf = (items: [LogoSpec | string, string][]): Float[] => items.map(([l, label], i) => [l, label, ...spot(i)]);
export function heroMock(o: { client: string; logo: LogoSpec; ui: ClientUi; ask: string; slug?: string; domain?: string; rows?: MockRow[]; floats?: Float[] }): string {
  const u = o.ui;
  const rows: MockRow[] = o.rows || [
    ["site", "deployApp", "Website live", `${o.slug}.openpolsia.app`, "ok"],
    ["domain", "setupDomain", "Domain connected", o.domain || "", "ok"],
    ["mail", "setupEmail", "Email ready", `hello@${o.domain}`, "ok"],
    ["pay", "setupPayments", "Stripe checkout", "€29 · test mode", "ok"],
    ["social", "requestApproval", "LinkedIn + X post", "Waiting for your OK", "wait"]
  ];
  const cards = rows
    .map(
      ([ic, tool, what, value, state], i) =>
        `<li style="--i:${i}"><span class="tc-ic">${icon(ic)}</span><span class="tc-t"><b>${what}</b><small>${value}</small></span><span class="tc-s ${state}">${state === "ok" ? icon("check") : icon("clock")}</span><code>${tool}</code></li>`
    )
    .join("");
  const head =
    u.kind === "terminal"
      ? `<div class="mk-bar"><i></i><i></i><i></i><span>${esc(o.client)}</span></div>`
      : u.kind === "ide"
        ? `<div class="mk-bar"><i></i><i></i><i></i><span>${esc(o.client)} · Agent</span></div>`
        : `<div class="mk-bar"><i></i><i></i><i></i><span class="mk-name">${logo(o.logo)}${esc(o.client)}</span></div>`;
  const ask = u.kind === "terminal" ? `<p class="mk-cmd"><span>&gt;</span> ${o.ask}</p>` : `<p class="mk-me">${o.ask}</p>`;
  const fl = (o.floats || DEFAULT_FLOATS)
    .map(([l, label, x, y], i) => `<span class="fl" style="left:${x}%;top:${y}%;--d:${4 + (i % 3)}s;--dl:-${i * 0.7}s" title="${label}">${typeof l === "string" ? icon(l) : logo(l)}</span>`)
    .join("");
  return `<div class="visual" aria-hidden="true">
      <div class="mock ${u.kind}" style="--mb:${u.bg};--mp:${u.panel};--mi:${u.ink};--mm:${u.muted};--ma:${u.accent};--mme:${u.me}">
        ${head}
        <div class="mk-body">
          ${u.kind === "ide" ? '<div class="mk-code"><i style="width:62%"></i><i style="width:80%"></i><i style="width:45%"></i><i style="width:70%"></i><i style="width:30%"></i><i style="width:66%"></i><i style="width:52%"></i></div>' : ""}
          <div class="mk-chat">
            ${ask}
            <ul class="tcards">${cards}</ul>
          </div>
        </div>
      </div>
      ${fl}
    </div>`;
}

export interface HeroOpts {
  /** The client's (or page's) colours: a gradient from c1 (light corner) to c3 */
  colors: [string, string, string];
  chip: string;
  h1: string;
  lead?: string;
  bullets: string[];
  ctas: string;
  hint?: string;
  visual: string;
}
export function hero(o: HeroOpts): string {
  return `<header class="hero" style="--c1:${o.colors[0]};--c2:${o.colors[1]};--c3:${o.colors[2]}">
    <div class="wrap hero-in${o.visual ? "" : " solo"}">
      <div class="hero-text">
        <p class="chip">${o.chip}</p>
        <h1>${o.h1}</h1>
        ${o.lead ? `<p class="lead">${o.lead}</p>` : ""}
        <ul class="ticks">${o.bullets.map((b) => `<li>${icon("check")}<span>${b}</span></li>`).join("")}</ul>
        <div class="ctas">${o.ctas}</div>
        ${o.hint ? `<p class="hint">${o.hint}</p>` : ""}
      </div>
      ${o.visual}
    </div>
  </header>`;
}

/** A section with a heading and an optional short line under it */
export const section = (o: { id?: string; h2: string; sub?: string; body: string; cls?: string }) =>
  `<section class="sec ${o.cls || ""}"${o.id ? ` id="${o.id}"` : ""}><div class="wrap">
    <h2>${o.h2}</h2>${o.sub ? `\n    <p class="sec-sub">${o.sub}</p>` : ""}
    ${o.body}
  </div></section>`;

/** FAQ as <details>, and its FAQPage entries for JSON-LD */
export function faqBlock(items: [string, string][]): string {
  return `<div class="faq">${items.map(([q, a], i) => `<details${i === 0 ? " open" : ""}><summary>${q}</summary><p>${a}</p></details>`).join("")}</div>`;
}
export const faqLd = (items: [string, string][]) => ({
  "@type": "FAQPage",
  mainEntity: items.map(([q, a]) => ({ "@type": "Question", name: plain(q), acceptedAnswer: { "@type": "Answer", text: plain(a) } }))
});
export const appLd = (path: string, description: string) => ({
  "@type": "SoftwareApplication",
  name: "OpenPolsia",
  url: `${SITE}${path}`,
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web",
  description,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD", description: "Free plan" }
});

// ---------- The page ----------

const TOKENS = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--leaf:rgba(47,93,70,.08);--rule:rgba(20,19,15,.12);--card:#fffdf8;--card2:#f0ede4;--code:#1b1d19;--codeink:#e8e7e0;--amber:#b7791f;--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--shadow:0 1px 2px rgba(20,19,15,.05),0 8px 28px rgba(20,19,15,.07)}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--leaf:rgba(143,195,165,.09);--rule:rgba(236,235,229,.12);--card:#171a16;--card2:#1e221d;--code:#0b0c0a;--codeink:#e8e7e0;--amber:#e3b55b;--shadow:0 1px 2px rgba(0,0,0,.3),0 10px 30px rgba(0,0,0,.25)}}
`;

/** The parts other pages reuse (the landing page): logos, sections, the
 *  capability grid, the step cards, copy boxes. Needs TOKENS. */
/** Brand logos and their tiles (logo(), tile()) */
export const LOGOS_CSS = `
/* logos */
.logo{display:inline-block;width:24px;height:24px;fill:var(--lc,currentColor);flex:none}
.logo.mono{display:inline-grid;place-items:center;border-radius:22%;background:var(--mb);color:#fff;container-type:size;font-family:var(--sans)}
.logo.mono b{font-size:calc(var(--k) * 100cqw);font-weight:700;line-height:1;letter-spacing:-.03em}
.tile{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:12px;background:#fff;color:#14130f;box-shadow:0 1px 2px rgba(20,19,15,.08),0 4px 12px rgba(20,19,15,.08);flex:none}
.tile .logo{width:24px;height:24px}
`;

export const PARTS_CSS = `
code{font-family:var(--mono);font-size:.86em;background:var(--leaf);padding:1px 6px;border-radius:5px}
.ico{width:20px;height:20px;flex:none}
${LOGOS_CSS}/* sections */
.sec{padding:84px 0 8px}
.sec h1{font-size:clamp(34px,4.6vw,54px);line-height:1.06;max-width:20ch;margin-bottom:4px}
.sec h2{font-size:clamp(28px,3.2vw,40px);line-height:1.1;max-width:22ch;text-wrap:balance}
.plain h1+p:not(.sec-sub){margin-top:20px}.plain .term{margin:14px 0}.plain h2{font-size:28px;margin:44px 0 10px}.plain p+p,.plain .clients,.plain .clients+.note{margin-top:14px}
.sec-sub{color:var(--muted);font-size:18px;line-height:1.5;margin-top:12px;max-width:40em}
.grid{display:grid;gap:16px;margin-top:32px}
.g2{grid-template-columns:repeat(2,minmax(0,1fr))}
.g3{grid-template-columns:repeat(3,minmax(0,1fr))}
.g4{grid-template-columns:repeat(4,minmax(0,1fr))}
.card{background:var(--card);border:1px solid var(--rule);border-radius:20px;padding:24px;box-shadow:var(--shadow);min-width:0}
.card h3{font-size:21px;line-height:1.2;margin-bottom:8px}
.card p{color:var(--muted);font-size:15px}
.card p+p{margin-top:8px}
.card a{color:var(--forest)}
/* capability strip */
.caps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:28px}
.cap{display:flex;gap:14px;align-items:flex-start;padding:18px;border-radius:16px;background:var(--card);border:1px solid var(--rule);text-decoration:none;transition:border-color .15s ease,transform .15s ease}
a.cap:hover{border-color:var(--forest);transform:translateY(-1px)}
.cap-ic{width:40px;height:40px;border-radius:11px;display:grid;place-items:center;background:var(--leaf);color:var(--forest);flex:none}
.cap b{display:block;font-size:15.5px;margin-bottom:2px}
.cap small{display:block;color:var(--muted);font-size:13.5px;line-height:1.4}
.netrow{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:16px}
.netrow .tile{width:40px;height:40px;border-radius:11px}
.netrow .tile .logo{width:20px;height:20px}
.netrow .soon{opacity:.45;filter:grayscale(1)}
.netrow small{color:var(--muted);font-size:13px;margin-left:6px}
/* steps */
.steps{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.9fr) minmax(0,1.15fr);gap:16px;margin-top:32px}
.step{display:flex;flex-direction:column;gap:12px}
.step-h{display:flex;align-items:center;gap:10px;font-weight:600}
.num{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;border:1px solid var(--rule);font:600 14px var(--sans);color:var(--forest);background:var(--leaf)}
.badge{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;color:var(--muted)}
.badge .ico{width:14px;height:14px}
.badge.live:before{content:"";width:7px;height:7px;border-radius:50%;background:#2fb36b}
.step h3{font-size:22px;margin:2px 0 0}
.step p{color:var(--muted);font-size:15px}
.term{background:var(--code);color:var(--codeink);border-radius:14px;overflow:hidden;border:1px solid rgba(127,127,127,.2)}
.term-bar i{width:10px;height:10px;border-radius:50%;background:#ff5f57}
.term-bar i:nth-child(2){background:#febc2e}
.term-bar i:nth-child(3){background:#28c840}
.term-bar{display:flex;align-items:center;gap:6px;padding:9px 10px 9px 12px;border-bottom:1px solid rgba(255,255,255,.08);font:12px var(--mono);color:#9a9a92}
.term-bar span{margin-left:8px;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.copy{visibility:hidden;font:600 12px var(--sans);color:#14130f;background:#fff;border:0;border-radius:999px;padding:4px 11px;cursor:pointer}
.js .copy{visibility:visible}
.term pre{font:13px/1.6 var(--mono);padding:14px 16px;white-space:pre-wrap;overflow-wrap:anywhere}
.consent{border-radius:14px;border:1px solid var(--rule);background:var(--card2);padding:16px;display:grid;gap:10px;font-size:14px}
.consent .who{display:flex;align-items:center;gap:10px;font-weight:600}
.consent .who .mark{width:22px;height:22px}
.consent .arr{color:var(--muted)}
.consent .row{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13.5px}
.consent .row .ico{width:16px;height:16px;color:var(--forest)}
.consent .allow{justify-self:start;background:var(--ink);color:var(--paper);border-radius:999px;padding:7px 16px;font-weight:600;font-size:13.5px}
.ex{display:grid;gap:10px;border-radius:14px;border:1px solid var(--rule);background:var(--card2);padding:14px}
.bubble{font-size:14px;line-height:1.5;padding:10px 13px;border-radius:14px;max-width:92%}
.bubble.me{justify-self:end;background:var(--forest);color:var(--paper);border-bottom-right-radius:4px}
.bubble.ai{background:var(--card);border:1px solid var(--rule);border-bottom-left-radius:4px}
.via{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;font-size:12px;color:var(--muted)}
.via .mark{width:14px;height:14px;color:var(--forest)}
.via code{font-size:11px}
.howto{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;margin-top:16px}
.howto ol,.howto ul{padding-left:20px;display:grid;gap:6px;font-size:15px}
.howto h3{font-size:18px;margin-bottom:10px}
.howto .term{margin-top:10px}
.note{color:var(--muted);font-size:14px;margin-top:10px}
.note a,.howto a{color:var(--forest)}
@media (max-width:1020px){
  .steps{grid-template-columns:1fr 1fr}
  .steps .step:first-child{grid-column:1/-1}
  .caps,.g4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .g3{grid-template-columns:1fr 1fr}
}
@media (max-width:680px){
  .sec{padding-top:64px}
  .steps,.g2,.g3,.howto{grid-template-columns:1fr}
  .caps,.g4{grid-template-columns:1fr}
}
`;

const BASE_TOP = `
*{margin:0;padding:0;box-sizing:border-box}
html{scroll-behavior:smooth}
html,body{background:var(--paper);color:var(--ink)}
body{font-family:var(--sans);font-size:16px;line-height:1.55;-webkit-font-smoothing:antialiased;overflow-x:hidden}
a{color:inherit;text-underline-offset:3px}
.wrap{width:100%;max-width:1160px;margin:0 auto;padding:0 28px}
h1,h2,h3{font-family:var(--serif);font-weight:700;letter-spacing:-.02em}
/* nav */
.top{position:relative;z-index:3}
.top .wrap{display:flex;justify-content:space-between;align-items:center;height:72px}
.brand{display:flex;align-items:center;gap:10px;font-family:var(--serif);font-size:22px;font-weight:700;text-decoration:none;letter-spacing:-.3px}
.brand .mark{width:26px;height:26px}
.links{display:flex;align-items:center;gap:24px;font-size:15px}
.links a{text-decoration:none;color:var(--muted);white-space:nowrap}
.links a:hover{color:var(--ink)}
@media (max-width:900px){.links{gap:16px}}
.links a.gh{display:inline-flex;align-items:center;gap:7px;font-size:13px;line-height:1;padding:6px 11px;border:1px solid var(--rule);border-radius:999px}
.gh svg{width:15px;height:15px;fill:currentColor}
.gh-stars{min-width:5ch;padding-left:8px;border-left:1px solid var(--rule);font-variant-numeric:tabular-nums;visibility:hidden}
/* hero */
.hero{position:relative;color:#fff;background:radial-gradient(90% 80% at 88% 8%,var(--c1) 0%,transparent 62%),radial-gradient(70% 70% at 0% 100%,var(--c3) 0%,transparent 70%),linear-gradient(150deg,var(--c2) 0%,var(--c3) 100%);overflow:hidden;isolation:isolate}
.hero:after{content:"";position:absolute;inset:0;z-index:-1;opacity:.18;background-image:radial-gradient(rgba(255,255,255,.55) 1px,transparent 1px);background-size:22px 22px;mask-image:linear-gradient(90deg,transparent 35%,#000 75%);-webkit-mask-image:linear-gradient(90deg,transparent 35%,#000 75%)}
.hero-in{display:grid;grid-template-columns:minmax(0,1.02fr) minmax(0,1fr);gap:48px;align-items:center;padding-top:72px;padding-bottom:84px}
.chip{display:inline-flex;align-items:center;gap:9px;font-size:14px;font-weight:600;padding:6px 14px 6px 6px;border-radius:999px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);backdrop-filter:blur(6px)}
.chip .tile{width:28px;height:28px;border-radius:8px}
.chip .tile .logo{width:16px;height:16px}
.chip .plus{opacity:.7;font-weight:400}
.chip .tile .ico{width:16px;height:16px;color:#2f5d46}
.hero-in.solo{grid-template-columns:minmax(0,1fr);padding-bottom:64px}
.cloud{min-height:460px}
.cloud:before,.cloud:after{content:"";position:absolute;left:50%;top:50%;aspect-ratio:1;transform:translate(-50%,-50%);border-radius:50%;border:1px dashed rgba(255,255,255,.28)}
.cloud:before{width:92%}.cloud:after{width:72%}
.cloud-core{position:absolute;z-index:2;left:50%;top:50%;width:118px;height:118px;margin:-59px 0 0 -59px;border-radius:32px;background:#fff;color:#2f5d46;display:grid;place-items:center;box-shadow:0 24px 60px rgba(0,0,0,.35)}
.cloud-core .mark{width:62px;height:62px}
.chip .us{display:inline-flex;align-items:center;gap:6px}
.chip .us .mark{width:18px;height:18px}
.hero h1{font-size:clamp(38px,5.2vw,64px);line-height:1.04;margin:22px 0 0;text-wrap:balance}
.lead{font-size:clamp(17px,1.6vw,19px);line-height:1.5;margin-top:18px;max-width:34em;color:rgba(255,255,255,.88)}
.ticks{list-style:none;margin:24px 0 0;display:grid;gap:10px}
.ticks li{display:flex;gap:10px;align-items:flex-start;font-size:17px;line-height:1.4}
.ticks .ico{width:20px;height:20px;margin-top:1px;padding:3px;border-radius:50%;background:rgba(255,255,255,.2);stroke-width:3}
.ctas{display:flex;flex-wrap:wrap;gap:12px;margin-top:32px}
.btn{display:inline-flex;align-items:center;gap:10px;font:600 16px var(--sans);text-decoration:none;border-radius:999px;padding:14px 24px;cursor:pointer;border:1px solid transparent;transition:transform .15s ease,box-shadow .15s ease}
.btn:hover{transform:translateY(-1px)}
.btn .logo{width:18px;height:18px}
.btn .ico{width:18px;height:18px}
.btn-w{background:#fff;color:#14130f;box-shadow:0 6px 20px rgba(0,0,0,.18)}
.btn-o{color:#fff;border-color:rgba(255,255,255,.55);background:rgba(255,255,255,.06)}
.btn-o:hover{background:rgba(255,255,255,.12)}
.btn-ink{background:var(--ink);color:var(--paper)}
.btn-line{border-color:var(--rule);color:var(--ink);background:var(--card)}
.hint{font-size:13px;margin-top:16px;color:rgba(255,255,255,.75);max-width:40em}
.hint a{color:#fff}
/* the window mock */
.visual{position:relative;padding:30px 30px}
.mock{position:relative;z-index:1;border-radius:16px;background:var(--mb);color:var(--mi);box-shadow:0 30px 70px rgba(0,0,0,.35),0 0 0 1px rgba(255,255,255,.08);overflow:hidden;font-size:13px;transform:rotate(-1deg)}
.mk-bar{display:flex;align-items:center;gap:6px;padding:11px 14px;background:var(--mp);border-bottom:1px solid rgba(127,127,127,.18);font-size:12px;color:var(--mm)}
.mk-bar i{width:10px;height:10px;border-radius:50%;background:#ff5f57}
.mk-bar i:nth-child(2){background:#febc2e}
.mk-bar i:nth-child(3){background:#28c840}
.mk-bar span{margin-left:10px;display:inline-flex;align-items:center;gap:7px;font-weight:600}
.mk-name .logo{width:14px;height:14px}
.mk-body{display:flex}
.mk-code{width:34%;padding:16px 12px;border-right:1px solid rgba(127,127,127,.16);display:grid;gap:9px;align-content:start;background:var(--mp)}
.mk-code i{display:block;height:6px;border-radius:3px;background:var(--mm);opacity:.35}
.mk-code i:nth-child(3n){background:var(--ma);opacity:.55}
.mk-chat{flex:1;padding:16px;min-width:0}
.mk-me{margin-left:auto;max-width:86%;width:fit-content;background:var(--mme);padding:10px 13px;border-radius:14px 14px 4px 14px;line-height:1.45}
.mk-cmd{font-family:var(--mono);font-size:12.5px;line-height:1.5;color:var(--mi)}
.mk-cmd span{color:var(--ma);font-weight:700}
.tcards{list-style:none;margin-top:14px;display:grid;gap:7px}
.tcards li{display:grid;grid-template-columns:28px 1fr auto;grid-template-rows:auto auto;column-gap:10px;align-items:center;padding:8px 10px;border-radius:11px;background:var(--mp);border:1px solid rgba(127,127,127,.16);animation:pop .5s cubic-bezier(.2,.9,.3,1.2) both;animation-delay:calc(.35s + var(--i) * .22s)}
.tc-ic{grid-row:1/3;width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:color-mix(in srgb,var(--ma) 16%,transparent);color:var(--ma)}
.tc-ic .ico{width:16px;height:16px}
.tc-t{display:flex;flex-direction:column;min-width:0}
.tc-t b{font-weight:600;font-size:12.5px}
.tc-t small{font-size:11.5px;color:var(--mm);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tc-s{grid-row:1/3;grid-column:3;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;background:#1f9d55;color:#fff}
.tc-s.wait{background:#d69e2e}
.tc-s .ico{width:13px;height:13px;stroke-width:3}
.tcards code{display:none}
.terminal .mk-chat{font-family:var(--mono)}
.terminal .tcards li{border-radius:6px}
.fl{position:absolute;z-index:2;width:52px;height:52px;margin:-26px 0 0 -26px;border-radius:14px;background:#fff;color:#14130f;display:grid;place-items:center;box-shadow:0 10px 24px rgba(0,0,0,.22);animation:float var(--d) ease-in-out var(--dl) infinite alternate}
.fl .logo,.fl .ico{width:26px;height:26px}
@keyframes float{from{transform:translateY(-6px) rotate(-3deg)}to{transform:translateY(6px) rotate(3deg)}}
@keyframes pop{from{opacity:0;transform:translateY(6px) scale(.98)}to{opacity:1;transform:none}}
`;

const BASE_REST = `
/* use cases */
.use{display:flex;flex-direction:column;gap:12px}
.use-h{display:flex;align-items:center;gap:10px}
.use-h .cap-ic{width:34px;height:34px;border-radius:10px}
.use-h .ico{width:18px;height:18px}
.use h3{font-size:19px;margin:0}
.use .say{font-family:var(--serif);font-size:16px;line-height:1.45;border-left:3px solid var(--forest);background:var(--leaf);padding:9px 12px;border-radius:0 10px 10px 0;color:var(--ink)}
.use .tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:auto}
.use .tools code{font-size:11.5px}
/* tables */
.tbl{margin-top:28px;border:1px solid var(--rule);border-radius:18px;overflow:hidden;background:var(--card)}
.tbl-scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;vertical-align:top;padding:13px 18px;border-bottom:1px solid var(--rule)}
tr:last-child td{border-bottom:0}
th{font-weight:600;font-size:13.5px;color:var(--muted);background:var(--card2)}
td:first-child{font-weight:600}
td a{color:var(--forest)}
.yes,.no,.part{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:600;white-space:nowrap}
.yes{color:#2a8a57}.no{color:var(--muted)}.part{color:var(--amber)}
@media (prefers-color-scheme:dark){.yes{color:#6fd39b}}
.cli{display:flex;align-items:center;gap:10px;white-space:nowrap}
.cli .tile{width:30px;height:30px;border-radius:8px}
.cli .tile .logo{width:17px;height:17px}
/* how it works */
.hiw{counter-reset:h}
.hiw .card{position:relative}
.hiw .cap-ic{margin-bottom:14px}
/* FAQ */
.faq{margin-top:24px;display:grid;gap:10px;max-width:860px}
.faq details{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:0 20px}
.faq summary{cursor:pointer;list-style:none;font-weight:600;font-size:17px;padding:16px 28px 16px 0;position:relative}
.faq summary::-webkit-details-marker{display:none}
.faq summary:after{content:"+";position:absolute;right:0;top:12px;font:400 24px var(--sans);color:var(--muted)}
.faq details[open] summary:after{content:"−"}
.faq details p{color:var(--muted);padding-bottom:16px;font-size:15.5px}
.faq a{color:var(--forest)}
/* client cards */
.clients{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px;margin-top:28px}
.cl{display:flex;align-items:center;gap:12px;padding:14px;border-radius:16px;background:var(--card);border:1px solid var(--rule);text-decoration:none;transition:border-color .15s ease,transform .15s ease}
.cl:hover{border-color:var(--forest);transform:translateY(-1px)}
.cl b{display:block;font-size:15.5px}
.cl small{display:block;color:var(--muted);font-size:12.5px;line-height:1.35}
.cl.here{border-color:var(--forest);background:var(--leaf)}
.tag{font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--leaf);color:var(--forest)}
.tag.dim{background:var(--card2);color:var(--muted)}
/* logo grid (/agents) */
.lgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(124px,1fr));gap:10px;margin-top:24px}
.lg{display:flex;flex-direction:column;align-items:center;gap:10px;padding:18px 8px 14px;border-radius:16px;background:var(--card);border:1px solid var(--rule);text-decoration:none;text-align:center;transition:border-color .15s ease,transform .15s ease}
.lg:hover{border-color:var(--forest);transform:translateY(-1px)}
.lg b{font-size:14px;font-weight:600;line-height:1.25}
/* band */
.band{margin-top:84px;padding:56px 0;background:var(--card2);border-top:1px solid var(--rule);border-bottom:1px solid var(--rule)}
.band .wrap{display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap}
.band h2{font-size:clamp(26px,3vw,36px);max-width:20ch}
.band p{color:var(--muted);margin-top:8px}
.legal{color:var(--muted);font-size:13px;margin-top:40px}
/* prose (comparisons) */
.prose{max-width:860px}
.prose p{margin-top:12px;font-size:16.5px}
.prose ul{margin-top:10px;padding-left:20px;display:grid;gap:6px}
.prose a{color:var(--forest)}
@media (max-width:1020px){
  .hero-in{grid-template-columns:1fr;gap:28px;padding-top:48px;padding-bottom:60px}
  .visual{max-width:560px;width:100%;margin:0 auto}
}
@media (max-width:680px){
  .wrap{padding-left:20px;padding-right:20px}
  .tcards li:nth-child(n+4){display:none}
  .cloud{min-height:330px}
  .clients{grid-template-columns:1fr 1fr;gap:10px}
  .lgrid{grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:8px}
  .lg{padding:14px 6px 12px;gap:8px}.lg .tile{width:40px;height:40px;border-radius:11px}.lg .tile .logo{width:22px;height:22px}.lg b{font-size:13px}
  .cl{padding:12px;gap:10px}.cl .tile{width:36px;height:36px;border-radius:10px}.cl .tile .logo{width:20px;height:20px}
  .cl small{display:none}
  .cloud-core{width:92px;height:92px;margin:-46px 0 0 -46px;border-radius:26px}
  .cloud-core .mark{width:48px;height:48px}
  .links{gap:16px}.gh-word{display:none}.links a.hide-s{display:none}
  .hero h1{font-size:clamp(34px,10vw,44px)}
  .ticks li{font-size:16px}
  .btn{padding:13px 20px;font-size:15px}
  .visual{padding:24px 22px}
  .fl{width:42px;height:42px;margin:-21px 0 0 -21px;border-radius:12px}
  .fl .logo,.fl .ico{width:21px;height:21px}
  .fl:nth-of-type(n+7){display:none}
  .mk-code{display:none}
  th,td{padding:11px 12px}
}
@media (prefers-reduced-motion:reduce){.fl,.tcards li{animation:none}html{scroll-behavior:auto}}
`;

export const TOKENS_CSS = TOKENS;
/** The site's footer (footerHTML): on every site page, and on the static
 *  pages of public/ that carry SITE_FOOTER_MARKER (info-pages.ts
 *  withSiteFooter). Needs --rule, --muted, --ink, --sans and --serif. */
export const FOOTER_CSS = `
footer.foot{margin-top:84px;border-top:1px solid var(--rule);padding:48px 0 40px;font-size:14px}
footer.foot .brand{display:flex;align-items:center;gap:10px;font-family:var(--serif);font-size:22px;font-weight:700;color:var(--ink);text-decoration:none;letter-spacing:-.3px}
footer.foot .brand .mark,footer.foot .brand svg{width:26px;height:26px}
.foot-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:28px}
.foot-grid h4{font:600 13px var(--sans);color:var(--muted);margin-bottom:10px;text-transform:uppercase;letter-spacing:.06em}
.foot-grid ul{list-style:none;display:grid;gap:6px;margin:0;padding:0}
.foot-grid li{padding:0;margin:0;font-size:inherit;line-height:inherit}
.foot-grid li::before{content:none}
.foot-grid a{color:var(--ink);text-decoration:none;opacity:.85}
.foot-grid a:hover{opacity:1;text-decoration:underline}
.foot-brand{grid-column:1/-1;padding-top:8px}
.foot-brand p{color:var(--muted);margin-top:10px;max-width:24em}
.foot-base{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;color:var(--muted);font-size:13px;margin-top:36px}
.foot-base a{color:var(--muted)}
@media (max-width:1020px){.foot-grid{grid-template-columns:1fr 1fr}}
`;
const CSS = TOKENS + BASE_TOP + PARTS_CSS + BASE_REST + FOOTER_CSS;

/** Copy buttons (.term .copy, [data-copy]); they show only with JS */
export const COPY_SCRIPT = `
document.documentElement.classList.add("js");
function copyText(t, b, label) {
  navigator.clipboard.writeText(t).then(function () {
    b.textContent = "Copied";
    setTimeout(function () { b.textContent = label; }, 1500);
  });
}
document.querySelectorAll(".term .copy").forEach(function (b) {
  b.addEventListener("click", function () { copyText(b.closest(".term").querySelector("pre").textContent, b, "Copy"); });
});
document.querySelectorAll("[data-copy]").forEach(function (a) {
  a.addEventListener("click", function (e) {
    e.preventDefault();
    var span = a.querySelector("span") || a;
    copyText(a.getAttribute("data-copy"), span, span.textContent);
  });
});
`;

const SCRIPT =
  COPY_SCRIPT +
  `fetch("/api/github-stars").then(function (r) { return r.json(); }).then(function (d) {
  var el = document.getElementById("gh-stars");
  if (typeof d.stars !== "number") { el.remove(); return; }
  el.textContent = "\\u2605 " + (d.stars > 999 ? (d.stars / 1000).toFixed(1).replace(/\\.0$/, "") + "k" : d.stars);
  el.style.visibility = "visible";
}).catch(function () { var el = document.getElementById("gh-stars"); if (el) el.remove(); });
`;

/** The footer's first section: who it's for, every page that says so */
export const FOR_LINKS: { path: string; name: string }[] = [
  { path: "/for/smb", name: "For small businesses" },
  { path: "/for/ai-agencies", name: "For AI agencies" },
  { path: "/for/teams", name: "For teams" },
  { path: "/for/social-media", name: "For social media" },
  { path: "/for/seo", name: "For SEO/AEO" },
  { path: "/for/website", name: "For websites" },
  { path: "/for/hiring", name: "For hiring" },
  { path: "/for/makers", name: "For makers" }
];

const footCol = (h: string, links: { path: string; name: string }[]) => `<div><h4>${h}</h4><ul>${links.map((l) => `<li><a href="${l.path}">${l.name}</a></li>`).join("")}</ul></div>`;

/** The site's footer, the one source: Who it's for, Your AI, What it does,
 *  the company, then the brand line. Written naming OpenPolsia (brandText
 *  makes it Firmkit on firmkit.ai). */
export function footerHTML(footer: FooterLinks): string {
  const col = footCol;
  return `<footer class="foot"><div class="wrap">
    <div class="foot-grid">
      ${col("Who it's for", FOR_LINKS)}
      ${col("Your AI", [...footer.clients, { path: "/agents", name: "All AIs →" }])}
      ${col("What it does", footer.capabilities)}
      ${col("OpenPolsia", [
        { path: "/pricing", name: "Pricing" },
        { path: "/help", name: "Help" },
        { path: "/docs", name: "Docs" },
        { path: "/blog", name: "Blog" },
        { path: "/alternatives", name: "Alternatives" },
        { path: "/capabilities", name: "Compared" },
        { path: "/cloudflare", name: "From Cloudflare" },
        { path: "/works-with", name: "Works with" },
        { path: "/terms", name: "Terms" },
        { path: "/privacy", name: "Privacy" },
        { path: "/security", name: "Security" },
        { path: "/status", name: "Status" },
        { path: "/report", name: "Report content" }
      ])}
      <div class="foot-brand"><a class="brand" href="/">${MARK}Open Polsia</a><p>${ONE_LINER}</p></div>
    </div>
    <div class="foot-base"><span>Open source, <a href="https://github.com/janwilmake/openpolsia">AGPL-3.0 on GitHub</a>. <a href="/cofounder">We're looking for a co-founder</a>.</span><a href="mailto:support@firmkit.ai">support@firmkit.ai</a></div>
  </div></footer>`;
}

export interface FooterLinks {
  clients: { path: string; name: string }[];
  capabilities: { path: string; name: string }[];
}

export function page(o: { path: string; title: string; description: string; body: string; ld?: object[]; footer: FooterLinks; /** CSS of this page only */ css?: string; /** The page's own <title> and meta tags instead of these (info-pages.ts: the legal pages keep theirs) */ head?: string; /** The page's language (default en) */ lang?: string }): string {
  const url = `${SITE}${o.path}`;
  // A page with the waiting list's form has its sign-in window too (join.ts)
  const join = o.body.includes('<form class="join"');
  const ld = o.ld && o.ld.length ? `\n  <script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": o.ld }).replace(/</g, "\\u003c")}</script>` : "";
  return `<!DOCTYPE html>
<html lang="${o.lang || "en"}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${o.head ?? `<title>${o.title}</title>
  <meta name="description" content="${esc(o.description)}" />
  <link rel="canonical" href="${url}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="OpenPolsia" />
  <meta property="og:title" content="${esc(o.title)}" />
  <meta property="og:description" content="${esc(o.description)}" />
  <meta property="og:url" content="${url}" />
  <meta property="og:image" content="${SITE}/logo-1024.png" />
  <meta name="twitter:card" content="summary" />`}
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <style>${CSS}${join ? JOIN_FORM_CSS + SIGN_IN_WINDOW_CSS : ""}${o.css || ""}</style>${ld}
</head>
<body>
  <nav class="top"><div class="wrap">
    <a class="brand" href="/">${MARK}Open Polsia</a>
    <div class="links">
      <a class="hide-s" href="/for/smb">For SMBs</a>
      <a class="hide-s" href="/for/ai-agencies">For AI agencies</a>
      <a class="hide-s" href="/agents">Agents</a>
      <a class="hide-s" href="/pricing">Pricing</a>
      <a href="/docs">Docs</a>
      <a class="gh" href="https://github.com/janwilmake/openpolsia" target="_blank" rel="noopener" aria-label="Open Polsia on GitHub">${GH_ICON}<span class="gh-word">GitHub</span><span class="gh-stars" id="gh-stars">&#9733;</span></a>
    </div>
  </div></nav>
  <main>
${o.body}
  </main>
  ${footerHTML(o.footer)}
  ${join ? `${signInWindow("en")}\n  <script>${JOIN_SCRIPT}</script>\n  ` : ""}<script>${SCRIPT}</script>
</body>
</html>`;
}
