// The tools an AI sees and the ones that do the work (src/mcp/tool-surface.ts):
// every action reaches its tool with that tool's arguments, an older name and
// its old arguments still do, reading and changing are never in one listed
// tool, what ChatGPT doesn't get is in no list, and no text we give an AI or a
// founder names a tool that isn't listed. Run: npm run check:tool-search
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { accountTools } from "../src/mcp/mcp-account";
import { appTools } from "../src/mcp/mcp-apps";
import { CHATGPT_HIDDEN_TOOLS, chatGptHides, chatGptRefusal } from "../src/mcp/mcp-chatgpt";
import { claudeHides, forClaude } from "../src/mcp/mcp-claude";
import { isAuditedCall, TOOL_META, withToolMeta } from "../src/mcp/mcp-tool-meta";
import { mcpToolListWithoutCompany, type McpToolDef } from "../src/mcp/mcp-tools";
import { withCompanyArg } from "../src/mcp/mcp";
import { toolRole } from "../src/platform/tool-roles";
import { listedTools, OLD_NAMES, resolveCall, shownAction, shownAnswer, SURFACE, UNLISTED, workingTools } from "../src/mcp/tool-surface";
import { LATEST_UNLISTED } from "../src/mcp/unreleased";

const ROOT = process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + ((e as Error)?.stack || e));
  }
}

const companyTools = [...appTools(), ...(await mcpToolListWithoutCompany())].map(withCompanyArg);
// With Claude's auto-connect on (EMA_FROM): its actions are in the surface; off: claude-auto-connect-test.ts
const working: McpToolDef[] = [...accountTools(false, false, true), ...companyTools];
const listed = listedTools(working).map(withToolMeta);
const LISTED = new Set(listed.map((t) => t.name));
const WORKING = new Set(working.map((t) => t.name));
const acts = SURFACE.flatMap((l) => Object.entries(l.acts).map(([key, act]) => ({ l, key, act })));
const by = (l: (typeof SURFACE)[number]) => (l.pick ? null : (l.by ?? "action"));
const hints = (t: McpToolDef) => (t as any).annotations as { readOnlyHint: boolean; destructiveHint: boolean };

