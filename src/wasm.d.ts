// WebAssembly files imported as compiled modules (X's chat kit,
// src/vendor/chat-xdk). Wrangler bundles them with its CompiledWasm rule;
// the checks with esbuild's binary loader (scripts/check.mjs: bytes, which
// initSync takes too).
declare module "*.wasm" {
  const content: WebAssembly.Module;
  export default content;
}
