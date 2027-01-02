// env.COMPANY's work in the company DO (app-company.ts is the binding; the
// rules are at its top). One call: who the app's request signs in (only the
// platform's pass, app-auth.ts COMPANY_PASS: never anything sealed with the
// app's AUTH_SECRET), the helper's rules for a request from another site,
// a burst limit per person, their role now, the role the MCP's tool for it
// needs (tool-roles.ts), the same-origin rule for writes; then the MCP's
// own tools (mcp-tools.ts mcpRunTool: the same paths, limits, trash and
// notes) with a caller that names the app, so the log says "<email> via the
// app `admin` ...", and each write in the company's activity (audit.ts).
// What a tool says for an agent (untrusted markers around a document) an
// app doesn't need: readFile, apps, members, domains and overview read the
// same data plainly.
import { isBase64Title, isImageTitle } from "../files/images";
import { apiPath, filesApi } from "../../mcp/mcp-files";
import { parseFilesTarget } from "../files/files";
import { firmMdAlias } from "../../platform/firm-md";
import { mcpContext, mcpRunTool, noteValue, type McpCaller, type McpDeps } from "../../mcp/mcp-tools";
import { mcpNote } from "../../mcp/mcp-note";
import { STILL_RUNNING, oneAtATime } from "../shell/queue";
import { atLeast, companyPeople, type Role } from "../../platform/members";
import { holdsCustomerData } from "../../platform/subprocessors";
import { toolRole } from "../../platform/tool-roles";
import { recordAudit } from "../../platform/audit";
import { readContexts } from "../../platform/company-context";
import { storedDomainSummaries } from "../domains/domain-setup";
import { COMPANY_PASS, brandSiteOrigin, sign, unsign, type CompanyPass, type PassKey, type PassTarget } from "./app-auth";
import type { AppCompanyAnswer, AppCompanyCreds, AppCompanyDoor, AppCompanyOp, AppCompanyProps } from "./app-company";
import { companySink, usageBuffer } from "../../platform/usage";
import { isMemberRole, withMembers } from "../../platform/members";
import { RpcTarget } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import type { AppEnv } from "./app-serve";
import type { CompanyApps } from "./apps";
import type { ToolContext } from "../../mcp/tools/context";
import { MAILBOX_COMPANY, sendPlatformEmail } from "../email/mail";
import { companyBrand } from "../../platform/brand";
import { readyThreads } from "../email/mailbox";
import { filesOf, mailFile } from "../email/mail-files";
import { mailHtml, withHtml } from "../email/mail-html";
import { cancelMail, plannedMail, sendFromMailApp, sendPlanned } from "../email/mailbox-send";
import { FOLDER_IDS, addresses, mailChanges, markSeen, moveMail, type MailFolder } from "../email/mail-folders";
import { FILE_LINK_TTL_MS, makeFileLink } from "../../mcp/mcp-files";
import { CARD_TABLE_SQL } from "../../platform/cards";
import { companyDo } from "../../platform/company-region";
import { answerSocial, deletePhone, pageCursor, readPhone, readSocial } from "./app-company-inbox";

/** The calls, and whether each writes. */
export const APP_COMPANY_OPS = {
  me: false,
  overview: false,
  listFiles: false,
  readFile: false,
  fileLink: false,
  apps: false,
  domains: false,
  members: false,
  usage: false,
  mail: false,
  mailFile: false,
  mailHtml: false,
  sendMail: true,
  cancelMail: true,
  moveMail: true,
  markSeen: true,
  social: false,
  phone: false,
  answerSocial: true,
  deletePhone: true,
  writeFile: true,
  editFile: true,
  uploadFile: true,
  deleteFile: true
} as const satisfies Record<AppCompanyOp, boolean>;

// (app-auth.ts COMPANY_PASS: not imported, this part stays small)
const PASS_COOKIE = "__Host-op_pass";
const PASS_HEADER = "x-openpolsia-pass";

function cookie(header: string | null, name: string): string | null {
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** The credentials in a request's headers (a Headers, or a plain object of them) and its method. */
export function credsOf(headers: unknown, method: string): AppCompanyCreds {
  const get = (n: string): string | null => {
    if (headers && typeof (headers as Headers).get === "function") return (headers as Headers).get(n);
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) if (k.toLowerCase() === n && typeof v === "string") return v;
    }
    return null;
  };
  const cap = (v: string | null, max: number) => (v && v.length <= max ? v : null);
  return {
    pass: cap(cookie(get("cookie"), PASS_COOKIE), 4096),
    agentPass: cap(get(PASS_HEADER), 4096),
    method: String(method).toUpperCase().slice(0, 16),
    upgrade: cap(get("upgrade"), 64),
    origin: cap(get("origin"), 300),
    host: cap(get("host"), 300),
    site: cap(get("sec-fetch-site"), 32),
    mode: cap(get("sec-fetch-mode"), 32)
  };
}

/** One call to the company DO, counted as one of the app's outgoing requests. */
export async function appCompanyCall(env: Env, p: AppCompanyProps, creds: AppCompanyCreds, op: AppCompanyOp, args: unknown[], waitUntil: (x: Promise<unknown>) => void): Promise<AppCompanyAnswer> {
  if (!p.companyId || !p.app || (p.env !== "preview" && p.env !== "production")) return { error: "env.COMPANY isn't available for this app.", status: 503 };
  usageBuffer.add(companySink(env), p.companyId, p.app, "fetches", 1, waitUntil);
  try {
    const door = companyDo(env, p.companyId) as unknown as AppCompanyDoor;
    return await door.appCompanyCall(p.app, p.env, creds, op, args);
  } catch (e) {
    console.error("app company call failed", op, String((e as Error)?.message || e).slice(0, 200));
    // (no answer: an email may have gone out)
    return { error: "env.COMPANY: something went wrong. Try again.", status: 503, ...(op === "sendMail" ? { unsure: true as const } : {}) };
  }
}


/** env.COMPANY.as's work (AppCompany, app-company.ts): the request's
 *  credentials, the company DO's check, the session; null: nobody with
 *  access (401, 403). */
