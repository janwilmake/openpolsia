// What serving an app doesn't need (the dashboard, /mcp, billing, the
// platform's own crons, the app builder) is loaded when something asks for
// it. scripts/build-two-files.mjs makes two files: the one every server
// starts with (entry.ts), and the second (late-part.ts and what only it
// uses); what both use is in the first one alone, so it exists once.
// Built as one file (`wrangler deploy`) this import finds the same code in
// that file. The only import() of our own code: check:app-part.
export type Late = typeof import("./late-part");
export const late = (): Promise<Late> => import("./late-part");
