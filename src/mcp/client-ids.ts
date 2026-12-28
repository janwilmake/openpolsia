// The client ids that prove a connection is Claude (mcp-clients.ts appOf),
// apart so the founder's step (founder-step.ts) can ask for them in SQL
// without the sign-in code around them; and those only our own server gives
// a grant (audit.ts signInOf).

/** Claude's own client metadata document, its client_id here: a public client
 *  (its document says token_endpoint_auth_method none) */
export const CLAUDE_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
/** A colleague let in by their Claude organisation (claude-org.ts) */
export const AUTO_CLIENT_ID = "claude-auto-connect";
/** A connection token (connectionToken, mcp-account.ts): no OAuth client row */
export const STATIC_CLIENT_ID = "connection-token";
/** An eval run's token: no OAuth client row */
export const EVAL_CLIENT_ID = "eval-runner";
/** Both: a connection with one of these is Claude */
export const CLAUDE_APP_IDS = [CLAUDE_CLIENT_ID, AUTO_CLIENT_ID] as const;
