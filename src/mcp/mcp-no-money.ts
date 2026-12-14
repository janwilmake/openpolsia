// The connections without our tools about money: ChatGPT's and Muse's. One
// mechanism for both, used by mcp.ts (the list, the calls, the texts) and
// again in the company DO (mcp-tools.ts). What ChatGPT doesn't get and why:
// mcp-chatgpt.ts (a list of hidden tools, unchanged).
//
// Muse (Meta's assistant) sets up no connector with payment accounts or a
// stored balance for its user, only one for the non-payment tools (13
// December 2026). Jan (14 December): Muse does websites without code of
// their own (static pages, forms, sign-up lists), documents and files, and
// email; nothing else. An allowlist (MUSE_TOOLS), not a list of what is out:
// a tool added later is out until it is put here. Where a tool works on
// both a static site and an app with code, only on an app without code
// (CompanyApps.hasCode, checked again inside deploy, test, promote and
// rollback, with no await in between: museCodeRefusal); no address of an
// app with code in its answers (mcp-tools.ts, mcp-apps.ts overview); no
// file in an app with code, and no code written anywhere (muse-files.ts);
// the free plan's daily limits (uploads, email, file storage), so Muse
// never adds paid usage. And no wallet,
// billing, price or Stripe in its instructions, descriptions and answers
// (noMoneyTools, museText, museAnswer).
import { CHATGPT_HIDDEN_TOOLS, chatGptRefusal, isChatGptClient, type ClientHints, type NoMoneyApp } from "./mcp-chatgpt";
import type { Grant } from "./grants";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";

/** Muse's: it registers itself (dynamic registration, client_name "Muse")
 *  with the redirect https://agent.meta.ai/api/hatch/oauth/callback. The host
 *  is the sign (agent.meta.ai now forwards to muse.ai, so that too); a
 *  client named Muse counts too: a wrong match only takes tools away. */
export function isMuseClient(grant: Pick<Grant, "redirect_uris"> & { client_name?: string | null }): boolean {
  if (/muse/i.test(String(grant.client_name ?? ""))) return true;
  try {
    return (JSON.parse(grant.redirect_uris || "[]") as string[]).some((u) => /(^|\.)(meta|muse)\.ai$/.test(new URL(u).hostname));
  } catch {
    return false;
  }
}

/** The app without money tools that a connection is, or null */
export const noMoneyApp = (grant: Pick<Grant, "client_id" | "client_name"> & { redirect_uris?: string | null }, hints: ClientHints = {}): NoMoneyApp | null =>
  isMuseClient(grant) ? "Muse" : isChatGptClient(grant, hints) ? "ChatGPT" : null;

/** What Muse may call, by the name of the tool that runs (after an old
 *  name's alias: mcp.ts toolAlias). Everything else is refused, also a tool
 *  added or renamed later until it is here (mcp-test.ts checks each exists). */
export const MUSE_TOOLS: readonly string[] = [
  // The account and the company: its name and description (MUSE_COMPANY_ARGS)
  "whoami", "overview", "listCompanies", "switchCompany", "createCompany", "updateCompany", "readSkill", "businessFit",
  // Documents and files, outside apps with code and without code
  // (muse-files.ts; restoreFromTrash: not an app or a repo). No shell (bash,
  // bashWrite) and no upload link (uploadLink): Muse has no shell
  "listFiles", "readFile", "writeFile", "editFile", "deleteFile", "deleteDocuments", "copyFile", "uploadFiles", "fileLink", "saveFile", "listTrash", "restoreFromTrash",
  // Websites without code: only an app without code (CompanyApps.hasCode).
  // No screenshotPage: a page of its own could send the browser to an app
  // with code
  "listApps", "deployApp", "testApp", "testAppWrite", "promoteApp", "rollbackApp", "queryAppDb", "getAnalytics", "shareLinks", "listSubscribers",
  // The company's email; the cards are only shown (museCard): the founder
  // approves them elsewhere, so no send past the free plan's limit
  "listMail", "readMail", "sendMail", "draftReply", "markNoReply", "draftNewsletter", "sendToList", "pendingApprovals", "listCards"
];
/** The tools that work on one app (its argument "app", or the website):
 *  on an app without code only */
export const MUSE_APP_TOOLS: readonly string[] = ["deployApp", "testApp", "testAppWrite", "promoteApp", "rollbackApp", "queryAppDb", "getAnalytics", "shareLinks"];
/** updateCompany: the name and description (and the postal address a newsletter needs) */
const MUSE_COMPANY_ARGS = ["name", "description", "postalAddress", "company"];

