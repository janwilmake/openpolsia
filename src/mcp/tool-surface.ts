// The tools an AI sees (tools/list), and how a call to one reaches the code.
//
// Many listed tools are a few older ones behind an action: setupDomain has
// connect, address, remove and the DNS records. This file is only that thin
// layer. mcp.ts turns a call into the tool that does the work and its own
// arguments (resolveCall) before anything else happens, so every rule of
// that tool holds per action: roles (members.ts), what ChatGPT, a trial or
// a build doesn't get, confirm links, limits, the activity and the logs all
// go by the tool that does the work, under the name it always had.
//
// Those names still answer a call, with their old arguments: for open chats,
// routines and skills with an older list. They are just not listed
// (OLD_NAMES says what each is now; UNLISTED: gone from the list, nothing
// in their place). Texts name only listed tools, "setupDomain address" for a
// tool and its action: scripts/tool-search-test.ts finds any other.
//
// A listed tool's text is put together from the working tools' own
// descriptions (so a rule is written once, next to its code, and what a
// connection doesn't get goes with it). A working tool whose description
// covers more actions has it in parts: "[addRecord] ...".
//
// Reading and changing are never in one listed tool: a founder's "Always
// allow" counts for all of it (the test checks it). What deletes, buys or
// can't be undone stays apart from what they do every day.
import { argsHelp, type ArgsSchema } from "./arg-help";
import { ARG_ALIASES, type McpCallAnswer, type McpToolDef } from "./mcp-tools";
import { TOOL_META } from "./mcp-tool-meta";

type Args = Record<string, unknown>;
type Prop = { type?: unknown; enum?: unknown[]; description?: string; default?: unknown; minimum?: number; maximum?: number; maxItems?: number; maxLength?: number } & Args;

interface Act {
  /** The tool that does the work */
  tool: string;
  /** Arguments this action always has */
  set?: Args;
  /** Only these of its arguments (listed names) */
  only?: string[];
  /** Not these of its arguments */
  out?: string[];
  /** Listed name of an argument, to the working tool's name for it */
  rename?: Record<string, string>;
  /** Arguments it needs besides the ones the tool's schema requires */
  needs?: string[];
  /** The part of the tool's description about it (default: the action's
   *  name, or all of it when it has no parts) */
  part?: string;
  /** A second tool that only reads: its answer comes behind this one's */
  also?: string;
  /** It only reads, though its tool also changes things */
  reads?: true;
  /** It changes things (buys), though its tool mostly reads */
  changes?: true;
}

interface Listed {
  name: string;
  title: string;
  /** What it is for, first: the words a founder uses */
  intro: string;
  /** What it is when a connection doesn't get that action (ChatGPT) */
  without?: { act: string; title: string; intro: string };
  /** The argument that says which action (default "action") */
  by?: string;
  /** The action without one */
  first?: string;
  /** The action for a call with no argument but company (connectSocial: its panel) */
  bare?: string;
  /** No such argument: the action follows from the others */
  pick?: (a: Args) => string;
  acts: Record<string, Act>;
  /** An action that became a listed tool of its own: a call to it (an old
   *  chat, a routine) goes there */
  moved?: Record<string, string>;
  /** Rules after the actions: a part of a working tool's description */
  rules?: [tool: string, part: string];
  /** Arguments only this layer reads (for pick), by the action they are for */
  extra?: Record<string, Record<string, Prop>>;
  /** Descriptions of arguments that differ between the actions */
  args?: Record<string, string>;
}

const has = (o: object | undefined, k: string): boolean => !!o && Object.prototype.hasOwnProperty.call(o, k);
/** A flag, also as text (arg-help.ts textBooleans) */
const yes = (v: unknown): boolean => v === true || v === "true";
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** Tools that left the list with nothing in their place. switchCompany:
 *  every tool takes company. */
export const UNLISTED: readonly string[] = ["switchCompany", "activateCompany", "listTasks"];

const one = (tool: string): Pick<Listed, "pick" | "acts"> => ({ pick: () => "it", acts: { it: { tool } } });
const APP = 'App name ("site" is the website)';

