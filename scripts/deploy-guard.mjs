// Refuses to put a version live that can't handle what is live already.
//
//   node scripts/deploy-guard.mjs         this folder's code (npm run deploy
//                                         and check-release.mjs before run it)
//   node scripts/deploy-guard.mjs <ref>   the code of a commit of this repo
//
// One rule now: code from before phone-region.ts doesn't know Twilio's Ireland
// region. With a number there it refuses that number's calls (403) and doesn't
// see them running, so no limit ends one. So: no such code while a number is
// there or on its way (research/phone.md, "Going back to an older version").
//
// An older commit has no guard of its own: run this one with its ref, from a
// checkout that has it. A version put back in Cloudflare's dashboard passes
// no check at all.
// Exit 0: go on. 1: refused. Production's database is only asked for code
// that doesn't know Ireland; when it doesn't answer, that is a refusal too.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.OP_GUARD_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWS = "src/capabilities/phone/phone-region.ts";
const ref = process.argv[2];

function knows() {
  if (!ref) return existsSync(join(root, KNOWS));
  const git = (...a) => execFileSync("git", a, { cwd: root, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git("rev-parse", "--verify", "--quiet", ref + "^{commit}"); // (throws: no such commit)
  return git("ls-tree", "--name-only", ref, "--", KNOWS).trim() !== "";
}

function numbersThere() {
  const config = JSON.parse(readFileSync(join(root, "wrangler.json"), "utf8"));
  const db = config.env.prod.d1_databases.find((d) => d.binding === "DB").database_name;
  const cli = process.env.OP_WRANGLER || join(root, "node_modules/wrangler/wrangler-dist/cli.js");
  const sql = "SELECT COUNT(*) AS n FROM phone_number WHERE released_at IS NULL AND (voice_region IS NOT NULL OR text_region IS NOT NULL OR region_due IS NOT NULL)";
  try {
    const out = execFileSync(process.execPath, [cli, "d1", "execute", db, "--env", "prod", "--remote", "--json", "--command", sql], { cwd: root, stdio: ["ignore", "pipe", "pipe"] }).toString();
    const n = JSON.parse(out.slice(out.indexOf("[")))[0]?.results?.[0]?.n;
    if (typeof n !== "number") throw new Error("no count in the answer");
    return n;
  } catch (e) {
    const why = `${e.stdout || ""}${e.stderr || ""}${e.message || e}`;
    if (/no such column/i.test(why)) return 0; // before migration 0219
    throw new Error("the database couldn't be asked: " + why.slice(-600));
  }
}

try {
  if (!knows()) {
    const n = numbersThere();
    if (n) throw new Error(`${n} phone number(s) are in Twilio's Ireland region, or on their way, and this version doesn't know that region: their calls would be refused and no limit would see them. Bring them back first: research/phone.md, "Going back to an older version".`);
  }
} catch (e) {
  console.error("REFUSED: " + (e?.message || e));
  process.exit(1);
}