// Claude's directory refused the connector for both on 19 Dec 2026
await test("no tool text orders a call the request doesn't need, or says only a click runs a live payment (confirmAction takes a yes in the chat too)", () => {
  const texts = (o: unknown): string[] => (Array.isArray(o) ? o.flatMap(texts) : o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => (k === "description" && typeof v === "string" ? [v] : texts(v))) : []);
  const orders = /call this first|first thing in a chat|(at|once at) the (start|end) of every (chat|session|request)|always call|use it after \w+, before|read it before|before starting a task|update it unasked|without being asked/i;
  for (const t of listed) for (const d of texts(t)) assert.doesNotMatch(d, orders, t.name);
  const say = (n: string) => listed.find((t) => t.name === n)!.description;
  assert.doesNotMatch(say("stripeWrite"), /never runs here|only (their|the founder's) click/);
  assert.doesNotMatch(say("decideApproval"), /A live Stripe request[^.]*: only their click/);
  assert.doesNotMatch(say("uploadSecretLink"), /never ask for a value|put one in a tool call/);
});

await test("the table: every tool it names does the work, every old name became a listed one or is unlisted on purpose", () => {
  for (const { l, key, act } of acts) for (const t of [act.tool, act.also ?? act.tool]) assert.ok(WORKING.has(t), `${l.name} ${key}: ${t}`);
  for (const n of UNLISTED) assert.ok(WORKING.has(n) && !LISTED.has(n), n);
  for (const n of WORKING) {
    const now = OLD_NAMES.get(n);
    if (LISTED.has(n)) continue;
    assert.ok(UNLISTED.includes(n) || now?.length, `${n}: gone without a new name`);
    for (const x of now ?? []) assert.ok(LISTED.has(x.split(" ")[0]), `${n}: ${x}`);
  }
  // As /mcp/latest lists them: one that took another's place (LATEST_UNLISTED) counts once
  const atLatest = listed.filter((t) => !Object.hasOwn(LATEST_UNLISTED, t.name)).length;
  assert.ok(atLatest <= 90, `${atLatest} tools`);
  assert.equal(LISTED.size, listed.length, "each once");
});

// A call as it is listed, and the tool and arguments that do the work
const CALLS: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
  ["whoami", {}, "whoami", {}],
  ["whoami", { founder: true }, "founderIntro", {}],
  ["companyOverview", { company: "c" }, "overview", { company: "c" }],
  ["moveToCompany", { kind: "app", name: "x", from: "a", to: "b", dryRun: true }, "move", { kind: "app", name: "x", from: "a", to: "b", dryRun: true }],
  ["saveProfile", { action: "about", intro: "A baker" }, "saveFounderIntro", { intro: "A baker" }],
  ["saveProfile", { action: "dailyIdeas", on: false }, "setDailyIdeas", { on: false }],
  ["team", { company: "c" }, "members", { action: "list", company: "c" }],
  ["team", { action: "activity", did: "sendMail" }, "members", { action: "activity", did: "sendMail" }],
  ["team", { action: "invites" }, "listInvites", {}],
  ["manageTeam", { action: "invite", email: "a@b.co", role: "owner", company: "c" }, "members", { action: "invite", email: "a@b.co", role: "owner", company: "c" }],
  ["manageTeam", { action: "remove", email: "a@b.co" }, "members", { action: "remove", email: "a@b.co" }],
  ["account", { action: "delete" }, "deleteAccount", {}],
  ["listApprovals", {}, "pendingApprovals", {}],
  ["requestApproval", { kind: "post", title: "t", body: "b" }, "proposeCard", { kind: "post", title: "t", body: "b" }],
  ["decideApproval", { decision: "approve", id: "1" }, "decideCard", { decision: "approve", id: "1" }],
  ["decideApproval", { decision: "stopAllowing", kind: "k" }, "stripeRule", { action: "revoke", kind: "k" }],
  ["decideApproval", { decision: "allowAgain", kind: "k" }, "stripeRule", { action: "allow", kind: "k" }],
  ["appLogs", { app: "site" }, "appLogs", { app: "site" }],
  ["appLogs", { show: "webhooks" }, "stripeEvents", {}],
  ["changeAppData", { action: "deleteSignups", app: "site", emails: ["a@b.co"] }, "deleteSignups", { app: "site", emails: ["a@b.co"] }],
  ["deleteFile", { path: "a/b.png" }, "deleteFile", { path: "a/b.png" }],
  ["deleteFile", { folder: "old/" }, "deleteDocuments", { folder: "old/" }],
  ["listFiles", { trash: true }, "listTrash", {}],
  ["listFiles", { path: "reports/q3.pdf" }, "fileLink", { path: "reports/q3.pdf" }],
  ["listMail", { needsReply: true }, "listMail", { needsReply: true }],
  ["listMail", { id: "m1" }, "readMail", { id: "m1" }],
  ["promoteApp", { app: "shop" }, "promoteApp", { app: "shop" }],
  ["promoteApp", { app: "shop", back: true }, "rollbackApp", { app: "shop" }],
  ["testAppWrite", { app: "shop", path: "/signup" }, "testAppWrite", { app: "shop", path: "/signup" }],
  ["testAppWrite", { app: "shop", type: "checkout.session.completed", synthetic: true }, "stripeTestEvent", { app: "shop", type: "checkout.session.completed", synthetic: true }],
  ["listRepos", {}, "listRepos", {}],
  ["listRepos", { action: "clone", repo: "site" }, "repoCloneLink", { repo: "site" }],
  ["createRepo", { name: "x" }, "createRepo", { name: "x" }],
  ["createRepo", { name: "x", url: "https://github.com/a/b" }, "importRepo", { name: "x", url: "https://github.com/a/b" }],
  ["manageRepo", { action: "visibility", repo: "x", public: true }, "setRepoPublic", { repo: "x", public: true }],
  ["manageRepo", { action: "delete", repo: "x" }, "deleteRepo", { repo: "x" }],
  ["domainStatus", {}, "checkDomain", {}],
  ["domainStatus", { action: "price", domain: "x.com" }, "checkDomain", { name: "x.com" }],
  ["domainStatus", { action: "list" }, "domains", { action: "list" }],
  ["domainStatus", { action: "records", domain: "x.com" }, "domains", { action: "dns", domain: "x.com" }],
  ["setupDomain", { domain: "x.com" }, "setupDomain", { domain: "x.com" }],
  ["setupDomain", { action: "remove", hostname: "www.x.com" }, "removeDomain", { hostname: "www.x.com" }],
  ["setupDomain", { action: "deleteRecord", domain: "x.com", id: "r" }, "domains", { action: "deleteRecord", domain: "x.com", id: "r" }],
  ["buyDomain", { action: "buy", domain: "x.com", years: 2 }, "checkDomain", { name: "x.com", years: 2, buy: true }],
  ["buyDomain", { action: "transferOut", domain: "x.com" }, "domains", { action: "transferOut", domain: "x.com" }],
  ["setupEmail", { action: "address", domain: "x.com", address: "info", goesTo: "inbox" }, "setMailRoute", { domain: "x.com", address: "info", action: "inbox" }],
  ["setupEmail", { action: "address", domain: "x.com", address: "orders", goesTo: "app", app: "crm" }, "setMailRoute", { domain: "x.com", address: "orders", action: "app", app: "crm" }],
  ["sendNewsletter", { action: "test", id: "n" }, "sendToList", { id: "n", test: true }],
  ["sendNewsletter", { action: "send", id: "n" }, "sendToList", { id: "n" }],
  ["setupPayments", {}, "setupPayments", {}],
  ["wallet", {}, "wallet", {}],
  ["walletSettings", { action: "topUp", amount: 25 }, "topUpLink", { amount: 25 }],
  ["walletSettings", { action: "monthlyTopUp", step: "propose", amount: 50 }, "wallet", { monthlyTopUp: "propose", amount: 50 }],
  ["walletSettings", { action: "billing" }, "billing", { action: "portal" }],
  ["socialMedia", { action: "posts" }, "listPosts", {}],
  ["socialMedia", { action: "engagement", post: "https://x.com/acme/status/1", only: "likes" }, "postEngagement", { post: "https://x.com/acme/status/1", only: "likes" }],
  ["adsStatus", {}, "ads", { action: "status" }],
  ["adsStatus", { action: "balance" }, "adBalance", { action: "status" }],
  ["adCampaign", { action: "stop", campaign: "adc_1" }, "ads", { action: "stop", campaign: "adc_1" }],
  ["adBalance", { action: "topup", amountUsd: 20 }, "adBalance", { action: "topup", amountUsd: 20 }],
  ["manageSecret", { action: "delete", name: "K" }, "deleteSecret", { name: "K" }]
];
await test("a listed call reaches the tool that does the work, with its arguments", () => {
  for (const [name, args, tool, want] of CALLS) {
    const r = resolveCall(name, args, working);
    assert.equal(r.error, undefined, `${name} ${JSON.stringify(args)}: ${r.error}`);
    assert.deepEqual([r.name, r.args], [tool, want], `${name} ${JSON.stringify(args)}`);
  }
  // Every action of the table, with what it needs: its tool, and what it always sets
  for (const { l, key, act } of acts) {
    const t = listed.find((x) => x.name === l.name)!;
    const need = act.needs ?? [];
    for (const k of need) assert.ok(k in (t.inputSchema as any).properties, `${l.name} ${key} needs ${k}`);
    if (l.pick) continue;
    const def = working.find((x) => x.name === act.tool)!;
    const required = ((def.inputSchema as any).required ?? []).map((k: string) => Object.entries(act.rename ?? {}).find(([, v]) => v === k)?.[0] ?? k).filter((k: string) => !(act.set && k in act.set));
    const r = resolveCall(l.name, { [by(l)!]: key, ...Object.fromEntries([...need, ...required].map((k) => [k, "x"])) }, working);
    assert.equal(r.error, undefined, `${l.name} ${key}: ${r.error}`);
    assert.equal(r.name, act.tool);
    for (const [k, v] of Object.entries(act.set ?? {})) assert.equal(r.args[k], v, `${l.name} ${key}: ${k}`);
    assert.equal(r.shown, `${l.name} ${key}`);
  }
});

