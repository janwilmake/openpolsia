// The company tools an outside agent gets over MCP (mcp.ts, mcp-tools.ts),
// by area: documents.ts, mail.ts, company.ts, and those of apps.ts,
// repos.ts, trash.ts, stripe-tools.ts, mcp-upload.ts, mcp-secret.ts and
// mcp-dashboard.ts. One access level (decision of
// 6 December 2026): the founder is driving the agent, so it acts for the
// founder directly: mail (with the same limits, dry
// run and untrusted markers), the founder's secrets (uploadSecretLink: the
// value comes by a one-time link, never through the chat, see
// mcp-secret.ts; deleteSecret), domains, updateCompany, and Stripe's API
// in test and live mode (stripeRead, and stripeWrite: a live write waits
// for the founder's click on a confirm link, stripe-approval-link.ts; the live
// refund caps still apply). repoCloneLink for the founder only; testApp
// (GET, HEAD) and testAppWrite (POST, PUT, PATCH, DELETE) on previews;
// callApp as the founder on an app (live by default; app-call.ts). Each tool's own plan checks apply (a free company's
// worker apps stay within the free limits). Never here: deciding a card (the MCP has its
// own, mcp-apps.ts), and setting a secret's value in a call.
import { appTools } from "../../capabilities/hosting/apps-tools";
import { liveRuleBlock } from "../../platform/members";
import { repoTools } from "../../capabilities/git/repos";
import { stripeTools, stripeReadTool, stripeWriteTool, type StripeToolsContext } from "../../capabilities/payments/stripe-tools";
import { makeApprovalLink } from "../../capabilities/payments/stripe-approval-link";
import { uploadLinkTool } from "../mcp-upload";
import { mcpDashboardTools, MCP_DASHBOARD_TOOLS } from "../mcp-dashboard";
import { uploadSecretLinkTool } from "../mcp-secret";
import { screenshotPageTool } from "../../capabilities/hosting/app-browser-tool";
import { trashTools } from "../../platform/trash-tools";
import { trashAppFilesFolder } from "../../capabilities/files/app-files-trash";
import { callAppTool, useAppTool } from "../../capabilities/hosting/app-call";
import { socialTools } from "../../capabilities/social/social";
import { socialPostTools } from "../../capabilities/social/social-posts";
import { xEngagementTools } from "../../capabilities/social/x-engagement";
import { teamTools } from "../../capabilities/social/social-team";
import { socialLinkTools } from "../../capabilities/social/social-link";
import { gbpPickTools } from "../../capabilities/social/social-connect";
import { socialInboxTools } from "../../capabilities/social/inbox";
import { newsletterTools } from "../../capabilities/email/newsletter-tools";
import { companyTrash, type ToolContext } from "./context";
import { linkSite } from "../../platform/brand";
import { documentTools } from "./documents";
import { bashTools } from "./bash";
import { computerTool } from "./computer";
import { calendarTool, changeCalendarTool } from "../../capabilities/calendar/calendar-tools";
import { researchTool } from "../../capabilities/research/research";
import { mailTools } from "./mail";
import { cancelSecretLinkTool, companyInfoTools, deleteSecretTool, moveSecretTool, whoamiTool } from "./company";
import { shareLinksTool } from "./share";
import { businessFitTool } from "./fit";
import { readSkillTool } from "./skill";
import { companyLogTool, LOG_TOOL } from "./log";
import { phoneTools } from "../../capabilities/phone/phone-tools";
import { adsTools } from "../../capabilities/ads/ads-tools";

export { companyTrash, type ToolContext } from "./context";

