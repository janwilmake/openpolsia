// The MCP tools' texts, for an AI that finds a tool by searching: how a
// description opens, its length, and how many of the founders' questions
// (tool-search-prompts.ts) find their tool (tool-search.ts). Also prints
// the scores. Run: npm run check:tool-search
//   OP_TOOLS=<file>   score a saved tools/list instead (before and after);
//                     no checks then
//   OP_SAVE=<file>    save this branch's list, for OP_TOOLS later
//   OP_MISSES=1       the tuned questions that miss (never the held-out ones)
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { accountTools } from "../src/mcp/mcp-account";
import { appTools } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany, type McpToolDef } from "../src/mcp/mcp-tools";
import { withToolMeta } from "../src/mcp/mcp-tool-meta";
import { withCompanyArg } from "../src/mcp/mcp";
import { listedTools } from "../src/mcp/tool-surface";
import { PROMPTS } from "./tool-search-prompts";
import { ENGINES, rightNames, score } from "./tool-search";

const saved = process.env.OP_TOOLS;
const tools: McpToolDef[] = saved ? JSON.parse(readFileSync(saved, "utf8")) : listedTools([...accountTools(), ...[...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg)]).map(withToolMeta);

if (process.env.OP_SAVE) writeFileSync(process.env.OP_SAVE, JSON.stringify(tools, null, 1));

const names = new Set(tools.map((t) => t.name));
for (const p of PROMPTS) assert.ok(rightNames(p, names).length, `tool-search-prompts.ts: "${p.query}" names no tool of the list (${p.tools})`);

const size = JSON.stringify(tools).length;
console.log(`${tools.length} tools, ${size} characters, ${tools.reduce((n, t) => n + t.description.length, 0)} of them descriptions`);
const scores = ENGINES.map((engine) => ({ engine, tuned: score(tools, engine, PROMPTS, "tuned"), heldOut: score(tools, engine, PROMPTS, "heldOut") }));
for (const { engine, tuned, heldOut } of scores) {
  console.log(`${engine.padEnd(8)} tuned (${tuned.prompts}): hit@1 ${tuned.hit1}%, hit@5 ${tuned.hit5}%   held out (${heldOut.prompts}): hit@1 ${heldOut.hit1}%, hit@5 ${heldOut.hit5}%`);
  if (process.env.OP_MISSES) for (const m of tuned.misses) console.log(`   ${m.prompt.query} [${m.prompt.tools}] got ${m.got}`);
}
