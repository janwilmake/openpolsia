// No "Company plan" in founder-facing text: node scripts/company-plan-check.mjs
// Companies are free since 8 Dec 2026 (src/platform/pricing.ts); what is
// gated needs a saved card with a monthly top-up or auto-recharge. Looks at
// skills/, the public pages and the strings in src/ (code comments are left
// out, and the terms and privacy archives in public/). The plan's code is
// gone since 18 Dec 2026: only the lines in ALLOWED may name it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Lines that may name it: older chats' tool texts, and past payments */
const ALLOWED = {
  "src/mcp/mcp.ts": /A tool description that still names the Company plan or the trial is older text/,
  "src/capabilities/payments/finances.ts": /\? "Company plan" : "Credits"/
};

const files = (d) => readdirSync(join(root, d)).flatMap((f) => (statSync(join(root, d, f)).isDirectory() ? files(`${d}/${f}`) : [`${d}/${f}`]));
const found = [];
for (const f of [...files("skills"), ...files("src"), ...files("public")]) {
  if (!/\.(md|ts|html|txt|json)$/.test(f) || /^public\/(terms|privacy)/.test(f)) continue;
  readFileSync(join(root, f), "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!/company plan/i.test(line) || (f.startsWith("src/") && /^\s*(\/\/|\*|\/\*)/.test(line)) || ALLOWED[f]?.test(line)) return;
      found.push(`${f}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
}
if (found.length) {
  console.log(`FAIL "Company plan" in founder-facing text: say what is gated (a saved card with a monthly top-up or auto-recharge)\n${found.join("\n")}`);
  process.exit(1);
}
console.log('ok   no "Company plan" in founder-facing text');
