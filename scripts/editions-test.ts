// The editions: what each platform's store gets less of (src/mcp/editions.ts).
// Every edition to its own rules, then Claude's directory (/claude/mcp): its
// tools, its texts, its skills. Its sign-in is in mcp-test.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accountTools } from "../src/mcp/mcp-account";
import { appResources, appTools, APPROVALS_URI, OVERVIEW_URI, readAppResource } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { withToolMeta } from "../src/mcp/mcp-tool-meta";
import { mcpInstructions, withCompanyArg, withoutPosts } from "../src/mcp/mcp";
import { ALL_EDITIONS, editionIds, editionsOf, type EditionId, type EditionTool } from "../src/mcp/editions";
import { DIRECTORY_ANSWER_TEXTS, DIRECTORY_CARD_ACTIONS, DIRECTORY_CARD_KINDS, DIRECTORY_HIDDEN_TOOLS, DIRECTORY_LISTED_OUT, DIRECTORY_NAMES, DIRECTORY_SECTIONS, DIRECTORY_SKILL_TEXTS, DIRECTORY_TEXTS, directoryHides, withoutAds } from "../src/mcp/mcp-claude-directory";
import { CLAUDE_DIRECTORY_PATH, MCP_LATEST_PATH, MCP_PATH } from "../src/mcp/mcp-paths";
import { listedTools, resolveCall, SURFACE } from "../src/mcp/tool-surface";
import { SKILL_SOURCES, servedSkills, skillText } from "../src/mcp/mcp-skills";
import { BRANDS } from "../src/platform/brand";
import { stableEdition, STABLE_EDITION } from "../src/mcp/mcp-stable";
import { UNRELEASED_INSTRUCTIONS, UNRELEASED_SKILL_TEXTS, UNRELEASED_SKILLS, UNRELEASED_TEXTS, UNRELEASED_VIEWS } from "../src/mcp/unreleased";
import { CARD_KINDS } from "../src/platform/cards";
import { CARD_HOW, PAID_THINGS } from "../src/platform/pricing";
import { SEEN_STEPS } from "../src/platform/founder-step";

let passed = 0;
const test = async (name: string, f: () => unknown) => {
  await f();
  passed++;
  console.log(`ok ${name}`);
};

const company = [...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg);
const workingFor = (ids: EditionId[]) => [...accountTools(ids.includes("chatgpt")), ...company].filter((t) => editionsOf(ids).hasTool(t.name) && t.name !== "connectUnipile");
// As mcp.ts tools/list makes it
const listFor = (ids: EditionId[]): EditionTool[] => {
  const e = editionsOf(ids);
  return listedTools(workingFor(ids), (tool, args, listed) => !e.hides(tool, args) && !e.hidesListed(listed.name, listed.args)).map(withToolMeta).map((t) => e.forTool(t)) as EditionTool[];
};
const ORIGIN = "https://firmkit.ai";
const DIR: EditionId[] = ["claude-directory", "claude"];
const all = listFor([]);
const dir = listFor(DIR);
const claude = { client_id: "https://claude.ai/oauth/claude-code-client-metadata", client_name: "Claude" };
const chatgpt = { client_id: "https://chatgpt.com/oauth/client.json", client_name: "ChatGPT" };
const codex = { client_id: "https://chatgpt.com/oauth/codex/client.json", client_name: "Codex" };
const other = { client_id: "c1", client_name: "Cursor" };

await test("which edition: by the address, then by the client", () => {
  assert.deepEqual(editionIds(MCP_PATH, claude), ["stable", "claude"], "Claude at /mcp keeps everything released it has");
  assert.deepEqual(editionIds(MCP_PATH, chatgpt), ["stable", "chatgpt"]);
  assert.deepEqual(editionIds(MCP_PATH, other), ["stable"], "/mcp: what is released (unreleased.ts, mcp-freeze-test.ts)");
  assert.deepEqual(editionIds(MCP_PATH, codex), ["stable"], "Codex isn't ChatGPT, though its document is on chatgpt.com");
  assert.deepEqual(editionIds(CLAUDE_DIRECTORY_PATH, claude), ["stable", "claude-directory", "claude"]);
  assert.deepEqual(editionIds(CLAUDE_DIRECTORY_PATH, other), ["stable", "claude-directory"], "whoever connects there");
  assert.deepEqual(editionIds(CLAUDE_DIRECTORY_PATH, chatgpt), ["stable", "claude-directory", "chatgpt"], "ChatGPT's rules hold there too");
  // /mcp/latest: the code's whole list, the client's rules still
  assert.deepEqual(editionIds(MCP_LATEST_PATH, claude), ["claude"]);
  assert.deepEqual(editionIds(MCP_LATEST_PATH, chatgpt), ["chatgpt"]);
  assert.deepEqual(editionIds(MCP_LATEST_PATH, other), []);
});

