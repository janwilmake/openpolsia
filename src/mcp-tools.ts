// The company DO's side of MCP (mcp.ts is the endpoint in the worker): the
// tools an outside agent gets are the company AI's own (scopedTools in
// llm-operator.ts) under the grant's scope (mcp_read for the Read preset,
// mcp_build for Build), run by: "mcp:<client name>". The same limits,
// meters, budget and trash rules apply; no AI runs, so nothing is charged.
// The worker has already checked the token, the grant, that the user still
// owns the company and, for Build, the plan (a Build grant of a free
// company comes here as Read).
//
// Deletes: one budget per grant and UTC day (DELETE_LIMITS of trash.ts,
// as one run of the AI). Every write that worked adds a note to the
// company chat ("Claude Code (MCP) deployed blog to preview"), so the
// founder and the company AI see what the outside agent did.
import { asSchema } from "ai";
import { scopedTools, type OperatorContext } from "./llm-operator";
import { chatNote } from "./chat-log";
import type { CompanyApps } from "./apps";
import { FilesError } from "./files";
import type { Env } from "./types";

/** Who calls (from the grant), as the worker passes it. preset: what the
 *  grant may do now (effectivePreset in mcp-oauth.ts). */
export interface McpCaller {
  userId: string;
  grantId: string;
  client: string;
  preset: "read" | "build";
  /** The platform origin (upload links point there) */
  origin?: string;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** One tools/call: the result as MCP text content (JSON), or no such tool. */
export type McpCallAnswer = { content: { type: "text"; text: string }[]; isError: boolean } | { unknownTool: true };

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
  /** Trial or paid: decides app limits as for the AI */
  paid: boolean;
  onDataChange?: (type: string) => void;
}

/** A tool result longer than this is cut (the agent's context is the limit). */
const RESULT_MAX = 200_000;

const SCOPE_OF = { read: "mcp_read", build: "mcp_build" } as const;

/** The AI's context for one MCP call: tools only, never charged. */
export function mcpContext(d: McpDeps, caller: McpCaller): OperatorContext {
  return {
    sql: d.sql,
    db: d.db,
    artifacts: d.artifacts,
    env: d.env,
    apps: d.apps,
    companyId: d.companyId,
    companySlug: d.companySlug,
    companyName: d.companyName,
    resendApiKey: "",
    anthropicApiKey: "",
    userEmail: d.userEmail,
    userName: d.userName,
    mailFrom: d.mailFrom,
    subscriptionActive: true,
    paidSubscriber: d.paid,
    chatChargesCredit: false,
    onTaskCreditUsed: undefined,
    toolScope: SCOPE_OF[caller.preset] ?? "mcp_read",
    runBy: `mcp:${caller.client}`.slice(0, 120),
    deleteBudgetId: `mcp:${caller.grantId}:${new Date().toISOString().slice(0, 10)}`,
    mcp: { grantId: caller.grantId, origin: caller.origin || "https://openpolsia.com" },
    onDataChange: d.onDataChange
  };
}

const short = (v: unknown, max = 80) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};
const quoted = (v: unknown) => `"${short(v)}"`;

/** The chat note of each write tool that worked (testApp only reaches the
 *  preview and isn't noted; uploadLink is noted when the upload arrives). */
