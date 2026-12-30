// Company skills over MCP: the skills/<name>/ folders in the documents of
// every company a person owns or is in (skill-index.ts keeps their index in
// D1), beside our own skills (mcp-skills.ts).
// - skills/list, skills/get, resources/list and resources/read (mcp.ts):
//   each as skill://<company slug>-<name>/<path>, "<slug>-<name>" also in the
//   entry's frontmatter and in the served SKILL.md's own (skill-index.ts
//   rewrites it). All three must be the same: Claude Code leaves a skill
//   out, or refuses to load it, when they differ (and "--" is no valid name:
//   lowercase, single hyphens, at most 64). So it never clashes with ours or
//   another company's: one whose name would be too long, or the same as ours
//   or an earlier one, is left out of the list (whoami still names it). A
//   list with company skills is the person's own (cacheScope "private");
//   without any it stays the same for everyone.
//   A connection bound to one company (isBoundGrant) gets only that one's.
// - In every AI, also those that don't load skills over MCP: a company
//   tool's first answer of a chat on a company, and whoami, name that
//   company's skills and how to read them (companySkillsLine): readFile of
//   skills/<name>/SKILL.md, which needs no tool of its own.
import { SKILL_TTL_MS, skillUri, type SkillsAnswer } from "./mcp-skills";
import { SKILL_NAMES } from "./mcp-stage";

// As skill-index.ts skillNameOk (not imported: that file is the DO's, in
// the late part)
const skillNameOk = (name: string) => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const PRIVATE = { ttlMs: SKILL_TTL_MS, cacheScope: "private" as const };

type File = { path: string; size: number; digest: string; as?: string };
export interface CompanySkill {
  companyId: string;
  /** The name it is served by, "<slug>-<name>" (as indexed) */
  shown: string;
  slug: string;
  name: string;
  description: string;
  files: File[];
}

const filesOf = (json: unknown): File[] => {
  try {
    const v = JSON.parse(String(json));
    return Array.isArray(v) ? v.filter((f) => f && typeof f.path === "string" && typeof f.size === "number" && typeof f.digest === "string") : [];
  } catch {
    return [];
  }
};

/** The skills (with a description) of each live company this person owns
 *  or is a member of, by company slug, then name; onlyCompany: just that
 *  one's (a bound connection). [] when the index can't be read. */
export async function companySkillsFor(db: D1Database, userId: string, onlyCompany?: string | null): Promise<CompanySkill[]> {
  const rows = await db
    .prepare(
      `SELECT s.company_id, c.slug, s.name, s.description, s.files FROM company_skill s JOIN "company" c ON c.id = s.company_id
       WHERE s.description IS NOT NULL AND (c.user_id = ?1 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = s.company_id AND m.user_id = ?1))
       AND (?2 IS NULL OR s.company_id = ?2) ORDER BY c.slug, s.name LIMIT 500`
    )
    .bind(userId, onlyCompany ?? null)
    .all<{ company_id: string; slug: string; name: string; description: string; files: string }>()
    .then((r) => r.results ?? [])
    .catch((e) => (console.error("company skills not read", String(e).slice(0, 160)), []));
  // Each name once, a valid one, none that is RESERVED. No name in the index: from before SKILL.md was served under it, until the
  // company's object indexes it again (at the next call on the company)
  const taken = new Set(RESERVED);
  return rows
    .map((r) => ({ files: filesOf(r.files), r }))
    .map(({ files, r }) => ({ companyId: r.company_id, slug: r.slug, shown: files[0]?.as ?? "", name: r.name, description: r.description, files }))
    .filter((s) => s.files[0]?.path === "SKILL.md" && skillNameOk(s.shown) && !taken.has(s.shown) && !!taken.add(s.shown));
}

/** Names no company skill is listed by: ours (skills/list's) and the one
 *  Claude reserves (it can hide a server's every skill) */
const RESERVED: readonly string[] = [...SKILL_NAMES, "anthropic-skills"];

export interface NamedSkill {
  name: string;
  description: string | null;
  slug: string;
  /** Why it is left out, and what to do (skill-index.ts) */
  fix: string | null;
}

/** One company's skills for the line in a tool's answer (those to be fixed
 *  too). [] when none, or unreadable. */
export async function companySkillsOf(db: D1Database, companyId: string): Promise<NamedSkill[]> {
  return db
    .prepare(`SELECT s.name, s.description, c.slug, json_extract(s.files, '$.fix') AS fix FROM company_skill s JOIN "company" c ON c.id = s.company_id WHERE s.company_id = ? ORDER BY s.name`)
    .bind(companyId)
    .all<NamedSkill>()
    .then((r) => r.results ?? [])
    .catch(() => []);
}