export const SURFACE: readonly Listed[] = [
  // ---------- The company and the founder ----------
  {
    name: "whoami",
    title: "Current Company and Founder",
    intro: "",
    pick: (a) => (yes(a.founder) ? "founder" : "company"),
    acts: { company: { tool: "whoami" }, founder: { tool: "founderIntro" } },
    extra: { founder: { founder: { type: "boolean", description: "true: only who the founder is, or whether to ask them now and the one question" } } }
  },
  { name: "companyOverview", title: "Company Overview", intro: "", ...one("overview") },
  { name: "moveToCompany", title: "Move to Another Company", intro: "", ...one("move") },
  {
    name: "saveProfile",
    title: "Save About the Founder",
    intro: "Remember who the founder is and what they do, or stop (or restart) their daily ideas emails.",
    acts: { about: { tool: "saveFounderIntro" }, dailyIdeas: { tool: "setDailyIdeas" } }
  },
  {
    name: "team",
    title: "Team and Activity",
    intro: "See who is in the company's team, who changed what, and which companies the founder is invited to.",
    first: "people",
    acts: {
      people: { tool: "members", set: { action: "list" }, only: ["company"], part: "list", reads: true },
      activity: { tool: "members", set: { action: "activity" }, only: ["company", "email", "did", "done", "before"], reads: true },
      invites: { tool: "listInvites", reads: true }
    },
    args: { email: "activity: only this person's" }
  },
  {
    name: "manageTeam",
    title: "Invite and Manage the Team",
    intro: "Invite someone to the company's team, change or remove their access, or hand the company over to a new owner.",
    acts: {
      ...Object.fromEntries(["invite", "revoke", "remove", "role", "transfer", "cancelTransfer"].map((action) => [action, { tool: "members", set: { action }, out: ["did", "done", "before", "claudeOrganisation", "domain", "several"], ...(action === "cancelTransfer" ? {} : { needs: ["email", ...(action === "role" ? ["role"] : [])] }) }])),
      // An invite without an email address (invite-link.ts)
      inviteLink: { tool: "members", set: { action: "inviteLink" }, only: ["company", "why", "task", "several"] },
      // Only while the tool has them (EMA_FROM: mcp-members.ts withAutoConnect)
      autoConnect: { tool: "members", set: { action: "autoConnect" }, only: ["company", "claudeOrganisation", "domain"], needs: ["claudeOrganisation", "domain"] },
      autoConnectOff: { tool: "members", set: { action: "autoConnectOff" }, only: ["company", "claudeOrganisation", "domain"] },
      letBackIn: { tool: "members", set: { action: "letBackIn" }, only: ["company", "email"], needs: ["email"] }
    },
    rules: ["members", "rules"],
    args: { email: "The person's email; revoke: also an open link's id" }
  },
  {
    name: "account",
    title: "Account: Access, Export, Delete",
    intro: "Disconnect an AI assistant, make an API token for another tool, download all the founder's data, or delete their account.",
    without: { act: "token", title: "Account: Access, Export, Delete", intro: "Disconnect an AI assistant, email the founder all their data, or delete their account." },
    acts: { disconnect: { tool: "revokeConnection" }, token: { tool: "connectionToken" }, export: { tool: "exportAccount" }, delete: { tool: "deleteAccount" } }
  },

  // ---------- What waits for the founder ----------
  {
    name: "listApprovals",
    title: "Approvals",
    intro: "",
    pick: (a) => (yes(a.decided) ? "decided" : "waiting"),
    acts: { waiting: { tool: "pendingApprovals" }, decided: { tool: "pendingApprovals", also: "listCards" } },
    extra: { decided: { decided: { type: "boolean", description: "true: also the 20 newest decided ones, with the answer" } } }
  },
  { name: "requestApproval", title: "Ask for Approval", intro: "", ...one("proposeCard") },
  {
    name: "decideApproval",
    title: "Approve or Reject",
    intro: "Approve or reject one thing that waits for the founder (listApprovals), stop an app from moving live money on its own, or ask for or stop the founder's posting rule (you approving your own posts).",
    by: "decision",
    acts: {
      ...Object.fromEntries(["approve", "reject", "edit"].map((decision) => [decision, { tool: "decideCard", set: { decision } }])),
      stopAllowing: { tool: "stripeRule", set: { action: "revoke" } },
      allowAgain: { tool: "stripeRule", set: { action: "allow" } },
      postingRule: { tool: "postRule", set: { action: "allow" } },
      stopPostingRule: { tool: "postRule", set: { action: "revoke" }, only: ["company"] }
    },
    rules: ["decideCard", "rules"]
  },

  // ---------- Apps ----------
  {
    name: "appLogs",
    title: "App Logs, Emails and Webhooks",
    intro: "See why an app or the website is down or gives an error, whether its emails (order confirmations, receipts) arrived, and whether a payment webhook failed.",
    by: "show",
    first: "log",
    acts: { log: { tool: "appLogs" }, emails: { tool: "appEmailLog" }, scriptRuns: { tool: "appScriptRuns" }, webhooks: { tool: "stripeEvents" } },
    args: { app: APP, limit: "How many, newest first", id: "emails: one email in full" }
  },
  {
    name: "changeAppData",
    title: "Change App Data",
    intro: "Fix or change data in an app's database with a script, put the database back after a script broke it, or remove people from a site's sign-ups or waitlist.",
    acts: { script: { tool: "runAppScript" }, undoScript: { tool: "restoreAppDb" }, deleteSignups: { tool: "deleteSignups" } },
    args: { app: APP, env: "Live (production) or preview" }
  },
  { name: "useAppAsFounder", title: "Use an App as the Founder", intro: "", ...one("callApp") },
  // (/mcp/latest only: unreleased.ts; there useAppAsFounder isn't listed, a call to it still answers)
  { name: "useApp", title: "Use an App", intro: "", ...one("useApp") },
  // (/mcp/latest only: unreleased.ts)
  { name: "computer", title: "Use the Company's Computer", intro: "", ...one("computer") },
  // (/mcp/latest only: unreleased.ts)
  { name: "research", title: "Research Other Businesses", intro: "", ...one("research") },
  // (/mcp/latest only: unreleased.ts)
  { name: "calendar", title: "Calendar", intro: "", ...one("calendar") },
  { name: "changeCalendar", title: "Change Calendar", intro: "", ...one("changeCalendar") },
  {
    name: "promoteApp",
    title: "Put an App Live",
    intro: "Put the website or an app live, or the previous version back when the live one is broken.",
    pick: (a) => (yes(a.back) ? "back" : "preview"),
    acts: { preview: { tool: "promoteApp" }, back: { tool: "rollbackApp" } },
    extra: { back: { back: { type: "boolean", description: "true: put the previous live version back instead (a rollback)" } } }
  },
  {
    name: "testAppWrite",
    title: "Test a Form or Webhook",
    intro: "",
    pick: (a) => (given(a.type) || given(a.eventId) || yes(a.synthetic) ? "stripeEvent" : "request"),
    acts: { request: { tool: "testAppWrite" }, stripeEvent: { tool: "stripeTestEvent" } },
    args: { app: APP }
  },
  {
    name: "listMail",
    title: "Read Email",
    intro: "Read the company's email: the inbox, the customer emails waiting for a reply, or one email in full.",
    pick: (a) => (given(a.id) ? "one" : "list"),
    acts: { list: { tool: "listMail" }, one: { tool: "readMail" } },
    args: { id: "One email's id, or its first 8 characters (how a founder's message names one): that email in full" }
  },

  // ---------- Files and code ----------
  {
    name: "listFiles",
    title: "List Files and Trash",
    intro: "",
    pick: (a) => (yes(a.trash) ? "trash" : given(a.path) ? "link" : "files"),
    acts: { files: { tool: "listFiles" }, trash: { tool: "listTrash" }, link: { tool: "fileLink" } },
    extra: { trash: { trash: { type: "boolean", description: "true: what is in the trash instead" } } },
    args: { skip: "trash: how many of the newest to leave out", path: "One file: a download link to it" }
  },
  {
    name: "deleteFile",
    title: "Delete Files",
    intro: "",
    pick: (a) => (given(a.path) || !["paths", "ids", "folder"].some((k) => given(a[k])) ? "one" : "many"),
    acts: { one: { tool: "deleteFile" }, many: { tool: "deleteDocuments" } }
  },
  {
    name: "listRepos",
    title: "Code Repos and History",
    intro: "See the company's code repos (Git), the history of one, or how to download its code.",
    first: "list",
    acts: { list: { tool: "listRepos" }, history: { tool: "repoHistory" }, clone: { tool: "repoCloneLink" } }
  },
  {
    name: "createRepo",
    title: "Create or Import a Repo",
    intro: "",
    pick: (a) => (given(a.url) || given(a.bundle) ? "import" : "new"),
    acts: { new: { tool: "createRepo" }, import: { tool: "importRepo" } },
    args: { name: "Short repo name, e.g. 'booking-app' (letters, digits, dashes; max 25)", folder: "Folder it mirrors, e.g. 'apps/booking' (empty: all); an import's: where manageRepo restoreFiles writes (default repos/<name>)" }
  },
  {
    name: "manageRepo",
    title: "Manage a Repo",
    intro: "Undo changes to files from a repo's history, make its code public (open source) or private, or delete the repository.",
    acts: { restoreFiles: { tool: "restoreFromRepo" }, visibility: { tool: "setRepoPublic" }, delete: { tool: "deleteRepo" } }
  },

  // ---------- Domains and email addresses ----------
  // The domain steps view (MCP app, domain-app.ts) is this tool's alone: a
  // host shows a tool's view on every answer of it, and only these carry steps
  { name: "domainSteps", title: "Domain Progress", intro: "See how far a domain is: what is done, what is still loading and what waits on the founder.", ...one("domainSteps") },
  {
    name: "domainStatus",
    title: "Domain Status and Prices",
    intro: "See why a domain isn't working, which DNS records to add, whether a name is free and its price, and when the founder's domains end.",
    first: "check",
    moved: { steps: "domainSteps" },
    acts: {
      check: { tool: "checkDomain", only: ["app", "env"], reads: true },
      price: { tool: "checkDomain", only: ["domain", "years"], rename: { domain: "name" }, needs: ["domain"], reads: true },
      list: { tool: "domains", set: { action: "list" }, only: [], reads: true },
      records: { tool: "domains", set: { action: "dns" }, only: ["domain"], needs: ["domain"], part: "dns", reads: true },
      probe: { tool: "domainProbe", needs: ["domain"] }
    },
    args: { domain: "e.g. example.com", app: "check: the app (default the website)" }
  },
  {
    name: "setupDomain",
    title: "Connect a Domain",
    intro: "Connect the founder's own domain to the website or an app, put an app on a subdomain, disconnect an address, or change DNS records.",
    first: "connect",
    acts: {
      connect: { tool: "setupDomain" },
      address: { tool: "assignDomain" },
      remove: { tool: "removeDomain" },
      addRecord: { tool: "domains", set: { action: "addRecord" }, only: ["domain", "type", "name", "content", "priority", "proxied"], needs: ["domain", "type", "name", "content"] },
      updateRecord: { tool: "domains", set: { action: "updateRecord" }, only: ["domain", "id", "type", "name", "content", "priority", "proxied"], needs: ["domain", "id"] },
      deleteRecord: { tool: "domains", set: { action: "deleteRecord" }, only: ["domain", "id"], needs: ["domain", "id"] }
    },
    rules: ["domains", "records"],
    args: {
      app: APP,
      domain: "e.g. example.com; connect: or shop.example.com for an app",
      hostname: "address: e.g. shop.example.com (*.example.com: the catch-all); remove: www.example.com, example.com or *.example.com",
      env: "production (default) or preview. connect: the preview on exactly the subdomain in domain, nothing else"
    }
  },
  {
    name: "buyDomain",
    title: "Buy or Renew a Domain",
    intro: "Buy a domain name for the founder, turn its auto-renew on or off, or transfer it to another registrar.",
    acts: {
      buy: { tool: "checkDomain", set: { buy: true }, only: ["domain", "years"], rename: { domain: "name" }, needs: ["domain"], changes: true },
      autoRenew: { tool: "domains", set: { action: "autoRenew" }, only: ["domain", "on"], needs: ["domain", "on"] },
      transferOut: { tool: "domains", set: { action: "transferOut" }, only: ["domain"], needs: ["domain"] }
    },
    args: { domain: "e.g. mybakery.com", years: "buy: how many years (default 1)" }
  },
  {
    name: "emailSetupStatus",
    title: "Email Address Status",
    intro: "See whether email on the company's own domain works (verified, or why it lands in spam), and where emails to each address go.",
    first: "domains",
    acts: { domains: { tool: "mailDomainStatus" }, addresses: { tool: "listMailRoutes" } },
    args: { domain: "One domain, e.g. example.com; leave out for all" }
  },
  {
    name: "setupEmail",
    title: "Set Up Email Addresses",
    intro: "Set up a business email address on the company's own domain, such as info@example.com, forward an address to Gmail or another mailbox, give it to an app, or stop it.",
    acts: {
      domain: { tool: "setupMailDomain" },
      address: { tool: "setMailRoute", rename: { goesTo: "action" } },
      replyCopy: { tool: "setReplyCopy" },
      removeAddress: { tool: "removeMailRoute" },
      removeDomain: { tool: "removeMailDomain" },
      test: { tool: "testMailDomain" }
    },
    args: {
      domain: "e.g. example.com",
      address: 'sales@example.com (replyCopy: in full), or just sales; "*": every address without a rule',
      goesTo: "address: where its mail goes"
    }
  },
  {
    name: "sendNewsletter",
    title: "Write and Send a Newsletter",
    intro: "Write a newsletter, an email to all subscribers, send the founder a test of it, and send it once they approve.",
    acts: {
      draft: { tool: "draftNewsletter" },
      test: { tool: "sendToList", set: { test: true }, only: ["id"] },
      send: { tool: "sendToList", only: ["id"] },
      stop: { tool: "sendToList", set: { stop: true }, only: ["id"] }
    },
    args: { id: "The newsletter; draft: the one to change" }
  },

  // ---------- Money ----------
  {
    name: "setupPayments",
    title: "Set Up Payments",
    intro: "Take real payments on the website and in apps (Stripe), and put the company's name and logo on checkout pages and receipts.",
    first: "verify",
    acts: { verify: { tool: "setupPayments" }, branding: { tool: "stripeBranding" } }
  },
  { name: "wallet", title: "Wallet and Credit", intro: "", pick: () => "it", acts: { it: { tool: "wallet", only: [], part: "status", reads: true } } },
  {
    name: "walletSettings",
    title: "Credit, Card and Spending Limits",
    intro: "Add credit, set a monthly top-up, auto-recharge or spending limits, or open the founder's invoices and card.",
    acts: {
      topUp: { tool: "topUpLink" },
      monthlyTopUp: { tool: "wallet", only: ["step", "amount"], rename: { step: "monthlyTopUp" }, needs: ["step"] },
      autoRecharge: { tool: "autoRecharge" },
      limits: { tool: "setWalletCap" },
      billing: { tool: "billing", set: { action: "portal" }, only: [] }
    },
    args: { amount: "USD: what is paid (topUp, autoRecharge), or a month (monthlyTopUp; limits: for company's apps)", step: "monthlyTopUp: what to do", company: "limits: the company amount is for (slug or id)" }
  },

  // ---------- Social, phone, ads ----------
  {
    name: "socialMedia",
    title: "Social Media Accounts and Posts",
    intro: "See which social media accounts are connected, how posts did, who liked and reposted a post on X, and make links to share a launch.",
    acts: { accounts: { tool: "listSocialAccounts" }, posts: { tool: "listPosts" }, engagement: { tool: "postEngagement" }, shareLinks: { tool: "shareLinks" } }
  },
  {
    name: "connectSocial",
    title: "Connect Social Accounts",
    intro: "Show the founder which social media accounts to connect or create, connect one, their own or the company's (LinkedIn, Instagram, Facebook, X, TikTok and more), let a colleague connect theirs, give a freelancer one link to connect the accounts of the founder's businesses, or disconnect one. Every connection is through the network's official API.",
    first: "connect",
    bare: "show",
    // show first: its view (MCP app) is the listed tool's; it counts as a change, as its button makes the social link
    acts: { show: { tool: "socialAccountsApp", changes: true }, connect: { tool: "connectSocial" }, pick: { tool: "pickSocialAccount" }, invite: { tool: "inviteSocial" }, link: { tool: "socialLink" }, disconnect: { tool: "disconnectSocial" } },
    args: {
      network: "linkedin: the founder's profile; linkedin_page: a company page; instagram: a professional account; facebook: a Page. disconnect: the company's account there, else the founder's own"
    }
  },
  // Comments, mentions and DMs (social/inbox.ts): reading apart from answering
  { name: "socialInbox", title: "Social Inbox", intro: "", ...one("socialInbox") },
  { name: "replySocial", title: "Answer a Comment or DM", intro: "", ...one("replySocial") },
  {
    name: "connectUnipile",
    title: "Connect Own Login (Unipile)",
    intro: "",
    ...one("connectUnipile")
  },
  {
    name: "changePost",
    title: "Reschedule or Delete a Post",
    intro: "Post something later or earlier than planned, or delete a published post (a tweet, a LinkedIn or Facebook post), through the network's official API.",
    acts: { reschedule: { tool: "reschedulePost" }, delete: { tool: "deletePost" } },
    args: { card: "The post's id (socialMedia posts)" }
  },
  {
    name: "phoneStatus",
    title: "Phone Status and Numbers for Sale",
    intro: "See the company's phone numbers and what its phone costs, which business phone numbers are for sale, which documents a country asks for, and its WhatsApp Business number and templates.",
    first: "status",
    acts: {
      status: { tool: "phone", set: { action: "status" }, only: [], reads: true },
      search: { tool: "phoneNumber", set: { action: "search" }, only: ["country", "type", "areaCode", "contains"], reads: true },
      requirements: { tool: "phoneCompliance", set: { action: "requirements" }, only: ["country", "type"], reads: true },
      paperwork: { tool: "phoneCompliance", set: { action: "status" }, only: [], part: "status", reads: true },
      whatsapp: { tool: "phone", set: { action: "whatsapp" }, only: [], reads: true },
      templates: { tool: "phone", set: { action: "templates" }, only: [], reads: true }
    },
    args: { country: "Two letters, e.g. NL (search: default US)", type: "The kind of number (search: default local; national: requirements only)" }
  },
  {
    name: "setupPhone",
    title: "Set Up the Phone",
    intro: "Turn on a business phone for the company, choose which app takes its calls and texts, cap what it spends a day, file the paperwork a number needs, and make WhatsApp message templates.",
    acts: {
      on: { tool: "phone", set: { action: "on" }, only: [] },
      cap: { tool: "phone", set: { action: "cap" }, only: ["dailyCapUsd"], needs: ["dailyCapUsd"] },
      rotate: { tool: "phone", set: { action: "rotate" }, only: [] },
      whatsapp: { tool: "phone", set: { action: "whatsappRegister" }, only: [], part: "whatsappRegister" },
      template: { tool: "phone", set: { action: "template" }, only: ["template"], needs: ["template"] },
      assign: { tool: "phoneNumber", set: { action: "assign" }, only: ["number", "app"], needs: ["number"] },
      name: { tool: "phoneNumber", set: { action: "name" }, only: ["number", "numberName"], needs: ["number", "numberName"] },
      ...Object.fromEntries(["address", "document", "bundle", "profile", "shaken", "a2p", "campaign", "submit", "remove"].map((action) => [action, { tool: "phoneCompliance", set: { action } }]))
    },
    rules: ["phoneCompliance", "rules"],
    args: { app: 'assign: the app taking its calls ("phone" in its openpolsia.json)', number: "assign, name: like +14155550123" }
  },
  {
    name: "buyPhoneNumber",
    title: "Buy or Release a Phone Number",
    intro: "Get a business phone number for the company, give one back, take WhatsApp off it, or close its phone for good.",
    acts: {
      buy: { tool: "phoneNumber", set: { action: "buy" }, only: ["number", "numberName", "country", "type", "app", "addressSid", "bundleSid"], needs: ["number"] },
      release: { tool: "phoneNumber", set: { action: "release" }, only: ["number"], needs: ["number"] },
      close: { tool: "phone", set: { action: "close" }, only: ["confirm"], needs: ["confirm"] },
      closeWhatsApp: { tool: "phone", set: { action: "whatsappOff" }, only: ["confirm"], needs: ["confirm"], part: "whatsappOff" }
    },
    args: { number: "The number, like +14155550123 (phoneStatus search lists what is for sale)" }
  },
  {
    name: "adsStatus",
    title: "Ads: Results and Balance",
    intro: "See how the company's ads on Google, Facebook and Instagram perform, what they cost, and how much money for ads is left.",
    first: "status",
    acts: {
      status: { tool: "ads", set: { action: "status" }, only: [], reads: true },
      report: { tool: "ads", set: { action: "report" }, only: ["campaign", "month"], reads: true },
      balance: { tool: "adBalance", set: { action: "status" }, only: [], part: "status", reads: true }
    },
    args: { campaign: "report: one campaign's id (adc_...); leave out for all" }
  },
  {
    name: "adCampaign",
    title: "Advertise: Campaigns",
    intro: "Advertise the business: an ad campaign on Google, Facebook, Instagram or Snapchat for the founder's approval, and pause, resume or stop one.",
    without: { act: "launch", title: "Pause or Stop Ads", intro: "Pause or stop one of the company's ad campaigns on Google, Facebook, Instagram or Snapchat." },
    acts: {
      ...Object.fromEntries(["draft", "propose", "launch", "discard"].map((action) => [action, { tool: "adCampaign", set: { action }, ...(action === "draft" ? {} : { only: ["campaign"], needs: ["campaign"] }) }])),
      ...Object.fromEntries(["pause", "resume", "stop"].map((action) => [action, { tool: "ads", set: { action }, only: ["campaign"], needs: ["campaign"] }]))
    },
    rules: ["adCampaign", "rules"],
    args: { campaign: "The campaign's id (adc_...); draft: to change one" }
  },
  {
    name: "adBalance",
    title: "Money for Ads",
    intro: "Add money for ads, or get what is unused back.",
    acts: {
      topup: { tool: "adBalance", set: { action: "topup" }, only: ["amountUsd", "method"], needs: ["amountUsd"] },
      refund: { tool: "adBalance", set: { action: "refund" }, only: [] },
      end: { tool: "adBalance", set: { action: "end" }, only: ["confirm"], needs: ["confirm"] },
      business: { tool: "adBalance", set: { action: "business" }, only: ["registrationNumber", "vatNumber"] },
      verify: { tool: "adBalance", set: { action: "verify" }, only: [] }
    },
    rules: ["adBalance", "rules"]
  },
  {
    name: "manageSecret",
    title: "Move or Delete a Secret",
    intro: "Use the same API key (secret) in all the founder's companies or in one app, or delete an old API key.",
    acts: { move: { tool: "moveSecret" }, delete: { tool: "deleteSecret" }, cancelLink: { tool: "cancelSecretLink" } },
    args: { name: "e.g. OPENAI_API_KEY", app: 'move: when from or to is "app"; delete: for level "app"' }
  }
];

