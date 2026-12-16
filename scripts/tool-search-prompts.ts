// What founders ask, in their own words, and the tool (or tools) that is
// right for it: the questions of scripts/tool-search-test.ts. Written from
// what founders want, before the descriptions were rewritten (December 2026).
//
// A line is [what they say, the right tools]. A tool with more actions has
// its action behind it ("setupDomain address"), so a list of before the
// tools were merged can still be scored (rightNames); a tool that is in only
// one of the two lists counts where it is. One that a founder said in
// another language has the English search an AI makes of it, and `said`.
// Every third line is held out (heldOut): the test reports those apart and
// never prints their misses, so nobody tunes a description on them. Add new
// lines at the end, so the split stays the same.

export interface Prompt {
  query: string;
  tools: string[];
  said?: string;
}
const p = (query: string, tools: string | string[], said?: string): Prompt => ({ query, tools: Array.isArray(tools) ? tools : [tools], ...(said ? { said } : {}) });

export const heldOut = (index: number): boolean => index % 3 === 2;

export const PROMPTS: Prompt[] = [
  // Visitors and how it goes
  p("is anyone visiting my site", "getAnalytics"),
  p("how many visitors did I get this week", "getAnalytics"),
  p("where does my traffic come from", "getAnalytics"),
  p("how is my business doing", ["companyOverview", "getAnalytics"]),
  p("website visitors last month", "getAnalytics", "hoeveel bezoekers had mijn website vorige maand"),
  p("which page gets the most views", "getAnalytics"),

  // Website and apps
  p("my site is down", ["appLogs", "listApps", "promoteApp", "domainStatus check"]),
  p("undo the last change to my website", ["promoteApp", "manageRepo restoreFiles"]),
  p("publish my website", ["promoteApp", "deployApp"]),
  p("put the new version live", ["promoteApp", "deployApp"]),
  p("go back to the previous version of the site", "promoteApp"),
  p("make website live online", ["promoteApp", "deployApp"], "zet mijn website online"),
  p("show me what the page looks like", "screenshotPage"),
  p("take a screenshot of my homepage on a phone", "screenshotPage"),
  p("does the contact form work", ["testAppWrite", "useAppAsFounder"]),
  p("there is an error in my app, what went wrong", "appLogs"),
  p("show the server logs", "appLogs"),
  p("take my app offline for now", "setAppEnabled"),
  p("pause the website temporarily", "setAppEnabled", "pausar o site temporariamente"),
  p("remove the old app", "deleteApp"),
  p("what apps do I have", "listApps"),
  p("what is the link to my website", ["listApps", "whoami", "companyOverview"]),
  p("test the preview before it goes live", ["testApp", "testAppWrite"]),
  p("did my app send the confirmation emails", "appLogs emails"),
  p("customer did not receive order confirmation email from app", "appLogs emails", "Kunde hat die Bestellbestätigung nicht bekommen"),
  p("run the nightly job now", "runAppCron"),
  p("how much does hosting cost me this month", ["appUsage", "wallet"]),
  p("look at the orders in my app's database", "queryAppDb"),
  p("fix wrong data in the database", "changeAppData script"),
  p("the script broke my data, put the database back", "changeAppData undoScript"),
  p("log in to my app as me and change a booking", "useAppAsFounder"),
  p("move my existing app from Cloudflare to here", ["importAppData", "createRepo"]),
  p("import data from my old D1 database", "importAppData"),
  p("list of people who signed up", ["queryAppDb", "companyOverview", "listSubscribers"]),
  p("remove test sign-ups from the waitlist", "changeAppData deleteSignups"),

  // Files
  p("change the price on my homepage", ["editFile", "bashWrite"]),
  p("change text on website", ["editFile", "writeFile", "bashWrite"], "Text auf der Webseite ändern"),
  p("upload my logo", ["uploadFiles", "uploadLink"]),
  p("send you a folder with photos", ["uploadFiles", "uploadLink"]),
  p("find where we mention the old phone number", "bash"),
  p("search in all my files", "bash"),
  p("rename a lot of files at once", "bashWrite"),
  p("what files do I have", ["listFiles", "bash"]),
  p("download the contract pdf", "listFiles"),
  p("open my business plan document", "readFile"),
  p("write a new page about us", "writeFile"),
  p("I deleted a file by accident, get it back", "restoreFromTrash"),
  p("recover deleted files", ["restoreFromTrash", "listFiles"], "gelöschte Dateien wiederherstellen"),
  p("what is in the trash", "listFiles"),
  p("delete this document", "deleteFile"),
  p("duplicate this image to the live site", "copyFile"),

  // Domain
  p("why is my domain not working", ["domainStatus check", "domainStatus steps"]),
  p("connect my own domain", "setupDomain connect"),
  p("buy a domain name", "buyDomain buy"),
  p("is mybakery.com still available", "domainStatus price"),
  p("what DNS records do I need to add", ["domainStatus steps", "domainStatus check", "setupDomain"]),
  p("connect domain to website", "setupDomain connect", "conectar mi dominio a la web"),
  p("put the shop on shop.mybusiness.com", "setupDomain address"),
  p("when does my domain expire", "domainStatus list"),
  p("turn off auto-renew for my domain", "buyDomain autoRenew"),
  p("transfer my domain to another registrar", "buyDomain transferOut"),
  p("disconnect the domain from the site", "setupDomain remove"),
  p("domain not working after DNS change", ["domainStatus check", "domainStatus steps"], "mon nom de domaine ne marche pas"),

  // Email
  p("who emailed me", "listMail"),
  p("do I have new emails from customers", "listMail"),
  p("read the email from the supplier", "listMail"),
  p("send an email to my customer", "sendMail"),
  p("reply to this customer", ["draftReply", "sendMail"]),
  p("unanswered customer emails", "listMail", "welke klantmails moet ik nog beantwoorden"),
  p("this is spam, no need to answer", "markNoReply"),
  p("I want info@mybusiness.com as my email address", "setupEmail domain"),
  p("set up business email on own domain", "setupEmail domain", "zakelijke e-mail op mijn eigen domein instellen"),
  p("forward my email to gmail", "setupEmail address"),
  p("where do emails to sales@ go", "emailSetupStatus addresses"),
  p("stop forwarding that address", ["setupEmail removeAddress", "setupEmail address"]),
  p("is my email domain verified", "emailSetupStatus domains"),
  p("my emails land in spam", "emailSetupStatus domains"),
  p("remove email from my domain", "setupEmail removeDomain"),
  p("see the customer replies in my Google Workspace mailbox", "setupEmail replyCopy"),

  // Newsletter
  p("send a newsletter", ["sendNewsletter draft", "sendNewsletter send"]),
  p("who is on my mailing list", "listSubscribers"),
  p("how many newsletter subscribers do I have", "listSubscribers"),
  p("write an email to all subscribers", ["sendNewsletter draft", "sendNewsletter send"], "écrire un e-mail à tous les abonnés"),
  p("send me a test of the newsletter first", "sendNewsletter test"),

  // Social and getting customers
  p("get me customers", ["readSkill", "adCampaign"]),
  p("connect my LinkedIn", "connectSocial connect"),
  p("link Instagram account", "connectSocial connect", "minha conta do Instagram conectar"),
  p("post this on LinkedIn", "requestApproval"),
  p("schedule a post for tomorrow on X", "requestApproval"),
  p("how did my posts do, likes and views", "socialMedia posts"),
  p("delete that tweet", "changePost delete"),
  p("post it later instead", "changePost reschedule"),
  p("which social accounts are connected", "socialMedia accounts"),
  p("unlink my Facebook page", "connectSocial disconnect"),
  p("let my colleague connect her LinkedIn", "connectSocial invite"),
  p("make links to share my launch on WhatsApp", "socialMedia shareLinks"),
  p("advertise on Google", "adCampaign"),
  p("start Facebook ads", "adCampaign", "Facebook-Werbung schalten"),
  p("how are my ads performing", "adsStatus report"),
  p("pause my ad campaign", "adCampaign pause"),
  p("add money for ads", "adBalance topup"),

  // Payments
  p("refund this customer", "stripeWrite"),
  p("give money back to a customer", "stripeWrite", "geld terugbetalen aan een klant"),
  p("take payments on my website", ["setupPayments verify", "stripeStatus"]),
  p("accept credit cards", ["setupPayments verify", "stripeStatus"]),
  p("did anyone pay", ["stripeRead", "appLogs webhooks"]),
  p("how much did I sell this month", "stripeRead"),
  p("create a payment link", "stripeWrite"),
  p("make a discount code", "stripeWrite", "crear un código de descuento"),
  p("change my subscription price", "stripeWrite"),
  p("is Stripe set up correctly", "stripeStatus"),
  p("payment webhook failed", "appLogs webhooks"),
  p("simulate a payment to test the checkout", "testAppWrite"),
  p("put my logo on the checkout page and receipts", "setupPayments branding"),
  p("stop the app from charging customers on its own", "decideApproval stopAllowing"),

  // What it costs and the account
  p("how much credit do I have left", "wallet"),
  p("what am I paying for", ["wallet", "walletSettings billing", "appUsage"]),
  p("add credit to my account", "walletSettings topUp"),
  p("set a spending limit", "walletSettings limits"),
  p("charge my card automatically when it runs out", "walletSettings autoRecharge"),
  p("where are my invoices", "walletSettings billing"),
  p("change my credit card", "walletSettings billing", "cambiar mi tarjeta de crédito"),
  p("delete my account", "account delete"),
  p("download all my data", "account export"),
  p("which AI assistants have access to my account", "listConnections"),
  p("disconnect ChatGPT", "account disconnect"),
  p("I need an API token to connect another tool", "account token"),

  // Companies and the team
  p("start a new business", ["createCompany", "readSkill"]),
  p("I have an idea for a company", ["createCompany", "readSkill"]),
  p("switch to my other business", ["listCompanies", "switchCompany"]),
  p("show all my businesses", "listCompanies"),
  p("rename my company", "updateCompany"),
  p("change company name and address", "updateCompany", "Firmennamen und Adresse ändern"),
  p("delete this company", "deleteCompany"),
  p("add my business partner", "manageTeam invite"),
  p("give my colleague access", "manageTeam invite"),
  p("invite team member", "manageTeam invite", "convidar um membro para a equipe"),
  p("hand the business over to the client", "manageTeam transfer"),
  p("who changed this", ["team activity", "listRepos history"]),
  p("someone invited me to their company", "team invites"),
  p("move the domain to my other company", "moveToCompany"),
  p("which company is this", "whoami"),

  // Approvals, keys, code, phone, ideas
  p("what is waiting for my approval", "listApprovals"),
  p("approve it", ["decideApproval approve", "confirmAction"]),
  p("yes, go ahead and do it", ["confirmAction", "decideApproval approve"]),
  p("what did I approve last week", "listApprovals"),
  p("remind me to do something", "requestApproval"),
  p("add my OpenAI API key", "uploadSecretLink"),
  p("store a password for the app", "uploadSecretLink"),
  p("which API keys are saved", "listSecrets"),
  p("delete an old API key", "manageSecret delete"),
  p("use the same API key in all my companies", "manageSecret move"),
  p("put the code on GitHub", ["listRepos clone", "repoPushLink"]),
  p("import my GitHub project", "createRepo"),
  p("download the source code", "listRepos clone"),
  p("make the code open source", "manageRepo visibility"),
  p("see the history of changes", "listRepos history"),
  p("save a backup of the files", "commitFolder"),
  p("put yesterday's files back", "manageRepo restoreFiles"),
  p("get a business phone number", ["buyPhoneNumber buy", "phoneStatus search", "setupPhone on"]),
  p("business phone number", ["buyPhoneNumber buy", "phoneStatus search", "setupPhone on"], "zakelijk telefoonnummer"),
  p("forward calls to my mobile", ["setupPhone", "buyPhoneNumber"]),
  p("who called me", "phoneStatus status"),
  p("which documents do I need for a Dutch phone number", "phoneStatus requirements"),
  p("what should I do today", ["dailyIdeas", "readSkill", "companyOverview"]),
  p("stop sending me these idea emails", "saveProfile dailyIdeas"),
  p("send me ideas every morning", ["sendIdeas", "dailyIdeas", "saveProfile dailyIdeas"]),
  p("what do you know about me", "whoami"),
  p("remember who I am and what I do", "saveProfile about"),
  p("can you do bookkeeping or appointments for my business", ["businessFit", "readSkill"]),
  p("what can this do for a restaurant", "businessFit"),
  p("which code repositories do I have", "listRepos"),
  p("make a git repo for my website", "createRepo"),
  p("delete that repository", "manageRepo delete"),
  p("which scripts ran on my database", "appLogs scriptRuns"),
  p("do something automatically when a customer emails", ["readSkill", "setRoutineTrigger"]),
  p("email me a summary every week", ["readSkill", "sendIdeas", "sendWeeklyUpdate"]),
  p("start the idea from my email (K7F2)", "startIdea"),
  // Company context and its log (company-context.ts, company-log.ts)
  p("what did we decide last week", ["companyLog", "companyOverview"]),
  p("write down what we did today", "companyLog"),
  p("we have our first paying customer now", ["updateCompany", "companyLog"]),
  // The social link (social-link.ts)
  p("a freelancer sets up and connects the Instagram and TikTok of all my businesses", "connectSocial link"),
  // writeFile fromUrl: a public file saved by its address
  p("get the Grok Bot logo from the web for my works-with section", "writeFile"),
  p("save this image from its link into my files", "writeFile")
];
