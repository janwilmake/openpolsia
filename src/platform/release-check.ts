// Which release answered: for the check around a deploy
// (scripts/check-release.mjs), which asks with this header. The Worker's own
// release, and the one the company's object runs: an object changes release
// later than the Worker, and never runs one that has 0% of the traffic.
import type { CompanyDO } from "./company-do";
import type { Env } from "./types";

export const RELEASE_ASK = "x-release-check";

export async function withRelease(res: Response, env: Env, companyId?: string): Promise<Response> {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  out.headers.set("x-release", env.RELEASE?.id || "unknown");
  if (companyId) {
    const object = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as Pick<CompanyDO, "release">;
    out.headers.set("x-release-object", await object.release().catch(() => "unknown"));
  }
  return out;
}
