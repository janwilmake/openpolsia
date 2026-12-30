// The transfer of EU companies' Git repos from before the EU storage
// (repos.ts transferToEu; research/eu-region.md "Git repos"), for the admin
// API: what is still outside and whether it can go, one repo at a time, and the old copies deleted
// by name. Starts from the names in the namespace without a region, so a
// repo in the trash, a company in the trash and one no row knows are all
// seen. Once `ready` and no old copies: this file goes, with transferToEu.
import { companyDo, type CompanyDoEnv } from "../../platform/company-region";
import { repoStore, type RepoStoreEnv } from "./repo-store";
import type { EuCheck, OldCopy, ToEu } from "./repos";

type Env = CompanyDoEnv & RepoStoreEnv;
interface State {
  repos: { name: string; artifact_name: string; trashId: string | null }[];
  old: OldCopy[];
  /** Its storage in the EU namespace */
  eu: string[];
}
const ask = async <T>(env: Env, company: string, step: string, names?: string[]): Promise<T | { error: string }> =>
  (companyDo(env, company) as unknown as { reposToEu(company: string, step: string, names?: string[]): Promise<T> }).reposToEu(company, step, names);

export interface EuReposReport {
  /** Nothing but old copies is outside the EU, no link reads those any more, and every company answered */
  ready: boolean;
  /** Repos to transfer */
  repos: { company: string; repo: string; trash: boolean; storage: string }[];
  /** Transferred: the old copies, to delete after the trash's days on Jan's
   *  yes. linksUntil: a private clone link from before may still read it until
   *  then (another transfer of the company tries to stop them) */
  old: { company: string; copy: string; movedAt: string; linksUntil: string | null }[];
  /** In the namespace, but no repo, trash entry or old copy of its company */
  unknown: string[];
  /** Named after a company that isn't there any more: its region can't be told */
  noCompany: string[];
  /** In the EU namespace, but no repo or trash entry of any company: what a
   *  transfer or a delete that was cut off left. Not outside the EU, so it
   *  doesn't hold up `ready`; look at it and delete it by hand */
  strayInEu: string[];
  failed: { company: string; error: string }[];
  /** How many companies were asked, a call of their object each */
  asked: number;
}

export async function euReposReport(env: Env, state: (company: string) => Promise<State | { error: string }> = (c) => ask<State>(env, c, "state")): Promise<EuReposReport> {
  const store = repoStore(env);
  if (!store) throw new Error("no ARTIFACTS binding");
  const names = await store.names("outside");
  const inEu = await store.names("eu");
  const { results } = await env.DB.prepare(
    `SELECT id, region FROM "company" UNION ALL SELECT company_id, json_extract(company, '$.region') FROM company_trash`
  ).all<{ id: string; region: string | null }>();
  const region = new Map((results ?? []).map((r) => [r.id, r.region]));
  const out: EuReposReport = { ready: false, repos: [], old: [], unknown: [], noCompany: [], strayInEu: [], failed: [], asked: 0 };
  const byCompany = new Map<string, string[]>();
  // (a repo's own name never has two dashes in a row: normalizeRepoName)
  const companyOf = (name: string) => name.replace(/^eu:/, "").slice(0, Math.max(name.replace(/^eu:/, "").lastIndexOf("--"), 0));
  for (const name of names) {
    const company = companyOf(name);
    if (!region.has(company)) out.noCompany.push(name);
    else if (region.get(company) === "eu") byCompany.set(company, [...(byCompany.get(company) ?? []), name]);
  }
  const euOf = new Map<string, string[]>();
  for (const name of inEu) {
    const company = companyOf(name);
    if (!region.has(company)) out.strayInEu.push(name);
    else {
      euOf.set(company, [...(euOf.get(company) ?? []), name]);
      if (!byCompany.has(company)) byCompany.set(company, []);
    }
  }
  out.asked = byCompany.size;
  for (const [company, there] of byCompany) {
    const s = await state(company).catch((e) => ({ error: String((e as Error)?.message ?? e).slice(0, 200) }));
    if ("error" in s) {
      out.failed.push({ company, error: s.error });
      continue;
    }
    out.repos.push(...s.repos.map((r) => ({ company, repo: r.name, trash: !!r.trashId, storage: r.artifact_name })));
    out.old.push(...s.old.filter((o) => there.includes(o.artifact_name)).map((o) => ({ company, copy: o.artifact_name, movedAt: o.moved_at, linksUntil: o.links_until })));
    const known = new Set([...s.repos, ...s.old].map((r) => r.artifact_name));
    out.unknown.push(...there.filter((n) => !known.has(n)));
    out.strayInEu.push(...(euOf.get(company) ?? []).filter((n) => !s.eu.includes(n)));
  }
  out.ready = !out.repos.length && !out.unknown.length && !out.failed.length && !out.old.some((o) => o.linksUntil);
  return out;
}

/** What scripts/prove-eu-repos.sh asks before it touches a company: a
 *  throwaway has no domain, no payments and nobody else in it */
export async function companyFacts(env: Env, company: string): Promise<{ name: string; region: string | null; domains: number; payments: number; people: number } | null> {
  const n = (...from: string[]) => from.map((f) => `(SELECT COUNT(*) FROM ${f} AND company_id = c.id)`).join(" + ");
  return env.DB.prepare(
    `SELECT c.name, c.region, ${n("custom_domain WHERE 1", "domain_alias WHERE 1", "domain_registration WHERE 1", "mail_domain WHERE 1")} AS domains,
      ${n("stripe_account WHERE mode = 'live'", "stripe_shared_company WHERE 1")} AS payments, ${n("company_member WHERE 1", "company_invite WHERE 1")} AS people
     FROM "company" c WHERE c.id = ?`
  )
    .bind(company)
    .first();
}
export const transferNextOf = (env: Env, company: string) => ask<{ done: ToEu[]; left: number }>(env, company, "transfer");
/** Reads one repo and says what a transfer would do; null: it isn't there to transfer */
export const checkOf = (env: Env, company: string, storage: string) => ask<EuCheck | null>(env, company, "check", [storage]);
export const deleteOldCopiesOf = (env: Env, company: string, copies: string[]) => ask<{ deleted: string[]; kept: { name: string; why: string }[] }>(env, company, "delete-old", copies);
