// The new release, asked before and after a deploy. Deploys nothing to
// visitors itself.
//
//   node scripts/check-release.mjs before --site <a company's website> --app <an app>
//     Builds, uploads this code as a version with 0% of the traffic, and asks
//     that version for our own page, the dashboard, /mcp, and the website and
//     the app. Then the running version is the only one again, whatever came
//     of it, unless someone else deployed meanwhile: then it changes nothing.
//     Then: npm run deploy.
//   node scripts/check-release.mjs after --site ... --app ...
//     The same of the release that is live now, and that the company's object
//     runs it too and can load the second part: an object never runs a version
//     with 0%, so only this can say it. Take a company that was asleep: no
//     crons, no visitors, its dashboard closed for minutes. One that is awake
//     keeps the old release for a while.
//
// An answer counts only when it says it came from the asked release: we send
// that release's id, and only that release answers to it (x-release,
// src/platform/release-check.ts). Cloudflare sometimes answers with the old
// one, which looks just as good.
// Exit 0: good. 1: the release is broken. 2: couldn't tell (why is said).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Right answers from the asked release that each address must give */
const NEED = 3;

class Broken extends Error {}
class Unclear extends Error {}

/** What to ask, and what a right answer is */
export function questions({ our, site, app }) {
  const page = (r) => r.status === 200;
  // From a company, not a page of ours at its address: that has no object
  const companys = (r) => r.status === 200 && !!r.object;
  return [
    { name: "our own page", url: our + "/", ok: page },
    { name: "the dashboard", url: our + "/dashboard", ok: (r) => [302, 303, 307].includes(r.status) && /sign-in/.test(r.location) },
    { name: "/mcp", url: our + "/mcp", post: "{}", ok: (r) => r.status === 401 },
    { name: "a company's website", url: site, ok: companys, object: true },
    { name: "a company's app", url: app, ok: companys, object: true }
  ];
}

async function ask(q, release, headers) {
  const url = new URL(q.url);
  url.searchParams.set("release-check", Math.random().toString(36).slice(2)); // past every cache
  try {
    const r = await fetch(url, {
      method: q.post ? "POST" : "GET",
      headers: { "x-release-check": release, connection: "close", ...(q.post ? { "content-type": "application/json" } : {}), ...headers },
      body: q.post,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000)
    });
    await r.arrayBuffer();
    return { status: r.status, location: r.headers.get("location") || "", release: r.headers.get("x-release") || "", object: r.headers.get("x-release-object") || "" };
  } catch (e) {
    return { status: 0, location: "", release: "", object: "", error: String(e?.cause?.code || e?.message || e) };
  }
}

/** Asks until each address gave NEED right answers from this release. A wrong
 *  one from it ends the check; so does a 5xx that doesn't say who answered
 *  (code that throws at its top can't say it). Objects: the company's object
 *  must run it too, with its second part. */
