// A company's own skills: each folder skills/<name>/ in its documents with a
// SKILL.md (the Agent Skills convention: frontmatter with name and
// description, other files next to it). The documents stay in the company
// DO; the DO writes their index to D1 (company_skill, migrations/0186) when
// it changed, beside its repos and apps (company-do.ts syncRepoIndex), so
// /mcp lists every company's skills for a person in one D1 read
// (company-skills.ts) and reads a file from the DO only when asked.
//
// Limits (the hosts' own: Claude Code scans 100 KB a file, 400 KB a
// skill): text files only, a file over SKILL_FILE_MAX_BYTES is left out,
// files past SKILL_MAX_BYTES or SKILL_FILES_MAX too; at most
// COMPANY_SKILLS_MAX skills, A to Z. A skill without a description in its
// SKILL.md's frontmatter, with a SKILL.md over the limit, past the 20th or
// in a folder whose name can't be one is indexed with no description: listed
// nowhere, but named with what to do in the line that tells the AI about
// them (company-skills.ts companySkillsLine).
//
// A skill is served as "<company slug>-<name>" (company-skills.ts), and a
// host wants its SKILL.md to say that name: the file is indexed, and served,
// with its frontmatter rewritten (skill-frontmatter.ts servedSkillMd). The
// name it was indexed under is in the index (`as`): list, digest and file
// agree also while a changed slug isn't indexed yet.
import { sha256Hex } from "./encode";
import { lenientFrontmatter, servedSkillMd } from "../mcp/skill-frontmatter";

export const SKILLS_FOLDER = "skills/";
export const COMPANY_SKILLS_MAX = 20;
export const SKILL_FILES_MAX = 50;
export const SKILL_FILE_MAX_BYTES = 100_000;
export const SKILL_MAX_BYTES = 400_000;
/** The description as listed (the Agent Skills limit) */
export const SKILL_DESCRIPTION_MAX = 1024;

/** A folder name a skill may have (lowercase, digits, single hyphens) */
export const skillNameOk = (name: string) => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
/** A file a skill serves: text, by its extension */
const TEXT_FILE = /\.(md|txt|json|csv|ya?ml|js|mjs|ts|html|css|py|sh|sql)$/i;
const pathOk = (path: string) => TEXT_FILE.test(path) && path.split("/").every((p) => p && p !== "." && p !== "..");

export interface IndexedSkillFile {
  path: string;
  size: number;
  digest: string;
  /** SKILL.md's: the name the skill is served by, "<slug>-<name>" */
  as?: string;
}
export interface IndexedSkill {
  name: string;
  /** null: SKILL.md has no description in its frontmatter, or fix */
  description: string | null;
  files: IndexedSkillFile[];
  /** Left out: why, and what to do (in D1 as files: {fix}) */
  fix?: string;
}

type Doc = { id: string; title: string; rev: number; bytes: number };

/** The newest document at each path under skills/, by skill: SKILL.md
 *  first, then A to Z (none without a document table); left: the folders
 *  with a SKILL.md that are no skill, and what to do. */
function skillDocs(sql: any): { skills: Map<string, Doc[]>; left: Map<string, string> } {
  const out = new Map<string, Doc[]>();
  const left = new Map<string, string>();
  let rows: any[];
  try {
    rows = [
      ...sql.exec(
        "SELECT d.id, d.title, COALESCE(r.rev, 0) AS rev, length(CAST(d.content AS BLOB)) AS bytes FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE substr(d.title, 1, ?) = ? ORDER BY d.created_at DESC, d.rowid DESC",
        SKILLS_FOLDER.length,
        SKILLS_FOLDER
      )
    ];
  } catch {
    return { skills: out, left };
  }
  const seen = new Set<string>();
  const bySkill = new Map<string, Doc[]>();
  for (const r of rows) {
    const title = String(r.title);
    if (seen.has(title)) continue;
    seen.add(title);
    const [, name, ...rest] = title.split("/");
    const path = rest.join("/");
    if (!skillNameOk(name) && path === "SKILL.md") left.set(name.slice(0, 100), "The folder's name can't be a skill's: rename it to lowercase letters, digits and single hyphens, at most 64 characters.");
    if (!skillNameOk(name) || !pathOk(path)) continue;
    const list = bySkill.get(name) ?? [];
    list.push({ id: String(r.id), title, rev: Number(r.rev) || 0, bytes: Number(r.bytes) || 0 });
    bySkill.set(name, list);
  }
  for (const name of [...bySkill.keys()].sort()) {
    const docs = bySkill.get(name)!;
    if (!docs.some((d) => d.title === `${SKILLS_FOLDER}${name}/SKILL.md`)) continue;
    const path = (d: Doc) => d.title.slice(SKILLS_FOLDER.length + name.length + 1);
    docs.sort((a, b) => (path(a) === "SKILL.md" ? -1 : path(b) === "SKILL.md" ? 1 : path(a) < path(b) ? -1 : 1));
    // Within the limits, in that order
    let total = 0;
    const kept: Doc[] = [];
    for (const d of docs) {
      if (d.bytes > SKILL_FILE_MAX_BYTES || total + d.bytes > SKILL_MAX_BYTES || kept.length >= SKILL_FILES_MAX) continue;
      total += d.bytes;
      kept.push(d);
    }
    if (!kept[0] || path(kept[0]) !== "SKILL.md") left.set(name, `Its SKILL.md is over ${SKILL_FILE_MAX_BYTES / 1000} KB: move parts to other files in the same folder.`);
    else if (out.size >= COMPANY_SKILLS_MAX) left.set(name, `A company has at most ${COMPANY_SKILLS_MAX} skills, A to Z, and this one comes after them: merge or delete some.`);
    else out.set(name, kept);
  }
  return { skills: out, left };
}

