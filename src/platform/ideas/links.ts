// The two links in a daily ideas email, both without a sign-in (the link is
// the key), without cookies, and kept out of search engines and referrers:
// - /i/<token>, an idea's button: counts the click and opens the AI the
//   routine runs in, with the message filled in (routines-button.ts LINKS).
//   Where that isn't sure to work: a page with the message and Copy.
// - /ideas/stop/<user id>.<signature>: no more of these emails. Opening it
//   shows one button; the POST stops (that button, or a mail client's
//   one-click unsubscribe), so a mail scanner that opens every link can't.
// Nor is a scanner a click: HEAD, prefetches and known scanners don't count
// (one that says it is a browser can't be told apart: startIdea is the proof
// of a conversation).
// The links in an email forwarded to an owner work the same way and use
// what is here (email/owner-mail.ts).
import { b64url, timingSafeEqual } from "../encode";
import { brandOfHost, type Brand } from "../brand";
import { classifyAgent } from "../../capabilities/analytics/analytics";
import type { AppRef } from "../../mcp/mcp-clients";
import { AI_NAME, BY_NAME, LINKS } from "../pages/routines-button";
import { fill, isLang, langOf, langTag, stringsOf, type Lang } from "../strings";
import { escapeHtml, type Env } from "../types";
import { ideaTokenHash, stopIdeas } from "./ideas";

export const IDEA_PATH = "/i/";
export const IDEAS_STOP_PATH = "/ideas/stop/";
const TOKEN = /^[A-Za-z0-9_-]{24}$/;
const SCANNERS = /barracuda|proofpoint|mimecast|safelinks|trendmicro|symantec|forcepoint|zscaler|fireeye|sophos|fortinet|googleimageproxy/i;
export const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };

/** A person opened it, as far as the request says */
function byPerson(request: Request): boolean {
  const ua = request.headers.get("user-agent") || "";
  const purpose = request.headers.get("sec-purpose") || request.headers.get("purpose") || "";
  return request.method !== "HEAD" && !/prefetch|preview/i.test(purpose) && !SCANNERS.test(ua) && classifyAgent(ua).agent === "human";
}

export const gone = () => new Response("Not found", { status: 404, headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });

