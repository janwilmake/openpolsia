// Before every deploy (package.json "deploy"): the Artifacts namespaces that
// wrangler.json binds as ARTIFACTS_EU were made in the EU. Artifacts makes a
// missing namespace by itself at its first repo, without a region, and a
// namespace's region can never be changed: so no Worker with the binding goes
// live before the namespace is there and says "eu". Reads only.
//   npx wrangler artifacts namespaces get <name> --json
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Why this answer isn't a namespace in the EU; null: it is */
export function notEu(name, answer) {
  let ns;
  try {
    ns = JSON.parse(answer);
  } catch {
    return `the answer about ${name} couldn't be read`;
  }
  return ns?.jurisdiction === "eu" ? null : `${name} has jurisdiction ${JSON.stringify(ns?.jurisdiction ?? null)}, not "eu"`;
}
export const euNamespaces = (config) => [...new Set([...(config.artifacts ?? []), ...Object.values(config.env ?? {}).flatMap((e) => e.artifacts ?? [])].filter((a) => a.binding === "ARTIFACTS_EU").map((a) => a.namespace))];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const names = euNamespaces(JSON.parse(readFileSync(root + "wrangler.json", "utf8")));
  for (const name of names) {
    let why;
    try {
      why = notEu(name, execFileSync("npx", ["wrangler", "artifacts", "namespaces", "get", name, "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
    } catch (e) {
      // (the API's error, for the log: ship.sh tries a sign-in error once more)
      console.error(String(e.stdout || ""));
      why = `${name} isn't there or couldn't be read`;
    }
    if (why) {
      console.error(`Not deployed: ${why}.\nMake it first, once: cf artifacts namespaces create --namespace ${name} --jurisdiction eu (research/eu-region.md, "Git repos").`);
      process.exit(1);
    }
    console.log(`${name}: in the EU`);
  }
}
