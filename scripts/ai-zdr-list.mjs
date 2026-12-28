// Which models of other makers offer zero data retention: Cloudflare's model
// pages now, against the list EU companies' calls go by (app-ai-zdr.ts).
//   node scripts/ai-zdr-list.mjs
// Run it before a release that touches AI and once a month: a model that
// lost the mark must leave the list at once. Not in CI: it reads the network.
import { readFileSync } from "node:fs";

const res = await fetch("https://developers.cloudflare.com/ai/llms-full.txt");
if (!res.ok) throw new Error(`Cloudflare's docs answered ${res.status}`);
const now = new Set();
let pages = 0;
for (const part of (await res.text()).split(/\nModel ID\n/).slice(1)) {
  const id = /`([^`]+)`/.exec(part.slice(0, 200))?.[1];
  if (!id?.includes("/") || id.startsWith("@")) continue;
  pages++;
  if (part.slice(0, 6000).split("## Usage")[0].includes("Zero data retention | Yes")) now.add(id);
}
if (pages < 100 || now.size < 50) throw new Error(`Only ${pages} models and ${now.size} marks found: the docs look different, check them by hand`);
const code = readFileSync(new URL("../src/capabilities/hosting/app-ai-zdr.ts", import.meta.url), "utf8");
const block = /const ZDR: [^{]*\{\n([\s\S]*?)\n\};/.exec(code)[1];
const ours = new Set([...block.matchAll(/^\s+"?([a-z0-9-]+)"?: "([^"]+)"/gm)].flatMap((m) => m[2].split(" ").map((n) => `${m[1]}/${n}`)));
const lost = [...ours].filter((id) => !now.has(id));
const added = [...now].filter((id) => !ours.has(id));
console.log(`${ours.size} in our list, ${now.size} in Cloudflare's docs (${pages} models)`);
console.log(`Take out (no longer marked): ${lost.join(", ") || "none"}`);
console.log(`May be added: ${added.join(", ") || "none"}`);
if (lost.length) process.exit(1);
