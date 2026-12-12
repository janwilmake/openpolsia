// The new release, asked before and after a deploy. Deploys nothing to
// visitors itself.
//
//   node scripts/check-release.mjs before --site <a company's website> --app <an app>
//     Builds, uploads this code as a version with 0% of the traffic, and asks
//     that version for our own page, the dashboard, /mcp, and the website and
//     the app. Then the running version is the only one again, whatever came
//     of it. Then: npm run deploy.
//   node scripts/check-release.mjs after --site ... --app ...
//     The same of the release that is live now, and that the company's object
//     runs it too: an object never runs a version with 0%, so only this can
//     say it. Take a company that was asleep: no crons, no visitors, its
//     dashboard closed for minutes. One that is awake keeps the old release
//     for a while.
//
// An answer counts only when it says it came from the asked release
// (x-release, src/platform/release-check.ts): Cloudflare sometimes answers
// with the old one, which looks just as good.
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
  return [
    { name: "our own page", url: our + "/", ok: page },
    { name: "the dashboard", url: our + "/dashboard", ok: (r) => [302, 303, 307].includes(r.status) && /sign-in/.test(r.location) },
    { name: "/mcp", url: our + "/mcp", post: "{}", ok: (r) => r.status === 401 },
    { name: "a company's website", url: site, ok: page, object: true },
    { name: "a company's app", url: app, ok: (r) => r.status < 400, object: true }
  ];
}

async function ask(q, headers) {
  const url = new URL(q.url);
  url.searchParams.set("release-check", Math.random().toString(36).slice(2)); // past every cache
  try {
    const r = await fetch(url, {
      method: q.post ? "POST" : "GET",
      headers: { "x-release-check": "1", connection: "close", ...(q.post ? { "content-type": "application/json" } : {}), ...headers },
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
 *  (code that throws at its top can't say it). Objects: also the company's
 *  object must say it. */
export async function checkRelease(release, qs, { headers = {}, objects = false, waitMs = 120_000, pauseMs = 1500, say = console.log } = {}) {
  for (const q of qs) {
    const until = Date.now() + waitMs;
    let good = 0, others = 0, last;
    while (good < NEED) {
      last = await ask(q, headers);
      const what = `${q.name}: ${last.status || last.error}`;
      if (last.release === release && !q.ok(last)) throw new Broken(`${what} from the new release`);
      if (!last.release && last.status >= 500) throw new Broken(`${what}, and the answer doesn't say from which release`);
      if (last.release === release && (!objects || !q.object || last.object === release)) good++;
      else {
        others++;
        if (Date.now() > until) throw new Unclear(last.release === release ? `${q.name}: the company's object still runs another release (${last.object}); was the company asleep?` : `${what}, still not from the new release but from ${last.release || "one that doesn't say"}`);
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
  const running = () => runningVersion(JSON.parse(wrangler("deployments", "status", "--name", worker, "--json")));

  if (when === "after") {
    const now = running();
    console.log(`live now: ${now}`);
    return checkRelease(now, qs, { objects: true, ...(waitMs && { waitMs }) });
  }
  const old = running();
  execFileSync(process.execPath, [join(root, "scripts/build-two-files.mjs")], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
  const uploaded = wrangler("versions", "upload", "--config", "dist/wrangler.json", "--env", "prod", "--message", "check before a deploy");
  const id = /Version ID:\s*([0-9a-f-]{36})/.exec(uploaded)?.[1];
  if (!id) throw new Unclear("no version id in wrangler's answer:\n" + uploaded.slice(-800));
  console.log(`live now: ${old}\nnew:      ${id}, at 0%`);
  try {
    wrangler("versions", "deploy", `${old}@100%`, `${id}@0%`, "--name", worker, "--yes", "--message", "check before a deploy");
    await checkRelease(id, qs, { headers: { "Cloudflare-Workers-Version-Overrides": `${worker}="${id}"` }, ...(waitMs && { waitMs }) });
  } finally {
    try {
      wrangler("versions", "deploy", `${old}@100%`, "--name", worker, "--yes", "--message", "after the check: as it was");
    } catch (e) {
      console.error(`the new version is still there at 0% (no visitor gets it): ${e.message}`);
    }
  }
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
