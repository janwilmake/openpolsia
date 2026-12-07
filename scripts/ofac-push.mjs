#!/usr/bin/env node
// OFAC's SDN list, pushed to OpenPolsia for the ads' sanctions screening
// (src/capabilities/ads/ads-kyc.ts). OFAC's servers refuse Cloudflare's
// connections (525), so Workers can't download it: this script downloads
// it from OFAC's official Sanctions List Service and sends it to the admin
// API, which loads it like a download (too few names, or far fewer than
// last time, keeps the old copy). Run it from a laptop or CI, at least
// weekly (an admin gets a daily "OFAC list stale" email after 7 days).
//
//   node scripts/ofac-push.mjs            # SDN.CSV and ALT.CSV
//   node scripts/ofac-push.mjs --dry-run  # download and count only
//
// The admin token: OPENPOLSIA_ADMIN_TOKEN, else ~/.openpolsia/admin-token
// (scripts/opadmin.sh login; 30 days). OPENPOLSIA_URL overrides the site.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.env.OPENPOLSIA_URL || "https://openpolsia.com";
const OFAC = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
// What each of our sources is, and the smallest size a real file has
const FILES = [
  { source: "ofac", file: "SDN.CSV", minBytes: 1_000_000 },
  { source: "ofac_alt", file: "ALT.CSV", minBytes: 200_000 }
];
const dry = process.argv.includes("--dry-run");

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

async function download(f) {
  // OFAC answers with a redirect to its signed file store
  const res = await fetch(`${OFAC}/${f.file}`, { redirect: "follow", signal: AbortSignal.timeout(180_000), headers: { "user-agent": "openpolsia-ofac-push" } });
  if (!res.ok) throw new Error(`${f.file}: OFAC answered ${res.status}`);
  const text = await res.text();
  if (text.length < f.minBytes) throw new Error(`${f.file}: only ${text.length} bytes (expected ${f.minBytes} or more)`);
  if (/^\s*</.test(text) && !/<sdnList/i.test(text.slice(0, 2000))) throw new Error(`${f.file}: an HTML page, not the list`);
  return text;
}

let failed = false;
const auth = dry ? null : token();
for (const f of FILES) {
  try {
    const text = await download(f);
    if (dry) {
      console.log(`${f.source}: ${f.file} ${text.length} bytes, ${text.split("\n").length} lines (dry run, not pushed)`);
      continue;
    }
    // A bearer token, JSON, no Origin (the admin's write guard)
    const res = await fetch(`${BASE}/admin/api/ads/campaign`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "sanctions-upload", source: f.source, text }),
      signal: AbortSignal.timeout(300_000)
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || out.error) throw new Error(`${f.source}: ${res.status} ${out.error || ""}`);
    const loaded = Object.entries(out.loaded || {}).map(([s, n]) => `${s} ${n} names`).join(", ");
    console.log(`${f.file}: loaded ${loaded}; ${out.screenError ? `screening failed: ${out.screenError}` : `screened ${out.screened?.screened ?? 0}, possible matches ${out.screened?.hits ?? 0}`}`);
  } catch (e) {
    failed = true;
    console.error(String(e?.message || e));
  }
}
process.exit(failed ? 1 : 0);
