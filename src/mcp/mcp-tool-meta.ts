// Each tool's title and annotations in tools/list (mcp.ts), for the account
// tools (mcp-account.ts), the app tools (mcp-apps.ts) and the company tools
// (src/tools/). Claude's connector directory and ChatGPT's app directory
// ask for a title and all four hints on every tool; clients use them to
// decide which calls to confirm with the founder.
//
// - readOnlyHint: changes nothing (a read; a download link)
// - destructiveHint: deletes, sends mail, moves money, puts something live,
//   rolls back or overwrites (also when it only proposes or links to that)
// - idempotentHint: calling it again with the same arguments changes
//   nothing more
// - openWorldHint: reaches outside the company's own data: mail, Stripe,
//   DNS, the web, apps live to the public
//
// A tool's own title and annotations win: mcp-apps.ts sets some.
import type { McpToolDef } from "./mcp-tools";

export interface ToolMeta {
  title: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

/** Reads: nothing changes. */
const read = (title: string, openWorld = false): ToolMeta => ({
  title,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld }
});
/** Writes that add or change without loss. */
const write = (title: string, idempotent: boolean, openWorld = false): ToolMeta => ({
  title,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: openWorld }
});
/** Deletes, sends, overwrites, goes live or rolls back. */
const destructive = (title: string, idempotent: boolean, openWorld = false): ToolMeta => ({
  title,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: idempotent, openWorldHint: openWorld }
});

