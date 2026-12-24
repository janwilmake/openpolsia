// Editions: what a platform gets of this server, when its store's rules ask
// for less than everything. One tool list, one code path; an edition only
// takes away, and says it in one place:
//
//   mcp-chatgpt.ts           a ChatGPT connection, by its client
//   mcp-claude.ts            a Claude connection, by its client
//   mcp-claude-directory.ts  Claude's connector directory, by its address
//   mcp-stable.ts            what is released (unreleased.ts): /mcp and
//                            /claude/mcp, by their address; /mcp/latest
//                            has everything
//
// By client: the store's rules hold for everyone who connects with that app.
// By address (mcp-paths.ts): only who connects there gets less; a connection
// at /mcp keeps everything released, one at /mcp/latest also the rest. Both can hold at once (a Claude connection at the
// directory's address), and then each takes its own part away.
//
// mcp.ts asks the connection's editions for the list, each call, the skills
// and the answers. A new platform: one file with an Edition, its id here, its
// address in mcp-paths.ts if it has one. scripts/editions-test.ts holds every
// edition to it: what it hides isn't listed and can't be called; for the
// directory also that no text it serves names what isn't there.
// (What ChatGPT isn't told about money in other texts still goes by the
// `chatgpt` flag: paywall.ts, paid-limits.ts, mcp-account.ts.)
import { isChatGptClient, CHATGPT_EDITION, type ClientHints } from "./mcp-chatgpt";
import { isClaudeClient, CLAUDE_EDITION } from "./mcp-claude";
import { CLAUDE_DIRECTORY_EDITION } from "./mcp-claude-directory";
import { STABLE_EDITION } from "./mcp-stable";
import { CLAUDE_DIRECTORY_PATH, MCP_PATH, type McpPath } from "./mcp-paths";
import type { McpCallAnswer } from "./mcp-tools";
import type { Grant } from "./grants";

export type EditionId = "chatgpt" | "claude" | "claude-directory" | "stable";

/** A tool as tools/list has it */
export interface EditionTool {
  name: string;
  description?: string;
  inputSchema?: any;
  outputSchema?: any;
  _meta?: any;
}

/** A whole part of the product, for the texts that aren't one tool's
 *  (the server instructions, the next step, a founder's first session) */
export type Part = "posts" | "ads";

/** A card: its kind, and what approving it does (cards.ts actionOf) */
export interface CardKind {
  kind: string;
  action: string | null;
}

export interface Edition {
  id: EditionId;
  /** Working tools it doesn't have at all (tool-surface.ts) */
  hiddenTools: readonly string[];
  /** May it not make this call? By the working tool and its arguments */
  hides(tool: string, args?: Record<string, unknown>): boolean;
  /** May it not make this call, by the tool's name in tools/list and the
   *  arguments as called (before tool-surface.ts resolveCall drops an
   *  action's key and renames arguments)? Only the stable edition goes by
   *  that: the others hide by the working tool */
  hidesListed?(listed: string, args?: Record<string, unknown>): boolean;
  /** What such a call gets (args: the call's arguments it hides) */
  refusal(origin: string, tool: string, args?: Record<string, unknown>): string;
  /** May it not approve or edit this card? (decideApproval; rejecting is always fine) */
  hidesCard?(card: CardKind, decision: "approve" | "edit"): boolean;
  /** A card it doesn't have at all: not shown, approved or edited, only
   *  counted (rejecting by its id is fine) */
  hiddenCard?(card: CardKind): boolean;
  /** A listed tool's own texts without it. The same object when nothing changes */
  forTool?<T extends EditionTool>(tool: T): T;
  hiddenSkills?: readonly string[];
  /** A skill's file without it; null: not served */
  skillFile?(skill: string, path: string, text: string): string | null;
  /** An answer that names something it hides says so after it */
  noted?(answer: McpCallAnswer, origin: string): McpCallAnswer;
  lacks?: readonly Part[];
  /** The server instructions as it serves them */
  instructions?(text: string): string;
  /** A view (mcp-apps.ts), by its address in the code: the address and HTML
   *  it serves instead; null: the code's own */
  view?(uri: string): { uri: string; html: string } | null;
}

const EDITIONS: Record<EditionId, Edition> = {
  chatgpt: CHATGPT_EDITION,
  claude: CLAUDE_EDITION,
  "claude-directory": CLAUDE_DIRECTORY_EDITION,
  stable: STABLE_EDITION
};
export const ALL_EDITIONS: readonly Edition[] = Object.values(EDITIONS);