const WRITE_NOTES: Record<string, (a: any, out: any) => string> = {
  writeFile: (a, out) => `${out?.created ? "created" : "changed"} the document ${quoted(a.title)}`,
  deployApp: (a) => `deployed ${short(a.name)} to preview${a.goLive ? " and put it live" : ""}`,
  promoteApp: (a) => `put the preview of ${short(a.name)} live`,
  rollbackApp: (a) => `rolled ${short(a.name)} back to its previous live version`,
  runAppScript: (a) => `ran ${short(a.script)} on ${short(a.app)} (${short(a.env)})`,
  runAppCron: (a) => `ran the cron ${short(a.name)} of ${short(a.app)} (${short(a.env)})`,
  createRepo: (a) => `created the repo ${short(a.name)}`,
  commitFolder: (a) => `committed to ${short(a.repo)}: ${quoted(a.message)}`,
  restoreFromRepo: (a) => `put the folder of ${short(a.repo)} back to commit ${short(a.commit, 12)}`,
  deleteApp: (a) => `deleted the app ${short(a.name)} (in the trash)`,
  deleteDocuments: (a, out) => `deleted ${out?.count ?? "some"} document${out?.count === 1 ? "" : "s"}${a.folder ? ` in ${short(a.folder)}/` : ""} (in the trash)`,
  restoreFromTrash: (a, out) => `restored ${quoted(out?.name || a.id)} from the trash`,
  stripeTestEvent: (a) => `sent a Stripe test event to ${short(a.app)} (preview)`,
  setupPayments: () => `asked you to verify with Stripe for live payments (a card)`,
  proposeCard: (a) => `added the card ${quoted(a.title)}`,
  createTask: (a) => `created the task ${quoted(a.title)}`,
  editTask: (a) => `changed the task ${quoted(a.title || a.id)}`
};

/** The client as the chat names it: "Claude Code (MCP)". */
export function mcpClientLabel(ctx: Pick<OperatorContext, "runBy">): string {
  return `${short(String(ctx.runBy || "").replace(/^mcp:/, "") || "An outside agent", 60)} (MCP)`;
}

/** A note in the company chat about what an outside agent did. */
export function mcpNote(ctx: Pick<OperatorContext, "sql" | "runBy" | "onDataChange">, what: string): void {
  if (chatNote(ctx.sql, `${mcpClientLabel(ctx)} ${what}.`, "mcp")) ctx.onDataChange?.("chat");
}

/** tools/list: name, description and JSON schema of each tool. */
export async function mcpToolList(ctx: OperatorContext): Promise<McpToolDef[]> {
  const tools = scopedTools(ctx) as Record<string, any>;
  return Promise.all(
    Object.entries(tools).map(async ([name, t]) => {
      const schema = { ...((await asSchema(t.inputSchema).jsonSchema) as Record<string, unknown>) };
      delete schema.$schema;
      return { name, description: String(t.description || ""), inputSchema: { type: "object", ...schema } };
    })
  );
}

const text = (v: unknown, isError: boolean): McpCallAnswer => {
  let s = typeof v === "string" ? v : (JSON.stringify(v ?? null, null, 1) ?? "null");
  if (s.length > RESULT_MAX) s = s.slice(0, RESULT_MAX) + `\n... (cut: ${s.length} characters in all)`;
  return { content: [{ type: "text", text: s }], isError };
};

/** tools/call: validate the arguments with the tool's schema and run it. A
 *  tool's { error } answer, a thrown error and bad arguments come back as
 *  isError (the agent can correct itself). */
export async function mcpRunTool(ctx: OperatorContext, name: string, args: unknown): Promise<McpCallAnswer> {
  const tools = scopedTools(ctx) as Record<string, any>;
  if (!Object.prototype.hasOwnProperty.call(tools, name)) return { unknownTool: true };
  const t = tools[name];
  const schema = asSchema(t.inputSchema);
  let input: unknown = args ?? {};
  if (schema.validate) {
    const v = await schema.validate(input);
    if (!v.success) return text({ error: `Invalid arguments: ${String((v.error as Error)?.message || v.error).slice(0, 1000)}` }, true);
    input = v.value;
  }
  try {
    const out = await t.execute(input, { toolCallId: `mcp-${crypto.randomUUID()}`, messages: [] });
    // The tools' own way to fail: { error: "..." } (toolErrorResult)
    const failed = !!out && typeof out === "object" && typeof (out as { error?: unknown }).error === "string";
    const note = WRITE_NOTES[name];
    if (note && !failed) mcpNote(ctx, note(input ?? {}, out));
    return text(out, failed);
  } catch (e) {
    // A thrown error may hold internal detail: only FilesError messages are
    // written for people; the rest is logged here, the agent gets a plain line
    if (e instanceof FilesError) return text({ error: e.message.slice(0, 1000) }, true);
    console.error("mcp tool failed", name, String((e as Error)?.stack || e).slice(0, 1000));
    return text({ error: `${name} failed on our side. Try again in a minute.` }, true);
  }
}
