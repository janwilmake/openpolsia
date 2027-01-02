// The freeze: what /mcp and /claude/mcp serve stays what the stores reviewed
// (src/mcp/unreleased.ts). Their tools/list (every tool as served: name,
// title, description, inputSchema, annotations, _meta) and their server
// instructions, per client (ChatGPT, Claude, any other) and per founder
// state, are compared with scripts/fixtures/mcp-frozen.json, byte for byte.
// Then /mcp/latest: the same as /mcp plus exactly what unreleased.ts lists
// (its parts, and its texts and views as the code has them), less the
// listed tools the code replaced (LATEST_UNLISTED: a call still answers).
//
// When this fails, a change reached /mcp or /claude/mcp. Not meant: put it in
// unreleased.ts (it is then only on /mcp/latest). Meant (a release): update
// the snapshot in the same PR and say so in its body:
//   OP_FREEZE_UPDATE=1 node scripts/check.mjs mcp-freeze
// and sync the stores' listings where they need it (the directory's portal:
// "Sync from server", mcp-claude-directory.ts).
//
// As mcp.ts tools/list makes it, with production's switches (TEAM_PAYER on,
// Claude's auto-connect on for everyone; UNIPILE_CONNECT off) and the
// company tools as a founder without a company gets them (the same list).
import { argsHelp, type ArgsSchema } from "../src/mcp/arg-help";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountTools } from "../src/mcp/mcp-account";
import { appTools, readAppResource } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { withToolMeta } from "../src/mcp/mcp-tool-meta";
import { mcpInstructions, withCompanyArg } from "../src/mcp/mcp";
import { editionIds, editionsOf, type EditionTool } from "../src/mcp/editions";
import { CLAUDE_DIRECTORY_PATH, MCP_LATEST_PATH, MCP_PATH, MCP_PATHS, type McpPath } from "../src/mcp/mcp-paths";
import { listedTools, resolveCall } from "../src/mcp/tool-surface";
import { ALL_BRANDS } from "../src/platform/brand";
import { LATEST_UNLISTED, UNRELEASED, UNRELEASED_INSTRUCTIONS, UNRELEASED_SKILL_FILES, UNRELEASED_SKILL_TEXTS, UNRELEASED_SKILLS, UNRELEASED_TEXTS, UNRELEASED_VIEWS, releasedSchema } from "../src/mcp/unreleased";
import { servedSkills, SKILL_SOURCES } from "../src/mcp/mcp-skills";
import { forStable, listedHere, stableEdition, stableHides, stableRefusal, STABLE_EDITION, STABLE_HIDDEN_TOOLS } from "../src/mcp/mcp-stable";

let passed = 0;
const test = async (name: string, f: () => unknown) => {
  await f();
  passed++;
  console.log(`ok ${name}`);
};

const ROOT = process.env.OP_ROOT || process.cwd();
const FIXTURE = join(ROOT, "scripts/fixtures/mcp-frozen.json");
const ORIGIN = "https://openpolsia.com";
const CLIENTS = {
  other: { client_id: "c1", client_name: "Cursor" },
  claude: { client_id: "https://claude.ai/oauth/claude-code-client-metadata", client_name: "Claude" },
  chatgpt: { client_id: "https://chatgpt.com/oauth/client.json", client_name: "ChatGPT" }
} as const;
type Client = keyof typeof CLIENTS;

const company = [...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg);
/** tools/list at an address, for a client. without: these working tools, and
 *  every unreleased action of a tool (its line in the description is made
 *  with the list, so no text edit takes it out) */
function listAt(path: McpPath, client: Client, without: readonly string[] = []): EditionTool[] {
  const e = editionsOf(editionIds(path, CLIENTS[client]));
  const chatgpt = e.ids.includes("chatgpt");
  const working = [...accountTools(chatgpt, true, true), ...company].filter((t) => e.hasTool(t.name) && t.name !== "connectUnipile" && !without.includes(t.name));
  const unreleased = (l: { name: string; args: Record<string, unknown> }) => without.length > 0 && Object.entries(UNRELEASED[l.name]?.values ?? {}).some(([k, vs]) => vs.includes(l.args[k] as string));
  return listedTools(working, (tool, args, listed) => !e.hides(tool, args) && !e.hidesListed(listed.name, listed.args) && !unreleased(listed))
    .filter((t) => listedHere(e.ids, t.name))
    .map(withToolMeta)
    .map((t) => e.forTool(t)) as EditionTool[];
}
/** The instructions at an address, for a client, per founder state */
function instructionsAt(path: McpPath, client: Client): Record<string, string> {
  const editions = editionIds(path, CLIENTS[client]);
  const o = { chatgpt: editions.includes("chatgpt"), editions, origin: ORIGIN };
  const co = { id: "c1", name: "Acme", slug: "acme", role: "owner" as const };
  return {
    noCompany: mcpInstructions(null, null, o),
    company: mcpInstructions(co, null, o),
    several: mcpInstructions(co, null, { ...o, sessionless: true, choose: true })
  };
}

