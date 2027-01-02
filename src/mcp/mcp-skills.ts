// Skills over MCP (MCP only, step 5: research/mcp-only.md). The company
// AI's know-how and voice, as skills the founder's own Claude loads from
// this server: start-my-business, weekly-review, grow, answer-email,
// launch, add-booking, add-meetings, add-phone, add-support, bookkeeping, run-ads, setup-routines, client-work, compliance-pack, mobile-app, edit-video (at /mcp/latest only: unreleased.ts). Each is a folder skills/<name>/ in the repo
// (SKILL.md with YAML frontmatter, plus supporting files), bundled into
// the worker as text (wrangler.json "rules"; md.d.ts).
//
// The protocol is the Skills extension, io.modelcontextprotocol/skills
// (SEP-2640; spec: https://github.com/modelcontextprotocol/ext-skills,
// specification/beta/skills.mdx), written by hand (the MCP SDK has none):
// - the server declares capabilities.extensions["io.modelcontextprotocol/skills"]
//   = {} (no directoryRead) and the resources capability (mcp.ts);
// - skills/list: every skill's entry, one page; skills/get {uri}: one entry,
//   -32602 for a URI that isn't a skill's SKILL.md. An entry is {uri,
//   frontmatter (the YAML as JSON, verbatim), resources: [{uri, digest
//   "sha256:<hex of the raw bytes>", size (bytes)}]} listing every file,
//   SKILL.md included; with ttlMs and cacheScope "public" (the same for
//   everyone);
// - each file is a resource skill://<name>/<path>, read with resources/read
//   (mcp.ts dispatches skill:// URIs here); resources/list names them too.
// Claude Code shows them in its / menu as <server>:<skill> (v2.1.331+, on
// protocol revision 2026-07-28; scanned connectors: 100 KB a file, 400 KB
// a skill). The checks keep every skill far under that.
import { sha256Hex } from "../platform/encode";
import { DEFAULT_BRAND, brandText, type Brand } from "../platform/brand";
import { editionsOf, type Editions } from "./editions";
import { SKILL_NAMES, type SkillName } from "./mcp-stage";
import { SIGNUP_WORKER_TEMPLATE } from "../capabilities/hosting/signup-template";
import startSkill from "../../skills/start-my-business/SKILL.md";
import startSignupForm from "../../skills/start-my-business/signup-form.md";
import startAiInApps from "../../skills/start-my-business/ai-in-apps.md";
import startScreenshotsAndPdfs from "../../skills/start-my-business/screenshots-and-pdfs.md";
import startGooglePlaces from "../../skills/start-my-business/google-places.md";
import startSpeed from "../../skills/start-my-business/speed.md";
import startLargeUploads from "../../skills/start-my-business/large-uploads.md";
import startBrandKit from "../../skills/start-my-business/brand-kit.md";
import startLandingPage from "../../skills/start-my-business/landing-page.md";
import startCustomerLogin from "../../skills/start-my-business/customer-login.md";
import startForSomeoneElse from "../../skills/start-my-business/for-someone-else.md";
import startApps from "../../skills/start-my-business/apps.md";
import startDomainsAndEmail from "../../skills/start-my-business/domains-and-email.md";
import startAccountAndTeam from "../../skills/start-my-business/account-and-team.md";
import startMoveCompany from "../../skills/start-my-business/move-company.md";
import weeklySkill from "../../skills/weekly-review/SKILL.md";
import growSkill from "../../skills/grow/SKILL.md";
import growList from "../../skills/grow/list.md";
import growShortLinks from "../../skills/grow/short-links.md";
import growSurvey from "../../skills/grow/survey.md";
import growWaitlist from "../../skills/grow/waitlist.md";
import growCustomers from "../../skills/grow/customers.md";
import growCustomersApp from "../../skills/grow/customers-app.md";
import growPipeline from "../../skills/grow/pipeline.md";
import growPipelineApp from "../../skills/grow/pipeline-app.md";
import growPipelineViews from "../../skills/grow/pipeline-views.md";
import growPipelineApi from "../../skills/grow/pipeline-api.md";
import growSocial from "../../skills/grow/social.md";
import emailSkill from "../../skills/answer-email/SKILL.md";
import launchSkill from "../../skills/launch/SKILL.md";
import launchPayments from "../../skills/launch/payments.md";
import launchInvoices from "../../skills/launch/invoices.md";
import launchLegal from "../../skills/launch/legal.md";
import launchDay from "../../skills/launch/launch-day.md";
import launchLocalOrders from "../../skills/launch/local-orders.md";
import launchDownloads from "../../skills/launch/downloads.md";
import launchShop from "../../skills/launch/shop.md";
import launchShopApp from "../../skills/launch/shop-app.md";
import bookingSkill from "../../skills/add-booking/SKILL.md";
import bookingTemplate from "../../skills/add-booking/template.md";
import bookingServer from "../../skills/add-booking/template-server.md";
import bookingCalendar from "../../skills/add-booking/template-calendar.md";
import bookingLib from "../../skills/add-booking/template-lib.md";
import meetingsSkill from "../../skills/add-meetings/SKILL.md";
import meetingsTemplate from "../../skills/add-meetings/template.md";
import meetingsServer from "../../skills/add-meetings/template-server.md";
import phoneSkill from "../../skills/add-phone/SKILL.md";
import phoneTemplate from "../../skills/add-phone/template.md";
import phoneLog from "../../skills/add-phone/template-log.md";
import phoneRecordings from "../../skills/add-phone/template-recordings.md";
import phoneTexts from "../../skills/add-phone/template-texts.md";
import phoneAi from "../../skills/add-phone/ai.md";
import phoneAiApp from "../../skills/add-phone/template-ai.md";
import phoneBrowser from "../../skills/add-phone/template-browser.md";
import phoneBrowserPage from "../../skills/add-phone/template-browser-page.md";
import supportSkill from "../../skills/add-support/SKILL.md";
import supportTemplate from "../../skills/add-support/template.md";
import booksSkill from "../../skills/bookkeeping/SKILL.md";
import booksTemplate from "../../skills/bookkeeping/template.md";
import booksTemplateApp from "../../skills/bookkeeping/template-app.md";
import adsSkill from "../../skills/run-ads/SKILL.md";
import adsCreatives from "../../skills/run-ads/creatives.md";
import routinesSkill from "../../skills/setup-routines/SKILL.md";
import routinesClients from "../../skills/setup-routines/clients.md";
import clientSkill from "../../skills/client-work/SKILL.md";
import clientLib from "../../skills/client-work/lib.md";
import clientCms from "../../skills/client-work/cms.md";
import clientReview from "../../skills/client-work/review.md";
import clientProposal from "../../skills/client-work/proposal.md";
import clientMonthly from "../../skills/client-work/monthly.md";
import clientPortal from "../../skills/client-work/portal.md";
import complianceSkill from "../../skills/compliance-pack/SKILL.md";
import complianceTemplates from "../../skills/compliance-pack/templates.md";
import mobileSkill from "../../skills/mobile-app/SKILL.md";
import mobileInstallable from "../../skills/mobile-app/installable.md";
import mobileStores from "../../skills/mobile-app/stores.md";
import mobileStoreCheck from "../../skills/mobile-app/store-check.md";
import videoSkill from "../../skills/edit-video/SKILL.md";
import videoFilm from "../../skills/edit-video/film.md";
import videoTemplate from "../../skills/edit-video/template.md";
import videoTemplateMake from "../../skills/edit-video/template-make.md";
import videoTemplatePlan from "../../skills/edit-video/template-plan.md";
import videoTemplateFilm from "../../skills/edit-video/template-film.md";
import videoTemplateParts from "../../skills/edit-video/template-parts.md";
import videoTemplateCheck from "../../skills/edit-video/template-check.md";
import videoTemplateEdges from "../../skills/edit-video/template-edges.md";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
/** How long a host may treat a listing or a file as current */
export const SKILL_TTL_MS = 300_000;
const CACHE = { ttlMs: SKILL_TTL_MS, cacheScope: "public" as const };

