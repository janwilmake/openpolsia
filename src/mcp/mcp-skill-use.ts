// Which clients load the skills (mcp_skill_use, migration 0074): per
// connection and day, sessions started, whether the client declared the
// skills extension at initialize, and skill lists and reads over the
// protocol (skills/list, skills/get, resources/list, resources/read of
// skill://) or with the readSkill tool. A connection that works but never
// reads a skill is a client without skills: /admin/metrics shows them per
// client. Counting never fails a request.

export type SkillUse = "session" | "list" | "read" | "tool";

const COLUMN: Record<SkillUse, string> = { session: "sessions", list: "lists", read: "reads", tool: "tool_reads" };

export async function noteSkillUse(
  db: D1Database,
  grant: { id: string; client_name?: string | null },
  kind: SkillUse,
  opts: { declared?: boolean; now?: number } = {}
): Promise<void> {
  const day = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10);
  const col = COLUMN[kind];
  const declared = opts.declared ? 1 : 0;
  try {
    await db
      .prepare(
        `INSERT INTO mcp_skill_use (grant_id, day, client_name, ${col}, declared) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (grant_id, day) DO UPDATE SET ${col} = ${col} + 1, declared = MAX(declared, excluded.declared), client_name = COALESCE(excluded.client_name, client_name)`
      )
      .bind(grant.id, day, (grant.client_name || "").slice(0, 60) || null, declared)
      .run();
  } catch (e) {
    console.error("skill use not counted", String((e as Error)?.message || e).slice(0, 160));
  }
}

export interface SkillUseRow {
  client: string;
  connections: number;
  sessions: number;
  declared: number;
  viaProtocol: number;
  viaTool: number;
  never: number;
}

/** /admin/metrics: per client over `days`: connections, those whose client
 *  declared the skills extension, those that read a skill over the
 *  protocol or with readSkill, and those that never read one. */
export async function skillUseReport(db: D1Database, days = 30, now = Date.now()): Promise<SkillUseRow[]> {
  const since = new Date(now - days * 86400_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare(
      `WITH g AS (
         SELECT grant_id, MAX(client_name) AS client, SUM(sessions) AS sessions, MAX(declared) AS declared,
                SUM(lists) + SUM(reads) AS protocol, SUM(tool_reads) AS tool
           FROM mcp_skill_use WHERE day >= ? GROUP BY grant_id)
       SELECT COALESCE(client, '?') AS client, COUNT(*) AS connections, SUM(sessions) AS sessions,
              SUM(declared > 0) AS declared, SUM(protocol > 0) AS viaProtocol, SUM(tool > 0) AS viaTool,
              SUM(protocol = 0 AND tool = 0) AS never
         FROM g GROUP BY 1 ORDER BY connections DESC, client LIMIT 50`
    )
    .bind(since)
    .all<SkillUseRow>();
  return (results ?? []).map((r) => ({
    client: String(r.client),
    connections: Number(r.connections) || 0,
    sessions: Number(r.sessions) || 0,
    declared: Number(r.declared) || 0,
    viaProtocol: Number(r.viaProtocol) || 0,
    viaTool: Number(r.viaTool) || 0,
    never: Number(r.never) || 0
  }));
}

export async function pruneSkillUse(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM mcp_skill_use WHERE day < ?`).bind(new Date(now - 90 * 86400_000).toISOString().slice(0, 10)).run();
}
