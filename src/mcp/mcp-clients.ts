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
    ids: ["https://claude.ai/oauth/mcp-oauth-client-metadata"],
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

/** whoami's connection.app: the app's name, or "unknown" */
export async function connectionApp(db: D1Database, grantId: string | undefined): Promise<string> {
  if (!grantId) return "unknown";
  const row = await db.prepare(`SELECT ${COLUMNS} WHERE g.id = ?`).bind(grantId).first<ClientRow>().catch(() => null);
  return (row && appOf(row)?.name) || "unknown";
}