const BY_NAME = new Map(SURFACE.map((l) => [l.name, l]));
const byOf = (l: Listed): string | null => (l.pick ? null : (l.by ?? "action"));
/** How texts name a listed tool with one action: "setupDomain address" */
const shown = (l: Listed, act: string): string => (byOf(l) ? `${l.name} ${act}` : l.name);

/** A working tool's name, to what an AI sees now: every listed tool and
 *  action it became. */
export const OLD_NAMES: ReadonlyMap<string, string[]> = (() => {
  const m = new Map<string, string[]>();
  for (const l of SURFACE)
    for (const [key, act] of Object.entries(l.acts))
      for (const tool of [act.also ?? act.tool]) if (tool !== l.name && !m.get(tool)?.includes(shown(l, key))) m.set(tool, [...(m.get(tool) ?? []), shown(l, key)]);
  return m;
})();

/** A change in the company's activity, as its tool is called now (kept
 *  under the working tool's name). One that became more: the tool's name. */
export function shownAction(action: string): string {
  if (BY_NAME.has(action)) return action;
  // (only changes are in the activity)
  const now = SURFACE.flatMap((l) => Object.entries(l.acts).filter(([, a]) => a.tool === action && !a.reads).map(([key]) => shown(l, key)));
  if (now.length < 2) return now[0] ?? action;
  return [...new Set(now.map((n) => n.split(" ")[0]))].join(" or ");
}
/** The working tools a name stands for ("setupDomain", "setupDomain
 *  address" or an old one), for a search in the activity. */