await test("every edition: its hidden tools exist, are out of the list, and a call is refused", () => {
  const known = new Set([...accountTools(), ...company].map((t) => t.name));
  const listed = new Set(SURFACE.map((l) => l.name));
  // Names only an old list still has
  const gone = ["stripeRequest"];
  for (const e of ALL_EDITIONS) {
    for (const n of e.hiddenTools) assert.ok(known.has(n) || listed.has(n) || gone.includes(n), `${e.id} hides ${n}, which doesn't exist`);
    const tools = listFor([e.id]);
    // (a listed tool can have a hidden one's name and only other actions: ChatGPT's adCampaign pauses and stops)
    for (const t of tools) assert.ok(!e.hiddenTools.includes(t.name) || listed.has(t.name), `${e.id}: ${t.name} listed`);
    for (const n of e.hiddenTools) assert.ok(editionsOf([e.id]).refusal(ORIGIN, n, {}), `${e.id}: ${n} refused`);
  }
});

await test("together: each takes its own part away", () => {
  const both = listFor(["claude-directory", "chatgpt"]).map((t) => t.name);
  for (const n of ["stripeWrite", "wallet", "connectSocial", "useAppAsFounder"]) assert.ok(!both.includes(n), n);
  assert.ok(both.includes("decideApproval"));
});

// ---------- The stable edition's texts and views (unreleased.ts) ----------

