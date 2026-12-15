// Text files imported as strings (wrangler and esbuild: the Text loader),
// e.g. public/repo-highlight.js.txt
declare module "*.txt" {
  const content: string;
  export default content;
}