const FROZEN: McpPath[] = [MCP_PATH, CLAUDE_DIRECTORY_PATH];
type Served = { tools: EditionTool[]; instructions: Record<string, string> };
// As JSON parses it back (no undefined keys), so the comparison is of what is served
const served: Record<string, Record<Client, Served>> = JSON.parse(JSON.stringify(Object.fromEntries(FROZEN.map((p) => [p, Object.fromEntries((Object.keys(CLIENTS) as Client[]).map((c) => [c, { instructions: instructionsAt(p, c), tools: listAt(p, c) }]))]))));

/** The snapshot: each different tool and text once (most are the same at
 *  both addresses and for every client), each address's lists by key */
function snapshot() {
  const tools: Record<string, EditionTool> = {};
  const texts: Record<string, string> = {};
  const keyIn = <T>(pool: Record<string, T>, name: string, v: T) => {
    const json = JSON.stringify(v);
    for (let n = 1; ; n++) {
      const key = n === 1 ? name : `${name} (${n})`;
      if (!(key in pool)) return ((pool[key] = v), key);
      if (JSON.stringify(pool[key]) === json) return key;
    }
  };
  const addresses = Object.fromEntries(
    FROZEN.map((p) => [p, Object.fromEntries((Object.keys(CLIENTS) as Client[]).map((c) => [c, { tools: served[p][c].tools.map((t) => keyIn(tools, t.name, t)), instructions: Object.fromEntries(Object.entries(served[p][c].instructions).map(([k, v]) => [k, keyIn(texts, k, v)])) }]))])
  );
  return { addresses, tools, instructions: texts };
}
/** An address's tools and instructions as the snapshot has them */
const frozenAt = (f: ReturnType<typeof snapshot>, p: string, c: Client): Served | null => {
  const a = f.addresses?.[p]?.[c];
  return a ? { tools: a.tools.map((k: string) => f.tools[k]), instructions: Object.fromEntries(Object.entries(a.instructions).map(([k, v]) => [k, f.instructions[v as string]])) } : null;
};

if (process.env.OP_FREEZE_UPDATE === "1") {
  const note = "What /mcp and /claude/mcp serve (tools/list and instructions, per client), as the stores reviewed it. Made by scripts/mcp-freeze-test.ts: change it only for a release (OP_FREEZE_UPDATE=1 node scripts/check.mjs mcp-freeze); anything not released goes in src/mcp/unreleased.ts instead. addresses: per address and client, the keys of its tools (in order) and texts below.";
  writeFileSync(FIXTURE, JSON.stringify({ _note: note, ...snapshot() }, null, 1) + "\n");
  console.log(`wrote ${FIXTURE}`);
}
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
const howTo = "a change reached a frozen address: put it in src/mcp/unreleased.ts, or (a release) update the snapshot as scripts/mcp-freeze-test.ts says";

await test("/mcp and /claude/mcp: tools/list and the instructions as frozen, per client, byte for byte", () => {
  for (const p of FROZEN) {
    for (const c of Object.keys(CLIENTS) as Client[]) {
      const [was, is] = [frozenAt(fixture, p, c), served[p][c]];
      assert.ok(was, `${p} ${c}: not in the snapshot`);
      assert.deepEqual(is.tools.map((t) => t.name), was.tools.map((t) => t.name), `${p} ${c}: the tools' names (${howTo})`);
      for (const [i, t] of is.tools.entries()) assert.equal(JSON.stringify(t), JSON.stringify(was.tools[i]), `${p} ${c}: ${t.name} (${howTo})`);
      assert.deepEqual(Object.keys(is.instructions), Object.keys(was.instructions));
      for (const k of Object.keys(was.instructions)) assert.equal(is.instructions[k], was.instructions[k], `${p} ${c}: the instructions, ${k} (${howTo})`);
    }
  }
  assert.deepEqual(Object.keys(fixture.addresses).sort(), [...FROZEN].sort(), "the snapshot is of the frozen addresses only");
  // Nothing in it that no address uses (a hand edit)
  assert.equal(JSON.stringify(snapshot()), JSON.stringify({ addresses: fixture.addresses, tools: fixture.tools, instructions: fixture.instructions }));
});