export function workingTools(name: string): string[] {
  const [tool, act] = name.trim().split(/\s+/);
  const l = BY_NAME.get(tool);
  if (!l) return [name.trim()];
  return [...new Set(act && has(l.acts, act) ? [l.acts[act].tool] : Object.values(l.acts).map((a) => a.tool))];
}

// ---------- The list ----------

/** A working tool's description, or the part of it about one action. */
const PART = /(?:^|\n)\[([A-Za-z0-9]+)\] /;
export function partOf(description: string, part: string): string | null {
  const pieces = description.split(PART);
  for (let i = 1; i < pieces.length; i += 2) if (pieces[i] === part) return pieces[i + 1].trim();
  return null;
}

/** The arguments an action takes: listed name, the working tool's schema. */
function argsOf(act: Act, def: McpToolDef): Record<string, Prop> {
  const props = ((def.inputSchema as ArgsSchema).properties ?? {}) as Record<string, Prop>;
  const listedName = (k: string) => Object.entries(act.rename ?? {}).find(([, v]) => v === k)?.[0] ?? k;
  const out: Record<string, Prop> = {};
  for (const [k, v] of Object.entries(props)) {
    const name = listedName(k);
    if (has(act.set, k) || act.out?.includes(name)) continue;
    // company is every company tool's (mcp.ts withCompanyArg)
    if (act.only && !act.only.includes(name) && !(k === "company" && !ownCompany(act.tool))) continue;
    out[name] = v;
  }
  return out;
}
/** Account tools whose company argument is a thing of their own. */
const ownCompany = (tool: string): boolean => ["members", "domains", "setWalletCap", "switchCompany", "deleteCompany"].includes(tool);
const needsOf = (act: Act, def: McpToolDef): string[] => {
  const takes = argsOf(act, def);
  const listedName = (k: string) => Object.entries(act.rename ?? {}).find(([, v]) => v === k)?.[0] ?? k;
  return [...new Set([...((def.inputSchema as ArgsSchema).required ?? []).map(listedName).filter((k) => has(takes, k)), ...(act.needs ?? [])])];
};

