// How easily an AI finds a tool by searching, without a model or the
// network: the two searches the Claude API documents for tools (BM25, and a
// case-insensitive regex), over a tool's name, description, argument names
// and argument descriptions, 5 results. Used by scripts/tool-search-test.ts;
// the how and why: research/tool-findability.md.
import type { McpToolDef } from "../src/mcp/mcp-tools";
import { workingTools } from "../src/mcp/tool-surface";
import { heldOut, type Prompt } from "./tool-search-prompts";

export type Engine = "bm25" | "opening" | "regex";
export const ENGINES: Engine[] = ["bm25", "opening", "regex"];
/** How many results a search gives. */
export const TOP = 5;
/** What counts as a description's opening. */
export const OPENING = 100;

/** Words an AI leaves out of a search. */
const STOP = new Set(
  "a an the and or but if in on at to of for from with by as is are was were be been am do does did doing has have had having i me my mine we us our you your he she it its her his they them their this that these those there here what which who whom where when why how can could should would will shall may might must not no yes so than then too very just also into out up down off over again now get got go let please want need".split(" ")
);

/** Lower-case words; a camelCase name as its words ("rollbackApp": rollback
 *  app), an address or hyphenated word in parts. No stemming: the real
 *  searches don't document any, so a description has to have the word. */
export const words = (text: string): string[] =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .normalize("NFKD")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
/** The words of a question that a search keeps (all of them when none would be left). */
export const keywords = (query: string): string[] => {
  const all = [...new Set(words(query))];
  const kept = all.filter((w) => w.length > 1 && !STOP.has(w));
  return kept.length ? kept : all;
};

const argText = (t: McpToolDef): string => {
  const props = ((t.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {}) as Record<string, { description?: string }>;
  return Object.entries(props)
    .map(([k, v]) => `${k} ${v?.description ?? ""}`)
    .join(" ");
};
/** What a search reads of a tool. "opening": only its name and the first
 *  words of its description, for a client that shows or weighs just those. */
export const searchText = (t: McpToolDef, engine: Engine): string => (engine === "opening" ? `${t.name} ${t.description.slice(0, OPENING)}` : `${t.name} ${t.description} ${argText(t)}`);

/** A search over the tools: a question to the names of the best ones first. */
export function searcher(tools: McpToolDef[], engine: Engine): (query: string) => string[] {
  const docs = tools.map((t) => ({ name: t.name, text: searchText(t, engine), words: words(searchText(t, engine)) }));
  if (engine === "regex") {
    // The keywords as one regex a|b|c: the tool with most different ones
    // first, then the one that has them earliest
    return (query) => {
      const keys = keywords(query).map((w) => new RegExp(`\\b${w}`, "i"));
      return docs
        .map((d) => {
          const split = d.text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
          const at = keys.map((k) => split.search(k)).filter((i) => i >= 0);
          return { name: d.name, hits: at.length, first: Math.min(...at, Infinity) };
        })
        .filter((d) => d.hits)
        .sort((a, b) => b.hits - a.hits || a.first - b.first)
        .map((d) => d.name);
    };
  }
  const K1 = 1.2;
  const B = 0.75;
  const average = docs.reduce((n, d) => n + d.words.length, 0) / docs.length;
  const counts = docs.map((d) => {
    const m = new Map<string, number>();
    for (const w of d.words) m.set(w, (m.get(w) ?? 0) + 1);
    return m;
  });
  const idf = (w: string) => {
    const n = counts.filter((c) => c.has(w)).length;
    return Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
  };
  return (query) => {
    const keys = keywords(query).map((w) => ({ w, idf: idf(w) }));
    return docs
      .map((d, i) => ({
        name: d.name,
        score: keys.reduce((sum, k) => {
          const tf = counts[i].get(k.w) ?? 0;
          return sum + (k.idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.words.length) / average));
        }, 0)
      }))
      .filter((d) => d.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((d) => d.name);
  };
}

/** The right tools of a question, as this list names them: a list from
 *  before the merge (December 2026) has the working tools' own names. */
export function rightNames(prompt: Prompt, names: Set<string>): string[] {
  const now = prompt.tools.map((t) => t.split(" ")[0]).filter((t) => names.has(t));
  const old = prompt.tools.flatMap(workingTools).filter((t) => names.has(t));
  return names.has("companyOverview") ? now : old;
}

export interface Score {
  prompts: number;
  hit1: number;
  hit5: number;
  misses: { prompt: Prompt; got: string[] }[];
}
/** hit@1 and hit@5 (0 to 100) of the prompts with a right tool first, or in
 *  the first five; which: the ones to tune on, or the held-out ones. */
export function score(tools: McpToolDef[], engine: Engine, prompts: Prompt[], which: "tuned" | "heldOut"): Score {
  const search = searcher(tools, engine);
  const names = new Set(tools.map((t) => t.name));
  const mine = prompts.filter((_, i) => heldOut(i) === (which === "heldOut"));
  let hit1 = 0;
  const misses: Score["misses"] = [];
  for (const prompt of mine) {
    const got = search(prompt.query).slice(0, TOP);
    const right = rightNames(prompt, names);
    if (right.includes(got[0])) hit1++;
    if (!got.some((g) => right.includes(g))) misses.push({ prompt, got });
  }
  const percent = (n: number) => Math.round((1000 * n) / mine.length) / 10;
  return { prompts: mine.length, hit1: percent(hit1), hit5: percent(mine.length - misses.length), misses };
}
