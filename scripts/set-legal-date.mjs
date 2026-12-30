// The release day of the terms and privacy version 2027-02-01-j, /dpa and
// /security, in every place that says it:
//
//   node scripts/set-legal-date.mjs 2026-12-30T10:00:00Z [--check]
//
// The time is in UTC, and so is the day on the pages. It changes files only,
// and none when the version is locked already (someone accepted it or was
// notified of it: its text can't change, so a new date needs a new id). It
// asks that through scripts/opadmin.sh; no answer: nothing changed either.
// --check: everything but the writing.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ID = "2027-02-01-j";
const stop = (why) => {
  console.error(`${why}; nothing changed`);
  process.exit(1);
};
const check = process.argv.includes("--check");
const at = process.argv.slice(2).find((a) => a !== "--check") ?? "";
// (30 February parses as 2 March: the time has to come back as it was given)
const time = Date.parse(at);
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at) || !Number.isFinite(time) || new Date(time).toISOString() !== at.replace("Z", ".000Z")) stop("Give a time in UTC that exists, like 2026-12-30T10:00:00Z");

let versions;
try {
  // (OPADMIN: another script to ask, for the tests)
  versions = JSON.parse(execFileSync(process.env.OPADMIN || join(ROOT, "scripts/opadmin.sh"), ["get", "/admin/api/terms"], { cwd: ROOT, encoding: "utf8", maxBuffer: 50e6, stdio: ["ignore", "pipe", "pipe"] })).versions;
} catch {}
if (!Array.isArray(versions)) stop("The admin API didn't list the versions (scripts/opadmin.sh login?), so whether this one is locked isn't known");
const was = versions.find((v) => v.id === ID);
if (was && (was.accepted || was.notified)) stop(`${ID} is locked (${was.accepted} accepted, ${was.notified} notified): a new date needs a new id`);

const day = new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const PLACES = [
  ["src/platform/auto-connect-terms.ts", /(effectiveAt: ")[^"]+/, at],
  ["public/terms-2027-02-01-j.html", /(Version 2027-02-01-j, in force from )[^.<]+/, day],
  ["public/privacy-2027-02-01-j.html", /(Version 2027-02-01-j, in force from )[^.<]+/, day],
  ["public/terms-2027-02-01-j.html", /(Last changed: )[^<]+/, day],
  ["public/privacy-2027-02-01-j.html", /(Last changed: )[^<]+/, day],
  ["public/dpa.html", /(Last updated: )[^<]+/, day],
  ["public/security.html", /(Last updated: )[^<]+/, day],
  // The day the owner's yes counts from (migration 0223)
  ["public/dpa.html", /(switch on before )\d+ \w+ \d{4}/, day],
  ["public/dpa.html", /(company that existed before )\d+ \w+ \d{4}/, day],
  ["public/security.html", /(company that existed before )\d+ \w+ \d{4}/, day]
];
const texts = new Map();
for (const [file, where, value] of PLACES) {
  const old = texts.get(file) ?? readFileSync(join(ROOT, file), "utf8");
  if (!where.test(old)) stop(`${file}: no date found`);
  texts.set(file, old.replace(where, (_, before) => before + value));
}
if (!check) for (const [file, text] of texts) writeFileSync(join(ROOT, file), text);
for (const [file, , value] of PLACES) console.log(`${file}: ${value}`);