await test("/mcp/latest: /mcp and exactly what unreleased.ts lists; the instructions /mcp's but for its texts", () => {
  assert.ok(MCP_PATHS.includes(MCP_LATEST_PATH));
  // An unreleased action's working tool: without it, its listed tool has neither the action nor its line
  const actions = Object.values(UNRELEASED).flatMap((u) => Object.keys(u.tools ?? {}));
  for (const c of Object.keys(CLIENTS) as Client[]) {
    const latest = listAt(MCP_LATEST_PATH, c);
    const stable = served[MCP_PATH][c].tools;
    const whole = Object.entries(UNRELEASED).filter(([, u]) => u.whole).map(([n]) => n);
    // Without the unreleased parts, /mcp/latest is /mcp, less what the code replaced
    assert.deepEqual(JSON.parse(JSON.stringify(listAt(MCP_LATEST_PATH, c, actions).filter((t) => !whole.includes(t.name)).map(forStable))), stable.filter((t) => !Object.hasOwn(LATEST_UNLISTED, t.name)), c);
    // (a whole tool a client's edition hides, as ChatGPT's useApp, isn't there either)
    const e = editionsOf(editionIds(MCP_LATEST_PATH, CLIENTS[c]));
    for (const n of whole) assert.equal(latest.some((t) => t.name === n), !e.hides(UNRELEASED[n].tool ?? n), `${c}: ${n} on /mcp/latest`);
    for (const [old, now] of Object.entries(LATEST_UNLISTED)) {
      assert.ok(!latest.some((t) => t.name === old), `${c}: ${old} not listed on /mcp/latest`);
      if (stable.some((t) => t.name === old)) assert.ok(latest.some((t) => t.name === now), `${c}: ${now} in its place`);
    }
    const back = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, STABLE_EDITION.instructions?.(v) ?? v]));
    assert.deepEqual(back(instructionsAt(MCP_LATEST_PATH, c)), served[MCP_PATH][c].instructions, `${c}: the instructions`);
  }
});

await test("LATEST_UNLISTED: useAppAsFounder stays on /mcp and /claude/mcp as frozen; on /mcp/latest it isn't listed, useApp is, and a call by the old name still goes to callApp, not refused; so for draftReply and draftMail, markNoReply and sortMail", () => {
  const working = [...accountTools(false, true, true), ...company].filter((t) => t.name !== "connectUnipile");
  for (const [old, now] of Object.entries(LATEST_UNLISTED)) {
    assert.ok(served[MCP_PATH].other.tools.some((t) => t.name === old), `${old} on /mcp`);
    assert.ok(!served[MCP_PATH].other.tools.some((t) => t.name === now), `${now} not on /mcp`);
    assert.ok(UNRELEASED[now]?.whole, `${now} is unreleased as a whole`);
    const latest = listAt(MCP_LATEST_PATH, "other").map((t) => t.name);
    assert.ok(latest.includes(now) && !latest.includes(old));
    const call = { useAppAsFounder: { to: "callApp", args: { app: "pipeline", path: "/api/events" } }, draftReply: { to: "draftReply", args: { emailId: "e1", body: "Hi" } }, markNoReply: { to: "markNoReply", args: { emailId: "e1" } } }[old]!;
    const r = resolveCall(old, call.args, working);
    assert.equal(r.name, call.to);
    const e = editionsOf(editionIds(MCP_LATEST_PATH, CLIENTS.claude));
    assert.equal(e.refusal(ORIGIN, r.name, r.args) ?? e.listedRefusal(ORIGIN, old, call.args), null, "answered at /mcp/latest");
  }
  // The new tool's inputs, exactly (company as every company tool)
  const u = listAt(MCP_LATEST_PATH, "other").find((t) => t.name === "useApp")!;
  assert.deepEqual(Object.keys(u.inputSchema.properties).sort(), ["app", "body", "company", "contentType", "method"]);
  assert.deepEqual(u.inputSchema.properties.method.enum, ["GET", "POST", "PUT", "PATCH", "DELETE"]);
  assert.equal(u.inputSchema.properties.method.default, "GET");
  assert.ok(!listAt(MCP_LATEST_PATH, "chatgpt").some((t) => t.name === "useApp"), "not for ChatGPT (as useAppAsFounder)");
});

