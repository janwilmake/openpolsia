// The repo pages on the brand's site, /repo/<slug>/... (see repos-host.ts):
// the list of repos, and per repo its folders (the repo page is the top
// one), files, commits. Laid out like a familiar code-hosting repo page, on
// white (light only), server-rendered, no third-party assets; icons are our own
// inline SVGs. Images and Raw links point to the raw host, never the site.
//
// Repo names, folders, file paths, file contents, commit messages and
// authors and the company name are untrusted: all of it goes through esc(),
// README and .md files through renderRepoMarkdown (repo-markdown.ts: no raw
// HTML, safe links). The page script only reads data-* attributes and ids it
// owns and writes with textContent / value (never innerHTML), and asks for
// confirmation inline (no confirm() / prompt()). The pages are served with a
// CSP that allows only the script carrying this response's nonce. A code
// file's page also loads the highlighter (public/repo-highlight.js.txt, from
// /repo/-/highlight.js, with the nonce): it colours the cells' text with
// text nodes and spans, in the browser; the server sends the same escaped
// lines either way.
// A page whose Markdown has a ```mermaid block (repo-markdown.ts
// MERMAID_MARK) also loads Mermaid (static/mermaid/, a Workers static asset
// served from /repo/-/ with its integrity and the nonce: never from a CDN)
// and public/repo-mermaid.js.txt, which draws each block as an <img> of
// its SVG. An .svg file is shown as an <img> too, from the raw host with
// ?as=image (rawFileResponse); never in the page itself.
import { FILES_REPO, REPO_PATH, bytesLabel, type HostCommit, type HostRepo, type HostRepoPage, type HostBlobPage, type HostEntry } from "../repos";
import { FOUNDER_LINK_DAYS, CUSTOMER_LINK_DAYS } from "./repos";
import { MD_RENDER_MAX, SVG_IMAGE_MAX, decodeText, encodePath, hasMermaid, inlineFile, isRasterImage, isSvg, renderRepoMarkdownCached, svgImageQuery } from "./repo-markdown";
import { escapeHtml } from "../../../platform/types";
import { brandOfHost } from "../../../platform/brand";
import { SITE_CHROME_CSS, siteFooter, siteHeader } from "../../../platform/pages/site-chrome";
import HIGHLIGHT_JS from "../../../../public/repo-highlight.js.txt";
import MERMAID_RUN_JS from "../../../../public/repo-mermaid.js.txt";

const esc = escapeHtml;

export interface ReposPageCtx {
  companyName: string;
  slug: string;
  /** The company's repos on the site: /repo/<slug> */
  base: string;
  /** The same as a URL, for clone addresses: https://firmkit.ai/repo/<slug> */
  cloneBase: string;
  /** Where files come from: the raw host's origin, and for a private repo
   *  the raw token query ("?t=..."; "" otherwise) */
  raw: { origin: string; query: string };
  /** This repo's actions (POST <api>/<action>); "" on the list */
  api: string;
  /** In the company (any role): private repos, Clone */
  member: boolean;
  /** An admin or the owner: the settings, Share */
  admin: boolean;
  /** The signed-in user's email, "" when signed out */
  email: string;
  /** The brand's site the page is on */
  site: { name: string; host: string };
  /** CSP nonce of this response */
  nonce: string;
  path: string;
  /** For tests: "now" for relative dates */
  now?: number;
}

// ---------- Small helpers ----------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayText = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;

/** "3 hours ago", "yesterday", "on Nov 3, 2025". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  const t = Date.parse(String(iso || ""));
  if (!t) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return plural(Math.floor(s / 60), "minute");
  if (s < 86400) return plural(Math.floor(s / 3600), "hour");
  if (s < 2 * 86400) return "yesterday";
  if (s < 30 * 86400) return plural(Math.floor(s / 86400), "day");
  return "on " + dayText(new Date(t));
}

function timeTag(iso: string | null | undefined, now?: number): string {
  if (!iso || !Date.parse(String(iso))) return "";
  const full = String(iso).slice(0, 16).replace("T", " ") + " UTC";
  return `<time datetime="${esc(iso)}" title="${esc(full)}">${esc(ago(iso, now))}</time>`;
}

const kb = (n: number) => (n < 1024 ? `${n} Bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** "12" and "files"; "5,000+" when the repo has more than the list; null while they are counted */
const fileCountOf = (r: HostRepo): [string, string] | null => (r.files === null ? null : r.filesCut ? [`${r.files.toLocaleString("en")}+`, "files"] : [String(r.files), r.files === 1 ? "file" : "files"]);
type Links = Pick<ReposPageCtx, "base" | "raw">;
const repoHref = (c: Links, name: string) => `${c.base}/${encodeURIComponent(name)}`;
const treeHref = (c: Links, repo: string, path: string) => (path ? `${repoHref(c, repo)}/tree/${encodePath(path)}` : repoHref(c, repo));
const blobHref = (c: Links, repo: string, path: string) => `${repoHref(c, repo)}/blob/${encodePath(path)}`;
const rawHref = (c: Links, repo: string, path: string) => `${c.raw.origin}/${encodeURIComponent(repo)}/raw/${encodePath(path)}${c.raw.query}`;
/** An SVG as a picture: the raw address with ?as=image (repo-markdown.ts) */
const svgImageHref = (c: Links, repo: string, path: string) => `${c.raw.origin}/${encodeURIComponent(repo)}/raw/${encodePath(path)}${svgImageQuery(c.raw.query)}`;
/** Where a repo's Markdown links and images go (repo-markdown.ts) */
const mdLinks = (c: Links, repo: string, dir: string) => ({ repo, dir, base: c.base, raw: c.raw.origin, rawQuery: c.raw.query });
const initial = (s: string) => esc((String(s || "?").trim()[0] || "?").toUpperCase());

// ---------- Icons (our own, 16x16) ----------

const svg = (body: string, cls = "") => `<svg class="ic${cls ? " " + cls : ""}" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">${body}</svg>`;
const S = `fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"`;
const ICON = {
  repo: svg(`<rect x="2.5" y="1.5" width="11" height="13" rx="1.5" ${S}/><path d="M5.5 1.5v13M8 5h3M8 7.5h3" ${S}/>`),
  folder: svg(`<path d="M1.5 3.5a1 1 0 0 1 1-1h3.6l1.4 1.6h6a1 1 0 0 1 1 1v7.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill="currentColor"/>`, "ic-folder"),
  file: svg(`<path d="M3.5 1.5h5.5l3.5 3.5v9a.5.5 0 0 1-.5.5h-8.5a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5z" ${S}/><path d="M9 1.5V5h3.5" ${S}/>`, "ic-file"),
  clock: svg(`<circle cx="8" cy="8" r="6.3" ${S}/><path d="M8 4.5V8l2.3 1.5" ${S}/>`),
  lock: svg(`<rect x="3" y="7" width="10" height="7.5" rx="1.2" ${S}/><path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" ${S}/>`),
  globe: svg(`<circle cx="8" cy="8" r="6.3" ${S}/><path d="M1.7 8h12.6M8 1.7c1.8 1.8 2.6 4 2.6 6.3S9.8 12.5 8 14.3C6.2 12.5 5.4 10.3 5.4 8S6.2 3.5 8 1.7z" ${S}/>`),
  book: svg(`<path d="M2 3c2-.8 4-.8 6 .6 2-1.4 4-1.4 6-.6v10c-2-.8-4-.8-6 .6-2-1.4-4-1.4-6-.6z" ${S}/><path d="M8 3.6v10" ${S}/>`),
  code: svg(`<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" ${S}/>`),
  caret: svg(`<path d="M4.5 6.5 8 10l3.5-3.5" ${S}/>`, "ic-caret"),
  history: svg(`<path d="M2.2 8a5.8 5.8 0 1 0 1.7-4.1M2 2.5v3h3" ${S}/><path d="M8 5v3.2l2 1.3" ${S}/>`),
  commit: svg(`<circle cx="8" cy="8" r="2.6" ${S}/><path d="M1 8h4.4M10.6 8H15" ${S}/>`),
  files: svg(`<path d="M4.5 1.5h5l3 3v8a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-10.5a.5.5 0 0 1 .5-.5z" ${S}/><path d="M2.5 4v10a.5.5 0 0 0 .5.5h7" ${S}/>`),
  terminal: svg(`<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" ${S}/><path d="M4.5 6l2 2-2 2M8.5 10.5h3" ${S}/>`)
};

