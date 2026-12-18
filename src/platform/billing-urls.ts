// The pricing and billing pages' addresses, apart from the ChatGPT rules
// (mcp-chatgpt.ts): the paywall needs them on every server (app-part-test).
/** The brand's pricing page (origin: the platform origin, the brand's host). */
export const pricingUrl = (origin: string) => `${origin}/pricing`;

/** The founder's billing page (pages/billing.ts): every client but
 *  ChatGPT's gets it (ChatGPT's get pricingUrl). */
export const BILLING_PATH = "/billing";
export const billingUrl = (origin: string) => `${origin}${BILLING_PATH}`;
