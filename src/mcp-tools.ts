// The company DO's side of MCP (mcp.ts is the endpoint in the worker): the
// tools an outside agent gets are the company AI's own (scopedTools in
// llm-operator.ts) under the grant's scope (mcp_read for the Read preset),
// run by: "mcp:<client name>". The same limits, meters, budget and trash
// rules apply; no AI runs, so nothing is charged. The worker has already
// checked the token, the grant and that the user still owns the company.
import { asSchema } from "ai";
import { scopedTools, type OperatorContext } from "./llm-operator";
import type { CompanyApps } from "./apps";
import { FilesError } from "./files";
import type { Env } from "./types";

/** Who calls (from the grant), as the worker passes it. */
export interface McpCaller {
  userId: string;
  grantId: string;
  client: string;
  preset: "read";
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

const SCOPE_OF = { read: "mcp_read" } as const;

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
    onDataChange: d.onDataChange
  };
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
    return text(out, !!out && typeof out === "object" && typeof (out as { error?: unknown }).error === "string");
  } catch (e) {
    // A thrown error may hold internal detail: only FilesError messages are
    // written for people; the rest is logged here, the agent gets a plain line
    if (e instanceof FilesError) return text({ error: e.message.slice(0, 1000) }, true);
    console.error("mcp tool failed", name, String((e as Error)?.stack || e).slice(0, 1000));
    return text({ error: `${name} failed on our side. Try again in a minute.` }, true);
  }
}
