import { sendConnectWelcomes } from "./platform/connect-welcome";
import { sendConnectReminders } from "./platform/connect-reminder";
import { CatalogShrunk, refreshAiCatalog } from "./capabilities/hosting/app-ai-catalog-read";
import { zdrAlerts } from "./capabilities/hosting/app-ai-zdr-alert";
import { countryOf, recordCountry } from "./platform/founder-country";
import { dashboardPlace, dashboardStep, founderStepTick, PAID_STEPS, refreshStep, stepLater } from "./platform/founder-step";
import { measureSetup } from "./platform/setup-measure";
import { STEP_LATER_PATH, STEP_SAID_PATH } from "./platform/pages/routines-button";
import { recordFunnel } from "./platform/paywall";
import { GET_PAID_OWNER_API, OWNER_ACCOUNT_REFUSAL, aloneIn, formIsForAll, getPaid, GET_PAID_PATH, sellsThroughOwner, stripeCountryFor } from "./platform/get-paid";
import { makeOwnerAccount } from "./capabilities/payments/stripe-owner";
import { FOR_OWNER_ACCOUNT, STEPUP_CLEAR, useStepup, verifyHref } from "./platform/stepup";
import { stripeCountryRefusal } from "./capabilities/payments/stripe-countries";
import { noStripeIn } from "./capabilities/payments/no-stripe";
import { creditBuilderShares } from "./capabilities/payments/builder-share";
import { billingNotices, moneyLine } from "./capabilities/payments/billing-cycle";
import { PAYER_PATH, payerSweep, rightHolders } from "./capabilities/payments/payer";
import { payerOf, payersReady } from "./capabilities/payments/payer-of";
import { handlePayerPage } from "./capabilities/payments/payer-routes";
import { createAuth, microsoftOn, signOutResponse, type Auth } from "./platform/auth";
import { CONNECT_BACK_SECONDS, endConnect, hasConnect } from "./platform/connect-back";
import { SIGN_IN_LINK_PATH, SIGN_IN_PATH, handleSignIn, signInRedirect } from "./platform/sign-in";
import type { Env, Company } from "./platform/types";
import { accountPageHTML, companyPageHTML, dashboardHTML, movedNotice, signedInPage, type SecretsCardView, type TeamCardView } from "./platform/pages/account-pages";
import { ACCOUNT_PATH, SIGN_OUT_PATH, SIGN_OUT_THEN_SIGN_IN } from "./platform/pages/account-nav";
import { accountOverview, companyOverview, looseDomains } from "./platform/overview";
import { createOrGetCustomer, createPortalSession, handleWebhook } from "./capabilities/payments/stripe";
import { appsBrandOf, brandOf, brandOfHost, faviconResponse, formerSiteBrandOf, siteBrandOf, siteHostsOf, ALL_BRANDS, DEFAULT_BRAND } from "./platform/brand";
import { logoResponse } from "./platform/logo";
import { handleAdmin } from "./platform/admin";
import { acceptTerms, legalPageAt, pendingTerms, renderLegalPage, unacceptedTerms, versionPage } from "./platform/terms-versions";
import { sendDailyReport } from "./platform/monitor";
import { fromCloudflare, handleInboundMail, handleResendInbound, sweepAppMail } from "./capabilities/email/inbound-mail";
import { mailTestId, pruneMailTests, recordMailTest } from "./capabilities/email/mail-test";
import { pollSocialInboxes, pruneSocialInboxes } from "./capabilities/social/inbox";
import { tellJoined } from "./mcp/auto-connect-mail";
import { sweepSocialForgets } from "./capabilities/social/social-retention";
import { handleTelegramWebhook, TELEGRAM_HOOK_PATH } from "./capabilities/social/inbox-telegram";
import { heldSocials, shareSocials } from "./capabilities/social/join-share";
import { handleCalendarConnect } from "./capabilities/calendar/calendar-connect";
import { calendarsIn, calendarsNow } from "./capabilities/calendar/calendar-share";
import { accountsOf, openKinds } from "./capabilities/calendar/calendars";
import { ownLabel, sharedNow, sharesOf } from "./capabilities/social/inbox-share";
import { FOLLOW_PATH, STOP_PATH, handleOwnerMailFollow, handleOwnerMailStop, ownerMail, replyTagOf, setOwnerMail } from "./capabilities/email/owner-mail";
import { handleOwnerReply } from "./capabilities/email/owner-reply";
import { NEXT_PATH as SIGNUP_NEXT_PATH, STOP_PATH as SIGNUP_STOP_PATH, handleSignupNext, handleSignupStop } from "./platform/signup-mail";
import { REVENUE_SWITCH_LABEL, clearRevenue, refreshInObject, refreshPublicRevenue, revenueConfirmText, revenueStateOf, revenueStatusLine, revenueSwitch, revenueUrl, setRevenuePublic } from "./platform/revenue-public";
import { handleRevenuePage } from "./platform/pages/revenue-page";
import { handleIdeaLink, handleIdeasStop, IDEA_PATH, IDEAS_STOP_PATH } from "./platform/ideas/links";
import { pruneIdeas, retryIdeas, sendNews, sendTastes, settleIdeas } from "./platform/ideas/ideas";
import { ideasStatus, lastIdeas } from "./platform/ideas/state";
import { validTimeZone } from "./capabilities/social/post-schedule";
import { handleIdeasMail, isIdeasAddress } from "./platform/ideas/replies";
import { handleReminderStop, STOP_PATH as FOUNDER_STOP_PATH } from "./platform/reminder-stop";
import { handleOnboardingReminderStop, REMINDER_STOP_PATH, sendOnboardingReminders } from "./capabilities/payments/stripe-onboarding-reminder";
import { sendConfirmReminders } from "./capabilities/payments/stripe-confirm-reminder";
import { checkMailDomains, mailDomainGate, sweepMailDomains } from "./capabilities/email/mail-domain";
import { mailDnsTick } from "./capabilities/email/mail-dns";
import { mailNumbers, mailNumbersLine } from "./capabilities/email/mail-numbers";
import { handleMailDomainRoutes } from "./capabilities/email/mail-domain-routes";
import { sweepDomains } from "./capabilities/domains/domains";
import { appUserDomainsDaily, checkAppUserDomains } from "./capabilities/domains/app-user-domains";
import { resolveCompanyHost } from "./capabilities/hosting/company-host";
import { handleProvenanceSite } from "./platform/pages/provenance-page";
import { JWKS_PATH, jwksResponse } from "./capabilities/hosting/app-open-token";
import { openOrdersTick } from "./capabilities/hosting/app-open-pages";
import { appEdge } from "./capabilities/hosting/app-edge";
import type { ResolveAppHost } from "./capabilities/hosting/app-auth";
import { appAuthStartProvider, handleAppAuthCallback, handleAppAuthStart, isAppAuthCallback } from "./capabilities/hosting/app-auth-broker";
import { PLATFORM_DOMAIN, companyAddress, isPlatformApex, isSitesApex, onPlatformDomain, onSitesDomain, slugOfCompanyAddress, untagSignup } from "./platform/hosts";
import { renamedTo } from "./platform/slug-hold";
import { companyPath, dashboardRef } from "./platform/company-path";
import { handleDomainRoutes, domainPage } from "./capabilities/domains/domain-routes";
import { handleDomainSalesRoutes } from "./capabilities/domains/domain-sales-routes";
import { carryOutRenewals, checkOpenproviderBalance, transferInTick } from "./capabilities/domains/domain-openprovider";
import { checkRenewalPrices, domainSalesTick, followFailedRenewals, reconcileRegistrations, refreshRegistrations, remindAutoRenewOff, runDomainRenewals } from "./capabilities/domains/domain-sales";
import { registrarConfigured } from "./capabilities/domains/registrar";
import { checkPendingDomains } from "./capabilities/domains/domain-setup";
import { REACH_PATH, reachAnswer } from "./capabilities/domains/domain-reach";
import { cleanupOAuthStates } from "./capabilities/domains/domain-cloudflare";
import { catchallTick } from "./capabilities/domains/domain-catchall";
import { dnsMoveTick } from "./capabilities/domains/domain-dns-move";
import { forwardedRequest } from "./capabilities/domains/edge-forward";
import { IMAGE_TRANSFORM_PATH, publicImageTransformResponse } from "./capabilities/files/image-transform";
import { parseReposHost, handleReposHost, handleRepoSite } from "./capabilities/git/repos-host";
import { sweepCompanyTrash } from "./platform/company-trash";
import { FILES_API_PATH, publicFilesResponse } from "./capabilities/files/files";
import { sweepFileCleanups, reconcileFileUsage } from "./capabilities/files/files-cron";
import { runDeleteRetries } from "./platform/delete-retry";
import { moveDocFilesCron } from "./capabilities/files/doc-files";
import { MEET_WEBHOOK_PATH, handleMeetWebhook, meetCron, meetEventDeps } from "./capabilities/meet/meet-events";
import {
  STRIPE_API_HOST,
  CONNECT_WEBHOOK_PATH,
  handleConnectWebhook,
  retryStripeDeliveries,
  checkConnectWebhooks,
  refreshStaleAccounts,
  pruneStripeData,
  startLiveOnboarding,
  refreshAccount,
  getAccount
} from "./capabilities/payments/stripe-connect";
import { giveOwnAccounts, settleSharedLinks } from "./capabilities/payments/stripe-owner-move";
import { handleStripeApi } from "./capabilities/payments/stripe-proxy";
import { runFeeRebates } from "./capabilities/payments/stripe-fee-rebates";
import { renderPricePage } from "./platform/pages/price-pages";
import { feeOverRateAlert } from "./capabilities/payments/fee";
import { missingFees } from "./capabilities/payments/fee-missing";
import { reconcileUsage } from "./platform/usage-reconcile";
import { alertOwner } from "./platform/owner-alert";
import { escapeHtml } from "./platform/types";
import { handleMcp, mcpPageWanted, pruneMcpCalls } from "./mcp/mcp";
import { recordAudit } from "./platform/audit";
import { rollupFounderActivity } from "./platform/retention";
import { handleMcpUpload, pruneMcpUploads, UPLOAD_PATH } from "./mcp/mcp-upload";
import { LARGE_UPLOAD, handleLargeUpload, sweepLargeUploads } from "./mcp/mcp-upload-large";
import { handleUploadFiles, UPLOAD_FILES_PATH } from "./mcp/mcp-upload-files";
import { handleMcpSecretLink, SECRET_LINK_PATH } from "./mcp/mcp-secret";
import { connectOrigin, handleSocialConnect, SOCIAL_CONNECT_PATH } from "./capabilities/social/social-connect";
import { connectPage, connectPost, PLAN_WAIT_MS, SETUP_PATH, setupHidePost } from "./platform/connect-setup";
import { SETUP_HIDE_PATH } from "./platform/pages/setup-card";
import { planFor } from "./platform/setup-plan";
import { pruneLinkedInPageChoices } from "./capabilities/social/social";
import { pruneSocialLinkRows, socialLinkDigests } from "./capabilities/social/social-link";
import { unipileTick } from "./capabilities/social/unipile";
import { gscConfigured, gscTick } from "./capabilities/analytics/gsc";
import { handleUnipileHook } from "./capabilities/social/unipile-connect";
import { pollUnipileInboxes } from "./capabilities/social/inbox-unipile";
import { META_PATH, metaCron } from "./capabilities/social/social-meta";
import { handleMcpFileLink, FILE_LINK_PATH } from "./mcp/mcp-files";
import { connectedClients, connectedSince } from "./mcp/mcp-clients";
import { handleMcpOAuth, listUserGrants, MAX_GRANTS_PER_USER, revokeGrant, pruneMcpAuth } from "./mcp/mcp-oauth";
import { isMcpPath, MCP_LATEST_PATH } from "./mcp/mcp-paths";
import { handleAttest } from "./mcp/attest";
import { toAsk, toConfirmOr } from "./platform/ai-confirm";
import { handleOutsideEuSwitch, outsideEuOldAddress, outsideEuStops, phoneStillOff } from "./platform/outside-eu-switch";
import { outsideEuState } from "./platform/outside-eu";
import { allowWaiting } from "./platform/dpa-waits-yes";
import { ATTEST_PATH, PHONE_KEY_NOT_REPLACED, customerDataCard, setCustomerData } from "./platform/customer-data";
import { acceptDpa, dpaChanged, dpaCopyHTML, dpaInput, dpaPath, dpaText, lastDpa, savedDetails } from "./platform/company-dpa";
import { handleBillingPage, handleTokenLink, TOKEN_LINK_PATH } from "./mcp/mcp-account";
import { CLAIM_PATH, TRIAL_PATH, expireTrials, handleClaim, handleTrialStart } from "./mcp/mcp-trial";
import { INVITE_PATH, TRANSFER_PATH, handleInviteLink, handleTransferLink, sendHeldInvites } from "./mcp/mcp-members";
import { companyWithRole, roleOf } from "./platform/members";
import { BILLING_PATH } from "./platform/billing-urls";
import { handleApprovalLink, APPROVAL_LINK_PATH } from "./capabilities/payments/stripe-approval-link";
import { handleApprovals } from "./platform/approvals";
import { INBOX_PATH, pendingCount, pruneConfirmations } from "./platform/confirmations";
import { PASSKEY_HOSTS, WEBAUTHN_WELL_KNOWN_PATH, passkeyFirst, passkeyLine, webauthnWellKnown } from "./platform/stepup";
import { REGISTRANT_CONFIRM_PATH, handleRegistrantConfirm } from "./capabilities/domains/registrant-email";
import { PAYMENTS_SETUP_PATH, handlePaymentsSetupLink, prepareOwnName } from "./capabilities/payments/stripe-client-setup";
import { handleWalletLink, WALLET_LINK_PATH } from "./capabilities/payments/wallet-tools";
import { expireCredits } from "./capabilities/payments/wallet";
import { handlePhoneHook, PHONE_HOOK_PREFIX } from "./capabilities/phone/phone-hook";
import { phoneAiTick } from "./capabilities/phone/phone-ai";
import { PHONE_AI_PATH } from "./capabilities/phone/phone-ai-optin";
import { handlePhoneAiPage } from "./capabilities/phone/phone-ai-page";
import { handleWhatsAppSignup } from "./capabilities/phone/whatsapp-signup";
import { handleTextingPage } from "./capabilities/phone/texting-page";
import { TEXTING_PATH, textingTick } from "./capabilities/phone/texting";
import { WHATSAPP_PATH, whatsappTick } from "./capabilities/phone/whatsapp";
import { meterPhoneUsage, phoneConfigured, phoneOffForCustomerData, phoneTick } from "./capabilities/phone/phone";
import { adsTick, reportMonth } from "./capabilities/ads/ads";
import { handleNotice, NOTICE_PATH } from "./capabilities/ads/ads-notice";
import { selfFetch } from "./platform/self-fetch";
import { closeMonths } from "./capabilities/ads/ads-balance";
import { loadSanctionLists, ofacStaleAlert, screenAll } from "./capabilities/ads/ads-kyc";
import { handleAdsStripeWebhook, ADS_STRIPE_HOOK_PATH } from "./capabilities/ads/ads-stripe-hook";
import { handleAdsOAuthCallback, ADS_OAUTH_PATHS } from "./capabilities/ads/ads-admin";
import { handleAccountRoutes } from "./platform/account-routes";
import { agentsBuyingView } from "./capabilities/payments/agent-payer";
import { personalSocials } from "./capabilities/social/account-socials";
import { introOf } from "./platform/founder-intro";
import { confirmInChatOn } from "./platform/confirm-switch";
import { pruneRetention } from "./platform/retention-list";
import { finishAccountDeletions, pruneAccountLinks } from "./platform/account";

