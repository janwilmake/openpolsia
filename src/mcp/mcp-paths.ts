// The addresses this server answers MCP on. /mcp is everything; a store whose
// rules ask for less has an address of its own, with its own edition
// (editions.ts). One authorization server for all of them: a token is bound
// to the address it was made for and works only there (mcp-oauth.ts).
export const MCP_PATH = "/mcp";
/** Claude's connector directory lists this one (mcp-claude-directory.ts) */
export const CLAUDE_DIRECTORY_PATH = "/claude/mcp";

export const MCP_PATHS = [MCP_PATH, CLAUDE_DIRECTORY_PATH] as const;
export type McpPath = (typeof MCP_PATHS)[number];
export const isMcpPath = (path: string): path is McpPath => (MCP_PATHS as readonly string[]).includes(path);