/** Each skill's files: path in the skill -> text (SKILL.md first). */
export const SKILL_SOURCES: Record<SkillName, Record<string, string>> = {
  "start-my-business": { "SKILL.md": startSkill, "signup-form.md": startSignupForm, "ai-in-apps.md": startAiInApps, "screenshots-and-pdfs.md": startScreenshotsAndPdfs, "google-places.md": startGooglePlaces, "speed.md": startSpeed, "large-uploads.md": startLargeUploads, "landing-page.md": startLandingPage, "customer-login.md": startCustomerLogin, "for-someone-else.md": startForSomeoneElse, "brand-kit.md": startBrandKit, "apps.md": startApps, "domains-and-email.md": startDomainsAndEmail, "account-and-team.md": startAccountAndTeam, "move-company.md": startMoveCompany },
  "weekly-review": { "SKILL.md": weeklySkill },
  grow: { "SKILL.md": growSkill, "list.md": growList, "short-links.md": growShortLinks, "survey.md": growSurvey, "waitlist.md": growWaitlist, "customers.md": growCustomers, "customers-app.md": growCustomersApp, "pipeline.md": growPipeline, "pipeline-app.md": growPipelineApp, "pipeline-views.md": growPipelineViews, "pipeline-api.md": growPipelineApi, "social.md": growSocial },
  "answer-email": { "SKILL.md": emailSkill },
  launch: { "SKILL.md": launchSkill, "payments.md": launchPayments, "invoices.md": launchInvoices, "legal.md": launchLegal, "launch-day.md": launchDay, "local-orders.md": launchLocalOrders, "downloads.md": launchDownloads, "shop.md": launchShop, "shop-app.md": launchShopApp },
  "add-booking": { "SKILL.md": bookingSkill, "template.md": bookingTemplate, "template-server.md": bookingServer, "template-calendar.md": bookingCalendar, "template-lib.md": bookingLib },
  "add-meetings": { "SKILL.md": meetingsSkill, "template.md": meetingsTemplate, "template-server.md": meetingsServer },
  "add-phone": { "SKILL.md": phoneSkill, "template.md": phoneTemplate, "template-recordings.md": phoneRecordings, "template-log.md": phoneLog, "template-texts.md": phoneTexts, "ai.md": phoneAi, "template-ai.md": phoneAiApp, "template-browser.md": phoneBrowser, "template-browser-page.md": phoneBrowserPage },
  "add-support": { "SKILL.md": supportSkill, "template.md": supportTemplate },
  bookkeeping: { "SKILL.md": booksSkill, "template.md": booksTemplate, "template-app.md": booksTemplateApp },
  "run-ads": { "SKILL.md": adsSkill, "creatives.md": adsCreatives },
  "setup-routines": { "SKILL.md": routinesSkill, "clients.md": routinesClients },
  "client-work": { "SKILL.md": clientSkill, "lib.md": clientLib, "cms.md": clientCms, "review.md": clientReview, "proposal.md": clientProposal, "monthly.md": clientMonthly, "portal.md": clientPortal },
  "compliance-pack": { "SKILL.md": complianceSkill, "templates.md": complianceTemplates },
  "mobile-app": { "SKILL.md": mobileSkill, "installable.md": mobileInstallable, "stores.md": mobileStores, "store-check.md": mobileStoreCheck },
  "edit-video": { "SKILL.md": videoSkill, "film.md": videoFilm, "template.md": videoTemplate, "template-make.md": videoTemplateMake, "template-plan.md": videoTemplatePlan, "template-film.md": videoTemplateFilm, "template-parts.md": videoTemplateParts, "template-check.md": videoTemplateCheck, "template-edges.md": videoTemplateEdges }
};

