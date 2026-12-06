// PNG files imported as bytes: the logo (public/logo-*.png, served by
// logo.ts). Wrangler bundles them with the Data rule in wrangler.json; the
// checks with esbuild's binary loader (scripts/check.mjs).
declare module "*.png" {
  const content: ArrayBuffer;
  export default content;
}
