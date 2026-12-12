// Loaded before wrangler by scripts/build-two-files.mjs (node --require): the
// one thing it changes is that wrangler's own build of the Worker also splits
// what is behind import() into files of their own (esbuild's "splitting").
// Wrangler then does everything else as always. The build's facts go to
// OP_SPLIT_META for the checks.
const Module = require("node:module");
const { writeFileSync } = require("node:fs");
const load = Module._load;
Module._load = function (id, ...rest) {
  const esbuild = load.call(this, id, ...rest);
  if (id !== "esbuild") return esbuild;
  return {
    ...esbuild,
    async build(options) {
      // Only the Worker: wrangler also builds small helpers
      if (!(options.bundle && options.outdir && options.metafile && options.format === "esm")) return esbuild.build(options);
      const result = await esbuild.build({ ...options, splitting: true, chunkNames: "[name]-[hash]" });
      writeFileSync(process.env.OP_SPLIT_META, JSON.stringify(result.metafile));
      // Wrangler expects one way in: the files behind import() aren't ways in
      for (const o of Object.values(result.metafile.outputs)) if (o.entryPoint && !/(^|\/)entry\.ts$/.test(o.entryPoint)) delete o.entryPoint;
      return result;
    }
  };
};
