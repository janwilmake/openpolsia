// The second file: what the first one asks for (late.ts).
import { appCalendar } from "./capabilities/calendar/app-calendar";
import { browserToken as phoneToken } from "./capabilities/phone/phone-browser";
export { default as worker } from "./worker";

// The cloud computer of one app of ours (computer.ts)
export { COMPUTER_CLOSED, computerMayOpen, COMPUTER_ONLY, ComputerWork, computerAllowed, computerCall, computerFile, wayOut } from "./capabilities/computer/computer-work";
// The video compressor's video in and out (video-press.ts)
export { boxFill, boxRead } from "./platform/container-files";

// The company's object (company-do.ts): the dashboard, /mcp, approvals
export { adsCardActions } from "./capabilities/ads/ads-tools";
export { removeAppDomain } from "./capabilities/domains/domains";
// An app's users' own domains (app-user-domains.ts): AppGateway's answer to the app, and the purge of a deleted app
export { handleAppDomainsApi, removeAppUserDomains } from "./capabilities/domains/app-user-domains";
export { queueDeleteRetry } from "./platform/delete-retry";
export { deleteAllRepos, handleRepoHostRoute, listRepos, repoCardActions, revokeAllRepoLinks, revokeTeamRepoLinks, transferToEu, checkToEu, outsideState, deleteOldCopies } from "./capabilities/git/repos";
export { writeMeetNotes } from "./capabilities/meet/meet-notes";
export { LINK_ONLY_ACTIONS, linkCardDecision, mcpFounderDeps } from "./capabilities/payments/stripe-approval-link";
export { appRuleCard, askApproval, stripeCardActions } from "./capabilities/payments/stripe-tools";
export { socialPublisher } from "./capabilities/social/social";
export { personalPostApproved } from "./capabilities/social/personal";
// The post cards of an account that goes (company-do.ts socialAccountsLeft)
export { accountsLeft } from "./capabilities/social/account-cards";
export { docImage } from "./capabilities/social/social-meta";
export { colleagueCards, colleagueDecide, colleaguePost } from "./capabilities/social/social-team";
// The posting rule (post-rule.ts): its card and the owner's click on it
export { postRuleCard, postRuleCardActions } from "./capabilities/social/post-rule";
export { postSeenOf, postsWaiting } from "./capabilities/social/post-approval";
export { decideSocialReplyForColleague, forgetInboxAccount, pruneInboxMessages, socialReplyCardActions, storeInboxMessages } from "./capabilities/social/inbox";
export { xNames } from "./capabilities/social/x-known";
export { forgetAllSocialData } from "./capabilities/social/social-retention";
export { appDataInDo, companyRequest } from "./mcp/mcp-apps";
export { receiveSecret, secretNameFree } from "./mcp/mcp-secret";
// A form's draft the founder's AI wrote (company-do.ts formDraft)
export { formDraftIn } from "./platform/form-prefill";
export { deleteFactsMore } from "./platform/delete-facts";
export { mcpContext, mcpRunTool, mcpToolList } from "./mcp/mcp-tools";
// What a company's own computer asks of it (company-do.ts computerDoor)
export { computerDoor } from "./mcp/tools/computer";
// A company's own skills (skill-index.ts): their index to D1, one file for skill:// over MCP
export { skillFileText, syncSkillIndex, writeSkillIndex } from "./platform/skill-index";
// env.COMPANY of apps with "auth" (app-company.ts): one call, in the company's object
export { runAppCompany, sendPlannedMail, appCompanyAs, mintCompanyPass, signCompanyPass } from "./capabilities/hosting/app-company-run";
export { beginDropZone, receiveUpload } from "./mcp/mcp-upload";
export { asRefusal, confirmAppUpload, finishLargeUpload, signAppUpload, signLargeUpload } from "./mcp/mcp-upload-large";
export { companyTrash } from "./mcp/tools/context";
export { coldLocal } from "./capabilities/files/file-index-cold";
export { folderDocFilesBase64, moveDocFilesHere, unlistedTrash } from "./capabilities/files/doc-files";
export { founderCard } from "./platform/founder-cards";
// The texts of a budget alert (company-do.ts budgetAlert: once a month at most)
export { budgetAlertText, payerAlertText } from "./platform/budget-alert";
// The usage per day to D1, for /billing's chart (apps.ts mirrorUsageNow, after each mirror)
export { mirrorDays } from "./platform/usage-days";
export { runMoveStep } from "./platform/move-steps";
// importAppData's steps without an exportUrl (apps.ts doImport)
export { importSteps } from "./capabilities/hosting/do-import-steps";
export { moveJobOf } from "./capabilities/hosting/app-move-job";
export { cameForGood } from "./capabilities/hosting/app-move-steps";
export { createCompanyRecord, mayMakeCompany } from "./platform/companies";
export { noticeEvent, noticeTag } from "./platform/notices";
// A forward to an owner that bounced or was marked as spam (app-mail.ts)
export { ownerMailRefused } from "./capabilities/email/owner-mail";
// The pause of a company's own email, and what a pause says (company-do.ts)
export { COMPANY_MAIL_PAUSE, companyMailStatus, forgiveCompanyMail, pauseCompanyMail, pausedNotice } from "./capabilities/email/mail-pause";
// The company's inbox: an inbound email stored, threads (company-do.ts)
export { sentMessageId, storeInbound } from "./capabilities/email/mailbox";
export { keepFiles } from "./capabilities/email/mail-files";
// One email from the company (mail.ts sendCompanyEmail)
export { postCompanyEmail } from "./capabilities/email/company-send";
export { planCard } from "./capabilities/email/mailbox-send";
// The owner's answer to a forward, sent from the company's object (company-do.ts ownerReply)
export { ownerReplyInDo } from "./capabilities/email/owner-reply";
// Our own emails and their look (mail.ts platformEmailOutcome)
export { postPlatformEmail } from "./capabilities/email/platform-email";
export { companyFunnelFacts, companySetupFacts } from "./platform/source-funnel";
// The company log's and the one-time pass's work in the company's object (company-log.ts, context-pass.ts)
export { addEntry, forgetLogPerson, logExport, pushMomentum } from "./platform/company-log";
// Open Access (app-open-pages.ts): the 402, the pages under /.firmkit/, agents' top-ups, Stripe's events, the owner's overview
export { openCreditLeft, openHooks, openOrdersLeft, openOverview, openPages, openStripeEvent, openWipe, uncreditedTopUp } from "./capabilities/hosting/app-open-pages";
export { passMaterial, passWrite, profilePath } from "./platform/context-pass";
// The document "Business Profile" becomes FIRM.md, once per company (firm-md.ts)
export { firmMdOnce } from "./platform/firm-md";
// "Show revenue publicly" (revenue-public.ts): the numbers, in the company's object
export { clearRevenueStorage, refreshRevenue } from "./platform/revenue-public";

