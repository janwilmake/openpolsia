// Not in types.ts: that is in what every server starts (scripts/app-part-test.ts).
import { adminEmails, type Env } from "./types";

/** Our own accounts, left out of the numbers: the owner's addresses, the
 *  same with a "+tag" (a test or a store's review account), and those on our
 *  two sites' domains. Lowercase. Only for counting: who is an admin is
 *  adminEmails. */
export async function ourEmails(env: Pick<Env, "DB" | "ADMIN_EMAILS">): Promise<string[]> {
  const admins = adminEmails(env);
  const base = (e: string) => e.replace(/\+[^@]*@/, "@");
  const rows = await env.DB.prepare(`SELECT LOWER(email) AS email FROM "user" WHERE email LIKE '%+%@%' OR email LIKE '%@firmkit.ai' OR email LIKE '%@openpolsia.com' ORDER BY createdAt DESC`)
    .all<{ email: string }>()
    .catch(() => ({ results: [] }));
  const ours = (rows.results ?? []).map((r) => r.email).filter((e) => /@(firmkit\.ai|openpolsia\.com)$/.test(e) || admins.includes(base(e)));
  // (bound as parameters next to others: D1 takes 100)
  return [...new Set([...admins, ...ours])].slice(0, 60);
}
