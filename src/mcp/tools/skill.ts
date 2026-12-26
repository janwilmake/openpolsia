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
import { editionsOf } from "../editions";
import { COMPUTER_SKILLS, skillText } from "../mcp-skills";
import { computerFor } from "../../capabilities/computer/computer-work";
import { noteSkillUse } from "../mcp-skill-use";
import type { ToolContext } from "./context";

export function readSkillTool(ctx: ToolContext) {
  return tool({
    description:
      "The step-by-step know-how for a task, with each tool in detail; useful for work of more than a few steps (whoami's nextSkill; a site: start-my-business; selling or sign-ups: launch; getting users: grow). start-my-business, grow, launch, add-booking, add-meetings, add-phone, add-support, bookkeeping, run-ads, weekly-review, answer-email, setup-routines, client-work, compliance-pack, mobile-app, edit-video. Without skill: what each is for; with skill: its SKILL.md and its files; with file: one of them.",
    inputSchema: z.object({
      skill: z.enum(SKILL_NAMES).optional().describe("Which skill (whoami's nextSkill says which fits now)"),
      file: z.string().optional().describe("One of its files, e.g. landing-page.md")
    }),
    execute: async ({ skill, file }) => {
      let host = "";
      try {
        host = ctx.mcp?.origin ? new URL(ctx.mcp.origin).hostname : "";
      } catch {}
      if (ctx.mcp?.grantId) await noteSkillUse(ctx.db, { id: ctx.mcp.grantId }, "tool");
      // (asked only when it matters: the list, or a skill for the computer)
      const computer = (!skill || COMPUTER_SKILLS.includes(skill)) && !!ctx.env && (await computerFor(ctx.env, ctx.companyId));
      return skillText(brandOfHost(host), skill, file, editionsOf(ctx.mcp?.editions), computer);
    }
  });
}
