// On its own, so that what only needs the name (social/inbox-wake.ts) doesn't
// pull in app-company-run.ts.

/** co.mail(): the company's own emails, for a mail app. Only the owner (the
 *  MCP's listMail: every member), and for now only in this one app of our
 *  own company, and only its live version: any member can deploy a preview,
 *  and its code would read what the owner who opens it may see. Reading only:
 *  an app sends through its own email. */
export const APP_COMPANY_MAIL = { company: "firmkit", app: "mail", page: 50, bodyChars: 200_000, pageChars: 2_000_000 } as const;