const DAILY_REPORT_CRON = "0 7 * * *";
const SANCTIONS_CRON = "40 5 * * *";
const DOMAIN_CHECK_CRON = "*/15 * * * *";
/** /call on the brand sites: book a call with Jan (the Firmkit company's booking app) */
const CALL_URL = "https://book--firmkit.openpolsia.app/";
import mcpPageHTML from "../public/mcp.html";
import securityPageHTML from "../public/security.html";
import dpaPageHTML from "../public/dpa.html";
import domainDataPageHTML from "../public/domain-data.html";
import pricingPageHTML from "../public/pricing.html";
import docsPageHTML from "../public/docs.html";
import { handleAutoConnectPage, pageWithAutoConnect } from "./platform/auto-connect-page";
import { handleTeamPage, teamView } from "./platform/team-page";
import { aiManaged } from "./platform/ai-access";
import { autoConnectFor, autoConnectForAll, autoConnectView, checkTrusts, hasTrust, pruneAutoConnect } from "./platform/claude-org";
import googleMailDocHTML from "../public/docs-google-workspace-mail.html";
import microsoftMailDocHTML from "../public/docs-microsoft-365-mail.html";
import { GUIDE_PAGES, GUIDE_REDIRECTS, SITE_PATHS, llmsTxt, robotsTxt, securityTxt, sitemapXml } from "./platform/pages/guides";
import { SITE_INDEXNOW_KEY, SITE_INDEXNOW_PATH, sitePage } from "./platform/site-seo";
import { refreshSitePages, sitePageDays } from "./platform/site-pages";
import { blogFeedXml, blogIndexHtml, blogPostHtml } from "./platform/pages/blog";
import { STATUS_JSON_PATH, STATUS_PATH, handleStatus } from "./platform/status";
import { landingServer } from "./platform/pages/landing";
import { WAITLIST_PATH, handleWaitlist, invitesOf, seenWaiting, standing, waitingView, waitlistTick } from "./platform/waitlist";
import { landingLangOf, langOf, langSwitch } from "./platform/strings";
import { handleHelpStuck } from "./platform/help-count";
import { connectVideoAsset, handleFirstRun } from "./platform/first-run";
import { START_PATH, countLanding, firstVisit, handleStart, isPhone, landingLang } from "./platform/start-flow";
import { INFO_PAGES, inSiteLook } from "./platform/pages/info-pages";
import { withSiteChrome } from "./platform/pages/site-chrome";
import { githubStarsResponse, GITHUB_STARS_PATH } from "./platform/github-stars";
/** The landing page with its shared parts, per language (pages/landing.ts) */
const landingPage = landingServer(mcpPageHTML);

import { UNSUBSCRIBE_PATH, handleUnsubscribe } from "./capabilities/email/app-mail";
import { FORWARD_CONFIRM_PATH, forwardRules, handleForwardConfirm, setForwardRules } from "./capabilities/email/mail-routes";
import { OUTREACH_OPTOUT_PATH, handleOutreachOptOut, pruneOutreach } from "./capabilities/email/outreach";
import { LIST_CONFIRM_PATH, LIST_UNSUBSCRIBE_PATH, handleListPage } from "./capabilities/email/newsletter";
import { companyDo } from "./platform/company-region";

export type { Env } from "./platform/types";

/**
 * A request that changes something (not GET/HEAD) on /api/* or /admin/*
 * that another site started. Company websites and apps are on openpolsia.app
 * (hosts.ts), another site, so SameSite cookies already keep the session
 * out of their requests; this check stays as the second line, and still
 * holds for the platform's other subdomains. Only same-origin counts:
 * browsers send Sec-Fetch-Site; without it, an Origin header (when sent)
 * must be this origin. Exempt: the Stripe webhook (server to server). Better
 * Auth's cross-site step, the Google OAuth callback, is a GET.
 * Also the MCP consent form (/oauth/consent, mcp-oauth.ts);
 * and the Confirm and Reject buttons of a live Stripe request's confirm link
 * (/mcp/approve/, stripe-approval-link.ts), the founder's approvals inbox,
 * its buttons and its passkey check (/approvals, approvals.ts, stepup.ts);
 * and a wallet raise's confirm
 * link (/mcp/wallet/, wallet-tools.ts); and a connectSocial link's
 * button and form (/connect/, social-connect.ts), and the setup page's
 * Connect buttons (/connect, connect-setup.ts); and the Subscribe
 * button of the billing page (/billing, mcp-account.ts); and the page where
 * someone in the team accepts to pay (/pay/, payer-routes.ts); and the Keep
 * button of an agent trial's claim link (/claim/, mcp-trial.ts); and the
 * Join and Take over buttons of an invite and a transfer (/invite/,
 * /transfer/, mcp-members.ts); and the Continue with Stripe button of a
 * client's payments link (/payments-setup/, stripe-client-setup.ts); and
 * the button that confirms a registrant's email address (/domain-confirm/,
 * registrant-email.ts);
 * and the Delete button of an account's deletion link (/account/,
 * account-routes.ts); and the menu's Sign out (/sign-out, account-nav.ts);
 * and the sign-in page's buttons and email form and its emailed link's
 * button (/sign-in, /sign-in/link, sign-in.ts); and the start flow's
 * forms (/start, start-flow.ts); and the home page's waiting list
 * (/waitlist, waitlist.ts);
 * the endpoints MCP clients call (/oauth/register, /oauth/token, /mcp) take
 * no cookies and are meant for other origins.
 */
function isCrossSiteWrite(request: Request, url: URL): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const p = url.pathname;
  if (!(p.startsWith("/api/") || p === "/admin" || p.startsWith("/admin/") || p === "/oauth/consent" || p.startsWith(TOKEN_LINK_PATH) || p.startsWith(APPROVAL_LINK_PATH) || p === INBOX_PATH || p.startsWith(INBOX_PATH + "/") || p.startsWith(WALLET_LINK_PATH) || p.startsWith(SOCIAL_CONNECT_PATH) || p === SETUP_PATH || p === WHATSAPP_PATH || p === TEXTING_PATH || p === PHONE_AI_PATH || p.startsWith(WHATSAPP_PATH + "/") || p === BILLING_PATH || p.startsWith(PAYER_PATH) || p.startsWith(CLAIM_PATH) || p.startsWith(INVITE_PATH) || p.startsWith(TRANSFER_PATH) || p.startsWith(PAYMENTS_SETUP_PATH) || p.startsWith(REGISTRANT_CONFIRM_PATH) || p.startsWith("/account/") || p === SIGN_OUT_PATH || p === START_PATH || p.startsWith(START_PATH + "/") || p === SIGN_IN_PATH || p.startsWith(SIGN_IN_PATH + "/") || p === WAITLIST_PATH || p.startsWith(WAITLIST_PATH + "/") || p.startsWith(ATTEST_PATH + "/"))) return false;
  if (p === "/api/webhooks/stripe") return false;
  // The BV's Stripe webhook for ads (ads-stripe-hook.ts): server to server, signature checked
  if (p === ADS_STRIPE_HOOK_PATH) return false;
  // Meta's deauthorize and data deletion callbacks: server to server, the
  // signed_request is their proof (social-meta.ts)
  if (p.startsWith(META_PATH)) return false;
  const site = request.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin !== url.origin;
}

/** The bounce text for mail to a company's old address: <slug>@openpolsia.com
 *  (also under its slug from before migration 0037), or a slug it had on a
 *  company mail domain (<slug>@openpolsia.app, @firmkit.cloud) within the
 *  year it is held for it after a rename (slug-hold.ts): where to write now.
 *  Nothing is forwarded. null when it isn't one. */
async function movedAddressNote(env: Env, to: string): Promise<string | null> {
  const a = String(to || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0) return null;
  const local = a.slice(0, at);
  const domain = a.slice(at + 1).replace(/\.$/, "");
  const companyMail = slugOfCompanyAddress(a) !== null;
  if (domain !== PLATFORM_DOMAIN && !companyMail) return null;
  if (!/^[a-z0-9_-]{1,64}$/.test(local)) return null;
  try {
    const current =
      (!companyMail && (await env.DB.prepare(`SELECT slug FROM "company" WHERE slug = ?`).bind(local).first<{ slug: string }>())?.slug) || (await renamedTo(env.DB, local));
    if (!current) return null;
    return `This address has moved. Please write to ${companyMail ? `${current}@${domain}` : companyAddress(current)}`;
  } catch {
    return null;
  }
}

/** www of a brand's site: the site it is under (www.firmkit.cc is
 *  firmkit.cc, a former site, where formerSiteRedirect decides what goes
 *  on to firmkit.ai), else null. */
function wwwSiteOf(hostname: string): string | null {
  for (const b of ALL_BRANDS) for (const d of siteHostsOf(b)) if (hostname === "www." + d) return d;
  return null;
}

/** What a client already holds on a former site (firmkit.cc), never
 *  redirected there: the MCP endpoint and the links in its answers, the
 *  OAuth server and its metadata (firmkit.cc is its own issuer: tokens are
 *  bound to https://firmkit.cc/mcp), Better Auth with the sign-in callbacks
 *  registered at Google and Microsoft, the API and webhooks, the admin
 *  (its passkeys are bound to the host), the social networks' callbacks (TikTok
 *  is registered on firmkit.cc only), the apps' sign-in broker, trials. */
const FORMER_SITE_KEPT = ["/mcp", "/claude/mcp", "/.well-known/", "/oauth/", "/api/", "/webhooks/", "/admin", "/connect/", "/app-auth/", "/trial"];
// (a secret link's page: the person is signed in on the brand's site now; its PUT and its form stay, formerSiteRedirect)
const keptOnFormerSite = (path: string): boolean =>
  !path.startsWith(SECRET_LINK_PATH) &&
  FORMER_SITE_KEPT.some((k) => (k.endsWith("/") ? path.startsWith(k) : path === k || path.startsWith(k + "/")));

/** A browser's page on a former site (firmkit.cc): 301 to the brand's site
 *  (firmkit.ai), path and query kept, a fixed host. Only GET and HEAD that
 *  ask for HTML (a browser's navigation; git, curl, MCP and API clients
 *  don't), and never what keptOnFormerSite keeps. The sign-in page stays
 *  when it goes on to a kept page: an OAuth authorization (or an /mcp/ or
 *  /connect/ link) on firmkit.cc signs in and consents there. An emailed
 *  sign-in link (/sign-in/link) always stays: its token was minted for
 *  this host and its next is only ever the dashboard and the like
 *  (sign-in.ts linkNext), so the session it makes must be this host's, or
 *  a founder who signs in by email could never authorise a firmkit.cc
 *  connector. The answer depends on Accept, so no cache keeps it
 *  (no-store: a cache that ignores Vary can't serve it to git or an API
 *  client; Vary as well, for the rest). No referrer: a secret link's
 *  address holds its token. Else null. */
