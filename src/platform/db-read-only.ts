// The platform's D1 read-only for a few minutes, while it is copied to its
// new database (scripts/d1-move-eu.sh, research/eu-region.md step 3).
// DB_READ_ONLY = "1" (a Worker secret or var: `wrangler secret put` makes a
// new version at once) and regionEnv (region-files.ts), which every entry
// point takes its env through, puts this in env.DB: reads go to D1 as they
// are, a write is refused without reaching D1.
//
// A write is refused the way a failing D1 refuses it: the statement's run,
// all, first or raw (and a batch with it in, and exec) rejects, never
// prepare() itself. Code that already copes with D1 failing (a .catch on the
// call, a try around the await) copes with this too; a throw at prepare()
// would pass by a `prepare(...).run().catch(...)` and break its caller.
// The error says D1 trouble (db-retry.ts isDbTrouble): a page answers 503
// with this message, never a 404 or someone else's page.

export const D1_READ_ONLY_MESSAGE = "The platform is being moved to the EU for a few minutes: try again shortly.";

export class D1ReadOnlyError extends Error {
  constructor() {
    super(`D1 DB read-only: ${D1_READ_ONLY_MESSAGE}`);
    this.name = "D1ReadOnlyError";
  }
}

/** The error is the read-only switch's (also after a Durable Object's RPC,
 *  which keeps the message, not the class). */
export const isReadOnlyError = (e: unknown): boolean => String((e as Error)?.message ?? e).includes(D1_READ_ONLY_MESSAGE);

/** "1": the switch is on (anything else, unset or empty: off). */
export const readOnlyOn = (env: { DB_READ_ONLY?: string } | null | undefined): boolean => String(env?.DB_READ_ONLY ?? "").trim() === "1";

/** The SQL without comments, string literals and quoted names, in one pass
 *  from the left: a "--" or "/*" inside a string is the string's, a quote
 *  inside a comment the comment's. */
function bare(sql: string): string {
  const s = String(sql);
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "-" && s[i + 1] === "-") {
      const end = s.indexOf("\n", i);
      i = end < 0 ? s.length : end;
      out += " ";
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end < 0 ? s.length : end + 2;
      out += " ";
    } else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i++;
      while (i < s.length) {
        if (s[i] === close) {
          if (close !== "]" && s[i + 1] === close) i += 2;
          else break;
        } else i++;
      }
      i++;
      out += c === "'" ? "''" : '""';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Writes anything: each statement by its verb. SELECT, VALUES, EXPLAIN and
 *  PRAGMA without "=" read; WITH reads unless an INSERT, UPDATE, DELETE or
 *  REPLACE INTO follows; any other verb (INSERT, UPDATE, DELETE, REPLACE,
 *  the schema, VACUUM, ...) writes. A column named replace or update in a
 *  SELECT is a read (check:db-read-only scans the source's SQL). */
export function isWriteSql(sql: string): boolean {
  return bare(sql)
    .split(";")
    .map((q) => q.trim())
    .filter(Boolean)
    .some((q) => {
      const verb = /^\(*\s*(\w+)/.exec(q)?.[1]?.toUpperCase() ?? "";
      if (verb === "SELECT" || verb === "VALUES" || verb === "EXPLAIN") return false;
      if (verb === "PRAGMA") return q.includes("=");
      if (verb === "WITH") return /\b(INSERT|UPDATE|DELETE)\b|\bREPLACE\s+INTO\b/i.test(q);
      return true;
    });
}

const REFUSED = Symbol("refused write");
const READ_ONLY = Symbol("read-only D1");

/** A write, as a statement: bind as usual, every run rejects. */
class RefusedStatement {
  readonly [REFUSED] = true;
  bind(..._values: unknown[]): this {
    return this;
  }
  first(): Promise<never> {
    return Promise.reject(new D1ReadOnlyError());
  }
  run(): Promise<never> {
    return Promise.reject(new D1ReadOnlyError());
  }
  all(): Promise<never> {
    return Promise.reject(new D1ReadOnlyError());
  }
  raw(): Promise<never> {
    return Promise.reject(new D1ReadOnlyError());
  }
}

const refused = (s: unknown) => !!s && typeof s === "object" && REFUSED in s;

type Session = { prepare(sql: string): D1PreparedStatement; batch<T = unknown>(s: D1PreparedStatement[]): Promise<D1Result<T>[]> };
function readOnly<S extends Session>(db: S): Pick<S, "prepare" | "batch"> {
  return {
    prepare: (sql: string) => (isWriteSql(sql) ? (new RefusedStatement() as unknown as D1PreparedStatement) : db.prepare(sql)),
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      if (statements.some(refused)) throw new D1ReadOnlyError();
      return db.batch<T>(statements);
    }
  };
}

/** env.DB while the switch is on. */
export function readOnlyDb(db: D1Database): D1Database {
  if (isReadOnlyDb(db)) return db;
  return {
    [READ_ONLY]: true,
    ...readOnly(db),
    exec: async (sql: string) => {
      if (isWriteSql(sql)) throw new D1ReadOnlyError();
      return db.exec(sql);
    },
    dump: () => db.dump(),
    withSession: (constraint?: string) => {
      const s = db.withSession(constraint as D1SessionConstraint);
      return { ...readOnly(s), getBookmark: () => s.getBookmark() };
    }
  } as unknown as D1Database;
}

/** env.DB as regionEnv gives it: for the env of "cloudflare:workers",
 *  which no entry point wraps (check:company-region). */
export function dbOf(env: { DB?: D1Database; DB_READ_ONLY?: string }): D1Database | undefined {
  return env.DB && readOnlyOn(env) ? readOnlyDb(env.DB) : env.DB;
}

export const isReadOnlyDb = (db: unknown): boolean => !!db && typeof db === "object" && READ_ONLY in db;
