// The runner itself (scripts/check.mjs) leaves nothing in the temp folder: it
// is run again on this file, which then is the test that makes a mess
// (OP_CHECK_TEMP), in a temp folder of its own, so what other runs write in
// the system's doesn't count. Run: node scripts/check.mjs check-temp
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mess = process.env.OP_CHECK_TEMP;
if (mess) {
  const dir = mkdtempSync(join(tmpdir(), "mess-"));
  mkdirSync(join(dir, "a/b"), { recursive: true });
  writeFileSync(join(dir, "a/b/file"), "x");
  // A process that outlives the test and goes on writing there for a while
  if (mess === "leaves a process that still writes") {
    const code = `const fs = require("fs"); let n = 0; const t = setInterval(() => { try { fs.writeFileSync(${JSON.stringify(dir)} + "/" + n++, "x"); } catch {} if (n > 300) clearInterval(t); }, 1);`;
    spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" }).unref();
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`mess in ${dir} by ${process.pid}`);
  if (mess === "crashes") throw new Error("this crash is part of the check");
  if (mess === "waits") await new Promise((r) => setTimeout(r, 60_000));
  process.exit(mess === "fails" ? 1 : 0);
}

async function check(what: string, want: { code: number | null; signal: NodeJS.Signals | null }) {
  const temp = mkdtempSync(join(tmpdir(), "run-"));
  const p = spawn(process.execPath, [join(process.env.OP_ROOT!, "scripts/check.mjs"), "check-temp"], {
    env: { ...process.env, OP_CHECK_TEMP: what, TMPDIR: temp, TMP: temp, TEMP: temp },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  const on = (d: Buffer) => {
    out += d;
    if (want.signal && / by \d+\n/.test(out)) p.kill(want.signal);
  };
  p.stdout.on("data", on);
  p.stderr.on("data", on);
  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => p.once("close", (code, signal) => r({ code, signal })));
  const [, dir, pid] = out.match(/mess in (.+) by (\d+)\n/) ?? [];
  assert.ok(dir?.startsWith(temp + "/"), `${what}: the test made its folder in the run's temp folder\n${out}`);
  assert.deepEqual(ended, want, `${what}: how the runner ended\n${out}`);
  assert.deepEqual(readdirSync(temp), [], `${what}: nothing is left in the temp folder\n${out}`);
  assert.throws(() => process.kill(+pid, 0), `${what}: the test's process is gone`);
  console.log(`ok - a test that ${what}${want.signal ? ` (${want.signal})` : ""}: nothing left`);
}

await check("passes", { code: 0, signal: null });
await check("fails", { code: 1, signal: null });
await check("crashes", { code: 1, signal: null });
await check("leaves a process that still writes", { code: 0, signal: null });
for (const signal of ["SIGINT", "SIGTERM"] as const) await check("waits", { code: null, signal });
