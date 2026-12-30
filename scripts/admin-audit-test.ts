// Every admin route writes admin_audit (node scripts/check.mjs admin): a
// check on the source of src/platform/admin.ts, so a new route can't forget
// it. After the actor is known, each route (a top-level `if` in
// handleAdmin that returns) must call audit(env, actor, request...) before
// it answers; the routes on one company (/admin/api/company/<id>, the
// context pass's material) must also write the company's own activity
// (companyAdminAudit). The admin handlers in other files are only reached
// through admin.ts (behind those audited routes), and nothing else reads
// an admin token.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const src = readFileSync(join(ROOT, "src/platform/admin.ts"), "utf8");
const lines = src.split("\n");

const start = lines.findIndex((l) => l.includes("const actor = await getActor(request, env, auth);"));
assert.ok(start > 0, "handleAdmin resolves the actor");
const end = lines.findIndex((l, i) => i > start && l === "}");
assert.ok(end > start, "handleAdmin ends");

/** Guards before any route: no data, no audit needed */
const GUARDS = [/^ {2}if \(actor === "needs-passkey"\)/, /^ {2}if \(!actor\) return/];

interface Block { line: number; text: string }
const blocks: Block[] = [];
for (let i = start + 1; i < end; i++) {
  const l = lines[i];
  if (!/^ {2}if \(/.test(l)) continue;
  if (GUARDS.some((g) => g.test(l))) continue;
  if (/\)\s*return\b/.test(l) && !l.trimEnd().endsWith("{")) {
    blocks.push({ line: i + 1, text: l });
    continue;
  }
  let j = i + 1;
  while (j < end && lines[j] !== "  }") j++;
  blocks.push({ line: i + 1, text: lines.slice(i, j + 1).join("\n") });
  i = j;
}
assert.ok(blocks.length > 40, `found the routes (${blocks.length})`);

let failed = 0;
for (const b of blocks) {
  if (!/\breturn\b/.test(b.text)) continue;
  // The audit comes before the first answer of the route (its own branches
  // may each have one: the wallet's GET and POST)
  // (a refusal before it, an error answer that read nothing, is fine)
  const firstReturn = b.text.search(/\breturn\b(?! json\(\{ error: )/);
  const firstAudit = b.text.search(/\bawait audit\(env, actor, request\b/);
  const branches = b.text.split(/\n {4}if \(/);
  const eachBranch = branches.length > 1 && branches.slice(1).every((x) => !/\breturn\b/.test(x) || /\bawait audit\(env, actor, request\b/.test(x) || /^[^\n]*\)\s*return (notFound|json\(\{ error)/.test(x));
  const ok = (firstAudit >= 0 && firstAudit < firstReturn) || eachBranch;
  if (!ok) {
    failed++;
    console.error(`  admin.ts:${b.line} answers without audit(env, actor, request...): ${b.text.split("\n")[0].trim()}`);
  }
}
assert.equal(failed, 0, `${failed} admin route(s) without an admin_audit row`);
console.log(`  ok: ${blocks.length} admin routes, each writes admin_audit before it answers`);

// One company's data: also the company's own activity
const company = blocks.find((b) => b.text.includes("path.match(/^\\/admin\\/api\\/company\\/"))
  ?? (() => {
    const i = lines.findIndex((l) => l.includes("const m = path.match(/^\\/admin\\/api\\/company\\/"));
    let j = i + 1;
    while (j < end && lines[j] !== "  }") j++;
    return { line: i + 1, text: lines.slice(i, j + 1).join("\n") };
  })();
assert.ok(/await audit\(env, actor, request, company\.id(, move)?\)/.test(company.text), "/admin/api/company/<id>: admin_audit with the company");
assert.ok(/await companyAdminAudit\(env, actor, company, request, /.test(company.text), "/admin/api/company/<id>: the company's own activity");
// ...after it ran (its routes inside one closure), nothing for a refusal
assert.ok(/const res = await \(async \(\): Promise<Response> => \{/.test(company.text) && /\}\)\(\);\n {4}if \(ran\(res\)\) await companyAdminAudit\(env, actor, company, request, companyPart\(sub, url\)[^\n]*, dryRun\);\n {4}return res;/.test(company.text), "... after the call ran, a dry run as a view");
// The other calls on one company: ads, an app's users' domains, domains, the file index
for (const [name, start] of [
  ["ads", 'if (path === "/admin/api/ads" || path.startsWith("/admin/api/ads/")) {'],
  ["app users' domains", 'if (path === "/admin/api/app-user-domains" || path === "/admin/api/app-user-domains/off") {'],
  ["orders", 'if (path === "/admin/api/orders/close" && method === "POST") {'],
  ["domains", 'if (path.startsWith("/admin/api/domains/")) {'],
  ["file index", 'if (path === "/admin/api/file-total/reconcile" && method === "POST") {'],
  ["Git repos to the EU", 'if (path === "/admin/api/repos-eu" && method === "POST") {']
] as const) {
  const b = blocks.find((x) => x.text.startsWith(`  ${start}`));
  assert.ok(b, `${name}: its route`);
  assert.ok(/await audit\(env, actor, request, (target\?\.id \?\? null|company)[,)]/.test(b!.text), `${name}: admin_audit with the company`);
  assert.ok(/await companyAdminAudit\(env, actor, (target|row), request, /.test(b!.text), `${name}: the company's activity`);
  assert.ok(b!.text.indexOf("companyAdminAudit(") > b!.text.search(/const res = /), `${name}: after the call ran`);
}
const pass = src.slice(src.indexOf("const passMatch = path.match("), src.indexOf("// The waiting list"));
assert.ok(/await audit\(env, actor, request, found\.company\.id\)/.test(pass) && /companyAdminAudit\(env, actor, c, request, /.test(pass), "the context pass's material: admin_audit and the company's activity");
console.log("  ok: one company's data also goes in that company's activity");

// The admin handlers elsewhere are only reached through admin.ts
const grep = (pattern: string) =>
  {
    try {
      return execFileSync("git", ["grep", "-l", "-E", pattern, "--", "src"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    } catch (e) {
      if ((e as { status?: number }).status === 1) return []; // no match
      throw e;
    }
  };
for (const h of ["handleAdsAdmin", "handleDomainsAdmin", "handleNoticesAdmin", "handleAppUserDomainsAdmin", "handleAdmin"]) {
  const callers = grep(`${h}\\(`).filter((f) => !/(ads-admin|domain-admin|notices|app-user-domains)\.ts$/.test(f));
  const allowed = h === "handleAdmin" ? ["src/platform/admin.ts", "src/worker.ts"] : ["src/platform/admin.ts"];
  assert.deepEqual(callers.filter((f) => !allowed.includes(f)), [], `${h} is only called from ${allowed.join(" or ")}`);
}
// (retention-list.ts only names the table: why the daily prune leaves it)
assert.deepEqual(grep("admin_token").filter((f) => f !== "src/platform/admin.ts" && f !== "src/platform/retention-list.ts"), [], "only admin.ts reads admin tokens");
console.log("  ok: the other admin handlers only behind admin.ts; only admin.ts reads an admin token");
