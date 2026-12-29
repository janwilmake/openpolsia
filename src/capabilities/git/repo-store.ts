// Where a repo's storage is: two Artifacts namespaces, like the two file
// buckets (region-files.ts). ARTIFACTS has no region; ARTIFACTS_EU was made
// with Cloudflare's EU jurisdiction, which holds for every repo in it and
// can't be changed later (research/eu-region.md, "Git repos").
//
// A repo's own artifact_name says which one it is in, not its company's
// region: "<companyId>--<name>" in ARTIFACTS, "eu:<companyId>--<name>" in
// ARTIFACTS_EU (a colon can't be in a real Artifacts name, so neither is
// ever read as the other). The name goes wherever the repo goes (its row,
// the trash, delete_retry, the locks and caches), so all of them reach the
// right storage without a second field to keep in step.
//
// The company's region only decides where a new repo is made (storageName).
// A missing ARTIFACTS_EU refuses; nothing falls back to ARTIFACTS.
// check:company-region fails on any other use of the two bindings.
import type { CompanyRegion } from "../../platform/company-region";

/** What repos.ts uses of the Artifacts binding */
export type RepoStorage = Pick<Artifacts, "create" | "get" | "delete">;
export interface RepoStoreEnv {
  ARTIFACTS?: Artifacts;
  ARTIFACTS_EU?: Artifacts;
}

const EU = "eu:";
export const NO_EU_STORE = "Git repositories in the EU aren't available right now. Nothing was stored anywhere else.";

/** Is this repo (its artifact_name) stored in the EU namespace? */
export const storedInEu = (artifactName: string): boolean => artifactName.startsWith(EU);

export class RepoStore implements RepoStorage {
  constructor(
    private env: RepoStoreEnv,
    /** The company's: where its new repos are made */
    readonly region: CompanyRegion | null
  ) {}
  private at(artifactName: string): [Artifacts, string] {
    const eu = storedInEu(artifactName);
    const ns = eu ? this.env.ARTIFACTS_EU : this.env.ARTIFACTS;
    if (!ns) throw new Error(eu ? NO_EU_STORE : "Git repositories aren't available right now.");
    return [ns, eu ? artifactName.slice(EU.length) : artifactName];
  }
  async create(name: string, opts?: Parameters<Artifacts["create"]>[1]) {
    // A caller that didn't ask storageName
    if (this.region === "eu" && !storedInEu(name)) throw new Error("An EU company's new repo is only made in the EU.");
    const [ns, own] = this.at(name);
    return ns.create(own, opts);
  }
  async get(name: string) {
    const [ns, own] = this.at(name);
    return ns.get(own);
  }
  async delete(name: string) {
    const [ns, own] = this.at(name);
    return ns.delete(own);
  }
  /** Every artifact_name in one of the two, every company's (repo-eu.ts) */
  async names(where: "outside" | "eu"): Promise<string[]> {
    const eu = where === "eu" ? EU : "";
    const ns = this.at(eu)[0];
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await ns.list({ limit: 200, ...(cursor ? { cursor } : {}) });
      names.push(...page.repos.map((r) => eu + r.name));
      cursor = page.cursor;
    } while (cursor);
    return names;
  }
}

/** The store of a company in this region (null or undefined: no region).
 *  Without either binding there is none. */
export function repoStore(env: RepoStoreEnv, region?: CompanyRegion | null): RepoStore | undefined {
  return env.ARTIFACTS || env.ARTIFACTS_EU ? new RepoStore(env, region ?? null) : undefined;
}

const regionOf = (store: RepoStorage | undefined): CompanyRegion | null => (store instanceof RepoStore ? store.region : null);

/** The artifact_name of a company's new repo: in the EU for an EU company */
export const storageName = (store: RepoStorage | undefined, companyId: string, name: string): string => `${regionOf(store) === "eu" ? EU : ""}${companyId}--${name}`;

/** Is this artifact_name this company's repo of that name, in either place? */
export const isStorageOf = (artifactName: string, companyId: string, name: string): boolean => artifactName === `${companyId}--${name}` || artifactName === `${EU}${companyId}--${name}`;

/** Where an EU company's repo that isn't in the EU yet goes
 *  (repos.ts transferToEu); null: it is there, or the company isn't */
export const euNameFor = (store: RepoStorage | undefined, artifactName: string): string | null => (regionOf(store) === "eu" && !storedInEu(artifactName) ? EU + artifactName : null);

/** ... and where one that is there now was before; null: not in the EU */
export const oldNameFor = (artifactName: string): string | null => (storedInEu(artifactName) ? artifactName.slice(EU.length) : null);
