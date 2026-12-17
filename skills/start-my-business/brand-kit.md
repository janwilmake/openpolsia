# Brand kit

A small, consistent identity: an icon and a logo you draw as SVG, four colors with checked contrast, a font stack, the favicon, an app icon and the link-preview image (og:image) as PNGs, and a brand page to share with a printer or a designer. The app "brand" (five files below: copy openpolsia.json and index.js exactly, change config.js; icon.svg and logo.svg are examples, yours to draw). It renders the PNGs once with env.BROWSER and keeps them in its files. No AI images here: everything is SVG and HTML you write (an app can make photos with env.AI, ai-in-apps.md).

Rules:

- Original work only: never copy or imitate another company's logo, mascot or trademark, and don't use a name or symbol the founder doesn't own. You can't check trademarks: tell the founder to search their country's trademark register before printing anything.
- Simple shapes: the icon must read at 16 pixels (a favicon): one or two shapes, at most two colors, no text smaller than the icon's half. Text in logo.svg uses the font stack, so it looks the same only where those fonts are; for print, the founder's designer turns the text into outlines.
- Text colors need a contrast of at least 4.5 to 1 (WCAG AA): the brand page shows each pair. Fix a "too low" pair before you show the founder.
- Only the founder's facts in the tagline and on the preview image: no claims, numbers or reviews they didn't give.
- Worker app: needs a saved card (`deployApp`'s paywall answer says how).
- A site just live has a screenshot link preview; with a card, offer a nicer one (the page's colors and font, a one-shape icon).

## 1. Ask, then draw

Ask in one message: the name as it should be written, a tagline (or none), the feeling (calm, bold, warm, technical, playful; or the landing page's design direction, landing-page.md), colors they already use, and whether they have a logo already (then save it: on their site, `writeFile` with fromUrl and its address; else `uploadFiles`; and only make what is missing). Propose two directions in one line each (shapes, colors); draw the one they pick.

Colors: `ink` (text), `paper` (background), `primary` (buttons, the icon), `accent` (one highlight). `paper` on `primary` is button text, so it needs the contrast too.

## 2. Build and check

1. Write the five files to apps/brand/: config.js, openpolsia.json and index.js from below, icon.svg (square, viewBox "0 0 64 64", no text, no outside links) and logo.svg (the icon left, the name right; viewBox about "0 0 320 64"). `deployApp` "brand".
2. `testApp` "/" (the brand page: every pair's contrast), "/og.png", "/icon.png" and "/icon-192.png" (each a 200 with image/png; the first time each takes a few seconds). `screenshotPage` app "brand" path "/" and path "/og-card": look at the icon, the logo and the preview card (on "/" the preview image may still be loading in a screenshot: "/og-card" is the card); fix what looks wrong (at most 3 rounds).
3. Show the founder the brand page (the preview's address). With their yes: `promoteApp` "brand".
4. Wire it into the website, with their yes: `writeFile` apps/site/favicon.svg with the icon's SVG, and in every page's `<head>` (the live brand app's address, from `listApps`; replace the og:image line):

```html
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="https://<brand app>/icon.png">
<meta property="og:image" content="https://<brand app>/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="<primary>">
```

Then the colors and the font as CSS variables in the site's style (`--ink`, `--paper`, `--primary`, `--accent`, `--font`) where they change only colors and type, `deployApp` "site", `testApp` (its seo list no longer misses og:image), `screenshotPage` desktop and phone, and `promoteApp` "site" with their yes. A redesign beyond colors and type is a bigger change: ask first.
5. Write the "Brand" document (`writeFile`): the name, tagline, the four colors with their hex codes, the font stack, how to use the logo (space around it, never stretched, the icon alone when small) and the brand page's address. End it with the line every app's config.js copies: `brand: { ink: "#…", paper: "#…", primary: "#…", accent: "#…", font: "…", logo: "https://<brand app>/logo.svg", fontUrl: "" }` (fontUrl: a web font's stylesheet, or "").

A change the founder asks for later (their ask is the yes to put it live): edit the files, `deployApp`, check, `promoteApp`. The PNGs are made again by themselves (each version has its own).

## apps/brand/config.js

```js
// The brand. Change it with the founder, then deployApp.
export default {
  name: "Acme",
  tagline: "", // only the founder's words; empty: none
  colors: { ink: "#1b1b1f", paper: "#fbfaf7", primary: "#2f5d50", accent: "#e8b04a" },
  font: "ui-rounded, 'SF Pro Rounded', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
};
```

## apps/brand/openpolsia.json

```json
{ "browser": true }
```

## apps/brand/index.js

```js
// The brand page (/), the SVGs as files, and PNGs rendered once per version
// with env.BROWSER and kept in env.FILES: /og.png (1200 x 630, link
// previews), /icon.png (512 x 512, phones) and /icon-192.png (an installable
// web app's small icon). /og-card shows the card's HTML.
import { serveFiles } from "./__openpolsia.js";
import config from "./config.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const HEX = /^#[0-9a-f]{6}$/i;
const PAIRS = [["ink", "paper", "Text"], ["paper", "primary", "Button text"], ["ink", "accent", "Text on the accent"]];

// WCAG 2 contrast of two #rrggbb colors, 1 to 21
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

async function file(request, name) {
  const res = await serveFiles(new Request(new URL("/" + name, request.url), { method: "GET" }));
  return res.ok ? res.text() : "";
}

// Only an SVG element, without scripts, event handlers or outside links
function cleanSvg(svg) {
  const s = String(svg).trim();
  if (!/^<svg[\s>]/i.test(s) || /<script|<foreignObject|\son\w+\s*=|(href|src)\s*=\s*["']?\s*(https?:|\/\/|javascript:|data:text)/i.test(s)) return "";
  return s;
}

function card(icon) {
  const c = config.colors;
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:1200px;height:630px;overflow:hidden}body{background:${c.paper};color:${c.ink};font-family:${config.font};display:flex;flex-direction:column;justify-content:center;padding:0 96px;box-sizing:border-box;border-bottom:24px solid ${c.primary}}
.i{width:120px;height:120px;margin-bottom:40px}.i svg{width:100%;height:100%}h1{font-size:88px;line-height:1.05;margin:0;letter-spacing:-1px}p{font-size:40px;margin:24px 0 0;max-width:960px}b{color:${c.accent}}</style></head>
<body><div class="i">${icon}</div><h1>${esc(config.name)}<b>.</b></h1>${config.tagline ? `<p>${esc(config.tagline)}</p>` : ""}</body></html>`;
}

const iconPage = (icon, px) => `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:${px}px;height:${px}px;background:${config.colors.paper}}svg{width:${px}px;height:${px}px;display:block}</style></head><body>${icon}</body></html>`;

// A PNG made once per content (its hash) and kept in env.FILES
async function png(env, name, html, width, height) {
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)))].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = `brand/${name}-${hash}.png`;
  const kept = env.FILES && (await env.FILES.get(key));
  if (kept) return new Response(kept.body, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
  const bytes = await env.BROWSER.screenshot({ html, width, height, type: "png" });
  if (env.FILES) await env.FILES.put(key, bytes, { httpMetadata: { contentType: "image/png" } });
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const bad = Object.entries(config.colors).filter(([, v]) => !HEX.test(v)).map(([k]) => k);
    if (bad.length) return new Response(`config.js: colors ${bad.join(", ")} must be like #2f5d50`, { status: 500 });
    const icon = cleanSvg(await file(request, "icon.svg"));
    if (url.pathname === "/og.png" || url.pathname === "/icon.png" || url.pathname === "/icon-192.png") {
      if (!icon) return new Response("icon.svg is missing or not a plain SVG", { status: 500 });
      try {
        if (url.pathname === "/og.png") return await png(env, "og", card(icon), 1200, 630);
        return url.pathname === "/icon.png" ? await png(env, "icon", iconPage(icon, 512), 512, 512) : await png(env, "icon192", iconPage(icon, 192), 192, 192);
      } catch (e) {
        console.error("render failed", String(e?.message || e));
        return new Response("The image couldn't be made right now.", { status: 503 });
      }
    }
    if (url.pathname === "/og-card") return new Response(card(icon), { headers: { "content-type": "text/html;charset=utf-8" } });
    if (url.pathname !== "/") return serveFiles(request);
    const c = config.colors;
    const logo = cleanSvg(await file(request, "logo.svg"));
    const swatches = Object.entries(c).map(([k, v]) => `<div class="sw"><div style="background:${v}"></div><b>${esc(k)}</b><br><code>${esc(v)}</code></div>`).join("");
    const pairs = PAIRS.map(([fg, bg, label]) => {
      const r = contrast(c[fg], c[bg]);
      return `<tr><td><span style="background:${c[bg]};color:${c[fg]};padding:.2em .6em;border-radius:4px">${esc(label)}</span></td><td>${esc(fg)} on ${esc(bg)}</td><td>${r.toFixed(2)} : 1</td><td>${r >= 4.5 ? "AA" : "<b>too low</b> (4.5 needed)"}</td></tr>`;
    }).join("");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(config.name)}: brand</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><style>body{font-family:${config.font};background:${c.paper};color:${c.ink};max-width:52em;margin:2em auto;padding:0 1em;line-height:1.5}
.logo svg{max-width:100%;height:72px}.icon svg{width:96px;height:96px}.sw{display:inline-block;width:9em;margin:0 1em 1em 0;vertical-align:top}.sw div{height:4em;border-radius:8px;border:1px solid #0002}td{padding:.3em .8em .3em 0}img{max-width:100%;border:1px solid #0002;border-radius:8px}</style></head>
<body><h1>${esc(config.name)}</h1>${config.tagline ? `<p>${esc(config.tagline)}</p>` : ""}
<h2>Logo</h2><div class="logo">${logo || "<p>logo.svg is missing.</p>"}</div><p><a href="/logo.svg" download>logo.svg</a></p>
<h2>Icon</h2><div class="icon">${icon || "<p>icon.svg is missing.</p>"}</div><p><a href="/icon.svg" download>icon.svg</a> &middot; <a href="/icon.png">icon.png (512)</a></p>
<h2>Colors</h2>${swatches}<table>${pairs}</table>
<h2>Type</h2><p style="font-size:1.6em;margin:.2em 0">The quick brown fox jumps over the lazy dog</p><p><code>${esc(config.font)}</code></p>
<h2>Link preview</h2><p><img src="/og.png" alt="The link preview image" width="600" height="315"></p></body></html>`;
    return new Response(html, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
  }
};
```

## apps/brand/icon.svg

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2f5d50"/><circle cx="32" cy="32" r="14" fill="#fbfaf7"/><circle cx="44" cy="20" r="6" fill="#e8b04a"/></svg>
```

## apps/brand/logo.svg

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 64"><rect width="64" height="64" rx="14" fill="#2f5d50"/><circle cx="32" cy="32" r="14" fill="#fbfaf7"/><circle cx="44" cy="20" r="6" fill="#e8b04a"/><text x="84" y="45" font-family="ui-rounded, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" font-size="38" font-weight="700" fill="#1b1b1f">Acme</text></svg>
```
