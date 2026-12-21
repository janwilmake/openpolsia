#!/usr/bin/env node
// An existing company from Cloudflare's default region to its EU
// jurisdiction (research/eu-region.md "Moving"), through the admin API
// (POST /admin/api/region-move/<step>, src/platform/region-move.ts). One
// step after the other, as status says; run it again after a failure and
// it goes on where it stopped (every step can run again).
//
//   node scripts/move-region.mjs <company id or slug> eu
//       the preflight only: the EU object and bucket checked, the sizes,
//       what stops a move. Nothing changes
//   node scripts/move-region.mjs <company> eu --go
//       the move: drain, freeze (every call to the company waits from here
//       on: an error saying "try again in a minute"), copy, verify, switch,
//       re-arm. Its calls wait about a minute and a half plus the copy
//   node scripts/move-region.mjs <company> eu --status
//   node scripts/move-region.mjs <company> eu --abort
//       before the switch: the EU copies deleted, the company as it was
//   node scripts/move-region.mjs <company> eu --delete-old
//       a day after the switch at the earliest: the old copies deleted
//       (also of a company in the trash or deleted since: by its id)
//   --drop-restore-points (with --go or the preflight): move although
//       production scripts' restore points can still be put back (they
//       stay behind: after the move they can't)
//
// The admin token: OPENPOLSIA_ADMIN_TOKEN, else ~/.openpolsia/admin-token
// (scripts/opadmin.sh login). OPENPOLSIA_URL: another site (a preview).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.OPENPOLSIA_URL || "https://openpolsia.com").replace(/\/$/, "");
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [company, to] = args.filter((a) => !a.startsWith("--"));
const KNOWN = ["--go", "--status", "--abort", "--delete-old"];
const dropRestorePoints = flags.delete("--drop-restore-points");
if (!company || to !== "eu" || [...flags].some((f) => !KNOWN.includes(f)) || flags.size > 1) {
  console.error("Usage: node scripts/move-region.mjs <company id or slug> eu [--go | --status | --abort | --delete-old] [--drop-restore-points]");
  process.exit(2);
}

function token() {
  if (process.env.OPENPOLSIA_ADMIN_TOKEN) return process.env.OPENPOLSIA_ADMIN_TOKEN.trim();
  const path = join(homedir(), ".openpolsia", "admin-token");
  let lines;
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch {
    throw new Error(`No admin token: set OPENPOLSIA_ADMIN_TOKEN or run scripts/opadmin.sh login (${path})`);
  }
  if (lines[1] && new Date(lines[1]) < new Date()) throw new Error("The admin token expired: run scripts/opadmin.sh login");
  return lines[0].trim();
}
const auth = token();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const time = () => new Date().toISOString().slice(11, 19);
const say = (step, out) => {
  const { company: _c, step: _s, record, ...rest } = out;
  console.log(`${time()} ${step}: ${JSON.stringify(rest)}`);
};

/** One step; a network error or a 5xx is asked again (each step can run again) */
async function step(name) {
  for (let i = 0; ; i++) {
    let res;
    let out;
    try {
      res = await fetch(`${BASE}/admin/api/region-move/${name}`, {
        method: "POST",
        headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
        body: JSON.stringify({ company, to, ...(dropRestorePoints ? { dropRestorePoints: true } : {}) }),
        signal: AbortSignal.timeout(120_000)
      });
      out = await res.json().catch(() => ({ error: `HTTP ${res.status}: no JSON` }));
    } catch (e) {
      out = { error: String(e?.message || e) };
    }
    if (res && res.status < 500 && !(res.status === 409 && /starts over next time|resumes next time|copied again next time/.test(out.error || ""))) return { status: res.status, ...out };
    if (i >= 5) return { status: res?.status ?? 0, ...out };
    console.log(`${time()} ${name}: ${out.error} (again in ${5 * (i + 1)} s)`);
    await sleep(5_000 * (i + 1));
  }
}

/** A step until it is done (left 0, done not false) or refuses */
async function untilDone(name) {
  for (;;) {
    const out = await step(name);
    say(name, out);
    if (out.status !== 200 || out.error) return out;
    if (out.done === false || out.left) continue;
    return out;
  }
}

if (flags.has("--status")) {
  console.log(JSON.stringify(await step("status"), null, 2));
  process.exit(0);
}
if (flags.has("--abort") || flags.has("--delete-old")) {
  const out = await untilDone(flags.has("--abort") ? "abort" : "delete-old");
  process.exit(out.status === 200 && !out.error ? 0 : 1);
}

/** Stopped with a move on (a hold in the old object, or region_moving_at):
 *  the company's crons and calls wait until it goes on or is undone */
async function stop(code) {
  const s = await step("status").catch(() => null);
  if (s && s.region !== "eu" && (s.hold || s.movingSince)) {
    console.error(`A move is still on (${s.hold ? s.hold.state : "region_moving_at set"}): the company's crons ${s.movingSince ? "and calls " : ""}wait. Run again with --go to go on, or --abort to undo it.`);
  } else if (s && s.region === "eu" && s.next) console.error(`Switched, but ${s.next} hasn't run: run again with --go.`);
  process.exit(code);
}

// The preflight first, also when a move is on (it says so: the status)
let s = await step("status");
if (s.error) {
  say("status", s);
  process.exit(1);
}
if (s.next === "preflight") {
  const p = await step("preflight");
  console.log(JSON.stringify(p, null, 2));
  if (!p.ok) {
    console.error("Not moved: see blockers.");
    process.exit(1);
  }
  if (!flags.has("--go")) {
    console.log("Nothing changed. Run again with --go to move.");
    process.exit(0);
  }
} else if (!flags.has("--go")) {
  console.log(JSON.stringify(s, null, 2));
  console.log(`A move is on (next: ${s.next}). --go goes on, --abort stops it (before the switch).`);
  process.exit(0);
}

let refreezes = 0;
for (;;) {
  s = await step("status");
  if (s.error || s.status !== 200) {
    say("status", s);
    await stop(1);
  }
  if (s.done) {
    console.log(`${time()} moved: the company is in the ${s.region} region. The old copies refuse every call; delete them from ${s.deleteOldFrom} with --delete-old.`);
    process.exit(0);
  }
  if (s.next === "abort") {
    console.error("region_moving_at is set without a move in the old object: run --abort.");
    process.exit(1);
  }
  // freeze again: a region near visitors didn't confirm (a few times at most)
  if (s.next === "freeze" && s.hold?.state === "frozen" && ++refreezes > 5) {
    console.error("Regions near visitors still don't confirm they forgot the old copy (status: record.near).");
    await stop(1);
  }
  if (s.next === "wait") {
    console.log(`${time()} waiting ${Math.ceil(s.waitMs / 1000)} s (every isolate sees the move by then)`);
    await sleep(s.waitMs + 1_000);
    continue;
  }
  if (s.next === "drain") {
    const out = await step("drain");
    say("drain", out);
    // (a blocker, or not drained in time: the old object undid the drain)
    if (out.status !== 200 || out.error || (out.blockers && out.blockers.length)) await stop(1);
    if (!out.ready) await sleep(10_000);
    continue;
  }
  const out = await untilDone(s.next);
  if (out.status !== 200 || out.error) {
    console.error(`Stopped at ${s.next}.`);
    await stop(1);
  }
}
