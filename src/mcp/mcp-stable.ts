// The stable edition: what is released. /mcp and /claude/mcp get it, by their
// address (editions.ts); /mcp/latest doesn't. It takes away what
// unreleased.ts lists: a whole tool (hiddenTools), an input property or an
// enum value (forTool), and refuses a call that uses one, as if it weren't
// there (hides, refusal). Nothing else: with an empty list, /mcp is the code.
import type { Edition, EditionTool } from "./editions";
import { UNRELEASED, type Unreleased } from "./unreleased";

const ENTRIES = Object.entries(UNRELEASED) as [string, Unreleased][];
/** The working tool behind a listed one */
const workingOf = ([name, u]: [string, Unreleased]) => u.tool ?? name;

export const STABLE_HIDDEN_TOOLS: readonly string[] = [...new Set(ENTRIES.filter(([, u]) => u.whole).flatMap((e) => [e[0], workingOf(e)]))];

const has = (args: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(args, k);
const isValue = (v: unknown, of: readonly string[]) => (typeof v === "string" && of.includes(v.trim())) || (Array.isArray(v) && v.some((x) => typeof x === "string" && of.includes(x.trim())));

/** What of this call isn't released: a property or value it sends, or the
 *  tool itself. null: all released. */
function unreleasedIn(tool: string, args: Record<string, unknown> = {}): { listed: string; property?: string; value?: string } | null {
  for (const e of ENTRIES) {
    const [listed, u] = e;
    if (tool !== listed && tool !== workingOf(e)) continue;
    if (u.whole) return { listed };
    const property = (u.properties ?? []).find((k) => has(args, k));
    if (property) return { listed, property };
    for (const [k, values] of Object.entries(u.values ?? {})) {
      if (!has(args, k) || !isValue(args[k], values)) continue;
      const sent = args[k];
      const value = (Array.isArray(sent) ? sent : [sent]).find((x) => typeof x === "string" && values.includes(x.trim())) as string;
      return { listed, property: k, value: value.trim() };
    }
  }
  return null;
}

export const stableHides = (tool: string, args: Record<string, unknown> = {}): boolean => unreleasedIn(tool, args) !== null;

/** As if it weren't there: the tool unknown, the argument not one of its
 *  own (arg-help.ts says it so for a name a tool doesn't have) */
export function stableRefusal(_origin: string, tool: string, args: Record<string, unknown> = {}): string {
  const u = unreleasedIn(tool, args) ?? { listed: tool };
  if (!u.property) return `Unknown tool: ${u.listed}. tools/list has the tools; a chat's list can be out of date: start a new chat.`;
  if (u.value === undefined) return `Invalid arguments for ${u.listed}: ${JSON.stringify(u.property)} is not one of its arguments. Call ${u.listed} again without it.`;
  return `Invalid arguments for ${u.listed}: ${u.property} ${JSON.stringify(u.value)} is not one of its values. Call ${u.listed} again with one tools/list gives.`;
}

const without = (values: readonly string[]) => (p: any) => {
  if (!p || typeof p !== "object") return p;
  let out = p;
  if (Array.isArray(p.enum)) out = { ...out, enum: p.enum.filter((v: unknown) => !values.includes(v as string)) };
  if (p.items && Array.isArray(p.items.enum)) out = { ...out, items: { ...p.items, enum: p.items.enum.filter((v: unknown) => !values.includes(v as string)) } };
  return out;
};

/** A listed tool without its unreleased properties and values. The same
 *  object when it has none (and a schema's own key order otherwise) */
export function forStable<T extends EditionTool>(tool: T): T {
  const u = Object.prototype.hasOwnProperty.call(UNRELEASED, tool.name) ? UNRELEASED[tool.name] : null;
  const schema = tool.inputSchema;
  if (!u || u.whole || !schema?.properties) return tool;
  const out = (u.properties ?? []).filter((k) => has(schema.properties, k));
  const vals = Object.entries(u.values ?? {}).filter(([k]) => has(schema.properties, k));
  if (!out.length && !vals.length) return tool;
  const properties = Object.fromEntries(
    Object.entries(schema.properties as Record<string, unknown>)
      .filter(([k]) => !out.includes(k))
      .map(([k, p]) => [k, vals.some(([v]) => v === k) ? without(vals.find(([v]) => v === k)![1])(p) : p])
  );
  const inputSchema = { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.filter((k: string) => !out.includes(k)) } : {}) };
  return { ...tool, inputSchema };
}

export const STABLE_EDITION: Edition = {
  id: "stable",
  hiddenTools: STABLE_HIDDEN_TOOLS,
  hides: stableHides,
  refusal: stableRefusal,
  forTool: forStable
};