/** By address: /mcp/latest (MCP_LATEST_PATH) has none of its own */
const BY_PATH: Partial<Record<McpPath, readonly EditionId[]>> = { [MCP_PATH]: ["stable"], [CLAUDE_DIRECTORY_PATH]: ["stable", "claude-directory"] };

/** A connection's editions: its address's, then its client's. None: everything. */
export function editionIds(path: McpPath, grant: Pick<Grant, "client_id" | "client_name">, hints: ClientHints = {}): EditionId[] {
  const byPath = BY_PATH[path] ?? [];
  const byClient = isChatGptClient(grant, hints) ? "chatgpt" : isClaudeClient(grant, hints) ? "claude" : null;
  return [...byPath, ...(byClient ? [byClient as EditionId] : [])];
}

/** All of a connection's editions as one */
export interface Editions {
  ids: readonly EditionId[];
  hasTool(name: string): boolean;
  hides(tool: string, args?: Record<string, unknown>): boolean;
  /** Why this call isn't made (its arguments as sent, and as read), or null */
  refusal(origin: string, tool: string, ...args: Record<string, unknown>[]): string | null;
  /** May it not list or make this call, by the listed tool's name and its
   *  arguments as called (hidesListed) */
  hidesListed(listed: string, args?: Record<string, unknown>): boolean;
  /** Why a call by the listed name and arguments as called isn't made, or null */
  listedRefusal(origin: string, listed: string, args: Record<string, unknown>): string | null;
  cardRefusal(origin: string, card: CardKind, decision: string): string | null;
  showsCard(card: CardKind): boolean;
  forTool<T extends EditionTool>(tool: T): T;
  hasSkill(name: string): boolean;
  skillFile(skill: string, path: string, text: string): string | null;
  /** Which editions change the skills ("" : the same for everyone) */
  skillsKey: string;
  noted(answer: McpCallAnswer, origin: string): McpCallAnswer;
  lacks(part: Part): boolean;
  instructions(text: string): string;
  view(uri: string): { uri: string; html: string } | null;
}

/** A card as the editions judge it */
export const cardKindOf = (c: { kind: string; payload?: unknown }): CardKind => {
  const action = (c.payload as Record<string, unknown> | null | undefined)?._action;
  return { kind: c.kind, action: typeof action === "string" ? action : null };
};

const made = new Map<string, Editions>();

export function editionsOf(ids: readonly EditionId[] = []): Editions {
  const key = ids.join("+");
  const known = made.get(key);
  if (known) return known;
  const list = ids.map((id) => EDITIONS[id]);
  const all: Editions = {
    ids,
    hasTool: (name) => !list.some((e) => e.hiddenTools.includes(name)),
    hides: (tool, args) => list.some((e) => e.hides(tool, args)),
    refusal: (origin, tool, ...args) => {
      for (const e of list) {
        const hit = args.find((a) => e.hides(tool, a));
        if (hit) return e.refusal(origin, tool, hit);
      }
      return null;
    },
    hidesListed: (listed, args) => list.some((e) => e.hidesListed?.(listed, args)),
    listedRefusal: (origin, listed, args) => list.find((e) => e.hidesListed?.(listed, args))?.refusal(origin, listed, args) ?? null,
    cardRefusal: (origin, card, decision) => (decision === "approve" || decision === "edit" ? list.find((e) => e.hiddenCard?.(card) || e.hidesCard?.(card, decision))?.refusal(origin, "decideCard") ?? null : null),
    showsCard: (card) => !list.some((e) => e.hiddenCard?.(card)),
    forTool: (tool) => list.reduce((t, e) => e.forTool?.(t) ?? t, tool),
    hasSkill: (name) => !list.some((e) => e.hiddenSkills?.includes(name)),
    skillFile: (skill, path, text) => list.reduce<string | null>((t, e) => (t === null || !e.skillFile ? t : e.skillFile(skill, path, t)), text),
    skillsKey: list.filter((e) => e.skillFile || e.hiddenSkills?.length).map((e) => e.id).join("+"),
    noted: (answer, origin) => list.reduce((a, e) => e.noted?.(a, origin) ?? a, answer),
    lacks: (part) => list.some((e) => e.lacks?.includes(part)),
    instructions: (text) => list.reduce((t, e) => e.instructions?.(t) ?? t, text),
    view: (uri) => list.reduce<{ uri: string; html: string } | null>((v, e) => v ?? e.view?.(uri) ?? null, null)
  };
  made.set(key, all);
  return all;
}