// ---------- Styles (light only) ----------

const CSS = `
  :root { --fg: #1f2328; --muted: #59636e; --border: #d0d7de; --border-soft: #e4e8ec; --subtle: #f6f8fa; --link: #0969da; --green: #1f883d; --green-hover: #1a7f37; --danger: #cf222e; --hover: #f3f5f7; color-scheme: light; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  [hidden] { display: none !important; }
  html { background: #fff; }
  body { background: #fff; color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif; -webkit-text-size-adjust: 100%; }
  a { color: var(--link); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code, kbd, pre, .mono { font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; }
  .ic { display: inline-block; vertical-align: text-bottom; flex: none; color: var(--muted); }
  .ic-folder { color: #54aeff; }
  .container { max-width: 1012px; margin: 0 auto; padding: 0 16px; }
  .top { background: var(--subtle); border-bottom: 1px solid var(--border); }
  .top-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 16px; padding-bottom: 12px; flex-wrap: wrap; }
  .crumbs { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 18px; min-width: 0; overflow-wrap: anywhere; }
  .crumbs .sep { color: var(--muted); }
  .crumbs strong a { color: var(--fg); }
  .who { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 6px; flex: none; }
  .who form { display: inline; }
  .pill { display: inline-block; font-size: 12px; font-weight: 500; line-height: 18px; padding: 0 7px; border: 1px solid var(--border); border-radius: 2em; color: var(--muted); vertical-align: middle; white-space: nowrap; }
  .tabs { display: flex; gap: 8px; overflow-x: auto; }
  .tab { display: inline-flex; align-items: center; gap: 6px; padding: 8px 8px 9px; color: var(--fg); border-bottom: 2px solid transparent; white-space: nowrap; }
  .tab:hover { text-decoration: none; border-bottom-color: var(--border); }
  .tab.active { font-weight: 600; border-bottom-color: #e5734b; }
  .tab .count { font-size: 12px; background: rgba(175,184,193,.25); border-radius: 2em; padding: 0 6px; font-weight: 500; }
  main.container { padding-top: 24px; padding-bottom: 40px; }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 296px; gap: 24px; }
  @media (max-width: 767px) { .layout { grid-template-columns: minmax(0, 1fr); } }
  .toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
  .path { font-size: 16px; overflow-wrap: anywhere; min-width: 0; }
  .path a { font-weight: 600; }
  .path .sep { color: var(--muted); margin: 0 4px; }
  .path strong { font-weight: 600; }
  .branch { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; padding: 4px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--subtle); color: var(--fg); }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; background: var(--subtle); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 4px 12px; font: 500 14px/20px inherit; font-family: inherit; cursor: pointer; white-space: nowrap; }
  .btn:hover { background: #eef1f4; text-decoration: none; }
  .btn:disabled { opacity: .55; cursor: default; }
  .btn-sm { padding: 2px 10px; font-size: 12px; line-height: 18px; }
  .btn-primary { background: var(--green); border-color: rgba(31,35,40,.15); color: #fff; font-weight: 600; }
  .btn-primary:hover { background: var(--green-hover); }
  .btn-primary .ic { color: #fff; }
  .btn-danger { color: var(--danger); }
  .btn-danger:hover { background: var(--danger); border-color: var(--danger); color: #fff; }
  .link-btn { background: none; border: none; color: var(--link); font: inherit; cursor: pointer; padding: 0; }
  .link-btn:hover { text-decoration: underline; }
  .btn:focus-visible, .switch:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible, .link-btn:focus-visible { outline: 2px solid var(--link); outline-offset: 1px; }
  details.dd { position: relative; }
  details.dd > summary { list-style: none; }
  details.dd > summary::-webkit-details-marker { display: none; }
  .dd-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; width: 360px; max-width: calc(100vw - 32px); background: #fff; border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 8px 24px rgba(140,149,159,.25); padding: 16px; }
  .dd-title { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 8px; }
  .dd-sub { font-size: 12px; font-weight: 600; color: var(--fg); border-bottom: 2px solid #e5734b; display: inline-block; margin-bottom: 8px; }
  .input-group { display: flex; }
  .input-group input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--border); border-right: none; border-radius: 6px 0 0 6px; background: var(--subtle); color: var(--fg); font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .input-group .btn { border-radius: 0 6px 6px 0; }
  .dd-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
  .note { color: var(--muted); font-size: 12px; margin-top: 8px; }
  .error { color: var(--danger); font-size: 12px; margin-top: 8px; }
  .box { border: 1px solid var(--border); border-radius: 6px; background: #fff; }
  .box + .box, .box + .readme { margin-top: 16px; }
  .box-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 16px; background: var(--subtle); border-bottom: 1px solid var(--border); border-radius: 6px 6px 0 0; font-size: 14px; min-height: 48px; }
  .box-head:last-child { border-bottom: none; border-radius: 6px; }
  .commit-row { min-width: 0; }
  .commit-row .left { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .commit-row .msg { color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .commit-row .msg:hover { color: var(--link); }
  .commit-row .right { display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: 12px; flex: none; }
  .commit-row .right a { color: var(--fg); font-weight: 600; display: inline-flex; align-items: center; gap: 4px; }
  .author { font-weight: 600; white-space: nowrap; }
  .avatar { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 50%; background: #eaeef2; color: var(--muted); font-size: 11px; font-weight: 600; flex: none; }
  .sha { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--muted) !important; font-weight: 400 !important; }
  @media (max-width: 543px) { .commit-row .hide-sm { display: none; } }
  table.files { width: 100%; border-collapse: collapse; }
  table.files td { padding: 8px 16px; border-top: 1px solid var(--border-soft); vertical-align: middle; }
  table.files tr:first-child td { border-top: none; }
  table.files tr:hover td { background: var(--subtle); }
  table.files td.icon { width: 1%; padding-right: 0; }
  table.files td.name a { color: var(--fg); overflow-wrap: anywhere; }
  table.files td.name a:hover { color: var(--link); }
  .empty { padding: 32px 16px; text-align: center; color: var(--muted); }
  .empty h3 { color: var(--fg); font-size: 16px; margin-bottom: 4px; }
  .readme { margin-top: 16px; }
  .readme .box-head { justify-content: flex-start; gap: 8px; font-weight: 600; }
  .readme-name { color: inherit; }
  .md { padding: 24px 32px 32px; font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; }
  @media (max-width: 543px) { .md { padding: 16px; } }
  .md > :first-child { margin-top: 0 !important; }
  .md p, .md ul, .md ol, .md blockquote, .md pre, .md table { margin: 0 0 16px; }
  .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin: 24px 0 16px; font-weight: 600; line-height: 1.25; }
  .md h1 { font-size: 2em; padding-bottom: .3em; border-bottom: 1px solid var(--border-soft); }
  .md h2 { font-size: 1.5em; padding-bottom: .3em; border-bottom: 1px solid var(--border-soft); }
  .md h3 { font-size: 1.25em; } .md h4 { font-size: 1em; } .md h5 { font-size: .875em; } .md h6 { font-size: .85em; color: var(--muted); }
  .md ul, .md ol { padding-left: 2em; }
  .md li + li { margin-top: .25em; }
  .md li > ul, .md li > ol { margin: .25em 0 0; }
  .md li.task { list-style: none; margin-left: -1.4em; }
  .md code { padding: .2em .4em; background: rgba(175,184,193,.2); border-radius: 6px; font-size: 85%; }
  .md pre { padding: 16px; background: var(--subtle); border-radius: 6px; overflow: auto; line-height: 1.45; }
  .md pre code { padding: 0; background: none; font-size: 85%; white-space: pre; }
  .md blockquote { padding: 0 1em; color: var(--muted); border-left: .25em solid var(--border); }
  .md hr { height: .25em; margin: 24px 0; background: var(--border-soft); border: 0; }
  .md table { border-collapse: collapse; display: block; width: max-content; max-width: 100%; overflow: auto; }
  .md th, .md td { padding: 6px 13px; border: 1px solid var(--border); overflow-wrap: normal; }
  .md td code, .md th code { white-space: nowrap; }
  .md th { font-weight: 600; }
  .md tr:nth-child(2n) td { background: var(--subtle); }
  .md img { max-width: 100%; max-height: 480px; width: auto; height: auto; vertical-align: middle; }
  .md a.md-img { display: inline-block; }
  .md a:hover { text-decoration: underline; }
  .plain-readme { padding: 16px; white-space: pre-wrap; font-size: 12px; }
  .side-sec { padding-bottom: 24px; }
  .side-sec + .side-sec { border-top: 1px solid var(--border-soft); padding-top: 24px; }
  .side-h { font-size: 16px; font-weight: 600; margin-bottom: 12px; }
  .side-desc { margin-bottom: 12px; overflow-wrap: anywhere; }
  .side-desc code { background: rgba(175,184,193,.2); padding: .1em .35em; border-radius: 6px; }
  .side-list { list-style: none; }
  .side-list li { display: flex; align-items: center; gap: 8px; color: var(--muted); margin-top: 8px; }
  .side-list a { color: var(--muted); }
  .side-list a:hover { color: var(--link); }
  .side-list strong { color: var(--fg); }
  .setting { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 8px 0; }
  .setting strong { display: block; }
  .switch { flex: none; position: relative; width: 40px; height: 22px; margin-top: 2px; border-radius: 11px; border: 1px solid var(--border); background: #eaeef2; cursor: pointer; padding: 0; }
  .switch[aria-checked="true"] { background: var(--green); border-color: var(--green); }
  .switch:disabled { opacity: .6; cursor: default; }
  .switch-knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(31,35,40,.3); }
  .switch[aria-checked="true"] .switch-knob { transform: translateX(18px); }
  .confirm-box { border: 1px solid var(--border); border-radius: 6px; padding: 12px; margin: 4px 0 8px; background: #fff8f8; border-color: #ffcecb; font-size: 13px; }
  .confirm-box p + p { margin-top: 8px; }
  .confirm-box label { display: block; margin-top: 8px; font-weight: 600; font-size: 12px; }
  .confirm-box input { width: 100%; margin-top: 4px; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .confirm-actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
  .file-head .meta { color: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .file-head .right { display: flex; gap: 8px; align-items: center; }
  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .seg a { padding: 2px 10px; font-size: 12px; color: var(--fg); }
  .seg a + a { border-left: 1px solid var(--border); }
  .seg a.on { background: #fff; font-weight: 600; }
  .seg a:not(.on) { background: var(--subtle); }
  .code-view { overflow: auto; }
  .code-view table { border-collapse: collapse; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 20px; min-width: 100%; }
  .code-view td.ln { width: 1%; min-width: 50px; padding: 0 10px 0 16px; text-align: right; color: var(--muted); user-select: none; vertical-align: top; }
  .code-view td.ln::before { content: attr(data-n); }
  .code-view td.lc { padding: 0 16px 0 10px; white-space: pre; vertical-align: top; }
  .img-view { padding: 24px; text-align: center; background: repeating-conic-gradient(#f6f8fa 0% 25%, #fff 0% 50%) 50% / 16px 16px; border-radius: 0 0 6px 6px; }
  .img-view img { max-width: 100%; }
  .mermaid-figure { margin: 0 0 16px; text-align: center; }
  .mermaid-open { display: inline-block; max-width: 100%; padding: 0; border: 0; background: none; cursor: zoom-in; }
  .mermaid-open img { display: block; max-width: 100%; max-height: 480px; width: auto; height: auto; }
  .mermaid-note { margin: -8px 0 16px; font-size: 12px; color: var(--muted); }
  .mermaid-overlay { position: fixed; inset: 0; z-index: 100; overflow: auto; padding: 24px; background: rgba(255,255,255,.97); cursor: zoom-out; }
  .mermaid-overlay img { display: block; margin: auto; max-width: none; }
  .pdf-view iframe { display: block; width: 100%; height: 80vh; border: 0; }
  .media-view { padding: 24px; text-align: center; }
  .media-view video { max-width: 100%; max-height: 80vh; }
  .media-view audio { width: 100%; max-width: 560px; }
  .file-links { padding: 8px 16px 12px; text-align: center; color: var(--muted); }
  .page-h { font-size: 20px; font-weight: 400; margin-bottom: 16px; }
  .day { margin-bottom: 16px; }
  .day-h { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 400; color: var(--muted); margin-bottom: 8px; }
  ol.commits { list-style: none; }
  ol.commits li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 16px; border-top: 1px solid var(--border-soft); }
  ol.commits li:first-child { border-top: none; }
  .cm-msg { font-weight: 600; overflow-wrap: anywhere; }
  .cm-meta { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; margin-top: 4px; flex-wrap: wrap; }
  .sha-box { font-size: 12px; padding: 2px 8px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); flex: none; }
  ul.repo-list { list-style: none; border-top: 1px solid var(--border-soft); }
  ul.repo-list li { padding: 24px 0; border-bottom: 1px solid var(--border-soft); }
  .repo-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 4px; }
  .repo-title a { font-size: 20px; font-weight: 600; overflow-wrap: anywhere; }
  .repo-desc { color: var(--muted); margin-bottom: 8px; overflow-wrap: anywhere; }
  .repo-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 16px; color: var(--muted); font-size: 12px; }
  .repo-meta span { display: inline-flex; align-items: center; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
  .intro { color: var(--muted); margin-bottom: 16px; }
  .msg-page { padding: 48px 0; text-align: center; }
  .msg-page h1 { font-size: 24px; font-weight: 600; margin-bottom: 8px; }
  .msg-page p { color: var(--muted); }
`;

