// Someone left the team, was removed or got a lower role (members tool,
// a handover, Jan's removal, an account deleted): the company's pass epoch
// goes up (company.pass_epoch, migration 0155), so every env.COMPANY pass
// of its apps ends and a pass someone kept reaches nothing. Customers'
// sessions stay. A D1 write next to the change it follows (the same
// database), tried three times; when it still fails the passes end on
// their own within 12 hours (COMPANY_PASS.sessionMs), and the caller says
// so. Before the migration nothing is raised (true: every pass is bound
// to 0). A file of its own: only the second part's code calls it (app-part).
import type { Env } from "./types";

/** true: raised (or nothing to raise); false: D1 refused three times. */
export async function teamShrank(env: Pick<Env, "DB">, companyId: string, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    try {
      await env.DB.prepare(`UPDATE "company" SET pass_epoch = COALESCE(pass_epoch, 0) + 1 WHERE id = ?`).bind(companyId).run();
      return true;
    } catch (e) {
      if (/no such column: pass_epoch/i.test(String((e as Error)?.message ?? e))) return true;
      console.error("team shrank: pass epoch not raised", companyId, i + 1, String((e as Error)?.message || e).slice(0, 160));
      if (i < 2) await wait(300 * (i + 1) ** 2);
    }
  }
  return false;
}

/** What a caller says when teamShrank couldn't raise it */
export const PASSES_LATER = "Their sign-ins to the company's apps (env.COMPANY) couldn't be ended right now: they end on their own within 12 hours.";