const HIDDEN: Record<NoMoneyApp, (tool: string) => boolean> = { ChatGPT: (t) => CHATGPT_HIDDEN_TOOLS.includes(t), Muse: (t) => !MUSE_TOOLS.includes(t) };
export const hiddenFor = (app: NoMoneyApp | null | undefined, tool: string): boolean => !!app && HIDDEN[app](tool);

/** The skills that are only about what Muse doesn't do */
export const MUSE_HIDDEN_SKILLS = ["launch", "bookkeeping", "run-ads", "add-phone", "add-booking", "add-meetings", "add-support", "client-work", "setup-routines"];
export const hiddenSkill = (app: NoMoneyApp | null | undefined, skill: string): boolean => app === "Muse" && MUSE_HIDDEN_SKILLS.includes(skill);

/** The refusal of a call for this app, or null: a tool not on Muse's list
 *  (ChatGPT: a hidden one), or an argument Muse doesn't get (updateCompany's
 *  slug, secrets or identity; screenshotPage of any address; a deleted
 *  company back). `tool`: the one that runs. */
export function noMoneyRefusal(app: NoMoneyApp | null | undefined, tool: string, args: Record<string, unknown>, origin: string): string | null {
  if (!app) return null;
  if (app === "ChatGPT") return hiddenFor(app, tool) ? chatGptRefusal(origin) : null;
  const given = (k: string) => args[k] !== undefined && args[k] !== null;
  if (hiddenFor(app, tool)) return museRefusal(origin);
  const path = musePathProblem(tool, args);
  if (path) return path;
  const out =
    (tool === "updateCompany" && Object.keys(args).some((k) => given(k) && !MUSE_COMPANY_ARGS.includes(k))) ||
    (tool === "restoreFromTrash" && /^company:/.test(String(args.id ?? ""))) ||
    // (replace: the folder's other documents go too)
    (tool === "uploadFiles" && args.replace === true);
  return out ? museRefusal(origin) : null;
}
/** The arguments of Muse's tools that name a file, folder, document or
 *  app (the tools trim, strip slashes and decode them in their own ways:
 *  musePathProblem refuses what could be read two ways, museCanonicalArgs
 *  passes one spelling on to both the checks and the tool) */
export const MUSE_PATH_ARGS: Record<string, string[]> = {
  readFile: ["id", "path"],
  writeFile: ["title", "id", "path"],
  editFile: ["title", "id", "path"],
  listFiles: ["folder"],
  fileLink: ["path"],
  copyFile: ["from", "to"],
  deleteFile: ["path"],
  deleteDocuments: ["paths", "ids", "folder"],
  restoreFromTrash: ["id"],
  uploadFiles: ["folder", "path"],
  saveFile: ["folder", "path", "files"],
  deployApp: ["app", "name", "folder"],
  testApp: ["app", "name"],
  testAppWrite: ["app", "name"],
  promoteApp: ["app", "name"],
  rollbackApp: ["app", "name"],
  queryAppDb: ["app", "name"],
  getAnalytics: ["app", "name"],
  shareLinks: ["app", "name"]
};
/** Characters a path of Muse's may not have: controls (NUL too), a
 *  backslash, %-escapes, invisible and direction marks, and look-alikes of
 *  "/" and "." */
const BAD_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\\%\u00ad\u02d9\u0338\u2024\u2027\u2044\u2215\u2216\u29f8\u29f9\u3002\ufe52\ufe68\uff0e\uff0f\uff3c\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/;
/** Why one path-like value can't be taken from Muse, or null */
function pathValueProblem(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return null;
  if (BAD_PATH_CHARS.test(v) || v !== v.normalize("NFC")) return "it has a control character, a backslash, a % or a look-alike of / or .";
  const segs = v.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  if (v.trim() !== v || segs.some((x) => x.trim() !== x)) return "it starts or ends with a space";
  if (v.replace(/^\/+/, "").replace(/\/+$/, "") && segs.some((x) => x === "" || x === "." || x === "..")) return "it has an empty, . or .. part";
  return null;
}
/** A path-like argument Muse sent that the tools could read another way */
export function musePathProblem(tool: string, args: Record<string, unknown>): string | null {
  for (const k of MUSE_PATH_ARGS[tool] ?? []) {
    const v = args[k];
    const values = Array.isArray(v) ? v.map((x) => (x && typeof x === "object" ? (x as { name?: unknown }).name : x)) : [v];
    for (const x of values) {
      const why = pathValueProblem(x);
      if (why) return `Not done in Muse: ${k} ${JSON.stringify(String(x).slice(0, 80))}: ${why}. Write the path plainly, e.g. apps/site/index.html.`;
    }
  }
  return null;
}
/** Muse's path-like arguments in one spelling, the one the checks and the
 *  tool both see: no leading "/" (and no trailing one for a folder) */
