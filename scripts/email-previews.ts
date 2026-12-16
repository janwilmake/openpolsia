// Not a check: a page with every email of ours, both brands, light and dark.
//   OP_EMAIL_CAPTURE=<folder> node scripts/check.mjs <set>   (each set that sends email: the mails its tests send are kept there)
//   OP_EMAIL_CAPTURE=<folder> OP_EMAIL_PREVIEWS=<folder> node scripts/check.mjs email-previews
// The names and numbers are the tests'. One brand's email is shown in the
// other's words too. The footer is as on mail to an account of the BV.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_BRANDS, BRANDS, siteHostsOf, type Brand } from "../src/platform/brand";
import { finishEmail } from "../src/platform/email-layout";
import { escapeHtml } from "../src/platform/types";
import { addressProblem } from "./email-addresses";
import type { PlatformEmail } from "../src/capabilities/email/mail";

const from = process.env.OP_EMAIL_CAPTURE, to = process.env.OP_EMAIL_PREVIEWS;
if (!from || !to) throw new Error("Set OP_EMAIL_CAPTURE and OP_EMAIL_PREVIEWS");
(globalThis as any).__workersEnv = Object.assign((globalThis as any).__workersEnv ?? {}, { BV_FROM: "2026-12-16T00:00:00Z", DB: { prepare: () => ({ bind: () => ({ first: async () => ({ at: "2026-12-17T00:00:00Z" }) }) }) } });

/** A text in this brand's words, whichever it was in */
function inBrand(s: string, b: Brand): string {
  for (const o of ALL_BRANDS) {
    for (const h of siteHostsOf(o)) s = s.replaceAll(h, b.siteDomain);
    s = s.replaceAll(o.appsDomain, b.appsDomain).replaceAll(o.name, b.name);
  }
  // (one name for every brand: brand.ts)
  return s.replaceAll(`fallback.${b.siteDomain}`, "fallback.openpolsia.com");
}

type Kept = { key?: string; test: string; mail: PlatformEmail };
/** Which email it is: its subject without the names, numbers and dates in
 *  it, and for some its key too (one subject, several texts) */