export async function checkRelease(release, qs, { headers = {}, objects = false, waitMs = 120_000, pauseMs = 1500, say = console.log } = {}) {
  for (const q of qs) {
    const until = Date.now() + waitMs;
    let good = 0, others = 0, last;
    while (good < NEED) {
      last = await ask(q, release, headers);
      const what = `${q.name}: ${last.status || last.error}`;
      if (last.release === release && q.object && last.status >= 300 && last.status < 400) throw new Unclear(`${what}: it sends visitors on to ${last.location}; give an address that answers itself`);
      if (last.release === release && !q.ok(last)) throw new Broken(`${what} from the new release${q.object && !last.object ? ", and not from a company" : ""}`);
      if (objects && last.object === "broken") throw new Broken(`${q.name}: the company's object runs the new release, but its second part doesn't load`);
      if (!last.release && last.status >= 500) throw new Broken(`${what}, and the answer doesn't say from which release`);
      if (last.release === release && (!objects || !q.object || last.object === "good")) good++;
      else {
        others++;
        if (Date.now() > until) throw new Unclear(last.release === release ? `${q.name}: the company's object still runs another release; was the company asleep?` : `${what}, still not from the new release`);
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
    say(`ok   ${q.name}: ${last.status}, ${NEED} times from the new release${others ? ` (${others} from another don't count)` : ""}`);
  }
}

/** The one version that has all the traffic */
export function runningVersion(status) {
  const live = (status.versions || []).filter((v) => v.percentage > 0);
  if (live.length !== 1) throw new Unclear("the traffic is split between versions now: finish that first");
  return live[0].version_id;
}

/** Is the traffic divided exactly so: { version: percentage }? */
export function dividedSo(status, want) {
  const now = Object.fromEntries((status.versions || []).map((v) => [v.version_id, v.percentage]));
  return Object.keys(now).length === Object.keys(want).length && Object.entries(want).every(([v, p]) => now[v] === p);
}

async function main() {
  const [when, ...rest] = process.argv.slice(2);
  const arg = (name, otherwise) => {
    const i = rest.indexOf("--" + name);
    return i >= 0 ? rest[i + 1] : otherwise;
  };
  const at = (host) => (/^https?:\/\//.test(host) ? host : "https://" + host);
  const site = arg("site"), app = arg("app");
  if (!["before", "after"].includes(when) || !site || !app) {
    console.error("node scripts/check-release.mjs before|after --site <host> --app <host> [--our https://openpolsia.com]");
    process.exit(2);
  }
  const qs = questions({ our: arg("our", "https://openpolsia.com"), site: at(site), app: at(app) });
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const cli = process.env.OP_WRANGLER || join(root, "node_modules/wrangler/wrangler-dist/cli.js");
  const waitMs = Number(process.env.OP_RELEASE_WAIT_MS) || undefined;
  const config = JSON.parse(readFileSync(join(root, "wrangler.json"), "utf8"));
  const worker = config.env.prod.name || config.name + "-prod";
  const wrangler = (...args) => {
    try {
      return execFileSync(process.execPath, [cli, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50e6 }).toString();
    } catch (e) {
      throw new Unclear(`wrangler ${args.slice(0, 2).join(" ")} failed: ${String(e.stdout || "").slice(-600)}${String(e.stderr || "").slice(-1200)}`);
    }
  };
  const status = () => JSON.parse(wrangler("deployments", "status", "--name", worker, "--json"));

  if (when === "after") {
    const now = runningVersion(status());
    console.log(`live now: ${now}`);
    return checkRelease(now, qs, { objects: true, ...(waitMs && { waitMs }) });
  }
  const old = runningVersion(status());
  try {
    execFileSync(process.execPath, [join(root, "scripts/deploy-guard.mjs")], { cwd: root, stdio: "inherit" });
  } catch {
    throw new Broken("this version may not go live now (scripts/deploy-guard.mjs)");
  }
  execFileSync(process.execPath, [join(root, "scripts/build-two-files.mjs")], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  const uploaded = wrangler("versions", "upload", "--config", "dist/wrangler.json", "--env", "prod", "--message", "check before a deploy");
  const id = /Version ID:\s*([0-9a-f-]{36})/.exec(uploaded)?.[1];
  if (!id) throw new Unclear("no version id in wrangler's answer:\n" + uploaded.slice(-800));
  // The build took a minute: never put back what was replaced meanwhile
  if (runningVersion(status()) !== old) throw new Unclear("another release went live during the build: nothing was changed, start again");
  console.log(`live now: ${old}\nnew:      ${id}, at 0%`);
  wrangler("versions", "deploy", `${old}@100%`, `${id}@0%`, "--name", worker, "--yes", "--message", "check before a deploy");
  let found;
  try {
    await checkRelease(id, qs, { headers: { "Cloudflare-Workers-Version-Overrides": `${worker}="${id}"` }, ...(waitMs && { waitMs }) });
  } catch (e) {
    found = e;
  }
  // As it was, but only what this check did: another release that went live
  // meanwhile stays, and then these answers say nothing about what is live
  let ours;
  try {
    ours = dividedSo(status(), { [old]: 100, [id]: 0 });
    if (ours) wrangler("versions", "deploy", `${old}@100%`, "--name", worker, "--yes", "--message", "after the check: as it was");
  } catch (e) {
    throw new Unclear(`${found ? found.message + "\n" : ""}couldn't put it back; the new version may still be there at 0% (no visitor gets it): ${e.message}`);
  }
  if (!ours) throw new Unclear(`${found ? found.message + "\n" : ""}someone else deployed during the check: that was left as it is, check again`);
  if (found) throw found;
}

// (Its questions are also imported by two-files-test.ts)
if (basename(process.argv[1] || "") === "check-release.mjs")
  main().then(
    () => console.log("the new release is good"),
    (e) => {
      console.error((e instanceof Broken ? "BROKEN: " : "couldn't tell: ") + (e?.message || e));
      process.exit(e instanceof Broken ? 1 : 2);
    }
  );