const plain = (p: Prop): string => JSON.stringify({ ...p, description: undefined, default: undefined, enum: undefined, minimum: undefined, maximum: undefined, maxItems: undefined, maxLength: undefined });
/** One argument of more actions: every value any of them takes. */
function joined(uses: { act: string; prop: Prop }[], text?: string): Prop {
  const [first, ...rest] = uses.map((u) => u.prop);
  const out: Prop = { ...first };
  for (const p of rest) {
    if (plain(p) !== plain(out)) throw new Error(`two kinds of one argument: ${plain(p)} and ${plain(out)}`);
    out.enum = out.enum && p.enum ? [...new Set([...out.enum, ...p.enum])] : undefined;
    for (const [k, pick] of [["minimum", Math.min], ["maximum", Math.max], ["maxItems", Math.max], ["maxLength", Math.max]] as const) out[k] = out[k] !== undefined && p[k] !== undefined ? pick(out[k] as number, p[k] as number) : undefined;
    if (JSON.stringify(p.default) !== JSON.stringify(out.default)) out.default = undefined;
  }
  const texts = new Map<string, string[]>();
  for (const u of uses) if (u.prop.description) texts.set(u.prop.description, [...(texts.get(u.prop.description) ?? []), u.act]);
  const description = text ?? (texts.size <= 1 ? [...texts.keys()][0] : [...texts].map(([t, acts]) => `${acts.join(", ")}: ${t}`).join(". "));
  return Object.fromEntries(Object.entries({ ...out, ...(description ? { description } : {}) }).filter(([, v]) => v !== undefined));
}