await test("an action's fixed argument can't be changed by the caller, nor another action's reached through it", () => {
  // A test to the founder never becomes a send, a price never a purchase
  for (const [name, args] of [
    ["sendNewsletter", { action: "test", id: "n", test: false, stop: true }],
    ["domainStatus", { action: "price", domain: "x.com", buy: true }],
    ["team", { action: "people", role: "admin" }],
    ["adsStatus", { action: "status", campaign: "adc_1", amountUsd: 5 }]
  ] as const) {
    const r = resolveCall(name, args as any, working);
    const act = SURFACE.find((l) => l.name === name)!.acts[(args as any).action];
    for (const [k, v] of Object.entries(act.set ?? {})) assert.equal(r.error ? v : r.args[k], v, `${name}: ${k}`);
    if (name === "domainStatus") assert.ok(r.error && r.args.buy === undefined, "said, nothing bought");
  }
  // An unknown action, or a missing need: an error in the listed words, no arguments passed on
  const bad = resolveCall("manageTeam", { action: "promote", why: "private words" }, working);
  assert.match(bad.error!, /^Invalid arguments for manageTeam: action is one of "invite"/);
  assert.deepEqual(bad.args, {});
  assert.match(resolveCall("setupDomain", { action: "deleteRecord", domain: "x.com" }, working).error!, /setupDomain deleteRecord.*id/s);
  // Inherited names are no actions
  assert.ok(resolveCall("manageTeam", { action: "constructor" }, working).error);
  // Another action's argument at its default: ignored (some AIs fill in all of them)
  assert.equal(resolveCall("decideApproval", { decision: "approve", id: "1", kind: "" }, working).error, undefined);
});

