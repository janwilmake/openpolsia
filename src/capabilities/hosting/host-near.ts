// Which app an address is, known near the visitor: the trip to the central
// D1 goes over an ocean for most. Only for companies APP_NEAR names, never
// for an EU company (app-copies.ts nearOn, with the region of its row).
//
// D1 is asked for every lookup as always, and only its answer is kept
// (AppEdge.target). On its way, whoever comes first answers the visit:
//
//   hint (which company it was last: the data centre's cache, KV)
//     ─▶ that company's object in the visitor's region (app-region.ts host)
//
// A hint is never an answer: it counts only when that object read the
// address among the company's own from D1 at most hostsMs ago. A removed,
// moved or renamed address is gone as soon as without this: an isolate
// keeps one as long. Not here, so D1 answers: redirects, misses, names
// under a catch-all, agent trials. Hints are kept per slug and per own
// domain, after D1 named its company: no visitor can fill KV with them.
import type { Env } from "../../platform/types";
import { isServable } from "../domains/hostname";
import { hintOf, keepHint, nearOn, within } from "./app-copies";
import { REGION_LIMITS, regionOf, regionStub } from "./app-region";
import type { AppTarget } from "./app-serve";
import { resolveCompanyHost } from "./company-host";
import { factsRegion, hostFacts } from "./host-lookup";

/** For AppEdge.target: ask D1, and near the visitor. */
export function hostLookup(request: Request, env: Env, host: string, hold: (p: Promise<unknown>) => void): { resolve: () => Promise<AppTarget | Response | null>; near?: () => Promise<AppTarget | null> } {
  if (!env.APP_NEAR || !env.APP_REGION) return { resolve: () => resolveCompanyHost(request, env, host) };
  let read: Promise<string | null> | undefined;
  // (one slug or domain per host name)
  const hint = (by: string, value: string) => (read ??= hintOf(env, `${by}/${value}`, hold));
  return {
    resolve: () =>
      resolveCompanyHost(request, env, host, async (by, value) => {
        const facts = await hostFacts(env.DB, by, value);
        const id = facts.company?.id;
        // (not an app's users' own hostname: the region's list leaves those out, host-lookup.ts companyHosts)
        const listed = facts.trial === "none" && (by === "slug" || (by === "hostname" && !!facts.domain && !facts.domain.added_by && isServable(facts.domain)));
        if (id && listed && nearOn(env, id, factsRegion(facts.company!))) hold(hint(by, value).then((was) => (was === id ? undefined : keepHint(env, `${by}/${value}`, id))));
        return facts;
      }),
    near: async () => {
      try {
        const t = await resolveCompanyHost(request, env, host, async (by, value) => {
          const id = by === "id" ? null : await hint(by, value);
          // A hint is kept only for a company outside the EU (resolve above):
          // its region is checked again in what its region's object read
          const facts = id && nearOn(env, id, null) ? await within(regionStub(env, id, regionOf((request as any).cf)).host(id, by, value), REGION_LIMITS.askMs) : null;
          if (!facts?.company || !nearOn(env, id!, factsRegion(facts.company))) throw new Error("not known here");
          return facts;
        });
        return t instanceof Response ? null : t;
      } catch {
        return null;
      }
    }
  };
}