await test("unreleased.ts: each entry names a tool, property and value the code has, and /mcp has none of them", () => {
  const latest = listAt(MCP_LATEST_PATH, "other");
  const atMcp = served[MCP_PATH].other.tools;
  for (const [name, u] of Object.entries(UNRELEASED)) {
    const t = latest.find((x) => x.name === name);
    assert.ok(t, `${name}: no such tool on /mcp/latest`);
    const mine = atMcp.find((x) => x.name === name);
    if (u.whole) {
      assert.equal(mine, undefined, `${name} on /mcp`);
      assert.ok(STABLE_HIDDEN_TOOLS.includes(name) && STABLE_HIDDEN_TOOLS.includes(u.tool ?? name));
      assert.match(stableRefusal(ORIGIN, u.tool ?? name, {}), /^Unknown tool/);
      continue;
    }
    assert.ok(mine, `${name} on /mcp`);
    for (const k of u.properties ?? []) {
      assert.ok(t!.inputSchema.properties[k], `${name}: no property ${k} in the code`);
      assert.equal(mine!.inputSchema.properties[k], undefined, `${name} ${k} on /mcp`);
      assert.ok(!(mine!.inputSchema.required ?? []).includes(k));
      assert.ok(stableHides(u.tool ?? name, { [k]: "x" }));
      assert.equal(stableRefusal(ORIGIN, u.tool ?? name, { [k]: "x" }), `Invalid arguments for ${name}: "${k}" is not one of its arguments. Call ${name} again without it.`);
    }
    for (const [working, value] of Object.entries(u.tools ?? {})) {
      const k = Object.entries(u.values ?? {}).find(([, vs]) => vs.includes(value))?.[0];
      assert.ok(k, `${name}: ${working} is behind ${value}, which isn't in its values`);
      assert.ok(company.some((t) => t.name === working) || accountTools(false, true, true).some((t) => t.name === working), `${name}: no working tool ${working}`);
      assert.equal(resolveCall(name, { [k!]: value }, [...accountTools(false, true, true), ...company]).name, working, `${name} ${k} ${value} is ${working} (tool-surface.ts)`);
      assert.ok(STABLE_HIDDEN_TOOLS.includes(working), `${working}: hidden at /mcp by its own name too`);
      assert.equal(stableRefusal(ORIGIN, working, {}), `Invalid arguments for ${name}: ${k} ${JSON.stringify(value)} is not one of its values. Call ${name} again with one tools/list gives.`);
      assert.ok(!JSON.stringify(mine).includes(JSON.stringify(value)), `${name} ${value} on /mcp`);
    }
    for (const [k, values] of Object.entries(u.values ?? {})) {
      const of = (s: any) => s?.enum ?? s?.items?.enum ?? [];
      for (const v of values) {
        assert.ok(of(t!.inputSchema.properties[k]).includes(v), `${name}: ${k} has no value ${v} in the code`);
        assert.ok(!of(mine!.inputSchema.properties[k]).includes(v), `${name} ${k} ${v} on /mcp`);
        assert.ok(stableHides(u.tool ?? name, { [k]: v }));
      }
    }
  }
});

