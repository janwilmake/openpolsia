// The company DO's side of MCP (mcp.ts is the endpoint in the worker): the
// company tools (src/tools/; one access level: full), run by
// "mcp:<client name>". The limits, meters, budget and trash rules apply,
// and each tool's own plan checks (a free company deploys static apps
// only). The worker has already checked the token, the grant and that the
// user still owns the company.
//
// Deletes go to the trash for 7 days (trash.ts), without a limit a day.
// Every write that worked adds a note to the company's internal log ("An
// outside agent (MCP) deployed `blog` to preview", chat-note.ts), for
// OpenPolsia support. A note never holds a secret's value or a Stripe
// request's body.
import { bashSummary } from "./tools/bash";
import { asSchema } from "ai";
import { companyTools, type ToolContext } from "./tools";
import type { CompanyApps } from "../capabilities/hosting/apps";
import { FilesError } from "../capabilities/files/files";
import { DASHBOARD_NOTES } from "./mcp-dashboard";
import { stripeRequestAlias } from "../capabilities/payments/stripe-tools";
import type { Env } from "../platform/types";
import { linkSite } from "../platform/brand";
import { mcpNote } from "./mcp-note";
import { MCP_IMAGE } from "../capabilities/hosting/app-browser-tool";
import { paywall } from "../platform/paywall";
import { trialArgsProblem } from "./trial-rules";
import { argsHelp, validationProblems, type ArgsSchema } from "./arg-help";
import type { Role } from "../platform/members";
import type { NoMoneyApp } from "./mcp-chatgpt";
import { MUSE_APP_TOOLS, MUSE_HIDDEN_ADDRESS, museCanonicalArgs, museCodeRefusal, noMoneyRefusal } from "./mcp-no-money";
import { museFilesCall, museFolderRefusal } from "./muse-files";

/** Who calls (from the grant), as the worker passes it. */
export interface McpCaller {
  userId: string;
  grantId: string;
  client: string;
  /** The platform origin (upload links point there) */
  origin?: string;
  /** In an MCP session (Mcp-Session-Id), or a request without one */
  inSession?: boolean;
  /** The call named its company (the company argument, mcp.ts) */
  companyArg?: boolean;
  /** A ChatGPT or Muse connection (mcp-no-money.ts): plan answers point to the
   *  pricing page, never to billing */
  noMoney?: NoMoneyApp | null;
  /** An agent trial's connection (mcp-trial.ts): mcpRunTool takes only
   *  what trial-rules.ts allows, also when mcp.ts already checked */
  trial?: boolean;
  /** Jan's build (mcp-oauth.ts BUILD_TOOLS): no code written or deployed */
  build?: boolean;
  /** promoteApp only for this preview version (start-build.ts putLive) */
  seen?: string;
  /** The founder said yes in the chat to this one purchase, at this price in
   *  cents (confirm-in-chat.ts; never from a call's arguments) */
  yes?: number;
  /** The caller's role on this company (members.ts; mcp.ts checked the
   *  tool against it), the owner (the plan is theirs), and the caller's
   *  email when they aren't the owner (the company's log names them) */
  role?: Role;
  ownerId?: string;
  actor?: string;
  /** The caller's email when they aren't the owner (the owner's: the DO's
   *  own): the proposer of the cards the call makes (cards.ts withProposer) */
  who?: string;
}

export interface McpToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The shape of the result's structuredContent (mcp-apps.ts: the views) */
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** An MCP app's view (mcp-apps.ts: _meta.ui.resourceUri) */
  _meta?: Record<string, unknown>;
}

/** One tools/call: the result as MCP text content (JSON; mcp-apps.ts adds
 *  structuredContent for its views), or no such tool. */
export type McpCallAnswer =
  | {
      content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
      isError: boolean;
      structuredContent?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }
  | { unknownTool: true };

