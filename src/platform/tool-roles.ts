// The permission matrix (members.ts says who may do what): the least role
// each tool call needs. Only /mcp reads it (mcp.ts), so it is in the
// Worker's second part (app-part-test.ts), apart from members.ts.
import { whose } from "../capabilities/social/personal";
import type { Role } from "./members";

/** "self": the caller's own account (listCompanies, billing, the wallet,
 *  connections), no company role; a company it names must be theirs (the
 *  account tools check). Every other tool: the least role on the company
 *  it works on. */
export type Need = Role | "self";

export const TOOL_ROLES: Record<string, Need> = {
  // The caller's own account (mcp-account.ts). activateCompany and
  // deleteCompany take only companies the caller owns; members checks its
  // actions itself
  listCompanies: "self",
  switchCompany: "self",
  createCompany: "self",
  activateCompany: "self",
  billing: "self",
  listConnections: "self",
  revokeConnection: "self",
  connectionToken: "self",
  deleteCompany: "self",
  exportAccount: "self",
  confirmAction: "self",
  listInvites: "self",
  deleteAccount: "self",
  wallet: "self",
  topUpLink: "self",
  setWalletCap: "self",
  autoRecharge: "self",
  members: "member",
  // The domains of companies the caller owns; an admin only their DNS records (mcp-domains.ts)
  domains: "self",
  // Only between companies the caller owns (mcp-move.ts)
  move: "self",
  // The caller's own intro, whatever company they work on
  founderIntro: "self",
  saveFounderIntro: "self",
  // The daily ideas, only of companies the caller owns (ideas/)
  dailyIdeas: "self",
  sendIdeas: "self",
  startIdea: "self",
  setDailyIdeas: "self",
  // Reads
  whoami: "member",
  readFile: "member",
  listApps: "member",
  appLogs: "member",
  appEmailLog: "member",
  appUsage: "member",
  appScriptRuns: "member",
  queryAppDb: "member",
  testApp: "member",
  testAppWrite: "member",
  // The app's own allowed() decides what the person may do there
  callApp: "member",
  // (another company's app: owners and admins only, app-call.ts)
  useApp: "member",
  screenshotPage: "member",
  getAnalytics: "member",
  shareLinks: "member",
  listTasks: "member",
  listCards: "member",
  repoHistory: "member",
  repoCloneLink: "member",
  stripeStatus: "member",
  stripeEvents: "member",
  stripeRead: "member",
  listSecrets: "member",
  listTrash: "member",
  listRepos: "member",
  domainSteps: "member",
  domainProbe: "member",
  checkDomain: "member",
  mailDomainStatus: "member",
  listMailRoutes: "member",
  listFiles: "member",
  fileLink: "member",
  listSocialAccounts: "member",
  listPosts: "member",
  // Who liked and reposted an X post (x-engagement.ts): the company's own accounts, or the caller's own
  postEngagement: "member",
  // The social inbox (social/inbox.ts): reading, and an answer that is only a card
  socialInbox: "member",
  replySocial: "member",
  listSubscribers: "member",
  listMail: "member",
  readMail: "member",
  businessFit: "member",
  readSkill: "member",
  overview: "member",
  // connectSocial alone (social-app.ts): its button makes the social link (socialLink's role)
  socialAccountsApp: "admin",
  // The company log (log.ts): what the team meant, did and how it went
  companyLog: "member",
  pendingApprovals: "member",
  // The work
  uploadLink: "member",
  uploadFiles: "member",
  writeFile: "member",
  editFile: "member",
  bash: "member",
  bashWrite: "member",
  // A preview only (deployApp with goLive: admin, toolRole)
  deployApp: "member",
  runAppScript: "member",
  runAppCron: "member",
  importAppData: "member",
  createRepo: "member",
  commitFolder: "member",
  restoreFromRepo: "member",
  importRepo: "member",
  deleteApp: "member",
  deleteDocuments: "member",
  restoreFromTrash: "member",
  copyFile: "member",
  deleteFile: "member",
  stripeTestEvent: "member",
  proposeCard: "member",
  sendMail: "member",
  draftReply: "member",
  draftMail: "member",
  sortMail: "member",
  // Their own calendar, and what others share with the company (capabilities/calendar/calendar-tools.ts)
  calendar: "member",
  changeCalendar: "member",
  markNoReply: "member",
  draftNewsletter: "member",
  sendToList: "member",
  uploadSecretLink: "member",
  // Going live: the live code of an app (its secrets and live Stripe key
  // reach only versions an admin or the owner put live: apps.ts trusted).
  // A member deploys previews; deployApp goLive, production script runs
  // and production imports by toolRole
  promoteApp: "admin",
  rollbackApp: "admin",
  // The company's settings, its name in public, who is in it
  decideCard: "admin",
  deleteSecret: "admin",
  moveSecret: "admin",
  cancelSecretLink: "admin",
  assignDomain: "admin",
  updateCompany: "admin",
  setAppEnabled: "admin",
  // It spends the wallet; raising its limit is the owner's (tools/computer.ts)
  computer: "admin",
  // It spends the wallet (capabilities/research/research.ts)
  research: "admin",
  setupDomain: "admin",
  removeDomain: "admin",
  setupMailDomain: "admin",
  testMailDomain: "admin",
  removeMailDomain: "admin",
  setMailRoute: "admin",
  removeMailRoute: "admin",
  setReplyCopy: "admin",
  restoreAppDb: "admin",
  deleteRepo: "admin",
  // Its token can force-push and delete branches
  repoPushLink: "admin",
  // The Public switch on the repo page is the admins' too
  setRepoPublic: "admin",
  deleteSignups: "admin",
  stripeBranding: "admin",
  connectSocial: "admin",
  // The location after a Google sign-in (social-connect.ts): only the founder whose sign-in it was, the owner
  pickSocialAccount: "admin",
  connectUnipile: "admin",
  inviteSocial: "admin",
  // Its businesses are checked in the tool (owned, or named and run as an admin)
  socialLink: "admin",
  disconnectSocial: "admin",
  deletePost: "admin",
  reschedulePost: "admin",
  // Money (stripeWrite and stripeRule: by what the call does, toolRole;
  // these are their least-safe answers)
  setupPayments: "owner",
  stripeWrite: "owner",
  stripeRule: "owner",
  // The posting rule (post-rule.ts): asking for it is the owner's; stopping it an admin's (toolRole)
  postRule: "owner",
  // Phone (phone-tools.ts): the wallet pays, and the paperwork holds the
  // business's and its representative's details; reads by toolRole
  phone: "owner",
  phoneNumber: "owner",
  phoneCompliance: "owner",
  // Ads (ads-tools.ts): the wallet pays; reads by toolRole
  ads: "owner",
  adCampaign: "owner",
  adBalance: "owner"
};

