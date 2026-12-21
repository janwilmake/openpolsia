// Is this the release you mean? For the check around a deploy
// (scripts/check-release.mjs), which asks with the release's id in a header.
// Only who may read our Cloudflare account knows that id, so to anyone else
// the header does nothing: no answer, and no company's object is woken.
// The object is asked too: it changes release later than the Worker, and
// never runs one that has 0% of the traffic.
import type { CompanyDO } from "./company-do";
import type { Env } from "./types";
import { companyDo } from "./company-region";

export const RELEASE_ASK = "x-release-check";

/** The asker named the release that is answering */
export const asksThis = (request: Request, env: Env): boolean => !!env.RELEASE?.id && request.headers.get(RELEASE_ASK) === env.RELEASE.id;

/** x-release: this one. x-release-object, on a company's host: what its
 *  object says (CompanyDO.release), "another" when it runs an older one. */
export async function withRelease(res: Response, env: Env, companyId?: string): Promise<Response> {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  out.headers.set("x-release", env.RELEASE!.id);
  if (companyId) {
    const object = companyDo(env, companyId) as unknown as Pick<CompanyDO, "release">;
    out.headers.set("x-release-object", await object.release(env.RELEASE!.id).catch(() => "another"));
  }
  return out;
}