await test("unreleased.ts's texts and views: each is in what /mcp/latest serves and in nothing /mcp or /claude/mcp serves, which has the old one", async () => {
  const json = (v: unknown) => JSON.stringify(v);
  const inJson = (t: string) => JSON.stringify(t).slice(1, -1);
  const clients = Object.keys(CLIENTS) as Client[];
  for (const [name, edits] of Object.entries(UNRELEASED_TEXTS)) {
    for (const c of clients) {
      const latest = listAt(MCP_LATEST_PATH, c).find((t) => t.name === name);
      if (c === "other") assert.ok(latest, `${name}: no such tool on /mcp/latest`);
      for (const p of FROZEN) {
        const mine = served[p][c].tools.find((t) => t.name === name);
        for (const [from, to] of edits) {
          if (c === "other" && p === MCP_PATH) assert.ok(json(latest).includes(inJson(from)), `${name}: "${from}" isn't in its texts (changed in the code? change unreleased.ts too)`);
          if (mine) assert.ok(!json(mine).includes(inJson(from)), `${p} ${c} ${name}: "${from}"`);
          // (a client without that step doesn't have the new text either: ChatGPT and a2p)
          if (mine && to && p === MCP_PATH && json(latest).includes(inJson(from))) assert.ok(json(mine).includes(inJson(to)), `${p} ${c} ${name}: "${to}"`);
        }
      }
    }
  }
  for (const [from, to] of UNRELEASED_INSTRUCTIONS) {
    assert.ok(clients.some((c) => Object.values(instructionsAt(MCP_LATEST_PATH, c)).some((t) => t.includes(from))), `the instructions: "${from}" isn't in them (changed in the code? change unreleased.ts too)`);
    for (const p of FROZEN) for (const c of clients) for (const t of Object.values(served[p][c].instructions)) assert.ok(!t.includes(from), `${p} ${c}: "${from}" in the instructions`);
    if (to) assert.ok(clients.some((c) => Object.values(served[MCP_PATH][c].instructions).some((t) => t.includes(to))), `/mcp: "${to}"`);
  }
  for (const [file, edits] of Object.entries(UNRELEASED_SKILL_TEXTS)) {
    const [skill, path] = [file.slice(0, file.indexOf("/")), file.slice(file.indexOf("/") + 1)];
    const source = (SKILL_SOURCES as Record<string, Record<string, string>>)[skill]?.[path];
    assert.ok(source, `${file}: no such skill file`);
    const at = async (p: McpPath) => (await servedSkills(undefined, editionsOf(editionIds(p, CLIENTS.other)))).find((s) => s.name === skill)?.files.find((f) => f.path === path)?.text ?? "";
    const [latest, released] = [await at(MCP_LATEST_PATH), await at(MCP_PATH)];
    for (const [from, to] of edits) {
      assert.ok(source.includes(from) && latest.includes(from), `${file}: "${from}" isn't in it (changed in skills/? change unreleased.ts too)`);
      assert.ok(!released.includes(from), `/mcp ${file}: "${from}"`);
      if (to) assert.ok(released.includes(to), `/mcp ${file}: "${to}"`);
    }
  }
  // A post card has no links to post by hand: no skill promises them, at the stable addresses either
  const BY_HAND = /links? (?:to post|the founder posts|they post) by hand|paste it there by hand|goes by links|give the founder links/i;
  // ... and every file is under 20,000 bytes as served (mcp-test.ts checks one edition)
  let largest = { bytes: 0, where: "" };
  for (const p of [...FROZEN, MCP_LATEST_PATH])
    for (const brand of ALL_BRANDS)
      for (const c of clients)
        for (const s of await servedSkills(brand, editionsOf(editionIds(p, CLIENTS[c]))))
          for (const f of s.files) {
            const where = `${p} ${brand.id} ${c} ${s.name}/${f.path}`;
            assert.doesNotMatch(f.text, BY_HAND, where);
            const bytes = Buffer.byteLength(f.text);
            if (bytes > largest.bytes) largest = { bytes, where };
          }
  console.log(`     largest skill file as served: ${largest.bytes} bytes, ${largest.where}`);
  assert.ok(largest.bytes < 20_000, `${largest.where}: ${largest.bytes} bytes, the most is 19,999`);
  for (const [uri, kept] of Object.entries(UNRELEASED_VIEWS)) {
    assert.notEqual(uri, kept.uri);
    for (const c of clients) {
      const latest = listAt(MCP_LATEST_PATH, c).filter((t) => (t as any)._meta?.ui?.resourceUri === uri);
      if (c === "other") assert.ok(latest.length, `${uri}: no tool on /mcp/latest has this view`);
      for (const p of FROZEN) {
        assert.ok(!json(served[p][c].tools).includes(uri), `${p} ${c}: ${uri} in tools/list`);
        for (const t of latest) {
          const mine = served[p][c].tools.find((x) => x.name === t.name) as any;
          if (mine) assert.deepEqual([mine._meta.ui.resourceUri, mine._meta["ui/resourceUri"]], [kept.uri, kept.uri], `${p} ${c} ${t.name}: the view /mcp had`);
        }
      }
    }
    for (const p of FROZEN) {
      const e = editionsOf(editionIds(p, CLIENTS.claude));
      assert.equal(readAppResource(uri, ORIGIN, undefined, false, [], e.view), null, `${p}: ${uri} isn't there yet`);
      assert.equal(readAppResource(kept.uri, ORIGIN, undefined, false, [], e.view)?.contents[0].text, kept.html, `${p}: ${kept.uri} as it was`);
    }
    // /mcp/latest: the new one, also by the address /mcp keeps (a chat that named it)
    const code = readAppResource(uri, ORIGIN)?.contents[0].text;
    assert.ok(code && code !== kept.html, `${uri}: the code's view`);
    assert.equal(readAppResource(kept.uri, ORIGIN)?.contents[0].text, code, `${kept.uri}: an alias of ${uri} in mcp-apps.ts RETIRED_URIS`);
  }
});