// ---------- Scripts (ES5) ----------

// Everyone: the Copy buttons; the Code menu closes on Escape or a click outside
const SCRIPT = String.raw`
(function() {
  function $(id) { return document.getElementById(id); }
  document.querySelectorAll('[data-copy]').forEach(function(b) {
    b.addEventListener('click', function() {
      var input = $(b.getAttribute('data-copy'));
      if (!input) return;
      var done = function() { b.textContent = 'Copied'; setTimeout(function() { b.textContent = 'Copy'; }, 1500); };
      if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(done, function() { input.select(); });
      else input.select();
    });
  });
  var menus = document.querySelectorAll('details.dd');
  document.addEventListener('click', function(e) {
    menus.forEach(function(d) { if (d.open && !d.contains(e.target)) d.open = false; });
  });
  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Escape') return;
    menus.forEach(function(d) { if (d.open) { d.open = false; var s = d.querySelector('summary'); if (s) s.focus(); } });
  });
})();
`;

// Only on repo pages for the company's people: the buttons call the site's
// /api/repo/<slug>/<repo>/<action> (the server checks the session, the role
// and the origin). Confirmations are boxes on the page, never browser dialogs.
const TEAM_SCRIPT = String.raw`
(function() {
  function $(id) { return document.getElementById(id); }
  var repo = document.body.getAttribute('data-repo');
  var api = document.body.getAttribute('data-api');
  if (!repo || !api) return;
  function post(action, body) {
    return fetch(api + '/' + action, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
    }).then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok, j: j }; }); });
  }
  var fail = function(j) { return (j && j.error) || 'Something went wrong, please try again.'; };
  function say(id, text, isError) {
    var el = $(id);
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
    el.className = isError ? 'error' : 'note';
  }
  function busy(btn, on, label) {
    if (on) { btn.setAttribute('data-label', btn.textContent); btn.textContent = label; btn.disabled = true; }
    else { btn.textContent = btn.getAttribute('data-label') || btn.textContent; btn.disabled = false; }
  }

  // Clone and Share, in the Code menu
  function showLink(text, msg, isError) {
    var box = $('link-out');
    if (!box) return;
    box.hidden = false;
    $('link-text').value = text || '';
    $('link-row').hidden = !text;
    say('link-note', msg, isError);
  }
  ['clone-link', 'share-link'].forEach(function(act) {
    var btn = document.querySelector('[data-act="' + act + '"]');
    if (!btn) return;
    btn.addEventListener('click', function() {
      busy(btn, true, 'Creating link…');
      post(act).then(function(res) {
        busy(btn, false);
        var j = res.j || {};
        if (!res.ok || j.error) { showLink('', fail(j), true); return; }
        var until = String(j.expiresAt || '').slice(0, 10);
        if (act === 'clone-link') showLink(j.command, 'Run this in a terminal to download the code. Read-only, works until ' + until + '.');
        else showLink(j.cloneUrl, 'Send this link to your customer. They download the code with: git clone <link>. It only allows reading and works until ' + until + '. Anyone with the link can read the code, so share it only with them; "Revoke all links" ends it.');
      }).catch(function() { busy(btn, false); showLink('', 'Network error, please try again.', true); });
    });
  });

  // A button that opens a confirmation box below it
  function opener(btn, boxId, onOpen) {
    var box = $(boxId);
    if (!btn || !box) return;
    btn.addEventListener('click', function() {
      box.hidden = !box.hidden;
      btn.setAttribute('aria-expanded', box.hidden ? 'false' : 'true');
      if (!box.hidden && onOpen) onOpen();
    });
    var cancel = box.querySelector('[data-cancel]');
    if (cancel) cancel.addEventListener('click', function() { box.hidden = true; btn.setAttribute('aria-expanded', 'false'); btn.focus(); });
  }

  // The Public switch: the box says what happens; the repo of all
  // documents needs its name typed (the server checks it too)
  var sw = document.querySelector('[data-act="public"]');
  var typed = $('public-name');
  var go = $('public-go');
  function sync() { if (go) go.disabled = !!typed && typed.value.trim() !== repo; }
  opener(sw, 'public-confirm', function() {
    say('public-error', '');
    if (typed) { typed.value = ''; typed.focus(); }
    sync();
  });
  if (typed) typed.addEventListener('input', sync);
  if (go && sw) go.addEventListener('click', function() {
    var body = { public: sw.getAttribute('aria-checked') !== 'true' };
    if (typed) body.confirmName = typed.value.trim();
    busy(go, true, 'Saving…');
    post('public', body).then(function(res) {
      if (!res.ok) { busy(go, false); sync(); say('public-error', fail(res.j), true); return; }
      location.reload();
    }).catch(function() { busy(go, false); sync(); say('public-error', 'Network error, please try again.', true); });
  });

  // Revoke all links
  var rv = $('revoke-open');
  var rgo = $('revoke-go');
  opener(rv, 'revoke-confirm', function() { say('revoke-note', ''); });
  if (rgo) rgo.addEventListener('click', function() {
    busy(rgo, true, 'Revoking…');
    post('revoke-links').then(function(res) {
      busy(rgo, false);
      $('revoke-confirm').hidden = true;
      var j = res.j || {};
      if (!res.ok || j.error) { say('revoke-note', fail(j), true); return; }
      say('revoke-note', j.revoked ? 'Revoked ' + j.revoked + ' link' + (j.revoked === 1 ? '' : 's') + '.' : 'There were no active links.');
    }).catch(function() { busy(rgo, false); say('revoke-note', 'Network error, please try again.', true); });
  });

  // Delete the repository: only with its name typed (the server checks it too)
  var del = $('delete-open');
  var dname = $('delete-name');
  var dgo = $('delete-go');
  function dsync() { if (dgo) dgo.disabled = !dname || dname.value.trim() !== repo; }
  opener(del, 'delete-confirm', function() {
    say('delete-error', '');
    if (dname) { dname.value = ''; dname.focus(); }
    dsync();
  });
  if (dname) dname.addEventListener('input', dsync);
  if (dgo) dgo.addEventListener('click', function() {
    busy(dgo, true, 'Deleting…');
    post('delete', { confirmName: dname ? dname.value.trim() : '' }).then(function(res) {
      if (!res.ok || (res.j && res.j.error)) { busy(dgo, false); dsync(); say('delete-error', fail(res.j), true); return; }
      location.href = document.body.getAttribute('data-list') || '/';
    }).catch(function() { busy(dgo, false); dsync(); say('delete-error', 'Network error, please try again.', true); });
  });
})();
`;