export async function appCompanyAs(env: Env, p: AppCompanyProps, headers: unknown, method: string, waitUntil: (x: Promise<unknown>) => void): Promise<AppCompanySession | null> {
  const creds = credsOf(headers, method);
  if (!creds.pass && !creds.agentPass) return null;
  const out = await appCompanyCall(env, p, creds, "me", [], waitUntil);
  if ("error" in out) {
    if (out.status === 401 || out.status === 403) return null;
    throw new Error(out.error);
  }
  return new AppCompanySession({ env, p, creds, waitUntil });
}

/** roleByEmail's rule (members.ts: the company's own rows, a verified
 *  account) with who it is: their user id and name, or null when they
 *  aren't in the team now. */
export async function personByEmail(db: D1Database, companyId: string, email: string): Promise<{ userId: string; name: string | null; role: Role } | null> {
  const e = String(email || "").trim().toLowerCase();
  if (!companyId || !e) return null;
  const owner = await db
    .prepare(`SELECT u.id, u.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ? AND lower(u.email) = ? AND u.emailVerified = 1`)
    .bind(companyId, e)
    .first<{ id: string; name: string | null }>();
  if (owner) return { userId: String(owner.id), name: owner.name ?? null, role: "owner" };
  const m = await withMembers(
    () =>
      db
        .prepare(`SELECT m.role, u.id, u.name FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? AND lower(u.email) = ? AND u.emailVerified = 1`)
        .bind(companyId, e)
        .first<{ role: string; id: string; name: string | null }>(),
    () => null
  );
  return m && isMemberRole(m.role) ? { userId: String(m.id), name: m.name ?? null, role: m.role } : null;
}

export const APP_COMPANY_LIMITS = {
  /** uploadFile: what one RPC call carries comfortably (Cloudflare's cap is 32 MiB) */
  uploadBytes: 25 * 1024 * 1024,
  /** writeFile: a path or a document's text */
  pathChars: 300,
  /** editFile: edits in one call (the MCP's editFile: 50) */
  edits: 50,
  /** Calls per person (and company) a minute, in this company's object */
  perMinute: 120
} as const;

/** The MCP tool whose role each call needs (tool-roles.ts) and whose code
 *  it runs, where it runs one. domains: the overview's (it shows them). */
export const APP_COMPANY_TOOL: Record<AppCompanyOp, string> = {
  me: "whoami",
  overview: "overview",
  listFiles: "listFiles",
  readFile: "readFile",
  fileLink: "fileLink",
  apps: "listApps",
  domains: "overview",
  members: "members",
  usage: "appUsage",
  mail: "listMail",
  mailFile: "listMail",
  mailHtml: "listMail",
  sendMail: "sendMail",
  cancelMail: "sendMail",
  moveMail: "listMail",
  markSeen: "listMail",
  social: "socialInbox",
  phone: "phone",
  answerSocial: "replySocial",
  deletePhone: "phone",
  writeFile: "writeFile",
  editFile: "editFile",
  uploadFile: "uploadFiles",
  deleteFile: "deleteFile"
};

/** co.mail(): the company's own emails, for a mail app. Only the owner (the
 *  MCP's listMail: every member), and for now only in this one app of our
 *  own company, and only its live version: any member can deploy a preview,
 *  and its code would read what the owner who opens it may see. sendMail
 *  sends as the company, only for the owner signed in to the app (a POST from
 *  its own page): never for an AI that uses the app (useApp). */
export const APP_COMPANY_MAIL = { company: MAILBOX_COMPANY, app: "mail", page: 50, bodyChars: 200_000, pageChars: 2_000_000 } as const;

/** The request comes from the app's own origin: Sec-Fetch-Site, else its
 *  Origin against its Host (the helper's fromThisSite). */
export function sameOrigin(c: AppCompanyCreds): boolean {
  if (c.site) return c.site === "same-origin";
  return !!c.origin && !!c.host && (c.origin === `https://${c.host}` || c.origin === `http://${c.host}`);
}

/** The inbox's ops, all behind APP_COMPANY_MAIL's gate: the emails, and the
 *  social messages, texts and calls (app-company-inbox.ts) */
export const APP_COMPANY_INBOX: readonly AppCompanyOp[] = ["mail", "mailFile", "mailHtml", "sendMail", "cancelMail", "moveMail", "markSeen", "social", "phone", "answerSocial", "deletePhone"];

/** Who the app's request is: a pass the platform made for this app
 *  environment (a sign-in's, or callApp's for this method), under the
 *  helper's own rules (sessionUser): a WebSocket only from the app's own
 *  origin, a request that changes something (not GET or HEAD) only from
 *  its own pages. sameOrigin: a write may go through. null: no one. */
export async function callerOf(secret: string, target: PassKey, creds: AppCompanyCreds): Promise<{ email: string; sameOrigin: boolean; agent: boolean; pe: number } | null> {
  const okEmail = (e: unknown): e is string => typeof e === "string" && e.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(e);
  const method = String(creds?.method || "").toUpperCase();
  // callApp's: for this request only (the edge strips the header from visitors); its own CSRF check
  if (creds?.agentPass) {
    const a = await verifyCompanyPass(secret, target, creds.agentPass);
    return a && a.k === "a" && a.m === method && okEmail(a.e) ? { email: a.e, sameOrigin: true, agent: true, pe: a.pe } : null;
  }
  const s = await verifyCompanyPass(secret, target, creds?.pass);
  if (!s || s.k !== "s" || !okEmail(s.e)) return null;
  const own = sameOrigin(creds);
  // A WebSocket is a GET another site's page can open with the cookie
  if ((creds.upgrade || "").toLowerCase() === "websocket" && !own) return null;
  if (method !== "GET" && method !== "HEAD" && !own) return null;
  return { email: s.e, sameOrigin: own, agent: false, pe: s.pe };
}

/** Calls in this minute per company and person (this company's object). */
const burst = new Map<string, { at: number; n: number }>();
function burstOk(key: string, now = Date.now()): boolean {
  const b = burst.get(key);
  if (!b || now - b.at >= 60_000) {
    if (burst.size > 5000) burst.clear();
    burst.set(key, { at: now, n: 1 });
    return true;
  }
  return ++b.n <= APP_COMPANY_LIMITS.perMinute;
}
/** Tests: forget the minute's counts. */
export const resetAppCompanyBurst = () => burst.clear();