await test("an older name and its old arguments go through as they are", () => {
  for (const t of working) {
    if (SURFACE.some((l) => l.name === t.name)) continue;
    const args = { action: "anything", id: "x" };
    assert.deepEqual(resolveCall(t.name, args, working), { name: t.name, args, shown: t.name });
  }
  // The same name before and after: the old arguments still mean the same
  for (const [name, args] of [
    ["whoami", { company: "c" }],
    ["appLogs", { app: "site", env: "preview" }],
    ["listFiles", { folder: "brand/" }],
    ["deleteFile", { path: "x.png" }],
    ["listRepos", {}],
    ["createRepo", { name: "x", folder: "apps/x" }],
    ["setupDomain", { domain: "x.com", app: "shop" }],
    ["setupPayments", { for: "a@b.co" }],
    ["connectSocial", { network: "linkedin" }],
    ["adCampaign", { action: "draft", network: "google" }],
    ["adCampaign", { action: "launch", campaign: "adc_1" }],
    ["adBalance", {}],
    ["adBalance", { action: "status" }],
    ["adBalance", { action: "refund" }],
    ["wallet", { monthlyTopUp: "propose", amount: 50 }],
    ["listMail", { limit: 5 }],
    ["promoteApp", { app: "shop" }],
    ["testAppWrite", { app: "shop", path: "/x", method: "POST" }]
  ] as const) {
    const r = resolveCall(name, args, working);
    assert.equal(r.error, undefined, `${name} ${JSON.stringify(args)}: ${r.error}`);
    assert.deepEqual([r.name, r.args], [name, args]);
  }
});

