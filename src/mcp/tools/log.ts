// companyLog: the company's log of intentions, actions and results
// (platform/company-log.ts), kept in the company's object. Only the AI
// writes it; who is the account behind the call, never an argument. After
// each write this week's momentum goes to the company's row in D1
// (pushMomentum), so lists show it without asking every object.
import { tool } from "ai";
import { z } from "zod/v4";
import { addEntry, listEntries, LOG_RESULTS, momentumOf, pushMomentum, resolveEntry, type LogMode } from "../../platform/company-log";
import { RUN_SOURCES } from "../../platform/company-context";
import type { ToolContext } from "./context";

export const LOG_TOOL = "companyLog";

const isOwner = (ctx: ToolContext) => (ctx.mcp?.role ?? "owner") === "owner";
/** The owner's own connection: the only one whose calls may say they are
 *  a routine (no build connection, no one else in the team) */
export const ownConnection = (ctx: ToolContext) => isOwner(ctx) && !ctx.mcp?.build;

/** Who calls: the owner (the founder), someone in the team, or a run with
 *  no person in it (source routine, or a one-time pass), from the owner's
 *  own connection only; anyone else's source is ignored */
export function logModeOf(ctx: ToolContext, source: string | undefined): LogMode {
  if (ownConnection(ctx) && source === "routine") return "engine";
  if (ownConnection(ctx) && source === "pass") return "pass";
  return isOwner(ctx) ? "founder" : "teammate";
}
/** The account behind the call: the caller's email, the owner's when it is them */
export const whoOf = (ctx: ToolContext): string => (isOwner(ctx) ? ctx.userEmail : ctx.mcp?.actor) || "unknown";

export function companyLogTool(ctx: ToolContext) {
  return tool({
    description:
      "The company's log: what we decided or meant to do, what was done, how it turned out, and who (a person or a routine). add: once at the end of every chat that decided or changed something (none for reads), facts only. resolve: a pending one is done, failed or dropped. list: the latest.",
    inputSchema: z.object({
      action: z.enum(["add", "resolve", "list"]).optional().describe("Default list"),
      intention: z.string().optional().describe("add: what it was for, as the founder or the task said it"),
      did: z.string().optional().describe("add: what was done (fixed once added)"),
      result: z.enum(LOG_RESULTS).optional().describe("add: default done when did is given, else pending"),
      note: z.string().optional().describe("A short note on the result; resolve adds it to the entry's notes"),
      id: z.number().int().optional().describe("resolve: the entry (yours, or as an admin or the owner); list: only older ones"),
      source: z.enum(RUN_SOURCES).optional().describe("routine: no person in this chat (a scheduled task or agent on the owner's connection). Default chat"),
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
          : resolveEntry(ctx.sql, id, { result, note, did, intention }, { email: whoOf(ctx), anyEntry: isOwner(ctx) || ctx.mcp?.role === "admin" });
      if ("error" in out) return out;
      // This week's two numbers on the company's row (counted again right before it is written)
      await pushMomentum(ctx.db, ctx.sql, ctx.companyId);
      ctx.onDataChange?.("log");
      return { [act === "add" ? "added" : "resolved"]: out, momentum: momentumOf(ctx.sql) };
    }
  });
}