/** The same look elsewhere on the site (pages/provenance-page.ts) */
export const REPO_PAGE_CSS = CSS;

// ---------- The frame ----------

interface ShellOpts {
  /** The repo this page is about (header breadcrumb, tabs, owner script) */
  repo?: HostRepo;
  tab?: "code" | "commits" | "repos";
  commitCount?: string;
  /** Extra attributes for <body> */
  attrs?: string;
  /** A code view to colour: load the highlighter */
  highlight?: boolean;
}

function shell(ctx: ReposPageCtx | null, title: string, body: string, o: ShellOpts = {}): string {
  // Signed in: their address (the site's header has Dashboard); out: Sign in, back to this page
  const who = !ctx
    ? ""
    : ctx.email
      ? `<span>${esc(ctx.email)}</span>`
      : `<a href="${REPO_PATH}/-/sign-in?r=${esc(encodeURIComponent(ctx.path))}">Sign in</a>`;
  const r = o.repo;
  const crumbs = ctx
    ? `${ICON.repo}<a href="${esc(ctx.base)}">${esc(ctx.companyName)}</a>${r ? `<span class="sep">/</span><strong><a href="${esc(repoHref(ctx, r.name))}">${esc(r.name)}</a></strong>${pill(!!r.public)}` : ""}`
    : `${ICON.repo}<span>Repositories</span>`;
  const tabs = !ctx
    ? ""
    : r
      ? `<nav class="tabs container" aria-label="Repository"><a class="tab${o.tab === "code" ? " active" : ""}" href="${esc(repoHref(ctx, r.name))}"${o.tab === "code" ? ' aria-current="page"' : ""}>${ICON.code}Code</a>${r.virtual ? "" : `<a class="tab${o.tab === "commits" ? " active" : ""}" href="${esc(repoHref(ctx, r.name))}/commits"${o.tab === "commits" ? ' aria-current="page"' : ""}>${ICON.history}Commits${o.commitCount ? ` <span class="count">${esc(o.commitCount)}</span>` : ""}</a>`}</nav>`
      : `<nav class="tabs container" aria-label="Company"><a class="tab active" href="${esc(ctx.base)}" aria-current="page">${ICON.repo}Repositories</a></nav>`;
  const hl = ctx && o.highlight ? highlightAsset() : null;
  const scripts = ctx
    ? `<script nonce="${esc(ctx.nonce)}">${SCRIPT}${ctx.member && ctx.api && r && !r.virtual ? TEAM_SCRIPT : ""}</script>${hl ? `<script src="${hl.path}?v=${hl.version}" nonce="${esc(ctx.nonce)}" defer></script>` : ""}${hasMermaid(body) ? mermaidScripts(ctx.nonce) : ""}`
    : "";
  // The site's header and footer (site-chrome.ts), light like the page; a page without ctx names no site
  const brand = ctx ? brandOfHost(ctx.site.host) : null;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${CSS}${brand ? SITE_CHROME_CSS : ""}</style></head>
<body${o.attrs || ""}>
${brand ? siteHeader(brand, { signedIn: !!ctx?.email, light: true }) : ""}
<section class="top" aria-label="Repositories"><div class="container top-row"><nav class="crumbs" aria-label="Breadcrumb">${crumbs}</nav><div class="who">${who}</div></div>${tabs}</section>
<main class="container">${body}<p class="note">Read-only copies of the company&#39;s documents.</p></main>
${brand ? siteFooter(brand, { light: true, script: false }) : ""}
${scripts}</body></html>`;
}

function pill(isPublic: boolean): string {
  return `<span class="pill">${isPublic ? "Public" : "Private"}</span>`;
}

/** "the folder apps/x/ of Acme's documents" or "all of Acme's documents" */
const mirrorsText = (f: string, company: string) => (f ? `the folder <code>${esc(f)}/</code> of ${esc(company)}&#39;s documents` : `all of ${esc(company)}&#39;s documents`);

// ---------- The repo list ----------

/** `files`: the team's way to the files repo (files-repo.ts), first, with
 *  the company's count of documents and stored files when known */
export function reposListPageHTML(ctx: ReposPageCtx, repos: HostRepo[], files?: { count: number | null }): string {
  const team = ctx.member && files;
  // (an old real repo of that name: its address shows the team all files)
  if (team) repos = repos.filter((r) => r.name !== FILES_REPO);
  const filesRow = team
    ? `<li><div class="repo-title"><a href="${esc(repoHref(ctx, FILES_REPO))}">Files</a>${pill(false)}</div><p class="repo-desc">All of the company&#39;s files${files.count === null ? "" : ` &middot; ${plural(files.count, "file")}`}</p></li>`
    : "";
  const list = repos.length || filesRow
    ? `<ul class="repo-list">${filesRow}${repos
        .map(
          (r) =>
            `<li><div class="repo-title"><a href="${esc(repoHref(ctx, r.name))}">${esc(r.name)}</a>${pill(!!r.public)}</div><p class="repo-desc">Mirrors ${r.folder ? `<code>${esc(r.folder)}/</code>` : "all documents"}${fileCountOf(r) ? ` &middot; ${fileCountOf(r)!.join(" ")}` : ""}</p><div class="repo-meta">${
              r.last_commit
                ? `<span>${ICON.commit}${esc(r.last_message || "")}</span><span>Updated ${timeTag(r.last_commit_at, ctx.now)}</span>`
                : `<span>No commits yet</span>`
            }</div></li>`
        )
        .join("")}</ul>`
    : `<div class="box"><div class="empty"><h3>${ctx.member ? "No repositories yet" : "No public repositories"}</h3></div></div>`;
  const intro = ctx.member
    ? `<p class="intro">Visitors see only the public ones.</p>`
    : `<p class="intro">Code of ${esc(ctx.companyName)}, read-only.</p>`;
  return shell(ctx, `${ctx.companyName} · Repositories`, intro + list, { tab: "repos" });
}

// ---------- A repo: folders ----------

/** "100+" when the history has more than was read. */
function commitCount(commits: HostCommit[] | null, more: boolean): string {
  return commits ? `${commits.length}${more ? "+" : ""}` : "";
}

function codeMenu(ctx: ReposPageCtx, r: HostRepo): string {
  let inner: string;
  if (!r.last_commit) inner = `<p class="note">Nothing to clone yet: this repository has no commits.</p>`;
  else if (r.public) {
    inner = `<div class="dd-sub">HTTPS</div><div class="input-group"><input id="clone-cmd" readonly value="${esc(`git clone ${ctx.cloneBase}/${r.name}.git`)}" aria-label="Clone command"><button type="button" class="btn btn-sm" data-copy="clone-cmd">Copy</button></div><p class="note">Read-only. Anyone can clone this repository with this address; it doesn&#39;t expire.</p>`;
  } else if (ctx.member) {
    const share = ctx.admin ? `<button type="button" class="btn btn-sm" data-act="share-link">Share a read-only link</button>` : "";
    const note = ctx.admin
      ? `Clone makes a read-only command for you (${FOUNDER_LINK_DAYS} days). Share makes a read-only link for a customer (${CUSTOMER_LINK_DAYS} days). Both are shown only once.`
      : `Clone makes a read-only command for you (${FOUNDER_LINK_DAYS} days), shown only once.`;
    inner = `<p class="note">Private: only the company&#39;s team can see this repository.</p><div class="dd-actions"><button type="button" class="btn btn-sm" data-act="clone-link">Clone</button>${share}</div><p class="note">${note}</p><div id="link-out" hidden><div class="input-group" id="link-row"><input id="link-text" readonly aria-label="Link"><button type="button" class="btn btn-sm" data-copy="link-text">Copy</button></div><div id="link-note" class="note"></div></div>`;
  } else inner = `<p class="note">This repository is private.</p>`;
  return `<details class="dd"><summary class="btn btn-primary">${ICON.code}Code${ICON.caret}</summary><div class="dd-menu"><div class="dd-title">${ICON.terminal}Clone</div>${inner}</div></details>`;
}

function commitRow(c: Links, r: HostRepo, commits: HostCommit[] | null, more: boolean, now?: number): string {
  if (!r.last_commit) return "";
  const author = commits?.[0]?.author || "";
  const href = `${repoHref(c, r.name)}/commits`;
  const count = commitCount(commits, more);
  return `<div class="box-head commit-row"><div class="left">${author ? `<span class="avatar" aria-hidden="true">${initial(author)}</span><span class="author hide-sm">${esc(author)}</span>` : ""}<a class="msg" href="${esc(href)}" title="${esc(r.last_message || "")}">${esc(r.last_message || "")}</a></div><div class="right"><a class="sha hide-sm" href="${esc(href)}">${esc(String(r.last_commit).slice(0, 7))}</a><span class="hide-sm">&middot; ${timeTag(r.last_commit_at, now)}</span><a href="${esc(href)}">${ICON.history}${count ? `${esc(count)} ${count === "1" ? "Commit" : "Commits"}` : "History"}</a></div></div>`;
}

function pathCrumbs(c: Links, repo: string, path: string): string {
  const parts = path ? path.split("/") : [];
  let acc = "";
  const out = [`<a href="${esc(repoHref(c, repo))}">${esc(repo)}</a>`];
  parts.forEach((p, i) => {
    acc = acc ? acc + "/" + p : p;
    out.push(i === parts.length - 1 ? `<strong>${esc(p)}</strong>` : `<a href="${esc(treeHref(c, repo, acc))}">${esc(p)}</a>`);
  });
  return `<nav class="path" aria-label="Path">${out.join('<span class="sep">/</span>')}</nav>`;
}

/** The files repo: the real repo that mirrors a folder */
const repoLink = (c: Links, repo: string) => `<a class="pill" href="${esc(repoHref(c, repo))}">repo →</a>`;

function fileTable(c: Links, r: HostRepo, path: string, entries: HostEntry[], total: number): string {
  const rows: string[] = [];
  if (path) {
    const up = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    rows.push(`<tr><td class="icon">${ICON.folder}</td><td class="name"><a href="${esc(treeHref(c, r.name, up))}" aria-label="Parent folder">..</a></td></tr>`);
  }
  for (const e of entries) {
    const p = path ? `${path}/${e.name}` : e.name;
    // A name with control characters is a valid Git path, but no page has an
    // address for it (repoUrlPath refuses them): listed without a link
    const linked = !/[\0-\x1f\x7f]/.test(e.name);
    const label = linked ? `<a href="${esc(e.dir ? treeHref(c, r.name, p) : blobHref(c, r.name, p))}">${esc(e.name)}</a>` : `<span title="This name can&#39;t be opened here; clone the repository">${esc(e.name)}</span>`;
    rows.push(`<tr><td class="icon">${e.dir ? ICON.folder : ICON.file}</td><td class="name">${label}${e.repo ? " " + repoLink(c, e.repo) : ""}</td></tr>`);
  }
  if (total > entries.length) rows.push(`<tr><td></td><td class="name"><span class="note">and ${total - entries.length} more${r.virtual ? "" : "; clone the repository to see everything"}</span></td></tr>`);
  return `<table class="files"><tbody>${rows.join("")}</tbody></table>`;
}

function readmeBox(c: Links, r: HostRepo, readme: NonNullable<HostRepoPage["readme"]>): string {
  const name = readme.path.split("/").pop() || "README";
  const dir = readme.path.includes("/") ? readme.path.slice(0, readme.path.lastIndexOf("/")) : "";
  let content: string;
  const open = `<a href="${esc(blobHref(c, r.name, readme.path))}">Open it</a>`;
  if (readme.text === null) {
    const why =
      readme.problem === "large"
        ? `${esc(name)} is too large to show here (${esc(kb(readme.size))}). ${open}.`
        : readme.problem === "binary"
          ? `${esc(name)} isn&#39;t a text file. ${open}.`
          : `${esc(name)} couldn&#39;t be loaded right now. Please try again in a moment.`;
    content = `<div class="empty"><p>${why}</p></div>`;
  } else if (/\.(md|markdown)$/i.test(name) && readme.text.length <= MD_RENDER_MAX) {
    content = `<article class="md">${renderRepoMarkdownCached(readme.sha, readme.text, mdLinks(c, r.name, dir))}</article>`;
  } else content = `<pre class="plain-readme">${esc(readme.text)}</pre>`;
  return `<section class="box readme" id="readme" aria-label="README"><div class="box-head">${ICON.book}<a href="${esc(blobHref(c, r.name, readme.path))}" class="readme-name">${esc(name)}</a></div>${content}</section>`;
}

function aboutSidebar(ctx: ReposPageCtx, page: HostRepoPage): string {
  const r = page.repo;
  const count = commitCount(page.commits, page.commitsMore);
  const files = fileCountOf(r);
  const about = `<section class="side-sec"><h2 class="side-h">About</h2><p class="side-desc">Mirrors ${mirrorsText(r.folder, ctx.companyName)}.</p><ul class="side-list">
<li>${ICON.clock}${r.last_commit ? `<span>Updated ${timeTag(r.last_commit_at, ctx.now)}</span>` : "No commits yet"}</li>
${files ? `<li>${ICON.files}<span><strong>${files[0]}</strong> ${files[1]}</span></li>` : ""}
<li>${r.public ? ICON.globe : ICON.lock}<span>${r.public ? "Public: anyone can see and clone it" : "Private: only the company&#39;s team sees it"}</span></li>
${r.last_commit ? `<li>${ICON.history}<a href="${esc(repoHref(ctx, r.name))}/commits"><strong>${esc(count || "")}</strong> ${count === "1" ? "commit" : "commits"}</a></li>` : ""}
</ul></section>`;
  if (!ctx.admin) return `<aside class="side">${about}</aside>`;
  const name = esc(r.name);
  const goingPublic = !r.public;
  const publicWarning = `Anyone can then see its page and clone it without a link: the whole Git history, including files that were deleted or changed since, not only the current files. Every later commit is public as soon as it is made. Switching it back to private stops new clones, but copies already made stay out there.`;
  const confirmPublic = goingPublic
    ? `<p><strong>Make ${name} public?</strong></p><p>${esc(publicWarning)}</p>${
        r.folder
          ? ""
          : `<p>This repository holds <strong>all</strong> of the company&#39;s documents (not one folder): everything you or the AI saved, now and later.</p><label for="public-name">Type <code>${name}</code> to make it public</label><input id="public-name" autocomplete="off" autocapitalize="off" spellcheck="false">`
      }`
    : `<p><strong>Make ${name} private?</strong></p><p>Its public address stops working at once. Copies already made stay out there.</p>`;
  const settings = `<section class="side-sec"><h2 class="side-h">Settings</h2>
<div class="setting"><div><strong>Public</strong><div class="note">${
    r.public
      ? "Anyone can see this page and clone the code with its whole history. Every new commit is public at once."
      : r.folder
        ? "Off: only the company&#39;s team sees this repository. Turn on to let anyone see it and clone it, with its whole history, without a link."
        : "Off: only the company&#39;s team sees this repository. It holds all of the company&#39;s documents: making it public publishes all of them, with their whole history."
  }</div></div><button type="button" class="switch" role="switch" aria-checked="${r.public ? "true" : "false"}" aria-label="Public" aria-expanded="false" aria-controls="public-confirm" data-act="public"><span class="switch-knob"></span></button></div>
<div class="confirm-box" id="public-confirm" hidden>${confirmPublic}<div class="confirm-actions"><button type="button" class="btn btn-sm btn-danger" id="public-go">${goingPublic ? "Make public" : "Make private"}</button><button type="button" class="btn btn-sm" data-cancel>Cancel</button></div><div id="public-error" class="error" hidden></div></div>
<div class="setting"><div><strong>Clone links</strong><div class="note">Revoke ends every clone link made for you or a customer.${r.public ? " The public address keeps working." : ""}</div></div><button type="button" class="btn btn-sm" id="revoke-open" data-act="revoke-links" aria-expanded="false" aria-controls="revoke-confirm">Revoke all links</button></div>
<div class="confirm-box" id="revoke-confirm" hidden><p><strong>Revoke all clone links for ${name}?</strong></p><p>Everyone who has one (you and customers) loses access.</p><div class="confirm-actions"><button type="button" class="btn btn-sm btn-danger" id="revoke-go">Revoke all links</button><button type="button" class="btn btn-sm" data-cancel>Cancel</button></div></div>
<div id="revoke-note" class="note" hidden></div>
<div class="setting"><div><strong>Delete repository</strong><div class="note">Deletes the repository and its whole history for good. Your documents stay.</div></div><button type="button" class="btn btn-sm btn-danger" id="delete-open" aria-expanded="false" aria-controls="delete-confirm">Delete</button></div>
<div class="confirm-box" id="delete-confirm" hidden><p><strong>Delete ${name}?</strong></p><p>Its whole Git history is deleted for good, and every clone link${r.public ? " and its public address" : ""} stops working at once. Copies people already cloned stay out there. Your documents aren&#39;t touched.</p><label for="delete-name">Type <code>${name}</code> to delete it</label><input id="delete-name" autocomplete="off" autocapitalize="off" spellcheck="false"><div class="confirm-actions"><button type="button" class="btn btn-sm btn-danger" id="delete-go" disabled>Delete this repository</button><button type="button" class="btn btn-sm" data-cancel>Cancel</button></div><div id="delete-error" class="error" hidden></div></div>
</section>`;
  return `<aside class="side">${about}${settings}</aside>`;
}

const repoAttrs = (ctx: ReposPageCtx, r: HostRepo) =>
  ` data-repo="${esc(r.name)}"${ctx.member && ctx.api && !r.virtual ? ` data-api="${esc(ctx.api)}"` : ""} data-list="${esc(ctx.base)}"${r.folder ? "" : ' data-all-docs="1"'}`;

/** The repo page's line for the team: the company files under its folder
 *  that git doesn't hold (repos.ts filesNotInRepo), to the Files page there */
function filesOnlyLine(ctx: ReposPageCtx, r: HostRepo, n: NonNullable<HostRepoPage["inFilesOnly"]>): string {
  const folder = r.folder.replace(/^\/+|\/+$/g, "");
  const href = treeHref(ctx, FILES_REPO, folder);
  if (n.unchecked) return `<p class="note"><a href="${esc(href)}">${esc(n.unchecked.toLocaleString("en"))} more files</a> weren&#39;t checked for what stays in Files only, not in git.</p>`;
  const count = `${n.more ? "More than " : ""}${n.files.toLocaleString("en")} ${n.files === 1 && !n.more ? "file" : "files"}`;
  return `<p class="note"><a href="${esc(href)}">${esc(count)} (${esc(bytesLabel(n.bytes))})</a> ${n.files === 1 && !n.more ? "stays" : "stay"} in Files only, not in git.</p>`;
}

