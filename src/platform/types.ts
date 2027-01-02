export interface Env {
  DB: D1Database;
  COMPANY_DO: DurableObjectNamespace;
  /** Workers AI: env.AI of apps (app-ai.ts) */
  AI: Ai;
  /** Other makers' models for apps through Cloudflare AI Gateway with
   *  Unified Billing (app-ai-gateway.ts), in another Cloudflare account
   *  reached over its REST API: off unless AI_GATEWAY_ID,
   *  AI_GATEWAY_ACCOUNT_ID and the secret AI_GATEWAY_TOKEN are all set. The
   *  token: Workers AI Read (the catalog, app-ai-catalog-read.ts, which needs it
   *  for Workers AI's models too) and AI Gateway Read (each call's cost). */
  AI_GATEWAY_ID?: string;
  AI_GATEWAY_ACCOUNT_ID?: string;
  /** The gateway in that account with "zdr" on, for EU companies' calls to
   *  models that offer it (app-ai-gateway.ts). A secret, so it goes on and
   *  off without a release; unset: not in use */
  AI_GATEWAY_ZDR_ID?: string;
  AI_GATEWAY_TOKEN?: string;
  /** Our Google Cloud API key (secret), restricted to Places API (New) and
   *  PageSpeed Insights: apps' "places" (app-places.ts) and the live home
   *  page's speed after promoteApp (app-pagespeed.ts). Unset: both off
   *  ("not available yet"). Never logged or returned. */
  GOOGLE_MAPS_KEY?: string;
  /** Cloudflare Artifacts: Git repos for company folders (repos.ts), only
   *  through repo-store.ts. ARTIFACTS: no region; ARTIFACTS_EU: a namespace
   *  made in the EU jurisdiction (scripts/artifacts-eu.mjs checks it before
   *  every deploy) */
  ARTIFACTS?: Artifacts;
  ARTIFACTS_EU?: Artifacts;
  /** Cloudflare Images: the OpenPolsia images API (see image-transform.ts) */
  IMAGES?: ImagesBinding;
  /** Workers static assets (static/, wrangler.json "assets", the Worker runs
   *  first for every request): only what a route of ours fetches from it,
   *  Mermaid for the repo pages (repos-host.ts) */
  ASSETS?: Fetcher;
  /** R2: large and binary files of companies and apps (see files.ts). In
   *  every entry point it is the router of region-files.ts: each key in its
   *  company's region's bucket, this one (the default) or FILES_EU */
  FILES?: R2Bucket;
  /** R2 in Cloudflare's EU jurisdiction: the files of companies in the EU
   *  (company-region.ts). Only region-files.ts reads it */
  FILES_EU?: R2Bucket;
  /** R2's S3 API, for signed links straight to the files buckets (large
   *  uploads: r2-presign.ts, mcp-upload-large.ts). R2_ACCOUNT_ID (a var):
   *  the account of the buckets; R2_BUCKET and R2_BUCKET_EU (vars): the
   *  bucket_name of FILES and FILES_EU in the same environment of
   *  wrangler.json. Secrets: R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, an
   *  R2 API token with Object Read & Write on exactly those two buckets.
   *  Any unset: no signed links (large uploads say they aren't available). */
  R2_ACCOUNT_ID?: string;
  R2_BUCKET?: string;
  R2_BUCKET_EU?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** Local checks only: the S3 origin instead of R2's (scripts/large-upload-test.ts) */
  R2_S3_ORIGIN?: string;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  /** App Provenance (app-provenance.ts): the platform's Ed25519 private key
   *  as a JWK, which signs each live version's statement (public key at
   *  /.well-known/provenance-keys.json). Without it no statement is signed */
  PROVENANCE_KEY?: string;
  /** The caller token (app-open-token.ts): an Ed25519 private key as a JWK
   *  (or a JWK Set whose first key signs, for a rotation) that signs a
   *  Firmkit company's Firmkit-Caller token (public keys at
   *  /.well-known/jwks.json). Without it no company calls another's app as
   *  itself (useApp says so; Firmkit-Pay sends no token) */
  OPEN_ID_SIGNING_KEY?: string;
  /** App Provenance: retired public keys, a JSON list of {kty, crv, x, exp}
   *  (a plain var), still listed at /.well-known/provenance-keys.json */
  PROVENANCE_OLD_KEYS?: string;
  /** Requests per client to the public /provenance pages that miss the cache
   *  (pages/provenance-page.ts) */
  PROVENANCE_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** Per-company burst limit at the edge (rate limiting binding, see
   *  APP_RATE_LIMIT in app-serve.ts) */
  APP_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** Per-company limit on runs with more CPU than the default (see
   *  APP_CPU_RATE_LIMIT in app-serve.ts) */
  APP_CPU_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** How fast one company's apps may store and delete files (app-files.ts FILES_RATE_LIMIT) */
  FILES_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  /** MCP's and useAppAsFounder's per-minute limits, one binding per limit
   *  (paid-limits.ts MINUTE_RATES, withinMinute) */
  MINUTE_RATE_30?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  MINUTE_RATE_300?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  MINUTE_RATE_60?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  MINUTE_RATE_600?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** Sign in with Microsoft (auth.ts): the Entra app's client id and a
   *  client secret (secrets; both unset: no Microsoft button). The app
   *  allows personal and work accounts ("common"), its redirect URIs are
   *  https://<site>/api/auth/callback/microsoft per brand, and its ID
   *  token carries the optional claims email and xms_edov. */
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  /** Burst limit of emailed sign-in links (rate limiting binding, keyed
   *  per address and per IP: sign-in.ts); the daily caps in D1 hold too */
  SIGNIN_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  RESEND_API_KEY: string;
  /** Signing secret (whsec_...) of the Resend webhook: inbound email on
   *  founders' own domains, and the outbound events of app email
   *  (POST /webhooks/resend-inbound, see inbound-mail.ts and app-mail.ts) */
  RESEND_WEBHOOK_SECRET?: string;
  /** "1" or "true": all email from apps is off (app-mail.ts); platform and
   *  the AI's mail keep going */
  APP_MAIL_OFF?: string;
  /** Domains the Resend plan allows in all (mail-domain.ts; unset: 10, the
   *  Pro plan's; Scale: 1000; the domains add-on: +100 each) */
  RESEND_DOMAIN_LIMIT?: string;
  /** Own email domains per company (mail-domain.ts; unset: 3) */
  MAIL_DOMAINS_PER_COMPANY?: string;
  /** Secret: the HMAC key of the hashed addresses in the suppression lists
   *  (outreach.ts, migration 0066). Unset: no email to sign-ups, buyers,
   *  people whose own mail couldn't be verified or who made contact elsewhere.
   *  Never rotate it: the lists would read as empty (every hash changes) */
  OUTREACH_HASH_KEY?: string;
  /** Cloudflare Turnstile on sign-up forms (newsletter.ts): one widget for
   *  the apps domains (openpolsia.app, firmkit.cloud). The site key is
   *  public (a var), the secret a secret; unset: off. A brand's own widget:
   *  TURNSTILE_SITE_KEY_FIRMKIT and TURNSTILE_SECRET_KEY_FIRMKIT. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITE_KEY_FIRMKIT?: string;
  TURNSTILE_SECRET_KEY_FIRMKIT?: string;
  ANTHROPIC_API_KEY: string;
  PARALLEL_API_KEY?: string;
  STRIPE_SECRET_KEY: string;
  /** Restricted live key for Stripe Connect (founders' payments, see stripe-connect.ts);
   *  separate from STRIPE_SECRET_KEY, which only bills the founders (wallet, domains) */
  STRIPE_CONNECT_LIVE_KEY?: string;
  STRIPE_WEBHOOK_SECRET: string;
  /** Test-mode secret key of the same Stripe account (Stripe Connect for
   *  companies in test mode: previews and the AI, see stripe-connect.ts) */
  STRIPE_TEST_SECRET_KEY?: string;
  /** From when (ISO time, the deploy) refunds get OpenPolsia's fee back by
   *  themselves (stripe-connect.ts: feeReturnsFrom); unset: when migration
   *  0035 ran */
  FEE_RETURNS_FROM?: string;
  /** From when lost disputes get OpenPolsia's fee back (ISO time); else when migration 0062 ran */
  DISPUTE_FEE_RETURNS_FROM?: string;
  /** The first month ("2026-12", UTC) whose platform fee goes by monthly
   *  revenue (fee-tiers.ts); unset: Stripe's 20% stands, nothing refunded */
  FEE_TIERS_FROM?: string;
  /** From when (ISO time: when Stripe's Platform pricing rule became 10%)
   *  the flat fee applies (fee.ts: feeFlatFrom); unset: when migration 0069 ran */
  FEE_FLAT_FROM?: string;
  /** "on": companies only their owner is in take payments through the
   *  owner's own Stripe account (stripe-owner.ts); a list of company ids:
   *  only those (sharedOn); else off */
  SHARED_STRIPE?: string;
  /** Whose apps may move over the proven sizes (MOVE_LIMITS.big): company
   *  ids with commas (from or to; a test), or "on" */
  BIG_MOVES?: string;
  /** "on": iDEAL, Bancontact and the like are requested for live accounts
   *  too (stripe-local-methods.ts); else only in test mode */
  LOCAL_METHODS_LIVE?: string;
  /** The waiting list (waitlist.ts): someone without a company or a
   *  connected AI is on it, and the marketing pages don't offer to start
   *  alone. "off": over, they go through /start again */
  WAITLIST?: string;
  /** From when (ISO time, UTC) apps' usage above the included amount is
   *  billed at cost + 10% (usage.ts usageMarkupStart: from the first month
   *  that starts then or later); unset or empty: at cost, as before */
  USAGE_MARKUP_FROM?: string;
  /** From when (ISO time, UTC) the company's own database (documents,
   *  email, data) is billed as storage (usage.ts storageBillingStart: from
   *  the first month that starts then or later); unset or empty: its size
   *  is shown, not billed */
  STORAGE_BILLING_FROM?: string;
  /** Pricing v3's billing part (pricing.ts): the combined notice's date */
  PRICING_V3_BILLING_FROM?: string;
  /** From when (ISO time, UTC) app versions from before roles were recorded
   *  are judged by the company's history (app-trust.ts); unset or empty:
   *  they keep their secrets as before */
  APP_TRUST_FROM?: string;
  /** From when (ISO time, UTC) a company's owner may let their Claude
   *  organisation's people in without a sign-in here (Claude's auto-connect:
   *  claude-org.ts, mcp/auto-connect.ts); unset or empty: off, not advertised */
  EMA_FROM?: string;
  /** From when (ISO time, UTC) new companies of founders in Europe are made
   *  in the EU (company-place.ts regionForPlace); unset, empty or not a
   *  time: off, every new company in the default as before. Routing of EU
   *  companies (company-region.ts) works either way */
  EU_REGION_FROM?: string;
  /** "1": every write to env.DB is refused at once, reads go on
   *  (db-read-only.ts, put in env by regionEnv): the few minutes the
   *  platform's D1 is copied (scripts/d1-move-eu.sh). A Worker secret, so
   *  turning it on or off is a new version without a deploy; unset or
   *  anything else: off */
  DB_READ_ONLY?: string;
  /** Test founders (user ids, comma-separated) whose new companies are made
   *  in the EU already, before EU_REGION_FROM (company-place.ts). A Worker
   *  secret, not a var: user ids stay out of the repo */
  EU_REGION_USERS?: string;
  /** ... for which companies: ids, comma-separated; "*": all; unset or empty:
   *  none, so off */
  EMA_COMPANIES?: string;
  /** "true": a person in the team may pay for a company (payer-of.ts);
   *  unset or empty: its owner always does */
  TEAM_PAYER?: string;
  /** From when (ISO time, UTC) new accounts are Wilmake B.V.'s (entity.ts);
   *  unset or empty: W runs everything */
  BV_FROM?: string;
  /** Comma-separated emails allowed to open /admin/metrics */
  ADMIN_EMAILS?: string;
  /** Cloudflare API token (Zone SSL and Certificates: Edit) for custom hostnames (see domains.ts) */
  CF_SAAS_TOKEN?: string;
  /** Zone id of openpolsia.com, the Cloudflare for SaaS zone */
  CF_ZONE_ID?: string;
  /** "Connect with Cloudflare" for founders' own domains (see domain-cloudflare.ts):
   *  OAuth client id (a var) and secret (a secret) */
  CF_OAUTH_CLIENT_ID?: string;
  CF_OAUTH_CLIENT_SECRET?: string;
  /** "1": the Registrar's sandbox (registrar-sandbox endpoints: fake
   *  domains, nothing billed) and no Stripe payment (a confirm button) */
  DOMAIN_SALES_SANDBOX?: string;
  /** The SEPARATE Cloudflare account domains are registered in (and their
   *  zones live in), never the platform's: a leaked registrar token can't
   *  touch openpolsia.com. Required; there is no fallback. */
  CF_REGISTRAR_ACCOUNT_ID?: string;
  /** "1": Stripe Tax on our own checkouts: wallet top-ups and recharges (stripe-tax.ts checkoutTaxParams), domains (domain-sales.ts); a saved
   *  card is charged by an invoice (invoice-charge.ts); prices are
   *  then excl. VAT */
  STRIPE_TAX?: string;
  /** Secret: API token scoped to CF_REGISTRAR_ACCOUNT_ID only, with
   *  Registrar (edit), Zone (edit) and DNS (edit) */
  CF_REGISTRAR_TOKEN?: string;
  /** Secrets: the login of a contact person with API access at Openprovider,
   *  the registrar of .nl and other country endings (openprovider.ts). Unset: none is sold or moves in. */
  OPENPROVIDER_USERNAME?: string;
  OPENPROVIDER_PASSWORD?: string;
  /** The Openprovider endings every founder may buy and move in, as a list: "nl,eu,si" (openprovider.ts openEndings).
   *  Unset, or "1": none, only ADMIN_EMAILS. Add an ending once a real order of it went well */
  OPENPROVIDER_OPEN?: string;
  /** Secret: the catch-all's shared secret with the edge worker
   *  (edge-forward.ts), 32+ characters; deployEdge puts the same value on
   *  the edge worker. Unset: forwarded requests are refused. */
  EDGE_FORWARD_SECRET?: string;
  /** The catch-all on zones in the platform's own Cloudflare account
   *  (domain-catchall.ts): its id (a var) and a token (a secret) with
   *  Zone Read, DNS Edit, Workers Routes Edit and Workers Scripts Edit */
  CF_EDGE_PLATFORM_ACCOUNT_ID?: string;
  CF_EDGE_PLATFORM_TOKEN?: string;
  /** Secret: Google Search Console for founders' domains (analytics/gsc.ts):
   *  a JSON array of service-account key files (client_email, private_key),
   *  a pool that grows by appending keys. Unset: off. Never logged. */
  GSC_SERVICE_ACCOUNTS?: string;
  /** Where the edge worker forwards to (default BETTER_AUTH_URL's origin) */
  EDGE_PLATFORM_ORIGIN?: string;
  /** Phone (src/capabilities/phone/): our main Twilio account's SID (a
   *  var or secret) and a Main API key on it (SID and secret: secrets;
   *  Main, not Standard, since only Main keys manage subaccounts). Unset:
   *  phone is off, and nothing calls Twilio. */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_API_KEY_SID?: string;
  TWILIO_API_KEY_SECRET?: string;
  /** Secret: the main account's Auth Token, used only for the Accounts
   *  resource (twilio.ts accountsCreds): Twilio returns a subaccount's auth
   *  token to it, never to an API key. */
  TWILIO_AUTH_TOKEN?: string;
  /** Secret: the main account's Auth Token of Twilio's Ireland region (its
   *  own; console, region IE1). Set: new phones and numbers of EU companies
   *  go through Ireland (phone-region.ts). Unset: everything through the US. */
  TWILIO_IE1_AUTH_TOKEN?: string;
  /** Trust Hub: our ISV primary customer profile (BU...), set once in
   *  Twilio's console; companies' secondary profiles are assigned to it.
   *  Unset: the Trust Hub steps answer that it isn't set up yet. */
  TWILIO_PRIMARY_PROFILE_SID?: string;
  /** Secret: OpenAI's key for the AI voice on the phone (phone-ai.ts), of a
   *  project with only that. Apps never get it. Unset: no AI on the phone. */
  OPENAI_VOICE_KEY?: string;
  /** Who may have an AI on the phone (phone-ai-gate.ts): "*" for every
   *  company whose owner turned it on (/phone/ai), and company ids that have
   *  it without that: only our own. Both: "<id>,*". Unset or empty: nobody.
   *  Set as a secret, so opening it, or stopping it for everybody, needs no
   *  deploy (calls that an AI has then go on to their end). */
  PHONE_AI_COMPANIES?: string;
  /** The month's hard limit in USD on OPENAI_VOICE_KEY's project at OpenAI, all
   *  companies together (default 50): we are mailed at half and at 80% of it
   *  (phone-ai.ts tellUs). Set it when the limit there changes. */
  PHONE_AI_MONTH_USD?: string;
  /** Another live voice model than phone-ai.ts AI_VOICE_MODEL, at the same price */
  PHONE_AI_MODEL?: string;
  /** WhatsApp per company (whatsapp.ts, docs/whatsapp-tech-provider.md),
   *  through Twilio's WhatsApp Tech Provider program: our Meta app's id
   *  (the one with the WhatsApp use case and App Review for
   *  whatsapp_business_messaging and whatsapp_business_management), its
   *  Embedded Signup configuration (Facebook Login for Business, login
   *  variation WhatsApp Embedded Signup), and the Partner Solution id
   *  Meta shows once we accepted Twilio's request. Not secrets. Any unset:
   *  WhatsApp answers "Not available yet: WhatsApp onboarding pending". */
  META_WA_APP_ID?: string;
  META_WA_CONFIG_ID?: string;
  TWILIO_WA_PARTNER_SOLUTION_ID?: string;
  /** Secret: the same Meta app's secret. With it, the sign-up's code is
   *  exchanged and Meta's debug_token must list the WABA id the page posted
   *  among the whatsapp_business_management targets; without it, a WABA id
   *  already on another owner's company is refused. */
  META_WA_APP_SECRET?: string;
  /** First-party ads (src/capabilities/ads/, research/ads-build.md). ADS:
   *  "1", or a comma-separated list of company ids or slugs: who may use
   *  the ads tools to launch (draft and propose too); unset: nobody.
   *  ADS_LIVE "1": launched campaigns are switched on at the networks
   *  (real spend); otherwise they are made there PAUSED and wait. ADS_KILL
   *  "1": the kill switch (nothing launches or runs; the cron pauses every
   *  campaign). */
  ADS?: string;
  ADS_LIVE?: string;
  ADS_KILL?: string;
  /** "1": no cloud computer starts or answers, and the running ones save and
   *  stop within 5 minutes (research/cloud-computer.md says how to set it) */
  COMPUTERS_STOP?: string;
  /** The one company whose ads may run in our shared accounts (Google's
   *  GOOGLE_ADS_CUSTOMER_ID, our Meta ad account): ours. The networks allow
   *  one advertiser per ad account, so every other company needs an account
   *  of its own there. Unset: nobody's ads use a shared account. */
  ADS_SHARED_ACCOUNT_COMPANY?: string;
  /** Ads' identity checks and fraud warnings (ads-balance.ts, ads-kyc.ts): the BV's own Stripe account (secret
   *  key, publishable key, its webhook's secret for /api/webhooks/ads-stripe). */
  ADS_STRIPE_SECRET_KEY?: string;
  ADS_STRIPE_PUBLISHABLE_KEY?: string;
  ADS_STRIPE_WEBHOOK_SECRET?: string;
  /** The ads' person keys (ads-risk.ts: ID, cards, email hashed with it). Never rotated: a new one unlinks every ban */
  ADS_PERSON_SECRET?: string;
  /** Google Ads: the service account's JSON key (secret) of the Cloud
   *  project with Google Ads API access, our manager account (no dashes),
   *  and, while the project can't create client accounts (Explorer
   *  access), the one client account every company's campaigns run in.
   *  GOOGLE_ADS_API_VERSION (vNN) overrides ads-google.ts's version. */
  GOOGLE_ADS_SA_JSON?: string;
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  GOOGLE_ADS_CUSTOMER_ID?: string;
  GOOGLE_ADS_PER_COMPANY?: string;
  GOOGLE_ADS_API_VERSION?: string;
  /** Meta ads: a system user's token (secret) with ads_management; our ad
   *  account (default act_1943156289737653, the BV's); the Facebook Page ads run
   *  from (unset: campaigns wait for their ad); the app secret, only when
   *  the app requires appsecret_proof. */
  META_ADS_SYSTEM_TOKEN?: string;
  META_ADS_ACCOUNT_ID?: string;
  META_ADS_PAGE_ID?: string;
  META_ADS_APP_SECRET?: string;
  /** Snapchat ads: our OAuth app (secrets), the refresh token (secret;
   *  else the one an admin's sign-in stored, ads-admin.ts), our
   *  organization (default in ads-snap.ts), and our Public Profile id
   *  (unset until Snap allowlists it: campaigns wait for their ad). */
  SNAP_ADS_CLIENT_ID?: string;
  SNAP_ADS_CLIENT_SECRET?: string;
  SNAP_ADS_REFRESH_TOKEN?: string;
  SNAP_ADS_ORG_ID?: string;
  SNAP_ADS_PROFILE_ID?: string;
  /** Microsoft Advertising (ads-microsoft.ts): the developer token and the
   *  Entra app (secrets), our customer and account (defaults in
   *  ads-microsoft.ts). The refresh token comes from an admin's sign-in
   *  (ads-admin.ts) and rolls; MSADS_REFRESH_TOKEN only starts it. */
  MSADS_DEVELOPER_TOKEN?: string;
  MSADS_CLIENT_ID?: string;
  MSADS_CLIENT_SECRET?: string;
  MSADS_REFRESH_TOKEN?: string;
  MSADS_CUSTOMER_ID?: string;
  MSADS_ACCOUNT_ID?: string;
  /** TikTok ads (ads-tiktok.ts): our developer app (the secret is one), our
   *  Business Center, and the industry id its new ad accounts get (TikTok's
   *  "Industries" appendix). The access token comes from an admin's sign-in
   *  (ads-admin.ts). TIKTOK_ADS_OPEN "1": open to founders, and its campaigns
   *  may run; unset, only the admin API makes them, paused. */
  TIKTOK_ADS_APP_ID?: string;
  TIKTOK_ADS_APP_SECRET?: string;
  TIKTOK_ADS_BC_ID?: string;
  TIKTOK_ADS_INDUSTRY_ID?: string;
  TIKTOK_ADS_OPEN?: string;
  /** First-party social posting (social.ts): each network's developer app.
   *  Unset: that network answers "Not available yet: <network> app pending
   *  approval" (Bluesky needs no app). The redirect URIs to register:
   *  https://<brand site>/connect/<network>/callback, per brand site */
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  /** The LinkedIn Posts API version (YYYYMM), when social.ts's is retired */
  LINKEDIN_API_VERSION?: string;
  /** "1": LinkedIn company pages (network linkedin_page) are on, once
   *  LinkedIn approved the Community Management API. That API is approved
   *  on an app with no other product: its keys here (redirect URIs
   *  https://<brand site>/connect/linkedin_page/callback); unset, the
   *  LinkedIn app's keys are used */
  LINKEDIN_PAGES?: string;
  LINKEDIN_PAGES_CLIENT_ID?: string;
  LINKEDIN_PAGES_CLIENT_SECRET?: string;
  X_CLIENT_ID?: string;
  X_CLIENT_SECRET?: string;
  /** X DMs (inbox-x-dm.ts, docs/social-apps/x.md), off until all four are
   *  set: the X Chat key of the X account that owns our X app (the kit's
   *  exportKeys(), base64; it opens founders' X chats: a secret), the
   *  version X gave it, that account's numeric id, and the app's numeric id */
  X_CHAT_KEYS?: string;
  X_CHAT_KEY_VERSION?: string;
  X_CHAT_OWNER_ID?: string;
  X_CHAT_APP_ID?: string;
  /** Meta's networks (social-meta.ts), each off until its pair is set.
   *  Facebook Pages: the Meta app (Facebook Login); META_LOGIN_CONFIG_ID
   *  when the app uses Facebook Login for Business (its configuration's
   *  permissions replace the scope). Instagram: the same app, and the
   *  configuration made under its "API setup with Unified login"
   *  (INSTAGRAM_LOGIN_CONFIG_ID, not a secret). Threads: the app id and
   *  secret Meta shows in its use case's settings. META_API_VERSION
   *  (vNN.N) overrides the Graph API version of Instagram and Facebook. */
  META_APP_ID?: string;
  /** Until Meta's app review is done: the company ids (comma-separated) that
   *  may connect Instagram, Facebook and Threads (social.ts connectOpen).
   *  Empty: none. Delete it once approved: then every company can. */
  META_TEST_COMPANIES?: string;
  /** Until Firmkit's own live test of Google Business Profile is done: the
   *  company ids (comma-separated) that may connect it (social.ts
   *  connectOpen). Empty: none. Delete it to open it to every company. */
  GBP_TEST_COMPANIES?: string;
  /** Members' own social accounts in a company's inbox
   *  (social/inbox-share.ts). Unset or "all": open to everyone; company ids
   *  (comma-separated): only those; "none": closed (nothing new is read, and
   *  what came stays until it is 29 days old or its person turns it off). */
  PERSONAL_INBOX_COMPANIES?: string;
  /** People's own calendars (capabilities/calendar/): which kinds anyone may
   *  connect, comma-separated ("caldav,google,microsoft"). Unset: none, and
   *  nothing of it shows. CALENDAR_TEST_USERS: user ids (comma-separated) that
   *  may connect every kind before that. */
  CALENDARS_OPEN?: string;
  CALENDAR_TEST_USERS?: string;
  /** Google's and Microsoft's own apps for calendars, apart from the sign-in's
   *  and YouTube's (google.ts, microsoft.ts there): off until the pair is set */
  CALENDAR_GOOGLE_CLIENT_ID?: string;
  CALENDAR_GOOGLE_CLIENT_SECRET?: string;
  CALENDAR_MICROSOFT_CLIENT_ID?: string;
  CALENDAR_MICROSOFT_CLIENT_SECRET?: string;
  /** Until the MCP store approvals: the company ids (comma-separated) that
   *  may sign up for WhatsApp through /mcp and /claude/mcp (whatsapp.ts
   *  whatsappOpenFor; through /mcp/latest every company may, since 27 Dec
   *  2026: an unpromoted test address). Empty: none.
   *  Delete it to open it to every company everywhere. */
  WHATSAPP_TEST_COMPANIES?: string;
  META_APP_SECRET?: string;
  META_LOGIN_CONFIG_ID?: string;
  META_API_VERSION?: string;
  THREADS_APP_ID?: string;
  THREADS_APP_SECRET?: string;
  INSTAGRAM_LOGIN_CONFIG_ID?: string;
  /** "1": the social inbox on Meta's networks (social-meta-inbox.ts): the
   *  inbox permissions are asked at sign-in, accounts are subscribed to the
   *  webhook, and /connect/meta/webhook answers. Off: none of that (the
   *  permissions under App Review stay as they are). */
  META_INBOX?: string;
  /** The Verify Token typed in Meta's webhook settings (any long random
   *  string): Meta's GET to the webhook must carry it. */
  META_WEBHOOK_VERIFY_TOKEN?: string;
  /** TikTok's app (Login Kit for Web, Content Posting API). Its only
   *  redirect URI is https://firmkit.cc/connect/tiktok/callback: TikTok's
   *  connect links are on firmkit.cc for every brand (social.ts TIKTOK_SITE) */
  TIKTOK_CLIENT_KEY?: string;
  TIKTOK_CLIENT_SECRET?: string;
  /** YouTube, Reddit and Pinterest (social-more.ts), each off until its pair
   *  is set (Telegram and Discord need no app). YouTube: a Google OAuth
   *  client (may be the sign-in client's values once it has the YouTube
   *  redirect URIs and the YouTube Data API v3). REDDIT_APP_OWNER: the
   *  developer's Reddit username, for the User-Agent Reddit asks for.
   *  PINTEREST_SANDBOX "1": Pins go to Pinterest's sandbox (Trial access) */
  YOUTUBE_CLIENT_ID?: string;
  YOUTUBE_CLIENT_SECRET?: string;
  REDDIT_CLIENT_ID?: string;
  REDDIT_CLIENT_SECRET?: string;
  REDDIT_APP_OWNER?: string;
  PINTEREST_CLIENT_ID?: string;
  PINTEREST_CLIENT_SECRET?: string;
  PINTEREST_SANDBOX?: string;
  /** Google Business Profile (social-gbp.ts): its own OAuth client in the
   *  Cloud project Google gave Business Profile API access (not YouTube's:
   *  a revoke ends the whole grant of a client). Off until both are set
   *  (docs/gbp-api-access.md) */
  GBP_CLIENT_ID?: string;
  GBP_CLIENT_SECRET?: string;
  /** Research (capabilities/research): our key at ScrapeCreators, for every
   *  company's reads. Not set: the tool says so */
  SCRAPECREATORS_API_KEY?: string;
  /** Unipile (unipile.ts): founders connect their own LinkedIn, Instagram,
   *  WhatsApp or Telegram login (unofficial, opt-in per account). Off
   *  ("Not available yet") until all three are set. UNIPILE_DSN: the
   *  workspace's host and port from Unipile's dashboard
   *  (apiN.unipile.com:PORT); UNIPILE_API_KEY: an access token there;
   *  UNIPILE_WEBHOOK_SECRET: our own random value, sent back by Unipile's
   *  webhooks in the Unipile-Auth header (and signing our notify URLs) */
  UNIPILE_DSN?: string;
  UNIPILE_API_KEY?: string;
  UNIPILE_WEBHOOK_SECRET?: string;
  /** "on": founders can connect a new account through Unipile. Anything else
   *  (the default): connectUnipile isn't offered to any client. The Claude
   *  directory refuses a server that signs people in with another service's
   *  password (18 Dec 2026), so keep it off while we are listed there.
   *  Accounts connected before keep working until disconnected. */
  UNIPILE_CONNECT?: string;
  /** The domain token OpenAI's plugin portal shows when it connects the MCP
   *  server (a secret, not in the repo): served as plain text at
   *  /.well-known/openai-apps-challenge (mcp-oauth.ts) */
  OPENAI_APPS_CHALLENGE?: string;
  /** Meta Muse's server check, "muse-challenge=<hash>" (a secret, not in the
   *  repo): served as plain text at /.well-known/muse-challenge/<hash>
   *  (mcp-oauth.ts) */
  MUSE_CHALLENGE?: string;
  /** Secret: the accounts app stores' reviewers sign in to with a
   *  password, "<address> <SHA-256 of the password, hex>", up to four,
   *  separated by ";" (review-login.ts); unset: no such login */
  REVIEW_LOGIN?: string;
  /** Secret: more of them, same form, without touching the first */
  REVIEW_LOGIN_2?: string;
  /** "1" in wrangler dev only (top-level vars in wrangler.json; the prod env
   *  has its own vars): allows the *.localhost.localhost hosts of the repos host */
  LOCAL_DEV?: string;
}

export interface Company {
  id: string;
  user_id: string;
  name: string;
  slug: string;
  description: string | null;
  method: string;
  source_input: string | null;
  created_at: string;
  /** Was: covered by the old plan. Every company is active now (plan.ts) */
  active?: number | null;
  activated_at?: string | null;
}

/** Text for HTML (element content and double-quoted attributes); null and
 *  undefined are empty. The dashboard's browser renderers escape the same
 *  characters, so the server's HTML matches theirs. */
export function escapeHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Sign in with Microsoft is on: both of its secrets are set. */
export function microsoftOn(env: Pick<Env, "MICROSOFT_CLIENT_ID" | "MICROSOFT_CLIENT_SECRET">): boolean {
  return !!(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET);
}

/** Whether there is a waiting list (Env WAITLIST, waitlist.ts) */
export const waitlistOn = (env: Pick<Env, "WAITLIST">): boolean => env.WAITLIST !== "off";

/** The owner's addresses (ADMIN_EMAILS, comma-separated), lowercase. */
export function adminEmails(env: Pick<Env, "ADMIN_EMAILS">): string[] {
  return (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** A JSON answer that is never cached. */
export const noStoreJson = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

