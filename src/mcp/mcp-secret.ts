// Secrets for outside agents (MCP) by one-time link: a secret's value never
// goes through the chat. uploadSecretLink {name} gives a URL on the
// platform host; then either
//
//   the founder opens it in a browser, signed in to OpenPolsia as the
//   company's owner, and pastes the value (a page with one password field,
//   pages/mcp-secret.ts; anyone else gets a page that asks them to sign in
//   as the owner, and the link stays unused), or
//   the agent's shell sends it, reading the value from stdin (never in a
//   command line or the shell's history):
//     printf %s "$OPENAI_API_KEY" | curl -sS -X PUT --data-binary @- '<url>'
//   only for a new name: the link alone is the credential, so a PUT never
//   replaces a value (nor adds one that changes what an app gets) and never
//   sets the owner's account secret; those only on the page, signed in
//   (15 December 2026, M2),
//
//   or an old Cloudflare Worker that moves here sends its own value, server
//   to server, with the move kit (firmkit-move: uploadSecretLink {names}
//   gives one link per name and the request for its /__firmkit/secrets).
//
// A link is for one level (secrets.ts): the company's (as before), one
// app's, or the owner's own account (level "account": the owner's link
// only, saved in D1 for every company they own).
//
// The link is the credential: 32 random bytes, only a hash stored
// (mcp_secret_link, migration 0041; its level: 0100), for one grant, company and name,
// valid 15 minutes, used once. Opening it (GET) uses nothing, so a link
// preview can't spend it. A save is checked in the worker
// (handleMcpSecretLink: the link, the grant still live and its user still
// the company's owner, the page's session, the value's own checks; the
// body within 30 seconds), the link is taken, the grant checked again, and
// the
// company DO stores the value as the dashboard's Secrets card does
// (saveSecret: names, checks, encryption, MAX_SECRETS) and runs the same
// step after (apps that get it restart, "Add key" cards close). When the
// value isn't saved, the link is given back for another try while it is
// valid (not when the DO failed: it may have been saved). A value is never logged, never in an answer, a chat note or an
// error, and never put back into the page. The call log gets one line
// ("secretLink", the name only); the company chat one note.
//
// instructions (optional, at most MAX_INSTRUCTIONS characters): markdown
// the founder's AI wrote to help them get the key (the page where it's made,
// the steps, what to paste), shown on the page above the paste field, as a
// small safe subset in a box marked as the AI's (pages/secret-instructions.ts),
// stored per link (migration 0173) and gone with it.
//
// The same links carry a Claude routine's API token (setRoutineTrigger,
// routine-triggers.ts): the row's routine_events is set (migration 0044)
// and its name is the routine's trig_ id. The page asks for the token, the
// save checks it as a routine token and makes the triggers in D1
// (saveRoutineTrigger) instead of a secret in the company DO.
import { recordGrantAudit } from "../platform/audit";
import { tool } from "ai";
import { z } from "zod/v4";
import { reserveDailyLimit } from "../platform/caps";
import { dailyLimit, isPaidAccount, payLifts } from "../platform/paid-limits";
import { b64url, sha256Hex } from "../platform/encode";
import { brandOfHost } from "../platform/brand";
import { companyWithRole, type Role } from "../platform/members";
import { chatNote } from "../platform/chat-note";
import {
  MAX_SECRETS,
  MAX_SECRET_VALUE,
  accountSecretsFor,
  memberAddError,
  levelText,
  newSecretNameError,
  parseLevel,
  saveAccountSecret,
  saveSecret,
  secretCount,
  secretExists,
  secretNameError,
  secretValueError,
  type SecretLevel
} from "../platform/secrets";
import type { Grant } from "./mcp-oauth";
import { usableGrant, type AutoConnectEnv } from "../platform/claude-org";
import { type Auth } from "../platform/auth";
import { signInRedirect } from "../platform/sign-in";
import { argsSummary } from "./mcp";
import { MCP_NOTE_LABEL } from "./mcp-note";
import { noteValue, type McpDeps } from "./mcp-tools";
import { SECRET_PAGE_HEADERS, secretFormHTML, secretSignInHTML, secretStateHTML } from "./pages/mcp-secret";
import { MAX_INSTRUCTIONS, cleanInstructions, instructionsError } from "./pages/secret-instructions";
import type { ToolContext } from "./tools/context";
import type { Env } from "../platform/types";
import { routineTokenError, saveRoutineTrigger } from "./routine-triggers";
import { MOVE_COMPANY_HEADER, MOVE_KIT_INSTALL, MOVE_KIT_VERSION_HEADER, moveKitVersionError, moveTokenCommand } from "../capabilities/hosting/move-kit";
import { companyDo } from "../platform/company-region";

