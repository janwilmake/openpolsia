// Before every deploy (package.json "deploy"): the Artifacts namespaces that
// wrangler.json binds as ARTIFACTS_EU were made in the EU. Artifacts makes a
// missing namespace by itself at its first repo, without a region, and a
// namespace's region can never be changed: so no Worker with the binding goes
// live before the namespace is there and says "eu". Reads only.
//   npx wrangler artifacts namespaces get <name> --json
//
// An urgent release while Cloudflare's API doesn't answer: a namespace that
// said "eu" once is written in PROVEN (a PR, with the day). For that one, no
// answer within a minute, or an error, only warns. Another region, or a
// namespace that isn't there, still stops: then the next repo would make it.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** name: the day it said "eu". Only after you saw that answer yourself. */
export const PROVEN = {};
const TIMEOUT_MS = 60_000;

/** Why no deploy with this answer (status 0: an answer; else, or null, none);
 *  null: it is in the EU. sure: whether it holds for a proven one too. */
export function notEu(name, { status, stdout = "", stderr = "" }) {
  if (status !== 0) {
    // (not "ENOTFOUND": no answer, as in a DNS outage)
    const gone = /(?<![a-z])not[ _]?found|does ?n[o']t exist/i.test(stdout + stderr);
    return { why: gone ? `${name} isn't there` : `${name} couldn't be read${status === null ? ` within ${TIMEOUT_MS / 1000} seconds` : ""}`, sure: gone };
  }
  let ns;
  try {
    ns = JSON.parse(stdout);
  } catch {
    return { why: `the answer about ${name} couldn't be read`, sure: false };
  }
  return ns?.jurisdiction === "eu" ? null : { why: `${name} has jurisdiction ${JSON.stringify(ns?.jurisdiction ?? null)}, not "eu"`, sure: true };
}
/** Does this stop the deploy? */
export const stops = (name, no, proven = PROVEN) => !!no && (no.sure || !Object.hasOwn(proven, name));
export const euNamespaces = (config) => [...new Set([...(config.artifacts ?? []), ...Object.values(config.env ?? {}).flatMap((e) => e.artifacts ?? [])].filter((a) => a.binding === "ARTIFACTS_EU").map((a) => a.namespace))];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const name of euNamespaces(JSON.parse(readFileSync(root + "wrangler.json", "utf8")))) {
    // (killed for good after the timeout: npx passes a softer signal on and waits)
    const answer = spawnSync("npx", ["wrangler", "artifacts", "namespaces", "get", name, "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS, killSignal: "SIGKILL" });
    const no = notEu(name, answer);
    if (!no) {
      console.log(`${name}: in the EU`);
      continue;
    }
    // (the API's error, for the log: ship.sh tries a sign-in error once more)
    console.error(answer.stdout || "", answer.stderr || "");
    if (stops(name, no)) {
      console.error(`Not deployed: ${no.why}.\nNever made: make it first, once: cf artifacts namespaces create --namespace ${name} --jurisdiction eu (research/eu-region.md, "Git repos"). Made and proven, and Cloudflare only doesn't answer: PROVEN in scripts/artifacts-eu.mjs.`);
      process.exit(1);
    }
    console.warn(`Warning: ${no.why}. It said "eu" on ${PROVEN[name]} and that can't change, so the deploy goes on.`);
  }
}