/** The working tool has this action now (one behind a switch isn't in its
 *  schema while that is off). */
const offers = (act: Act, def: McpToolDef | undefined): boolean => {
  const actions = ((def?.inputSchema as ArgsSchema | undefined)?.properties as Record<string, Prop> | undefined)?.action?.enum;
  return !!def && (!act.set || typeof act.set.action !== "string" || !actions || actions.includes(act.set.action));
};

/** May this connection make such a call? (mcp.ts: a trial, a build; what
 *  ChatGPT doesn't get isn't in the list it gives) */
type Allows = (tool: string, args: Args, listed: { name: string; args: Args }) => boolean;

/** tools/list: the working tools (as mcp.ts has them for this connection)
 *  as the tools an AI sees. An action whose tool isn't there, or that the
 *  connection may not use, isn't listed; a tool without actions left neither. */
export function listedTools(working: McpToolDef[], allows: Allows = () => true): McpToolDef[] {
  const defs = new Map(working.map((t) => [t.name, t]));
  const used = new Set(SURFACE.flatMap((l) => Object.values(l.acts).flatMap((a) => (a.also ? [a.tool, a.also] : [a.tool]))));
  const done = new Set<string>();
  const out: McpToolDef[] = [];
  const add = (l: Listed) => {
    if (done.has(l.name)) return;
    done.add(l.name);
    const by = byOf(l);
    // listed: the call as an AI makes it (the action's key; editions.ts hidesListed)
    const acts = Object.entries(l.acts).filter(([key, a]) => offers(a, defs.get(a.tool)) && (!a.also || defs.has(a.also)) && allows(a.tool, a.set ?? {}, { name: l.name, args: by ? { [by]: key } : {} }));
    if (acts.length) out.push(listed(l, acts, defs));
  };
  for (const t of working) {
    if (UNLISTED.includes(t.name)) continue;
    if (!used.has(t.name)) out.push(t);
    else for (const l of SURFACE) if (Object.values(l.acts).some((a) => a.tool === t.name)) add(l);
  }
  return out;
}

