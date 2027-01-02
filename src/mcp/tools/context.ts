// What every company tool gets (src/tools/): the company DO's SQL and
// bindings, who calls, and the hooks the DO passes in. The tools run for an
// outside agent over MCP (mcp-tools.ts builds this from the grant).
import type { EditionId } from "../editions";
import type { Env } from "../../platform/types";
import type { Role } from "../../platform/members";
import { CompanyTrash, DOCUMENT_TRASH, inTrash } from "../../platform/trash";
import { firmMdAfterRestore } from "../../platform/firm-md";
import { withDocFiles } from "../../capabilities/files/doc-files";
import { fileTrashHandler } from "../../capabilities/files/files-api";
import { commandTrashHandler } from "../../capabilities/shell/save";
import { filesPageUrl, repoTrashHandler, type RepoCtx } from "../../capabilities/git/repos";
import type { RepoStorage } from "../../capabilities/git/repo-store";
import { MAIN_APP, type CompanyApps } from "../../capabilities/hosting/apps";
import type { SiteRef } from "../../platform/cards";
import type { AppOrder } from "../../capabilities/hosting/app-call";
import { companyAddress } from "../../platform/hosts";
import { companyBrand, linkSite } from "../../platform/brand";
import type { UploadAnswer, UploadEntry, UploadRequest } from "../mcp-upload";

export interface ToolContext {
  sql: any;
  db: D1Database;
  /** Workers AI binding */
  ai?: Ai;
  /** Where Git repos are stored (git/repo-store.ts) */
  artifacts?: RepoStorage;
  companyId: string;
  companySlug: string;
  resendApiKey: string;
  companyName: string;
  userEmail?: string;
  userName?: string;
  /** The company has the paid limits (plan.ts COMPANY_PAID_SQL): apps, repos, files */
  paidSubscriber?: boolean;
  /** Called when company metadata changes so the DO can update its stored values */
  onMetadataUpdate?: (updates: { slug?: string; name?: string }) => Promise<void>;
  /** Called when data changes so the DO can notify its listeners */
  onDataChange?: (type: string) => void;
  /** Run in one transaction of the DO's SQLite: all of it, or nothing */
  transact?: <T>(fn: () => T) => T;
  /** The company's apps (deployApp and friends, see apps.ts) */
  apps?: CompanyApps;
  /** Who uses the tools, recorded with app script runs ("mcp:<client>") */
  runBy?: string;
  /** The worker's bindings (domains, files, Stripe) */
  env?: Env;
  /** Eval companies: email is stored as sent, never delivered (mail.ts) */
  mailDryRun?: boolean;
  /** The company's address on its own domain, once verified (mail-domain.ts);
   *  sendMail uses it by itself */
  mailFrom?: string;
  /** An outside agent's call over MCP (mcp-tools.ts): its grant, the
   *  platform origin its links point to (uploadLink, uploadSecretLink),
   *  and what the DO does after a secret is deleted (deleteSecret); userId:
   *  the grant's founder (stripeWrite's confirm links are for them only);
   *  chatgpt: a ChatGPT connection (mcp-chatgpt.ts); role, ownerId and
   *  actor: who acts (members.ts; actor: their email, when not the owner) */
  mcp?: {
    grantId: string;
    userId?: string;
    origin: string;
    /** accountOf: the owner's id, when it was one of their account secrets */
    onSecretChange?: (name: string, saved: boolean, accountOf?: string) => Promise<void>;
    inSession?: boolean;
    companyArg?: boolean;
    chatgpt?: boolean;
    /** A Claude connection (mcp-claude.ts): no new Bluesky account */
    claude?: boolean;
    /** The connection's editions (editions.ts) */
    editions?: readonly EditionId[];
    /** The client shows views (mcp-apps.ts): draftMail's card */
    panel?: boolean;
    trial?: boolean;
    /** The founder's yes in the chat to one purchase, in cents (confirm-in-chat.ts) */
    yes?: number;
    /** ... to one order in another company's app (useApp, app-call.ts) */
    order?: AppOrder;
    role?: Role;
    ownerId?: string;
    actor?: string;
    /** env.COMPANY: the app that calls for its signed-in team member (actor;
     *  app-company-run.ts), not an agent */
    app?: string;
    /** Files saved as an upload's (mcp-upload.ts receiveUpload: its paths,
     *  limits, trash and note); an agent's only (writeFile fromUrl) */
    saveFiles?: (u: UploadRequest, entries: UploadEntry[]) => Promise<UploadAnswer>;
  };
}

