export interface Env {
  DB: D1Database;
  COMPANY_DO: DurableObjectNamespace;
  /** Workers AI: image generation (see images.ts) */
  AI: Ai;
  /** Cloudflare Artifacts: Git repos for company folders (see repos.ts) */
  ARTIFACTS?: Artifacts;
  /** Cloudflare Images: the OpenPolsia images API (see image-transform.ts) */
  IMAGES?: ImagesBinding;
  /** R2: large and binary files of companies and apps (see files.ts) */
  FILES?: R2Bucket;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  /** "true": class App databases still in company DOs move to their own
   *  AppHost by themselves (next request, deploy); otherwise only from the
   *  admin API (app-db-move.ts) */
  APP_DB_MOVES_AUTO?: string;
  /** Per-company burst limit at the edge (rate limiting binding, see
   *  APP_RATE_LIMIT in app-serve.ts) */
  APP_RATE?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  RESEND_API_KEY: string;
  /** Signing secret (whsec_...) of the Resend webhook for inbound email on
   *  founders' own domains (POST /webhooks/resend-inbound, see inbound-mail.ts) */
  RESEND_WEBHOOK_SECRET?: string;
  ANTHROPIC_API_KEY: string;
  PARALLEL_API_KEY?: string;
  STRIPE_SECRET_KEY: string;
  /** Restricted live key for Stripe Connect (founders' payments, see stripe-connect.ts);
   *  separate from STRIPE_SECRET_KEY, which only bills OpenPolsia subscriptions */
  STRIPE_CONNECT_LIVE_KEY?: string;
  STRIPE_WEBHOOK_SECRET: string;
  STRIPE_PRICE_COMPANY: string;
  STRIPE_PRICE_TASK: string;
  /** Test-mode secret key of the same Stripe account (Stripe Connect for
   *  companies in test mode: previews and the AI, see stripe-connect.ts) */
  STRIPE_TEST_SECRET_KEY?: string;
  /** "true" turns on live payments for companies (live connected accounts,
   *  live keys, onboarding); anything else keeps them off */
  STRIPE_CONNECT_LIVE?: string;
  /** From when (ISO time, the deploy) refunds get OpenPolsia's fee back by
   *  themselves (stripe-connect.ts: feeReturnsFrom); unset: when migration
   *  0035 ran */
  FEE_RETURNS_FROM?: string;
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
  /** "true" once the OAuth client is public; until then only ADMIN_EMAILS see the button */
  CF_OAUTH_PUBLIC?: string;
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
  /** 1 = covered by the owner's subscription (see plan.ts); ignored without one */
  active?: number | null;
  activated_at?: string | null;
}

export function escapeHtml(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