await test("the stable edition puts back what /mcp had: a tool's text, the instructions', a skill file's, a view's address and HTML; /mcp/latest has the code's", async () => {
  // Made up, on real texts: the way it works holds also while unreleased.ts has none
  const whoami = all.find((t) => t.name === "whoami")!;
  const from = whoami.description!.slice(0, 24);
  const old = "ui://openpolsia/approvals-0.html";
  const e = stableEdition({}, ["grow/hidden.md"], {
    texts: { whoami: [[from, 'As "released"']] },
    instructions: [["the founder's own agent", "the founder's agent"]],
    skillTexts: { "grow/social.md": [["NEW line\n", ""], ["new", "old"]] },
    views: { [APPROVALS_URI]: { uri: old, html: "<p>as it was</p>" } }
  });
  const w = e.forTool!(whoami);
  assert.ok(w.description!.startsWith('As "released"') && w.description!.endsWith(whoami.description!.slice(24)), "every place, quotes as they read");
  assert.deepEqual(Object.keys(w), Object.keys(whoami), "its keys where they were");
  assert.deepEqual(w.inputSchema, whoami.inputSchema);
  const plain = all.find((t) => t.name === "readFile")!;
  assert.equal(e.forTool!(plain), plain, "a tool with none of it: the same object");
  const text = mcpInstructions(null);
  assert.ok(text.includes("the founder's own agent"));
  assert.equal(e.instructions!(text), text.split("the founder's own agent").join("the founder's agent"));
  assert.equal(e.skillFile!("grow", "social.md", "a\nNEW line\nnew b new"), "a\nold b old");
  assert.equal(e.skillFile!("grow", "hidden.md", "x"), null);
  assert.equal(e.skillFile!("grow", "SKILL.md", "new"), "new", "another file as it is");
  // The view: tools/list, resources/list and resources/read at the old address, with the old HTML; the new one isn't there
  const approvals = all.find((t) => (t as any)._meta?.ui?.resourceUri === APPROVALS_URI)!;
  const a = e.forTool!(approvals) as any;
  assert.deepEqual([a._meta.ui.resourceUri, a._meta["ui/resourceUri"], a._meta.ui.visibility], [old, old, (approvals as any)._meta.ui.visibility]);
  const listed = appResources(ORIGIN, false, [], e.view!).map((r) => r.uri);
  assert.ok(listed.includes(old) && !listed.includes(APPROVALS_URI) && listed.includes(OVERVIEW_URI));
  assert.equal(readAppResource(APPROVALS_URI, ORIGIN, undefined, false, [], e.view!), null);
  for (const uri of [old, "ui://openpolsia/approvals.html"]) assert.equal(readAppResource(uri, ORIGIN, undefined, false, [], e.view!)?.contents[0].text, "<p>as it was</p>", uri);
  assert.equal(readAppResource(OVERVIEW_URI, ORIGIN, undefined, false, [], e.view!)?.contents[0].text, readAppResource(OVERVIEW_URI, ORIGIN)?.contents[0].text);
  // Without it (/mcp/latest): the code's
  assert.match(readAppResource("ui://openpolsia/approvals.html", ORIGIN)!.contents[0].text, /<html/i);
  assert.ok(appResources(ORIGIN, false).some((r) => r.uri === APPROVALS_URI));

  // The real lists, by address: /mcp the old, /mcp/latest the code's
  const atMcp = editionsOf(editionIds(MCP_PATH, other));
  const atLatest = editionsOf(editionIds(MCP_LATEST_PATH, other));
  const mcpList = listFor(["stable"]);
  const json = (v: unknown) => JSON.stringify(v);
  const inJson = (t: string) => JSON.stringify(t).slice(1, -1);
  for (const [name, edits] of Object.entries(UNRELEASED_TEXTS)) {
    const [latest, mine] = [all.find((t) => t.name === name), mcpList.find((t) => t.name === name)];
    for (const [from, to] of edits) {
      assert.ok(json(latest).includes(inJson(from)), `/mcp/latest ${name}: "${from}"`);
      assert.ok(!json(mine).includes(inJson(from)) && (!to || json(mine).includes(inJson(to))), `/mcp ${name}: "${to}"`);
    }
  }
  const co = { id: "c1", name: "Acme" };
  assert.equal(mcpInstructions(co, null, { editions: atMcp.ids }), STABLE_EDITION.instructions?.(mcpInstructions(co)) ?? mcpInstructions(co), "/mcp: the code's instructions with the old texts");
  assert.equal(mcpInstructions(co, null, { editions: atLatest.ids }), mcpInstructions(co));
  for (const [from] of UNRELEASED_INSTRUCTIONS) assert.ok(!mcpInstructions(co, null, { editions: atMcp.ids }).includes(from) && !mcpInstructions(null, null, { editions: atMcp.ids }).includes(from), `/mcp: "${from}"`);
  for (const [file, edits] of Object.entries(UNRELEASED_SKILL_TEXTS)) {
    const [skill, path] = [file.slice(0, file.indexOf("/")), file.slice(file.indexOf("/") + 1)];
    const at = async (e: typeof atMcp) => (await servedSkills(BRANDS.firmkit, e)).find((s) => s.name === skill)!.files.find((f) => f.path === path)!.text;
    for (const [from] of edits) assert.ok((await at(atLatest)).includes(from) && !(await at(atMcp)).includes(from), `${file}: "${from}"`);
  }
  for (const [uri, kept] of Object.entries(UNRELEASED_VIEWS)) {
    assert.ok(appResources(ORIGIN, false, [], atMcp.view).some((r) => r.uri === kept.uri) && !appResources(ORIGIN, false, [], atMcp.view).some((r) => r.uri === uri));
    assert.ok(appResources(ORIGIN, false, [], atLatest.view).some((r) => r.uri === uri));
    assert.equal(readAppResource(kept.uri, ORIGIN, undefined, false, [], atMcp.view)?.contents[0].text, kept.html);
    assert.notEqual(readAppResource(uri, ORIGIN, undefined, false, [], atLatest.view)?.contents[0].text, kept.html);
    assert.ok(!json(mcpList).includes(uri) && json(all).includes(uri), uri);
  }
});

// ---------- Claude's directory ----------

await test("the directory: exactly these tools less, nothing else", () => {
  const names = dir.map((t) => t.name);
  assert.deepEqual(all.map((t) => t.name).filter((n) => !names.includes(n)).sort(), DIRECTORY_LISTED_OUT.filter((n) => n !== "connectUnipile").sort());
  assert.equal(names.length, all.length - 11, "(useApp and research: /mcp/latest only, out of the directory too)");
  assert.ok(names.includes("decideApproval"), "approving by voice stays (Jan, 19 Dec 2026)");
  const decisions = dir.find((t) => t.name === "decideApproval")!.inputSchema.properties.decision.enum;
  assert.deepEqual(decisions, ["approve", "reject", "edit", "stopAllowing", "allowAgain"]);
});