export function museCanonicalArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const keys = MUSE_PATH_ARGS[tool];
  if (!keys) return args;
  const one = (k: string, v: unknown) => (typeof v !== "string" ? v : k === "folder" ? v.replace(/^\/+|\/+$/g, "") : v.replace(/^\/+/, ""));
  const out = { ...args };
  for (const k of keys) {
    if (k === "files" || !(k in out)) continue;
    out[k] = Array.isArray(out[k]) ? (out[k] as unknown[]).map((v) => one(k, v)) : one(k, out[k]);
  }
  return out;
}

/** What Muse does, and where the rest is */
const MUSE_DOES = "Muse does websites without code (static pages, forms, sign-up lists), files and email.";
const MUSE_ELSEWHERE = "For the rest (apps with code, payments, phone, ads, domains, secrets, the wallet) use another AI such as Claude, with the same account.";
export const museRefusal = (_origin?: string) => `Not available in Muse. ${MUSE_DOES} ${MUSE_ELSEWHERE}`;
/** An app with code (a worker version as its preview or live): not deployed,
 *  tested, put live, rolled back, read or seen from Muse */
export const museCodeRefusal = (_origin?: string) => `Not available in Muse: this app has code. ${MUSE_DOES} For apps with code use another AI such as Claude, with the same account.`;
/** A file of an app with code, or code (muse-files.ts) */
export const museFilesRefusal = (why: string) => `Not available in Muse: ${why} ${MUSE_DOES} For code use another AI such as Claude, with the same account.`;
/** In place of an address of an app with code, in an answer */
export const MUSE_HIDDEN_ADDRESS = "(an app with code: its address isn't shown in Muse)";

/** The marks of these addresses: as they are, and as a link's parameter
 *  (once or twice percent-encoded, shareLinks' post links), any case */
const addressMarks = (addresses: string[]) =>
  [...new Set(addresses.filter(Boolean).flatMap((m) => [m, encodeURIComponent(m), encodeURIComponent(encodeURIComponent(m))]))]
    .sort((a, b) => b.length - a.length)
    .map((m) => new RegExp(`\\S*${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\S*`, "gi"));
/** Any value without the addresses (the preview tokens and addresses of
 *  apps with code, for Muse: CompanyApps.codeAddresses): each word that has
 *  one becomes MUSE_HIDDEN_ADDRESS. With `allowed` (the preview tokens of
 *  the user's apps without code), every preview address with another token
 *  goes too: an allowlist, whatever company it is of */
