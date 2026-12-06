// Markdown files imported as text: the skills (skills/<name>/*.md, served
// by mcp-skills.ts). Wrangler bundles them with the Text rule in
// wrangler.json; the checks with esbuild's text loader (scripts/check.mjs).
declare module "*.md" {
  const content: string;
  export default content;
}
