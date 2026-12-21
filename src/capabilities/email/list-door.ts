// What a sign-up form on an app needs of the newsletter: the Turnstile check
// and the way to the company's list. Apart from newsletter.ts, which serving
// an app doesn't need (check:app-part).
import { appsBrandOf, DEFAULT_BRAND, type Brand } from "../../platform/brand";
import type { Env } from "../../platform/types";
import type { AppEnv } from "../hosting/app-serve";
import { companyDo } from "../../platform/company-region";

/** A consent text's length (NEWSLETTER_LIMITS.consentChars) */
export const CONSENT_CHARS = 300;
const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

// ---------- Turnstile ----------

/** The Turnstile widget for a brand's apps domain: TURNSTILE_SITE_KEY_<BRAND>
 *  and TURNSTILE_SECRET_KEY_<BRAND> when set, else TURNSTILE_SITE_KEY and
 *  TURNSTILE_SECRET_KEY (one widget for both apps domains). Null: off. */
export function turnstileKeys(env: Partial<Env>, brand: Brand = DEFAULT_BRAND): { siteKey: string; secret: string } | null {
  const e = env as Record<string, unknown>;
  const id = brand.id.toUpperCase();
  const site = String(e[`TURNSTILE_SITE_KEY_${id}`] || e.TURNSTILE_SITE_KEY || "").trim();
  const secret = String(e[`TURNSTILE_SECRET_KEY_${id}`] || e.TURNSTILE_SECRET_KEY || "").trim();
  return site && secret ? { siteKey: site, secret } : null;
}

/** Our widget for a form on this host: the host is on a brand's apps
 *  domain (the widget's hostnames) and that brand's keys are set. Own
 *  domains aren't in the widget: there the limits hold. */
function turnstileFor(env: Partial<Env>, host: string): { siteKey: string; secret: string } | null {
  const brand = appsBrandOf(String(host || "").split(":")[0]);
  return brand ? turnstileKeys(env, brand) : null;
}

/** Our widget's site key for a form on this host, or null. */
export function turnstileSiteKey(env: Partial<Env>, host: string): string | null {
  return turnstileFor(env, host)?.siteKey ?? null;
}

/** Whether a newsletter sign-up on this host must carry our Turnstile token. */
export function turnstileRequired(env: Partial<Env>, host: string): boolean {
  return !!turnstileFor(env, host);
}

/** Cloudflare's answer to a token for our widget on this host: "ok",
 *  "failed", or "off" when our widget isn't on this host. */
export async function verifyTurnstile(env: Partial<Env>, token: string, host: string): Promise<"ok" | "failed" | "off"> {
  const keys = turnstileFor(env, host);
  if (!keys) return "off";
  if (!token || token.length > 4096) return "failed";
  try {
    const body = new URLSearchParams({ secret: keys.secret, response: token });
    const res = await fetch(TURNSTILE_VERIFY, { method: "POST", body, signal: AbortSignal.timeout(5000) });
    const j = (await res.json().catch(() => null)) as { success?: boolean; hostname?: string } | null;
    if (!j?.success) return "failed";
    // A token solved on another site isn't this form's
    const h = String(host || "").split(":")[0].toLowerCase();
    if (h && j.hostname && String(j.hostname).toLowerCase() !== h) return "failed";
    return "ok";
  } catch {
    return "failed";
  }
}

// ---------- The company's list ----------

export interface SubscribeInput {
  email: string;
  form?: string | null;
  page?: string | null;
  ref?: string | null;
  consent?: string | null;
}
/** pending: a confirmation is on its way (now, or a few minutes later);
 *  confirmed: already on the list; off: the company's list isn't on yet */
export type SubscribeAnswer = { ok: true; status: "pending" | "confirmed" | "off" } | { ok: false; error: string; status?: number };

/** The company DO's door for the list (CompanyDO, RPC). */
export interface ListDoor {
  listSubscribe(app: string, env: AppEnv, input: SubscribeInput): Promise<SubscribeAnswer>;
  listConfirm(env: AppEnv, email: string, askedAt: number): Promise<{ ok: true; already?: boolean } | { error: string }>;
  listUnsubscribe(email: string): Promise<{ ok: true }>;
}
export function listDoor(env: Pick<Env, "COMPANY_DO" | "DB">, companyId: string): ListDoor {
  return companyDo(env, companyId) as unknown as ListDoor;
}
