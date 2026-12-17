// Instructions on a one-time secret link's page (uploadSecretLink
// instructions, mcp-secret.ts): short markdown the founder's AI wrote to help
// them get the key, e.g. "1. Open [App Store Connect](https://...) 2. ...".
//
// The AI may have read prompt-injected text, and this is a page where people
// paste secrets, so only a tiny subset is rendered, here, with no library and
// no raw HTML: paragraphs, line breaks, numbered and bulleted lists, **bold**,
// `code` and [text](https://...) links. Everything else is escaped text.
// Links: https only, no userinfo, opened in a new tab without a referrer, and
// shown with their host name, so the founder sees where a link goes. No
// images, forms or scripts; headings are plain bold body text. The page wraps
// the result in a box marked "From your AI:" (pages/mcp-secret.ts).

import { escapeHtml } from "../../platform/types";

/** The most characters instructions may have (the tool refuses more) */
export const MAX_INSTRUCTIONS = 2000;

// Characters that hide or reorder text (controls, bidi overrides, zero-width
// and variation selectors, tag characters): a link's host must read as it is
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;

/** The text as stored: line ends as \n, tabs as spaces, hidden characters
 *  out, at most one empty line in a row, trimmed. */
export function cleanInstructions(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(HIDDEN, "")
    .replace(/\n[ ]*\n(?:[ ]*\n)+/g, "\n\n")
    .trim();
}

/** Why instructions can't be used, or null */
export function instructionsError(raw: unknown): string | null {
  if (typeof raw !== "string") return "instructions: text (markdown).";
  if (raw.length > MAX_INSTRUCTIONS) return `instructions: at most ${MAX_INSTRUCTIONS} characters (${raw.length} given). Keep the link to the page where the key is made, the steps and what to paste.`;
  return null;
}

/** A link the page may show: https, a host, no userinfo, nothing hidden. */
export function safeLink(raw: string): { href: string; host: string } | null {
  // The literal scheme and no spaces, backslashes or quotes: what the URL
  // parser would "fix" (https:\\host, https:/host) isn't taken
  if (!/^https:\/\/[^\s\\"'<>`]+$/i.test(raw)) return null;
  // Userinfo, also an empty one (https://@host, https://a:@host)
  const authority = raw.slice("https://".length).split(/[/?#]/)[0];
  if (!authority || authority.includes("@")) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return null;
  return { href: u.href, host: u.host };
}

const LINK = /^\[([^[\]\n]{1,200})\]\(([^\s()]{1,600})\)/;

/** One line's inline markdown: `code`, **bold** (not nested), links. */
function inline(s: string, inBold = false): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        out += `<code>${escapeHtml(s.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    }
    if (c === "*" && s[i + 1] === "*" && !inBold) {
      const end = s.indexOf("**", i + 2);
      if (end > i + 2) {
        out += `<strong>${inline(s.slice(i + 2, end), true)}</strong>`;
        i = end + 2;
        continue;
      }
    }
    if (c === "[") {
      const m = LINK.exec(s.slice(i));
      if (m) {
        const link = safeLink(m[2]);
        // Anything else stays text, as it was written
        out += link
          ? `<a href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(m[1])}</a> <span class="host">(${escapeHtml(link.host)})</span>`
          : escapeHtml(m[0]);
        i += m[0].length;
        continue;
      }
    }
    out += escapeHtml(c);
    i++;
  }
  return out;
}

/** The instructions as HTML for the page's box (empty: ""). */
export function instructionsHTML(raw: string): string {
  const text = cleanInstructions(raw).slice(0, MAX_INSTRUCTIONS);
  if (!text) return "";
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ol" | "ul"; start: number; items: string[][] } | null = null;
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(l)).join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) {
      const start = list.tag === "ol" && list.start !== 1 ? ` start="${list.start}"` : "";
      out.push(`<${list.tag}${start}>${list.items.map((item) => `<li>${item.map((l) => inline(l)).join("<br>")}</li>`).join("")}</${list.tag}>`);
    }
    list = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const ol = /^ {0,3}(\d{1,3})[.)] +(.*)$/.exec(line);
    const ul = ol ? null : /^ {0,3}[-*+] +(.*)$/.exec(line);
    if (ol || ul) {
      flushPara();
      const tag = ol ? "ol" : "ul";
      if (!list || list.tag !== tag) {
        flushList();
        list = { tag, start: ol ? Number(ol[1]) : 1, items: [] };
      }
      list.items.push([ol ? ol[2] : ul![1]]);
      continue;
    }
    // An indented line under a list item belongs to it
    if (list && /^ +/.test(line)) {
      list.items[list.items.length - 1].push(line.trim());
      continue;
    }
    flushList();
    // A heading: bold body text, never bigger (it mustn't look like ours)
    const h = /^ {0,3}#{1,6} +(.*)$/.exec(line);
    if (h) {
      flushPara();
      out.push(`<p><strong>${inline(h[1], true)}</strong></p>`);
      continue;
    }
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return out.join("\n");
}