export const TOOL_META: Record<string, ToolMeta> = {
  // The founder's account (mcp-account.ts)
  listCompanies: read("List Companies"),
  switchCompany: write("Switch Company", true),
  createCompany: write("Create Company", false),
  activateCompany: write("Activate Company", true),
  // Makes a Stripe Checkout or portal link
  billing: write("Billing Links", false, true),
  listConnections: read("List Connections"),
  revokeConnection: destructive("Revoke Connection", true),
  connectionToken: write("Connection Token Link", false),
  // The first call only lists and gives a code
  deleteCompany: destructive("Delete Company", false, true),
  // Emails the founder a download link (never to the agent)
  exportAccount: write("Export Account Data", false, true),
  // Only emails the founder a confirm link: the founder deletes
  deleteAccount: destructive("Delete Account", false, true),
  // The usage wallet (wallet-tools.ts): a Checkout link; a lower cap stops
  // apps at once (a raise is a confirm link); auto-recharge charges the
  // saved card
  // Also lowers, pauses or stops the monthly top-up (monthlyTopUp)
  wallet: destructive("Usage Wallet", false, true),
  topUpLink: write("Wallet Top-Up Link", false, true),
  setWalletCap: destructive("Set Wallet Cap", true),
  autoRecharge: destructive("Wallet Auto-Recharge", true, true),
  // What waits for the founder, after their yes in the chat (confirm-in-chat.ts): money too
  confirmAction: destructive("Confirm for the Founder", false, true),
  // (it saves the codes it gives)
  listInvites: write("Invites to Accept", false),
  // The team (mcp-members.ts): invites email people, remove and transfer
  // take access away or give the company away (transfer: a link only)
  members: destructive("Team Members", false, true),
  // Domains bought or moved here (mcp-domains.ts): DNS records, auto-renew
  // (off: the domain ends), moves between companies, transfer out
  domains: destructive("Domains", false, true),
  // One domain, app, repo or the phone to another company of the founder's (mcp-move.ts)
  move: destructive("Move", false, true),
  // Who they are, a few lines they approved (mcp-founder-intro.ts). Saving
  // replaces the earlier ones
  founderIntro: read("About the Founder"),
  saveFounderIntro: destructive("Save About the Founder", true),

  // The daily ideas (platform/ideas/). Email only to the founder's own
  // address: not destructive, so a scheduled run doesn't stop to ask
  dailyIdeas: read("Daily Ideas"),
  sendIdeas: write("Email Daily Ideas", false, true),
  // The founder's own yes or no to these emails: never something to allow once and for all
  setDailyIdeas: destructive("Daily Ideas On or Off", true),
  startIdea: write("Start an Idea", true),

  // MCP apps (mcp-apps.ts): titles are set there; decideCard and stripeRule
  // set all four hints there too
  pendingApprovals: read("Pending Approvals"),
  overview: read("Company Overview"),
  socialAccountsApp: read("Social Accounts to Connect"),
  // Overwrites documents; replace: true moves the folder's to the trash
  uploadFiles: destructive("Upload Files", false),

  // The company (src/tools/)
  whoami: read("Current Company"),
  readFile: read("Read Document"),
  // Overwrites a document (the earlier version goes to the trash); fromUrl
  // and screenshotOf fetch from the web
  writeFile: destructive("Write Document", true, true),
  // As writeFile; twice the same edit can change the text twice
  editFile: destructive("Edit Document", false),
  // The same shell: bash saves nothing, bashWrite does
  bash: read("Look through Files with Bash"),
  bashWrite: destructive("Change Files with Bash", false),
  listSecrets: read("List Secrets"),
  listTasks: read("List Tasks"),

  listApps: read("List Apps"),
  // goLive: true puts it live
  deployApp: destructive("Deploy App", false, true),
  testApp: read("Test App Preview"),
  // Loads the page in a browser (an app's address or any public page)
  screenshotPage: read("Screenshot Page", true),
  // Only the preview, but a form or API call may change its data
  testAppWrite: destructive("Test App Preview (Write)", false),
  // As the founder on the app, live by default: its writes are real
  callApp: destructive("Call App as You", false, true),
  // As callApp on an own app; another company's app may cost credit there
  useApp: destructive("Use an App", false, true),
  // Any command, with the web; a result can replace a file (its earlier version to the trash)
  computer: destructive("Use the Company's Computer", false, true),
  // Reads public pages elsewhere; costs cents, changes nothing (capabilities/research)
  research: read("Research Other Businesses", true),
  // The people's own calendars (capabilities/calendar): a change can cancel an appointment
  calendar: read("Calendar", true),
  changeCalendar: destructive("Change Calendar", false, true),
  promoteApp: destructive("Put App Live", true, true),
  rollbackApp: destructive("Roll Back App", false, true),
  deleteApp: destructive("Delete App", true, true),
  deleteSignups: destructive("Delete Sign-ups", true),
  setAppEnabled: destructive("Turn App On or Off", true, true),
  appLogs: read("Read App Logs"),
  appEmailLog: read("App Email Log"),
  appUsage: read("App Usage and Costs"),
  queryAppDb: read("Query App Database"),
  runAppScript: destructive("Run App Script", false),
  appScriptRuns: read("List App Script Runs"),
  // A card for the founder to restore
  restoreAppDb: destructive("Restore App Database", false),
  // A production run is real: emails go out, data changes
  runAppCron: destructive("Run App Cron", false, true),
  // Replaces keys and objects of the same name
  importAppData: destructive("Import App Data", false, true),

  listMail: read("List Email"),
  readMail: read("Read Email"),
  sendMail: destructive("Send Email", false, true),
  draftReply: write("Draft Email Reply", false),
  draftMail: write("Draft Email", false),
  sortMail: write("Sort Email", true),
  markNoReply: write("Mark Email as No Reply", true),
  proposeCard: write("Add Card for Founder", false),
  listCards: read("List Cards"),

  // DNS lookups on the internet
  checkDomain: read("Check Domain", true),
  domainSteps: read("Domain Setup Steps", true),
  domainProbe: read("Check Domain Now", true),
  setupDomain: write("Connect Domain", true, true),
  removeDomain: destructive("Remove Domain", true, true),
  assignDomain: write("Put App on Subdomain", true, true),
  setupMailDomain: write("Set Up Email Domain", true, true),
  testMailDomain: write("Test Email Domain", false, true),
  mailDomainStatus: read("Email Domain Status", true),
  removeMailDomain: destructive("Remove Email Domain", true, true),
  listMailRoutes: read("List Email Routing Rules"),
  // A forward emails the outside address a confirmation link
  setMailRoute: write("Set Email Routing Rule", true, true),
  removeMailRoute: destructive("Remove Email Routing Rule", true),
  setReplyCopy: write("Copy Replies to Own Mailbox", true),
  getAnalytics: read("Website Analytics"),
  // Only builds links: the founder posts
  shareLinks: read("Share Links"),
  // Only counts what the founder's business needs (business-fit.ts)
  businessFit: read("Business Fit and Other Tools"),
  readSkill: read("Read a Skill"),
  // A new slug changes the website and email addresses; the old ones stop
  updateCompany: destructive("Update Company", true, true),
  // The company log (log.ts): adds and resolves entries; list only reads
  companyLog: write("Company Log", false),

  listRepos: read("List Repos"),
  createRepo: write("Create Repo", false),
  // A public repo's commit is public
  commitFolder: write("Commit Folder", true, true),
  repoHistory: read("Repo History"),
  restoreFromRepo: destructive("Restore Files from Repo", true),
  deleteRepo: destructive("Delete Repo", true, true),
  repoCloneLink: read("Repo Clone Link"),
  // Creates a repo from a repository elsewhere (fetches it)
  importRepo: write("Import Repo", false, true),
  // A write token for git push: it can force-push
  repoPushLink: destructive("Repo Push Link", false),
  // Public: anyone can read and clone the code
  setRepoPublic: destructive("Make Repo Public or Private", true),

  deleteDocuments: destructive("Delete Documents", true),
  listTrash: read("List Trash"),
  restoreFromTrash: write("Restore from Trash", true, true),

  listFiles: read("List Files"),
  fileLink: read("File Download Link"),
  // Into a live app's files too; a file already there goes to the trash
  copyFile: destructive("Copy File", false),
  deleteFile: destructive("Delete File", true),
  // An upload with replace: true removes the files it doesn't hold
  uploadLink: destructive("File Upload Link", false),
  // Adds a secret, or replaces its value
  uploadSecretLink: destructive("Secret Upload Link", false),
  deleteSecret: destructive("Delete Secret", true),
  // Deletes it at from unless copy
  moveSecret: destructive("Move Secret", false),
  cancelSecretLink: destructive("Cancel Secret Link", true),

  // Stripe (read from Stripe now)
  stripeStatus: read("Payments Status", true),
  stripeEvents: read("Stripe Events", true),
  setupPayments: write("Set Up Live Payments", false),
  stripeTestEvent: write("Send Stripe Test Event", false, true),
  // Changes the live Checkout pages and receipts at once
  stripeBranding: destructive("Stripe Branding", true, true),
  // Stripe's API: GET only, and POST or DELETE (a live write waits for the
  // founder's confirm link; test mode and refunds still change Stripe)
  stripeRead: read("Read From Stripe", true),
  stripeWrite: destructive("Write To Stripe", false, true),

  // Social accounts (social.ts): only a link; the founder connects at the network
  connectSocial: write("Connect Social Account", false, true),
  // The location picked after a Google sign-in (social-connect.ts): stores the connection
  pickSocialAccount: write("Pick Social Account", false, true),
  // A link for a colleague: they connect their own account at the network
  inviteSocial: write("Invite Colleague to Social", false, true),
  // One page for whoever sets up the founder's social accounts: they only connect
  socialLink: write("Social Link for a Freelancer", false, true),
  listSocialAccounts: read("List Social Accounts"),
  // Deletes the tokens and revokes them at the network
  disconnectSocial: destructive("Disconnect Social Account", true, true),
  // The posts that went out (social-posts.ts): reading the numbers asks the networks
  listPosts: read("List Posts", true),
  // Who liked and reposted one X post (x-engagement.ts): asks X, stores nothing
  postEngagement: read("Who Liked and Reposted", true),
  deletePost: destructive("Delete Post", true, true),
  reschedulePost: write("Reschedule Post", true),
  // The social inbox (social/inbox.ts): reads what the DO stored; an answer is only a card
  socialInbox: read("Social Inbox"),
  replySocial: write("Answer a Comment or DM", false),

  // The newsletter (newsletter.ts): subscribers' addresses are outside text
  listSubscribers: read("List Subscribers"),
  draftNewsletter: write("Draft Newsletter", false),
  // A test to the founder, or a card: only the founder's approval sends to the list
  sendToList: destructive("Send to List", false, true),

  // Phone (phone-tools.ts): on Twilio, paid from the usage wallet; buying,
  // releasing and closing move money or lose numbers
  phone: destructive("Phone", false, true),
  phoneNumber: destructive("Phone Numbers", false, true),
  phoneCompliance: write("Phone Compliance", false, true),

  // Ads (ads-tools.ts): run on our ad accounts, paid from the wallet;
  // stopping ends a campaign, launching reserves money
  ads: destructive("Ads", false, true),
  adCampaign: destructive("Ad Campaign", false, true),
  adBalance: destructive("Ad Balance", false, true)
};

