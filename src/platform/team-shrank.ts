// Someone left the team, was removed or got a lower role (members tool,
// a handover, Jan's removal, an account deleted): every session, sign-in
// link and env.COMPANY pass of the company's apps ends (their epochs go up:
// apps.ts raiseAllAuthEpochs), so a key or pass they kept reaches nothing.
// Customers sign in again. A file of its own: only the second part's code
// calls it (app-part).
import type { Env } from "./types";

/** Logged, never thrown: the change it follows already happened. */
export async function teamShrank(env: Pick<Env, "COMPANY_DO">, companyId: string): Promise<void> {
  try {
    await (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { appRaiseAuthEpochs(): Promise<number> }).appRaiseAuthEpochs();
  } catch (e) {
    console.error("team shrank: app epochs not raised", companyId, String((e as Error)?.message || e).slice(0, 160));
  }
}
