// The stable edition: what is released. /mcp and /claude/mcp get it, by their
// address (editions.ts); /mcp/latest doesn't. It takes away what
// unreleased.ts lists: a whole tool (hiddenTools), an input property or an
// enum value (forTool; an action's working tool: hiddenTools), and refuses a call that uses one, as if it weren't
// there (hides, refusal), and the skill files that are their recipes
// (UNRELEASED_SKILL_FILES: not served) or whole skills (UNRELEASED_SKILLS). It puts back the texts /mcp had: a
// tool's (forTool), the instructions' (instructions), a skill file's
// (skillFile), and a view's address and HTML (forTool's _meta, view).
// Nothing else: with empty lists, /mcp is the code.
import type { Edition, EditionTool } from "./editions";
import { LATEST_UNLISTED, UNRELEASED, UNRELEASED_INSTRUCTIONS, UNRELEASED_SKILL_FILES, UNRELEASED_SKILL_TEXTS, UNRELEASED_SKILLS, UNRELEASED_TEXTS, UNRELEASED_VIEWS, type TextEdit, type Unreleased } from "./unreleased";

/** The texts unreleased.ts puts back (another only in a check) */
export interface UnreleasedTexts {
  texts?: Readonly<Record<string, readonly TextEdit[]>>;
  instructions?: readonly TextEdit[];
  skillTexts?: Readonly<Record<string, readonly TextEdit[]>>;
  views?: Readonly<Record<string, { uri: string; html: string }>>;
}
const RELEASED_TEXTS: Required<UnreleasedTexts> = { texts: UNRELEASED_TEXTS, instructions: UNRELEASED_INSTRUCTIONS, skillTexts: UNRELEASED_SKILL_TEXTS, views: UNRELEASED_VIEWS };

type Entries = [string, Unreleased][];
const entriesOf = (list: Readonly<Record<string, Unreleased>>): Entries => Object.entries(list) as Entries;
/** The working tool behind a listed one */
const workingOf = ([name, u]: [string, Unreleased]) => u.tool ?? name;