await test("the directory: every action of the tools left out is refused, under its old names too", () => {
  const working = workingFor(DIR);
  const e = editionsOf(DIR);
  for (const l of SURFACE) {
    for (const [key, act] of Object.entries(l.acts)) {
      const out = (DIRECTORY_LISTED_OUT as readonly string[]).includes(l.name);
      if (out) assert.ok(directoryHides(act.tool, act.set), `${l.name} ${key}: ${act.tool}`);
      if (!out && !directoryHides(act.tool, act.set)) continue;
      const r = resolveCall(l.name, l.pick ? {} : { [l.by ?? "action"]: key }, working);
      assert.ok(r.error || e.refusal(ORIGIN, r.name, r.args), `${l.name} ${key} reaches ${r.name}`);
    }
  }
  for (const n of DIRECTORY_HIDDEN_TOOLS) assert.match(e.refusal(ORIGIN, resolveCall(n, {}, working).name, {}) ?? "", /^Not in this version/, n);
  for (const kind of ["post", " post "]) assert.ok(e.refusal(ORIGIN, "proposeCard", { kind }), "a post as a card");
  for (const kind of ["decision", "email_reply", "other"]) assert.equal(e.refusal(ORIGIN, "proposeCard", { kind }), null, kind);
});

await test("the directory: a post or an ad campaign isn't approved or edited there; everything else is", () => {
  const e = editionsOf(DIR);
  const post = { kind: "post", action: null };
  const ad = { kind: "other", action: "ads_campaign" };
  const reply = { kind: "social_reply", action: "social_reply" };
  const rule = { kind: "decision", action: "post_rule" };
  for (const c of [post, ad, reply, rule, { kind: "new_kind", action: null }, { kind: "decision", action: "new_action" }]) {
    assert.equal(e.showsCard(c), false, "nor shown");
    for (const d of ["approve", "edit"]) assert.match(e.cardRefusal(ORIGIN, c, d)!, /^Not decided here/);
    assert.equal(e.cardRefusal(ORIGIN, c, "reject"), null, "rejecting is always fine");
  }
  // Each kind of card and each thing approving one does, in src/: here or left out, by name
  const src = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? src(join(dir, f.name)) : f.name.endsWith(".ts") ? [readFileSync(join(dir, f.name), "utf8")] : []));
  const code = src(join(process.env.OP_ROOT || process.cwd(), "src")).join("\n");
  const actions = new Set([...code.matchAll(/const \w+_ACTION = "([a-z_]+)"/g)].map((m) => m[1]));
  assert.ok(actions.size >= 14, `found ${actions.size}`);
  // Each is made from such a constant (or handed on as \`action\`), so none is missed
  for (const [, v] of code.matchAll(/(?<![\w.])_action: ([^,} ]+)/g)) assert.match(v, /^(?:[A-Z_]+_ACTION|action)$/, v);
  const left = ["ads_campaign", "post_rule", "social_reply"];
  for (const a of actions) assert.ok(DIRECTORY_CARD_ACTIONS.includes(a) !== left.includes(a), `${a}: say in mcp-claude-directory.ts whether the directory has this card`);
  for (const a of DIRECTORY_CARD_ACTIONS) assert.ok(code.includes(`"${a}"`), a);
  for (const k of [...CARD_KINDS, "newsletter", "social_reply"]) assert.ok(DIRECTORY_CARD_KINDS.includes(k) !== ["post", "social_reply"].includes(k), k);
  for (const c of [{ kind: "email_reply", action: null }, { kind: "decision", action: null }, { kind: "newsletter", action: "newsletter_send" }, ...DIRECTORY_CARD_ACTIONS.map((action) => ({ kind: "decision", action }))]) {
    assert.equal(e.cardRefusal(ORIGIN, c, "approve"), null, String(c.action));
    assert.ok(e.showsCard(c));
  }
  // /mcp: as it was
  for (const c of [post, ad, reply, rule]) for (const ids of [[], ["claude"], ["chatgpt"]] as EditionId[][]) assert.ok(editionsOf(ids).showsCard(c));
  assert.equal(editionsOf(["claude"]).cardRefusal(ORIGIN, post, "approve"), null);
  assert.equal(editionsOf(["chatgpt"]).cardRefusal(ORIGIN, post, "approve"), null);
  assert.match(editionsOf(["chatgpt"]).cardRefusal(ORIGIN, ad, "approve")!, /^Not available in ChatGPT/);
  assert.equal(editionsOf(["chatgpt"]).cardRefusal(ORIGIN, ad, "edit"), null);
});