const fail = (error: string, status: number): AppCompanyAnswer => ({ error, status });
const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);
const cleanPath = (v: unknown): string | null => {
  const s = str(v, APP_COMPANY_LIMITS.pathChars);
  return s === null ? null : s.trim().replace(/^\/+/, "");
};

/** One MCP tool for the app's caller: its answer as data, or its error. */
async function runTool(ctx: ToolContext, name: string, input: Record<string, unknown>): Promise<AppCompanyAnswer> {
  const out = await mcpRunTool(ctx, name, input);
  if ("unknownTool" in out) return fail(`${name} isn't available.`, 503);
  const text = out.content.find((c) => c.type === "text")?.text ?? "null";
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (out.isError) return fail(typeof data?.error === "string" ? data.error : String(text).slice(0, 500), /^No (document|file|app)/.test(String(data?.error)) ? 404 : 400);
  return { ok: true, data };
}

/** The bytes of an upload: text as UTF-8, an ArrayBuffer or a typed array. */
function bytesOf(v: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof v === "string") return new TextEncoder().encode(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer);
  return null;
}

/** One call of env.COMPANY, in the company DO. */
export async function runAppCompany(
  deps: McpDeps & { apps: CompanyApps },
  call: { app: string; env: AppEnv; creds: AppCompanyCreds; op: string; args: unknown[] }
): Promise<AppCompanyAnswer> {
  const { app, env, creds } = call;
  if (!Object.prototype.hasOwnProperty.call(APP_COMPANY_OPS, call.op)) return fail(`env.COMPANY has no ${String(call.op).slice(0, 40)}.`, 404);
  const op = call.op as AppCompanyOp;
  const args = Array.isArray(call.args) ? call.args : [];
  // The cheap checks first, without I/O: the app environment signs in now
  // (its pass key), the pass's signature and time, where the request comes
  // from; then the limit; only then D1 (a fake cookie costs no D1 read)
  const key = deps.apps.passKey(app, env);
  const secret = deps.env?.BETTER_AUTH_SECRET;
  if (!key || !secret) return fail(`env.COMPANY needs sign-in: the ${env} version of ${app} has no "auth": true (or it is turned off).`, 409);
  const signedOut = fail("Nobody is signed in to this app with access to the company (or the sign-in is over 12 hours old): /auth/login.", 401);
  const who = creds && typeof creds === "object" ? await callerOf(secret, { ...key, companyId: deps.companyId }, creds) : null;
  if (!who) return signedOut;
  if (!burstOk(`${deps.companyId}|${who.email}`)) return fail(`env.COMPANY: at most ${APP_COMPANY_LIMITS.perMinute} calls a minute per person. Try again in a minute.`, 429);
  // The company's pass epoch now (kept ~20 s in this object): someone left since this pass was made: over
  const pe = await deps.apps.passEpochNow();
  if (pe === null) return fail("env.COMPANY can't check sign-ins right now. Try again in a minute.", 503);
  if (who.pe !== pe) return signedOut;
  // A company that holds customer data: not for someone signed in to an app (customer-data.ts), also with a pass
  // from before the switch; the founder's AI goes on
  try {
    if (!who.agent && (await holdsCustomerData(deps.db, deps.companyId))) return fail("This company only uses providers with a data processing agreement, and with that on, its files and details aren't open to people signed in to an app. An admin can change this on the company's page, under Stricter privacy.", 403);
  } catch {
    return fail("env.COMPANY can't check the company's settings right now. Try again in a minute.", 503);
  }
  // Their role in this company now (a removal counts at once)
  const person = await personByEmail(deps.db, deps.companyId, who.email);
  if (!person) return fail(`${who.email} isn't in this company's team.`, 403);
  const tool = APP_COMPANY_TOOL[op];
  const write = APP_COMPANY_OPS[op];
  const inbox = APP_COMPANY_INBOX.includes(op);
  const path = (write && !inbox) || op === "readFile" || op === "fileLink" ? cleanPath(args[0]) : null;
  // The files of the company's emails (mail-files.ts): only by mailFile, not for a member's other app
  const mailsOwn = deps.companySlug === MAILBOX_COMPANY && /^mail(\/|$)/.test(path ?? (op === "listFiles" ? cleanPath(args[0]) : null) ?? "");
  const audit = (ok: boolean) =>
    write && op !== "markSeen"
      ? recordAudit(deps.db, { companyId: deps.companyId, kind: "user", actorId: person.userId, label: who.email, via: `app ${app}`.slice(0, 64), signedIn: "app sign-in", action: inbox ? op : tool === "uploadFiles" ? "uploadFile" : tool, detail: op === "moveMail" ? `to ${str(args[1], 20) ?? ""}: ${Array.isArray(args[0]) ? args[0].length : 0} emails` : path ? `path: ${path}` : op === "sendMail" ? `email: ${str((args[0] as { id?: unknown } | null)?.id, 64) ?? ""}` : op === "cancelMail" ? `email: ${str(args[0], 64) ?? ""}` : inbox && /^(sm_[0-9a-f]{20}|(SM|MM|CA)[0-9a-f]{32})$/.test(String(args[0])) ? `id: ${args[0]}` : null, ok })
      : Promise.resolve();
  if (mailsOwn) return (await audit(false), fail("The files of the company's emails aren't open to apps.", 403));
  if (inbox && (deps.companySlug !== APP_COMPANY_MAIL.company || app !== APP_COMPANY_MAIL.app || env !== "production")) return fail(`env.COMPANY has no ${op} for this app.`, 404);
  const need = inbox ? "owner" : toolRole(tool, {});
  const role: Role = need === "member" || need === "admin" || need === "owner" ? need : "owner";
  if (!atLeast(person.role, role)) {
    await audit(false);
    return fail(`${op} needs ${role === "admin" ? "an admin" : role === "owner" ? "the owner" : "a member"} of the company; ${who.email} is ${person.role === "admin" ? "an admin" : person.role === "owner" ? "the owner" : "a member"}.`, 403);
  }
  // Other sites' pages (other apps on the apps domain are same-site) can't write
  if (write && !who.sameOrigin) {
    await audit(false);
    return fail(inbox ? `${op} only from this app's own pages (a form or fetch on this site).` : "Writes to the company's files only from this app's own pages (a form or fetch on this site).", 403);
  }
  // (its words may be hidden from a reader: an AI reads the text)
  if (op === "mailHtml" && who.agent) return fail("The formatted version of an email isn't for an AI: read its text.", 403);
  // Sending, moving, answering and deleting here are the owner's own press: no AI's (callApp's pass), no link's
  if (write && inbox && (who.agent || creds.method !== "POST")) {
    await audit(false);
    return fail(`${op} is only the owner's own press in the app (a POST).${op === "answerSocial" ? " To answer a social message as their AI: replySocial, which the owner approves." : ""}`, 403);
  }
  if (op === "me") return { ok: true, data: { email: who.email, name: person.name, role: person.role } };

  const caller: McpCaller = {
    userId: person.userId,
    grantId: `app:${app}:${env}:${person.userId}`,
    client: `app ${app}`,
    // fileLink's links and the apps' addresses: on the company's brand's site (a D1 read: only for those)
    origin: op === "fileLink" || op === "mailFile" || op === "apps" ? await brandSiteOrigin({ DB: deps.db, BETTER_AUTH_URL: deps.env?.BETTER_AUTH_URL ?? "" }, deps.companyId).catch(() => "https://openpolsia.com") : "https://openpolsia.com",
    role: person.role,
    actor: who.email,
    who: who.email,
    app
  };
  const ctx = mcpContext(deps, caller);
  const sql = ctx.sql;
  let out: AppCompanyAnswer;
  switch (op) {
    case "overview": {
      const [row, contexts, people, domains] = await Promise.all([
        deps.db.prepare(`SELECT description FROM "company" WHERE id = ?`).bind(deps.companyId).first<{ description: string | null }>().catch(() => null),
        readContexts(deps.db, [deps.companyId]),
        companyPeople(deps.db, deps.companyId),
        storedDomainSummaries(deps.db, deps.companyId).catch(() => [])
      ]);
      const c = contexts.get(deps.companyId);
      const documents = Number(([...sql.exec("SELECT COUNT(*) AS n FROM document")][0] as { n: number } | undefined)?.n) || 0;
      out = {
        ok: true,
        data: {
          name: deps.companyName,
          slug: deps.companySlug,
          description: row?.description ?? null,
          oneLiner: c?.oneLiner ?? null,
          stage: c?.stage ?? null,
          counts: { apps: deps.apps.list(deps.companySlug).length, documents, members: people.length, domains: domains.length }
        }
      };
      break;
    }
    case "listFiles": {
      const folder = str(args[0] ?? "", APP_COMPANY_LIMITS.pathChars);
      if (folder === null) return fail("listFiles(folder): a folder like \"plans/\" (\"\" for the top).", 400);
      out = await runTool(ctx, "listFiles", { folder, ...(typeof args[1] === "string" ? { cursor: args[1].slice(0, 1000) } : {}) });
      break;
    }
    case "readFile": {
      if (!path) return fail("readFile(path): a document's path or id, e.g. \"FIRM.md\".", 400);
      out = await readDocument(ctx, path);
      break;
    }
    case "fileLink": {
      if (!path) return fail("fileLink(path): a file's path, e.g. \"reports/q3.pdf\".", 400);
      out = await runTool(ctx, "fileLink", { path });
      const d = "ok" in out ? (out.data as { url?: string; path?: string; bytes?: number; expiresAt?: string }) : null;
      if (d) out = { ok: true, data: { url: d.url, path: d.path, bytes: d.bytes ?? null, expiresAt: d.expiresAt } };
      break;
    }
    case "apps": {
      await ctx.apps!.ownDomains().catch(() => ({}));
      out = {
        ok: true,
        data: ctx.apps!.list(deps.companySlug).map((a) => ({
          name: a.name,
          main: a.main,
          state: a.disabled ? "off" : a.production ? "live" : a.preview ? "preview" : "empty",
          liveUrl: a.liveUrl,
          lastDeploy: a.production?.created_at ?? null,
          previewDeploy: a.preview?.created_at ?? null
        }))
      };
      break;
    }
    case "domains":
      out = {
        ok: true,
        data: (await storedDomainSummaries(deps.db, deps.companyId)).map((d) => ({ hostname: d.hostname, app: d.app, env: d.env, live: d.live, status: d.badge, problem: d.problem }))
      };
      break;
    case "members":
      out = { ok: true, data: (await companyPeople(deps.db, deps.companyId)).map((p) => ({ name: p.name, email: p.email, role: p.role, since: String(p.since || "").slice(0, 10) || null })) };
      break;
    case "usage":
      out = await runTool(ctx, "appUsage", {});
      break;
    case "mail": {
      const first = args[0] === undefined || args[0] === null;
      const cursor = first ? null : /^([0-9TZ:.-]{10,30})\|([\w-]{1,64})$/.exec(str(args[0], 100) ?? "");
      if (!first && !cursor) return fail("mail(cursor): the cursor of the page before, or nothing for the newest.", 400);
      out = { ok: true, data: cursor ? readMail(sql, { at: cursor[1], id: cursor[2] }) : { ...readMail(sql, null), waiting: waitingReplies(sql), planned: plannedMail(sql, 20_000), changed: Number(args[1]) > 0 ? mailChanges(sql, Number(args[1])) : [] } };
      break;
    }
    case "mailFile": {
      const id = str(args[0], 64);
      const n = Number(args[1]);
      if (!id || !Number.isInteger(n)) return fail("mailFile(id, n): an email's id and the number of its file, as mail() gives them.", 400);
      if (!deps.env?.FILES) return fail("Files aren't available right now.", 503);
      const f = await mailFile({ env: deps.env, companyId: deps.companyId, sql, onSize: (d) => deps.apps.noteFilesDelta(d) }, id, n);
      if ("error" in f) return fail(f.error, f.status);
      // (in the trash, or deleted for good: it stays so)
      const there = await filesApi(ctx, "HEAD", apiPath(f.path));
      if (!there.ok) return fail(there.status === 404 ? "This file was deleted from the company's files." : "This file can't be had right now. Try again in a minute.", there.status === 404 ? 404 : 503);
      const e = Date.now() + FILE_LINK_TTL_MS;
      out = { ok: true, data: { ...f, url: await makeFileLink(secret, String(caller.origin), { c: deps.companyId, u: person.userId, p: f.path, e, n: f.name }), expiresAt: new Date(e).toISOString() } };
      break;
    }
    case "sendMail": {
      if (!deps.env?.FILES) return fail("Files aren't available right now.", 503);
      out = await sendFromMailApp({ ...ctx, resendApiKey: ctx.resendApiKey ?? "" }, { env: deps.env, companyId: deps.companyId, sql, onSize: (d) => deps.apps.noteFilesDelta(d) }, args[0]);
      if ("ok" in out) deps.onDataChange?.("email");
      break;
    }
    case "mailHtml": {
      const page = mailHtml(sql, str(args[0], 64) ?? "");
      if (!page) return fail("This email has no formatted version.", 404);
      out = { ok: true, data: page };
      break;
    }
    case "cancelMail": {
      if (!deps.env?.FILES) return fail("Files aren't available right now.", 503);
      out = await cancelMail({ env: deps.env, companyId: deps.companyId, sql, onSize: (d) => deps.apps.noteFilesDelta(d) }, str(args[0], 64) ?? "");
      if ("ok" in out) deps.onDataChange?.("email");
      break;
    }
    case "moveMail":
    case "markSeen": {
      const ids = args[0];
      if (!Array.isArray(ids) || !ids.length || ids.length > FOLDER_IDS || !ids.every((i) => typeof i === "string" && i.length <= 64)) return (await audit(false), fail(`${op}(ids, ...): a list of 1 to ${FOLDER_IDS} emails' ids.`, 400));
      if (op === "moveMail" && !["inbox", "archive", "spam", "trash"].includes(String(args[1]))) return (await audit(false), fail("moveMail(ids, folder): folder is inbox, archive, spam or trash.", 400));
      const n = op === "moveMail" ? moveMail(sql, ids, args[1] as MailFolder) : markSeen(sql, ids, args[1] !== false);
      deps.onDataChange?.("email");
      out = { ok: true, data: { emails: n } };
      break;
    }
    case "social":
    case "phone": {
      const cursor = args[0] === undefined || args[0] === null ? null : pageCursor(args[0]);
      if (cursor === undefined) return fail(`${op}(cursor): the cursor of the page before, or nothing for the newest.`, 400);
      out = op === "social" ? { ok: true, data: await readSocial(ctx, cursor) } : await readPhone(deps, cursor, who.agent);
      break;
    }
    case "answerSocial":
      out = await answerSocial(ctx, { id: args[0], text: args[1], opts: args[2] }, { by: who.email, userId: person.userId, app, draft: (input) => runTool(ctx, "replySocial", input) });
      break;
    case "deletePhone":
      out = await deletePhone(deps, args[0]);
      break;
    case "writeFile": {
      const content = str(args[1], Number.MAX_SAFE_INTEGER);
      if (!path || content === null) return (await audit(false), fail("writeFile(path, text): a document's path and its whole text.", 400));
      out = await runTool(ctx, "writeFile", { title: path, content });
      if ("ok" in out) out = { ok: true, data: compactWrite(out.data) };
      break;
    }
    case "editFile": {
      const edits = args[1];
      if (!path || !Array.isArray(edits) || !edits.length || edits.length > APP_COMPANY_LIMITS.edits) return (await audit(false), fail(`editFile(path, edits): edits is a list of 1 to ${APP_COMPANY_LIMITS.edits} { oldText, newText, replaceAll? }.`, 400));
      out = await runTool(ctx, "editFile", { title: path, edits });
      if ("ok" in out) out = { ok: true, data: { ...compactWrite(out.data), replaced: (out.data as { replaced?: number }).replaced } };
      break;
    }
    case "uploadFile":
      if (!path) return (await audit(false), fail("uploadFile(path, data, contentType): a file's path, e.g. \"reports/q3.pdf\".", 400));
      out = await uploadFile(ctx, path, args[1], args[2]);
      break;
    case "deleteFile":
      if (!path) return (await audit(false), fail("deleteFile(path): a document's or file's path.", 400));
      out = await runTool(ctx, "deleteFile", { path });
      break;
    default:
      return fail(`env.COMPANY has no ${op}.`, 404);
  }
  await audit("ok" in out);
  return out;
}