export function withoutAddresses<T>(out: T, addresses: string[], allowed?: string[]): T {
  const marks = addressMarks(addresses);
  if (!marks.length && !allowed) return out;
  const ok = new Set((allowed ?? []).map((t) => t.toLowerCase()));
  const previews = (t: string) => (allowed ? t.replace(/\S*--preview-([a-z0-9]+)--\S*/gi, (w, token: string) => (ok.has(token.toLowerCase()) ? w : MUSE_HIDDEN_ADDRESS)) : t);
  const clean = (v: string) => previews(marks.reduce((t, m) => t.replace(m, MUSE_HIDDEN_ADDRESS), v));
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? clean(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" && !(v instanceof Uint8Array) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(out) as T;
}
/** A tool's answer for Muse without those addresses: its texts (a JSON one
 *  value by value) and everything else in it. mcp.ts: every answer */
export function answerWithoutAddresses(answer: McpCallAnswer, addresses: string[], allowed?: string[]): McpCallAnswer {
  if ("unknownTool" in answer || (!addresses.length && !allowed)) return answer;
  const content = answer.content.map((c) => {
    if (c.type !== "text") return c;
    try {
      const v = JSON.parse(c.text);
      if (v && typeof v === "object") {
        const w = withoutAddresses(v, addresses, allowed);
        return JSON.stringify(w) === JSON.stringify(v) ? c : { ...c, text: JSON.stringify(w, null, 1) };
      }
    } catch {
      // plain text
    }
    return { ...c, text: withoutAddresses(c.text, addresses, allowed) };
  });
  // (and the rest: structuredContent, _meta for an MCP app's view)
  const { content: _content, ...rest } = answer;
  return { ...withoutAddresses(rest, addresses, allowed), content } as McpCallAnswer;
}

/** The cards Muse shows (never decides): reply drafts */
export const museCard = (c: { kind?: unknown }): boolean => c.kind === "email_reply";

/** What names money in our own texts */
const MONEY = /wallet|top[- ]?up|tops up|\bbilling\b|stripe|setupPayments|live payments|auto-?recharge|auto-?charge|\b(saved|company's|the) card with\b|card gate|payment (keys|card)|buyUrl|\bbuy\b|\bpaid (plan|account)|\bpaying compan|\bthe plan\b|\b(ad|phone)(Balance|Campaign|Number|Compliance)\b|(?<!-)\bads\b|appUsage|revenue|\bprice\b.*%|monthly budget/i;

/** A text of ours (never the founder's) without the money in it: the
 *  (asides) and the sentences or ;-parts that name it. */
export function museText(text: string): string {
  let t = text;
  for (let was = ""; was !== t; ) (was = t), (t = t.replace(/ ?\([^()]*\)/g, (x) => (MONEY.test(x) ? "" : x)));
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < t.length; i++) {
    depth += t[i] === "(" ? 1 : t[i] === ")" ? -1 : 0;
    if (depth <= 0 && (t[i] === "\n" || (/[.;!?]/.test(t[i]) && /\s/.test(t[i + 1] ?? "") && !/(e\.g|i\.e)$/.test(t.slice(0, i))))) parts.push(t.slice(from, (from = i + 1)));
  }
  const kept: string[] = [];
  for (const p of [...parts, t.slice(from)]) {
    if (!MONEY.test(p)) kept.push(p);
    // A dropped end of a sentence: the part before it ends it
    else if (!/;\s*$/.test(p) && kept.length) kept[kept.length - 1] = kept[kept.length - 1].replace(/;$/, ".");
  }
  return kept.join("").trim();
}

/** Muse's tools/list: only MUSE_TOOLS, without the arguments it doesn't
 *  get and the texts about money. */
const MUSE_ARGS_OUT: Record<string, string[]> = { updateCompany: ["slug", "identity", "clearIdentity", "accountSecrets", "parent"], uploadFiles: ["replace"] };
/** What overview doesn't answer (mcp-apps.ts overview), so not in its output schema */
export const MUSE_OVERVIEW_OUT = ["plan", "revenue", "usage"];
/** Muse's own words for a tool that does less there */
export const MUSE_DESCRIPTIONS: Record<string, string> = {
  deployApp:
    'Deploy the files of a folder (default apps/<app>/; the website is the app "site", folder apps/site/) as a new PREVIEW of a website without code, and return its secret preview URL. ' +
    "index.html and its files: pages, CSS, browser scripts, images. No index.js, index.ts or wrangler main, and no settings for secrets, payments, phone, email or crons: an app with code is refused here. " +
    "Its forms that post to /signup save sign-ups (queryAppDb lists them). The files are copied: later edits need another deploy. Test it with testApp, then promoteApp; goLive: true puts it live at once (small fixes, or after the founder agreed).",
  updateCompany: "Change the company's name, description and/or postal address (every newsletter's footer shows it). Only from what the founder told you.",
  restoreFromTrash: "Undo a deletion: put a file or documents back from the trash, as they were. Use the id from the delete result or listTrash. An app, a repo, a company or a shell command's change: another AI such as Claude."
};
/** Where the money is in the middle of a sentence that stays: our words, and
 *  Muse's (mcp-test.ts checks each is still there) */
export const MUSE_SAYS: Record<string, [string, string][]> = {
  pendingApprovals: [["live Stripe requests and payment rules for apps, ", ""], ["keys to add, Stripe verification, ", "keys to add, "]],
  decideCard: [["allows a kind of payment request for an app, opens Stripe's verification, ", ""], [", except a live Stripe request or a live Stripe rule for an app: approve gives a confirm link for the founder (one use, 15 minutes), and only their click in the browser, signed in, sends the request once or allows the rule.", "."], ["email to customers, post publicly or move real money:", "email to customers or post publicly:"]],
  overview: [[" revenue this month,", ""], [", own domains, this month's usage against the budget, and the plan.", " and own domains."]],
  whoami: [["slug, plan, the", "slug, the"], [" this month's app budget,", ""], [", sign-ups, live payments)", ", sign-ups)"]]
};
export function noMoneyTools(app: NoMoneyApp | null, tools: McpToolDef[]): McpToolDef[] {
  if (!app) return tools;
  const left = tools.filter((t) => !hiddenFor(app, t.name));
  if (app === "ChatGPT") return left;
  return left.map((t) => {
    const says = (text: string) => museText((MUSE_SAYS[t.name] ?? []).reduce((d, [ours, muse]) => d.replace(ours, muse), text));
    const walk = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(walk) : !v || typeof v !== "object" ? v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "description" && typeof x === "string" ? says(x) : walk(x)]));
    const schema = walk(t.inputSchema) as { properties?: Record<string, { enum?: string[] }>; required?: string[] };
    for (const k of MUSE_ARGS_OUT[t.name] ?? []) delete schema.properties?.[k];
    const out = t.outputSchema && (walk(t.outputSchema) as { properties: Record<string, unknown>; required?: string[] });
    if (out && t.name === "overview") {
      for (const k of MUSE_OVERVIEW_OUT) delete out.properties[k];
      out.required = out.required?.filter((k) => !MUSE_OVERVIEW_OUT.includes(k));
    }
    const skills = t.name === "readSkill" ? schema.properties?.skill : null;
    if (skills?.enum) skills.enum = skills.enum.filter((x) => !hiddenSkill(app, x));
    const description = MUSE_DESCRIPTIONS[t.name] ?? says(skills ? t.description.replace(new RegExp(` (${MUSE_HIDDEN_SKILLS.join("|")}),`, "g"), "") : t.description);
    return { ...t, description, inputSchema: schema as Record<string, unknown>, ...(out ? { outputSchema: out } : {}) };
  });
}

