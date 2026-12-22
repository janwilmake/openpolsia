// The public index of apps with App Provenance (app-provenance.ts,
// https://github.com/janwilmake/app-provenance): GET /provenance/index.json
// on every brand site lists every live app whose live version has
// "source": "public" and a signed statement, with its addresses, the
// statement's URL and version, its source repo and when it went live.
//
//   company DO (company-do.ts syncRepoIndex, after any request that may
//   change it and after each publishSource run)
//        │ indexedProvenance: its own live apps, read from app_source's
//        │ signed envelopes (the statement's own words)
//        ▼
//   D1 provenance_app (migrations/0191): one row per company and app,
//   written only when the list changed; a deleted company's go with it
//        │
//        ▼
//   the index (pages/provenance-page.ts): A to Z by address, paged
//   (?after=<host>), kept a minute, only companies that exist
//
// Nothing private: no company id, owner or member, no preview address, no
// app without "source": "public", no version that isn't signed yet (it has
// no statement to point at), no app that is turned off. Everything listed is
// in the signed statements already, which anyone can read.
//
// This file is the object's side, behind late() (late-part.ts): a company
// without a signed statement never loads it. The pages are in
// pages/provenance-page.ts.
import { storedConfig } from "./app-config";

/** One app in the index, as its signed statement says */
export interface IndexedProvenance {
  app: string;
  /** Its live addresses when signed (own domains first) */
  hosts: string[];
  /** The brand site that signed it (where its statement and keys are) */
  operator: string;
  version: string;
  repository: string;
  liveSince: string;
}

/** The statement inside a DSSE envelope's payload (base64), or null */
function predicateOf(envelope: string): Record<string, any> | null {
  try {
    const env = JSON.parse(envelope);
    const bytes = Uint8Array.from(atob(String(env?.payload || "")), (c) => c.charCodeAt(0));
    const st = JSON.parse(new TextDecoder().decode(bytes));
    return st?.predicate && typeof st.predicate === "object" ? st.predicate : null;
  } catch {
    return null;
  }
}

/** A host name, lowercase */
export const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The company's live apps that publish their provenance now: the live
 *  version has "source": "public" and a signed statement, the app isn't
 *  turned off. A to Z by app; [] without the tables. */
export function indexedProvenance(sql: any): IndexedProvenance[] {
  let rows: { name: string; config: string | null; envelope: string }[];
  try {
    rows = [
      ...sql.exec(
        `SELECT a.name, v.config, s.envelope FROM app a JOIN app_version v ON v.id = a.production_version JOIN app_source s ON s.version_id = a.production_version
          WHERE a.disabled_at IS NULL AND s.status = 'signed' AND s.envelope IS NOT NULL ORDER BY a.name`
      )
    ];
  } catch {
    return [];
  }
  const out: IndexedProvenance[] = [];
  for (const r of rows) {
    if (storedConfig(r.config)?.source !== "public") continue;
    const p = predicateOf(r.envelope);
    const hosts = Array.isArray(p?.hosts) ? p!.hosts.map((h: unknown) => String(h).toLowerCase()).filter((h: string) => HOST_NAME.test(h)) : [];
    const operator = String(p?.operator || "").toLowerCase();
    const version = String(p?.version || "");
    const repository = String(p?.source?.repository || "");
    const liveSince = String(p?.liveSince || "");
    if (!hosts.length || !HOST_NAME.test(operator) || !version || !/^https:\/\//.test(repository) || !liveSince) continue;
    out.push({ app: String(r.name), hosts, operator, version, repository, liveSince });
  }
  return out;
}

/** What was written, to compare with next time */
export const provenanceIndexKey = (list: IndexedProvenance[]) => JSON.stringify(list);

/** The company's rows in provenance_app become these (one batch: a
 *  transaction in D1); [] removes them */
export async function writeProvenanceIndex(db: D1Database, companyId: string, list: IndexedProvenance[]): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`DELETE FROM provenance_app WHERE company_id = ?`).bind(companyId),
    ...list.map((a) =>
      db
        .prepare(`INSERT OR REPLACE INTO provenance_app (company_id, app, host, hosts, operator, version, repository, live_since, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(companyId, a.app, a.hosts[0], JSON.stringify(a.hosts), a.operator, a.version, a.repository, a.liveSince, now)
    )
  ]);
}