export const SECRET_LINK_PATH = "/mcp/secret/";
export const SECRET_LINK_TTL_MS = 15 * 60_000;
/** Links a grant may make per UTC day (besides the call limits; each name
 *  of a batch counts): enough to move a few dozen workers' secrets a day */
export const SECRET_LINKS_PER_DAY = 200;
/** Names per call (uploadSecretLink names) */
export const SECRET_LINKS_PER_CALL = 20;
/** What a save may send: a value (MAX_SECRET_VALUE), form-encoded */
const BODY_MAX = 16 * 1024;
/** ... and how long it may take to arrive */
const BODY_READ_MS = 30_000;
const TOKEN = /^opsl_[A-Za-z0-9_-]{43}$/;
export const secretLinkHash = (token: string) => sha256Hex("mcp-secret-link:" + token);
const hashOf = secretLinkHash;
const MINUTES = SECRET_LINK_TTL_MS / 60_000;
/** Why curl's PUT doesn't take a link: it replaces a value, or it is the owner's account secret */
const PAGE_ONLY = "This link replaces a secret that exists, or sets the owner's account secret: open it in a browser, signed in to OpenPolsia, and paste the value there. A PUT (curl, the move kit) adds new names only.";

// ---------- The tool ----------

/** A new one-time link for this grant and company: a secret's name, or a
 *  routine (its trig_ id and events). Only the token's hash is stored. */
export async function createSecretLink(
  db: D1Database,
  origin: string,
  l: { grantId: string; companyId: string; name: string; replace?: boolean; routineEvents?: string[]; level?: SecretLevel; instructions?: string }
): Promise<{ url: string; expiresAt: string; curl: string }> {
  const token = "opsl_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + SECRET_LINK_TTL_MS;
  // The AI's steps for the page (migration 0173), before the link exists
  if (l.instructions) {
    // Without the table (migration not applied yet) the link still works, without its steps
    await db.prepare(`INSERT INTO mcp_secret_link_instructions (token_hash, instructions, expires_at) VALUES (?, ?, ?)`).bind(await hashOf(token), l.instructions, expires).run().catch(() => {});
  }
  // The level only when it isn't the company's (its column: migration 0100)
  const level = l.level && l.level !== "company" ? l.level : null;
  await db
    .prepare(
      `INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, replace, created_at, expires_at, routine_events${level ? ", level" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?, ?${level ? ", ?" : ""})`
    )
    .bind(await hashOf(token), l.grantId, l.companyId, l.name, l.replace ? 1 : 0, new Date().toISOString(), expires, l.routineEvents ? l.routineEvents.join(",") : null, ...(level ? [level] : []))
    .run();
  const url = `${origin}${SECRET_LINK_PATH}${token}`;
  return { url, expiresAt: new Date(expires).toISOString(), curl: `curl -sS -X PUT --data-binary @- '${url}'` };
}

/** uploadSecretLink (MCP only): a one-time link to set one secret, or one
 *  link each for several names (names: a worker that moves here hands its
 *  own values over server to server with the move kit, move-kit.ts). */