/** A tool's hints: its meta, or what its own definition sets (decideCard, stripeRule) */
const ann = (tool: string): { readOnlyHint?: boolean; destructiveHint?: boolean } => ({ ...(TOOL_META as any)[tool]?.annotations, ...(working.find((t) => t.name === tool) as any)?.annotations });
await test("reading and changing are never in one listed tool; what can't be undone, buys or sends says so", () => {
  // Actions that only read of a tool that also changes things: the argument
  // that makes it so is fixed
  const READS = ["team people", "team activity", "team invites", "domainStatus check", "domainStatus price", "domainStatus list", "domainStatus records", "wallet it", "phoneStatus status", "phoneStatus paperwork", "phoneStatus search", "phoneStatus requirements", "phoneStatus whatsapp", "phoneStatus templates", "adsStatus status", "adsStatus report", "adsStatus balance"];
  assert.deepEqual(acts.filter((a) => a.act.reads).map((a) => `${a.l.name} ${a.key}`).sort(), [...READS].sort(), "a new one: check in its code that it changes nothing");
  for (const l of SURFACE) {
    const reads = Object.values(l.acts).map((a) => !!a.reads || (!a.changes && ann(a.tool).readOnlyHint === true));
    assert.equal(new Set(reads).size, 1, `${l.name} reads and changes`);
    const t = listed.find((x) => x.name === l.name)!;
    assert.equal(hints(t).readOnlyHint, reads[0], l.name);
    assert.equal(hints(t).destructiveHint, !reads[0] && Object.values(l.acts).some((a) => a.changes || ann(a.tool).destructiveHint !== false), `${l.name}: destructive where one of its actions was`);
  }
  // What reads is no change in the company's activity (account tools are in none)
  for (const { l, key, act } of acts) if (act.reads && (companyTools.some((t) => t.name === act.tool) || act.tool === "members")) assert.ok(!isAuditedCall(act.tool, act.set ?? {}), `${l.name} ${key} isn't a change`);
});

await test("roles go by the action: as each tool always had", () => {
  for (const [name, args, role] of [
    ["decideApproval", { decision: "allowAgain", kind: "k" }, "owner"],
    ["decideApproval", { decision: "stopAllowing", kind: "k" }, "admin"],
    ["manageRepo", { action: "visibility", repo: "x", public: true }, "admin"],
    ["setupPayments", {}, toolRole("setupPayments", {})],
    ["changeAppData", { action: "undoScript", app: "x", run: "r" }, toolRole("restoreAppDb", {})],
    ["buyPhoneNumber", { action: "buy", number: "+14155550123" }, toolRole("phoneNumber", { action: "buy" })],
    ["setupDomain", { action: "address", app: "site", hostname: "www.x.com" }, toolRole("assignDomain", {})]
  ] as const) {
    const r = resolveCall(name, args, working);
    assert.equal(r.error, undefined, `${name}: ${r.error}`);
    assert.equal(toolRole(r.name, r.args), role, `${name} ${JSON.stringify(args)}`);
  }
});

await test("ChatGPT: what it doesn't get is in no list, and a call for it is refused by the tool's own name", () => {
  const mine = [...accountTools(true), ...companyTools].filter((t) => !CHATGPT_HIDDEN_TOOLS.includes(t.name));
  const gpt = listedTools(mine, (tool, args) => !chatGptHides(tool, args));
  const names = gpt.map((t) => t.name);
  for (const n of ["wallet", "walletSettings", "stripeRead", "stripeWrite", "confirmAction", "uploadSecretLink", "buyDomain", "buyPhoneNumber", "adBalance"]) assert.ok(!names.includes(n), n);
  for (const { l, key, act } of acts) {
    if (!chatGptHides(act.tool, act.set)) continue;
    const t = gpt.find((x) => x.name === l.name);
    if (t) assert.ok(!(t.inputSchema as any).properties[by(l)!].enum.includes(key), `${l.name} ${key}`);
    if (!by(l)) continue;
    const r = resolveCall(l.name, { [by(l)!]: key }, mine);
    assert.ok(r.error || chatGptHides(r.name, r.args), `${l.name} ${key}: refused as ${act.tool}`);
  }
});

