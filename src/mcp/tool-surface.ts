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
  /** The argument that says which action (default "action") */
  by?: string;
  /** The action without one */
  first?: string;
  /** No such argument: the action follows from the others */
  pick?: (a: Args) => string;
  acts: Record<string, Act>;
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
export const UNLISTED: readonly string[] = ["switchCompany", "activateCompany", "listTasks", "sendWeeklyUpdate", "setRoutineTrigger", "listRoutineTriggers", "deleteRoutineTrigger", "testRoutineTrigger"];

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
    intro: "Invite someone to the company's team (a colleague, a business partner), change or remove their access, or hand the company over to its new owner.",
    acts: Object.fromEntries(["invite", "revoke", "remove", "role", "transfer", "cancelTransfer"].map((action) => [action, { tool: "members", set: { action }, out: ["did", "done", "before"], ...(action === "cancelTransfer" ? {} : { needs: ["email", ...(action === "role" ? ["role"] : [])] }) }])),
    rules: ["members", "rules"],
    args: { email: "The person's email" }
  },
  {
    name: "account",
    title: "Account: Access, Export, Delete",
    intro: "Disconnect an AI assistant from the founder's account, make an API token to connect another tool, download all their data, or delete their account.",
    acts: { disconnect: { tool: "revokeConnection" }, token: { tool: "connectionToken" }, export: { tool: "exportAccount" }, delete: { tool: "deleteAccount" } }
  },

  // ---------- What waits for the founder ----------
  {
    name: "listApprovals",
    title: "Approvals",
    intro: "",
    pick: (a) => (yes(a.decided) ? "decided" : "waiting"),
    acts: { waiting: { tool: "pendingApprovals" }, decided: { tool: "pendingApprovals", also: "listCards" } },
    extra: { decided: { decided: { type: "boolean", description: "true: also what the founder approved or rejected before (the 20 newest, with their answer)" } } }
  },
  { name: "requestApproval", title: "Ask for Approval", intro: "", ...one("proposeCard") },
  {
    name: "decideApproval",
    title: "Approve or Reject",
    intro: "Approve or reject one thing that waits for the founder (listApprovals), or stop an app from moving live money on its own.",
    by: "decision",
    acts: {
      ...Object.fromEntries(["approve", "reject", "edit"].map((decision) => [decision, { tool: "decideCard", set: { decision } }])),
      stopAllowing: { tool: "stripeRule", set: { action: "revoke" } },
      allowAgain: { tool: "stripeRule", set: { action: "allow" } }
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
    args: { app: APP, limit: "How many, newest first", id: "emails: one email's id, for that email in full (with its body for a preview email)" }
  },
  {
    name: "changeAppData",
    title: "Change App Data",
    intro: "Fix or change data in an app's database with a script, put the database back after a script broke it, or remove people from a site's sign-ups or waitlist.",
    acts: { script: { tool: "runAppScript" }, undoScript: { tool: "restoreAppDb" }, deleteSignups: { tool: "deleteSignups" } },
    args: { app: APP, env: "Live (production) or preview" }
  },
  { name: "useAppAsFounder", title: "Use an App as the Founder", intro: "", ...one("callApp") },
  {
    name: "promoteApp",
    title: "Put an App Live",
    intro: "Put the website or an app live: its current preview, or the previous live version back when the live one is broken.",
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
    args: { id: "One email's id (from the list), for that email in full" }
  },

  // ---------- Files and code ----------
  {
    name: "listFiles",
    title: "List Files and Trash",
    intro: "",
    pick: (a) => (yes(a.trash) ? "trash" : given(a.path) ? "link" : "files"),
    acts: { files: { tool: "listFiles" }, trash: { tool: "listTrash" }, link: { tool: "fileLink" } },
    extra: { trash: { trash: { type: "boolean", description: "true: what is in the trash instead" } } },
    args: { skip: "trash: how many of the newest to leave out, for older ones", path: "One file, for a download link to it instead" }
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
    intro: "List the company's code repositories (Git repos), see the history of changes in one, or get a link to download its source code.",
    first: "list",
    acts: { list: { tool: "listRepos" }, history: { tool: "repoHistory" }, clone: { tool: "repoCloneLink" } }
  },
  {
    name: "createRepo",
    title: "Create or Import a Repo",
    intro: "",
    pick: (a) => (given(a.url) || given(a.bundle) ? "import" : "new"),
    acts: { new: { tool: "createRepo" }, import: { tool: "importRepo" } },
    args: { name: "Short repo name, e.g. 'booking-app' (letters, digits, dashes; max 25)", folder: "Document folder it mirrors, e.g. 'apps/booking' (empty: all files); of an import, where manageRepo restoreFiles writes its files (default repos/<name>)" }
  },
  {
    name: "manageRepo",
    title: "Manage a Repo",
    intro: "Undo changes to files from a repo's history, make its code public (open source) or private, or delete the repository.",
    acts: { restoreFiles: { tool: "restoreFromRepo" }, visibility: { tool: "setRepoPublic" }, delete: { tool: "deleteRepo" } }
  },

  // ---------- Domains and email addresses ----------
  {
    name: "domainStatus",
    title: "Domain Status and Prices",
    intro: "See why a domain isn't working, which DNS records to add, whether a domain name is still available and what it costs, and when the founder's domains expire.",
    first: "check",
    acts: {
      check: { tool: "checkDomain", only: ["app", "env"], reads: true },
      steps: { tool: "domainSteps" },
      price: { tool: "checkDomain", only: ["domain", "years"], rename: { domain: "name" }, needs: ["domain"], reads: true },
      list: { tool: "domains", set: { action: "list" }, only: [], reads: true },
      records: { tool: "domains", set: { action: "dns" }, only: ["domain"], needs: ["domain"], part: "dns", reads: true }
    },
    args: { domain: "e.g. example.com; steps: leave out when the company has one domain", app: "check: the app (default the website)" }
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
      hostname: "address: the full address, e.g. shop.example.com (*.example.com for the catch-all); remove: www.example.com, example.com or *.example.com",
      env: "production (the live app, default) or preview. connect: the app's preview on exactly the subdomain in domain, e.g. test.example.com (not example.com or www); www, bare, preview, wildcard and email don't count then"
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
    intro: "Set up a business email address on the company's own domain, such as info@example.com, forward an address to Gmail or another mailbox, or stop it.",
    acts: {
      domain: { tool: "setupMailDomain" },
      address: { tool: "setMailRoute", rename: { goesTo: "action" } },
      replyCopy: { tool: "setReplyCopy" },
      removeAddress: { tool: "removeMailRoute" },
      removeDomain: { tool: "removeMailDomain" }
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
    intro: "Take real payments on the website and in apps (credit cards and more, with Stripe), and put the company's logo and name on the checkout page and receipts.",
    first: "verify",
    acts: { verify: { tool: "setupPayments" }, branding: { tool: "stripeBranding" } }
  },
  { name: "wallet", title: "Wallet and Credit", intro: "", pick: () => "it", acts: { it: { tool: "wallet", only: [], part: "status", reads: true } } },
  {
    name: "walletSettings",
    title: "Credit, Card and Spending Limits",
    intro: "Add credit for the founder, set a spending limit or a monthly top-up, charge their card automatically when it runs out, or open their invoices and credit card.",
    acts: {
      topUp: { tool: "topUpLink" },
      monthlyTopUp: { tool: "wallet", only: ["step", "amount"], rename: { step: "monthlyTopUp" }, needs: ["step"] },
      autoRecharge: { tool: "autoRecharge" },
      limits: { tool: "setWalletCap" },
      billing: { tool: "billing", set: { action: "portal" }, only: [] }
    },
    args: { amount: "USD. topUp, autoRecharge: what is paid; monthlyTopUp: a month (propose, lower); limits: the most for company's apps a month", step: "monthlyTopUp: what to do with it", company: "limits: the company amount is for (slug or id)" }
  },

  // ---------- Social, phone, ads ----------
  {
    name: "socialMedia",
    title: "Social Media Accounts and Posts",
    intro: "See which social media accounts are connected, how posts did (likes, views, comments), and make links to share a launch.",
    acts: { accounts: { tool: "listSocialAccounts" }, posts: { tool: "listPosts" }, shareLinks: { tool: "shareLinks" } }
  },
  {
    name: "connectSocial",
    title: "Connect Social Accounts",
    intro: "Connect a social media account (LinkedIn, Instagram, Facebook, X, TikTok and more), let a colleague connect theirs, or disconnect one.",
    first: "connect",
    acts: { connect: { tool: "connectSocial" }, invite: { tool: "inviteSocial" }, disconnect: { tool: "disconnectSocial" } },
    args: {
      network:
        "linkedin (the founder's own profile), linkedin_page (a LinkedIn company page the founder administers), x, bluesky, mastodon (any server), tiktok, threads, instagram (a professional account; its posts need an image or video), facebook (a Page the founder manages), youtube (the founder's channel: videos), reddit (the founder's account: posts in a subreddit they name), pinterest (a board: Pins with an image), telegram (a channel, through the founder's bot) or discord (a channel's webhook). disconnect: the founder's own account there"
    }
  },
  {
    name: "changePost",
    title: "Reschedule or Delete a Post",
    intro: "Post something later or earlier than planned, or delete a published post (a tweet, a LinkedIn or Facebook post).",
    acts: { reschedule: { tool: "reschedulePost" }, delete: { tool: "deletePost" } },
    args: { card: "The post's id (socialMedia posts)" }
  },
  {
    name: "phoneStatus",
    title: "Phone Status and Numbers for Sale",
    intro: "See the company's phone numbers and what its phone costs, which business phone numbers are for sale, and which documents a country asks for.",
    first: "status",
    acts: {
      status: { tool: "phone", set: { action: "status" }, only: [], reads: true },
      search: { tool: "phoneNumber", set: { action: "search" }, only: ["country", "type", "areaCode", "contains"], reads: true },
      requirements: { tool: "phoneCompliance", set: { action: "requirements" }, only: ["country", "type"], reads: true },
      paperwork: { tool: "phoneCompliance", set: { action: "status" }, only: [], part: "status", reads: true }
    },
    args: { country: "Two letters, e.g. NL (search: default US)", type: "The kind of number (search: default local; national: requirements only)" }
  },
  {
    name: "setupPhone",
    title: "Set Up the Phone",
    intro: "Turn on a business phone for the company, choose which app takes its calls and texts, cap what it spends a day, and file the paperwork a number needs.",
    acts: {
      on: { tool: "phone", set: { action: "on" }, only: [] },
      cap: { tool: "phone", set: { action: "cap" }, only: ["dailyCapUsd"], needs: ["dailyCapUsd"] },
      rotate: { tool: "phone", set: { action: "rotate" }, only: [] },
      assign: { tool: "phoneNumber", set: { action: "assign" }, only: ["number", "app"], needs: ["number"] },
      ...Object.fromEntries(["address", "document", "bundle", "profile", "shaken", "a2p", "campaign", "submit", "remove"].map((action) => [action, { tool: "phoneCompliance", set: { action } }]))
    },
    rules: ["phoneCompliance", "rules"],
    args: { app: 'assign: the app (its live version has "phone" in openpolsia.json); leave out for none', number: "assign: the number, like +14155550123" }
  },
  {
    name: "buyPhoneNumber",
    title: "Buy or Release a Phone Number",
    intro: "Get a business phone number for the company, give one back, or close its phone for good.",
    acts: {
      buy: { tool: "phoneNumber", set: { action: "buy" }, only: ["number", "country", "type", "app", "addressSid", "bundleSid"], needs: ["number"] },
      release: { tool: "phoneNumber", set: { action: "release" }, only: ["number"], needs: ["number"] },
      close: { tool: "phone", set: { action: "close" }, only: ["confirm"], needs: ["confirm"] }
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
    intro: "Advertise the business: make an ad campaign (Google ads, Facebook and Instagram ads, Snapchat ads) for the founder's approval, and pause, resume or stop one.",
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
    acts: { move: { tool: "moveSecret" }, delete: { tool: "deleteSecret" } },
    args: { name: "The secret's name, e.g. OPENAI_API_KEY", app: 'move: the app, where from or to is just "app"; delete: for level "app"' }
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

/** May this connection make such a call? (mcp.ts: a trial, a build; what
 *  ChatGPT doesn't get isn't in the list it gives) */
type Allows = (tool: string, args: Args) => boolean;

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
    const acts = Object.entries(l.acts).filter(([, a]) => defs.has(a.tool) && (!a.also || defs.has(a.also)) && allows(a.tool, a.set ?? {}));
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
  if (by) properties[by] = { type: "string", enum: acts.map(([k]) => k), ...(l.first && acts.some(([k]) => k === l.first) ? { description: `Default ${l.first}` } : {}) };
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
  const description = [
    l.intro,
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
    title: l.title,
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
 *  tool has the same name and the call has no action of its own. */
export function resolveCall(asked: string, sent: Args, working: McpToolDef[]): Resolved {
  const asIs = { name: asked, args: sent, shown: asked };
  const l = BY_NAME.get(asked);
  if (!l) return asIs;
  const old = working.some((t) => t.name === asked);
  const by = byOf(l);
  const key = by ? (given(sent[by]) ? String(sent[by]) : (l.first ?? "")) : l.pick!(sent);
  if (!has(l.acts, key)) {
    // adBalance status, billing portal: the old form of a tool with that name
    if (old) return asIs;
    // Under a tool of ours and without the arguments: the log masks by tool
    const acts = Object.entries(l.acts).filter(([, a]) => working.some((t) => t.name === a.tool));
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
