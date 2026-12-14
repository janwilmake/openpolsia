// companyLog: the company's log of intentions, actions and results
// (platform/company-log.ts), kept in the company's object. Only the AI
// writes it; who is the account behind the call, never an argument. After
// each write this week's momentum goes to the company's row in D1
// (company-context.ts), so lists show it without asking every object.
import { tool } from "ai";
import { z } from "zod/v4";
import { addEntry, listEntries, LOG_RESULTS, momentumOf, resolveEntry, type LogMode } from "../../platform/company-log";
import { RUN_SOURCES, saveMomentum } from "../../platform/company-context";
import type { ToolContext } from "./context";

export const LOG_TOOL = "companyLog";

/** Who calls: the owner (the founder), someone in the team, or a run with
 *  no person in it (source routine or pass) */
export function logModeOf(ctx: ToolContext, source: string | undefined): LogMode {
  if (source === "routine" || source === "pass") return "engine";
  return (ctx.mcp?.role ?? "owner") === "owner" ? "founder" : "teammate";
}
/** The account behind the call: the caller's email, the owner's when it is them */
export const whoOf = (ctx: ToolContext): string => ((ctx.mcp?.role ?? "owner") === "owner" ? ctx.userEmail : ctx.mcp?.actor) || "unknown";

export function companyLogTool(ctx: ToolContext) {
  return tool({
    description:
      "The company's log: what we decided or meant to do, what was done, how it turned out, and who (a person or a routine). add: once at the end of every chat that decided or changed something (none for reads), facts only. resolve: a pending one is done, failed or dropped. list: the latest.",
    inputSchema: z.object({
      action: z.enum(["add", "resolve", "list"]).optional().describe("Default list"),
      intention: z.string().optional().describe("add: what it was for, as the founder or the task said it"),
      did: z.string().optional().describe("add, resolve: what was done"),
      result: z.enum(LOG_RESULTS).optional().describe("add: default done when did is given, else pending"),
      note: z.string().optional().describe("A short note on the result"),
      id: z.number().int().optional().describe("resolve: the entry; list: only older ones"),
      source: z.enum(RUN_SOURCES).optional().describe("routine: no person in this chat (a scheduled task or agent); pass: a one-time pass. Default chat"),
      limit: z.number().int().min(1).max(100).optional()
    }),
    execute: async ({ action, intention, did, result, note, id, source, limit }) => {
      const act = action ?? "list";
      if (act === "list") {
        const entries = listEntries(ctx.sql, { limit, before: id });
        return { company: ctx.companySlug, entries, momentum: momentumOf(ctx.sql), ...(entries.length ? {} : { note: "Nothing logged yet." }) };
      }
      const out =
        act === "add"
          ? addEntry(ctx.sql, { who: whoOf(ctx), mode: logModeOf(ctx, source), intention, did, result, note })
          : resolveEntry(ctx.sql, id, { result, did, note });
      if ("error" in out) return out;
      // This week's two numbers on the company's row (overwritten)
      const momentum = momentumOf(ctx.sql);
      await saveMomentum(ctx.db, ctx.companyId, momentum);
      ctx.onDataChange?.("log");
      return { [act === "add" ? "added" : "resolved"]: out, momentum };
    }
  });
}
