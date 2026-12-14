// readSkill: the skills (mcp-skills.ts) as a tool, for clients that don't
// load skills over MCP (most clients besides Claude Code: they only call
// tools). The same files, in the connection's brand. Without skill: the
// list with what each is for; with skill: its SKILL.md and the names of its
// other files; with file: one of them. Counted per connection
// (mcp-skill-use.ts) so /admin/metrics shows which clients need it.
import { tool } from "ai";
import { z } from "zod/v4";
import { brandOfHost } from "../../platform/brand";
import { SKILL_NAMES } from "../mcp-stage";
import { skillText } from "../mcp-skills";
import { noteSkillUse } from "../mcp-skill-use";
import type { ToolContext } from "./context";

export function readSkillTool(ctx: ToolContext) {
  return tool({
    description:
      "The know-how for the founder's work, as step-by-step instructions to follow: start-my-business, grow, launch, add-booking, add-meetings, add-phone, add-support, bookkeeping, run-ads, weekly-review, answer-email, setup-routines, client-work, compliance-pack. Use it when your client doesn't load this server's skills itself. Without skill: what each one is for; with skill: its instructions (SKILL.md) and its other files; with file: one of those files.",
    inputSchema: z.object({
      skill: z.enum(SKILL_NAMES).optional().describe("Which skill (whoami's nextSkill says which fits now)"),
      file: z.string().optional().describe("One of the skill's other files, as its SKILL.md names it (e.g. landing-page.md)")
    }),
    execute: async ({ skill, file }) => {
      let host = "";
      try {
        host = ctx.mcp?.origin ? new URL(ctx.mcp.origin).hostname : "";
      } catch {}
      if (ctx.mcp?.grantId) await noteSkillUse(ctx.db, { id: ctx.mcp.grantId }, "tool");
      return skillText(brandOfHost(host), skill, file, { noMoney: ctx.mcp?.noMoney, origin: ctx.mcp?.origin });
    }
  });
}
