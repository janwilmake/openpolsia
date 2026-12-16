// businessFit: what OpenPolsia covers for the founder's kind of business,
// its gaps, and for each gap another MCP server the founder can add in the
// same client (business-fit.ts holds the map, from
// Firmkit company files: research/business-types.md). The model picks the type from the list
// (a call without type returns it); nothing here guesses it from words.
// hit looks up one gap by its id. Read-only for the company: it only counts
// (company, type, gap ids). Nothing of the conversation is stored: no text,
// also not of a gap that isn't in the list.
import { tool } from "ai";
import { z } from "zod/v4";
import { linkSite } from "../../platform/brand";
import {
  BUSINESS_TYPES,
  COMPANIONS,
  GAPS,
  OTHER_TYPE,
  coveredOf,
  gapById,
  recordFit,
  recordHit,
  typeById,
  type Fit,
  type Gap
} from "../../platform/business-fit";
import { oneLine, type ToolContext } from "./context";

const FIT_TEXT: Record<Fit, string> = {
  green: "runs here today",
  yellow: "runs here, with gaps the founder works around",
  red: "big gaps: this is one tool of several"
};

/** How the founder adds a server in the client that calls (one line). */
export function addLine(ctx: Pick<ToolContext, "mcp" | "runBy">): string {
  if (ctx.mcp?.chatgpt) return "ChatGPT: chatgpt.com/plugins, + → Add custom MCP server, paste the URL, OAuth.";
  if (/claude[ -]?code/i.test(ctx.runBy || "")) return "Claude Code: claude mcp add --transport http <name> <url>, then /mcp to sign in.";
  return "Give the founder the companion's link for the AI they use, one click: claude (Claude's directory: Add to Claude, then sign in at the vendor) or grok (Grok's marketplace: Add to Grok Bot). Only without one: the url as a custom connector (Claude: Customize → Connectors → + Add → Add custom connector; Grok: grok.com/connectors → New Connector → Custom; other AIs: a remote MCP server).";
}

/** A gap as the tool shows it: its companions with their links. */
export function gapView(gap: Gap) {
  return {
    id: gap.id,
    gap: gap.label,
    kind: gap.kind,
    ...(gap.status ? { status: gap.status } : {}),
    ...(gap.networks ? { networks: gap.networks.map((n) => `${n.name}: ${n.status}`) } : {}),
    ...(gap.meanwhile ? { meanwhile: gap.meanwhile } : {}),
    use: gap.use.map((id) => {
      const x = COMPANIONS[id];
      return { name: x.name, ...(x.claude ? { claude: x.claude } : {}), ...(x.grok ? { grok: x.grok } : {}), ...(x.url ? { url: x.url } : {}), docs: x.docs, ...(x.beta ? { beta: true } : {}), note: x.note };
    })
  };
}

const KINDS = "kind: recipe = you can build it here from the platform's tools (database, email from apps, Stripe, crons); platform = not here yet; elsewhere = needs the founder's own account at another service.";

export function businessFitTool(ctx: ToolContext) {
  return tool({
    description:
      "What OpenPolsia does and doesn't cover for the founder's kind of business, and for each gap another MCP server to add next to it. At the start: without type for the types, then with the one that fits (\"other\" when none does). For something OpenPolsia can't do: with hit (the gap's id). Never say OpenPolsia covers a gap.",
    inputSchema: z.object({
      type: z.string().max(60).optional().describe('A type id from its list, or "other"'),
      hit: z.string().max(60).optional().describe("A gap's id from its lists, e.g. sms")
    }),
    execute: async ({ type, hit }) => {
      const brand = linkSite(ctx.mcp?.origin).brand.name;
      const addAs = addLine(ctx);
      if (hit !== undefined) {
        const gap = gapById(hit.trim().toLowerCase());
        if (gap) {
          const recorded = await recordHit(ctx.db, ctx.companyId, gap.id);
          return {
            recorded,
            gap: gapView(gap),
            addAs,
            tell: `Say in one line that ${brand} doesn't do this yet${gap.kind === "recipe" ? " as a tool, but you can build it here" : ""}${gap.meanwhile ? `; first what works meanwhile (do that part yourself)` : ""}${gap.use.length ? `, and offer ${gap.use.map((id) => COMPANIONS[id].name).join(" or ")}${gap.meanwhile ? " as an optional extra" : ""} (a sign-up at that vendor) with its link as addAs says` : ""}. Never say ${brand} does it.`
          };
        }
        return {
          gap: null,
          note: "No gap has this id. If one below fits, call again with its id for its companions.",
          gaps: Object.values(GAPS).map((x) => `${x.id}: ${x.label} (${x.kind})${x.use.length ? ` → ${x.use.map((id) => COMPANIONS[id].name).join(", ")}` : ""}`)
        };
      }
      const id = (type || "").trim().toLowerCase();
      const known = typeById(id);
      if (!known && id !== OTHER_TYPE) {
        return {
          ...(id ? { unknown: `No type "${oneLine(type, 60)}".` } : {}),
          pick: 'Pick the type that fits the business, from the founder\'s own words, and call again with type. "other" when none fits.',
          types: [...BUSINESS_TYPES.map((x) => `${x.id}: ${x.name} (${x.category})`), `${OTHER_TYPE}: none of these`]
        };
      }
      const gaps = known ? known.gaps.map((g) => GAPS[g]) : [];
      await recordFit(ctx.db, ctx.companyId, known ? known.id : OTHER_TYPE, gaps.map((g) => g.id));
      return {
        business: known ? known.name : "Other",
        ...(known ? { fit: `${known.fit}: ${FIT_TEXT[known.fit]}${known.fitNote ? ` (${known.fitNote})` : ""}` } : {}),
        covered: coveredOf(known ?? null),
        gaps: gaps.map(gapView),
        ...(known ? {} : { note: "No type fits, so no gaps are known yet: call with hit for the list of gaps." }),
        kinds: KINDS,
        addAs,
        tell: `Tell the founder in 2-3 lines what ${brand} covers for this business, and for the gaps they need now what works meanwhile, then which other MCP server to add next to ${brand} (a sign-up at that vendor; beta ones say so; its link as addAs says). Never say ${brand} covers a gap or when it will.`
      };
    }
  });
}
