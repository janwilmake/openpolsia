// businessFit: what OpenPolsia covers for the founder's kind of business,
// its gaps, and for each gap another MCP server the founder can add in the
// same client (business-fit.ts holds the map, from
// research/business-types.md). The model picks the type from the list
// (a call without type returns it); nothing here guesses it from words.
// hit records a gap the founder ran into mid-work. Read-only for the
// company: it only records (company, type, gap ids) for counting.
import { tool } from "ai";
import { z } from "zod/v4";
import { linkSite } from "../../platform/brand";
import {
  BUSINESS_TYPES,
  COMPANIONS,
  GAPS,
  HIT_NOTE_MAX,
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
  return "Claude: Customize → Connectors → + Add → Add custom connector, paste the URL, sign in at the vendor (search the Connectors directory for the name first). Other clients: add the URL as a remote MCP server.";
}

/** A gap as the tool shows it: its companions with their links. */
export function gapView(gap: Gap) {
  return {
    id: gap.id,
    gap: gap.label,
    kind: gap.kind,
    ...(gap.status ? { status: gap.status } : {}),
    ...(gap.meanwhile ? { meanwhile: gap.meanwhile } : {}),
    use: gap.use.map((id) => {
      const x = COMPANIONS[id];
      return { name: x.name, ...(x.url ? { url: x.url } : {}), docs: x.docs, ...(x.beta ? { beta: true } : {}), note: x.note };
    })
  };
}

const KINDS = "kind: recipe = you can build it here from the platform's tools (database, email from apps, Stripe, crons); platform = not here yet; elsewhere = needs the founder's own account at another service.";

export function businessFitTool(ctx: ToolContext) {
  return tool({
    description:
      "What OpenPolsia covers for the founder's kind of business, what it doesn't (gaps), and for each gap another MCP server the founder can add next to OpenPolsia in the same client, with its URL. At the start of a business: call it without type to get the types, pick the one that fits the founder's own words, and call again with type (\"other\" when none fits). When the founder asks for something OpenPolsia can't do: call it with hit (a gap id, or a few words) to note it and get the companion. Never say OpenPolsia covers a gap.",
    inputSchema: z.object({
      type: z.string().max(60).optional().describe('A type id from this tool\'s list, or "other"'),
      business: z.string().max(1000).optional().describe("The business in the founder's words, for your own choice of type (not stored)"),
      hit: z.string().max(300).optional().describe("A gap the founder just ran into: its id, or a few words of what they asked for (no names or contact details)")
    }),
    execute: async ({ type, hit }) => {
      const brand = linkSite(ctx.mcp?.origin).brand.name;
      const addAs = addLine(ctx);
      if (hit !== undefined) {
        const text = oneLine(hit, HIT_NOTE_MAX).trim();
        if (!text) return { error: "hit needs a gap id or a few words." };
        const gap = gapById(text.toLowerCase());
        if (gap) {
          const recorded = await recordHit(ctx.db, ctx.companyId, gap.id, null);
          return {
            recorded,
            gap: gapView(gap),
            addAs,
            tell: `Say in one line that ${brand} doesn't do this yet${gap.kind === "recipe" ? " as a tool, but you can build it here" : ""}${gap.use.length ? `, and offer ${gap.use.map((id) => COMPANIONS[id].name).join(" or ")} (a sign-up at that vendor)` : ""}. Never say ${brand} does it.`
          };
        }
        const recorded = await recordHit(ctx.db, ctx.companyId, "other", text);
        return {
          recorded,
          gap: null,
          note: "No gap id matched, so it is noted as written. If one below fits, offer its companions (call again with its id for the links).",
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
        ...(known ? {} : { note: "No type fits, so no gaps are known yet: when the founder asks for something this doesn't do, call with hit." }),
        kinds: KINDS,
        addAs,
        tell: `Tell the founder in 2-3 lines what ${brand} covers for this business, and for the gaps they need now which other MCP server to add next to ${brand} (a sign-up at that vendor; beta ones say so). Never say ${brand} covers a gap or when it will.`
      };
    }
  });
}
