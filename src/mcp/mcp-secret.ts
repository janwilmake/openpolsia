// Secrets for outside agents (MCP) by one-time link: a secret's value never
// goes through the chat. uploadSecretLink {name} gives a URL on the
// platform host; then either
//
//   the founder opens it in a browser, signed in to OpenPolsia, and pastes
//   the value (a page with one password field, pages/mcp-secret.ts). It
//   takes the person whose connection made the link, and the owner and
//   admins of its company (an account secret: only its owner); anyone else
//   gets a page that asks them to sign in, and the link stays unused, or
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
// An OPEN link (open: true; migration 0216) is for a key only someone
// without an account can make: anyone with it sets the value on its page,
// once, within 1 to 24 hours. Because we don't know who that is:
// - only the owner or an admin makes one, for one name, and only while a few
//   wait (OPEN_LINKS_MAX); not for an account secret, not in an agent trial;
// - it only adds a new name that no app gets yet (as a member's add), checked
//   when it is made, when it is opened and in the save itself: whoever
//   catches the link can't swap a key an app already uses;
// - only the page takes a value, never a PUT. It names the company, the
//   secret and whoever's steps it shows, and nothing else;
// - every reason it doesn't work (unknown, used, ran out, cancelled, its
//   connection gone, the name taken by now) is one same answer (deadLink);
// - the owner and the link's maker get an email when it is used, the
//   activity says "link, no sign-in", listSecrets that it came by link;
// - the owner or an admin cancels it before that (secrets.ts cancelOpenLinks).
//
// The link is the credential: 32 random bytes, only a hash stored
// (mcp_secret_link, migration 0041; its level: 0100), for one grant, company and name,
// valid 15 minutes, used once. Opening it (GET) uses nothing, so a link
// preview can't spend it. A save is checked in the worker
// (handleMcpSecretLink: the link, the grant still live and its user still
// in the company, who is signed in on the page and their role, the value's
// own checks; the body within 30 seconds), the link is taken, the grant and
// the role checked again, and the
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
import { recordAudit, recordGrantAudit } from "../platform/audit";
import { brandOfHost, companyBrand, currentSiteOrigin } from "../platform/brand";
import { tool } from "ai";
import { z } from "zod/v4";
import { reserveDailyLimit } from "../platform/caps";
import { dailyLimit, isPaidAccount, payLifts, withinMinute, type MinuteRateEnv } from "../platform/paid-limits";
import { b64url, sha256Hex } from "../platform/encode";
import { atLeast, companyWithRole, type Role } from "../platform/members";
import { chatNote } from "../platform/chat-note";
import {
  MAX_SECRETS,
  MAX_SECRET_VALUE,
  accountSecretsFor,
  memberAddError,
  levelText,
  newSecretNameError,
  openLinksMissing,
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
import { SECRET_PAGE_HEADERS, openSecretFormHTML, secretFormHTML, secretSignInHTML, secretStateHTML } from "./pages/mcp-secret";
import { MAX_INSTRUCTIONS, cleanInstructions, instructionsError } from "./pages/secret-instructions";
import type { ToolContext } from "./tools/context";
import type { Env } from "../platform/types";
import { MOVE_COMPANY_HEADER, MOVE_KIT_INSTALL, MOVE_KIT_VERSION_HEADER, moveKitVersionError, moveTokenCommand } from "../capabilities/hosting/move-kit";
import { companyDo } from "../platform/company-region";
import { sendPlatformEmail, undeliverable } from "../capabilities/email/mail";
import { ipLimitKey } from "../capabilities/git/repos-host";

export const SECRET_LINK_PATH = "/mcp/secret/";
export const SECRET_LINK_TTL_MS = 15 * 60_000;
/** Links a grant may make per UTC day (besides the call limits; each name
 *  of a batch counts): enough to move a few dozen workers' secrets a day */
export const SECRET_LINKS_PER_DAY = 200;
/** Names per call (uploadSecretLink names) */
export const SECRET_LINKS_PER_CALL = 20;
/** How long an open link may work: hours, and when none are given */
export const OPEN_LINK_MAX_HOURS = 24;
/** Open links of one company that may wait at once */
export const OPEN_LINKS_MAX = 10;
const NO_OPEN_LINKS = "Open links aren't available yet: use a normal link (without open).";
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

interface NewLink {
  grantId: string;
  companyId: string;
  name: string;
  level?: SecretLevel;
  instructions?: string;
}

/** A link's token, and its steps for the page stored before the link exists
 *  (migration 0173; without the table it works without them) */
async function newToken(db: D1Database, instructions: string | undefined, expires: number): Promise<{ token: string; hash: string }> {
  const token = "opsl_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await hashOf(token);
  if (instructions) await db.prepare(`INSERT INTO mcp_secret_link_instructions (token_hash, instructions, expires_at) VALUES (?, ?, ?)`).bind(hash, instructions, expires).run().catch(() => {});
  return { token, hash };
}
/** On the brand's site now, where people are signed in, also for a
 *  connection on its former site (firmkit.cc) */
const linkUrl = (origin: string, token: string) => `${currentSiteOrigin(origin)}${SECRET_LINK_PATH}${token}`;
/** The level only when it isn't the company's (its column: migration 0100) */
const levelColumn = (level?: SecretLevel) => (level && level !== "company" ? level : null);

/** A new one-time link for this grant and company and a secret's name.
 *  Only the token's hash is stored. */
export async function createSecretLink(db: D1Database, origin: string, l: NewLink & { replace?: boolean }): Promise<{ url: string; expiresAt: string; curl: string }> {
  const expires = Date.now() + SECRET_LINK_TTL_MS;
  const { token, hash } = await newToken(db, l.instructions, expires);
  const level = levelColumn(l.level);
  await db
    .prepare(
      `INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, replace, created_at, expires_at${level ? ", level" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?${level ? ", ?" : ""})`
    )
    .bind(hash, l.grantId, l.companyId, l.name, l.replace ? 1 : 0, new Date().toISOString(), expires, ...(level ? [level] : []))
    .run();
  const url = linkUrl(origin, token);
  return { url, expiresAt: new Date(expires).toISOString(), curl: `curl -sS -X PUT --data-binary @- '${url}'` };
}

/** A new open link, while fewer than OPEN_LINKS_MAX of the company's wait
 *  (counted in the INSERT itself: two at once can't pass it). */
export async function createOpenSecretLink(db: D1Database, origin: string, l: NewLink & { hours: number }): Promise<{ url: string; expiresAt: string } | { error: string }> {
  const now = Date.now();
  const expires = now + l.hours * 3_600_000;
  const { token, hash } = await newToken(db, l.instructions, expires);
  try {
    const r = await db
      .prepare(
        `INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, replace, created_at, expires_at, level, open)
         SELECT ?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, 1 WHERE (SELECT COUNT(*) FROM mcp_secret_link WHERE company_id = ?3 AND open = 1 AND used_at IS NULL AND expires_at > ?8) < ?9`
      )
      .bind(hash, l.grantId, l.companyId, l.name, new Date(now).toISOString(), expires, levelColumn(l.level), now, OPEN_LINKS_MAX)
      .run();
    if (!r.meta?.changes) return { error: `${OPEN_LINKS_MAX} open links of this company wait already, the most there can be: cancel one first (manageSecret cancelLink; listSecrets has them).` };
  } catch (e) {
    if (openLinksMissing(e)) return { error: NO_OPEN_LINKS };
    throw e;
  }
  return { url: linkUrl(origin, token), expiresAt: new Date(expires).toISOString() };
}

/** uploadSecretLink (MCP only): a one-time link to set one secret, or one
 *  link each for several names (names: a worker that moves here hands its
 *  own values over server to server with the move kit, move-kit.ts). */
export function uploadSecretLinkTool(ctx: ToolContext) {
  return tool({
    description:
      "Add an API key (a secret) for the apps, or replace one, with a one-time link, so the value stays out of the chat: don't ask for it there. " +
      "The founder (or another admin of the company) opens it signed in and pastes the value, or, for a new name only, your shell sends it with the answer's curl command, the value from stdin (a replacement or an account secret: only the page). " +
      `One use, ${MINUTES} minutes. The value is never shown again, also not to you. level: "company" (default), "app" with app, or "account" (the owner's own, for all their companies); the most specific wins. ` +
      `names: up to ${SECRET_LINKS_PER_CALL} links at once (also for the move kit, ${MOVE_KIT_INSTALL}). ` +
      "instructions: for a key from another site, short markdown the page shows above the paste field: a link to the exact page where the key is made, the steps, and what to paste. " +
      `open: true, only when the key can only be made by someone without an account here (else the normal link): anyone with that link sets it in a browser without signing in, a new name only, once, within hours (default ${OPEN_LINK_MAX_HOURS}). The founder sends it by a private channel and gets an email when it is set; manageSecret cancelLink cancels it. ` +
      "More: readSkill start-my-business account-and-team.md.",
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
        ),
      open: z.boolean().optional().describe("true: anyone with the link can set it, without an account (a new name only)"),
      hours: z.number().int().min(1).max(OPEN_LINK_MAX_HOURS).optional().describe(`With open: how long it works, 1 to ${OPEN_LINK_MAX_HOURS} hours (default ${OPEN_LINK_MAX_HOURS})`)
    }),
    execute: async ({ name: raw, names: many, level: rawLevel, app, instructions: rawSteps, open, hours }) => {
      if (!ctx.mcp) return { error: "Secret links are for connected agents (MCP) only." };
      if (hours !== undefined && !open) return { error: `hours is only for an open link (open: true). A normal link works ${MINUTES} minutes.` };
      if (open) {
        // (tool-roles.ts toolRole refuses a member too; a trial has no uploadSecretLink: trial-rules.ts)
        if (ctx.mcp.trial || !atLeast(ctx.mcp.role ?? "owner", "admin")) return { error: "An open link needs the owner or an admin: use a normal link (without open)." };
        if (many !== undefined) return { error: "An open link is for one secret: give name, not names." };
      }
      const badSteps = rawSteps === undefined ? null : instructionsError(rawSteps);
      if (badSteps) return { error: badSteps };
      const instructions = rawSteps === undefined ? undefined : cleanInstructions(rawSteps) || undefined;
      const level = parseLevel(rawLevel, app);
      if (typeof level !== "string") return level;
      if (open && level === "account") return { error: "An open link can't set an account secret: use level \"company\" or \"app\", or a normal link." };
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
      const rule = open ? "An open link" : ctx.mcp.role === "member" ? "A member" : null;
      const account = rule ? await accountSecretsFor(ctx.db, ctx.sql, ctx.companyId) : null;
      for (const name of list) {
        const exists = await existsAt(name);
        const bad = exists ? secretNameError(name) : newSecretNameError(name);
        if (bad) return { error: batch ? `${name || '""'}: ${bad}` : bad };
        if (exists && open) return { error: `${name} exists already: an open link adds new names only. Delete the old one first (manageSecret delete), use another name, or a normal link (without open).` };
        // Replacing a key apps already use (a payment or mail key) can send
        // money or data elsewhere: admins and the owner only (members.ts)
        if (exists && ctx.mcp.role === "member") return { error: `${name} exists already: replacing it needs an admin or the owner. A member adds new secrets only.` };
        const shadows = rule ? memberAddError(ctx.sql, account, name, level, rule) : null;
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
        if (open) {
          const made = await createOpenSecretLink(ctx.db, ctx.mcp.origin, { grantId: ctx.mcp.grantId, companyId: ctx.companyId, name: w.name, level, instructions, hours: hours ?? OPEN_LINK_MAX_HOURS });
          if ("error" in made) return made;
          return {
            url: made.url,
            name: w.name,
            ...(level === "company" ? {} : { level }),
            open: true,
            expiresAt: made.expiresAt,
            note: `Anyone with this link can set ${w.name}, once, without an account, until expiresAt; only its page takes the value (no curl). The founder sends it to that person by a private channel (a direct message, not a group or a public page), and checks the email they get when it is set. Cancel it before that: manageSecret cancelLink with the name.`
          };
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
            : `The founder opens the URL in a browser, signed in to OpenPolsia, and pastes the value (another admin of the company can too). Or send the value from your shell with curl (PUT; it reads stdin: pipe the value in, never put it in the command; a new name only). One use, within ${MINUTES} minutes; curl answers {"ok":true} when saved.`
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
  mcpSecret(name: string, value: string, onlyNew?: boolean, level?: string, userId?: string, open?: boolean): Promise<SecretSaveAnswer>;
  /** Whether an open link can still add this name; null: not known now */
  mcpSecretFree(name: string, level?: string): Promise<boolean | null>;
}

interface LinkRow {
  grant_id: string;
  company_id: string;
  name: string;
  replace: number;
  expires_at: number;
  used_at: number | null;
  /** The secret's level when not the company's (migration 0100) */
  level?: string | null;
  /** 1: anyone with it, without an account (migration 0216) */
  open?: number;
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

interface LinkMaker {
  grant: Grant;
  userId: string;
  email: string;
  companyName: string;
  /** Their role now (members.ts) */
  role: Role;
}

/** Who made a link, if it may still be used: its grant live, and its user
 *  still in the link's company (any role: members.ts). With the company's
 *  name. */
async function linkMaker(env: AutoConnectEnv, link: LinkRow): Promise<LinkMaker | null> {
  const db = env.DB;
  const grant = await usableGrant(env, link.grant_id, link.company_id);
  if (!grant) return null;
  const co = await companyWithRole<{ name: string; email: string | null }>(db, link.company_id, grant.user_id, "member", `c.name, (SELECT email FROM "user" WHERE id = ?2) AS email`);
  if (!co) return null;
  return { grant, userId: grant.user_id, email: String(co.email ?? ""), companyName: String(co.name), role: co.role };
}

/** The role of someone signed in who may use a link's page, else null: who
 *  made it, or the owner or an admin of its company. A link made for
 *  someone's own company can't collect another person's key on our site
 *  (phishing), which these three are not. The owner's account secret: only
 *  who made it. */
async function saverRole(db: D1Database, link: LinkRow, maker: LinkMaker, userId: string): Promise<Role | null> {
  if (userId === maker.userId) return maker.role;
  if (link.level === "account") return null;
  return (await companyWithRole(db, link.company_id, userId, "admin", "c.id"))?.role ?? null;
}

/** /mcp/secret/<token> on the platform host: GET the page, POST its form,
 *  or PUT (or POST another content type) the raw value. The page and its
 *  form only for who may use it, signed in (saverRole; else a page that says
 *  so, and the link stays unused); an open link's for anyone. curl needs
 *  only the link, which only the agent that made it has; never an open one. */
export async function handleMcpSecretLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response> {
  const res = secretLink(request, env, ctx, url, auth);
  // Who hangs up right after sending ends the request, but not what
  // waitUntil has: a link that was taken is saved, logged and told
  if (request.method !== "GET" && request.method !== "HEAD") ctx.waitUntil(res.catch(() => {}));
  return res;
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
  // (an open link: only its page takes a value)
  if (!link || link.open || link.used_at || Number(link.expires_at) <= Date.now()) return null;
  const o = await linkMaker(env, link);
  return o && { grantId: o.grant.id, userId: o.userId, companyId: link.company_id, companyName: o.companyName, name: link.name, level: link.level ? levelText(link.level as SecretLevel) : null, replaces: link.replace === 1 };
}

/** The one page for a link that doesn't work, whatever the reason (an open
 *  link's visitor learns nothing from it) */
const deadLink = () => html(secretStateHTML("This link doesn't work", "It was used, ran out or was cancelled, or its address isn't complete. Ask whoever sent it for a new one."), 404);
const BUSY = "Something went wrong on our side. Try again in a minute.";

/** Take a link for a save at once, as it is now (the body may have been
 *  slow): a second request with it is refused, also while this one runs.
 *  back: free again when nothing was saved (not once it is cancelled: its
 *  row is gone). Null: used, expired or cancelled by now. */
async function takeLink(db: D1Database, hash: string, now: number): Promise<{ back: () => Promise<unknown> } | null> {
  const taken = await db.prepare(`UPDATE mcp_secret_link SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING name`).bind(now, hash).first<{ name: string }>();
  return taken && { back: () => db.prepare(`UPDATE mcp_secret_link SET used_at = NULL WHERE token_hash = ? AND used_at = ?`).bind(hash, now).run().catch(() => {}) };
}

/** The steps for a link's page, if any (none before migration 0173) */
const stepsOf = async (db: D1Database, hash: string): Promise<string | undefined> =>
  (await db.prepare(`SELECT instructions FROM mcp_secret_link_instructions WHERE token_hash = ?`).bind(hash).first<{ instructions: string }>().catch(() => null))?.instructions ?? undefined;

/** The value in a request's body, read within BODY_READ_MS and checked; or
 *  why not, with the status */
async function valueIn(request: Request, isForm: boolean): Promise<{ value: string } | { error: string; status: number; empty?: boolean }> {
  const body = await readCapped(request, BODY_MAX);
  if ("error" in body) return body.error === "tooLarge" ? { error: `A value can be at most ${MAX_SECRET_VALUE} characters.`, status: 413 } : { error: "The value took too long to arrive. Try again.", status: 408 };
  const value = (isForm ? (new URLSearchParams(body.text).get("value") ?? "") : body.text).trim();
  const bad = secretValueError(value);
  return bad ? { error: bad, status: 400, empty: !value } : { value };
}

/** In the call log like a tool call: the name only, never the value */
const logSave = (env: Env, link: LinkRow, grant: Grant, via: string, ok: boolean, at: number) =>
  env.DB.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(new Date(at).toISOString(), link.company_id, grant.id, grant.client_name, "secretLink", argsSummary({ name: link.name, ...(link.level ? { level: link.level } : {}), via }), ok ? 1 : 0, Date.now() - at)
    .run()
    .catch((e) => console.error("mcp secret link log failed", String(e).slice(0, 200)));

/** An open link's page and its form: no account, nothing about who is
 *  signed in, one same answer for every reason it doesn't work. */
async function openLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, link: LinkRow, hash: string): Promise<Response> {
  const read = request.method === "GET" || request.method === "HEAD";
  const stop = (res: Response) => (request.body?.cancel().catch(() => {}), res);
  const busy = () => stop(html(secretStateHTML("Not saved", BUSY), 503));
  // Its maker still an admin or the owner, over a connection that still works
  const makerNow = async () => {
    const m = await linkMaker(env, link);
    return m && atLeast(m.role, "admin") ? m : null;
  };
  if (link.used_at || Number(link.expires_at) <= Date.now()) return stop(deadLink());
  const maker = await makerNow();
  if (!maker) return stop(deadLink());
  const stub = companyDo(env, link.company_id) as unknown as SecretStub;
  const level = link.level || undefined;
  const free = () => stub.mcpSecretFree(link.name, level).catch(() => null);
  const now0 = await free();
  if (now0 !== true) return now0 === null ? busy() : stop(deadLink());
  const steps = await stepsOf(env.DB, hash);
  const form = (status: number, error?: string) =>
    html(openSecretFormHTML({ name: link.name, companyName: maker.companyName, site: brandOfHost(new URL(request.url).hostname).name, level: level ? levelText(level as SecretLevel) : undefined, minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000), instructions: steps, error }), status);
  if (read) return form(200);
  const got = await valueIn(request, true);
  if ("error" in got) return form(got.status, got.error);

  const now = Date.now();
  const taken = await takeLink(env.DB, hash, now);
  if (!taken) return deadLink();
  const still = await makerNow();
  if (!still) {
    await taken.back();
    return deadLink();
  }
  // null: no answer, so it may have been saved: the link stays used, and the owner hears that too
  let out: SecretSaveAnswer | null = null;
  try {
    out = await stub.mcpSecret(link.name, got.value, true, level, still.userId, true);
  } catch (e) {
    console.error("mcp secret link failed", String((e as Error)?.name || "error").slice(0, 60));
  }
  if (out && !out.ok) await taken.back();
  ctx.waitUntil(logSave(env, link, still.grant, "open link", !!out?.ok, now));
  ctx.waitUntil(
    recordAudit(env.DB, {
      companyId: link.company_id,
      kind: "user",
      label: "someone with an open link",
      via: "link",
      signedIn: "link, no sign-in",
      action: "secretLink",
      detail: argsSummary({ name: link.name, ...(level ? { level } : {}), linkBy: still.email }),
      ok: !!out?.ok
    })
  );
  const tell = (setAt: string | null) => ctx.waitUntil(tellOfOpenSave(env, link, still, setAt, now).catch((e) => console.error("open secret link: email failed", String((e as Error)?.message || e).slice(0, 160))));
  if (!out) {
    tell(null);
    return html(secretStateHTML("Not saved", "Something went wrong on our side. Ask whoever sent this link for a new one."), 500);
  }
  // The name taken in the meantime is a dead link; else (the save itself refused) it can be tried again
  if (!out.ok) return (await free()) === false ? deadLink() : busy();
  tell(out.setAt);
  return html(secretStateHTML("Saved", `${out.name} is saved. This link no longer works. You can close this tab.`));
}

/** The owner, and who made the link when that is someone else, hear that a
 *  secret came in through it: never the value. A mail that fails is logged;
 *  the save stands. setAt null: the save gave no answer (tried at), so it
 *  may have been set. */
async function tellOfOpenSave(env: Env, link: LinkRow, maker: LinkMaker, setAt: string | null, tried: number): Promise<void> {
  const owner = await env.DB.prepare(`SELECT u.email AS email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(link.company_id).first<{ email: string | null }>();
  const brand = await companyBrand(env.DB, link.company_id);
  const company = maker.companyName.replace(/\s+/g, " ").trim().slice(0, 100);
  const level = link.level ? ` (${levelText(link.level as SecretLevel)})` : "";
  const at = setAt ?? new Date(tried).toISOString();
  const when = `on ${at.slice(0, 10)} at ${at.slice(11, 16)} UTC`;
  const text = [
    "Hi,",
    "",
    setAt
      ? `The secret ${link.name}${level} of ${company} was set through an open link ${when}. Nobody had to sign in, so we don't know who did it.`
      : `Someone sent a value for the secret ${link.name}${level} of ${company} through an open link ${when}. Something went wrong on our side, so we don't know whether it was saved. Ask your AI: "Is there a secret ${link.name} in ${company}?" If not, make a new link.`,
    "",
    `The link was made by ${maker.email}. It no longer works.`,
    "",
    `Didn't expect this? Tell your AI: "Delete the secret ${link.name}${level} of ${company}." Until then, apps that list it can use it.`,
    "",
    "OpenPolsia"
  ].join("\n");
  const to = [...new Set([owner?.email, maker.email].map((e) => String(e || "").trim().toLowerCase()))].filter((e) => e && !undeliverable(e));
  for (const [i, address] of to.entries()) {
    const sent = !!env.RESEND_API_KEY && (await sendPlatformEmail(env.RESEND_API_KEY, { to: address, subject: `${link.name} ${setAt ? "was" : "may have been"} set for ${company}`, text, brand }, `open-secret-${link.company_id}-${link.name}-${Date.parse(at)}-${i}`).catch(() => false));
    if (!sent) console.error("open secret link: email not sent", link.company_id);
  }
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

  // Opening and saving on the page, per address (curl and the move kit send many at once, each its own link)
  if (page && !(await withinMinute(env as MinuteRateEnv, 30, false, await ipLimitKey(request.headers.get("cf-connecting-ip"), "secret_link_ip")))) {
    return refuse(429, "Too many tries", "Try again in a minute.");
  }

  const token = url.pathname.slice(SECRET_LINK_PATH.length);
  const unknown = () => (page ? (drop(), deadLink()) : refuse(404, "", "This isn't a secret link. Ask your agent for a new one."));
  if (!known && !TOKEN.test(token)) return unknown();
  const hash = known ?? (await hashOf(token));
  const via = known ? "chat" : isForm ? "page" : "curl";
  // (*: the level and open columns, once migrations 0100 and 0216 are applied)
  const link = await env.DB.prepare(`SELECT * FROM mcp_secret_link WHERE token_hash = ?`)
    .bind(hash)
    .first<LinkRow>();
  if (!link) return unknown();
  if (link.open) return page ? openLink(request, env, ctx, link, hash) : unknown();
  const used = () => refuse(410, "Link used", "This link was used already: each works once. Ask your agent for a new one (uploadSecretLink).");
  const expired = () => refuse(410, "Link expired", `This link expired (they work ${MINUTES} minutes). Ask your agent for a new one (uploadSecretLink).`);
  const revoked = () => refuse(403, "Link revoked", "The connection that made this link was revoked, or it lost access to the company.");
  if (link.used_at) return used();
  if (Number(link.expires_at) <= Date.now()) return expired();
  const maker = await linkMaker(env, link);
  if (!maker) return revoked();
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
  if (!page && !known && (link.replace === 1 || link.level === "account")) return refuse(403, "Not allowed", PAGE_ONLY);
  // The page and its form: who made it, the owner or an admin, signed in
  let person: { id: string; email: string } | null = null;
  if (page) {
    const session = (await auth?.api.getSession({ headers: request.headers }).catch(() => null)) ?? null;
    if (!session || !(await saverRole(env.DB, link, maker, session.user.id))) {
      drop();
      if (read && url.searchParams.get("signin") === "1") return signInRedirect(request, url.pathname, { switchAccount: !!session });
      const who = link.level === "account" ? "owner" : maker.role === "member" ? "member" : "admin";
      return html(secretSignInHTML({ companyName: maker.companyName, who, signedInAs: session ? String(session.user.email || "") : undefined }), session ? 403 : 401);
    }
    person = { id: session.user.id, email: String(session.user.email || "") };
  }
  const instructions = page ? await stepsOf(env.DB, hash) : undefined;
  const form = (status: number, error?: string) =>
    html(
      secretFormHTML({
        name: link.name,
        companyName: maker.companyName,
        email: person!.email,
        replaces: link.replace === 1,
        minutesLeft: Math.ceil((Number(link.expires_at) - Date.now()) / 60_000),
        level: link.level ? levelText(link.level as SecretLevel) : undefined,
        instructions,
        stepsBy: person!.id === maker.userId ? undefined : maker.email,
        error
      }),
      status
    );
  if (read) return form(200);

  // The value, checked before the link is taken (a typo doesn't spend it)
  const got = await valueIn(request, isForm);
  if ("error" in got) {
    const hint = got.empty ? " Send it as the body: printf %s \"$VALUE\" | curl -sS -X PUT --data-binary @- '<this url>'." : "";
    return page ? form(got.status, got.error) : json({ error: got.error + hint }, got.status);
  }

  const now = Date.now();
  const taken = await takeLink(env.DB, hash, now);
  if (!taken) return Number(link.expires_at) <= now ? expired() : used();
  // The grant, its maker and who is signed in again, as they are now
  const still = await linkMaker(env, link);
  const role = still && (person ? await saverRole(env.DB, link, still, person.id) : still.role);
  if (!still || !role || (link.level === "account" && role !== "owner")) {
    await taken.back();
    return revoked();
  }
  const { grant } = still;
  const stub = companyDo(env, link.company_id) as unknown as SecretStub;
  let out: SecretSaveAnswer;
  let threw = false;
  try {
    out = await stub.mcpSecret(link.name, got.value, still.role === "member" || (!page && !known), link.level || undefined, person?.id ?? grant.user_id);
  } catch (e) {
    // It may have been saved: the link stays used
    threw = true;
    console.error("mcp secret link failed", String((e as Error)?.name || "error").slice(0, 60));
    out = { ok: false, error: "Something went wrong on our side. Ask your agent for a new link and try again in a minute." };
  }
  // Refused by the company (nothing saved): the link can be tried again while it is valid
  if (!out.ok && !threw) await taken.back();
  ctx.waitUntil(logSave(env, link, grant, via, out.ok, now));
  // The company's activity (audit.ts): the name only, never the value; who saved it, not who made the link
  const entry = { companyId: link.company_id, via: known ? "chat" : "link", action: "secretLink", detail: argsSummary({ name: link.name }), ok: out.ok };
  ctx.waitUntil(person ? recordAudit(env.DB, { ...entry, kind: "user", actorId: person.id, label: person.email, signedIn: "website" }) : recordGrantAudit(env.DB, grant.id, entry));
  if (!out.ok) {
    const status = threw ? 500 : 400;
    if (!page) return json({ error: out.error }, status);
    return threw ? html(secretStateHTML("Not saved", out.error), status) : form(status, out.error);
  }
  const late = out.visitors;
  return page ? html(secretStateHTML("Saved", `${out.name} is saved.${late ? " " + late : ""} You can close this tab.`)) : json({ ok: true, name: out.name, ...(late ? { visitors: late } : {}) });
}

// ---------- The link: the company DO's side ----------

/** Whether an open link can still add this name here: it doesn't exist, no
 *  app gets it already (memberAddError), and there is room. null: that can't
 *  be told now. */
export async function secretNameFree(d: McpDeps, name: string, rawLevel?: string): Promise<boolean | null> {
  const level = parseLevel(rawLevel);
  if (typeof level !== "string" || level === "account") return false;
  if (secretExists(d.sql, name, level) || secretCount(d.sql, level) >= MAX_SECRETS) return false;
  const account = await accountSecretsFor(d.db, d.sql, d.companyId);
  if (account.failed) return null;
  return !memberAddError(d.sql, account, name, level, "An open link");
}

/** Store a value that came by link (the worker checked the link and the
 *  grant): at the link's level (the company's when none), then the same
 *  step after, and one note in the company chat (the name only). Once
 *  saved it answers ok, whatever fails after (the worker would give the
 *  link back). An account secret only from the company's owner (userId:
 *  who saved it), into their account. open: it came through an open link. */
export async function receiveSecret(d: McpDeps, name: string, value: string, onlyNew = false, rawLevel?: string, userId?: string, open = false): Promise<SecretSaveAnswer> {
  const level = parseLevel(rawLevel);
  if (typeof level !== "string") return { ok: false, error: level.error };
  if (open && (!onlyNew || level === "account")) return { ok: false, error: "An open link adds new secrets only." };
  // A member's link, curl's PUT and an open link add new secrets only
  // (members.ts), and never one that would change what an app gets now
  // (secrets.ts memberAddError): asked in the save itself, right before the
  // INSERT, so a name that appears meanwhile is seen
  const account = onlyNew && level !== "account" ? await accountSecretsFor(d.db, d.sql, d.companyId) : null;
  const refuse = account ? () => memberAddError(d.sql, account, String(name).trim().toUpperCase(), level, open ? "An open link" : "A member") : undefined;
  let accountOf: string | undefined;
  if (level === "account") {
    const owner = (await d.db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(d.companyId).first<{ user_id: string }>())?.user_id;
    if (!owner || owner !== userId) return { ok: false, error: "Only the company's owner adds account secrets." };
    accountOf = owner;
  }
  const authSecret = d.env?.BETTER_AUTH_SECRET || "";
  const out = accountOf ? await saveAccountSecret(d.db, authSecret, accountOf, { name, value }) : await saveSecret(d.sql, authSecret, d.companyId, { name, value }, level, { onlyNew, refuse, openLink: open });
  if ("error" in out) return { ok: false, error: out.error };
  try {
    await d.onSecretChange?.(out.secret.name, true, accountOf);
    d.onDataChange?.("secrets");
    const where = level === "company" ? "" : ` (${levelText(level)})`;
    const note = open ? `Someone set the secret ${noteValue(out.secret.name)}${where} through an open link, without signing in.` : `${MCP_NOTE_LABEL} set the secret ${noteValue(out.secret.name)}${where} through a one-time link.`;
    if (chatNote(d.sql, note, "mcp")) d.onDataChange?.("chat");
  } catch (e) {
    console.error("secret saved, the step after failed", String((e as Error)?.message || e).slice(0, 200));
  }
  return { ok: true, name: out.secret.name, setAt: out.secret.setAt };
}