// A social network, or an ad, named in what the review reads. LinkedIn only
// in the question who the founder is
const NETWORKS = /\b(?:bluesky|tiktok|instagram|facebook|mastodon|reddit|pinterest|youtube|telegram|discord|whatsapp|unipile|posting rule|ad campaigns?|snapchat)\b|\bThreads\b/i;

await test("the directory: no text of a tool names what isn't there", () => {
  for (const t of dir) {
    const text = JSON.stringify(t);
    assert.doesNotMatch(text, DIRECTORY_NAMES, t.name);
    if (t.name !== "sendMail") assert.doesNotMatch(text, NETWORKS, t.name);
  }
});

await test("the directory: each text edit finds its text, and the rest of the list is as everywhere", () => {
  for (const [name, edits] of Object.entries(DIRECTORY_TEXTS)) {
    const t = all.find((x) => x.name === name)!;
    // (fields for posts go before the edits; an edit may be in what is left)
    const text = JSON.stringify({ description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema });
    for (const [from] of edits) assert.ok(typeof from === "string" ? text.includes(from) : from.test(text), `${name}: ${from}`);
  }
  for (const t of dir) {
    // (account: without the API token, as ChatGPT's)
    if ([...Object.keys(DIRECTORY_TEXTS), "companyOverview", "account"].includes(t.name)) continue;
    assert.deepEqual(t, all.find((x) => x.name === t.name), t.name);
  }
  const ask = dir.find((t) => t.name === "requestApproval")!;
  assert.deepEqual(ask.inputSchema.properties.kind.enum, ["email_reply", "decision", "other"]);
  assert.deepEqual(Object.keys(ask.inputSchema.properties.payload.properties), ["to", "subject", "body", "inReplyToEmailId"]);
  for (const t of dir) for (const s of [t.inputSchema, t.outputSchema]) if (s?.required) for (const k of s.required) assert.ok(s.properties[k], `${t.name}: ${k} required and gone`);
});

await test("the directory: its instructions", () => {
  const c = { id: "c1", name: "Canal Cuts" };
  for (const co of [null, c]) {
    const full = mcpInstructions(co, null, { editions: ["claude"] });
    const t = mcpInstructions(co, null, { editions: DIR });
    assert.equal(full, mcpInstructions(co), "Claude at /mcp: as it was");
    assert.doesNotMatch(t, DIRECTORY_NAMES);
    assert.doesNotMatch(t, NETWORKS);
    assert.doesNotMatch(t.replace("This version has no social accounts and no ads", ""), /\bads\b/);
    assert.match(t, /This version has no social accounts and no ads/);
    assert.match(t, /decideApproval decides one only when the founder says so/);
    // Each line cut in passing was there
    assert.notEqual(withoutPosts(full), full);
  }
});

