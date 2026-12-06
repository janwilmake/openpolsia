// Secrets for outside agents (MCP) by one-time link: a secret's value never
// goes through the chat. uploadSecretLink {name} gives a URL on the
// platform host; then either
//
//   the founder opens it in a browser and pastes the value (a page with one
//   password field, pages/mcp-secret.ts), or
//   the agent's shell sends it, reading the value from stdin (never in a
//   command line or the shell's history):
//     printf %s "$RESEND_KEY" | curl -sS -X PUT --data-binary @- '<url>'
//
// The link is the credential: 32 random bytes, only a hash stored
// (mcp_secret_link, migration 0041), for one grant, company and name,
// valid 15 minutes, used once. Opening it (GET) uses nothing, so a link
// preview can't spend it. A save is checked in the worker
// (handleMcpSecretLink: the link, the grant still live and its user still
// the company's owner, the value's own checks), the link is taken, and the
// company DO stores the value as the dashboard's Secrets card does
// (saveSecret: names, checks, encryption, MAX_SECRETS) and runs the same
// step after (apps that get it restart, "Add key" cards close). When the
// value isn't saved, the link is given back for another try while it is
// valid. A value is never logged, never in an answer, a chat note or an
// error, and never put back into the page. The call log gets one line
// ("secretLink", the name only); the company chat one note.
import { tool } from "ai";
import { z } from "zod/v4";
import { reserveDailyLimit } from "./caps";
import { b64url, sha256Hex } from "./encode";
import { chatNote } from "./chat-log";
import { MAX_SECRETS, MAX_SECRET_VALUE, newSecretNameError, saveSecret, secretNameError, secretValueError } from "./secrets";
import { liveGrant, type Grant } from "./mcp-oauth";
import { argsSummary } from "./mcp";
import { MCP_NOTE_LABEL, noteValue, type McpDeps } from "./mcp-tools";
import { SECRET_PAGE_HEADERS, secretFormHTML, secretStateHTML } from "./pages/mcp-secret";
import type { OperatorContext } from "./llm-operator";
import type { Env } from "./types";

