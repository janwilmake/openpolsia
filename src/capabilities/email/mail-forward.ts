// A forwarded email that bounced (mail-routes.ts): what the webhook of app
// email (app-mail.ts) needs of it.
import { singleAddress } from "./mail";

/** The tag of a forwarded email at Resend (op_kind), for the webhook */
export const FORWARD_KIND = "forward";

/** A forward bounced hard or was marked as spam: its destination has to
 *  confirm again (mail goes to the inbox meanwhile). */
export async function forwardBounced(db: D1Database, companyId: string, address: string): Promise<void> {
  const a = singleAddress(address);
  if (!a || !/^[A-Za-z0-9-]{1,64}$/.test(companyId)) return;
  await db.prepare(`UPDATE mail_forward_dest SET status = 'pending', token_hash = NULL, verified_at = NULL WHERE company_id = ? AND address = ?`).bind(companyId, a).run();
}