export function page(brand: Brand, lang: string, status: number, title: string, body: string, script = ""): Response {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>${escapeHtml(brand.name)}</title><style>
body{margin:0;background:#fbfaf6;color:#1d1d1b;font:16px/1.5 system-ui,sans-serif}
main{max-width:480px;margin:14vh auto;padding:0 18px}
h1{margin:0 0 14px;font-size:22px}
p{margin:0 0 18px;color:#5d5b55}
.q{padding:14px 16px;border:1px solid #dedbd2;border-radius:12px;background:#fff;color:inherit;overflow-wrap:anywhere}
button{padding:12px 20px;border:0;border-radius:999px;background:#1f5135;color:#fff;font:600 16px system-ui,sans-serif;cursor:pointer}
button:focus-visible{outline:2px solid #1f5135;outline-offset:2px}
@media (prefers-color-scheme:dark){body{background:#161614;color:#f0efe9}p{color:#a9a69d}.q{background:#201f1d;border-color:#3a3833}button{background:#8fd0a8;color:#10261a}}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(html, {
    status,
    headers: { ...HEADERS, "Content-Type": "text/html;charset=utf-8", "X-Frame-Options": "DENY", "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` }
  });
}

/** Opens the AI with this message filled in; where that isn't sure to work:
 *  a page with the message and Copy. ai: what the connection proved to be,
 *  name: what to call it (and how one without proof is known: BY_NAME) */
export function openInAi(request: Request, o: { brand: Brand; lang: Lang; message: string; ai: AppRef | null; name?: string }): Response {
  const s = stringsOf(o.lang).ideas;
  const phone = /iphone|ipad|android|mobile/i.test(request.headers.get("user-agent") || "");
  const byName = o.ai || !o.name ? undefined : BY_NAME[o.name];
  const link = o.ai ? LINKS[o.ai] : byName && { href: byName, copy: undefined, computer: undefined };
  const open = link && !(link.computer && phone) ? link : null;
  if (open && !open.copy) return new Response(null, { status: 302, headers: { ...HEADERS, Location: open.href(o.message) } });
  const ai = (o.ai && AI_NAME[o.ai]) || o.name || s.yourAi;
  return page(
    o.brand,
    langTag(o.lang),
    200,
    fill(s.paste, { ai }),
    `<p class="q" id="q">${escapeHtml(o.message)}</p><button id="b"${open ? ` data-open="${escapeHtml(open.href(o.message))}"` : ""} data-done="${escapeHtml(s.copied)}">${escapeHtml(open ? fill(s.copyOpen, { ai }) : s.copy)}</button>`,
    // Copied first, then the app opens; without clipboard access the text is selected to copy by hand
    `document.getElementById('b').addEventListener('click',function(){var b=this,q=document.getElementById('q');function go(){var u=b.getAttribute('data-open');if(u)location.href=u}function hand(){getSelection().selectAllChildren(q)}if(!navigator.clipboard){hand();return}navigator.clipboard.writeText(q.textContent).then(function(){b.textContent=b.getAttribute('data-done');go()},hand)})`
  );
}

/** /i/<token> */
export async function handleIdeaLink(request: Request, env: Pick<Env, "DB">, url: URL, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD" } });
  const token = url.pathname.slice(IDEA_PATH.length);
  if (!TOKEN.test(token)) return gone();
  const i = await env.DB.prepare(`SELECT id, code, app, lang, title FROM idea WHERE token_hash = ?`).bind(await ideaTokenHash(token)).first<{ id: string; code: string; app: AppRef | null; lang: string; title: string }>();
  if (!i) return gone();
  if (byPerson(request)) {
    await env.DB.prepare(`UPDATE idea SET clicks = clicks + 1, clicked_at = COALESCE(clicked_at, ?) WHERE id = ?`).bind(new Date(now).toISOString(), i.id).run();
  }
  const brand = brandOfHost(url.hostname);
  const lang = isLang(i.lang) ? i.lang : "en";
  return openInAi(request, { brand, lang, ai: i.app, message: fill(stringsOf(lang).ideas.message, { brand: brand.name, title: i.title, code: i.code }) });
}

// ---------- Stop ----------

/** `what` signed with our secret: the proof in a link without a sign-in */
export async function signed(secret: string, what: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(what))));
}
const signature = (secret: string, userId: string): Promise<string> => signed(secret, "ideas-stop:" + userId);
export const ideasStopUrl = async (secret: string, userId: string, brand: Brand): Promise<string> => `https://${brand.siteDomain}${IDEAS_STOP_PATH}${encodeURIComponent(userId)}.${await signature(secret, userId)}`;

/** /ideas/stop/<user id>.<signature> */
export async function handleIdeasStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD, POST" } });
  const token = url.pathname.slice(IDEAS_STOP_PATH.length);
  const dot = token.lastIndexOf(".");
  let userId = "";
  try {
    userId = dot > 0 ? decodeURIComponent(token.slice(0, dot)) : "";
  } catch {}
  if (!userId || userId.length > 200 || !env.BETTER_AUTH_SECRET || !timingSafeEqual(token.slice(dot + 1), await signature(env.BETTER_AUTH_SECRET, userId))) return gone();
  const lang = langOf(request);
  const s = stringsOf(lang).ideas;
  if (request.method !== "POST") return page(brandOfHost(url.hostname), langTag(lang), 200, s.stopAsk, `<form method="post"><button>${escapeHtml(s.stopNow)}</button></form>`);
  await stopIdeas(env.DB, userId);
  return page(brandOfHost(url.hostname), langTag(lang), 200, s.stopped, `<p>${escapeHtml(s.stoppedLine)}</p>`);
}