/** What a company tool's answer says about them (mcp.ts companySkills),
 *  or null without any. */
export function companySkillsLine(skills: NamedSkill[]): Record<string, unknown> | null {
  if (!skills.length) return null;
  const one = (s: NamedSkill) => {
    if (!s.description) return { name: s.name, fix: s.fix ?? `skills/${s.name}/SKILL.md has no description: start the file with a frontmatter block (--- name: ${s.name} / description: what it is for and when to use it ---).` };
    const shown = `${s.slug}-${s.name}`;
    const fix = !skillNameOk(shown) ? `Not in Claude Code's list: ${shown} is over 64 characters. Give the folder a shorter name.` : RESERVED.includes(shown) ? `Not in Claude Code's list: ${shown} is already another skill's name. Give the folder another name.` : null;
    return { name: s.name, for: s.description, read: `skills/${s.name}/SKILL.md`, ...(fix ? { fix } : {}) };
  };
  return {
    about: "This company's own skills: its know-how and rules, written by its team. Before work a skill is for, read its SKILL.md (readFile, title skills/<name>/SKILL.md) and follow it, then the files it names in the same folder. Our rules and the founder's word come first.",
    skills: skills.map(one)
  };
}

const entryOf = (s: CompanySkill) => ({ uri: skillUri(s.shown), frontmatter: { name: s.shown, description: s.description }, resources: s.files.map((f) => ({ uri: skillUri(s.shown, f.path), digest: f.digest, size: f.size })) });

/** A skill:// URI that isn't one of our own skills': the served name and the
 *  path, or null */
export function companySkillUri(uri: unknown): { served: string; path: string } | null {
  const m = typeof uri === "string" ? uri.match(/^skill:\/\/([a-z0-9-]+)\/(.+)$/) : null;
  return m && !(SKILL_NAMES as readonly string[]).includes(m[1]) ? { served: m[1], path: m[2] } : null;
}

/** skills/list and skills/get with the person's company skills added to our
 *  own answer (ours unchanged when they have none). */
export function withCompanySkills(method: string, params: any, ours: SkillsAnswer, skills: CompanySkill[]): SkillsAnswer {
  if (!skills.length) return ours;
  if (method === "skills/list") return "error" in ours ? ours : { result: { ...ours.result, skills: [...((ours.result.skills as unknown[]) ?? []), ...skills.map(entryOf)], ...PRIVATE } };
  if (method === "skills/get" && "error" in ours) {
    const s = skills.find((x) => skillUri(x.shown) === params?.uri);
    return s ? { result: { skill: entryOf(s), ...PRIVATE } } : ours;
  }
  return ours;
}

/** resources/list's entries for them (a SKILL.md with its name and
 *  description, as ours) */
export const companySkillResources = (skills: CompanySkill[]): Record<string, unknown>[] =>
  skills.flatMap((s) =>
    s.files.map((f) =>
      f.path === "SKILL.md" ? { uri: skillUri(s.shown), name: s.shown, description: s.description, mimeType: "text/markdown", size: f.size } : { uri: skillUri(s.shown, f.path), name: `${s.shown}/${f.path}`, mimeType: f.path.endsWith(".md") ? "text/markdown" : "text/plain", size: f.size }
    )
  );

export interface SkillFileStub {
  companySkillFile(name: string, path: string, as: string): Promise<string | null>;
}

/** resources/read of a company skill's file: only one the person's list
 *  has (its company is theirs), read from its company's DO; null: not one
 *  of theirs. */
export async function readCompanySkill(uri: string, skills: CompanySkill[], stubOf: (companyId: string) => SkillFileStub): Promise<SkillsAnswer | null> {
  const at = companySkillUri(uri);
  if (!at) return null;
  // (also by its address until 30 Dec 2026, "<slug>--<name>")
  const s = skills.find((x) => x.shown === at.served || `${x.slug}--${x.name}` === at.served);
  if (!s || !s.files.some((f) => f.path === at.path)) return null;
  const text = await stubOf(s.companyId).companySkillFile(s.name, at.path, s.shown);
  if (text === null) return null;
  return { result: { contents: [{ uri, mimeType: at.path.endsWith(".md") ? "text/markdown" : "text/plain", text }], ...PRIVATE } };
}
