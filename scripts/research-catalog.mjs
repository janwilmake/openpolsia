// Makes src/capabilities/research/catalog.ts: every read of ScrapeCreators'
// API (the tool "research"), from their own published description of it, the
// api-config/ folder in their CLI's npm package (MIT; the docs are made from
// the same files). By hand, when they add something:
//   1. unpack https://registry.npmjs.org/@scrapecreators/cli/-/cli-<version>.tgz in a new folder
//   2. node scripts/research-catalog.mjs <that folder>/package
//   3. read the diff: a price that changed is money (research-price.ts)
// It loads their files, so it gives them no network, write or process rights
// when run as: node --permission --allow-fs-read=<folder> --allow-fs-read=$PWD --allow-fs-write=$PWD/src/capabilities/research ...
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const from = resolve(process.argv[2] || "");
const { version } = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
const { apis } = await import(pathToFileURL(join(from, "api-config/apis.js")).href);

/** Our own account there: never offered */
const OURS = /^\/v\d\/account\//;
/** Instagram stories and highlights (saved stories): their data agreement leaves them out, so they are never offered */
const STORIES = /^\/v\d\/instagram\/.*(highlight|stor(y|ies))/;
/** About people rather than businesses: a group that can be off (research-rules.ts) */
const PEOPLE = /find-creator-emails|find-social-profiles|detect-age-gender|\/(followers|following)$|comments?(\/|$)|replies$|^\/v\d\/linkedin\/profile$/;
const META = /^\/v\d\/(facebook|instagram|threads)\//;

/** Their text as one plain line, without links and what it says in credits (the price is ours to say) */
const plain = (s, max) => {
  const t = String(s ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*🚨]/gu, "")
    .replace(/\s+/g, " ")
    .split(/(?<=[.;!?])\s+/)
    .filter((p) => !/credits?\b|no charge|uncharged/i.test(p))
    .join(" ")
    .trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
};
const cost = (c) => (c === undefined ? 1 : typeof c === "object" ? c.cost : Number(c));

const rows = apis
  .flatMap((p) => p.endpoints)
  // (the same read by POST, for long cursors, is left out: one way each)
  .filter((e) => e.method === "GET" && !OURS.test(e.path) && !STORIES.test(e.path))
  .map((e) => {
    const args = (e.params ?? []).map((a) => {
      const extra = a.credits === undefined ? null : a.name === "allow_long_transcription" ? { perMinute: cost(a.credits) } : { credits: cost(a.credits) };
      const options = Array.isArray(a.options) ? a.options.map((o) => String(o?.value ?? o)).filter(Boolean) : null;
      const about = plain(a.description, 160);
      return { name: a.name, ...(a.required ? { required: true } : {}), ...(a.type === "boolean" ? { flag: true } : {}), ...(about ? { about } : {}), ...(options?.length ? { options } : {}), ...(extra ?? {}) };
    });
    const credits = cost(e.credits);
    if (!Number.isInteger(credits) || credits < 1) throw new Error(`${e.path}: what does it cost?`);
    const groups = [META.test(e.path) && "meta", PEOPLE.test(e.path) && "people"].filter(Boolean);
    return { path: e.path, name: e.name, about: plain(e.description, 220), credits, ...(groups.length ? { groups } : {}), args };
  })
  .sort((a, b) => (a.path < b.path ? -1 : 1));
if (new Set(rows.map((r) => r.path)).size !== rows.length) throw new Error("a path twice");

writeFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/capabilities/research/catalog.ts"),
  `// Made by scripts/research-catalog.mjs from @scrapecreators/cli ${version}: don't edit it here.
export interface ResearchArg {
  name: string;
  required?: true;
  /** true or false */
  flag?: true;
  about?: string;
  options?: string[];
  /** Set (a flag: true), the read costs this many credits at most */
  credits?: number;
  /** True: this many credits more for each started minute of the video */
  perMinute?: number;
}
export interface ResearchRead {
  path: string;
  name: string;
  about: string;
  /** The most it costs without an argument that costs more */
  credits: number;
  groups?: ("meta" | "people")[];
  args: ResearchArg[];
}
export const RESEARCH_READS: readonly ResearchRead[] = [
${rows.map((r) => "  " + JSON.stringify(r)).join(",\n")}
];
`
);
console.log(`${rows.length} reads, from ${version}`);