/** The mail app's planned emails whose time has come (the object's alarm) */
export async function sendPlannedMail(deps: McpDeps, apps: CompanyApps): Promise<void> {
  if (!deps.env?.FILES) throw new Error("no files");
  const over = await sendPlanned({ ...deps, resendApiKey: deps.resendApiKey ?? "" }, { env: deps.env, companyId: deps.companyId, sql: deps.sql, onSize: (d) => apps.noteFilesDelta(d) });
  deps.onDataChange?.("email");
  // (given up: the owner hears it, as of a scheduled post; nobody else planned it)
  if (!over.length || !deps.userEmail || !deps.resendApiKey || deps.mailDryRun) return;
  const text = ["Hi,", "", `${over.length === 1 ? "An email" : `${over.length} emails`} you planned didn't go out:`, "", ...over.flatMap((o) => [`- ${o.subject}`, `  ${o.error}`, ""]), "You find it in the mail app, with what you wrote."].join("\n");
  await sendPlatformEmail(deps.resendApiKey, { to: deps.userEmail, subject: over.length === 1 ? `Your planned email didn't go out: ${over[0].subject}`.slice(0, 150) : `${over.length} planned emails didn't go out`, text, brand: await companyBrand(deps.db, deps.companyId) }, `planned-mail-${deps.companyId}-${over.map((o) => o.id).join(",").slice(0, 100)}-${new Date().toISOString().slice(0, 13)}`).catch((e) => console.error("planned mail: owner not told", String(e).slice(0, 200)));
}