/** The company's trash with each kind's handler (trash.ts): documents here,
 *  apps (apps.ts), files (files.ts) and repos (repos.ts). Used by the AI's
 *  tools and the company DO (the founder's Undo, the purge). */
export function companyTrash(o: { sql: any; env?: Env; companyId: string; apps?: CompanyApps; repo: RepoCtx; slug: () => string; transact?: ToolContext["transact"] }): CompanyTrash {
  const sql = o.sql;
  return new CompanyTrash(sql, {
    // (with the images, fonts, PDFs and audio an entry holds: doc-files.ts)
    // (a "Business Profile" that comes back becomes FIRM.md: firm-md.ts)
    document: firmMdAfterRestore(withDocFiles(DOCUMENT_TRASH(sql), sql, o.env, o.companyId, (d) => o.apps?.noteFilesDelta(d)), sql),
    ...(o.apps ? { app: o.apps.trashHandler(o.slug) } : {}),
    ...(o.env ? { file: fileTrashHandler(o.env, o.companyId, (name) => !!o.apps?.hasApp(name) || (!!inTrash(sql, "app", name) && "trashed")) } : {}),
    repo: repoTrashHandler(o.repo),
    command: commandTrashHandler({ sql, db: (o.repo.db ?? o.env?.DB) as D1Database, env: o.env, companyId: o.companyId, apps: o.apps, paidSubscriber: o.repo.paidSubscriber, transact: o.transact })
  });
}

/** The website's own domains when active (read by the DO before the call):
 *  cards tag links to them, image URLs use them. */
export const ownDomainsOf = (ctx: ToolContext) => ctx.apps?.knownOwnDomains() || {};
export const siteOf = (ctx: ToolContext): SiteRef => ({ slug: ctx.companySlug, domain: ownDomainsOf(ctx)[MAIN_APP]?.production || null, sitesDomain: sitesDomainOf(ctx) });
/** The apps domain of the company's brand (openpolsia.app or
 *  firmkit.cloud, read by the DO with the own domains): its addresses */
export const sitesDomainOf = (ctx: ToolContext): string | undefined => ctx.apps?.sitesDomain();
/** The company's email address: on its own domain once verified, else on
 *  its brand's mail domain (<slug>@openpolsia.app, <slug>@firmkit.cloud) */
export const mailAddressOf = async (ctx: ToolContext): Promise<string> => ctx.mailFrom || companyAddress(ctx.companySlug, await companyBrand(ctx.db, ctx.companyId));

/** A file's or folder's page for the founder (repos.ts filesPageUrl), on the
 *  site the agent connected to; undefined where there is none: a live app's
 *  own files (apps/<app>/production/: not in the tree), a path that page
 *  addresses can't hold (repos-host.ts repoUrlPath), or a document whose
 *  path is also a folder (the tree has it under _other/). */
export function pageOf(ctx: ToolContext, path: string, folder = false): string | undefined {
  const p = String(path || "").replace(/^\/+|\/+$/g, "");
  if (!ctx.mcp || p.length > 1024 || /^apps\/[^/]+\/production(\/|$)/.test(p)) return undefined;
  if (p && p.split("/").some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git" || /[\u0000-\u001f\u007f]/.test(s))) return undefined;
  if (!folder && p && [...ctx.sql.exec("SELECT 1 FROM document WHERE title >= ? AND title < ? LIMIT 1", p + "/", p + "0")].length) return undefined;
  return filesPageUrl(ctx.companySlug, p, folder, linkSite(ctx.mcp.origin).brand.siteDomain);
}

/** Text from anywhere on one line: no line breaks or control characters, capped. */
export function oneLine(v: unknown, max: number): string {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