/** updateCompany's context arguments (company-context.ts) and its setup plan (setup-plan.ts) */
const CONTEXT_ARGS = ["oneLiner", "stage", "kpis", "setup", "source"];

/** The least role one call needs: by tool, and for two tools by what it
 *  does (stripeWrite live and stripeRule allow move live money: the owner;
 *  test mode and revoking a rule don't). Unknown: the owner. */
export function toolRole(name: string, args: Record<string, unknown> = {}): Need {
  if (name === "stripeWrite") return args.mode === "test" ? "member" : "owner";
  if (name === "stripeRule") return args.action === "revoke" ? "admin" : "owner";
  if (name === "postRule") return args.action === "revoke" ? "admin" : "owner";
  // A personal account is the person's own to connect (social/personal.ts);
  // the link's page lets a member connect no other (social-connect.ts)
  if (name === "connectSocial" && typeof args.network === "string" && args.inbox === undefined && args.personal !== false && whose(args.network) !== "company") return "member";
  // Live code and live data: admins and the owner (members.ts). A member's
  // deploy is a preview; the live database changes by a script or an
  // import only by an admin's or the owner's hand (a production cron run is
  // the live code an admin put live, so a member may run it)
  if (name === "deployApp" && args.goLive !== undefined && args.goLive !== false) return "admin";
  if (name === "runAppScript" && (args.env ?? "production") !== "preview") return "admin";
  if (name === "importAppData" && args.env === "production") return "admin";
  // Phone: looking is for members; buying, turning on, caps and paperwork the owner's
  if (name === "phone") return args.action === undefined || args.action === "status" || args.action === "whatsapp" || args.action === "templates" ? "member" : "owner";
  if (name === "phoneNumber") return args.action === "search" ? "member" : "owner";
  if (name === "phoneCompliance") return args.action === "requirements" ? "member" : "owner";
  // Ads: looking and drafting are for members, pausing and stopping for admins; proposing, launching and resuming (money) the owner's
  if (name === "ads") return args.action === undefined || args.action === "status" || args.action === "report" ? "member" : args.action === "pause" || args.action === "stop" ? "admin" : "owner";
  if (name === "adCampaign") return args.action === "draft" || args.action === "discard" ? "member" : "owner";
  // The company's details (company-identity.ts) are often the owner's own
  // name, phone and address, and the registrant of domains they buy
  if (name === "updateCompany" && (args.identity !== undefined || args.clearIdentity !== undefined)) return "owner";
  // Account secrets are the owner's own, for every company they own
  // (secrets.ts): setting, deleting, moving them in or out, letting them
  // reach this company
  const account = (v: unknown) => String(v ?? "").trim().toLowerCase() === "account";
  if ((name === "uploadSecretLink" || name === "deleteSecret") && account(args.level)) return "owner";
  // A link that works without signing in (mcp-secret.ts)
  if (name === "uploadSecretLink" && args.open !== undefined && args.open !== false) return "admin";
  if (name === "moveSecret" && (account(args.from) || account(args.to))) return "owner";
  if (name === "updateCompany" && args.accountSecrets !== undefined) return "owner";
  // Whether its email also goes to the owner's own mailbox (email/owner-mail.ts)
  if (name === "updateCompany" && args.forwardMail !== undefined) return "owner";
  // ... and signupMail, a no-op since 24 Dec: no sign-up emails (signup-mail.ts; the parameter stays for the store freeze)
  if (name === "updateCompany" && args.signupMail !== undefined) return "owner";
  // Where the company shows on the caller's own dashboard (company-tree.ts):
  // theirs alone, so any member
  if (name === "updateCompany" && args.parent !== undefined && Object.keys(args).every((k) => k === "parent")) return "member";
  // What the company is, its stage and KPIs (company-context.ts) and its
  // setup plan: knowledge anyone in the team may keep up to date
  if (name === "updateCompany" && Object.keys(args).length && Object.keys(args).every((k) => CONTEXT_ARGS.includes(k))) return "member";
  return Object.prototype.hasOwnProperty.call(TOOL_ROLES, name) ? TOOL_ROLES[name] : "owner";
}
