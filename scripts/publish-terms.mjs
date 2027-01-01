// Publishes terms versions from the commit that is live, and only then.
//
//   node ~/.openpolsia/deploy/scripts/publish-terms.mjs 2027-02-01-l 2027-02-01-e [--check]
//
// Before it changes anything, for every version named: this folder is the
// commit ship.sh last put live, the site serves these files' text word for
// word, and the version isn't locked. Then it publishes them in this order
// through scripts/opadmin.sh and compares the hashes. One published already
// with the same texts and date is left alone, so running it again is safe.
// --check: everything but the publishing. Exit 1: stopped, and it says where.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.OPENPOLSIA_URL || "https://openpolsia.com";
/** Where each version's date is, and the note it is published with */
const VERSIONS = {
  "2027-02-01-h": { file: "src/platform/terms-versions.ts", date: /PREFILL_TERMS = \{ id: "2027-02-01-h", effectiveAt: "([^"]+)"/, note: "2027-02-01-f plus the texting form that opens filled in (no notice: opt-in)" },
  "2027-02-01-i": { file: "src/platform/phone-ai-terms.ts", date: /PHONE_AI_TERMS = \{ id: "2027-02-01-i", effectiveAt: "([^"]+)"/, note: "2027-02-01-h plus AI on companies' phones (no notice: opt-in)" },
  "2027-02-01-j": { file: "src/platform/auto-connect-terms.ts", date: /AUTO_CONNECT_TERMS = \{ id: "2027-02-01-j", effectiveAt: "([^"]+)"/, note: "2027-02-01-i plus joining a company through its Claude organisation" },
  "2027-02-01-k": { file: "src/platform/terms-versions.ts", date: /OPEN_CALL_TERMS = \{ id: "2027-02-01-k", effectiveAt: "([^"]+)"/, note: "2027-02-01-j plus RSVPs for the open call (no notice: only who RSVPs)" },
  "2027-02-01-l": { file: "src/platform/terms-versions.ts", date: /SOCIAL_LOOKUP_TERMS = \{ id: "2027-02-01-l", effectiveAt: "([^"]+)"/, note: "2027-02-01-k plus ScrapeCreators, who reads founders' public business pages for us, and no card to take over a company (no notice: looking them up was on the page)" },
  "2027-02-01-e": { file: "src/capabilities/social/x-price.ts", date: /X_CHARGED = \{ from: "([^"]+)"/, note: "2027-02-01-l plus the use of X, paid (no notice: only our own X accounts are connected)" }
};

const stop = (why) => {
  console.error(`STOPPED: ${why}`);
  process.exit(1);
};
const run = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 50e6, stdio: ["ignore", "pipe", "pipe"] });
const admin = (...args) => {
  let out;
  try {
    out = run(join(ROOT, "scripts/opadmin.sh"), args);
  } catch (e) {
    return stop(String(e.stderr || "").trim() || "the admin API didn't answer");
  }
  try {
    return JSON.parse(out);
  } catch {
    return stop("the admin API gave no JSON");
  }
};
const sha = (s) => createHash("sha256").update(s).digest("hex");
const words = (h) => h.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#79;/g, "O").replace(/\s+/g, " ").trim();

const check = process.argv.includes("--check");
const ids = process.argv.slice(2).filter((a) => a !== "--check");
if (!ids.length || ids.some((id) => !VERSIONS[id])) stop(`name one or more of ${Object.keys(VERSIONS).join(", ")}`);

let live = "";
try {
  live = readFileSync(join(homedir(), ".openpolsia/release/live"), "utf8").trim();
} catch {}
const here = run("git", ["rev-parse", "HEAD"]).trim();
if (!live || here !== live) stop(`this folder is at ${here.slice(0, 8)}, live is ${live.slice(0, 8) || "unknown"}: the release didn't go live, or this is another folder`);
if (run("git", ["status", "--porcelain", "--untracked-files=no"]).trim()) stop("files here differ from the live commit");

const now = admin("get", "/admin/api/terms").versions;
if (!Array.isArray(now)) stop("the admin API didn't list the versions");
const todo = [];
for (const id of ids) {
  const v = VERSIONS[id];
  const at = v.date.exec(readFileSync(join(ROOT, v.file), "utf8"))?.[1];
  if (!at || !Number.isFinite(Date.parse(at))) stop(`${id}: no date in ${v.file}`);
  const texts = {};
  for (const page of ["terms", "privacy"]) {
    texts[page] = readFileSync(join(ROOT, `public/${page}-${id}.html`), "utf8");
    const own = words(texts[page]);
    const from = own.indexOf(`Version ${id}, in force from `);
    const to = own.lastIndexOf("jan@wilmake.com");
    if (from < 0 || to < from) stop(`${page} ${id}: can't find its text in the file`);
    // (the address named without an id: what everyone gets now, once it is in force)
    for (const path of [`/${page}/${id}`, ...(Date.parse(at) <= Date.now() ? [`/${page}`] : [])]) {
      const r = await fetch(BASE + path, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (r?.status !== 200) stop(`${BASE}${path} answers ${r?.status ?? "nothing"}: ${id} isn't live`);
      if (!words(await r.text()).includes(own.slice(from, to))) stop(`${BASE}${path} serves another text than this commit's ${id}`);
    }
  }
  const was = now.find((x) => x.id === id);
  const same = was && was.terms_hash === sha(texts.terms) && was.privacy_hash === sha(texts.privacy) && Date.parse(was.effective_at) === Date.parse(at);
  if (!same && was && (was.accepted || was.notified)) stop(`${id} is locked (${was.accepted} accepted, ${was.notified} notified) with another text: it needs a new id`);
  console.log(`ok   ${id}: live, word for word; ${same ? "published already" : was ? "published with another text or date" : "not published yet"}`);
  todo.push({ id, at, texts, note: v.note, same });
}
for (const { id, at, texts, note, same } of todo) {
  if (same) continue;
  if (check) {
    console.log(`     ${id}: would be published, in force from ${at}`);
    continue;
  }
  const { version, error } = admin("post", "/admin/api/terms", JSON.stringify({ id, effectiveAt: at, url: `/terms/${id}`, note, texts }));
  if (!version) stop(`${id} not published: ${error || "no answer"}`);
  if (version.terms_hash !== sha(texts.terms) || version.privacy_hash !== sha(texts.privacy)) stop(`${id} published, but its hashes aren't these files'`);
  console.log(`DONE ${id}: published, in force from ${version.effective_at}, hashes right`);
}
if (check) console.log("Only checked: nothing was published.");