export function uploadSecretLinkTool(ctx: ToolContext) {
  return tool({
    description:
      "Add an API key (a secret) for the apps, or replace one, with a one-time link, so the value stays out of the chat: don't ask for it there. " +
      "The founder opens it signed in (as the owner) and pastes the value, or, for a new name only, your shell sends it with the answer's curl command, the value from stdin (a replacement or an account secret: only the page). " +
      `One use, ${MINUTES} minutes. The value is never shown again, also not to you. level: "company" (default), "app" with app, or "account" (the owner's own, for all their companies); the most specific wins. ` +
      `names: up to ${SECRET_LINKS_PER_CALL} links at once (also for the move kit, ${MOVE_KIT_INSTALL}). ` +
      "instructions: for a key from another site, short markdown the page shows above the paste field: a link to the exact page where the key is made, the steps, and what to paste. More: readSkill start-my-business account-and-team.md.",
    inputSchema: z.object({
      name: z.string().optional().describe("Capital letters, digits and _, e.g. OPENAI_API_KEY"),
      names: z.array(z.string()).optional().describe(`Several names (one link each), at most ${SECRET_LINKS_PER_CALL}`),
      level: z.string().optional().describe('"company" (default), "app" (with app) or "account"'),
      app: z.string().optional().describe('The app, for level "app"'),
      instructions: z
        .string()
        .optional()
        .describe(
          `Optional: markdown for the page, at most ${MAX_INSTRUCTIONS} characters, one step per line, e.g. "1. Open [App Store Connect → Integrations](https://appstoreconnect.apple.com/access/integrations/api)", "2. Click Generate API Key", "3. Paste the key below". Lists, **bold**, \`code\` and https links only`
        )
    }),
    execute: async ({ name: raw, names: many, level: rawLevel, app, instructions: rawSteps }) => {
      if (!ctx.mcp) return { error: "Secret links are for connected agents (MCP) only." };
      const badSteps = rawSteps === undefined ? null : instructionsError(rawSteps);
      if (badSteps) return { error: badSteps };
      const instructions = rawSteps === undefined ? undefined : cleanInstructions(rawSteps) || undefined;
      const level = parseLevel(rawLevel, app);
      if (typeof level !== "string") return level;
      // The owner's own account: their link only (tool-roles.ts toolRole too)
      let owner: string | null = null;
      if (level === "account") {
        owner = String((await ctx.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>())?.user_id || "");
        if (!owner || owner !== ctx.mcp.userId) return { error: "Account secrets are the owner's own (every company they own): only the owner adds them." };
      }
      const existsAt = async (name: string) =>
        level === "account" ? !!(await ctx.db.prepare(`SELECT 1 AS x FROM account_secret WHERE user_id = ? AND name = ?`).bind(owner, name).first().catch(() => null)) : secretExists(ctx.sql, name, level);
      const batch = Array.isArray(many) && many.length > 0;
      const given = batch ? many! : raw !== undefined ? [raw] : [];
      if (!given.length) return { error: `Give name (one secret) or names (up to ${SECRET_LINKS_PER_CALL}).` };
      if (given.length > SECRET_LINKS_PER_CALL) return { error: `At most ${SECRET_LINKS_PER_CALL} names a call.` };
      const list = [...new Set(given.map((n) => String(n ?? "").trim().toUpperCase()))];
      const wanted: { name: string; exists: boolean }[] = [];
      // A member never changes what an app gets (secrets.ts memberAddError)
      const account = ctx.mcp.role === "member" ? await accountSecretsFor(ctx.db, ctx.sql, ctx.companyId) : null;
      for (const name of list) {
        const exists = await existsAt(name);
        const bad = exists ? secretNameError(name) : newSecretNameError(name);
        if (bad) return { error: batch ? `${name || '""'}: ${bad}` : bad };
        // Replacing a key apps already use (a payment or mail key) can send
        // money or data elsewhere: admins and the owner only (members.ts)
        if (exists && ctx.mcp.role === "member") return { error: `${name} exists already: replacing it needs an admin or the owner. A member adds new secrets only.` };
        const shadows = ctx.mcp.role === "member" ? memberAddError(ctx.sql, account, name, level) : null;
        if (shadows) return { error: shadows };
        wanted.push({ name, exists });
      }
      const have =
        level === "account"
          ? Number((await ctx.db.prepare(`SELECT COUNT(*) AS n FROM account_secret WHERE user_id = ?`).bind(owner).first<{ n: number }>().catch(() => null))?.n) || 0
          : secretCount(ctx.sql, level);
      const added = wanted.filter((w) => !w.exists).length;
      if (added && have + added > MAX_SECRETS) {
        return {
          error: batch
            ? `The company has ${have} secrets and these would add ${added}: at most ${MAX_SECRETS} there can be. Delete some first (manageSecret delete), or ask for fewer names.`
            : `The company has ${MAX_SECRETS} secrets, the most there can be. Delete one first (manageSecret delete).`
        };
      }
      const links: { name: string; url: string; replaces: boolean; curl: string }[] = [];
      let expiresAt = "";
      const linksPerDay = dailyLimit(SECRET_LINKS_PER_DAY, await isPaidAccount(ctx.db, ctx.mcp.userId));
      for (const w of wanted) {
        if (!(await reserveDailyLimit(ctx.db, `mcp_secret_links:${ctx.mcp.grantId}`, linksPerDay))) {
          if (!links.length) return { error: `This connection made ${SECRET_LINKS_PER_DAY} secret links today, the most a day (UTC). Try again tomorrow.${payLifts(ctx.mcp.origin, ctx.mcp.chatgpt)}` };
          break;
        }
        const link = await createSecretLink(ctx.db, ctx.mcp.origin, { grantId: ctx.mcp.grantId, companyId: ctx.companyId, name: w.name, replace: w.exists, level, instructions });
        links.push({ name: w.name, url: link.url, replaces: w.exists, curl: link.curl });
        expiresAt = link.expiresAt;
      }
      if (!batch) {
        const [l] = links;
        // A replacement or the owner's account secret: only the page (PAGE_ONLY)
        const pageOnly = l.replaces || level === "account";
        return {
          url: l.url,
          name: l.name,
          replaces: l.replaces,
          ...(level === "company" ? {} : { level }),
          expiresAt,
          ...(pageOnly ? {} : { curl: l.curl }),
          note: pageOnly
            ? `${l.replaces ? `${l.name} exists already, so only` : "An account secret: only"} the page saves it: the founder opens the URL in a browser, signed in to OpenPolsia, and pastes the value (a PUT with curl is refused). One use, within ${MINUTES} minutes.`
            : `The founder opens the URL in a browser, signed in to OpenPolsia as the company's owner, and pastes the value. Or send the value from your shell with curl (PUT; it reads stdin: pipe the value in, never put it in the command; a new name only). One use, within ${MINUTES} minutes; curl answers {"ok":true} when saved.`
        };
      }
      const missing = wanted.slice(links.length).map((w) => w.name);
      return {
        links: links.map(({ name, url, replaces }) => ({ name, url, replaces })),
        expiresAt,
        ...(missing.length ? { notMade: missing, why: `This connection made ${SECRET_LINKS_PER_DAY} secret links today, the most a day (UTC).` } : {}),
        handoff: {
          kit: MOVE_KIT_INSTALL,
          // This company's token (its id in it): the kit sends that id with each value and links of another company refuse them.
          // OLD_HOST: the old worker's host (the same token moves its Durable Objects, sent there only)
          token: moveTokenCommand(ctx.companyId),
          body: { secrets: links.map((l) => ({ env: l.name, url: l.url })) },
          curl: `curl -sS -X POST 'https://<the old worker>/__firmkit/secrets' -H "Authorization: Bearer $(cat ~/.firmkit-move-token)" -H 'content-type: application/json' --data-binary @<a file with the body>`,
          note: `An old worker running the move kit sends its own values for these names (env: its env name, change it when the name here differs) straight to the links: the answer says saved, missing or the link's error per name, never a value. Within ${MINUTES} minutes; each link works once. Each link also works on its own like uploadSecretLink's (a browser, or curl PUT for a new name). A link that replaces a value (replaces: true) or an account secret takes it only on the page, signed in: not from the kit or curl.`
        }
      };
    }
  });
}

