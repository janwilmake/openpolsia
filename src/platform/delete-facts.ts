// What a delete takes along that only the company's object knows, beyond
// its apps, repos and documents (company-do.ts deleteFacts): its apps'
// Durable Objects (how many, their last reported bytes), the names of the
// company's and apps' secrets (never a value), its emails and each app's
// crons (app_cron: the live version's schedule), for deleteCompany's list
// (delete-company.ts). In the second part (late-part.ts): only a delete
// asks. A table an object doesn't have yet counts as empty.

/** What deleteFacts answers (on one line in company-do.ts: its methods' heads are read by company-region-test) */
export type DeleteFacts = {
  apps: { name: string; live: boolean; crons: number }[];
  repos: string[];
  documents: number;
  signups: number;
  subscribers: number;
  objects: number;
  objectBytes: number;
  secrets: string[];
  emails: number;
};

const tried = <T>(f: () => T, or: T): T => {
  try {
    return f();
  } catch {
    return or;
  }
};

export function deleteFactsMore(sql: SqlStorage): { objects: number; objectBytes: number; secrets: string[]; emails: number; crons: Record<string, number> } {
  const objects = tried(() => [...sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM app_object")][0] as { n: number; bytes: number }, { n: 0, bytes: 0 });
  const secrets = tried(() => ([...sql.exec("SELECT name FROM company_secret UNION SELECT name FROM app_secret ORDER BY name")] as unknown as { name: string }[]).map((r) => String(r.name)), [] as string[]);
  const crons: Record<string, number> = {};
  for (const r of tried(() => [...sql.exec("SELECT app, COUNT(*) AS n FROM app_cron GROUP BY app")] as unknown as { app: string; n: number }[], [])) crons[String(r.app)] = Number(r.n) || 0;
  const emails = tried(() => Number(([...sql.exec("SELECT COUNT(*) AS n FROM email")][0] as { n: number } | undefined)?.n) || 0, 0);
  return { objects: Number(objects.n) || 0, objectBytes: Number(objects.bytes) || 0, secrets, emails, crons };
}