/** The tools an outside agent gets, by name. */
export const MCP_TOOL_NAMES = [
  "whoami",
  "readFile",
  "listApps",
  "appLogs",
  "appEmailLog",
  "appUsage",
  "appScriptRuns",
  "queryAppDb",
  "testApp",
  "testAppWrite",
  "callApp",
  "useApp",
  "computer",
  "research",
  "calendar",
  "changeCalendar",
  "screenshotPage",
  "getAnalytics",
  "shareLinks",
  "businessFit",
  "readSkill",
  "listTasks",
  "listCards",
  "repoHistory",
  "repoCloneLink",
  "stripeStatus",
  "stripeEvents",
  "listSecrets",
  "listTrash",
  "uploadLink",
  "writeFile",
  "editFile",
  "bash",
  "bashWrite",
  "deployApp",
  "promoteApp",
  "rollbackApp",
  "runAppScript",
  "runAppCron",
  "importAppData",
  "createRepo",
  "commitFolder",
  "restoreFromRepo",
  "deleteApp",
  "deleteSignups",
  "deleteDocuments",
  "restoreFromTrash",
  "stripeTestEvent",
  "setupPayments",
  "proposeCard",
  "listMail",
  "readMail",
  "sendMail",
  "draftReply",
  "draftMail",
  "sortMail",
  "markNoReply",
  "uploadSecretLink",
  "deleteSecret",
  "moveSecret",
  "cancelSecretLink",
  "checkDomain",
  "assignDomain",
  "updateCompany",
  LOG_TOOL,
  "stripeRead",
  "stripeWrite",
  "stripeBranding",
  "restoreAppDb",
  "deleteRepo",
  "importRepo",
  "repoPushLink",
  "setRepoPublic",
  ...MCP_DASHBOARD_TOOLS,
  "connectSocial",
  "pickSocialAccount",
  "inviteSocial",
  "socialLink",
  "listSocialAccounts",
  "disconnectSocial",
  "listPosts",
  "postEngagement",
  "deletePost",
  "reschedulePost",
  "socialInbox",
  "replySocial",
  "listSubscribers",
  "draftNewsletter",
  "sendToList",
  "phone",
  "phoneNumber",
  "phoneCompliance",
  "ads",
  "adCampaign",
  "adBalance"
] as const;

