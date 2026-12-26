// What an agent trial may do (mcp-trial.ts), in a module of its own with no
// imports: mcp.ts checks it on /mcp, and the company DO checks it again
// (mcp-tools.ts mcpRunTool, caller.trial), so a call that got past one
// still meets the other.

/** The grant's client_id: how mcp.ts knows a trial (no OAuth client row) */
export const TRIAL_CLIENT_ID = "agent-trial";
/** The placeholder users' addresses: .invalid never resolves (RFC 2606),
 *  and mail.ts refuses it */
export const TRIAL_EMAIL_DOMAIN = "trial.invalid";

/** What a trial grant may call: building and testing previews, documents,
 *  files, analytics; nothing that sends, goes live, moves money or reaches
 *  the founder's other accounts. An allowlist: a tool not named here is
 *  locked, also one added later. Arguments: trialArgsProblem. */
export const TRIAL_TOOLS: readonly string[] = [
  // Account (mcp-account.ts): only its own company
  "listCompanies",
  "switchCompany",
  // The company (tools/)
  "whoami",
  "readFile",
  "writeFile",
  "editFile",
  "bash",
  "bashWrite",
  "deleteDocuments",
  "listTrash",
  "restoreFromTrash",
  "updateCompany",
  "listTasks",
  "listCards",
  "listSecrets",
  "getAnalytics",
  "shareLinks",
  "businessFit",
  "readSkill",
  // Apps: previews only (promoteApp, rollbackApp, copyFile and domains
  // locked; deployApp without goLive)
  "listApps",
  "uploadLink",
  "deployApp",
  "testApp",
  "testAppWrite",
  "appLogs",
  "appUsage",
  "appEmailLog",
  "deleteApp",
  "setAppEnabled",
  "listFiles",
  "deleteFile",
  // MCP apps (mcp-apps.ts): the read-only overview
  "overview"
];

/** updateCompany's arguments a trial may change (not the slug: preview
 *  hosts carry it, so a trial can't pick a misleading one) */
export const TRIAL_UPDATE_COMPANY_ARGS = ["name", "description"];

/** Why a trial may not make this call with these arguments, or null when
 *  it may: a tool outside TRIAL_TOOLS, deployApp with goLive (it would put
 *  the version live), updateCompany with anything but name and
 *  description. */
export function trialArgsProblem(name: string, args: unknown): string | null {
  if (!TRIAL_TOOLS.includes(name)) return name;
  const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (name === "deployApp" && a.goLive !== undefined && a.goLive !== false) return "Putting an app live (goLive)";
  if (name === "writeFile" && a.fromUrl !== undefined) return "Saving a file from an address (fromUrl)";
  if (name === "writeFile" && a.screenshotOf !== undefined) return "Saving a screenshot (screenshotOf)";
  if (name === "updateCompany") {
    const other = Object.keys(a).filter((k) => !TRIAL_UPDATE_COMPANY_ARGS.includes(k));
    if (other.some((k) => k === "identity" || k === "clearIdentity")) return "Saving the company's details";
    if (other.includes("postalAddress")) return "Setting the postal address";
    if (other.includes("parent")) return "Putting the company under another one";
    if (other.includes("setup")) return "Saving the company's setup plan";
    if (!other.includes("slug") && other.length && other.every((k) => ["oneLiner", "stage", "kpis", "source"].includes(k))) return "Saving the company's context (one line, stage, KPIs)";
    if (other.length) return "Changing the slug";
  }
  return null;
}