function listed(l: Listed, acts: [string, Act][], defs: Map<string, McpToolDef>): McpToolDef {
  const by = byOf(l);
  const uses = new Map<string, { act: string; prop: Prop }[]>();
  for (const [key, act] of acts) for (const [k, prop] of Object.entries({ ...argsOf(act, defs.get(act.tool)!), ...l.extra?.[key] })) uses.set(k, [...(uses.get(k) ?? []), { act: key, prop }]);
  const company = uses.get("company");
  uses.delete("company");
  const properties: Record<string, Prop> = {};
  if (by) properties[by] = { type: "string", enum: acts.map(([k]) => k), ...(l.first && acts.some(([k]) => k === l.first) ? { description: `Default ${l.first}${l.bare && acts.some(([k]) => k === l.bare) ? `; ${l.bare} when nothing else is given` : ""}` } : {}) };
  for (const [k, u] of uses) {
    try {
      properties[k] = joined(u, l.args?.[k]);
    } catch (e) {
      throw new Error(`${l.name} ${k}: ${String((e as Error).message)}`);
    }
    // The action says which it is: a default would be sent with the others
    if (by && u.length < acts.length) delete properties[k].default;
  }
  if (company) properties.company = joined([company.find((c) => !ownCompany(l.acts[c.act].tool)) ?? company[0]], l.args?.company);
  const needs = acts.map(([, act]) => needsOf(act, defs.get(act.tool)!));
  const required = [...(by && !l.first ? [by] : []), ...needs[0].filter((k) => needs.every((n) => n.includes(k)))];

  // The text: what it is for, then each action with what it needs
  const lines: { keys: string[]; needs: string; text: string }[] = [];
  acts.forEach(([key, act], i) => {
    const d = defs.get(act.tool)!.description;
    const text = PART.test(d) ? (partOf(d, act.part ?? key) ?? "") : d;
    const line = { keys: [key], needs: needs[i].join(", "), text };
    const same = lines.find((x) => x.text === text && x.needs === line.needs);
    if (same) same.keys.push(key);
    else lines.push(line);
  });
  const rules = l.rules && defs.has(l.rules[0]) ? partOf(defs.get(l.rules[0])!.description, l.rules[1]) : null;
  const { title, intro } = l.without && !acts.some(([k]) => k === l.without!.act) ? l.without : l;
  const description = [
    intro,
    ...lines.filter((x) => x.text).map((x) => (by ? `${x.keys.map((k) => `"${k}"`).join(", ")}${x.needs ? ` (${x.needs})` : ""}: ${x.text}` : x.text)),
    rules
  ]
    .filter(Boolean)
    .join("\n");

  const hints = acts.map(([, act]) => (act.reads ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: hintsOf(act.tool, defs).openWorldHint } : act.changes ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } : hintsOf(act.tool, defs)));
  const annotations = {
    readOnlyHint: hints.every((h) => h.readOnlyHint),
    destructiveHint: hints.some((h) => h.destructiveHint),
    idempotentHint: hints.every((h) => h.idempotentHint),
    openWorldHint: hints.some((h) => h.openWorldHint)
  };
  // A view (MCP app) and what it gets: the first action's, its only use
  const { _meta, outputSchema } = defs.get(acts[0][1].tool)!;
  return {
    name: l.name,
    title,
    description,
    inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations,
    ...(outputSchema ? { outputSchema } : {}),
    ...(_meta ? { _meta } : {})
  };
}
const hintsOf = (tool: string, defs: Map<string, McpToolDef>) => ({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true, ...(has(TOOL_META, tool) ? TOOL_META[tool].annotations : {}), ...defs.get(tool)?.annotations });

// ---------- A call ----------

export interface Resolved {
  /** The tool that does the work, and its arguments */
  name: string;
  args: Args;
  /** What the AI called, for answers: "setupDomain address" */
  shown: string;
  /** Its answer goes behind this one's (listApprovals decided) */
  also?: string;
  /** Wrong arguments: the answer, nothing runs */
  error?: string;
}

/** A call as the tool that does the work. A working tool's own name (an old
 *  list, a skill, a routine) goes through as it is, also where a listed
 *  tool has the same name and the call has no action of its own. hidden:
 *  an action this address doesn't have (editions.ts hidesListed): not named. */