function kindOf(k: Kept): string {
  const key = (k.key ?? "").match(/^(?:usage-(?:payer-)?(?:warn|reached(?:-empty|-cap)?)|domain-renew-[a-z]+|payer-[a-z-]+|stripe-evt|company-deleted|account-deleted)/)?.[0] ?? "";
  return `${key} ${inBrand(k.mail.subject, BRANDS.openpolsia)
    .replace(/^[A-Z][\w &]*: (?=[a-z])(?<!(?:update|chat|needed|declined|low|Reminder|Confirm|Receipt|link): )/, "")
    .replace(/^(Confirmed in the chat)( \(being confirmed\))?/, "$1")
    .replace(/(invited you to|payments for|Connect|Take over|payment for|Hand|from|at|pays? for|pay for) .*?(?= (?:over|to your|failed|now|again)\b|\?|$)/g, "$1")
    .replace(/^.*(?= invited you| invites you| is .*'s now| was deleted)/, "")
    .replace(/^Sign in to (?!OpenPolsia).*/, "Sign in to join")
    .replace(/"[^"]*"|\(.*\)|: .*$|\S*[@.\d€$]\S*|\bis \S+'s now|^.*'s (?=apps)/g, "")
    .toLowerCase().replace(/[^\p{L}' ]/gu, "").trim()}`;
}
/** The tests' attacks and tries make poor samples */
const ugly = (m: PlatformEmail) => /evil|<\w|instructions|secret-|new rule|\(being/i.test(m.subject + m.text) || /(\b.+\b)(?: \1){2}/.test(m.subject);
/** A test's own try of the sender, no email of ours */
const isTry = (m: PlatformEmail) => m.text.length < 25 || ["s", "S", "Sign in", "OpenPolsia: done"].includes(m.subject);

const kinds = new Map<string, Kept>();
for (const f of readdirSync(from).filter((f) => f.endsWith(".json")).sort()) {
  const k = JSON.parse(readFileSync(join(from, f), "utf8")) as Kept;
  const id = kindOf(k), had = kinds.get(id);
  // (always the same one: not ugly, the longest, then the first by its text)
  const better = (a: PlatformEmail, b: PlatformEmail) => (+ugly(b) - +ugly(a) || a.text.length - b.text.length || (a.text < b.text ? 1 : -1)) > 0;
  if (!isTry(k.mail) && (!had || better(k.mail, had.mail))) kinds.set(id, k);
}

for (const [id, k] of kinds) if (/evil|secret-/i.test(k.mail.subject)) kinds.delete(id), console.log(`left out, only attacks of it in the tests: ${k.mail.subject.slice(0, 60)}`);

const LIGHT = "not all", DARK = "all";
const scheme = (html: string, on: string) => html.replace("@media (prefers-color-scheme:dark)", `@media ${on}`);
mkdirSync(to, { recursive: true });
const list = [...kinds].sort(([a], [b]) => (a < b ? -1 : 1));
const cards: string[] = [];
for (const [i, [, k]] of list.entries()) {
  const id = String(i + 1).padStart(3, "0");
  const views: string[] = [];
  let subject = "";
  for (const brand of [BRANDS.firmkit, BRANDS.openpolsia]) {
    const text = inBrand(k.mail.text, brand);
    const look = k.mail.look && { ...k.mail.look, links: k.mail.look.links?.map((l) => ({ ...l, url: inBrand(l.url, brand) })), button: k.mail.look.button && { ...k.mail.look.button, url: inBrand(k.mail.look.button.url, brand) } };
    const html = await finishEmail({ brand, to: "x@example.com", text, html: k.mail.html && inBrand(k.mail.html, brand), look, personal: k.mail.personal });
    const problem = addressProblem(inBrand(k.mail.subject, brand), html);
    if (problem) (process.exitCode = 1), console.log(`FAIL ${problem}`);
    if (brand === BRANDS.firmkit) subject = inBrand(k.mail.subject, brand);
    for (const [name, on] of [["light", LIGHT], ["dark", DARK]]) {
      const file = `${id}-${brand.id}-${name}.html`;
      const letter = `<!doctype html><meta charset="utf-8"><body style="margin:0;padding:20px;${on === DARK ? "color-scheme:dark;background:#161614;color:#ecebe5" : "color-scheme:light;background:#fff;color:#000"}">${html}`;
      writeFileSync(join(to, file), k.mail.personal ? letter : scheme(html, on));
      views.push(`<iframe data-v="${brand.id}-${name}" loading="lazy" src="${file}" title="${escapeHtml(subject)}, ${brand.name}, ${name}"></iframe>`);
    }
  }
  cards.push(`<section id="e${id}"><h2>${escapeHtml(subject)}${k.mail.personal ? " <small>plain letter from Jan</small>" : ""}</h2><div class="v">${views.join("")}</div></section>`);
}
writeFileSync(
  join(to, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email previews</title>
<style>body{font:15px/1.5 -apple-system,sans-serif;margin:0 auto;max-width:1340px;padding:20px;background:#eceae4;color:#14130f}h1{font-size:22px;margin:0}h2{font-size:15px;margin:34px 0 8px}small{font-weight:400;color:#6b6a62}
nav{position:sticky;top:0;background:#eceae4;padding:10px 0;display:flex;gap:16px;z-index:1}.v{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px}iframe{width:100%;height:460px;border:1px solid #cfccc2;border-radius:8px;background:#fff}
body:not(:has(#fk:checked)) [data-v^=firmkit],body:not(:has(#op:checked)) [data-v^=openpolsia],body:not(:has(#li:checked)) [data-v$=light],body:not(:has(#da:checked)) [data-v$=dark]{display:none}</style>
<h1>Email previews: ${list.length} emails</h1><nav><label><input type="checkbox" id="fk" checked> Firmkit</label><label><input type="checkbox" id="op"> OpenPolsia</label><label><input type="checkbox" id="li" checked> Light</label><label><input type="checkbox" id="da" checked> Dark</label></nav>
<p>The names and numbers are from our tests. The footer is as on mail to an account of Wilmake B.V.</p>
${cards.join("\n")}</html>`
);
console.log(`${list.length} emails: ${join(to, "index.html")}`);
for (const [id, k] of list) console.log(`${k.mail.personal ? "letter " : "       "}${id}  |  ${k.mail.subject}`);
