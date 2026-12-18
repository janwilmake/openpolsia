// The plugin's skills (plugin-skills.mjs) can be made from skills/ as they are
// now: every edit still finds its text, and no file has what the stores refuse.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = mkdtempSync(join(tmpdir(), "plugin-skills-"));
mkdirSync(join(out, ".claude-plugin"));
writeFileSync(join(out, ".claude-plugin/plugin.json"), "{}");
const run = (...more: string[]) => execFileSync("node", ["scripts/plugin-skills.mjs", out, ...more], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

run();
run("--check"); // what it wrote is what it wants
const skills = readdirSync(join(out, "skills"));
for (const s of skills) {
  const text = readFileSync(join(out, "skills", s, "SKILL.md"), "utf8");
  assert.match(text, new RegExp(`^---\\nname: ${s}\\ndescription: `), `${s}: its name is its folder`);
  // claude.com/docs/plugins/pre-submission-checklist
  assert.ok(Buffer.byteLength(text) < 256 * 1024, `${s}: under 256 KiB`);
}
assert.equal(skills.length, 6, "six skills, as the listings say");
console.log("ok   the plugin's skills are made from skills/\n\n1 passed, 0 failed");