const has = (args: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(args, k);
const valueIn = (v: unknown, of: readonly string[]): string | undefined => (Array.isArray(v) ? v : [v]).find((x): x is string => typeof x === "string" && of.includes(x.trim()))?.trim();

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** A field of a property this call gives in a form /mcp doesn't have */
function fieldIn(u: Unreleased, args: Record<string, unknown>): string | null {
  if (!u.fields || Object.entries(u.fields.only ?? {}).some(([k, v]) => args[k] !== v)) return null;
  for (const [path, was] of Object.entries(u.fields.in)) {
    const [k, field] = path.split(".");
    const v = isObject(args[k]) && has(args[k], field) ? args[k][field] : undefined;
    if (v === undefined || v === null) continue;
    if (!was || (Array.isArray(v) && v.some((x) => isObject(x)))) return path;
  }
  return null;
}
/** A listed property without its unreleased fields, the changed ones as /mcp has them */
const fieldsBack = (fields: NonNullable<Unreleased["fields"]>, k: string, p: any) => {
  if (!isObject(p?.properties)) return p;
  const mine = Object.entries(fields.in).filter(([path]) => path.startsWith(`${k}.`)).map(([path, was]) => [path.slice(k.length + 1), was] as const);
  if (!mine.length) return p;
  const was = new Map(mine);
  return { ...p, properties: Object.fromEntries(Object.entries(p.properties).filter(([f]) => was.get(f) !== null).map(([f, s]) => [f, was.get(f) ?? s])) };
};

/** What of this call isn't released: a property or value it sends, or the
 *  tool itself. null: all released. listed: by the name tools/list has and
 *  the arguments as called (an action's key and a renamed argument are
 *  only there: tool-surface.ts resolveCall), else by either name */
function unreleasedIn(entries: Entries, tool: string, args: Record<string, unknown> = {}, listed = false): { listed: string; property?: string; value?: string } | null {
  for (const e of entries) {
    const [name, u] = e;
    // The working tool behind an unreleased value, by its own name
    if (!listed && u.tools && Object.hasOwn(u.tools, tool)) {
      const value = u.tools[tool];
      const property = Object.entries(u.values ?? {}).find(([, vs]) => vs.includes(value))?.[0];
      return property ? { listed: name, property, value } : { listed: tool };
    }
    if (tool !== name && (listed || tool !== workingOf(e))) continue;
    if (u.whole) return { listed: name };
    const property = (u.properties ?? []).find((k) => has(args, k));
    if (property) return { listed: name, property };
    const field = fieldIn(u, args);
    if (field) return { listed: name, property: field };
    for (const [k, values] of Object.entries(u.values ?? {})) {
      const value = has(args, k) ? valueIn(args[k], values) : undefined;
      if (value !== undefined) return { listed: name, property: k, value };
    }
  }
  return null;
}

/** As if it weren't there: the tool unknown, the argument not one of its
 *  own (arg-help.ts says it so for a name a tool doesn't have) */
function refusalOf(u: { listed: string; property?: string; value?: string } | null, tool: string): string {
  const { listed, property, value } = u ?? { listed: tool };
  if (!property) return `Unknown tool: ${listed}. tools/list has the tools; a chat's list can be out of date: start a new chat.`;
  if (value === undefined) return `Invalid arguments for ${listed}: ${JSON.stringify(property)} is not one of its arguments. Call ${listed} again without it.`;
  return `Invalid arguments for ${listed}: ${property} ${JSON.stringify(value)} is not one of its values. Call ${listed} again with one tools/list gives.`;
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
function stableTool<T extends EditionTool>(list: Readonly<Record<string, Unreleased>>, tool: T): T {
  const u = Object.prototype.hasOwnProperty.call(list, tool.name) ? list[tool.name] : null;
  const schema = tool.inputSchema;
  if (!u || u.whole || !schema?.properties) return tool;
  const out = (u.properties ?? []).filter((k) => has(schema.properties, k));
  const vals = Object.entries(u.values ?? {}).filter(([k]) => has(schema.properties, k));
  if (!out.length && !vals.length && !u.fields) return tool;
  const properties = Object.fromEntries(
    Object.entries(schema.properties as Record<string, unknown>)
      .filter(([k]) => !out.includes(k))
      .map(([k, p]) => [k, vals.some(([v]) => v === k) ? without(vals.find(([v]) => v === k)![1])(p) : p])
      .map(([k, p]) => [k, u.fields ? fieldsBack(u.fields, k as string, p) : p])
  );
  const inputSchema = { ...schema, properties, ...(Array.isArray(schema.required) ? { required: schema.required.filter((k: string) => !out.includes(k)) } : {}) };
  return { ...tool, inputSchema };
}

/** Each text as /mcp had it: every place the code's is in (as: how it is
 *  written there, JSON for a tool's texts) */
const textsBack = (text: string, edits: readonly TextEdit[], as = (s: string) => s): string => edits.reduce((t, [latest, released]) => (latest ? t.split(as(latest)).join(as(released)) : t), text);
const inJson = (s: string) => JSON.stringify(s).slice(1, -1);

/** A listed tool's texts as /mcp had them. The same object when none is in it */
function toolTextsBack<T extends EditionTool>(edits: readonly TextEdit[] | undefined, tool: T): T {
  if (!edits?.length) return tool;
  // Over all its texts at once, as JSON (a text edit never adds a quote): its keys stay where they are
  const before = JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema });
  const after = textsBack(before, edits, inJson);
  return after === before ? tool : { ...tool, ...JSON.parse(after) };
}

