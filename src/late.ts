// What serving an app doesn't need (the dashboard, /mcp, billing, the
// platform's own crons, the app builder) is loaded when something asks for
// it. scripts/build-two-files.mjs makes two files: the one every server
// starts with (entry.ts), and the second (late-part.ts and what only it
// uses); what both use is in the first one alone, so it exists once.
// Built as one file (`wrangler deploy`) this import finds the same code in
// that file. The only import() of our own code: check:app-part.
export type Late = typeof import("./late-part");
let told = false;
/** The runtime remembers a failed import: on this server each next ask gets
 *  the same error, until Cloudflare starts another. So it is in the log,
 *  once, and whoever asked gets the error. */
export const late = (): Promise<Late> =>
  import("./late-part").catch((e) => {
    if (!told) console.error("the second part of the Worker doesn't load on this server:", String((e as Error)?.stack || e).slice(0, 500));
    told = true;
    throw e;
  });