/** A folder of a repo; the top folder (path "") is the repo page, with the About sidebar. */
export function repoTreePageHTML(ctx: ReposPageCtx, page: HostRepoPage): string {
  const r = page.repo;
  const top = !page.path;
  // The files repo (files-repo.ts): no Git, so no branch, Code menu, commits or settings
  const v = !!r.virtual;
  const start = v ? `<span class="branch">${ICON.files}${esc(plural(r.files ?? 0, "file"))}</span>` : `<span class="branch">${ICON.commit}main</span>`;
  const toolbar = `<div class="toolbar">${top ? start : pathCrumbs(ctx, r.name, page.path)}${v ? (page.folderRepo ? repoLink(ctx, page.folderRepo) : "") : codeMenu(ctx, r)}</div>`;
  const box = !r.last_commit && !v
    ? `<div class="box"><div class="empty"><h3>This repository is empty</h3><p>Nothing is committed yet.</p></div></div>`
    : `<div class="box">${v ? "" : commitRow(ctx, r, page.commits, page.commitsMore, ctx.now)}${page.entries.length ? fileTable(ctx, r, page.path, page.entries, page.entryTotal) : `<div class="empty"><p>No files.</p></div>`}</div>`;
  const cut = v && page.filesMore !== undefined ? `<p class="note">and ${page.filesMore === null ? "" : esc(page.filesMore.toLocaleString("en")) + " "}more files, not listed here</p>` : "";
  const main = `<div class="main-col">${toolbar}${box}${cut}${!v && top && page.inFilesOnly ? filesOnlyLine(ctx, r, page.inFilesOnly) : ""}${page.readme ? readmeBox(ctx, r, page.readme) : ""}</div>`;
  const body = top && !v ? `<div class="layout">${main}${aboutSidebar(ctx, page)}</div>` : main;
  const title = top ? `${r.name} · ${ctx.companyName}` : `${r.name}/${page.path} · ${ctx.companyName}`;
  return shell(ctx, title, body, { repo: r, tab: "code", commitCount: commitCount(page.commits, page.commitsMore), attrs: repoAttrs(ctx, r) });
}