/** A listed tool's view at the address /mcp keeps. The same object when it has none of them */
function viewBack<T extends EditionTool>(views: Readonly<Record<string, { uri: string }>>, tool: T): T {
  const meta = tool._meta;
  const kept = (u: unknown) => (typeof u === "string" && Object.hasOwn(views, u) ? views[u].uri : u);
  if (!meta || (kept(meta.ui?.resourceUri) === meta.ui?.resourceUri && kept(meta["ui/resourceUri"]) === meta["ui/resourceUri"])) return tool;
  return { ...tool, _meta: { ...meta, ...(meta.ui ? { ui: { ...meta.ui, resourceUri: kept(meta.ui.resourceUri) } } : {}), ...(Object.hasOwn(meta, "ui/resourceUri") ? { "ui/resourceUri": kept(meta["ui/resourceUri"]) } : {}) } };
}

/** The stable edition of a list (unreleased.ts; another only in a check) */
export function stableEdition(list: Readonly<Record<string, Unreleased>> = UNRELEASED, skillFiles: readonly string[] = UNRELEASED_SKILL_FILES, released: UnreleasedTexts = RELEASED_TEXTS, skills: readonly string[] = UNRELEASED_SKILLS): Edition {
  const entries = entriesOf(list);
  const { texts = {}, instructions = [], skillTexts = {}, views = {} } = released;
  const skillTextsOf = (skill: string, path: string) => (Object.hasOwn(skillTexts, `${skill}/${path}`) ? skillTexts[`${skill}/${path}`] : []);
  return {
    ...(skillFiles.length || Object.keys(skillTexts).length ? { skillFile: (skill: string, path: string, text: string) => (skillFiles.includes(`${skill}/${path}`) ? null : textsBack(text, skillTextsOf(skill, path))) } : {}),
    ...(instructions.length ? { instructions: (text: string) => textsBack(text, instructions) } : {}),
    ...(Object.keys(views).length ? { view: (uri: string) => (Object.hasOwn(views, uri) ? views[uri] : null) } : {}),
    id: "stable",
    ...(skills.length ? { hiddenSkills: skills } : {}),
    hiddenTools: [...new Set([...entries.filter(([, u]) => u.whole).flatMap((e) => [e[0], workingOf(e)]), ...entries.flatMap(([, u]) => Object.keys(u.tools ?? {}))])],
    hides: (tool, args = {}) => unreleasedIn(entries, tool, args) !== null,
    hidesListed: (listed, args = {}) => unreleasedIn(entries, listed, args, true) !== null,
    refusal: (_origin, tool, args = {}) => refusalOf(unreleasedIn(entries, tool, args) ?? unreleasedIn(entries, tool, args, true), tool),
    forTool: (tool) => viewBack(views, toolTextsBack(Object.hasOwn(texts, tool.name) ? texts[tool.name] : undefined, stableTool(list, tool)))
  };
}

export const STABLE_EDITION: Edition = stableEdition();
export const STABLE_HIDDEN_TOOLS: readonly string[] = STABLE_EDITION.hiddenTools;
export const stableHides = (tool: string, args: Record<string, unknown> = {}): boolean => STABLE_EDITION.hides(tool, args);
export const stableRefusal = (origin: string, tool: string, args: Record<string, unknown> = {}): string => STABLE_EDITION.refusal(origin, tool, args);
export const forStable = <T extends EditionTool>(tool: T): T => STABLE_EDITION.forTool!(tool);

/** Is this listed tool in this connection's tools/list? Not at /mcp/latest
 *  when the code replaced it (unreleased.ts LATEST_UNLISTED); a call to it
 *  still answers. ids: the connection's editions */
export const listedHere = (ids: readonly string[], name: string): boolean => ids.includes("stable") || !Object.hasOwn(LATEST_UNLISTED, name);

/** Is this call through /mcp/latest (no stable edition: editions.ts BY_PATH)?
 *  For behaviour only /mcp/latest has while its tools and texts are /mcp's
 *  (WhatsApp's sign-up for every company, whatsapp.ts whatsappOpenFor).
 *  No editions known (not an MCP call): not. */
export const atLatest = (mcp: { editions?: readonly string[] } | undefined): boolean => {
  const ids = mcp?.editions;
  return Array.isArray(ids) && !ids.includes("stable");
};