/** Every company tool, in the order tools/list shows them. */
export function companyTools(ctx: ToolContext): Record<string, any> {
  const sql = ctx.sql;
  const docs = documentTools(ctx);
  const info = companyInfoTools(ctx);
  // Repo pages in answers: on the site the agent connected to (repos.ts repoPageUrl)
  const repoCtx = { ...ctx, site: linkSite(ctx.mcp?.origin).brand.siteDomain };
  const all: Record<string, any> = {
    // deployApp, testApp, promoteApp, rollbackApp, listApps (see apps.ts)
    ...(ctx.apps
      ? appTools(ctx.apps, () => ctx.companySlug, ctx.onDataChange, () => ctx.runBy || "chat", () => ctx.mcp?.origin, {
          role: () => ctx.mcp?.role,
          who: () => ctx.mcp?.actor,
          ruleBlock: (tool, args) => liveRuleBlock(ctx.db, ctx.companyId, tool, args)
        })
      : {}),
    readFile: docs.readFile,
    writeFile: docs.writeFile,
    editFile: docs.editFile,
    // bash, bashWrite: one shell command over all files (capabilities/shell)
    ...bashTools(ctx),
    listSecrets: info.listSecrets,
    listTasks: info.listTasks,
    // sendMail, readMail, listMail, proposeCard, listCards, draftReply, draftMail, sortMail, markNoReply
    ...mailTools(ctx),
    checkDomain: info.checkDomain,
    assignDomain: info.assignDomain,
    getAnalytics: info.getAnalytics,
    updateCompany: info.updateCompany,
    // Git repos: createRepo, importRepo, commitFolder, repoHistory, restoreFromRepo, repoCloneLink, repoPushLink, setRepoPublic, deleteRepo
    ...repoTools(repoCtx, ctx.onDataChange),
    // The trash: deleteDocuments, listTrash, restoreFromTrash (trash.ts)
    ...trashTools(
      () => companyTrash({ sql, env: ctx.env, companyId: ctx.companyId, apps: ctx.apps, repo: repoCtx, slug: () => ctx.companySlug, transact: ctx.transact }),
      sql,
      ctx.onDataChange,
      () => {},
      { env: ctx.env, companyId: ctx.companyId },
      (folder) => trashAppFilesFolder(ctx, folder, ctx.mcp ? "mcp" : "ai")
    ),
    ...stripeTools({ sql, env: ctx.env, companyId: ctx.companyId, slug: () => ctx.companySlug, apps: ctx.apps, onDataChange: ctx.onDataChange, founderDriving: true })
  };
  const keep: readonly string[] = MCP_TOOL_NAMES;
  // Stripe's API (MCP only): one context, one sender (stripe-tools.ts)
  const stripeApi: StripeToolsContext = {
    sql,
    env: ctx.env,
    companyId: ctx.companyId,
    slug: () => ctx.companySlug,
    apps: ctx.apps,
    onDataChange: ctx.onDataChange,
    approvalLink: (cardId) => makeApprovalLink(ctx.db, { grantId: ctx.mcp?.grantId || "", userId: ctx.mcp?.userId || "", origin: ctx.mcp?.origin || "", companyId: ctx.companyId, cardId }),
    // The confirm link's host, named in the card and the note (brand.ts linkSite)
    linkOrigin: ctx.mcp?.origin
  };
  const out: Record<string, any> = {
    whoami: whoamiTool(ctx),
    ...Object.fromEntries(Object.entries(all).filter(([name]) => keep.includes(name))),
    // The founder, signed in, on one of the company's apps (app-call.ts)
    callApp: callAppTool(ctx),
    // An own app as the founder, or another company's app with Open Access
    // as this company (app-call.ts; /mcp/latest only: unreleased.ts)
    useApp: useAppTool(ctx),
    // The company's own Linux computer (capabilities/computer; /mcp/latest only: unreleased.ts)
    computer: computerTool(ctx),
    // Other businesses from the outside (capabilities/research; /mcp/latest only: unreleased.ts)
    research: researchTool(ctx),
    // The calendars of the people in it (capabilities/calendar; /mcp/latest only: unreleased.ts)
    calendar: calendarTool(ctx),
    changeCalendar: changeCalendarTool(ctx),
    // How a page looks, as an image in the chat (app-browser.ts)
    screenshotPage: screenshotPageTool(ctx),
    // ?ref= links per channel for a launch or a post (share.ts)
    shareLinks: shareLinksTool(ctx),
    // What the platform covers for this business, its gaps, and other MCP
    // servers for them (fit.ts, business-fit.ts)
    businessFit: businessFitTool(ctx),
    // The skills as a tool, for clients that don't load them (skill.ts)
    readSkill: readSkillTool(ctx),
    // What was meant, done and how it turned out (log.ts, company-log.ts)
    [LOG_TOOL]: companyLogTool(ctx),
    uploadLink: uploadLinkTool(ctx),
    uploadSecretLink: uploadSecretLinkTool(ctx),
    deleteSecret: deleteSecretTool(ctx),
    moveSecret: moveSecretTool(ctx),
    cancelSecretLink: cancelSecretLinkTool(ctx),
    stripeRead: stripeReadTool(stripeApi),
    stripeWrite: stripeWriteTool(stripeApi),
    ...mcpDashboardTools(ctx),
    // The founder's social accounts: approved post cards post from them (social.ts)
    ...socialTools(ctx),
    // A colleague's own accounts: their invite link (social-team.ts)
    ...teamTools(ctx),
    // One page for whoever sets up the founder's social accounts (social-link.ts)
    ...socialLinkTools(ctx),
    // Google Business Profile: the location the founder picks in their chat (social-connect.ts)
    ...gbpPickTools(ctx),
    // The posts that went out: list, numbers, delete, reschedule (social-posts.ts)
    ...socialPostTools(ctx),
    ...xEngagementTools(ctx),
    // Comments, mentions and DMs to those accounts; answers only on approval (inbox.ts)
    ...socialInboxTools(ctx),
    // The newsletter: double-opt-in subscribers; only the founder's approval sends (newsletter.ts)
    ...newsletterTools(ctx),
    // Phone on Twilio: the account, numbers and paperwork, billed to the wallet (phone.ts)
    ...phoneTools(ctx),
    // Paid ads on our ad accounts, paid from the wallet; each campaign approved by the founder's click (ads.ts)
    ...adsTools(ctx)
  };
  // A customer's clone link gives code to someone else: only the
  // founder's here
  if (out.repoCloneLink) {
    const t = out.repoCloneLink;
    out.repoCloneLink = {
      ...t,
      description:
        'A read-only copy for the founder: a public repo\'s clone address, or its page where they click Clone (for: always "founder"). You never get a link with a token.',
      execute: async (input: { for?: string }, opts: unknown) =>
        input?.for === "founder"
          ? t.execute(input, opts)
          : { error: `It works only for "founder" here: a link for a customer isn't made over this connection. The founder clones it and shares a copy, or, when the founder wants the code public, manageRepo visibility.` }
    };
  }
  return out;
}

/** The names of the tools, for the checks. Builds the tools without
 *  running any. */
export function toolNames(): string[] {
  const ctx = {
    sql: { exec: () => [] },
    db: {} as D1Database,
    companyId: "c",
    companySlug: "s",
    companyName: "n",
    resendApiKey: "",
    apps: {} as ToolContext["apps"],
    mcp: { grantId: "", origin: "" }
  } as ToolContext;
  return Object.keys(companyTools(ctx)).sort();
}
