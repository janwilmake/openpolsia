// A move's last minutes: files deleted or overwritten late (and, with
// BIG_MOVES, objects put at rest before the freeze): those tests of
// company-move-test.ts, in their own process.
process.env.OP_PART = "late";
await import("./company-move-test");
