// What Muse may not see, read from every company the user reaches (mcp.ts,
// the file links of mcp-files.ts): the addresses and preview tokens of
// apps with code, the preview tokens of apps without code (their addresses
// may be shown: an allowlist), and the code folders. A preview token is a
// bearer secret: whoever has a code app's can run its code.
import { companiesOf } from "./mcp-account";
import type { McpAppStub } from "./mcp-apps";
import type { CompanySecrets, MuseTokens } from "./muse-files";

export interface MuseReach {
  /** The code apps' addresses and tokens, of every company */
  addresses: string[];
  tokens: MuseTokens;
  /** Per company id: its code folders */
  folders: Record<string, string[]>;
}

/** Read from each company's object at once; throws when one can't say
 *  (the caller then shows nothing) */
export async function museReach(db: D1Database, userId: string, stubOf: (companyId: string) => McpAppStub, origin: string): Promise<MuseReach> {
  const all = await companiesOf(db, userId);
  const per = await Promise.all(
    all.map(async (c) => [c.id, (await stubOf(c.id).mcpAppData({ id: c.id, slug: c.slug, name: c.name }, "codeAddresses", origin)) as CompanySecrets] as const)
  );
  const code = [...new Set(per.flatMap(([, s]) => s.codeTokens).map((t) => t.toLowerCase()))];
  return {
    addresses: per.flatMap(([, s]) => s.addresses),
    tokens: { code, static: [...new Set(per.flatMap(([, s]) => s.staticTokens).map((t) => t.toLowerCase()))].filter((t) => !code.includes(t)) },
    folders: Object.fromEntries(per.map(([id, s]) => [id, s.codeFolders]))
  };
}

/** After a call: the company it worked on read again and added (a preview
 *  it made is shown when it has no code; one that has code now is hidden) */
export async function museAfter(before: MuseReach, company: { id: string; slug: string; name: string }, stubOf: (companyId: string) => McpAppStub, origin: string): Promise<MuseReach> {
  const s = (await stubOf(company.id).mcpAppData({ id: company.id, slug: company.slug, name: company.name }, "codeAddresses", origin)) as CompanySecrets;
  const code = [...new Set([...before.tokens.code, ...s.codeTokens.map((t) => t.toLowerCase())])];
  return {
    addresses: [...before.addresses, ...s.addresses],
    tokens: { code, static: [...new Set([...before.tokens.static, ...s.staticTokens.map((t) => t.toLowerCase())])].filter((t) => !code.includes(t)) },
    folders: { ...before.folders, [company.id]: s.codeFolders }
  };
}