await test("the directory: its skills name nothing that isn't there, and lose no file but the posts'", async () => {
  const e = editionsOf(DIR);
  // (a skill that isn't released isn't there anyway: the stable edition holds at the same address)
  const released = (s: { name: string }) => !UNRELEASED_SKILLS.includes(s.name);
  const skills = (await servedSkills(BRANDS.firmkit, e)).filter(released);
  const full = (await servedSkills(BRANDS.firmkit)).filter(released);
  assert.deepEqual(full.map((s) => s.name).filter((n) => !skills.some((s) => s.name === n)), ["run-ads"]);
  for (const s of skills) {
    const was = full.find((x) => x.name === s.name)!;
    assert.deepEqual(was.files.map((f) => f.path).filter((p) => !s.files.some((f) => f.path === p)), s.name === "grow" ? ["social.md"] : []);
    for (const f of s.files) {
      // (code: a comment may name a tool)
      const prose = f.text.replace(/^\s*```[\s\S]*?^\s*```/gm, "");
      if (f.path.endsWith(".md")) assert.doesNotMatch(prose, DIRECTORY_NAMES, `${s.name}/${f.path}`);
      // Ads: only Apple's word for them, a routine's old name and an account's blocker
      if (!["mobile-app/stores.md", "setup-routines/SKILL.md", "start-my-business/account-and-team.md", "start-my-business/domains-and-email.md"].includes(`${s.name}/${f.path}`)) assert.doesNotMatch(prose, /\bads?\b/, `${s.name}/${f.path}`);
      const before = was.files.find((x) => x.path === f.path)!;
      if (!DIRECTORY_NAMES.test(before.text) && !DIRECTORY_SECTIONS[`${s.name}/${f.path}`] && !DIRECTORY_SKILL_TEXTS[`${s.name}/${f.path}`]) assert.equal(f.digest, before.digest, `${s.name}/${f.path}: as everywhere`);
      assert.ok(f.text.length > before.text.length * 0.55, `${s.name}/${f.path}: most of it is there`);
    }
  }
  for (const [file, sections] of Object.entries(DIRECTORY_SECTIONS)) {
    const [skill, path] = file.split("/");
    for (const heading of Object.keys(sections)) {
      assert.match((SKILL_SOURCES as any)[skill][path], new RegExp(`^#+ ${heading}$`, "m"), `${file} has "${heading}"`);
      const served = skills.find((s) => s.name === skill)!.files.find((f) => f.path === path)!.text;
      if (sections[heading]) assert.match(served, /This version has no social accounts/);
      else assert.doesNotMatch(served, new RegExp(`^#+ ${heading}$`, "m"));
    }
  }
  // A rewritten sentence must still be in the skill as /claude/mcp gets it
  // (the stable edition's old texts first, unreleased.ts): change it in
  // mcp-claude-directory.ts too
  for (const [file, edits] of Object.entries(DIRECTORY_SKILL_TEXTS)) {
    const [skill, path] = file.split("/");
    const released = (UNRELEASED_SKILL_TEXTS[file] ?? []).reduce((t, [now, was]) => t.split(now).join(was), (SKILL_SOURCES as any)[skill][path] as string);
    for (const [from] of edits) assert.ok(released.includes(from), `${file}: changed in skills/, so DIRECTORY_SKILL_TEXTS too: ${from.slice(0, 80)}`);
  }
  // The net under them: a new sentence that names a hidden tool isn't served
  assert.equal(e.skillFile("grow", "list.md", "- One. Call `connectSocial` now. Two.\n- `socialMedia posts` only.\n```\n// connectSocial\n```"), "- One. Two.\n```\n// connectSocial\n```");
  assert.ok("error" in (await skillText(BRANDS.firmkit, "run-ads", undefined, e)));
  assert.ok("error" in (await skillText(BRANDS.firmkit, "grow", "social.md", e)));
  // Another edition's skills aren't these
  assert.equal((await servedSkills(BRANDS.firmkit, editionsOf(["claude"]))).filter(released).length, full.length);
});

await test("the directory: an answer that names a hidden tool says so; no next step it can't do", () => {
  const e = editionsOf(DIR);
  const a = { content: [{ type: "text" as const, text: "Call connectSocial." }], isError: false };
  const n = e.noted(a, ORIGIN) as typeof a;
  assert.match(n.content.at(-1)!.text, /^Not in this version: connectSocial\./);
  assert.equal(editionsOf(["claude"]).noted(a, ORIGIN), a, "at /mcp: untouched");
  assert.deepEqual(SEEN_STEPS, ["social", "post"]);
  // whoami's line on what needs a card, without ads
  const dirs = ["mcp/mcp-account.ts", "mcp/mcp-members.ts", "platform/pricing.ts", "capabilities/payments/billing-cycle.ts", "capabilities/payments/monthly-topup.ts"].map((f) => readFileSync(join(process.env.OP_ROOT || process.cwd(), "src", f), "utf8")).join("\n");
  for (const line of DIRECTORY_ANSWER_TEXTS) assert.ok(dirs.includes(line), line);
  for (const line of [CARD_HOW, PAID_THINGS]) assert.doesNotMatch(withoutAds(line), /\bads\b/);
  assert.equal(withoutAds("our flyers, phone, ads and email"), "our flyers, phone, ads and email", "a founder's own words stay");
  const from = DIRECTORY_ANSWER_TEXTS[0], to = "Worker apps, phone and email on an own domain";
  const w = { content: [{ type: "text" as const, text: `{"next":"${from} need a card"}` }], isError: false };
  assert.equal((e.noted(w, ORIGIN) as typeof w).content[0].text, `{"next":"${to} need a card"}`);
  assert.equal(editionsOf(["claude"]).noted(w, ORIGIN), w);
});

console.log(`${passed} passed`);
