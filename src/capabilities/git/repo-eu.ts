// The transfer of EU companies' Git repos from before the EU storage
// (repos.ts transferToEu; research/eu-region.md "Git repos"), for the admin
// API: what is still outside, one repo at a time, and the old copies deleted
// by name. Starts from the names in the namespace without a region, so a
// repo in the trash, a company in the trash and one no row knows are all
// seen. Once `ready` and no old copies: this file goes, with transferToEu.
import { companyDo, type CompanyDoEnv } from "../../platform/company-region";
import { repoStore, type RepoStoreEnv } from "./repo-store";
import type { OldCopy, ToEu } from "./repos";

type Env = CompanyDoEnv & RepoStoreEnv;
interface State {
  repos: { name: string; artifact_name: string; trashId: string | null }[];
  old: OldCopy[];
}
const ask = async <T>(env: Env, company: string, step: string, names?: string[]): Promise<T | { error: string }> =>
  (companyDo(env, company) as unknown as { reposToEu(company: string, step: string, names?: string[]): Promise<T> }).reposToEu(company, step, names);

export interface EuReposReport {
  /** Nothing but old copies is outside the EU, and every company answered */
  ready: boolean;
  /** Repos to transfer */
  repos: { company: string; repo: string; trash: boolean }[];
  /** Transferred: the old copies, to delete after the trash's days on Jan's yes */
  old: { company: string; copy: string; movedAt: string }[];
  /** In the namespace, but no repo, trash entry or old copy of its company */
  unknown: string[];
  /** Named after a company that isn't there any more: its region can't be told */
  noCompany: string[];
  failed: { company: string; error: string }[];
}

export async function euReposReport(env: Env, state: (company: string) => Promise<State | { error: string }> = (c) => ask<State>(env, c, "state")): Promise<EuReposReport> {
  const store = repoStore(env);
  if (!store) throw new Error("no ARTIFACTS binding");
  const names = await store.namesOutsideEu();
  const { results } = await env.DB.prepare(
    `SELECT id, region FROM "company" UNION ALL SELECT company_id, json_extract(company, '$.region') FROM company_trash`
  ).all<{ id: string; region: string | null }>();
  const region = new Map((results ?? []).map((r) => [r.id, r.region]));
  const out: EuReposReport = { ready: false, repos: [], old: [], unknown: [], noCompany: [], failed: [] };
  const byCompany = new Map<string, string[]>();
  for (const name of names) {
    // (a repo's own name never has two dashes in a row: normalizeRepoName)
    const company = name.slice(0, Math.max(name.lastIndexOf("--"), 0));
    if (!region.has(company)) out.noCompany.push(name);
    else if (region.get(company) === "eu") byCompany.set(company, [...(byCompany.get(company) ?? []), name]);
  }
  for (const [company, there] of byCompany) {
    const s = await state(company).catch((e) => ({ error: String((e as Error)?.message ?? e).slice(0, 200) }));
    if ("error" in s) {
      out.failed.push({ company, error: s.error });
      continue;
    }
    out.repos.push(...s.repos.map((r) => ({ company, repo: r.name, trash: !!r.trashId })));
    out.old.push(...s.old.filter((o) => there.includes(o.artifact_name)).map((o) => ({ company, copy: o.artifact_name, movedAt: o.moved_at })));
    const known = new Set([...s.repos, ...s.old].map((r) => r.artifact_name));
    out.unknown.push(...there.filter((n) => !known.has(n)));
  }
  out.ready = !out.repos.length && !out.unknown.length && !out.failed.length;
  return out;
}

export const transferNextOf = (env: Env, company: string) => ask<{ done: ToEu[]; left: number }>(env, company, "transfer");
export const deleteOldCopiesOf = (env: Env, company: string, copies: string[]) => ask<{ deleted: string[]; kept: { name: string; why: string }[] }>(env, company, "delete-old", copies);