await test("ChatGPT: no adding of keys or passwords, no buying of domains, phone numbers or ads, by the listed name or an old one; the rest of those tools stays", () => {
  const mine = [...accountTools(true), ...companyTools].filter((t) => !CHATGPT_HIDDEN_TOOLS.includes(t.name));
  const gpt = listedTools(mine, (tool, args) => !chatGptHides(tool, args));
  const refused = (name: string, args: Record<string, unknown>) => {
    const r = resolveCall(name, args, mine);
    return chatGptHides(r.name, r.args);
  };
  for (const [name, args] of [
    ["uploadSecretLink", { name: "OPENAI_API_KEY" }],
    ["connectSocial", { action: "connect", network: "bluesky" }],
    ["connectSocial", { network: "telegram" }],
    ["buyDomain", { action: "buy", domain: "a.com" }],
    ["buyDomain", { action: "autoRenew", domain: "a.com", on: true }],
    ["checkDomain", { name: "a.com", buy: true }],
    ["checkDomain", { name: "a.com", buy: "true" }],
    ["domains", { action: "autoRenew", domain: "a.com", on: true }],
    ["buyPhoneNumber", { action: "buy", number: "+14155550123" }],
    ["phoneNumber", { action: "buy", number: "+14155550123" }],
    ["adCampaign", { action: "launch", campaign: "adc_1" }],
    ["adCampaign", { action: "resume", campaign: "adc_1" }],
    ["ads", { action: "resume", campaign: "adc_1" }],
    ["adBalance", { action: "topup", amountUsd: 50 }],
    ["adBalance", {}],
    ["setupPhone", { action: "a2p" }],
    ["setupPhone", { action: "campaign" }],
    ["account", { action: "token", label: "Other AI" }],
    ["connectionToken", { label: "Other AI" }]
  ] as [string, Record<string, unknown>][]) assert.ok(refused(name, args), `${name} ${JSON.stringify(args)}`);
  for (const [name, args] of [
    ["checkDomain", { name: "a.com" }],
    ["checkDomain", { name: "a.com", buy: false }],
    ["connectSocial", { action: "connect", network: "linkedin" }],
    ["connectSocial", {}],
    ["connectSocial", { network: "telegram", inbox: false }],
    ["setupPhone", { action: "profile" }],
    ["account", { action: "disconnect", id: "g1" }],
    ["adsStatus", { action: "balance" }],
    ["adsStatus", {}],
    ["adCampaign", { action: "pause", campaign: "adc_1" }],
    ["adCampaign", { action: "stop", campaign: "adc_1" }],
    ["manageSecret", { action: "delete", name: "OLD_KEY", level: "company" }],
    ["phoneStatus", {}]
  ] as [string, Record<string, unknown>][]) assert.ok(!refused(name, args), `${name} ${JSON.stringify(args)} stays`);
  // What is left of the ads tool says only what it still does
  const ads = gpt.find((t) => t.name === "adCampaign")!;
  assert.deepEqual((ads.inputSchema as any).properties.action.enum, ["pause", "stop"]);
  assert.equal(ads.title, "Pause or Stop Ads");
  assert.doesNotMatch(ads.description, /launch|top ?up|approval/i);
  assert.equal(listed.find((t) => t.name === "adCampaign")!.title, "Advertise: Campaigns", "every other AI: as it was");
  // The answers name no page that sells and ask for no key
  const o = "https://firmkit.ai";
  assert.match(chatGptRefusal(o, "uploadSecretLink"), /Never ask for one in this chat.*firmkit\.ai\/agents/);
  assert.match(chatGptRefusal(o, "checkDomain"), /buying.*firmkit\.ai\/agents/);
  assert.match(chatGptRefusal(o, "stripeWrite"), /firmkit\.ai\/pricing/);
});