// ---------- A repo: one file ----------

/** The code files coloured in the browser: extension -> Prism's language
 *  (those in public/repo-highlight.js.txt); other files stay plain text */
const HIGHLIGHT_LANGS: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "json", webmanifest: "json",
  html: "markup", htm: "markup", xml: "markup", svg: "markup",
  css: "css", md: "markdown", markdown: "markdown", py: "python",
  sh: "bash", bash: "bash", zsh: "bash", sql: "sql", yml: "yaml", yaml: "yaml", toml: "toml"
};
/** Larger files stay plain (tokenizing them would hold up the page) */
export const HIGHLIGHT_MAX = 200_000;
/** The language a file is coloured as, or null */
export function highlightLang(name: string, text: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() || "";
  return text.length <= HIGHLIGHT_MAX && Object.hasOwn(HIGHLIGHT_LANGS, ext) ? HIGHLIGHT_LANGS[ext] : null;
}
export const HIGHLIGHT_PATH = "/repo/-/highlight.js";
/** A short hash of a script, for its ?v= */
function versionOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}
let highlightVersion = "";
/** The highlighter as served on the site: /repo/-/highlight.js?v=<its hash> */
export function highlightAsset(): { path: string; version: string; body: string } {
  if (!highlightVersion) highlightVersion = versionOf(HIGHLIGHT_JS);
  return { path: HIGHLIGHT_PATH, version: highlightVersion, body: HIGHLIGHT_JS };
}