/** Files made from the code, served with a skill's own (in the brand's
 *  words, like them; the helper's import ./__openpolsia.js is kept): a
 *  recipe's code is then the code the checks run. */
export const SKILL_CODE_FILES: Partial<Record<SkillName, Record<string, string>>> = {
  "start-my-business": { "signup-index.js": SIGNUP_WORKER_TEMPLATE }
};
const mimeOf = (path: string) => (path.endsWith(".js") ? "text/javascript" : "text/markdown");

export interface SkillFile {
  uri: string;
  path: string;
  text: string;
  size: number;
  digest: string;
}
export interface ServedSkill {
  name: SkillName;
  uri: string;
  frontmatter: Record<string, string>;
  files: SkillFile[];
}

export const skillUri = (name: string, path = "SKILL.md") => `skill://${name}/${path}`;

/** A SKILL.md's YAML frontmatter, in the subset the skills use: one
 *  `key: value` per line, the value plain (no ": ", " #" or leading YAML
 *  indicator) or double-quoted (JSON escapes). null when it isn't that. */
export function parseFrontmatter(text: string): Record<string, string> | null {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([a-z][a-z0-9_-]*): (.+)$/);
    if (!kv || Object.prototype.hasOwnProperty.call(out, kv[1])) return null;
    let v: unknown = kv[2];
    if (kv[2].startsWith('"')) {
      try {
        v = JSON.parse(kv[2]);
      } catch {
        return null;
      }
    } else if (/: | #|^[-?:,\[\]{}#&*!|>'"%@`]|\s$/.test(kv[2])) return null;
    if (typeof v !== "string" || !v) return null;
    out[kv[1]] = v;
  }
  return out;
}

