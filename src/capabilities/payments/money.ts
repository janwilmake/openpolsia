// Formatting an amount in Stripe's smallest unit. Kept apart from
// stripe-connect.ts so pages can use it without pulling in the worker's
// MCP and routine-trigger code.
// (The Ugandan shilling has no cents, but Stripe's API counts it as if it had:
// 500 is UGX 5.)
const ZERO_DECIMAL = ["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"];
const THREE_DECIMAL = ["bhd", "jod", "kwd", "omr", "tnd"];

/** The decimals of Stripe's amounts in a currency: 4900 is EUR 49.00, JPY 4900, KWD 4.900 */
export const decimalsOf = (currency: string): 0 | 2 | 3 => {
  const cur = String(currency || "").toLowerCase();
  return ZERO_DECIMAL.includes(cur) ? 0 : THREE_DECIMAL.includes(cur) ? 3 : 2;
};

export function moneyText(amount: number, currency: string): string {
  const cur = String(currency || "").toLowerCase();
  const value = amount / 10 ** decimalsOf(cur);
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: cur.toUpperCase() }).format(value);
  } catch {
    return `${value.toFixed(2)} ${cur.toUpperCase()}`;
  }
}