/** The description as listed and as served: one line, no control characters
 *  or broken halves of one (YAML refuses them, D1 changes them), no "---"
 *  (a host may read it as the frontmatter's end), cut between characters */
const descriptionOf = (text: string): string | null =>
  lenientFrontmatter(text)?.description?.replace(/[\s\p{Cc}\p{Cs}\uFFFE\uFFFF]+/gu, " ").replace(/-{3,}/g, "--").trim().slice(0, SKILL_DESCRIPTION_MAX).replace(/[\uD800-\uDBFF]$/, "").trim() || null;

const textOf = (sql: any, id: string): string => String(([...sql.exec("SELECT content FROM document WHERE id = ?", id)][0] as any)?.content ?? "");

/** A file as served: SKILL.md under the name `as` */
function servedText(sql: any, id: string, as: string | null): string {
  const text = textOf(sql, id);
  const description = as && descriptionOf(text);
  return as && description ? servedSkillMd(text, as, description) : text;
}

/** The company's skills with their files' sizes and digests (of the UTF-8
 *  bytes resources/read serves). */
export async function indexedSkills(sql: any, slug: string): Promise<IndexedSkill[]> {
  const { skills, left } = skillDocs(sql);
  const out: IndexedSkill[] = [...left].slice(0, COMPANY_SKILLS_MAX).map(([name, fix]) => ({ name, description: null, files: [], fix }));
  for (const [name, docs] of skills) {
    const files: IndexedSkillFile[] = [];
    const as = `${slug}-${name}`;
    let description: string | null = null;
    for (const d of docs) {
      const path = d.title.slice(SKILLS_FOLDER.length + name.length + 1);
      const main = path === "SKILL.md";
      if (main) description = descriptionOf(textOf(sql, d.id));
      const bytes = new TextEncoder().encode(servedText(sql, d.id, main ? as : null));
      files.push({ path, size: bytes.length, digest: "sha256:" + (await sha256Hex(bytes)), ...(main ? { as } : {}) });
    }
    out.push({ name, description, files });
  }
  return out;
}

/** The company's rows in company_skill become these (one batch). */
export async function writeSkillIndex(db: D1Database, companyId: string, skills: IndexedSkill[]): Promise<void> {
  const at = new Date().toISOString();
  await db.batch([
    db.prepare(`DELETE FROM company_skill WHERE company_id = ?`).bind(companyId),
    ...skills.map((s) =>
      db.prepare(`INSERT OR REPLACE INTO company_skill (company_id, name, description, files, updated_at) VALUES (?, ?, ?, ?, ?)`).bind(companyId, s.name, s.description, JSON.stringify(s.fix ? { fix: s.fix } : s.files), at)
    )
  ]);
}

/** The company's index to D1 (company-do.ts syncRepoIndex: when its gate
 *  says a document or the slug changed). */
export const syncSkillIndex = async (sql: any, db: D1Database, companyId: string, slug: string): Promise<void> => writeSkillIndex(db, companyId, await indexedSkills(sql, slug));

/** One file of a skill, as indexed (the limits above; SKILL.md under the
 *  name `as`), or null. */
export function skillFileText(sql: any, name: string, path: string, as: string): string | null {
  const doc = skillDocs(sql)
    .skills.get(name)
    ?.find((d) => d.title === `${SKILLS_FOLDER}${name}/${path}`);
  return doc ? servedText(sql, doc.id, path === "SKILL.md" ? as : null) : null;
}