await test("the ChatGPT package (store/chatgpt): firmkit.ai everywhere, the OAuth addresses OpenAI asks for, test cases that name tools ChatGPT gets", () => {
  const read = (f: string) => readFileSync(join(ROOT, "store/chatgpt", f), "utf8");
  const mcp = JSON.parse(read("mcp.json")).mcpServers.firmkit;
  const auth = mcp.extensions["com.openai"].auth;
  const site = "https://firmkit.ai";
  assert.deepEqual([mcp.url, auth.type, auth.authorizationUrl, auth.tokenUrl, auth.client.mode], [`${site}/mcp`, "oauth", `${site}/oauth/authorize`, `${site}/oauth/token`, "cimd"]);
  assert.doesNotMatch(read("plugin.json") + read("mcp.json"), /firmkit\.cc/, "the former address");
  const { interface: shown, review } = JSON.parse(read("plugin.json")).extensions["com.openai"];
  for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) assert.ok(shown[k].startsWith(site), k);
  assert.ok(shown.displayName.length <= 30 && shown.shortDescription.length <= 30 && shown.longDescription.length <= 4000);
  assert.ok(shown.defaultPrompt.length <= 3 && shown.defaultPrompt.every((p: string) => p.length <= 128));
  const names = listedTools([...accountTools(true), ...companyTools].filter((t) => !CHATGPT_HIDDEN_TOOLS.includes(t.name)), (tool, args) => !chatGptHides(tool, args)).map((t) => t.name);
  assert.equal(review.test_cases.positive.length, 5);
  assert.equal(review.test_cases.negative.length, 3);
  for (const c of review.test_cases.positive) for (const n of c.tools_triggered.split(", ")) assert.ok(names.includes(n), `${n}: in "${c.prompt}"`);
});

await test("answers and the activity say the name an AI sees", () => {
  const e = { content: [{ type: "text" as const, text: 'Invalid arguments for removeMailRoute: "address" is missing. removeMailRoute takes: address.' }], isError: true };
  const shown = shownAnswer(e, "removeMailRoute", "setupEmail removeAddress");
  assert.equal(("content" in shown && (shown.content[0] as any).text) || "", 'Invalid arguments for setupEmail removeAddress: "address" is missing. setupEmail removeAddress takes: address.');
  assert.equal(shownAction("setMailRoute"), "setupEmail address");
  assert.equal(shownAction("decideCard"), "decideApproval");
  assert.equal(shownAction("sendMail"), "sendMail");
  assert.equal(shownAction("app.deploy"), "app.deploy");
  assert.deepEqual(workingTools("setupEmail address"), ["setMailRoute"]);
  assert.deepEqual(workingTools("setMailRoute"), ["setMailRoute"], "an old name still finds its own");
});

// ---------- Texts ----------

/** Names that are no plain words of ours, so a text with one means the tool */
const WORDS = new Set(["move", "members", "domains", "billing", "phone", "ads", "overview"]);
const GONE = [...WORKING].filter((n) => !LISTED.has(n) && !WORDS.has(n));
const gone = new RegExp(`(?<![\\w.$/-])(${GONE.join("|")})(?![\\w(-])`, "g");
// Plain words: only where the sentence is about a tool
const word = new RegExp(`\`(${[...WORDS].join("|")})\`|\\b(${[...WORDS].join("|")}) (?:tool\\b|action\\b|\\{)`, "g");
const actionsOf = new Map(listed.filter((t) => SURFACE.some((l) => l.name === t.name && by(l))).map((t) => [t.name, (t.inputSchema as any).properties[by(SURFACE.find((l) => l.name === t.name)!)!].enum as string[]]));
const ACTIONS = new Set([...actionsOf.values()].flat());

function unlistedIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(gone)) {
    // "setupEmail removeDomain", "walletSettings topUp, autoRecharge, limits", "action "autoRecharge""
    if (ACTIONS.has(m[1])) {
      const before = text.slice(Math.max(0, m.index - 160), m.index);
      const last = [...before.matchAll(/[a-z]+[A-Z]\w*|\bteam\b/g)].map((x) => x[0]).filter((x) => actionsOf.has(x)).pop();
      if (last && actionsOf.get(last)!.includes(m[1])) continue;
    }
    out.push(`${m[1]}: ...${text.slice(Math.max(0, m.index - 50), m.index + m[1].length + 30).replace(/\s+/g, " ")}...`);
  }
  for (const m of text.matchAll(word)) out.push(`${m[1] ?? m[2]}: ...${text.slice(Math.max(0, m.index - 50), m.index + 40).replace(/\s+/g, " ")}...`);
  return out;
}