await test("a whole skill that isn't released: at /mcp/latest only; no list, no text and no address of /mcp and /claude/mcp names it, and readSkill there doesn't know it", async () => {
  const clients = Object.keys(CLIENTS) as Client[];
  for (const name of UNRELEASED_SKILLS) {
    assert.ok(name in SKILL_SOURCES, name);
    assert.ok(UNRELEASED.readSkill?.values?.skill.includes(name), `${name}: also a value of readSkill's skill`);
    for (const c of clients) {
      const skillsAt = async (p: McpPath) => servedSkills(undefined, editionsOf(editionIds(p, CLIENTS[c])));
      assert.ok((await skillsAt(MCP_LATEST_PATH)).some((s) => s.name === name), `/mcp/latest ${c}: ${name}`);
      const enumAt = (p: McpPath) => (listAt(p, c).find((t) => t.name === "readSkill") as any).inputSchema.properties.skill.enum as string[];
      assert.ok(enumAt(MCP_LATEST_PATH).includes(name));
      for (const p of FROZEN) {
        assert.ok(!enumAt(p).includes(name), `${p} ${c}: readSkill`);
        assert.ok(!JSON.stringify([await skillsAt(p), served[p][c]]).includes(name), `${p} ${c}: ${name}`);
        assert.ok(editionsOf(editionIds(p, CLIENTS[c])).hides("readSkill", { skill: name }), `${p} ${c}: a call`);
      }
    }
  }
});

await test("the stable edition: /mcp and /claude/mcp have it, /mcp/latest doesn't; a call with an unreleased argument is refused there only", () => {
  for (const c of Object.values(CLIENTS)) {
    assert.ok(editionIds(MCP_PATH, c).includes("stable"));
    assert.ok(editionIds(CLAUDE_DIRECTORY_PATH, c).includes("stable"));
    assert.ok(!editionIds(MCP_LATEST_PATH, c).includes("stable"));
  }
  const at = (p: McpPath) => editionsOf(editionIds(p, CLIENTS.claude));
  const args = { method: "idea", text: "Bakery", region: "eu" };
  assert.equal(at(MCP_PATH).refusal(ORIGIN, "createCompany", args), `Invalid arguments for createCompany: "region" is not one of its arguments. Call createCompany again without it.`);
  assert.ok(at(CLAUDE_DIRECTORY_PATH).refusal(ORIGIN, "createCompany", args));
  assert.equal(at(MCP_LATEST_PATH).refusal(ORIGIN, "createCompany", args), null);
  // Without it, or with another tool: as before
  for (const p of [MCP_PATH, CLAUDE_DIRECTORY_PATH]) {
    assert.equal(at(p).refusal(ORIGIN, "createCompany", { method: "idea", text: "Bakery" }), null);
    assert.equal(at(p).refusal(ORIGIN, "updateCompany", { region: "eu" }), null);
  }
  // A null is an argument too (arg-help.ts: a name not among a tool's)
  assert.ok(at(MCP_PATH).refusal(ORIGIN, "createCompany", { method: "idea", text: "x", region: null }));
  // The latest has it; /mcp's createCompany is the very object it was
  const cc = listAt(MCP_LATEST_PATH, "claude").find((t) => t.name === "createCompany")!;
  assert.deepEqual(cc.inputSchema.properties.region.enum, ["eu"]);
  const plain = listAt(MCP_LATEST_PATH, "claude").find((t) => t.name === "whoami")!;
  assert.equal(forStable(plain), plain, "a tool with nothing unreleased: the same object");
});