export const SECRET_LINK_PATH = "/mcp/secret/";
export const SECRET_LINK_TTL_MS = 15 * 60_000;
/** Links a grant may make per UTC day (besides the call limits) */
export const SECRET_LINKS_PER_DAY = 50;
/** What a save may send: a value (MAX_SECRET_VALUE), form-encoded */
const BODY_MAX = 16 * 1024;
const TOKEN = /^opsl_[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => sha256Hex("mcp-secret-link:" + token);
const MINUTES = SECRET_LINK_TTL_MS / 60_000;

// ---------- The tool ----------

/** uploadSecretLink (MCP only): a one-time link to set one secret. */
export function uploadSecretLinkTool(ctx: OperatorContext) {
  return tool({
    description:
      "Get a one-time URL to add a secret (an API key) for the company, or replace its value; never ask for a value in the chat or put one in a tool call. " +
      "The founder opens the URL in a browser and pastes the value, or your shell sends it with the curl command in the answer, which reads the value from stdin (e.g. `printf %s \"$RESEND_KEY\" | <curl>`), so it isn't in a command line or the shell's history. " +
      `The URL works once, for ${MINUTES} minutes. Once saved, apps that list the name in openpolsia.json get it as env.NAME (they restart with it), and listSecrets shows its new date. The value is never shown again, also not to you.`,
    inputSchema: z.object({ name: z.string().describe("Capital letters, digits and _, e.g. RESEND_KEY") }),
    execute: async ({ name: raw }) => {
      if (!ctx.mcp) return { error: "Secret links are for connected agents (MCP) only." };
      const name = String(raw ?? "").trim().toUpperCase();
      const exists = !![...ctx.sql.exec("SELECT 1 FROM company_secret WHERE name = ?", name)][0];
      const bad = exists ? secretNameError(name) : newSecretNameError(name);
      if (bad) return { error: bad };
      if (!exists && Number(([...ctx.sql.exec("SELECT COUNT(*) AS n FROM company_secret")][0] as any)?.n) >= MAX_SECRETS) {
        return { error: `The company has ${MAX_SECRETS} secrets, the most there can be. Delete one first (deleteSecret).` };
      }
      if (!(await reserveDailyLimit(ctx.db, `mcp_secret_links:${ctx.mcp.grantId}`, SECRET_LINKS_PER_DAY))) {
        return { error: `This connection made ${SECRET_LINKS_PER_DAY} secret links today, the most a day (UTC). Try again tomorrow.` };
      }
      const token = "opsl_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
      const expires = Date.now() + SECRET_LINK_TTL_MS;
      await ctx.db
        .prepare(`INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, replace, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(await hashOf(token), ctx.mcp.grantId, ctx.companyId, name, exists ? 1 : 0, new Date().toISOString(), expires)
        .run();
      const url = `${ctx.mcp.origin}${SECRET_LINK_PATH}${token}`;
      return {
        url,
        name,
        replaces: exists,
        expiresAt: new Date(expires).toISOString(),
        curl: `curl -sS -X PUT --data-binary @- '${url}'`,
        note: `Give the founder the URL to open in a browser, or send the value from your shell with curl (it reads stdin: pipe the value in, never put it in the command). One use, within ${MINUTES} minutes; it answers {"ok":true} when saved.`
      };
    }
  });
}

// ---------- The link: the worker's side ----------

export type SecretSaveAnswer = { ok: true; name: string; setAt: string } | { ok: false; error: string };
/** The company DO's method (company-do.ts). */
export interface SecretStub {
  mcpSecret(name: string, value: string): Promise<SecretSaveAnswer>;
}

interface LinkRow {
  grant_id: string;
  company_id: string;
  name: string;
  replace: number;
  expires_at: number;
  used_at: number | null;
}

const json = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", ...extra } });
const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });

/** The body, as text, or null when it is larger than max. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > max) {
    request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The grant behind a link, if it may still be used: live, and its user
 *  still owns the link's company. With the company's name. */
async function linkOwner(db: D1Database, link: LinkRow): Promise<{ grant: Grant; companyName: string } | null> {
  const grant = await liveGrant(db, link.grant_id);
  if (!grant) return null;
  const co = await db.prepare(`SELECT user_id, name FROM "company" WHERE id = ?`).bind(link.company_id).first<{ user_id: string; name: string }>();
  if (!co || co.user_id !== grant.user_id) return null;
  return { grant, companyName: String(co.name) };
}

/** /mcp/secret/<token> on the platform host: GET the page, POST its form,
 *  or PUT (or POST another content type) the raw value. */
export async function handleMcpSecretLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const method = request.method;
  const drop = () => request.body?.cancel().catch(() => {});
  const read = method === "GET" || method === "HEAD";
  if (!read && method !== "PUT" && method !== "POST") {
    drop();
    return json({ error: "Open this link in a browser, or send the value with: curl -sS -X PUT --data-binary @- '<this url>'" }, 405, { Allow: "GET, PUT, POST" });
  }
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  // The page's form; everything else that writes is curl (JSON answers)
  const isForm = method === "POST" && type === "application/x-www-form-urlencoded";
  const page = read || isForm;
  const refuse = (status: number, title: string, line: string) => {
    drop();
    return page ? html(secretStateHTML(title, line), status) : json({ error: line }, status);
  };
  // A page on another site never writes here (the token is the real check)
  const site = request.headers.get("sec-fetch-site");
  if (!read && site && site !== "same-origin" && site !== "none") return refuse(403, "Not allowed", "This link only takes a value from its own page or from curl.");
  if (method === "POST" && type === "multipart/form-data") {
    return refuse(415, "Not allowed", "Send the value as the body: curl -sS -X PUT --data-binary @- '<this url>' (reads it from stdin).");
  }

  const token = url.pathname.slice(SECRET_LINK_PATH.length);
  if (!TOKEN.test(token)) return refuse(404, "Unknown link", "This isn't a secret link. Ask your agent for a new one.");
  const hash = await hashOf(token);
  const link = await env.DB.prepare(`SELECT grant_id, company_id, name, replace, expires_at, used_at FROM mcp_secret_link WHERE token_hash = ?`)
    .bind(hash)
    .first<LinkRow>();
  if (!link) return refuse(404, "Unknown link", "This isn't a secret link. Ask your agent for a new one.");
  const now = Date.now();
  const used = () => refuse(410, "Link used", "This link was used already: each works once. Ask your agent for a new one (uploadSecretLink).");
  if (link.used_at) return used();
  if (Number(link.expires_at) <= now) return refuse(410, "Link expired", `This link expired (they work ${MINUTES} minutes). Ask your agent for a new one (uploadSecretLink).`);
  const owner = await linkOwner(env.DB, link);
  if (!owner) return refuse(403, "Link revoked", "The connection that made this link was revoked, or it lost access to the company.");
  const form = (status: number, error?: string) =>
    html(
      secretFormHTML({ name: link.name, companyName: owner.companyName, replaces: link.replace === 1, minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000), error }),
      status
    );
  if (read) return form(200);

  // The value: checked before the link is taken (a typo doesn't spend it)
  const body = await readCapped(request, BODY_MAX);
  const tooLarge = `A value can be at most ${MAX_SECRET_VALUE} characters.`;
  if (body === null) return page ? form(413, tooLarge) : json({ error: tooLarge }, 413);
  const value = (isForm ? (new URLSearchParams(body).get("value") ?? "") : body).trim();
  const bad = secretValueError(value);
  if (bad) {
    const hint = !page && !value ? " Send it as the body: printf %s \"$VALUE\" | curl -sS -X PUT --data-binary @- '<this url>'." : "";
    return page ? form(400, bad) : json({ error: bad + hint }, 400);
  }

  // Taken at once: a second request with the same link is refused, also
  // while this one runs
  const taken = await env.DB.prepare(`UPDATE mcp_secret_link SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING name`)
    .bind(now, hash)
    .first<{ name: string }>();
  if (!taken) return used();
  const { grant } = owner;
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(link.company_id)) as unknown as SecretStub;
  let out: SecretSaveAnswer;
  let failed = false;
  try {
    out = await stub.mcpSecret(link.name, value);
  } catch (e) {
    failed = true;
    console.error("mcp secret link failed", String((e as Error)?.name || "error").slice(0, 60));
    out = { ok: false, error: "Something went wrong on our side. Try again in a minute." };
  }
  // Not saved: the link can be tried again while it is valid
  if (!out.ok) await env.DB.prepare(`UPDATE mcp_secret_link SET used_at = NULL WHERE token_hash = ? AND used_at = ?`).bind(hash, now).run().catch(() => {});
  // In the call log like a tool call: the name only
  ctx.waitUntil(
    env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(new Date(now).toISOString(), link.company_id, grant.id, grant.client_name, "secretLink", argsSummary({ name: link.name, via: isForm ? "page" : "curl" }), out.ok ? 1 : 0, Date.now() - now)
      .run()
      .catch((e) => console.error("mcp secret link log failed", String(e).slice(0, 200)))
  );
  if (!out.ok) {
    const status = failed ? 500 : 400;
    return page ? form(status, out.error) : json({ error: out.error }, status);
  }
  return page ? html(secretStateHTML("Saved", `${out.name} is saved. You can close this tab.`)) : json({ ok: true, name: out.name });
}

/** The daily cron: links a day after they expired. */
export async function pruneMcpSecretLinks(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM mcp_secret_link WHERE expires_at < ?`).bind(Date.now() - 86400_000).run();
}

// ---------- The link: the company DO's side ----------

/** Store a value that came by link (the worker checked the link and the
 *  grant): as the dashboard and the old setSecret did, then the same step
 *  after, and one note in the company chat (the name only). */
export async function receiveSecret(d: McpDeps, name: string, value: string): Promise<SecretSaveAnswer> {
  const out = await saveSecret(d.sql, d.env?.BETTER_AUTH_SECRET || "", d.companyId, { name, value });
  if ("error" in out) return { ok: false, error: out.error };
  try {
    await d.onSecretChange?.(out.secret.name, true);
  } catch (e) {
    console.error("secret change hook failed", String((e as Error)?.message || e).slice(0, 200));
  }
  d.onDataChange?.("secrets");
  if (chatNote(d.sql, `${MCP_NOTE_LABEL} set the secret ${noteValue(out.secret.name)} through a one-time link.`, "mcp")) d.onDataChange?.("chat");
  return { ok: true, name: out.secret.name, setAt: out.secret.setAt };
}
