// Running the company AI from the admin API (src/admin.ts): one chat turn
// for OpenPolsia support or evals, answered in full instead of streamed.
// The company Durable Object (company-do.ts) takes an AI slot and calls
// adminChatTurn; everything else is here, so the checks can run it with
// Node's SQLite and a mock model (scripts/admin-run-test.ts).
//
// - mode "read" (default): only the admin_read tools (TOOL_SCOPES in
//   llm-operator.ts); "write": all tools, as in the founder's chat.
// - persist (default: false for read, true for write): store the message,
//   the tool calls and the reply in the founder's chat with source
//   "support" (the chat shows "via OpenPolsia support") and update open
//   dashboards. Not stored: nothing in the chat and no chat update; the AI
//   still sees the recent chat as context. Write mode is always stored,
//   except in eval companies (no founder to see it).
// - never charged to the founder: no credit, no tasks_used; the AI cost is
//   recorded as admin_chat (metrics.ts), its web searches, fetches and
//   images as admin_* too. One-off tasks the AI makes in a write turn are
//   support tasks (one run, never charged; support-tasks.ts).
import type { LanguageModel } from "ai";
import { runAdminChat, type AdminRunResult, type OperatorContext } from "./llm-operator";

export type AdminMode = "read" | "write";

/** POST /admin/chat (company DO), as admin.ts sends it. */
export interface AdminChatRequest {
  message: string;
  mode?: unknown;
  persist?: unknown;
  companyId?: string;
  companySlug?: string;
  companyName?: string;
  ownerUserId?: string;
  ownerEmail?: string;
  ownerName?: string;
}

export const ADMIN_MESSAGE_MAX = 8000;

/** The mode and persist rules, or why the request is wrong. */
export function parseAdminChat(b: { message?: unknown; mode?: unknown; persist?: unknown } | null | undefined):
  | { message: string; mode: AdminMode; persist: boolean }
  | { error: string } {
  if (!b || typeof b.message !== "string" || !b.message.trim()) return { error: "message is required" };
  if (b.message.length > ADMIN_MESSAGE_MAX) return { error: `message is longer than ${ADMIN_MESSAGE_MAX} characters` };
  if (b.mode !== undefined && b.mode !== "read" && b.mode !== "write") return { error: 'mode must be "read" or "write"' };
  if (b.persist !== undefined && typeof b.persist !== "boolean") return { error: "persist must be true or false" };
  const mode: AdminMode = b.mode === "write" ? "write" : "read";
  return { message: b.message.trim(), mode, persist: typeof b.persist === "boolean" ? b.persist : mode === "write" };
}

/** The chat history for the AI: the last 20 chat messages (task runs left
 *  out: they would give consecutive assistant messages, which break the
 *  alternating roles), same roles merged first (a reply's text parts are
 *  one message), starting with a user message.
 *  `extra`: a message that isn't stored (an admin turn), added at the end.
 *  Messages by email and from OpenPolsia support are labelled for the AI;
 *  in eval companies support messages aren't (the scenario plays the
 *  founder). */