/** Mermaid's browser build, as vendored in static/mermaid/ (node
 *  scripts/vendor-mermaid.mjs <version>; check repo-diagrams compares the
 *  file with this integrity): a Workers static asset (wrangler.json
 *  "assets", the ASSETS binding), not in the Worker's code */
export const MERMAID = { version: "12.4.1", integrity: "sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO" };
/** Where the site serves it (immutable: the version is in the name), and its file in the assets */
export const MERMAID_PATH = `/repo/-/mermaid-${MERMAID.version}.min.js`;
export const MERMAID_ASSET = `/mermaid/mermaid-${MERMAID.version}.min.js`;
/** What draws the diagrams with it (public/repo-mermaid.js.txt) */
export const MERMAID_RUN_PATH = "/repo/-/diagrams.js";
let mermaidRunVersion = "";
export function mermaidRunAsset(): { path: string; version: string; body: string } {
  if (!mermaidRunVersion) mermaidRunVersion = versionOf(MERMAID_RUN_JS);
  return { path: MERMAID_RUN_PATH, version: mermaidRunVersion, body: MERMAID_RUN_JS };
}
/** Mermaid, then what draws with it: both with the nonce, deferred (in this order) */
function mermaidScripts(nonce: string): string {
  const run = mermaidRunAsset();
  return `<script src="${MERMAID_PATH}" integrity="${MERMAID.integrity}" nonce="${esc(nonce)}" defer></script><script src="${run.path}?v=${run.version}" nonce="${esc(nonce)}" defer></script>`;
}

/** Lines shown on a file page; the rest is behind "Raw". */
export const MAX_CODE_LINES = 5000;

