// A company skill's frontmatter (skill-index.ts), which a founder or their
// AI wrote: read leniently. Our own skills use a strict subset
// (mcp-skills.ts parseFrontmatter). Its own file: the company's object reads
// it, without the skills' texts.

/** A company skill's SKILL.md as served over MCP: its frontmatter becomes
 *  exactly the entry's (the served name, this description), the text below
 *  stays as written. A host compares the two field by field and refuses a
 *  skill where they differ, also by a field the entry lacks (license:). */
export const servedSkillMd = (text: string, name: string, description: string): string =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")}`;

/** A company skill's name and description, read leniently: `key: value`
 *  lines, a value in single or double quotes, over more lines when they are
 *  indented, or a folded or literal block (`>` or `|`). Other keys are left
 *  out. null without a frontmatter block. */
export function lenientFrontmatter(text: string): { name?: string; description?: string } | null {
  const m = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!m) return null;
  const out: { name?: string; description?: string } = {};
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^(name|description):\s*([\s\S]*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][+-]?$/.test(v)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) block.push(lines[++i].trim());
      v = block.join(v.startsWith(">") ? " " : "\n").trim();
    } else {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) v = `${v} ${lines[++i].trim()}`.trim();
      if (v.startsWith('"')) {
        try {
          v = JSON.parse(v);
        } catch {
          v = v.replace(/^"|"$/g, "");
        }
      } else if (v.startsWith("'")) v = v.replace(/^'|'$/g, "").replace(/''/g, "'");
    }
    if (typeof v === "string" && v) out[kv[1] as "name" | "description"] = v;
  }
  return out;
}