/** The drafted replies that wait for the founder in Approvals (draftReply),
 *  newest first. Approved, one is sent under the same id (cards.ts); one
 *  that was sent though its card waits again (a restart) is left out. To
 *  show only: it is changed, sent or rejected in Approvals. */
function waitingReplies(sql: any): Record<string, unknown>[] {
  sql.exec(CARD_TABLE_SQL);
  return [...sql.exec(
    `SELECT id, payload ->> '$.to' AS "to", coalesce(payload ->> '$.subject', '') AS subject, substr(coalesce(payload ->> '$.body', ''), 1, ?) AS body, payload ->> '$.inReplyToEmailId' AS inReplyTo, created_at AS at,
            payload -> '$.cc' AS cc, payload -> '$.bcc' AS bcc, payload -> '$.attachments' AS files
     FROM card WHERE kind = 'email_reply' AND status = 'pending' AND CASE WHEN json_valid(payload) THEN payload ->> '$.to' END IS NOT NULL AND id NOT IN (SELECT id FROM email) ORDER BY created_at DESC LIMIT 100`,
    APP_COMPANY_MAIL.bodyChars
  )].map(({ cc, bcc, files, ...r }: Record<string, any>) => ({
    ...r,
    // (who else gets it and its files: normalizePayload checked them)
    cc: addresses(cc),
    bcc: addresses(bcc),
    files: ((v) => (Array.isArray(v) ? v : []))(JSON.parse(files ?? "[]")).filter((f: any) => typeof f?.name === "string").map((f: { name: string; size: number }) => ({ name: f.name, size: f.size }))
  }));
}