function codeLines(text: string, raw: string, lang: string | null = null): string {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const shown = lines.slice(0, MAX_CODE_LINES);
  const more =
    lines.length > shown.length
      ? `<div class="empty"><p>Showing the first ${MAX_CODE_LINES.toLocaleString("en")} of ${lines.length.toLocaleString("en")} lines. <a href="${esc(raw)}">View raw</a> for the whole file.</p></div>`
      : "";
  return `<div class="code-view${lang ? ` language-${lang}" data-lang="${lang}` : ""}"><table><tbody>${shown.map((l, i) => `<tr><td class="ln" data-n="${i + 1}"></td><td class="lc">${esc(l)}</td></tr>`).join("")}</tbody></table></div>${more}`;
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** One file: text with line numbers, Markdown rendered (or its code with
 *  `plain`), an image inline, or "binary file". */
/** `embed`: where a PDF frame or a player loads the file from, when not the
 *  Raw link (the files repo: the raw host with this file's token) */
export function repoBlobPageHTML(ctx: ReposPageCtx, page: HostBlobPage, opts: { plain?: boolean; embed?: string } = {}): string {
  const r = page.repo;
  const name = page.path.split("/").pop() || page.path;
  const dir = page.path.includes("/") ? page.path.slice(0, page.path.lastIndexOf("/")) : "";
  const raw = rawHref(ctx, r.name, page.path);
  const isMd = /\.(md|markdown)$/i.test(name);
  let meta = esc(kb(page.size));
  let view: string;
  let seg = "";
  let lang: string | null = null;
  if (page.unavailable) view = `<div class="empty"><p>This file can&#39;t be read right now. Please try again in a moment.</p></div>`;
  else if (isRasterImage(name)) view = `<div class="img-view"><img src="${esc(raw)}" alt="${esc(name)}"></div>`;
  else if (isSvg(name) && !opts.plain && page.size <= SVG_IMAGE_MAX) {
    // A picture, only ever as an <img> from the raw host (rawFileResponse:
    // image/svg+xml with ?as=image, under a sandbox CSP); Code shows its source
    const self = blobHref(ctx, r.name, page.path);
    seg = `<span class="seg"><a href="${esc(self)}" class="on" aria-current="true">Preview</a><a href="${esc(self)}?plain=1">Code</a></span>`;
    view = `<div class="img-view"><img src="${esc(svgImageHref(ctx, r.name, page.path))}" alt="${esc(name)}"></div>`;
  }
  else if (inlineFile(name)) {
    // A PDF in a frame, audio and video in the browser's player; the link
    // below for phones that show no PDF in a page
    const kind = inlineFile(name)!.kind;
    const src = esc(opts.embed || raw);
    view =
      kind === "pdf"
        ? `<div class="pdf-view"><iframe src="${src}" title="${esc(name)}" referrerpolicy="no-referrer"></iframe></div>`
        : `<div class="media-view"><${kind} src="${src}" controls${kind === "video" ? " playsinline" : ""} preload="metadata"></${kind}></div>`;
    view += `<p class="file-links"><a href="${esc(raw)}"${kind === "pdf" ? ' target="_blank" rel="noopener">Open PDF' : ">Download"}</a> &middot; ${esc(kb(page.size))}</p>`;
  }
  else if (page.content === null && page.download) view = `<div class="empty"><p><a href="${esc(raw)}">Download</a> &middot; ${esc(kb(page.size))}</p></div>`;
  else if (page.content === null) view = `<div class="empty"><p>This file is too large to show (${esc(kb(page.size))}). <a href="${esc(raw)}">View raw</a></p></div>`;
  else {
    const text = decodeText(fromBase64(page.content));
    if (text === null) view = `<div class="empty"><p>Binary file, ${esc(kb(page.size))}. <a href="${esc(raw)}">Download</a></p></div>`;
    else {
      const n = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
      meta = `${n} ${n === 1 ? "line" : "lines"} &middot; ${esc(kb(page.size))}`;
      // Markdown is rendered up to MD_RENDER_MAX; longer files are shown as code
      const renders = isMd && text.length <= MD_RENDER_MAX;
      if (isSvg(name) && page.size <= SVG_IMAGE_MAX) {
        const self = blobHref(ctx, r.name, page.path);
        seg = `<span class="seg"><a href="${esc(self)}">Preview</a><a href="${esc(self)}?plain=1" class="on" aria-current="true">Code</a></span>`;
      } else if (renders) {
        const self = blobHref(ctx, r.name, page.path);
        seg = `<span class="seg"><a href="${esc(self)}"${opts.plain ? "" : ' class="on" aria-current="true"'}>Preview</a><a href="${esc(self)}?plain=1"${opts.plain ? ' class="on" aria-current="true"' : ""}>Code</a></span>`;
      }
      if (renders && !opts.plain) view = `<article class="md">${renderRepoMarkdownCached(page.sha, text, mdLinks(ctx, r.name, dir))}</article>`;
      else {
        lang = highlightLang(name, text);
        view = codeLines(text, raw, lang);
      }
    }
  }
  const head = `<div class="box-head file-head"><span class="meta">${meta}</span><span class="right">${seg}<a class="btn btn-sm" href="${esc(raw)}">Raw</a></span></div>`;
  const body = `<div class="toolbar">${pathCrumbs(ctx, r.name, page.path)}</div><div class="box">${head}${view}</div>`;
  return shell(ctx, `${r.name}/${page.path} · ${ctx.companyName}`, body, { repo: r, tab: "code", attrs: repoAttrs(ctx, r), highlight: !!lang });
}

// ---------- A repo: commits ----------

export function repoCommitsPageHTML(ctx: ReposPageCtx, data: { repo: HostRepo; commits: HostCommit[] | null; commitsMore: boolean }): string {
  const r = data.repo;
  let list: string;
  if (data.commits === null) list = `<div class="box"><div class="empty"><p>The history can&#39;t be read right now. Please try again in a moment.</p></div></div>`;
  else if (!data.commits.length) list = `<div class="box"><div class="empty"><h3>No commits yet</h3></div></div>`;
  else {
    const days: { day: string; items: HostCommit[] }[] = [];
    for (const c of data.commits) {
      const t = Date.parse(c.at);
      const day = t ? dayText(new Date(t)) : "Unknown date";
      if (days.length && days[days.length - 1].day === day) days[days.length - 1].items.push(c);
      else days.push({ day, items: [c] });
    }
    list = days
      .map(
        (d) =>
          `<section class="day"><h2 class="day-h">${ICON.commit}Commits on ${esc(d.day)}</h2><div class="box"><ol class="commits">${d.items
            .map(
              (c) =>
                `<li id="c-${esc(c.commit.slice(0, 12))}"><div><div class="cm-msg">${esc(c.message)}</div><div class="cm-meta">${c.author ? `<span class="avatar" aria-hidden="true">${initial(c.author)}</span><span class="author">${esc(c.author)}</span> committed` : "Committed"} ${timeTag(c.at, ctx.now)}</div></div><code class="sha-box" title="${esc(c.commit)}">${esc(c.commit.slice(0, 7))}</code></li>`
            )
            .join("")}</ol></div></section>`
      )
      .join("");
    if (data.commitsMore) list += `<p class="note">Showing the latest ${data.commits.length} commits. Clone the repository for the whole history.</p>`;
  }
  const body = `<h1 class="page-h">Commits</h1>${list}`;
  return shell(ctx, `Commits · ${r.name} · ${ctx.companyName}`, body, { repo: r, tab: "commits", commitCount: commitCount(data.commits, data.commitsMore), attrs: repoAttrs(ctx, r) });
}

/** A short page: not found, sign in again, ... (no script). */
export function reposMessagePageHTML(title: string, text: string, link?: { href: string; label: string }): string {
  return shell(null, title, `<div class="msg-page"><h1>${esc(title)}</h1><p>${esc(text)}</p>${link ? `<p class="note"><a href="${esc(link.href)}">${esc(link.label)}</a></p>` : ""}</div>`);
}
