// What an account through Unipile costs (unipile.ts), apart so /billing
// (payments/finances.ts) reads it without loading the social code.

export const UNIPILE_NETWORKS = ["linkedin", "instagram", "whatsapp", "telegram", "messenger", "x"] as const;
export type UnipileNetwork = (typeof UNIPILE_NETWORKS)[number];
export const UNIPILE_LABEL: Record<UnipileNetwork, string> = { linkedin: "LinkedIn", instagram: "Instagram", whatsapp: "WhatsApp", telegram: "Telegram", messenger: "Messenger", x: "X" };

export const UNIPILE_PRICE = {
  /** Unipile's price per connected account and month, USD (unipile.com/pricing,
   *  14 Dec 2026: $5.50 an account for 11 to 50; less from 51). Its $55
   *  monthly minimum, which covers the first 10, is the platform's cost */
  accountMonthUsd: 5.5,
  /** Our mark-up, as on every resold service (phone.ts PHONE_MARKUP_BPS) */
  markupBps: 1000
} as const;
/** What the wallet pays per account and month (micro-dollars) */
export const UNIPILE_MONTH_MICROS = Math.round((UNIPILE_PRICE.accountMonthUsd * 1_000_000 * (10_000 + UNIPILE_PRICE.markupBps)) / 10_000);

