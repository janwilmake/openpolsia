// What an outside agent did, in the company's internal log: also written
// by the company's object itself (company-do.ts).
import { chatNote } from "../platform/chat-note";
import type { ToolContext } from "./tools/context";

/** Who did it, as every note names it: never the client's own name (the
 *  app chose it). */
export const MCP_NOTE_LABEL = "An outside agent (MCP)";

/** A note in the company's internal log about what an outside agent did. */
export function mcpNote(ctx: Pick<ToolContext, "sql" | "onDataChange"> & { mcp?: { actor?: string } }, what: string): void {
  // Someone else than the owner: whose agent it was (members.ts)
  const who = ctx.mcp?.actor ? `${MCP_NOTE_LABEL} of ${ctx.mcp.actor}` : MCP_NOTE_LABEL;
  if (chatNote(ctx.sql, `${who} ${what}.`, "mcp")) ctx.onDataChange?.("chat");
}
