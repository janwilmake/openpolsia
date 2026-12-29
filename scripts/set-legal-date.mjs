// The release day of the terms and privacy version 2027-02-01-j, /dpa and
// /security, in every place that says it:
//
//   node scripts/set-legal-date.mjs 2026-12-30T10:00:00Z
//
// The time is in UTC, and so is the day on the pages. It changes files only.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv[2] ?? "";
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(at) || !Number.isFinite(Date.parse(at))) {
  console.error("Give the time in UTC, like 2026-12-30T10:00:00Z");
  process.exit(1);
}
const day = new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const PLACES = [
  ["src/platform/auto-connect-terms.ts", /(effectiveAt: ")[^"]+/, at],
  ["public/terms-2027-02-01-j.html", /(Version 2027-02-01-j, in force from )[^.<]+/, day],
  ["public/privacy-2027-02-01-j.html", /(Version 2027-02-01-j, in force from )[^.<]+/, day],
  ["public/dpa.html", /(Last updated: )[^<]+/, day],
  ["public/security.html", /(Last updated: )[^<]+/, day]
];
const texts = PLACES.map(([file, where, value]) => {
  const old = readFileSync(join(ROOT, file), "utf8");
  if (!where.test(old)) {
    console.error(`${file}: no date found; nothing changed`);
    process.exit(1);
  }
  return [file, old.replace(where, (_, before) => before + value), value];
});
for (const [file, text, value] of texts) {
  writeFileSync(join(ROOT, file), text);
  console.log(`${file}: ${value}`);
}
