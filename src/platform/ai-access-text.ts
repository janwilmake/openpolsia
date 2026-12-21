// The words of "Only our organisation's AI" (ai-access.ts), apart: the
// company page and customer-data.ts show them without the rest.

export const AI_ACCESS_LABEL = "Only our organisation's AI";

/** A refused call's error: why, and who to ask */
export const managedRefusal = (companyName: string): string =>
  `Nothing was done: ${companyName} works only with its own organisation's AI (Claude, through the company's Claude organisation), not with this connection. Use that, or ask an admin of ${companyName}.`;

/** listCompanies' line for such a company */
export const closedLine = (companyName: string): string => `Only ${companyName}'s own organisation's AI reaches it (Claude, through its Claude organisation), not this connection. Ask an admin of ${companyName}.`;
