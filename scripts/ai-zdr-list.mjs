// Which models of other makers offer zero data retention: Cloudflare's model
// pages now, against the list EU companies' calls go by (app-ai-zdr.ts) and
// the one of models without it (app-ai-zdr-alert.ts).
//   node scripts/ai-zdr-list.mjs
// Run it before a release that touches AI and once a month: a model that
// lost the mark must leave the list at once. Not in CI: it reads the network.
import { readFileSync } from "node:fs";

const res = await fetch("https://developers.cloudflare.com/ai/llms-full.txt");
if (!res.ok) throw new Error(`Cloudflare's docs answered ${res.status}`);
const now = new Set();
const all = new Set();
for (const part of (await res.text()).split(/\nModel ID\n/).slice(1)) {
  const id = /`([^`]+)`/.exec(part.slice(0, 200))?.[1];
  if (!id?.includes("/") || id.startsWith("@")) continue;
  all.add(id);
  if (part.slice(0, 6000).split("## Usage")[0].includes("Zero data retention | Yes")) now.add(id);
}
if (all.size < 100 || now.size < 50) throw new Error(`Only ${all.size} models and ${now.size} marks found: the docs look different, check them by hand`);
const listed = (file, name) => {
  const code = readFileSync(new URL(`../src/capabilities/hosting/${file}`, import.meta.url), "utf8");
  const block = new RegExp(`const ${name}: [^{]*\\{\\n([\\s\\S]*?)\\n\\};`).exec(code)[1];
  return new Set([...block.matchAll(/^\s+"?([a-z0-9-]+)"?: "([^"]+)"/gm)].flatMap((m) => m[2].split(" ").map((n) => `${m[1]}/${n}`)));
};
const ours = listed("app-ai-zdr.ts", "ZDR");
const without = listed("app-ai-zdr-alert.ts", "NO_ZDR");
const lost = [...ours].filter((id) => !now.has(id));
const added = [...now].filter((id) => !ours.has(id));
console.log(`${ours.size} in our list, ${now.size} in Cloudflare's docs (${all.size} models)`);
console.log(`Take out (no longer marked): ${lost.join(", ") || "none"}`);
console.log(`May be added: ${added.join(", ") || "none"}`);
console.log(`In neither list, to add to app-ai-zdr-alert.ts: ${[...all].filter((id) => !now.has(id) && !ours.has(id) && !without.has(id)).join(", ") || "none"}`);
if (lost.length) process.exit(1);