const built = new Map<string, Promise<ServedSkill[]>>();
const EVERYTHING = editionsOf();

/** The skills with their digests, in a brand (brand.ts: Firmkit's on
 *  firmkit.ai; the digests and sizes are of the bytes served there) and a
 *  connection's editions (editions.ts: no run-ads in ChatGPT, where ads
 *  aren't sold), made once per isolate for each. */
export function servedSkills(brand: Brand = DEFAULT_BRAND, editions: Editions = EVERYTHING): Promise<ServedSkill[]> {
  const key = `${brand.id} ${editions.skillsKey}`;
  let skills = built.get(key);
  if (!skills) {
    skills = Promise.all(
      SKILL_NAMES.filter((name) => editions.hasSkill(name)).map(async (name) => {
        const sources = Object.entries({ ...SKILL_SOURCES[name], ...SKILL_CODE_FILES[name] })
          .map(([path, source]) => [path, editions.skillFile(name, path, source)] as const)
          .filter((f): f is readonly [string, string] => f[1] !== null);
        const frontmatter = parseFrontmatter(brandText(sources.find(([path]) => path === "SKILL.md")?.[1] ?? "", brand));
        if (!frontmatter || frontmatter.name !== name || !frontmatter.description) throw new Error(`skill ${name}: bad frontmatter`);
        const files = await Promise.all(
          sources.map(async ([path, source]) => {
            const text = brandText(source, brand);
            const bytes = new TextEncoder().encode(text);
            return { uri: skillUri(name, path), path, text, size: bytes.length, digest: "sha256:" + (await sha256Hex(bytes)) };
          })
        );
        return { name, uri: skillUri(name), frontmatter, files };
      })
    );
    built.set(key, skills);
    skills.catch(() => built.delete(key));
  }
  return skills;
}

/** How long to keep them: public, the same for everyone but an edition with
 *  its own (the stable edition's are the same for everyone at its address:
 *  /mcp and /mcp/latest are two servers to a host's cache) */
const cacheFor = (editions: Editions) => (editions.skillsKey.split("+").some((id) => id && id !== "stable") ? { ...CACHE, cacheScope: "private" as const } : CACHE);

const entry = (s: ServedSkill) => ({
  uri: s.uri,
  frontmatter: { ...s.frontmatter },
  resources: s.files.map((f) => ({ uri: f.uri, digest: f.digest, size: f.size }))
});

