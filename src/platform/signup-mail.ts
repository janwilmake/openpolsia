// The links in the "You got your first sign-up" emails that went out from
// 16 to 24 Dec 2026. Since 24 Dec we send founders no email about sign-ups
// at all (Jan: "not the bottleneck"); the daily ideas tell them
// (skills/setup-routines), and their AI reads the sign-ups (queryAppDb,
// whoami). What these links still do:
// - the stop link (STOP_PATH): says these emails have ended, in their
//   language; a mail app's one-click POST gets the same;
// - the next link (NEXT_PATH): still opens their own AI to write to the
//   sign-ups, as its button promised.
// updateCompany signupMail stays in the frozen schema as a no-op
// (SIGNUP_MAIL_ENDED). The signup_mail table (migration 0168) stays unused:
// drop it later.
import { brandOfHost, type Brand } from "./brand";
import { fill, langOf, langTag, stringsOf } from "./strings";
import { timingSafeEqual } from "./encode";
import { escapeHtml, type Env } from "./types";
import { connectedClients } from "../mcp/mcp-clients";
import { clientLabel } from "./connect-welcome";
// (last: ideas/links.ts loaded first starts mcp.ts before ideas.ts, as owner-mail.ts avoids too)
import { gone, HEADERS, openInAi, page, signed } from "./ideas/links";

export const NEXT_PATH = "/signups/next/";
export const STOP_PATH = "/signups/stop/";
/** What updateCompany signupMail answers now (its parameter stays until the store freeze ends) */
export const SIGNUP_MAIL_ENDED = "Nothing to change: we don't email the founder about sign-ups any more; their daily ideas tell them, and queryAppDb shows them.";

interface Owned {
  id: string;
  slug: string;
  name: string;
  user_id: string;
}

const owned = (db: D1Database, companyId: string) => db.prepare(`SELECT id, slug, name, user_id FROM "company" WHERE id = ?`).bind(companyId).first<Owned>();

// ---------- The links ----------

const proof = (secret: string, what: "next" | "stop", c: Pick<Owned, "id" | "user_id">) => signed(secret, `signup-mail-${what}:${c.id}:${c.user_id}`);
export const nextUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, brand: Brand) => `https://${brand.siteDomain}${NEXT_PATH}${encodeURIComponent(c.id)}.${await proof(secret, "next", c)}`;
export const stopUrl = async (secret: string, c: Pick<Owned, "id" | "user_id">, brand: Brand) => `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(c.id)}.${await proof(secret, "stop", c)}`;

async function linked(env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL, path: string, what: "next" | "stop"): Promise<Owned | null> {
  const m = url.pathname.slice(path.length).match(/^([A-Za-z0-9-]{1,64})\.([A-Za-z0-9_-]{43})$/);
  const c = m && env.BETTER_AUTH_SECRET ? await owned(env.DB, m[1]) : null;
  return m && c && timingSafeEqual(m[2], await proof(env.BETTER_AUTH_SECRET, what, c)) ? c : null;
}

/** /signups/next/<company>.<signature>: their AI, to write to the new sign-ups (the button of the emails sent before) */
export async function handleSignupNext(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD" } });
  const c = await linked(env, url, NEXT_PATH, "next");
  if (!c) return gone();
  const [ai] = await connectedClients(env.DB, c.user_id);
  if (!ai) return new Response(null, { status: 302, headers: { ...HEADERS, Location: `${url.origin}/start/ai` } });
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const name = clientLabel(ai.name);
  return openInAi(request, { brand, lang, ai: ai.ref, message: fill(stringsOf(lang).signupMail.next, { brand: brand.name, company: c.slug }), ...(name === "your AI" ? {} : { name }) });
}

/** /signups/stop/<company>.<signature>, in the emails sent before 24 Dec:
 *  they have ended (also a mail app's one-click POST) */
export async function handleSignupStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD, POST" } });
  const c = await linked(env, url, STOP_PATH, "stop");
  if (!c) return gone();
  const brand = brandOfHost(url.hostname);
  const lang = langOf(request);
  const s = stringsOf(lang).signupMail;
  return page(brand, langTag(lang), 200, s.ended, `<p>${escapeHtml(fill(s.endedLine, { company: c.name }))}</p>`);
}