export function buildChatHistory(
  sql: any,
  extra?: { content: string; source: "support" },
  evalCompany = false
): Array<{ role: "user" | "assistant"; content: string }> {
  const label = (m: { role: string; content: string; source?: string | null }) =>
    m.role === "user" && m.source === "email" && m.content
      ? `(The founder sent this by email; your reply is emailed back to them.)\n${m.content}`
      : m.role === "user" && m.source === "support" && m.content && !evalCompany
        ? `(OpenPolsia support wrote this, not the founder.)\n${m.content}`
        : m.content || "";
  const rows = [...sql.exec(
    "SELECT role, content, source FROM chat_message WHERE type = 'message' AND task_id IS NULL ORDER BY created_at ASC"
  )] as any[];
  if (extra) rows.push({ role: "user", content: extra.content, source: extra.source });
  const raw = rows
    .map((m) => ({ role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant", content: label(m) }))
    // Empty replies (e.g. from the outage, or a run that only used tools)
    // are rejected by the API and would break every later chat.
    .filter((m) => m.content.trim() !== "");
  // Merge consecutive same-role messages: a reply is stored as one message
  // per text part (before, between and after tool calls)
  const merged: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const msg of raw) {
    if (merged.length && merged[merged.length - 1].role === msg.role) merged[merged.length - 1].content += "\n\n" + msg.content;
    else merged.push({ ...msg });
  }
  const history = merged.slice(-20);
  // The conversation must start with a user message
  while (history.length && history[0].role !== "user") history.shift();
  return history;
}

/** Store an admin turn in the founder's chat, marked as from support: the
 *  message, then each tool call and result, then the reply. */
export function storeAdminTurn(sql: any, message: string, result: AdminRunResult, startedAt: number) {
  sql.exec(
    "INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'user', ?, 'support', ?)",
    crypto.randomUUID(),
    message,
    new Date(startedAt).toISOString()
  );
  const end = Math.max(Date.now(), startedAt + 1);
  let k = 0;
  const at = () => new Date(end + k++).toISOString();
  for (const c of result.toolCalls) {
    sql.exec(
      "INSERT INTO chat_message (id, role, type, content, source, created_at) VALUES (?, 'assistant', 'tool_call', ?, 'support', ?)",
      crypto.randomUUID(),
      JSON.stringify({ tool: c.tool, input: c.input }),
      at()
    );
    sql.exec(
      "INSERT INTO chat_message (id, role, type, content, source, created_at) VALUES (?, 'assistant', 'tool_result', ?, 'support', ?)",
      crypto.randomUUID(),
      JSON.stringify({ tool: c.tool, result: c.error ? { error: c.error } : c.result }),
      at()
    );
  }
  const reply = result.text.trim() || (result.errors.length ? "Sorry, something went wrong on our side." : "");
  if (reply) {
    sql.exec(
      "INSERT INTO chat_message (id, role, content, source, created_at) VALUES (?, 'assistant', ?, 'support', ?)",
      crypto.randomUUID(),
      reply,
      at()
    );
  }
}

const RESULT_MAX = 4000;
/** A tool result for the admin API: as is up to 4,000 characters of JSON,
 *  else the start of it (full: always as is). */
export function cutResult(v: unknown, full = false): unknown {
  if (full || v === undefined) return v;
  const s = JSON.stringify(v) ?? "";
  return s.length <= RESULT_MAX ? v : { truncated: true, length: s.length, start: s.slice(0, RESULT_MAX) };
}

/** A turn's tool calls with their results cut (cutResult). */
export function cutToolCalls<T extends { result?: unknown }>(calls: T[], full = false): T[] {
  return calls.map((c) => ("result" in c ? { ...c, result: cutResult(c.result, full) } : c));
}

/** A task's stored rows (company DO /admin/task/:id) as one log: the tool
 *  calls with their results, the final text and errors. Calls and results
 *  are stored in order per step; each result goes with the first open call
 *  of the same tool. */
export function taskLog(messages: { type: string; content: string }[], full = false) {
  const toolCalls: { tool: string; input: unknown; result?: unknown }[] = [];
  const texts: string[] = [];
  const errors: string[] = [];
  const parse = (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return { raw: s };
    }
  };
  for (const m of messages) {
    if (m.type === "tool_call") {
      const c = parse(m.content);
      toolCalls.push({ tool: String(c.tool ?? "?"), input: c.input });
    } else if (m.type === "tool_result") {
      const r = parse(m.content);
      const open = toolCalls.find((c) => c.tool === r.tool && !("result" in c));
      if (open) open.result = cutResult(r.result, full);
      else toolCalls.push({ tool: String(r.tool ?? "?"), input: undefined, result: cutResult(r.result, full) });
    } else if (m.type === "message") texts.push(String(m.content || ""));
    else if (m.type === "error") errors.push(String(m.content || ""));
  }
  return { text: texts.join("\n\n"), toolCalls, errors };
}

/** What the company DO passes in: its bindings and callbacks. */
export type AdminTurnBase = Pick<
  OperatorContext,
  "ai" | "artifacts" | "resendApiKey" | "anthropicApiKey" | "parallelApiKey" | "apps" | "env" | "onMetadataUpdate" | "mailFrom"
>;

/** The AI's context for an admin turn: the plan as the founder has it (it
 *  decides the model and the app limits), the tools from the mode, and
 *  nothing that charges: no onTaskCreditUsed, chatChargesCredit false. */
export function adminContext(p: {
  sql: any;
  db: D1Database;
  base: AdminTurnBase;
  request: AdminChatRequest;
  mode: AdminMode;
  evalCompany: boolean;
  billing: { task_credits?: number | null; tasks_used?: number | null; subscription_status?: string | null } | null;
  onDataChange: (type: string) => void;
}): OperatorContext {
  const paid = p.billing?.subscription_status === "active";
  const taskCreditsRemaining = (p.billing?.task_credits ?? 50) - (p.billing?.tasks_used ?? 0);
  return {
    ...p.base,
    sql: p.sql,
    db: p.db,
    companyId: p.request.companyId || "unknown",
    companySlug: p.request.companySlug || "unknown",
    companyName: p.request.companyName || "Unknown Company",
    userEmail: p.request.ownerEmail || undefined,
    userName: p.request.ownerName || undefined,
    // Always: support uses tools even when the founder has no plan or
    // credits left (the prompt would otherwise tell the AI not to)
    subscriptionActive: true,
    paidSubscriber: paid,
    taskCreditsRemaining,
    chatChargesCredit: false,
    onTaskCreditUsed: undefined,
    toolScope: p.mode === "read" ? "admin_read" : undefined,
    supportRun: { mode: p.mode, asFounder: p.evalCompany, followUps: true },
    mailDryRun: p.evalCompany,
    onDataChange: p.onDataChange
  };
}

/** One admin chat turn: history (with the message), the run, and, when
 *  persisted, the turn stored in the chat. `notify` is the DO's data-change
 *  callback; a turn that isn't stored never sends a chat update. */
export async function adminChatTurn(p: {
  sql: any;
  db: D1Database;
  base: AdminTurnBase;
  request: AdminChatRequest;
  evalCompany: boolean;
  notify: (type: string) => void;
  /** Replaces the Anthropic model (the checks) */
  model?: LanguageModel;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseAdminChat(p.request);
  if ("error" in parsed) return { status: 400, body: { error: parsed.error } };
  const { message, mode, persist } = parsed;
  // A turn that may change the company is always shown to the founder;
  // only eval companies (no founder) may skip that
  if (mode === "write" && !persist && !p.evalCompany) {
    return { status: 400, body: { error: "Write mode is always stored in the founder's chat (persist: false only for eval companies)" } };
  }
  const billing = p.request.ownerUserId
    ? await p.db
        .prepare(`SELECT task_credits, tasks_used, subscription_status FROM user_billing WHERE user_id = ?`)
        .bind(p.request.ownerUserId)
        .first<{ task_credits: number; tasks_used: number; subscription_status: string }>()
    : null;
  const ctx = adminContext({
    sql: p.sql,
    db: p.db,
    base: p.base,
    request: p.request,
    mode,
    evalCompany: p.evalCompany,
    billing,
    onDataChange: (type) => {
      if (type === "chat" && !persist) return;
      p.notify(type);
    }
  });
  const startedAt = Date.now();
  const history = buildChatHistory(p.sql, { content: message, source: "support" }, p.evalCompany);
  const result = await runAdminChat(ctx, history, { model: p.model });
  if (persist) {
    storeAdminTurn(p.sql, message, result, startedAt);
    p.notify("chat");
  }
  return { status: 200, body: { ...result, mode, persist, eval: p.evalCompany } };
}
