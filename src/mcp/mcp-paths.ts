// The addresses this server answers MCP on. One authorization server for all
// of them: a token is bound to the address it was made for and works only
// there (mcp-oauth.ts). Each address gets its editions (editions.ts):
//
//   /mcp         everything released (the stable edition, mcp-stable.ts)
//   /claude/mcp  Claude's connector directory: less than /mcp
//                (mcp-claude-directory.ts), and only what is released
//   /mcp/latest  the code's whole tool list: /mcp and what isn't released
//                there yet (unreleased.ts). For developers and scripts; not
//                on the public pages or in llms.txt.
export const MCP_PATH = "/mcp";
/** Claude's connector directory lists this one (mcp-claude-directory.ts) */
export const CLAUDE_DIRECTORY_PATH = "/claude/mcp";
/** The latest: what /mcp has and what isn't released there yet (unreleased.ts) */
export const MCP_LATEST_PATH = "/mcp/latest";

export const MCP_PATHS = [MCP_PATH, CLAUDE_DIRECTORY_PATH, MCP_LATEST_PATH] as const;
export type McpPath = (typeof MCP_PATHS)[number];
export const isMcpPath = (path: string): path is McpPath => (MCP_PATHS as readonly string[]).includes(path);