// What deployApp and AppGateway say about the free limits (apps.ts)
export { FREE_PLAN_NOTE, fetchNote, sayFreeRefused, signupNudge } from "./capabilities/hosting/app-free-notes";

// The app builder (apps.ts): a deploy, and an app's scripts
export { badImports, buildApp, missingImports, moduleGraph, scriptSource } from "./capabilities/hosting/app-build";

// Stripe's library: a recharge of the wallet, the monthly top-up
export { createOrGetCustomer, getStripe } from "./capabilities/payments/stripe";
export { invoiceCharge } from "./capabilities/payments/invoice-charge";

// Google Places for apps (app-places.ts: AppGateway asks for it) and the live home page's speed (promoteApp)
export { handleAppPlacesApi, placesDeps } from "./capabilities/hosting/app-places-api";
export { runPageSpeed } from "./capabilities/hosting/app-pagespeed";
// A token to call in the browser, for the company's phone app, and the people's calendars for an app (AppGateway asks for both)
export const browserToken: typeof phoneToken = (request, env, caller) => (request.url.endsWith("/_calendar") ? appCalendar : phoneToken)(request, env, caller);
// ... and its calls to Twilio, sent to the region its number is in
export { phoneApi } from "./capabilities/phone/phone-ireland";
// An app's own requests to Twilio, without WhatsApp while Meta has no DPA (AppGateway)
export { twilioWithoutWhatsApp } from "./capabilities/phone/whatsapp-gate";
// One email for an app's email handler (apps.ts deliverEmail)
export { deliverEmail } from "./capabilities/hosting/app-email-run";
// Old app versions judged by the company's history (apps.ts readTrust)
export { judgeOldVersions } from "./capabilities/hosting/app-trust";
// App Provenance (app-provenance.ts): a live version's commit and signed statement, deployApp's secrets check, the page's data
export { publishSource, sourceLeakError, sourceFirst, SOURCE_DEPLOY_NOTE, sourceView } from "./capabilities/hosting/app-provenance";
// ... and the company's rows in its public index (company-do.ts syncRepoIndex)
export { indexedProvenance, provenanceIndexKey, writeProvenanceIndex } from "./capabilities/hosting/provenance-index";
// Cards given on /billing, and a monthly top-up whose card is gone (wallet-stripe.ts and monthly-topup.ts, from Stripe's events)
export { monthlyCardGone, setMainCard, settleCard } from "./capabilities/payments/main-card";
// Could an AI take a call of the company's phone now? (AppGateway asks for it)
export { aiReady } from "./capabilities/phone/phone-ai";
// An event booked while its company's payments moved (stripe-connect.ts handleConnectWebhook)
export { movedMeanwhile } from "./capabilities/payments/stripe-move";
// env.AI (aiLate, entry.ts): the model catalog read when there is none yet, and an EU company's zero data retention
export { refreshAiCatalog } from "./capabilities/hosting/app-ai-catalog-read";
export { zdrFor } from "./capabilities/hosting/app-ai-zdr";