await test("a field inside an argument (UNRELEASED fields): a post's replyTo, quote and a thread's own media are listed and taken at /mcp/latest only; the old thread, and other cards' own fields, go on everywhere", () => {
  const card = (p: McpPath, c: Client) => (listAt(p, c).find((t) => t.name === "requestApproval") as any)?.inputSchema.properties.payload.properties;
  for (const c of Object.keys(CLIENTS) as Client[]) {
    const latest = card(MCP_LATEST_PATH, c);
    if (!latest?.thread) continue;
    assert.ok(latest.replyTo && latest.quote && latest.thread.items.anyOf, c);
    const was = card(MCP_PATH, c);
    assert.deepEqual([was.replyTo, was.quote], [undefined, undefined]);
    assert.deepEqual(was.thread, { description: "post: up to 10 posts after the first (a thread)", type: "array", items: { type: "string" } });
    assert.deepEqual(Object.keys(was), Object.keys(latest).filter((k) => k !== "replyTo" && k !== "quote"), "the others, in their order");
  }
  const at = (p: McpPath) => editionsOf(editionIds(p, CLIENTS.claude));
  const post = (payload: unknown, kind = "post") => ({ kind, title: "t", payload });
  for (const [payload, field] of [[{ text: "a", replyTo: "1" }, "replyTo"], [{ text: "a", quote: "1" }, "quote"], [{ text: "a", thread: ["b", { text: "c", media: ["a.jpg"] }] }, "thread"]] as const) {
    assert.ok(at(MCP_PATH).hides("requestApproval", post(payload)), field);
    assert.match(String(at(MCP_PATH).refusal(ORIGIN, "requestApproval", post(payload))), new RegExp(`payload\\.${field}`));
    assert.equal(at(MCP_LATEST_PATH).refusal(ORIGIN, "requestApproval", post(payload)), null);
  }
  for (const args of [post({ text: "a", thread: ["b"] }), post({ quote: "€ 100" }, "decision"), post({ replyTo: "x" }, "other")]) assert.equal(at(MCP_PATH).refusal(ORIGIN, "requestApproval", args), null, JSON.stringify(args));
});

await test("a listed tool's action and a renamed argument: out of /mcp's list, and refused by the name and arguments as called (resolveCall drops the action's key and renames)", () => {
  // As mcp.ts: the list, and a call's refusal as called, else by the working tool
  const working = [...accountTools(false, true, true), ...company].filter((t) => t.name !== "connectUnipile");
  const listWith = (e: ReturnType<typeof stableEdition>) => listedTools(working, (tool, args, listed) => !e.hides(tool, args) && !e.hidesListed!(listed.name, listed.args)).map((t) => e.forTool!(t));
  const refused = (e: ReturnType<typeof stableEdition>, called: string, calledArgs: Record<string, unknown>) => {
    const r = resolveCall(called, calledArgs, working);
    return e.hidesListed!(called, calledArgs) ? e.refusal(ORIGIN, called, calledArgs) : e.hides(r.name, r.args) ? e.refusal(ORIGIN, r.name, r.args) : null;
  };
  // Two listed tools before one working tool: the one called is named
  for (const [called, action] of [["buyPhoneNumber", "buy"], ["setupPhone", "assign"]])
    assert.equal(refused(stableEdition(), called, { action, number: "+14155550100", numberName: "x" }), `Invalid arguments for ${called}: "numberName" is not one of its arguments. Call ${called} again without it.`);
  const status = (ts: EditionTool[]) => ts.find((t) => t.name === "domainStatus")!;
  const before = status(listWith(stableEdition({})));
  assert.ok(before.inputSchema.properties.action.enum.includes("probe") && before.inputSchema.properties.domain);
  // An action: probe is domainProbe behind domainStatus, its key gone once resolved
  const action = stableEdition({ domainStatus: { values: { action: ["probe"] } } });
  const r = resolveCall("domainStatus", { action: "probe", domain: "example.com" }, working);
  assert.equal(r.name, "domainProbe");
  assert.equal(action.hides(r.name, r.args), false, "not seen by the working tool");
  assert.equal(refused(action, "domainStatus", { action: "probe", domain: "example.com" }), `Invalid arguments for domainStatus: action "probe" is not one of its values. Call domainStatus again with one tools/list gives.`);
  assert.equal(refused(action, "domainStatus", { action: "check" }), null);
  const listed = status(listWith(action));
  assert.ok(!listed.inputSchema.properties.action.enum.includes("probe"), "nor listed");
  assert.doesNotMatch(listed.description ?? "", /\bprobe\b/, "nor its text");
  // A renamed argument: price's domain is checkDomain's name
  const renamed = stableEdition({ domainStatus: { properties: ["domain"] } });
  const p = resolveCall("domainStatus", { action: "price", domain: "example.com" }, working);
  assert.deepEqual([p.name, p.args.name, p.args.domain], ["checkDomain", "example.com", undefined]);
  assert.equal(renamed.hides(p.name, p.args), false, "not seen by the working tool");
  assert.equal(refused(renamed, "domainStatus", { action: "price", domain: "example.com" }), `Invalid arguments for domainStatus: "domain" is not one of its arguments. Call domainStatus again without it.`);
  assert.equal(status(listWith(renamed)).inputSchema.properties.domain, undefined);
});