// ---------- The link: the worker's side ----------

export type SecretSaveAnswer = { ok: true; name: string; setAt: string; /** Not seen everywhere yet (app-region.ts told) */ visitors?: string } | { ok: false; error: string };
/** The company DO's method (company-do.ts). */
export interface SecretStub {
  mcpSecret(name: string, value: string, onlyNew?: boolean, level?: string, userId?: string): Promise<SecretSaveAnswer>;
}

interface LinkRow {
  grant_id: string;
  company_id: string;
  name: string;
  replace: number;
  expires_at: number;
  used_at: number | null;
  /** A routine's token link: its events, comma-separated (name: its trig_ id) */
  routine_events: string | null;
  /** The secret's level when not the company's (migration 0100) */
  level?: string | null;
}

const json = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", ...extra } });
const html = (body: string, status = 200) => new Response(body, { status, headers: SECRET_PAGE_HEADERS });

/** The body as text; or too large, or not all there within ms. */
export async function readCapped(request: Request, max: number, ms = BODY_READ_MS): Promise<{ text: string } | { error: "tooLarge" | "timeout" }> {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > max) {
    request.body?.cancel().catch(() => {});
    return { error: "tooLarge" };
  }
  if (!request.body) return { text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)));
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), late]);
      if (step === "timeout") {
        reader.cancel().catch(() => {});
        return { error: "timeout" };
      }
      if (step.done) break;
      n += step.value.byteLength;
      if (n > max) {
        reader.cancel().catch(() => {});
        return { error: "tooLarge" };
      }
      chunks.push(step.value);
    }
  } finally {
    clearTimeout(timer);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return { text: new TextDecoder().decode(all) };
}

