// The repos' tables in a company's database (repos.ts), made when its
// object starts (company-do.ts).

export const REPO_TABLE_SQL = `CREATE TABLE IF NOT EXISTS repo (
  name TEXT PRIMARY KEY,
  artifact_name TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  remote TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_commit TEXT,
  last_commit_at TEXT,
  last_message TEXT,
  tree_sha TEXT,
  files TEXT,
  public INTEGER NOT NULL DEFAULT 0,
  branch TEXT NOT NULL DEFAULT 'main',
  docs_commit TEXT,
  push_until INTEGER,
  exec TEXT,
  source_app TEXT,
  links_until INTEGER
)`;
/** Columns added after the table first shipped: [table, column, definition]
 *  for the DO's "add missing columns" step (company-do.ts).
 *  branch: the branch commitFolder writes and the pages show (an imported
 *  repo keeps its own default branch, e.g. master).
 *  docs_commit: the commit the folder's documents are based on (last
 *  committed as, restored from, or merged with: mergePush); '' when not
 *  known (an import, a move's copy unless adoptDocsCommit placed it);
 *  'empty' (EMPTY_BASE) for a new repo before its first commit. NULL in
 *  rows from before: then it is last_commit. commitFolder only builds on
 *  it, so it never overwrites what came in by git.
 *  push_until: when the last push link expires (ms); until a sync after
 *  that, the pages first read the branch head (syncHead).
 *  exec: the last commit's executable files (JSON list), kept executable
 *  by commitFolder (a document has no mode).
 *  source_app: the repo is that app's live source ("source": "public",
 *  app-provenance.ts): one commit per live version, made by the platform only.
 *  links_until: when every push link made so far has ended (ms), also ones
 *  Artifacts doesn't list; NULL until a transfer to the EU asked (repos.ts
 *  pushesMayRun). Goes with transferToEu. */
export const REPO_COLUMN_MIGRATIONS: [string, string, string][] = [
  ["repo", "public", "INTEGER NOT NULL DEFAULT 0"],
  ["repo", "branch", "TEXT NOT NULL DEFAULT 'main'"],
  ["repo", "docs_commit", "TEXT"],
  ["repo", "push_until", "INTEGER"],
  ["repo", "exec", "TEXT"],
  ["repo", "source_app", "TEXT"],
  ["repo", "links_until", "INTEGER"]
];

/** The clone proxy's read tokens (public repos, see gitReadCredentials): the
 *  token encrypted (AES-GCM, key derived from BETTER_AUTH_SECRET), so one
 *  token is reused across restarts; every one minted is kept until it
 *  expires, so going private revokes them all and "Revoke all links" can
 *  leave them out. */
export const REPO_PROXY_TOKEN_TABLE_SQL = `CREATE TABLE IF NOT EXISTS repo_proxy_token (
  id TEXT PRIMARY KEY,
  artifact_name TEXT NOT NULL,
  exp INTEGER NOT NULL,
  token_enc TEXT NOT NULL
)`;