const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 24 }).split("\n");
/** Where a tool that isn't listed names itself or its neighbours, and code
 *  kept as it was */
const OWN = [/^src\/mcp\/tool-surface\.ts$/, /^src\/capabilities\/hosting\/(app-runtime\.ts|runtimes\/)/];

await test("no text names a tool that isn't listed: the server's texts, skills, pages, panels, the plugin, the evals", () => {
  const found: string[] = [];
  for (const f of tracked) {
    if (OWN.some((o) => o.test(f))) continue;
    if (/^src\/.*\.tsx?$/.test(f)) {
      const sf = ts.createSourceFile(f, readFileSync(join(ROOT, f), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node) => {
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) {
          const text = (n as ts.LiteralLikeNode).text;
          // (a name alone is code: a table's key, a comparison)
          if (/\s/.test(text.trim())) for (const x of unlistedIn(text)) found.push(`${f}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${x}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    } else if (/^(skills\/|public\/|(?:src\/mcp\/)?mcp-apps\/|store\/|scripts\/evals\/.*\.json$|blog\/|README\.md$|plugins?\/)/.test(f) && /\.(md|html|json|txt|js|xml|yml)$/.test(f)) {
      const text = readFileSync(join(ROOT, f), "utf8");
      for (const x of unlistedIn(text)) found.push(`${f} ${x}`);
    }
  }
  assert.deepEqual(found, []);
});

await test("the panels (MCP apps) call only listed tools", () => {
  const dir = join(ROOT, "src/mcp/mcp-apps");
  const called = new Set<string>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".html"))) {
    const html = readFileSync(join(dir, f), "utf8");
    for (const m of html.matchAll(/callTool\(\s*"(\w+)"|"tools\/call",\s*\{\s*name:\s*"(\w+)"/g)) {
      const n = m[1] ?? m[2];
      called.add(n);
      assert.ok(LISTED.has(n), `${f} calls ${n}, which isn't listed`);
    }
  }
  for (const n of ["companyOverview", "listApprovals", "decideApproval", "deleteCompany"]) assert.ok(called.has(n), `a panel calls ${n}`);
});

await test("the tools' own texts name listed tools, and actions those tools have", () => {
  const text = listed.map((t) => `${t.name}: ${t.description} ${JSON.stringify(t.inputSchema)}`);
  for (const t of text) {
    const own = actionsOf.get(t.slice(0, t.indexOf(":"))) ?? [];
    assert.deepEqual(unlistedIn(t).filter((x) => !own.includes(x.slice(0, x.indexOf(":")))), [], t.slice(0, 40));
    for (const [name, has] of actionsOf) for (const m of t.matchAll(new RegExp(`\\b${name} ([a-z]+[A-Z]\\w*)`, "g"))) assert.ok(has.includes(m[1]) || LISTED.has(m[1]), `"${m[0]}" in ${t.slice(0, 40)}`);
  }
});

await test("Claude: no text offers to connect Bluesky with an app password (mcp-claude.ts)", () => {
  const as = listed.map((t) => forClaude(t));
  const social = as.find((t) => t.name === "connectSocial")!;
  assert.doesNotMatch(social.description, /bluesky/i);
  assert.doesNotMatch(JSON.stringify(social.inputSchema.properties!.networks), /bluesky/i);
  for (const t of as) assert.doesNotMatch(JSON.stringify(t), /app password/i, t.name);
  // disconnect and inbox still take an account connected before
  assert.match(JSON.stringify(social.inputSchema.properties!.network), /bluesky/);
  assert.ok(claudeHides("connectSocial", { network: "bluesky" }));
  assert.ok(!claudeHides("connectSocial", { network: "bluesky", inbox: true }) && !claudeHides("connectSocial", { network: "x" }) && !claudeHides("disconnectSocial", { network: "bluesky" }));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