/** The company's emails, newest first, a page at a time. As they are
 *  stored: someone else's words. The app shows them as text, never as HTML,
 *  and marks them itself when it hands them to an AI (the formatted version: mailHtml). Not the copies of a colleague's own mailbox
 *  (copied-mail.ts). */
function readMail(sql: any, before: { at: string; id: string } | null): { emails: Record<string, unknown>[]; cursor: string | null } {
  const emails: Record<string, unknown>[] = [];
  let chars = 0;
  let last: Record<string, any> | null = null;
  let more = false;
  readyThreads(sql);
  for (const e of sql.exec(
    `SELECT email.id, subject, body, from_addr, to_addr, reply_to, origin, created_at, thread, to_all, cc, bcc, folder, seen_at, spam FROM email LEFT JOIN email_more ON email_more.id = email.id
     WHERE copy_of IS NULL ${before ? "AND (created_at, email.id) < (?, ?)" : ""} ORDER BY created_at DESC, email.id DESC LIMIT ?`,
    ...(before ? [before.at, before.id] : []),
    APP_COMPANY_MAIL.page + 1
  ) as Iterable<Record<string, any>>) {
    if (emails.length >= APP_COMPANY_MAIL.page || chars >= APP_COMPANY_MAIL.pageChars) {
      more = true;
      break;
    }
    const body = String(e.body).slice(0, APP_COMPANY_MAIL.bodyChars);
    chars += body.length;
    last = e;
    emails.push({
      id: String(e.id),
      // Its conversation: the id of the first email in it (mailbox.ts)
      thread: String(e.thread ?? e.id),
      sent: e.origin === "sent",
      from: String(e.from_addr),
      to: String(e.to_addr),
      // Everyone it went to, as far as is known (a list, maybe empty)
      toAll: addresses(e.to_all),
      cc: addresses(e.cc),
      bcc: addresses(e.bcc),
      // inbox (also of one we sent), archive, spam or trash; why it came in as spam
      folder: e.folder ?? "inbox",
      seen: e.origin === "sent" || !!e.seen_at,
      spam: e.spam ?? null,
      replyTo: e.reply_to ?? null,
      subject: String(e.subject),
      body,
      cut: String(e.body).length > body.length,
      at: String(e.created_at)
    });
  }
  const files = filesOf(sql, emails.map((e) => String(e.id)));
  const html = withHtml(sql, emails.map((e) => String(e.id)));
  for (const e of emails) {
    e.files = files.get(String(e.id)) ?? [];
    e.html = html.has(String(e.id));
  }
  return { emails, cursor: more && last ? `${last.created_at}|${last.id}` : null };
}

/** writeFile's and editFile's answer for an app: what was written and what went to the trash. */
function compactWrite(d: any): Record<string, unknown> {
  return { id: d?.id, path: d?.title, ...(d?.created ? { created: true } : { updated: true }), ...(Array.isArray(d?.trashed) && d.trashed.length ? { trashed: d.trashed.map((t: any) => t?.id).filter(Boolean) } : {}) };
}

/** A document's text by id or path (the newest at a path, the one a deploy
 *  uses; FIRM.md for its older name), or what a file at the path is. */
