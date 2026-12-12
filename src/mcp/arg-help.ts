// The answer to a tool call with bad arguments: which argument is missing,
// which name isn't one of the tool's, and the tool's own arguments (from
// its JSON schema), so the agent can call it again right. Used by every
// tool family's argument check (mcp-tools.ts, mcp-account.ts, mcp-apps.ts).

interface PropSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
}
export interface ArgsSchema {
  properties?: Record<string, PropSchema>;
  required?: string[];
}

/** The arguments with "true" and "false" as booleans where the tool's schema
 *  says boolean, and only there: an AI client with an old tool list sends a
 *  boolean it doesn't know as text. Done once for every tool (mcp.ts
 *  tools/call), before any check reads the arguments. */
export function textBooleans<T>(schema: unknown, value: T): T {
  const s = (schema && typeof schema === "object" ? schema : {}) as { type?: unknown; properties?: Record<string, unknown>; items?: unknown };
  if (s.type === "boolean") return (value === "true" ? true : value === "false" ? false : value) as T;
  if (Array.isArray(value)) return (s.items ? value.map((v) => textBooleans(s.items, v)) : value) as T;
  if (!value || typeof value !== "object" || !s.properties) return value;
  const out = { ...value } as Record<string, unknown>;
  for (const [k, p] of Object.entries(s.properties)) if (Object.prototype.hasOwnProperty.call(out, k)) out[k] = textBooleans(p, out[k]);
  return out as T;
}

const quote = (k: string) => JSON.stringify(k.length > 40 ? k.slice(0, 40) + "…" : k);

/** One argument for the list: its name, required, its values or what it is. */
function describeArg(key: string, p: PropSchema, required: boolean): string {
  const what = Array.isArray(p.enum) && p.enum.length ? `one of ${p.enum.map((v) => JSON.stringify(v)).join(", ")}` : String(p.description || p.type || "").trim();
  const short = what.length > 90 ? what.slice(0, 90) + "…" : what;
  return `${key}${required ? " (required)" : ""}${short ? `: ${short}` : ""}`;
}

/** The tool's arguments in one line, required ones first. */
export function argsLine(schema: ArgsSchema): string {
  const props = schema.properties || {};
  const required = new Set(schema.required || []);
  const keys = Object.keys(props).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
  return keys.length ? keys.map((k) => describeArg(k, props[k], required.has(k))).join("; ") : "none";
}

/** "Invalid arguments for deployApp: app is missing; "appName" is not one
 *  of its arguments. deployApp takes: app (required): App name…; folder: …
 *  Call deployApp again with those names." `problems`: other problems
 *  already worded (a wrong type or value). */
export function argsHelp(tool: string, schema: ArgsSchema, args: Record<string, unknown>, problems: string[] = []): string {
  // A schema without a property list (a union): only the problems
  if (!schema.properties) return `Invalid arguments for ${tool}: ${problems.filter((p) => p).join("; ") || "check them against its schema"}.`;
  const props = schema.properties;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(props, k);
  const missing = (schema.required || []).filter((k) => args[k] === undefined || args[k] === null);
  const unknown = Object.keys(args).filter((k) => !has(k));
  const parts: string[] = [];
  if (missing.length) parts.push(`${missing.map(quote).join(", ")} ${missing.length === 1 ? "is" : "are"} missing`);
  if (unknown.length) parts.push(`${unknown.map(quote).join(", ")} ${unknown.length === 1 ? "is not one of its arguments" : "are not among its arguments"}`);
  parts.push(...problems.filter((p) => p));
  const what = parts.length ? parts.join("; ") : "check the arguments";
  return `Invalid arguments for ${tool}: ${what}. ${tool} takes: ${argsLine(schema)}. Call ${tool} again with those names.`;
}

/** Problems from a schema validator's error (zod's message is a JSON list
 *  of issues), without the ones argsHelp says already (a missing required
 *  argument). */
export function validationProblems(message: string, schema: ArgsSchema, args: Record<string, unknown>): string[] {
  let issues: unknown;
  try {
    issues = JSON.parse(message);
  } catch {
    return [message.slice(0, 300)];
  }
  if (!Array.isArray(issues)) return [message.slice(0, 300)];
  const required = new Set(schema.required || []);
  const out: string[] = [];
  for (const i of issues as { path?: unknown[]; message?: string; code?: string }[]) {
    const path = Array.isArray(i?.path) ? i.path.map(String) : [];
    // A required argument that wasn't sent: said as "missing" already
    if (path.length === 1 && required.has(path[0]) && (args[path[0]] === undefined || args[path[0]] === null)) continue;
    // A key that isn't an argument: said as "not one of its arguments"
    if (i?.code === "unrecognized_keys") continue;
    out.push(`${path.join(".") || "arguments"}: ${String(i?.message || "invalid").slice(0, 160)}`);
  }
  return out.slice(0, 5);
}
