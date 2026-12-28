// EU companies' Git repos from before the EU storage, copied into it
// (repos.ts copyRepoToEu; research/eu-region.md "Git repos"). The 15-minute
// cron asks a few companies' objects each run, one after another; each
// copies at most one repo. Off until REPOS_EU_COPY names companies or "*".
// Done when every company's answer has left: 0; then the secret goes, and
// with it this file.
import { companyDo, type CompanyDoEnv } from "../../platform/company-region";

/** Companies per run: a repo of 60 MB is read three times and written once */
export const COMPANIES_PER_RUN = 4;

export interface ToEuLine {
  company: string;
  copied?: number;
  /** Not now (a push link works) */
  waits?: number;
  /** Why, without the repo's name (the logs hold no names) */
  failed?: string[];
  left?: number;
  error?: string;
}

export async function copyReposToEu(
  env: CompanyDoEnv & { REPOS_EU_COPY?: string },
  at: number,
  step: (company: string) => Promise<any> = (company) =>
    (companyDo(env, company) as unknown as { moveStep(id: string, step: string, a: Record<string, unknown>): Promise<any> }).moveStep(company, "reposToEu", {})
): Promise<ToEuLine[]> {
  const want = new Set(String(env.REPOS_EU_COPY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if (!want.size) return [];
  const rows = (await env.DB.prepare(`SELECT id FROM "company" WHERE region = 'eu' AND EXISTS (SELECT 1 FROM company_repo r WHERE r.company_id = "company".id) ORDER BY id`).all<{ id: string }>()).results ?? [];
  const ids = rows.map((r) => r.id).filter((id) => want.has("*") || want.has(id));
  // Another few each run, round and round
  const first = ids.length ? (Math.floor(at / 900_000) * COMPANIES_PER_RUN) % ids.length : 0;
  const now = [...ids.slice(first), ...ids.slice(0, first)].slice(0, COMPANIES_PER_RUN);
  const out: ToEuLine[] = [];
  for (const company of now) {
    try {
      const r = await step(company);
      if (r?.error) throw new Error(r.error);
      const done: Record<string, string>[] = r.done;
      const failed = done.filter((d) => d.failed).map((d) => d.why.slice(0, 160));
      if (done.length || r.left) out.push({ company, copied: done.filter((d) => d.copied).length, waits: done.filter((d) => d.waits).length, ...(failed.length ? { failed } : {}), left: r.left });
    } catch (e) {
      out.push({ company, error: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }
  return out;
}
