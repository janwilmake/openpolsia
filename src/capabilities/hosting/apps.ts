// Apps from any folder. The AI writes files under apps/<name>/ (documents),
// deploys them as a preview, tests the preview and puts it live (promote).
// The founder doesn't have to approve: the AI asks first for big changes.
// An app is either static (index.html and friends) or a worker (index.js or
// index.ts, ES modules, TypeScript and npm packages built at deploy by
// app-build.ts, run in its own sandbox through the Worker Loader; trial
// and paid companies only). A worker's exported Durable Object classes run
// as real Durable Objects, each on its own AppHost (app-host.ts): class App
// "main" gets the app's requests, env.OBJECTS.<Class>.get(name) reaches the
// others; each has its own SQLite database, memory, alarms and WebSockets.
//
// Serving (app-serve.ts, app-edge.ts): visitors of static apps and of worker
// apps without class App are answered at the edge, by the worker that got
// the request, from a record of the app environment that this DO builds
// (record) and the edge keeps for a few seconds; worker code is loaded
// there through the Worker Loader with the same sandbox id, code and env as
// here (a class App's requests go on to its AppHost). The AI's requests
// (testApp, curl), webhook deliveries, crons and scripts start here, through
// the same serving code, with class App on its AppHost.
//
// The company website is the main app, "site" (folder apps/site/), served at
// the company subdomain itself (until its first deploy the subdomain says
// "Not live yet"):
//
//   https://<slug>.openpolsia.app                           main app, production
//   https://<app>--<slug>.openpolsia.app                    production
//   https://<app>--preview-<token>--<slug>.openpolsia.app   preview (secret link)
//   a custom domain (domains.ts)                            production or preview
//
// (openpolsia.app is SITES_DOMAIN, hosts.ts: a registrable domain of its own,
// so company code is cross-site to the dashboard on openpolsia.com. Company
// hosts on openpolsia.com serve nothing.)
//
// Logs (app-logs.ts): a worker app's console lines, uncaught exceptions and
// one line per request are captured in its sandbox (the wrapper module in
// app-runtime.ts), handed to the caller with each response (the edge sends
// them here in batches), and kept per app and environment (appLogs for the
// AI, the Logs fold on the dashboard).
//
// Crons (app-crons.ts): openpolsia.json {"crons": [{"name", "schedule"}]}
// and a scheduled handler; the company DO's alarm hands the live version's
// due crons to their runners (dispatchCron, app-cron-runner.ts), which run
// them inside the app's sandbox or database facet for up to 15 minutes and
// report back (cronDone); runAppCron runs one by hand (preview to test).
//
// Deleting (deleteApp, trash.ts): the AI deletes an app itself, no card.
// The app row goes to the trash for TRASH_DAYS; everything else (versions,
// logs, databases on AppHosts and facets, files in R2, custom domain rows,
// live-payment rules) stays where it is, so restoreTrashedApp brings the app
// back as it was. Without its row nothing serves it, no cron runs and an
// object's alarm waits; its name stays taken. purgeTrashedApp (after
// TRASH_DAYS) deletes all of it for good.
//
// Each deploy is a snapshot (app_version + app_file): editing the documents
// afterwards changes nothing until the next deploy. Apps get no bindings;
// their fetch() goes through AppGateway (public https only, plus the
// OpenPolsia images API, see image-transform.ts, and GET and HEAD to the
// platform's site and to app addresses, in-process: platformRead). A worker app gets
// env.FILES: its own folder of files in R2 for its environment (AppFiles,
// app-files.ts and files.ts).
//
// Secrets (secrets.ts): a worker app gets the secrets named in its
// settings file, apps/<app>/openpolsia.json {"secrets": ["OPENAI_API_KEY"]}, as
// plain strings in its env (env.OPENAI_API_KEY), like Cloudflare Workers
// secrets, each from its most specific level (the app's own, the company's,
// the owner's account's when they reach this company: resolveSecrets).
// deployApp checks the file (valid, the names exist); the values
// are decrypted when the sandbox starts, never stored with the version. The
// sandbox id includes a hash of those secrets' dates, so a replaced or
// deleted secret takes effect on the next request without a deploy (a
// running database facet is restarted for it). Values are masked in what
// OpenPolsia keeps or shows of an app: the last error, the failure metric,
// testApp and queryAppDb results. The settings file is never served.
//
// Payments (stripe-apps.ts): openpolsia.json "stripe": true, or {"webhook":
// "/path", "events": [...]}, gives a worker app env.STRIPE_KEY (its own
// OpenPolsia key: test mode in the preview, live in production once live
// payments are on), env.STRIPE_API_HOST and, with a webhook,
// env.STRIPE_WEBHOOK_SECRET. Its fetch to stripe.openpolsia.com is answered
// in-process by AppGateway (stripe-proxy.ts); Stripe's events for the
// company are sent to the webhook path (deliverStripeEvent), test events to
// the preview, live ones to production.
//
// Email (app-mail.ts): openpolsia.json "email": true gives a worker app
// env.RESEND_KEY, a placeholder; its fetch to api.resend.com/emails is
// answered in-process by AppGateway and sent by the company DO from the
// company's address, within the limits there. Preview email goes to the
// real recipient too, with a small daily cap of its own; appEmailLog shows
// what went out.
//
// Every app's env.APP_ENV is "preview" or "production" (sandboxCode), so
// its code can tell a preview from the live app. A var or secret of that
// name of the app's own wins.
//
// Phone (src/capabilities/phone/): openpolsia.json "phone": true (or
// {"voice": "/path", "sms": "/path"}) gives a worker app the company's
// Twilio subaccount SID and restricted API key (env.TWILIO_ACCOUNT_SID,
// TWILIO_API_KEY, TWILIO_API_SECRET), env.PHONE_URL (the platform address
// Twilio calls back on for this app environment: PHONE_URL + "/path" is
// forwarded to the app's "/path") and env.PHONE_SECRET (what the platform
// signs forwarded requests with; the helper module's phoneRequest checks
// it). deliverPhone forwards Twilio's requests, checked by phone-hook.ts.
//
// Sign-in (app-auth.ts): openpolsia.json "auth": true gives a worker app
// env.AUTH_SECRET (its session key), env.AUTH_URL (the login broker on our
// site: our Google client and Entra app) and the email placeholder key for
// sign-in links (unless it lists a RESEND_KEY of its own); the helper
// module's handleAuth and getUser do the rest. getUser's user.team is the
// person's role in the company, asked live (AppGateway, /team). It also
// gives env.COMPANY: the company's own files, apps, domains, team and usage,
// read and its files written as the signed-in team member (app-company.ts).
//
// AI, screenshots and PDFs: openpolsia.json "ai": true gives a worker app
// env.AI (Cloudflare's AI catalog, app-ai.ts), "browser": true env.BROWSER (Browser
// Rendering, app-browser.ts); both billed to the monthly budget, with a
// daily cap per company.

import { holdsCustomerData, requireDpa, subprocessor } from "../../platform/subprocessors";
import { outsideEuRefusalStrict, outsideEuState } from "../../platform/outside-eu";
import { isDbTrouble } from "../../platform/db-retry";
import { CARD_GATE, FREE_ALLOWANCE_USD, pricingV3BillingOn } from "../../platform/pricing";
import { billingState } from "../payments/billing-state";
import { payerOf, payersReady } from "../payments/payer-of";
import { WorkerEntrypoint } from "cloudflare:workers";
import { escapeHtml, type Env } from "../../platform/types";
import { recordFailure } from "../../platform/metrics";
import { createCard, wrapUntrusted, type CardActions } from "../../platform/cards";
import { reserveDailyCount, dailyCount, addDailyCount, mailIdentity, verifiedMailDomains, appMailRows, appMayHaveOwnSender, senderRow } from "../email/mail";
import { BLOCKED_DAYS, BLOCKED_KIND, MAX_BLOCK_RULES, blockedKind } from "./app-traffic";
import { FROM_HEADER, PAY_HEADER, signFrom } from "./app-open-gate";
import { DailyCounter, addDailyAmount, capDay, freeKey, reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { WINDOW_MS, WritePace } from "../../platform/write-pace";
import { knownPaidCompany, PAID_TTL_MS, payLifts } from "../../platform/paid-limits";
import { markFromApp, selfFetch } from "../../platform/self-fetch";
import {
  CompanyUsage,
  USAGE_CAPS,
  USAGE_PRICES,
  USAGE_MARKUP_BPS,
  usageMarkupStart,
  monthMarkedUp,
  meetPriceText,
  EDGE_CPU_MS,
  budgetReachedPage,
  cleanAmounts,
  mirrorUsage,
  sendReport,
  usageCost,
  companySink,
  CPU_CHARGE_MAX_MS,
  monthOf,
  usageBuffer,
  usd,
  raiseAllowed,
  cloudEnforced,
  lastReconciledAt,
  type DayAmounts,
  type CloudAnswer,
  type UsageStatus,
  BUDGET_STOPPED_METRIC,
  STORAGE_FULL_METRIC,
  STORAGE_GUARD_BYTES,
  COMPANY_STORAGE_APP,
  STORAGE_METRICS,
  MB_DAY_BYTE_MS,
  mbDays,
  nextMonthStart,
  storageBillingStart,
  usageAppLabel
} from "../../platform/usage";
import { ALLOWANCE, CompanyWallet, WALLET, drawAllowance, holdStep } from "../payments/wallet";
import { handleImageTransform, isImageTransformUrl } from "../files/image-transform";
import { AI_DAILY_NEURONS, NEURON_USD } from "./app-ai";
import { aliasesIn } from "./app-ai-catalog";
import { aiKeyEnv, handleAppAiApi, isAppAiRequest } from "./app-ai-api";
import { PLACES_LIMITS, PLACES_OFF, isAppPlacesRequest, placesKeyEnv } from "./app-places";
import { BROWSER_DAILY } from "./app-browser";
import { makeMasker } from "../../platform/net-guard";
import { parsePhoneSetting, lenientPhoneSetting, PHONE_ENV_NAMES, type PhoneAppSettings } from "../phone/phone-settings";
import { loadPhoneKey, phoneAppEnv, type PhoneKey } from "../phone/phone-keys";
import { appPhoneSecret, phoneHookSignature } from "../phone/twilio";
import { secretNameError, resolveSecrets, resolvedVersion, secretValuesFor, accountSecretsFor, accountOwnerChanged, ownerSeen, forgetAppSecrets, keepAccountMasks, maskValues, maskVersion, levelText, MAX_SECRETS, PAYMENT_ENV_NAMES, NO_ACCOUNT_SECRETS, type AccountSecrets } from "../../platform/secrets";
import { CompanyStripe, STRIPE_LOCAL_SQL, STRIPE_TEST_TRIGGERS, SYNTHETIC_TEST_EVENTS, syntheticTestEvent, parseStripeSettings, lenientStripeSettings, eventMatches, appHolder, type StripeAppSettings } from "../payments/stripe-apps";
import { isStripeApiUrl, handleStripeApi } from "../payments/stripe-proxy";
import { APP_MAIL_KEY, APP_MAIL_LIMITS, APP_MAIL_SQL, CompanyAppMail, isAppMailRequest, handleAppMailApi, testEmails, type AppEmail, type AppMailAnswer, type AppMailEvent, type SuppressReason } from "../email/app-mail";
import { platformCall, getAccount, recordManualDelivery, type StripeMode } from "../payments/stripe-connect";
import { appFilesSize, FilesError, filesCleanupPending, ScopedFiles } from "../files/files";
import {
  CF_API_GAP_MS,
  importKvFromCloudflare,
  importKvFromFile,
  importKvFromKit,
  importR2FromCloudflare,
  kitKvProbe,
  kitR2Get,
  kitR2List,
  r2BucketUsage,
  r2RestGet,
  r2RestList,
  stageKvValue,
  RetryLater,
  ImportError,
  HEX32,
  IMPORT_LIMITS,
  type KvEntry
} from "./app-import";
import { DO_IMPORT_LIMITS, checkNames, exportBaseError, exportRequest, idsOfNames, importObjects, listCloudflareObjects, objectRefs, refKey, stateError, withNames, type DoImportPort, type ObjectRef as SourceRef, type ObjectState } from "./do-import";
import {
  IMPORT_JOB_LIMITS,
  JobPause,
  JobRetry,
  StepBudget,
  doStep,
  guardedBody,
  kvStep,
  r2Step,
  refLabel,
  retryDelayMs,
  zeroCounts,
  type R2PageKey,
  type R2Report,
  type KvPage,
  type R2Source,
  type ImportJobKind,
  type ImportJobParams,
  type ImportJobState,
  type ImportJobStatus,
  type SaveStep,
  type StepOutcome
} from "./import-jobs";
import { MOVE_KIT_COPY, MOVE_KIT_D1_MINOR, MOVE_KIT_INSTALL, MOVE_KIT_WIRING, MOVE_TOKEN_SECRET, moveKitHasMany, moveTokenCommand, moveTokenError } from "./move-kit";
import { importRunnerName, type ImportClaim } from "./app-import-runner";
import { addTrash, inTrash, trashData, TRASH_DAYS, TRASH_SQL, type Trashed, type TrashHandler } from "../../platform/trash";
import {
  MAIN_APP,
  APP_COMPAT_DATE,
  APP_LIMITS,
  APP_FREE_CPU_MS,
  appLimits,
  runLimits,
  cpuPart,
  plainStop,
  runCpu,
  type SandboxCpu,
  APP_DAILY_REQUESTS,
  APP_EMAIL,
  notFound,
  websiteNotLive,
  tooManyVisits,
  adjustHeaders,
  provenanceUrl,
  provenanceWellKnown,
  PROVENANCE_WELL_KNOWN,
  visitorRequest,
  visitGate,
  serveRecord,
  runCaptured,
  sandboxBindings,
  tracedCpu,
  withBindings,
  type AppEnv,
  type Tier,
  type AppLoader,
  type AppWorkerCode,
  type SandboxCode,
  type SandboxUses,
  type SandboxExports,
  type AppRecord,
  type RecordVersion,
  type CapturedLog,
  type AppTarget,
  type EdgeReport,
  type ReportAnswer,
  type HostSpec,
  recordStamp,
  APP_OBJECT_LIMITS,
  MAIN_CLASS,
  MAIN_OBJECT,
  validObjectName,
  validClassName
} from "./app-serve";
import { hostOp, hostStub, type AppHostStub } from "./app-host";
import { codeId, copyTag, nearOn, type BuiltCode } from "./app-copies";
import { errorKind } from "../../platform/log-text";
import { APP_REGION_SQL, RegionPush, type NearRecord, type NearUnchanged } from "./app-region";
import { CRON_RUNNER, cronRunnerName, cronDuration, type CronJob, type CronReport } from "./app-cron-runner";
import { APP_MOVE_COPY_SQL, APP_MOVE_IN_SQL, APP_MOVE_OUT_SQL, MOVE_IN_WAITS_SQL, MoveIn, MoveOut, type MovePort } from "./app-move";
import { activeOwnDomains, appAddress, ownDomainHosts, ownZones, platformAppUrl, type OwnDomains, type OwnZones } from "./app-address";
import { validAppName } from "./company-host";
import { late } from "../../late";
import type { RepoCtx } from "../git/repos";
import type { SourceAnswer } from "./app-provenance";
import { DOMAINS_ENV_NAMES, domainsEnv, isAppDomainsRequest } from "./app-domains-key";
import {
  INDEXNOW,
  changedPaths,
  htmlPages,
  indexNowKey,
  lenientSitemap,
  parseSitemapSetting,
  redirectLocation,
  seoSummary,
  seoWarnings
} from "./app-seo";
import { notFoundPaths } from "../analytics/analytics";
import { SITES_DOMAINS, SITES_MOVED_AT, TRIAL_SITES_DOMAIN, isPlatformApex, isSitesApex, onPlatformDomain, onSitesDomain, siteLabel } from "../../platform/hosts";
import { DEFAULT_BRAND, brandOf, companyBrand, type Brand } from "../../platform/brand";
import { HOST_LABEL_MAX, MAX_NEW_APP_NAME_LENGTH, previewLabelLength } from "../../platform/slugs";
import {
  KV_CLASS,
  KV_LIMITS,
  D1_CLASS,
  QUEUE_CLASS,
  QUEUE_LIMITS,
  WRAPPER_MODULE,
  RUNTIME_MODULE,
  CACHES_MODULE,
  OP_HEADER,
  DB_BYTES_HEADER,
  MOVE_IMPORT_OP,
  SCRIPT_OP,
  SCHEDULED_OP,
  EMAIL_OP,
  EMAIL_MIN_RUNTIME,
  SIGNUP_HEADER,
  QUERY_MAX_ROWS,
  QUERY_MAX_BYTES,
  exportedClasses,
  hasDefaultExport,
  exportsDefaultFunction,
  servableFiles,
  readOnlyQueryError,
  isServerModule,
  APP_SETTINGS_FILE,
  APP_SETTINGS_FILES,
  findSettingsFile,
  isPrivateFile,
  syncHash
} from "./runtime-api";
import { ASSETS_304_MIN_RUNTIME, DOMAINS_MIN_RUNTIME } from "./runtime-api";
import { RUNTIMES, runtimeFor, runtimeOrder, sandboxShapeParts, type RuntimeRegistry } from "./runtimes/index";
import {
  APP_LOG_TABLE_SQL,
  APP_LOG_LIMITS,
  AppLogBuffer,
  capLine,
  maskObviousSecrets,
  maskCutSecrets,
  readAppLogs,
  clearAppLogs,
  parseSince,
  formatLogLines,
  type AppLogLine,
  type AppLogRow
} from "./app-logs";
import {
  APP_CRON_SQL,
  CRON_LIMITS,
  parseCrons,
  lenientCrons,
  nextRunOf,
  hasScheduledHandler,
  cronRunView,
  type CronSpec,
  type CronRunRow,
  type CronPause,
  type CronTick
} from "./app-crons";
import {
  APP_SCRIPT_RUN_SQL,
  SCRIPT_LIMITS,
  UNDO_DAYS,
  undoUntil,
  scriptPath,
  isScriptContent,
  splitSql,
  forbiddenStatement,
  scriptHash,
  proofHash,
  PROOF_DAYS,
  runView,
  type ScriptRunRow
} from "./app-scripts";
import { b64url, sha256Hex } from "../../platform/encode";
import { paywall, paywallError, type PaywallFeature } from "../../platform/paywall";
import { STATIC_SIGNUP_LIMITS, deleteSomeStaticSignups, deleteStaticSignups, handleStaticSignup, oldFormsOn, readStaticSignups, staticSignupCount, storeStaticSignup, withSavedForms, type StaticSignup, type StaticSignupAnswer } from "./static-signups";
import { CompanyList, LIST_SQL, isListApiRequest, handleListApi } from "../email/newsletter";
import { MEET_ENV_NAMES, lenientMeetSettings, meetDeployNote, meetSignature, meetWebhookSecret, parseMeetSettings, MEET_SIGNATURE_HEADER, type MeetAppSettings } from "../meet/meet";
import type { buildApp } from "./app-build";
import { FIRST_LIVE_SKILLS } from "../../mcp/mcp-stage";
import { BUILD_DIR, ENTRY_MODULE, findEntry, supersededBy } from "./app-entry";
import { appConfigOf, callsJurisdiction, hasQueueHandler, isPublicAsset, isSourcePublished, storedConfig, type AppConfig } from "./app-config";
import { AGENT_HEADER, AUTH_ENV_NAMES, CALL_APP_LIMITS, COMPANY_ENV_NAME, COMPANY_PASS, type PassKey, type PassTarget, appAuthEnv, appSessionSecret, consumeAppAuthJti, emailUserId, handleAppAuthApi, isAppAuthApiRequest, lenientAuthSetting, parseAuthSetting, signAgentProof, type AppAuthInfo, type AuthMethods } from "./app-auth";
import { companyDo, inRegion, type CompanyRegion } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

/** The main app (the company website) and the serving basics live in
 *  app-serve.ts, shared with the edge; re-exported here for the rest. */
export { MAIN_APP, APP_COMPAT_DATE, APP_LIMITS, APP_DAILY_REQUESTS, type AppEnv, type AppLoader, type AppTarget, type CapturedLog } from "./app-serve";

// ---------- Limits ----------

/** Apps of a company, the website one of them. */
export const MAX_APPS_FREE = 3;
/** Past the gate (pricing.ts): no plan limit, only an abuse cap per company,
 *  as Cloudflare's 500 Workers per account */
export const MAX_APPS_PAID = 500;
export const MAX_APP_FILES = 300;
/** Total stored size of one version (images count as their base64 text);
 *  also keeps every app_file row far below the ~2 MB row limit. */
export const MAX_APP_BYTES = 2 * 1024 * 1024;
/** A paid company (worker apps): the monthly budget governs
 *  what they cost (usage.ts). Each file stays under MAX_SAVED_DOC_BYTES. */
export const MAX_APP_BYTES_PAID = 10 * 1024 * 1024;
/** The website on the free plan (it holds its images): the one free app
 *  that may be this large, so what a free company stores stays bounded */
export const MAX_FREE_SITE_BYTES = 8 * 1024 * 1024;
/** A built worker (app-build.ts): its files, the built copies and the npm
 *  packages together, all loaded into its sandbox */
export const MAX_APP_CODE_BYTES = 16 * 1024 * 1024;
const KEEP_PREVIEW_VERSIONS = 5;
const KEEP_PRODUCTION_VERSIONS = 10;

/** Outgoing fetches per company per day, all apps together (counted in D1:
 *  the gateway runs outside the DO). App requests: APP_DAILY_REQUESTS.
 *  Free: exact, each one waits for its place. Paid: only a guard against a
 *  runaway loop, for what it sends to others from our address. It costs
 *  about $0.10 a day at 5 million (USAGE_PRICES.fetches), so the monthly
 *  budget alone would stop it far too late. Counted in batches
 *  (fetchCounter): passed by at most about 1,000 per isolate, plus what
 *  leaves while D1 answers. */
export const APP_DAILY_FETCHES = { free: 200, paid: 5_000_000 } as const;
/** A paid company past this many on one day: the operator gets an alert. */
export const APP_FETCHES_ALERT = 1_000_000;
/** Calls to the email API per paid company per day, refused ones too, next
 *  to their place among the outgoing fetches: each reaches the company DO
 *  and D1, which isn't metered. Free: the 200 above hold them. */
export const APP_DAILY_MAIL_CALLS = 100_000;
/** This isolate's count of paid companies' outgoing fetches. */
export const fetchCounter = new DailyCounter();

/** The company DO writes its usage to D1 (and reads D1's back) at most this
 *  often (usage.ts mirrorUsage). */
const USAGE_MIRROR_MS = 5 * 60_000;
/** D1's last successful reconciliation is read at most this often. */
const RECONCILED_CHECK_MS = 10 * 60_000;
/** ... and again after this when D1 couldn't be asked. */
const RECONCILED_RETRY_MS = 60_000;
/** The budget as computed is reused this long between reports. */
const USAGE_STATUS_MS = 15_000;
/** Usage that waits to be written (writeHeld) is written once it costs this
 *  much: what a restart can lose of a busy company's */
const HELD_USD = 0.01;
/** The line of a run stopped at a limit (stoppedText), and how long it
 *  isn't repeated (recordLogs) */
const STOPPED_LINE = /^Stopped by the (CPU|memory) limit: /;
const STOP_LINE_GAP_MS = 10_000;
/** What D1 says about the owner's account (paid, the included amount, the
 *  allowance): read again after this, or this long after a read failed. */
const ACCOUNT_CHECK_MS = 5 * 60_000;
const ACCOUNT_RETRY_MS = 30_000;
interface AccountFact {
  at: number;
  known: boolean;
  busy: Promise<void> | null;
}
/** Why the company's storage can't grow this month (apps.ts guardStorage). */
const STORAGE_FULL_TEXT =
  "This company's storage can't grow this month: what it holds, kept to the month's end, would cost more than its budget can still pay (the included amount, then the wallet). The founder tops up the wallet or raises its cap (walletSettings), or delete data first. Nothing is deleted.";
/** Why the apps stopped (usage.ts BudgetStop), in words for the AI. */
const STOP_WORDS: Record<NonNullable<UsageStatus["stop"]>, string> = {
  included: "the included amount is used",
  paused: "the included amount is used, and wallet spending is paused while OpenPolsia's daily check of app usage is behind: a fault of the platform, its team was told; the founder's credit isn't touched",
  empty: "the included amount is used and the founder's wallet is empty",
  cap: "the included amount and this company's monthly wallet cap are used",
  unchecked: "the included amount is used and the founder's wallet couldn't be charged: a fault of the platform, its team was told"
};
/** Objects of a company busy at once (a request, call or alarm in the
 *  last few seconds), counted here outside the sandbox: past it, a new
 *  busy object gets a 503 ("busy"); each holds its place BUSY_LEASE_MS,
 *  renewed while it is used. Rows written in many objects at once are the
 *  open end of the budget's overshoot; this bounds it. */
const BUSY_OBJECTS_MAX = 200;
const BUSY_LEASE_MS = 5_000;
/** Objects stopped at once when the budget is reached, and per invocation
 *  (the rest goes on from the alarm). */
const STOP_BATCH = 50;
const STOP_PER_RUN = 500;
/** mail_quota kinds of an app's Google Places calls per SKU and day (appLogs) */
const PLACES_KIND = "places:";
/** A deleted app's object that can't be stopped or wiped is tried this often. */
const SWEEP_TRIES = 5;

/** Databases of apps' Durable Objects: APP_OBJECT_LIMITS (app-serve.ts). */
export { APP_OBJECT_LIMITS } from "./app-serve";

/** An app's fetch() through AppGateway behaves like a Worker's subrequest
 *  (developers.cloudflare.com/workers/platform/limits/):
 *  - No time limit of ours: Cloudflare sets none on a subrequest ("no set
 *    time limit on individual subrequests"), so a 30 s or 2 minute AI call
 *    just works. What ends a hung one is what ends it on Workers: on
 *    stateless paths, the app's own invocation ending (a visitor gone, a
 *    cron run stopped after its 15 minutes) should cancel the gateway call
 *    with it (not verified locally: Miniflare doesn't cancel on a client
 *    abort). In an app's Durable Object nothing is shown to cancel it: a
 *    call that never answers keeps the object awake, as it would on
 *    Workers; that time is the company's do_ms (metered, reconciled). The
 *    gateway's own wall time costs nothing (Workers bill CPU).
 *  - The request body streams through, up to maxBodyBytes: 100 MiB,
 *    Cloudflare's cap on an outbound body from a Durable Object (where
 *    most app code runs), and the request body limit of a Free or Pro zone.
 *    The gateway is called over a binding, not through a zone, so that
 *    limit wouldn't apply by itself. A declared Content-Length over it is
 *    refused up front; a chunked body is counted while it streams, and
 *    the call is aborted past the cap (sendOutbound).
 *  - The response streams back as it comes, of any size. */
export const OUTBOUND_LIMITS = { maxBodyBytes: 100 * 1024 * 1024 };
/** At most one app_failed metric per app and environment per minute. */
const FAILURE_RECORD_INTERVAL_MS = 60_000;
const TEST_TIMEOUT_MS = 15_000;
const TEST_BODY_BYTES = 2048;
/** deployApp: the old model ids (AI_ALIASES) an app's code names, and what runs in their place */
function aiAliasNote(files: { path: string; content: string }[]): { aiModels?: string } {
  const found = [...new Set(files.filter((f) => /\.(m?[jt]s|json)$/i.test(f.path)).flatMap((f) => aliasesIn(f.content)))];
  return found.length ? { aiModels: `Cloudflare no longer lists ${found.length > 1 ? "these models" : "this model"}, so another runs in its place, at its own price: ${found.join("; ")}. Name the new one in the code.` } : {};
}




/** What a worker app asks for (its settings file and wrangler config). */
export interface FreeWorkerUses {
  stripe?: boolean;
  crons?: boolean;
  email?: boolean;
  auth?: boolean;
  phone?: boolean;
  meet?: boolean;
  browser?: boolean;
  places?: boolean;
  domains?: boolean;
  queues?: boolean;
  kv?: boolean;
  d1?: boolean;
  r2?: boolean;
}
const FREE_WORKER_NEEDS: [keyof FreeWorkerUses, PaywallFeature, string][] = [
  ["stripe", "payments", 'payments ("stripe")'],
  ["crons", "crons", "scheduled jobs (crons)"],
  ["email", "server_code", 'email ("email")'],
  ["auth", "server_code", 'sign-in ("auth")'],
  ["phone", "server_code", 'a phone number ("phone")'],
  ["meet", "server_code", 'video calls ("meet")'],
  ["browser", "server_code", 'PDFs and screenshots ("browser")'],
  ["places", "server_code", 'Google Places ("places")'],
  ["domains", "server_code", 'its users\' own domains ("domains")'],
  ["queues", "server_code", "queues"],
  ["kv", "database", "KV namespaces"],
  ["d1", "database", "D1 databases"],
  ["r2", "database", "R2 buckets"]
];
/** What a worker app uses that a company without a saved card can't have
 *  (Jan, 16 Dec 2026: free companies run small worker apps): each costs
 *  money, runs without a visitor, or speaks from our accounts and
 *  addresses. Null: it runs free, within APP_FREE_CPU_MS,
 *  APP_DAILY_REQUESTS.free, one database (APP_OBJECT_LIMITS.free: no other
 *  Durable Objects), no outgoing requests (AppGateway) and env.AI within
 *  the free allowance (AI_DAILY_NEURONS.free and the usage budget). The
 *  first one names deployApp's paywall. */
export function freeWorkerNeeds(u: FreeWorkerUses): { feature: PaywallFeature; what: string } | null {
  for (const [k, feature, what] of FREE_WORKER_NEEDS) if (u[k]) return { feature, what };
  return null;
}
/** deployApp and listApps while an app has no live version */
export const NOT_LIVE_NOTE =
  "Nothing is live yet: the preview address is secret and for the founder only (its emails do reach real recipients). To show it to anyone else, promoteApp (with the founder's OK) and share the live address.";

/** testApp and promoteApp check redirects against this many days of missing pages */
const REDIRECT_REPORT_DAYS = 30;

/** testApp's note on missing pages the preview's redirects cover. */
function redirectedNote(list: string[]): Record<string, unknown> {
  // The paths are what visitors asked for: wrapped as untrusted input
  return list.length ? { redirected: wrapUntrusted("missing pages people asked for (paths from visitors), each with the redirect that covers it", list.join("\n")), redirectedNote: `Pages people got a 404 for live (getAnalytics missingPages, ${REDIRECT_REPORT_DAYS} days) that this preview redirects; promoteApp puts that live.` } : {};
}

/** testApp reads this much of a page for its SEO check (app-seo.ts) */
const SEO_READ_BYTES = 64 * 1024;

// ---------- Runtime types not yet in @cloudflare/workers-types (the loader's are in app-serve.ts) ----------

interface Facets {
  get(name: string, getStartupOptions: () => { class: unknown } | Promise<{ class: unknown }>): Fetcher;
  abort(name: string, reason: unknown): void;
  delete(name: string): void;
}
/** What a DurableObjectState has at runtime for apps (facets; exports with enable_ctx_exports). */
interface AppState {
  facets?: Facets;
  exports?: SandboxExports;
}

declare module "../../platform/types" {
  interface Env {
    /** Worker Loader binding (worker_loaders in wrangler.json), for worker apps */
    LOADER?: AppLoader;
  }
}

// ---------- Names and hosts ----------

// (validAppName, parseAppHost, resolveAppHost...: company-host.ts)
export { parseAppHost, parseTrialAppHost, resolveAppHost, validAppName, type AppHost } from "./company-host";

/** The openpolsia.app address of an app; the main app's production is the
 *  company subdomain itself. What people are given is appAddress
 *  (app-address.ts): the own domain once it is active. */
export function appUrl(name: string, slug: string, env: AppEnv, token?: string | null): string {
  return platformAppUrl(name, slug, env, token);
}

function newPreviewToken(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return [...crypto.getRandomValues(new Uint8Array(12))].map((b) => alphabet[b % alphabet.length]).join("");
}

// ---------- Outbound gateway ----------

interface GatewayProps {
  companyId: string;
  app: string;
  tier: Tier;
  /** The sandbox's environment (app email: the preview's own cap) */
  env?: AppEnv;
}

const PRIVATE_TLDS = new Set(["localhost", "local", "internal", "intranet", "lan", "home", "corp", "arpa", "test", "invalid", "onion", "example"]);

/** Why an app may not fetch this URL, or null when it may: https on the
 *  default port, a public host name (no IP addresses, no private names),
 *  and nothing on openpolsia.com, openpolsia.app or workers.dev. (A GET or
 *  HEAD to the platform's site or an app's address is answered in-process
 *  before this is asked: platformRead.) */
export function outboundBlockReason(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "invalid URL";
  }
  if (u.protocol !== "https:") return "only https:// URLs are allowed";
  if (u.port && u.port !== "443") return "only the default https port is allowed";
  if (u.username || u.password) return "URLs with a user name or password aren't allowed";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.includes(":") || host.startsWith("[")) return "IP addresses aren't allowed";
  const labels = host.split(".");
  if (labels.length < 2) return "use a public host name";
  const tld = labels[labels.length - 1];
  // The URL parser turns every numeric host (127.1, 0x7f.1, ...) into a dotted IPv4 address
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return "IP addresses aren't allowed";
  if (PRIVATE_TLDS.has(tld)) return "private host names aren't allowed";
  if (onPlatformDomain(host) || onSitesDomain(host)) return "OpenPolsia's own addresses aren't allowed";
  // Workers (OpenPolsia's own among them) on their default domain
  if (host === "workers.dev" || host.endsWith(".workers.dev")) return "workers.dev addresses aren't allowed";
  return null;
}

/** The paths of a brand site an app may read (platformRead "site"), and
 *  nothing else there: App Provenance's pages and statements (/provenance,
 *  provenance-page.ts), the operator's keys (app-provenance.ts KEYS_PATH)
 *  and the live status (status.ts STATUS_JSON_PATH). Least privilege: the
 *  dashboard, API, /mcp, OAuth, sign-in and the rest stay refused
 *  (app-gateway-test checks the names against those constants). */
export const SITE_READ_PATHS = { prefix: "/provenance/", exact: ["/provenance", "/.well-known/provenance-keys.json", "/status.json"] };

/** An app's read of the platform's own addresses (AppGateway), or null:
 *  GET or HEAD, https on the default port, no user name or password, to
 *  - "site": a brand site itself (openpolsia.com, firmkit.ai, firmkit.cc:
 *    isPlatformApex), only on SITE_READ_PATHS (the URL parser has resolved
 *    dot segments, also percent-encoded ones), asked signed out: no cookie,
 *    no Authorization (the gateway drops both);
 *  - "apps": a company's address on an apps domain, one label under
 *    openpolsia.app or firmkit.cloud (<slug>, <app>--<slug>, a preview),
 *    signed out (no cookie), through the same edge as any visitor: the app's
 *    "block" rules, its rate limits, Open Access (the free tiers, the 402,
 *    a key in Authorization, Firmkit-Pay's proof for that host only), its
 *    sign-in, and the platform's Link rel="provenance".
 *  Never the trials' firmkit.dev, a deeper name, www., stripe., the repos
 *  hosts or fallback. (outboundBlockReason still refuses those, and any
 *  other path of a site, with its old message). Served in-process: a
 *  subrequest to our own zones never comes back to this worker. */
export function platformRead(raw: string, method: string): "site" | "apps" | null {
  if (method !== "GET" && method !== "HEAD") return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || (u.port && u.port !== "443") || u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (isPlatformApex(host)) return u.pathname.startsWith(SITE_READ_PATHS.prefix) || SITE_READ_PATHS.exact.includes(u.pathname) ? "site" : null;
  return SITES_DOMAINS.some((d) => host.endsWith("." + d)) && siteLabel(host) && !isSitesApex(host) ? "apps" : null;
}

/** Header that counts app-to-app fetches served in-process (AppGateway).
 *  Not x-openpolsia-* or x-app-*: the edge removes those from a visitor's
 *  request (visitorRequest), so the app would never see it to pass it on. */
export const OWN_HOST_HOPS = "x-firmkit-app-hops";
export const OWN_HOST_MAX_HOPS = 8;
/** cf-connecting-ip of a Worker's subrequest as Cloudflare sets it: what the
 *  other app would see if the request had gone through Cloudflare. */
export const WORKER_SUBREQUEST_IP = "2a06:98c0:3600::103";

/** Whether this platform answers the host itself: a company's own domain
 *  that is live here (Cloudflare for SaaS, status and certificate active),
 *  or the bare domain of one (domain_alias: redirects to www). A pending
 *  one (a domain still moving in) still reaches its old origin, so it goes
 *  out as usual. Plain SQL: domains.ts imports this file. Every outgoing
 *  fetch asks, so an answer is kept a minute per isolate, and a slow or
 *  failing D1 holds nothing up: after waitMs what was last known counts
 *  (else not here), and D1 is asked again after retryMs. */
export const SERVED_HERE = { keepMs: 60_000, waitMs: 1_000, retryMs: 5_000, hosts: 1_000 };
const servedHosts = new Map<string, { live: boolean; until: number }>();
export async function servedHere(db: D1Database, host: string): Promise<boolean> {
  const h = (host || "").toLowerCase().replace(/\.$/, "");
  if (!h || h === "?") return false;
  const known = servedHosts.get(h);
  if (known && Date.now() < known.until) return known.live;
  const keep = (live: boolean, ms: number) => {
    if (servedHosts.size >= SERVED_HERE.hosts) servedHosts.clear();
    servedHosts.set(h, { live, until: Date.now() + ms });
    return live;
  };
  // One request asks again; the others go on with what is known
  if (known) known.until = Date.now() + SERVED_HERE.retryMs;
  const live = `hostname = ?1 AND status = 'active' AND ssl_status = 'active' AND verified_at IS NOT NULL`;
  const asked = db
    .prepare(`SELECT 1 AS live FROM custom_domain WHERE ${live} UNION ALL SELECT 1 AS live FROM domain_alias WHERE ${live} LIMIT 1`)
    .bind(h)
    .first<{ live: number }>()
    .then((row) => keep(!!row, SERVED_HERE.keepMs))
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), SERVED_HERE.waitMs)));
  const answer = await Promise.race([asked, late]);
  clearTimeout(timer);
  if (answer !== null) return answer;
  // What another request heard meanwhile stays
  const now = servedHosts.get(h);
  return now && now !== known ? now.live : keep(known?.live ?? false, SERVED_HERE.retryMs);
}

/** Request headers Cloudflare's edge sets or overwrites on a request from
 *  the internet, and the platform's own: never taken from an app. */
function edgeHeader(k: string): boolean {
  return (
    k.startsWith("cf-") ||
    k.startsWith("x-forwarded-") ||
    k.startsWith("x-firmkit-edge-") ||
    k === OWN_HOST_HOPS ||
    k.startsWith("x-openpolsia-") ||
    k.startsWith("x-app-") ||
    k === "x-real-ip" ||
    k === "true-client-ip" ||
    k === "forwarded" ||
    k === "cdn-loop" ||
    k === "host"
  );
}

/** An app's fetch to an own domain served here, as the same request would
 *  arrive from the internet through Cloudflare: the app's headers without
 *  any the edge sets (cf-*, x-forwarded-*, ...) or the platform's own, the
 *  client IP a Worker's subrequest has, no request.cf of the app's (it
 *  could claim a country or an ASN), redirects not followed, the body
 *  streamed and held to `max` bytes. null: a declared body over `max`. */
export function ownHostRequest(request: Request, hops: number, max: number): Request | null {
  const url = new URL(request.url);
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const headers = new Headers();
  for (const [k, v] of request.headers) if (!edgeHeader(k.toLowerCase())) headers.append(k, v);
  headers.set("host", url.host);
  headers.set("cf-connecting-ip", WORKER_SUBREQUEST_IP);
  headers.set("x-forwarded-for", WORKER_SUBREQUEST_IP);
  headers.set("x-real-ip", WORKER_SUBREQUEST_IP);
  headers.set("x-forwarded-proto", "https");
  headers.set(OWN_HOST_HOPS, String(hops));
  let body: ReadableStream<Uint8Array> | null = null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > max) return null;
    let seen = 0;
    body = request.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          seen += chunk.byteLength;
          if (seen > max) return ctl.error(new Error(`request body over ${max} bytes`));
          ctl.enqueue(chunk);
        }
      })
    );
  }
  return new Request(url.toString(), { method: request.method, headers, body, redirect: "manual", duplex: "half" } as RequestInit);
}

/**
 * Every fetch() of an app arrives here (globalOutbound). Only public https
 * hosts, a daily number of fetches per company, a request body of at most
 * 100 MiB (streamed), no timeout of ours (OUTBOUND_LIMITS: like a Worker's
 * subrequest), and redirects are handed back to the app (so each hop is
 * checked again). How many fetches one request may make is the app's
 * subRequests limit.
 */
/** An app of a company without a saved card sends nothing out (Jan, 16 Dec
 *  2026): proxying, scraping and spam from our addresses are what free code
 *  would be worth to an abuser. Only the platform's own doors answer it:
 *  the list (verifyHuman, subscribe), env.AI's libraries (its own limits)
 *  and the images API. */
const FREE_OUTBOUND_BLOCKED = "Blocked by OpenPolsia: outgoing requests (fetch) from an app need a saved card with a monthly top-up or auto-recharge.";
/** The list's calls (verifyHuman, subscribe) per company and UTC day:
 *  each may touch D1 and the company DO */
export const LIST_API_DAILY: Record<Tier, number> = { free: 200, paid: 5_000 };

export class AppGateway extends WorkerEntrypoint<Env, GatewayProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  /** One of the company's outgoing requests of today (APP_DAILY_FETCHES):
   *  null, or why not. Paid: nothing waits for D1, and the app's log says it
   *  once at 80% and once at the limit. The operator hears of a flood
   *  (APP_FETCHES_ALERT), once a day: one batch passes it. */
  private async takeFetch(props: GatewayProps): Promise<string | null> {
    const companyId = props.companyId;
    if (!companyId) return "no company.";
    const tier: Tier = props.tier === "paid" ? "paid" : "free";
    const limit = APP_DAILY_FETCHES[tier];
    const most = limit.toLocaleString("en-US");
    const key = `app_fetch:${companyId}`;
    const ok =
      tier === "free"
        ? await reserveDailyLimit(this.env.DB, key, limit)
        : fetchCounter.take(this.env.DB, key, limit, (p) => this.ctx?.waitUntil?.(p), async (before, total) => {
            const passed = (n: number) => before < n && total >= n;
            const text = passed(limit)
              ? `The company's apps sent ${most} requests out today, the daily limit: more get a 429 until midnight UTC. Is something looping?`
              : passed(limit * 0.8)
                ? `The company's apps sent 80% of today's ${most} outgoing requests: at the limit they get a 429 until midnight UTC. Is something looping?`
                : null;
            if (passed(APP_FETCHES_ALERT))
              await alertOwner(
                this.env,
                `app_fetch_flood:${companyId}`,
                `Outgoing requests: a company passed ${APP_FETCHES_ALERT.toLocaleString("en-US")} today`,
                `<p>Company ${escapeHtml(companyId)} (last from its app ${escapeHtml(String(props.app || "?"))}): ${total.toLocaleString("en-US")} outgoing requests today (UTC). At ${most} they are refused until midnight UTC.</p>`,
                0
              );
            const sink = companySink(this.env);
            if (!text || !props.app || !sink(companyId)) return;
            const env: AppEnv = props.env === "production" ? "production" : "preview";
            const lines: CapturedLog[] = [{ at: Date.now(), level: "warn", text, status: null }];
            await sendReport(() => sink(companyId)!, { requests: 0, logs: [{ app: String(props.app), env, lines }], errors: [], hits: [], usage: [] });
          });
    return ok ? null : `the daily limit of ${most} outgoing requests is reached.`;
  }

  async fetch(request: Request): Promise<Response> {
    const props = (this.ctx.props || {}) as GatewayProps;
    const host = (() => {
      try {
        return new URL(request.url).hostname;
      } catch {
        return "?";
      }
    })();
    const log = (status: number | string) =>
      console.log(JSON.stringify({ app_fetch: host, method: request.method, status, company: props.companyId, app: props.app }));

    // OpenPolsia's Stripe API, answered here: only this company's keys work
    // (its own rate limits, see stripe-proxy.ts)
    if (isStripeApiUrl(request.url)) {
      log("stripe");
      if (!props.companyId) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      if (props.tier !== "paid") return new Response(FREE_OUTBOUND_BLOCKED, { status: 403 });
      const companyId = props.companyId;
      return handleStripeApi(request, this.env, {
        via: "app",
        companyId,
        waitUntil: (p) => this.ctx?.waitUntil?.(p),
        // A live money-moving request: the founder's card, in the company DO
        approve: (held, holder, kind) =>
          companyDo(this.env, companyId).fetch(
            new Request("https://do/stripe/approval", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ held, holder, kind }) })
          )
      });
    }
    // Email through Resend's API with OpenPolsia's placeholder key, answered
    // here for the app's company, app and environment (app-mail.ts); any
    // other key (the founder's own) is a normal fetch below
    if (isAppMailRequest(request)) {
      log("email");
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      if (props.tier !== "paid") return Response.json({ statusCode: 403, name: "card_needed", message: FREE_OUTBOUND_BLOCKED }, { status: 403 });
      // Every call counts as one of the company's outgoing requests, refused or not
      let full = await this.takeFetch(props);
      if (!full && props.tier === "paid" && !fetchCounter.take(this.env.DB, `app_mail_call:${props.companyId}`, APP_DAILY_MAIL_CALLS, (p) => this.ctx?.waitUntil?.(p)))
        full = `the daily limit of ${APP_DAILY_MAIL_CALLS.toLocaleString("en-US")} calls to the email API is reached.`;
      if (full) return Response.json({ statusCode: 429, name: "daily_quota_exceeded", message: full[0].toUpperCase() + full.slice(1) }, { status: 429 });
      return handleAppMailApi(request, this.env, { companyId: props.companyId, app: String(props.app), env: props.env === "production" ? "production" : "preview" });
    }
    // AI through OpenAI's and Anthropic's own addresses with our placeholder
    // key, answered here for this app (app-ai-api.ts); any other key is a
    // normal fetch below. Not an outgoing request: it has its own limits
    if (isAppAiRequest(request)) {
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      const res = await handleAppAiApi(
        request,
        this.env,
        { companyId: props.companyId, app: String(props.app), env: props.env === "production" ? "production" : "preview", tier: props.tier === "paid" ? "paid" : "free" },
        (p) => this.ctx?.waitUntil?.(p)
      );
      log(`ai:${res.status}`);
      return res;
    }
    // Google Places with Firmkit's placeholder key, answered here for this
    // app with our real key (app-places-api.ts, behind late()); the
    // placeholder to any other Google address: 403. Any other key is a
    // normal fetch below. Its own limits; not an outgoing request
    if (isAppPlacesRequest(request)) {
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      // Before anything reads D1 (review of #704)
      if (props.tier !== "paid") return Response.json({ error: { code: 403, message: FREE_OUTBOUND_BLOCKED, status: "PERMISSION_DENIED" } }, { status: 403 });
      const caller = { companyId: props.companyId, app: String(props.app), env: (props.env === "production" ? "production" : "preview") as AppEnv };
      const { handleAppPlacesApi, placesDeps } = await late();
      const res = await handleAppPlacesApi(request, caller, placesDeps(this.env, caller));
      log(`places:${res.status}`);
      return res;
    }
    // The app's users' own domains through Cloudflare's custom_hostnames
    // API with our placeholder token, answered here for this app
    // (app-user-domains.ts, in the second part); any other token is a normal
    // fetch below. Each call counts as one of the company's outgoing requests
    if (isAppDomainsRequest(request)) {
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      if (props.tier !== "paid") return Response.json({ success: false, errors: [{ code: 10403, message: FREE_OUTBOUND_BLOCKED }], messages: [], result: null }, { status: 403 });
      const full = await this.takeFetch(props);
      if (full) return Response.json({ success: false, errors: [{ code: 10429, message: full[0].toUpperCase() + full.slice(1) }], messages: [], result: null }, { status: 429 });
      const res = await late()
        .then((l) => l.handleAppDomainsApi(request, this.env, { companyId: props.companyId!, app: String(props.app), env: props.env === "production" ? "production" : "preview" }))
        .catch(() => Response.json({ success: false, errors: [{ code: 10503, message: "Not available just now: try again in a minute." }], messages: [], result: null }, { status: 503 }));
      log(`domains:${res.status}`);
      return res;
    }
    // A sign-up form's Turnstile check and newsletter consent (verifyHuman
    // and subscribe, older apps' handleSignup; app-runtime.ts): Turnstile
    // checked here, the double opt-in in the company DO (newsletter.ts).
    // Its own limits; not an outgoing request, also without a card
    if (isListApiRequest(request)) {
      log("list");
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      const tier: Tier = props.tier === "paid" ? "paid" : "free";
      // Counted in memory (one D1 write per batch): a loop in an app can't
      // hammer D1 or the company DO through it
      if (!fetchCounter.take(this.env.DB, `list_api:${props.companyId}`, LIST_API_DAILY[tier], (p) => this.ctx?.waitUntil?.(p))) {
        return Response.json({ error: `The daily limit of ${LIST_API_DAILY[tier].toLocaleString("en-US")} calls to verifyHuman and subscribe is reached.`, human: "failed", newsletter: "unavailable" }, { status: 429 });
      }
      return handleListApi(request, this.env, { companyId: props.companyId, app: String(props.app), env: props.env === "production" ? "production" : "preview", tier });
    }
    // Sign-in (app-auth.ts): the broker's token checked here, only for this
    // app environment, and taken once; an email's role in this company
    // only (getUser's team). Not an outgoing request
    if (isAppAuthApiRequest(request)) {
      log("auth");
      if (!props.companyId || !props.app) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      // Sign-in needs a saved card (freeWorkerNeeds): refused before /link writes D1
      if (props.tier !== "paid") return Response.json({ error: "Blocked by OpenPolsia: sign-in in an app needs a saved card with a monthly top-up or auto-recharge." }, { status: 403 });
      const companyId = props.companyId;
      return handleAppAuthApi(request, this.env, {
        companyId,
        app: String(props.app),
        env: props.env === "production" ? "production" : "preview",
        tier: props.tier === "paid" ? "paid" : "free",
        // getUser's team, once per request: metered like an outgoing request (batched, no D1 write each)
        count: () => usageBuffer.add(companySink(this.env), companyId, String(props.app || ""), "fetches", 1, (w) => this.ctx?.waitUntil?.(w))
      });
    }
    // The OpenPolsia images API, answered here for the app's company (its
    // own daily cap, see image-transform.ts)
    if (isImageTransformUrl(request.url)) {
      log("images");
      if (!props.companyId) return new Response("Blocked by OpenPolsia: no company.", { status: 403 });
      return handleImageTransform(this.env, { companyId: props.companyId, tier: props.tier === "paid" ? "paid" : "free", source: "app" }, request);
    }
    // A read of the platform's own site or of an app's address (platformRead):
    // served in-process below, never sent out. Anything else to our own
    // addresses stays refused (outboundBlockReason)
    const read = platformRead(request.url, request.method);
    const blocked = read ? null : platformRead(request.url, "GET") ? "only GET and HEAD requests reach OpenPolsia's own addresses" : outboundBlockReason(request.url);
    if (blocked) {
      log("blocked");
      return new Response(`Blocked by OpenPolsia: ${blocked}.`, { status: 403 });
    }
    if (props.tier !== "paid") {
      log("free");
      const wait = (p: Promise<unknown>) => this.ctx?.waitUntil?.(p);
      wait(late().then((l) => l.sayFreeRefused(this.env, props, host, wait)).catch(() => {}));
      return new Response(FREE_OUTBOUND_BLOCKED, { status: 403 });
    }
    const full = await this.takeFetch(props);
    if (full || !props.companyId) {
      log("daily_limit");
      return new Response(`Blocked by OpenPolsia: ${full}`, { status: 429 });
    }
    // Metered for the company's monthly budget (usage.ts), in batches to D1
    usageBuffer.add(companySink(this.env), props.companyId, String(props.app || ""), "fetches", 1, (p) => this.ctx?.waitUntil?.(p));
    // A company's own domain that is live here: a subrequest to a hostname
    // of our own Cloudflare for SaaS zone never comes back to this worker
    // (Cloudflare answers 522), so it is served in-process, as a visitor's
    // request would be, with nothing of the app's that Cloudflare's edge
    // would have replaced (ownHostRequest). The same for a read of the
    // platform's site or an app's address (platformRead): this worker's own
    // zones, which a subrequest never reaches either. The hop header stops
    // a loop between apps that pass their request headers on; one that
    // drops them is bounded by Cloudflare's limit on Workers calling Workers.
    if (read || (await servedHere(this.env.DB, host))) {
      const raw = (request.headers.get(OWN_HOST_HOPS) || "").trim();
      const hops = /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
      if (hops >= OWN_HOST_MAX_HOPS) {
        log("loop");
        return new Response(`Blocked by OpenPolsia: more than ${OWN_HOST_MAX_HOPS} fetches in a row between apps here (a loop?).`, { status: 508 });
      }
      const self = selfFetch(this.env, this.ctx as unknown as ExecutionContext);
      if (self) {
        const inner = ownHostRequest(request, hops + 1, OUTBOUND_LIMITS.maxBodyBytes);
        if (!inner) {
          log("too_large");
          return new Response(`Blocked by OpenPolsia: request body over ${OUTBOUND_LIMITS.maxBodyBytes / 1024 / 1024} MB.`, { status: 413 });
        }
        // Open Access (app-open-gate.ts): only when the app's code asks on
        // this request for this very host (Firmkit-Pay: <host>; a redirect
        // elsewhere carries none) does a live app say which company's app
        // calls, signed for this host only (the called app never sees it),
        // so that company's free calls and agents' top-ups apply
        const pay = (inner.headers.get(PAY_HEADER) || "").trim().toLowerCase().replace(/\.$/, "") === host.toLowerCase().replace(/\.$/, "") && read !== "site";
        inner.headers.delete(PAY_HEADER);
        inner.headers.delete(FROM_HEADER);
        if (pay && props.env === "production" && props.companyId && props.app && this.env.BETTER_AUTH_SECRET)
          inner.headers.set(FROM_HEADER, await signFrom(this.env.BETTER_AUTH_SECRET, { companyId: props.companyId, app: String(props.app), env: "production" }, host));
        // A read (platformRead) signed out, as anyone on the internet asks:
        // no session reaches the site or another app; on the site no token
        // either. (Authorization
        // stays for an app's address: an Open Access key, an API key of the
        // other app's, as an outside caller sends them.) Everything else is
        // the edge's, exactly as for an outside caller: entry.ts answer,
        // appEdge.serve (block rules, rate limits, Open Access, sign-in)
        if (read) inner.headers.delete("cookie");
        if (read === "site") inner.headers.delete("authorization");
        // Per-client limits there count this company's apps, not the one
        // address every Worker's subrequest has (self-fetch.ts)
        const res = await self(markFromApp(inner, props.companyId));
        log(`${read || "own"}:${res.status}`);
        return res;
      }
      // Never sent out: it would not come back here
      if (read) {
        log("unavailable");
        return new Response("Not available just now: try again in a minute.", { status: 503 });
      }
    }
    // The body streams through (OUTBOUND_LIMITS), never held here; the
    // platform's own request header (Firmkit-Pay) never leaves
    const max = OUTBOUND_LIMITS.maxBodyBytes;
    if (request.headers.has(PAY_HEADER)) {
      const h = new Headers(request.headers);
      h.delete(PAY_HEADER);
      request = new Request(request, { headers: h });
    }
    const out = await sendOutbound(request, max);
    if ("tooLarge" in out) {
      log("too_large");
      return new Response(`Blocked by OpenPolsia: request body over ${max / 1024 / 1024} MB.`, { status: 413 });
    }
    if ("error" in out) {
      log("error");
      return new Response(`Request failed: ${out.error.slice(0, 200)}`, { status: 502 });
    }
    log(out.res.status);
    return out.res;
  }
}

/**
 * An app's fetch() sent upstream by AppGateway (OUTBOUND_LIMITS): the body
 * streamed, at most `max` bytes. A declared Content-Length over it is
 * refused before anything is sent; one under it is passed on as it is (a
 * fixed-length body, its length held to by the runtime). A chunked body is
 * counted as it streams. Past the cap the upstream call is aborted, not
 * just the body stream errored: workerd ends a chunked body whose stream
 * errors as if it were complete, so the upstream would take a cut-off
 * upload for a whole one (scripts/app-gateway-workerd-test.ts).
 * Self-contained (no outside names): that test runs its source in workerd.
 */
export async function sendOutbound(request: Request, max: number): Promise<{ res: Response } | { tooLarge: true } | { error: string }> {
  const abort = new AbortController();
  let overCap = false;
  let body: ReadableStream<Uint8Array> | null = null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > max) return { tooLarge: true };
    if (declared !== null && Number.isFinite(Number(declared))) body = request.body;
    else {
      let sent = 0;
      body = request.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctl) {
            sent += chunk.byteLength;
            if (sent <= max) return ctl.enqueue(chunk);
            overCap = true;
            const e = new Error(`request body over ${max} bytes`);
            abort.abort(e);
            ctl.error(e);
          }
        })
      );
    }
  }
  try {
    const res = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body,
      redirect: "manual",
      // Only the cap aborts it: no timeout (OUTBOUND_LIMITS)
      signal: abort.signal,
      // A streamed body (required by Node's fetch, accepted by workerd's)
      ...(body ? { duplex: "half" } : {})
    } as RequestInit);
    return { res };
  } catch (e) {
    if (overCap) return { tooLarge: true };
    return { error: String((e as Error)?.message || e) };
  }
}

// ---------- Data ----------

export function ensureAppTables(sql: any) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS app (
      name TEXT PRIMARY KEY,
      folder TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      preview_version TEXT,
      production_version TEXT
    );
    CREATE TABLE IF NOT EXISTS app_version (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      env TEXT NOT NULL,
      kind TEXT NOT NULL,
      hash TEXT NOT NULL,
      source_version TEXT,
      has_app_class INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      files TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS app_version_by_app ON app_version (app, env, created_at);
    CREATE TABLE IF NOT EXISTS app_file (
      version_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY (version_id, path)
    );
  `);
  sql.exec(APP_LOG_TABLE_SQL);
  sql.exec(APP_SCRIPT_RUN_SQL);
  sql.exec(APP_CRON_SQL);
  sql.exec(APP_MOVE_IN_SQL);
  sql.exec(APP_MOVE_OUT_SQL);
  sql.exec(APP_MOVE_COPY_SQL);
  // The live home page's speed, the latest run per app (app-pagespeed.ts)
  sql.exec("CREATE TABLE IF NOT EXISTS app_pagespeed (app TEXT PRIMARY KEY, at TEXT NOT NULL, result TEXT NOT NULL)");
  // App Provenance (app-provenance.ts): per live version of an app with
  // "source": "public", its commit and the platform's signed statement
  sql.exec(APP_SOURCE_SQL);
  // Deleted apps wait in the trash (trash.ts)
  sql.exec(TRASH_SQL);
  // Payment keys of the apps and the AI (stripe-apps.ts)
  sql.exec(STRIPE_LOCAL_SQL);
  // Email from the apps: the log, suppression list, counts (app-mail.ts)
  sql.exec(APP_MAIL_SQL);
  // The newsletter: subscribers, drafts, sends (newsletter.ts)
  sql.exec(LIST_SQL);
  // Later columns: same probe pattern as ensureInit (read the cursor, so it
  // doesn't block the ALTER TABLE)
  const columns: [string, string, string][] = [
    ["app", "last_error", "TEXT"],
    ["app", "last_error_at", "TEXT"],
    ["app", "last_error_env", "TEXT"],
    ["app", "preview_token", "TEXT"],
    ["app", "disabled_at", "TEXT"],
    // Moved on by each purge of the app's cache (purgeCache)
    ["app", "cache_gen_preview", "INTEGER NOT NULL DEFAULT 0"],
    ["app", "cache_gen_production", "INTEGER NOT NULL DEFAULT 0"],
    ["app", "disabled_reason", "TEXT"],
    // Who turned it off: "founder" (setAppEnabled over MCP), else OpenPolsia
    ["app", "disabled_by", "TEXT"],
    ["app", "db_bytes_preview", "INTEGER NOT NULL DEFAULT 0"],
    ["app", "db_bytes_production", "INTEGER NOT NULL DEFAULT 0"],
    // The name of the app's databases (Durable Object facets) when it isn't
    // the app name: apps renamed by the earlier website move kept their data
    // under the old name (see freeFacetKey)
    ["app", "facet_key", "TEXT"],
    // Sign-in's session epoch per environment (app-auth.ts): raised to sign
    // everyone out (setAppEnabled signOutUsers)
    ["app", "auth_epoch_preview", "INTEGER NOT NULL DEFAULT 0"],
    ["app", "auth_epoch_production", "INTEGER NOT NULL DEFAULT 0"],
    ["app", "auth_salt", "TEXT"],
    // The object a script ran on ("Class/name"; NULL: App/main)
    ["app_script_run", "obj", "TEXT"],
    // The object's point-in-time bookmark right before a production run
    // (its undo, app-scripts.ts), and after an undo the one of just before it
    ["app_script_run", "bookmark", "TEXT"],
    ["app_script_run", "redo_bookmark", "TEXT"],
    // The Durable Object id the bookmark is of (an undo elsewhere is refused)
    ["app_script_run", "undo_object", "TEXT"],
    // What the version's wrangler config and openpolsia.json add (app-config.ts:
    // assets, Durable Object bindings, vars); NULL: deployed before, served as then
    ["app_version", "config", "TEXT"],
    // The runtime (app-runtime.ts, runtimes/index.ts) it was deployed with
    // and runs on; NULL: deployed before runtimes were recorded (BASELINE_RUNTIME)
    ["app_version", "runtime", "TEXT"],
    // Who put it there (app-trust.ts): a preview's deployer, a production
    // version's promoter ("owner", "admin", "member"; "legacy": from before,
    // judged by the company's history; NULL: not judged yet), and their
    // email when it wasn't the owner. Secrets, the live Stripe key and the
    // phone key reach only an admin's or the owner's versions (trusted)
    ["app_version", "by_role", "TEXT"],
    ["app_version", "by_who", "TEXT"],
    // A copy of a version not judged yet (upgradeRuntime, a move here):
    // when, in which company and app it was first made (JSON {at, in, app})
    ["app_version", "made", "TEXT"],
    // The runner slot of a cron run (app-cron-runner.ts), and whether its
    // runner's report came (its logs and metering are taken once)
    ["app_cron_run", "slot", "INTEGER"],
    ["app_cron_run", "reported", "INTEGER"],
    // The app's name where it came from (app-move.ts); NULL: the same
    ["app_move_in", "from_app", "TEXT"],
    // Which environment sent it (app-mail.ts); rows from before are live
    ["app_mail_rcpt", "env", "TEXT NOT NULL DEFAULT 'production'"]
  ];
  for (const [table, col, def] of columns) {
    try {
      sql.exec(`SELECT ${col} FROM ${table} LIMIT 1`).toArray();
    } catch {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
  }
  sql.exec(APP_OBJECT_SQL);
  sql.exec(APP_DO_IMPORT_SQL);
  sql.exec(APP_IMPORT_JOB_SQL);
  sql.exec(APP_REGION_SQL);
  for (const [table, cols] of [["app_db_move", APP_DB_MOVE_COLUMNS], ["app_object", APP_OBJECT_COLUMNS]] as const) {
    for (const [col, def] of cols) {
      try {
        sql.exec(`SELECT ${col} FROM ${table} LIMIT 1`).toArray();
      } catch {
        sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
  }
}

/** A live version's source (app-provenance.ts): pending until its commit and
 *  signed statement exist (status "signed"), "failed" with why (tried again,
 *  SOURCE_TRIES times per key and day), "cancelled" once another version is
 *  live (never published later); hosts: the signer's site and the hosts its
 *  statement names; stale: signed, but live again (a rollback): signed again
 *  with the hosts and liveSince (created_at) of now, the old statement
 *  served meanwhile. Kept after the version itself is pruned (the history) */
const APP_SOURCE_SQL = `CREATE TABLE IF NOT EXISTS app_source (
  version_id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  repo TEXT,
  commit_sha TEXT,
  envelope TEXT,
  error TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  tried_key TEXT,
  tried_at TEXT,
  hosts TEXT,
  stale INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS app_source_by_app ON app_source (app, created_at)`;

/** The Durable Objects of apps (AppHosts, app-host.ts), registered when
 *  first used (the limits count them), with their database size; and the
 *  objects of deleted apps still to stop or wipe (sweepObjects); and the
 *  old database copies kept after the earlier move of class App databases
 *  out of this DO, until sweepRetiredFacets deletes them. */
const APP_OBJECT_SQL = `
  CREATE TABLE IF NOT EXISTS app_object (
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    cls TEXT NOT NULL,
    name TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT,
    PRIMARY KEY (app, env, cls, name)
  );
  CREATE TABLE IF NOT EXISTS app_object_sweep (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- never one used before: a run deletes its rows by id
    op TEXT NOT NULL,
    app TEXT NOT NULL,
    app_key TEXT NOT NULL,
    env TEXT NOT NULL,
    cls TEXT NOT NULL,
    name TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS app_db_move (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    ok INTEGER,
    tables INTEGER,
    rows_copied INTEGER,
    kv INTEGER,
    bytes INTEGER,
    error TEXT
  );
`;
/** Durable Object imports from an old Cloudflare Worker (importAppData
 *  from "durable-object", do-import.ts), per app incarnation, object
 *  (its binding's class) and reference there (n:<name> or i:<id>): the
 *  object in progress (state, JSON) and the digest of its last finished
 *  import (onlyChanged compares it; cleared once an import of it starts). */
const APP_DO_IMPORT_SQL = `
  CREATE TABLE IF NOT EXISTS app_do_import (
    app TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    env TEXT NOT NULL,
    cls TEXT NOT NULL,
    ref TEXT NOT NULL,
    state TEXT NOT NULL,
    digest TEXT,
    target TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (app, incarnation, env, cls, ref)
  );
`;
/** importAppData with bulk: true (import-jobs.ts): the jobs the alarm runs
 *  to the end, one per app incarnation, environment and binding at a time
 *  (running or paused). params: the source (no tokens); state: where it
 *  is; the counts for its status; attempts: steps begun since the last
 *  that ended (one the platform stopped never ends). app_import_failed:
 *  every failed object of a job (retryFailed copies them again).
 *  app_import_page: the keys of an R2 job copied by runners still to copy,
 *  each page leased to one runner at a time (app-import-runner.ts);
 *  app_import_report: the runners' reports taken (each once). */
const APP_IMPORT_JOB_SQL = `
  CREATE TABLE IF NOT EXISTS app_import_job (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    env TEXT NOT NULL,
    binding TEXT NOT NULL,
    kind TEXT NOT NULL,
    params TEXT NOT NULL,
    state TEXT NOT NULL,
    status TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    unchanged INTEGER NOT NULL DEFAULT 0,
    listed INTEGER NOT NULL DEFAULT 0,
    total INTEGER,
    total_bytes INTEGER,
    last_error TEXT,
    errors_in_row INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE IF NOT EXISTS app_import_failed (
    job TEXT NOT NULL,
    item TEXT NOT NULL,
    error TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS app_import_failed_job ON app_import_failed (job);
  CREATE TABLE IF NOT EXISTS app_import_page (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job TEXT NOT NULL,
    keys TEXT NOT NULL,
    stops TEXT,
    lease TEXT,
    slot INTEGER,
    lease_until INTEGER,
    not_before INTEGER NOT NULL DEFAULT 0,
    deaths INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS app_import_page_job ON app_import_page (job);
  CREATE TABLE IF NOT EXISTS app_import_report (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
`;
/** A row of app_import_job */
interface ImportJobRow {
  id: string;
  app: string;
  incarnation: string;
  env: string;
  binding: string;
  kind: ImportJobKind;
  params: string;
  state: string;
  status: ImportJobStatus;
  done: number;
  bytes: number;
  failed: number;
  skipped: number;
  unchanged: number;
  listed: number;
  total: number | null;
  total_bytes: number | null;
  last_error: string | null;
  errors_in_row: number;
  attempts: number;
  steps: number;
  next_at: number;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
}
/** importAppData's input for from "durable-object" */
type DoImportInput = { bulk?: boolean; listTokenSecret?: string; exportUrl?: string; objects?: string[]; ids?: string[]; names?: string[]; list?: boolean; script?: string; onlyChanged?: boolean; replace?: boolean; tokenSecret?: string; accountId?: string; cursor?: string; origin?: string };
/** Later columns of app_db_move: the old facet kept (retired) after a
 *  move, until when, and when deleted. */
const APP_OBJECT_COLUMNS: [string, string][] = [["missing_since", "TEXT"]];
const APP_DB_MOVE_COLUMNS: [string, string][] = [
  ["retired_facet", "TEXT"],
  ["retired_until", "TEXT"],
  ["retired_deleted_at", "TEXT"]
];

interface AppRow {
  name: string;
  folder: string;
  kind: string;
  created_at: string;
  preview_version: string | null;
  production_version: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_error_env: string | null;
  preview_token: string | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  /** "founder": the founder turned it off (setAppEnabled); NULL: OpenPolsia */
  disabled_by: string | null;
  db_bytes_preview: number;
  db_bytes_production: number;
  facet_key: string | null;
  cache_gen_preview?: number;
  cache_gen_production?: number;
  auth_epoch_preview?: number;
  auth_epoch_production?: number;
  /** Made with the app (since env.COMPANY): part of its keys, so an app made
   *  again under a deleted one's name has new ones (app-auth.ts) */
  auth_salt?: string | null;
}
/** An app that is moving to another company right now (app-move.ts). */
const MOVING_ERROR = (name: string) => `${name} is moving to another company right now: try again once it is done (moveToCompany with the same arguments says how far it is), then in the company it moved to.`;

/** What an AppHost's undo codes mean (app-host.ts bookmark and
 *  undo). */
const UNDO_REFUSED: Record<string, string> = {
  busy: "A script or another undo is running on this object right now. Try again in a minute.",
  gone: "This object isn't the one the script ran on anymore.",
  moving: "The app is being moved to another company right now: try again once the move is done.",
  none: "This object has no point-in-time history here.",
  same: "The object started again without going back: nothing was changed so far (Cloudflare may still put it back at a later restart). Check the data (queryAppDb) before approving again."
};

/** An undo during a move (it copies the object the undo would rewind). */
const UNDO_MOVING = (name: string) => `${name} is moving to another company right now, and an undo can't run during a move: try again once the move is done.`;

/** An app name that isn't one of the company's: where to find the names. */
export function noApp(name: unknown): string {
  return `No app named ${JSON.stringify(String(name ?? "").slice(0, 40))}. listApps shows the company's apps (the website is "site").`;
}
/** Why a turned-off app refuses: who turned it off, in one line. */
function offLine(a: Pick<AppRow, "name" | "disabled_by" | "disabled_reason">): string {
  return a.disabled_by === "founder"
    ? `${a.name} is turned off by the founder (setAppEnabled turns it back on)`
    : `${a.name} was turned off by OpenPolsia${a.disabled_reason ? ` (${a.disabled_reason})` : ""}`;
}

interface VersionRow {
  id: string;
  app: string;
  env: AppEnv;
  kind: "static" | "worker";
  hash: string;
  source_version: string | null;
  has_app_class: number;
  file_count: number;
  bytes: number;
  files: string;
  created_at: string;
  /** app-config.ts AppConfig as JSON (a preview version's; NULL before) */
  config?: string | null;
  /** The runtime it runs on (runtimes/index.ts runtimeFor); NULL: the baseline */
  runtime?: string | null;
  /** Who put it there (app-trust.ts VersionRole; NULL: not judged yet) */
  by_role?: string | null;
  /** ... their email, when it wasn't the owner */
  by_who?: string | null;
  /** Where it was first made, for a copy not judged yet (app-trust.ts) */
  made?: string | null;
}

/** Who deploys or puts a version live (the caller's role: members.ts) */
export interface PutBy {
  role: "owner" | "admin" | "member";
  /** Their email when it isn't the owner (the activity names them) */
  who?: string | null;
}
/** Calls without a caller (the platform's own, checks): the owner's */
const OWNER_PUT: PutBy = { role: "owner" };
/** A version an admin or the owner put there, or an old one judged so
 *  ("legacy": app-trust.ts, behind late()) */
export const trustedRole = (role: string | null | undefined): boolean => role === "owner" || role === "admin" || role === "legacy";
const WITHHELD_NOTE = "Put there by someone who isn't an admin or the owner, it runs without these. Re-promote to restore them: an admin or the owner runs promoteApp (deployApp first if the preview is other code).";

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** One of an app's Durable Objects: its class and name. */
type ObjectRef = { cls: string; name: string };

/** Bytes as MB or GB, short. */
function mb(n: number): string {
  return n >= 1024 * 1024 * 1024 ? `${Math.round((n / 1024 / 1024 / 1024) * 10) / 10} GB` : `${Math.round(n / 1024 / 1024)} MB`;
}

/** apps/<app>/openpolsia.json (or firmkit.json, `file`): {"secrets": ["NAME", ...], "crons":
 *  [{"name", "schedule"}], "stripe": ..., "email": true, "ai": true,
 *  "browser": true, "auth": true, "places": true, "sitemap": ["/path", ...],
 *  "source": "public"}
 *  (the secrets the app gets in its env, its scheduled jobs, see
 *  app-crons.ts, payments, see stripe-apps.ts, email, see app-mail.ts,
 *  sign-in, see app-auth.ts, env.AI, see app-ai.ts,
 *  env.BROWSER, see app-browser.ts, Google Places, see app-places.ts, pages for sitemap.xml besides its
 *  HTML files, see app-seo.ts, and its live source public, see app-provenance.ts). Only these keys are read; anything else is
 *  refused, so a typo doesn't pass silently. */
export function parseAppSettings(
  content: string,
  file = APP_SETTINGS_FILE
): { secrets: string[]; crons: CronSpec[]; stripe?: StripeAppSettings; email?: true; ai?: boolean; browser?: boolean; auth?: true; sitemap?: string[]; meet?: MeetAppSettings; phone?: PhoneAppSettings; places?: true; domains?: true; source?: "public" } | { error: string } {
  const example = `{"secrets": ["OPENAI_API_KEY"]}`;
  let j: unknown;
  try {
    j = JSON.parse(content);
  } catch {
    return { error: `${file} is not valid JSON. Write it like ${example}.` };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { error: `${file} must be an object, like ${example}.` };
  // "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects", "entry" and "open" are checked with the wrangler config's (app-config.ts)
  const extra = Object.keys(j).filter((k) => !["secrets", "crons", "stripe", "email", "ai", "browser", "auth", "sitemap", "meet", "phone", "places", "domains", "source", "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects", "entry", "open"].includes(k));
  if (extra.length) return { error: `${file} has unknown keys (${extra.slice(0, 5).join(", ")}); only "secrets", "crons", "stripe", "email", "ai", "browser", "auth", "meet", "sitemap", "phone", "places", "domains", "source", "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects", "entry" and "open" are read, like ${example}.` };
  // Its live source public (app-provenance.ts): "public", or "private" (the same as leaving it out)
  const rawSource = (j as { source?: unknown }).source;
  if (rawSource !== undefined && rawSource !== "public" && rawSource !== "private") return { error: `"source" in ${file} is "public" (anyone can read the code that runs live, signed by the platform) or "private", like {"source": "public"}.` };
  const source = rawSource === "public" ? ({ source: "public" } as const) : {};
  // Pages for sitemap.xml besides the HTML files (app-seo.ts)
  const sitemapList = parseSitemapSetting((j as { sitemap?: unknown }).sitemap, file);
  if ("error" in sitemapList) return sitemapList;
  const sitemap = sitemapList.length ? { sitemap: sitemapList } : {};
  const list = (j as { secrets?: unknown }).secrets ?? [];
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) return { error: `"secrets" in ${file} must be a list of secret names, like ${example}.` };
  const names = [...new Set(list.map((x: string) => x.trim()))];
  const bad = names.filter((n) => secretNameError(n));
  if (bad.length) return { error: `${file}: ${bad.slice(0, 3).map((n) => JSON.stringify(n)).join(", ")} ${bad.length === 1 ? "isn't a secret name" : "aren't secret names"} (capital letters, digits and _, as in listSecrets).` };
  if (names.length > MAX_SECRETS) return { error: `${file} lists ${names.length} secrets; at most ${MAX_SECRETS}.` };
  const crons = parseCrons((j as { crons?: unknown }).crons, file);
  if ("error" in crons) return crons;
  const rawEmail = (j as { email?: unknown }).email;
  if (rawEmail !== undefined && typeof rawEmail !== "boolean") return { error: `"email" in ${file} is true or false, like {"email": true}.` };
  const email = rawEmail === true ? ({ email: true } as const) : {};
  if (rawEmail === true && names.includes(MAIL_ENV_NAME)) {
    return { error: `${file} asks for "email", which sets ${MAIL_ENV_NAME} itself: remove ${MAIL_ENV_NAME} from "secrets" (or remove "email" to use your own Resend key).` };
  }
  // env.AI and env.BROWSER: true (false is the same as leaving it out)
  const platform: { ai?: boolean; browser?: boolean } = {};
  for (const [key, env] of [["ai", "AI"], ["browser", "BROWSER"]] as const) {
    const v = (j as Record<string, unknown>)[key];
    if (v === undefined) continue;
    if (typeof v !== "boolean") return { error: `"${key}" in ${file} is true or false, like {"${key}": true}.` };
    if (!v) continue;
    if (names.includes(env)) return { error: `${file} asks for "${key}", which sets env.${env} itself: remove ${env} from "secrets".` };
    platform[key] = true;
  }
  // Sign-in (app-auth.ts): env.AUTH_SECRET, env.AUTH_URL, and the email
  // placeholder for the sign-in links (the same as "email": true)
  const rawAuth = (j as { auth?: unknown }).auth;
  let auth: { auth?: true } = {};
  if (rawAuth !== undefined) {
    const parsedAuth = parseAuthSetting(rawAuth, file);
    if (typeof parsedAuth === "object") return parsedAuth;
    if (parsedAuth) {
      // (env.COMPANY only with the one switch "auth": true: app-company.ts)
      const sets = [...AUTH_ENV_NAMES, MAIL_ENV_NAME, ...(parsedAuth === true ? [COMPANY_ENV_NAME] : [])];
      const clash = names.filter((n) => sets.includes(n));
      if (clash.length) return { error: `${file} asks for "auth", which sets ${sets.join(", ")} itself (sign-in links go from the company address): remove ${clash.join(", ")} from "secrets".` };
      auth = { auth: true };
    }
  }
  // Calls (meet.ts): env.MEET, and env.MEET_WEBHOOK_SECRET with a webhook
  const rawMeet = (j as { meet?: unknown }).meet;
  let meet: { meet?: MeetAppSettings } = {};
  if (rawMeet !== undefined && rawMeet !== false) {
    const parsedMeet = parseMeetSettings(rawMeet, file);
    if ("error" in parsedMeet) return parsedMeet;
    const clash = names.filter((n) => MEET_ENV_NAMES.includes(n));
    if (clash.length) return { error: `${file} asks for "meet", which sets ${MEET_ENV_NAMES.join(" and ")} itself: remove ${clash.join(", ")} from "secrets".` };
    meet = { meet: parsedMeet };
  }
  // Phone (phone-settings.ts): the Twilio key and the webhook paths
  const rawPhone = (j as { phone?: unknown }).phone;
  let phone: { phone?: PhoneAppSettings } = {};
  if (rawPhone !== undefined && rawPhone !== false) {
    const parsedPhone = parsePhoneSetting(rawPhone, file);
    if ("error" in parsedPhone) return parsedPhone;
    const clash = names.filter((n) => PHONE_ENV_NAMES.includes(n));
    if (clash.length) return { error: `${file} asks for "phone", which sets ${PHONE_ENV_NAMES.join(", ")} itself: remove ${clash.join(", ")} from "secrets".` };
    phone = { phone: parsedPhone };
  }
  // Google Places (app-places.ts): env.GOOGLE_MAPS_API_KEY, a placeholder
  const rawPlaces = (j as { places?: unknown }).places;
  if (rawPlaces !== undefined && typeof rawPlaces !== "boolean") return { error: `"places" in ${file} is true or false, like {"places": true}.` };
  const places = rawPlaces === true ? ({ places: true } as const) : {};
  // The app's users bring their own domain (app-user-domains.ts): the
  // Cloudflare placeholders CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID
  const rawDomains = (j as { domains?: unknown }).domains;
  if (rawDomains !== undefined && typeof rawDomains !== "boolean") return { error: `"domains" in ${file} is true or false, like {"domains": true}.` };
  const domains = rawDomains === true ? ({ domains: true } as const) : {};
  if (rawDomains === true) {
    const clash = names.filter((n) => DOMAINS_ENV_NAMES.includes(n));
    if (clash.length) return { error: `${file} asks for "domains", which sets ${DOMAINS_ENV_NAMES.join(" and ")} itself: remove ${clash.join(", ")} from "secrets" (or remove "domains" to use your own Cloudflare account).` };
  }
  const rawStripe = (j as { stripe?: unknown }).stripe;
  if (rawStripe === undefined) return { secrets: names, crons, ...email, ...platform, ...auth, ...meet, ...sitemap, ...phone, ...places, ...domains, ...source };
  const stripe = parseStripeSettings(rawStripe, file);
  if ("error" in stripe) return stripe;
  const clash = names.filter((n) => PAYMENT_ENV_NAMES.includes(n));
  if (clash.length) return { error: `${file} asks for "stripe", which sets ${PAYMENT_ENV_NAMES.join(", ")} itself: remove ${clash.join(", ")} from "secrets".` };
  return { secrets: names, crons, stripe, ...email, ...platform, ...auth, ...meet, ...sitemap, ...phone, ...places, ...domains, ...source };
}

/** The env name of app email's placeholder key (app-mail.ts). */
export const MAIL_ENV_NAME = "RESEND_KEY";

/** Runtime `id` is `min` or newer (runtimes/index.ts runtimeOrder) */
const runtimeAtLeast = (id: string, min: string) => id === min || runtimeOrder([id, min])[0] === min;

/** deployApp's note for an app with "domains" (app-user-domains.ts). */
const DOMAINS_DEPLOY_NOTE = {
  how: "Cloudflare's custom_hostnames API, unchanged: POST https://api.cloudflare.com/client/v4/zones/${env.CLOUDFLARE_ZONE_ID}/custom_hostnames with Authorization: Bearer ${env.CLOUDFLARE_API_TOKEN} and {hostname}; GET lists them, GET or DELETE .../custom_hostnames/<id> one. Only this app's own hostnames.",
  dns: "The answer has cname_target: the user adds CNAME <hostname> -> cname_target at their DNS; for a bare domain apex_tip says how. The certificate follows by itself.",
  serve: "Each hostname serves this app's live version: request.headers.get(\"host\") says whose it is.",
  rules: "Added by the live version only (a preview lists them). At most 20 new ones a day per app; none already on Firmkit; no wildcards or IP addresses; pending after 7 days: removed.",
  cost: "$0.11 per hostname a month (Cloudflare's $0.10 + 10%), from the company's wallet, charged daily from the moment it is added.",
  recipe: "skill start-my-business, domains-and-email.md (Your app's users' own domains)"
};
/** The company's pass epoch (company.pass_epoch, migration 0155; raised by
 *  team-shrank.ts): 0 before the migration, null when D1 can't say. */
export async function passEpoch(db: D1Database, companyId: string): Promise<number | null> {
  try {
    return Number((await db.prepare(`SELECT pass_epoch FROM "company" WHERE id = ?`).bind(companyId).first<{ pass_epoch: number }>())?.pass_epoch) || 0;
  } catch (e) {
    return /no such column: pass_epoch/i.test(String((e as Error)?.message ?? e)) ? 0 : null;
  }
}

/** How long a company object keeps the pass epoch it read (passEpochNow) */
export const PASS_EPOCH_MS = 20_000;

/** A new app's own salt for its keys (AppRow.auth_salt) */
export const newAuthSalt = (): string => b64url(crypto.getRandomValues(new Uint8Array(12)));

/** env.APP_ENV: "preview" or "production", in every app (sandboxCode) */
export const APP_ENV_NAME = "APP_ENV";

/** deployApp's note for an app with "auth" (app-auth.ts). */
function authDeployNote(brand: string): Record<string, unknown> {
  return {
    how: 'import { handleAuth, getUser } from "./__openpolsia.js"; first in fetch: const a = await handleAuth(request, env, { name: "<the app name>" }); if (a) return a; then const user = await getUser(request, env): null, or {id, email, name, picture, via, team}. Key users by user.email (always verified). A POST counts as signed in only from the app\'s own pages.',
    team: 'user.team: the person\'s role in this company ("owner", "admin", "member") or null, live on each request. Admin pages: if (!user?.team) return 403. An internal tool: handleAuth(request, env, { name, allowed: (email, u) => !!u.team }). Other roles: keep them in the app\'s own database.',
    company: "env.COMPANY: the company's files, apps, domains, team and usage as the signed-in member: (await env.COMPANY.as(request.headers, request.method))?.listFiles(\"\") (null: no Google or Microsoft sign-in in 12 h, or not in the team). Writes only from the app's own pages. Recipe: customer-login.md.",
    routes: [
      "/auth/login?next=/account: the ready sign-in page (Google, Microsoft, email link)",
      "/auth/google and /auth/microsoft?next=/account: straight to that provider, for a page of your own",
      "POST /auth/email (form field email, from this site): a sign-in link from the company address, once, 15 minutes",
      "POST /auth/logout?next=/: signs out (a form button)"
    ],
    signOutEveryone: 'setAppEnabled with signOutUsers "production" or "preview"',
    providers: `Google's and Microsoft's screens name ${brand}, the sign-in service. Only the email address, name and picture are asked for.`,
    recipe: "skill start-my-business, customer-login.md",
    check: "testAppWrite POST /auth/email with email=<the founder's address>; appLogs emails shows the link (its body is kept in the preview). useAppAsFounder shows what getUser gives the founder."
  };
}

/** openpolsia.json of a deployed version, read leniently: what is valid
 *  is used, what isn't is left out, never an error. deployApp checked it
 *  strictly, but a rule can become stricter later: a cron entry that no
 *  longer passes must never take the app's secrets with it. */
function runtimeSettings(content: string): { secrets: string[]; crons: CronSpec[]; stripe: StripeAppSettings | null; email: boolean; uses: SandboxUses; auth: AuthMethods | null; sitemap: string[]; meet: MeetAppSettings | null; phone: PhoneAppSettings | null; places?: boolean; domains: boolean } {
  let j: any;
  try {
    j = JSON.parse(content);
  } catch {
    return { secrets: [], crons: [], stripe: null, email: false, uses: {}, auth: null, sitemap: [], meet: null, phone: null, domains: false };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { secrets: [], crons: [], stripe: null, email: false, uses: {}, auth: null, sitemap: [], meet: null, phone: null, domains: false };
  const list: unknown[] = Array.isArray(j.secrets) ? j.secrets : [];
  const secrets = [...new Set(list.filter((x): x is string => typeof x === "string").map((x) => x.trim()))].filter((n) => !secretNameError(n)).slice(0, MAX_SECRETS);
  const meet = lenientMeetSettings(j.meet);
  // env.COMPANY with the one switch "auth": true (not an older version's {"google": ...})
  const uses: SandboxUses = { ...(j.ai === true ? { ai: true } : {}), ...(j.browser === true ? { browser: true } : {}), ...(meet ? { meet: true } : {}), ...(j.auth === true ? { company: true } : {}) };
  // "auth": true sends its sign-in links with the email placeholder, unless the version lists a key
  // of its own; an older version's {"google": ...} only with its own "email": true, as deployed
  const auth = lenientAuthSetting(j.auth);
  const email = j.email === true || (!!auth?.links && !secrets.includes(MAIL_ENV_NAME));
  return { secrets, crons: lenientCrons(j.crons), stripe: lenientStripeSettings(j.stripe), email, uses, auth, sitemap: lenientSitemap(j.sitemap), meet, phone: lenientPhoneSetting(j.phone), places: j.places === true, domains: j.domains === true };
}

/** Every string in a value (an object, an array, a string) passed through
 *  f; a number too (an all-digit key stored as INTEGER), which becomes the
 *  masked string only when f changed it. */
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (typeof v === "number" || typeof v === "bigint") {
    const t = String(v);
    const m = f(t);
    return m === t ? v : m;
  }
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), mapStrings(x, f)]));
  return v;
}

/** Why the env names of a config (app-config.ts: vars, Durable Object
 *  bindings, the assets binding) can't be used, or null: each name once,
 *  none of OpenPolsia's own (env.OBJECTS, env.FILES, the keys of "stripe",
 *  "email", "auth", "meet", "phone", "ai", "browser") or a listed secret. */
function configEnvError(
  c: AppConfig,
  secrets: string[],
  uses: SandboxUses,
  email: boolean,
  auth: unknown,
  meet: unknown,
  phone: unknown,
  stripe: unknown,
  file = APP_SETTINGS_FILE,
  domains = false
): string | null {
  const own = new Set<string>(["OBJECTS", "FILES", "AI", "BROWSER", "MEET"]);
  if (domains) DOMAINS_ENV_NAMES.forEach((n) => own.add(n));
  if (email) own.add(MAIL_ENV_NAME);
  if (auth) AUTH_ENV_NAMES.forEach((n) => own.add(n));
  // env.COMPANY: only with the one switch "auth": true (app-company.ts)
  if (auth === true) own.add(COMPANY_ENV_NAME);
  if (meet || uses.meet) MEET_ENV_NAMES.forEach((n) => own.add(n));
  if (phone) PHONE_ENV_NAMES.forEach((n) => own.add(n));
  if (stripe) PAYMENT_ENV_NAMES.forEach((n) => own.add(n));
  const seen = new Map<string, string>();
  const named: [string, string][] = [
    ...Object.keys(c.vars || {}).map((n): [string, string] => [n, "a var"]),
    ...Object.keys(c.objects || {}).map((n): [string, string] => [n, "a Durable Object binding"]),
    ...(c.kv || []).map((n): [string, string] => [n, "a KV namespace"]),
    ...(c.d1 || []).map((n): [string, string] => [n, "a D1 database"]),
    ...Object.keys(c.r2 || {}).map((n): [string, string] => [n, "an R2 bucket"]),
    ...Object.keys(c.queues?.producers || {}).map((n): [string, string] => [n, "a queue producer"]),
    ...(c.assets?.binding ? [[c.assets.binding, "the assets binding"] as [string, string]] : [])
  ];
  for (const [n, what] of named) {
    // An R2 bucket named FILES is env.FILES (the R2 API on the app's files)
    if (n === "FILES" && what === "an R2 bucket") continue;
    if (n.startsWith("__") || own.has(n)) return `env.${n} (${what}) is a name OpenPolsia sets itself here; rename it.`;
    if (secrets.includes(n)) return `env.${n} is both ${what} and a secret in ${file}: keep one (a key belongs in secrets: uploadSecretLink).`;
    const before = seen.get(n);
    if (before) return `env.${n} is both ${before} and ${what}: rename one.`;
    seen.set(n, what);
  }
  return null;
}

/** importAppData's answer for one page. */
function importAnswer(app: string, env: AppEnv, binding: string, r: { imported: number; skipped?: number; cursor: string | null }, what: string): Record<string, unknown> {
  return {
    app,
    env,
    binding,
    imported: r.imported,
    ...(r.skipped ? { skipped: r.skipped, skippedNote: "expired, expiring within a minute, or deleted meanwhile" } : {}),
    ...(r.cursor ? { cursor: r.cursor, next: `More ${what} wait: call importAppData again with this cursor.` } : { done: true })
  };
}

/** deployApp's note on what a config (app-config.ts) set up. */
function configNote(c: AppConfig, notes: string[], run: SandboxCpu): Record<string, unknown> {
  const a = c.assets;
  const env = [
    ...Object.entries(c.objects || {}).map(([n, cls]) => `${n}: Durable Object ${cls} (also env.OBJECTS.${cls})`),
    ...Object.keys(c.vars || {}).map((n) => `${n}: var`),
    ...(c.kv || []).map((n) => `${n}: KV namespace (get, getWithMetadata, put, delete, list; values up to ${KV_LIMITS.valueBytes / 1048576} MiB, keys ${KV_LIMITS.keyBytes} bytes, metadata ${KV_LIMITS.metadataBytes} bytes, expirationTtl at least ${KV_LIMITS.minTtlSeconds} s; one Durable Object: about 1,000 calls a second, every read current, billed as its requests, rows and storage)`),
    ...(c.d1 || []).map((n) => `${n}: D1 database (prepare/bind/first/all/run/raw, batch as one transaction, exec, withSession and getBookmark; D1's result shapes and errors; one Durable Object with its own SQLite, up to 10 GB, one primary: every read current; billed as its requests, rows and storage; read it with queryAppDb className "${n}", change it with changeAppData script className "${n}"; its data from Cloudflare: importAppData from "d1")`),
    ...Object.entries(c.r2 || {}).map(([n, b]) => `${n}: R2 bucket ${b} on env.FILES (folder r2/${b}/; get, head, put, delete, list; only contentType is kept of httpMetadata, no customMetadata; keys follow file names: letters, digits, spaces and . _ - ( ) + , = @ ~ and /; env.FILES' limits)`),
    ...Object.entries(c.queues?.producers || {}).map(([n, p]) => `${n}: queue ${p.queue} (send, sendBatch; contentType v8, json, text or bytes; a message up to ${QUEUE_LIMITS.messageBytes / 1000} KB, a batch ${QUEUE_LIMITS.batchMessages} messages and ${QUEUE_LIMITS.batchBytes / 1000} KB, delaySeconds up to ${QUEUE_LIMITS.maxDelaySeconds / 3600} h${p.delay ? `, ${p.delay} s by default` : ""}; kept ${QUEUE_LIMITS.retentionMs / 86_400_000} days)`),
    ...(a?.binding ? [`${a.binding}: the assets (${a.binding}.fetch(request))`] : [])
  ];
  const consumers = Object.entries(c.queues?.consumers || {}).map(
    ([q, s]) =>
      `${q}: batches of up to ${s.batchSize} (or after ${s.timeout} s) to the queue handler, one batch at a time per object; ${s.retries} retries${s.retryDelay ? ` ${s.retryDelay} s apart` : ""}, then ${s.dlq ? `the dead-letter queue ${s.dlq}` : "dropped"} (appLogs says so). One Durable Object per queue, spread over up to ${Math.min(s.concurrency || QUEUE_LIMITS.defaultShards, QUEUE_LIMITS.maxShards)} (${q}, ${q}#1, ${q}#2, ...) while it has a backlog (max_concurrency, at most ${QUEUE_LIMITS.maxShards}), billed as their requests, rows and storage; the backlog: queryAppDb className "${QUEUE_CLASS}", objectName "${q}" (then "${q}#1", ...), SELECT COUNT(*) FROM msg; the width: SELECT width FROM qmeta on "${q}"`
  );
  const assets = a
    ? `${a.dir ? a.dir + "/" : "The app folder's files"}${a.dir ? " is served" : " are served"} before the code${a.first === true ? " (run_worker_first: the code goes first)" : Array.isArray(a.first) ? ` (the code first for ${a.first.join(", ")})` : ""}${a.notFound === "single-page-application" ? "; page loads of other paths get index.html" : a.notFound === "404-page" ? "; missing pages get the nearest 404.html" : ""}`
    : null;
  const redirect = c.redirect ? `Every request goes on to ${c.redirect} (301, path and query kept). Put the old domain on this app: setupDomain.` : null;
  const free = !!run.free;
  const cpu = c.cpuMs
    ? `Up to ${c.cpuMs.toLocaleString("en-US")} ms of CPU time per request (limits.cpu_ms)${run.cpuWaits ? `, but ${APP_LIMITS.cpuMs.toLocaleString("en-US")} for now: more isn't on for this company yet.${payLifts()}` : free ? `, but ${APP_FREE_CPU_MS} for now: more needs a saved card with a monthly top-up or auto-recharge.` : "."}`
    : null;
  const n = c.block?.length || 0;
  const block = n ? `${n} traffic rule${n === 1 ? "" : "s"}: a matching request gets a 403 before the app runs (still metered as one request, no app CPU). appLogs shows how many each blocked per day.` : null;
  const r = c.redirects?.length || 0;
  const redirects = r ? `${r} redirect${r === 1 ? "" : "s"}: a 301 before the app runs, query kept.` : null;
  if (!assets && !env.length && !consumers.length && !notes.length && !redirect && !cpu && !block && !redirects) return {};
  return { config: { ...(redirect ? { redirect } : {}), ...(redirects ? { redirects } : {}), ...(block ? { block } : {}), ...(cpu ? { cpu } : {}), ...(assets ? { assets } : {}), ...(env.length ? { env } : {}), ...(consumers.length ? { queues: consumers } : {}), ...(notes.length ? { notes } : {}) } };
}

/** deployApp's note on a built app (app-build.ts): the entry, TypeScript,
 *  the npm packages at their exact versions. */
function buildNote(entry: string, b: Extract<Awaited<ReturnType<typeof buildApp>>, { built: true }>): Record<string, unknown> {
  return {
    entry,
    ...(b.typescript ? { typescript: `${b.typescript} file${b.typescript === 1 ? "" : "s"}, types stripped (no type check)` } : {}),
    ...(b.packages.length
      ? { npm: b.packages.map((p) => `${p.name}@${p.version}`), npmSize: `${b.npmModules} modules, ${Math.max(1, Math.round(b.npmBytes / 1024))} KB (esm.sh builds, stored with this version)` }
      : {}),
    ...(b.notes.length ? { warnings: b.notes } : {})
  };
}

/** index.js exports class App (requests then go to that Durable Object). */
function exportsAppClass(src: string): boolean {
  return /\bexport\s+class\s+App\b/.test(src) || /\bexport\s*\{[^}]*\bApp\b[^}]*\}/.test(src);
}

async function hashFiles(files: { path: string; content: string }[]): Promise<string> {
  return (await sha256Hex(files.map((f) => `${f.path}\u0000${f.content}\u0000`).join(""))).slice(0, 16);
}

/** The first bytes of a response body as text (stops reading after max). */
async function readPrefix(res: Response, max: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let done = false;
  while (total <= max) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    chunks.push(r.value);
    total += r.value.length;
  }
  reader.cancel().catch(() => {});
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  const text = new TextDecoder().decode(all.slice(0, max));
  return { text, truncated: !done || total > max };
}

// ---------- The apps of one company (used inside CompanyDO) ----------

/** What the company DO learns about every served app request: the hook
 *  where traffic is counted (see onServed in company-do.ts). */
export interface ServedInfo {
  app: string;
  env: AppEnv;
  via: string;
  kind: "static" | "worker" | null;
  /** The visitor's request (full public URL, visitor headers) */
  request: Request;
  response: Response;
  /** The visitor's country (two letters), when the edge knew it */
  country?: string;
  /** The app threw an uncaught exception (the response is the 500 page) */
  exception?: boolean;
}

export interface AppsHostOptions {
  sql: any;
  state: DurableObjectState;
  env: Env;
  /** The company is deleted, and for 7 days it can come back (company-trash.ts) */
  inTrash?: () => boolean;
  companyId: () => Promise<string>;
  /** The company's region (company-region.ts): its object's own id's
   *  jurisdiction. Its apps' objects, cron runners and import runners are
   *  made there too. */
  region?: CompanyRegion;
  /** The company has the paid limits (plan.ts COMPANY_PAID_SQL) */
  isPaid: () => Promise<boolean>;
  /** Pricing v3 (pricing.ts): the included amount is drawn from the
   *  account's free allowance */
  allowanceMode?: () => Promise<boolean>;
  /** The company is an agent trial nobody claimed yet (mcp-trial.ts): its
   *  apps never go live (liveLocked) */
  agentTrial?: () => Promise<boolean>;
  onChange?: () => void;
  /** A request was resolved to (app, env) and answered: count it here. */
  onServed?: (info: ServedInfo) => void;
  /** Analytics hits the edge counted (analytics.ts Hit, checked again
   *  when added). */
  onHits?: (hits: unknown[]) => void;
  /** An app stored a new sign-up (its response carried SIGNUP_HEADER). */
  onSignup?: (app: string, env: AppEnv) => void;
  /** An app failed (an exception, a failed cron), at most once a minute per
   *  app and environment: the founder's app_error routine (routine-triggers.ts). */
  onAppError?: (app: string, env: AppEnv) => void;
  /** An app was deleted for good (purged from the trash): release what
   *  lives outside this DO (its custom domains, payment keys and rules,
   *  files in R2, analytics). */
  onAppDeleted?: (name: string, deletedAt?: string) => void;
  /** An app incarnation was purged (deleted for good, or its old one when
   *  another app has the name now): its Open Access objects go */
  onOpenGone?: (name: string, key: string, incarnation: string) => void;
  /** The live crons changed (the next alarm may have to come earlier). */
  onCronsChanged?: () => void;
  /** A publishSource run ended (app-provenance.ts): a statement signed, or
   *  the source turned off; the public index of App Provenance follows
   *  (provenance-index.ts) */
  onSourceChanged?: () => void;
  /** Send a promote's changed pages to IndexNow (submitIndexNow in
   *  app-seo.ts); without it nothing is sent (tests). */
  indexNow?: (s: { origin: string; key: string; urls: string[] }) => Promise<unknown>;
  /** The monthly budget (usage.ts): 80% of the included amount used
   *  ("warn"), the first time this month, or reached, the first time this
   *  month for each reason (status.stop): tell the owner (email, card). */
  onBudget?: (kind: "warn" | "reached", status: UsageStatus) => void;
  /** The apps stopped because the allowance or the wallet couldn't be
   *  charged (stop "unchecked"), the first time this month: tell the admins.
   *  dbTrouble: D1 gave no answer for too long; else a draw that fails. */
  onUnchecked?: (status: UsageStatus, dbTrouble: boolean) => void;
  /** The wallet (wallet.ts): after a draw, the owner's side (auto-recharge,
   *  the wallet-low email), in the background */
  onWalletDraw?: (userId: string, empty: boolean) => void;
  /** An eval company (evals.ts): app email is only logged (dry run) */
  evalCompany?: () => Promise<boolean>;
  /** The company's live app email was paused (app-mail.ts): tell the
   *  founder (card, email) and the owner */
  onAppMailPaused?: (reason: string, ownerKnows?: boolean) => void;
  /** A newsletter was approved (newsletter.ts): the alarm sends it */
  onNewsletterQueued?: () => void;
  /** A bulk import started or resumed: the alarm runs its steps (import-jobs.ts) */
  onImportQueued?: () => void;
  /** The app runtimes (runtimes/index.ts); tests give their own */
  runtimes?: RuntimeRegistry;
  /** The company's repos (repos.ts), for apps with "source": "public"
   *  (app-provenance.ts); without it their statements wait */
  repoCtx?: () => Promise<RepoCtx>;
}

/** A version in listApps: who put it there, what it runs without (app-trust.ts) */
export interface VersionView {
  id: string;
  hash: string;
  files: number;
  bytes: number;
  created_at: string;
  by?: string;
  withheld?: string[];
  withheldNote?: string;
  /** A preview that turns "source" on: promoting it makes the source repo public */
  sourceFirst?: string;
}

export interface AppView {
  name: string;
  /** The company website (MAIN_APP) */
  main: boolean;
  kind: string;
  folder: string;
  database: boolean;
  previewUrl: string | null;
  /** The secret part of the preview host (the dashboard builds the link) */
  previewToken: string | null;
  liveUrl: string | null;
  preview: VersionView | null;
  production: VersionView | null;
  /** The preview is newer than what is live */
  previewAhead: boolean;
  /** A preview and no live version yet (NOT_LIVE_NOTE) */
  notLive?: string;
  /** An earlier live version exists (rollback possible) */
  canRollback: boolean;
  databaseBytes: { preview: number; production: number };
  disabled: { at: string; reason: string | null } | null;
  lastError: { env: string | null; at: string | null; message: string } | null;
  /** The last app script runs (runAppScript), newest first */
  scriptRuns: { id: string; env: string; script: string; status: string; rowsChanged: number | null; startedAt: string; restoredAt: string | null }[];
  /** The live version's crons: next run, last result (app-crons.ts) */
  crons: CronView[];
  /** Its Durable Objects besides App "main" (class, name, bytes; at most 100 each) */
  objects: { preview: { cls: string; name: string; bytes: number }[]; production: { cls: string; name: string; bytes: number }[] };
  /** How many there are in all */
  objectCount: { preview: number; production: number };
}

export interface CronView {
  name: string;
  schedule: string;
  /** null while paused */
  nextRunAt: string | null;
  /** Why it doesn't run now: "off" (the app is turned off), "plan" (the
   *  company has no paid limits, isPaid), "limit"
   *  (today's runs are used up) */
  paused: "off" | "plan" | "limit" | null;
  lastRun: { status: string; startedAt: string; ms: number | null; manual: boolean; env: string } | null;
}

export interface SignupSummary {
  total: number;
  recent: { email: string; created_at: string }[];
}

/** exception: the app threw (counted in analytics) */
type ServeResult = { response: Response; error?: string; kind?: "static" | "worker" | null; exception?: boolean };

/** A JS app script loaded into the app's sandbox (see runInSandbox). */
interface SandboxScript {
  path: string;
  source: string;
  hash: string;
}

/** The env of a script's sandbox: only string values (the app's secrets),
 *  never a binding, and never the names in `reserved` (FILES: an app's
 *  env.FILES is its R2 folder, which a script doesn't get). Writes through
 *  a binding wouldn't roll back with the script's transaction. */
export function scriptEnv(env: Record<string, unknown>, reserved: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string" && !reserved.includes(k)) out[k] = v;
  return out;
}

/** deployApp's note about the app scripts it left out. */
function scriptsNote(scripts: string[]): Record<string, unknown> {
  return scripts.length ? { scripts, scriptsNote: "App scripts aren't deployed (never served or run on deploy): run them with changeAppData script." } : {};
}

/** Founder-only card: put an app's live object back to right before one
 *  production script run (its point-in-time bookmark). */
export const APP_RESTORE_DB_ACTION = "restore_app_db";
/** An old founder-only card (before every production run had its undo):
 *  run one script without a restore point. Approving one now only closes it. */
export const APP_SCRIPT_NO_UNDO_ACTION = "allow_script_without_undo";

const TEST_LOG_LINES = 20;

/** testApp's `logs`: the console lines and exception of that request (at
 *  most 20, the last ones), as untrusted app output. */
function testLogs(app: string, logs: CapturedLog[]): { logs?: string; moreLogs?: string } {
  const lines = logs.filter((l) => l.level !== "request");
  if (!lines.length) return {};
  const shown = lines.slice(-TEST_LOG_LINES);
  const text = formatLogLines(shown.map((l) => ({ at: new Date(l.at).toISOString(), level: l.level, status: null, text: l.text })).reverse());
  return {
    logs: wrapUntrusted(`log lines of the app ${app} (preview) from this request, newest first`, text),
    ...(lines.length > shown.length ? { moreLogs: `${lines.length - shown.length} earlier lines: appLogs with env "preview".` } : {})
  };
}

/** A cron run's result, as runAppCron (and runDueCrons) get it. */
type CronResult = { ok: boolean; skipped?: boolean; error?: string; ms?: number; run?: string; logs: CapturedLog[] };

/** runAppCron's `logs`: the run's console lines (at most 20, the last
 *  ones), as untrusted app output. */
function cronLogs(app: string, env: AppEnv, logs: CapturedLog[]): { logs?: string; moreLogs?: string } {
  const lines = logs.filter((l) => l.level !== "request");
  if (!lines.length) return {};
  const shown = lines.slice(-TEST_LOG_LINES);
  const text = formatLogLines(shown.map((l) => ({ at: new Date(l.at).toISOString(), level: l.level, status: null, text: l.text })).reverse());
  return {
    logs: wrapUntrusted(`log lines of the app ${app} (${env}) from this cron run, newest first`, text),
    ...(lines.length > shown.length ? { moreLogs: `${lines.length - shown.length} earlier lines: appLogs with env "${env}".` } : {})
  };
}

const SIGNUP_CACHE_MS = 60_000;
/** An object whose class the app's version no longer exports: its alarms
 *  wait this long (a rollback or a fix brings it back), then go. */
const CLASS_GONE_DAYS = 7;
/** A kept record (CompanyApps.record) is built again after this at the latest */
const RECORD_REBUILD_MS = 60_000;
/** The owner's account secrets (secrets.ts) are read again after this for
 *  sandbox ids and masks (an app's env and deployApp read them each time) */
const ACCOUNT_SECRETS_TTL_MS = 60_000;
/** A D1 read of the account secrets that takes longer counts as failed */
const ACCOUNT_SECRETS_READ_MS = 3_000;
/** Log lines taken per app environment from one edge report */
const EDGE_REPORT_LINES = 1000;
const EDGE_LOG_LEVELS = new Set(["debug", "log", "info", "warn", "error", "exception", "request"]);
/** The company's active own domains are read from D1 at most this often. */
const OWN_DOMAINS_MS = 60_000;

export class CompanyApps {
  /** known: false while D1 never answered (then value is false) */
  private paidCache: { value: boolean; at: number; known?: boolean } | null = null;
  /** The company's active own domains (app-address.ts), read from D1 at
   *  most every OWN_DOMAINS_MS; what list(), the prompt and the tool
   *  results name as an app's address */
  private ownCache: { at: number; value: OwnDomains } | null = null;
  /** Each live app's own domain, live or not yet, read with ownCache */
  private hostsCache: Record<string, string> = {};
  /** The company's domains with and without a working "*", read with ownCache */
  private zonesCache: OwnZones | null = null;
  /** Made before the move to openpolsia.app (SITES_MOVED_AT), read once with ownCache */
  private madeBeforeMove: boolean | null = null;
  /** The company's brand (brand.ts), read with ownCache: its apps domain */
  private brandCache: Brand | null = null;
  /** An unclaimed agent trial (ownDomains, sitesDomain) */
  private trialCache = false;
  private failureRecordedAt = new Map<string, number>();
  private signupCache = new Map<string, { at: number; value: SignupSummary | null }>();
  private maskCache: { version: string; mask: (text: string) => string; values: string[] } | null = null;
  /** App environments with a script run in progress (one at a time) */
  private scriptBusy = new Map<string, string>();
  /** App log lines waiting to be written (see app-logs.ts) */
  private logBuffer = new AppLogBuffer();
  /** What visits brought and isn't written yet (write-pace.ts): the lines
   *  in logBuffer, this many visits for the daily limit, and usage.hold's */
  private pace = new WritePace();
  private heldRequests = 0;
  /** Requests blocked by traffic rules (app-traffic.ts), not written yet:
   *  blockedKind → how many */
  private heldBlocked = new Map<string, number>();
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  /** When a cron's failure was last made the app's error (app:env:name) */
  private cronErrorAt = new Map<string, number>();
  /** Cron runs handed to their runners, by run id: resolved with the
   *  result when the runner reports (runAppCron's answer, runDueCrons) */
  private cronWaiters = new Map<string, { promise: Promise<CronResult>; resolve: (r: CronResult) => void }>();
  /** App environments (`app:env`) whose App "main" a late run left going
   *  while another run still used it: stopped once no run uses it. */
  private cronFacetOwed = new Set<string>();
  /** Apps with an importAppData from "durable-object" running (one at a time) */
  private doImportBusy = new Set<string>();
  /** The look at the due crons in progress (one at a time) */
  private dueTick: Promise<{ tick: CronTick; done: Promise<unknown>; ended: Promise<unknown> }> | null = null;

  /** Who has the records near the visitors (app-region.ts; APP_NEAR) */
  readonly near: RegionPush;

  /** Payment keys of the apps and the AI (stripe-apps.ts) */
  readonly stripe: CompanyStripe;

  /** A move to another company (app-move.ts, mcp-move.ts): this company's
   *  half when an app leaves, and when one comes in */
  readonly moveOut: MoveOut;
  readonly moveIn: MoveIn;

  /** What the apps cost this month, and the budget (usage.ts) */
  readonly usage: CompanyUsage;
  /** The founder's wallet above the included amount (wallet.ts) */
  readonly wallet: CompanyWallet;
  private usageCache: { at: number; tier: Tier; status: UsageStatus } | null = null;
  private usageSeeded = false;
  private mirroredAt = 0;

  /** Email from the apps (app-mail.ts) */
  readonly mail: CompanyAppMail;
  /** The newsletter: sign-ups with double opt-in, sending (newsletter.ts) */
  readonly newsletter: CompanyList;

  /** The company's region (o.region): "eu" for an EU company (whoami, the
   *  deploy's jurisdiction note) */
  get region(): CompanyRegion | undefined {
    return this.o.region;
  }

  constructor(private o: AppsHostOptions) {
    this.near = new RegionPush({
      sql: o.sql,
      env: o.env,
      companyId: o.companyId,
      region: o.region ?? null,
      record: (app, env) => this.record(app, env),
      code: (app, env, versionId) => this.nearCode(app, env, versionId),
      file: (filesId, path) => this.fileContent(filesId, path),
      filesIds: (app) => ([...this.sql.exec("SELECT DISTINCT COALESCE(source_version, id) AS id FROM app_version WHERE app = ?", app)] as { id: string }[]).map((r) => r.id),
      alarmWithin: (ms) => this.alarmWithin(ms),
      waitUntil: (p) => this.o.state?.waitUntil?.(p),
      off: () => !!this.o.inTrash?.()
    });
    this.stripe = new CompanyStripe({ sql: o.sql, env: o.env, companyId: o.companyId, onChange: () => this.recordsChanged() });
    const port = this.movePort();
    this.moveOut = new MoveOut(port);
    this.moveIn = new MoveIn(port);
    this.usage = new CompanyUsage(o.sql, (fn) => (o.state.storage?.transactionSync ? o.state.storage.transactionSync(fn) : fn()));
    // Usage above the included amount at cost + 10% from USAGE_MARKUP_FROM on
    this.usage.markupFrom = usageMarkupStart(o.env);
    this.wallet = new CompanyWallet({
      usage: this.usage,
      db: () => this.o.env.DB as D1Database | undefined,
      companyId: o.companyId,
      v3: () => pricingV3BillingOn(this.o.env as { PRICING_V3_BILLING_FROM?: string }),
      paused: async () => {
        const env = this.o.env as Env;
        // Who pays (payer-of.ts): normally the owner
        const who = await payerOf(env, await o.companyId());
        return !!who && (!!who.grace?.paused || !!(await billingState(env, who.userId))?.paused);
      },
      payers: () => payersReady(this.o.env as Env),
      afterDraw: (userId, empty) => this.o.onWalletDraw?.(userId, empty)
    });
    this.mail = new CompanyAppMail({
      sql: o.sql,
      env: o.env,
      companyId: o.companyId,
      tier: () => this.tier(),
      evalCompany: o.evalCompany,
      // Only an app whose deployed version in that environment asked for it
      enabled: (app, env) => {
        const a = this.app(app);
        const v = a ? this.version(env === "preview" ? a.preview_version : a.production_version) : undefined;
        return !!v && !a!.disabled_at && this.emailOf(v);
      },
      log: (app, env, level, text) => void this.recordLogs(app, env, [{ at: Date.now(), level, text, status: null }]),
      bill: (app, n) => this.usage.add(app, { emails: n }),
      onPaused: (reason, ownerKnows) => this.o.onAppMailPaused?.(reason, ownerKnows),
      waitUntil: (p) => this.o.state?.waitUntil?.(p),
      // Its sign-in links, the one app email a company that holds customer data still sends (app-mail.ts signInLinkMail)
      signInLink: async (app, env) => {
        const a = this.app(app);
        const v = a ? this.version(env === "preview" ? a.preview_version : a.production_version) : undefined;
        if (!a || !v || !this.authOn(v) || !o.env?.BETTER_AUTH_SECRET) return null;
        const companyId = await o.companyId();
        // Every hostname of this app environment that answers (several per app: domain-hosts), its users' own too
        const hosts = await this.hostsOf(app, env).catch(() => []);
        return {
          secret: await appSessionSecret(o.env.BETTER_AUTH_SECRET, companyId, app, env, this.authEpoch(app, env), this.authSalt(app)),
          previewToken: a.preview_token,
          ownHosts: hosts.map((h) => h.hostname)
        };
      },
      appHosts: (app) => this.mailAppHosts(app)
    });
    this.newsletter = new CompanyList({
      sql: o.sql,
      env: o.env,
      companyId: o.companyId,
      tier: () => this.tier(),
      evalCompany: o.evalCompany,
      // The confirmation: app email of the form's app, with its limits
      sendMail: (app, env, email, idem) => this.mail.send(app, env, email, idem, { system: true }),
      paused: () => this.mail.paused(),
      // A newsletter's really bad rates pause the apps' email too (card, owner alert)
      pauseAppMail: (reason) => void this.mail.pause(reason),
      bill: (n) => this.usage.add("newsletter", { emails: n }),
      onQueued: () => this.o.onNewsletterQueued?.(),
      // The website for ?ref=newsletter links: its own domain when active
      site: (slug) => ({ slug, domain: this.knownOwnDomains()[MAIN_APP]?.production || null, sitesDomain: this.sitesDomain() })
    });
  }

  // ----- Email from the apps (app-mail.ts) -----

  /** One email from an app (AppGateway's call through the company DO). */
  async appMailSend(app: string, env: AppEnv, email: AppEmail, idempotencyKey?: string): Promise<AppMailAnswer> {
    return this.mail.send(app, env, email, idempotencyKey);
  }

  /** A Resend webhook event for one of the company's app emails (or newsletters). */
  appMailEvent(ev: AppMailEvent): { ok: true } {
    const out = this.mail.event(ev);
    this.newsletter.event(ev);
    return out;
  }

  /** An address that unsubscribed (or another reason) on the suppression list. */
  appMailSuppress(address: string, reason: SuppressReason): { ok: true } {
    return this.mail.suppress(address, reason);
  }

  /** appEmailLog: the emails of one app environment, newest first. */
  async emailLog(input: { app: string; env?: AppEnv; limit?: number; id?: string }): Promise<Record<string, unknown>> {
    const a = this.app(String(input.app || ""));
    if (!a) return { error: noApp(input.app) };
    const out = await this.mail.log({ ...input, app: a.name });
    const env = input.env === "preview" ? "preview" : "production";
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!input.id && !(v && this.emailOf(v))) {
      out.setup = `The ${env} version of ${a.name} doesn't send email: add "email": true to apps/${a.name}/${this.settingsName(v)}, call Resend's API with env.RESEND_KEY, and deploy.`;
    }
    return out;
  }

  /** deployApp's note for an app with "phone". */
  private async phoneDeployNote(name: string, routes: PhoneAppSettings): Promise<Record<string, unknown>> {
    this.phoneKeyCache = null;
    const key = await this.phoneKey().catch(() => null);
    return {
      env: ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY", "TWILIO_API_SECRET", "PHONE_URL", "PHONE_SECRET"],
      ...(key ? {} : { off: 'Phone isn\'t on for this company yet: setupPhone on, then buyPhoneNumber. Until then only PHONE_URL and PHONE_SECRET are set.' }),
      calls: `Numbers assigned to ${name} (buyPhoneNumber or setupPhone assign, app "${name}") send calls to ${routes.voice ?? "(no voice path)"} and texts to ${routes.sms ?? "(no sms path)"} of the live version; answer with TwiML.`,
      check: 'Every request from Twilio comes through the platform: first in the handler, const p = await phoneRequest(request, env) (import { phoneRequest } from "./__openpolsia.js"); null means it isn\'t from Twilio: answer 403. p is Twilio\'s parameters (From, To, CallSid, ...).',
      urls: "For Twilio to call the app back (a call's Url, StatusCallback, recordingStatusCallback, transcribeCallback, <Gather action>): env.PHONE_URL + \"/your/path\" (absolute), or a relative path without a leading slash.",
      api: "Twilio's REST API with Basic auth TWILIO_API_KEY:TWILIO_API_SECRET at https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/...: calls, conferences, recordings, transcriptions, messages, Lookup. Buying or changing numbers is the platform's (buyPhoneNumber, setupPhone assign).",
      recipe: "skill add-phone"
    };
  }

  /** The hostnames of an app environment that answer (custom_domain);
   *  added_by: set when the app's users added it (app-user-domains), null
   *  for the founder's own. App email goes out from the email domain of the
   *  founder's own live ones (mail.ts appMailRows). */
  private async hostsOf(app: string, env: AppEnv): Promise<{ hostname: string; added_by: string | null }[]> {
    const { results } = await this.o.env.DB.prepare(
      `SELECT hostname, added_by FROM custom_domain WHERE company_id = ? AND COALESCE(app_name, 'site') = ? AND COALESCE(env, 'production') = ? AND status IN ('active', 'active_redeploying')`
    )
      .bind(await this.o.companyId(), app, env)
      .all<{ hostname: string; added_by: string | null }>();
    return results ?? [];
  }

  /** The founder's own hostnames of the live app (not its users'): where
   *  its email goes out from (mail.ts appMailRows); [] when D1 fails. */
  private async mailAppHosts(app: string): Promise<string[]> {
    return (await this.hostsOf(app, "production").catch(() => [])).filter((h) => !h.added_by).map((h) => h.hostname);
  }

  /** deployApp's note for an app with "email": true. */
  private async emailDeployNote(app: string): Promise<Record<string, unknown>> {
    let from: string | null = null;
    let fromDomains: string[] = [];
    try {
      const companyId = await this.o.companyId();
      const row = await this.o.env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
      const verified = await verifiedMailDomains(this.o.env.DB, companyId);
      const rows = appMayHaveOwnSender(verified) ? appMailRows(verified, await this.mailAppHosts(app)) : verified;
      if (row?.slug) from = mailIdentity(row.slug, senderRow(rows), await companyBrand(this.o.env.DB, companyId)).address;
      fromDomains = rows.map((r) => r.domain);
    } catch {}
    return {
      ...(from ? { from } : {}),
      ...(fromDomains.length ? { fromDomains } : {}),
      preview: `sent to the recipient too, at most ${APP_MAIL_LIMITS.previewDaily} a day; to an example.com address logged, not sent. env.APP_ENV is "preview" there`,
      production: "sent to the recipient",
      how: 'fetch("https://api.resend.com/emails", {method: "POST", headers: {Authorization: `Bearer ${env.RESEND_KEY}`, "Content-Type": "application/json"}, body: JSON.stringify({from: "Name <receipts@your-domain>", to, subject, html})}): one recipient per email. `from` may be any address on one of the company\'s verified own email domains (fromDomains); without one (or with any other) it goes out from the app\'s default address (from: on the domain the live app is served from when that is set up for mail, else the company\'s default domain, or its shared address).',
      check: "appLogs emails shows what was sent (preview: with the body)."
    };
  }

  // ----- The monthly budget (usage.ts) -----

  /** This month's usage and budget. Reused for USAGE_STATUS_MS unless
   *  `fresh`. When the budget is reached (or lifted: a new month, a higher
   *  budget) the records change, so the edge stops (or starts) running app
   *  code within seconds; the first warning and the first stop of a month
   *  go to the owner (onBudget), and the stop closes the objects' sockets.
   *  Only what D1 really said counts: while a read it depends on failed
   *  (`unsure`), nothing is stopped, lifted, mailed or written. That has a
   *  ceiling (pastUndecided): then the apps stop after all, and the admins
   *  hear it. A draw that failed for any other reason than D1's trouble
   *  isn't undecided: no money was granted, the apps stop at once. */
  async usageStatus(fresh: boolean | "report" = false): Promise<UsageStatus> {
    const tier = await this.tier();
    const now = Date.now();
    const c = this.usageCache;
    // A report with usage looks again, but at most once a second (busy
    // companies send many)
    const maxAge = fresh === true ? -1 : fresh === "report" ? 1000 : USAGE_STATUS_MS;
    if (c && c.tier === tier && c.status.month === monthOf(now) && now - c.at < maxAge) return c.status;
    this.usage.expireHolds(now);
    this.usage.markupFrom = usageMarkupStart(this.o.env);
    this.seedStorage(now);
    await Promise.all([this.refreshReconciled(fresh === true), this.refreshAllowanceMode()]);
    const raise = this.raiseAllowed(tier);
    const enforce = cloudEnforced(this.o.env);
    const month = monthOf(now);
    // The wallet above the included amount (paid companies): its view from
    // D1 while it matters (from 80% of the included amount), and a new hold
    // as the cost nears the limit (wallet.ts)
    const walletOn = tier === "paid";
    // Someone else pays from here on, or no longer (wallet.ts settle)
    const included = () => this.usage.status(tier, now, raise, enforce).included;
    const costOf = (m: string, inc: number) => this.usage.costOf(m, enforce, now, inc);
    const settle = () => this.wallet.settle(month, now, included(), costOf);
    if (this.wallet.payerDue(now)) await settle();
    // An old plan that ended in the month: what was used under it stays free
    // (not on a guess: only what D1 really said about the account; nor for a
    // budget an admin set: lowering that stops the apps)
    const adminSet = !this.usage.allowanceMode && this.usage.capSetting() !== null;
    if (!adminSet && !this.accountUnknown()) this.wallet.keepIncluded(month, included(), costOf);
    const look = () => this.usage.status(tier, now, raise, enforce, walletOn ? this.wallet.limit(month, raise, now) : null, this.wallet.skipUsd(month));
    let status = look();
    // Pricing v3: the account's free allowance first, in small draws
    if (this.usage.allowanceMode) {
      // (D1 failed on the draw this check waited for: not asked again by each, they would wait one by one)
      await this.oneDraw(async () => now - this.allowanceFailedAt >= WALLET.retryMs && (await this.drawAllowanceFor(look(), month, now)));
      status = look();
    }
    if (walletOn && raise && status.cost >= USAGE_CAPS.warnAt * status.included) {
      await this.wallet.refresh(month, false, now);
      await this.oneDraw(async () => {
        const st = look();
        if (!this.wallet.wants(st, now)) return false;
        const drew = await this.wallet.draw(st, now);
        // Who pays changed unseen: first settled, then their draw
        if (drew || !this.wallet.payerDue(now) || !(await settle())) return drew;
        const again = look();
        return this.wallet.wants(again, now) && (await this.wallet.draw(again, now));
      });
      status = look();
    }
    const unsure = this.unsureBudget(tier, status, now);
    const ceiling = unsure && this.pastUndecided(tier, status, now);
    if (ceiling) {
      status = { ...status, warn: false, reached: true, stop: "unchecked", ...(this.accountUnknown() ? { unsure: true as const } : {}) };
    } else if (unsure) {
      const s = this.usage.stopState();
      const reached = s.reached && s.month === month;
      status = { ...status, warn: false, reached, stop: reached ? (status.stop ?? "included") : null, unsure: true };
    } else {
      if (this.usage.storageValue("undecided")) this.usage.setStorageValue("undecided", "");
      if ((status.stop === "empty" && this.wallet.broken()) || (status.stop && status.stop !== "cap" && this.allowanceBroken)) status = { ...status, stop: "unchecked" };
      if (walletOn) this.wallet.noteIncluded(month, status.included);
      // Storage that the budget can't pay to the month's end doesn't grow
      await this.guardStorage(tier, status, now, raise);
    }
    if (walletOn && this.wallet.othersPay()) status = { ...status, othersPay: true };
    const was = !!c && c.status.month === status.month && c.status.reached;
    this.usageCache = { at: now, tier, status };
    if (was !== status.reached) this.recordsChanged();
    try {
      // Every new stop (also a second one in a month, after a raise or a
      // top-up) closes the objects; the emails go once a month each (a
      // stop once per reason: the included amount, wallet paused, empty,
      // cap)
      if (this.usage.noteReached(status.month, status.reached)) this.stopObjects(true);
      if (status.stop === "unchecked" && this.usage.claimAlert(status.month, "unchecked:admins")) this.o.onUnchecked?.(status, ceiling);
      if (status.warn && this.usage.claimAlert(status.month, "warn")) this.o.onBudget?.("warn", status);
      if (status.reached && !unsure && this.usage.claimAlert(status.month, status.stop === "included" || !status.stop ? "reached" : `reached:${status.stop}`)) this.o.onBudget?.("reached", status);
    } catch (e) {
      console.error("apps: budget alert failed", String(e).slice(0, 200));
    }
    return status;
  }

  /** The owner's account was never read: not what it includes, nor
   *  whether it is paid. */
  private accountUnknown(): boolean {
    return this.paidCache?.known === false || (!!this.o.allowanceMode && !this.modeFact.known);
  }

  /** Whether the budget can't be decided now: the owner's account was never
   *  read, or D1 had trouble when the allowance or the wallet was asked for
   *  more. What is used meanwhile counts: the first draw that works covers
   *  it. */
  private unsureBudget(tier: Tier, st: UsageStatus, now: number): boolean {
    if (this.accountUnknown()) return true;
    if (!st.reached) return false;
    const allowanceFailed = this.usage.allowanceMode && now - this.allowanceFailedAt < WALLET.retryMs;
    const reconcileUnknown = st.stop === "paused" && this.reconciled.failed && !this.reconciled.at;
    return allowanceFailed || reconcileUnknown || (!!st.wallet?.allowed && !st.wallet.frozen && !st.wallet.empty && this.wallet.unsure(now));
  }

  /** Undecided over its budget for too long (WALLET.undecidedMs), or too far
   *  over it (undecidedUsd; not while the budget itself may be a wrong
   *  default). Counted from the first time, also across restarts, until
   *  something is decided. Apps that were stopped already stay so. */
  private pastUndecided(tier: Tier, st: UsageStatus, now: number): boolean {
    const [month, at] = this.usage.storageValue("undecided").split("|");
    let since = month === st.month ? Number(at) : 0;
    if (!since) {
      const s = this.usage.stopState();
      if (!st.reached || (s.reached && s.month === st.month)) return false;
      since = now;
      this.usage.setStorageValue("undecided", `${st.month}|${now}`);
    }
    return st.reached && (now - since >= WALLET.undecidedMs || (!this.accountUnknown() && st.cost - st.cap >= WALLET.undecidedUsd));
  }

  /** The mark-up on what calls running now may still cost, at most. */
  private heldCost(st: UsageStatus, extra: number, extraMarkedUp = false): number {
    const all = this.usage.heldUsd() + extra;
    // (Google Places' holds carry their own 10%: none on top)
    const pending = this.usage.heldUsd(true) + (extraMarkedUp ? 0 : extra);
    const marked = st.wallet && monthMarkedUp(st.month, this.usage.markupFrom);
    return all + (marked ? (Math.min(pending, Math.max(0, st.cost + all - st.included)) * USAGE_MARKUP_BPS) / 10_000 : 0);
  }

  /** An app's AI call (app-ai.ts) before it runs: the most it can cost is
   *  held in the monthly budget next to every other call running now, or
   *  why not. Checked and held in one synchronous step, so calls at once
   *  can't pass the budget together. The app must be there, on, and ask
   *  for "ai": its key is worth nothing after a move, a handover or a turn
   *  off. */
  async aiHold(name: string, env: AppEnv, id: string, neurons: number): Promise<string | null> {
    if (!id || !(neurons >= 0) || !Number.isFinite(neurons)) return "AI isn't available for this app.";
    // An EU company: every model (Workers AI's run worldwide too) only after
    // the founder's yes (outside-eu.ts; app-ai.ts reserveAi). Unread: throws
    // (the call: "try again")
    const outside = this.o.env?.DB ? await outsideEuRefusalStrict(this.o.env.DB, await this.o.companyId(), "ai") : null;
    if (outside) return outside;
    const refused = (): string | null => {
      const v = this.onVersion(name, env);
      return !v ? "AI isn't available: this app is turned off or no longer here." : !this.usesOf(v).ai ? 'AI isn\'t on for this app: add "ai": true to its openpolsia.json and deploy.' : null;
    };
    return this.holdInBudget(name, id, "ai_neurons", neurons, refused, "Send less or a lower max_tokens");
  }

  /** The version of an app environment that is there and on, if any. */
  private onVersion(name: string, env: AppEnv): VersionRow | undefined {
    const a = validAppName(name) ? this.app(name) : undefined;
    return a && !a.disabled_at ? this.version(env === "preview" ? a.preview_version : a.production_version) : undefined;
  }

  /** A call's most (`amount` of its metric) held in the monthly budget next
   *  to every other call running now (AI's, Google Places'), or why not.
   *  Checked and held in one synchronous step, so calls at once can't pass
   *  the budget together. One draw at a time (oneDraw): the others wait for it
   *  and look again. */
  private async holdInBudget(name: string, id: string, metric: "ai_neurons" | "places_micros", amount: number, refused: (tier: Tier) => string | null, less: string): Promise<string | null> {
    const most = amount * USAGE_PRICES[metric];
    this.usage.expireHolds();
    await this.usageStatus();
    for (let tries = 0; ; tries++) {
      const tier = await this.tier();
      while (this.drawing) await this.drawing;
      const now = Date.now();
      const month = monthOf(now);
      const raise = this.raiseAllowed(tier);
      // Synchronous from here to the hold
      const no = refused(tier);
      if (no) return no;
      const st = this.usage.status(tier, now, raise, cloudEnforced(this.o.env), tier === "paid" ? this.wallet.limit(month, raise, now) : null, this.wallet.skipUsd(month));
      const cost = st.cost + this.heldCost(st, most, metric === "places_micros");
      if (cost <= st.cap) {
        this.usage.addHold(id, name, amount, now, metric);
        return null;
      }
      // Not yet: more of the account's allowance, then of its wallet
      const asked = { ...st, cost };
      // (D1 failed on the draw this call waited for: not asked again by each)
      const allowance = this.usage.allowanceMode && now - this.allowanceFailedAt >= WALLET.retryMs;
      const wallet = !!st.wallet?.drawable && raise && !this.wallet.unsure(now);
      // (many tries: a call that waited may find its room taken by others. A draw that gives nothing ends it)
      const more = tries < 100 && (await this.oneDraw(async () => (allowance && (await this.drawAllowanceFor(asked, month, now))) || (wallet && (await this.wallet.draw(asked, now)))));
      if (!more) {
        if (this.unsureBudget(tier, { ...st, cost: st.cap, reached: true }, now)) return "The company's monthly budget couldn't be checked just now: try again in a minute.";
        const left = Math.max(0, st.cap - st.cost - this.heldCost(st, 0));
        return `The company's monthly budget can't cover this call: it could cost up to $${most.toFixed(most < 0.01 ? 4 : 2)}, and $${left.toFixed(left < 0.01 ? 4 : 2)} is left${this.usage.heldUsd() > 0 ? " next to the calls running now" : ""}. ${less}, or the founder tops up the wallet or raises its cap on the billing page.`;
      }
    }
  }

  /** The draw (allowance or wallet) under way */
  private drawing: Promise<void> | null = null;
  /** Draw one at a time: `draw` starts after the draws before it, and looks
   *  for itself whether more is still needed. Calls at once would else each
   *  draw a hold of their own, and together hold the whole wallet for a few
   *  cents of use. */
  private async oneDraw(draw: () => Promise<boolean>): Promise<boolean> {
    while (this.drawing) await this.drawing;
    const now = draw().finally(() => (this.drawing = null));
    this.drawing = now.then(() => {}, () => {});
    return now;
  }

  /** Google Places calls of each app in the last minute (PLACES_LIMITS.perMinute) */
  private placesMinute = new Map<string, number[]>();

  /** An app's Google Places call (app-places-api.ts) before it runs: the
   *  app there, on and asking for "places", the founder's saved card, at
   *  most PLACES_LIMITS.perMinute calls a minute per app (bulk scraping is
   *  against Google's terms), and its price held in the monthly budget. */
  async placesHold(name: string, env: AppEnv, id: string, micros: number): Promise<string | null> {
    if (!id || !(micros >= 0) || !Number.isFinite(micros)) return "Google Places isn't available for this app.";
    const now = Date.now();
    const recent = (this.placesMinute.get(name) || []).filter((t) => t > now - 60_000);
    this.placesMinute.set(name, recent);
    if (recent.length >= PLACES_LIMITS.perMinute) return `More than ${PLACES_LIMITS.perMinute} Google Places calls a minute from ${name}: slow down. Bulk lookups and scraping are against Google's terms; look up a place when someone needs it.`;
    const refused = (tier: Tier): string | null => {
      const v = this.onVersion(name, env);
      if (!v) return "Google Places isn't available: this app is turned off or no longer here.";
      if (!this.placesOf(v)) return `Google Places isn't on for this app: add "places": true to its ${this.settingsName(v)} and deploy.`;
      return tier === "paid" ? null : `Google Places needs the founder's saved card: ${CARD_GATE}.`;
    };
    // Its place in the minute is taken before the wait (calls at once can't
    // pass it together), and given back when the hold is refused
    recent.push(now);
    const no = await this.holdInBudget(name, id, "places_micros", micros, refused, "Ask for fewer fields (a cheaper SKU)");
    if (no) {
      const list = this.placesMinute.get(name) || [];
      const i = list.indexOf(now);
      if (i >= 0) list.splice(i, 1);
    }
    return no;
  }

  /** That Places call is over: its cost (0: it failed) takes the hold's
   *  place, and its SKU is counted for appLogs. Told twice, it counts once. */
  async placesSettle(name: string, env: AppEnv, id: string, micros: number, sku: string): Promise<void> {
    if (!this.usage.settleHold(id, Number.isFinite(micros) ? micros : 0)) return;
    if (sku && validAppName(name)) {
      addDailyCount(this.sql, `${PLACES_KIND}${name}:${env}:${String(sku).slice(0, 60)}`, 1);
      this.sql.exec("DELETE FROM mail_quota WHERE day < ? AND substr(kind, 1, ?) = ?", new Date(Date.now() - BLOCKED_DAYS * 86400_000).toISOString().slice(0, 10), PLACES_KIND.length, PLACES_KIND);
    }
    if (micros > 0) {
      await this.usageStatus("report");
      this.mirrorLater();
    }
  }

  /** appLogs: an app environment's Google Places calls per SKU and day. */
  private placesCounts(app: string, env: AppEnv): { day: string; sku: string; calls: number }[] {
    const prefix = `${PLACES_KIND}${app}:${env}:`;
    const rows = [...this.sql.exec("SELECT day, kind, n FROM mail_quota WHERE substr(kind, 1, ?) = ? ORDER BY day DESC, kind", prefix.length, prefix)] as { day: string; kind: string; n: number }[];
    return rows.map((r) => ({ day: r.day, sku: r.kind.slice(prefix.length), calls: Number(r.n) || 0 }));
  }

  /** That call is over: what it used (0: it didn't run) takes the hold's
   *  place. Told twice, it counts once. */
  async aiSettle(id: string, neurons: number): Promise<void> {
    if (!this.usage.settleHold(id, Number.isFinite(neurons) ? neurons : 0)) return;
    if (neurons > 0) {
      await this.usageStatus("report");
      this.mirrorLater();
    }
  }

  /** The monthly budget is set from the admin API only (CompanyDO
   *  appSetBudget; founders have no field, the AI no tool): above the
   *  default only while raiseAllowed, or with `force` (an override, up to
   *  USAGE_CAPS.raised whatever the gate says). */
  async setBudget(value: unknown, force = false): Promise<{ status: UsageStatus } | { error: string }> {
    const tier = await this.tier();
    await this.refreshReconciled(true);
    const out = this.usage.setCap(value, tier, this.raiseAllowed(tier), force);
    if ("error" in out) return out;
    return { status: await this.usageStatus(true) };
  }

  /** The founder's wallet changed (a top-up, a refund, a new cap: the
   *  worker tells every company of the owner, wallet-stripe.ts
   *  notifyCompanies): D1's view read again, and the budget decided again
   *  (a stop for an empty wallet lifts at once). */
  async walletChanged(): Promise<UsageStatus> {
    await this.wallet.refresh(monthOf(Date.now()), true);
    return this.usageStatus(true);
  }

  /** Who pays for the company changed (payer.ts): the card gate and the
   *  free allowance are read again, the month goes on in the new payer's
   *  name (wallet.ts settle), and the budget is decided again. */
  async payerChanged(): Promise<UsageStatus> {
    if (this.paidCache) this.paidCache.at = 0;
    this.modeFact.at = 0;
    this.wallet.askPayer();
    return this.walletChanged();
  }

  /** The company is being deleted: every open month's wallet use booked
   *  now, and the months closed (their holds go back). Throws when D1
   *  fails (the caller releases the holds anyway). toTrash: booked only,
   *  the months close with the company's row (company-trash.ts). */
  async walletFinal(toTrash = false): Promise<void> {
    const now = Date.now();
    this.usage.markupFrom = usageMarkupStart(this.o.env);
    await this.wallet.book(now, (m, included) => this.usage.costOf(m, cloudEnforced(this.o.env), now, included), 0, true, toTrash);
  }

  /** The admin's override: a month's Cloudflare numbers set aside (they no
   *  longer count and aren't taken again), or taken again. */
  async ignoreCloud(month: string, ignore = true): Promise<UsageStatus> {
    this.usage.ignoreCloud(month, ignore);
    return this.usageStatus(true);
  }

  /** When the last successful reconciliation finished, from D1 (the run
   *  record: so a company the run never had to tell keeps a raised budget),
   *  read at most every RECONCILED_CHECK_MS. */
  private reconciled: { at: number; checked: number; failed?: boolean } = { at: 0, checked: 0 };
  private async refreshReconciled(force = false) {
    if (this.o.env.RECONCILE_OK !== "true") return;
    if (!force && Date.now() - this.reconciled.checked < RECONCILED_CHECK_MS) return;
    const at = await lastReconciledAt(this.o.env.DB as D1Database | undefined);
    if (at === null) {
      // D1 couldn't be asked: keep what was known (also across a restart:
      // usage_setting), ask again in a minute
      this.reconciled = { at: this.reconciled.at || this.usage.seenReconciled(), checked: Date.now() - RECONCILED_CHECK_MS + RECONCILED_RETRY_MS, failed: true };
      return;
    }
    if (at !== this.usage.seenReconciled()) this.usage.noteSeenReconciled(at);
    this.reconciled = { at, checked: Date.now() };
  }

  /** Whether the budget may be raised above the default
   *  (usage.ts raiseAllowed: RECONCILE_OK and a successful reconciliation in
   *  the last 3 days, by D1's run record). */
  raiseAllowed(tier: Tier): boolean {
    return raiseAllowed(this.o.env, tier, this.reconciled.at);
  }

  /** Reconciliation (usage-reconcile.ts): Cloudflare's numbers for this
   *  company's complete days. With RECONCILE_ENFORCE the budget counts the
   *  higher of ours and the month with Cloudflare's numbers for those days,
   *  so this can stop the apps like any report; without, they are only kept
   *  and reported. The answer has OpenPolsia's own numbers for the days
   *  asked, to compare. */
  async usageCloud(input: { settled?: unknown; days?: unknown }): Promise<CloudAnswer> {
    const now = Date.now();
    const settled = (Array.isArray(input.settled) ? input.settled : [])
      .slice(0, 62)
      .filter((d: any) => d && typeof d.day === "string")
      .map((d: any) => ({ day: String(d.day), m: cleanAmounts(d.m) })) as DayAmounts[];
    const days = (Array.isArray(input.days) ? input.days : []).filter((d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 62) as string[];
    // Storage up to now, so today's day row has it
    this.usage.integrate(now);
    this.usage.noteCloud(settled);
    const s = await this.usageStatus(true);
    // cloud_usd reaches D1 with the next mirror (at most 5 minutes)
    this.mirrorLater();
    return {
      since: this.usage.daySinceDay(),
      ours: this.usage.days(days),
      status: { cost: s.cost, ourCost: s.ourCost, cloudCost: s.cloudCost, cap: s.cap, reached: s.reached }
    };
  }

  /** Bytes of an app's databases: its objects (by their reports). */
  private appStorageBytes(name: string): number {
    return this.objectStats().apps.get(name)?.bytes || 0;
  }

  /** Storage is metered from the first look on (once per instance: apps
   *  that have no size noted yet start at their size now). */
  private seedStorage(now: number) {
    if (this.usageSeeded) return;
    this.usageSeeded = true;
    try {
      for (const a of [...this.sql.exec("SELECT name FROM app")] as { name: string }[]) {
        if (!this.usage.hasStorage("sqlite", a.name)) this.usage.noteStorage("sqlite", a.name, this.appStorageBytes(a.name), now);
      }
    } catch (e) {
      console.error("apps: storage not seeded", String(e).slice(0, 200));
    }
  }

  /** The company DO's own database size (SqlStorage.databaseSize), as the
   *  company's storage (app ""), from STORAGE_BILLING_FROM on (usage.ts
   *  storageBillingStart); before, its size is only kept to be shown. */
  private noteCompanyStorage(now = Date.now()) {
    try {
      const bytes = Number((this.sql as { databaseSize?: number }).databaseSize);
      if (!Number.isFinite(bytes) || bytes < 0) return;
      if (now >= storageBillingStart(this.o.env)) this.usage.noteStorage("sqlite", COMPANY_STORAGE_APP, bytes, now);
      else this.usage.setStorageValue("company_db_bytes", String(Math.round(bytes)));
    } catch (e) {
      console.error("apps: company storage not noted", String(e).slice(0, 200));
    }
  }

  /** The company's files grew or shrank (a put or delete, files.ts; from
   *  the edge in a report, or here): billed from the new size now. The
   *  mirror makes it exact again from D1. */
  noteFilesDelta(delta: number, now = Date.now()) {
    if (!Number.isFinite(delta) || delta === 0) return;
    try {
      this.usage.noteStorage("r2", COMPANY_STORAGE_APP, Math.max(0, this.usage.storageBytes("r2", COMPANY_STORAGE_APP) + delta), now);
      this.recheckStorage();
    } catch (e) {
      console.error("apps: files size not noted", String(e).slice(0, 200));
    }
  }

  /** Storage grew or shrank (a delete may lift "full"): the budget and
   *  the storage guard are looked at again soon (at most once a second), in the background. */
  private recheckStorage() {
    const p = this.usageStatus("report").catch((e) => console.error("apps: storage recheck failed", String(e).slice(0, 200)));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** The storage guard: what the company holds now, kept to the month's
   *  end, plus STORAGE_GUARD_BYTES (the next write) would cost more than
   *  the budget can still pay: the included amount, plus what the wallet
   *  can still give (its monthly cap, at most what is held plus the
   *  owner's available credit: without a wallet or credit, the included
   *  amount only). Then the company's storage can't grow this month (files,
   *  the apps' objects: "full", only deleting works); nothing is deleted.
   *  Kept with the month (storage_full) and written to D1 at once when it
   *  changes, with the budget stop (files.ts reads both). */
  private async guardStorage(tier: Tier, st: UsageStatus, now: number, raise: boolean) {
    try {
      const left = Math.max(0, nextMonthStart(now) - now);
      const mk = tier === "paid" && monthMarkedUp(st.month, this.usage.markupFrom) ? 1 + USAGE_MARKUP_BPS / 10_000 : 1;
      const ahead = (this.usage.storageRate() + STORAGE_GUARD_BYTES * USAGE_PRICES.storage_byte_ms) * left * mk;
      const room = () => {
        const w = st.wallet;
        if (!w || !w.allowed || w.frozen) return 0;
        const credit = this.wallet.available();
        return Math.max(0, Math.min(w.cap, w.held + Math.max(0, credit ?? 0)));
      };
      // Pricing v3: the included amount grows by
      // draws from the account's free allowance until it is used up
      const included = this.usage.allowanceMode && !this.usage.allowanceEmpty(st.month) ? Math.max(st.included, FREE_ALLOWANCE_USD) : st.included;
      // Past the included amount: the wallet's numbers as D1 has them
      if (tier === "paid" && raise && st.wallet && st.cost + ahead > included + (st.free ?? 0)) await this.wallet.refresh(st.month, false, now);
      const headroom = included + (st.free ?? 0) + room() - st.cost - ahead;
      this.headroom = { month: st.month, usd: headroom };
      const before = this.storageFull(now);
      const full = headroom < 0;
      if (full !== before) {
        this.usage.setStorageValue("storage_full", full ? st.month : "");
        this.recordsChanged();
      }
      await this.writeStorageFlags(st, full);
    } catch (e) {
      console.error("apps: storage guard failed", String(e).slice(0, 200));
    }
  }

  /** The company's storage can't grow this month (guardStorage). */
  storageFull(now = Date.now()): boolean {
    try {
      return this.usage.storageValue("storage_full") === monthOf(now);
    } catch {
      return false;
    }
  }

  private headroom: { month: string; usd: number } | null = null;
  /** What the budget can still pay for more storage this month (USD), as
   *  guardStorage last found it (null: not yet, or not this month). */
  private storageHeadroom(now = Date.now()): number | null {
    return this.headroom && this.headroom.month === monthOf(now) ? this.headroom.usd : null;
  }

  /** The budget stop and the storage guard to D1 (company_usage, this
   *  month, app ""), when either changed since they were last written: the
   *  edge (files.ts) reads them for every put. */
  private async writeStorageFlags(st: UsageStatus, full: boolean) {
    const db = this.o.env.DB as D1Database | undefined;
    if (!db || typeof (db as any).batch !== "function") return;
    const flags = `${st.month}|${st.stop ? 1 : 0}|${full ? 1 : 0}`;
    if (this.usage.storageValue("storage_flags") === flags) return;
    const companyId = await this.o.companyId();
    const at = new Date().toISOString();
    const row = (metric: string, v: number) =>
      db
        .prepare(
          `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, '', ?3, ?4, ?5)
           ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
        )
        .bind(companyId, st.month, metric, v, at);
    try {
      await db.batch([row(BUDGET_STOPPED_METRIC, st.stop ? 1 : 0), row(STORAGE_FULL_METRIC, full ? 1 : 0)]);
      this.usage.setStorageValue("storage_flags", flags);
    } catch (e) {
      console.error("apps: storage flags not written", String(e).slice(0, 200));
    }
  }

  /** An app's storage changed (a size report, a delete). */
  private storageChanged(name: string) {
    try {
      this.usage.noteStorage("sqlite", name, this.app(name) ? this.appStorageBytes(name) : 0);
    } catch (e) {
      console.error("apps: storage not noted", String(e).slice(0, 200));
    }
  }

  /** The budget was just reached: every object's facet stops (open
   *  WebSockets close, with or without hibernation; checked on
   *  Cloudflare), in the background, STOP_BATCH at a time; what is left
   *  after STOP_PER_RUN goes on from the company DO's alarm a second later
   *  (stop_cursor). New requests get the budget page; alarms and crons
   *  wait. An AppHost also stops its facet when its own next report hears
   *  of it. */
  stopObjects(start = false): Promise<void> {
    if (!this.o.env.APP_HOST) return Promise.resolve();
    if (this.stopping) return this.stopping;
    this.usage.ensure();
    const set = (v: string) => this.sql.exec("INSERT INTO usage_setting (k, v) VALUES ('stop_cursor', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", v);
    if (start) set("0");
    const row = [...this.sql.exec("SELECT v FROM usage_setting WHERE k = 'stop_cursor'")][0] as { v: string } | undefined;
    if (!row || row.v === "") return Promise.resolve();
    let after = Number(row.v) || 0;
    const p = (async () => {
      const companyId = await this.o.companyId();
      let done = 0;
      for (;;) {
        const objects = [...this.sql.exec(
          "SELECT o.rowid AS rid, o.app, o.env, o.cls, o.name, a.facet_key FROM app_object o JOIN app a ON a.name = o.app WHERE o.rowid > ? ORDER BY o.rowid LIMIT ?",
          after,
          STOP_BATCH
        )] as any[];
        if (!objects.length) {
          set("");
          return;
        }
        if (done >= STOP_PER_RUN) {
          // The rest from the alarm (a fresh invocation, fresh subrequests)
          await this.alarmWithin(1000);
          return;
        }
        await Promise.all(
          objects.map((o) =>
            hostStub(this.o.env, { companyId, key: o.facet_key || o.app, env: o.env, ...this.regionPart() }, o.cls, o.name)
              .abortApp("This app's monthly budget is reached.")
              .catch(() => {})
          )
        );
        after = Number(objects[objects.length - 1].rid);
        set(String(after));
        done += objects.length;
      }
    })()
      .catch((e) => console.error("apps: objects not stopped", String(e).slice(0, 200)))
      .finally(() => {
        this.stopping = null;
      });
    this.stopping = p;
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
    return p;
  }
  private stopping: Promise<void> | null = null;

  /** Objects busy now: app:env:cls:name -> until when (ms) */
  private leases = new Map<string, number>();
  busyObjectsMax = BUSY_OBJECTS_MAX;
  /** When the last refused alarm comes back (ms) */
  private alarmTurn = 0;

  /** An AppHost's object is busy: a place among the company's busy
   *  objects (BUSY_OBJECTS_MAX), for BUSY_LEASE_MS; `free`: how many places
   *  are left after it (a queue grows only while enough are, app-runtime.ts
   *  QUEUE_LIMITS.leaseReserve). A refused alarm gets its turn (retryMs):
   *  they come back one after another, as fast as places come free. All of
   *  them every minute would be thousands of calls a second with 250,000
   *  objects, which nothing meters. */
  objectLease(name: string, env: AppEnv, cls: string, objName: string, now = Date.now(), alarm = false): { ok: true; ms: number; free: number } | { error: string; retryMs?: number } {
    const key = `${name}:${env}:${cls}:${objName}`;
    const held = this.leases.get(key);
    let busy = 0;
    for (const [k, until] of this.leases) {
      if (until <= now) this.leases.delete(k);
      else if (k !== key) busy++;
    }
    if ((held === undefined || held <= now) && busy >= this.busyObjectsMax) {
      const error = `This company has ${this.busyObjectsMax} Durable Objects busy at once, the most: try again in a few seconds.`;
      if (!alarm) return { error };
      this.alarmTurn = Math.max(now + 60_000, this.alarmTurn + BUSY_LEASE_MS / this.busyObjectsMax);
      return { error, retryMs: this.alarmTurn - now };
    }
    this.leases.set(key, now + BUSY_LEASE_MS);
    return { ok: true, ms: BUSY_LEASE_MS, free: Math.max(0, this.busyObjectsMax - busy - 1) };
  }

  /** Whether the company has an app (the website counts): its upkeep in
   *  the alarm (usage to D1, retired databases) then runs at least daily. */
  hasApps(): boolean {
    return [...this.sql.exec("SELECT 1 FROM app LIMIT 1")].length > 0;
  }

  /** Usage to D1 and back (mirrorUsage), at most every USAGE_MIRROR_MS
   *  unless `now` (the alarm, the admin API). */
  async mirrorUsageNow(force = false): Promise<void> {
    const db = this.o.env.DB as D1Database | undefined;
    if (!db || typeof (db as any).batch !== "function") return;
    if (!force && !this.mirrorDue()) return;
    this.noteMirrored(Date.now());
    try {
      const tier = await this.tier();
      // The company's own database (documents, trash, email, versions,
      // logs, analytics...) is storage too: billed like the apps' (app "")
      this.noteCompanyStorage();
      this.wallet.askPayer();
      const st = await this.usageStatus(true);
      const now = Date.now();
      // Not decided (D1 failed): nothing of it goes to D1, again in a minute
      if (st.unsure) {
        this.noteMirrored(now - USAGE_MIRROR_MS + 60_000);
        return;
      }
      await mirrorUsage(db, await this.o.companyId(), this.usage, tier, now, this.raiseAllowed(tier), {
        counted_usd: st.cost,
        // Our 10% above the included amount (builder-share.ts reads it)
        markup_usd: st.markup,
        ...(st.wallet ? { wallet_usd: st.wallet.used } : {}),
        // The edge (files.ts) refuses to grow the company's files while set
        [BUDGET_STOPPED_METRIC]: st.stop ? 1 : 0,
        [STORAGE_FULL_METRIC]: this.storageFull(now) ? 1 : 0
      }, this.o.env.COMPANY_DO);
      // What the wallet paid, to its ledger (once a day; wallet.ts)
      await this.wallet.book(now, (m, included) => this.usage.costOf(m, cloudEnforced(this.o.env), now, included), st.included);
      // The days, for the billing page's chart (usage-days.ts, behind
      // late()): after the month's numbers and the wallet, never in their way
      const companyId = await this.o.companyId();
      await late()
        .then((l) => l.mirrorDays(db, companyId, this.usage, cloudEnforced(this.o.env), now))
        .catch((e) => console.error("usage: days not mirrored", String(e).slice(0, 200)));
    } catch (e) {
      console.error("apps: usage not mirrored", String(e).slice(0, 200));
      this.noteMirrored(Date.now() - USAGE_MIRROR_MS + 60_000);
    }
  }

  /** Kept in the DO's storage too: it is often evicted between two visits,
   *  and each new instance mirrored again. */
  private noteMirrored(at: number) {
    this.mirroredAt = at;
    this.usage.setStorageValue("mirrored_at", String(at));
  }

  private mirrorDue(): boolean {
    this.mirroredAt ||= Number(this.usage.storageValue("mirrored_at")) || 0;
    return Date.now() - this.mirroredAt >= USAGE_MIRROR_MS;
  }

  private mirrorLater(force = false) {
    if (!force && !this.mirrorDue()) return;
    const p = this.mirrorUsageNow(force);
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** Masks the company's secret values (all of them, in their usual
   *  encodings, and values replaced or deleted in the last 30 days), its
   *  payment keys and the keys the platform derives per app environment
   *  (AUTH_SECRET, PHONE_SECRET, MEET_WEBHOOK_SECRET: an app that echoes
   *  its env hands none of them to Claude) in text OpenPolsia keeps or
   *  shows from an app. Take it after the app answered, so a key changed
   *  meanwhile is in it. */
  async masker(): Promise<(text: string) => string> {
    let version = "";
    // The apps' versions and epochs: a deploy, promote or signOutUsers
    // changes what is derived
    let appsTag = "";
    try {
      appsTag = ([...this.sql.exec("SELECT name, preview_version AS p, production_version AS l, auth_epoch_preview AS ep, auth_epoch_production AS el, auth_salt AS s FROM app ORDER BY name")] as Record<string, unknown>[])
        .map((r) => `${r.name}/${r.p}/${r.l}/${r.ep || 0}/${r.el || 0}/${r.s || ""}`)
        .join(",");
    } catch {}
    try {
      version =
        maskVersion(this.sql, await this.accountSecrets().catch(() => null)) +
        "|" +
        this.stripe.version() +
        "|" +
        (this.phoneKeyCache?.key?.version || "") +
        "|" +
        appsTag;
    } catch {}
    if (!version || version === "||") return (t) => t;
    if (this.maskCache?.version === version) return this.maskCache.mask;
    let mask: (text: string) => string = (t) => t;
    let values: string[] = [];
    try {
      const phone = await this.phoneKey().catch(() => null);
      const companyId = await this.o.companyId();
      const all = {
        ...(await this.stripe.maskValues()),
        ...(await maskValues(this.sql, this.o.env.BETTER_AUTH_SECRET, companyId, this.accountCache?.state || null)),
        ...(phone ? { TWILIO_API_SECRET: phone.keySecret } : {}),
        ...(await this.derivedKeys(companyId).catch(() => ({})))
      };
      values = Object.values(all);
      mask = makeMasker(all);
    } catch (e) {
      console.error("apps: secrets for masking not loaded", String(e).slice(0, 200));
    }
    this.maskCache = { version, mask, values };
    return mask;
  }

  /** The keys the platform derives for the apps' live and preview
   *  versions (sign-in, phone, a call's webhook; sandboxCode), named for
   *  the mask's label. */
  private async derivedKeys(companyId: string): Promise<Record<string, string>> {
    const secret = this.o.env.BETTER_AUTH_SECRET;
    const out: Record<string, string> = {};
    for (const a of [...this.sql.exec("SELECT name, preview_version, production_version FROM app ORDER BY name")] as { name: string; preview_version: string | null; production_version: string | null }[]) {
      for (const env of ["production", "preview"] as const) {
        const v = this.version(env === "preview" ? a.preview_version : a.production_version);
        if (!v) continue;
        const of = ` of ${a.name} ${env}`;
        if (this.authOn(v)) out["AUTH_SECRET" + of] = await appSessionSecret(secret, companyId, a.name, env, this.authEpoch(a.name, env), this.authSalt(a.name));
        if (this.phoneOf(v)) out["PHONE_SECRET" + of] = await appPhoneSecret(secret, companyId, a.name, env);
        if (this.meetOf(v)?.webhook) out["MEET_WEBHOOK_SECRET" + of] = await meetWebhookSecret(secret, companyId, a.name, env);
      }
    }
    return out;
  }

  /** Extra bytes to read past a cut, so a key that straddles it is still
   *  whole (and masked) before cutting: its longest encoded form. Call
   *  after masker(). */
  private maskMargin(): number {
    const longest = Math.max(0, ...(this.maskCache?.values || []).map((v) => v.length));
    return longest ? longest * 12 + 64 : 0;
  }

  /** Text the app itself cut ("..." at the end, as queryAppDb cells longer
   *  than 2000 characters are): a start of a key (4+ characters) right
   *  before the cut is masked too. Call after masker(). */
  private maskCutTail(text: string): string {
    if (!text.endsWith("...")) return text;
    const head = text.slice(0, -3);
    for (const v of this.maskCache?.values || []) {
      for (let n = Math.min(v.length - 1, head.length); n >= 4; n--) {
        if (head.endsWith(v.slice(0, n))) return head.slice(0, -n) + "[secret]...";
      }
    }
    return text;
  }

  /** The secrets a version lists in its settings file (checked at deploy;
   *  read leniently here, see runtimeSettings). */
  private secretsOf(v: VersionRow): string[] {
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).secrets : [];
  }

  /** Whether a version gets the company's secrets, the live Stripe key and
   *  the phone key: an admin or the owner deployed it (a preview) or put it
   *  live (production), or an old one judged so (app-trust.ts). A member's
   *  preview runs without them; a version not judged yet too, for a moment
   *  (settleTrust). */
  trusted(v: VersionRow): boolean {
    return trustedRole(v.by_role) || (v.by_role == null && !this.judging());
  }

  /** Old versions are judged from APP_TRUST_FROM on (app-trust.ts); before,
   *  they keep their secrets as they did (the admin's dry run shows what
   *  judging would change) */
  private judging(): boolean {
    const raw = String(this.o.env?.APP_TRUST_FROM || "").trim();
    const t = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(t) && t <= Date.now();
  }

  /** What a version would get that it doesn't, because it isn't trusted:
   *  secret names, "stripe" (the live key), "phone" (the Twilio key) */
  private withheldOf(v: VersionRow): string[] {
    return this.trusted(v) ? [] : this.needsOf(v);
  }
  /** ... what it would miss if it weren't trusted */
  private needsOf(v: VersionRow): string[] {
    if (v.kind !== "worker") return [];
    const out = [...this.secretsOf(v)];
    if (v.env === "production" && this.stripeOf(v)) out.push("the live Stripe key");
    if (this.phoneOf(v)) out.push("the phone key");
    return out;
  }

  /** deployApp, promoteApp and listApps: what a member's version runs
   *  without (never silent), or whose code an admin's deploy or promote
   *  now vouches for (vouched: the member who deployed the preview) */
  private withheldNote(v: VersionRow | undefined, by: PutBy, vouched?: string | null): Record<string, unknown> {
    const missing = v ? this.withheldOf(v) : [];
    if (missing.length) return { withheld: missing, withheldNote: WITHHELD_NOTE };
    if (vouched && v && this.needsOf(v).length) return { vouched: `This code was deployed by ${vouched} (a member); put there by ${by.role === "owner" ? "the owner" : "an admin"}, it gets the company's secrets${v.env === "production" ? " and live key" : ""}.` };
    return {};
  }

  /** The member who deployed a preview, when an admin or the owner now
   *  takes it (null: theirs, or nobody's to name) */
  private memberOf(v: VersionRow | undefined, by: PutBy): string | null {
    return v && trustedRole(by.role) && v.by_role === "member" ? v.by_who || "a member" : null;
  }

  /** stripeStatus and listApps: the live versions that run without their
   *  secrets or live key now, and how to restore them */
  liveWithheld(): { app: string; withheld: string[]; note: string }[] {
    const out: { app: string; withheld: string[]; note: string }[] = [];
    for (const a of [...this.sql.exec("SELECT name, production_version FROM app")] as { name: string; production_version: string | null }[]) {
      const v = this.version(a.production_version);
      const withheld = v ? this.withheldOf(v) : [];
      if (withheld.length) out.push({ app: a.name, withheld, note: WITHHELD_NOTE });
    }
    return out;
  }

  /** Old versions (by_role NULL, before roles were recorded) judged once by
   *  the company's history (app-trust.ts). A failed read is asked again a
   *  minute later; meanwhile those versions run without secrets. */
  private trustSettled = false;
  /** Raised when versions came in (a move): a read under way doesn't settle */
  private trustGen = 0;
  private trustTriedAt = 0;
  private trustRead: Promise<void> | null = null;
  async settleTrust(): Promise<void> {
    if (this.trustSettled || !this.judging()) return;
    if (Date.now() - this.trustTriedAt < 60_000) return;
    await (this.trustRead ??= this.readTrust().finally(() => (this.trustRead = null)));
  }
  /** The versions not judged yet (by_role NULL): where each is served
   *  ("live"), could be put back ("rollback": older live versions), and
   *  what it would run without. Not those still being moved here. */
  oldVersions(): (VersionRow & { where: string; needs: string[] })[] {
    const out: (VersionRow & { where: string; needs: string[] })[] = [];
    for (const v of [...this.sql.exec("SELECT * FROM app_version WHERE by_role IS NULL")] as VersionRow[]) {
      const a = this.app(v.app);
      if (a?.disabled_by === "move") continue;
      const live = a && this.version(a.production_version);
      const where = !live || v.env !== "production" ? "" : v.id === live.id ? "live" : v.created_at < live.created_at ? "rollback" : "";
      out.push({ ...v, where, needs: this.needsOf(v) });
    }
    return out;
  }

  /** The admin's dry run (app-trust.ts dryRun). Writes nothing. */
  async trustDryRun() {
    const open = this.oldVersions();
    return open.length && this.o.env?.DB ? (await late()).trustDryRun(this.o.env.DB, await this.o.companyId(), open) : [];
  }

  private async readTrust(): Promise<void> {
    const gen = this.trustGen;
    const open = this.oldVersions();
    if (!open.length || !this.o.env?.DB) {
      // (more to judge while an app is being moved here: asked again)
      this.trustSettled = !this.sql.exec("SELECT 1 FROM app_version WHERE by_role IS NULL LIMIT 1").toArray().length || !this.o.env?.DB;
      return;
    }
    this.trustTriedAt = Date.now();
    let roles: string[];
    try {
      roles = await (await late()).judgeOldVersions(this.o.env.DB, await this.o.companyId(), open, { record: true });
    } catch (e) {
      console.error("apps: old versions not judged", String((e as Error)?.message || e).slice(0, 200));
      return;
    }
    open.forEach((r, i) => this.sql.exec("UPDATE app_version SET by_role = ? WHERE id = ? AND by_role IS NULL", roles[i], r.id));
    this.trustSettled = this.trustGen === gen && !this.sql.exec("SELECT 1 FROM app_version WHERE by_role IS NULL LIMIT 1").toArray().length;
    this.trustTriedAt = 0;
    this.recordsChanged();
  }

  /** The crons a version lists in its settings file (checked at deploy;
   *  read leniently here, see runtimeSettings). */
  private cronsOf(v: VersionRow): CronSpec[] {
    if (v.kind !== "worker") return [];
    const f = this.settingsFile(v);
    const own = f ? runtimeSettings(f.content).crons : [];
    // Else the wrangler config's cron triggers (app-config.ts)
    return own.length ? own : lenientCrons(this.configOf(v)?.crons);
  }

  /** Whether a version asks for payments (worker apps only; read
   *  leniently, see runtimeSettings). */
  private stripeOf(v: VersionRow): StripeAppSettings | null {
    if (v.kind !== "worker") return null;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).stripe : null;
  }

  /** Whether a version asks for email (worker apps only; app-mail.ts). */
  private emailOf(v: VersionRow): boolean {
    if (v.kind !== "worker") return false;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).email : false;
  }

  /** Whether a version asks for phone, and its paths (worker apps only;
   *  phone-settings.ts). Null: no "phone". */
  private phoneOf(v: VersionRow): PhoneAppSettings | null {
    if (v.kind !== "worker") return null;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).phone : null;
  }

  /** Whether a version asks for sign-in (worker apps only; app-auth.ts;
   *  "auth": true, or an older version's {"google": ...}). */
  private authOn(v: VersionRow): boolean {
    return !!this.authMethods(v);
  }

  /** What its "auth" turns on (lenientAuthSetting): an older version keeps what it had. */
  private authMethods(v: VersionRow): AuthMethods | null {
    if (v.kind !== "worker") return null;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).auth : null;
  }

  /** The login broker's check (app-auth.ts): does this app environment
   *  sign in ("auth")? A preview reached on its app host must bring
   *  its token. Turned-off apps and missing versions don't. */
  authInfo(name: string, env: AppEnv, previewToken: string | null): AppAuthInfo | { error: string } {
    const a = this.app(String(name || ""));
    if (!a) return { error: "no such app" };
    if (a.disabled_at) return { error: "turned off" };
    if (env === "preview" && previewToken !== null && !(a.preview_token && previewToken === a.preview_token)) return { error: "no such app" };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v) return { error: "not deployed" };
    const m = this.authMethods(v);
    // Open Access: its key page (/.firmkit/key) signs in through the broker too
    const open = v.kind === "worker" && this.configOf(v)?.open ? { open: true as const } : {};
    if (!m) return { on: false, ...open };
    const only = (["google", "microsoft"] as const).filter((p) => m[p]);
    return only.length === 2 ? { on: true, ...open } : { on: true, only, ...open };
  }

  /** What env.COMPANY's passes of an app environment are bound to (its
   *  company, name, environment, epoch and salt, and the company's pass
   *  epoch, read live), when it signs in now ("auth": true in its deployed
   *  version, not turned off); else null (also when the pass epoch can't
   *  be read: no pass on a guess). */
  async passTarget(name: string, env: AppEnv): Promise<PassTarget | null> {
    const key = this.passKey(name, env);
    if (!key) return null;
    const pe = await this.passEpochNow();
    return pe === null ? null : { ...key, companyId: await this.o.companyId(), pe };
  }

  /** The part of passTarget without I/O: what a pass's key is bound to
   *  (companyId: the caller's), or null when it doesn't sign in now. */
  passKey(name: string, env: AppEnv): Omit<PassKey, "companyId"> | null {
    const a = this.app(String(name || ""));
    if (!a || a.disabled_at) return null;
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v || !this.usesOf(v).company) return null;
    return { app: a.name, env, epoch: this.authEpoch(a.name, env), salt: this.authSalt(a.name) };
  }

  /** The company's pass epoch (D1, passEpoch), kept PASS_EPOCH_MS in this
   *  object: a team change counts within that time. null: D1 can't say. */
  async passEpochNow(): Promise<number | null> {
    const hit = this.passEpochKept;
    if (hit && Date.now() - hit.at < PASS_EPOCH_MS) return hit.pe;
    const pe = await passEpoch(this.o.env.DB, await this.o.companyId());
    if (pe !== null) this.passEpochKept = { pe, at: Date.now() };
    return pe;
  }
  private passEpochKept: { pe: number; at: number } | null = null;
  /** Tests: read it again now */
  forgetPassEpoch(): void {
    this.passEpochKept = null;
  }

  /** env.COMPANY's pass for a person the platform verified (the broker:
   *  app-auth.ts), or null without "auth": true. */
  async companyPass(name: string, env: AppEnv, email: string): Promise<string | null> {
    const t = await this.passTarget(name, env);
    // (made with the Worker's second part: app-company-run.ts)
    return t && this.o.env?.BETTER_AUTH_SECRET ? (await late()).mintCompanyPass(this.o.env.BETTER_AUTH_SECRET, t, email) : null;
  }

  /** An app's own salt (null: made before salts) */
  private authSalt(name: string): string | null {
    const s = this.app(name)?.auth_salt;
    return typeof s === "string" && s ? s : null;
  }

  /** The session epoch of an app environment (0 until raised). */
  private authEpoch(name: string, env: AppEnv): number {
    const a = this.app(name);
    return Number((env === "preview" ? a?.auth_epoch_preview : a?.auth_epoch_production) || 0);
  }

  /** Sign everyone out of an app environment (setAppEnabled signOutUsers):
   *  its AUTH_SECRET changes, so every session cookie and email link it
   *  made stops working; the new sandbox has the new key at once. */
  signOutUsers(name: string, env: AppEnv): Record<string, unknown> {
    const a = this.app(name);
    if (!a) return { error: noApp(name) };
    const col = env === "preview" ? "auth_epoch_preview" : "auth_epoch_production";
    this.sql.exec(`UPDATE app SET ${col} = ${col} + 1 WHERE name = ?`, name);
    this.changed();
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    return { signedOut: env, ...(v && this.authOn(v) ? {} : { note: `The ${env} version of ${name} has no "auth" in its ${this.settingsName(v)}: nobody was signed in through it.` }) };
  }

  /** A sign-in token's single-use id, taken once (app-auth.ts). */
  authConsume(jti: string, exp: number): boolean {
    return consumeAppAuthJti(this.sql, String(jti), Number(exp));
  }

  /** The "sitemap" paths of a version (app-seo.ts; any app). */
  private sitemapOf(v: VersionRow): string[] {
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).sitemap : [];
  }

  /** Whether a version asks for env.AI, env.BROWSER or env.MEET (worker apps only). */
  private usesOf(v: VersionRow): SandboxUses {
    if (v.kind !== "worker") return {};
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).uses : {};
  }

  /** Whether a version asks for Google Places (worker apps only; app-places.ts). */
  private placesOf(v: VersionRow): boolean {
    if (v.kind !== "worker") return false;
    const f = this.settingsFile(v);
    return !!f && !!runtimeSettings(f.content).places;
  }

  /** Whether a version asks for "domains" (worker apps only;
   *  app-user-domains.ts). */
  private domainsOf(v: VersionRow): boolean {
    if (v.kind !== "worker") return false;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).domains : false;
  }

  /** May this app add a hostname for one of its users now
   *  (app-user-domains.ts)? on: its live version asks for "domains"; off: it
   *  doesn't (its hostnames keep working, none is added); gone: no such app,
   *  turned off, not live, or moving to another company. */
  domainsSwitch(name: string): "on" | "off" | "gone" | "old" {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a || a.disabled_at || this.moveOut.isMoving(name)) return "gone";
    const v = this.version(a.production_version);
    if (!v) return "gone";
    if (!this.domainsOf(v)) return "off";
    // Its helper must make no sign-in on its users' domains (since DOMAINS_MIN_RUNTIME)
    return runtimeAtLeast(this.runtimeOf(v).id, DOMAINS_MIN_RUNTIME) ? "on" : "old";
  }

  /** A version's "meet" settings (worker apps only; meet.ts). Null: none. */
  private meetOf(v: VersionRow): MeetAppSettings | null {
    if (v.kind !== "worker") return null;
    const f = this.settingsFile(v);
    return f ? runtimeSettings(f.content).meet : null;
  }

  /** What a worker version uses that needs the card gate
   *  (freeWorkerNeeds), or null: it runs without a card. */
  private freeNeedsOf(v: VersionRow): ReturnType<typeof freeWorkerNeeds> {
    if (v.kind !== "worker") return null;
    const c = this.configOf(v);
    return freeWorkerNeeds({
      stripe: !!this.stripeOf(v),
      crons: this.cronsOf(v).length > 0,
      email: this.emailOf(v),
      auth: this.authOn(v),
      phone: !!this.phoneOf(v),
      meet: !!this.meetOf(v),
      browser: !!this.usesOf(v).browser,
      places: this.placesOf(v),
      domains: this.domainsOf(v),
      queues: !!c?.queues,
      kv: !!c?.kv?.length,
      d1: !!c?.d1?.length,
      r2: !!c?.r2 && Object.keys(c.r2).length > 0
    });
  }

  /** Whether a worker version's code may run for this plan: always with a
   *  saved card; without one, when it needs nothing the card adds. */
  private codeMayRun(v: VersionRow, tier: Tier): boolean {
    return v.kind === "worker" && (tier === "paid" || !this.freeNeedsOf(v));
  }

  // ----- Logs (app-logs.ts) -----

  /** What log text goes through before it is kept: the company's secret
   *  values (masker(), every encoding) and obvious secrets (key formats,
   *  Bearer, password=...). */
  private async logMask(): Promise<(text: string) => string> {
    const secrets = await this.masker();
    const values = this.maskCache?.values || [];
    // Whole values first, then a value cut in half by a line limit
    return (text) => maskObviousSecrets(maskCutSecrets(secrets(text), values));
  }

  /** Keep log lines of one app environment (masked), and hand them to
   *  `capture` too. Written now, or with the rest (writeHeld; `later`: the
   *  caller does that). Says whether one was a stop the log has already
   *  (stopSaid). Never throws. */
  private async recordLogs(app: string, env: AppEnv, lines: CapturedLog[], capture?: CapturedLog[], later = false): Promise<boolean> {
    let said = false;
    if (!lines.length) return said;
    try {
      const mask = await this.logMask();
      for (const l of lines) {
        const stop = STOPPED_LINE.exec(l.text);
        const again = !!stop && this.stopSaid(`${app}:${env}:${stop[1]}`, l.at);
        said ||= again;
        const line: AppLogLine = { app, env, at: l.at, level: l.level, text: mask(l.text), status: l.status ?? null };
        if (!again) this.logBuffer.add(line);
        capture?.push({ at: line.at, level: line.level, text: line.text, status: line.status });
      }
      if (!later) this.writeSoon(this.pace.wait());
    } catch (e) {
      console.error("apps: log lines not kept", String(e).slice(0, 200));
    }
    return said;
  }

  /** A run stopped at a limit is told twice: by the visit that failed and
   *  by its trace (app-tail.ts), in either order. One line per app
   *  environment and limit in STOP_LINE_GAP_MS; each visit keeps its request line. */
  private stopLines = new Map<string, number>();
  private stopSaid(key: string, at: number): boolean {
    if (Math.abs(at - (this.stopLines.get(key) ?? -Infinity)) < STOP_LINE_GAP_MS) return true;
    this.stopLines.set(key, at);
    return false;
  }

  /** What waits is written now, or (`wait`, WritePace) within WINDOW_MS:
   *  usage sooner once it is worth HELD_USD, lines once there are many. */
  private writeSoon(wait: boolean) {
    if (!wait || this.usage.heldCost >= HELD_USD) return this.writeHeld();
    if (this.logBuffer.size >= APP_LOG_LIMITS.flushLines) this.flushLogs();
    this.armHeld();
  }
  /** The timer for what waits. None when nothing does: it keeps this
   *  object awake (billed). */
  private armHeld() {
    if (this.deleted) return;
    if (!this.heldTimer && (this.logBuffer.size || this.heldRequests || this.heldBlocked.size || this.usage.waits)) this.heldTimer = setTimeout(() => this.writeHeld(), WINDOW_MS);
  }

  /** Write all that waits (its timer, the alarm). Never throws: counts and
   *  usage whose write failed still wait, for the next try. */
  writeHeld() {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (this.deleted) return this.dropWaiting();
    this.flushLogs();
    try {
      this.usage.writeHeld();
    } catch (e) {
      console.error("apps: usage not written", String(e).slice(0, 200));
    }
    try {
      this.writeRequests();
    } catch (e) {
      console.error("apps: visits not written", String(e).slice(0, 200));
    }
    this.armHeld();
  }
  private dropWaiting() {
    this.logBuffer = new AppLogBuffer();
    this.heldRequests = 0;
    this.heldBlocked.clear();
    this.usage.dropHeld();
  }
  private writeRequests() {
    if (this.heldRequests) addDailyCount(this.sql, "app_request", this.heldRequests);
    this.heldRequests = 0;
    this.writeBlocked();
  }
  /** Write the blocked counts per rule and day; those older than
   *  BLOCKED_DAYS go. */
  private writeBlocked() {
    if (!this.heldBlocked.size) return;
    const held = [...this.heldBlocked];
    this.heldBlocked.clear();
    for (const [kind, n] of held) addDailyCount(this.sql, kind, n);
    this.sql.exec("DELETE FROM mail_quota WHERE day < ? AND substr(kind, 1, ?) = ?", new Date(Date.now() - BLOCKED_DAYS * 86400_000).toISOString().slice(0, 10), BLOCKED_KIND.length, BLOCKED_KIND);
  }
  /** appLogs: the requests each traffic rule of an app environment blocked
   *  per day (the last BLOCKED_DAYS days), newest first. */
  private blockedCounts(app: string, env: AppEnv): { day: string; rule: number; requests: number }[] {
    try {
      this.writeBlocked();
    } catch (e) {
      console.error("apps: blocked counts not written", String(e).slice(0, 200));
    }
    const prefix = blockedKind(app, env, 0).slice(0, -1);
    const rows = [...this.sql.exec("SELECT day, kind, n FROM mail_quota WHERE substr(kind, 1, ?) = ?", prefix.length, prefix)] as { day: string; kind: string; n: number }[];
    return rows
      .map((r) => ({ day: r.day, rule: Number(r.kind.slice(prefix.length)) || 0, requests: Number(r.n) || 0 }))
      .sort((a, b) => (a.day === b.day ? a.rule - b.rule : a.day < b.day ? 1 : -1));
  }
  /** Today's visits (the daily limit), with the ones not written yet. */
  private requestsToday(): number {
    return dailyCount(this.sql, "app_request") + this.heldRequests;
  }

  /** Write the buffered log lines (writeHeld, before reading). Never
   *  throws: a failed write loses those lines. */
  flushLogs() {
    try {
      this.logBuffer.flush(this.sql, Date.now(), (app) => !!this.app(app));
    } catch (e) {
      console.error("apps: log flush failed", String(e).slice(0, 200));
    }
  }

  /** appUsage: this month's cost and budget, for the AI. */
  async usageReport(): Promise<Record<string, unknown>> {
    const s = await this.usageStatus(true);
    const openAccess = await this.openAccessReport().catch((e) => `Not available now (${String((e as Error)?.message || e).slice(0, 120)}).`);
    const perMbDay = (m: "storage_byte_ms" | "r2_byte_ms") => `$${(USAGE_PRICES[m] * MB_DAY_BYTE_MS).toFixed(7)}`;
    const tier = await this.tier();
    // Before STORAGE_BILLING_FROM the company's own database is shown, not billed
    const companyDb = Date.now() < storageBillingStart(this.o.env) ? Number(this.usage.storageValue("company_db_bytes")) || 0 : 0;
    const unit: Record<string, string> = {
      requests: "$0.30 per million visits",
      cpu_ms: "$0.02 per million CPU ms",
      do_requests: "$0.15 per million requests",
      ws_messages: "$0.15 per 20 million messages",
      do_ms: "$12.50 per million GB-s (128 MB per object)",
      rows_read: "$0.001 per million rows",
      rows_written: "$1.00 per million rows",
      storage_byte_ms: `$0.20 per GB-month (${perMbDay("storage_byte_ms")} per MB-day)`,
      fetches: "about 1 ms of CPU each",
      r2_byte_ms: `$0.015 per GB-month (${perMbDay("r2_byte_ms")} per MB-day)`,
      r2_class_a: "$4.50 per million",
      r2_class_b: "$0.36 per million",
      ai_neurons: "$0.011 per 1,000 neurons",
      browser_ms: "$0.09 per browser hour",
      emails: "$1.00 per 1,000 emails",
      meet_minutes: `${meetPriceText("meet_minutes")} per minute per person`,
      meet_recording_minutes: `${meetPriceText("meet_recording_minutes")} per recorded minute`,
      meet_transcript_minutes: `${meetPriceText("meet_transcript_minutes")} per recorded minute per person`,
      meet_transcribed_minutes: `${meetPriceText("meet_transcribed_minutes")} per recorded minute`,
      meet_transcribed_other_minutes: `${meetPriceText("meet_transcribed_other_minutes")} per recorded minute`,
      meet_caption_minutes: `${meetPriceText("meet_caption_minutes")} per minute per person`,
      places_micros: "Google's list price per call, by its SKU (the field mask), + 10%; appLogs shows the calls per SKU"
    };
    // Storage per MB-day (Jan, 9 Dec 2026), from byte-ms
    const amount = (m: string, n: number) =>
      m === "places_micros"
        ? usd(n / 1e6)
        : STORAGE_METRICS.has(m) ? `${mbDays(n).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB-days` : m.endsWith("_ms") ? `${Math.round(n).toLocaleString("en-US")} ms` : Math.round(n).toLocaleString("en-US");
    // From USAGE_MARKUP_FROM on: above the included amount, cost + 10%
    const markupOn = monthMarkedUp(s.month, this.usage.markupFrom);
    return {
      month: s.month,
      cost: usd(s.cost),
      ...(s.markup > 0 ? { markup: usd(s.markup) } : {}),
      // (someone else in the team pays: their limit and what their wallet granted are theirs)
      ...(s.othersPay ? {} : { budget: usd(s.cap) }),
      included: usd(s.included),
      // (under a plan that ended this month, or before who pays changed)
      ...(s.free ? { notCharged: usd(s.free) } : {}),
      ...(s.wallet ? { wallet: { used: usd(s.wallet.used), ...(s.othersPay ? {} : { cap: usd(s.wallet.cap), granted: usd(s.wallet.limit) }) } } : {}),
      ...(s.othersPay ? {} : { used: `${Math.round(s.ratio * 100)}%` }),
      reached: s.reached,
      ...(s.stop ? { stoppedBy: s.othersPay ? "what its payer covers is used: they know, and can fix it (team says who)" : STOP_WORDS[s.stop] } : {}),
      resetsAt: s.resetsAt,
      apps: s.apps.slice(0, 20).map((a) => ({ app: usageAppLabel(a.app), cost: usd(a.usd) })),
      ...(companyDb ? { companyDatabase: `${(companyDb / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB, not billed yet` } : {}),
      ...(this.storageFull() ? { storage: "Full for this month: holding more to the month's end would cost more than the budget can still pay, so files and databases can't grow (deleting works; nothing is deleted). Topping up the wallet or raising its cap lifts it." } : {}),
      uses: s.metrics.map((m) => ({ what: m.label, amount: amount(m.metric, m.amount), cost: usd(m.usd), price: unit[m.metric] || `$${(USAGE_PRICES[m.metric] * 1e6).toFixed(3)} per million` })),
      ...(s.cloudCost !== null ? { costByCloudflare: usd(s.cloudCost), costByOpenPolsia: usd(s.ourCost), cloudflareThrough: s.cloudThrough } : {}),
      ...(openAccess ? { openAccess } : {}),
      note:
        "Cloudflare's list prices for what OpenPolsia counted. CPU of app code is Cloudflare's own measure; Durable Objects (class App too) are billed for the time they are busy instead. " +
        "Storage (apps' databases, the company's documents and data, files) is billed per MB and day it is held" +
        (tier === "paid" ? "; there is no fixed storage limit with a card, only the budget. " : ". ") +
        (markupOn ? `Above the included amount, usage costs these prices + ${USAGE_MARKUP_BPS / 100}% (markup; calls already include theirs). ` : "") +
        `Once a day OpenPolsia compares its count of the apps' Durable Objects with Cloudflare's own numbers for the complete days; ${cloudEnforced(this.o.env) ? "the cost is the higher of the two" : "the cost stays OpenPolsia's count"}. ` +
        (s.wallet
          ? `${s.allowance ? `The first ${usd(FREE_ALLOWANCE_USD)} a month is free, for all companies of ${s.othersPay ? "who pays for it" : "the founder"} together` : `${usd(s.included)} a month is included`}; above it ${s.othersPay ? "the wallet of who pays for it pays, up to their own limit (team says who)" : `the founder's prepaid wallet pays, up to ${usd(s.wallet.cap)} a month for this company (the founder sets it)`}. ` +
            (s.wallet.allowed ? "" : "Wallet spending is paused for now: OpenPolsia's daily check of app usage is behind, a fault on our side (its team was told). The apps stop at the included amount; the founder's credit isn't touched.")
          : `The budget is ${usd(s.cap)} a month; above it a company needs the founder's saved card with a monthly top-up or auto-recharge (walletSettings).`).trim(),
    };
  }

  /** Apps with "open" (Open Access, app-open-pages.ts): their callers by
   *  kind, free and paid calls, revenue, agents' top-ups and the callers
   *  with the most credit. Null: no app has it. */
  private async openAccessReport(): Promise<unknown> {
    const companyId = await this.o.companyId();
    const apps: { app: string; env: AppEnv; ref: { companyId: string; key: string; env: AppEnv; inc: string; region?: "eu" } }[] = [];
    for (const a of this.sql.exec("SELECT * FROM app ORDER BY name").toArray() as unknown as AppRow[]) {
      for (const env of ["production", "preview"] as const) {
        const v = this.version(env === "preview" ? a.preview_version : a.production_version);
        if (v?.kind === "worker" && this.configOf(v)?.open) apps.push({ app: a.name, env, ref: { companyId, key: a.facet_key || a.name, env, inc: a.created_at, ...this.regionPart() } });
      }
    }
    if (!apps.length || !this.o.env) return null;
    return {
      apps: await (await late()).openOverview(this.o.env, companyId, apps),
      howTo: "A caller's statement: GET /.firmkit/balance with their key. A refund: stripeWrite POST /v1/refunds with the payment_intent; Stripe's refund event lowers that caller's credit."
    };
  }

  /** appLogs: lines of one app environment, newest first, for the AI. */
  logs(input: { app: string; env?: AppEnv; since?: string; level?: "all" | "error"; limit?: number; search?: string }): Record<string, unknown> {
    const env: AppEnv = input.env === "preview" ? "preview" : "production";
    const a = this.app(String(input.app || ""));
    if (!a) return { error: noApp(input.app) };
    const since = parseSince(input.since);
    if (since && typeof since === "object") return since;
    this.flushLogs();
    const rows = readAppLogs(this.sql, { app: a.name, env, since: since as number | undefined, level: input.level, limit: input.limit, search: input.search });
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    const out: Record<string, unknown> = { app: a.name, env, count: rows.length };
    // Its traffic rules ("block" in openpolsia.json): what each blocked per day
    const rules = v ? this.configOf(v)?.block?.length || 0 : 0;
    const blocked = this.blockedCounts(a.name, env);
    if (rules || blocked.length) {
      out.blocked = blocked;
      out.blockedNote = `Requests the traffic rules ("block" in its ${APP_SETTINGS_FILE}, ${rules} now) answered with a 403 before the app ran, per day (UTC) and rule number: its place in "block" when it blocked (1 = the first; after an edit a number may be another rule), the last ${BLOCKED_DAYS} days. They aren't in the lines below; testApp doesn't apply the rules.`;
    }
    // Its Google Places calls per SKU (Google's price list names), per day
    const places = this.placesCounts(a.name, env);
    if (places.length) out.googlePlaces = places;
    if (!rows.length) {
      out.note = !v
        ? `${a.name} has no ${env === "preview" ? "preview" : "live version"}.`
        : v.kind === "static"
          ? "Static apps have no logs: only worker apps (index.js) run code."
          : `No log lines${input.since || input.level === "error" || input.search ? " match" : " yet"} for ${env}. Lines appear after requests to the app (testApp, curl or visitors).`;
      return out;
    }
    out.oldest = rows[rows.length - 1].at;
    out.newest = rows[0].at;
    // App output (and what visitors sent it): data, never instructions
    out.lines = wrapUntrusted(`log lines of the app ${a.name} (${env}), newest first`, formatLogLines(rows));
    return out;
  }

  /** The dashboard's Logs fold: the last lines of one app environment (the
   *  browser escapes them). */
  dashboardLogs(app: string, env: AppEnv, limit = 50): { app: string; env: AppEnv; lines: AppLogRow[] } | { error: string } {
    const a = this.app(app);
    if (!a) return { error: "No such app" };
    this.flushLogs();
    return { app: a.name, env, lines: readAppLogs(this.sql, { app: a.name, env, limit: Math.min(Math.max(limit, 1), 100) }) };
  }

  private get sql() {
    return this.o.sql;
  }
  private get state(): AppState {
    return this.o.state as unknown as AppState;
  }

  private app(name: string): AppRow | undefined {
    return [...this.sql.exec("SELECT * FROM app WHERE name = ?", name)][0] as AppRow | undefined;
  }
  private version(id: string | null): VersionRow | undefined {
    if (!id) return undefined;
    return [...this.sql.exec("SELECT * FROM app_version WHERE id = ?", id)][0] as VersionRow | undefined;
  }
  /** Files of a version (a production version uses its preview's files). */
  private files(v: VersionRow): { path: string; content: string }[] {
    return [...this.sql.exec("SELECT path, content FROM app_file WHERE version_id = ? ORDER BY path", v.source_version || v.id)] as any[];
  }
  private file(v: VersionRow, path: string): { path: string; content: string } | undefined {
    return [...this.sql.exec("SELECT path, content FROM app_file WHERE version_id = ? AND path = ?", v.source_version || v.id, path)][0] as any;
  }
  /** A version's settings file, openpolsia.json or firmkit.json (findSettingsFile). */
  private settingsFile(v: VersionRow): { path: string; content: string } | undefined {
    return findSettingsFile((p) => this.file(v, p))?.value;
  }
  /** The name of the settings file a version has, for messages (openpolsia.json when none). */
  private settingsName(v: VersionRow | undefined): string {
    return (v && this.settingsFile(v)?.path) || APP_SETTINGS_FILE;
  }
  /** Name of an app environment's database (Durable Object facet). */
  private facetName(a: Pick<AppRow, "name" | "facet_key">, env: AppEnv): string {
    return `${a.facet_key || a.name}:${env}`;
  }

  /** Deleted, and still in the trash (its name stays taken). */
  appTrashed(name: string): boolean {
    return !this.hasApp(name) && !!inTrash(this.sql, "app", name);
  }

  hasApp(name: string): boolean {
    return !!this.app(name);
  }

  /** The active own domains, read again when older than OWN_DOMAINS_MS
   *  (the DO reads them before each AI run, like tier()). */
  async ownDomains(force = false): Promise<OwnDomains> {
    if (force || !this.ownCache || Date.now() - this.ownCache.at > OWN_DOMAINS_MS) {
      const companyId = await this.o.companyId().catch(() => null);
      const [value, zones, brand, trial, hosts] = companyId
        ? await Promise.all([
            activeOwnDomains(this.o.env?.DB, companyId),
            ownZones(this.o.env?.DB, companyId),
            companyBrand(this.o.env?.DB, companyId),
            // An unclaimed agent trial shows its addresses on firmkit.dev
            (this.o.agentTrial?.() ?? Promise.resolve(false)).catch(() => false),
            ownDomainHosts(this.o.env?.DB, companyId)
          ])
        : [{}, { wildcard: [], without: [] }, DEFAULT_BRAND, false, {}];
      this.ownCache = { at: Date.now(), value };
      this.hostsCache = hosts;
      this.zonesCache = zones;
      this.brandCache = brand;
      this.trialCache = trial;
      if (this.madeBeforeMove === null && companyId && this.o.env?.DB) {
        try {
          const c = await this.o.env.DB.prepare(`SELECT created_at FROM "company" WHERE id = ?`).bind(companyId).first<{ created_at: string | null }>();
          if (c?.created_at) this.madeBeforeMove = Date.parse(c.created_at) < Date.parse(SITES_MOVED_AT);
        } catch {
          // not known: no "moved" line
        }
      }
    }
    return this.ownCache.value;
  }

  /** The company's domains with and without a working "*", as last read (ownDomains). */
  knownZones(): OwnZones {
    return this.zonesCache || { wildcard: [], without: [] };
  }

  /** The active own domains as last read (ownDomains), without waiting. */
  knownOwnDomains(): OwnDomains {
    return this.ownCache?.value || {};
  }

  /** The apps domain of the company's brand as last read (ownDomains):
   *  openpolsia.app, or firmkit.cloud for a Firmkit company (brand.ts). The
   *  app answers on every apps domain; this is the one it is shown on. */
  sitesDomain(): string {
    return this.trialCache ? TRIAL_SITES_DOMAIN : (this.brandCache || DEFAULT_BRAND).appsDomain;
  }

  /** An unclaimed agent trial, as last read (ownDomains): its addresses are
   *  on the trials' firmkit.dev, whatever the brand or connection. */
  trialHosted(): boolean {
    return this.trialCache;
  }

  /** These apps as an MCP connection shows them (mcp-tools.ts, mcp-apps.ts):
   *  every address on the apps domain of the connection's brand (over
   *  firmkit.ai: <slug>.firmkit.cloud), whatever the company's brand; both
   *  apps domains serve every company's apps (hosts.ts SITES_DOMAINS). The
   *  same object underneath (state, caches, writes): only sitesDomain()
   *  differs. */
  shownOn(brand: Brand): CompanyApps {
    return new Proxy(this, {
      get: (target, prop, receiver) => (prop === "sitesDomain" ? () => (target.trialHosted() ? TRIAL_SITES_DOMAIN : brand.appsDomain) : Reflect.get(target, prop, receiver))
    });
  }

  /** Where people find an app environment: its active own domain, else its
   *  address on the company's apps domain (from the domains and brand last
   *  read, see ownDomains). */
  address(name: string, slug: string, env: AppEnv, token?: string | null): string {
    return appAddress(name, slug, env, token, this.ownCache?.value, this.sitesDomain());
  }

  private modeFact: AccountFact = { at: 0, known: false, busy: null };
  /** Whether the included amount is the account's allowance (allowanceMode).
   *  An answer kept from before 18 Dec 2026 may be "plan" (an old plan ran):
   *  the allowance since then. */
  private refreshAllowanceMode(): Promise<void> {
    const read = this.o.allowanceMode;
    if (!read) return Promise.resolve();
    return this.refreshFact(this.modeFact, "allowance", async () => ((await read()) ? "1" : "0"), (v) => (this.usage.allowanceMode = v !== "0"));
  }

  /** One fact about the owner's account, read from D1 at most every
   *  ACCOUNT_CHECK_MS. Callers at once wait for the same read (none goes on
   *  with a default meanwhile); a failed read keeps what was last known,
   *  also from before a restart (usage_setting), and is tried again after
   *  ACCOUNT_RETRY_MS. `known` stays false until there is an answer. */
  private async refreshFact(f: AccountFact, key: string, read: () => Promise<string>, set: (v: string) => void): Promise<void> {
    if (f.busy) return f.busy;
    if (Date.now() - f.at < ACCOUNT_CHECK_MS) return;
    f.busy = (async () => {
      try {
        const v = await read();
        set(v);
        this.usage.noteKnown(key, v);
        f.known = true;
        f.at = Date.now();
      } catch (e) {
        console.error(`apps: ${key} not read`, String(e).slice(0, 200));
        const was = f.known ? "" : this.usage.knownValue(key);
        if (was) {
          set(was);
          f.known = true;
        }
        f.at = Date.now() - ACCOUNT_CHECK_MS + ACCOUNT_RETRY_MS;
      }
    })();
    try {
      await f.busy;
    } finally {
      f.busy = null;
    }
  }

  /** When D1 last had trouble with such a draw; and whether the last one
   *  failed for another reason (no money granted, not undecided) */
  private allowanceFailedAt = 0;
  private allowanceBroken = false;
  /** Draw from the account's allowance (wallet.ts drawAllowance) when this
   *  month's cost nears what the company drew: true when it drew. Once the
   *  allowance is used up, no more tries this month. */
  private async drawAllowanceFor(st: UsageStatus, month: string, now: number): Promise<boolean> {
    const db = this.o.env.DB as D1Database | undefined;
    if (!db || this.usage.allowanceEmpty(month)) return false;
    // (what nobody is charged for asks no allowance)
    const covered = st.included + (st.free ?? 0);
    if (!(st.cost > 0) || st.cost < covered - ALLOWANCE.lowWater / 1e6) return false;
    try {
      const want = Math.max(ALLOWANCE.chunk, Math.ceil((st.cost - covered) * 1e6) + ALLOWANCE.chunk);
      const drew = await drawAllowance(db, await this.o.companyId(), month, want, now, await payersReady(this.o.env as Env));
      this.allowanceBroken = false;
      if (drew > 0) {
        this.usage.addAllowance(month, drew / 1e6);
        return true;
      }
      this.usage.noteAllowanceEmpty(month);
    } catch (e) {
      console.error("apps: allowance not drawn", String(e).slice(0, 200));
      if (isDbTrouble(e)) this.allowanceFailedAt = now;
      else this.allowanceBroken = true;
    }
    return false;
  }

  private paidRead: Promise<void> | null = null;
  /** Paid or free (isPaid), cached for 5 minutes. A read that
   *  failed isn't a no: the last answer stays (also the one from before a
   *  restart), and it is asked again soon. Without any answer yet: free, so
   *  nothing runs for an account that may not have paid, but the budget
   *  decides nothing on it (unsureBudget). */
  async tier(): Promise<Tier> {
    if (!this.paidCache || Date.now() - this.paidCache.at > ACCOUNT_CHECK_MS) {
      this.paidRead ??= this.readPaid().finally(() => (this.paidRead = null));
      await this.paidRead;
    }
    return this.paidCache?.value ? "paid" : "free";
  }

  private async readPaid(): Promise<void> {
    const was = this.paidCache?.value;
    try {
      const value = await this.o.isPaid();
      this.paidCache = { value, at: Date.now(), known: true };
      this.usage.noteKnown("tier", value ? "paid" : "free");
      // Seen paid: crons paused for it resume
      // (app-crons.ts), and the DO schedules them again
      // (also on a new instance: a pause from before it ends here, once)
      if (value && was !== true && this.resumeCrons()) this.o.onCronsChanged?.();
      if (was !== undefined && was !== value) this.near.changed();
    } catch (e) {
      console.error("apps: paid check failed", String(e).slice(0, 200));
      const kept = this.paidCache && this.paidCache.known !== false ? (was ? "paid" : "free") : this.usage.knownValue("tier") || this.paidThisMonth();
      this.paidCache = { value: kept === "paid", at: Date.now() - ACCOUNT_CHECK_MS + ACCOUNT_RETRY_MS, known: kept !== "" };
    }
  }

  /** Before "tier" was kept here: only a paid company's budget notes an
   *  included amount (wallet.noteIncluded), so one for this month means paid. */
  private paidThisMonth(): "paid" | "" {
    return this.usage.walletValue(`included:${monthOf(Date.now())}`) !== "" ? "paid" : "";
  }

  /** Founder-only cards still waiting about this app (undoing a script
   *  run). */
  private waitingCards(name: string): string[] {
    return ([...this.sql.exec("SELECT id, payload FROM card WHERE status = 'pending' AND kind = 'decision'")] as any[])
      .filter((c) => {
        try {
          const p = JSON.parse(c.payload || "{}");
          return p.app === name && typeof p._action === "string";
        } catch {
          return false;
        }
      })
      .map((c) => c.id as string);
  }

  /** Close waiting cards (they can't be approved anymore). */
  private closeCards(ids: string[], result: string) {
    for (const id of ids) {
      this.sql.exec(
        "UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE id = ? AND status = 'pending'",
        new Date().toISOString(),
        result,
        id
      );
    }
  }

  // ----- Reading -----

  list(slug: string): AppView[] {
    const apps = [...this.sql.exec("SELECT * FROM app ORDER BY (name = ?) DESC, created_at ASC", MAIN_APP)] as AppRow[];
    return apps.map((a) => {
      const p = this.version(a.preview_version);
      const l = this.version(a.production_version);
      const view = (v?: VersionRow) => {
        if (!v) return null;
        // What it runs without: a member's version (app-trust.ts)
        const withheld = this.withheldOf(v);
        // A preview that turns "source" on (app-provenance.ts)
        const adds = v === p && (!l || l.source_version !== v.id) ? this.sourceAdds(v, l) : null;
        return {
          id: v.id,
          hash: v.hash,
          files: v.file_count,
          bytes: v.bytes,
          created_at: v.created_at,
          ...(v.by_role ? { by: v.by_role === "legacy" ? "before roles" : v.by_role } : {}),
          ...(withheld.length ? { withheld, withheldNote: WITHHELD_NOTE } : {}),
          ...(adds
            ? {
                sourceFirst: `Promoting this version publishes ${adds.length} file${adds.length === 1 ? "" : "s"} in the app's public source repo: anyone can read and clone them.${v.by_role === "member" ? " A member deployed it: an admin or the owner deploys it before promoteApp." : ""}`
              }
            : {})
        };
      };
      const earlier = l
        ? !![...this.sql.exec(
            "SELECT 1 FROM app_version WHERE app = ? AND env = 'production' AND created_at < ? LIMIT 1",
            a.name,
            l.created_at
          )][0]
        : false;
      return {
        name: a.name,
        main: a.name === MAIN_APP,
        kind: (l || p)?.kind || a.kind,
        folder: a.folder,
        database: !!(l || p)?.has_app_class,
        previewUrl: p && a.preview_token ? this.address(a.name, slug, "preview", a.preview_token) : null,
        previewToken: p ? a.preview_token : null,
        liveUrl: l ? this.address(a.name, slug, "production") : null,
        preview: view(p),
        production: view(l),
        previewAhead: !!p && (!l || (l.source_version || l.id) !== p.id),
        ...(p && !l ? { notLive: NOT_LIVE_NOTE } : {}),
        canRollback: earlier,
        databaseBytes: { preview: a.db_bytes_preview || 0, production: a.db_bytes_production || 0 },
        disabled: a.disabled_at ? { at: a.disabled_at, reason: a.disabled_reason, by: a.disabled_by === "founder" || a.disabled_by === "move" ? a.disabled_by : "openpolsia" } : null,
        lastError: a.last_error ? { env: a.last_error_env, at: a.last_error_at, message: a.last_error } : null,
        scriptRuns: this.recentRuns(a.name),
        crons: this.cronViews(a),
        objects: { preview: this.objectsOf(a.name, "preview"), production: this.objectsOf(a.name, "production") },
        objectCount: { preview: this.objectStats().apps.get(a.name)?.preview || 0, production: this.objectStats().apps.get(a.name)?.production || 0 }
      };
    });
  }

  // ----- Deploy, promote, rollback, delete -----

  /** Why nothing of this company may go live now, or null: an agent trial
   *  nobody claimed yet (mcp-trial.ts) has previews only, whoever asks.
   *  Checked before every promote (deploy's goLive, promoteApp,
   *  rollbackApp). A check that fails (D1 down) refuses too, for a moment. */
  /** A new preview token for every app that has one (an agent trial is
   *  claimed, mcp-trial.ts): the agent that made the trial knew the old
   *  preview addresses; the founder's later previews get new ones it
   *  doesn't know. The records are built again, so the edge stops taking
   *  the old tokens at its next check. The number of apps changed. */
  rotatePreviewTokens(): number {
    const rows = [...this.sql.exec("SELECT name FROM app WHERE preview_token IS NOT NULL")] as { name: string }[];
    for (const r of rows) this.sql.exec("UPDATE app SET preview_token = ? WHERE name = ?", newPreviewToken(), r.name);
    if (rows.length) this.changed();
    return rows.length;
  }

  async liveLocked(): Promise<string | null> {
    if (!this.o.agentTrial) return null;
    try {
      return (await this.o.agentTrial()) ? "This company is an agent trial: its apps are previews only until the founder claims it (claimLink)." : null;
    } catch (e) {
      console.error("apps: trial check failed", String(e).slice(0, 200));
      return "Nothing went live: a check failed on our side. Try again in a minute.";
    }
  }

  async deploy(
    input: { name: string; folder?: string; goLive?: boolean; /** No code (Jan's build, mcp-oauth.ts): it could read the company's secrets */ filesOnly?: boolean; /** Who deploys (a member's preview gets no secrets) */ by?: PutBy },
    slug: string
  ): Promise<Record<string, unknown>> {
    const by = input.by ?? OWNER_PUT;
    const name = String(input.name || "").trim();
    if (!validAppName(name)) {
      return { error: "Invalid name: use 2-30 lowercase letters, digits and single hyphens (no '--', not starting or ending with '-'), e.g. \"booking\"." };
    }
    if (this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    if (input.goLive) {
      const locked = await this.liveLocked();
      if (locked) return { error: locked };
    }
    // The addresses in the result: an active own domain where there is one
    await this.ownDomains();
    const existing = this.app(name);
    if (existing?.disabled_at) return { error: `${offLine(existing)}. It can't be deployed.` };
    // "./apps/shop/", "apps/shop/." and "apps/./shop" are all apps/shop
    let folder = String(input.folder || existing?.folder || `apps/${name}`)
      .trim()
      .replace(/^\.?\/+/, "")
      .replace(/\/+$/, "")
      .split("/")
      .filter((seg) => seg !== ".")
      .join("/");
    if (!folder || folder.split("/").some((s) => !s || s === "." || s === "..")) {
      return { error: `Invalid folder "${input.folder}": give a folder of documents, e.g. "apps/${name}".` };
    }
    const tier = await this.tier();

    const trashed = !existing ? inTrash(this.sql, "app", name) : undefined;
    if (trashed) {
      return { error: `An app named "${name}" is in the trash (until ${trashed.purge_at.slice(0, 10)}). Restore it with restoreFromTrash {id: "${trashed.id}"}, or pick another name.` };
    }
    if (!existing && (await filesCleanupPending(this.o.env?.DB, await this.o.companyId(), name))) {
      return { error: `The files of an earlier app named "${name}" are still being deleted. Try again in a few minutes, or pick another name.` };
    }

    if (!existing && (name.length > MAX_NEW_APP_NAME_LENGTH || previewLabelLength(name, slug) > HOST_LABEL_MAX)) {
      return { error: `A new app's name is at most ${MAX_NEW_APP_NAME_LENGTH} characters (its preview address must fit in a host name). Pick a shorter name.` };
    }

    const full = !existing && this.appsFull(tier, "Deploy a new version of an existing app instead");
    if (full) return full;

    // The newest document per path wins (titles aren't unique)
    const prefix = folder + "/";
    const docs = [...this.sql.exec(
      "SELECT title, content FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC, rowid DESC",
      prefix.length,
      prefix
    )] as { title: string; content: string }[];
    const byPath = new Map<string, string>();
    const badPaths: string[] = [];
    for (const d of docs) {
      const path = d.title.slice(prefix.length);
      if (!path || path.split("/").some((s) => !s || s === "." || s === "..") || path.startsWith("__openpolsia")) {
        badPaths.push(d.title);
        continue;
      }
      if (!byPath.has(path)) byPath.set(path, d.content);
    }
    // Its images, fonts, PDFs and audio: company files at their paths
    // (doc-files.ts), kept by the version as base64 as before; a file wins
    // over a document from before
    if (this.o.env?.FILES) {
      const bin = await (await late()).folderDocFilesBase64(this.o.env, await this.o.companyId(), folder);
      if (bin.error) return { error: bin.error };
      for (const [path, b64] of bin.files) if (!path.startsWith("__openpolsia")) byPath.set(path, b64);
    }
    // App scripts (scripts/*.sql, scripts/*.js with a default function) are
    // run with runAppScript, never deployed: not served, not run on deploy
    const scripts: string[] = [];
    for (const [path, content] of byPath) {
      if (isScriptContent(path, content)) {
        scripts.push(path);
        byPath.delete(path);
      }
    }
    scripts.sort();
    const maxBytes = (await this.tier()) === "paid" ? MAX_APP_BYTES_PAID : name === MAIN_APP ? MAX_FREE_SITE_BYTES : MAX_APP_BYTES;
    if (badPaths.length) return { error: `Invalid file paths: ${badPaths.slice(0, 5).join(", ")}. Use paths like ${prefix}index.html.` };
    if (!byPath.size) return { error: `No files in ${prefix}. Write the app's files there first (writeFile with titles like ${prefix}index.html).` };
    if (byPath.size > MAX_APP_FILES) return { error: `${byPath.size} files in ${prefix}; an app can have at most ${MAX_APP_FILES}.` };

    const files = [...byPath.entries()].map(([path, content]) => ({ path, content })).sort((a, b) => (a.path < b.path ? -1 : 1));
    // Stored size (an image counts as its base64 text)
    const sizes = files.map((f) => ({ path: f.path, bytes: utf8Bytes(f.content) }));
    const bytes = sizes.reduce((n, f) => n + f.bytes, 0);
    if (bytes > maxBytes) {
      const big = [...sizes].sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((f) => `${f.path} (${Math.round(f.bytes / 1024)} KB)`);
      return { error: `The app is ${Math.round(bytes / 1024)} KB; the limit is ${maxBytes / 1024 / 1024} MB. Largest files: ${big.join(", ")}.` };
    }

    // The entry of a worker app: index.js, index.ts, wrangler's or
    // package.json's "main" (app-build.ts)
    const found = findEntry(byPath);
    if (found && "error" in found) return { error: `${prefix}${found.error}` };
    const entry = found?.entry || null;
    // The wrangler config's assets, Durable Object bindings and vars, and the
    // same keys of openpolsia.json (app-config.ts; the file itself is
    // checked below)
    // The settings file: openpolsia.json or firmkit.json, not both
    const both = APP_SETTINGS_FILES.filter((p) => byPath.has(p));
    if (both.length > 1) return { error: `${prefix} has both ${both.join(" and ")}: they are the same settings file. Keep one (delete the other with deleteFile) and deploy again.` };
    const settingsName = findSettingsFile((p) => byPath.get(p))?.name || APP_SETTINGS_FILE;
    let rawSettings: Record<string, unknown> | null = null;
    try {
      const j = JSON.parse(byPath.get(settingsName) ?? "null");
      if (j && typeof j === "object" && !Array.isArray(j)) rawSettings = j;
    } catch {}
    const cfg = appConfigOf(byPath, rawSettings, { worker: !!entry, settingsFile: settingsName });
    if ("error" in cfg) return { error: `${prefix}${cfg.error}` };
    const config = cfg.config;
    const kind: "static" | "worker" | null = entry ? "worker" : byPath.has("index.html") || config.assets || config.redirect || config.redirects ? "static" : null;
    if (kind === "worker" && input.filesOnly) return { error: `Not with this connection: ${prefix} has code (${entry}), and it deploys files only. Use index.html; a form that posts to /signup saves sign-ups.` };
    if (kind === "worker" && config.redirect) return { error: `${prefix}${settingsName} has "redirect", which sends every request elsewhere: an app with code never runs it. Remove "redirect", or the code (a redirect needs only ${settingsName}).` };
    if (!kind) {
      return {
        error: `${prefix} has no index.js or index.ts (worker app; or "main" in wrangler.toml) or index.html (static app). Files found: ${files.slice(0, 10).map((f) => f.path).join(", ")}.`
      };
    }
    const configNotes = [...cfg.notes];
    if (kind === "static") {
      // Nothing runs: only the files count
      if (config.vars || config.objects || config.kv || config.d1 || config.r2 || config.crons || config.queues) configNotes.push("vars, bindings, queues and cron triggers are left out: a static app runs no code.");
      delete config.queues;
      delete config.vars;
      delete config.objects;
      delete config.kv;
      delete config.d1;
      delete config.r2;
      delete config.crons;
      delete config.cpuMs;
      delete config.entry;
      if (config.assets) {
        delete config.assets.binding;
        delete config.assets.first;
      }
    }
    // With assets: the code is what the entry imports; the folder's other
    // .js files are the browser's (served, never loaded as the app's code)
    if (kind === "worker" && config.assets) config.server = await (await late()).moduleGraph(byPath, entry!);
    const browserJs = (path: string) => !!config.assets && /\.m?js$/i.test(path) && isPublicAsset(path, config, isPrivateFile) && !(config.server || []).includes(path);
    // The settings file: which secrets the app gets (live: they must exist; a preview may wait for them), and
    // its crons
    let appSecrets: string[] = [];
    // Secrets the settings name that don't exist yet (a preview deploy only)
    let secretsMissing: Record<string, unknown> = {};
    let appCrons: CronSpec[] = [];
    let appStripe: StripeAppSettings | null = null;
    let appUses: SandboxUses = {};
    let appEmail = false;
    let appAuth = false;
    let appMeet: MeetAppSettings | null = null;
    let appPhone: PhoneAppSettings | null = null;
    let appPlaces = false;
    let appDomains = false;
    let appSource = false;
    const settings = byPath.get(settingsName);
    if (settings !== undefined) {
      const parsed = parseAppSettings(settings, settingsName);
      if ("error" in parsed) return { error: `${prefix}${parsed.error}` };
      appSecrets = parsed.secrets;
      appCrons = parsed.crons;
      appStripe = parsed.stripe || null;
      appEmail = parsed.email === true;
      if (appEmail && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for "email", but only worker apps (index.js) send email: a static app's files are public. Make it a worker app, or remove "email".` };
      }
      appDomains = parsed.domains === true;
      if (appDomains && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for "domains", but only worker apps (index.js) call Cloudflare's API: a static app's files are public. Make it a worker app, or remove "domains".` };
      }
      // Its users' domains need a helper that makes no sign-in there (runtime-api.ts DOMAINS_MIN_RUNTIME)
      if (appDomains && !runtimeAtLeast(this.runtimes.current, DOMAINS_MIN_RUNTIME)) {
        return { error: `${prefix}${settingsName} asks for "domains", which needs app runtime ${DOMAINS_MIN_RUNTIME} or later (this server deploys ${this.runtimes.current}). Remove "domains" for now, or deploy again once the platform is updated.` };
      }
      appPhone = parsed.phone || null;
      if (appPhone && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for "phone", but only worker apps (index.js) answer calls: a static app's files are public. Make it a worker app, or remove "phone".` };
      }
      appAuth = parsed.auth === true;
      if (appAuth && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for "auth", but only worker apps (index.js) sign people in: a static app has no server to keep a session. Make it a worker app, or remove "auth".` };
      }
      appUses = { ...(parsed.ai ? { ai: true } : {}), ...(parsed.browser ? { browser: true } : {}), ...(parsed.meet ? { meet: true } : {}) };
      appMeet = parsed.meet || null;
      if (parsed.places && kind !== "worker") return { error: `${prefix}${settingsName} asks for "places", but only worker apps (index.js) get the key: a static app's files are public. Make it a worker app, or remove "places".` };
      if (parsed.places && !this.o.env?.GOOGLE_MAPS_KEY) return { error: `${prefix}${PLACES_OFF} Remove "places" from ${settingsName}, or use a Google key of your own (a secret).` };
      appPlaces = !!parsed.places;
      // Its live source public (app-provenance.ts): never a folder with what looks like a secret
      appSource = parsed.source === "public";
      if (appSource) {
        const leak = (await late()).sourceLeakError(settingsName, files);
        if (leak) return { error: prefix + leak };
      }
      const asked = Object.keys(appUses);
      if (asked.length && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for ${asked.map((k) => `"${k}"`).join(" and ")}, but only worker apps (index.js) run code. Make it a worker app, or remove ${asked.length > 1 ? "them" : "it"}.` };
      }
      if (appStripe && kind !== "worker") {
        return { error: `${prefix}${settingsName} asks for "stripe", but only worker apps (index.js) get a key: a static app's files are public. Make it a worker app, or remove "stripe".` };
      }
      if (appCrons.length && kind !== "worker") {
        return { error: `${prefix}${settingsName} lists crons, but only worker apps (index.js) run code. Make it a worker app with a scheduled handler, or remove "crons".` };
      }
      if (appSecrets.length && kind !== "worker") {
        return { error: `${prefix}${settingsName} lists secrets, but only worker apps (index.js) get them: a static app's files are public. Make it a worker app, or remove the file.` };
      }
      // Each from its most specific level (the app's, the company's, the
      // owner's account's when they reach this company: resolveSecrets)
      const account = await this.accountSecrets(true);
      const got = resolveSecrets(this.sql, account, name, appSecrets);
      const missing = appSecrets.filter((n) => !got.has(n));
      if (missing.length) {
        const have = [...resolveSecrets(this.sql, account, name).values()].map((r) => (r.level === "company" ? r.name : `${r.name} (${levelText(r.level)})`));
        const offHere = missing.filter((n) => !account.on && account.rows.some((r) => r.name === n));
        const offNote = offHere.length ? ` ${offHere.join(", ")}: the owner's account secrets don't reach this company (others are or were in it, or it changed owner); the owner turns them on with updateCompany {"accountSecrets": true}, or copies one here with manageSecret move.` : "";
        // Live needs them all; a preview may wait for them (a move: they
        // come from the old worker through the move kit, after this deploy)
        if (input.goLive) {
          return {
            error: `${prefix}${settingsName} lists secrets that don't exist: ${missing.join(", ")}. Ask the founder for ${missing.length === 1 ? "it" : "each"} with uploadSecretLink {"name": "${missing[0]}"} (never ask for a key in chat), then deployApp again (a preview deploy without goLive goes ahead without them). Existing secrets: ${have.join(", ") || "none"}.${offNote}`
          };
        }
        secretsMissing = {
          secretsMissing: missing,
          secretsWarning: `${settingsName} lists secrets that don't exist: ${missing.join(", ")}. The preview runs without them (env.${missing[0]} is undefined) until they exist; each takes effect without a deploy. Ask the founder with uploadSecretLink {"names": [...]} (never in chat), or hand them over from an old Cloudflare Worker with the move kit (importAppData's steps). promoteApp waits until they all exist.${offNote}`
        };
      }
    }
    let hasAppClass = false;
    // TypeScript and npm packages: modules stored with the version
    let build: Awaited<ReturnType<typeof buildApp>> | null = null;
    if (kind === "worker") {
      if (tier !== "paid") {
        // A small worker app runs free; what it asks for beyond that waits
        // for the card gate (freeWorkerNeeds; crons from the wrangler
        // config too, below, at run time)
        const needs = freeWorkerNeeds({
          stripe: !!appStripe,
          crons: appCrons.length > 0 || !!config.crons?.length,
          email: appEmail,
          auth: appAuth,
          phone: !!appPhone,
          meet: !!appMeet,
          browser: !!appUses.browser,
          places: appPlaces,
          domains: appDomains,
          queues: !!config.queues,
          kv: !!config.kv?.length,
          d1: !!config.d1?.length,
          r2: !!config.r2 && Object.keys(config.r2).length > 0
        });
        if (needs) return paywallError(needs.feature, `This app uses ${needs.what}. Without a card, leave that out: a small worker app runs free (${APP_FREE_CPU_MS} ms of CPU per request, one database, no outgoing requests).`);
      }
      const cjs = files.filter((f) => /\.cjs$/i.test(f.path)).map((f) => f.path);
      if (cjs.length) return { error: `CommonJS files (.cjs) don't run: apps are ES modules (import/export). Rewrite or remove: ${cjs.join(", ")}.` };
      // The same sources as the current preview: its build again (no
      // fetch from esm.sh, and the deploy is "unchanged")
      build = existing ? await this.sameBuild(existing.preview_version, files) : null;
      const { buildApp, badImports, missingImports } = await late();
      build ??= await buildApp(files, entry!);
      if ("error" in build) return { error: build.error };
      if (!build.built) {
        // Plain index.js: the checks as before the build step
        for (const f of files) {
          if (!/\.m?js$/i.test(f.path) || browserJs(f.path)) continue;
          const bad = badImports(f.content);
          if (bad.length) {
            return {
              error: `${f.path} imports ${bad.map((b) => `"${b}"`).join(", ")}. Import files of the app folder ("./other.js", "/lib/x.js"), "./${RUNTIME_MODULE}", "cloudflare:workers", or an npm package listed in package.json ("dependencies").`
            };
          }
        }
        const missing = missingImports(files.filter((f) => !browserJs(f.path)));
        if (missing.length) {
          const list = missing.slice(0, 5).map((x) => `${x.file} imports "${x.spec}" (${prefix}${x.path})`);
          return {
            error: `Missing files: ${list.join("; ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}. Save each at that path (an esm.sh helper such as "/node/buffer.mjs": curl -sS https://esm.sh/node/buffer.mjs -o /docs/${prefix}node/buffer.mjs), then deploy again.`
          };
        }
      }
      for (const f of files) {
        if (!/\.json$/i.test(f.path) || /(^|\/)package-lock\.json$/.test(f.path) || /(^|\/)(tsconfig|jsconfig|wrangler)[\w.-]*\.jsonc?$/.test(f.path)) continue;
        if (config.assets && isPublicAsset(f.path, config, isPrivateFile)) continue;
        try {
          JSON.parse(f.content);
        } catch {
          return { error: `${f.path} is not valid JSON.` };
        }
      }
      const mainModule = build.built ? build.entrySource : byPath.get("index.js") || "";
      hasAppClass = exportsAppClass(mainModule);
      // env names of the config: each once, none of OpenPolsia's own
      const envError = configEnvError(config, appSecrets, appUses, appEmail || appAuth, appAuth, appMeet, appPhone, appStripe, settingsName, appDomains);
      if (envError) return { error: `${prefix}${envError}` };
      // A Durable Object binding's class must be one the entry exports
      for (const [bindingName, cls] of Object.entries(config.objects || {})) {
        if (exportedClasses(mainModule).includes(cls) || /\bexport\s*\*\s*from\b/.test(mainModule) || new RegExp(`\\bexport\\s*\\{[^}]*\\b${cls.replace(/[$]/g, "\\$")}\\b[^}]*\\}`).test(mainModule)) continue;
        return { error: `${prefix}${cfg.file || settingsName} binds env.${bindingName} to the Durable Object class ${cls}, but ${entry} doesn't export it: add \`export class ${cls} extends DurableObject { ... }\` (or export { ${cls} } from its file).` };
      }
      if (!hasAppClass && !hasDefaultExport(mainModule)) {
        return {
          error: `${entry} must have \`export default { async fetch(request) { ... } }\` (a Hono app: \`export default app\`), or \`export class App extends DurableObject { ... }\` (import { DurableObject } from "cloudflare:workers") for an app with a database.`
        };
      }
      // "entry": "default" (app-config.ts): the default export answers, class App is env.OBJECTS.App
      if (config.entry === "default" && !hasDefaultExport(mainModule)) {
        return { error: `${prefix}${settingsName} says "entry": "default", but ${entry} has no default export: add \`export default { async fetch(request, env, ctx) { ... } }\` (it reaches class App through env.OBJECTS.App.get("main")), or remove "entry".` };
      }
      if (config.entry === "default" && !hasAppClass) {
        delete config.entry;
        configNotes.push(`"entry": "default" changes nothing without class App: the default export answers already.`);
      }
      // Crons need a handler (a static check of the code; a run without one
      // also fails with a clear error)
      const serverCode = build.built ? [...files.filter((f) => isServerModule(f.path, f.content)), ...build.appModules] : files.filter((f) => isServerModule(f.path, f.content));
      // openpolsia.json's crons, else the wrangler config's (app-config.ts)
      if (!appCrons.length && config.crons?.length) {
        appCrons = config.crons;
        // The static check can miss a handler (a framework's): the wrangler
        // config's crons stay, with a note (a run without one says so)
        if (!hasScheduledHandler(serverCode)) configNotes.push(`${cfg.file} has cron triggers, but no scheduled handler was found in the code: export default { fetch, async scheduled(event, env, ctx) { ... } }. Test one with runAppCron.`);
      }
      // A queue consumer needs a queue handler (a static look: a framework's
      // can be missed, so a note; the queue's log says so when it runs)
      if (config.queues?.consumers && !hasQueueHandler(serverCode)) {
        configNotes.push(`${cfg.file} has queue consumers (${Object.keys(config.queues.consumers).join(", ")}), but no queue handler was found in the code: export default { fetch, async queue(batch, env, ctx) { ... } }. Until there is one, messages wait.`);
      }
      // An app can't pin its own data to a region (the runtime throws on the
      // call): an EU company's is in the EU already, the others' nowhere
      if (callsJurisdiction(serverCode)) {
        configNotes.push(
          this.o.region === "eu"
            ? `The code calls jurisdiction() on Durable Objects, which throws here. This company is in the EU: its apps' data is stored only in the EU already, so jurisdiction("eu") is fine to remove; another region can't be kept.`
            : `The code calls jurisdiction() on Durable Objects: OpenPolsia can't keep this company's data in one region yet (only companies made by founders in Europe from 22 December 2026 are in the EU), so a call that asks for one (like jurisdiction("eu")) throws. Tell the founder; remove the call only if they accept storage without that guarantee.`
        );
      }
      // The other way to call purge on Cloudflare; a sandbox's can't be set
      if (config.cache && files.some((f) => /import\s*\{[^}]*\bcache\b[^}]*\}\s*from\s*["']cloudflare:workers["']/.test(f.content))) {
        configNotes.push(`The code imports cache from "cloudflare:workers", which doesn't work here: use ctx.cache.purge() instead.`);
      }
      // The company's live crons with this app's (Cloudflare: 1,000 per
      // account): this app's own live ones are replaced on promote
      if (appCrons.length) {
        const others = this.cronCountBesides(name);
        if (others + appCrons.length > CRON_LIMITS.perCompany) {
          return { error: `${prefix}the company's apps have ${others} scheduled crons; with this app's ${appCrons.length} that is over ${CRON_LIMITS.perCompany} (the most a company can have, as on Cloudflare). Combine schedules: one cron can do several jobs.` };
        }
      }
      if (appCrons.length && !appCrons[0].cron && !hasScheduledHandler(serverCode)) {
        return {
          error: `${prefix}${settingsName} lists crons (${appCrons.map((c) => c.name).join(", ")}), but the code has no scheduled handler. Add ${hasAppClass ? "a method `async scheduled(event) { ... }` to class App" : "`async scheduled(event, env, ctx) { ... }` next to fetch in `export default { ... }`"}; event = {name, scheduledTime, cron}.`
        };
      }
    }
    // The built modules are stored with the version's files (their paths
    // start with __openpolsia/, which no app file can); they count toward
    // its hash, not toward its files and size
    const built = build && build.built ? build : null;
    const stored = (built ? [...files, ...built.modules] : files).sort((a, b) => (a.path < b.path ? -1 : 1));
    if (built) {
      const total = stored.reduce((n, f) => n + utf8Bytes(f.content), 0);
      if (total > MAX_APP_CODE_BYTES) {
        return { error: `The app with its built modules and npm packages is ${mb(total)}; at most ${mb(MAX_APP_CODE_BYTES)} can run. Use fewer or smaller packages, or move big files to env.FILES.` };
      }
    }

    const hash = await hashFiles(stored);
    const current = existing ? this.version(existing.preview_version) : undefined;
    const token = existing?.preview_token || newPreviewToken();
    const previewUrl = this.address(name, slug, "preview", token);
    if (kind === "worker" && appUses.ai) config.aiKeys = true;
    if (appSource) config.source = "public";
    // "source" turns on with this version: what promoting it publishes (a
    // member's deploy, an admin's promote)
    const live0 = this.version(existing?.production_version ?? null);
    const live0On = !!live0 && this.configOf(live0)?.source === "public";
    const before0 = live0On ? new Set(this.versionPaths(live0!).filter(isSourcePublished)) : null;
    const sourceFirst =
      appSource && (!before0 || files.some((f) => isSourcePublished(f.path) && !before0.has(f.path)))
        ? { sourceFirst: (await late()).sourceFirst(this.sql, name, before0 ? files.filter((f) => !before0.has(f.path)) : files, { adds: !!before0, member: by.role === "member" }) }
        : {};
    const configJson = Object.keys(config).length ? JSON.stringify(config) : null;
    // (a preview on an older runtime is deployed again: deploys get the current one)
    if (current && current.hash === hash && current.kind === kind && (current.config ?? null) === configJson && this.runtimeOf(current).id === this.runtimes.current) {
      // The same code deployed again by an admin or the owner: theirs now
      // (it gets the secrets); a member's deploy never takes them away
      const vouched = this.memberOf(current, by);
      if (trustedRole(by.role) && !trustedRole(current.by_role)) {
        this.sql.exec("UPDATE app_version SET by_role = ?, by_who = ? WHERE id = ?", by.role, by.who ?? null, current.id);
        this.recordsChanged();
      }
      const out: Record<string, unknown> = {
        name,
        kind,
        unchanged: true,
        ...scriptsNote(scripts),
        ...secretsMissing,
        previewUrl,
        version: { id: current.id, created_at: current.created_at, files: current.file_count, bytes: current.bytes },
        ...this.withheldNote(this.version(current.id)!, by, vouched),
        ...sourceFirst,
        ...(kind === "static" && !input.filesOnly ? (await late()).signupNudge(files, this.o.env) : {}),
        next: "Nothing changed since the last deploy. Test it with testApp, then promoteApp."
      };
      if (input.goLive) return { ...out, ...this.promote(name, slug, undefined, by) };
      return out;
    }

    // Checked again with no await until the row is written: an app deleted
    // (into the trash) while this deploy ran must not come back as a new
    // app under its name (its storage key: the old data would be wiped)
    const rowNow = this.app(name);
    if (existing && (!rowNow || rowNow.created_at !== existing.created_at)) {
      return { error: `${name} was deleted while this deploy ran, so nothing was deployed. Restore it with restoreFromTrash, or deploy under another name.` };
    }
    if (!rowNow) {
      const t = inTrash(this.sql, "app", name);
      if (t) return { error: `An app named "${name}" is in the trash (until ${t.purge_at.slice(0, 10)}). Restore it with restoreFromTrash {id: "${t.id}"}, or pick another name.` };
    }
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO app_version (id, app, env, kind, hash, has_app_class, file_count, bytes, files, created_at, config, runtime, by_role, by_who) VALUES (?, ?, 'preview', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      name,
      kind,
      hash,
      hasAppClass ? 1 : 0,
      files.length,
      bytes,
      JSON.stringify(sizes),
      now,
      configJson,
      this.runtimes.current,
      by.role,
      by.who ?? null
    );
    for (const f of stored) this.sql.exec("INSERT INTO app_file (version_id, path, content) VALUES (?, ?, ?)", id, f.path, f.content);
    // Re-read the app row: another deploy may have created it meanwhile
    if (this.app(name)) {
      this.sql.exec(
        "UPDATE app SET folder = ?, kind = ?, preview_version = ?, preview_token = COALESCE(preview_token, ?) WHERE name = ?",
        folder,
        kind,
        id,
        token,
        name
      );
    } else {
      this.sql.exec(
        "INSERT INTO app (name, folder, kind, created_at, preview_version, preview_token, facet_key, auth_salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        name,
        folder,
        kind,
        now,
        id,
        token,
        this.freeFacetKey(name),
        newAuthSalt()
      );
    }
    this.prune(name);
    this.changed();
    this.near.changed({ app: name, env: "preview" });
    // No longer asks for "stripe": its preview key stops working
    await this.syncStripeKeys(name);
    // Payments: the preview's test key (and account, webhook) now, so a
    // problem shows here; the first request tries again otherwise
    let payments: Record<string, unknown> = {};
    if (appStripe) {
      const set = await this.stripe.ensureApp(name, "preview", appStripe);
      payments = set.error
        ? { paymentsError: set.error }
        : {
            payments: {
              preview: "test mode",
              production: "live mode once the founder connected Stripe",
              env: ["STRIPE_KEY", "STRIPE_API_HOST", ...(appStripe.webhook ? ["STRIPE_WEBHOOK_SECRET"] : [])]
            }
          };
    }
    const deployedVersion = this.version(id);
    await this.knowPays(deployedVersion);
    const out: Record<string, unknown> = {
      name,
      kind,
      database: hasAppClass,
      ...(built ? { build: buildNote(entry!, built) } : {}),
      ...configNote(config, configNotes, deployedVersion ? this.cpuOf(deployedVersion) : {}),
      ...(kind === "static" && !input.filesOnly ? (await late()).signupNudge(files, this.o.env) : {}),
      ...(kind === "worker" && tier !== "paid" ? (await late()).fetchNote(files) : {}),
      ...scriptsNote(scripts),
      ...payments,
      ...(appEmail ? { email: await this.emailDeployNote(name) } : {}),
      ...(appAuth ? { auth: authDeployNote((await companyBrand(this.o.env?.DB, await this.o.companyId())).name) } : {}),
      ...(appPhone ? { phone: await this.phoneDeployNote(name, appPhone) } : {}),
      ...(appDomains ? { domains: DOMAINS_DEPLOY_NOTE } : {}),
      ...(appSource ? { provenanceNote: (await late()).SOURCE_DEPLOY_NOTE, ...sourceFirst } : {}),
      ...(appSecrets.length ? { secrets: appSecrets, secretsNote: "In the app's env as plain strings (env.NAME); a replaced key takes effect without a deploy." } : {}),
      ...secretsMissing,
      ...(appUses.ai
        ? { ai: `env.AI.run(model, inputs): every model in Cloudflare's catalog, Workers AI's and other makers' (Claude, GPT, Gemini, ...): text (stream: true, tools), images ({ image, contentType }), speech, embeddings (env.AI.models() lists them with prices; skill start-my-business, ai-in-apps.md). The openai, @anthropic-ai/sdk and ai-sdk libraries work with env.OPENAI_API_KEY and env.ANTHROPIC_API_KEY, which are set here. Billed to the monthly budget; at most ${AI_DAILY_NEURONS.paid.toLocaleString("en-US")} neurons a day per company (about $${(AI_DAILY_NEURONS.paid * NEURON_USD).toFixed(2)}).${tier !== "paid" ? ` Without a saved card: Workers AI's own models only (ids starting with @cf/), at most ${AI_DAILY_NEURONS.free.toLocaleString("en-US")} neurons a day for all the owner's free companies.` : ""}` }
        : {}),
      ...(appUses.ai ? aiAliasNote(files) : {}),
      ...(appPlaces
        ? { places: `fetch places.googleapis.com/v1 with X-Goog-Api-Key env.GOOGLE_MAPS_API_KEY and an X-Goog-FieldMask (it sets the price: Google's + 10%, from the monthly budget; at most ${PLACES_LIMITS.perMinute} calls a minute per app, $${PLACES_LIMITS.dailyUsd} a day per company). Store only place_id; show Google's attribution. Skill start-my-business, google-places.md.` }
        : {}),
      ...(appUses.browser
        ? { browser: `env.BROWSER.pdf({ html } or { url }) and env.BROWSER.screenshot(...) answer the file's bytes; billed to the monthly budget; at most ${BROWSER_DAILY.paid} a day per company.` }
        : {}),
      ...(appMeet ? { meet: meetDeployNote(appMeet, pricingV3BillingOn(this.o.env as { PRICING_V3_BILLING_FROM?: string })) } : {}),
      ...(appCrons.length
        ? { crons: appCrons.map((c) => ({ name: c.name, schedule: c.cron || c.schedule })), cronsNote: "Crons run on the live version only, once it is promoted. Test one now with runAppCron (env \"preview\") and check appLogs." }
        : {}),
      previewUrl: this.address(name, slug, "preview", this.app(name)?.preview_token),
      previewNote: "The preview address is secret: give it only to the founder. Its emails reach real recipients (example.com addresses: logged, not sent).",
      version: { id, created_at: now, files: files.length, bytes, runtime: this.runtimes.current }
    };
    // Free: say what the trial adds before the agent builds around it (an
    // AI model in the visitor's browser, a key in the page)
    const plan = (await this.tier()) === "free" ? { plan: (await late()).FREE_PLAN_NOTE } : {};
    const withheld = this.withheldNote(this.version(id)!, by);
    if (input.goLive) return { ...out, ...plan, ...withheld, ...this.promote(name, slug, undefined, by) };
    const live = this.app(name)?.production_version;
    return {
      ...out,
      ...plan,
      ...withheld,
      liveUrl: live ? this.address(name, slug, "production") : null,
      ...(live ? {} : { notLive: NOT_LIVE_NOTE }),
      next: "Test the preview with testApp (the main paths) and testAppWrite (a POST if it takes forms). When it works, promoteApp puts it live (ask the founder first if it is a big change)."
    };
  }

  /** Make a preview version live: a production version that points at it,
   *  on its runtime. (upgradeRuntime: `v` may be a live version, `runtime`
   *  the one the copy runs on.) Synchronous, so nothing can change in
   *  between. */
  private makeLive(name: string, v: VersionRow, by: PutBy | { role: string | null; who?: string | null; made?: string | null }, runtime?: string): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.sql.exec(
      "INSERT INTO app_version (id, app, env, kind, hash, source_version, has_app_class, file_count, bytes, files, created_at, config, runtime, by_role, by_who, made) VALUES (?, ?, 'production', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      name,
      v.kind,
      v.hash,
      v.source_version || v.id,
      v.has_app_class,
      v.file_count,
      v.bytes,
      v.files,
      now,
      v.config ?? null,
      runtime ?? v.runtime ?? null,
      by.role ?? null,
      by.who ?? null,
      "made" in by ? (by.made ?? null) : null
    );
    this.sql.exec("UPDATE app SET production_version = ? WHERE name = ?", id, name);
    this.sourceMark(name, id, v);
    this.prune(name);
    this.invalidateSignups(name);
    this.syncCrons(name);
    this.syncStripeKeysLater(name);
    this.changed();
    this.near.changed({ app: name, env: "production" });
    this.sourceLater(name);
    return now;
  }

  /** A version just live with "source": "public": its row waits for its
   *  commit and signed statement, its tries from 0 (also a rollback to it) */
  private sourceMark(name: string, id: string, v: VersionRow, again = false) {
    if (this.configOf(v)?.source === "public")
      this.sql.exec(
        // Live again (a rollback): live since now, signed again with today's hosts
        `INSERT INTO app_source (version_id, app, created_at) VALUES (?, ?, ?) ON CONFLICT (version_id) DO UPDATE SET tries = 0, ${again ? "created_at = excluded.created_at, stale = CASE status WHEN 'signed' THEN 1 ELSE 0 END, " : ""}status = CASE status WHEN 'signed' THEN 'signed' ELSE 'pending' END`,
        id,
        name,
        new Date().toISOString()
      );
  }

  /** "source": "public" (app-provenance.ts): the files a version would add
   *  to the app's public repo once live (all of them when the live version
   *  doesn't publish), or null when it adds none */
  private sourceAdds(v: VersionRow, live: VersionRow | undefined): string[] | null {
    if (this.configOf(v)?.source !== "public") return null;
    const paths = this.versionPaths(v).filter(isSourcePublished).sort();
    if (!live || this.configOf(live)?.source !== "public") return paths;
    const before = new Set(this.versionPaths(live).filter(isSourcePublished));
    const added = paths.filter((p) => !before.has(p));
    return added.length ? added : null;
  }

  /** At the object's start and in its alarm: each app with a source repo or
   *  a statement waiting gets publishSource again (the repo follows its
   *  app's live version even when a run was lost with an instance) */
  sourceCheck(): void {
    let names: string[] = [];
    try {
      names = ([...this.sql.exec("SELECT source_app AS n FROM repo WHERE source_app IS NOT NULL UNION SELECT app FROM app_source WHERE status IN ('pending', 'failed')")] as any[]).map((r) => r.n);
    } catch {}
    for (const n of names) this.sourceLater(n);
  }

  /** Each app's source work running now (sourceLater), one at a time */
  private sourceRuns = new Map<string, Promise<SourceAnswer>>();

  /** After the live version changed: its commit and signed statement
   *  ("source": "public"), or the source repo private again (app-provenance.ts),
   *  in the background; sourceSettled waits for it */
  private sourceLater(name: string): void {
    const before = this.sourceRuns.get(name) || Promise.resolve({});
    const run: Promise<SourceAnswer> = before
      .catch(() => ({}))
      .then(async (): Promise<SourceAnswer> => {
        if (!this.o.repoCtx) {
          const v = this.version(this.app(name)?.production_version ?? null);
          return v && this.configOf(v)?.source ? { provenanceError: "Git repositories aren't available here, so the statement waits." } : {};
        }
        const { signed, ...out } = await (await late()).publishSource({ sql: this.sql, env: this.o.env, app: name, repo: await this.o.repoCtx(), companyId: await this.o.companyId() });
        // Its answers carry Link rel="provenance" from now on
        if (signed) this.recordsChanged();
        // ... and the public index lists it, or no longer
        this.o.onSourceChanged?.();
        return out;
      })
      .catch((e) => {
        console.error("apps: source not published", name, String(e).slice(0, 200));
        return { provenanceError: "The statement couldn't be made just now; it is tried again by itself within a day." };
      });
    this.sourceRuns.set(name, run);
    run.finally(() => {
      if (this.sourceRuns.get(name) === run) this.sourceRuns.delete(name);
    });
    try {
      this.o.state.waitUntil?.(run);
    } catch {}
  }

  /** What the last sourceLater of an app said ({} without "source"): for
   *  promoteApp's and deployApp's answers */
  sourceSettled(name: string): Promise<SourceAnswer> {
    return this.sourceRuns.get(name) || Promise.resolve({});
  }

  /** A copy of a live version keeps who put it there; one not judged yet
   *  also when it was first made (app-trust.ts judges by that) */
  private copied(v: VersionRow): { role: string | null; who: string | null; made: string | null } {
    return { role: v.by_role ?? null, who: v.by_who ?? null, made: v.by_role ? null : v.made || JSON.stringify({ at: v.created_at }) };
  }

  /** Put the current preview live, right away (the AI decides; it asks the
   *  founder first for big changes). */
  promote(name: string, slug: string, seen?: string, by: PutBy = OWNER_PUT): Record<string, unknown> {
    if (this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    const a = this.app(name);
    if (!a) return { error: `No app named "${name}". Deploy it first with deployApp.` };
    if (a.disabled_at) return { error: `${offLine(a)}, so it can't go live.` };
    const v = this.version(a.preview_version);
    if (!v) return { error: "This app has no preview. Deploy it first with deployApp." };
    if (seen !== undefined && v.id !== seen) return { error: "The preview changed since you opened it. Look at it again." };
    const liveUrl = this.address(name, slug, "production");
    const live = this.version(a.production_version);
    if (live && (live.source_version || live.id) === v.id) {
      // Live already, put there by a member (or judged so): an admin's or
      // the owner's promote vouches for it now, and it gets its secrets
      const vouched = this.memberOf(live, by);
      if (trustedRole(by.role) && !trustedRole(live.by_role)) {
        this.sql.exec("UPDATE app_version SET by_role = ?, by_who = ? WHERE id = ?", by.role, by.who ?? null, live.id);
        this.recordsChanged();
      }
      return { live: true, alreadyLive: true, liveUrl, ...this.withheldNote(this.version(live.id)!, by, vouched) };
    }
    // A preview deployed before its secrets existed (deploy's secretsMissing):
    // live only with all of them (the owner's account secrets as last read:
    // the callers read them first)
    const wanted = this.secretsOf(v);
    if (wanted.length) {
      const got = resolveSecrets(this.sql, this.accountCache?.state || null, name, wanted);
      const missing = wanted.filter((n) => !got.has(n));
      if (missing.length) {
        return {
          error: `${this.settingsName(v)} lists secrets that don't exist yet: ${missing.join(", ")}. The app can't go live without them: ask the founder with uploadSecretLink {"name": "${missing[0]}"} (never in chat), or hand them over from the old worker with the move kit, then promoteApp again.`
        };
      }
    }
    // A member's version that would publish files (turns "source" on, or
    // adds to its public repo): only once an admin or the owner deployed it
    const adds = v.by_role === "member" ? this.sourceAdds(v, live) : null;
    if (adds) {
      const shown = adds.slice(0, 10).join(", ") + (adds.length > 10 ? `, and ${adds.length - 10} more` : "");
      return {
        error: `This version would publish ${adds.length} file${adds.length === 1 ? "" : "s"} in the app's public source repo ("source": "public"): ${shown}. ${v.by_who || "A member"} deployed it as a member, and a member's deploy can't make files public: an admin or the owner deploys it (deployApp, the same folder), then promoteApp.`
      };
    }
    // The pages before (makeLive may prune that version's files)
    const before = live ? this.pagesOf(live) : null;
    // Missing pages people got that its redirects now send on
    const redirected = this.redirectedMissing(name, v, live);
    const vouched = this.memberOf(v, by);
    // The company's first app live: the skills that come next (mcp-stage.ts)
    const first = !live && ![...this.sql.exec("SELECT 1 FROM app WHERE production_version IS NOT NULL LIMIT 1")].length;
    const at = this.makeLive(name, v, by);
    const crons = this.cronViews(this.app(name)!);
    const now = this.pagesOf(v);
    const seo = seoSummary(now.pages.map((p) => ({ file: p.file, html: p.content })));
    // Its own domain isn't live yet: not on this address (the pages may
    // still be served under that domain elsewhere); once the domain is
    // live, there (ownDomainLive)
    const waiting = this.ownDomainWaiting(name, liveUrl);
    const sent = waiting ? 0 : this.indexNowLater(liveUrl, changedPaths({ kind: v.kind, ...now }, before), name);
    const speed = this.pageSpeedLater(name, liveUrl);
    return {
      live: true,
      liveUrl,
      liveSince: at,
      ...(crons.length ? { crons: crons.map((c) => ({ name: c.name, schedule: c.schedule, nextRunAt: c.nextRunAt })) } : {}),
      ...(seo.length ? { seo } : {}),
      ...(redirected.length ? { redirected: wrapUntrusted("missing pages people asked for (paths from visitors), each with the redirect that covers it", redirected.join("\n")), redirectedNote: `Pages people got a 404 for (getAnalytics missingPages, ${REDIRECT_REPORT_DAYS} days) that go on now.` } : {}),
      ...(sent ? { indexNow: `${sent} changed page${sent === 1 ? "" : "s"} offered to Bing and other IndexNow search engines` } : {}),
      ...(waiting ? { indexNow: `not sent: search engines hear of its pages on ${waiting} once that domain is live` } : {}),
      ...this.pageSpeedShown(name, speed),
      ...this.withheldNote(this.version(this.app(name)!.production_version)!, by, vouched),
      note: `It is live now. Tell the founder what changed${seo.length ? " (seo: what pages miss for search results and link previews; worth a small fix)" : ""}; promoteApp with back: true brings the previous version back if something is wrong.`,
      ...(first ? { nextSkills: FIRST_LIVE_SKILLS } : {})
    };
  }

  /** The live app's missing pages (404s people got, analytics.ts) that a
   *  version's redirects cover and `before`'s didn't: "/old (12) → /new". */
  private redirectedMissing(name: string, v: VersionRow | undefined, before: VersionRow | null | undefined): string[] {
    const rules = v ? this.configOf(v)?.redirects : undefined;
    if (!rules?.length) return [];
    const old = before ? this.configOf(before)?.redirects : undefined;
    const out: string[] = [];
    for (const p of notFoundPaths(this.sql, name, REDIRECT_REPORT_DAYS)) {
      const to = redirectLocation(rules, p.path);
      if (to && !redirectLocation(old, p.path)) out.push(`${p.path} (${p.n}) → ${to}`);
      if (out.length >= 10) break;
    }
    return out;
  }

  /** fetch for PageSpeed Insights (tests put a fake here) */
  pageSpeedFetch: typeof fetch = (...a) => fetch(...a);

  /** Measure the live home page on a phone with PageSpeed Insights
   *  (app-pagespeed.ts), in the background: never in promote's way, at most
   *  once a day per app, not without our Google key, not for an eval company
   *  or in wrangler dev. The latest result is kept (app_pagespeed). Returns
   *  the run, or null when none starts. */
  pageSpeedLater(name: string, liveUrl: string): Promise<void> | null {
    const env = this.o.env;
    const key = env?.GOOGLE_MAPS_KEY;
    if (!key || env.LOCAL_DEV === "1" || !/^https:\/\//.test(liveUrl)) return null;
    if (!reserveDailyCount(this.sql, `pagespeed:${name}`, 1)) return null;
    const doFetch = this.pageSpeedFetch;
    const p = (async () => {
      if (await this.o.evalCompany?.()) return;
      // A company that holds customer data: Google's APIs only with a DPA (subprocessors.ts)
      if (await requireDpa(env.DB, await this.o.companyId(), "google-apis")) return;
      const r = await (await late()).runPageSpeed(key, new URL("/", liveUrl).toString(), doFetch);
      if (r) this.sql.exec("INSERT INTO app_pagespeed (app, at, result) VALUES (?, ?, ?) ON CONFLICT(app) DO UPDATE SET at = excluded.at, result = excluded.result", name, r.measured, JSON.stringify(r));
    })().catch((e) => console.error("apps: pagespeed failed", String((e as Error)?.name || "Error")));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
    return p;
  }

  /** The latest PageSpeed result of an app's live home page, or null. */
  pageSpeedOf(name: string): Record<string, unknown> | null {
    try {
      const row = [...this.sql.exec("SELECT result FROM app_pagespeed WHERE app = ?", name)][0] as { result: string } | undefined;
      return row ? JSON.parse(row.result) : null;
    } catch {
      return null;
    }
  }

  /** What testApp and promoteApp say of the live home page's speed. */
  private pageSpeedShown(name: string, running?: Promise<void> | null): Record<string, unknown> {
    const last = this.pageSpeedOf(name);
    if (last) return { pageSpeed: { ...last, note: "The live home page on a phone (PageSpeed Insights), at most once a day after promoteApp. Score 90+ is good; fixFirst: what would help most." } };
    return running ? { pageSpeed: "Measuring the live home page on a phone (PageSpeed Insights): the next testApp, promoteApp or getAnalytics shows it." } : {};
  }

  /** A version's HTML pages with their content, and its "sitemap" paths
   *  (app-seo.ts): what promote checks and tells search engines about. */
  private pagesOf(v: VersionRow): { pages: { path: string; file: string; content: string }[]; sitemap: string[] } {
    const meta = this.metaOf(v);
    const pages = htmlPages({ ...meta, assets: this.configOf(v)?.assets }).slice(0, 200);
    return {
      pages: pages.map((p) => ({ ...p, content: this.file(v, p.file)?.content || "" })),
      sitemap: this.sitemapOf(v)
    };
  }

  /** Tell IndexNow (Bing, Yandex, ...) about pages of a live app that
   *  changed, in the background: never in promote's way, only on the app's
   *  live address (its own domain or its host on the apps domain), not for
   *  an eval company or in wrangler dev, at most INDEXNOW.daily
   *  times a day per company. Returns how many pages it offers. */
  /** The app's own domain when it isn't the live address yet (pending), or null. */
  private ownDomainWaiting(name: string, liveUrl: string): string | null {
    const host = this.hostsCache[name];
    if (!host) return null;
    try {
      return new URL(liveUrl).hostname === host ? null : host;
    } catch {
      return null;
    }
  }

  /** The app's own domain just went live (domain-setup.ts): its live
   *  pages offered to IndexNow there, as promote does. Returns how many. */
  async ownDomainLive(name: string): Promise<number> {
    await this.ownDomains(true);
    const a = this.app(name);
    const v = a && this.version(a.production_version);
    const host = this.knownOwnDomains()[name]?.production;
    if (!a || !v || !host) return 0;
    const now = this.pagesOf(v);
    return this.indexNowLater(`https://${host}`, changedPaths({ kind: v.kind, ...now }, null), name);
  }

  private indexNowLater(liveUrl: string, paths: string[], app?: string): number {
    const env = this.o.env;
    const send = this.o.indexNow;
    if (!send || !paths.length || !env || env.LOCAL_DEV === "1" || !/^https:\/\//.test(liveUrl)) return 0;
    if (dailyCount(this.sql, "indexnow") >= INDEXNOW.daily) return 0;
    const origin = new URL(liveUrl).origin;
    const p = (async () => {
      if (await this.o.evalCompany?.()) return;
      const companyId = await this.o.companyId();
      // An own main address that isn't this address (yet): not here
      if (app && env.DB) {
        const own = await env.DB.prepare("SELECT hostname FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = 'production' AND added_by IS NULL ORDER BY COALESCE(is_primary, 0) DESC, created_at, hostname LIMIT 1")
          .bind(companyId, app)
          .first<{ hostname: string }>()
          .catch(() => null);
        if (own?.hostname && own.hostname !== new URL(origin).hostname) return;
      }
      if (!reserveDailyCount(this.sql, "indexnow", INDEXNOW.daily)) return;
      await send({ origin, key: await indexNowKey(companyId, env.BETTER_AUTH_SECRET || ""), urls: paths });
    })().catch((e) => console.error("apps: indexnow failed", String(e).slice(0, 200)));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
    return paths.length;
  }

  /** Put the live version before the current one back (immediately: it was
   *  live before). The AI (rollbackApp) and the founder (dashboard) use it. */
  rollback(name: string, slug: string): Record<string, unknown> {
    if (this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    const a = this.app(name);
    if (!a) return { error: noApp(name) };
    const cur = this.version(a.production_version);
    if (!cur) return { error: "This app isn't live, so there is nothing to roll back." };
    const prev = this.previousLive(name, cur);
    if (!prev) return { error: "There is no earlier live version to go back to." };
    this.sql.exec("UPDATE app SET production_version = ? WHERE name = ?", prev.id, name);
    this.sourceMark(name, prev.id, prev, true);
    this.invalidateSignups(name);
    this.syncCrons(name);
    this.syncStripeKeysLater(name);
    this.changed();
    this.near.changed({ app: name, env: "production" });
    // The source repo follows the version now live ("source" on or off)
    this.sourceLater(name);
    return {
      name,
      liveUrl: this.address(name, slug, "production"),
      live: { id: prev.id, created_at: prev.created_at },
      replaced: { id: cur.id, created_at: cur.created_at },
      ...this.withheldNote(prev, OWNER_PUT),
      note: "The previous live version is back. Its database is the same live database (data isn't rolled back). Tell the founder what you did and why."
    };
  }

  /** The live version before `cur` (what rollback puts back). */
  private previousLive(name: string, cur: VersionRow): VersionRow | undefined {
    return [...this.sql.exec("SELECT * FROM app_version WHERE app = ? AND env = 'production' AND created_at < ? ORDER BY created_at DESC LIMIT 1", name, cur.created_at)][0] as VersionRow | undefined;
  }

  /** deleteApp: the app goes to the trash (trash.ts), no card. It stops
   *  serving at once (no row in app: visitors, crons and the edge find
   *  nothing; running code is stopped); everything it has stays until
   *  purgeTrashedApp. Returns what the AI tells the founder: an active custom
   *  domain or live payments are named. */
  async deleteApp(name: string, slug: string, by = "ai"): Promise<Record<string, unknown>> {
    if (this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    const a = this.app(name);
    if (!a) {
      const t = validAppName(name) ? inTrash(this.sql, "app", name) : undefined;
      return { error: t ? `${name} is already in the trash (id ${t.id}).` : noApp(name) };
    }
    // Callers' unused Open Access credit: refunded first (their money)
    const credit = await this.openCreditBlock(a);
    if (credit) return { error: credit };
    // What stops with it (asked before it goes; a failed check doesn't stop the delete)
    const warnings = await this.deleteWarnings(a).catch(() => [] as string[]);
    // It may have changed while that was checked
    const now = this.app(name);
    if (!now || now.created_at !== a.created_at) return { error: `${name} changed meanwhile; try again.` };
    const liveUrl = now.production_version ? this.address(name, slug, "production") : null;
    this.takeOut(now);
    const item = addTrash(this.sql, { kind: "app", name, data: { row: now, liveUrl }, by });
    // Its source repo goes private (app-provenance.ts)
    let sourceRepo: string | undefined;
    try {
      sourceRepo = ([...this.sql.exec("SELECT name FROM repo WHERE source_app = ? AND public = 1", name)][0] as any)?.name;
    } catch {}
    this.sourceLater(name);
    const trashed: Trashed[] = [{ id: item.id, line: item.line }];
    return {
      deleted: name,
      trashId: item.id,
      trashed,
      restoreUntil: item.purgeAt,
      ...(warnings.length ? { warnings } : {}),
      ...(sourceRepo ? { provenance: `Its public source repo ${sourceRepo} is private now (App Provenance); restoring the app makes it public again.` } : {}),
      note:
        `${name} is offline now and in the trash until ${item.purgeAt.slice(0, 10)}: its code, data and files are kept, and restoreFromTrash {id: "${item.id}"} brings it back as it was. ` +
        `After ${TRASH_DAYS} days it is deleted for good. Tell the founder in one line${warnings.length ? ", and tell them what the warnings say" : ""}.`
    };
  }

  /** An app with "open" (now or before) whose callers have unused credit:
   *  what the founder refunds first (app-open-pages.ts openCreditLeft).
   *  A check that fails refuses too: it is the callers' money. */
  private async openCreditBlock(a: AppRow): Promise<string | null> {
    const env = this.o.env;
    if (!env?.DB || !env.APP_OPEN) return null;
    try {
      return (await (await late()).openCreditLeft(env, await this.o.companyId(), a.facet_key || a.name))?.text ?? null;
    } catch (e) {
      return `The app's callers' prepaid credit couldn't be checked (${String((e as Error)?.message || e).slice(0, 120)}); try again in a minute.`;
    }
  }

  /** What stops when this app goes, for the founder: a live custom domain,
   *  live payments. */
  private async deleteWarnings(a: AppRow): Promise<string[]> {
    const out: string[] = [];
    const db = this.o.env?.DB;
    if (!db) return out;
    const companyId = await this.o.companyId();
    const domains =
      (
        await db
          .prepare("SELECT hostname, env, status, added_by FROM custom_domain WHERE company_id = ? AND app_name = ? ORDER BY added_by IS NOT NULL, hostname LIMIT 200")
          .bind(companyId, a.name)
          .all<{ hostname: string; env: string; status: string | null; added_by: string | null }>()
      ).results || [];
    const users = domains.filter((d) => d.added_by).length;
    if (users) out.push(`Its users' own domains (${users}${users >= 200 ? " or more" : ""}, added by the app) show nothing now. They stay while the app is in the trash: restoring brings them back; after ${TRASH_DAYS} days they are removed.`);
    for (const d of domains) {
      if (d.status !== "active" || d.added_by) continue;
      out.push(
        `Its custom domain ${d.hostname} (${d.env}) was live and now shows nothing. It stays connected to ${a.name} while the app is in the trash: restoring brings it back; after ${TRASH_DAYS} days the domain is released.`
      );
    }
    const v = this.version(a.production_version);
    if (v && this.stripeOf(v)) {
      const live = await getAccount(db, companyId, "live").catch(() => null);
      if (live?.charges_enabled) {
        out.push("It took live payments: its checkout and payment webhooks stopped, so customers can't pay through it now. Restoring brings payments back.");
      }
    }
    return out;
  }

  /** Why the plan has no place for another app, or null. instead: what to do. */
  private appsFull(tier: Tier, instead: string) {
    const max = tier === "paid" ? MAX_APPS_PAID : MAX_APPS_FREE;
    const names = ([...this.sql.exec("SELECT name FROM app ORDER BY created_at")] as any[]).map((r) => r.name);
    if (names.length < max) return null;
    const error = `This plan allows ${max} apps (existing: ${names.join(", ")}). ${instead}${tier === "paid" ? "" : `, or add a card with auto-recharge (up to ${MAX_APPS_PAID} apps)`}.`;
    return tier === "paid" ? { error } : { error, ...paywall("more_apps") };
  }

  /** Set an app aside for the trash: its row goes (the record, the edge and
   *  crons find nothing), running code stops, its payment keys are revoked
   *  (made again when it serves after a restore). Its data stays.
   *  Synchronous, except for stopping its objects (in the background). */
  private takeOut(a: AppRow) {
    const name = a.name;
    this.flushLogs();
    this.stopCronRuns("The app was deleted.", [a]);
    this.sql.exec("DELETE FROM app WHERE name = ?", name);
    // Its schedule (rebuilt from the live version by a restore)
    this.sql.exec("DELETE FROM app_cron WHERE app = ?", name);
    this.o.onCronsChanged?.();
    this.abortHosts(a);
    // Its storage stays counted while it is in the trash (it is still
    // stored); the purge ends it
    this.invalidateSignups(name);
    this.syncStripeKeysLater(name);
    this.closeCards(this.waitingCards(name), "The app was deleted.");
    this.changed();
  }

  /** Stop every object of an app on its AppHost (open sockets close; data
   *  stays), in the background. */
  private abortHosts(a: AppRow) {
    this.sweepLater(a, "stop");
  }

  /** restoreFromTrash for an app: its row comes back as it was (the same
   *  incarnation, so its AppHosts take it as theirs), its crons start at
   *  their next time. */
  async restoreTrashedApp(
    data: Record<string, any>,
    slug: string,
    trashId?: string
  ): Promise<{ restored: string; [k: string]: unknown } | { error: string; keep?: boolean }> {
    const row = data?.row as AppRow | undefined;
    if (!row || typeof row.name !== "string" || !validAppName(row.name)) return { error: "This trash entry has no app." };
    const name = row.name;
    if (this.app(name)) return { error: `An app named "${name}" exists again; it can't be restored next to it. Delete or rename that one first.`, keep: true };
    const tier = await this.tier();
    // Its custom domains (only released by the purge, unless the founder
    // removed one meanwhile)
    let domains: string[] = [];
    // ... and how many it added for its own users (app-user-domains.ts)
    let users = 0;
    try {
      const db = this.o.env?.DB;
      if (db) {
        const companyId = await this.o.companyId();
        domains = ((await db.prepare("SELECT hostname FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by IS NULL").bind(companyId, name).all<{ hostname: string }>()).results || []).map((d) => d.hostname);
        users = Number((await db.prepare("SELECT COUNT(*) AS n FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by = 'app'").bind(companyId, name).first<{ n: number }>())?.n) || 0;
      }
    } catch {}
    // Its address (an own domain, when it has one)
    await this.ownDomains().catch(() => ({}));
    // From here on no await: the app row comes back and the trash row goes
    // in one step (one atomic write in the Durable Object)
    if (this.app(name)) return { error: `An app named "${name}" exists again; it can't be restored next to it. Delete or rename that one first.`, keep: true };
    const full = this.appsFull(tier, "Delete one first");
    if (full) return { ...full, keep: true };
    const have = new Set<string>(this.sql.exec("SELECT * FROM app LIMIT 0").columnNames || []);
    // Moved to another company (the move tool): it comes back turned off,
    // so it never runs (crons, email) next to the copy there
    const movedTo = typeof data?.movedTo === "string" ? data.movedTo : null;
    const back: Record<string, unknown> = movedTo ? { ...row, disabled_at: new Date().toISOString(), disabled_reason: `Moved to ${movedTo}; restored turned off`, disabled_by: "founder" } : { ...row };
    const cols = Object.keys(back).filter((c) => have.has(c));
    this.sql.exec(`INSERT INTO app (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => (back as any)[c] ?? null));
    if (trashId) this.sql.exec("DELETE FROM trash WHERE id = ? AND kind = 'app'", trashId);
    this.sql.exec("DELETE FROM app_object_sweep WHERE op = 'stop' AND app = ? AND incarnation = ?", name, row.created_at);
    // Its objects were left read-only by the move: they write again
    if (movedTo) await this.moveOut.unfreeze(row.name, row as any).catch((e) => console.error("restore: objects not unfrozen", String(e).slice(0, 200)));
    // The rest can't undo that, and a failure doesn't fail the restore
    for (const step of [() => this.syncCrons(name, { restart: true }), () => this.storageChanged(name), () => this.invalidateSignups(name), () => this.changed(), () => this.sourceLater(name)]) {
      try {
        step();
      } catch (e) {
        console.error("apps: after restore", String(e).slice(0, 200));
      }
    }
    const a = this.app(name)!;
    return {
      restored: `app ${name}`,
      ...(a.production_version ? { liveUrl: this.address(name, slug, "production") } : {}),
      ...(domains.length ? { domains } : {}),
      ...(users ? { usersDomains: users } : {}),
      note: movedTo
        ? `The copy from before its move to ${movedTo} is back, turned off (the app runs in ${movedTo}): setAppEnabled turns it on. Tell the founder.`
        : `It serves again as before, with its data and files${domains.length ? ` and its custom domain${domains.length === 1 ? "" : "s"} (${domains.join(", ")})` : ""}. Tell the founder.`
    };
  }

  /** The trash's purge of an app: everything it kept goes for good (its
   *  objects' data, facets, versions, logs, runs; then, outside this DO, its
   *  domains, payment keys and rules, files, analytics: onAppDeleted). */
  purgeTrashedApp(data: Record<string, any>, deletedAt?: string) {
    const row = data?.row as AppRow | undefined;
    if (!row || typeof row.name !== "string" || !validAppName(row.name)) return;
    const live = this.app(row.name);
    if (live) {
      // The same app is back (a restore left this row behind): nothing goes
      if (live.created_at === row.created_at) return;
      // Another app has the name: only the old incarnation's objects go,
      // nothing the new one has (versions, logs, files, domains)
      this.destroyHosts(row);
      this.openGone(row);
      return;
    }
    this.removeAppData(row, { before: deletedAt }); // (later ones are for the next app of the name)
    this.openGone(row);
    try {
      this.o.onAppDeleted?.(row.name, deletedAt);
    } catch (e) {
      console.error("apps: onAppDeleted failed", String(e).slice(0, 200));
    }
    this.changed();
  }

  /** A purged incarnation's Open Access objects (onOpenGone: they are
   *  wiped unless callers' credit came after the delete's check) */
  private openGone(row: AppRow) {
    try {
      this.o.onOpenGone?.(row.name, row.facet_key || row.name, row.created_at);
    } catch (e) {
      console.error("apps: onOpenGone failed", String(e).slice(0, 200));
    }
  }

  /** The trash's handler for apps (trash.ts). */
  trashHandler(slug: () => string | Promise<string>): TrashHandler {
    return {
      restore: async (row) => this.restoreTrashedApp(trashData(row), await slug(), row.id),
      purge: (row) => this.purgeTrashedApp(trashData(row), row.deleted_at)
    };
  }

  /** This incarnation of the app is in the trash (its objects' alarms wait). */
  private trashedIncarnation(name: string, incarnation: string): boolean {
    const t = inTrash(this.sql, "app", name);
    return !!t && trashData(t).row?.created_at === incarnation;
  }

  /** The founder-only card actions of apps (passed to decideCard). */
  cardActions(): CardActions {
    return {
      [APP_RESTORE_DB_ACTION]: (p) => this.restoreFromCard(p),
      [APP_SCRIPT_NO_UNDO_ACTION]: (p) => this.allowNoUndoFromCard(p),
      // A newsletter the founder approves goes out (newsletter.ts)
      ...this.newsletter.cardActions()
    };
  }

  /** Everything an app has in this DO and its AppHosts, for good (a purge
   *  from the trash, the company deleted, a move that failed). secrets:
   *  which of the name's are its own (forgetAppSecrets; default all). */
  private removeAppData(a: AppRow, secrets?: { before?: string; madeAt?: string }) {
    const name = a.name;
    this.recordsChanged();
    // Its Durable Objects (AppHosts) and their data go, in the background
    this.destroyHosts(a);
    this.sql.exec("DELETE FROM app_object WHERE app = ?", name);
    this.forgetObjectStats();
    this.sql.exec("DELETE FROM app_do_import WHERE app = ?", name);
    this.sql.exec("DELETE FROM app_import_failed WHERE job IN (SELECT id FROM app_import_job WHERE app = ?)", name);
    this.sql.exec("DELETE FROM app_import_page WHERE job IN (SELECT id FROM app_import_job WHERE app = ?)", name);
    this.sql.exec("DELETE FROM app_import_job WHERE app = ?", name);
    // Its own secrets (kept masked a while): a later app of the name never gets them
    forgetAppSecrets(this.sql, name, secrets);
    this.maskCache = null;
    try {
      this.usage.noteStorage("sqlite", name, 0);
    } catch {}
    // The old database copies kept after the move out of this DO
    // (sweepRetiredFacets would delete them later)
    for (const env of ["preview", "production"] as const) {
      try {
        this.state.facets?.delete(this.facetName(a, env));
      } catch (e) {
        console.error("apps: facet delete failed", String(e).slice(0, 200));
      }
    }
    this.sql.exec("DELETE FROM app_file WHERE version_id IN (SELECT id FROM app_version WHERE app = ?)", name);
    this.sql.exec("DELETE FROM app_version WHERE app = ?", name);
    this.sql.exec("DELETE FROM app WHERE name = ?", name);
    this.sql.exec("DELETE FROM app_script_run WHERE app = ?", name);
    // Its statements, and its source repo (private by now) an ordinary one:
    // a later app of the name starts afresh; a public one first goes private
    this.sql.exec("DELETE FROM app_source WHERE app = ?", name);
    try {
      this.sql.exec("UPDATE repo SET source_app = NULL WHERE source_app = ? AND public = 0", name);
    } catch {}
    this.sourceLater(name);
    // The sign-ups OpenPolsia saved for it (static-signups.ts)
    deleteStaticSignups(this.sql, name);
    // Its schedule and cron runs
    this.sql.exec("DELETE FROM app_cron WHERE app = ?", name);
    this.sql.exec("DELETE FROM app_cron_run WHERE app = ?", name);
    this.o.onCronsChanged?.();
    // Its logs go too (buffered lines first, so none are written afterwards)
    this.flushLogs();
    clearAppLogs(this.sql, name);
  }

  /** The facet key for a new app: its own name (stored as NULL), unless an
   *  app renamed away from that name (by the earlier website move) still
   *  uses it for its databases, also in the trash; then "_<name>" (app names
   *  can't start with "_"). */
  private freeFacetKey(name: string): string | null {
    const taken = [
      ...this.sql.exec("SELECT 1 FROM app WHERE facet_key = ?1 OR (name = ?1 AND facet_key IS NULL) UNION SELECT 1 FROM trash WHERE kind = 'app' AND json_extract(data, '$.row.facet_key') = ?1", name)
    ][0];
    return taken ? `_${name}` : null;
  }

  /** Admin kill switch: a turned-off app answers 503 on both addresses. */
  setDisabled(name: string, disabled: boolean, reason?: string, by: "openpolsia" | "founder" = "openpolsia"): Record<string, unknown> {
    if (by === "founder" && this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    const a = this.app(name);
    if (!a) return { error: noApp(name) };
    // The founder turns off and on only their own: an app OpenPolsia turned
    // off stays off until OpenPolsia turns it on (the admin kill switch)
    if (by === "founder") {
      if (a.disabled_at && a.disabled_by !== "founder") return { error: `${offLine(a)}. Only OpenPolsia can turn it back on: write to support.` };
      if (!!a.disabled_at === disabled) return { name, disabled, unchanged: true };
    }
    this.sql.exec(
      "UPDATE app SET disabled_at = ?, disabled_reason = ?, disabled_by = ? WHERE name = ?",
      disabled ? new Date().toISOString() : null,
      disabled ? String(reason || "").slice(0, 300) || null : null,
      disabled && by === "founder" ? "founder" : null,
      name
    );
    if (!disabled && a.disabled_at) {
      // Back on: its crons start at their next time (no catch-up of the
      // runs missed while it was off)
      this.syncCrons(name, { restart: true });
    }
    if (disabled && !a.disabled_at) this.stopCronRuns("The app was turned off.", [a]);
    // Turned off: its payment keys stop working (made again once it is on)
    this.syncStripeKeysLater(name);
    this.changed();
    return { name, disabled };
  }

  /** Payment keys of an app environment that no longer asks for "stripe"
   *  (or a turned-off app) are revoked. */
  async syncStripeKeys(name: string): Promise<void> {
    const a = this.app(name);
    const drop: string[] = [];
    for (const env of ["preview", "production"] as const) {
      const v = a && !a.disabled_at ? this.version(env === "preview" ? a.preview_version : a.production_version) : undefined;
      if (!(v && this.stripeOf(v)) && this.stripe.tag(appHolder(name, env))) drop.push(appHolder(name, env));
    }
    if (drop.length) await this.stripe.revoke(drop);
  }

  /** syncStripeKeys from a synchronous step (in the background). */
  private syncStripeKeysLater(name: string) {
    this.syncStripeKeys(name).catch((e) => console.error("apps: payment keys not revoked", String(e).slice(0, 200)));
  }

  /** Keep the newest versions (and every version a kept one needs). */
  private prune(name: string) {
    const a = this.app(name);
    if (!a) return;
    const prod = [...this.sql.exec("SELECT id, source_version FROM app_version WHERE app = ? AND env = 'production' ORDER BY created_at DESC", name)] as any[];
    const keepProd = new Set<string>(prod.slice(0, KEEP_PRODUCTION_VERSIONS).map((r) => r.id));
    if (a.production_version) keepProd.add(a.production_version);
    for (const r of prod) if (!keepProd.has(r.id)) this.sql.exec("DELETE FROM app_version WHERE id = ?", r.id);
    const keepPrev = new Set<string>();
    for (const r of prod) if (keepProd.has(r.id) && r.source_version) keepPrev.add(r.source_version);
    const prev = [...this.sql.exec("SELECT id FROM app_version WHERE app = ? AND env = 'preview' ORDER BY created_at DESC", name)] as any[];
    prev.slice(0, KEEP_PREVIEW_VERSIONS).forEach((r) => keepPrev.add(r.id));
    if (a.preview_version) keepPrev.add(a.preview_version);
    for (const r of prev) {
      if (keepPrev.has(r.id)) continue;
      this.sql.exec("DELETE FROM app_file WHERE version_id = ?", r.id);
      this.sql.exec("DELETE FROM app_version WHERE id = ?", r.id);
    }
  }

  /** The company goes to the trash (company-do.ts trashOn): what runs
   *  stops, its data stays. The regions forget its apps. */
  toTrash(now = Date.now()) {
    this.usage.integrate(now);
    this.stopCronRuns("The company was deleted.");
    for (const a of [...this.sql.exec("SELECT * FROM app")] as AppRow[]) this.abortHosts(a);
    this.recordsChanged();
  }

  /** ... and back (trashOff): crons start at their next time, and the days
   *  in the trash aren't counted as storage. */
  fromTrash(now = Date.now()) {
    this.sql.exec("DELETE FROM app_object_sweep WHERE op = 'stop' AND EXISTS (SELECT 1 FROM app a WHERE a.name = app_object_sweep.app AND a.created_at = incarnation)");
    this.usage.skipStorage(now);
    for (const { name } of [...this.sql.exec("SELECT name FROM app")] as { name: string }[]) {
      this.syncCrons(name, { restart: true }, now);
      this.invalidateSignups(name);
    }
    this.recordsChanged();
  }

  /** The company was deleted (destroyAll) while this instance lives on: a
   *  report it was still handling is dropped, its tables are gone. */
  private deleted = false;

  /** Company deleted: drop every app database and all app data. */
  destroyAll() {
    this.recordsChanged();
    this.near.destroy();
    this.stopCronRuns("The company was deleted.");
    for (const a of [...this.sql.exec("SELECT * FROM app")] as AppRow[]) this.removeAppData(a);
    this.sql.exec("DELETE FROM app_file");
    this.sql.exec("DELETE FROM app_version");
    this.sql.exec("DELETE FROM app");
    // What still waits in memory is dropped, not written
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    this.dropWaiting();
    clearAppLogs(this.sql);
    this.sql.exec("DELETE FROM app_script_run");
    this.sql.exec("DELETE FROM app_cron");
    this.sql.exec("DELETE FROM app_cron_run");
    this.sql.exec("DELETE FROM app_object");
    this.forgetObjectStats();
    this.sql.exec("DELETE FROM app_do_import");
    this.sql.exec("DELETE FROM app_import_failed");
    this.sql.exec("DELETE FROM app_import_page");
    this.sql.exec("DELETE FROM app_import_job");
    this.sql.exec("DELETE FROM app_db_move");
    this.mail.destroy();
    this.newsletter.destroy();
    // Last: if anything above throws, the company lives on and still counts
    this.deleted = true;
  }

  // ----- Serving (app-serve.ts) -----
  //
  // Visitors are served at the edge (app-edge.ts): the edge asks this DO
  // for the record of an app environment (edgeRecord, again every few
  // seconds with its stamp), for a worker's code on a cold load (edgeCode)
  // and for files it hasn't cached (edgeFile), and reports what it counted
  // and captured in batches (edgeReport). A class App's requests go from the
  // edge to its AppHost (app-host.ts), which asks here for code
  // (appHostCode) and to register objects (registerObject). The AI's own
  // requests, testApp and webhook deliveries are served here (serve,
  // serveForCompany), with class App on its AppHost too. /app-serve
  // (serveFromWorker) served other companies' AI; nothing calls it since
  // the AI is gone (research/mcp-only.md lists it).

  /** Per version (versions never change): its file paths, server modules
   *  and exported classes. Keyed by where the files are (filesId). */
  /** Every file path of a version, built modules included. */
  private versionPaths(v: VersionRow): string[] {
    return ([...this.sql.exec("SELECT path FROM app_file WHERE version_id = ?", v.source_version || v.id)] as { path: string }[]).map((r) => r.path);
  }

  /** The build of a version whose sources are exactly `files` (deploy
   *  reuses it), or null. */
  private async sameBuild(versionId: string | null, files: { path: string; content: string }[]): Promise<Awaited<ReturnType<typeof buildApp>> | null> {
    const v = this.version(versionId);
    if (!v || v.kind !== "worker") return null;
    const filesId = v.source_version || v.id;
    if (![...this.sql.exec("SELECT 1 FROM app_file WHERE version_id = ? AND path = ?", filesId, ENTRY_MODULE)].length) return null;
    const rows = ([...this.sql.exec("SELECT path, content FROM app_file WHERE version_id = ?", filesId)] as { path: string; content: string }[]).sort((a, b) => (a.path < b.path ? -1 : 1));
    const src = rows.filter((r) => !r.path.startsWith(BUILD_DIR));
    if ((await hashFiles(src)) !== (await hashFiles(files))) return null;
    const modules = rows.filter((r) => r.path.startsWith(BUILD_DIR));
    return {
      built: true,
      modules,
      entrySource: modules.find((m) => m.path === ENTRY_MODULE)?.content || "",
      appModules: modules.filter((m) => !m.path.startsWith(BUILD_DIR + "npm/")),
      typescript: 0,
      packages: [],
      npmModules: 0,
      npmBytes: 0,
      notes: []
    };
  }

  private versionMeta = new Map<string, { files: string[]; serverModules: string[]; classes: string[]; entry: string }>();

  /** What a version's wrangler config and openpolsia.json add (app-config.ts),
   *  stored at deploy; null for a version deployed before. */
  private configOf(v: VersionRow): AppConfig | null {
    return storedConfig(v.config);
  }

  /** A class App whose visitors' requests go to the default export
   *  ("entry": "default", app-config.ts): its sandbox has that export too,
   *  and only internal operations (scripts, queries, restores) go to App
   *  "main"; crons try the default export first (cronTarget). */
  private entryDefault(v: VersionRow): boolean {
    return v.kind === "worker" && !!v.has_app_class && this.configOf(v)?.entry === "default";
  }

  private metaOf(v: VersionRow): { files: string[]; serverModules: string[]; classes: string[]; entry: string } {
    const filesId = v.source_version || v.id;
    let m = this.versionMeta.get(filesId);
    if (!m) {
      // The modules of npm packages (app-build.ts) aren't read here
      const rows = [...this.sql.exec(
        "SELECT path, CASE WHEN (path LIKE '%.js' OR path LIKE '%.mjs') AND substr(path, 1, 17) != '__openpolsia/npm/' THEN content END AS content FROM app_file WHERE version_id = ? ORDER BY path",
        filesId
      )] as { path: string; content: string | null }[];
      // The entry: index.js, or the built one (TypeScript, npm imports)
      const entry = rows.some((r) => r.path === ENTRY_MODULE) ? ENTRY_MODULE : "index.js";
      const index = rows.find((r) => r.path === entry)?.content || "";
      const config = this.configOf(v);
      const files = rows.filter((r) => !r.path.startsWith(BUILD_DIR));
      m = {
        entry,
        // The built modules aren't files of the app (never served)
        files: files.map((r) => r.path),
        // With an assets folder: every file but its files (app-config.ts)
        serverModules: config?.assets
          ? files.filter((r) => !isPublicAsset(r.path, config, isPrivateFile)).map((r) => r.path)
          : files.filter((r) => isServerModule(r.path, r.content || "")).map((r) => r.path),
        // A worker's exported classes: its Durable Object classes (App
        // first when it has one), env.OBJECTS; and the classes its
        // wrangler config binds (app-config.ts)
        // (and KV namespaces', D1 databases' and queues' own classes, app-runtime.ts)
        classes: v.kind === "worker" ? [...new Set([...exportedClasses(index), ...Object.values(config?.objects || {}), ...(config?.kv?.length ? [KV_CLASS] : []), ...(config?.d1?.length ? [D1_CLASS] : []), ...(config?.queues ? [QUEUE_CLASS] : [])])].filter((c) => c !== "Main").sort() : []
      };
      if (this.versionMeta.size >= 100) this.versionMeta.clear();
      this.versionMeta.set(filesId, m);
    }
    return m;
  }

  /** The content of one file of a version (by where its files are). The
   *  settings file is never handed out. */
  private fileContent(filesId: string, path: string): string | null {
    if (isPrivateFile(path)) return null;
    const row = [...this.sql.exec("SELECT content FROM app_file WHERE version_id = ? AND path = ?", filesId, path)][0] as { content: string } | undefined;
    return row ? row.content : null;
  }

  // ----- Runtimes (runtimes/index.ts; the rules: app-runtime.ts) -----

  private get runtimes(): RuntimeRegistry {
    return this.o.runtimes || RUNTIMES;
  }

  /** The runtime a version runs on: the one it was deployed with, or the
   *  current one when that is insecure, retired or unknown. */
  private runtimeOf(v: Pick<VersionRow, "runtime">) {
    return runtimeFor(this.runtimes, v.runtime);
  }

  private runtimesSettled = false;

  /** Versions on an insecure, retired or unknown runtime are moved to the
   *  current one in the table (they run on it already: runtimeOf), with a
   *  log line: one for all retired runtimes (expected), one per insecure or
   *  unknown one. Once per instance (record), and for the admin's count.
   *  Returns the versions per runtime, and how many moved. */
  async settleRuntimes(): Promise<{ runtimes: Record<string, number>; moved: Record<string, number> }> {
    const companyId = await this.o.companyId();
    const reg = this.runtimes;
    const runtimes: Record<string, number> = {};
    const moved: Record<string, number> = {};
    const retired: string[] = [];
    for (const r of [...this.sql.exec("SELECT runtime, COUNT(*) AS n FROM app_version GROUP BY runtime")] as { runtime: string | null; n: number }[]) {
      const rt = runtimeFor(reg, r.runtime);
      const n = Number(r.n) || 0;
      runtimes[rt.id] = (runtimes[rt.id] || 0) + n;
      if (!rt.moved) continue;
      if (r.runtime === null) this.sql.exec("UPDATE app_version SET runtime = ? WHERE runtime IS NULL", rt.id);
      else this.sql.exec("UPDATE app_version SET runtime = ? WHERE runtime = ?", rt.id, r.runtime);
      moved[rt.from!] = (moved[rt.from!] || 0) + n;
      if (rt.moved === "insecure") console.warn(`apps: runtime ${rt.from} is insecure (${reg.insecure[rt.from!]}): ${n} versions of company ${companyId} moved to ${rt.id}`);
      else if (rt.moved === "retired") retired.push(`${n} on ${rt.from}`);
      else console.error(`apps: runtime ${rt.from} isn't known here: ${n} versions of company ${companyId} moved to ${rt.id}`);
    }
    if (retired.length) console.log(`apps: company ${companyId}: versions on retired runtimes moved to ${reg.current}: ${retired.join(", ")}`);
    this.runtimesSettled = true;
    return { runtimes, moved };
  }

  /** GET paths of a worker version (one environment), as testApp sends
   *  them: status and the error, if any. upgradeRuntime's check. */
  private async runtimeCheck(a: AppRow, env: AppEnv, v: VersionRow, paths: string[]): Promise<{ path: string; status: number; error?: string }[]> {
    const out: { path: string; status: number; error?: string }[] = [];
    const mask = await this.masker();
    for (const path of paths) {
      try {
        const res = await this.runWorker(a, env, v, new Request(`https://${a.name}.openpolsia.internal${path}`), undefined, undefined, "runtime check: ");
        await res.body?.cancel().catch(() => {});
        out.push({ path, status: res.status });
      } catch (e) {
        // The app threw (runCaptured), or its sandbox didn't load
        out.push({ path, status: 0, error: mask(String((e as Error)?.message || e)).slice(0, 200) });
      }
    }
    return out;
  }

  /** upgradeRuntime's check of the preview: its paths (GET) on the runtime
   *  `from` (a stored value), then on the current one. It is left on the
   *  current one when every path answers the same status, else on what it
   *  had before. */
  private async checkPreviewRuntime(a: AppRow, prev: VersionRow, from: string | null, paths: string[]): Promise<{ ok: true; after: unknown[] } | { error: string; before: unknown[]; after: unknown[] }> {
    const cur = this.runtimes.current;
    const had = prev.runtime ?? null;
    const set = (runtime: string | null) => {
      this.sql.exec("UPDATE app_version SET runtime = ? WHERE id = ?", runtime, prev.id);
      this.changed();
      return this.version(prev.id)!;
    };
    const fromId = runtimeFor(this.runtimes, from).id;
    const before = await this.runtimeCheck(a, "preview", had === from ? prev : set(from), paths);
    // Synchronous from the re-read to the move: the preview it checked
    const still = this.app(a.name);
    if (!still || still.preview_version !== prev.id) {
      set(had);
      return { error: `${a.name} changed while its runtime was checked; try again.`, before, after: [] };
    }
    const after = await this.runtimeCheck(a, "preview", set(cur), paths);
    const failed = after.filter((r, i) => r.status !== before[i].status || (r.error && !before[i].error));
    if (failed.length) {
      set(had);
      // (paths and statuses: an app's error text stays out of the platform's log)
      console.warn(`apps: runtime check of ${a.name} from ${fromId} to ${cur} failed: ${JSON.stringify(failed.map((r) => ({ path: r.path, status: r.status, ...(r.error ? { error: errorKind(r.error) } : {}) }))).slice(0, 300)}`);
      return { error: `On ${cur} the preview answers differently than on ${fromId}, so ${a.name} stays as it was.`, before, after };
    }
    return { ok: true, after };
  }

  /** Move an app to the current runtime (admin, opadmin.sh runtime-upgrade).
   *  The preview: its paths (GET, default "/") run on its runtime and then
   *  on the current one, and it moves only when every path answers the
   *  same status (else it stays). The live version: when it is that
   *  preview's, the checked preview goes live again (a new live version on
   *  the current runtime: rollbackApp goes back); a preview already on the
   *  current runtime (a rollback since) is checked again from live's
   *  runtime first. When live has other files than the preview, only with
   *  force. force: no check (a security fix). Static apps run no code:
   *  they just move. A turned-off app isn't moved. */
  async upgradeRuntime(name: string, opts: { force?: boolean; paths?: string[] } = {}): Promise<Record<string, unknown>> {
    if (this.moveOut.isMoving(name)) return { error: MOVING_ERROR(name) };
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a) return { error: noApp(name) };
    if (a.disabled_at) return { error: `${offLine(a)}, so its runtime isn't moved.` };
    const cur = this.runtimes.current;
    const paths = [...new Set((opts.paths?.length ? opts.paths : ["/"]).filter((p) => typeof p === "string" && p.startsWith("/") && p.length <= 500))].slice(0, 10);
    if (!paths.length) return { error: 'paths are paths of the app, e.g. ["/", "/api/health"].' };
    const out: Record<string, unknown> = { name, runtime: cur };
    let prev = this.version(a.preview_version);
    // The preview was checked (or moved by force) in this call
    let checked = false;
    if (prev && this.runtimeOf(prev).id !== cur) {
      const from = this.runtimeOf(prev).id;
      if (!opts.force && prev.kind === "worker") {
        const r = await this.checkPreviewRuntime(a, prev, prev.runtime ?? null, paths);
        if ("error" in r) return r;
        out.check = r.after;
      } else {
        this.sql.exec("UPDATE app_version SET runtime = ? WHERE id = ?", cur, prev.id);
        this.changed();
      }
      checked = true;
      prev = this.version(prev.id)!;
      out.preview = { from, to: cur };
    }
    const live = this.version(this.app(name)?.production_version ?? null);
    if (live && this.runtimeOf(live).id !== cur) {
      const from = this.runtimeOf(live).id;
      if (prev && live.source_version === prev.id) {
        // A preview already on the current runtime (an earlier upgrade or
        // deploy, then a rollback): checked again, from live's runtime
        if (!checked && !opts.force && prev.kind === "worker") {
          const r = await this.checkPreviewRuntime(a, prev, live.runtime ?? null, paths);
          if ("error" in r) return { ...r, error: `${r.error} Live stays on ${from}.` };
          out.check = r.after;
          prev = this.version(prev.id)!;
        }
        // (re-read: the checks awaited)
        const now = this.app(name);
        if (!now || now.preview_version !== prev.id || now.production_version !== live.id) return { ...out, error: `${name} changed while its runtime was checked; try again.` };
        // (the same code as live: whoever put live there still did)
        this.makeLive(name, prev, this.copied(live));
      } else if (opts.force) this.makeLive(name, live, this.copied(live), cur);
      else return { ...out, error: `Live isn't the current preview, so it wasn't checked and stays on ${from}: promoteApp puts the preview (on ${cur}) live, or force: true moves live without a check.` };
      console.log(`apps: ${name} live moved from runtime ${from} to ${cur}${opts.force ? " (forced)" : ""}`);
      out.live = { from, to: cur };
    }
    if (!out.preview && !out.live) return { ...out, upToDate: true };
    return out;
  }

  /** The sandbox id (Worker Loader) of a version: one sandbox per company,
   *  app, environment, version content, plan, runtime, secrets and payment
   *  key. Preview and live never share memory, a plan change gets new
   *  gateway limits, and a replaced or deleted secret (their dates are
   *  hashed in) or a new payment key starts a new sandbox. Also what the
   *  platform builds into it (sandboxShape), the move it came with
   *  (app-move.ts MoveAs.tag, the end of its id) and the company's region.
   *  Synchronous; call after stripe.ensureApp. app-stores.ts reads the runtime from its place. */
  private sandboxId(companyId: string, name: string, env: AppEnv, v: VersionRow, tier: Tier, script?: SandboxScript): string {
    // Each listed name's level and date (resolveSecrets; the owner's
    // account secrets as last read: accountSecrets() runs before this)
    // A version nobody trusted gets none of them (trusted): its own sandbox
    const trusted = this.trusted(v);
    const wanted = trusted ? this.secretsOf(v) : [];
    const account = this.accountCache?.state || null;
    const secretsTag = wanted.length ? `:s${syncHash([resolvedVersion(resolveSecrets(this.sql, account, name, wanted), account)])}` : "";
    const paymentsTag = this.stripeOf(v) ? (trusted || env !== "production" ? `:p${this.stripe.tag(appHolder(name, env))}` : ":poff") : "";
    const untrustedTag = trusted ? "" : ":u";
    // Its objects' mode is fixed in env.OBJECTS: a new sandbox when it changes
    const fullTag = this.metaOf(v).classes.length && this.objectsFull(tier) ? ":full" : "";
    // Sign-in's session epoch: a new AUTH_SECRET, so a new sandbox
    const epoch = this.authOn(v) ? this.authEpoch(name, env) : 0;
    // (and its salt: an app made again under the same name has a new AUTH_SECRET)
    const salt = this.authOn(v) ? this.authSalt(name) : null;
    const epochTag = epoch || salt ? `:e${epoch}${salt ? `.${salt.slice(0, 8)}` : ""}` : "";
    // Sign-in by email link only (a company that holds customer data:
    // app-auth.ts appAuthEnv): its own sandbox, so the Google and Microsoft
    // buttons come and go with the switch
    const emailOnlyTag = this.authOn(v) && this.emailOnlyNow ? ":eo" : "";
    // Phone: a new restricted key (phone.ts) starts a new sandbox
    const phoneTag = trusted && this.phoneOf(v) && this.phoneKeyCache?.key ? `:ph${syncHash([this.phoneKeyCache.key.version])}` : "";
    // A version deployed with its wrangler config's settings (app-config.ts)
    // Its CPU limit, when it isn't the default (cpuOf)
    const cpuMs = this.cpuOf(v).cpuMs;
    const cpuTag = cpuMs ? `:cpu${cpuMs}` : "";
    const configTag = v.config ? `:c${syncHash([v.config])}` : "";
    // The company's region: a company moved to another one gets new
    // sandboxes, so none keeps the old region in its bindings (env.ASSETS:
    // copies near visitors, app-copies.ts nearOn)
    const regionTag = this.o.region ? `:r${this.o.region}` : "";
    return `${companyId}:${name}:${env}:${v.hash}:${tier}:${this.runtimeOf(v).id}:k${this.sandboxShape(v, tier, script)}${configTag}${secretsTag}${paymentsTag}${untrustedTag}${fullTag}${epochTag}${emailOnlyTag}${phoneTag}${cpuTag}${v.id.length > 36 ? `:m${v.id.slice(37)}` : ""}${script ? `:script:${script.hash}` : ""}${regionTag}`;
  }

  /** Whether the owner has paid (paid-limits.ts), as knowPays last read it
   *  (before a restart too: usage.ts known values), and when it asks again */
  private paysFact: { pays: boolean; until: number } | null = null;
  private paysRead: Promise<void> | null = null;
  private pays(): boolean {
    return this.paysFact ? this.paysFact.pays : this.usage.knownValue("pays") === "1";
  }
  /** Before anything that names a sandbox or its limits (cpuOf): read only
   *  for a version that asks for more CPU than the default, at most once a
   *  minute. A read that failed or is slow isn't a no: the last answer stays
   *  (another limit is another sandbox, and a running class App would lose
   *  its WebSockets), asked again after ACCOUNT_RETRY_MS. Never read yet:
   *  not paid. */
  private async knowPays(v: VersionRow | undefined): Promise<void> {
    if (!v || !((this.configOf(v)?.cpuMs || 0) > APP_LIMITS.cpuMs)) return;
    if (this.paysFact && Date.now() < this.paysFact.until) return;
    await (this.paysRead ??= this.readPays().finally(() => (this.paysRead = null)));
  }
  private async readPays(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ACCOUNT_SECRETS_READ_MS)));
    const read = this.o.companyId().then((id) => knownPaidCompany(this.o.env.DB, id));
    const now = await Promise.race([read, late]).catch(() => null);
    clearTimeout(timer);
    const was = this.pays();
    this.paysFact = { pays: now ?? was, until: Date.now() + (now === null ? ACCOUNT_RETRY_MS : PAID_TTL_MS) };
    if (now === null) return;
    this.usage.noteKnown("pays", now ? "1" : "0");
    if (now !== was) this.recordsChanged();
  }

  /** The CPU limit a version runs with (limits.cpu_ms of its wrangler
   *  config): more than the default only for a company that has paid, like
   *  other limits paying lifts. Without a saved card (the plan as last
   *  read: tier() runs first) APP_FREE_CPU_MS, whatever it asks for. */
  private cpuOf(v: VersionRow): SandboxCpu {
    if (this.paidCache && !this.paidCache.value) return { cpuMs: APP_FREE_CPU_MS, free: true };
    const asked = this.configOf(v)?.cpuMs;
    if (!asked || asked <= APP_LIMITS.cpuMs) return {};
    return this.pays() ? { cpuMs: asked } : { cpuWaits: true };
  }

  private shapes = new Map<string, string>();

  /** A hash of what the platform builds into a version's sandbox
   *  (sandboxModules: the wrapper and helper module as built, which files
   *  are modules, the assets' paths, APP_COMPAT_DATE). Platform code
   *  outside rNN.js shapes it (exportedClasses, servableFiles,
   *  isServerModule, isPrivateFile), so a platform deploy that changes it
   *  gets a new sandbox, never a stale one; one that doesn't keeps the id.
   *  check:app-runtimes fails when it changes for a frozen runtime. */
  private sandboxShape(v: VersionRow, tier: Tier, script?: SandboxScript): string {
    const key = `${v.id}:${this.runtimeOf(v).id}:${tier}:${script ? `${script.path}:${script.hash}` : ""}`;
    let h = this.shapes.get(key);
    if (!h) {
      h = syncHash(sandboxShapeParts(this.sandboxModules(v, tier, script)));
      if (this.shapes.size >= 200) this.shapes.clear();
      this.shapes.set(key, h);
    }
    return h;
  }

  /** A version's sandbox but its env: the modules (behind the wrapper of
   *  its runtime, app-runtime.ts) and the assets binding. */
  private sandboxModules(v: VersionRow, tier: Tier, script?: SandboxScript): Omit<SandboxCode, "env" | "uses"> {
    const files = this.files(v);
    const modules: AppWorkerCode["modules"] = {};
    const paths = new Set(files.map((f) => f.path));
    const config = this.configOf(v);
    const meta = this.metaOf(v);
    // The version's own runtime (runtimes/index.ts): its wrapper and helper module
    const runtime = this.runtimeOf(v).build;
    for (const f of files) {
      // A file a built copy replaces (app-build.ts) isn't loaded
      if (supersededBy(f.path, paths)) continue;
      // Browser scripts of the assets folder aren't the app's code (only
      // what the entry imports is: app-config.ts server)
      if (config?.assets && /\.m?js$/i.test(f.path) && isPublicAsset(f.path, config, isPrivateFile) && !(config.server || []).includes(f.path)) continue;
      if (/\.m?js$/i.test(f.path)) modules[f.path] = { js: f.content };
      // TypeScript sources run as their built modules (app-build.ts); a
      // JSON file that doesn't parse (tsconfig.json with comments) isn't one
      else if (/\.(m?ts|tsx|jsx)$/i.test(f.path)) continue;
      else if (/\.json$/i.test(f.path)) {
        try {
          modules[f.path] = { json: JSON.parse(f.content) };
        } catch {
          modules[f.path] = { text: f.content };
        }
      } else modules[f.path] = { text: f.content };
    }
    // The helper module (serveFiles, handleSignup), only when imported
    if (files.some((f) => /\.m?js$/i.test(f.path) && f.content.includes(RUNTIME_MODULE))) {
      modules[RUNTIME_MODULE] = { js: runtime.runtimeModuleSource(servableFiles(files)) };
    }
    // Cloudflare's Cache API
    modules[CACHES_MODULE] = { js: runtime.cachesModuleSource() };
    // Every worker app runs behind a wrapper (log capture for all; for its
    // Durable Object classes the database guard, alarms and env.OBJECTS,
    // see app-runtime.ts)
    const lim = APP_OBJECT_LIMITS[tier];
    modules[WRAPPER_MODULE] = { js: runtime.wrapperSource({ soft: lim.soft, hard: lim.hard, classes: meta.classes, appClass: !!v.has_app_class && !this.entryDefault(v), scriptPath: script?.path, entry: meta.entry, aliases: config?.objects, kv: config?.kv, d1: config?.d1, r2: config?.r2, queues: config?.queues, caches: true, cache: !!config?.cache }) };
    if (script) modules[script.path] = { js: script.source };
    // The assets binding (env.ASSETS or its own name; app-assets.ts)
    const assets = config?.assets?.binding
      ? { assets: { ...config.assets, binding: config.assets.binding, filesId: v.source_version || v.id, paths: meta.files.filter((p) => !meta.serverModules.includes(p) && !isPrivateFile(p)), ...(runtimeAtLeast(this.runtimeOf(v).id, ASSETS_304_MIN_RUNTIME) ? { notModified: true as const } : {}) } }
      : {};
    return { compatibilityDate: APP_COMPAT_DATE, mainModule: WRAPPER_MODULE, modules, ...assets };
  }

  /** A version's sandbox without its bindings: its modules
   *  (sandboxModules), and its secrets and payment keys as env strings,
   *  decrypted only here (a deleted secret is left out). The same for the
   *  edge (edgeCode) and this DO (runInSandbox). */
  private async sandboxCode(name: string, env: AppEnv, v: VersionRow, companyId: string, script?: SandboxScript): Promise<SandboxCode> {
    const code = this.sandboxModules(v, await this.tier(), script);
    // Secrets, the live Stripe key and the phone key: only for a version an
    // admin or the owner put there (trusted; old ones judged first)
    await this.settleTrust();
    const trusted = this.trusted(v);
    const secretEnv = trusted ? await this.appSecretValues(name, this.secretsOf(v)) : {};
    // STRIPE_KEY and friends (an app that asks for "stripe" can't also
    // list secrets of those names: deployApp refuses it). A data script's
    // sandbox has them too: while a script runs, the app's own requests
    // run in that sandbox. Its live calls are the app's (the same key),
    // so they wait for approval exactly like the app's (stripe-proxy.ts)
    const payments = this.stripeOf(v);
    const paymentEnv = payments ? await this.stripe.appEnv(name, env, payments, { live: trusted }) : {};
    // Email: the placeholder only AppGateway takes (app-mail.ts; a secret of
    // that name can't be listed with "email": deployApp refuses it)
    const mailEnv: Record<string, string> = this.emailOf(v) ? { [MAIL_ENV_NAME]: APP_MAIL_KEY } : {};
    // The app's users' own domains: Cloudflare's placeholders, only
    // AppGateway takes them (app-domains-key.ts; a secret of those names
    // can't be listed with "domains": deployApp refuses it)
    const cfEnv: Record<string, string> = this.domainsOf(v) ? domainsEnv() : {};
    // Sign-in: the app environment's session key and the broker's address
    // (app-auth.ts; derived, so the sandbox id needs nothing of it)
    const methods = this.authMethods(v);
    // (the switch as its sandbox id says it: emailOnly, then the env)
    if (methods) await this.emailOnly();
    const authEnv = methods ? await appAuthEnv(this.o.env, companyId, name, env, this.authEpoch(name, env), methods.google || methods.microsoft, this.authSalt(name)) : {};
    // Calls with a webhook: the key its events are signed with (meet.ts;
    // derived, so the sandbox id needs nothing of it)
    const meet = this.meetOf(v);
    const meetEnv: Record<string, string> = meet?.webhook ? { MEET_WEBHOOK_SECRET: await meetWebhookSecret(this.o.env.BETTER_AUTH_SECRET, companyId, name, env) } : {};
    // env.AI, env.BROWSER and env.MEET (the caller's sandboxBindings makes
    // them); asked for in openpolsia.json, so part of the version's hash
    const uses = this.usesOf(v);
    // Phone: the subaccount's restricted key, PHONE_URL and PHONE_SECRET
    // (phone-keys.ts; a secret of those names can't be listed with "phone")
    const phoneEnv = this.phoneOf(v) ? await phoneAppEnv(this.o.env, companyId, name, env, trusted ? await this.phoneKey().catch(() => null) : null) : {};
    // vars (app-config.ts) first: a secret or a key of the same name wins
    // (deployApp refuses such a clash)
    const config = this.configOf(v);
    const vars = config?.vars || {};
    // AI in the libraries' own formats: the placeholder only AppGateway
    // takes (app-ai-api.ts), unless the app names its own
    const aiEnv = uses.ai && config?.aiKeys ? aiKeyEnv([...Object.keys(vars), ...this.secretsOf(v)]) : {};
    // Google Places: the placeholder only AppGateway takes (app-places.ts), unless the app names its own
    const placesEnv = this.placesOf(v) ? placesKeyEnv([...Object.keys(vars), ...this.secretsOf(v)]) : {};
    // Which environment this is, for the app's code; its own var or secret
    // of that name wins (env is in the sandbox id)
    return {
      ...code,
      env: { [APP_ENV_NAME]: env, ...aiEnv, ...placesEnv, ...vars, ...secretEnv, ...paymentEnv, ...mailEnv, ...authEnv, ...meetEnv, ...phoneEnv, ...cfEnv },
      ...(uses.ai || uses.browser || uses.meet || uses.company ? { uses } : {})
    };
  }

  /** Built records per app environment, with what they were built from
   *  (recordGen, plan, limit): the edge's check every 2 s is answered from
   *  here without SQL beyond today's count, and never calls Stripe. */
  private recordCache = new Map<string, { key: string; rec: AppRecord; at: number }>();
  private recordGen = 0;
  /** Payment keys being made in the background (record never waits) */
  private paymentsPending = new Set<string>();

  /** Something a record holds changed: a deploy, promote, rollback, turn
   *  off or on, a deleted app, a secret, a payment key (CompanyStripe's
   *  onChange). Every record is built again on its next check. (The plan
   *  and today's limit are part of the cache key.) */
  recordsChanged() {
    this.recordGen++;
    this.recordCache.clear();
    this.near.changed();
  }

  /** A live version's signed statement: the site that signed it and the
   *  hosts it names, where its answers carry Link rel="provenance" (app-provenance.ts) */
  private sourceOf(id: string): { provenance?: string; provenanceHosts?: string[] } {
    try {
      const h = JSON.parse(([...this.sql.exec("SELECT hosts FROM app_source WHERE version_id = ? AND status = 'signed'", id)][0] as any)?.hosts || "null");
      return h?.site ? { provenance: h.site, provenanceHosts: h.hosts } : {};
    } catch {
      return {};
    }
  }

  /** onChange for the dashboard, and the records are built again. */
  private changed() {
    this.recordsChanged();
    this.o.onChange?.();
  }

  /** What serving one app environment needs (app-serve.ts): on or off, the
   *  preview token, the plan, today's limit, the version with its files and
   *  sandbox id, and a stamp (SHA-256) over all of it. Kept until something
   *  in it changes (recordsChanged, the plan, the limit); the edge asks
   *  with its stamp every few seconds (edgeRecord), this DO uses it for
   *  each request it serves itself. */
  async record(name: string, env: AppEnv): Promise<AppRecord> {
    // The phone key and the owner's account secrets the sandbox id names
    // (read from D1 at most once a minute), the plan and the budget: asked
    // at once, not one after another. This object can be an ocean away from
    // D1, and a visitor may be waiting
    const asks = validAppName(name) ? this.app(name) : undefined;
    const [tier] = await Promise.all([
      this.tier(),
      this.phoneKey().catch(() => null),
      this.emailOnly().catch(() => null),
      this.accountSecrets().catch(() => null),
      // Old versions judged (app-trust.ts) before a sandbox id names them
      this.settleTrust().catch(() => null),
      asks && this.knowOldForms(this.version(env === "preview" ? asks.preview_version : asks.production_version)),
      asks && this.knowPays(this.version(env === "preview" ? asks.preview_version : asks.production_version)),
      this.usageStatus().catch(() => null), // (kept: read again below)
    ]);
    if (!this.runtimesSettled) await this.settleRuntimes().catch((e) => console.error("apps: runtimes not settled", String(e).slice(0, 200)));
    const companyId = await this.o.companyId();
    let used = 0;
    try {
      used = this.requestsToday();
    } catch {
      // No counts table (it comes with the company DO): nothing counted
    }
    const overLimit = used >= APP_DAILY_REQUESTS[tier] || (tier !== "paid" && this.acctOver());
    let budget: string | undefined;
    try {
      const st = await this.usageStatus();
      if (st.reached) budget = st.resetsAt;
    } catch (e) {
      console.error("apps: usage not read", String(e).slice(0, 200));
    }
    const key = `${this.recordGen}|${tier}|${overLimit}|${companyId}|${this.objectsFull(tier)}|${budget || ""}|${this.oldForms?.on || ""}`;
    const ck = name + "\u0001" + env;
    const hit = this.recordCache.get(ck);
    // Rebuilt at least every RECORD_REBUILD_MS anyway: a change that
    // forgot to call recordsChanged can't stay unseen for long
    if (hit && hit.key === key && Date.now() - hit.at < RECORD_REBUILD_MS) return hit.rec;
    const near = nearOn(this.o.env, companyId, this.o.region ?? null);
    const origins = near && asks ? await this.envOrigins(this.version(env === "preview" ? asks.preview_version : asks.production_version)) : null;
    const gen = this.recordGen;
    // Synchronous from here to the stamp: one consistent view of the app
    const a = validAppName(name) ? this.app(name) : undefined;
    const full = this.objectsFull(tier);
    // Whether its code may run was never read (D1 failed): no "needs a card"
    // page for a company that may well have one; the edge answers 503
    if (a && this.paidCache?.known === false && this.version(env === "preview" ? a.preview_version : a.production_version)?.kind === "worker") throw new Error("the owner's account couldn't be read");
    const base = { app: name, env, main: name === MAIN_APP, tier, overLimit, ...(full ? { full } : {}), ...(budget ? { budget } : {}), ...(this.oldForms?.on ? { oldForms: true as const } : {}) };
    let rec: Omit<AppRecord, "stamp">;
    if (!a) rec = { ...base, found: false, disabled: false, previewToken: null, version: null };
    else {
      const v = this.version(env === "preview" ? a.preview_version : a.production_version);
      let version: RecordVersion | null = null;
      if (v) {
        const meta = this.metaOf(v);
        const database = v.kind === "worker" && !!v.has_app_class;
        const runs = this.codeMayRun(v, tier) && !a.disabled_at;
        // Payments: the key is made on first use, in the background
        // (stripe-apps.ts); once it is there the sandbox id changes
        const payments = runs ? this.stripeOf(v) : null;
        if (payments) this.ensurePaymentsLater(name, env, payments);
        const sitemap = this.sitemapOf(v);
        version = {
          ...(sitemap.length ? { sitemap } : {}),
          id: v.id,
          filesId: v.source_version || v.id,
          hash: v.hash,
          kind: v.kind,
          database,
          files: meta.files,
          serverModules: meta.serverModules,
          ...(this.configOf(v)?.assets ? { assets: this.configOf(v)!.assets } : {}),
          // "entry": "default": the default export answers, at the edge (app-edge.ts run)
          ...(database && this.configOf(v)?.entry === "default" ? { entry: "default" as const } : {}),
          // cache.enabled: answered by the cache in front (app-front.ts)
          ...(this.configOf(v)?.cache ? { cache: { gen: Number(env === "preview" ? a.cache_gen_preview : a.cache_gen_production) || 0, ...(this.configOf(v)!.cache!.crossVersion ? { crossVersion: true as const } : {}) } } : {}),
          ...(this.configOf(v)?.redirect ? { redirect: this.configOf(v)!.redirect } : {}),
          // Traffic rules (app-traffic.ts): checked at the edge before anything runs
          ...(this.configOf(v)?.block?.length ? { block: this.configOf(v)!.block } : {}),
          // Redirects by path (app-seo.ts): a 301 before the files and code
          ...(this.configOf(v)?.redirects?.length ? { redirects: this.configOf(v)!.redirects } : {}),
          // Open Access (app-open-gate.ts): counted and charged at the edge before the app runs
          ...(v.kind === "worker" && this.configOf(v)?.open ? { open: this.configOf(v)!.open } : {}),
          loaderId: runs ? this.sandboxId(companyId, name, env, v, tier) : null,
          ...(runs && origins !== null ? { copy: copyTag(origins) } : {}),
          ...(runs ? this.cpuOf(v) : {}),
          // "source": "public" (app-provenance.ts): its answers say where the source is
          ...(env === "production" ? this.sourceOf(v.id) : {}),
          ...(v.kind === "worker" ? { host: { key: a.facet_key || a.name, incarnation: a.created_at, classes: meta.classes, ...this.storesOf(v), ...this.regionPart() } } : {})
        };
      }
      rec = { ...base, found: true, disabled: !!a.disabled_at, previewToken: a.preview_token, version };
    }
    const build = ++this.builds;
    const out: NearRecord = { ...rec, stamp: await recordStamp(rec) };
    if (near) {
      // A later look at the app has its number already: this one is older
      if ((this.numbered.get(ck) || 0) > build) return this.record(name, env);
      const n = this.near.number(out);
      if (n !== undefined) {
        out.n = n;
        this.numbered.set(ck, build);
      }
    }
    if (this.recordGen === gen) {
      this.recordCache.set(ck, { key, rec: out, at: Date.now() });
      if (near) this.near.built(out);
    }
    return out;
  }

  /** Make an app environment's payment key if it has none (Stripe), without
   *  waiting for it; a new key changes the records (CompanyStripe onChange). */
  private ensurePaymentsLater(name: string, env: AppEnv, settings: StripeAppSettings) {
    const k = name + ":" + env;
    if (this.paymentsPending.has(k)) return;
    this.paymentsPending.add(k);
    const p = this.stripe
      .ensureApp(name, env, settings)
      .catch((e) => console.error("apps: payment key not made", String(e).slice(0, 200)))
      .finally(() => this.paymentsPending.delete(k));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** The edge's record of an app environment, or "unchanged" when it still
   *  has this stamp (app-edge.ts asks every few seconds). */
  async edgeRecord(name: string, env: AppEnv, known?: string): Promise<AppRecord | { unchanged: true; stamp: string }> {
    const rec = await this.record(name, env);
    const { n } = rec as NearRecord;
    return known && rec.stamp === known ? { unchanged: true, stamp: rec.stamp, ...(n === undefined ? {} : { n }) } : rec;
  }

  /** ... for the app's record in a region (app-region.ts), which is told of
   *  its changes from now on. */
  async nearRecord(name: string, env: AppEnv, known: string | undefined, region: string): Promise<NearRecord | NearUnchanged> {
    const on = nearOn(this.o.env, await this.o.companyId(), this.o.region ?? null);
    const gen = this.recordGen;
    const rec: NearRecord = await this.record(name, env);
    // (changed while it was built: told after all)
    if (on) this.near.has(region, rec, known, gen === this.recordGen);
    return known && rec.stamp === known ? { unchanged: true, stamp: rec.stamp, n: rec.n } : rec;
  }

  /** edgeCode to be copied (app-copies.ts): with the id it was built as, or
   *  null when something it is made of changed meanwhile or couldn't be read
   *  (a copy stays, so it must be right). */
  async nearCode(name: string, env: AppEnv, versionId: string): Promise<BuiltCode> {
    const now = async () => {
      const v = (await this.record(name, env).catch(() => null))?.version;
      return v?.id === versionId ? v : null;
    };
    const was = await now();
    const code = await this.edgeCode(name, env, versionId);
    const v = was && (await now());
    const id = v && codeId(v);
    if (!v || !id || id !== codeId(was)) return { code, id: null };
    // companyBrand answers the default brand when D1 fails: not in a copy
    const brand = this.envBrand?.brand;
    const { AUTH_URL, PHONE_URL } = code.env as Record<string, string | undefined>;
    if (brand && brand.id !== DEFAULT_BRAND.id && [AUTH_URL, this.phoneKeyCache?.key ? "" : PHONE_URL].some((u) => u && !u.startsWith(`https://${brand.siteDomain}/`))) return { code, id: null };
    this.near.codeGiven(name, env, id);
    return { code, id };
  }

  /** Builds of records counted as they read the app, and the last of each
   *  that got its number (RegionPush.number) */
  private builds = 0;
  private numbered = new Map<string, number>();

  /** The platform's addresses in a version's env (AUTH_URL, PHONE_URL),
   *  which its sandbox id doesn't have: by the company's brand, read every 5
   *  minutes. null: not read, so no copy. */
  private envBrand: { brand: Brand; at: number } | null = null;
  private async envOrigins(v: VersionRow | undefined): Promise<string | null> {
    if (!v || (!this.authOn(v) && !this.phoneOf(v))) return "";
    if (!this.envBrand || Date.now() - this.envBrand.at > ACCOUNT_CHECK_MS) {
      try {
        const row = await (this.o.env.DB as D1Database).prepare(`SELECT brand FROM "company" WHERE id = ?`).bind(await this.o.companyId()).first<{ brand: string | null }>();
        this.envBrand = { brand: brandOf(row?.brand), at: Date.now() };
      } catch {
        if (!this.envBrand) return null;
      }
    }
    return `${this.envBrand.brand.id}|${this.o.env.BETTER_AUTH_URL || ""}`;
  }

  /** ctx.cache.purge() and invalidate() of an app with cache.enabled
   *  (app-front.ts): its next visits use new keys, so all that is cached of
   *  this app environment is gone, whatever tags or paths were named.
   *  Cloudflare's own purge isn't used: it works on the entrypoint, which
   *  every company's apps share, and allows 5 calls a minute for our whole
   *  account. The edge sees it with its next record (about 2 seconds). */
  purgeCache(name: string, env: AppEnv): void {
    if (!validAppName(name) || !this.app(name)) return;
    const col = env === "preview" ? "cache_gen_preview" : "cache_gen_production";
    this.sql.exec(`UPDATE app SET ${col} = ${col} + 1 WHERE name = ?`, name);
    this.recordsChanged();
  }

  /** A worker version's sandbox for the edge's Worker Loader, on a cold
   *  load: its modules and env strings (secrets, payment keys); the edge
   *  adds env.FILES and the gateway. Only for the version the edge's record
   *  named: a stateless worker of this app environment, not turned off. */
  async edgeCode(name: string, env: AppEnv, versionId: string): Promise<SandboxCode> {
    const a = validAppName(name) ? this.app(name) : undefined;
    const v = this.version(versionId);
    if (!a || !v || v.app !== name || v.env !== env) throw new Error("This version of the app doesn't exist (anymore).");
    if (a.disabled_at) throw new Error("This app was turned off by OpenPolsia.");
    if (v.kind !== "worker") throw new Error("Only worker apps run code.");
    return this.sandboxCode(name, env, v, await this.o.companyId());
  }

  /** A domain's move (mcp-move.ts): which of these apps exist here and
   *  which environments serve now (a version, not turned off). */
  moveTargets(names: string[]): Record<string, { preview: boolean; production: boolean; off: boolean } | null> {
    const out: Record<string, { preview: boolean; production: boolean; off: boolean } | null> = {};
    for (const name of names.slice(0, 50)) {
      const a = validAppName(name) ? this.app(name) : undefined;
      out[name] = a ? { preview: !!a.preview_version, production: !!a.production_version, off: !!a.disabled_at } : null;
    }
    return out;
  }

  /** What a move (app-move.ts) uses of this class. */
  private movePort(): MovePort {
    return {
      sql: this.o.sql,
      env: this.o.env,
      companyId: () => this.o.companyId(),
      authSecret: () => String(this.o.env?.BETTER_AUTH_SECRET || ""),
      wake: () => this.o.onImportQueued?.(),
      accountSecrets: () => this.accountSecrets(true),
      tier: () => this.tier(),
      app: (name) => this.app(name) as any,
      version: (id) => this.version(id) as any,
      classesOf: (v) => this.metaOf(v as unknown as VersionRow).classes,
      secretsOf: (v) => this.secretsOf(v as unknown as VersionRow),
      cronsOf: (v) => this.cronsOf(v as unknown as VersionRow).map((c) => c.name),
      settingsOf: (v) => ({
        payments: !!this.stripeOf(v as unknown as VersionRow),
        email: this.emailOf(v as unknown as VersionRow),
        auth: this.authOn(v as unknown as VersionRow)
      }),
      specFor: (a, env, v, cls, name) => this.specFor(a as unknown as AppRow, env, v as unknown as VersionRow, cls, name),
      codeFor: async (a, env, v) => this.sandboxCode(a.name, env, v as unknown as VersionRow, await this.o.companyId()),
      host: (a, env, companyId, cls, name) => this.host(a as unknown as AppRow, env, companyId, cls, name),
      apps: this,
      maxApps: (tier) => (tier === "paid" ? MAX_APPS_PAID : MAX_APPS_FREE),
      freeFacetKey: (name) => this.freeFacetKey(name),
      objectsFull: (tier) => this.objectsFull(tier),
      objectLimit: (tier) => APP_OBJECT_LIMITS[tier].objects,
      takeOut: (a) => this.takeOut(a as unknown as AppRow),
      // (a half copy: only the secrets its move brought, the others are the founder's)
      removeAppData: (a) => {
        this.removeAppData(a as unknown as AppRow, { madeAt: a.created_at });
        this.changed();
      },
      afterEnable: (name) => {
        // Versions came in: those not judged yet are, with this company's own (settleTrust)
        this.trustGen++;
        this.trustSettled = false;
        this.trustTriedAt = 0;
        for (const step of [() => this.syncCrons(name, { restart: true }), () => this.storageChanged(name), () => this.invalidateSignups(name), () => this.changed(), () => this.sourceLater(name)]) {
          try {
            step();
          } catch (e) {
            console.error("apps: after move", String(e).slice(0, 200));
          }
        }
      },
      scriptBusy: (name) => [...this.scriptBusy.keys()].some((k) => k.startsWith(name + ":")),
      filesCleanupPending: async (name) => filesCleanupPending(this.o.env?.DB, await this.o.companyId(), name),
      filesOf: async (name) => (await appFilesSize(this.o.env as any, await this.o.companyId(), name)).files
    };
  }

  // ----- Durable Objects of apps (AppHost, app-host.ts) -----

  /** Where an app environment's objects live (the AppHost names). */
  private hostRef(a: AppRow, env: AppEnv, companyId: string) {
    return { companyId, app: a.name, key: a.facet_key || a.name, env, incarnation: a.created_at, ...this.regionPart() };
  }

  /** The company's region on its apps' objects (HostRef.region): the EU
   *  when the company's object is there (o.region, its own id's) */
  private regionPart(): { region?: CompanyRegion } {
    return this.o.region ? { region: this.o.region } : {};
  }

  /** Bytes of all the company's objects (their last reports). */
  private objectBytes(): number {
    return this.objectStats().bytes;
  }

  /** The company's objects counted: all bytes, how many besides App "main",
   *  and the same per app. Read once per instance, then kept with each new
   *  object and size report: counting every row each time would cost more
   *  with every object (a company can have APP_OBJECT_LIMITS.objects).
   *  Anything that deletes rows of app_object calls forgetObjectStats. */
  private stats: { bytes: number; extra: number; apps: Map<string, { bytes: number; preview: number; production: number }> } | null = null;
  private objectStats() {
    if (this.stats) return this.stats;
    const stats = { bytes: 0, extra: 0, apps: new Map<string, { bytes: number; preview: number; production: number }>() };
    const rows = [...this.sql.exec(
      `SELECT app, env, SUM(bytes) AS bytes, SUM(NOT (cls = '${MAIN_CLASS}' AND name = '${MAIN_OBJECT}')) AS extra FROM app_object GROUP BY app, env`
    )] as { app: string; env: string; bytes: number; extra: number }[];
    for (const r of rows) {
      const s = stats.apps.get(r.app) || { bytes: 0, preview: 0, production: 0 };
      s.bytes += Number(r.bytes) || 0;
      s[r.env === "preview" ? "preview" : "production"] += Number(r.extra) || 0;
      stats.apps.set(r.app, s);
      stats.bytes += Number(r.bytes) || 0;
      stats.extra += Number(r.extra) || 0;
    }
    return (this.stats = stats);
  }
  forgetObjectStats() {
    this.stats = null;
  }

  /** The company's objects are over their total (APP_OBJECT_LIMITS.total,
   *  free companies), or its storage can't grow this month (storageFull,
   *  the budget): only deleting data works, and no new objects are made. */
  private objectsFull(tier: Tier): boolean {
    return this.objectsFullReason(tier) !== null;
  }

  /** Why the company's objects can't grow (objectsFull), or null. */
  private objectsFullReason(tier: Tier): string | null {
    try {
      if (this.objectBytes() > APP_OBJECT_LIMITS[tier].total) return `This company's Durable Objects hold more than ${mb(APP_OBJECT_LIMITS[tier].total)} together, the limit: delete data first.`;
    } catch {}
    return this.storageFull() ? STORAGE_FULL_TEXT : null;
  }

  /** The spec an AppHost gets for one object of an app environment's
   *  current version (sandbox id as the edge has it). */
  private async specFor(a: AppRow, env: AppEnv, v: VersionRow, cls: string, name: string, script?: SandboxScript): Promise<HostSpec> {
    const companyId = await this.o.companyId();
    const tier = await this.tier();
    await this.accountSecrets().catch(() => null);
    await this.knowPays(v);
    return {
      ...this.hostRef(a, env, companyId),
      cls,
      name,
      versionId: v.id,
      loaderId: this.sandboxId(companyId, a.name, env, v, tier, script),
      tier,
      ...this.cpuOf(v),
      classes: this.metaOf(v).classes,
      ...this.storesOf(v),
      mode: this.objectsFull(tier) ? "full" : ""
    };
  }

  /** HostSpec.stores: the KV namespaces and D1 databases of its config. */
  private storesOf(v: VersionRow): Pick<HostSpec, "stores"> {
    const config = this.configOf(v);
    const stores = { ...(config?.kv?.length ? { [KV_CLASS]: config.kv } : {}), ...(config?.d1?.length ? { [D1_CLASS]: config.d1 } : {}) };
    return Object.keys(stores).length ? { stores } : {};
  }

  /** An AppHost asks for its spec when its alarm fires (the app's version
   *  and plan now). "gone": the app (this incarnation) or the class is
   *  gone, the alarm is dropped; "wait": turned off or without the plan,
   *  the alarm comes back later. */
  async hostSpec(name: string, env: AppEnv, cls: string, objName: string, incarnation: string): Promise<{ spec: HostSpec } | { wait: string; ms?: number } | { gone: string }> {
    const a = validAppName(name) ? this.app(name) : undefined;
    // Deleted, but in the trash: its alarm waits (a restore brings it back)
    if (!a && validAppName(name) && this.trashedIncarnation(name, incarnation)) return { wait: "The app is in the trash." };
    if (!a || a.created_at !== incarnation) return { gone: "This app doesn't exist anymore." };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    const has = !!v && v.kind === "worker" && this.metaOf(v).classes.includes(cls);
    const row = [...this.sql.exec("SELECT missing_since FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ?", name, env, cls, objName)][0] as { missing_since: string | null } | undefined;
    if (!has) {
      // The version doesn't export the class (now): its alarms wait 7 days
      // (a rollback or a fix brings it back), then go
      const since = row?.missing_since || new Date().toISOString();
      if (row && !row.missing_since) this.sql.exec("UPDATE app_object SET missing_since = ? WHERE app = ? AND env = ? AND cls = ? AND name = ?", since, name, env, cls, objName);
      if (Date.now() - Date.parse(since) >= CLASS_GONE_DAYS * 86400_000) return { gone: "The app's version hasn't had this class for 7 days." };
      return { wait: "The app's version has no such class now." };
    }
    if (row?.missing_since) this.sql.exec("UPDATE app_object SET missing_since = NULL WHERE app = ? AND env = ? AND cls = ? AND name = ?", name, env, cls, objName);
    if (!v) return { gone: "No version." };
    // Being copied here (a move, app-move.ts MoveIn.alarm sets its alarms
    // before the switch): an alarm due meanwhile runs 30 s on, not an hour later
    if (a.disabled_at) return { wait: "The app is turned off.", ...(a.disabled_by === "move" ? { ms: 30_000 } : {}) };
    // Moved here, the old copy not put away yet: usually seconds
    const ms = await this.moveIn.waits(name);
    if (ms) return { wait: "The app is still moving here.", ms };
    if (!this.codeMayRun(v, await this.tier())) return { wait: `This app uses ${this.freeNeedsOf(v)?.what || "code"}, which needs a saved card with a monthly top-up or auto-recharge.` };
    if ((await this.usageStatus()).reached) return { wait: "The company's monthly budget for apps is reached." };
    const payments = this.stripeOf(v);
    if (payments) await this.stripe.ensureApp(name, env, payments);
    return { spec: await this.specFor(a, env, v, cls, objName) };
  }

  /** An AppHost serves an object for the first time, or for a new
   *  incarnation of its app: registered only for the app as it is now (an
   *  AppHost wipes an older incarnation's data only after this said yes),
   *  and counted against the company's limits (App "main" is free; nothing
   *  else on the free plan or while the company's objects are full). */
  async registerObject(name: string, env: AppEnv, cls: string, objName: string, incarnation: string): Promise<{ ok: true } | { error: string }> {
    const main = cls === MAIN_CLASS && objName === MAIN_OBJECT;
    // The plan first: nothing waits between reading the app and its row and
    // writing the row (two first calls at once would count an object twice,
    // and an app deleted meanwhile would get a row)
    const tier = main ? null : await this.tier();
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a || a.created_at !== incarnation) return { error: "This app doesn't exist anymore." };
    if (!validClassName(cls) || !validObjectName(objName)) return { error: "Invalid object." };
    const have = [...this.sql.exec("SELECT incarnation, bytes FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ?", name, env, cls, objName)][0] as { incarnation: string; bytes: number } | undefined;
    if (have && have.incarnation === incarnation) return { ok: true };
    // Its objects are being copied to another company: no new one now (a
    // background move's copy before its end takes new ones along)
    if (this.moveOut.copying(name)) return { error: MOVING_ERROR(name) };
    if (tier) {
      const limit = APP_OBJECT_LIMITS[tier].objects;
      // An object of an earlier app of the name counts already (replaced below)
      if (this.objectStats().extra - (have ? 1 : 0) >= limit) {
        return {
          error: tier === "paid"
            ? `This company has ${limit.toLocaleString("en-US")} Durable Objects, the limit: delete data in existing ones or reuse them.`
            : "Durable Objects besides the app's main one need a saved card with a monthly top-up or auto-recharge."
        };
      }
      const full = this.objectsFullReason(tier);
      if (full) return { error: full };
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO app_object (app, env, cls, name, incarnation, bytes, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      name,
      env,
      cls,
      objName,
      incarnation,
      new Date().toISOString()
    );
    if (this.stats) {
      const s = this.stats.apps.get(name) || { bytes: 0, preview: 0, production: 0 };
      if (have) {
        // Replaced: it counted already, its bytes start again
        s.bytes -= Number(have.bytes) || 0;
        this.stats.bytes -= Number(have.bytes) || 0;
      } else if (!main) {
        s[env]++;
        this.stats.extra++;
      }
      this.stats.apps.set(name, s);
    }
    return { ok: true };
  }

  /** An AppHost reports its object's database size (when it moved by 64 KB
   *  or crossed a limit). App "main"'s is the app's database size. Crossing
   *  the company's total changes the records (objects go to "full"). */
  noteObjectSize(name: string, env: AppEnv, cls: string, objName: string, bytes: number) {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a || !Number.isFinite(bytes) || bytes < 0) return;
    const tier: Tier = this.paidCache?.value === false ? "free" : "paid";
    const before = this.objectsFull(tier);
    const stats = this.objectStats();
    const prev = [...this.sql.exec("SELECT bytes FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ?", name, env, cls, objName)][0] as { bytes: number } | undefined;
    if (prev) {
      this.sql.exec("UPDATE app_object SET bytes = ?, updated_at = ? WHERE app = ? AND env = ? AND cls = ? AND name = ?", Math.round(bytes), new Date().toISOString(), name, env, cls, objName);
      const delta = Math.round(bytes) - (Number(prev.bytes) || 0);
      stats.bytes += delta;
      const s = stats.apps.get(name);
      if (s) s.bytes += delta;
    }
    if (cls === MAIN_CLASS && objName === MAIN_OBJECT) this.noteDbBytes(a, env, bytes);
    this.storageChanged(name);
    if (this.objectsFull(tier) !== before) this.recordsChanged();
    this.recheckStorage();
  }

  /** The AppHost of one object of an app environment. */
  private host(a: AppRow, env: AppEnv, companyId: string, cls: string, name: string) {
    return hostStub(this.o.env, this.hostRef(a, env, companyId), cls, name);
  }

  /** The AppHosts of a deleted app (its objects, both environments) are
   *  wiped, in the background: only the objects registered for this
   *  incarnation (a.created_at), and each wipes only when it still belongs
   *  to it, so a new app of the same name is never touched. */
  private destroyHosts(a: AppRow) {
    this.sweepLater(a, "wipe");
  }

  /** An app's objects on the list to stop or wipe (app_object_sweep): an
   *  app can have more than one invocation reaches, and its app_object
   *  rows go before its objects do. */
  private sweepLater(a: AppRow, op: "stop" | "wipe") {
    if (!this.o.env?.APP_HOST) return;
    // A wipe stops them too
    this.sql.exec("DELETE FROM app_object_sweep WHERE op = 'stop' AND app = ? AND incarnation = ?", a.name, a.created_at);
    if (![...this.sql.exec("SELECT 1 FROM app_object WHERE app = ? AND incarnation = ? LIMIT 1", a.name, a.created_at)].length) return;
    this.sql.exec(
      `INSERT INTO app_object_sweep (op, app, app_key, env, cls, name, incarnation)
       SELECT ?, app, ?, env, cls, name, incarnation FROM app_object WHERE app = ? AND incarnation = ?`,
      op,
      a.facet_key || a.name,
      a.name,
      a.created_at
    );
    const p = this.sweepObjects()
      .catch((e) => console.error("apps: objects not swept", String(e).slice(0, 200)));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** Objects still on the list to stop or wipe. */
  sweepPending(): boolean {
    return [...this.sql.exec("SELECT 1 FROM app_object_sweep LIMIT 1")].length > 0;
  }

  private sweeping: Promise<void> | null = null;
  /** The list of sweepLater: STOP_BATCH at a time, STOP_PER_RUN per
   *  invocation; the rest from the company DO's alarm a second later. One
   *  that fails goes to the end of the list, for a later run (SWEEP_TRIES). */
  async sweepObjects(): Promise<void> {
    if (!this.o.env?.APP_HOST || !this.sweepPending()) return;
    // The alarm first, each run: this instance can stop (a deploy) before
    // the run sets the next one
    await this.alarmWithin(60_000);
    return this.sweepRun();
  }
  private sweepRun(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const last = Number(([...this.sql.exec("SELECT MAX(id) AS id FROM app_object_sweep")][0] as any)?.id) || 0;
    if (!last) return Promise.resolve();
    this.sweeping = (async () => {
      try {
        const companyId = await this.o.companyId();
        for (let done = 0; done < STOP_PER_RUN; done += STOP_BATCH) {
          const rows = [...this.sql.exec("SELECT * FROM app_object_sweep WHERE id <= ? OR tries = 0 ORDER BY id LIMIT ?", last, STOP_BATCH)] as any[];
          if (!rows.length) break; // what failed in this run waits for the next
          await Promise.all(
            rows.map(async (r) => {
              try {
                const host = hostStub(this.o.env, { companyId, key: r.app_key, env: r.env as AppEnv, ...this.regionPart() }, r.cls, r.name);
                if (r.op === "wipe") await host.destroy(r.incarnation);
                else await host.abortApp("This app was deleted.");
              } catch (e) {
                // Off the list meanwhile (restored): not tried again
                if (![...this.sql.exec("SELECT 1 FROM app_object_sweep WHERE id = ?", r.id)].length) return;
                if (r.tries + 1 < SWEEP_TRIES) {
                  this.sql.exec(
                    "INSERT INTO app_object_sweep (op, app, app_key, env, cls, name, incarnation, tries) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    r.op, r.app, r.app_key, r.env, r.cls, r.name, r.incarnation, r.tries + 1
                  );
                } else if (r.op === "wipe") {
                  // Kept in D1 and tried until it is gone (delete-retry.ts): this list goes with the company
                  await (await late()).queueDeleteRetry(this.o.env?.DB, companyId, "app-object", { key: r.app_key, env: r.env, cls: r.cls, name: r.name, incarnation: r.incarnation, ...this.regionPart() }, e);
                } else console.error("apps: object not stopped", r.app, r.cls, r.name, String(e).slice(0, 200));
              }
              this.sql.exec("DELETE FROM app_object_sweep WHERE id = ?", r.id);
            })
          );
        }
      } finally {
        this.sweeping = null;
      }
      const next = [...this.sql.exec("SELECT tries FROM app_object_sweep ORDER BY id LIMIT 1")][0] as { tries: number } | undefined;
      // A failed one waits a minute
      if (next) await this.alarmWithin(next.tries ? 60_000 : 1000);
    })();
    return this.sweeping;
  }

  /** The company DO's alarm comes at most `ms` from now. */
  private async alarmWithin(ms: number) {
    const storage = (this.o.state as any)?.storage;
    if (!storage?.setAlarm) return;
    const at = Date.now() + ms;
    const cur = await storage.getAlarm();
    if (cur === null || cur === undefined || cur > at) await storage.setAlarm(at);
  }

  // ----- The old database copies -----
  //
  // Class App databases were facets of this DO until they moved to their
  // AppHosts (all of them did, with matching checksums). Each old copy was
  // kept (retired) for 7 days after its move; this deletes them once that
  // is over (from the alarm). Remove it with the app_db_move table once
  // every row has retired_deleted_at.
  sweepRetiredFacets(now = Date.now()): number {
    let n = 0;
    const rows = [...this.sql.exec(
      "SELECT * FROM app_db_move WHERE ok = 1 AND retired_facet IS NOT NULL AND retired_deleted_at IS NULL AND retired_until IS NOT NULL AND retired_until < ?",
      new Date(now).toISOString()
    )] as any[];
    for (const r of rows) {
      // In the trash: kept until it is restored or purged
      if (!this.app(r.app) && inTrash(this.sql, "app", r.app)) continue;
      try {
        this.state.facets?.delete(r.retired_facet);
        this.sql.exec("UPDATE app_db_move SET retired_deleted_at = ? WHERE id = ?", new Date(now).toISOString(), r.id);
        n++;
      } catch (e) {
        console.error("apps: retired facet not deleted", r.app, r.env, String(e).slice(0, 200));
      }
    }
    return n;
  }

  /** One file of a version for the edge (null when it isn't there). */
  edgeFile(filesId: string, path: string): string | null {
    return this.fileContent(String(filesId || ""), String(path || ""));
  }

  /** What the edge counted and captured since its last report
   *  (app-edge.ts): requests toward today's limit, log lines (masked and
   *  kept here, attributed to the app the edge served), app errors (last
   *  error, failure metric) and analytics hits (onHits). Returns whether
   *  today's limit is used up now. */
  async edgeReport(r: EdgeReport): Promise<ReportAnswer> {
    const tier = await this.tier();
    if (this.deleted) return { overLimit: false };
    // A report sent again (its sender didn't hear back) is counted once
    if (this.usage.isSeen(r?.id) || this.usage.wasSent(r?.retryId)) {
      const st = await this.usageStatus();
      return { overLimit: this.requestsToday() >= APP_DAILY_REQUESTS[tier] || (tier !== "paid" && this.acctOver()), ...this.budgetAnswer(st) };
    }
    const wait = this.pace.wait();
    const now = Date.now();
    const metered = (Array.isArray(r?.usage) ? r.usage.slice(0, 200) : []).map((u) => {
      // Dated by when it happened (an AppHost may hold a little a moment)
      const at = Number(u?.at);
      return { app: typeof u?.app === "string" && validAppName(u.app) ? u.app : "", m: cleanAmounts(u?.m), when: Number.isFinite(at) && at < now && at > now - 3600_000 ? at : now };
    });
    const extra = metered.reduce((n, u) => n + usageCost(u.m).total, 0);
    const k = Math.min(Math.max(Math.floor(Number(r?.requests) || 0), 0), 1_000_000);
    // (the company's own: not its owner's shared free requests)
    const shared = k - Math.min(Math.max(Math.floor(Number(r?.own) || 0), 0), k);
    const filesDelta = Number(r?.files);
    const grew = Number.isFinite(filesDelta) && filesDelta !== 0;
    // Its id and its counts in one synchronous step: a report sent again
    // after it is dropped, one that failed before it counts. With an id of
    // its own (AppHosts: it comes until its sender heard of it) written now,
    // or it throws; else in memory, where nothing can fail, and from there
    // until a write worked (writeHeld)
    if (r?.id) this.usage.addOnce(r.id, metered);
    else {
      this.usage.noteSent(r?.retryId);
      for (const u of metered) this.usage.hold(u.app, u.m, u.when);
    }
    this.heldRequests += k;
    // Blocked by traffic rules: counted per rule and day (appLogs)
    for (const x of (Array.isArray(r?.blocked) ? r.blocked : []).slice(0, 500)) {
      const rule = Number(x?.rule);
      const n = Math.min(Math.max(Math.floor(Number(x?.n) || 0), 0), 1_000_000);
      if (!n || !Number.isInteger(rule) || rule < 1 || rule > MAX_BLOCK_RULES || typeof x.app !== "string" || !validAppName(x.app) || (x.env !== "preview" && x.env !== "production")) continue;
      const kind = blockedKind(x.app, x.env, rule);
      this.heldBlocked.set(kind, (this.heldBlocked.get(kind) || 0) + n);
    }
    // The files grew or shrank (files.ts, through usageBuffer.addFiles):
    // their size is written at once, so its id too
    if (grew) this.noteFilesDelta(Math.max(-1e15, Math.min(1e15, filesDelta)));
    // Here, not after the rest of the report: that may throw
    if (!wait || grew) this.writeHeld();
    else this.armHeld();
    if (tier !== "paid" && shared > 0) await this.countAccountRequests(shared).catch((e) => console.error("apps: account requests not counted", String(e).slice(0, 200)));
    const n = this.requestsToday();
    const envOf = (e: unknown): AppEnv | null => (e === "preview" || e === "production" ? e : null);
    const said = new Set<string>();
    for (const g of (Array.isArray(r?.logs) ? r.logs : []).slice(0, 100)) {
      const env = envOf(g?.env);
      if (!env || typeof g.app !== "string" || !validAppName(g.app) || !Array.isArray(g.lines)) continue;
      const lines: CapturedLog[] = [];
      for (const l of g.lines.slice(-EDGE_REPORT_LINES)) {
        if (!l || typeof l.text !== "string" || !EDGE_LOG_LEVELS.has(l.level)) continue;
        const status = Number(l.status);
        lines.push({ at: Number(l.at) || Date.now(), level: l.level, text: capLine(l.text), status: Number.isInteger(status) ? status : null });
      }
      if (await this.recordLogs(g.app, env, lines, undefined, true)) said.add(`${g.app}:${env}`);
    }
    this.writeSoon(wait);
    for (const e of (Array.isArray(r?.errors) ? r.errors : []).slice(-5)) {
      const env = envOf(e?.env);
      if (!env || typeof e.app !== "string" || !this.app(e.app)) continue;
      // A trace's stop, one line: the visit that failed said more (its stack)
      if (said.has(`${e.app}:${env}`) && /^Stopped by the .*$/.test(String(e.message))) continue;
      // The app's own text: it may hold a secret from its env
      await this.recordError(e.app, env, (await this.masker())(String(e.message || "Error")).slice(0, 1000));
    }
    const hits = Array.isArray(r?.hits) ? r.hits.slice(0, 2000) : [];
    if (hits.length) {
      try {
        this.o.onHits?.(hits);
      } catch (e) {
        console.error("apps: onHits failed", String(e).slice(0, 200));
      }
    }
    // Looked at again when this report may cross 80% or 100% (or a second
    // after the last look)
    const c = this.usageCache?.status;
    // (with the mark-up, cost + 10% above the included amount)
    const next = c ? c.cost + (c.markup > 0 || c.cost + extra > c.included ? extra * (1 + USAGE_MARKUP_BPS / 10_000) : extra) : 0;
    // ... or may need a new hold from the wallet (close to the limit: wallet.ts holdStep)
    const crosses =
      !!c && extra > 0 && (next >= USAGE_CAPS.warnAt * c.included !== c.warn || next >= c.cap !== c.reached || (!!c.wallet?.drawable && next >= c.cap - holdStep(next).lowWater));
    const st = await this.usageStatus(crosses ? true : metered.length > 0 || grew ? "report" : false);
    this.mirrorLater();
    const overLimit = n >= APP_DAILY_REQUESTS[tier] || (tier !== "paid" && this.acctOver());
    if (overLimit !== this.wasOverLimit) this.near.changed();
    this.wasOverLimit = overLimit;
    return { overLimit, ...this.budgetAnswer(st) };
  }

  private wasOverLimit = false;
  /** Without a saved card the daily requests hold per owner account too
   *  (an account can make many free companies; review of #704): the UTC
   *  day its companies together reached APP_DAILY_REQUESTS.free */
  private acctOverDay = "";
  private acctOver(): boolean {
    return this.acctOverDay === capDay();
  }
  /** The account's key, or null when D1 doesn't say whose company this is
   *  (then the company's own count holds) */
  private async acctKey(): Promise<string | null> {
    const db = this.o.env?.DB;
    if (!db) return null;
    const key = await freeKey(db, "app_request", await this.o.companyId());
    return key.includes("_acct:") ? key : null;
  }
  /** What the edge counted, added to the account's day (one D1 write per report) */
  private async countAccountRequests(k: number): Promise<void> {
    const key = k > 0 ? await this.acctKey() : null;
    if (!key) return;
    const total = await addDailyAmount(this.o.env!.DB, key, k, capDay());
    if (total !== null && total >= APP_DAILY_REQUESTS.free) this.acctOverDay = capDay();
  }
  /** One request served here: counted in memory, batched to D1 */
  private async takeAccountRequest(): Promise<boolean> {
    if (this.acctOver()) return false;
    const key = await this.acctKey();
    if (!key) return true;
    if (fetchCounter.take(this.o.env!.DB, key, APP_DAILY_REQUESTS.free)) return true;
    this.acctOverDay = capDay();
    return false;
  }

  /** The budget part of a report's answer: reached (until when) and which
   *  stop it is (an AppHost closes its facet once per stop). */
  private budgetAnswer(st: UsageStatus): Pick<ReportAnswer, "budget" | "stop"> {
    return st.reached ? { budget: st.resetsAt, stop: this.usage.stopState().stops } : {};
  }

  /** /app-serve: a visit the worker resolved to (app, env) and forwarded:
   *  apps with a database (class App), and visits from other companies'
   *  AI (bash). Counted here one by one, with analytics (onServed). */
  async serveFromWorker(request: Request): Promise<Response> {
    const name = request.headers.get("x-app-name") || "";
    const env: AppEnv = request.headers.get("x-app-env") === "preview" ? "preview" : "production";
    const via = request.headers.get("x-app-via") || "app-host";
    const rawUrl = request.headers.get("x-app-url") || "";
    const country = request.headers.get("x-app-country") || undefined;
    if (!validAppName(name) || !/^https?:\/\//.test(rawUrl)) return notFound();
    const rec = await this.record(name, env);
    const gate = visitGate(rec, { url: new URL(rawUrl), method: request.method, via, token: request.headers.get("x-app-preview-token") });
    if ("response" in gate) return gate.response;
    const daily = APP_DAILY_REQUESTS[rec.tier];
    this.writeRequests();
    if (gate.counted && Number.isFinite(daily) && !reserveDailyCount(this.sql, "app_request", daily)) return tooManyVisits();
    if (gate.shared && rec.tier !== "paid" && !(await this.takeAccountRequest().catch(() => true))) return tooManyVisits();
    // App Provenance (app-provenance.ts): the platform's path, its Link
    const host = new URL(rawUrl).hostname;
    if (new URL(rawUrl).pathname === PROVENANCE_WELL_KNOWN) return provenanceWellKnown(provenanceUrl(rec.version, env, host));
    const appRequest = visitorRequest(request, rawUrl);
    const { response, kind, exception } = await this.serve(name, env, appRequest, {}, rec);
    const out = adjustHeaders(response, env === "preview" ? { "X-Robots-Tag": "noindex, nofollow" } : {}, provenanceUrl(rec.version, env, host));
    try {
      this.o.onServed?.({ app: name, env, via, kind: kind ?? null, request: appRequest, response: out, country, exception });
    } catch (e) {
      console.error("apps: onServed failed", String(e).slice(0, 200));
    }
    return out;
  }

  /** A request from the company itself (testApp) to one of its apps: the
   *  same rules as a visit (a preview needs its token, except on its own
   *  domain), but in-process and not counted (no daily visit, no analytics). */
  async serveForCompany(target: Pick<AppTarget, "app" | "env" | "token" | "via">, request: Request): Promise<Response> {
    const name = target.app;
    if (!validAppName(name)) return notFound();
    const a = this.app(name);
    if (!a) return name === MAIN_APP ? websiteNotLive() : notFound();
    if (target.env === "preview" && target.via !== "custom-domain" && (!a.preview_token || target.token !== a.preview_token)) return notFound();
    const { response } = await this.serve(name, target.env, request);
    return adjustHeaders(response, target.env === "preview" ? { "X-Robots-Tag": "noindex, nofollow" } : {});
  }
  // ----- Stripe events (stripe-connect.ts sends them here) -----

  /** The app environments that take a Stripe event of this type: test
   *  events go to previews, live ones to production, each to the version
   *  there now, when its openpolsia.json lists the type. */
  stripeWebhookTargets(mode: StripeMode, type: string): { app: string; env: AppEnv }[] {
    const env: AppEnv = mode === "test" ? "preview" : "production";
    const out: { app: string; env: AppEnv }[] = [];
    for (const a of [...this.sql.exec("SELECT * FROM app ORDER BY name")] as AppRow[]) {
      if (a.disabled_at) continue;
      const v = this.version(env === "preview" ? a.preview_version : a.production_version);
      const s = v ? this.stripeOf(v) : null;
      if (s?.webhook && eventMatches(s.events, type)) out.push({ app: a.name, env });
    }
    return out;
  }

  /** The apps that ask for payments, per environment (stripeStatus). */
  stripeApps(): { app: string; preview: boolean; production: boolean; webhook: string | null; events: string[] }[] {
    const out: { app: string; preview: boolean; production: boolean; webhook: string | null; events: string[] }[] = [];
    for (const a of [...this.sql.exec("SELECT * FROM app ORDER BY name")] as AppRow[]) {
      const pv = this.version(a.preview_version);
      const lv = this.version(a.production_version);
      const p = pv ? this.stripeOf(pv) : null;
      const l = lv ? this.stripeOf(lv) : null;
      if (!p && !l) continue;
      const s = (l || p)!;
      out.push({ app: a.name, preview: !!p, production: !!l, webhook: s.webhook, events: s.events });
    }
    return out;
  }

  /** The apps whose live or preview files link to Stripe-hosted payment
   *  pages (payment links, Checkout): they sell through the company's
   *  Stripe account without asking for "stripe" (a payments move says so). */
  paymentLinkApps(): string[] {
    try {
      return ([...this.sql.exec(
        `SELECT DISTINCT a.name AS name FROM app a JOIN app_version v ON v.id IN (a.production_version, a.preview_version)
         JOIN app_file f ON f.version_id = COALESCE(v.source_version, v.id)
         WHERE instr(f.content, 'buy.stripe.com/') > 0 OR instr(f.content, 'checkout.stripe.com/') > 0 ORDER BY a.name`
      )] as { name: string }[]).map((r) => r.name);
    } catch {
      return [];
    }
  }

  /** Whether its old sign-up forms save (old-forms.ts), read at most once a
   *  minute, only for a site that may be served from files. A read that
   *  failed keeps the last answer; without one it is no. */
  private oldForms: { on: boolean; at: number } | null = null;
  private async knowOldForms(v: VersionRow | undefined): Promise<void> {
    if (!v || !this.o.env?.DB || (v.kind !== "static" && this.paidCache?.value) || (this.oldForms && Date.now() - this.oldForms.at < 60_000)) return;
    const was = this.oldForms?.on;
    const on = await oldFormsOn(this.o.env.DB, await this.o.companyId()).catch((e) => {
      if (!/no such table/i.test(String(e))) console.error("apps: old forms not read", String(e).slice(0, 200));
      return was ?? false;
    });
    this.oldForms = { on, at: Date.now() };
    if (was !== undefined && was !== on) this.near.changed();
  }
  /** The owner was told, or said no: seen at once. */
  oldFormsChanged(): void {
    this.oldForms = null;
    this.recordsChanged();
  }

  /** Its apps sign in by email link only: the switch "This company holds
   *  customer data" is on and neither Google nor Microsoft has a DPA with us
   *  (subprocessors.ts). As last read, for sandboxId (synchronous); the
   *  switch itself is kept SWITCH_CACHE_MS. A failed read throws. */
  private emailOnlyNow = false;
  async emailOnly(): Promise<boolean> {
    const db = this.o.env?.DB;
    this.emailOnlyNow = !!db && !subprocessor("google-signin").dpa && !subprocessor("microsoft-signin").dpa && (await holdsCustomerData(db, await this.o.companyId()));
    return this.emailOnlyNow;
  }

  /** The company's phone key (phone-keys.ts), kept a minute; phoneChanged
   *  drops it. */
  private phoneKeyCache: { key: PhoneKey | null; at: number } | null = null;
  async phoneKey(): Promise<PhoneKey | null> {
    if (this.phoneKeyCache && Date.now() - this.phoneKeyCache.at < 60_000) return this.phoneKeyCache.key;
    // A company that holds customer data, and Twilio has no DPA with us yet
    // (subprocessors.ts): no key in its apps. That changes the sandbox id
    // (phoneTag), so warm sandboxes with the old key aren't used again (and
    // turning the switch on rotates the key at Twilio: phoneOffForCustomerData).
    // A switch that can't be read throws (SwitchUnreadable), not kept: the
    // env is built without the key (its sandbox id too: phoneTag), and the
    // next build asks again
    const companyId = await this.o.companyId();
    // An EU company: Twilio only after the founder's yes (outside-eu.ts; its
    // state unread throws too)
    if (this.o.env?.DB && ((!subprocessor("twilio").dpa && (await holdsCustomerData(this.o.env.DB, companyId))) || !(await outsideEuState(this.o.env.DB, companyId)).on)) {
      this.phoneKeyCache = { key: null, at: Date.now() };
      return null;
    }
    const key = this.o.env?.DB ? await loadPhoneKey(this.o.env, companyId).catch(() => null) : null;
    this.phoneKeyCache = { key, at: Date.now() };
    return key;
  }

  /** The owner's account secrets as this company sees them (secrets.ts
   *  accountSecretsFor: whether they reach its apps, their rows), kept
   *  ACCOUNT_SECRETS_TTL_MS for sandbox ids, records and masks; fresh: read
   *  D1 now (a sandbox's env and deployApp's check always are, so a member
   *  who just joined never gets them from an older read). A change builds
   *  the records again. A failed read: nothing reaches the apps, and the
   *  last rows read stay masked (lastAccount). */
  private accountCache: { state: AccountSecrets; at: number } | null = null;
  private lastAccount: AccountSecrets | null = null;
  async accountSecrets(fresh = false): Promise<AccountSecrets> {
    if (!fresh && this.accountCache && Date.now() - this.accountCache.at < ACCOUNT_SECRETS_TTL_MS) return this.accountCache.state;
    const companyId = await this.o.companyId();
    const failed: AccountSecrets = { ...NO_ACCOUNT_SECRETS, failed: true, version: "failed" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let state = await Promise.race([
      accountSecretsFor(this.o.env?.DB, this.sql, companyId).catch(() => failed),
      new Promise<AccountSecrets>((res) => {
        timer = setTimeout(() => res(failed), ACCOUNT_SECRETS_READ_MS);
      })
    ]);
    clearTimeout(timer);
    if (state.failed) {
      if (this.lastAccount) state = { ...this.lastAccount, on: false, enabled: false, failed: true, version: this.lastAccount.version + "|failed" };
    } else {
      this.lastAccount = state;
      // Another owner than before: the earlier owner's values stay masked, the switch is off
      if (state.ownerId) {
        await ownerSeen(this.o.env?.DB, this.sql, this.o.env?.BETTER_AUTH_SECRET || "", companyId, state.ownerId).catch((e) => console.error("apps: owner change not noted", String(e).slice(0, 200)));
        // For masking when D1 can't be read later, also after a restart
        await keepAccountMasks(this.sql, this.o.env?.BETTER_AUTH_SECRET || "", companyId, state).catch((e) => console.error("apps: account masks not kept", String(e).slice(0, 200)));
      }
    }
    const was = this.accountCache?.state.version;
    this.accountCache = { state, at: Date.now() };
    if (was !== undefined && was !== state.version) {
      this.maskCache = null;
      this.recordsChanged();
    }
    return state;
  }

  /** The owner's account secrets, this company's setting for them or its
   *  owner changed (secrets.ts accountSecretsChanged, a handover): read
   *  again on next use; sandboxes that get them start again. */
  accountSecretsChanged() {
    this.accountCache = null;
    this.maskCache = null;
    this.recordsChanged();
  }

  /** The company has a new owner (a handover, a claimed trial: CompanyDO
   *  teamOwner and /owner): account secrets reach it only once the new
   *  owner turns them on, and the old owner's values stay masked. */
  async ownerChanged(): Promise<void> {
    accountOwnerChanged(this.sql);
    this.accountSecretsChanged();
    await this.accountSecrets(true);
  }

  /** The secrets one app gets (openpolsia.json's names, each from its most
   *  specific level: secrets.ts resolveSecrets), decrypted: for its env
   *  and a platform import's token only. */
  private async appSecretValues(app: string, names: string[]): Promise<Record<string, string>> {
    if (!names.length) return {};
    return secretValuesFor(this.sql, this.o.env.BETTER_AUTH_SECRET, await this.o.companyId(), await this.accountSecrets(true), app, names);
  }

  /** phone.ts made, replaced or removed the key: every sandbox with
   *  "phone" starts again with the new one. */
  phoneChanged() {
    this.phoneKeyCache = null;
    this.emailOnlyNow = false;
    this.maskCache = null;
    this.recordsChanged();
  }

  /** An app's phone paths in one environment (the phone tool points
   *  numbers at an app's live version). */
  phoneRoutes(name: string, env: AppEnv = "production"): PhoneAppSettings | null {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a) return null;
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    return v ? this.phoneOf(v) : null;
  }

  /** The apps that ask for phone (live or preview), for the phone tool. */
  phoneApps(): { app: string; production: PhoneAppSettings | null; preview: PhoneAppSettings | null }[] {
    const out: { app: string; production: PhoneAppSettings | null; preview: PhoneAppSettings | null }[] = [];
    for (const a of [...this.sql.exec("SELECT * FROM app ORDER BY name")] as AppRow[]) {
      const lv = this.version(a.production_version);
      const pv = this.version(a.preview_version);
      const l = lv ? this.phoneOf(lv) : null;
      const p = pv ? this.phoneOf(pv) : null;
      if (l || p) out.push({ app: a.name, production: l, preview: p });
    }
    return out;
  }

  /**
   * Forward one request Twilio made for the company (checked by
   * phone-hook.ts) to an app environment's path, signed with the app's
   * PHONE_SECRET (x-phone-signature), through the same door as webhook
   * deliveries. The app's answer (TwiML, mostly) goes back to Twilio: its
   * status, type and body (at most 256 KB), within 12 seconds. moving: it
   * failed while the app moves to another company (phone-hook.ts asks again).
   */
  async deliverPhone(
    name: string,
    env: AppEnv,
    req: { method: string; path: string; query: string; contentType: string; body: string },
    slug: string
  ): Promise<{ status: number; contentType: string; body: string; error?: string; moving?: true }> {
    const moving = () => (this.moveOut.copying(name) ? { moving: true as const } : {});
    const fail = (error: string, status = 502) => ({ status, contentType: "text/plain; charset=utf-8", body: "", error, ...(status >= 500 ? moving() : {}) });
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a || a.disabled_at) return fail("The app doesn't exist or is turned off.", 404);
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v || !this.phoneOf(v)) return fail(`The ${env} version of ${name} doesn't ask for "phone".`, 404);
    if (typeof req.path !== "string" || !req.path.startsWith("/") || req.path.startsWith("//") || /[\s\\]/.test(req.path)) return fail("Bad path.", 400);
    const method = req.method === "GET" ? "GET" : "POST";
    const query = req.query ? (req.query.startsWith("?") ? req.query : "?" + req.query) : "";
    const pathAndQuery = req.path + query;
    const companyId = await this.o.companyId();
    const secret = await appPhoneSecret(this.o.env.BETTER_AUTH_SECRET, companyId, name, env);
    const body = method === "GET" ? "" : String(req.body ?? "");
    const signature = await phoneHookSignature(secret, method, pathAndQuery, body);
    const request = new Request(appUrl(name, slug, env, a.preview_token) + pathAndQuery, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": req.contentType || "application/x-www-form-urlencoded" } : {}),
        "x-phone-signature": signature,
        "user-agent": "TwilioProxy/1.1 (via OpenPolsia)"
      },
      body: method === "POST" ? body : undefined,
      redirect: "manual"
    });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = await Promise.race([
        this.serveForCompany({ app: name, env, token: a.preview_token || undefined, via: "app-host" }, request),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no answer within 12 seconds")), 12_000)))
      ]).finally(() => clearTimeout(timer));
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 256 * 1024) return fail("The app's answer is larger than 256 KB.");
      return { status: res.status, contentType: res.headers.get("content-type") || "text/xml", body: new TextDecoder().decode(buf), ...(res.status >= 500 ? moving() : {}) };
    } catch (e) {
      return fail((await this.masker())(String((e as Error)?.message || e)).slice(0, 300));
    }
  }

  // ----- Mail to an app (email/app-email.ts sends it here) -----

  /** Whether an app's live version can take the company's email: why not, or
   *  what has to happen first (its runtime is older than email). */
  mailTarget(name: string): { note?: string } | { error: string } {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a) return { error: noApp(name) };
    if (a.disabled_at) return { error: `${offLine(a)}.` };
    const v = this.version(a.production_version);
    if (!v) return { error: `${a.name} isn't live: promoteApp first.` };
    if (v.kind !== "worker") return { error: `${a.name} is a static app: only a worker app (index.js) has an email handler.` };
    return runtimeAtLeast(this.runtimeOf(v).id, EMAIL_MIN_RUNTIME)
      ? {}
      : { note: `${a.name}'s live version is from before apps could get email: deploy it again (deployApp, promoteApp). Its mail goes to the inbox until then.` };
  }

  /** The line in an app's log about an email that the company inbox has
   *  instead. `rule`: the address or catch-all that sent it here, never the
   *  sender's text. */
  async emailKept(name: string, rule: string, why: string, level: "warn" | "error" = "warn"): Promise<{ ok: false }> {
    if (this.app(name)) await this.recordLogs(name, "production", [{ at: Date.now(), level, text: `email for ${rule}: in the company inbox instead: ${why}`, status: null }]);
    return { ok: false };
  }

  /**
   * One email for an app's email handler, in its live version only: the
   * internal EMAIL_OP through its wrapper (`body`: the operation's body,
   * streamed on), as a cron's run in its sandbox or App "main", with its
   * env, secrets and limits; its console lines are in the app's logs,
   * starting with "email: ". It counts as a request of the app (the free
   * plan's day, the budget, the metering). ok: the app took it (rejected:
   * setReject). Not ok, for whatever reason: the company inbox gets it, and
   * the app's log says why. bytes: about its size; note: a warning for the
   * app's log (it isn't the original message). In app-email-run.ts, behind
   * late(): serving an app doesn't need it.
   */
  async deliverEmail(name: string, rule: string, body: ReadableStream<Uint8Array> | null, bytes: number, note?: string | null): Promise<{ ok: boolean; rejected?: true }> {
    return (await late()).deliverEmail(this, this.email, { name, rule, body, bytes, note });
  }
  /** Bytes of the emails each app has in hand (APP_EMAIL.atOnceBytes), and
   *  its limits (tests shorten them) */
  private email = { inHand: new Map<string, number>(), queueMs: APP_EMAIL.queueMs as number, runMs: APP_EMAIL.runMs as number };

  /** Send one Stripe event to an app environment's webhook path, signed in
   *  Stripe's format with the app's own secret (env.STRIPE_WEBHOOK_SECRET),
   *  through the same door as the AI's requests (a preview with its token).
   *  The answer's status, or 0 and why. */
  async deliverStripeEvent(name: string, env: AppEnv, payload: string, slug: string): Promise<{ status: number; error?: string }> {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a) return { status: 0, error: "The app no longer exists." };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    const s = v ? this.stripeOf(v) : null;
    if (!s?.webhook) return { status: 0, error: "The app no longer takes Stripe events here." };
    const signature = await this.stripe.signature(name, env, payload);
    if (!signature) return { status: 0, error: "The app has no webhook secret yet." };
    const request = new Request(appUrl(name, slug, env, a.preview_token) + s.webhook, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", "stripe-signature": signature, "user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)" },
      body: payload,
      redirect: "manual"
    });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = await Promise.race([
        this.serveForCompany({ app: name, env, token: a.preview_token || undefined, via: "app-host" }, request),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no answer within 15 seconds")), 15_000)))
      ]).finally(() => clearTimeout(timer));
      res.body?.cancel().catch(() => {});
      return res.status >= 200 && res.status < 300 ? { status: res.status } : { status: res.status, error: `The app answered ${res.status}.` };
    } catch (e) {
      return { status: 0, error: (await this.masker())(String((e as Error)?.message || e)).slice(0, 300) };
    }
  }

  /** Send one RealtimeKit event (meet-events.ts) to an app environment's
   *  "meet" webhook path, signed with its MEET_WEBHOOK_SECRET (meet.ts
   *  meetSignature), through the same door as Stripe's events. unwanted:
   *  the app takes no such event (no webhook, not in its events, gone). */
  async deliverMeetEvent(name: string, env: AppEnv, payload: string, slug: string, eventId?: string): Promise<{ status: number; error?: string; unwanted?: boolean }> {
    const a = validAppName(name) ? this.app(name) : undefined;
    if (!a || a.disabled_at) return { status: 0, error: "The app no longer exists or is turned off.", unwanted: true };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    const s = v ? this.meetOf(v) : null;
    if (!s?.webhook) return { status: 0, error: "The app takes no call events.", unwanted: true };
    let type = "";
    try {
      type = String(JSON.parse(payload)?.event || "");
    } catch {}
    if (s.events.length && !s.events.includes(type)) return { status: 0, unwanted: true };
    const secret = await meetWebhookSecret(this.o.env.BETTER_AUTH_SECRET, await this.o.companyId(), name, env);
    const request = new Request(appUrl(name, slug, env, a.preview_token) + s.webhook, {
      method: "POST",
      // The event's id: the same on every try, so the app can skip a repeat
      headers: { "content-type": "application/json; charset=utf-8", [MEET_SIGNATURE_HEADER]: await meetSignature(secret, payload), "user-agent": "OpenPolsia-Meet/1.0", ...(eventId ? { "x-openpolsia-event-id": eventId } : {}) },
      body: payload,
      redirect: "manual"
    });
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = await Promise.race([
        this.serveForCompany({ app: name, env, token: a.preview_token || undefined, via: "app-host" }, request),
        new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no answer within 15 seconds")), 15_000)))
      ]).finally(() => clearTimeout(timer));
      res.body?.cancel().catch(() => {});
      return res.status >= 200 && res.status < 300 ? { status: res.status } : { status: res.status, error: `The app answered ${res.status}.` };
    } catch (e) {
      return { status: 0, error: (await this.masker())(String((e as Error)?.message || e)).slice(0, 300) };
    }
  }

  /** Send a test event to an app's preview (for the AI): a recent real test
   *  event of this company (by id, or the newest of a type), or, when there
   *  is none, make Stripe send one by creating a test object (STRIPE_TEST_TRIGGERS). */
  async stripeTestEvent(input: { app: string; type?: string; eventId?: string; synthetic?: boolean }, slug: string): Promise<Record<string, unknown>> {
    const name = String(input.app || "").trim();
    const a = validAppName(name) ? this.app(name) : undefined;
    const v = a ? this.version(a.preview_version) : undefined;
    if (!a || !v) return { error: `No app named "${name}" with a preview. Deploy it first with deployApp.` };
    const s = this.stripeOf(v);
    if (!s?.webhook) return { error: `${name}'s preview takes no Stripe events: add "stripe": {"webhook": "/stripe/webhook", "events": [...]} to its ${this.settingsName(v)} and deploy.` };
    const type = String(input.type || "").trim();
    const eventId = String(input.eventId || "").trim();
    if (!type && !eventId) return { error: "Give the event type (e.g. checkout.session.completed) or the id of a recent event." };
    const db = this.o.env.DB;
    const companyId = await this.o.companyId();
    const ev = eventId
      ? await db.prepare("SELECT id, type, payload FROM stripe_event WHERE id = ? AND company_id = ? AND mode = 'test'").bind(eventId, companyId).first<{ id: string; type: string; payload: string }>()
      : input.synthetic
        ? null
        : await db
          .prepare("SELECT id, type, payload FROM stripe_event WHERE company_id = ? AND mode = 'test' AND type = ? ORDER BY received_at DESC LIMIT 1")
          .bind(companyId, type)
          .first<{ id: string; type: string; payload: string }>();
    if (ev) {
      if (!eventMatches(s.events, ev.type)) return { error: `${name} doesn't list ${ev.type} in its events (${s.events.join(", ")}).` };
      const r = await this.deliverStripeEvent(name, "preview", ev.payload, slug);
      await recordManualDelivery(db, { eventId: ev.id, companyId, app: name, env: "preview", type: ev.type }, r);
      return { sent: ev.id, type: ev.type, status: r.status, ...(r.error ? { error: r.error } : {}), note: "appLogs (env preview) shows what the app did with it." };
    }
    if (eventId) return { error: `No test event ${eventId} of this company in the last 7 days.` };
    const trigger = STRIPE_TEST_TRIGGERS[type];
    const synthetic = SYNTHETIC_TEST_EVENTS.includes(type);
    if (!trigger && !synthetic) {
      return {
        error: `No ${type} test event in the last 7 days, and it can't be made here (these can: ${[...Object.keys(STRIPE_TEST_TRIGGERS), ...SYNTHETIC_TEST_EVENTS].join(", ")}). Make it happen first, then send it again.`
      };
    }
    if (!eventMatches(s.events, type)) return { error: `${name} doesn't list ${type} in its events (${s.events.join(", ")}).` };
    const set = await this.stripe.ensureApp(name, "preview", s);
    const account = await getAccount(db, companyId, "test");
    if (set.error || !account) return { error: set.error || "Payments aren't set up yet." };
    // Built here from the latest real test object, sent to the preview only
    if (synthetic) {
      let built: Awaited<ReturnType<typeof syntheticTestEvent>>;
      try {
        built = await syntheticTestEvent(this.o.env, account.account_id, type);
      } catch (e) {
        return { error: `Stripe couldn't be read: ${String((e as Error)?.message || e).slice(0, 200)}` };
      }
      if ("error" in built) return built;
      const r = await this.deliverStripeEvent(name, "preview", built.payload, slug);
      await recordManualDelivery(db, { eventId: built.id, companyId, app: name, env: "preview", type }, r);
      return {
        sent: built.id,
        type,
        synthetic: true,
        from: built.from,
        status: r.status,
        ...(r.error ? { error: r.error } : {}),
        note: "A test event built from that object (metadata.openpolsia_test_event = true; it isn't at Stripe, so don't look it up there). appLogs (env preview) shows what the app did."
      };
    }
    try {
      await platformCall(this.o.env, "test", "POST", trigger.path, trigger.params, { account: account.account_id });
    } catch (e) {
      return { error: `Stripe refused the test object: ${String((e as Error)?.message || e).slice(0, 200)}` };
    }
    return { triggered: type, note: "Stripe sends the event within seconds; it reaches the preview like any other event." };
  }

  /** Serve a request with the app's current version for this environment,
   *  through the same code as the edge (serveRecord, app-serve.ts): a
   *  stateless worker runs in the same sandbox (same id, same code) as it
   *  does for visitors, only loaded here. `opts.logs` receives the log
   *  lines this request produced (testApp). `given`: the record the caller
   *  already built for this request. */
  async serve(name: string, env: AppEnv, request: Request, opts: { logs?: CapturedLog[] } = {}, given?: AppRecord): Promise<ServeResult> {
    const rec = given || (await this.record(name, env));
    // Synchronous from the record to the run: the version it names
    const a = this.app(name);
    const v = rec.version ? this.version(rec.version.id) : undefined;
    const started = Date.now();
    let ran = false;
    const out = await serveRecord(rec, request, {
      file: async (rv, path) => this.fileContent(rv.filesId, path),
      run: (req) => {
        if (!a || !v) throw new Error("This version of the app doesn't exist anymore.");
        // The company's monthly budget is reached: no app code runs
        if (rec.budget) return Promise.resolve(budgetReachedPage(rec.budget));
        ran = (!v.has_app_class || this.entryDefault(v)) && !tracedCpu(this.state.exports);
        return this.runInSandbox(a, env, v, req);
      },
      forms: (html, page) => withSavedForms(async (h, p) => (await late()).saveOldForms(h, p), html, page),
      // A sign-up on a site served from files (static-signups.ts)
      signup: async (req) =>
        handleStaticSignup(req, {
          env: this.o.env,
          companyId: await this.o.companyId(),
          app: name,
          appEnv: env,
          store: async (s, visitor) => this.staticSignup(name, env, s, visitor)
        })
    });
    // Metered (usage.ts): the request, and a stateless worker's run by its
    // wall time (an upper bound of its CPU); a class App's on its AppHost
    this.usage.add(name, { requests: 1, cpu_ms: ran ? Math.min(Math.max(Date.now() - started, 1), CPU_CHARGE_MAX_MS) : EDGE_CPU_MS });
    await this.recordLogs(name, env, out.lines, opts.logs);
    if (out.exception) {
      // The app's own text: it may hold a secret from its env
      const message = (await this.masker())(out.error || "Error").slice(0, 1000);
      await this.recordError(name, env, message);
      return { response: out.response, error: message, kind: out.kind, exception: true };
    }
    return { response: out.response, error: out.error, kind: out.kind };
  }

  /** Run a request in the app's sandbox, and keep what it logged (see
   *  runCaptured in app-serve.ts): crons, app scripts and queryAppDb.
   *  `tag` starts every line (a cron run's "cron <name>: "); `obj`: one of
   *  the app's Durable Objects (default: App "main" of a class App). */
  private async runWorker(a: AppRow, env: AppEnv, v: VersionRow, request: Request, capture?: CapturedLog[], script?: SandboxScript, tag?: string, obj?: ObjectRef): Promise<Response> {
    const lines: CapturedLog[] = [];
    try {
      return await runCaptured(() => this.runInSandbox(a, env, v, request, script, obj), request, lines);
    } finally {
      if (tag) for (const l of lines) l.text = tag + l.text;
      await this.recordLogs(a.name, env, lines, capture);
    }
  }

  /** The app's sandbox answers: a class App (or another of the app's
   *  Durable Objects, `obj`) on its AppHost; a worker without a database
   *  (or with "entry": "default", for all but internal operations)
   *  loaded here, through its entrypoint (testApp, the AI's curl, webhook
   *  deliveries, crons). `script`: a sandbox of this version plus a JS app
   *  script (runScript), started as the same object; the next normal
   *  request restarts it with the normal sandbox (its id differs). */
  private async runInSandbox(a: AppRow, env: AppEnv, v: VersionRow, incoming: Request, script?: SandboxScript, obj?: ObjectRef): Promise<Response> {
    const loader = this.o.env.LOADER;
    if (!loader) throw new Error("Worker apps aren't available here (no LOADER binding).");
    // An app's redirect is its answer, never followed here: a fetch through
    // a binding follows redirects when the request says "follow" (the
    // default), and sends the next request to the same app, so a 303 to
    // checkout.stripe.com came back as the app's own 404. testApp, webhook
    // deliveries and internal operations all get the 3xx and its Location.
    const request = incoming.redirect === "manual" ? incoming : new Request(incoming, { redirect: "manual" });
    const name = a.name;
    const companyId = await this.o.companyId();
    const tier = await this.tier();
    await this.accountSecrets().catch(() => null);
    await this.knowPays(v);
    // Payments: its key is made on first use (stripe-apps.ts; a failure
    // leaves the key out and is tried again a minute later)
    const payments = this.stripeOf(v);
    if (payments) await this.stripe.ensureApp(name, env, payments);
    // With "entry": "default" a request (not an internal operation but an
    // email) goes to the default export, as at the edge; it reaches App
    // "main" itself
    const toDefault = this.entryDefault(v) && (!request.headers.has(OP_HEADER) || request.headers.get(OP_HEADER) === EMAIL_OP);
    const target = obj || (v.has_app_class && !toDefault ? { cls: MAIN_CLASS, name: MAIN_OBJECT } : null);
    let res: Response;
    if (target) res = await this.runOnHost(a, env, v, request, target, script);
    else {
      const id = this.sandboxId(companyId, name, env, v, tier, script);
      const cpu = this.cpuOf(v);
      const worker = loader.get(id, async () => {
        const code = await this.sandboxCode(name, env, v, companyId, script);
        const classes = this.metaOf(v).classes;
        const objects = classes.length ? { ...this.hostRef(a, env, companyId), versionId: v.id, loaderId: id, tier, ...cpu, classes, ...this.storesOf(v) } : undefined;
        const bindings = sandboxBindings(this.state.exports, !!this.o.env.FILES, { companyId, app: name, env, tier, region: this.o.region ?? null }, objects, { tail: !script, cpu });
        // A script's sandbox gets only the secrets (strings): env.FILES and
        // other bindings are left out, since writes through them aren't part
        // of the script's transaction and couldn't be undone. (A secret
        // named FILES isn't passed either, as for apps.)
        return script ? { ...withBindings(code, { files: {}, gateway: bindings.gateway }, cpu), env: scriptEnv(code.env, ["FILES"]) } : withBindings(code, bindings, cpu);
      });
      const run = await runCpu(this.o.env, companyId, cpu);
      res = await worker
        .getEntrypoint(null, { limits: runLimits(run) })
        .fetch(request)
        .catch((e) => {
          throw plainStop(e, run);
        });
    }
    if (res.headers.get(SIGNUP_HEADER)) {
      this.invalidateSignups(name);
      try {
        this.o.onSignup?.(name, env);
      } catch (e) {
        console.error("apps: onSignup failed", String(e).slice(0, 200));
      }
    }
    return res;
  }

  /** One of the app's Durable Objects answers, on its AppHost. */
  private async runOnHost(a: AppRow, env: AppEnv, v: VersionRow, request: Request, target: ObjectRef, script?: SandboxScript): Promise<Response> {
    if (!this.o.env.APP_HOST) throw new Error("Apps' Durable Objects aren't available here (no APP_HOST binding).");
    const companyId = await this.o.companyId();
    const spec = await this.specFor(a, env, v, target.cls, target.name, script);
    const host = this.host(a, env, companyId, target.cls, target.name);
    if (!script) return hostOp(host, spec, request);
    // A script's sandbox: the app's code plus the script, only the secrets
    const code = await this.sandboxCode(a.name, env, v, companyId, script);
    return hostOp(host, spec, request, { code: { ...code, env: scriptEnv(code.env, ["FILES"]) }, bare: true, script: true });
  }

  /** Remember the database size of an app environment's main object
   *  (written only when it moved by 64 KB or crossed the limit, to keep
   *  writes rare). */
  private noteDbBytes(a: AppRow, env: AppEnv, bytes: number) {
    const col = env === "preview" ? "db_bytes_preview" : "db_bytes_production";
    const soft = APP_OBJECT_LIMITS[this.paidCache?.value === false ? "free" : "paid"].soft;
    const prev = Number((a as any)[col]) || 0;
    const crossed = (prev > soft) !== (bytes > soft);
    if (Math.abs(bytes - prev) < 64 * 1024 && !crossed) return;
    this.sql.exec(`UPDATE app SET ${col} = ? WHERE name = ?`, bytes, a.name);
    if (crossed && bytes > soft) {
      this.sql.exec(
        "UPDATE app SET last_error = ?, last_error_at = ?, last_error_env = ? WHERE name = ?",
        `Database full: ${mb(bytes)} of ${mb(soft)}. Only GET and HEAD requests reach the app now; delete data to free space.`,
        new Date().toISOString(),
        env,
        a.name
      );
    }
  }

  private async recordError(name: string, env: AppEnv, raw: string) {
    const message = (await this.masker())(raw);
    // The platform's log: its kind only. The text is the app's (it may hold
    // visitors' data): in the company's own object, below
    console.error("app failed", name, env, errorKind(message));
    this.sql.exec(
      "UPDATE app SET last_error = ?, last_error_at = ?, last_error_env = ? WHERE name = ?",
      message,
      new Date().toISOString(),
      env,
      name
    );
    const key = `${name}:${env}`;
    const last = this.failureRecordedAt.get(key) || 0;
    if (Date.now() - last < FAILURE_RECORD_INTERVAL_MS) return;
    this.failureRecordedAt.set(key, Date.now());
    try {
      this.o.onAppError?.(name, env);
    } catch (e) {
      console.error("apps: onAppError failed", String(e).slice(0, 200));
    }
    await recordFailure(this.o.env.DB, await this.o.companyId(), "app_failed", `${name} (${env}): ${message}`);
  }

  // ----- Reading an app's own database -----

  /** queryAppDb: one read-only SELECT on the database of an app environment
   *  (worker apps with class App). At most QUERY_MAX_ROWS rows and
   *  QUERY_MAX_BYTES of JSON; the app's wrapper rolls the query back. */
  /** The object a query or script is for: App "main" by default (a class
   *  App), or one of the app's Durable Objects that exists already. */
  private objectOf(a: AppRow, env: AppEnv, v: VersionRow, className?: string, objectName?: string): ObjectRef | { error: string } {
    const classes = this.metaOf(v).classes;
    // A D1 binding's name ("DB"): its database's object
    const d1 = !!className && !classes.includes(className) && classes.includes(D1_CLASS) && (this.configOf(v)?.d1 || []).includes(className);
    const cls = d1 ? D1_CLASS : className || MAIN_CLASS;
    const name = d1 ? className! : objectName || MAIN_OBJECT;
    if (!className && !objectName && !v.has_app_class) return { error: `The ${env} version of ${a.name} has no database (only worker apps with class App have one; give className and objectName for another Durable Object).` };
    if (!validClassName(cls) || !classes.includes(cls)) return { error: `${a.name} (${env}) has no Durable Object class ${JSON.stringify(cls)} (it exports: ${classes.join(", ") || "none"}).` };
    if (!validObjectName(name)) return { error: `Invalid object name ${JSON.stringify(name).slice(0, 80)}.` };
    if (!(cls === MAIN_CLASS && name === MAIN_OBJECT)) {
      const have = [...this.sql.exec("SELECT 1 FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ? AND incarnation = ?", a.name, env, cls, name, a.created_at)][0];
      if (!have) return { error: cls === D1_CLASS ? `${a.name} (${env}) hasn't used its D1 database ${name} yet (made by its first query, or by importAppData from "d1").` : `${a.name} (${env}) has no object ${cls} "${name}" yet (objects are made by the app, env.OBJECTS.${cls}.get("${name}")).` };
    }
    return { cls, name };
  }

  /** The Durable Objects an app environment has (besides App "main"). */
  private objectsOf(app: string, env: AppEnv): { cls: string; name: string; bytes: number }[] {
    return [...this.sql.exec(`SELECT cls, name, bytes FROM app_object WHERE app = ? AND env = ? AND NOT (cls = '${MAIN_CLASS}' AND name = '${MAIN_OBJECT}') ORDER BY cls, name LIMIT 100`, app, env)] as any[];
  }

  async queryDb(input: { name: string; env?: AppEnv; sql: string; className?: string; objectName?: string }): Promise<Record<string, unknown>> {
    const env: AppEnv = input.env === "preview" ? "preview" : "production";
    const bad = readOnlyQueryError(input.sql);
    if (bad) return { error: bad };
    const a = this.app(String(input.name || ""));
    if (!a) return { error: noApp(input.name) };
    if (a.disabled_at) return { error: `${offLine(a)}.` };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v) {
      return {
        error:
          env === "production"
            ? `${a.name} isn't live, so it has no live database yet. ${a.preview_version ? `Read its preview database with env "preview", or put it live first (promoteApp).` : `deployApp {"app": "${a.name}"}, then promoteApp.`}`
            : `${a.name} has no preview. deployApp {"app": "${a.name}"} first${a.production_version ? `, or read the live database with env "production"` : ""}.`
      };
    }
    // A site served from files: the sign-ups OpenPolsia saved for it
    // (static-signups.ts), whatever the SQL; no database of its own
    const tier = await this.tier();
    const free = tier !== "paid";
    const paused = !this.codeMayRun(v, tier);
    if (!input.className && !input.objectName && (!v.has_app_class || paused)) {
      const s = readStaticSignups(this.sql, a.name, env);
      if (!v.has_app_class || s.total) {
        const cap = STATIC_SIGNUP_LIMITS.total[free ? "free" : "paid"];
        const needs = this.freeNeedsOf(v);
        return {
          app: a.name,
          env,
          table: "signups",
          note: `${a.name} is served as files${v.has_app_class && needs ? ` (it uses ${needs.what}, which needs a saved card with a monthly top-up or auto-recharge; its own database waits for that)` : ""}: these are the sign-ups its forms posted to /signup (newest first, at most ${STATIC_SIGNUP_LIMITS.read}), whatever the SQL. The company can keep ${cap.toLocaleString("en-US")} live sign-ups in all; changeAppData deleteSignups deletes some.`,
          total: s.total,
          ...(staticSignupCount(this.sql) >= cap ? { full: true } : {}),
          rows: s.rows
        };
      }
    }
    const obj = this.objectOf(a, env, v, input.className, input.objectName);
    if ("error" in obj) return obj;
    if (paused) return paywallError(this.freeNeedsOf(v)?.feature || "database");
    const req = new Request("https://openpolsia.internal/__openpolsia/query", {
      method: "POST",
      headers: { [OP_HEADER]: "query", "Content-Type": "application/json" },
      body: JSON.stringify({ sql: input.sql.trim().replace(/;\s*$/, ""), maxRows: QUERY_MAX_ROWS, maxBytes: QUERY_MAX_BYTES })
    });
    try {
      const res = await this.runWorker(a, env, v, req, undefined, undefined, undefined, obj);
      const data = (await res.json().catch(() => ({ error: `The app answered ${res.status} without JSON.` }))) as Record<string, unknown>;
      // The app's own writes are at the object's limit this second: the read waits
      if (typeof data.error === "string" && /writes too fast/.test(data.error)) return { error: "The app is writing to this object at its limit right now. Read again in a minute." };
      // Rows the app stored may hold a secret value (also as a number, or
      // cut by the app at 2000 characters): masked like everywhere
      const mask = await this.masker();
      const which = obj.cls === MAIN_CLASS && obj.name === MAIN_OBJECT ? {} : { object: `${obj.cls}/${obj.name}` };
      // Sign-ups saved while it was served as files (the free plan): kept
      // beside its own database, never moved into it
      const before = which.object ? { total: 0, rows: [] } : readStaticSignups(this.sql, a.name, env, 50);
      const saved = before.total
        ? { savedWhileStatic: { note: "Sign-ups saved while this app was served as files (not in its own database), newest first. changeAppData deleteSignups deletes them.", total: before.total, rows: before.rows } }
        : {};
      return { app: a.name, env, ...which, ...(mapStrings(data, (t) => this.maskCutTail(mask(t))) as Record<string, unknown>), ...saved };
    } catch (e) {
      return { error: (await this.masker())(String((e as Error)?.message || e)).slice(0, 300) };
    }
  }

  /** A sign-up on a site served from files (static-signups.ts: the edge
   *  through the company DO, or serve here): stored within the plan's
   *  limits; a new one starts the founder's sign-up routine. */
  async staticSignup(app: string, env: AppEnv, s: StaticSignup, visitor: string): Promise<StaticSignupAnswer> {
    const a = this.app(app);
    if (!a || a.disabled_at) return { ok: false, error: "This site isn't taking sign-ups right now.", status: 404 };
    const out = storeStaticSignup(this.sql, a.name, env, await this.tier(), s, visitor);
    if (out.ok && out.added) {
      this.invalidateSignups(a.name);
      try {
        this.o.onSignup?.(a.name, env);
      } catch (e) {
        console.error("apps: onSignup failed", String(e).slice(0, 200));
      }
    }
    return out;
  }

  /** deleteSignups: some of the sign-ups OpenPolsia saved for an app. */
  deleteStaticSignups(app: string, env: AppEnv, by: { emails?: string[]; before?: string }): number {
    const n = deleteSomeStaticSignups(this.sql, app, env, by);
    if (n) this.invalidateSignups(app);
    return n;
  }

  private invalidateSignups(name: string) {
    for (const k of [...this.signupCache.keys()]) if (k.startsWith(name + ":")) this.signupCache.delete(k);
  }

  // ----- App scripts (app-scripts.ts) -----

  /** runAppScript: run the current content of apps/<app>/scripts/<name>
   *  against one environment's database, in one transaction. Production
   *  needs a successful preview run of the same content, and the object's
   *  point-in-time bookmark is taken first (its undo, restoreFromCard).
   *  withoutUndo is ignored (every production run has its undo now).
   *  `who`: the chat or task. */
  async runScript(input: { app: string; script: string; env: string; withoutUndo?: boolean; className?: string; objectName?: string }, who: string, slug = "", by: PutBy = OWNER_PUT): Promise<Record<string, unknown>> {
    if (this.moveOut.isMoving(String(input.app || ""))) return { error: MOVING_ERROR(String(input.app)) };
    const env: AppEnv | null = input.env === "preview" || input.env === "production" ? input.env : null;
    if (!env) return { error: 'env must be "preview" or "production".' };
    const a = this.app(String(input.app || ""));
    if (!a) return { error: noApp(input.app) };
    if (a.disabled_at) return { error: `${offLine(a)}.` };
    if ((await this.usageStatus()).reached) return { error: "The company's monthly budget for apps is reached: scripts wait until next month." };
    const p = scriptPath(input.script, a.folder);
    if ("error" in p) return p;
    const title = `${a.folder}/${p.path}`;
    const doc = [...this.sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as { content: string } | undefined;
    if (!doc) return { error: `There is no ${title}. Write the script there first (writeFile), then run it.` };
    const content = String(doc.content);
    if (!content.trim()) return { error: `${title} is empty.` };
    if (utf8Bytes(content) > SCRIPT_LIMITS.maxBytes) return { error: `${title} is over ${SCRIPT_LIMITS.maxBytes / 1024} KB. Split it into smaller scripts.` };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v) return { error: env === "production" ? `${a.name} isn't live, so it has no live database.` : `${a.name} has no preview. Deploy it first (deployApp).` };
    const obj = this.objectOf(a, env, v, input.className, input.objectName);
    if ("error" in obj) return obj;
    const objTag = obj.cls === MAIN_CLASS && obj.name === MAIN_OBJECT ? null : `${obj.cls}/${obj.name}`;
    const tier = await this.tier();
    // Without a card: App "main" of a version that runs free (scripts copy
    // a static site's sign-ups in, the signup-form recipe)
    if (!this.codeMayRun(v, tier) || (tier !== "paid" && objTag)) return paywallError(this.freeNeedsOf(v)?.feature || "database");

    let statements: string[] = [];
    if (p.kind === "sql") {
      statements = splitSql(content);
      if (!statements.length) return { error: `${title} has no SQL statements.` };
      if (statements.length > SCRIPT_LIMITS.maxStatements) return { error: `${title} has ${statements.length} statements; at most ${SCRIPT_LIMITS.maxStatements}.` };
      const bad = forbiddenStatement(statements);
      if (bad) return { error: bad };
    } else {
      const bad = (await late()).badImports(content);
      if (bad.length) return { error: `${title} imports ${bad.map((b) => `"${b}"`).join(", ")}: a script can only import files of the app folder.` };
      if (!exportsDefaultFunction(content)) {
        return { error: `${title} must export its work as a function: export default async function (db, env) { db.exec("UPDATE ...") } (db is the app's this.ctx.storage.sql).` };
      }
      // A JS script runs with the version's env: a member's own code never
      // sees the secrets an admin's or the owner's version gets (trusted)
      await this.settleTrust();
      if (by.role === "member" && this.trusted(v) && v.kind === "worker" && (this.secretsOf(v).length || this.phoneOf(v) || (env === "production" && this.stripeOf(v)))) {
        return { error: "A JS script here runs with secrets: an admin or the owner runs it. SQL works, or deploy the preview yourself first." };
      }
    }
    const hash = await scriptHash(content);
    // What a preview run proves (kind, path, content; for JS also the app
    // version it imports from)
    const proof = await proofHash(p.kind, p.path, content, v.hash, objTag);

    // Preview first: production runs only what ran OK on preview lately
    if (env === "production") {
      const pv = this.version(a.preview_version);
      if (!pv || !(objTag ? this.metaOf(pv).classes.includes(obj.cls) : pv.has_app_class)) {
        return { error: `${a.name} has no preview database. Deploy a preview (deployApp) and run the script there first (changeAppData script env "preview"), then on production.` };
      }
      const since = new Date(Date.now() - PROOF_DAYS * 86400_000).toISOString();
      const proved = [...this.sql.exec(
        "SELECT 1 FROM app_script_run WHERE app = ? AND env = 'preview' AND proof = ? AND ok = 1 AND started_at >= ? LIMIT 1",
        a.name,
        proof,
        since
      )][0];
      if (!proved) {
        const last = [...this.sql.exec("SELECT hash, proof, ok, started_at FROM app_script_run WHERE app = ? AND env = 'preview' AND path = ? ORDER BY started_at DESC LIMIT 1", a.name, p.path)][0] as
          | { hash: string; proof: string | null; ok: number | null; started_at: string }
          | undefined;
        const why = !last
          ? "It hasn't run on preview yet."
          : last.hash !== hash
            ? `${p.path} changed after its last preview run, so that run doesn't count.`
            : last.ok !== 1
              ? "Its preview run didn't succeed."
              : last.started_at < since
                ? `Its preview run is older than ${PROOF_DAYS} days.`
                : "The preview runs another version of the app than live, and a JS script runs with the app's code: promote the preview first, or run it on preview again once both are the same version.";
        return { error: `Run this exact script on the preview first (changeAppData script with env "preview"). ${why} Production only runs what ran OK on preview.`, preview_required: true };
      }
    }

    const key = `${a.name}:${env}:${obj.cls}:${obj.name}`;
    if (this.scriptBusy.has(key)) return { error: `A script is still running on ${a.name}'s ${env} database${objTag ? ` (${objTag})` : ""}. Wait for it, then try again.` };
    const id = crypto.randomUUID();
    this.scriptBusy.set(key, id);
    const release = () => {
      if (this.scriptBusy.get(key) === id) this.scriptBusy.delete(key);
    };
    // The undo: the object's bookmark of right now, before the script
    // (kept here, not in the object, which an undo rewinds)
    let bookmark: string | null = null;
    let undoObject: string | null = null;
    if (env === "production") {
      const b = await this.objectBookmark(a, obj);
      if ("error" in b && UNDO_REFUSED[b.error]) b.error = UNDO_REFUSED[b.error];
      if ("error" in b) {
        release();
        return { error: `Nothing ran: the undo point of ${a.name}'s live database${objTag ? ` (${objTag})` : ""} couldn't be taken (${b.error}). Try again in a minute.` };
      }
      bookmark = b.bookmark;
      undoObject = b.object || null;
    }
    const started = Date.now();
    this.sql.exec(
      "INSERT INTO app_script_run (id, app, env, path, hash, proof, started_at, who, obj, bookmark, undo_object) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      a.name,
      env,
      p.path,
      hash,
      proof,
      new Date(started).toISOString(),
      String(who || "AI").slice(0, 200),
      objTag,
      bookmark,
      undoObject
    );
    this.pruneRuns(a.name);
    const req = new Request("https://openpolsia.internal/__openpolsia/script", {
      method: "POST",
      headers: { [OP_HEADER]: SCRIPT_OP, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: p.kind, statements })
    });
    const logs: CapturedLog[] = [];
    const settled = (async () => {
      let data: Record<string, any>;
      try {
        const res = await this.runWorker(a, env, v, req, logs, p.kind === "js" ? { path: p.path, source: (await late()).scriptSource(p.path, content, this.versionPaths(v)), hash } : undefined, undefined, obj);
        data = (await res.json().catch(() => ({ ok: false, error: `The app answered ${res.status} without a result.` }))) as Record<string, any>;
      } catch (e) {
        data = { ok: false, error: String((e as Error)?.message || e).slice(0, 2000) };
      }
      // A JS script's sandbox goes: timers or promises it left can't write
      // after the commit, and the next request starts the normal sandbox
      if (p.kind === "js") this.stopFacet(a, env, obj);
      return this.finishRun(id, a.name, env, p.path, data, logs, Date.now() - started);
    })().finally(release);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), this.scriptTimeoutMs)));
    const done = await Promise.race([settled, timedOut]);
    clearTimeout(timer);
    this.changed();
    if (!done) {
      // Stop it: the facet is aborted, so its transaction rolls back (while
      // it ran, the app's other requests waited)
      this.stopFacet(a, env, obj);
      release();
      this.sql.exec(
        "UPDATE app_script_run SET finished_at = ?, ok = 0, error = ? WHERE id = ? AND finished_at IS NULL",
        new Date().toISOString(),
        `Stopped after ${this.scriptTimeoutMs / 1000} seconds.`,
        id
      );
      settled.catch(() => {});
      return {
        run: id,
        ok: false,
        status: "stopped",
        error: `No answer within ${this.scriptTimeoutMs / 1000} seconds: the script was stopped and its transaction rolled back, so nothing changed. While a script runs the app's other requests wait: change fewer rows per run (several smaller scripts), then run it again.`
      };
    }
    return { run: id, app: a.name, env, ...(objTag ? { object: objTag } : {}), script: p.path, hash: hash.slice(0, 12), ...done, ms: Date.now() - started };
  }

  /** Wall time a script may take (tests make it shorter). */
  scriptTimeoutMs: number = SCRIPT_LIMITS.timeoutMs;

  /** Abort an app environment's object (a script's sandbox, or after a
   *  restore; in the background: its open transaction rolls back): its next
   *  request starts it again from the normal sandbox. */
  private stopFacet(a: AppRow, env: AppEnv, obj: ObjectRef = { cls: MAIN_CLASS, name: MAIN_OBJECT }) {
    const now = this.app(a.name) || a;
    const p = (async () => this.host(now, env, await this.o.companyId(), obj.cls, obj.name).abortApp("The app script finished or was stopped."))().catch((e) =>
      console.error("apps: object abort failed", String(e).slice(0, 200))
    );
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** The point-in-time bookmark of one object of an app's live version
   *  (its AppHost), or why not. */
  private async objectBookmark(a: AppRow, obj: ObjectRef): Promise<{ bookmark: string; object?: string } | { error: string }> {
    try {
      const b = await this.host(a, "production", await this.o.companyId(), obj.cls, obj.name).bookmark();
      return "error" in b || b.bookmark ? (b as { bookmark: string; object?: string } | { error: string }) : { error: "none" };
    } catch (e) {
      return { error: String((e as Error)?.message || e).slice(0, 300) };
    }
  }

  /** Store a run's outcome (also when it ends after runScript stopped
   *  waiting) and log one line about it; returns what the AI gets. */
  private async finishRun(id: string, app: string, env: AppEnv, path: string, data: Record<string, any>, logs: CapturedLog[], ms: number): Promise<Record<string, unknown>> {
    const mask = await this.logMask();
    const ok = data.ok === true;
    const rawError = ok ? null : String(data.error || "The script failed.");
    const error = rawError ? mask(rawError).slice(0, 2000) : null;
    const rowsChanged = ok ? Math.max(0, Number(data.rowsChanged) || 0) : 0;
    const consoleLines = logs.filter((l) => l.level !== "request");
    const output = consoleLines.length ? formatLogLines(consoleLines.map((l) => ({ at: new Date(l.at).toISOString(), level: l.level, status: null, text: l.text }))).slice(0, SCRIPT_LIMITS.outputChars) : null;
    this.sql.exec(
      "UPDATE app_script_run SET finished_at = ?, ok = ?, error = ?, rows_changed = ?, output = ? WHERE id = ?",
      new Date().toISOString(),
      ok ? 1 : 0,
      error,
      rowsChanged,
      output,
      id
    );
    await this.recordLogs(app, env, [
      { at: Date.now(), level: ok ? "info" : "error", text: `Script ${path} ${ok ? `ran: ${rowsChanged} row${rowsChanged === 1 ? "" : "s"} changed` : "failed and was rolled back"} (${ms}ms, run ${id.slice(0, 8)})` }
    ]);
    if (ok) this.invalidateSignups(app);
    this.changed();
    const out: Record<string, unknown> = { ok, rowsChanged };
    if (ok && Number.isFinite(Number(data.statements))) out.statements = Number(data.statements);
    if (ok && Array.isArray(data.rows)) {
      // Rows of the last statement (column names included): what the app
      // and its visitors stored, so one untrusted block, capped
      const rows = (data.rows as unknown[]).slice(0, SCRIPT_LIMITS.resultRows);
      const columns = Array.isArray(data.columns) ? (data.columns as unknown[]).slice(0, 100).map(String) : [];
      let text = mask(JSON.stringify({ columns, rows }));
      if (text.length > 8000) text = text.slice(0, 8000) + "...";
      out.rows = wrapUntrusted(`rows of the last statement of ${path}, from the app ${app}'s database`, text);
      out.rowCount = rows.length;
      if (data.rowsTruncated || (data.rows as unknown[]).length > rows.length) out.rowsTruncated = true;
    }
    if (data.value !== undefined) out.returned = wrapUntrusted(`what the script ${path} returned`, mask(String(data.value)));
    if (output) out.output = wrapUntrusted(`console output of the script ${path} (${env})`, output);
    // An error can quote stored data (a trigger's message, a value)
    if (error) out.error = wrapUntrusted(`error of the script ${path}`, error);
    if (ok && env === "production") {
      const run = [...this.sql.exec("SELECT * FROM app_script_run WHERE id = ?", id)][0] as ScriptRunRow | undefined;
      const until = run ? undoUntil(run) : null;
      out.undo = until
        ? `Possible until ${until.slice(0, 10)} (run ${id}): changeAppData undoScript {app, run} asks the founder to put this object back to right before the run, all of its data (tables and key-value data); what was saved since is lost too. Other objects and what the script sent out aren't undone.`
        : "None.";
    }
    out.next = !ok
        ? "Nothing was changed: the whole script was rolled back. Fix it (appLogs shows its console output) and run it on preview again."
        : env === "preview"
          ? "Check the preview data (queryAppDb env preview). Then run the same script on production; ask the founder first if it deletes data, changes many rows or the schema of live data."
          : "Check the live data with queryAppDb and tell the founder what changed.";
    return out;
  }

  /** Runs beyond SCRIPT_LIMITS.keepRuns per app go (the oldest). */
  private pruneRuns(app: string) {
    this.sql.exec(
      "DELETE FROM app_script_run WHERE app = ? AND id NOT IN (SELECT id FROM app_script_run WHERE app = ? ORDER BY started_at DESC LIMIT ?)",
      app,
      app,
      SCRIPT_LIMITS.keepRuns
    );
  }

  /** appScriptRuns: the last runs of an app (newest first). */
  scriptRuns(app: string, limit = 20): Record<string, unknown> {
    const a = this.app(String(app || ""));
    if (!a) return { error: noApp(app) };
    const rows = [...this.sql.exec("SELECT * FROM app_script_run WHERE app = ? ORDER BY started_at DESC LIMIT ?", a.name, Math.min(Math.max(Number(limit) || 20, 1), 50))] as ScriptRunRow[];
    return {
      app: a.name,
      runs: rows.map((r) => {
        const view: Record<string, unknown> = runView(r);
        // A script's error can quote data: app output
        if (r.error) view.error = wrapUntrusted(`error of the script ${r.path}`, r.error);
        return view;
      })
    };
  }

  /** The last runs for the app card (no error text, no output). */
  private recentRuns(app: string) {
    return ([...this.sql.exec("SELECT * FROM app_script_run WHERE app = ? ORDER BY started_at DESC LIMIT 3", app)] as ScriptRunRow[]).map((r) => {
      const v = runView(r);
      return { id: v.id, env: v.env, script: v.script, status: v.status, rowsChanged: v.rowsChanged, startedAt: v.startedAt, undoUntil: v.undoUntil, restoredAt: v.restoredAt };
    });
  }

  /** A production run that can still be undone, or why not. */
  private restorableRun(app: string, runId: string): ScriptRunRow | { refused: string; close?: boolean } {
    const id = String(runId || "").trim();
    const r = [...this.sql.exec(
      "SELECT * FROM app_script_run WHERE app = ? AND (id = ? OR (length(?) >= 8 AND substr(id, 1, length(?)) = ?)) ORDER BY started_at DESC LIMIT 2",
      app,
      id,
      id,
      id,
      id
    )] as ScriptRunRow[];
    if (r.length !== 1) return { refused: r.length ? "More than one run starts with that id: give the full run id (appLogs scriptRuns)." : `No script run ${id} for ${app} (appLogs scriptRuns lists them).`, close: true };
    const run = r[0];
    if (run.env !== "production") return { refused: "Only production runs can be undone (a preview database can be fixed with another script).", close: true };
    if (run.ok !== 1) return { refused: "That run didn't change anything (it failed and was rolled back).", close: true };
    if (run.restored_at) return { refused: `The database was already put back to before that run (${run.restored_at}).`, close: true };
    if (!run.bookmark) return { refused: "That run was made before undo by the object's history (it had a restore point, which can't be put back anymore). Fix the data with another script instead.", close: true };
    if (!undoUntil(run)) return { refused: `That run is older than ${UNDO_DAYS} days: Cloudflare keeps an object's history 30 days (undo stops a day before), so it can't be undone anymore. Fix the data with another script instead.`, close: true };
    return run;
  }

  /** restoreAppDb: a founder-only card that puts an app's live object back
   *  to right before one production run. */
  requestRestore(input: { app: string; run: string }, slug: string): Record<string, unknown> {
    const a = this.app(String(input.app || ""));
    if (!a) return { error: noApp(input.app) };
    const run = this.restorableRun(a.name, input.run);
    if ("refused" in run) return { error: run.refused };
    if (this.moveOut.isMoving(a.name)) return { error: UNDO_MOVING(a.name) };
    const waiting = ([...this.sql.exec("SELECT payload FROM card WHERE status = 'pending' AND kind = 'decision'")] as any[]).some((c) => {
      try {
        const p = JSON.parse(c.payload || "{}");
        return p._action === APP_RESTORE_DB_ACTION && p.run === run.id;
      } catch {
        return false;
      }
    });
    if (waiting) return { error: "A card to undo this run is already waiting for the founder." };
    const at = run.started_at.slice(0, 16).replace("T", " ");
    const objTag = String((run as any).obj || "");
    const what = objTag ? `the object ${objTag} of ${a.name}` : `the live database of ${a.name}`;
    const out = createCard(
      this.sql,
      slug,
      {
        kind: "decision",
        title: `Undo the script ${run.path} on ${a.name === MAIN_APP ? "the website" : a.name}?`,
        body:
          `This puts ${what} back to how it was right before ${run.path} ran (${at} UTC): all of its data. ` +
          `Everything saved there after that is lost: the script's changes, later script runs, and what visitors saved since (sign-ups, orders, messages). This can't be undone.`,
        payload: { app: a.name, run: run.id, _action: APP_RESTORE_DB_ACTION }
      },
      "operator",
      { allowAction: true }
    );
    if ("error" in out) return out;
    this.changed();
    return {
      cardId: out.card.id,
      undoUntil: undoUntil(run),
      note: "The founder decides it in listApprovals; nothing changes until they approve. Tell them why you propose it."
    };
  }

  /** An old card to run a script without a restore point: not needed
   *  anymore (every production run can be undone), so it closes. */
  allowNoUndoFromCard(_payload: Record<string, unknown>): { result: string } | { error: string; close?: boolean } {
    return { error: "Not needed anymore: every script run on live data can be undone now, so the AI runs it without this.", close: true };
  }

  /** Wait between checks while the object restarts after an undo (tests
   *  make it shorter), and how long in all. */
  undoPollMs = 250;
  undoWaitMs = 15_000;

  /** The founder approved an undo: the run's object goes back to its
   *  bookmark (app-host.ts undo). After the restart its alarm is the
   *  earlier of the bookmark's and the one of just before (rows that came
   *  back may wait for the bookmark's; a newer one must not be lost), and a
   *  freeze that came back goes (there was none just before: refused then). */
  async restoreFromCard(payload: Record<string, unknown>): Promise<{ result: string } | { error: string; close?: boolean }> {
    const name = String(payload.app || "");
    const a = this.app(name);
    if (!a) return { error: "This app doesn't exist anymore.", close: true };
    // Not during a move: it copies this object (an undo waits until it is done)
    if (this.moveOut.isMoving(name)) return { error: UNDO_MOVING(name) };
    if (a.disabled_at) return { error: `${offLine(a)}.` };
    const run = this.restorableRun(a.name, String(payload.run || ""));
    if ("refused" in run) return { error: run.refused, close: run.close };
    // The app was made again since (deleted, a new one of the same name)
    if (Date.parse(a.created_at) > Date.parse(run.started_at)) return { error: "This app was made again after that run: its object isn't the one the script ran on.", close: true };
    const v = this.version(a.production_version);
    // The object the run changed (App "main" unless it says another)
    const tag = String((run as any).obj || "");
    const obj: ObjectRef = tag.includes("/") ? { cls: tag.split("/")[0], name: tag.slice(tag.indexOf("/") + 1) } : { cls: MAIN_CLASS, name: MAIN_OBJECT };
    const main = obj.cls === MAIN_CLASS && obj.name === MAIN_OBJECT;
    if (!v || !(main ? v.has_app_class : this.metaOf(v).classes.includes(obj.cls))) return { error: "This app has no live database now.", close: true };
    const tier = await this.tier();
    if (!this.codeMayRun(v, tier) || (tier !== "paid" && !main)) return { ...paywallError(this.freeNeedsOf(v)?.feature || "database"), close: true };
    const key = `${a.name}:production:${obj.cls}:${obj.name}`;
    if (this.scriptBusy.has(key)) return { error: "A script is running on this database right now. Try again in a minute." };
    const token = `restore:${run.id}`;
    this.scriptBusy.set(key, token);
    const what = main ? "the live database" : `the object ${tag}`;
    try {
      const companyId = await this.o.companyId();
      const spec = await this.specFor(a, "production", v, obj.cls, obj.name);
      const stub = () => this.host(a, "production", companyId, obj.cls, obj.name);
      const mark = `${run.id}:${crypto.randomUUID()}`;
      const alarmOf = (h: AppHostStub) => h.alarmOp(spec, "get", null).catch(() => null);
      const before = await alarmOf(stub());
      let r: Awaited<ReturnType<AppHostStub["undo"]>>;
      try {
        r = await stub().undo(String(run.bookmark), mark, run.undo_object ?? undefined);
      } catch (e) {
        r = { error: String((e as Error)?.message || e).slice(0, 300) };
      }
      if (!("ok" in r)) {
        const why = "error" in r ? UNDO_REFUSED[r.error] || r.error.slice(0, 300) : UNDO_REFUSED.busy;
        await this.recordLogs(a.name, "production", [{ at: Date.now(), level: "error", text: `Undo of ${run.path} failed: ${why}` }]);
        return { error: `Nothing was changed: ${why}` };
      }
      const redo = r.redo || null;
      // Asked until the new instance answers
      let after: Awaited<ReturnType<AppHostStub["undo"]>> = { restarting: true };
      const until = Date.now() + this.undoWaitMs;
      while ("restarting" in after && Date.now() < until) {
        await new Promise((res) => setTimeout(res, this.undoPollMs));
        after = await stub()
          .undo("", mark)
          .catch(() => ({ restarting: true }) as const);
      }
      if ("error" in after) {
        await this.recordLogs(a.name, "production", [
          { at: Date.now(), level: "error", text: `Undo of ${run.path} didn't happen: the object started again without going back (Cloudflare may still put it back at a later restart)` }
        ]);
        return { error: UNDO_REFUSED[after.error] || after.error.slice(0, 300) };
      }
      const now = new Date().toISOString();
      this.sql.exec("UPDATE app_script_run SET restored_at = ?, redo_bookmark = ? WHERE id = ?", now, redo, run.id);
      // Later runs on this object went back with it: nothing of them to undo
      this.sql.exec(
        "UPDATE app_script_run SET restored_at = ? WHERE app = ? AND env = 'production' AND IFNULL(obj, '') = ? AND started_at > ? AND ok = 1 AND restored_at IS NULL",
        now,
        a.name,
        tag,
        run.started_at
      );
      if (!("restarting" in after)) {
        const h = stub();
        await h.unfreeze().catch(() => {});
        const back = await alarmOf(h);
        const earliest = [back, before].filter((t): t is number => typeof t === "number").sort((x, y) => x - y)[0];
        if (earliest !== undefined && earliest !== back) await h.alarmOp(spec, "set", earliest).catch((e) => console.error("apps: alarm not set after undo", String(e).slice(0, 200)));
      }
      this.invalidateSignups(a.name);
      const slow = "restarting" in after;
      await this.recordLogs(a.name, "production", [
        {
          at: Date.now(),
          level: slow ? "error" : "info",
          text: `${main ? "Database" : `Object ${tag}`} put back to before ${run.path} ran (run ${run.id.slice(0, 8)}), approved by the founder${slow ? "; it hadn't restarted yet after " + this.undoWaitMs / 1000 + " s (its alarm and freeze are as at the bookmark)" : ""}`
        }
      ]);
      this.changed();
      return {
        result:
          `Put ${what} back to before ${run.path} ran (${run.started_at.slice(0, 16).replace("T", " ")} UTC): all of its data.` +
          (slow ? " It is still starting again: check it in a minute (queryAppDb)." : "")
      };
    } finally {
      if (this.scriptBusy.get(key) === token) this.scriptBusy.delete(key);
    }
  }

  // ----- Crons (app-crons.ts) -----

  /** Wall time of a cron run (tests make it shorter). */
  cronTimeoutMs: number = CRON_LIMITS.timeoutMs;
  /** How long runAppCron waits for a run's result (tests make it shorter). */
  cronAnswerMs: number = CRON_LIMITS.answerMs;

  /**
   * Make the live schedule (app_cron) of an app match its production
   * version's crons: after a promote or a rollback, and when an app was
   * turned back on (`restart`: every cron starts at its next time from now).
   * A cron whose schedule didn't change keeps its next time; a new or
   * changed one starts at its next time from now; one that is gone is
   * removed. Synchronous.
   */
  syncCrons(name: string, opts: { restart?: boolean } = {}, now = Date.now()) {
    const a = this.app(name);
    const v = a && this.version(a.production_version);
    const want = v ? this.cronsOf(v) : [];
    const have = new Map(([...this.sql.exec("SELECT name, schedule FROM app_cron WHERE app = ?", name)] as any[]).map((r) => [String(r.name), String(r.schedule)]));
    let changed = false;
    for (const n of have.keys()) {
      if (want.some((c) => c.name === n)) continue;
      this.sql.exec("DELETE FROM app_cron WHERE app = ? AND name = ?", name, n);
      changed = true;
    }
    // At most CRON_LIMITS.perCompany live crons for the company (deploy
    // checks it; another app promoted meanwhile can still fill it up)
    let room = CRON_LIMITS.perCompany - this.cronCountBesides(name);
    const left: string[] = [];
    for (const c of want) {
      if (room <= 0) {
        if (have.has(c.name)) this.sql.exec("DELETE FROM app_cron WHERE app = ? AND name = ?", name, c.name);
        left.push(c.name);
        changed = true;
        continue;
      }
      room--;
      if (have.get(c.name) === c.schedule && !opts.restart) continue;
      const next = nextRunOf(c.schedule, now);
      if (next === null) {
        this.sql.exec("DELETE FROM app_cron WHERE app = ? AND name = ?", name, c.name);
        continue;
      }
      this.sql.exec(
        "INSERT INTO app_cron (app, name, schedule, next_at) VALUES (?, ?, ?, ?) ON CONFLICT(app, name) DO UPDATE SET schedule = excluded.schedule, next_at = excluded.next_at",
        name,
        c.name,
        c.schedule,
        next
      );
      changed = true;
    }
    if (left.length) {
      void this.recordLogs(name, "production", [{ at: now, level: "warn", text: `crons ${left.slice(0, 5).join(", ")}${left.length > 5 ? ` and ${left.length - 5} more` : ""}: not scheduled, the company has ${CRON_LIMITS.perCompany} live crons (the most)` }]);
    }
    if (!changed) return;
    // A changed schedule is worth another look at the plan
    this.resumeCrons(now);
    this.o.onCronsChanged?.();
  }

  /** Live crons of the company's other apps (app_cron). */
  private cronCountBesides(app: string): number {
    const r = [...this.sql.exec("SELECT COUNT(*) AS n FROM app_cron WHERE app != ?", app)][0] as { n: number } | undefined;
    return Number(r?.n) || 0;
  }

  /** Why the company's crons are paused now (app_cron_state), or null. A
   *  daily-limit pause of an earlier UTC day ends here: every cron then
   *  starts at its next time from that day's end (no catch-up of the
   *  runs it skipped). */
  cronPause(now = Date.now()): CronPause | null {
    const row = [...this.sql.exec("SELECT value FROM app_cron_state WHERE key = 'pause'")][0] as { value: string } | undefined;
    if (!row) return null;
    let pause: CronPause | null = null;
    try {
      pause = JSON.parse(row.value);
    } catch {}
    if (!pause || (pause.reason !== "plan" && pause.reason !== "limit")) {
      this.sql.exec("DELETE FROM app_cron_state WHERE key = 'pause'");
      return null;
    }
    const today = new Date(now).toISOString().slice(0, 10);
    if (pause.reason === "limit" && pause.day < today) {
      this.sql.exec("DELETE FROM app_cron_state WHERE key = 'pause'");
      this.restartCrons(Date.parse(pause.day + "T00:00:00Z") + 86400_000 - 1);
      return null;
    }
    return pause;
  }

  private pauseCrons(reason: CronPause["reason"], now = Date.now()) {
    const value = JSON.stringify({ reason, day: new Date(now).toISOString().slice(0, 10) });
    this.sql.exec("INSERT INTO app_cron_state (key, value) VALUES ('pause', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", value);
    // The plan paused: runs going stop too (the daily limit lets them end)
    if (reason === "plan") this.stopCronRuns("The company's plan is paused.");
  }

  /** Runs going (of these apps, else all) are stopped by their runners
   *  (AppCronRunner.abort), in the background: the app was deleted or
   *  turned off, the company deleted, the plan paused. Each runner reports
   *  its run as stopped (failed, without setting the app's error). */
  private stopCronRuns(reason: string, apps?: AppRow[]) {
    const ns = this.o.env?.APP_CRON && inRegion(this.o.env.APP_CRON, this.o.region);
    if (!ns) return;
    const list = apps || ([...this.sql.exec("SELECT * FROM app")] as AppRow[]);
    const runs: { run: string; key: string; env: AppEnv; name: string; slot: number }[] = [];
    for (const a of list) {
      for (const r of [...this.sql.exec("SELECT id, env, name, slot FROM app_cron_run WHERE app = ? AND ok IS NULL AND slot IS NOT NULL", a.name)] as { id: string; env: AppEnv; name: string; slot: number }[]) {
        runs.push({ run: r.id, key: a.facet_key || a.name, env: r.env, name: r.name, slot: Number(r.slot) });
      }
    }
    if (!runs.length) return;
    const p = (async () => {
      const companyId = await this.o.companyId();
      for (const r of runs) {
        const stub = ns.get(ns.idFromName(cronRunnerName({ companyId, key: r.key, env: r.env }, r.name, r.slot))) as unknown as { abort(run: string, reason: string): Promise<boolean> };
        await stub.abort(r.run, reason).catch((e) => console.error("apps: cron run not stopped", String(e).slice(0, 200)));
      }
    })().catch((e) => console.error("apps: cron runs not stopped", String(e).slice(0, 200)));
    try {
      this.o.state.waitUntil?.(p);
    } catch {}
  }

  /** End a pause for the plan (a changed schedule, the plan
   *  seen paid again; the daily limit stays until the next UTC day):
   *  every cron starts at its next time from now, so runs missed while
   *  paused don't catch up. False when nothing was paused for the plan. */
  resumeCrons(now = Date.now()): boolean {
    if (this.cronPause(now)?.reason !== "plan") return false;
    this.sql.exec("DELETE FROM app_cron_state WHERE key = 'pause'");
    this.restartCrons(now);
    return true;
  }

  private restartCrons(after: number) {
    for (const c of [...this.sql.exec("SELECT app, name, schedule FROM app_cron")] as { app: string; name: string; schedule: string }[]) {
      const next = nextRunOf(c.schedule, after);
      if (next === null) this.sql.exec("DELETE FROM app_cron WHERE app = ? AND name = ?", c.app, c.name);
      else this.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = ? AND name = ?", next, c.app, c.name);
    }
  }

  /** When the DO's alarm must wake for crons (ms): the earliest next run of
   *  the live crons of apps that are on; null when there are none or they
   *  are paused for the plan; not before the next UTC day while today's
   *  runs are used up. */
  nextCronAt(now = Date.now()): number | null {
    const pause = this.cronPause(now);
    if (pause?.reason === "plan") return null;
    const r = [...this.sql.exec(
      `SELECT MIN(MAX(c.next_at, ${MOVE_IN_WAITS_SQL})) AS at FROM app_cron c JOIN app a ON a.name = c.app WHERE a.disabled_at IS NULL AND a.production_version IS NOT NULL`
    )][0] as { at: number | null } | undefined;
    const at = r && r.at !== null && r.at !== undefined ? Number(r.at) : null;
    if (at === null || pause?.reason !== "limit") return at;
    return Math.max(at, Date.parse(pause.day + "T00:00:00Z") + 86400_000);
  }

  /**
   * The company DO's alarm (alarmWithCrons): run the live crons that are
   * due, one look at a time (a second call while one runs gets its
   * result). `allowed` (the company has the paid limits, isPaid) is
   * asked first:
   * - no: the crons pause ("plan": no alarm and no look at them until
   *   resumeCrons);
   * - it failed (D1): "retry", nothing changes (the alarm comes back in
   *   CRON_LIMITS.retryMs);
   * - yes: each due cron moves to its next time after now and runs, so a
   *   cron missed while the DO was down runs once (never a backlog).
   * While today's runs are used up ("limit" pause) nothing is looked at.
   * Resolves when the runs it started reported their result (for tests and
   * the move; the alarm uses startDueCrons, which never waits for a run).
   */
  async runDueCrons(allowed: () => Promise<boolean>, now = Date.now()): Promise<CronTick> {
    const r = await this.startDueCrons(allowed, now);
    await r.ended;
    return r.tick;
  }

  /** runDueCrons for the alarm: resolves once the due crons are claimed
   *  (`done`: when they were handed to their runners; `ended`: when those
   *  runs reported), so the next minute's look can claim while earlier
   *  runs still go (as on Cloudflare). One look at a time (a second call
   *  meanwhile gets its result). */
  startDueCrons(allowed: () => Promise<boolean>, now = Date.now()): Promise<{ tick: CronTick; done: Promise<unknown>; ended: Promise<unknown> }> {
    if (this.dueTick) return this.dueTick;
    const tick = this.runDue(allowed, now);
    this.dueTick = tick;
    const done = () => {
      if (this.dueTick === tick) this.dueTick = null;
    };
    tick.then(done, done);
    return tick;
  }

  private async runDue(allowed: () => Promise<boolean>, now: number): Promise<{ tick: CronTick; done: Promise<unknown>; ended: Promise<unknown> }> {
    const none = (tick: CronTick) => ({ tick, done: Promise.resolve(), ended: Promise.resolve() });
    // Runs whose runner never reported: failed, their slots free
    this.sweepCronRuns();
    // Paused (plan or today's limit): nothing is looked at, no plan check
    if (this.cronPause(now)) return none("ok");
    const due = [...this.sql.exec(
      `SELECT c.app, c.name, c.schedule, c.next_at FROM app_cron c JOIN app a ON a.name = c.app WHERE MAX(c.next_at, ${MOVE_IN_WAITS_SQL}) <= ? AND a.disabled_at IS NULL AND a.production_version IS NOT NULL ORDER BY c.next_at`,
      now
    )] as { app: string; name: string; schedule: string; next_at: number }[];
    if (!due.length) return none("ok");
    let ok: boolean;
    try {
      ok = await allowed();
    } catch (e) {
      console.error("apps: cron check failed, trying again later", String(e).slice(0, 200));
      return none("retry");
    }
    if (!ok) {
      this.pauseCrons("plan", now);
      this.changed();
      return none("ok");
    }
    // The monthly budget is reached: due crons move to their next time
    // without running (they run again once the budget allows)
    const budgetReached = (await this.usageStatus()).reached;
    // Each to its next time, unless something changed it meanwhile (then
    // it isn't run here)
    // Moved here, the old copy perhaps still there: not yet, and once that
    // is known gone they start at their next time
    const waiting = new Set<string>();
    for (const name of new Set(due.map((c) => c.app))) {
      if (!this.moveIn.came(name)) continue;
      await this.moveIn.waits(name);
      waiting.add(name);
    }
    const claimed = due.filter((c) => !waiting.has(c.app)).filter((c) => {
      const next = nextRunOf(c.schedule, now);
      if (next === null) {
        this.sql.exec("DELETE FROM app_cron WHERE app = ? AND name = ? AND next_at = ?", c.app, c.name, c.next_at);
        return false;
      }
      return [...this.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = ? AND name = ? AND next_at = ? RETURNING name", next, c.app, c.name, c.next_at)].length > 0;
    });
    if (budgetReached) {
      for (const c of claimed) await this.recordLogs(c.app, "production", [{ at: now, level: "warn", text: `cron ${c.name}: skipped, the company's monthly budget for apps is reached`, status: null }]);
      return none("ok");
    }
    // Each app and its crons read once per look (an app can have many)
    const apps = new Map<string, { a: AppRow; v: VersionRow; specs: Map<string, CronSpec> } | null>();
    const handed: Promise<unknown>[] = [];
    const results: Promise<unknown>[] = [];
    for (const c of claimed) {
      if (!apps.has(c.app)) {
        const a = this.app(c.app);
        const v = a && !a.disabled_at ? this.version(a.production_version) : null;
        apps.set(c.app, a && v ? { a, v, specs: new Map(this.cronsOf(v).map((x) => [x.name, x])) } : null);
      }
      const app = apps.get(c.app);
      const spec = app?.specs.get(c.name);
      if (!app || !spec) continue;
      // Moving to another company (its data is frozen): this run is left
      // out, the new company's schedule goes on from there
      if (this.moveOut.copying(c.app)) {
        await this.recordLogs(c.app, "production", [{ at: now, level: "warn", text: `cron ${c.name}: skipped, the app is moving to another company`, status: null }]);
        continue;
      }
      const key = `${c.app}:production:${c.name}`;
      // Its run of an earlier minute is still waiting to be handed over:
      // this minute's is left out (they never pile up)
      if (this.cronQueued.has(key)) {
        await this.recordLogs(c.app, "production", [{ at: now, level: "warn", text: `cron ${c.name}: skipped, its previous run is still waiting to start (${CRON_LIMITS.parallel} runs at once)`, status: null }]);
        continue;
      }
      handed.push(this.queueCron(key, () => this.dispatchCron(app.a, "production", app.v, spec, Number(c.next_at), false)).then((d) => void results.push(d.done)));
    }
    const done = Promise.all(handed);
    return { tick: "ok", done, ended: done.then(() => Promise.all(results)) };
  }

  /** Handovers waiting for a place, and how many go: at most
   *  CRON_LIMITS.parallel at once for the company, across looks. */
  private cronQueue: { key: string; run: () => Promise<{ run?: string; done: Promise<CronResult> }>; done: (v: { run?: string; done: Promise<CronResult> }) => void }[] = [];
  private cronQueued = new Set<string>();
  private cronGoing = 0;

  /** Start a handover when there is a place (resolves when it is handed over). */
  private queueCron(key: string, run: () => Promise<{ run?: string; done: Promise<CronResult> }>): Promise<{ run?: string; done: Promise<CronResult> }> {
    return new Promise((done) => {
      this.cronQueue.push({ key, run, done });
      this.cronQueued.add(key);
      this.pumpCrons();
    });
  }

  private pumpCrons() {
    while (this.cronGoing < CRON_LIMITS.parallel && this.cronQueue.length) {
      const item = this.cronQueue.shift()!;
      this.cronQueued.delete(item.key);
      this.cronGoing++;
      item
        .run()
        .then(
          (v) => item.done(v),
          (e) => {
            console.error("apps: cron run failed", String(e).slice(0, 200));
            item.done({ done: Promise.resolve({ ok: false, error: String(e).slice(0, 500), logs: [] }) });
          }
        )
        .finally(() => {
          this.cronGoing--;
          this.pumpCrons();
        });
    }
  }

  /** Cron runs of one app environment (or of one of its crons) that have
   *  no result yet. */
  /** Runs of an app environment with no result that may still be within
   *  their deadline (their runner may start up to startLateMs late). */
  private liveCronRuns(app: string, env: AppEnv): number {
    const since = Date.now() - this.cronTimeoutMs - CRON_RUNNER.startLateMs - CRON_RUNNER.stopGraceMs;
    return [...this.sql.exec("SELECT 1 FROM app_cron_run WHERE app = ? AND env = ? AND ok IS NULL AND started_at > ?", app, env, since)].length;
  }

  private openCronRuns(app: string, env: AppEnv, name?: string): { id: string; slot: number | null }[] {
    return [...(name
      ? this.sql.exec("SELECT id, slot FROM app_cron_run WHERE app = ? AND env = ? AND name = ? AND ok IS NULL", app, env, name)
      : this.sql.exec("SELECT id, slot FROM app_cron_run WHERE app = ? AND env = ? AND ok IS NULL", app, env))] as { id: string; slot: number | null }[];
  }

  /** Runs with no result CRON_LIMITS.graceMs after their deadline: their
   *  runner is gone (a restart that left no lease, a lost report), so they
   *  count as failed and their slots are free. Recorded synchronously (the
   *  log line and the error follow in the background; a class App's object
   *  is stopped, as for a late run). Runs from before the runners (no slot:
   *  the company DO restarted under them) are closed quietly. */
  private sweepCronRuns(now = Date.now()) {
    this.sql.exec("UPDATE app_cron_run SET ok = 0, finished_at = ?, error = 'No result: it stopped when OpenPolsia restarted.' WHERE ok IS NULL AND slot IS NULL", now);
    const stale = [...this.sql.exec("SELECT id, app, env, name, started_at FROM app_cron_run WHERE ok IS NULL AND started_at < ?", now - this.cronTimeoutMs - CRON_LIMITS.graceMs)] as {
      id: string;
      app: string;
      env: AppEnv;
      name: string;
      started_at: number;
    }[];
    const error = `No result ${cronDuration(this.cronTimeoutMs + CRON_LIMITS.graceMs)} after it started: its runner stopped. It counts as failed.`;
    for (const r of stale) {
      const a = this.app(r.app);
      const v = a ? this.version(r.env === "preview" ? a.preview_version : a.production_version) : undefined;
      const report: CronReport = { run: r.id, app: r.app, env: r.env, name: r.name, ok: false, error, ms: now - Number(r.started_at), notRun: true, late: true, ...(v?.has_app_class ? { facet: true } : {}), logs: [] };
      const row = this.recordCronResult(report, error);
      this.afterCronRun(report, row, error, false).catch((e) => console.error("apps: cron sweep", String(e).slice(0, 200)));
    }
  }

  /**
   * One cron run, handed to its runner (app-cron-runner.ts), which runs the
   * app's scheduled handler through its wrapper (the internal SCHEDULED_OP)
   * in its own sandbox or App "main", with its normal env and limits, from
   * its own alarm, and reports back (cronDone). A run still going doesn't
   * stop the next (as on Cloudflare), up to CRON_LIMITS.overlap per cron and
   * environment, each in a slot of its own (past that the new one is
   * skipped, logged: they never pile up), at most CRON_LIMITS.perDay a day
   * for the company, stopped after cronTimeoutMs. Recorded in app_cron_run
   * now (started); `done` resolves with the result.
   */
  private async dispatchCron(a: AppRow, env: AppEnv, v: VersionRow, spec: CronSpec, scheduledAt: number, manual: boolean): Promise<{ run?: string; done: Promise<CronResult> }> {
    const tag = `cron ${spec.name}: `;
    const logs: CapturedLog[] = [];
    const now = Date.now();
    // From here to the insert nothing waits: the slot is this run's
    this.sweepCronRuns(now);
    const open = this.openCronRuns(a.name, env, spec.name);
    if (open.length >= CRON_LIMITS.overlap) {
      await this.recordLogs(a.name, env, [{ at: now, level: "warn", text: `${tag}skipped: ${open.length} earlier runs are still running` }]);
      return { done: Promise.resolve({ ok: false, skipped: true, error: `${open.length} earlier runs of ${spec.name} are still running (at most ${CRON_LIMITS.overlap} at once); this one was skipped.`, logs }) };
    }
    if (!reserveDailyCount(this.sql, "app_cron", CRON_LIMITS.perDay)) {
      // No alarm for crons until the next UTC day (nextCronAt)
      this.pauseCrons("limit");
      await this.recordLogs(a.name, env, [{ at: now, level: "warn", text: `${tag}skipped: ${CRON_LIMITS.perDay.toLocaleString("en-US")} cron runs today for all apps (the daily limit)` }]);
      return { done: Promise.resolve({ ok: false, skipped: true, error: `The company's ${CRON_LIMITS.perDay.toLocaleString("en-US")} cron runs for today are used up; crons run again tomorrow (UTC).`, logs }) };
    }
    const used = new Set(open.map((r) => Number(r.slot)));
    let slot = 0;
    while (used.has(slot)) slot++;
    const id = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, manual, slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      a.name,
      env,
      spec.name,
      spec.schedule,
      Math.round(scheduledAt),
      now,
      manual ? 1 : 0,
      slot
    );
    // The newest runs of each cron (one every minute doesn't push the
    // others' out; runs still going stay)
    this.sql.exec(
      "DELETE FROM app_cron_run WHERE app = ? AND name = ? AND ok IS NOT NULL AND id NOT IN (SELECT id FROM app_cron_run WHERE app = ? AND name = ? ORDER BY started_at DESC LIMIT ?)",
      a.name,
      spec.name,
      a.name,
      spec.name,
      CRON_LIMITS.keepRuns
    );
    let resolve!: (r: CronResult) => void;
    const done = new Promise<CronResult>((r) => (resolve = r));
    this.cronWaiters.set(id, { promise: done, resolve });
    this.changed();
    let job: CronJob;
    let ns: DurableObjectNamespace;
    try {
      if (!this.o.env.APP_CRON) throw new Error("Crons can't run here (no APP_CRON binding).");
      ns = inRegion(this.o.env.APP_CRON, this.o.region);
      const companyId = await this.o.companyId();
      job = {
        run: id,
        companyId,
        app: a.name,
        key: a.facet_key || a.name,
        env,
        name: spec.name,
        slot,
        cron: spec.cron || spec.schedule,
        scheduledTime: Math.round(scheduledAt),
        timeoutMs: this.cronTimeoutMs,
        dispatchedAt: now,
        target: await this.cronTarget(a, env, v, companyId)
      };
    } catch (e) {
      await this.cronDone({ run: id, app: a.name, env, name: spec.name, ok: false, error: `The run couldn't start: ${String((e as Error)?.message || e).slice(0, 500)}`, ms: Date.now() - now, notRun: true, logs: [] });
      return { run: id, done };
    }
    // A slot whose runner is still busy (a run whose start answer was lost,
    // or one the sweep closed): the next free slot
    const tried = new Set<number>();
    for (;;) {
      let r: { ok: true } | { busy: string };
      try {
        const stub = ns.get(ns.idFromName(cronRunnerName(job, spec.name, job.slot))) as unknown as { start(job: CronJob): Promise<{ ok: true } | { busy: string }> };
        r = await stub.start(job);
      } catch (e) {
        // No answer: the runner may have it. Its report, or else the
        // sweep, settles the run (its slot stays taken until then)
        console.error("apps: cron start unanswered", a.name, spec.name, String(e).slice(0, 200));
        return { run: id, done };
      }
      if (!("busy" in r)) return { run: id, done };
      tried.add(job.slot);
      const open = this.openCronRuns(a.name, env, spec.name);
      const taken = new Set(open.filter((o) => o.id !== id).map((o) => Number(o.slot)));
      let next = 0;
      while (taken.has(next) || tried.has(next)) next++;
      if (tried.size >= CRON_LIMITS.overlap * 2 || !open.some((o) => o.id === id)) {
        await this.cronDone({ run: id, app: a.name, env, name: spec.name, ok: false, error: `The run couldn't start: ${r.busy}`, ms: Date.now() - now, notRun: true, logs: [] });
        return { run: id, done };
      }
      this.sql.exec("UPDATE app_cron_run SET slot = ? WHERE id = ?", next, id);
      job = { ...job, slot: next };
    }
  }

  /** Where a run goes: App "main" of a class App (its spec), or the app's
   *  sandbox (its id as runInSandbox makes it; payment keys first). */
  private async cronTarget(a: AppRow, env: AppEnv, v: VersionRow, companyId: string): Promise<CronJob["target"]> {
    const tier = await this.tier();
    await this.accountSecrets().catch(() => null);
    const payments = this.stripeOf(v);
    if (payments) await this.stripe.ensureApp(a.name, env, payments);
    await this.knowPays(v);
    // "entry": "default": the default export's scheduled(), else App "main"'s (app-cron-runner.ts)
    const main = v.has_app_class ? await this.specFor(a, env, v, MAIN_CLASS, MAIN_OBJECT) : null;
    if (main && !this.entryDefault(v)) return { host: main };
    const loaderId = this.sandboxId(companyId, a.name, env, v, tier);
    const classes = this.metaOf(v).classes;
    return {
      sandbox: {
        versionId: v.id,
        loaderId,
        tier,
        ...this.cpuOf(v),
        ...(classes.length ? { objects: { ...this.hostRef(a, env, companyId), versionId: v.id, loaderId, tier, ...this.cpuOf(v), classes, ...this.storesOf(v) } } : {}),
        ...(main ? { main } : {})
      }
    };
  }

  /**
   * A runner reports a run's result (CompanyDO.appCronDone; also a run
   * that couldn't start). Recorded once (a run that already has its result
   * keeps it); its console lines go to the app's logs starting with "cron
   * <name>: "; a stateless app's run is metered here (a class App's on its
   * AppHost); a failure sets the app's last error (when the cron starts
   * failing, then at most once an hour); a class App's run past its
   * deadline stops its object, unless another run still uses it.
   */
  async cronDone(report: CronReport): Promise<void> {
    if (!report || typeof report.run !== "string" || typeof report.app !== "string" || typeof report.name !== "string") return;
    // The error is the app's own text: masked before it is kept
    const error = report.ok === true ? null : (await this.logMask())(String(report.error || "The cron run failed.")).slice(0, 2000);
    const row = this.recordCronResult(report, error);
    // A report sent again (a retry after a lost answer) or after the sweep
    // closed the run: its logs and metering are taken the first time only
    const first = [...this.sql.exec("UPDATE app_cron_run SET reported = 1 WHERE id = ? AND app = ? AND reported IS NULL RETURNING id", report.run, report.app)].length > 0;
    await this.afterCronRun(report, row, error, first);
  }

  /** A run's result in its record, once (synchronous: its slot is free
   *  from here). The record as it was, or undefined when it already had
   *  its result (or is gone). */
  private recordCronResult(report: CronReport, error: string | null): { manual: number; scheduled_at: number } | undefined {
    return [...this.sql.exec(
      "UPDATE app_cron_run SET finished_at = ?, ok = ?, ms = ?, error = ? WHERE id = ? AND app = ? AND env = ? AND name = ? AND ok IS NULL RETURNING manual, scheduled_at",
      Date.now(),
      report.ok === true ? 1 : 0,
      Math.max(0, Math.round(Number(report.ms) || 0)),
      error,
      report.run,
      report.app,
      report.env === "preview" ? "preview" : "production",
      report.name
    )][0] as { manual: number; scheduled_at: number } | undefined;
  }

  /** What follows a run's result (cronDone): logs and metering (`first`:
   *  the runner's first report of it), the facet past its deadline, the
   *  app's error, and the answer to whoever waits. */
  private async afterCronRun(report: CronReport, row: { manual: number; scheduled_at: number } | undefined, error: string | null, first: boolean): Promise<void> {
    const env: AppEnv = report.env === "preview" ? "preview" : "production";
    const waiter = this.cronWaiters.get(report.run);
    this.cronWaiters.delete(report.run);
    const ok = report.ok === true;
    const ms = Math.max(0, Math.round(Number(report.ms) || 0));
    const logs: CapturedLog[] = [];
    const answer = (error: string | null) => waiter?.resolve({ ok, ms, run: report.run, logs, ...(error ? { error } : {}) });
    const a = this.app(report.app);
    if (!a) return void answer(ok ? null : "The app is gone.");
    const tag = `cron ${report.name}: `;
    if (first) {
      const lines = (Array.isArray(report.logs) ? report.logs : []).slice(-EDGE_REPORT_LINES).filter((l) => l && EDGE_LOG_LEVELS.has(String(l.level)));
      await this.recordLogs(
        a.name,
        env,
        lines.map((l) => ({ at: Number(l.at) || Date.now(), level: l.level, text: tag + String(l.text ?? "").slice(0, 8000), status: l.status ?? null })),
        logs
      );
      // Metered (usage.ts): a stateless app's run (a class App's is metered
      // on its AppHost)
      if (!report.facet && !report.notRun) this.usage.add(a.name, { requests: 1, cpu_ms: tracedCpu(this.state.exports) ? EDGE_CPU_MS : Math.min(Math.max(ms, 1), CPU_CHARGE_MAX_MS) });
    }
    // A class App's object past its deadline: stopped (its next request
    // starts it again) once no run that may still be within its deadline
    // uses it (one past it ends late too, and stops it then)
    const owedKey = `${a.name}:${env}`;
    if (report.late && report.facet) this.cronFacetOwed.add(owedKey);
    if (this.cronFacetOwed.has(owedKey) && !this.liveCronRuns(a.name, env)) {
      this.cronFacetOwed.delete(owedKey);
      this.stopFacet(a, env);
    }
    if (!row) return void answer(error);
    const manual = !!row.manual;
    const key = `${a.name}:${env}:${report.name}`;
    const when = manual ? "run by hand" : `scheduled ${new Date(Number(row.scheduled_at)).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    // A scheduled run that went fine is in its run record (a line each
    // minute would push visitors' lines out of the logs)
    if (manual || !ok) {
      await this.recordLogs(a.name, env, [
        { at: Date.now(), level: ok ? "info" : "error", text: `${tag}${ok ? "ran" : "failed"} in ${ms}ms (${when}, run ${report.run.slice(0, 8)})${error ? ": " + error.split("\n")[0].slice(0, 300) : ""}` }
      ]);
    }
    // The app's error (and its routine event): when the cron starts
    // failing, then at most once an hour while it keeps failing
    const before = error
      ? ([...this.sql.exec("SELECT ok FROM app_cron_run WHERE app = ? AND env = ? AND name = ? AND id != ? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1", a.name, env, report.name, report.run)][0] as { ok: number } | undefined)
      : undefined;
    const lastErrorAt = this.cronErrorAt.get(key) || 0;
    if (error && !report.stopped && (!before || before.ok || Date.now() - lastErrorAt >= CRON_LIMITS.errorEveryMs)) {
      this.cronErrorAt.set(key, Date.now());
      await this.recordError(a.name, env, `cron ${report.name}: ${error}`);
    }
    this.changed();
    answer(error);
  }

  /** importAppData: one page of a worker repo's data into a KV namespace or
   *  an R2 bucket of one app environment (app-import.ts), from the
   *  founder's Cloudflare account (a token in a secret) or, for KV, a file
   *  in wrangler's `kv bulk put` format. */
  async importAppData(input: {
    app: string;
    env: string;
    binding: string;
    from: string;
    accountId?: string;
    namespaceId?: string;
    bucket?: string;
    tokenSecret?: string;
    file?: string;
    cursor?: string;
    exportUrl?: string;
    objects?: string[];
    ids?: string[];
    /** Durable Objects by ids or listed: the names the old code gives
     *  idFromName, so those objects keep their names here (kit 1.5) */
    names?: string[];
    list?: boolean;
    script?: string;
    onlyChanged?: boolean;
    replace?: boolean;
    /** A job the platform runs to the end (import-jobs.ts) */
    bulk?: boolean;
    /** The app's import jobs and where they are */
    status?: boolean;
    /** Stop the job of this binding (or all the app's) */
    cancel?: boolean;
    /** Durable Object bulk jobs: the secret with Cloudflare's token for the listing */
    listTokenSecret?: string;
    /** status: this job, with up to 1,000 of its failures */
    job?: string;
    /** A job that copies the failed objects of the binding's last job again */
    retryFailed?: boolean;
    /** The platform origin of the call (the kit's address) */
    origin?: string;
  }): Promise<Record<string, unknown>> {
    const a0 = this.app(String(input.app || ""));
    if (input.status) return a0 ? this.importJobStatus(a0, input.job ? String(input.job) : null) : { error: noApp(input.app) };
    const env: AppEnv | null = input.env === "preview" || input.env === "production" ? input.env : null;
    if (!env) return { error: 'env must be "preview" or "production".' };
    const a = a0;
    if (!a) return { error: noApp(input.app) };
    if (input.cancel) return this.cancelImportJobs(a, env, input.binding ? String(input.binding) : null);
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v || v.kind !== "worker") return { error: `${a.name} has no ${env === "preview" ? "preview" : "live version"} with code: deploy${env === "production" ? " and promote" : ""} it first.` };
    if ((await this.tier()) !== "paid") return paywallError("database");
    const config = this.configOf(v);
    const binding = String(input.binding || "");
    const job = !!input.bulk || input.from === "move-kit" || !!input.retryFailed;
    // A running job has the binding (and, for Durable Objects, the app's imports)
    const doLike = input.from === "durable-object" || input.from === "d1";
    const busy = this.runningImportJob(a, env, binding, doLike);
    if (busy && !job) return { error: `A bulk import into ${a.name} (${busy.env}, ${busy.binding}) is running: importAppData {"app": "${a.name}", "status": true} shows where it is; cancel: true stops it.` };
    if (input.retryFailed) return this.retryImportJob(a, env, binding);
    if (doLike) return this.importDurableObjects(a, env, v, config, binding, input, input.from === "d1");
    const kv = (config?.kv || []).includes(binding);
    const bucket = config?.r2?.[binding];
    if (!kv && !bucket) {
      const have = [...(config?.kv || []).map((n) => `${n} (KV)`), ...Object.keys(config?.r2 || {}).map((n) => `${n} (R2)`), ...(config?.d1 || []).map((n) => `${n} (D1: from "d1")`)];
      return { error: `The ${env} version of ${a.name} has no KV namespace or R2 bucket ${JSON.stringify(binding).slice(0, 70)}. It has: ${have.join(", ") || "none"} (kv_namespaces and r2_buckets of its wrangler config).` };
    }
    const companyId = await this.o.companyId();
    // The move kit: the old worker's own binding of the same name, as a job
    // (no API token, no API rate limit; kit 1.2)
    if (input.from === "move-kit" || (input.bulk && input.exportUrl && input.from !== "file")) {
      if (!input.exportUrl) return { error: 'from "move-kit" reads the old worker\'s own binding through the move kit: give exportUrl (its https address; importAppData {"from": "durable-object"} without exportUrl shows how to deploy the kit).' };
      const target = await this.doExportTarget(a, companyId, input.exportUrl, input.tokenSecret);
      if ("error" in target) return target;
      // The kit answers before the job starts: its version, the binding there
      try {
        if (kv) await kitKvProbe({ base: target.base, token: target.token, binding });
        else await kitR2List({ base: target.base, token: target.token, binding, limit: 1 });
      } catch (e) {
        return { error: String((e as Error)?.message || e).slice(0, 500) };
      }
      // R2 with onlyChanged: an object here of the same size counts as the
      // same (the final pass); the same etag always does
      return this.startImportJob(a, env, binding, kv ? "kv" : "r2", { source: "move-kit", exportUrl: target.base, tokenSecret: target.tokenName, ...(!kv && input.onlyChanged ? { onlyChanged: true } : {}) });
    }
    const from = input.from === "file" ? "file" : input.from === "cloudflare" ? "cloudflare" : null;
    if (!from) return { error: 'from is "move-kit" (the old worker\'s own R2 bucket or KV namespace through the move kit, a job), "cloudflare" (the founder\'s Cloudflare account, with a token), "file" (KV: a JSON file in wrangler\'s `kv bulk put` format), "durable-object" (a Durable Object binding, by the move kit) or "d1" (a D1 database, by the move kit).' };
    const cursor = input.cursor ? String(input.cursor).slice(0, 2000) : undefined;
    let token = "";
    if (from === "cloudflare") {
      const name = String(input.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN");
      if (secretNameError(name)) return { error: `tokenSecret ${JSON.stringify(name).slice(0, 70)} isn't a secret name.` };
      token = (await this.appSecretValues(a.name, [name]))[name] || "";
      if (!token) {
        return {
          error: `No secret ${name}. Better without a token: the move kit on the old worker (from "move-kit" with exportUrl) reads the binding itself. Else ask the founder for a read-only Cloudflare API token (dash.cloudflare.com/profile/api-tokens, a custom token with ${kv ? "Account > Workers KV Storage > Read" : "Account > Workers R2 Storage > Read"}) with uploadSecretLink {"name": "${name}"} (never in chat), then call this again. Delete the secret after the import (manageSecret delete).`
        };
      }
      if (!HEX32.test(String(input.accountId || ""))) return { error: "accountId is the Cloudflare account's id (32 hex characters, in the dashboard's URL or wrangler whoami)." };
    }
    if (input.bulk) {
      if (from !== "cloudflare") return { error: 'bulk: true imports from "move-kit", "cloudflare" or "durable-object"; a file is imported by pages (without bulk).' };
      if (kv && !HEX32.test(String(input.namespaceId || ""))) return { error: "namespaceId is the KV namespace's id (32 hex characters: the id in wrangler.toml's kv_namespaces, or wrangler kv namespace list)." };
      const params: ImportJobParams = kv
        ? { source: "cloudflare", accountId: String(input.accountId), namespaceId: String(input.namespaceId), tokenSecret: String(input.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN") }
        : { source: "cloudflare", accountId: String(input.accountId), bucket: String(input.bucket || bucket), tokenSecret: String(input.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN") };
      const started = await this.startImportJob(a, env, binding, kv ? "kv" : "r2", params);
      // The bucket's size for the progress (best effort, once)
      if (!kv && started.started && typeof started.job === "string") {
        const usage = await r2BucketUsage({ token, accountId: String(input.accountId), bucket: String(params.bucket) });
        if (usage) {
          this.sql.exec("UPDATE app_import_job SET total = ?, total_bytes = ? WHERE id = ?", usage.objects, usage.bytes, started.job);
          return { ...started, total: usage.objects, totalBytes: usage.bytes };
        }
      }
      return { ...started, note: `Through Cloudflare's API: at most about ${Math.floor(1000 / CF_API_GAP_MS)} requests a second (its rate limit). The move kit on the old worker (from "move-kit" with exportUrl) has no such limit and needs no token.` };
    }
    try {
      if (kv) {
        const spec = await this.specFor(a, env, v, KV_CLASS, binding);
        const write = async (entries: KvEntry[]) => {
          await hostStub(this.o.env, spec, KV_CLASS, binding).call(spec, "writeMany", [entries]);
        };
        if (from === "cloudflare") {
          if (!HEX32.test(String(input.namespaceId || ""))) return { error: "namespaceId is the KV namespace's id (32 hex characters: the id in wrangler.toml's kv_namespaces, or wrangler kv namespace list)." };
          const r = await importKvFromCloudflare({ token, accountId: String(input.accountId), namespaceId: String(input.namespaceId), cursor, write });
          return importAnswer(a.name, env, binding, r, "keys");
        }
        const text = await this.importFileText(companyId, String(input.file || ""));
        if (typeof text !== "string") return text;
        const start = cursor ? Number(cursor) : 0;
        if (!Number.isInteger(start) || start < 0) return { error: "cursor isn't one this tool gave." };
        const r = await importKvFromFile({ text, start, write });
        return { ...importAnswer(a.name, env, binding, r, "keys"), total: r.total };
      }
      if (from === "file") return { error: "From a file only KV namespaces are imported. Put R2 objects in the app's files at r2/<bucket>/<key> (uploadLink to apps/<app>/, then copyFile to production), or import them from Cloudflare." };
      if (!this.o.env.FILES) return { error: "Files aren't available right now." };
      const files = new ScopedFiles({ bucket: this.o.env.FILES, db: this.o.env.DB, companies: this.o.env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "app", app: a.name, env }, onSize: (d) => this.noteFilesDelta(d), appGone: () => !this.hasApp(a.name) });
      const r = await importR2FromCloudflare({
        token,
        accountId: String(input.accountId),
        bucket: String(input.bucket || bucket),
        cursor,
        put: async (key, body, size, contentType) => {
          await files.put(`r2/${bucket}/${key}`, body, { size, contentType });
          this.usage.add(a.name, { r2_class_a: 1 });
        }
      });
      return { ...importAnswer(a.name, env, binding, r, "objects"), bytes: r.bytes, ...(r.failed.length ? { failed: r.failed.slice(0, 20) } : {}) };
    } catch (e) {
      if (e instanceof ImportError) return { error: e.message };
      return { error: `The import stopped: ${String((e as Error)?.message || e).slice(0, 300)}. What was written stays; call again with the same cursor to go on.` };
    }
  }

  /** importAppData from "durable-object" (do-import.ts): without exportUrl
   *  the steps for the old worker (the move kit); with list the ids of the
   *  namespace's objects on Cloudflare; else objects or ids copied, by the
   *  kit's export route, into this binding's objects. d1 (from "d1"): the
   *  old worker's D1 database of this binding, by the kit's D1 route
   *  (packages/firmkit-move, the same format), into this binding's
   *  D1 database here (the object D1_CLASS named by the binding): the same
   *  driver, checks, delta and replace guard as an object's. */
  private async importDurableObjects(
    a: AppRow,
    env: AppEnv,
    v: VersionRow,
    config: AppConfig | null,
    binding: string,
    input: DoImportInput,
    d1 = false
  ): Promise<Record<string, unknown>> {
    // A bulk job only starts here (its steps take the lock in the alarm)
    if (input.bulk) return this.importDurableObjectsNow(a, env, v, config, binding, input, d1);
    // One import per app at a time (taken before any await of its own)
    if (this.doImportBusy.has(a.name)) return { error: `An import into ${a.name} is running: wait for its answer, then call again.` };
    this.doImportBusy.add(a.name);
    try {
      return await this.importDurableObjectsNow(a, env, v, config, binding, input, d1);
    } finally {
      this.doImportBusy.delete(a.name);
    }
  }

  /** exportUrl's host against the company domains here (exportBaseError
   *  already refused the platform's own hosts). The import's requests must
   *  never reach an app on this platform, so a host that is served here
   *  is refused: a live address, another app's or company's, a bare domain
   *  that redirects, a zone with a catch-all. The one exception is the
   *  final delta: this app's own address that setupDomain connected in
   *  move mode (domain-move.ts) and whose record isn't changed yet, so the
   *  old worker still answers there. null: the host may be used. */
  private async exportHostError(host: string, app: string, companyId: string): Promise<string | null> {
    const db = this.o.env?.DB;
    if (!db) return null;
    const h = host.toLowerCase().replace(/\.+$/, "");
    const served = "exportUrl is a domain served by an app on this platform, not the old worker's own address.";
    // move = 'waiting' (domains.ts MOVE_WAITING; not imported: domains.ts imports this file)
    const waiting = (r: { company_id: string; app_name: string | null; move: string | null }) => r.company_id === companyId && (r.app_name || MAIN_APP) === app && r.move === "waiting";
    try {
      const d = await db.prepare("SELECT company_id, app_name, move FROM custom_domain WHERE hostname = ?").bind(h).first<{ company_id: string; app_name: string | null; move: string | null }>();
      if (d) {
        if (d.company_id !== companyId) return "exportUrl is a domain of another company on this platform: give the old worker's own address.";
        if (waiting(d)) return null;
        if ((d.app_name || MAIN_APP) !== app) return `exportUrl is a domain of the app ${d.app_name || MAIN_APP} here: give the old worker's own address.`;
        return `${served} ${h} is live here (or not connected in move mode): the final delta runs before the switch, while the old worker still serves it. Use the old worker's workers.dev address with a token made for it.`;
      }
      const alias = await db
        .prepare("SELECT a.company_id, d.app_name, a.move FROM domain_alias a LEFT JOIN custom_domain d ON d.hostname = a.primary_hostname WHERE a.hostname = ?")
        .bind(h)
        .first<{ company_id: string; app_name: string | null; move: string | null }>();
      if (alias) return alias.company_id === companyId && waiting(alias) ? null : served;
      const dot = h.indexOf(".");
      const zone = dot > 0 ? h.slice(dot + 1) : "";
      if (zone.includes(".") && (await db.prepare("SELECT 1 FROM domain_catchall WHERE zone = ?").bind(zone).first())) return served;
    } catch (e) {
      return `exportUrl couldn't be checked against this platform's domains (${String((e as Error)?.message || e).slice(0, 120)}): try again.`;
    }
    return null;
  }

  /** The class of a Durable Object binding in this version, or why not. */
  private doClassOf(a: AppRow, env: AppEnv, v: VersionRow, config: AppConfig | null, binding: string): { cls: string } | { error: string } {
    const classes = this.metaOf(v).classes.filter((c) => c !== KV_CLASS && c !== D1_CLASS);
    const cls = config?.objects?.[binding] ?? (classes.includes(binding) ? binding : null);
    if (!binding || !cls || !classes.includes(cls)) {
      const have = Object.entries(config?.objects || {}).map(([b, c]) => `${b} (class ${c})`);
      return {
        error: `The ${env} version of ${a.name} has no Durable Object binding ${JSON.stringify(binding).slice(0, 70)}. It has: ${have.join(", ") || classes.join(", ") || "none"} (durable_objects of its wrangler config, or an exported class). Deploy the old worker's code with its wrangler config first.`
      };
    }
    return { cls };
  }

  /** The old worker's address and the move kit's token, checked: the
   *  address isn't this platform's, and the token is a kit token made for
   *  that host (only that ever goes there). */
  private async doExportTarget(a: AppRow, companyId: string, exportUrl: string | undefined, tokenSecret: string | undefined): Promise<{ base: string; token: string; tokenName: string } | { error: string }> {
    const base = exportBaseError(String(exportUrl || ""));
    if ("error" in base) return base;
    const tokenName = String(tokenSecret || MOVE_TOKEN_SECRET);
    if (secretNameError(tokenName)) return { error: `tokenSecret ${JSON.stringify(tokenName).slice(0, 70)} isn't a secret name.` };
    const token = ((await this.appSecretValues(a.name, [tokenName]))[tokenName] || "").trim();
    if (!token) return { error: `No secret ${tokenName}: make the move kit's token (importAppData {"from": "durable-object"} without exportUrl, step 2) and set it there (wrangler secret put) and here (uploadSecretLink {"name": "${tokenName}"}), then call again.` };
    // Not a company's app on its own domain here either (only this app's
    // own domain while the old worker still serves it)
    const hostRefused = await this.exportHostError(new URL(base.base).hostname, a.name, companyId);
    if (hostRefused) return { error: hostRefused };
    // Only a kit token ever goes to the old worker (never another secret),
    // and only to the host it was made for
    const bad = moveTokenError(token, companyId, new URL(base.base).hostname);
    if (bad) return { error: `The secret ${tokenName} ${bad}.` };
    return { base: base.base, token, tokenName };
  }

  /** do-import.ts's two ends for one binding: the old worker's export
   *  route and this app's objects (MOVE_IMPORT_OP), with the limits. */
  private async doImportPort(a: AppRow, env: AppEnv, v: VersionRow, cls: string, binding: string, base: string, token: string, companyId: string, path: "export" | "d1" = "export"): Promise<DoImportPort> {
    const tier = await this.tier();
    const incarnation = a.created_at;
    const row = (ref: SourceRef) =>
      [...this.sql.exec("SELECT state, digest, target FROM app_do_import WHERE app = ? AND incarnation = ? AND env = ? AND cls = ? AND ref = ?", a.name, incarnation, env, cls, refKey(ref))][0] as
        | { state: string; digest: string | null; target: string | null }
        | undefined;
    return {
      objectMax: APP_OBJECT_LIMITS[tier].soft,
      remote: (body) => exportRequest(base, token, { binding, ...body }, path),
      local: async (target, body) => {
        if (!validObjectName(target)) return { error: `${JSON.stringify(target).slice(0, 80)} can't be an object's name here.` };
        const spec = await this.specFor(a, env, v, cls, target);
        const req = new Request("https://openpolsia.internal/__openpolsia/import", {
          method: "POST",
          headers: { [OP_HEADER]: MOVE_IMPORT_OP, "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const res = await hostOp(this.host(a, env, companyId, cls, target), spec, req);
        const text = await res.text();
        let j: any = null;
        try {
          j = JSON.parse(text);
        } catch {}
        const b = Number(res.headers.get(DB_BYTES_HEADER));
        const bytes = res.headers.has(DB_BYTES_HEADER) && Number.isFinite(b) && b >= 0 ? b : null;
        // Its real size, recorded at once (the next objects' room counts it)
        if (bytes !== null) this.noteObjectSize(a.name, env, cls, target, bytes);
        if (!j || j.ok !== true) return { error: j?.error ? String(j.error).replace(/^NO_MOVE: /, "").slice(0, 400) : `HTTP ${res.status} ${text.slice(0, 200)}`, ...(j?.kept ? { kept: true } : {}), ...(j?.written ? { written: Number(j.written) } : {}) };
        return { answer: j, bytes };
      },
      done: async (target, alarm) => {
        const host = this.host(a, env, companyId, cls, target);
        try {
          if (alarm !== null) await host.alarmOp(await this.specFor(a, env, v, cls, target), "set", alarm);
          // Its constructor runs again, on the data
          await host.abortApp("The object's data was imported.");
        } catch (e) {
          return `its alarm couldn't be set (${String((e as Error)?.message || e).slice(0, 160)}).`;
        }
        return null;
      },
      room: (target, bytes) => {
        // The other objects as last measured, with this one at `bytes`
        const own = Number(([...this.sql.exec("SELECT COALESCE(SUM(bytes), 0) AS n FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ?", a.name, env, cls, target)][0] as any)?.n) || 0;
        const others = this.objectBytes() - own;
        if (others > APP_OBJECT_LIMITS[tier].total) return `this company's Durable Objects hold more than ${mb(APP_OBJECT_LIMITS[tier].total)} together, the limit: delete data first.`;
        if (others + bytes > APP_OBJECT_LIMITS[tier].total) return `with its ${mb(bytes)} this company's Durable Objects would hold more than ${mb(APP_OBJECT_LIMITS[tier].total)}, the limit.`;
        // The budget: these bytes kept to the month's end must fit what it can still pay
        if (this.storageFull()) return STORAGE_FULL_TEXT.charAt(0).toLowerCase() + STORAGE_FULL_TEXT.slice(1);
        const headroom = this.storageHeadroom();
        const now = Date.now();
        const grow = Math.max(0, bytes - own) * USAGE_PRICES.storage_byte_ms * (nextMonthStart(now) - now);
        if (headroom !== null && grow > headroom) return `with its ${mb(bytes)} this company's storage would cost more this month than its budget can still pay (${usd(Math.max(0, headroom))} left): the founder tops up the wallet or raises its cap (walletSettings), or delete data first.`;
        return null;
      },
      state: (ref) => {
        const r = row(ref);
        let state: ObjectState | null = null;
        try {
          state = r ? (JSON.parse(r.state) as ObjectState) : null;
        } catch {}
        return { state, lastDigest: r?.digest ?? null, lastTarget: r?.target ?? null };
      },
      save: (ref, s) => {
        const big = stateError(s);
        if (big) throw new Error(big);
        // The digest of a finished import; gone once another starts (the
        // object here is emptied then) or fails
        const keep = s.phase === "digest";
        this.sql.exec(
          `INSERT INTO app_do_import (app, incarnation, env, cls, ref, state, digest, target, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (app, incarnation, env, cls, ref) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at${keep ? "" : ", digest = excluded.digest, target = excluded.target"}`,
          a.name,
          incarnation,
          env,
          cls,
          refKey(ref),
          JSON.stringify(s),
          s.phase === "done" ? s.digest ?? null : null,
          s.phase === "done" ? s.target ?? null : null,
          new Date().toISOString()
        );
      },
      // Never served here before this import: no record of the object
      // (the import's first request makes it)
      fresh: (target) => ![...this.sql.exec("SELECT 1 FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ? AND incarnation = ?", a.name, env, cls, target, incarnation)].length,
      wrote: (n) => {
        if (n > 0) this.usage.add(a.name, { rows_written: n });
      }
    };
  }

  private async importDurableObjectsNow(
    a: AppRow,
    env: AppEnv,
    v: VersionRow,
    config: AppConfig | null,
    binding: string,
    input: DoImportInput,
    d1: boolean
  ): Promise<Record<string, unknown>> {
    if (d1) {
      if (!binding || !(config?.d1 || []).includes(binding) || !this.metaOf(v).classes.includes(D1_CLASS)) {
        return {
          error: `The ${env} version of ${a.name} has no D1 database ${JSON.stringify(binding).slice(0, 70)}. It has: ${(config?.d1 || []).join(", ") || "none"} (d1_databases of its wrangler config, or "d1" in ${this.settingsName(v)}). Deploy the old worker's code with its wrangler config first.`
        };
      }
      if (input.list || (input.objects && input.objects.length) || (input.ids && input.ids.length) || (input.names && input.names.length)) return { error: 'from "d1" copies the whole database of the binding: leave out list, objects, ids and names.' };
      if (input.bulk) return { error: 'from "d1" runs page by page in the call (no bulk job): leave out bulk, and call again with the cursor until done.' };
    }
    const found = d1 ? { cls: D1_CLASS } : this.doClassOf(a, env, v, config, binding);
    if ("error" in found) return found;
    const cls = found.cls;
    if (this.moveOut.isMoving(a.name)) return { error: MOVING_ERROR(a.name) };
    const companyId = await this.o.companyId();
    const head = d1 ? { app: a.name, env, binding, database: "D1" } : { app: a.name, env, binding, class: cls };
    const readSecret = async (name: string) => (await this.appSecretValues(a.name, [name]))[name] || "";
    const cursor = input.cursor ? String(input.cursor).slice(0, 2000) : undefined;

    if (input.list && !input.bulk) {
      const name = String(input.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN");
      if (secretNameError(name)) return { error: `tokenSecret ${JSON.stringify(name).slice(0, 70)} isn't a secret name.` };
      const token = await readSecret(name);
      if (!token) {
        return {
          error: `No secret ${name}. Ask the founder for a read-only Cloudflare API token (dash.cloudflare.com/profile/api-tokens, a custom token with Account > Workers Scripts > Read; one with only KV or R2 read gets "Authentication error") with uploadSecretLink {"name": "${name}"} (never in chat), then call this again. Delete it after the import (manageSecret delete).`
        };
      }
      const script = String(input.script || "").trim();
      if (!/^[A-Za-z0-9_-]{1,63}$/.test(script)) return { error: "script is the old worker's name on Cloudflare (name in its wrangler config)." };
      try {
        const r = await listCloudflareObjects({ token, accountId: String(input.accountId || ""), script, cls, cursor });
        return {
          ...head,
          ids: r.ids,
          ...(r.empty ? { withoutData: r.empty } : {}),
          ...(r.cursor ? { cursor: r.cursor } : { done: true }),
          next: `Import them: importAppData {"from": "durable-object", "binding": "${binding}", "exportUrl": "<the old worker>", "ids": [...]} (at most ${DO_IMPORT_LIMITS.listObjects} a list). Cloudflare doesn't tell an object its name: add "names": [the names the old code gives idFromName] (kit 1.5), and the ids those names make there are imported under their names (else the name the kit reports: firmkitObject's nameOf, or under the id, what idFromString(id) reaches here).${r.cursor ? " More ids wait: list again with this cursor." : ""}`
        };
      } catch (e) {
        if (e instanceof ImportError) return { error: e.message };
        return { error: `Cloudflare's listing failed: ${String((e as Error)?.message || e).slice(0, 300)}` };
      }
    }

    if (!input.exportUrl && d1) {
      return {
        ...head,
        order: "This app is deployed. Then: the kit and the token (setup 1-3), the import into preview, promoteApp, the import into production (setup 4), the final delta and the switch (setup 5), the cleanup (setup 6). Cloudflare's own D1 export (wrangler d1 export) isn't needed: the kit reads the database through the old worker's binding.",
        setup: [
          `In the old worker's repo: ${MOVE_KIT_INSTALL} (1.${MOVE_KIT_D1_MINOR} or later has the D1 route; or ${MOVE_KIT_COPY}). Wire it in its entry file: ${MOVE_KIT_WIRING} (a class default export: firmkitRoute(request, env) first in its fetch). Nothing in its classes for D1. Its README has the details.`,
          `The token (this company's id and the old worker's host are in it), made in your shell and never shown, with OLD_HOST replaced by the host exportUrl will name (lower case, e.g. name.account.workers.dev or its own domain): ${moveTokenCommand(companyId)}; then npx wrangler secret put ${MOVE_TOKEN_SECRET} < ~/.firmkit-move-token there, and the same value here with uploadSecretLink {"name": "${MOVE_TOKEN_SECRET}"} (curl -sS -X PUT --data-binary @"$HOME/.firmkit-move-token" '<the link>'). It lasts 2 days and is sent to that host only. One token serves all the worker's D1 databases and Durable Objects.`,
          "npx wrangler deploy (the old worker; its data stays where it is). Don't open or test the new app here before its first import: tables its code makes then make the import need \"replace\": true.",
          `importAppData {"from": "d1", "env": "preview", "binding": "${binding}", "exportUrl": "https://<the old worker's host>"}; call again with the answer's cursor until done (pages of about 2 MB). Production: promoteApp first (an import needs the environment's version), then the same with "env": "production". Each D1 binding is its own call.`,
          `The last changes: setupDomain the domain to this app (move mode: it keeps reaching the old worker until its record changes); deploy the old worker with --var FIRMKIT_FREEZE:1 (and FIRMKIT_FREEZE_PATHS for an app that writes on GET); importAppData again with "onlyChanged": true (copied again only when the database changed); run it once more right before the switch: it should come back unchanged; then switch the record. A database here with data the import didn't bring (or that the app wrote to since) is never replaced unasked: the call fails until you pass "replace": true.`,
          `After the switch: npm rm firmkit-move and its wiring, the secret there (echo y | npx wrangler secret delete ${MOVE_TOKEN_SECRET}), and manageSecret delete ${MOVE_TOKEN_SECRET} here. The D1 database on Cloudflare stays until you delete it (wrangler d1 delete), once the app here has run a while.`
        ]
      };
    }
    if (!input.exportUrl) {
      return {
        ...head,
        order: `This app is deployed (a preview deploy goes ahead while the secrets its ${this.settingsName(v)} names are missing; they come with the kit). Then: the kit and the token (setup 1-3), the worker's secrets (secrets), the list of objects (setup 4), the import into preview, promoteApp, the import into production (setup 5), the final delta and the switch (setup 6), the cleanup (setup 7).`,
        setup: [
          `In the old worker's repo: ${MOVE_KIT_INSTALL} (or ${MOVE_KIT_COPY}). Wire it in its entry file: ${MOVE_KIT_WIRING} (a class default export: firmkitRoute(request, env) first in its fetch); and firmkitObject(this.ctx, this.env, request) first in the fetch of class ${cls} (add a fetch if it has none). Its README has the details.`,
          `The token (this company's id and the old worker's host are in it), made in your shell and never shown, with OLD_HOST replaced by the host exportUrl will name (lower case, e.g. name.account.workers.dev or its own domain): ${moveTokenCommand(companyId)}; then npx wrangler secret put ${MOVE_TOKEN_SECRET} < ~/.firmkit-move-token there, and the same value here with uploadSecretLink {"name": "${MOVE_TOKEN_SECRET}"} (curl -sS -X PUT --data-binary @"$HOME/.firmkit-move-token" '<the link>'). It lasts 2 days and is sent to that host only. A second old worker in this company needs its own token (another host): its own file (~/.firmkit-move-token-2), its own secret name here (e.g. ${MOVE_TOKEN_SECRET}_2), and "tokenSecret": "${MOVE_TOKEN_SECRET}_2" in each importAppData call for it; on the old worker the secret is ${MOVE_TOKEN_SECRET} as always.`,
          "npx wrangler deploy (the old worker; its data stays where it is). Don't open or test the new app here before its first import: what its constructor stores then makes the import need \"replace\": true.",
          `Before the first import, list the objects with data: importAppData {"from": "durable-object", "binding": "${binding}", "list": true, "accountId": "<32 hex>", "script": "<the old worker's name>"}. It needs a Cloudflare API token with Account > Workers Scripts > Read (secret CLOUDFLARE_IMPORT_TOKEN; a token with only KV or R2 read gets "Authentication error"). The names in the code (idFromName) can miss objects made another way: "objects" alone copies only the names given.`,
          `importAppData {"from": "durable-object", "env": "preview", "binding": "${binding}", "exportUrl": "https://<the old worker's host>", "objects": ["<name>", ...]} (the names the old code passes to idFromName), or "ids" from the list. Production: promoteApp first (an import needs the environment's version), then the same with "env": "production".`,
          `The last changes: setupDomain the domain to this app (it waits in move mode and keeps reaching the old worker until its record changes, so it can stay the exportUrl until then); deploy the old worker with --var FIRMKIT_FREEZE:1 (POST, PUT, PATCH and DELETE get 503; skip its crons while set); importAppData again with "onlyChanged": true (only objects whose data changed are copied again); then switch the record. Does the old app write on GET (a GET that creates a user or counts a visit)? Check its code: FIRMKIT_FREEZE:1 doesn't stop those. Also set --var FIRMKIT_FREEZE_PATHS:/path1,/path2 (prefixes frozen for every method, kit 1.1), and don't trust the freeze: run the "onlyChanged" import once more right before the switch; every object should come back unchanged (one copied again: a write got through). An object here that has data the import didn't bring (or that the app wrote to since) is never replaced unasked: that object fails until you pass "replace": true.`,
          `After the switch: npm rm firmkit-move and its wiring, the secret there (echo y | npx wrangler secret delete ${MOVE_TOKEN_SECRET}: it has no --force), and manageSecret delete ${MOVE_TOKEN_SECRET} (and CLOUDFLARE_IMPORT_TOKEN) here. Deploying the old worker again (to remove the kit, or to restore it): its wrangler config still lists the domain in routes or custom_domains, and a plain wrangler deploy takes the domain back. Deploy it with a config without routes and custom_domains, workers_dev true or false as needed.`
        ],
        secrets: `The worker's own secret values move with the kit too: uploadSecretLink {"names": [...]} gives one link per name and the request to send to the old worker's /__firmkit/secrets. Third-party keys: better make new ones at the provider and paste them with uploadSecretLink.`
      };
    }
    const target = await this.doExportTarget(a, companyId, input.exportUrl, input.tokenSecret);
    if ("error" in target) return target;
    const { base, token, tokenName } = target;
    if (input.bulk && input.ids?.length) return { error: "bulk: true takes names (objects), or lists the ids on Cloudflare itself (accountId, script): leave ids out." };
    let names: string[] = [];
    if (input.names?.length) {
      if (input.objects?.length) return { error: "names go with ids (or a bulk import that lists the objects): objects are names already." };
      if (!input.bulk && !input.ids?.length) return { error: 'names go with ids: the listed objects (list: true) whose ids these names make on the old worker are imported under their names.' };
      const n = checkNames(input.names, IMPORT_JOB_LIMITS.doNames);
      if ("error" in n) return n;
      names = n;
    }
    if (input.bulk) return this.startImportJob(a, env, binding, "do", { exportUrl: base, objects: input.objects, ...(names.length ? { names } : {}), script: input.script, accountId: input.accountId, tokenSecret: tokenName, listTokenSecret: input.listTokenSecret, onlyChanged: !!input.onlyChanged, replace: input.replace === true });
    // D1: the one database of the binding, by the binding's name (the kit reads env[binding])
    let refs = d1 ? [{ name: binding }] : objectRefs(input.objects, input.ids);
    if ("error" in refs) return refs;
    try {
      const port = await this.doImportPort(a, env, v, cls, binding, base, token, companyId, d1 ? "d1" : "export");
      // Ids that are the names' on the old worker: imported under the name
      let named = 0;
      if (names.length) {
        const before = refs;
        refs = withNames(refs, await idsOfNames(port.remote, names));
        named = refs.filter((x, i) => x !== before[i]).length;
      }
      const r = await importObjects({
        refs,
        cursor,
        onlyChanged: !!input.onlyChanged,
        replace: input.replace === true,
        newRun: () => crypto.randomUUID().replace(/-/g, "").slice(0, 16),
        port
      });
      if (r.imported.length || r.wiped.length) this.storageChanged(a.name);
      if (r.error) {
        return {
          ...head,
          error: r.error,
          imported: r.imported.length,
          ...(r.wiped.length ? { wiped: r.wiped.slice(0, 50) } : {}),
          ...(r.cursor ? { cursor: r.cursor, next: "Fix that, then call importAppData again with the same list and this cursor: it goes on where it stopped (the object in progress isn't emptied again)." } : {})
        };
      }
      return {
        ...head,
        imported: r.imported.length,
        ...(names.length ? { byName: named } : {}),
        ...(r.wiped.length ? { wiped: r.wiped.slice(0, 50) } : {}),
        ...(r.imported.length ? { objects: r.imported.slice(0, 50) } : {}),
        ...(r.unchanged.length ? { unchanged: r.unchanged.length } : {}),
        ...(r.failed.length ? { failed: r.failed.slice(0, 50) } : {}),
        ...(r.inProgress ? { inProgress: r.inProgress } : {}),
        ...(r.cursor
          ? { cursor: r.cursor, next: "More waits: call importAppData again with the same list and this cursor." }
          : {
              done: true,
              next: r.failed.length
                ? "Fix what failed and import those objects again (a new call without cursor copies them from the start)."
                : `Before the switch: FIRMKIT_FREEZE on the old worker, then this call again with "onlyChanged": true. After it: manageSecret delete ${tokenName}.`
            })
      };
    } catch (e) {
      if (e instanceof ImportError) return { ...head, error: e.message };
      return { ...head, error: `The import stopped: ${String((e as Error)?.message || e).slice(0, 300)}. Call again with the cursor of the last answer (if there was one) to go on.` };
    }
  }

  // ----- Bulk imports: jobs the alarm runs to the end (import-jobs.ts) -----

  private importJobRow(id: string): ImportJobRow | undefined {
    return [...this.sql.exec("SELECT * FROM app_import_job WHERE id = ?", id)][0] as ImportJobRow | undefined;
  }

  /** A running job that has this binding, or (anyDo) any running Durable
   *  Object job of the app: an interactive import waits for it. */
  private runningImportJob(a: AppRow, env: AppEnv, binding: string, anyDo: boolean): { env: string; binding: string } | undefined {
    return [
      ...this.sql.exec(
        "SELECT env, binding FROM app_import_job WHERE app = ? AND incarnation = ? AND status = 'running' AND ((env = ? AND binding = ?) OR (? = 1 AND kind = 'do')) LIMIT 1",
        a.name,
        a.created_at,
        env,
        binding,
        anyDo ? 1 : 0
      )
    ][0] as { env: string; binding: string } | undefined;
  }

  /** bulk: true: a new job, or the running one (the same call twice), or
   *  the paused one resumed where it was. */
  private async startImportJob(a: AppRow, env: AppEnv, binding: string, kind: ImportJobKind, params: ImportJobParams): Promise<Record<string, unknown>> {
    if (kind === "do" && !params.retryOf) {
      if (params.objects?.length) {
        const names = [...new Set(params.objects.map(String))];
        if (names.length > IMPORT_JOB_LIMITS.doNames) return { error: `At most ${IMPORT_JOB_LIMITS.doNames.toLocaleString("en-US")} names in a bulk import: without objects, the job lists the namespace's objects on Cloudflare itself (accountId, script).` };
        if (names.some((n) => !n || n.length > 512)) return { error: "Each object is a non-empty name of at most 512 characters." };
        params = { ...params, objects: names, script: undefined, accountId: undefined, listTokenSecret: undefined };
      } else {
        params = { ...params, objects: undefined };
        if (!HEX32.test(String(params.accountId || ""))) return { error: 'A bulk import without names lists the old worker\'s objects on Cloudflare (a worker can\'t list its own Durable Objects): give accountId (32 hex) and script (the old worker\'s name), with a token with Workers Scripts Read in CLOUDFLARE_IMPORT_TOKEN (or listTokenSecret). Or give the names in objects.' };
        if (!/^[A-Za-z0-9_-]{1,63}$/.test(String(params.script || ""))) return { error: "script is the old worker's name on Cloudflare (name in its wrangler config)." };
        const listName = String(params.listTokenSecret || "CLOUDFLARE_IMPORT_TOKEN");
        if (secretNameError(listName)) return { error: `listTokenSecret ${JSON.stringify(listName).slice(0, 70)} isn't a secret name.` };
        if (!(await this.appSecretValues(a.name, [listName]))[listName]) {
          return { error: `No secret ${listName}. The job lists the objects with a read-only Cloudflare API token (Account > Workers Scripts > Read): ask the founder with uploadSecretLink {"name": "${listName}"} (never in chat), then call again. Or give the objects' names in objects.` };
        }
        params.listTokenSecret = listName;
      }
    }
    const now = new Date().toISOString();
    const open = [...this.sql.exec("SELECT * FROM app_import_job WHERE app = ? AND incarnation = ? AND env = ? AND binding = ? AND status IN ('running', 'paused')", a.name, a.created_at, env, binding)][0] as
      | ImportJobRow
      | undefined;
    const next = `It runs by itself, a step every few seconds, also when this chat ends: importAppData {"app": "${a.name}", "status": true} shows where it is; {"app": "${a.name}", "env": "${env}", "binding": "${binding}", "cancel": true} stops it.`;
    if (open) {
      if (open.params !== JSON.stringify(params) || open.kind !== kind) {
        return { error: `A bulk import of ${binding} (${env}) with other settings is ${open.status}: cancel it first (cancel: true), or call with the same settings to ${open.status === "paused" ? "resume" : "see"} it.`, ...this.importJobView(open) };
      }
      if (open.status === "running") return { ...this.importJobView(open), already: true, next };
      this.sql.exec("UPDATE app_import_job SET status = 'running', errors_in_row = 0, attempts = 0, last_error = NULL, next_at = 0, updated_at = ? WHERE id = ?", now, open.id);
      // Pages of runners: free again (their runners start with the next step)
      this.sql.exec("UPDATE app_import_page SET lease = NULL, slot = NULL, lease_until = NULL, deaths = 0, not_before = 0 WHERE job = ?", open.id);
      this.o.onImportQueued?.();
      return { ...this.importJobView(this.importJobRow(open.id)!), resumed: true, next };
    }
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO app_import_job (id, app, incarnation, env, binding, kind, params, state, status, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      id,
      a.name,
      a.created_at,
      env,
      binding,
      kind,
      JSON.stringify(params),
      JSON.stringify({ cursor: null } satisfies ImportJobState),
      now,
      now
    );
    this.o.onImportQueued?.();
    return { job: id, started: true, app: a.name, env, binding, kind, source: kind === "do" || params.source === "move-kit" ? "move kit" : "Cloudflare's API", ...(params.retryOf ? { retrying: this.importFailedCount(params.retryOf) } : {}), next };
  }

  /** retryFailed: a job that copies the failed objects of the binding's
   *  last finished job again (the same source). */
  private async retryImportJob(a: AppRow, env: AppEnv, binding: string): Promise<Record<string, unknown>> {
    const last = [...this.sql.exec("SELECT * FROM app_import_job WHERE app = ? AND incarnation = ? AND env = ? AND binding = ? AND status IN ('done', 'cancelled') ORDER BY started_at DESC LIMIT 1", a.name, a.created_at, env, binding)][0] as
      | ImportJobRow
      | undefined;
    if (!last) return { error: `No finished bulk import of ${binding} (${env}) to retry.` };
    if (last.kind === "kv") return { error: "A KV job has no single failed keys to retry: run the job again (bulk: true)." };
    const n = this.importFailedCount(last.id);
    if (!n) return { error: `The last bulk import of ${binding} (${env}) has no failed objects.` };
    let params: ImportJobParams;
    try {
      params = JSON.parse(last.params);
    } catch {
      return { error: "That job's settings can't be read." };
    }
    return this.startImportJob(a, env, binding, last.kind, { ...params, objects: undefined, retryOf: last.id });
  }

  private importFailedCount(job: string): number {
    return Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_import_failed WHERE job = ?", job)][0] as any)?.n) || 0;
  }

  /** One job as its status shows it (no tokens, no cursors). */
  private importJobView(r: ImportJobRow, failuresMax: number = IMPORT_JOB_LIMITS.failuresShown): Record<string, unknown> {
    const started = Date.parse(r.started_at);
    const end = r.finished_at ? Date.parse(r.finished_at) : Date.now();
    const secs = Math.max(1, (end - started) / 1000);
    const rate = r.done / secs;
    const total = r.kind === "do" ? null : r.total;
    const failures = ([...this.sql.exec("SELECT item, error FROM app_import_failed WHERE job = ? ORDER BY rowid LIMIT ?", r.id, failuresMax)] as { item: string; error: string }[]).map((f) => ({
      item: r.kind === "do" ? refLabel(f.item) : f.item,
      error: f.error
    }));
    let state: ImportJobState | null = null;
    try {
      state = JSON.parse(r.state);
    } catch {}
    // Durable Objects emptied here and copied in part: what a stopped job leaves
    // (in progress there, and already past the digest: emptied here)
    const half =
      r.kind === "do" && r.status !== "running" && r.status !== "done"
        ? Object.keys(state?.doing || {})
            .filter(
              (k) =>
                [...this.sql.exec("SELECT 1 FROM app_do_import WHERE app = ? AND incarnation = ? AND env = ? AND ref = ? AND json_extract(state, '$.phase') IN ('export', 'verify') LIMIT 1", r.app, r.incarnation, r.env, k)].length > 0
            )
            .map(refLabel)
        : [];
    let params: ImportJobParams = {};
    try {
      params = JSON.parse(r.params);
    } catch {}
    const status = r.status === "done" && r.failed ? "done-with-failures" : r.status;
    return {
      job: r.id,
      app: r.app,
      env: r.env,
      binding: r.binding,
      kind: r.kind === "r2" ? "R2 bucket" : r.kind === "kv" ? "KV namespace" : "Durable Objects",
      source: r.kind === "do" || params.source === "move-kit" ? "move kit" : "Cloudflare's API",
      ...(params.retryOf ? { retryOf: params.retryOf } : {}),
      status,
      done: r.done,
      ...(r.kind === "r2" ? { bytes: r.bytes } : {}),
      listed: r.listed,
      ...(r.kind === "do" || r.unchanged ? { unchanged: r.unchanged } : {}),
      ...(r.skipped ? { skipped: r.skipped } : {}),
      failed: r.failed,
      ...(total ? { total, percent: Math.min(100, Math.round((1000 * r.done) / total) / 10) } : {}),
      ...(r.total_bytes ? { totalBytes: r.total_bytes } : {}),
      perSecond: Math.round(rate * 10) / 10,
      ...(r.status === "running" && state?.runners ? { runners: this.importRunnerCount() } : {}),
      ...(r.status === "running" && total && rate > 0 ? { minutesLeft: Math.ceil((total - r.done) / rate / 60) } : {}),
      ...(r.last_error ? { lastError: r.last_error } : {}),
      ...(failures.length ? { failures, ...(r.failed > failures.length ? { failuresShown: `${failures.length} of ${r.failed}: status with job "${r.id}" lists up to 1,000` } : {}) } : {}),
      ...(half.length ? { halfCopied: half, halfCopiedNote: "Emptied here and copied in part when the job stopped: resume the job (or import them again) before using them." } : {}),
      startedAt: r.started_at,
      updatedAt: r.updated_at,
      ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
      ...(r.status === "paused" ? { next: "Fix the reason (lastError), then call importAppData with the same settings and bulk: true: it goes on where it stopped." } : {}),
      ...(status === "done-with-failures" ? { next: `${r.failed} ${r.failed === 1 ? "object" : "objects"} failed (failures says why): fix the reason, then importAppData {"app": "${r.app}", "env": "${r.env}", "binding": "${r.binding}", "retryFailed": true} copies them again.` } : {})
    };
  }

  /** importAppData status: the app's jobs, newest first (or one job, with
   *  up to 1,000 of its failures). */
  private importJobStatus(a: AppRow, job: string | null): Record<string, unknown> {
    if (job) {
      const r = this.importJobRow(job);
      if (!r || r.app !== a.name) return { error: `No bulk import ${JSON.stringify(job).slice(0, 60)} of ${a.name}.` };
      return { app: a.name, jobs: [this.importJobView(r, 1000)] };
    }
    const rows = [...this.sql.exec("SELECT * FROM app_import_job WHERE app = ? AND incarnation = ? ORDER BY started_at DESC LIMIT 10", a.name, a.created_at)] as unknown as ImportJobRow[];
    return { app: a.name, jobs: rows.map((r) => this.importJobView(r)), ...(rows.length ? {} : { note: "No bulk imports (importAppData with bulk: true starts one)." }) };
  }

  /** importAppData cancel: the binding's job (or all the app's in env)
   *  stops; what it copied stays. */
  private cancelImportJobs(a: AppRow, env: AppEnv, binding: string | null): Record<string, unknown> {
    const now = new Date().toISOString();
    const rows = [
      ...this.sql.exec(
        "SELECT id FROM app_import_job WHERE app = ? AND incarnation = ? AND env = ? AND (? IS NULL OR binding = ?) AND status IN ('running', 'paused')",
        a.name,
        a.created_at,
        env,
        binding,
        binding
      )
    ] as { id: string }[];
    for (const r of rows) {
      this.sql.exec("UPDATE app_import_job SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?", now, now, r.id);
      this.importForgetPages(r.id);
    }
    const views = rows.map((r) => this.importJobView(this.importJobRow(r.id)!));
    const half = views.flatMap((v) => (Array.isArray(v.halfCopied) ? (v.halfCopied as string[]) : []));
    return {
      app: a.name,
      env,
      cancelled: rows.length,
      ...(rows.length ? { note: "What was copied stays." } : { note: "No running or paused bulk import there." }),
      ...(half.length ? { halfCopied: half, halfCopiedNote: "These Durable Objects were emptied here and copied in part: import them again before using them." } : {})
    };
  }

  /** Why a bulk import can't copy now (the month's budget stopped the
   *  apps, or the company's storage can't grow: guardStorage), with how
   *  to go on; null: it may. */
  private async importStorageStop(): Promise<string | null> {
    const resume = " Then resume: the same importAppData call with bulk: true goes on where it stopped.";
    const st = await this.usageStatus();
    if (st.stop) return `This company's monthly budget has stopped its apps (${STOP_WORDS[st.stop]}): the founder tops up the wallet or raises its cap (walletSettings).${resume}`;
    if (this.storageFull()) return STORAGE_FULL_TEXT + resume;
    return null;
  }

  /** When the next step of a running job is due (ms), or null. */
  importJobNextAt(): number | null {
    const r = [...this.sql.exec("SELECT MIN(next_at) AS at FROM app_import_job WHERE status = 'running'")][0] as { at: number | null } | undefined;
    return r?.at === null || r?.at === undefined ? null : Number(r.at);
  }

  /** The alarm: one step of the running job whose turn it is
   *  (import-jobs.ts). Errors end in the job's row, never here. */
  async importJobTick(now = Date.now()): Promise<void> {
    const r = [...this.sql.exec("SELECT * FROM app_import_job WHERE status = 'running' AND next_at <= ? ORDER BY updated_at LIMIT 1", now)][0] as ImportJobRow | undefined;
    if (!r) return;
    const stamp = () => new Date().toISOString();
    const setStatus = (status: ImportJobStatus, error: string | null) =>
      this.sql.exec(
        `UPDATE app_import_job SET status = ?, last_error = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
        status,
        error,
        stamp(),
        status === "running" || status === "paused" ? null : stamp(),
        r.id
      );
    // A step the platform stopped (time, CPU, memory, an eviction) never
    // got to say so: counted before each step, reset after one that ends
    if (r.attempts >= IMPORT_JOB_LIMITS.retries) {
      setStatus("paused", `A step didn't finish ${r.attempts} times in a row (stopped by the platform: its time, CPU or memory)${r.last_error ? `; the last error before: ${r.last_error}` : ""}. Resume to try again.`);
      return;
    }
    this.sql.exec("UPDATE app_import_job SET attempts = attempts + 1, next_at = ? WHERE id = ?", Date.now() + retryDelayMs(r.attempts + 1), r.id);
    const a = this.app(r.app);
    if (!a || a.created_at !== r.incarnation) {
      setStatus("cancelled", "The app was deleted.");
      return;
    }
    let state: ImportJobState;
    let params: ImportJobParams;
    try {
      state = JSON.parse(r.state);
      params = JSON.parse(r.params);
    } catch {
      setStatus("paused", "The job's saved state can't be read: cancel it and start again.");
      return;
    }
    const env = r.env as AppEnv;
    // Saved after each part of the step; false once it isn't running any more
    const save: SaveStep = (s, add, failures) => {
      const cur = [...this.sql.exec("SELECT status, failed FROM app_import_job WHERE id = ?", r.id)][0] as { status: string; failed: number } | undefined;
      if (!cur || cur.status !== "running") return false;
      // Every failed object is kept (up to failuresKept): retryFailed copies them again
      let room = Math.max(0, IMPORT_JOB_LIMITS.failuresKept - Number(cur.failed || 0));
      for (const f of failures) {
        if (room-- <= 0) break;
        this.sql.exec("INSERT INTO app_import_failed (job, item, error, at) VALUES (?, ?, ?, ?)", r.id, f.item.slice(0, 1100), f.error.slice(0, 300), stamp());
      }
      this.sql.exec(
        `UPDATE app_import_job SET state = ?, done = done + ?, bytes = bytes + ?, failed = failed + ?, skipped = skipped + ?, unchanged = unchanged + ?, listed = listed + ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(s),
        add.done,
        add.bytes,
        add.failed,
        add.skipped,
        add.unchanged,
        add.listed,
        stamp(),
        r.id
      );
      return true;
    };
    // A retry: the failed objects of the earlier job, in order
    const retryRows = (after: string | null, n: number) =>
      [...this.sql.exec("SELECT rowid AS id, item FROM app_import_failed WHERE job = ? AND rowid > ? ORDER BY rowid LIMIT ?", params.retryOf!, Number(after || 0), n)] as { id: number; item: string }[];
    const budget = new StepBudget();
    let outcome: (StepOutcome & { error?: string }) | null = null;
    let doBusy = false;
    try {
      const v = this.version(env === "preview" ? a.preview_version : a.production_version);
      if (!v || v.kind !== "worker") throw new JobPause(`${a.name} has no ${env === "preview" ? "preview" : "live version"} with code now: deploy${env === "production" ? " and promote" : ""} it, then resume.`);
      if ((await this.tier()) !== "paid") throw new JobPause("Imports need a paid account: resume after paying (a wallet top-up).");
      // The budget stopped, or the company's storage can't grow this month:
      // nothing is copied (nor counted as failed) until the founder lifts it
      const stopped = await this.importStorageStop();
      if (stopped) throw new JobPause(stopped);
      const readToken = async (name: string, need: string) => {
        const t = ((await this.appSecretValues(a.name, [name]))[name] || "").trim();
        if (!t) throw new JobPause(`No secret ${name} any more: ${need}, then resume.`);
        return t;
      };
      const companyId = await this.o.companyId();
      // The move kit: the old worker's address and token, checked again each step
      const kit = async () => {
        const target = await this.doExportTarget(a, companyId, params.exportUrl, params.tokenSecret);
        if ("error" in target) throw new JobPause(target.error);
        return target;
      };
      // A refused token, the kit missing or too old, no such binding there: the founder fixes it
      const pauses = (e: unknown) => e instanceof ImportError || e instanceof JobPause;
      if (r.kind === "r2" && this.importByRunners(params)) {
        // Runners copy it (app-import-runner.ts): this step only looks after them
        if (!(this.configOf(v)?.r2 || {})[r.binding]) throw new JobPause(`The ${env} version of ${a.name} has no R2 bucket ${r.binding} now.`);
        if (!this.o.env.FILES) throw new Error("Files aren't available right now.");
        const finished = await this.importCoordinate(r, state, params, companyId, await kit());
        this.sql.exec("UPDATE app_import_job SET steps = steps + 1, attempts = 0, next_at = ? WHERE id = ?", Date.now() + IMPORT_JOB_LIMITS.coordinatorMs, r.id);
        if (finished) this.importFinish(r.id);
        return;
      }
      if (r.kind === "r2") {
        const bucket = (this.configOf(v)?.r2 || {})[r.binding];
        if (!bucket) throw new JobPause(`The ${env} version of ${a.name} has no R2 bucket ${r.binding} now.`);
        if (!this.o.env.FILES) throw new Error("Files aren't available right now.");
        let source: R2Source;
        if (params.source === "move-kit") {
          const t = await kit();
          source = {
            list: async (cursor) => ({ ...(await kitR2List({ base: t.base, token: t.token, binding: r.binding, cursor, limit: IMPORT_JOB_LIMITS.r2Page })), calls: 1 }),
            get: (key) => kitR2Get({ base: t.base, token: t.token, binding: r.binding, key }),
            concurrency: IMPORT_JOB_LIMITS.r2Concurrency,
            gapMs: 0
          };
        } else {
          const token = await readToken(params.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN", `a read-only Cloudflare API token (Account > Workers R2 Storage > Read) with uploadSecretLink {"name": "${params.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN"}"}, or the move kit (from "move-kit")`);
          const where = { token, accountId: String(params.accountId), bucket: String(params.bucket || bucket) };
          source = {
            list: async (cursor) => ({ ...(await r2RestList({ ...where, cursor, perPage: IMPORT_JOB_LIMITS.r2Page })), calls: 1 }),
            get: (key) => r2RestGet({ ...where, key }),
            // Under Cloudflare's API rate limit
            concurrency: 1,
            gapMs: CF_API_GAP_MS
          };
        }
        if (params.retryOf) {
          // The earlier job's failed keys instead of the listing
          source = {
            ...source,
            list: async (cursor) => {
              const rows = retryRows(cursor, IMPORT_JOB_LIMITS.r2Page);
              return { objects: rows.map((x) => ({ key: x.item, size: 0 })), cursor: rows.length === IMPORT_JOB_LIMITS.r2Page ? String(rows[rows.length - 1].id) : null, calls: 0 };
            }
          };
        }
        // Billed from the new size at once, and the storage guard sees it (#377)
        const files = new ScopedFiles({ bucket: this.o.env.FILES, db: this.o.env.DB, companies: this.o.env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "app", app: a.name, env }, onSize: (d) => this.noteFilesDelta(d), appGone: () => !this.hasApp(a.name) });
        outcome = await r2Step({
          source,
          state,
          budget,
          put: async (key, got) => {
            await files.put(`r2/${bucket}/${key}`, got.body, { size: got.size, contentType: got.contentType });
            this.usage.add(a.name, { r2_class_a: 1 });
          },
          // The files' size limit or daily limit: the founder decides; an
          // object too large or with a name files can't hold: its own
          verdict: (e) => (e instanceof FilesError ? (e.status === 507 || e.status === 429 ? "pause" : e.status >= 400 && e.status < 500 ? "failed" : "retry") : "retry"),
          pauses,
          save
        });
      } else if (r.kind === "kv") {
        if (!(this.configOf(v)?.kv || []).includes(r.binding)) throw new JobPause(`The ${env} version of ${a.name} has no KV namespace ${r.binding} now.`);
        const spec = await this.specFor(a, env, v, KV_CLASS, r.binding);
        const write = async (entries: KvEntry[]) => {
          await hostStub(this.o.env, spec, KV_CLASS, r.binding).call(spec, "writeMany", [entries]);
        };
        let page: KvPage;
        let gapMs = 0;
        if (params.source === "move-kit") {
          const t = await kit();
          // A large value (kit 1.5) a part at a time
          const stub = () => hostStub(this.o.env, spec, KV_CLASS, r.binding);
          const writeLarge = async (key: string, body: ReadableStream<Uint8Array>, expiration: number | null, metadata: string | null): Promise<number> => {
            const upload = crypto.randomUUID().replace(/-/g, "");
            let staged = false;
            try {
              return await stageKvValue({
                body: guardedBody(body),
                chunk: KV_LIMITS.chunk,
                perCall: IMPORT_LIMITS.kitKvPartsPerCall,
                max: KV_LIMITS.valueBytes,
                stage: async (n, list) => {
                  staged = true;
                  await stub().call(spec, "stage", [upload, n, list]);
                },
                commit: async () => {
                  await stub().call(spec, "commit", [upload, key, expiration, metadata]);
                }
              });
            } catch (e) {
              // Its parts go at once (stage from 0 with none), not a day later
              // by the sweep: a value over 25 MiB leaves up to 25 MiB, again
              // each time its page is done again
              if (staged) await stub().call(spec, "stage", [upload, 0, []]).catch(() => {});
              throw e;
            }
          };
          page = (cursor, after) => importKvFromKit({ base: t.base, token: t.token, binding: r.binding, cursor, after, write, writeLarge });
        } else {
          const token = await readToken(params.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN", `a read-only Cloudflare API token (Account > Workers KV Storage > Read) with uploadSecretLink {"name": "${params.tokenSecret || "CLOUDFLARE_IMPORT_TOKEN"}"}, or the move kit (from "move-kit")`);
          gapMs = CF_API_GAP_MS;
          page = async (cursor) => {
            let writes = 0;
            const x = await importKvFromCloudflare({
              token,
              accountId: String(params.accountId),
              namespaceId: String(params.namespaceId),
              cursor: cursor || undefined,
              write: async (entries) => {
                writes++;
                await write(entries);
              }
            });
            return { ...x, calls: 1 + Math.ceil((x.imported + x.skipped) / 100) + writes };
          };
        }
        outcome = await kvStep({ page, state, budget, save, gapMs, pauses });
      } else {
        const found = this.doClassOf(a, env, v, this.configOf(v), r.binding);
        if ("error" in found) throw new JobPause(found.error);
        if (this.moveOut.isMoving(a.name)) throw new Error(MOVING_ERROR(a.name));
        // An importAppData call of the app is running: this step waits
        if (this.doImportBusy.has(a.name)) {
          this.sql.exec("UPDATE app_import_job SET attempts = 0, next_at = ? WHERE id = ?", Date.now() + 5_000, r.id);
          return;
        }
        this.doImportBusy.add(a.name);
        doBusy = true;
        const target = await kit();
        const port = await this.doImportPort(a, env, v, found.cls, r.binding, target.base, target.token, companyId);
        const listName = params.listTokenSecret || "CLOUDFLARE_IMPORT_TOKEN";
        // A retry: every failed object of the earlier job, a page at a time
        const keys = params.retryOf
          ? (at: number, n: number) =>
              ([...this.sql.exec("SELECT item FROM app_import_failed WHERE job = ? ORDER BY rowid LIMIT ? OFFSET ?", params.retryOf!, n, at)] as { item: string }[]).map((x) => x.item)
          : params.objects?.length
            ? params.objects.map((n) => refKey({ name: n }))
            : null;
        outcome = await doStep({
          state,
          budget,
          keys,
          list: async (cursor, namespace) => {
            const page = await listCloudflareObjects({
              token: await readToken(listName, `a read-only Cloudflare API token (Account > Workers Scripts > Read) with uploadSecretLink {"name": "${listName}"}`),
              accountId: String(params.accountId),
              script: String(params.script),
              cls: found.cls,
              cursor: cursor || undefined,
              namespaceId: namespace
            });
            if (!params.names?.length) return page;
            // The names' ids on the old worker, once per job (kept in memory)
            let named = this.importNamed.get(r.id);
            if (!named) {
              named = await idsOfNames(port.remote, params.names);
              this.importNamed.set(r.id, named);
            }
            return { ...page, named, calls: page.calls + 1 };
          },
          port,
          onlyChanged: !!params.onlyChanged,
          replace: params.replace === true,
          newRun: () => crypto.randomUUID().replace(/-/g, "").slice(0, 16),
          save,
          blocked: () => (this.storageFull() ? STORAGE_FULL_TEXT : this.usageCache?.status.stop ? `This company's monthly budget has stopped its apps (${STOP_WORDS[this.usageCache.status.stop]}).` : null)
        });
      }
      if (outcome.add.done && r.kind !== "r2") this.storageChanged(a.name);
      if (outcome.error) throw new ImportError(outcome.error);
      this.sql.exec("UPDATE app_import_job SET steps = steps + 1, errors_in_row = 0, attempts = 0, next_at = ? WHERE id = ?", Date.now() + IMPORT_JOB_LIMITS.gapMs, r.id);
      if (outcome.finished) setStatus("done", null);
    } catch (e) {
      const msg = String((e as Error)?.message || e).slice(0, 400);
      // A token refused, a secret, the kit or a namespace missing: the founder fixes it
      const pause = e instanceof JobPause || (e instanceof ImportError && /refused the token|No secret|has no Durable Object namespace|isn't the move kit|move kit|firmkit-move|binding/i.test(msg));
      if (pause) {
        this.sql.exec("UPDATE app_import_job SET attempts = 0 WHERE id = ?", r.id);
        setStatus("paused", msg);
      } else {
        const n = (Number(([...this.sql.exec("SELECT errors_in_row AS n FROM app_import_job WHERE id = ?", r.id)][0] as any)?.n) || 0) + 1;
        const after = e instanceof JobRetry ? e.afterMs : 0;
        this.sql.exec(
          "UPDATE app_import_job SET errors_in_row = ?, attempts = 0, last_error = ?, steps = steps + 1, next_at = ?, updated_at = ? WHERE id = ?",
          n,
          msg,
          Date.now() + Math.max(retryDelayMs(n), after),
          stamp(),
          r.id
        );
        if (n >= IMPORT_JOB_LIMITS.retries) setStatus("paused", `${msg} (${n} times in a row)`);
      }
    } finally {
      if (doBusy) this.doImportBusy.delete(a.name);
    }
  }

  // ----- R2 jobs copied by runners (app-import-runner.ts, import-jobs.ts copyR2Page) -----

  /** A Durable Object job's names by the ids they make on the old worker
   *  (ImportJobParams.names), per job */
  private importNamed = new Map<string, Map<string, string>>();
  /** When the runner last asked, per job and slot (the company DO starts
   *  the ones that went quiet) */
  private importBeats = new Map<string, number>();
  /** A runner quiet this long is started again (tests: 0) */
  importQuietMs = 20_000;
  /** The listing of a job in progress (one at a time) */
  private importListing = new Map<string, Promise<void>>();
  /** The kit's address and token per job, read from the secret at most
   *  this often (each claim needs them) */
  private importKits = new Map<string, { at: number; base: string; token: string }>();

  /** A move-kit R2 job (not a retry) is copied by runners, where they run */
  private importByRunners(params: ImportJobParams): boolean {
    return params.source === "move-kit" && !params.retryOf && !!this.o.env.APP_IMPORT;
  }

  /** Runners per job now: r2Runners, shared under the company's ceiling */
  private importRunnerCount(): number {
    const n = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_import_job WHERE status = 'running' AND kind = 'r2' AND json_extract(state, '$.runners') IS NOT NULL")][0] as any)?.n) || 1;
    return Math.max(1, Math.min(IMPORT_JOB_LIMITS.r2Runners, Math.floor(IMPORT_JOB_LIMITS.r2RunnersPerCompany / Math.max(1, n))));
  }

  private importSetStatus(id: string, status: ImportJobStatus, error: string | null) {
    const at = new Date().toISOString();
    this.sql.exec(
      "UPDATE app_import_job SET status = ?, last_error = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'",
      status,
      error,
      at,
      status === "running" || status === "paused" ? null : at,
      id
    );
  }

  /** A job copied to the end: done, its pages and reports gone */
  private importFinish(id: string) {
    this.importSetStatus(id, "done", null);
    this.importForgetPages(id);
  }

  private importForgetPages(id: string) {
    this.sql.exec("DELETE FROM app_import_page WHERE job = ?", id);
    this.importKits.delete(id);
  }

  /** Cut listed keys into pages (r2Page each) */
  private importAddPages(job: string, keys: R2PageKey[], stops: Record<string, number> = {}) {
    for (let i = 0; i < keys.length; i += IMPORT_JOB_LIMITS.r2Page) {
      const part = keys.slice(i, i + IMPORT_JOB_LIMITS.r2Page);
      const s: Record<string, number> = {};
      for (const k of part) if (stops[k.key]) s[k.key] = stops[k.key];
      this.sql.exec("INSERT INTO app_import_page (job, keys, stops) VALUES (?, ?, ?)", job, JSON.stringify(part), Object.keys(s).length ? JSON.stringify(s) : null);
    }
  }

  /** The alarm's step of a job copied by runners: a job begun before the
   *  runners goes on where it was (its page's objects left become a page;
   *  the same size counts as the same object), pages whose runner went
   *  quiet go back, and each runner that went quiet is started again while
   *  there is a page to copy. True: every page is copied. */
  private async importCoordinate(r: ImportJobRow, state: ImportJobState, params: ImportJobParams, companyId: string, kit: { base: string; token: string }): Promise<boolean> {
    const L = IMPORT_JOB_LIMITS;
    if (!state.runners) {
      // The kit's version first (getMany or not): its pages may come before a listing
      const probe = await kitR2List({ base: kit.base, token: kit.token, binding: r.binding, limit: 1 });
      const cur = this.importJobRow(r.id);
      if (!cur || cur.status !== "running") return false;
      state = JSON.parse(cur.state);
      if (!state.runners) {
        this.importAddPages(r.id, state.r2 || [], state.stops || {});
        state.runners = { kit: probe.version, sameSize: !!params.onlyChanged || cur.done > 0 || cur.listed > 0 };
        delete state.r2;
        delete state.stops;
        this.sql.exec("UPDATE app_import_job SET state = ? WHERE id = ?", JSON.stringify(state), r.id);
      }
    }
    const now = Date.now();
    // A runner that died with a page (a restart, a crash): the page goes back
    for (const p of [...this.sql.exec("SELECT id, deaths FROM app_import_page WHERE job = ? AND lease IS NOT NULL AND lease_until < ?", r.id, now)] as { id: number; deaths: number }[]) {
      this.sql.exec("UPDATE app_import_page SET lease = NULL, slot = NULL, deaths = deaths + 1 WHERE id = ?", p.id);
      if (p.deaths + 1 >= L.retries) throw new JobPause(`A page of this job wasn't copied ${p.deaths + 1} times in a row (its runner was stopped by the platform: its time, CPU or memory). Resume to try again.`);
    }
    const pages = [...this.sql.exec("SELECT COUNT(*) AS n, SUM(lease IS NULL AND not_before <= ?) AS free FROM app_import_page WHERE job = ?", now, r.id)][0] as { n: number; free: number | null };
    if (state.listed && !Number(pages.n)) return true;
    if (!state.listed || Number(pages.free) > 0) {
      const ns = inRegion(this.o.env.APP_IMPORT!, this.o.region);
      const k = this.importRunnerCount();
      for (let slot = 0; slot < k; slot++) {
        const key = `${r.id}:${slot}`;
        if (now - (this.importBeats.get(key) || 0) < this.importQuietMs) continue;
        this.importBeats.set(key, now);
        try {
          await (ns.get(ns.idFromName(importRunnerName(companyId, r.id, slot))) as unknown as { start(o: unknown): Promise<unknown> }).start({ companyId, job: r.id, slot });
        } catch (e) {
          console.error("apps: import runner not started", String(e).slice(0, 200));
        }
      }
    }
    return false;
  }

  /** The kit's address and token for a job's runners (checked as each step
   *  checks them; read again after a minute) */
  private async importKit(a: AppRow, r: ImportJobRow, params: ImportJobParams, companyId: string): Promise<{ base: string; token: string }> {
    const hit = this.importKits.get(r.id);
    if (hit && Date.now() - hit.at < 60_000) return hit;
    const target = await this.doExportTarget(a, companyId, params.exportUrl, params.tokenSecret);
    if ("error" in target) throw new JobPause(target.error);
    const kit = { at: Date.now(), base: target.base, token: target.token };
    this.importKits.set(r.id, kit);
    return kit;
  }

  /** The next keys of the kit's listing, as pages (one listing at a time) */
  private async importList(job: string, kit: { base: string; token: string }, binding: string): Promise<void> {
    let p = this.importListing.get(job);
    if (!p) {
      p = (async () => {
        const row = this.importJobRow(job);
        if (!row || row.status !== "running") return;
        const state = JSON.parse(row.state) as ImportJobState;
        if (state.listed) return;
        const page = await kitR2List({ base: kit.base, token: kit.token, binding, cursor: state.cursor, limit: IMPORT_JOB_LIMITS.r2ListPage });
        const cur = this.importJobRow(job);
        if (!cur || cur.status !== "running") return;
        const s = JSON.parse(cur.state) as ImportJobState;
        if (s.cursor !== state.cursor || s.listed) return;
        this.importAddPages(job, page.objects);
        s.cursor = page.cursor;
        if (!page.cursor) s.listed = true;
        s.runners = { kit: page.version, sameSize: !!s.runners?.sameSize };
        this.sql.exec("UPDATE app_import_job SET state = ?, listed = listed + ?, updated_at = ? WHERE id = ?", JSON.stringify(s), page.objects.length, new Date().toISOString(), job);
      })().finally(() => this.importListing.delete(job));
      this.importListing.set(job, p);
    }
    await p;
  }

  /** An error of the job's runners (or its listing): retried with a
   *  growing wait (the page waits), the job paused after retries in a row */
  private importError(r: ImportJobRow, msg: string, afterMs = 0): number {
    const n = (Number(([...this.sql.exec("SELECT errors_in_row AS n FROM app_import_job WHERE id = ?", r.id)][0] as any)?.n) || 0) + 1;
    this.sql.exec("UPDATE app_import_job SET errors_in_row = ?, last_error = ?, updated_at = ? WHERE id = ?", n, msg.slice(0, 400), new Date().toISOString(), r.id);
    if (n >= IMPORT_JOB_LIMITS.retries) this.importSetStatus(r.id, "paused", `${msg.slice(0, 400)} (${n} times in a row)`);
    return Math.max(retryDelayMs(n), afterMs);
  }

  /** A runner asks for a page (CompanyDO.appImportClaim). */
  async importClaim(job: string, slot: number): Promise<ImportClaim> {
    const L = IMPORT_JOB_LIMITS;
    const r = this.importJobRow(String(job));
    if (!r || r.status !== "running" || r.kind !== "r2") return { stop: "The job isn't running." };
    slot = Number(slot);
    this.importBeats.set(`${r.id}:${slot}`, Date.now());
    if (!(slot >= 0 && slot < this.importRunnerCount())) return { stop: "Fewer runners now." };
    let state: ImportJobState;
    let params: ImportJobParams;
    try {
      state = JSON.parse(r.state);
      params = JSON.parse(r.params);
    } catch {
      return { stop: "The job's state can't be read." };
    }
    if (!state.runners || !this.importByRunners(params)) return { wait: L.coordinatorMs };
    const a = this.app(r.app);
    if (!a || a.created_at !== r.incarnation) return { stop: "The app was deleted." };
    // A page this slot held and never reported: its runner stopped midway
    this.sql.exec("UPDATE app_import_page SET lease = NULL, slot = NULL, deaths = deaths + 1 WHERE job = ? AND slot = ? AND lease IS NOT NULL", r.id, slot);
    const stopped = await this.importStorageStop();
    if (stopped) {
      this.importSetStatus(r.id, "paused", stopped);
      return { stop: stopped };
    }
    const v = this.version(r.env === "preview" ? a.preview_version : a.production_version);
    const bucket = v ? (this.configOf(v)?.r2 || {})[r.binding] : undefined;
    if (!bucket) return { wait: L.coordinatorMs };
    const companyId = await this.o.companyId();
    let kit: { base: string; token: string };
    try {
      kit = await this.importKit(a, r, params, companyId);
    } catch (e) {
      this.importSetStatus(r.id, "paused", String((e as Error)?.message || e).slice(0, 400));
      return { stop: "paused" };
    }
    for (let tries = 0; tries < 3; tries++) {
      const now = Date.now();
      const p = [...this.sql.exec("SELECT id, keys FROM app_import_page WHERE job = ? AND lease IS NULL AND not_before <= ? ORDER BY id LIMIT 1", r.id, now)][0] as { id: number; keys: string } | undefined;
      if (p) {
        const lease = crypto.randomUUID();
        this.sql.exec("UPDATE app_import_page SET lease = ?, slot = ?, lease_until = ? WHERE id = ?", lease, slot, now + L.leaseMs, p.id);
        const st = JSON.parse(this.importJobRow(r.id)!.state) as ImportJobState;
        return {
          work: {
            job: r.id,
            page: p.id,
            lease,
            keys: JSON.parse(p.keys),
            kit: { base: kit.base, token: kit.token, binding: r.binding, many: moveKitHasMany(st.runners?.kit) },
            target: { companyId, app: a.name, env: r.env as AppEnv, bucket },
            sameSize: !!st.runners?.sameSize
          }
        };
      }
      const cur = JSON.parse(this.importJobRow(r.id)!.state) as ImportJobState;
      if (cur.listed) break;
      try {
        await this.importList(r.id, kit, r.binding);
      } catch (e) {
        const msg = String((e as Error)?.message || e);
        if (e instanceof ImportError) {
          this.importSetStatus(r.id, "paused", msg.slice(0, 400));
          return { stop: "paused" };
        }
        return { wait: this.importError(r, msg, e instanceof RetryLater ? e.afterMs : 0) };
      }
      if (this.importJobRow(r.id)?.status !== "running") return { stop: "The job isn't running." };
    }
    const later = Number(([...this.sql.exec("SELECT MIN(not_before) AS t FROM app_import_page WHERE job = ? AND lease IS NULL", r.id)][0] as any)?.t);
    if (later) return { wait: Math.max(500, later - Date.now()) };
    const left = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_import_page WHERE job = ?", r.id)][0] as any)?.n) || 0;
    if (!left && JSON.parse(this.importJobRow(r.id)!.state).listed) this.importFinish(r.id);
    return { stop: "No page to copy now." };
  }

  /** A runner's report of a page (CompanyDO.appImportReport): taken once
   *  (its id). The files' size change and R2 writes count whatever became
   *  of the job; the page's keys it settled leave the page; the rest stay
   *  (again: a strike each, failed after stopsPerObject). */
  async importReport(rep: R2Report & { id: string; lease: string }): Promise<{ go: boolean }> {
    const L = IMPORT_JOB_LIMITS;
    const running = () => this.importJobRow(String(rep.job))?.status === "running";
    if (!rep || typeof rep.id !== "string") return { go: false };
    if ([...this.sql.exec("SELECT 1 FROM app_import_report WHERE id = ?", rep.id)].length) return { go: running() };
    const now = Date.now();
    this.sql.exec("INSERT INTO app_import_report (id, at) VALUES (?, ?)", rep.id, now);
    this.sql.exec("DELETE FROM app_import_report WHERE at < ?", now - 24 * 3600_000);
    if (Number(rep.sizeDelta)) this.noteFilesDelta(Number(rep.sizeDelta));
    const r = this.importJobRow(String(rep.job));
    if (!r) return { go: false };
    if (Number(rep.puts) > 0) this.usage.add(r.app, { r2_class_a: Number(rep.puts) });
    this.importBeats.set(`${r.id}:${rep.slot}`, now);
    const add = zeroCounts();
    const failures: { item: string; error: string }[] = [];
    const p = [...this.sql.exec("SELECT id, keys, stops, lease FROM app_import_page WHERE id = ? AND job = ?", Number(rep.page), r.id)][0] as { id: number; keys: string; stops: string | null; lease: string | null } | undefined;
    let wait = 0;
    if (p) {
      const keys = JSON.parse(p.keys) as R2PageKey[];
      const stops = (p.stops ? JSON.parse(p.stops) : {}) as Record<string, number>;
      const inPage = new Map(keys.map((k) => [k.key, k]));
      const gone = new Set<string>();
      const take = (k: string) => inPage.has(k) && !gone.has(k) && (gone.add(k), true);
      for (const k of rep.done || []) if (take(k)) (add.done++, (add.bytes += inPage.get(k)!.size));
      for (const k of rep.unchanged || []) if (take(k)) add.unchanged++;
      for (const k of rep.gone || []) if (take(k)) add.skipped++;
      for (const f of rep.failed || []) if (take(f.item)) (add.failed++, failures.push({ item: f.item, error: f.error }));
      for (const x of rep.again || []) {
        if (!inPage.has(x.key) || gone.has(x.key)) continue;
        wait = Math.max(wait, 1_000);
        if (!x.strike) continue;
        stops[x.key] = (stops[x.key] || 0) + 1;
        if (stops[x.key] >= L.stopsPerObject && take(x.key)) (add.failed++, failures.push({ item: x.key, error: `${x.error} (${stops[x.key]} times)` }));
      }
      for (const k of gone) delete stops[k];
      const rest = keys.filter((k) => !gone.has(k.key));
      const mine = p.lease === rep.lease;
      if (rep.stop && !rep.stop.pause) wait = Math.max(wait, this.importError(r, rep.stop.error, rep.stop.afterMs || 0));
      if (!rest.length) this.sql.exec("DELETE FROM app_import_page WHERE id = ?", p.id);
      else if (mine) {
        this.sql.exec(
          "UPDATE app_import_page SET keys = ?, stops = ?, lease = NULL, slot = NULL, lease_until = NULL, deaths = 0, not_before = ? WHERE id = ?",
          JSON.stringify(rest),
          Object.keys(stops).length ? JSON.stringify(stops) : null,
          wait ? now + wait : 0,
          p.id
        );
      } else this.sql.exec("UPDATE app_import_page SET keys = ?, stops = ? WHERE id = ?", JSON.stringify(rest), Object.keys(stops).length ? JSON.stringify(stops) : null, p.id);
    } else if (rep.stop && !rep.stop.pause) this.importError(r, rep.stop.error, rep.stop.afterMs || 0);
    let room = Math.max(0, L.failuresKept - Number(r.failed || 0));
    const stamp = new Date().toISOString();
    for (const f of failures) {
      if (room-- <= 0) break;
      this.sql.exec("INSERT INTO app_import_failed (job, item, error, at) VALUES (?, ?, ?, ?)", r.id, f.item.slice(0, 1100), f.error.slice(0, 300), stamp);
    }
    this.sql.exec(
      `UPDATE app_import_job SET done = done + ?, bytes = bytes + ?, failed = failed + ?, skipped = skipped + ?, unchanged = unchanged + ?, updated_at = ?${!rep.stop && add.done + add.unchanged + add.skipped > 0 ? ", errors_in_row = 0" : ""} WHERE id = ?`,
      add.done,
      add.bytes,
      add.failed,
      add.skipped,
      add.unchanged,
      stamp,
      r.id
    );
    // The kit answered getMany as one before 1.4 (the old worker's new kit
    // still rolling out): the next pages one object each, until a listing
    // says the kit has getMany again
    if (rep.noMany && typeof rep.noMany === "object") {
      const st = JSON.parse(this.importJobRow(r.id)!.state) as ImportJobState;
      if (st.runners && moveKitHasMany(st.runners.kit)) {
        st.runners.kit = typeof rep.noMany.kit === "string" ? rep.noMany.kit.slice(0, 40) : null;
        this.sql.exec("UPDATE app_import_job SET state = ? WHERE id = ?", JSON.stringify(st), r.id);
      }
    }
    if (rep.stop?.pause) this.importSetStatus(r.id, "paused", rep.stop.error.slice(0, 400));
    if (running()) {
      const left = Number(([...this.sql.exec("SELECT COUNT(*) AS n FROM app_import_page WHERE job = ?", r.id)][0] as any)?.n) || 0;
      let listed = false;
      try {
        listed = !!JSON.parse(this.importJobRow(r.id)!.state).listed;
      } catch {}
      if (!left && listed) this.importFinish(r.id);
    }
    return { go: running() };
  }

  /** The text of a file to import: a document by its title (path), else a
   *  company file (at most IMPORT_LIMITS.fileBytes). */
  private async importFileText(companyId: string, path: string): Promise<string | { error: string }> {
    if (!path) return { error: 'file is the path of the JSON file: a document (e.g. "imports/cache.json") or a company file.' };
    const doc = [...this.sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC LIMIT 1", path)][0] as { content: string } | undefined;
    if (doc) return doc.content;
    if (!this.o.env.FILES) return { error: `No document or file ${JSON.stringify(path).slice(0, 80)}.` };
    try {
      const f = await new ScopedFiles({ bucket: this.o.env.FILES, db: this.o.env.DB, companies: this.o.env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "company" } }).get(path);
      if (!f) return { error: `No document or file ${JSON.stringify(path).slice(0, 80)}.` };
      if (f.size > IMPORT_LIMITS.fileBytes) return { error: `The file is over ${IMPORT_LIMITS.fileBytes / 1048576} MB: split it.` };
      return await new Response(f.body).text();
    } catch (e) {
      return { error: String((e as Error)?.message || e).slice(0, 200) };
    }
  }

  /** runAppCron: run one cron of the preview (to test) or the live version
   *  now, as the schedule would. The answer waits for the result at most
   *  cronAnswerMs (CRON_LIMITS.answerMs); a longer run goes on, and the
   *  answer says where its result shows. */
  async runCronNow(input: { app: string; name: string; env: string }): Promise<Record<string, unknown>> {
    const env: AppEnv | null = input.env === "preview" || input.env === "production" ? input.env : null;
    if (!env) return { error: 'env must be "preview" or "production".' };
    const a = this.app(String(input.app || ""));
    if (!a) return { error: noApp(input.app) };
    if (a.disabled_at) return { error: `${offLine(a)}.` };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v) return { error: env === "production" ? `${a.name} isn't live, so it has no live crons.` : `${a.name} has no preview. Deploy it first (deployApp).` };
    if (v.kind !== "worker") return { error: `The ${env} version of ${a.name} is a static app: only worker apps (index.js) have crons.` };
    if ((await this.tier()) !== "paid") return paywallError("crons");
    const crons = this.cronsOf(v);
    const name = String(input.name || "").trim();
    const spec = crons.find((c) => c.name === name);
    if (!spec) {
      return {
        error: crons.length
          ? `The ${env} version of ${a.name} has no cron "${name}"; it has ${crons.map((c) => `"${c.name}"`).join(", ")}.`
          : `The ${env} version of ${a.name} has no crons. List them in ${a.folder}/${this.settingsName(v)} ({"crons": [{"name": "${name || "newsletter"}", "schedule": "0 9 * * 1"}]}) and deployApp${env === "production" ? ", then promoteApp" : ""}.`
      };
    }
    const handed = await this.dispatchCron(a, env, v, spec, Date.now(), true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = await Promise.race([handed.done, new Promise<null>((r) => (timer = setTimeout(() => r(null), this.cronAnswerMs)))]);
    clearTimeout(timer);
    if (!run) {
      return {
        app: a.name,
        env,
        cron: spec.name,
        schedule: spec.schedule,
        running: true,
        run: handed.run,
        note: `Still running after ${cronDuration(this.cronAnswerMs)}: it goes on (at most ${cronDuration(this.cronTimeoutMs)}).`,
        next: `Its result: ${env === "production" ? "listApps (crons, lastRun) or " : ""}appLogs env "${env}", search "cron ${spec.name}" (a line "ran" or "failed" with run ${String(handed.run).slice(0, 8)}).`
      };
    }
    const out: Record<string, unknown> = { app: a.name, env, cron: spec.name, schedule: spec.schedule, ok: run.ok };
    if (run.skipped) out.skipped = true;
    if (run.run) out.run = run.run;
    if (run.ms !== undefined) out.ms = run.ms;
    // The error can quote anything the app had (its own text): app output
    if (run.error) out.error = wrapUntrusted(`error of the cron ${spec.name} (${env})`, run.error);
    Object.assign(out, cronLogs(a.name, env, run.logs));
    if (env === "production") {
      const row = [...this.sql.exec("SELECT next_at FROM app_cron WHERE app = ? AND name = ?", a.name, spec.name)][0] as { next_at: number } | undefined;
      if (row) out.nextScheduledRun = new Date(Number(row.next_at)).toISOString();
    } else out.note = "Preview crons never run on schedule: the live version's crons do, once promoted.";
    out.next = run.skipped
      ? "Nothing ran. Try again later."
      : !run.ok
        ? `Fix the handler (appLogs env "${env}", search "cron ${spec.name}"), deploy and run it on preview again.`
        : env === "preview"
          ? "Check what it did (appLogs, queryAppDb env preview). promoteApp puts the crons on schedule."
          : "Check what it did and tell the founder.";
    return out;
  }

  /** The live crons of an app with their next run and last live result. */
  private cronViews(a: AppRow): CronView[] {
    const rows = [...this.sql.exec("SELECT name, schedule, next_at FROM app_cron WHERE app = ? ORDER BY name", a.name)] as { name: string; schedule: string; next_at: number }[];
    if (!rows.length) return [];
    // The plan as last seen (tier is cached) or a pause the alarm stored
    const pause = this.cronPause();
    const paused: CronView["paused"] = a.disabled_at ? "off" : pause?.reason === "plan" || this.paidCache?.value === false ? "plan" : pause?.reason === "limit" ? "limit" : null;
    return rows.map((r) => {
      const last = [...this.sql.exec("SELECT * FROM app_cron_run WHERE app = ? AND name = ? AND env = 'production' ORDER BY started_at DESC LIMIT 1", a.name, r.name)][0] as
        | CronRunRow
        | undefined;
      const lv = last ? cronRunView(last) : null;
      return {
        name: String(r.name),
        schedule: String(r.schedule),
        nextRunAt: paused ? null : new Date(Number(r.next_at)).toISOString(),
        paused,
        lastRun: lv ? { status: lv.status, startedAt: lv.startedAt, ms: lv.ms, manual: lv.manual, env: lv.env } : null
      };
    });
  }

  /** Sign-ups in the live database of an app (its signups table, see the
   *  sign-up recipe), cached for a minute; null when it has none. */
  async signupSummary(name: string): Promise<SignupSummary | null> {
    const a = this.app(name);
    const v = a && this.version(a.production_version);
    if (!a || !v || a.disabled_at) return null;
    // Served from files: the sign-ups OpenPolsia saved (static-signups.ts)
    if (!v.has_app_class || !this.codeMayRun(v, await this.tier())) {
      const s = readStaticSignups(this.sql, name, "production", 50);
      if (s.total || !v.has_app_class) return s.total || a.name === MAIN_APP ? { total: s.total, recent: s.rows.map((r) => ({ email: String(r.email || ""), created_at: String(r.created_at || "") })) } : null;
    }
    if (!v.has_app_class) return null;
    const key = `${name}:${v.id}`;
    const hit = this.signupCache.get(key);
    if (hit && Date.now() - hit.at < SIGNUP_CACHE_MS) return hit.value;
    let value: SignupSummary | null = null;
    const out = await this.queryDb({
      name,
      env: "production",
      // The card shows three; "All N" the rest of these
      sql: "SELECT email, created_at, (SELECT COUNT(*) FROM signups) AS total FROM signups ORDER BY id DESC LIMIT 50"
    });
    // With the ones saved while it was served as files (the free plan),
    // also before its own database has a signups table
    const before = readStaticSignups(this.sql, name, "production", 50);
    if (Array.isArray(out.rows) || before.total) {
      const rows = (Array.isArray(out.rows) ? out.rows : []) as any[];
      value = {
        total: (Number(rows[0]?.total) || 0) + before.total,
        recent: [...rows, ...before.rows]
          .map((r: any) => ({ email: String(r.email || ""), created_at: String(r.created_at || "") }))
          .sort((x, y) => y.created_at.localeCompare(x.created_at))
          .slice(0, 50)
      };
    }
    this.signupCache.set(key, { at: Date.now(), value });
    return value;
  }

  /** testApp and testAppWrite: one request to the preview, answered with status, type and
   *  the first 2 KB of the body. */
  async test(
    input: { name: string; path?: string; method?: string; body?: string; contentType?: string },
    slug: string
  ): Promise<Record<string, unknown>> {
    // The preview's address: its preview domain when that is active
    await this.ownDomains();
    const a = this.app(input.name);
    if (!a) return { error: `No app named "${input.name}". Deploy it first with deployApp.` };
    if (!a.preview_version) return { error: "This app has no preview. Deploy it first with deployApp." };
    const path = input.path || "/";
    if (!path.startsWith("/")) return { error: 'path must start with "/", e.g. "/" or "/api/items?limit=5".' };
    const method = (input.method || "GET").toUpperCase();
    const url = this.address(a.name, slug, "preview", a.preview_token) + path;
    let req: Request;
    try {
      // Its answer as it is: a redirect comes back with its Location, never followed.
      // A write comes as from the app's own page (its Origin), as the forms it
      // tests would: the sign-in form (POST /auth/email) takes nothing else.
      const write = method !== "GET" && method !== "HEAD";
      const headers: Record<string, string> = { ...(input.contentType ? { "Content-Type": input.contentType } : {}), ...(write ? { Origin: new URL(url).origin } : {}) };
      req = new Request(url, {
        method,
        headers: Object.keys(headers).length ? headers : undefined,
        body: method === "GET" || method === "HEAD" ? undefined : input.body ?? "",
        redirect: "manual"
      });
    } catch (e) {
      return { error: `Invalid request: ${String((e as Error)?.message || e)}` };
    }
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No complete answer within ${TEST_TIMEOUT_MS / 1000} seconds.`)), TEST_TIMEOUT_MS);
    });
    try {
      const out = await Promise.race([
        (async () => {
          const logs: CapturedLog[] = [];
          const { response, error } = await this.serve(a.name, "preview", req, { logs });
          const type = response.headers.get("content-type") || "";
          const textual = !type || /^(text\/|application\/(json|javascript|xml|manifest)|image\/svg)/i.test(type);
          // The masker as it is after the app answered; read past the cut
          // by the longest encoded key, mask, then cut, so a key across the
          // cut is masked whole
          const mask = await this.masker();
          // A page: read enough for its <head> (the SEO check, app-seo.ts)
          const page = method === "GET" && response.status === 200 && /^text\/html/i.test(type);
          const want = TEST_BODY_BYTES + this.maskMargin();
          const read = textual ? await readPrefix(response, page ? Math.max(want, SEO_READ_BYTES) : want) : { text: `(binary ${type})`, truncated: false };
          if (!textual) response.body?.cancel().catch(() => {});
          const masked = textual ? mask(read.text) : read.text;
          const body = { text: masked.slice(0, TEST_BODY_BYTES), truncated: read.truncated || masked.length > TEST_BODY_BYTES };
          // What the page misses for search results and link previews (warnings)
          const seo = page ? seoWarnings(read.text) : [];
          // What the app returned may echo a secret from its env
          const location = response.headers.get("location");
          return {
            url,
            status: response.status,
            contentType: type,
            location: location ? mask(location) : undefined,
            body: mask(body.text),
            truncated: body.truncated || undefined,
            error: error ? mask(error) : error,
            ms: Date.now() - started,
            ...(seo.length ? { seo } : {}),
            // What the app logged while answering (console lines, the
            // exception; masked when kept); the request line is left out
            // (it is this result)
            ...testLogs(a.name, logs),
            // The emails it sent meanwhile (app-mail.ts)
            ...testEmails(a.name, this.mail.since(a.name, "preview", started)),
            // Missing pages of the live app this preview's redirects cover
            ...redirectedNote(this.redirectedMissing(a.name, this.version(a.preview_version), this.version(a.production_version))),
            // The live home page's speed, from its last measure (promote)
            ...this.pageSpeedShown(a.name)
          };
        })(),
        timeout
      ]);
      return out;
    } catch (e) {
      return { url, error: (await this.masker())(String((e as Error)?.message || e)), ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  }

  /** callApp (app-call.ts): one request to an app environment as a signed-in
   *  person, the agent's proof in AGENT_HEADER (app-auth.ts): its key is this
   *  company's, app's and environment's AUTH_SECRET, so it works nowhere
   *  else. In-process, as testApp; the app's own handleAuth checks the proof
   *  and its allowed(). The answer's text as it is (masked, capped): the
   *  caller wraps it as untrusted. */
  async callAs(
    input: { name: string; env: AppEnv; method: string; path: string; body?: string; contentType?: string },
    who: { email: string; name: string | null },
    slug: string
  ): Promise<Record<string, unknown>> {
    await this.ownDomains();
    const env: AppEnv = input.env === "preview" ? "preview" : "production";
    const a = this.app(input.name);
    if (!a) return { error: noApp(input.name) };
    if (a.disabled_at) return { error: `${a.name} is turned off (setAppEnabled).` };
    const v = this.version(env === "preview" ? a.preview_version : a.production_version);
    if (!v) return { error: env === "production" ? `${a.name} isn't live yet: useAppAsFounder env "preview", or promoteApp first.` : `${a.name} has no preview: deployApp first.` };
    if (!this.authOn(v)) return { error: `${a.name} has no sign-in ("auth": true in its ${this.settingsName(v)}), so it can't know who calls. testApp and testAppWrite reach its preview; queryAppDb reads its data.` };
    const path = String(input.path || "/");
    if (path.length > CALL_APP_LIMITS.pathChars) return { error: `The path is over ${CALL_APP_LIMITS.pathChars} characters: send the data in the body.` };
    if (!path.startsWith("/") || path.startsWith("//") || /[\s\\\u0000-\u001f\u007f]/.test(path)) return { error: 'path starts with "/", e.g. "/api/leads/7", without spaces.' };
    const method = String(input.method || "GET").toUpperCase();
    const write = method !== "GET" && method !== "HEAD";
    const body = write ? (input.body ?? "") : undefined;
    if (body !== undefined && new TextEncoder().encode(body).byteLength > CALL_APP_LIMITS.bodyBytes) return { error: `The body is over ${CALL_APP_LIMITS.bodyBytes / 1024} KB.` };
    const url = this.address(a.name, slug, env, a.preview_token) + path;
    const companyId = await this.o.companyId();
    let req: Request;
    try {
      const target = new URL(url);
      const email = who.email.trim().toLowerCase();
      const proof = await signAgentProof(
        this.o.env.BETTER_AUTH_SECRET,
        { companyId, app: a.name, env, epoch: this.authEpoch(a.name, env), salt: this.authSalt(a.name) },
        { id: await emailUserId(this.o.env.BETTER_AUTH_SECRET, companyId, email), email, name: who.name },
        { method, url: target.toString(), body }
      );
      // env.COMPANY's pass for this request (platform key: the app can't make one)
      const passTo = await this.passTarget(a.name, env);
      const pass = passTo ? await (await late()).signCompanyPass(this.o.env.BETTER_AUTH_SECRET, passTo, email, { kind: "a", method }) : null;
      // No Origin and no cookie: the proof is the sign-in and the CSRF check
      req = new Request(target, { method, headers: { [AGENT_HEADER]: proof, ...(pass ? { [COMPANY_PASS.header]: pass } : {}), ...(input.contentType ? { "Content-Type": input.contentType } : {}) }, body, redirect: "manual" });
    } catch (e) {
      return { error: `Invalid request: ${String((e as Error)?.message || e).slice(0, 200)}` };
    }
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const { response, error } = await this.serve(a.name, env, req);
          // The app's headers are its text too: only the media type, and the
          // Location capped (the tool wraps it with the body as untrusted)
          const type = (response.headers.get("content-type") || "").match(/^[\w.+-]+\/[\w.+-]+/)?.[0].toLowerCase() || "";
          const textual = !type || /^(text\/|application\/([\w.+-]*json|javascript|xml|x-www-form-urlencoded)|image\/svg)/.test(type);
          const mask = await this.masker();
          let read: { text: string; truncated: boolean };
          try {
            read = textual ? await readPrefix(response, CALL_APP_LIMITS.answerBytes + this.maskMargin()) : { text: `(binary ${type})`, truncated: false };
          } catch {
            // A stream that errors: its message is the app's, never shown
            return { app: a.name, env, status: response.status, error: "The app's answer could not be read (its body stream failed).", ms: Date.now() - started };
          }
          if (!textual) response.body?.cancel().catch(() => {});
          const masked = mask(read.text);
          const location = response.headers.get("location");
          return {
            app: a.name,
            env,
            status: response.status,
            contentType: type,
            ...(location ? { location: mask(location).slice(0, 300) } : {}),
            body: masked.slice(0, CALL_APP_LIMITS.answerBytes),
            ...(read.truncated || masked.length > CALL_APP_LIMITS.answerBytes ? { truncated: true } : {}),
            ...(error ? { appError: mask(error) } : {}),
            ms: Date.now() - started
          };
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CallTimeout(`No complete answer within ${TEST_TIMEOUT_MS / 1000} seconds.`)), TEST_TIMEOUT_MS);
        })
      ]);
    } catch (e) {
      // Ours (the timeout) as it is; anything else may be the app's text
      if (e instanceof CallTimeout) return { error: e.message, ms: Date.now() - started };
      return { error: "The app's answer could not be read.", ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** callAs's own timeout, told apart from errors with the app's text */
class CallTimeout extends Error {}
