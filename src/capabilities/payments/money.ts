// Formatting an amount in Stripe's smallest unit. Kept apart from
// stripe-connect.ts so pages can use it without pulling in the worker's
// MCP and routine-trigger code.
export const ZERO_DECIMAL = ["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"];

export function moneyText(amount: number, currency: string): string {
  const cur = String(currency || "").toLowerCase();
  const value = ZERO_DECIMAL.includes(cur) ? amount : amount / 100;
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: cur.toUpperCase() }).format(value);
  } catch {
    return `${value.toFixed(2)} ${cur.toUpperCase()}`;
  }
}