async function readDocument(ctx: ToolContext, ref: string): Promise<AppCompanyAnswer> {
  const sql = ctx.sql;
  type Doc = { id: string; title: string; content: string; created_at: string };
  const atPath = (title: string) => [...sql.exec("SELECT id, title, content, created_at FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as Doc | undefined;
  const alias = firmMdAlias(ref);
  const doc = ([...sql.exec("SELECT id, title, content, created_at FROM document WHERE id = ?", ref)][0] as Doc | undefined) ?? (alias !== ref ? atPath(alias) : undefined) ?? atPath(ref);
  if (doc && !isBase64Title(String(doc.title))) return { ok: true, data: { id: String(doc.id), path: String(doc.title), content: String(doc.content), createdAt: String(doc.created_at) } };
  if (doc) return { ok: true, data: { id: String(doc.id), path: String(doc.title), kind: isImageTitle(String(doc.title)) ? "image" : "binary", content: null } };
  // A company file (R2)
  const t = parseFilesTarget(apiPath(ref));
  if (ctx.env?.FILES && !("error" in t) && !t.folder && !(t.scope.kind === "app" && !ctx.apps?.hasApp(t.scope.app))) {
    const res = await filesApi(ctx, "HEAD", apiPath(ref));
    if (res.ok) return { ok: true, data: { path: ref, kind: "file", bytes: Number(res.headers.get("content-length")) || 0, contentType: res.headers.get("content-type"), content: null } };
  }
  return fail(`No document or file ${ref}.`, 404);
}

/** A file into the company's files (or an app's), as the MCP's copyFile
 *  puts one: what is there goes to the trash first. */
async function uploadFile(ctx: ToolContext, path: string, data: unknown, contentType: unknown): Promise<AppCompanyAnswer> {
  if (!ctx.env?.FILES) return fail("Files aren't available right now.", 503);
  const bytes = bytesOf(data);
  if (!bytes) return fail("uploadFile(path, data, contentType): data is text, an ArrayBuffer or a Uint8Array.", 400);
  if (bytes.byteLength > APP_COMPANY_LIMITS.uploadBytes) return fail(`A file through env.COMPANY can be at most ${APP_COMPANY_LIMITS.uploadBytes / 1024 / 1024} MB.`, 413);
  const t = parseFilesTarget(apiPath(path));
  if ("error" in t) return fail(t.error, 400);
  if (t.folder) return fail("Give a file name, not a folder.", 400);
  if (t.scope.kind === "app" && !ctx.apps?.hasApp(t.scope.app)) return fail(`No app named "${t.scope.app}".`, 404);
  const type = typeof contentType === "string" && contentType.length <= 200 ? contentType : undefined;
  const done = await oneAtATime(ctx.companyId, async (): Promise<AppCompanyAnswer> => {
    let trashed: string[] | undefined;
    const old = await filesApi(ctx, "HEAD", apiPath(path));
    if (old.ok) {
      const del = await filesApi(ctx, "DELETE", apiPath(path));
      const o = (await del.json().catch(() => ({}))) as { trashed?: { id: string }[]; error?: string };
      if (!del.ok) return fail(`${path} is there already and couldn't go to the trash: ${String(o.error || "try again")}`, del.status === 404 ? 409 : del.status);
      trashed = (o.trashed || []).map((x) => x.id);
    } else if (old.status !== 404) return fail(String(((await old.json().catch(() => ({}))) as { error?: string }).error || "Couldn't check the path."), old.status);
    const res = await filesApi(ctx, "PUT", apiPath(path), type ? { "content-type": type } : undefined, bytes);
    const o = (await res.json().catch(() => ({}))) as { saved?: { size: number; contentType: string }; error?: string };
    if (!res.ok || !o.saved) return fail(String(o.error || "Not saved.") + (trashed?.length ? ` The earlier ${path} is in the trash.` : ""), res.ok ? 503 : res.status);
    mcpNote(ctx, `uploaded the file ${noteValue(path)}${trashed?.length ? " (the earlier one is in the trash)" : ""}`);
    return { ok: true, data: { path, bytes: o.saved.size, contentType: o.saved.contentType, ...(trashed?.length ? { trashed } : {}) } };
  });
  return done ?? fail(STILL_RUNNING, 503);
}

// ---------- The pass (app-auth.ts COMPANY_PASS): made and checked here, with the second part ----------

export const passPurpose = (t: PassKey) => `company-pass|${t.companyId}|${t.app}|${t.env}|${t.epoch}|${t.salt || ""}`;

export async function signCompanyPass(secret: string, target: PassTarget, email: string, o: { kind: "s" | "a"; method?: string; now?: number } = { kind: "s" }): Promise<string> {
  const now = o.now ?? Date.now();
  const pass: CompanyPass = { e: String(email).trim().toLowerCase(), k: o.kind, ...(o.kind === "a" ? { m: String(o.method || "GET").toUpperCase() } : {}), pe: target.pe, exp: now + (o.kind === "a" ? COMPANY_PASS.agentMs : COMPANY_PASS.sessionMs) };
  return sign(secret, passPurpose(target), pass);
}

/** The pass for a person the platform verified (the company DO's
 *  appCompanyPass: the broker's /verify). */
export async function mintCompanyPass(secret: string, target: PassTarget, email: string): Promise<string> {
  return signCompanyPass(secret, target, email, { kind: "s" });
}

/** A pass of this app environment, its signature and time (no I/O: the
 *  company's pass epoch in it is checked after, runAppCompany); else null. */
export async function verifyCompanyPass(secret: string, target: PassKey, token: string | null | undefined): Promise<CompanyPass | null> {
  if (typeof token !== "string" || token.length < 20) return null;
  const p = await unsign<CompanyPass>(secret, passPurpose(target), token);
  if (!p || typeof p.e !== "string" || !p.e.includes("@") || (p.k !== "s" && p.k !== "a") || typeof p.pe !== "number") return null;
  // (no pass lives longer than its kind's time, whatever it says)
  if (p.exp > Date.now() + (p.k === "a" ? COMPANY_PASS.agentMs : COMPANY_PASS.sessionMs) + 60_000) return null;
  return p;
}

// ---------- The session the app gets (env.COMPANY.as's answer) ----------

/** What a session holds, out of the app's reach (RPC shows an RpcTarget's
 *  prototype methods only, never its own fields; this isn't even one). */
export interface Held {
  env: Env;
  p: AppCompanyProps;
  creds: AppCompanyCreds;
  waitUntil: (p: Promise<unknown>) => void;
}
const held = new WeakMap<object, Held>();
async function sessionCall(s: object, op: AppCompanyOp, args: unknown[]): Promise<any> {
  const h = held.get(s);
  if (!h) throw new Error("env.COMPANY: this session isn't valid.");
  const out = await appCompanyCall(h.env, h.p, h.creds, op, args, h.waitUntil);
  if ("error" in out) throw new Error(out.error);
  return out.data;
}

/** The company, for one signed-in person (env.COMPANY.as's answer). Each
 *  call is checked again in the company DO: a removal counts at once. */
export class AppCompanySession extends RpcTarget {
  constructor(h: Held) {
    super();
    held.set(this, h);
  }
  /** { email, name, role } */
  me() {
    return sessionCall(this, "me", []);
  }
  /** { name, slug, description, oneLiner, counts: { apps, documents, members, domains } } */
  overview() {
    return sessionCall(this, "overview", []);
  }
  /** A folder's documents, files and subfolders ("" the top; "plans/") */
  listFiles(folder?: string, cursor?: string) {
    return sessionCall(this, "listFiles", [folder ?? "", cursor]);
  }
  /** A document's text by path or id: { id, path, content, createdAt }; a file: its size and type (fileLink downloads it) */
  readFile(path: string) {
    return sessionCall(this, "readFile", [path]);
  }
  /** A download link for a file (15 minutes, 3 downloads, only while this person is in the team) */
  fileLink(path: string) {
    return sessionCall(this, "fileLink", [path]);
  }
  /** The company's apps: name, state, live address, last deploys */
  apps() {
    return sessionCall(this, "apps", []);
  }
  /** The company's own domains: hostname, app, live, status */
  domains() {
    return sessionCall(this, "domains", []);
  }
  /** The team: name, email, role, since */
  members() {
    return sessionCall(this, "members", []);
  }
  /** This month's usage cost, per app, against the budget */
  usage() {
    return sessionCall(this, "usage", []);
  }
  /** The company's emails, newest first: { emails: [{ id, thread, sent, from, to, toAll, cc, bcc, folder, seen, spam, html, replyTo, subject, body, cut, at, files: [{ n, name, path, size, type, inline }] }], cursor }; cursor: the next page, or null; the first page also has waiting: [{ id, to, subject, body, inReplyTo, at }], the drafted replies that wait in Approvals (sent, one keeps its id), planned: [{ id, to, cc, bcc, from, subject, body, formatted, answers, files, sendAt, failed, retry, unsure }], what sendMail keeps until its time (failed: why it didn't go out then; retry: when it is tried again, or null), and, with since (ms), changed: [{ id, folder, seen, at }], what was moved or read since, oldest first, at most 500. Only our own company's mail app (APP_COMPANY_MAIL) */
  mail(cursor?: string, since?: number) {
    return sessionCall(this, "mail", [cursor, since]);
  }
  /** A file of an email (its id, the file's n): { url, name, size, type, expiresAt }, url a download link as fileLink's. Someone else's file: never open it on the app's own page */
  mailFile(id: string, n: number) {
    return sessionCall(this, "mailFile", [id, n]);
  }
  /** Send an email as the company, when the owner presses Send in the app (a POST from its own page; never for an AI): { id, to: [], cc: [], bcc: [], subject, body, from, answers, files: [{ name, data } | { email, n }], formatted, sendAt }. formatted: body is Markdown and goes out formatted, and as text. sendAt: an ISO time up to a year ahead; the answer is then { sent: false, planned, id }, and it goes out by itself at that time, if it still may; the same id again changes it, or without sendAt sends it now (its files: { email: id, n }). id is the app's own and the sent email's, and goes out once. { sent: true, id, note }, or { sent: false, error, unsure }; unsure: it may have gone out (again only with the same id and mail) */
  async sendMail(mail: Record<string, unknown>) {
    const h = held.get(this);
    if (!h) throw new Error("env.COMPANY: this session isn't valid.");
    const out = await appCompanyCall(h.env, h.p, h.creds, "sendMail", [mail], h.waitUntil);
    return "error" in out ? { sent: false, error: out.error, unsure: out.unsure === true } : out.data;
  }
  /** Take back a planned email before it goes out, or one that didn't, with its files: { cancelled: true }; the same id can be sent again */
  cancelMail(id: string) {
    return sessionCall(this, "cancelMail", [id]);
  }
  /** The formatted version of an email (mail()'s html says it has one): { html, cids: { its content id: the file's n } }. Someone else's page, refused to an AI. Show it only through the srcdoc property of an iframe (never innerHTML, never served from the app's address) whose sandbox is allow-popups allow-popups-to-escape-sandbox and nothing more (no scripts, same origin, forms or top navigation), with this before its own html: a policy "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'" (pictures from elsewhere only when the owner asks) and <base target="_blank">. A cid: address in it is percent-encoded: decode it, look it up in cids (own keys only), and put the file in as a data: URL */
  mailHtml(id: string) {
    return sessionCall(this, "mailHtml", [id]);
  }
  /** Move emails (their ids) to inbox, archive, spam or trash: { emails }. Into spam or out of it: the next ones of their senders follow */
  moveMail(ids: string[], folder: string) {
    return sessionCall(this, "moveMail", [ids, folder]);
  }
  /** These emails are read (or, with false, not): { emails } */
  markSeen(ids: string[], seen = true) {
    return sessionCall(this, "markSeen", [ids, seen]);
  }
  /** The social inbox, newest first: { messages, accounts: [{ key, network, label, name, number, personal, read }], cursor } (app-company-inbox.ts readSocial; name: the username, page or WhatsApp name, or null; number: only on WhatsApp, also on its messages: as phone()'s numbers have it, but it may be one given back since; personal: a team member's own account; read, only on those: whether its messages are here, where its person shares it, or it is listed by name only). Only our own company's mail app, as mail() */
  social(cursor?: string) {
    return sessionCall(this, "social", [cursor]);
  }
  /** Answer one social message now, as the owner's own press: opts { mode: "reply" | "dm" | "private_reply", repliedAt: the message's repliedAt as the page showed it, again: true to send although an earlier answer may have gone out (unsure) }; { sent, result } */
  answerSocial(id: string, text: string, opts: unknown) {
    return sessionCall(this, "answerSocial", [id, text, opts]);
  }
  /** The texts and calls of the company's numbers, newest first: { items, numbers, names, cursor } (app-company-inbox.ts readPhone; names: number -> what the founder calls it, where it has one) */
  phone(cursor?: string) {
    return sessionCall(this, "phone", [cursor]);
  }
  /** Delete one text or call for good: { deleted, app: whether the phone app deleted its line too } */
  deletePhone(id: string) {
    return sessionCall(this, "deletePhone", [id]);
  }
  /** Write a whole document (its earlier version goes to the trash) */
  writeFile(path: string, content: string) {
    return sessionCall(this, "writeFile", [path, content]);
  }
  /** Change parts of a document: edits [{ oldText, newText, replaceAll? }], all or none */
  editFile(path: string, edits: unknown) {
    return sessionCall(this, "editFile", [path, edits]);
  }
  /** Store a file (bytes or text); one already there goes to the trash */
  uploadFile(path: string, data: unknown, contentType?: string) {
    return sessionCall(this, "uploadFile", [path, data, contentType]);
  }
  /** Delete a document or file into the trash (7 days) */
  deleteFile(path: string) {
    return sessionCall(this, "deleteFile", [path]);
  }
}