interface LinkOwner {
  grant: Grant;
  ownerId: string;
  ownerEmail: string;
  companyName: string;
  /** The link maker's role now (members.ts) */
  role: Role;
}

/** The grant behind a link, if it may still be used: live, and its user
 *  still in the link's company (any role: members.ts). With the company's
 *  name, and the person the link is for (ownerId: the grant's user, who
 *  must be signed in for the page). */
async function linkOwner(env: AutoConnectEnv, link: LinkRow): Promise<LinkOwner | null> {
  const db = env.DB;
  const grant = await usableGrant(env, link.grant_id, link.company_id);
  if (!grant) return null;
  const co = await companyWithRole<{ name: string; email: string | null }>(db, link.company_id, grant.user_id, "member", `c.name, (SELECT email FROM "user" WHERE id = ?2) AS email`);
  if (!co) return null;
  return { grant, ownerId: grant.user_id, ownerEmail: String(co.email ?? ""), companyName: String(co.name), role: co.role };
}

/** /mcp/secret/<token> on the platform host: GET the page, POST its form,
 *  or PUT (or POST another content type) the raw value. The page and its
 *  form only for the company's owner, signed in (else a page that says so,
 *  and the link stays unused): a link made for someone's own company can't
 *  collect another person's key on openpolsia.com. curl needs only the
 *  link, which only the agent that made it has. */
export async function handleMcpSecretLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response> {
  return secretLink(request, env, ctx, url, auth);
}

/** A value the founder let their AI save from the chat: as curl's PUT to
 *  the link with this hash (confirm-in-chat.ts checked whose it is). */
export function saveSecretFromChat(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, hash: string, value: string): Promise<Response> {
  return secretLink(new Request(url, { method: "PUT", body: value }), env, ctx, url, null, hash);
}

/** What a link would save, or null when it can't be used now: unused, its
 *  connection live and its user still in the company. */
export async function secretLinkView(env: AutoConnectEnv, hash: string): Promise<{ grantId: string; userId: string; companyId: string; companyName: string; name: string; level: string | null; replaces: boolean } | null> {
  const link = await env.DB.prepare(`SELECT * FROM mcp_secret_link WHERE token_hash = ?`).bind(hash).first<LinkRow>();
  if (!link || link.routine_events || link.used_at || Number(link.expires_at) <= Date.now()) return null;
  const o = await linkOwner(env, link);
  return o && { grantId: o.grant.id, userId: o.ownerId, companyId: link.company_id, companyName: o.companyName, name: link.name, level: link.level ? levelText(link.level as SecretLevel) : null, replaces: link.replace === 1 };
}

/** auth and known: the link by its token in the address, or (no auth) by
 *  its hash, a PUT from the chat. */
