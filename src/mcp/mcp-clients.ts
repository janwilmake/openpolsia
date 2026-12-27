// Which AI app a connection (mcp_grant) is: what the dashboard's "Set up
// routines" names and opens (platform/routines-button.ts), and what whoami
// tells the AI (connection.app), so the setup-routines skill picks its part.
//
// A client chooses its own name, so the name proves nothing. What does: the
// places its sign-in code can go. Either its client_id is the app's own
// metadata document (CIMD: an address only its maker can publish at, read by
// mcp-oauth.ts fetchCimd), or it registered itself here (DCR) and every
// redirect address is the app's own callback or on the founder's own
// computer, with at least one of the app's own. A stranger's client can't
// get a connection that way: the code never reaches them. Real clients as
// of 12 Dec 2026: Claude, Claude Code and ChatGPT come with their document;
// Cursor registers itself with the two callbacks of its docs.
//
// Everything else keeps its own name, as text, with the host it connects
// from next to it; one that uses a known app's name shows only the host.
import { redirectHostOf } from "./mcp-oauth";
import { CLAUDE_APP_IDS } from "./client-ids";
import { CHATGPT_CLIENT_ID } from "./mcp-chatgpt";

export type AppRef = "claude" | "claude-code" | "chatgpt" | "cursor" | "perplexity" | "pally" | "poke";

interface KnownApp {
  ref: AppRef;
  name: string;
  /** Its metadata document(s): the client_id */
  ids?: string[];
  /** Its own callbacks, exactly */
  callbacks?: string[];
}

const APPS: KnownApp[] = [
  {
    ref: "claude",
    name: "Claude",
    // (and a colleague's by their Claude organisation: auto-connect.ts)
    ids: [...CLAUDE_APP_IDS],
    callbacks: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]
  },
  { ref: "claude-code", name: "Claude Code", ids: ["https://claude.ai/oauth/claude-code-client-metadata"] },
  { ref: "chatgpt", name: "ChatGPT", ids: [CHATGPT_CLIENT_ID], callbacks: ["https://chatgpt.com/connector_platform_oauth_redirect"] },
  { ref: "cursor", name: "Cursor", callbacks: ["https://www.cursor.com/agents/mcp/oauth/callback"] },
  { ref: "perplexity", name: "Perplexity", ids: ["https://www.perplexity.ai/.well-known/mcp-client.json"] },
  { ref: "pally", name: "Pally", ids: ["https://agent.pally.com/integrations/mcp/oauth-client.json"] },
  { ref: "poke", name: "Poke", callbacks: ["https://poke.com/api/v1/mcp/callback"] }
];

/** A connection's client, as stored: mcp_grant with its mcp_client row
 *  (none for a trial, or a token made on the dashboard) */
export interface ClientRow {
  client_id: string | null;
  client_name: string | null;
  /** JSON, as mcp_client keeps it */
  redirect_uris: string | null;
}

function uris(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const onThisComputer = (uri: string): boolean => {
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  } catch {
    return false;
  }
};

/** The app a connection is proven to be, or null. Never from its name. */
export function appOf(c: ClientRow): { ref: AppRef; name: string } | null {
  const back = uris(c.redirect_uris);
  const app = APPS.find(
    (a) =>
      a.ids?.includes(c.client_id || "") ||
      (!!a.callbacks && back.some((u) => a.callbacks!.includes(u)) && back.every((u) => a.callbacks!.includes(u) || onThisComputer(u)))
  );
  return app ? { ref: app.ref, name: app.name } : null;
}

export interface NamedClient {
  ref: AppRef | null;
  /** Plain text: escape it */
  name: string;
  /** Where an unproven client connects from ("" when that isn't known) */
  host: string;
}

/** What to call a connection: the app's name when proven, else its own name
 *  and its host; a known app's name without proof isn't shown. */
export function nameClient(c: ClientRow): NamedClient {
  const app = appOf(c);
  if (app) return { ...app, host: "" };
  const host = redirectHostOf(uris(c.redirect_uris)[0] || "").replace(/:\d+$/, "").replace(/^\?$/, "");
  const name = c.client_name || "";
  const claims = APPS.some((a) => name.toLowerCase().includes(a.name.toLowerCase()));
  return claims || !name ? { ref: null, name: host, host: "" } : { ref: null, name, host };
}

const COLUMNS = `g.client_id, g.client_name, c.redirect_uris FROM mcp_grant g LEFT JOIN mcp_client c ON c.client_id = g.client_id`;

/** The user's connected clients, the one used last first, each once. */
export async function connectedClients(db: D1Database, userId: string): Promise<NamedClient[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY COALESCE(g.last_used_at, g.created_at) DESC LIMIT 50`)
    .bind(userId)
    .all<ClientRow>();
  const seen = new Set<string>();
  return (results ?? []).map(nameClient).filter((c) => {
    const key = c.ref ?? `${c.name}\n${c.host}`;
    return !seen.has(key) && !!seen.add(key);
  });
}

/** Whether they connected an app since then (ms), and it still is */
export const connectedSince = async (db: D1Database, userId: string, since: number): Promise<boolean> =>
  !!(await db.prepare(`SELECT 1 AS x FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL AND created_at > ? LIMIT 1`).bind(userId, new Date(since).toISOString()).first().catch(() => null));

/** The tip about Always allow (mcp.ts) is for a connection this young */
export const CLAUDE_TIP_DAYS = 7;

/** This founder is new in the Claude app (web, desktop, phone, Cowork; not
 *  Claude Code, which has its own permissions): connected it for the first
 *  time in the last days, and it made no tool call yet. So the tip is in
 *  the first chat, not in the ones after. */
export async function newInClaude(db: D1Database, grant: { user_id: string; client_id: string; client_name: string }, now = Date.now()): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT (SELECT redirect_uris FROM mcp_client WHERE client_id = ?2) AS redirect_uris, MIN(g.created_at) AS since,
              EXISTS (SELECT 1 FROM mcp_call m JOIN mcp_grant x ON x.id = m.grant_id WHERE x.user_id = ?1 AND x.client_id = ?2) AS used
         FROM mcp_grant g WHERE g.user_id = ?1 AND g.client_id = ?2`
    )
    .bind(grant.user_id, grant.client_id)
    .first<{ redirect_uris: string | null; since: string | null; used: number }>()
    .catch(() => null);
  return !!row?.since && !row.used && now - Date.parse(row.since) < CLAUDE_TIP_DAYS * 86400_000 && appOf({ ...grant, redirect_uris: row.redirect_uris })?.ref === "claude";
}

/** whoami's connection.app: the app's name, or "unknown" */
export async function connectionApp(db: D1Database, grantId: string | undefined): Promise<string> {
  if (!grantId) return "unknown";
  const row = await db.prepare(`SELECT ${COLUMNS} WHERE g.id = ?`).bind(grantId).first<ClientRow>().catch(() => null);
  return (row && appOf(row)?.name) || "unknown";
}