/** What the DO passes in. */
export interface McpDeps {
  sql: any;
  db: D1Database;
  env?: Env;
  apps?: CompanyApps;
  artifacts?: Artifacts;
  companyId: string;
  companySlug: string;
  companyName: string;
  userEmail?: string;
  userName?: string;
  mailFrom?: string;
  /** sendMail: the platform's Resend key (empty in checks) */
  resendApiKey?: string;
  /** Eval companies: email is stored as sent, never delivered */
  mailDryRun?: boolean;
  /** Trial or paid: decides app limits as for the AI */
  paid: boolean;
  onDataChange?: (type: string) => void;
  /** One transaction of the DO's SQLite (bashWrite) */
  transact?: <T>(fn: () => T) => T;
  /** updateCompany: the DO's stored name and slug */
  onMetadataUpdate?: (updates: { slug?: string; name?: string }) => Promise<void>;
  /** A secret saved by link (mcp-secret.ts) or deleted (deleteSecret):
   *  what the DO does after the dashboard's */
  onSecretChange?: (name: string, saved: boolean, accountOf?: string) => Promise<void>;
}

/** A tool result longer than this is cut (the agent's context is the limit). */
const RESULT_MAX = 200_000;

/** The tools' context for one MCP call. */
export function mcpContext(d: McpDeps, caller: McpCaller): ToolContext {
  return {
    sql: d.sql,
    db: d.db,
    ai: d.env?.AI,
    artifacts: d.artifacts,
    env: d.env,
    // Addresses on the apps domain of the host the client connected to
    // (firmkit.ai: firmkit.cloud), not the company's brand (brand.ts)
    apps: d.apps?.shownOn(linkSite(caller.origin).brand),
    companyId: d.companyId,
    companySlug: d.companySlug,
    companyName: d.companyName,
    resendApiKey: d.resendApiKey || "",
    userEmail: d.userEmail,
    userName: d.userName,
    mailFrom: d.mailFrom,
    mailDryRun: d.mailDryRun,
    // Muse: the free plan's limits, so it adds no paid usage (mcp-no-money.ts)
    paidSubscriber: d.paid && caller.noMoney !== "Muse",
    runBy: `mcp:${caller.client}`.slice(0, 120),
    mcp: {
      grantId: caller.grantId,
      userId: caller.userId,
      origin: caller.origin || "https://openpolsia.com",
      onSecretChange: d.onSecretChange,
      inSession: caller.inSession,
      companyArg: caller.companyArg,
      noMoney: caller.noMoney,
      trial: caller.trial,
      build: caller.build,
      seen: caller.seen,
      yes: caller.yes,
      role: caller.role,
      ownerId: caller.ownerId,
      actor: caller.actor
    },
    onDataChange: d.onDataChange,
    transact: d.transact,
    onMetadataUpdate: d.onMetadataUpdate
  };
}

const short = (v: unknown, max = 80) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};
/** A value the agent chose (a title, a commit message, a name) in a note:
 *  one code span, capped, never markdown or a link. */