async function secretLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth | null, known?: string): Promise<Response> {
  const method = request.method;
  const drop = () => request.body?.cancel().catch(() => {});
  const read = method === "GET" || method === "HEAD";
  if (!read && method !== "PUT" && method !== "POST") {
    drop();
    return json({ error: "Open this link in a browser, signed in to OpenPolsia, or send the value with: curl -sS -X PUT --data-binary @- '<this url>'" }, 405, { Allow: "GET, PUT, POST" });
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
  if (!known && !TOKEN.test(token)) return refuse(404, "Unknown link", "This isn't a secret link. Ask your agent for a new one.");
  const hash = known ?? (await hashOf(token));
  const via = known ? "chat" : isForm ? "page" : "curl";
  // (*: the level column, once migration 0100 is applied)
  const link = await env.DB.prepare(`SELECT * FROM mcp_secret_link WHERE token_hash = ?`)
    .bind(hash)
    .first<LinkRow>();
  if (!link) return refuse(404, "Unknown link", "This isn't a secret link. Ask your agent for a new one.");
  const routineEvents = link.routine_events ? link.routine_events.split(",") : null;
  const again = routineEvents ? "setRoutineTrigger" : "uploadSecretLink";
  const used = () => refuse(410, "Link used", `This link was used already: each works once. Ask your agent for a new one (${again}).`);
  const expired = () => refuse(410, "Link expired", `This link expired (they work ${MINUTES} minutes). Ask your agent for a new one (${again}).`);
  const revoked = () => refuse(403, "Link revoked", "The connection that made this link was revoked, or it lost access to the company.");
  if (link.used_at) return used();
  if (Number(link.expires_at) <= Date.now()) return expired();
  const owner = await linkOwner(env, link);
  if (!owner) return revoked();
  // A value from a move kit says whose token sent it (move-kit.ts): a link
  // of another company refuses it, so a leaked token can't hand an old
  // worker's secrets to someone else's links
  const kitCompany = request.headers.get(MOVE_COMPANY_HEADER);
  if (kitCompany !== null && kitCompany !== link.company_id) {
    drop();
    return refuse(403, "Not allowed", "This link belongs to another company than the move kit's token: make the token and the links in the same company.");
  }
  // ... and its format version: one this platform doesn't read is refused
  const oldKit = moveKitVersionError(request.headers.get(MOVE_KIT_VERSION_HEADER));
  if (oldKit) return refuse(400, "Not allowed", `Not saved: ${oldKit}`);

  // curl's PUT (and the move kit's) carries only the link: new names only,
  // never a replacement nor the owner's account secret (PAGE_ONLY). The
  // chat's save (known) comes from the link's own connection, confirmed
  if (!page && !known && !routineEvents && (link.replace === 1 || link.level === "account")) return refuse(403, "Not allowed", PAGE_ONLY);
  // The page and its form: the owner, signed in
  if (page) {
    const session = (await auth?.api.getSession({ headers: request.headers }).catch(() => null)) ?? null;
    const isOwner = !!session && session.user.id === owner.ownerId;
    if (!isOwner) {
      drop();
      if (read && url.searchParams.get("signin") === "1") return signInRedirect(request, url.pathname, { switchAccount: !!session });
      return html(secretSignInHTML({ companyName: owner.companyName, signedInAs: session ? String(session.user.email || "") : undefined, routine: !!routineEvents }), session ? 403 : 401);
    }
  }
  // The AI's steps for this link, if any (none before migration 0173)
  const instructions = routineEvents || !page
    ? null
    : ((await env.DB.prepare(`SELECT instructions FROM mcp_secret_link_instructions WHERE token_hash = ?`).bind(hash).first<{ instructions: string }>().catch(() => null))?.instructions ?? null);
  const form = (status: number, error?: string) =>
    html(
      secretFormHTML({
        name: link.name,
        companyName: owner.companyName,
        ownerEmail: owner.ownerEmail,
        replaces: link.replace === 1,
        minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000),
        routineEvents: routineEvents ?? undefined,
        level: link.level ? levelText(link.level as SecretLevel) : undefined,
        instructions: instructions ?? undefined,
        error
      }, brandOfHost(url.hostname)),
      status
    );
  if (read) return form(200);

  // The value, read within BODY_READ_MS and checked before the link is
  // taken (a typo doesn't spend it)
  const body = await readCapped(request, BODY_MAX);
  if ("error" in body) {
    const line = body.error === "tooLarge" ? `A value can be at most ${MAX_SECRET_VALUE} characters.` : "The value took too long to arrive. Try again.";
    const status = body.error === "tooLarge" ? 413 : 408;
    return page ? form(status, line) : json({ error: line }, status);
  }
  const value = (isForm ? (new URLSearchParams(body.text).get("value") ?? "") : body.text).trim();
  const bad = routineEvents ? routineTokenError(value) : secretValueError(value);
  if (bad) {
    const hint = !page && !value ? " Send it as the body: printf %s \"$VALUE\" | curl -sS -X PUT --data-binary @- '<this url>'." : "";
    return page ? form(400, bad) : json({ error: bad + hint }, 400);
  }

  // Taken at once, as it is now (the body may have been slow): a second
  // request with the same link is refused, also while this one runs
  const now = Date.now();
  const taken = await env.DB.prepare(`UPDATE mcp_secret_link SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING name`)
    .bind(now, hash)
    .first<{ name: string }>();
  if (!taken) return Number(link.expires_at) <= now ? expired() : used();
  const giveBack = () => env.DB.prepare(`UPDATE mcp_secret_link SET used_at = NULL WHERE token_hash = ? AND used_at = ?`).bind(hash, now).run().catch(() => {});
  // The grant and the owner again, as they are now
  const still = await linkOwner(env, link);
  if (!still || (isForm && still.ownerId !== owner.ownerId) || (link.level === "account" && still.role !== "owner")) {
    await giveBack();
    return revoked();
  }
  const { grant } = still;
  const stub = companyDo(env, link.company_id) as unknown as SecretStub & { mcpAccountNote(what: string): Promise<void> };
  let out: SecretSaveAnswer;
  let threw = false;
  try {
    if (routineEvents) {
      // A routine's token: the triggers in D1, and a note (events only)
      const saved = await saveRoutineTrigger(env, link.company_id, link.name, routineEvents, value, link.grant_id);
      out = "error" in saved ? { ok: false, error: saved.error } : { ok: true, name: link.name, setAt: new Date(now).toISOString() };
      if (!("error" in saved)) {
        const replaced = saved.replaced.length
          ? ` (replacing the routine another connection had set for ${saved.replaced.map((e) => noteValue(e, 30)).join(", ")})`
          : "";
        const what = `set a Claude routine to start on ${routineEvents.map((e) => noteValue(e, 30)).join(", ")} events, through a one-time link${replaced}`;
        ctx.waitUntil(stub.mcpAccountNote(what).catch((e) => console.error("routine link note failed", String((e as Error)?.name || "error").slice(0, 60))));
      }
    } else out = await stub.mcpSecret(link.name, value, still.role === "member" || (!page && !known), link.level || undefined, grant.user_id);
  } catch (e) {
    // It may have been saved: the link stays used
    threw = true;
    console.error("mcp secret link failed", String((e as Error)?.name || "error").slice(0, 60));
    out = { ok: false, error: "Something went wrong on our side. Ask your agent for a new link and try again in a minute." };
  }
  // Refused by the company (nothing saved): the link can be tried again while it is valid
  if (!out.ok && !threw) await giveBack();
  // In the call log like a tool call: the name only
  ctx.waitUntil(
    env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        new Date(now).toISOString(),
        link.company_id,
        grant.id,
        grant.client_name,
        routineEvents ? "routineLink" : "secretLink",
        argsSummary(routineEvents ? { routine: link.name, events: routineEvents, via } : { name: link.name, ...(link.level ? { level: link.level } : {}), via }),
        out.ok ? 1 : 0,
        Date.now() - now
      )
      .run()
      .catch((e) => console.error("mcp secret link log failed", String(e).slice(0, 200)))
  );
  // The company's activity (audit.ts): the name only, never the value
  ctx.waitUntil(
    recordGrantAudit(env.DB, grant.id, {
      companyId: link.company_id,
      via: known ? "chat" : "link",
      action: routineEvents ? "routineLink" : "secretLink",
      detail: argsSummary(routineEvents ? { routine: link.name, events: routineEvents } : { name: link.name }),
      ok: out.ok
    })
  );
  if (!out.ok) {
    const status = threw ? 500 : 400;
    if (!page) return json({ error: out.error }, status);
    return threw ? html(secretStateHTML("Not saved", out.error), status) : form(status, out.error);
  }
  if (routineEvents) {
    const line = `The routine starts on ${routineEvents.join(", ")} events now. You can close this tab.`;
    return page ? html(secretStateHTML("Saved", line)) : json({ ok: true, routine: link.name, events: routineEvents });
  }
  const late = out.visitors;
  return page ? html(secretStateHTML("Saved", `${out.name} is saved.${late ? " " + late : ""} You can close this tab.`)) : json({ ok: true, name: out.name, ...(late ? { visitors: late } : {}) });
}