function formerSiteRedirect(request: Request, url: URL, hostname: string): Response | null {
  const brand = formerSiteBrandOf(hostname);
  if (!brand || (request.method !== "GET" && request.method !== "HEAD")) return null;
  if (!(request.headers.get("accept") || "").toLowerCase().includes("text/html")) return null;
  const p = url.pathname;
  if (keptOnFormerSite(p) || p === SIGN_IN_LINK_PATH) return null;
  // ... and where that link ends for who is connecting an AI: the session is this host's
  if (p === "/dashboard" && url.searchParams.has("own")) return null;
  if (p === SIGN_IN_PATH) {
    // (a sign-in that failed on the way to one, its state gone: connect-back.ts)
    if (url.searchParams.has("failed") && hasConnect(request)) return null;
    const next = url.searchParams.get("next") || "";
    if (next.startsWith("/") && !next.startsWith("//") && keptOnFormerSite(new URL(next, url.origin).pathname)) return null;
  }
  return new Response(null, { status: 301, headers: { Location: `https://${brand.siteDomain}${p}${url.search}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Vary: "Accept" } });
}

/** The public pages: in the sitemap, without noindex (siteRobots) */
const PUBLIC_PATHS = new Set(SITE_PATHS);

/** Another address of a public page (/index.html, /pricing/,
 *  /pricing.html): that page's path, else null. */
function onePagePath(path: string): string | null {
  if (path === "/index.html" || path === "/index.htm") return "/";
  const bare = path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path.endsWith(".html") ? path.slice(0, -5) : null;
  return bare && bare !== path && PUBLIC_PATHS.has(bare) && !bare.startsWith("/blog") ? bare : null;
}

/** Search engines on the brand sites: an HTML page that isn't a public one
 *  (the dashboard, the account, the admin, sign-in, OAuth consent, /start,
 *  a missing page) says noindex (X-Robots-Tag), unless it says something
 *  itself. /mcp for a browser is the landing page with its canonical (/),
 *  which noindex would contradict. Company hosts are app-seo.ts's. */
function siteRobots(request: Request, res: Response): Response {
  const url = new URL(request.url);
  if (!siteBrandOf(url.hostname) || res.status === 101 || res.headers.has("x-robots-tag")) return res;
  if (!(res.headers.get("content-type") || "").toLowerCase().startsWith("text/html")) return res;
  // (/mcp/latest is for developers and scripts: not indexed)
  if (res.status === 200 && (PUBLIC_PATHS.has(url.pathname) || (isMcpPath(url.pathname) && url.pathname !== MCP_LATEST_PATH))) return res;
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex");
  return out;
}

const worker = {
  // Monitoring: daily report at 07:00 UTC; custom domains that aren't live
  // yet are checked every 15 minutes. Hourly: the monthly refund of
  // OpenPolsia's fee above the brackets (stripe-fee-rebates.ts), a few
  // companies per run.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Ads (ads-kyc.ts): the sanctions lists loaded (their own run: large files), then every founder with ads screened
    if (controller.cron === SANCTIONS_CRON) {
      ctx.waitUntil(loadSanctionLists(env).then(() => screenAll(env)).then((r) => r.hits && console.log("ads sanctions hits", r.hits)).catch((e) => console.log("ads sanctions failed", String(e).slice(0, 120))));
      // OFAC's copy comes from outside Workers (scripts/ofac-push.mjs): an admin hears daily while it is stale
      ctx.waitUntil(ofacStaleAlert(env).catch((e) => console.log("ads ofac alert failed", String(e).slice(0, 120))));
      return;
    }
    if (controller.cron === DAILY_REPORT_CRON) {
      ctx.waitUntil(sendDailyReport(env));
      // The models apps' env.AI can call, with their prices: Cloudflare's catalog (app-ai-catalog-read.ts)
      ctx.waitUntil(
        refreshAiCatalog(env)
          .then((m) => console.log("ai catalog", m.length))
          .catch((e) => {
            console.log("ai catalog failed", String(e).slice(0, 120));
            if (e instanceof CatalogShrunk) return alertOwner(env, null, e.subject, e.html);
          })
      );
      // EU companies' zero data retention: its gateway set wrong (a blank secret too), a model nobody classified
      ctx.waitUntil(zdrAlerts(env).then((all) => Promise.all(all.map((a) => alertOwner(env, a.kind, a.subject, a.html, a.everyMs)))).catch((e) => console.log("ai zdr check failed", String(e).slice(0, 120))));
      // Data read from social networks past its 30 days (social-retention.ts: messages, numbers, quotes in answer cards): also where nothing new came
      ctx.waitUntil(pruneSocialInboxes(env).catch((e) => console.log("social inbox prune failed", String(e).slice(0, 120))));
      // The public pages that changed: their <lastmod>, and IndexNow hears
      // (site-pages.ts); none changed, nothing sent
      const get = selfFetch(env, ctx);
      if (get && env.LOCAL_DEV !== "1") ctx.waitUntil(refreshSitePages(env, get).then((sent) => sent.length && console.log("site pages to IndexNow", sent.length)).catch((e) => console.log("site pages failed", String(e).slice(0, 120))));
      // Old rows, one list (retention-list.ts): one-time links, counters, sessions, codes, logs past their time
      ctx.waitUntil(pruneRetention(env.DB).then((n) => n && console.log("retention pruned", n)).catch((e) => console.log("retention prune failed", String(e).slice(0, 120))));
      // Account exports past their time, their files first (account.ts)
      ctx.waitUntil(pruneAccountLinks(env).catch((e) => console.log("account export prune failed", String(e).slice(0, 120))));
      // Release custom domains that are no longer covered
      ctx.waitUntil(sweepDomains(env).catch((e) => console.log("custom domain sweep failed", String(e).slice(0, 120))));
      // Apps' users' own domains (app-user-domains.ts): today's day charged
      ctx.waitUntil(appUserDomainsDaily(env).then((r) => r.charged && console.log("app user domains", JSON.stringify(r))).catch((e) => console.log("app user domains daily failed", String(e).slice(0, 120))));
      // ... and email domains (mail-domain.ts: of deleted companies, paused past the grace)
      ctx.waitUntil(sweepMailDomains(env).catch((e) => console.log("mail domain sweep failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneMailTests(env.DB).catch((e) => console.log("mail test prune failed", String(e).slice(0, 120))));
      // Expired bounces off the platform's suppression list (outreach.ts)
      ctx.waitUntil(pruneOutreach(env.DB).catch((e) => console.log("outreach prune failed", String(e).slice(0, 120))));
      // Old Stripe events, deliveries and API log lines (stripe-connect.ts)
      ctx.waitUntil(pruneStripeData(env).catch((e) => console.log("stripe prune failed", String(e).slice(0, 120))));
      // Apps' cost checked against Cloudflare's own numbers (usage-reconcile.ts)
      // A run that isn't ok tells the admins: 3 days of them pause every
      // wallet (usage.ts RECONCILE_FRESH_MS; 22-24 Dec 2026 went unnoticed)
      ctx.waitUntil(
        reconcileUsage(env, { trigger: "cron" })
          .then(async (r) => {
            if (r.ok) return;
            console.log("usage reconcile failed", String(r.error).slice(0, 200));
            const ids = (r.failedCompanies || []).slice(0, 10).map((id) => escapeHtml(id)).join(", ");
            await alertOwner(env, null, `Usage check ${r.partial ? "partial" : "failed"}: wallets pause after 3 days of this`, `<p>${escapeHtml(String(r.error || "no error given").slice(0, 300))}</p>${ids ? `<p>Not told: ${ids}</p>` : ""}<p>Runs and drift: /admin/metrics. Rerun: POST /admin/api/usage/reconcile.</p>`);
          })
          .catch((e) => console.log("usage reconcile alert failed", String(e).slice(0, 120)))
      );
      // MCP: expired codes and tokens, dead grants and clients; calls older than 30 days
      ctx.waitUntil(pruneMcpAuth(env.DB).catch((e) => console.log("mcp auth prune failed", String(e).slice(0, 120))));
      // ... after rolling the complete days up for retention (retention.ts)
      ctx.waitUntil(
        rollupFounderActivity(env.DB)
          .catch((e) => console.log("founder activity rollup failed", String(e).slice(0, 120)))
          .then(() => pruneMcpCalls(env.DB))
          .catch((e) => console.log("mcp call prune failed", String(e).slice(0, 120)))
      );
      // Daily ideas (ideas/): what came of the started ones, from the call log, and old rows
      ctx.waitUntil(settleIdeas(env.DB).then(() => pruneIdeas(env.DB)).catch((e) => console.log("ideas cron failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneMcpUploads(env.DB, env.FILES).catch((e) => console.log("mcp upload prune failed", String(e).slice(0, 120))));
      // Claude's auto-connect (claude-org.ts): used assertions, connections that no longer hold
      ctx.waitUntil(pruneAutoConnect(env).catch((e) => console.log("auto-connect prune failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneConfirmations(env.DB).catch((e) => console.log("confirmations prune failed", String(e).slice(0, 120))));
      // The usage wallet: credit past its validity (wallet.ts, credit-lots.ts)
      ctx.waitUntil(expireCredits(env.DB, Date.now(), env).catch((e) => console.log("wallet expiry failed", String(e).slice(0, 120))));
      // The social links' pages (social-link.ts): the founder's daily digest, then old links
      ctx.waitUntil(
        socialLinkDigests(env)
          .catch((e) => console.log("social link digest failed", String(e).slice(0, 120)))
          .then(() => pruneSocialLinkRows(env.DB))
          .catch((e) => console.log("social link rows prune failed", String(e).slice(0, 120)))
      );
      // LinkedIn Page choices nobody made: gone, their sign-in's token revoked
      ctx.waitUntil(pruneLinkedInPageChoices(env).catch((e) => console.log("linkedin page choice prune failed", String(e).slice(0, 120))));
      // Threads tokens renewed before their 60 days end; old Facebook and Instagram choices
      ctx.waitUntil(metaCron(env).catch((e) => console.log("meta social cron failed", String(e).slice(0, 120))));
      // Accounts through Unipile (unipile.ts): months charged, unpaid ones stopped then disconnected, Unipile's list reconciled
      ctx.waitUntil(unipileTick(env).then((r) => (r.charged || r.unpaid || r.disconnected || r.deleted) && console.log("unipile tick", JSON.stringify(r))).catch((e) => console.log("unipile tick failed", String(e).slice(0, 120))));
      // Domains bought here (domain-sales.ts): read back from Cloudflare, then
      // renewals charged 35 days before expiry, then the account reconciled
      // (whenever the registrar is set)
      if (registrarConfigured(env)) {
        ctx.waitUntil(
          (async () => {
            await refreshRegistrations(env);
            // Renewal prices read again within 60 days of the end; above the confirmed one + 10%: held for the owner's click
            const held = await checkRenewalPrices(env).catch((e) => (console.log("domain renewal prices failed", String(e).slice(0, 120)), null));
            if (held) console.log("domain renewal prices", "checked", held.checked, "held", held.held, "no price", held.unpriced);
            const r = await runDomainRenewals(env);
            if (r.charged || r.failed) console.log("domain renewals", r.charged, "charged", r.failed, "failed");
            // Failed and unpaid: retried from the wallet when it was short, the owner reminded 14 and 3 days before the end
            const f = await followFailedRenewals(env).catch((e) => (console.log("domain failed renewals failed", String(e).slice(0, 120)), null));
            if (f?.paid || f?.reminded) console.log("domain failed renewals", f.paid, "paid", f.reminded, "reminded");
            // Auto-renew off without the founder's choice (e.g. imported off): the owner told before the end
            const told = await remindAutoRenewOff(env).catch((e) => (console.log("domain auto-renew-off reminders failed", String(e).slice(0, 120)), 0));
            if (told) console.log("domain auto-renew-off reminders", told);
            await reconcileRegistrations(env);
            await checkOpenproviderBalance(env).catch((e) => console.log("openprovider balance failed", String(e).slice(0, 120)));
          })().catch((e) => console.log("domain renewals failed", String(e).slice(0, 120)))
        );
      }
      // Ads (ads-balance.ts): last month's end, in the first days of a month
      ctx.waitUntil(closeMonths(env).then((n) => n && console.log("ads months closed", n)).catch((e) => console.log("ads months not closed", String(e).slice(0, 120))));
      // Ads (ads.ts): last month's report per network to each company that ran ads (Google's and Meta's rules)
      ctx.waitUntil(reportMonth(env as any).then((n) => n && console.log("ads reports", n)).catch((e) => console.log("ads reports failed", String(e).slice(0, 120))));
      // Phone (phone.ts): the last days' calls and texts charged to the wallets
      if (phoneConfigured(env)) ctx.waitUntil(meterPhoneUsage(env).then((r) => { if (r.micros) console.log("phone usage charged", r.companies, r.micros); }).catch((e) => console.log("phone metering failed", String(e).slice(0, 120))));
      // Pricing v3: builder shares credited from the 5th, then the billing notices (billing-cycle.ts; inert without PRICING_V3_BILLING_FROM)
      ctx.waitUntil(
        creditBuilderShares(env)
          .then((r) => r.credited && console.log("builder shares credited", r.credited, r.micros))
          .catch((e) => console.log("builder share failed", String(e).slice(0, 120)))
          .then(() => billingNotices(env))
          .then((r) => r && r.sent && console.log("billing notices sent", r.sent))
          .catch((e) => console.log("billing notices failed", String(e).slice(0, 120)))
      );
      // Live Stripe onboarding unfinished after 48 hours, then 7 days: a reminder to whoever must finish it (stripe-onboarding-reminder.ts)
      ctx.waitUntil(sendOnboardingReminders(env).then((r) => r.sent && console.log("stripe onboarding reminders sent", r.sent)).catch((e) => console.log("stripe onboarding reminders failed", String(e).slice(0, 120))));
      // A live Stripe write still waiting for the founder's OK a day after their AI asked: one email per confirmation (stripe-confirm-reminder.ts)
      ctx.waitUntil(sendConfirmReminders(env).then((r) => r.sent && console.log("confirm reminders sent", r.sent)).catch((e) => console.log("confirm reminders failed", String(e).slice(0, 120))));
      // "Show revenue publicly" (revenue-public.ts): fresh numbers for the companies that show it, deleted for those that no longer do
      ctx.waitUntil(refreshPublicRevenue(env).then((r) => (r.refreshed || r.cleared || r.failed) && console.log("public revenue", JSON.stringify(r))).catch((e) => console.log("public revenue failed", String(e).slice(0, 120))));
    } else if (controller.cron === DOMAIN_CHECK_CRON) {
      // Deleted companies past their 7 days, and deletes and restores that were cut off (company-trash.ts)
      ctx.waitUntil(sweepCompanyTrash(env, (p) => ctx.waitUntil(p)).then((n) => n && console.log("company trash", n)).catch((e) => console.log("company trash failed", String(e).slice(0, 120))));
      // Who pays for a company: arrangements that ended, cards that fail, the owner's days over (payer.ts)
      ctx.waitUntil(payerSweep(env).then((r) => (r.ended || r.paused) && console.log("payers ended", r.ended, "paused", r.paused)).catch((e) => console.log("payer sweep failed", String(e).slice(0, 120))));
      // Stripe events that apps didn't take yet (stripe-connect.ts)
      ctx.waitUntil(retryStripeDeliveries(env).catch((e) => console.log("stripe delivery retry failed", String(e).slice(0, 120))));
      // Orders in other companies' apps that stopped halfway: refunded, or a person is told (app-open-pages.ts)
      ctx.waitUntil(openOrdersTick(env).then((r) => (r.over || r.person || r.stuck) && console.log("open orders", JSON.stringify(r))).catch((e) => console.log("open orders tick failed", String(e).slice(0, 120))));
      // Emails whose run in an app was cut off: to the company inbox (inbound-mail.ts)
      ctx.waitUntil(sweepAppMail(env, (p) => ctx.waitUntil(p)).then((n) => n && console.log("mail to apps, cut off and kept", n)).catch((e) => console.log("mail to apps sweep failed", String(e).slice(0, 120))));
      // ... and old payment links on a founder's own account that should be off (stripe-owner.ts)
      // ... a company whose own account is ready stops sharing it, and then the invites that waited go out (mcp-members.ts)
      ctx.waitUntil(
        settleSharedLinks(env)
          .catch((e) => console.log("stripe shared links not settled", String(e).slice(0, 120)))
          .then(() => giveOwnAccounts(env))
          .then(() => sendHeldInvites(env))
          .catch((e) => console.log("stripe links not moved, or invites not sent", String(e).slice(0, 120)))
      );
      // ... and the Connect webhook endpoints, checked at Stripe hourly
      ctx.waitUntil(checkConnectWebhooks(env).catch((e) => console.log("stripe webhook check failed", String(e).slice(0, 120))));
      // ... and new accounts whose status may be behind Stripe
      ctx.waitUntil(refreshStaleAccounts(env).catch((e) => console.log("stripe account refresh failed", String(e).slice(0, 120))));
      ctx.waitUntil(checkPendingDomains(env).catch((e) => console.log("custom domain check failed", String(e).slice(0, 120))));
      // ... and apps' users' own (app-user-domains.ts): switched-off and 7-day pending ones released, pending and live ones read again, a batch each
      ctx.waitUntil(checkAppUserDomains(env).then((r) => (r.released || r.stale) && console.log("app user domains", JSON.stringify(r))).catch((e) => console.log("app user domain check failed", String(e).slice(0, 120))));
      // Catch-alls (domain-catchall.ts): settings not at Cloudflare yet, removals, zones no longer the company's
      ctx.waitUntil(catchallTick(env).catch((e) => console.log("catch-all tick failed", String(e).slice(0, 120))));
      // Google Search Console for founders' domains (gsc.ts): new and gone domains, a few verified and pulled
      if (gscConfigured(env)) ctx.waitUntil(gscTick(env).then((r) => (r.added || r.verified || r.pulled || r.removed || r.full) && console.log("gsc tick", JSON.stringify(r))).catch((e) => console.log("gsc tick failed", String(e).slice(0, 120))));
      // Use Firmkit DNS (domain-dns-move.ts): pending zones turned active become the company's
      ctx.waitUntil(dnsMoveTick(env).catch((e) => console.log("dns move tick failed", String(e).slice(0, 120))));
      // The waiting list (waitlist.ts): welcomes that waited for a link, and notes about links that came later
      ctx.waitUntil(waitlistTick(env).then((r) => (r.welcomes || r.notes) && console.log("waitlist", JSON.stringify(r))).catch((e) => console.log("waitlist tick failed", String(e).slice(0, 120))));
      ctx.waitUntil(cleanupOAuthStates(env).catch((e) => console.log("oauth state cleanup failed", String(e).slice(0, 120))));
      // Domains bought here: registrations still running, refunds to retry (domain-sales.ts)
      // .nl (domain-openprovider.ts): moves in that are still running, renewals paid and not carried out yet
      ctx.waitUntil(transferInTick(env).catch((e) => console.log("domain move in tick failed", String(e).slice(0, 120))));
      ctx.waitUntil(carryOutRenewals(env).then((n) => n && console.log("openprovider renewals", n)).catch((e) => console.log("openprovider renewals failed", String(e).slice(0, 120))));
      if (registrarConfigured(env)) ctx.waitUntil(domainSalesTick(env).catch((e) => console.log("domain sales tick failed", String(e).slice(0, 120))));
      // Email domains that aren't verified yet (mail-domain.ts)
      // Claude's auto-connect (claude-org.ts): is each domain still the company's, asked outside about daily
      ctx.waitUntil(checkTrusts(env).then((r) => r.asked && console.log("auto-connect domains", JSON.stringify(r))).catch((e) => console.log("auto-connect domain check failed", String(e).slice(0, 120))));
      ctx.waitUntil(
        checkMailDomains(env)
          .catch((e) => console.log("mail domain check failed", String(e).slice(0, 120)))
          // Just verified: its DMARC and SPF put right where the DNS is ours
          .then(() => mailDnsTick(env))
          .catch((e) => console.log("mail dns check failed", String(e).slice(0, 120)))
          // ... then, once an hour (the :00 run), each other one once a day and those left without DMARC
          // (after the first, in one invocation: never two runs on one domain at once)
          .then(() => (new Date(controller.scheduledTime).getUTCMinutes() < 15 ? mailDnsTick(env, { all: true }) : 0))
          .catch((e) => console.log("mail dns daily failed", String(e).slice(0, 120)))
      );
      // ... and email on own domains paused or back with the owner's gate
      ctx.waitUntil(mailDomainGate(env).catch((e) => console.log("mail domain gate failed", String(e).slice(0, 120))));
      // Files of deleted apps and companies that weren't all deleted yet
      ctx.waitUntil(sweepFileCleanups(env).catch((e) => console.log("files cleanup sweep failed", String(e).slice(0, 120))));
      // ... and app databases and repos of deleted companies whose delete failed (delete-retry.ts)
      ctx.waitUntil(runDeleteRetries(env).catch((e) => console.log("delete retries failed", String(e).slice(0, 120))));
      // ... and large uploads whose session ended: what landed indexed and billed, or deleted (mcp-upload-large.ts)
      ctx.waitUntil(sweepLargeUploads(env).then((n) => n && console.log("large upload sessions closed", n)).catch((e) => console.log("large upload sweep failed", String(e).slice(0, 120))));
      // Stripe took more than the fee on new payments: the owner hears of it (fee.ts)
      ctx.waitUntil(feeOverRateAlert(env).catch((e) => console.log("fee over rate check failed", String(e).slice(0, 120))));
      // ... or less, or nothing (fee-missing.ts)
      ctx.waitUntil(missingFees(env).catch((e) => console.log("missing fee check failed", String(e).slice(0, 120))));
      // Phone (phone.ts): numbers' months, today's spend against the caps and wallets, stops lifted, grace ended
      if (phoneConfigured(env)) ctx.waitUntil(phoneTick(env).catch((e) => console.log("phone tick failed", String(e).slice(0, 120))));
      // AI on the phone (phone-ai.ts): calls that broke off with our server charged and told to their app
      if (phoneConfigured(env)) ctx.waitUntil(phoneAiTick(env).then((n) => n && console.log("phone ai: closed", n)).catch((e) => console.log("phone ai tick failed", String(e).slice(0, 120))));
      // Registrations for texting US numbers: each step as the one before is approved (texting.ts)
      if (phoneConfigured(env)) ctx.waitUntil(textingTick(env).catch((e) => console.log("texting tick failed", String(e).slice(0, 120))));
      // WhatsApp senders still registering, and the others' quality (whatsapp.ts)
      if (phoneConfigured(env)) ctx.waitUntil(whatsappTick(env).catch((e) => console.log("whatsapp tick failed", String(e).slice(0, 120))));
      // ... and the usage rows of a few companies checked against R2
      ctx.waitUntil(reconcileFileUsage(env).catch((e) => console.log("files reconcile failed", String(e).slice(0, 120))));
      // ... and the documents' images, fonts, PDFs and audio from before into R2 (doc-files.ts; off until doc_file_move's row '*' says 'run')
      ctx.waitUntil(moveDocFilesCron(env).then((r) => r.length && console.log("doc file move", JSON.stringify(r).slice(0, 300))).catch((e) => console.log("doc file move failed", String(e).slice(0, 120))));
      // Ads (ads.ts): campaigns' numbers from the networks, caps and end dates, the kill switch, closes
      ctx.waitUntil(adsTick({ ...env, adsPageFetch: selfFetch(env, ctx) } as any).then((r) => r.failed && console.log("ads tick", r.checked, "checked", r.failed, "failed")).catch((e) => console.log("ads tick failed", String(e).slice(0, 120))));
      // Calls (meet-events.ts): events apps didn't take yet, files to copy
      // or delete, calls over the day's minutes
      ctx.waitUntil(meetCron(meetEventDeps(env, (p) => ctx.waitUntil(p))).catch((e) => console.log("meet cron failed", String(e).slice(0, 120))));
      // Who joined a company through its Claude organisation: one email that says so (auto-connect-mail.ts)
      ctx.waitUntil(tellJoined(env).then((n) => n && console.log("auto-connect: told", n)).catch((e) => console.log("auto-connect mail failed", String(e).slice(0, 120))));
      // Disconnected social accounts whose data the company's object didn't delete yet: asked again (within 24 hours: social-retention.ts)
      ctx.waitUntil(sweepSocialForgets(env).then((r) => (r.done || r.failed) && console.log("social forgets", JSON.stringify(r))).catch((e) => console.log("social forget sweep failed", String(e).slice(0, 120))));
      // The social inbox (social/inbox.ts): comments, mentions and DMs read from the networks that are polled
      ctx.waitUntil(pollSocialInboxes(env).then((r) => r.added && console.log("social inbox", r.polled, "polled", r.added, "new")).catch((e) => console.log("social inbox poll failed", String(e).slice(0, 120))));
      // ... and comments on the own posts of accounts through Unipile (inbox-unipile.ts; their DMs come by webhook)
      ctx.waitUntil(pollUnipileInboxes(env).then((n) => n && console.log("unipile inbox", n, "new")).catch((e) => console.log("unipile inbox poll failed", String(e).slice(0, 120))));
    } else {
      ctx.waitUntil(runFeeRebates(env).catch((e) => console.error("stripe fee rebates failed", String(e).slice(0, 200))));
      // Agent trials not claimed in time: deleted, hourly, in batches within
      // a time budget (mcp-trial.ts)
      ctx.waitUntil(expireTrials(env, (p) => ctx.waitUntil(p)).then((n) => n && console.log("agent trials expired", n)).catch((e) => console.log("agent trial expiry failed", String(e).slice(0, 120))));
      // Account deletions cut off half-way, and wallet refunds of deleted accounts (account.ts)
      ctx.waitUntil(finishAccountDeletions(env, (p) => ctx.waitUntil(p)).catch((e) => console.log("account deletions failed", String(e).slice(0, 120))));
      // Daily ideas emails without a clear answer from the mail service (ideas/)
      ctx.waitUntil(retryIdeas(env).then((n) => n && console.log("ideas emails sent again", n)).catch((e) => console.log("ideas retry failed", String(e).slice(0, 120))));
      // Daily ideas: a run skipped or came no more, and their routines did something (ideas/; or, skipped, an approval waits)
      ctx.waitUntil(sendNews(env).then((n) => n && console.log("routines' news sent", n)).catch((e) => console.log("routines' news failed", String(e).slice(0, 120))));
      // Daily ideas: the one email a founder said yes to for this morning (ideas/)
      ctx.waitUntil(sendTastes(env).then((n) => n && console.log("ideas for this morning sent", n)).catch((e) => console.log("ideas for this morning failed", String(e).slice(0, 120))));
      // Where every founder stands, for /admin/stuck (founder-step.ts)
      ctx.waitUntil(founderStepTick(env).then((r) => (r.written || r.dropped) && console.log("founder steps", JSON.stringify(r))).catch((e) => console.log("founder steps failed", String(e).slice(0, 120))));
      // How the setup plans go, once a day (setup-measure.ts): in its own run, not the crowded 07:00 one
      if (new Date(controller.scheduledTime).getUTCHours() === 6) ctx.waitUntil(measureSetup(env).then((r) => r && console.log("setup measured", JSON.stringify(r))).catch((e) => console.log("setup measure failed", String(e).slice(0, 120))));
      // A first connection with no call after an hour: one welcome email (connect-welcome.ts)
      ctx.waitUntil(sendConnectWelcomes(env).then((n) => n && console.log("connect welcomes sent", n)).catch((e) => console.log("connect welcome failed", String(e).slice(0, 120))));
      // The interview done a day ago and no connection: one reminder (connect-reminder.ts)
      ctx.waitUntil(sendConnectReminders(env).then((n) => n && console.log("connect reminders sent", n)).catch((e) => console.log("connect reminder failed", String(e).slice(0, 120))));
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext, began = Date.now(), fresh = false): Promise<Response> {
    return siteRobots(request, await worker.serve(request, env, ctx, began, fresh));
  },

  async serve(request: Request, env: Env, ctx: ExecutionContext, began: number, fresh: boolean): Promise<Response> {
    // --- A request from the catch-all's edge worker (edge-forward.ts): the
    // visitor's own request (host, IP) when its signature is valid now,
    // else 403. Any other request: untouched ---
    const fwd = await forwardedRequest(request, env);
    if (fwd && "response" in fwd) return fwd.response;
    if (fwd) request = fwd.request;
    const url = new URL(request.url);

    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");

    // --- A host with a trailing dot (openpolsia.com.): the same address without
    // it, on every host, so pages, cookies and OAuth only ever see one name.
    // 308 for anything but GET/HEAD keeps the method and body ---
    if (url.hostname.endsWith(".") && hostname) {
      const to = new URL(url);
      to.hostname = hostname;
      const keep = request.method === "GET" || request.method === "HEAD";
      return Response.redirect(to.toString(), keep ? 301 : 308);
    }

    // --- OpenPolsia's Stripe API for companies (stripe-proxy.ts): refused from the
    // internet (apps and the AI are answered in-process). "stripe" is a
    // reserved slug (slugs.ts), so no company has this host ---
    if (hostname === STRIPE_API_HOST || (env.LOCAL_DEV === "1" && hostname === "stripe.localhost.localhost")) {
      return handleStripeApi(request, env, { via: "public", waitUntil: (p) => ctx.waitUntil(p) });
    }

    // --- The old repos host <slug>-repos.openpolsia.com (repos-host.ts): raw
    // files, the old clone address, redirects to /repo/ on the site. On the
    // platform domain, where no company host exists; in wrangler dev (all on
    // localhost.localhost) it is checked before the company hosts ---
    const reposHost = parseReposHost(hostname, env.LOCAL_DEV === "1");
    if (reposHost) return handleReposHost(request, env, reposHost);

    // --- www.openpolsia.com, www.firmkit.ai and www.firmkit.cc: on to the
    // site without www (path and query kept), so sign-in cookies are set on
    // the host Google sends people back to; www.firmkit.cc to firmkit.cc,
    // which keeps /mcp, OAuth and the callbacks (formerSiteRedirect) ---
    const www = wwwSiteOf(hostname);
    if (www) return Response.redirect(`https://${www}${url.pathname}${url.search}`, 301);

    // --- mail.firmkit.ai: on to our own company's mail app. Only a redirect:
    // app code never runs on the site's domain (hosts.ts). Not a feature for
    // other companies or names ---
    if (hostname === "mail.firmkit.ai") return Response.redirect("https://mail.firmk.it/", 302);

    // --- A former site (firmkit.cc): browsers' pages on to firmkit.ai; what
    // clients hold (MCP, OAuth, callbacks, webhooks, API) stays (brand.ts) ---
    const moved = formerSiteRedirect(request, url, hostname);
    if (moved) return moved;

    // --- openpolsia.app and firmkit.cloud themselves (and www): nothing of a
    // company's, so on to the brand's site (path and query kept; a fixed
    // host, no open redirect) ---
    if (isSitesApex(hostname)) return Response.redirect(`https://${(appsBrandOf(hostname) || DEFAULT_BRAND).siteDomain}${url.pathname}${url.search}`, 301);

    // --- Company hosts on openpolsia.com (<slug>.openpolsia.com,
    // <app>--<slug>...): moved to openpolsia.app without a redirect or a
    // second address (hosts.ts). Only openpolsia.com has OpenPolsia's
    // pages; stripe. and the repos hosts were answered above, and
    // fallback.openpolsia.com only carries founders' own domains (their
    // hostnames arrive, not this one) ---
    if (onPlatformDomain(hostname) && !isPlatformApex(hostname)) {
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" } });
    }

    // --- "Does this hostname reach us?" (domain-reach.ts), before any redirect ---
    if (url.pathname.startsWith(REACH_PATH)) {
      const answer = await reachAnswer(request, env, hostname);
      if (answer) return answer;
    }

    // --- Company websites and apps (subdomain, app hosts, custom domains):
    // static apps and worker apps without a database are answered here,
    // apps with a database by the company DO (app-edge.ts) ---
    const target = await appEdge.target(hostname, () => resolveCompanyHost(request, env, hostname), { request, waitUntil: (p) => ctx.waitUntil(p) });
    if (target instanceof Response) return target;
    if (target) return appEdge.serve(request, env, ctx, target, began, fresh);
    // Any other name on openpolsia.app (a.b.openpolsia.app, ...): never
    // OpenPolsia's own pages, which live on openpolsia.com only
    if (onSitesDomain(hostname)) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

    // The images API (image-transform.ts) is for the AI's bash and for apps,
    // which reach it in-process; from the internet it is refused
    if (url.pathname === IMAGE_TRANSFORM_PATH) return publicImageTransformResponse();
    // The files API (files.ts) likewise: for the AI's bash only
    if (url.pathname === FILES_API_PATH || url.pathname.startsWith(FILES_API_PATH + "/")) return publicFilesResponse();

    // Twilio's requests for companies' phones (phone-hook.ts): server to
    // server, Twilio's signature is the proof
    if (url.pathname.startsWith(PHONE_HOOK_PREFIX)) return handlePhoneHook(request, env, (p) => ctx.waitUntil(p));

    // Main host from here on: no state-changing requests from other sites
    if (isCrossSiteWrite(request, url)) {
      return Response.json({ error: "Cross-site request blocked" }, { status: 403 });
    }

    // The brand site's robots.txt and sitemap.xml (pages/guides.ts): the
    // landing page, pricing, docs, terms, privacy, the guides and the blog,
    // on SEO_HOME from every brand host (site-seo.ts). Founders' apps have
    // their own (app-seo.ts, above)
    if (url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" || url.pathname === "/llms.txt") {
      const xml = url.pathname === "/sitemap.xml";
      const body = xml ? sitemapXml(await sitePageDays(env.DB)) : url.pathname === "/llms.txt" ? llmsTxt(`https://${brandOfHost(hostname).siteDomain}`, autoConnectForAll(env)) : robotsTxt();
      return new Response(body, {
        headers: { "Content-Type": xml ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" }
      });
    }
    // The site's IndexNow key (site-seo.ts): public by design
    if (url.pathname === SITE_INDEXNOW_PATH) {
      return new Response(SITE_INDEXNOW_KEY, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" } });
    }
    // One address per public page: /index.html, /pricing/ and /pricing.html
    // on to / and /pricing (the blog does its own)
    if (request.method === "GET" || request.method === "HEAD") {
      const one = onePagePath(url.pathname);
      if (one) return Response.redirect(`${url.origin}${one}${url.search}`, 301);
    }

    // security.txt (RFC 9116) of the brand's site: where to report a
    // vulnerability, the policy on /security (pages/guides.ts)
    if (url.pathname === "/.well-known/security.txt") {
      return new Response(securityTxt(`https://${brandOfHost(hostname).siteDomain}`), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" }
      });
    }
    // The caller token's public keys (app-open-token.ts), on both brands:
    // any app checks a Firmkit company's Firmkit-Caller with them
    if (url.pathname === JWKS_PATH) return request.method === "GET" || request.method === "HEAD" ? jwksResponse(env) : new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    // App Provenance (app-provenance.ts): an app's signed statement
    // /provenance/<host>(.json) and the operator's keys
    // /.well-known/provenance-keys.json, for anyone (pages/provenance-page.ts).
    // Addresses resolve as visitors' do
    const sourceRes = await handleProvenanceSite(request, env, url, (host) =>
      onPlatformDomain(host) || isSitesApex(host) ? Promise.resolve(null) : appEdge.target(host, () => resolveCompanyHost(new Request(`https://${host}/`), env, host), { request, waitUntil: (p) => ctx.waitUntil(p) }),
      (p) => ctx.waitUntil(p)
    );
    if (sourceRes) return sourceRes;
    // The origins that may use our sites' passkeys, on each site: one made for
    // firmkit.ai works on openpolsia.com, one from before made for
    // openpolsia.com on firmkit.ai (stepup.ts, Related Origin Requests)
    if (url.pathname === WEBAUTHN_WELL_KNOWN_PATH && PASSKEY_HOSTS.includes(hostname) && (request.method === "GET" || request.method === "HEAD")) return webauthnWellKnown();
    // A company's public revenue (pages/revenue-page.ts): /revenue/<slug>,
    // .json and .svg, while its owner's switch is on (revenue-public.ts)
    const revenueRes = await handleRevenuePage(request, env, url, (p) => ctx.waitUntil(p));
    if (revenueRes) return revenueRes;
    // The live status and the incident history (status.ts), on both brands
    if ((url.pathname === STATUS_PATH || url.pathname === STATUS_JSON_PATH) && (request.method === "GET" || request.method === "HEAD")) {
      return handleStatus(env, url.pathname, brandOfHost(hostname));
    }

    // Favicon (main domain only; company subdomains are handled above)
    if (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico") {
      return faviconResponse();
    }
    // The logo as PNG (stores, home screens; logo.ts)
    const logo = logoResponse(url.pathname);
    if (logo) return logo;
    // Jan's video on /add/claude, its poster and captions (static/video/; first-run.ts)
    const connectVideo = await connectVideoAsset(request, env, url);
    if (connectVideo) return connectVideo;

    // --- MCP for outside agents: the endpoint (bearer tokens, mcp.ts); a
    // browser (mcpPageWanted) signed in goes to /account#agents, signed
    // out the landing page (a first visit: signup-source.ts) ---
    // (/mcp, and the addresses of the stores' editions: mcp-paths.ts)
    if (isMcpPath(url.pathname)) return mcpPageWanted(request) ? firstVisit(request, env, ctx, url, await mcpBrowserPage(request, env, ctx, url)) : handleMcp(request, env, ctx, url);
    // ... an agent's trial without a sign-in (JSON POSTs only, no cookies:
    // mcp-trial.ts)
    if (url.pathname === TRIAL_PATH) return handleTrialStart(request, env, url);
    // ... its one-time upload links (uploadLink; the link is the key, mcp-upload.ts)
    if (url.pathname.startsWith(UPLOAD_PATH)) {
      // Large files: the link's session of signed R2 links (mcp-upload-large.ts)
      const large = LARGE_UPLOAD.exec(url.pathname.slice(UPLOAD_PATH.length));
      if (large) return handleLargeUpload(request, env, ctx, large[1], large[2] as "sign" | "done", url);
      return handleMcpUpload(request, env, ctx, url);
    }
    // ... the drop zone's uploads (uploadFiles; a bearer token, CORS for the view: mcp-upload-files.ts)
    if (url.pathname === UPLOAD_FILES_PATH || url.pathname.startsWith(UPLOAD_FILES_PATH + "/")) return handleUploadFiles(request, env, ctx, url);
    // ... its download links (fileLink; signed, 15 minutes: mcp-files.ts)
    if (url.pathname.startsWith(FILE_LINK_PATH)) return handleMcpFileLink(request, env, url);
    // The connect reminders' stop link (signed; GET shows its button, the
    // POST stops, also from a mail client's one-click unsubscribe: reminder-stop.ts)
    if (url.pathname.startsWith(FOUNDER_STOP_PATH)) return handleReminderStop(request, env, url);
    // The daily ideas email's two links (no sign-in: ideas/links.ts): an
    // idea's button, and stop
    if (url.pathname.startsWith(IDEA_PATH)) return handleIdeaLink(request, env, url);
    if (url.pathname.startsWith(IDEAS_STOP_PATH)) return handleIdeasStop(request, env, url);
    // --- The links in an email to a company, sent on to its owner (email/owner-mail.ts), the same way ---
    if (url.pathname.startsWith(FOLLOW_PATH)) return handleOwnerMailFollow(request, env, url);
    if (url.pathname.startsWith(STOP_PATH)) return handleOwnerMailStop(request, env, url);
    // ... and in the emails about a company's first sign-up, sent 16-24 Dec (signup-mail.ts)
    if (url.pathname.startsWith(SIGNUP_NEXT_PATH)) return handleSignupNext(request, env, url);
    if (url.pathname.startsWith(SIGNUP_STOP_PATH)) return handleSignupStop(request, env, url);
    // ... and the live Stripe onboarding reminders' (stripe-onboarding-reminder.ts)
    if (url.pathname.startsWith(REMINDER_STOP_PATH)) return handleOnboardingReminderStop(request, env, url);

    // Sign-in on the brand's own host: firmkit.ai's session cookie is
    // firmkit.ai's (auth.ts)
    const auth = createAuth(env, url);

    // --- The sign-in page: Google, Microsoft or an emailed link, and that
    // link's page (sign-in.ts; its POSTs same-origin only, above) ---
    const signInRes = await handleSignIn(request, env, ctx, url, auth);
    if (signInRes) return signInRes;

    // --- The home page's waiting list: the form's POST, its thanks page and
    // the phone number left there (waitlist.ts; the POSTs same-origin only, above) ---
    const waitlistRes = await handleWaitlist(request, env, url, auth, (r, u, l, f) => landingPage(r, u, l, microsoftOn(env), f), ctx);
    if (waitlistRes) return waitlistRes;

    // --- The first run: /start.md (public), the interview page after sign-in
    // and the page that keeps its plan (first-run.ts; its POST same-origin only, above) ---
    const firstRunRes = await handleFirstRun(request, env, ctx, url, auth);
    if (firstRunRes) return firstRunRes;

    // --- "Get started": what to do, sign in, which AI, connected
    // (start-flow.ts; its POSTs same-origin only, above) ---
    const startRes = await handleStart(request, env, ctx, url, auth);
    if (startRes) return startRes;

    // --- /help's "Still stuck?": which stop, which AI (help-count.ts; same-origin only, above) ---
    const stuckRes = await handleHelpStuck(request, env, ctx, url, auth);
    if (stuckRes) return stuckRes;

    // ... its one-time secret links (uploadSecretLink; the link is the key
    // for curl; the page needs the person who made it, the owner or an admin
    // signed in, an open link's page nobody: mcp-secret.ts)
    if (url.pathname.startsWith(SECRET_LINK_PATH)) return handleMcpSecretLink(request, env, ctx, url, auth);
    // ... connectSocial's one-time links and the networks' callbacks (the
    // founder signed in as the owner; social-connect.ts)
    if (url.pathname.startsWith(SOCIAL_CONNECT_PATH)) {
      // ... a person's own calendar first (calendar-connect.ts)
      const calendar = await handleCalendarConnect(request, env, url, auth);
      if (calendar) return calendar;
      const social = await handleSocialConnect(request, env, ctx, url, auth);
      if (social) return social;
    }
    // ... WhatsApp's sign-up (Meta's Embedded Signup) for the company's
    // owner, signed in (whatsapp-signup.ts)
    if (url.pathname === WHATSAPP_PATH || url.pathname.startsWith(WHATSAPP_PATH + "/")) {
      const wa = await handleWhatsAppSignup(request, env, url, auth);
      if (wa) return wa;
    }
    // ... the registration for texting US numbers, one page for the
    // company's owner, signed in (texting-page.ts)
    if (url.pathname === TEXTING_PATH) {
      const texting = await handleTextingPage(request, env, ctx, url, auth);
      if (texting) return texting;
    }
    // ... AI on the phone, on or off, for the company's owner (phone-ai-page.ts)
    if (url.pathname === PHONE_AI_PATH) {
      const phoneAi = await handlePhoneAiPage(request, env, url, auth);
      if (phoneAi) return phoneAi;
    }

    // --- ... and its OAuth server with the consent page (mcp-oauth.ts) ---
    const mcpAuth = await handleMcpOAuth(request, env, url, auth, ctx);
    if (mcpAuth) return mcpAuth;
    // ... the founder's own account: the export's download link, the
    // deletion's confirm link (both emailed), the dashboard's two buttons (account-routes.ts)
    const accountRes = await handleAccountRoutes(request, env, ctx, url, auth);
    if (accountRes) return accountRes;
    // ... a company's old delete page (in emails sent before 14 Dec 2026): the
    // dashboard, whose bin asks the founder's AI to delete it
    if (/^\/dashboard\/[^/]+\/delete$/.test(url.pathname)) return Response.redirect(url.origin + "/dashboard", 302);
    if (url.pathname.startsWith(TOKEN_LINK_PATH)) return handleTokenLink(request, env, url, auth, ctx);
    // ... and an agent trial's claim link (the signed-in founder keeps the
    // company: mcp-trial.ts)
    if (url.pathname.startsWith(CLAIM_PATH)) return handleClaim(request, env, url, auth);
    // ... and the team's links: an invite (the invited person joins,
    // signed in) and an ownership transfer (the new owner accepts;
    // mcp-members.ts)
    if (url.pathname.startsWith(INVITE_PATH)) return handleInviteLink(request, env, ctx, url, auth);
    if (url.pathname.startsWith(TRANSFER_PATH)) return handleTransferLink(request, env, ctx, url, auth);
    // ... and a client's payments link (setupPayments for: no sign-in, a
    // fresh Stripe onboarding link per click; stripe-client-setup.ts)
    if (url.pathname.startsWith(PAYMENTS_SETUP_PATH)) return handlePaymentsSetupLink(request, env, url);
    // ... and the link that confirms a domain registrant's email address (no sign-in; registrant-email.ts)
    if (url.pathname.startsWith(REGISTRANT_CONFIRM_PATH)) return handleRegistrantConfirm(request, env, url);
    // ... and a live Stripe request's confirm link (the signed-in founder clicks; stripe-approval-link.ts)
    if (url.pathname.startsWith(APPROVAL_LINK_PATH)) return handleApprovalLink(request, env, url, auth, ctx);
    // ... and the founder's approvals inbox, with its passkey check (approvals.ts, stepup.ts)
    const approvalsRes = await handleApprovals(request, env, url, auth, ctx);
    if (approvalsRes) return approvalsRes;
    // ... and a wallet raise's confirm link (the signed-in founder clicks; wallet-tools.ts)
    if (url.pathname.startsWith(WALLET_LINK_PATH)) return handleWalletLink(request, env, url, auth);

    // --- Sign in with Google or Microsoft for founders' apps (app-auth.ts):
    // the broker's start (straight on to the provider), and the provider's
    // callback when the state is the broker's (Better Auth's own states
    // never are). Return addresses resolve as visitors' requests do: only
    // hosts a company serves ---
    const appAuthStart = appAuthStartProvider(url);
    if (appAuthStart || isAppAuthCallback(url)) {
      const resolve: ResolveAppHost = (to) => {
        const host = to.hostname.toLowerCase().replace(/\.$/, "");
        if (onPlatformDomain(host) || isSitesApex(host)) return Promise.resolve(null);
        return appEdge.target(host, () => resolveCompanyHost(new Request(to.toString()), env, host), { request, waitUntil: (p) => ctx.waitUntil(p) });
      };
      return appAuthStart ? handleAppAuthStart(request, env, url, resolve) : handleAppAuthCallback(request, env, url, resolve);
    }

    // Handle all Better Auth routes (/api/auth/*)
    if (url.pathname.startsWith("/api/auth")) {
      return auth.handler(request);
    }

    // --- Snap's, Microsoft's and TikTok's sign-in for ads, back to us (an admin's, once: ads-admin.ts) ---
    if (ADS_OAUTH_PATHS.includes(url.pathname)) return (await handleAdsOAuthCallback(request, env, url, auth)) || new Response("Not found", { status: 404 });

    // --- Owner admin: passkey-protected pages and the admin API (see admin.ts) ---
    const adminRes = await handleAdmin(request, env, auth, url);
    if (adminRes) return adminRes;

    // --- A company's Git repos: /repo/<slug>/<repo> pages and their clone
    // address, the team's actions under /api/repo/ (same-origin only, above),
    // the old /repos-login (repos-host.ts) ---
    const repoRes = await handleRepoSite(request, env, url, {
      viewer: async () => {
        const s = await auth.api.getSession({ headers: request.headers });
        return s ? { userId: s.user.id, email: s.user.email } : null;
      },
      signIn: async (r) => signInRedirect(request, r)
    });
    if (repoRes) return repoRes;

    // --- /dashboard/<company>[/...]: by its slug; its id or an old slug
    // answers a GET with a 301 to the slug's (company-path.ts) ---
    const dash = await dashboardRef(env.DB, request, url);
    if (dash instanceof Response) return dash;

    // --- Domains bought here: the page, the purchase form, renewal, transfer
    // out, DNS (domain-sales-routes.ts; nothing without CF_REGISTRAR_TOKEN) ---
    const salesRes = await handleDomainSalesRoutes(request, env, url, auth, dash?.id);
    if (salesRes) return auditPage(request, env, url, auth, ctx, salesRes);

    // --- Own domains: status, connect, Connect with Cloudflare, share page (see domain-routes.ts) ---
    const domainRes = await handleDomainRoutes(request, env, url, auth);
    if (domainRes) return auditPage(request, env, url, auth, ctx, domainRes);

    // --- The company page's Secrets card (account-pages.ts): the owner's
    // account secrets here, on or off; an open link cancelled; never a value.
    // Admins and the owner (members.ts); the switch: the owner (the DO
    // checks: CompanyDO.secretsCardAction). Same origin only (above) ---
    const secretsMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/secrets\/(account|cancelLink)$/);
    if (secretsMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole(env.DB, secretsMatch[1], session.user.id, "admin");
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const stub = companyDo(env, secretsMatch[1]) as unknown as { secretsCardAction(userId: string, input: Record<string, unknown>): Promise<{ ok: true } | { error: string }> };
      const out = await stub.secretsCardAction(session.user.id, { ...(body && typeof body === "object" ? body : {}), op: secretsMatch[2] });
      return auditPage(request, env, url, auth, ctx, Response.json(out, { status: "error" in out ? 400 : 200 }));
    }

    // --- The company page's card "Let your Claude team in automatically" (auto-connect-page.ts) ---
    const autoConnectRes = await handleAutoConnectPage(request, env, url, auth);
    if (autoConnectRes) return autoConnectRes;

    // --- Its Team card: an invite link, withdraw one, take someone out (team-page.ts) ---
    const teamRes = await handleTeamPage(request, env, ctx, url, auth);
    if (teamRes) return teamRes;

    // --- The company page's switch "Only use providers with a data processing agreement"
    // (customer-data.ts): admins and the owner; in the company's activity.
    // Same origin only (above) ---
    const customerDataMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/customer-data$/);
    if (customerDataMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole(env.DB, customerDataMatch[1], session.user.id, "admin", "c.id");
      if (!company) return Response.json({ error: "Only the company's owner and admins change this." }, { status: 404 });
      const body = (await request.json().catch(() => null)) as { on?: unknown; allow?: unknown } | null;
      // The owner's yes to email and to Google and Microsoft sign-in (dpa-waits.ts)
      if (body?.allow === true) {
        if (company.role !== "owner") return Response.json({ error: "Only the company's owner allows this." }, { status: 403 });
        const allowed = await allowWaiting(env.DB, customerDataMatch[1], { userId: session.user.id, label: session.user.email });
        if (allowed) await companyDo(env, customerDataMatch[1]).fetch(new Request("https://do/phone/changed", { method: "POST" })).catch(() => {});
        return Response.json({ ok: true });
      }
      if (typeof body?.on !== "boolean") return Response.json({ error: "on: true or false" }, { status: 400 });
      const out = await setCustomerData(env.DB, customerDataMatch[1], body.on, { kind: "user", userId: session.user.id, label: session.user.email, via: "page", signedIn: "website" });
      // Its apps' phone key: replaced at Twilio when it goes on (phone.ts;
      // that tells the DO), else the DO is told (it forgets its copy of the
      // switch and builds its apps' env again: apps.ts phoneKey)
      let phone: { rotated: boolean; error?: string } = { rotated: false };
      if (!("error" in out)) {
        if (out.on) phone = await phoneOffForCustomerData(env, customerDataMatch[1]).catch((e) => ({ rotated: false, error: String(e).slice(0, 200) }));
        if (!phone.rotated) ctx.waitUntil(companyDo(env, customerDataMatch[1]).fetch(new Request("https://do/phone/changed", { method: "POST" })).catch(() => {}));
      }
      if ("error" in out) return Response.json(out, { status: 400 });
      // As updateCompany says it (tools/company.ts)
      return Response.json({ ok: true, ...out, ...(phone.error ? { phoneKeyNotReplaced: PHONE_KEY_NOT_REPLACED } : {}) });
    }
    // --- The company page's switch "Forward to <their address>" (email/owner-mail.ts):
    // the owner, whose mailbox it is; in the company's activity. Same origin only (above) ---
    const ownerMailMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/owner-mail$/);
    if (ownerMailMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole(env.DB, ownerMailMatch[1], session.user.id, "owner", "c.id");
      if (!company) return Response.json({ error: "Only the company's owner changes this." }, { status: 404 });
      const body = (await request.json().catch(() => null)) as { on?: unknown; rules?: unknown; seen?: unknown } | null;
      if (typeof body?.on !== "boolean") return Response.json({ error: "on: true or false" }, { status: 400 });
      const who = { kind: "user", userId: session.user.id, label: session.user.email, via: "page", signedIn: "website" } as const;
      // rules: "Forward by rule", to other addresses; seen: the list they said yes to (mail-routes.ts)
      const out = body.rules === true ? await setForwardRules(env.DB, ownerMailMatch[1], body.on, body.seen, who) : await setOwnerMail(env.DB, ownerMailMatch[1], body.on, who);
      return "error" in out ? Response.json(out, { status: "rules" in out ? 409 : 400 }) : Response.json({ ok: true, ...out });
    }
    // --- ... and "Show revenue publicly" (revenue-public.ts): its owner only,
    // after the text they saw (agreed: true); on: the numbers at once in the
    // company's object; off: gone at once (every view checks the switch) ---
    const revenueMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/revenue-public$/);
    if (revenueMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole<{ id: string; slug: string; brand: string | null }>(env.DB, revenueMatch[1], session.user.id, "owner", "c.id, c.slug, c.brand");
      if (!company) return Response.json({ error: "Only the company's owner changes this." }, { status: 404 });
      const body = (await request.json().catch(() => null)) as { on?: unknown; agreed?: unknown } | null;
      if (typeof body?.on !== "boolean") return Response.json({ error: "on: true or false" }, { status: 400 });
      const page = revenueUrl(brandOf(company.brand), company.slug);
      if (body.on && body.agreed !== true) return Response.json({ error: `Read and agree first: ${revenueConfirmText(page)}` }, { status: 400 });
      const out = await setRevenuePublic(env.DB, company.id, body.on, { userId: session.user.id, label: session.user.email }, revenueConfirmText(page));
      if ("error" in out) return Response.json(out, { status: 400 });
      if (out.on) ctx.waitUntil(refreshInObject(env, company.id, "on").catch((e) => console.error("revenue snapshot not made", company.id, String(e).slice(0, 160))));
      else ctx.waitUntil(clearRevenue(env, company.id).catch((e) => console.error("revenue snapshot not deleted", company.id, String(e).slice(0, 160))));
      return Response.json({ ok: true, on: out.on, ...(out.on ? { page } : {}) });
    }
    // --- ... and "Share them", their own social accounts, for who joined by
    // auto-connect (social/join-share.ts). Same origin only (above) ---
    const mySocialsMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/my-socials$/);
    if (mySocialsMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole<{ id: string; slug: string }>(env.DB, mySocialsMatch[1], session.user.id, "member", "c.id, c.slug");
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      await shareSocials(env.DB, company.id, session.user);
      return new Response(null, { status: 303, headers: { Location: companyPath(company), "Cache-Control": "no-store" } });
    }
    // --- The company page's DPA card (company-dpa.ts): the owner and admins
    // accept it for the business; in the company's activity. Same origin
    // only (above) ---
    const dpaMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/dpa$/);
    if (dpaMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await companyWithRole<{ id: string; slug: string }>(env.DB, dpaMatch[1], session.user.id, "admin", "c.id, c.slug");
      if (!company) return Response.json({ error: "Only the company's owner and admins accept this." }, { status: 404 });
      const input = dpaInput((await request.json().catch(() => null)) as Record<string, unknown> | null);
      if ("error" in input) return Response.json(input, { status: 400 });
      const out = await acceptDpa(env, dpaMatch[1], input, { kind: "user", userId: session.user.id, label: session.user.email, via: "page", signedIn: "website" });
      if ("error" in out) return Response.json(out, { status: 400 });
      return Response.json({ ok: true, version: out.version, acceptedAt: out.acceptedAt, copy: dpaPath(company) });
    }
    // --- A company that holds customer data: a connection's person confirms
    // their AI account is covered by a DPA (attest.ts) ---
    const attestRes = await handleAttest(request, env, url, auth);
    if (attestRes) return attestRes;
    // --- An EU company's block of AI and phone outside the EU, by its owner on
    // the company page; its page from before leads there (outside-eu-switch.ts) ---
    const oldOutsideEu = outsideEuOldAddress(url);
    if (oldOutsideEu) {
      // (signed out: as the company page answers, and back here, which keeps the card's anchor)
      if (request.method === "GET" && !(await auth.api.getSession({ headers: request.headers }))) return firstVisit(request, env, ctx, url, signInRedirect(request, url.pathname));
      return new Response(null, { status: 303, headers: { Location: oldOutsideEu, "Cache-Control": "no-store" } });
    }
    const outsideEuRes = await handleOutsideEuSwitch(request, env, url, auth, ctx);
    if (outsideEuRes) return outsideEuRes;

    // --- Email on own domains: set up, check, remove (see mail-domain-routes.ts) ---
    const mailRes = await handleMailDomainRoutes(request, env, url, auth);
    if (mailRes) return auditPage(request, env, url, auth, ctx, mailRes);

    // --- Unsubscribe from a company's app email: the List-Unsubscribe link
    // (one-click POST, or a page with a button; signed, no session; app-mail.ts) ---
    if (url.pathname === UNSUBSCRIBE_PATH && (request.method === "GET" || request.method === "POST")) {
      return handleUnsubscribe(request, env);
    }
    // --- Opting out of a company's email: the link in mail to a sign-up, and
    // in earlier outreach email (a page with a button; one-click POST; signed, no session;
    // outreach.ts) ---
    if (url.pathname === OUTREACH_OPTOUT_PATH && (request.method === "GET" || request.method === "POST")) {
      return handleOutreachOptOut(request, env);
    }
    // --- An outside address confirms it takes a company's forwarded mail
    // (a page with a button; the token from our email, no session;
    // mail-routes.ts) ---
    if (url.pathname === FORWARD_CONFIRM_PATH && (request.method === "GET" || request.method === "POST")) {
      return handleForwardConfirm(request, env);
    }
    // --- A company's newsletter: the confirm link of a sign-up (double
    // opt-in) and the unsubscribe link (one-click POST); signed, no session
    // (newsletter.ts) ---
    if (url.pathname === LIST_CONFIRM_PATH || url.pathname === LIST_UNSUBSCRIBE_PATH) {
      const page = await handleListPage(request, env);
      if (page) return page;
    }

    // --- Resend inbound webhook: email to companies' own domains (no auth,
    // signature verified; see inbound-mail.ts) ---
    if (url.pathname === "/webhooks/resend-inbound" && request.method === "POST") {
      return handleResendInbound(request, env, (p) => ctx.waitUntil(p));
    }

    // --- A founder's Telegram bot: what people write to it (no auth: the
    // secret Telegram sends back is checked; social/inbox-telegram.ts) ---
    if (url.pathname.startsWith(TELEGRAM_HOOK_PATH)) return handleTelegramWebhook(request, env, (p) => ctx.waitUntil(p));

    // --- RealtimeKit's webhook: events of the companies' calls, forwarded
    // to their apps (no auth, RSA signature verified; meet-events.ts) ---
    if (url.pathname === MEET_WEBHOOK_PATH && request.method === "POST") {
      return handleMeetWebhook(request, meetEventDeps(env, (p) => ctx.waitUntil(p)));
    }

    // --- Unipile's webhooks and sign-in results (the Unipile-Auth header,
    // or the notify URL's signature; unipile-connect.ts) ---
    if (url.pathname.startsWith("/webhooks/unipile")) {
      const hook = await handleUnipileHook(request, env, url);
      if (hook) return hook;
    }

    // --- The BV's Stripe webhook for ads (no auth, signature verified; ads-stripe-hook.ts) ---
    if (url.pathname === ADS_STRIPE_HOOK_PATH && request.method === "POST") return handleAdsStripeWebhook(request, env);

    // --- Stripe webhook (no auth, signature verified) ---
    if (url.pathname === "/api/webhooks/stripe" && request.method === "POST") {
      return handleWebhook(env, request);
    }
    // --- Stripe Connect webhook: events of companies' accounts, forwarded
    // to their apps (no auth, signature verified; stripe-connect.ts) ---
    const connectHook = url.pathname.match(new RegExp(`^${CONNECT_WEBHOOK_PATH}/(test|live)$`));
    if (connectHook && request.method === "POST") {
      return handleConnectWebhook(request, env, connectHook[1] as "test" | "live", (p) => ctx.waitUntil(p));
    }

    // --- The founder revokes an outside agent ("Connected agents"; a grant
    // is the user's: only their own; same-site writes only; mcp-oauth.ts) ---
    const userGrantMatch = url.pathname.match(/^\/api\/mcp\/grants\/([^/]+)\/revoke$/);
    if (userGrantMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      return (await revokeGrant(env.DB, userGrantMatch[1], session.user.id)) ? Response.json({ ok: true }) : Response.json({ error: "Not found" }, { status: 404 });
    }
    // ... all of one client's at once (/account's Revoke all): the listed
    // ids, each as above (only the founder's own; another's is left alone)
    if (url.pathname === "/api/mcp/grants/revoke" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const body = await request.json<{ ids?: unknown }>().catch(() => ({}) as { ids?: unknown });
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 100))].slice(0, MAX_GRANTS_PER_USER) : [];
      if (!ids.length) return Response.json({ error: "No agents given." }, { status: 400 });
      let revoked = 0;
      for (const id of ids) if (await revokeGrant(env.DB, id, session.user.id)) revoked++;
      return revoked ? Response.json({ ok: true, revoked }) : Response.json({ error: "Not found" }, { status: 404 });
    }
    // --- Live payments: the founder onboards with Stripe (owner only).
    // POST {country} makes the account and answers an onboarding link; GET
    // (Stripe's return and refresh address, setupPayments' link) makes a
    // new link, or goes back to the dashboard once onboarding is done ---
    const onboardMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/stripe\/onboard$/);
    if (onboardMatch && (request.method === "POST" || request.method === "GET")) {
      const session = await auth.api.getSession({ headers: request.headers });
      // Signed out on a GET (the onboarding reminder's link): sign in, then back here
      if (!session && request.method === "GET") return signInRedirect(request, url.pathname);
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ? AND user_id = ?`).bind(onboardMatch[1], session.user.id).first<{ id: string; slug: string }>();
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      const dashboard = url.origin + companyPath(company);
      const links = { returnUrl: `${url.origin}/api/company/${company.id}/stripe/onboard`, refreshUrl: `${url.origin}/api/company/${company.id}/stripe/onboard` };
      if (request.method === "GET") {
        const acct = await getAccount(env.DB, company.id, "live");
        if (!acct) return Response.redirect(dashboard, 302);
        // Live payments being set up in a client's name (setupPayments for):
        // their form, never the founder's (stripe-client-setup.ts)
        // Get paid says where it stands: theirs to finish, done (then make something to buy), or try again (get-paid.ts)
        const paid = `${url.origin}${GET_PAID_PATH}?company=${encodeURIComponent(company.id)}`;
        if (acct.onboarding_for_email || acct.onboarded_by_email || acct.created_for_email) return Response.redirect(paid, 302);
        const fresh = await refreshAccount(env, company.id, "live").catch(() => acct);
        if (fresh?.details_submitted) return Response.redirect(paid, 302);
        const r = await startLiveOnboarding(env, company.id, links).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 200), status: 502 }));
        return "url" in r ? Response.redirect(r.url, 302) : Response.redirect(`${paid}&payments=error`, 302);
      }
      const body = await request.json<{ country?: unknown; own?: unknown }>().catch(() => ({}) as { country?: unknown; own?: unknown });
      // Selling through the founder's own Stripe account: not a second one by
      // accident (it would take its live payments over); only when asked for (get-paid.ts)
      if (body.own !== true && (await sellsThroughOwner(env, company.id))) return Response.json({ error: OWNER_ACCOUNT_REFUSAL }, { status: 409 });
      // A new account needs a country Stripe takes: checked before anything is retired
      const country = typeof body.country === "string" ? body.country.trim().toUpperCase() : "";
      const live = await getAccount(env.DB, company.id, "live");
      if (!live || live.created_for_email) {
        if (!/^[A-Z]{2}$/.test(country)) return Response.json({ error: "Choose the country of your business first." }, { status: 400 });
        const no = stripeCountryRefusal(country);
        if (no) return Response.json({ error: no }, { status: 400 });
      }
      // In the founder's own name: read fresh; not over a client's form they
      // opened or Stripe verified; an account made for a client is replaced
      const own = await prepareOwnName(env, company.id);
      if ("error" in own) return Response.json({ error: own.error }, { status: own.status });
      const r = await startLiveOnboarding(env, company.id, { ...links, country: country || undefined, email: session.user.email || undefined, replaces: own.replaces }).catch(
        (e) => ({ error: `Stripe isn't available right now: ${String((e as Error)?.message || e).slice(0, 200)}`, status: 502 })
      );
      return "url" in r ? Response.json({ url: r.url }) : Response.json({ error: r.error }, { status: r.status });
    }

    // --- The founder's billing page: on to Stripe's portal, or the free
    // plan with Subscribe (signed in; mcp-account.ts) ---
    if (url.pathname === BILLING_PATH) return handleBillingPage(request, env, url, auth);
    // ... and who pays for one company: someone in the team accepts it
    // there, themselves (payer-routes.ts)
    if (url.pathname.startsWith(PAYER_PATH)) return handlePayerPage(request, env, url, auth);

    // --- The terms: the dashboard's OK (terms-versions.ts). Signed in,
    // same-origin (isCrossSiteWrite above), only a version the founder was
    // notified of, or the one in force when they never accepted any ---
    if (url.pathname === "/api/terms/accept" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const out = await acceptTerms(env.DB, session.user.id, await request.json().catch(() => null));
      return "error" in out ? Response.json({ error: out.error }, { status: out.status }) : Response.json(out);
    }

    // --- Billing: Stripe's portal (the old dashboard's Billing link;
    // subscribing goes through the billing tool over MCP) ---
    if (url.pathname.startsWith("/api/billing")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      const returnUrl = url.origin + "/dashboard";

      if (url.pathname === "/api/billing/portal" && request.method === "POST") {
        const customerId = await createOrGetCustomer(env, session.user.id, session.user.email);
        const portalUrl = await createPortalSession(env, customerId, returnUrl);
        return Response.json({ url: portalUrl });
      }

      return new Response("Not found", { status: 404 });
    }

    // --- The dashboard (pages/account-pages.ts): /dashboard lists the
    // founder's companies with their live domains, /dashboard/:slug (and its
    // old /documents, /emails, /tasks) is one company's addresses; also
    // where Stripe's and Cloudflare's return addresses land.
    // /dashboard/:slug/domain is the domain page: Connect with Cloudflare
    // comes back there (its result, the question whether to replace a DNS
    // record, email on the domain; domain-routes.ts) ---
    // --- An app's preview from /dashboard (overview.ts appPreviewPath): its
    // address holds a token kept in the company DO, so the link is ours;
    // anyone in the company (members.ts) is sent on to it ---
    const previewMatch = url.pathname.match(/^\/dashboard\/app\/([^/]+)\/([^/]+)\/preview$/);
    if (previewMatch && (request.method === "GET" || request.method === "HEAD")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return firstVisit(request, env, ctx, url, signInRedirect(request, url.pathname));
      const dec = (v: string) => {
        try {
          return decodeURIComponent(v);
        } catch {
          return "";
        }
      };
      const companyId = dec(previewMatch[1]);
      const company = await companyWithRole<{ id: string; slug: string }>(env.DB, companyId, session.user.id, "member", "c.id, c.slug");
      if (!company) return new Response("Not found", { status: 404 });
      const stub = companyDo(env, companyId) as unknown as { appPreviewUrl(name: string): Promise<string | null> };
      const to = await stub.appPreviewUrl(dec(previewMatch[2])).catch(() => null);
      if (!to) return Response.redirect(url.origin + companyPath(company), 302);
      return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }

    // --- Get paid: the dashboard's straight way to Stripe's form, or back
    // into it, then something to buy (get-paid.ts) ---
    if (url.pathname === GET_PAID_PATH && request.method === "GET") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return signInRedirect(request, url.pathname + url.search);
      const brand = brandOfHost(hostname);
      const clients = await connectedClients(env.DB, session.user.id).catch(() => []);
      // Where this visit comes from: the country Stripe's form opens for when none is kept (a guess: it waits for their click),
      // and kept only after the page is made, so this visit never counts as a kept country (founder-country.ts)
      const out = await getPaid(env, { userId: session.user.id, name: session.user.name, url, brand, routines: { clients, lang: langOf(request), phone: isPhone(request) }, requestCountry: countryOf(request) });
      ctx.waitUntil(recordCountry(env.DB, session.user.id, request));
      if ("redirect" in out) return new Response(null, { status: 302, headers: { Location: out.redirect, "Cache-Control": "no-store" } });
      const body = signedInPage({ title: "Get paid", brand, email: session.user.email, me: session.user, body: out.body, scripts: out.scripts, approvals: await pendingCount(env.DB, session.user.id) });
      return new Response(body, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" } });
    }

    // --- What a company still needs set up, a button each (connect-setup.ts):
    // the link the founder's AI gives once a chat; POST: a network's Connect ---
    if (url.pathname === SETUP_PATH && (request.method === "GET" || request.method === "POST")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        request.body?.cancel().catch(() => {});
        return signInRedirect(request, url.pathname + url.search);
      }
      const brand = brandOfHost(hostname);
      const headers = { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" };
      let error: string | null = null;
      if (request.method === "POST") {
        const fields = new URLSearchParams(await request.text().catch(() => ""));
        const out = await connectPost(env, { userId: session.user.id, fields, origin: connectOrigin(env, url) });
        // The link asked for: their next step moves on now
        if ("to" in out) ctx.waitUntil(refreshStep(env, session.user.id).catch((e) => console.error("step not refreshed", String(e).slice(0, 120))));
        if ("to" in out) return new Response(null, { status: 303, headers: { Location: out.to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
        error = out.error;
        if (out.company) url.searchParams.set("company", out.company);
      }
      const clients = await connectedClients(env.DB, session.user.id).catch(() => []);
      const out = await connectPage(env, { userId: session.user.id, url, brand, routines: { clients, lang: langOf(request), phone: isPhone(request) }, waitUntil: (p) => ctx.waitUntil(p), error });
      if ("redirect" in out) return new Response(null, { status: 302, headers: { Location: out.redirect, "Cache-Control": "no-store" } });
      const body = signedInPage({ title: "Set up", brand, email: session.user.email, me: session.user, body: out.body, scripts: out.scripts, approvals: await pendingCount(env.DB, session.user.id) });
      return new Response(body, { status: error ? 400 : 200, headers });
    }

    // --- Get paid: this company's verified account becomes the founder's
    // for all companies they run alone (stripe-owner.ts makeOwnerAccount),
    // by the owner, same-origin, with their passkey ---
    if (url.pathname === GET_PAID_OWNER_API && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const body = await request.json<{ company?: unknown; seller?: unknown }>().catch(() => null);
      const companyId = typeof body?.company === "string" ? body.company : "";
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<{ id: string }>();
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      // The MCP's rule (stripe-tools.ts setupPayments seller): only a company nobody else is or was in
      if (!(await aloneIn(env, company.id))) return Response.json({ ok: false, error: "Somebody else is or was in this company: use the account of one only you are in." }, { status: 409 });
      if (!(await useStepup(request, env, session.user.id, FOR_OWNER_ACCOUNT))) return Response.json({ ok: false, error: "This needs your passkey.", verify: verifyHref(`${GET_PAID_PATH}?company=${company.id}`), purpose: FOR_OWNER_ACCOUNT }, { status: 403, headers: { "Cache-Control": "no-store" } });
      const r = await makeOwnerAccount(env, { companyId: company.id, userId: session.user.id, seller: String(body?.seller ?? ""), supportEmail: session.user.email });
      return "error" in r ? Response.json({ ok: false, error: r.error }, { status: 400 }) : Response.json({ ok: true }, { headers: { "Set-Cookie": STEPUP_CLEAR } });
    }

    const dashboardMatch = url.pathname.match(/^\/dashboard(?:\/([^/]+)(?:\/(documents|emails|tasks|domain|dpa))?)?\/?$/);
    if (dashboardMatch) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return firstVisit(request, env, ctx, url, signInRedirect(request, url.pathname + url.search));
      }
      if (dashboardMatch[2] === "domain") {
        // Domains are the company's settings: its admins too (members.ts)
        const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, dash?.id || "", session.user.id, "admin");
        if (!company) return Response.redirect(url.origin + "/dashboard", 302);
        return domainPage(env, url, session.user, company);
      }
      if (dashboardMatch[2] === "dpa") {
        // The filled-in DPA (company-dpa.ts): anyone in the team
        const company = await companyWithRole<{ id: string; name: string; slug: string; owner_email: string | null; owner_created: string | null }>(
          env.DB,
          dash?.id || "",
          session.user.id,
          "member",
          `c.id, c.name, c.slug, (SELECT email FROM "user" WHERE id = c.user_id) AS owner_email, (SELECT createdAt FROM "user" WHERE id = c.user_id) AS owner_created`
        );
        if (!company) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
        const copy = await dpaCopyHTML(env, { company, ownerEmail: company.owner_email, ownerCreatedAt: String(company.owner_created || ""), accepted: await lastDpa(env.DB, company.id), brand: brandOfHost(hostname) });
        return new Response(copy, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "X-Robots-Tag": "noindex" } });
      }
      // The terms, when they never accepted any (an account from before
      // sign-in asked), else new ones they were notified of and haven't OK'd
      // (terms-versions.ts): one line with OK, nothing waits for it
      const never = await unacceptedTerms(env.DB, session.user.id);
      const terms = never ? { id: never, agree: true as const } : await pendingTerms(env.DB, session.user.id);
      // In the host's brand (brand.ts): the page's own text only
      // What waits for their passkey, across their companies (confirmations.ts): the header's Approvals badge
      const connected = url.searchParams.get("own") === "1" && (await connectedSince(env.DB, session.user.id, Date.now() - CONNECT_BACK_SECONDS * 1000));
      const page = { email: session.user.email, me: session.user, notice: movedNotice(url.searchParams, { lang: langOf(request), connected }), brand: brandOfHost(hostname), terms, approvals: await pendingCount(env.DB, session.user.id) };
      const html = (s: string) => new Response(s, { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" } });
      // /dashboard/<company>: one company of theirs (any role), else the list
      if (dashboardMatch[1]) {
        const company = await companyOverview(env.DB, session.user.id, dash?.id || "", page.brand.siteDomain);
        if (!company) return Response.redirect(url.origin + "/dashboard", 302);
        // Its secrets' names and levels, for admins and the owner (members.ts)
        const secrets =
          company.role === "owner" || company.role === "admin"
            ? await Promise.resolve()
                .then(() => (companyDo(env, company.id) as unknown as { secretsCard(userId: string): Promise<SecretsCardView> }).secretsCard(session.user.id))
                .catch(() => null)
            : null;
        // Its team, for the owner and admins (team-page.ts), and who pays (payer-of.ts): the
        // owner's part of that card; someone in the team who may: the link
        const team: TeamCardView | null = company.role === "member" ? null : await teamView(env.DB, company.id, company.role);
        let pay: "may" | "pays" | null = null;
        if (await payersReady(env).catch(() => false)) {
          const [who, may] = await Promise.all([payerOf(env, company.id), rightHolders(env.DB, company.id)]);
          if (company.role === "owner") team!.pay = { may: [...may], pays: who?.userId ?? null, grace: who?.grace ? { until: who.grace.endsAt, paused: who.grace.paused } : null };
          else if (may.has(session.user.id)) pay = who?.arrangement ? (who.userId === session.user.id ? "pays" : null) : "may";
        }
        // The switch "Only use providers with a data processing agreement" (customer-data.ts): admins and the owner
        const customerData = company.role === "owner" || company.role === "admin" ? await customerDataCard(env, company.id).catch(() => null) : null;
        // Their own AI connections still to confirm for it (ai-confirm.ts)
        const [confirmAI] = await toConfirmOr(env, session.user.id, company.id);
        // An EU company: does its owner block AI and phone outside the EU (outside-eu.ts), and
        // for the owner, before they turn it on, what that stops
        const outsideEu = await outsideEuState(env.DB, company.id)
          .then(async (s) => {
            if (!s.eu) return null;
            if (company.role !== "owner" || s.blocked) return { blocked: s.blocked, waits: s.waits };
            const [stops, phoneOff, passkey] = await Promise.all([outsideEuStops(env, company.id), phoneStillOff(env, company.id), passkeyFirst(env.DB, session.user.id).catch(() => undefined)]);
            return { blocked: false, stops, phoneOff, passkey };
          })
          .catch(() => "unread" as const);
        // Its email, also to the owner's own mailbox (email/owner-mail.ts)
        const forward = company.role === "owner" ? await ownerMail(env.DB, company.id).catch(() => null) : null;
        // ... and by its rules, to other addresses
        const rules = company.role === "owner" ? await forwardRules(env.DB, company.id).catch(() => null) : null;
        // "Show revenue publicly": the owner's switch; the others see the page's link while it is on
        const revenueOn = await revenueSwitch(env.DB, company.id).catch(() => null);
        const revenueAt = revenueUrl(page.brand, company.slug);
        // ... and for the owner while on, why there are no numbers (yet)
        const revenueState = revenueOn?.on && company.role === "owner" ? await revenueStateOf(env, company.id) : null;
        const revenue =
          revenueOn && (company.role === "owner" || revenueOn.on)
            ? { on: revenueOn.on, owner: company.role === "owner", url: revenueAt, confirm: revenueConfirmText(revenueAt), label: REVENUE_SWITCH_LABEL, ...(revenueOn.on && company.role === "owner" ? { status: revenueStatusLine(revenueState) } : {}) }
            : null;
        // Their Claude team, in by itself (claude-org.ts): admins and the owner;
        // also while it is off, when "Only our organisation's AI" (ai-access.ts) is on: its switch is there
        const autoConnect = company.role !== "member" && (autoConnectFor(env, company.id) || (await hasTrust(env.DB, company.id)) || (await aiManaged(env.DB, company.id).catch(() => false))) ? await autoConnectView(env, company.id).catch(() => null) : null;
        // Members' own accounts in its inbox (social/inbox-share.ts): who joins reads them; the viewer's own, not asked yet
        if (team) team.reads = (await sharedNow(env, company.id, session.user.id))?.names ?? null;
        // ... and whose calendars it can use (calendar/calendar-share.ts)
        const calendars = await calendarsIn(env.DB, { companyId: company.id });
        if (team && calendars.length) team.calendars = { rows: calendars, me: session.user.id, seen: (await calendarsNow(env.DB, company.id, session.user.id))?.names ?? null };
        const calendarAsk = calendars.find((r) => r.userId === session.user.id && r.others && !r.chosen && r.level !== "on") ?? null;
        const shareAsk = [...new Set((await sharesOf(env, { userId: session.user.id })).filter((s) => s.company === company.id && s.others && !s.chosen && !s.on).map((s) => ownLabel(s.account)))];
        // Joined by auto-connect: their own social accounts that wait for their yes (social/join-share.ts)
        const heldSocial = company.role === "owner" ? [] : await heldSocials(env.DB, session.user.id, company.id);
        // The DPA accepted for it (company-dpa.ts): the form for admins and the owner, the state for
        // everyone. The saved details fill it in for the owner only: they can be a person's home address
        const dpa = await Promise.all([lastDpa(env.DB, company.id), dpaText(env), company.role === "owner" ? savedDetails(env.DB, company.id) : null])
          .then(([last, now, saved]) => ({ last, changed: dpaChanged(last, now), saved }))
          .catch(() => null);
        // Its one next step (founder-step.ts) and its setup plan (setup-plan.ts), for the owner: the
        // Setup card, with the Next line above it for a step that guards the plan, in the AI they used last
        const [step, clients, setup] = company.role === "owner" ? await Promise.all([dashboardStep(env, session.user.id, Date.now(), company.id), connectedClients(env.DB, session.user.id).catch(() => []), planFor(env, { companyId: company.id, object: true, waitMs: PLAN_WAIT_MS })]) : [null, [], null];
        return html(companyPageHTML({ ...page, notice: movedNotice(url.searchParams), company, step, setup, routines: { clients, lang: langOf(request), phone: isPhone(request) }, secrets, team, autoConnect, autoConnectDocs: autoConnectForAll(env), pay, customerData, confirmAI, heldSocial, shareAsk, calendarAsk, outsideEu, forward, forwardRules: rules, revenue, dpa, ownerEmail: company.role === "owner" ? session.user.email : null, mail: mailNumbersLine(await mailNumbers(env.DB, company.id)) }));
      }
      const [companies, loose, clients, ideas, last, founder, country, money, confirmAI] = await Promise.all([
        accountOverview(env.DB, session.user.id, page.brand.siteDomain),
        looseDomains(env.DB, session.user.id),
        connectedClients(env.DB, session.user.id).catch((e) => {
          console.error("connected clients not read", String(e).slice(0, 120));
          return null;
        }),
        ideasStatus(env.DB, session.user.id).catch(() => null),
        lastIdeas(env.DB, session.user.id).catch(() => null),
        dashboardPlace(env, session.user.id),
        stripeCountryFor(env.DB, session.user.id, countryOf(request)),
        // A declined card or no credit left: one line to /billing (billing-cycle.ts)
        moneyLine(env, session.user.id).catch(() => null),
        // Companies that wait for their word about their AI (ai-confirm.ts)
        toConfirmOr(env, session.user.id).then(toAsk)
      ]);
      // Get paid (get-paid.ts): an owner with nothing to buy yet; in the head unless the Next line has it
      const getPaidOn = companies.some((c) => c.role === "owner") && !founder?.milestones.offer;
      const forAll = getPaidOn ? await formIsForAll(env, session.user.id, companies.filter((c) => c.role === "owner").map((c) => c.id)) : false;
      // (Stripe's form begun, for a country they picked: where they signed up from says nothing then)
      const payCountry = (founder?.milestones.payForm || founder?.step === "payForm") && noStripeIn(country.country) ? null : country;
      const getPaidHere = getPaidOn ? { country: payCountry, head: !(founder?.step && PAID_STEPS.includes(founder.step)), forAll } : undefined;
      // An owner without a passkey: asked early, since it waits 24 hours; one that waits: with Remove it (stepup.ts)
      const passkey = await passkeyLine(env.DB, session.user.id, companies.some((c) => c.role === "owner"));
      // On the waiting list (waitlist.ts): its block instead of Get started;
      // invited: the invite; on the way to another page (own): only to go back
      const stands = companies.length ? "in" : await standing(env, session.user.id);
      const invites = stands === "invited" ? await invitesOf(env.DB, session.user.id) : [];
      const passing = stands === "waiting" && url.searchParams.has("own");
      const waits = stands === "waiting" && !passing;
      if (waits) ctx.waitUntil(seenWaiting(env, session.user, page.brand, Date.now(), langOf(request)));
      const waiting = waits ? { ...(await waitingView(env.DB, session.user.id)), lang: langOf(request) } : null;
      return html(dashboardHTML({ ...page, money, confirmAI, companies, loose, passkey, waiting, invites, passing, step: founder?.step ?? null, stepCompany: founder?.company, getPaid: getPaidHere, ...(clients ? { routines: { clients, ideas, last, lang: langOf(request), phone: isPhone(request), timeZone: validTimeZone(request.cf?.timezone) } } : {}) }));
    }

    // --- "later" on the dashboard's Next line: that step hidden a few weeks (founder-step.ts) ---
    if (url.pathname === STEP_LATER_PATH && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return signInRedirect(request, "/dashboard");
      const step = String((await request.formData().catch(() => null))?.get("step") || "");
      await stepLater(env.DB, session.user.id, step).catch((e) => console.error("step later not kept", String(e).slice(0, 120)));
      // (the first day's post makes way for the step after it)
      await refreshStep(env, session.user.id).catch((e) => console.error("step not refreshed", String(e).slice(0, 120)));
      // Back to the page it was on (a company's has its own Next line)
      const from = URL.canParse(request.headers.get("referer") || "") ? new URL(request.headers.get("referer")!) : null;
      return new Response(null, { status: 303, headers: { Location: from?.origin === url.origin && /^\/dashboard(\/[^/]+)?$/.test(from.pathname) ? from.pathname : "/dashboard", "Cache-Control": "no-store" } });
    }

    // --- The Setup card's "Not for us", or its undo (connect-setup.ts
    // setupHidePost): signed in, same origin (isCrossSiteWrite), the owner ---
    if (url.pathname === SETUP_HIDE_PATH && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        request.body?.cancel().catch(() => {});
        return signInRedirect(request, "/dashboard");
      }
      const fields = new URLSearchParams(await request.text().catch(() => ""));
      const out = await setupHidePost(env, { userId: session.user.id, fields, referer: request.headers.get("referer"), origin: url.origin });
      if ("error" in out) return new Response(out.error, { status: out.status, headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" } });
      return new Response(null, { status: 303, headers: { Location: out.to, "Cache-Control": "no-store" } });
    }

    // --- The Next line's quiet answer: "Always allow is on", which we can't
    // see ourselves (founder-step.ts, the voice track) ---
    if (url.pathname === STEP_SAID_PATH && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return signInRedirect(request, "/dashboard");
      const what = String((await request.formData().catch(() => null))?.get("what") || "");
      if (what === "allow") {
        await recordFunnel(env.DB, session.user.id, "voice", { feature: "allow" });
        await refreshStep(env, session.user.id).catch((e) => console.error("step not refreshed", String(e).slice(0, 120)));
      }
      return new Response(null, { status: 303, headers: { Location: "/dashboard", "Cache-Control": "no-store" } });
    }

    // --- Log out (the menu's button, account-nav.ts): a form POST, same
    // origin only (isCrossSiteWrite), then the landing page, or with
    // then=sign-in (an empty dashboard's Use another account) the sign-in
    // page with Google's account chooser; a GET signs nobody out ---
    if (url.pathname === SIGN_OUT_PATH) {
      if (request.method !== "POST") return Response.redirect(url.origin + "/dashboard", 302);
      const body = await request.text().catch(() => "");
      const toSignIn = body.length <= 200 && new URLSearchParams(body).get("then") === SIGN_OUT_THEN_SIGN_IN;
      const out = await signOutResponse(auth, request, toSignIn ? `${url.origin}${SIGN_IN_PATH}?next=%2Fdashboard&switch=1` : url.origin + "/");
      for (const c of endConnect(request, url)) out.headers.append("Set-Cookie", c);
      return out;
    }

    // --- The account page (pages/account-pages.ts): Connected agents,
    // Personal socials, Export my data and Delete my account, buttons for
    // the POSTs of account-routes.ts ---
    if (url.pathname === ACCOUNT_PATH && (request.method === "GET" || request.method === "HEAD")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return firstVisit(request, env, ctx, url, signInRedirect(request, url.pathname));
      return new Response(accountPageHTML({ email: session.user.email, me: session.user, approvals: await pendingCount(env.DB, session.user.id), brand: brandOfHost(hostname), intro: await introOf(env.DB, session.user.id), confirmInChat: await confirmInChatOn(env.DB, session.user.id), grants: await listUserGrants(env.DB, session.user.id).catch(() => []),
        // Their own social accounts (account-socials.ts): our database only
        socials: await personalSocials(env, session.user.id).catch((e) => {
          console.error("personal socials not read", String(e).slice(0, 120));
          return null;
        }),
        // Their calendars (calendar/calendars.ts): our database only
        calendars: await Promise.all([accountsOf(env.DB, session.user.id), calendarsIn(env.DB, { userId: session.user.id })]).then(([accounts, companies]) => ({ open: openKinds(env, session.user.id), accounts, companies })).catch((e) => {
          console.error("calendars not read", String(e).slice(0, 120));
          return null;
        }),
        // Agents buying in other apps (agent-mandate.ts): their one mandate, this month per company
        agentsBuying: await agentsBuyingView(env.DB, session.user.id).then((v) => ({ ...v, said: url.searchParams.get("agents"), viaApp: url.searchParams.get("via") === "app" })).catch((e) => {
          console.error("agents buying not read", String(e).slice(0, 120));
          return null;
        }) }), {
        headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" }
      });
    }

    // --- The old "start a company" page: companies start in Claude now
    // (createCompany and the start-my-business skill) ---
    if (url.pathname === "/new" || url.pathname === "/new.html") return Response.redirect(url.origin + "/", 302);
    // A 20-minute call with Jan: the booking app of the Firmkit company
    // (apps/book, made with the add-booking skill), on both brands
    if (url.pathname === "/call") return Response.redirect(CALL_URL, 302);
    // The About page is gone: the landing page says it
    if (url.pathname === "/about" || url.pathname === "/about.html") return Response.redirect(url.origin + "/", 301);
    // A guide that moved (/vs/polsia is /alternatives/polsia): guides.ts GUIDE_REDIRECTS
    const movedGuide = Object.hasOwn(GUIDE_REDIRECTS, url.pathname) ? GUIDE_REDIRECTS[url.pathname] : null;
    if (movedGuide) return Response.redirect(url.origin + movedGuide + url.search, 301);

    // Reports about ads and hosted pages (DSA art. 16: ads-notice.ts), on both brands
    if (url.pathname === NOTICE_PATH || url.pathname === `${NOTICE_PATH}/confirm`) return handleNotice(request, env, brandOfHost(hostname));

    // The star count for the GitHub pill in the site's footer (github-stars.ts, site-chrome.ts)
    if (url.pathname === GITHUB_STARS_PATH && request.method === "GET") return githubStarsResponse(url, (p) => ctx.waitUntil(p));

    // A terms version written before it takes effect: /terms/<id> and
    // /privacy/<id> (terms-versions.ts), in the host's brand
    const version = request.method === "GET" || request.method === "HEAD" ? versionPage(url.pathname) : null;
    if (version) {
      // In the site's look (info-pages.ts); the text, and its hash, as written
      return new Response(sitePage(inSiteLook(await renderLegalPage(version.page, version.html, env), url.pathname), brandOfHost(hostname), url.pathname), {
        headers: { "Content-Type": "text/html;charset=utf-8" }
      });
    }

    // The blog (pages/blog.ts: posts are blog/*.md), on both brands
    if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/blog" || url.pathname.startsWith("/blog/"))) {
      const path = url.pathname.replace(/\/+$/, "") || "/blog";
      if (path !== url.pathname) return Response.redirect(url.origin + path + url.search, 301);
      if (path === "/blog/feed.xml") {
        return new Response(blogFeedXml(url.origin), { headers: { "Content-Type": "application/atom+xml;charset=utf-8", "Cache-Control": "public, max-age=600" } });
      }
      const html = path === "/blog" ? blogIndexHtml() : blogPostHtml(path.slice("/blog/".length));
      if (!html) return new Response("Not found", { status: 404 });
      return firstVisit(request, env, ctx, url, new Response(sitePage(html, brandOfHost(hostname), path), {
        headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "public, max-age=300" }
      }));
    }

    // --- Static pages ("/" is the landing page, also at /mcp for browsers:
    // mcp.ts) ---
    // The landing page: English at /, each language at its own address
    // (strings/index.ts). A first visit remembers where it came from.
    if (landingLangOf(url.pathname)) {
      const lang = landingLang(request, url);
      const switched = langSwitch(request, url);
      if (switched) return switched;
      countLanding(request, env, ctx, url, lang);
      return firstVisit(request, env, ctx, url, landingPage(request, url, lang, microsoftOn(env)));
    }
    const staticPages: Record<string, string> = {
      // From a scheduled version's date, its text (terms-versions.ts)
      "/terms": legalPageAt("terms"),
      "/privacy": legalPageAt("privacy"),
      // Where data lives, backups, access, sub-processors; the DPA (GDPR art. 28)
      "/security": pageWithAutoConnect(securityPageHTML, autoConnectForAll(env)),
      "/dpa": dpaPageHTML,
      // Our policy on domain registration data (Cyberbeveiligingswet art. 49 and 50: must be public)
      "/domain-data": domainDataPageHTML,
      "/pricing": pricingPageHTML,
      // How to connect and what the tools do: the stores ask for a docs URL
      "/docs": pageWithAutoConnect(docsPageHTML, autoConnectForAll(env)),
      // Mail stays in Gmail or Outlook: a routing rule copies it to the company inbox
      "/docs/google-workspace-mail": googleMailDocHTML,
      "/docs/microsoft-365-mail": microsoftMailDocHTML,
      // One page per AI client (/claude, /chatgpt, ..., /agents) and the
      // comparisons (/alternatives/*): pages/guides.ts
      ...GUIDE_PAGES
    };
    const staticPage = staticPages[url.pathname];
    if (staticPage) {
      // A first visit remembers where it came from (signup-source.ts)
      // In the host's brand (brand.ts: Firmkit on firmkit.ai); static
      // pages, nothing from the request in them
      // Pricing and terms say what is true now: the plan's price, VAT, the fee's start (price-pages.ts)
      const rendered = await renderPricePage(url.pathname, staticPage, env);
      // Terms, privacy, security, DPA and docs in the site's look, their text as written; pricing with the site's header and footer (site-chrome.ts)
      const info = INFO_PAGES[url.pathname];
      const html = info ? inSiteLook(rendered, url.pathname, info) : withSiteChrome(rendered, { path: url.pathname });
      return firstVisit(request, env, ctx, url, new Response(sitePage(html, brandOfHost(hostname), url.pathname), {
        headers: { "Content-Type": "text/html;charset=utf-8" }
      }));
    }

    return new Response("Not found", { status: 404 });
  },

  // Email to <slug>@openpolsia.app or <slug>@firmkit.cloud (Cloudflare Email
  // Routing on both zones; one slug is one company on either). Email to a
  // company's own domain comes through Resend's webhook instead; both are
  // handled by handleInboundMail (inbound-mail.ts).
  // Only <slug>@ a brand's company mail domain is a company's (hosts.ts):
  // mail to <slug>@openpolsia.com, if that zone still routes it here, is
  // refused.
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
    // mailtest.<id>@: a company's email test (mail-test.ts): what our MX saw, then dropped
    if (mailTestId(message.to)) {
      console.log("mail test", await recordMailTest(env, message));
      return;
    }
    // ideas@ a brand's site: answers to the daily ideas (ideas/replies.ts)
    if (isIdeasAddress(message.to)) {
      console.log("ideas mail", await handleIdeasMail(message, env));
      return;
    }
    // <slug>+social@: the address networks' accounts were made with until 18 Dec 2026 (hosts.ts untagSignup), the company's too;
    // <slug>+re-<code><proof>@: the owner's answer to a forwarded email (owner-reply.ts)
    const replyTag = replyTagOf(message.to);
    const slug = slugOfCompanyAddress(untagSignup(replyTag?.address ?? message.to));
    console.log("incoming email", slug);
    if (!slug) {
      message.setReject((await movedAddressNote(env, message.to)) || "Unknown recipient");
      return;
    }
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE slug = ?`).bind(slug).first<Company>();
    if (!company) {
      // A slug a company had before (renamed within the year): its new address
      message.setReject((await movedAddressNote(env, untagSignup(message.to))) || "Unknown recipient");
      return;
    }
    const mail = await fromCloudflare(message);
    if (replyTag) {
      console.log("owner reply:", await handleOwnerReply(env, company, mail, replyTag));
      return;
    }
    let founder: boolean | "error" = "error";
    try {
      founder = (await handleInboundMail(env, company, mail, { waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined })).fromFounder;
    } finally {
      // Which authentication headers Email Routing writes (no addresses,
      // only whether each is by mx.cloudflare.net): the founder check needs
      // the topmost Authentication-Results and ARC-Authentication-Results
      console.log(`inbound auth shape [${mail.authShape}] founder=${founder} used=ar+arc`);
    }
  }
};
export default worker;

/** GET /mcp from a browser (mcp.ts mcpPageWanted): signed in, to the
 *  founder's connected agents on /account#agents (pages/account-pages.ts;
 *  never cached: signed out it is what mcp.ts answers a browser, the
 *  landing page). */
async function mcpBrowserPage(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const session = request.headers.has("cookie") ? await createAuth(env, url).api.getSession({ headers: request.headers }).catch(() => null) : null;
  if (!session) return handleMcp(request, env, ctx, url);
  return new Response(null, { status: 301, headers: { Location: `${url.origin}${ACCOUNT_PATH}${url.search}#agents`, "Cache-Control": "no-store", Vary: "Accept, Cookie" } });
}

/** A change on a company's page (/api/company/<id>/..., not a GET): in the
 *  company's activity (audit.ts) with the signed-in person, when they are in
 *  the company and the route didn't turn them away. The response as it is. */
async function auditPage(request: Request, env: Env, url: URL, auth: Auth, ctx: ExecutionContext, res: Response): Promise<Response> {
  if (request.method === "GET" || request.method === "HEAD" || res.status === 401 || res.status === 404) return res;
  const m = url.pathname.match(/^\/api\/company\/([^/]+)\/(.{1,120})$/);
  if (!m) return res;
  ctx.waitUntil(
    (async () => {
      const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
      if (!session || !(await roleOf(env.DB, m[1], session.user.id))) return;
      await recordAudit(env.DB, {
        companyId: m[1],
        kind: "user",
        actorId: session.user.id,
        label: session.user.email || null,
        via: "page",
        signedIn: "website",
        action: `page ${request.method}`,
        detail: `/${m[2]}`,
        ok: res.ok || (res.status >= 300 && res.status < 400)
      });
    })().catch((e) => console.log("page audit failed", String(e).slice(0, 120)))
  );
  return res;
}