await test("an action that doesn't exist: at the stable addresses the answer names the released ones only", () => {
  const working = [...accountTools(false, true, true), ...company];
  const e = editionsOf(editionIds(MCP_PATH, CLIENTS.other));
  assert.equal(resolveCall("manageTeam", { action: "nonsense" }, working, e.hidesListed).error, 'Invalid arguments for manageTeam: action is one of "invite", "revoke", "remove", "role", "transfer", "cancelTransfer".');
  assert.doesNotMatch(resolveCall("socialMedia", { action: "nonsense" }, working, e.hidesListed).error!, /engagement/);
  // Nor by an argument that is missing or unknown, or by the working tool's own name
  for (const [name, args] of [["manageTeam", { action: "revoke", nonsense: 1 }], ["manageTeam", { action: "role" }], ["manageTeam", { action: "invite" }], ["members", { action: "nonsense" }], ["members", { nonsense: 1 }]] as const) {
    const r = resolveCall(name, args, working, e.hidesListed);
    assert.doesNotMatch(r.error ?? "", /inviteLink/, name);
  }
  assert.doesNotMatch(argsHelp("members", releasedSchema("members", working.find((t) => t.name === "members")!.inputSchema as ArgsSchema), { nonsense: 1 }), /inviteLink/);
});

await test('moveToCompany kind "company": out of /mcp\'s and /claude/mcp\'s list, refused there by the listed name and by the working tool (move), as called; only /mcp/latest lists and takes it; its recipe skill file only there', async () => {
  const working = [...accountTools(false, true, true), ...company].filter((t) => t.name !== "connectUnipile");
  const args = { kind: "company", name: "acme", from: "acme", to: "acme-eu", dryRun: true };
  const r = resolveCall("moveToCompany", args, working);
  assert.equal(r.name, "move");
  for (const path of [MCP_PATH, CLAUDE_DIRECTORY_PATH] as McpPath[]) {
    for (const client of Object.keys(CLIENTS) as Client[]) {
      const e = editionsOf(editionIds(path, CLIENTS[client]));
      const kinds = listAt(path, client).find((t) => t.name === "moveToCompany")?.inputSchema.properties.kind.enum;
      if (kinds) assert.ok(!kinds.includes("company") && kinds.includes("phone"), `${path} ${client}: ${kinds}`);
      assert.equal(e.hides(r.name, r.args), true, `${path} ${client}: by the working tool`);
      assert.equal(e.hidesListed("moveToCompany", args), true, `${path} ${client}: by the name as called`);
      assert.equal(e.refusal(ORIGIN, "moveToCompany", args), `Invalid arguments for moveToCompany: kind "company" is not one of its values. Call moveToCompany again with one tools/list gives.`);
      // "payments" the same: the company's Stripe account with its apps
      if (kinds) assert.ok(!kinds.includes("payments"));
      assert.equal(e.hides("move", { ...args, kind: "payments" }) && e.hidesListed("moveToCompany", { ...args, kind: "payments" }), true);
      // (another kind goes through)
      assert.equal(e.hidesListed("moveToCompany", { ...args, kind: "app" }) || e.hides("move", { ...args, kind: "app" }), false);
      const files = (await servedSkills(undefined, e)).flatMap((s) => s.files.map((f) => `${s.name}/${f.path}`));
      for (const f of UNRELEASED_SKILL_FILES) assert.ok(!files.includes(f), `${path} ${client}: ${f} not served`);
      assert.ok(files.includes("start-my-business/account-and-team.md"));
    }
  }
  const latest = editionsOf(editionIds(MCP_LATEST_PATH, CLIENTS.claude));
  for (const k of ["company", "payments"]) assert.ok(listAt(MCP_LATEST_PATH, "claude").find((t) => t.name === "moveToCompany")!.inputSchema.properties.kind.enum.includes(k));
  assert.equal(latest.hides(r.name, r.args) || latest.hidesListed("moveToCompany", args), false);
  const files = (await servedSkills(undefined, latest)).flatMap((s) => s.files.map((f) => `${s.name}/${f.path}`));
  for (const f of UNRELEASED_SKILL_FILES) assert.ok(files.includes(f), `${f} at /mcp/latest`);
  // No released skill file names an unreleased one
  const released = (await servedSkills(undefined, editionsOf(editionIds(MCP_PATH, CLIENTS.other)))).flatMap((s) => s.files);
  for (const f of UNRELEASED_SKILL_FILES) for (const x of released) assert.ok(!x.text.includes(f.split("/").pop()!), `${x.path} names ${f}`);
});

console.log(`\n${passed} passed`);