/** The daily cron: links a day after they expired. */
export async function pruneMcpSecretLinks(db: D1Database): Promise<void> {
  const before = Date.now() - 86400_000;
  await db.prepare(`DELETE FROM mcp_secret_link WHERE expires_at < ?`).bind(before).run();
  // ... and their instructions (none before migration 0173)
  await db.prepare(`DELETE FROM mcp_secret_link_instructions WHERE expires_at < ?`).bind(before).run().catch(() => {});
}

// ---------- The link: the company DO's side ----------

/** Store a value that came by link (the worker checked the link and the
 *  grant): at the link's level (the company's when none), then the same
 *  step after, and one note in the company chat (the name only). Once
 *  saved it answers ok, whatever fails after (the worker would give the
 *  link back). An account secret only from the company's owner (userId:
 *  the link's grant), into their account. */
export async function receiveSecret(d: McpDeps, name: string, value: string, onlyNew = false, rawLevel?: string, userId?: string): Promise<SecretSaveAnswer> {
  const level = parseLevel(rawLevel);
  if (typeof level !== "string") return { ok: false, error: level.error };
  // A member's link adds new secrets only (members.ts): one that exists by
  // now is an admin's or the owner's to replace
  if (onlyNew && level !== "account" && secretExists(d.sql, String(name).trim().toUpperCase(), level)) {
    return { ok: false, error: "This secret exists now: replacing it needs an admin or the owner." };
  }
  // Nor one that would change what an app gets now (secrets.ts memberAddError)
  if (onlyNew && level !== "account") {
    const shadows = memberAddError(d.sql, await accountSecretsFor(d.db, d.sql, d.companyId), String(name).trim().toUpperCase(), level);
    if (shadows) return { ok: false, error: shadows };
  }
  let accountOf: string | undefined;
  if (level === "account") {
    const owner = (await d.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(d.companyId).first<{ user_id: string }>())?.user_id;
    if (!owner || owner !== userId) return { ok: false, error: "Only the company's owner adds account secrets." };
    accountOf = owner;
  }
  const authSecret = d.env?.BETTER_AUTH_SECRET || "";
  const out = accountOf ? await saveAccountSecret(d.db, authSecret, accountOf, { name, value }) : await saveSecret(d.sql, authSecret, d.companyId, { name, value }, level, { onlyNew });
  if ("error" in out) return { ok: false, error: out.error };
  try {
    await d.onSecretChange?.(out.secret.name, true, accountOf);
    d.onDataChange?.("secrets");
    const where = level === "company" ? "" : ` (${levelText(level)})`;
    if (chatNote(d.sql, `${MCP_NOTE_LABEL} set the secret ${noteValue(out.secret.name)}${where} through a one-time link.`, "mcp")) d.onDataChange?.("chat");
  } catch (e) {
    console.error("secret saved, the step after failed", String((e as Error)?.message || e).slice(0, 200));
  }
  return { ok: true, name: out.secret.name, setAt: out.secret.setAt };
}