export function resolveCall(asked: string, sent: Args, working: McpToolDef[], hidden: (listed: string, args: Args) => boolean = () => false): Resolved {
  const asIs = { name: asked, args: sent, shown: asked };
  const l = BY_NAME.get(asked);
  if (!l) return asIs;
  const old = working.some((t) => t.name === asked);
  const by = byOf(l);
  const bare = !!l.bare && working.some((t) => t.name === l.acts[l.bare!]?.tool) && Object.entries(sent).every(([k, v]) => k === "company" || !given(v));
  const key = by ? (given(sent[by]) ? String(sent[by]) : bare ? l.bare! : (l.first ?? "")) : l.pick!(sent);
  if (by && has(l.moved, key) && !has(l.acts, key)) return resolveCall(l.moved![key], Object.fromEntries(Object.entries(sent).filter(([k]) => k !== by)), working, hidden);
  if (!has(l.acts, key) || (working.some((t) => t.name === l.acts[key].tool) && !offers(l.acts[key], working.find((t) => t.name === l.acts[key].tool)))) {
    // adBalance status, billing portal: the old form of a tool with that name
    if (old) return asIs;
    // Under a tool of ours and without the arguments: the log masks by tool
    const acts = Object.entries(l.acts).filter(([k, a]) => offers(a, working.find((t) => t.name === a.tool)) && !(by && hidden(asked, { [by]: k })));
    return { name: (acts[0]?.[1] ?? Object.values(l.acts)[0]).tool, args: {}, shown: asked, error: `Invalid arguments for ${asked}: ${by} is one of ${acts.map(([k]) => `"${k}"`).join(", ")}.` };
  }
  const act = l.acts[key];
  if (old && act.tool === asked && by && !given(sent[by])) return asIs;
  const def = working.find((t) => t.name === act.tool);
  // Not for this connection (ChatGPT): mcp.ts refuses it by this name
  if (!def) return { name: act.tool, args: { ...act.set }, shown: shown(l, key) };
  const takes = argsOf(act, def);
  // The old form of a tool with that name: an argument only it takes
  // (wallet monthlyTopUp), so it goes through with all its own rules
  if (old && act.tool === asked) {
    const own = ((def.inputSchema as ArgsSchema).properties ?? {}) as Record<string, Prop>;
    if (Object.keys(sent).some((k) => k !== by && has(own, k) && !has(takes, k))) return asIs;
    // Without an action argument, its own action is the tool as it always
    // was (promoteApp, listMail): its own checks, without the other
    // actions' arguments (empty ones some AIs send) or the switch (back: false)
    if (!by) {
      const others = new Set([...Object.values(l.extra ?? {}).flatMap((x) => Object.keys(x)), ...Object.values(l.acts).flatMap((a) => {
        const d = working.find((t) => t.name === a.tool);
        return a === act || !d ? [] : Object.keys(argsOf(a, d));
      })]);
      return { name: asked, args: Object.fromEntries(Object.entries(sent).filter(([k]) => has(own, k) || !others.has(k))), shown: asked };
    }
  }
  const aliases = has(ARG_ALIASES, act.tool) ? ARG_ALIASES[act.tool] : {};
  const others = Object.values(l.acts).flatMap((a) => {
    const d = working.find((t) => t.name === a.tool);
    return d ? Object.entries(argsOf(a, d)) : [];
  });
  const args: Args = {};
  const other: Args = {};
  for (const [k, v] of Object.entries(sent)) {
    if (k === by || Object.values(l.extra ?? {}).some((x) => has(x, k))) continue;
    if (has(takes, k)) args[act.rename?.[k] ?? k] = v;
    else if (has(aliases, k) && !act.only) args[k] = v;
    // company says which company: nothing to say for a tool of the account
    else if (k === "company") continue;
    // Another action's argument, empty or its default: some AIs fill in every one
    else if (others.some(([o, p]) => o === k && (!given(v) || v === false || v === "false" || v === 0 || v === p.default || (Array.isArray(v) && !v.length)))) continue;
    else other[k] = v;
  }
  const need = needsOf(act, def);
  const missing = need.filter((k) => !given(args[act.rename?.[k] ?? k]) && args[act.rename?.[k] ?? k] !== "" && !Object.entries(aliases).some(([was, now]) => now === k && given(args[was])));
  const name = shown(l, key);
  if (missing.length || Object.keys(other).length) {
    const ours = Object.fromEntries(Object.entries(args).map(([k, v]) => [Object.entries(act.rename ?? {}).find(([, x]) => x === k)?.[0] ?? (has(aliases, k) ? aliases[k] : k), v]));
    return { name: act.tool, args, shown: name, error: argsHelp(name, { properties: takes, required: need } as ArgsSchema, { ...ours, ...other }) };
  }
  return { name: act.tool, args: { ...args, ...act.set }, shown: name, ...(act.also ? { also: act.also } : {}) };
}

/** An answer that names the working tool where the AI called another: what
 *  arg-help.ts and the role checks say ("Invalid arguments for ..."). */
export function shownAnswer(answer: McpCallAnswer, working: string, name: string): McpCallAnswer {
  if (name === working || "unknownTool" in answer || !answer.isError || answer.content[0]?.type !== "text") return answer;
  const text = answer.content[0].text;
  if (!text.includes(`Invalid arguments for ${working}:`) && !text.includes(`${working} failed on our side`)) return answer;
  const now = text.replace(`${working} failed on our side`, `${name} failed on our side`).replace(`Invalid arguments for ${working}:`, `Invalid arguments for ${name}:`).replace(` ${working} takes: `, ` ${name} takes: `).replace(` Call ${working} again with those names.`, ` Call ${name} again with those names.`);
  return { ...answer, content: [{ type: "text", text: now }, ...answer.content.slice(1)] };
}