export type SkillsAnswer = { result: Record<string, unknown> } | { error: { code: number; message: string } };
const invalid = (message: string): SkillsAnswer => ({ error: { code: -32602, message } });
const short = (v: unknown) => String(v ?? "").slice(0, 200);

/** skills/list and skills/get; null for any other method. */
export async function skillsRequest(method: string, params: any, brand: Brand = DEFAULT_BRAND, editions: Editions = EVERYTHING): Promise<SkillsAnswer | null> {
  if (method === "skills/list") {
    if (params?.cursor !== undefined && params?.cursor !== null) return invalid("Unknown cursor: the list has one page");
    return { result: { skills: (await servedSkills(brand, editions)).map(entry), ...cacheFor(editions) } };
  }
  if (method === "skills/get") {
    const s = (await servedSkills(brand, editions)).find((x) => x.uri === params?.uri);
    if (!s) return invalid(`No skill is served at ${short(params?.uri)}`);
    return { result: { skill: entry(s), ...cacheFor(editions) } };
  }
  return null;
}

/** resources/read of a skill:// URI. */
export async function readSkillResource(uri: string, brand: Brand = DEFAULT_BRAND, editions: Editions = EVERYTHING): Promise<SkillsAnswer> {
  for (const s of await servedSkills(brand, editions)) {
    const f = s.files.find((x) => x.uri === uri);
    if (f) return { result: { contents: [{ uri: f.uri, mimeType: mimeOf(f.path), text: f.text }], ...cacheFor(editions) } };
  }
  return invalid(`Unknown resource: ${short(uri)}`);
}

/** The skills' files for resources/list: a SKILL.md carries its skill's
 *  name and description. */
export async function skillResources(brand: Brand = DEFAULT_BRAND, editions: Editions = EVERYTHING): Promise<Record<string, unknown>[]> {
  return (await servedSkills(brand, editions)).flatMap((s) =>
    s.files.map((f) =>
      f.path === "SKILL.md"
        ? { uri: f.uri, name: s.name, description: s.frontmatter.description, mimeType: "text/markdown", size: f.size }
        : { uri: f.uri, name: `${s.name}/${f.path}`, mimeType: mimeOf(f.path), size: f.size }
    )
  );
}

/** Skills that work only on the company's own computer (tools/computer.ts):
 *  readSkill leaves them out for a company that can't have one (computerFor) */
export const COMPUTER_SKILLS: readonly string[] = ["edit-video"];

/** What readSkill answers (tools/skill.ts in the company DO; mcp.ts for a
 *  founder without a company, who needs start-my-business most). computer:
 *  may this company have a computer of its own? */
export async function skillText(brand: Brand, skill?: string, file?: string, editions: Editions = EVERYTHING, computer = false): Promise<Record<string, unknown>> {
  const skills = (await servedSkills(brand, editions)).filter((s) => computer || !COMPUTER_SKILLS.includes(s.name));
  if (!skill) {
    return {
      skills: skills.map((s) => ({ skill: s.name, for: s.frontmatter.description })),
      next: "Call readSkill with the one that fits (whoami's nextSkill), then follow it."
    };
  }
  const s = skills.find((x) => x.name === skill);
  if (!s) return { error: editions.ids.includes("chatgpt") && skill === "run-ads" ? "Not available in ChatGPT: starting or paying for ads. The founder can do it with another AI app connected to their account." : `No skill ${skill}.` };
  const path = String(file || "SKILL.md").replace(/^\.?\/+/, "").replace(new RegExp(`^${s.name}/`), "");
  const f = s.files.find((x) => x.path === path);
  const others = s.files.filter((x) => x.path !== "SKILL.md").map((x) => x.path);
  if (!f) return { error: `${skill} has no file ${path}. Its files: SKILL.md${others.length ? ", " + others.join(", ") : ""}.` };
  return {
    skill,
    file: f.path,
    text: f.text,
    ...(f.path === "SKILL.md" && others.length ? { files: others, filesNote: "When the instructions name one of these, read it with readSkill {skill, file}." } : {})
  };
}