export const noteValue = (v: unknown, max = 60) => "`" + short(v, max).replace(/`/g, "'") + "`";
const q = noteValue;

/** The note of each write tool, by its arguments and answer; null:
 *  none (nothing changed). testApp and testAppWrite only reach the
 *  preview and aren't noted; uploadLink and uploadSecretLink are noted when the upload or
 *  the value arrives. A note is written when the tool worked, or when it
 *  only asked the founder with a card. */
const WRITE_NOTES: Record<string, (a: any, out: any) => string | null> = {
  writeFile: (a, out) => `${out?.created ? "created" : "changed"} the document ${q(a.title)}${out?.trashed ? " (the earlier version is in the trash)" : ""}`,
  editFile: (a, out) => `changed the document ${q(out?.title ?? a.title)}${out?.trashed ? " (the earlier version is in the trash)" : ""}`,
  // Never the command (it can hold a customer's details)
  bashWrite: (_a, out) => {
    const parts = ["deleted", "moved", "changed", "created"].flatMap((k) => (Array.isArray(out?.[k]) ? [`${k} ${out[k].length === 1 ? q(typeof out[k][0] === "string" ? out[k][0] : `${out[k][0].from} to ${out[k][0].to}`, 120) : `${bashSummary({ [k]: out[k] }).files} files`}`] : []));
    return parts.length ? `${parts.join(", ")} with bashWrite` : null;
  },
  deployApp: (a) => `deployed ${q(a.app ?? a.name)} to preview${a.goLive ? " and put it live" : ""}`,
  promoteApp: (a) => `put the preview of ${q(a.app ?? a.name)} live`,
  rollbackApp: (a) => `rolled ${q(a.app ?? a.name)} back to its previous live version`,
  runAppScript: (a, out) =>
    out?.waitingForFounder
      ? `proposed running ${q(a.script)} on ${q(a.app)} (${short(a.env, 12)}) without a restore point: a card asks you`
      : out?.ok === false
        ? null
        : `ran ${q(a.script)} on ${q(a.app)} (${short(a.env, 12)})`,
  runAppCron: (a) => `ran the cron ${q(a.name)} of ${q(a.app)} (${short(a.env, 12)})`,
  // Method and path only (never the body or the query); a read: no note
  callApp: (a) =>
    !a.method || a.method === "GET" ? null : `sent ${q(`${String(a.method)} ${String(a.path).split("?")[0]}`, 80)} to ${q(a.app)} (${short(a.env || "production", 12)}) as you`,
  importAppData: (a, out) =>
    a.from === "durable-object" || a.from === "d1"
      ? doImportNote(a, out)
      : `imported ${Number(out?.imported) || 0} ${a.from === "file" ? "keys from a file" : "items from Cloudflare"} into ${q(a.binding)} of ${q(a.app)} (${short(a.env, 12)})`,
  createRepo: (a) => `created the repo ${q(a.name)}`,
  importRepo: (a, out) => `imported the repo ${q(out?.repo?.name || a.name)} from ${a.url ? q(a.url, 100) : `the bundle ${q(a.bundle, 100)}`} with its history`,
  // Never the URL (it holds the token)
  repoPushLink: (a, out) => `made a git push link for the repo ${q(a.repo)}, until ${q(out?.expiresAt, 25)}`,
  commitFolder: (a) => `committed to the repo ${q(a.repo)}: ${q(a.message)}`,
  setRepoPublic: (a, out) => `made the repo ${q(out?.repo || a.repo)} ${out?.public ? "public" : "private"}`,
  restoreFromRepo: (a) => `put the folder of the repo ${q(a.repo)} back to commit ${q(a.commit, 12)}`,
  deleteApp: (a) => `deleted the app ${q(a.app ?? a.name)} (in the trash)`,
  deleteSignups: (a, out) => (out?.deleted ? `deleted ${Number(out.deleted)} sign-up${out.deleted === 1 ? "" : "s"} of ${q(a.app)} (${short(a.env || "production", 12)})` : null),
  deleteDocuments: (a, out) => `deleted ${Number(out?.count) || "some"} document${out?.count === 1 ? "" : "s"}${a.folder ? ` in ${q(a.folder)}` : ""} (in the trash)`,
  restoreFromTrash: (a, out) => `restored ${q(out?.restored || a.id)} from the trash`,
  stripeTestEvent: (a) => `sent a Stripe test event to ${q(a.app)} (preview)`,
  setupPayments: () => `asked you to verify with Stripe for live payments (a card)`,
  proposeCard: (a) => `added the card ${q(a.title)} for you`,
  sendMail: (a, out) => `sent an email to ${q(a.to)}: ${q(a.subject)}${out?.dryRun ? " (dry run)" : ""}`,
  draftReply: (a) => `drafted a reply to the email ${q(a.emailId, 40)} (a card for you)`,
  markNoReply: (a) => `marked the email ${q(a.emailId, 40)} as needing no reply`,
  sendWeeklyUpdate: (_a, out) => `emailed you the weekly update${out?.dryRun ? " (dry run)" : ""}`,
  // Only the name (uploadSecretLink is noted when the value arrives)
  deleteSecret: (a, out) => (out?.deleted ? `deleted the secret ${q(String(a.name ?? "").trim().toUpperCase())}${out.level ? ` (${short(out.level, 40)})` : ""}` : null),
  moveSecret: (_a, out) => (out?.name ? `${out.copied ? "copied" : "moved"} the secret ${q(out.name)} from ${short(out.from, 40)} to ${short(out.to, 40)}` : null),
  assignDomain: (_a, out) => (out?.catchAll ? `sent every subdomain of ${q(String(out.catchAll).slice(2))} to ${q(out?.app)}` : `put ${q(out?.app)} (${short(out?.env, 12)}) on ${q(out?.hostname)}`),
  // (parent, the caller's own dashboard, and the details: no note)
  updateCompany: (a) => {
    const what = [a.name ? `name to ${q(a.name)}` : "", a.slug ? `slug to ${q(a.slug)}` : "", a.description ? "description" : ""].filter(Boolean);
    return what.length ? `changed the company's ${what.join(", ")}` : null;
  },
  // Method and path only: never the body or the query (stripeRead changes
  // nothing: no note)
  stripeWrite: (a, out) =>
    out?.waitingForFounder
      ? `asked you to approve a live Stripe request: ${q(`${String(a.method).toUpperCase()} ${String(a.path).split("?")[0]}`, 80)} (a card and a confirm link)`
      : `sent a ${a.mode === "live" ? "live" : "test"} Stripe request: ${q(`${String(a.method).toUpperCase()} ${String(a.path).split("?")[0]}`, 80)}`,
  stripeBranding: () => `changed the branding of the Stripe pages`,
  // setRoutineTrigger is noted when the token arrives (mcp-secret.ts)
  deleteRoutineTrigger: (a) => `stopped ${q(a.event, 30)} events from starting a Claude routine`,
  // connectSocial is noted when the account connects (social-connect.ts)
  disconnectSocial: (a, out) => (out?.disconnected ? `disconnected the ${out.owner ? `${q(out.owner, 40)}'s` : "company's"} ${q(out.network || a.network, 14)} account` : null),
  inviteSocial: (a, out) => (out?.url ? `made an invite for ${q(out.name || a.name, 40)} to connect their own social accounts` : null),
  deletePost: (a, out) => (out?.deleted?.length ? `deleted a post (card ${q(a.card, 40)}) on ${q(out.deleted.join(", "), 80)}` : out?.cancelled?.length ? `cancelled a scheduled post (card ${q(a.card, 40)})` : null),
  reschedulePost: (a, out) => (out?.waitsForApproval ? `moved a post a colleague had approved (card ${q(a.card, 40)}): it waits for approval again` : out?.scheduled ? `moved a scheduled post (card ${q(a.card, 40)}) to ${q(out.scheduled, 60)}` : out?.unscheduled ? `unscheduled a post (card ${q(a.card, 40)}): it waits for your approval again` : null),
  // Phone (phone-tools.ts): what costs money or loses numbers
  phone: (a) => (a.action === "on" ? "turned the company's phone on" : a.action === "cap" ? `set phone's daily spend cap to $${Number(a.dailyCapUsd) || 0}` : a.action === "close" ? "closed the company's phone (its numbers released)" : null),
  phoneNumber: (a, out) => (out?.bought ? `bought the phone number ${q(out.bought, 20)} (${q(out.charged, 12)} a month, from the wallet)` : out?.released ? `released the phone number ${q(out.released, 20)}` : a.action === "assign" ? `pointed the phone number ${q(a.number, 20)} at ${a.app ? q(a.app, 30) : "no app"}` : null),
  // Ads (ads-tools.ts): what costs money or changes what runs
  ads: (a, out) => (out?.campaign && ["pause", "resume", "stop"].includes(a.action) ? `${a.action === "stop" ? "stopped" : a.action === "pause" ? "paused" : "resumed"} the ad campaign ${q(out.campaign.name, 60)}` : null),
  adCampaign: (a, out) => (out?.approvalUrl || out?.card ? `proposed an ad campaign for your approval (card ${q(out.card, 40)})` : a.action === "launch" && out?.campaign ? `launched the ad campaign ${q(out.campaign.name, 60)}` : out?.discarded ? "discarded an ad campaign draft" : null),
  adBalance: (a, out) => (out?.url && a.action === "verify" ? "made your identity check link for ads (Stripe Identity)" : out?.url ? `made a payment link to add $${Number(a.amountUsd) || 0} to the company's ad balance` : out?.refundedUsd ? `refunded $${out.refundedUsd} of the ad balance` : out?.ended ? "ended the company's ads service (campaigns stop, the rest is refunded)" : a.action === "business" && !out?.error ? "saved the business's registration and VAT numbers for ads" : null),
  phoneCompliance: (a) => (a.action === "status" || a.action === "requirements" ? null : `filed a phone paperwork step (${q(a.action, 12)}) at Twilio`)
};

/** importAppData from "durable-object" or "d1": what came in, and the objects
 *  here whose data it emptied (replaced), also when the call failed later */
function doImportNote(a: any, out: any): string | null {
  const n = Number(out?.imported) || 0;
  const wiped: string[] = Array.isArray(out?.wiped) ? out.wiped.map(String) : [];
  const where = `${q(a.binding)} of ${q(a.app)} (${short(a.env, 12)})`;
  const parts: string[] = [];
  const d1 = a?.from === "d1";
  if (n > 0) parts.push(d1 ? `imported the old worker's D1 database into ${where}` : `imported ${n} Durable Object${n === 1 ? "" : "s"} from the old worker into ${where}`);
  if (wiped.length && d1) parts.push(`emptied the D1 database ${where} had, to copy the old worker's in`);
  else if (wiped.length) parts.push(`emptied the data that ${wiped.length === 1 ? "object" : `${wiped.length} objects`} of ${where} had (${wiped.slice(0, 5).map((w) => q(w, 60)).join(", ")}${wiped.length > 5 ? ", ..." : ""}) to copy the old worker's in`);
  return parts.length ? parts.join("; ") : null;
}

/** The note of one tool call (without who did it), or null. */
export function mcpWriteNote(name: string, args: unknown, out: unknown, failed: boolean): string | null {
  const has = (m: object) => Object.prototype.hasOwnProperty.call(m, name);
  const note = has(WRITE_NOTES) ? WRITE_NOTES[name] : has(DASHBOARD_NOTES) ? DASHBOARD_NOTES[name] : null;
  if (!note) return null;
  // A failed call that still changed something says so (waitingForFounder; wiped: an import emptied objects before it stopped)
  const o = out as { waitingForFounder?: unknown; wiped?: unknown } | null;
  if (failed && !o?.waitingForFounder && !(Array.isArray(o?.wiped) && o.wiped.length)) return null;
  return note(args ?? {}, out);
}

/** Tools taken out of the MCP, with the answer a call from a cached tool
 *  list gets. generateImage (6 December 2026): Claude's directory takes no
 *  AI image generation. */
export const REMOVED_TOOLS: Record<string, string> = {
  generateImage: "This tool was removed: upload images with uploadFiles or uploadLink."
};

/** Arguments renamed, old name to new, still taken from chats with a
 *  cached tool list (or a guess): the app is `app` everywhere. deployApp,
 *  testApp, testAppWrite, promoteApp, rollbackApp and deleteApp took
 *  `name` until 10 December 2026; the other app tools take it too (agents
 *  mixed the two up). Not where `name` means something else (runAppCron). */
const APP_NAME_ALIAS = { name: "app" };
export const ARG_ALIASES: Record<string, Record<string, string>> = {
  // A document's path, a repo's name: what agents guessed
  readFile: { path: "id" },
  writeFile: { path: "title" },
  editFile: { path: "title" },
  repoHistory: { name: "repo" },
  ...Object.fromEntries(
    [
      "deployApp",
      "testApp",
      "testAppWrite",
      "promoteApp",
      "rollbackApp",
      "deleteApp",
      "queryAppDb",
      "appLogs",
      "appEmailLog",
      "appScriptRuns",
      "restoreAppDb",
      "runAppScript",
      "importAppData",
      "deleteSignups",
      "setAppEnabled",
      "callApp",
      "screenshotPage"
    ].map((t) => [t, APP_NAME_ALIAS])
  )
};

/** args with ARG_ALIASES' old names as the new ones (the new one wins). */
export function withArgAliases(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const map = Object.prototype.hasOwnProperty.call(ARG_ALIASES, name) ? ARG_ALIASES[name] : null;
  if (!map || !Object.keys(map).some((k) => Object.prototype.hasOwnProperty.call(args, k))) return args;
  const out = { ...args };
  for (const [old, now] of Object.entries(map)) {
    if (!Object.prototype.hasOwnProperty.call(out, old)) continue;
    if (out[now] === undefined || out[now] === null) out[now] = out[old];
    delete out[old];
  }
  return out;
}

/** Tools that left tools/list (or changed) but still answer tools/call,
 *  for chats with a cached tool list: the tool and arguments to run
 *  instead. testApp took every method before testAppWrite (6 December
 *  2026): a write method goes there. Renamed arguments: ARG_ALIASES. */
export function toolAlias(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown>; removed?: string } {
  if (name === "stripeRequest") return stripeRequestAlias(args);
  if (Object.prototype.hasOwnProperty.call(REMOVED_TOOLS, name)) return { name, args, removed: REMOVED_TOOLS[name] };
  if (name === "testApp" && typeof args.method === "string" && !["GET", "HEAD"].includes(args.method.toUpperCase())) {
    return { name: "testAppWrite", args: withArgAliases("testAppWrite", { ...args, method: args.method.toUpperCase() }) };
  }
  return { name, args: withArgAliases(name, args) };
}

/** tools/list: name, description and JSON schema of each tool (titles and
 *  annotations: mcp-tool-meta.ts). */
export async function mcpToolList(ctx: ToolContext): Promise<McpToolDef[]> {
  const tools = companyTools(ctx);
  return Promise.all(
    Object.entries(tools).map(async ([name, t]) => {
      const schema = { ...((await asSchema(t.inputSchema).jsonSchema) as Record<string, unknown>) };
      delete schema.$schema;
      return { name, description: String(t.description || ""), inputSchema: { type: "object", ...schema } };
    })
  );
}

let toolsWithoutCompany: Promise<McpToolDef[]> | null = null;
/** tools/list when the user has no company yet (mcp.ts): the same tools,
 *  built without running any (a call answers that a company is needed). */
export function mcpToolListWithoutCompany(): Promise<McpToolDef[]> {
  toolsWithoutCompany ??= mcpToolList({
    sql: { exec: () => [] },
    db: {} as D1Database,
    companyId: "c",
    companySlug: "s",
    companyName: "n",
    resendApiKey: "",
    apps: {} as CompanyApps,
    mcp: { grantId: "", origin: "" }
  } as ToolContext);
  return toolsWithoutCompany;
}

const text = (v: unknown, isError: boolean): McpCallAnswer => {
  let s = typeof v === "string" ? v : (JSON.stringify(v ?? null, null, 1) ?? "null");
  if (s.length > RESULT_MAX) s = s.slice(0, RESULT_MAX) + `\n... (cut: ${s.length} characters in all)`;
  return { content: [{ type: "text", text: s }], isError };
};

/** tools/call: validate the arguments with the tool's schema and run it. A
 *  tool's { error } answer, a thrown error and bad arguments come back as
 *  isError (the agent can correct itself). */
/** Tools that change what an app's visitors get (app-region.ts). */
const TOLD_TOOLS = new Set(["deployApp", "promoteApp", "rollbackApp", "setAppEnabled", "deleteApp", "deleteSecret", "moveSecret", "updateCompany"]);

/** A tool's answer without the strings that hold one of these (the
 *  addresses and preview tokens of apps with code, for Muse) */
function withoutAddresses<T>(out: T, addresses: string[]): T {
  if (!addresses.length) return out;
  // Also as a link's parameter (shareLinks' post links), in either case
  const marks = [...new Set(addresses.flatMap((m) => [m, encodeURIComponent(m), encodeURIComponent(encodeURIComponent(m))].map((x) => x.toLowerCase())))];
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? (marks.some((m) => v.toLowerCase().includes(m)) ? MUSE_HIDDEN_ADDRESS : v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" && !(v instanceof Uint8Array) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(out) as T;
}

export async function mcpRunTool(ctx: ToolContext, name: string, args: unknown): Promise<McpCallAnswer> {
  const tools = companyTools(ctx);
  if (!Object.prototype.hasOwnProperty.call(tools, name)) return { unknownTool: true };
  // An agent trial: its rules again here, whatever the worker let through
  const trialProblem = ctx.mcp?.trial ? trialArgsProblem(name, args) : null;
  if (trialProblem) return text({ error: `${trialProblem} is locked in an agent trial until the founder claims the company (claimLink).` }, true);
  // ChatGPT: the tools about money; Muse: what isn't on its list. As the
  // worker (mcp.ts) refuses them, here on the tool that runs
  const noMoney = noMoneyRefusal(ctx.mcp?.noMoney, name, (args ?? {}) as Record<string, unknown>, ctx.mcp?.origin ?? "");
  if (noMoney) return text(noMoney, true);
  const t = tools[name];
  const schema = asSchema(t.inputSchema);
  // Renamed arguments (mcp.ts does it too, before the role checks)
  let input: unknown = args && typeof args === "object" && !Array.isArray(args) ? withArgAliases(name, args as Record<string, unknown>) : (args ?? {});
  if (schema.validate) {
    const v = await schema.validate(input);
    if (!v.success) {
      // Which argument, and the tool's own argument names (arg-help.ts)
      const json = (await schema.jsonSchema) as ArgsSchema;
      const sent = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
      return text({ error: argsHelp(name, json, sent, validationProblems(String((v.error as Error)?.message || v.error), json, sent)) }, true);
    }
    input = v.value;
  }
  // Muse: only an app without code (mcp-no-money.ts; deploy, test, promote
  // and rollback check it again where they pick the version), no file of
  // one and no code (muse-files.ts)
  const muse = ctx.mcp?.noMoney === "Muse" && ctx.apps ? ctx.apps : null;
  if (muse) {
    // One spelling of each path, for the checks and the tool alike (the
    // worker refused the ones that could be read two ways)
    const a = museCanonicalArgs(name, (input ?? {}) as Record<string, unknown>);
    input = a;
    // (an empty app is the website, as the tools take it)
    const app = MUSE_APP_TOOLS.includes(name) ? String(a.app || "site") : undefined;
    if (app !== undefined && muse.hasCode(app)) return text({ error: museCodeRefusal(ctx.mcp?.origin) }, true);
    // deployApp: its folder (or the app's, or apps/<app>) neither in, nor around, code
    const folder = name === "deployApp" ? String(a.folder || muse.folderOf(app!) || `apps/${app}`) : null;
    const files = (folder !== null ? museFolderRefusal(ctx.sql, muse, folder) : null) ?? museFilesCall(ctx.sql, muse, name, a);
    if (files) return text({ error: files }, true);
  }
  try {
    let out = await t.execute(input, { toolCallId: `mcp-${crypto.randomUUID()}`, messages: [] });
    // Muse: no address of an app with code in the answer
    if (muse) out = withoutAddresses(out, muse.codeAddresses(ctx.companySlug));
    // The tools' own way to fail: { error: "..." }
    const failed = !!out && typeof out === "object" && typeof (out as { error?: unknown }).error === "string";
    // Seen by every visitor when this answers, or the answer says so
    const late = !failed && TOLD_TOOLS.has(name) ? await ctx.apps?.near.told() : null;
    if (late && out && typeof out === "object") (out as Record<string, unknown>).visitors = late;
    const what = mcpWriteNote(name, input ?? {}, out, failed);
    if (what) mcpNote(ctx, what);
    // An image for the chat (screenshotPage): the rest as text first, then
    // the image as MCP image content
    const image = !failed && out && typeof out === "object" ? (out as Record<string, unknown>)[MCP_IMAGE] : undefined;
    if (image && typeof image === "object" && typeof (image as any).data === "string" && typeof (image as any).mimeType === "string") {
      const { [MCP_IMAGE]: _image, ...rest } = out as Record<string, unknown>;
      const answer = text(rest, false);
      if ("content" in answer) answer.content.push({ type: "image", data: (image as any).data, mimeType: (image as any).mimeType });
      return answer;
    }
    return text(out, failed);
  } catch (e) {
    // A thrown error may hold internal detail: only FilesError messages are
    // written for people; the rest is logged here, the agent gets a plain line
    if (e instanceof FilesError) return text({ error: e.message.slice(0, 1000), ...(e.paywall ? paywall(e.paywall) : {}) }, true);
    console.error("mcp tool failed", name, String((e as Error)?.stack || e).slice(0, 1000));
    return text({ error: `${name} failed on our side. Try again in a minute.` }, true);
  }
}