/** Fields about money in the answers of tools that stay, at any depth */
const MUSE_FIELDS_OUT: Record<string, string[]> = {
  listCompanies: ["plan"],
  createCompany: ["plan"],
  whoami: ["plan", "appBudget", "domainRenewals", "livePaymentsInNameOf", "livePayments"]
};
/** Fields that hold only our own words, at the top of any tool's answer */
const OUR_WORDS = ["error", "note", "next", "why", "means", "warning", "storage", "blockers"];

/** A tool's answer for Muse. What the founder's own files, email and apps
 *  say stays as it is. */
export function museAnswer(tool: string, answer: McpCallAnswer, origin: string): McpCallAnswer {
  if ("unknownTool" in answer || answer.content[0]?.type !== "text") return answer;
  let v: unknown;
  try {
    v = JSON.parse(answer.content[0].text);
  } catch {
    return answer;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return answer;
  const out = MUSE_FIELDS_OUT[tool] ?? [];
  const walk = (x: unknown): unknown => (Array.isArray(x) ? x.map(walk) : !x || typeof x !== "object" ? x : Object.fromEntries(Object.entries(x).filter(([k]) => !out.includes(k)).map(([k, y]) => [k, walk(y)])));
  const o = (out.length ? walk(v) : v) as Record<string, unknown>;
  for (const k of OUR_WORDS) {
    const ours = (text: unknown) => {
      if (typeof text !== "string" || !MONEY.test(text) || text.startsWith("Not available in Muse")) return text;
      const left = museText(text);
      return left ? `${left} The rest isn't available in Muse: use another AI such as Claude, with the same account.` : `This needs something the founder sets up on our website first: ${origin}.`;
    };
    if (o[k] !== undefined) o[k] = Array.isArray(o[k]) ? (o[k] as unknown[]).map(ours) : ours(o[k]);
  }
  return { ...answer, content: [{ type: "text", text: JSON.stringify(o, null, 1) }, ...answer.content.slice(1)] };
}

/** Muse's instructions, in place of what others get about access, the
 *  account, money, apps and cards (mcp.ts mcpInstructions) */
export const MUSE_LINE = `This connection is Muse's. ${MUSE_DOES} ${MUSE_ELSEWHERE} When the founder asks for one of those, or a tool refuses, say so in one line and go on with the rest.`;
export const MUSE_INSTRUCTIONS = [
  MUSE_LINE,
  "Access: you can read, write, upload and delete the company's files, except an app with code's and code itself (deleted ones stay in the trash 7 days: restoreFromTrash), deploy a website without code (index.html and its files), test it, put it live and roll it back, read its numbers and sign-ups, read and send the company's email (sendMail sends at once, within the free plan's daily limits), and change the company's name and description. Each change you make is recorded in the company's activity, which the founder doesn't read on their own: tell them yourself what you changed.",
  "A website is a folder of documents: apps/site/ for the company's website, apps/<app>/ for another. The flow: writeFile or editFile (uploadFiles shows the founder a drop zone for images), deployApp (a preview), testApp, then promoteApp; rollbackApp puts the previous live version back. A form that posts to /signup saves sign-ups: queryAppDb lists them, getAnalytics counts visitors.",
  "Cards wait for the founder's approval: pendingApprovals shows the reply drafts (draftReply); the founder approves them on our website or with another AI, or you send the reply with sendMail when they say so. A newsletter (sendToList) waits there too. overview shows the company at a glance."
];
