// env.COMPANY's work in the company DO (app-company.ts is the binding; the
// rules are at its top). One call: who the app's request signs in (the
// helper's session cookie or the agent's proof, sealed with that app
// environment's AUTH_SECRET), their role now, the role the MCP's tool for
// it needs (tool-roles.ts), the same-origin rule for writes; then the MCP's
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
import { atLeast, companyPeople, personByEmail, type Role } from "../../platform/members";
import { toolRole } from "../../platform/tool-roles";
import { recordAudit } from "../../platform/audit";
import { readContexts } from "../../platform/company-context";
import { storedDomainSummaries } from "../domains/domain-setup";
import { brandSiteOrigin, unsealForApp } from "./app-auth";
import { APP_COMPANY_OPS, type AppCompanyAnswer, type AppCompanyCreds, type AppCompanyOp } from "./app-company";
import type { AppEnv } from "./app-serve";
import type { CompanyApps } from "./apps";
import type { ToolContext } from "../../mcp/tools/context";

export const APP_COMPANY_LIMITS = {
  /** uploadFile: what one RPC call carries comfortably (Cloudflare's cap is 32 MiB) */
  uploadBytes: 25 * 1024 * 1024,
  /** writeFile: a path or a document's text */
  pathChars: 300,
  /** editFile: edits in one call (the MCP's editFile: 50) */
  edits: 50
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
  writeFile: "writeFile",
  editFile: "editFile",
  uploadFile: "uploadFiles",
  deleteFile: "deleteFile"
};

/** Who the app's request is: the helper's session (only one from its
 *  verified flows: src "platform", as user.team) or the agent's proof
 *  (callApp; its request, body and CSRF check are the helper's handleAuth's).
 *  sameOrigin: a write may go through. */
export async function callerOf(key: string, creds: AppCompanyCreds): Promise<{ email: string; name: string | null; sameOrigin: boolean; agent: boolean } | null> {
  const okEmail = (e: unknown): e is string => typeof e === "string" && e.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(e);
  // As getUser: with the agent's header only the proof counts, never a cookie
  if (creds?.agent) {
    const a = await unsealForApp<{ email?: unknown; name?: unknown; exp: number }>(key, "agent", creds.agent);
    return a && okEmail(a.email) ? { email: a.email.toLowerCase(), name: typeof a.name === "string" ? a.name : null, sameOrigin: true, agent: true } : null;
  }
  const s = await unsealForApp<{ user?: { email?: unknown; name?: unknown }; src?: unknown; exp: number }>(key, "session", creds?.session);
  if (!s || s.src !== "platform" || !okEmail(s.user?.email)) return null;
  return { email: s.user!.email.toLowerCase(), name: typeof s.user!.name === "string" ? s.user!.name : null, sameOrigin: creds.site === "same-origin", agent: false };
}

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
  // The app environment signs in now: its key (and only its own)
  const key = await deps.apps.authSessionKey(app, env);
  if (!key) return fail(`env.COMPANY needs sign-in: the ${env} version of ${app} has no "auth": true (or it is turned off).`, 409);
  const who = await callerOf(key, creds);
  if (!who) return fail("Nobody is signed in to this app (or the session expired): /auth/login.", 401);
  // Their role in this company now (a removal counts at once)
  const person = await personByEmail(deps.db, deps.companyId, who.email);
  if (!person) return fail(`${who.email} isn't in this company's team.`, 403);
  const tool = APP_COMPANY_TOOL[op];
  const write = APP_COMPANY_OPS[op];
  const path = write || op === "readFile" || op === "fileLink" ? cleanPath(args[0]) : null;
  const audit = (ok: boolean) =>
    write
      ? recordAudit(deps.db, { companyId: deps.companyId, kind: "user", actorId: person.userId, label: who.email, via: `app ${app}`.slice(0, 64), action: tool === "uploadFiles" ? "uploadFile" : tool, detail: path ? `path: ${path}` : null, ok })
      : Promise.resolve();
  const need = toolRole(tool, {});
  const role: Role = need === "member" || need === "admin" || need === "owner" ? need : "owner";
  if (!atLeast(person.role, role)) {
    await audit(false);
    return fail(`${op} needs ${role === "admin" ? "an admin" : role === "owner" ? "the owner" : "a member"} of the company; ${who.email} is ${person.role === "admin" ? "an admin" : person.role === "owner" ? "the owner" : "a member"}.`, 403);
  }
  // Other sites' pages (other apps on the apps domain are same-site) can't write
  if (write && !who.sameOrigin) {
    await audit(false);
    return fail("Writes to the company's files only from this app's own pages (a form or fetch on this site).", 403);
  }
  if (op === "me") return { ok: true, data: { email: who.email, name: who.name ?? person.name, role: person.role } };

  const caller: McpCaller = {
    userId: person.userId,
    grantId: `app:${app}:${env}:${person.userId}`,
    client: `app ${app}`,
    // fileLink's links and the apps' addresses: on the company's brand's site
    origin: await brandSiteOrigin({ DB: deps.db, BETTER_AUTH_URL: deps.env?.BETTER_AUTH_URL ?? "" }, deps.companyId).catch(() => "https://openpolsia.com"),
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