/** A tool with its title and all four hints (the tool's own win); the
 *  title also as annotations.title (Claude's directory asks for it there). */
export function withToolMeta(tool: McpToolDef): McpToolDef {
  const meta = Object.prototype.hasOwnProperty.call(TOOL_META, tool.name) ? TOOL_META[tool.name] : null;
  const title = tool.title ?? meta?.title;
  const annotations = { ...meta?.annotations, ...tool.annotations };
  return title ? { ...tool, title, annotations: { ...annotations, title } } : { ...tool, annotations };
}

/** Whether a call changes something, for the company's activity (audit.ts:
 *  reads stay in the call log only). A tool without meta here (decideCard,
 *  stripeRule: mcp-apps.ts sets theirs) counts as a change; members only
 *  for its writes. */
export function isAuditedCall(name: string, args: Record<string, unknown> = {}): boolean {
  // No action: list
  if (name === "members") return args.action !== undefined && args.action !== null && args.action !== "list" && args.action !== "activity";
  if (name === "domains") return args.action !== undefined && args.action !== null && args.action !== "list" && args.action !== "dns";
  if (name === "move") return args.dryRun !== true;
  // Their reads (phoneStatus, adsStatus: status, search, report): no change
  if (["phone", "phoneNumber", "phoneCompliance", "ads", "adBalance"].includes(name)) return !["status", "search", "requirements", "report", "whatsapp", "templates"].includes(String(args.action ?? "status"));
  // Only where the caller's own dashboard shows the company
  // (company-tree.ts): nobody else's business, not in the company's activity
  if (name === "updateCompany" && args.parent !== undefined && Object.keys(args).every((k) => k === "parent" || k === "company")) return false;
  if (name === "companyLog") return args.action === "add" || args.action === "resolve";
  const meta = Object.prototype.hasOwnProperty.call(TOOL_META, name) ? TOOL_META[name] : null;
  return !meta?.annotations.readOnlyHint;
}
