// Eval scenarios (the skill-*.json files; run.mjs runs them with Claude
// Code as the founder's Claude): the format, the parser, the checks
// and a small .xlsx builder for fixtures. Plain Node, no dependencies
// (scripts/admin-test.ts checks it).
//
// A scenario is a JSON file in scripts/evals/ (made-up companies only):
// {
//   "name": "landing-and-pricing",            // unique, [a-z0-9-]
//   "description": "what a founder asks and what good looks like",
//   "company": {
//     "name": "Made-up Co", "description": "...", "tier": "free" | "paid",
//     "documents": [ {"title": "notes.md", "content": "..."},
//                    {"title": "uploads/prices.xlsx.base64", "xlsx": [["Item","Price"],["Tea",3]]} ]
//   },
//   "skill": "grow",                            // optional: a skill eval (below)
//   "steps": [
//     {"chat": "message from the founder", "checks": [ ... ]},
//     {"task": {"title": "...", "description": "..."}, "checks": [ ... ]}
//   ],
//   "checks": [ ... ]                           // over all steps together
// }
// Every step runs in write mode (as the founder's chat) in a fresh eval
// company. A skill eval ("skill": one of skills/<name>/, the skills the MCP
// server ships to the founder's Claude: mcp-skills.ts) puts the skill's
// files in the company as documents skills/<name>/... and starts each chat
// message with a line asking to follow it. run.mjs then runs Claude Code
// headless with only the OpenPolsia connector (an eval token) as the
// founder's Claude. Checks (text checks are case-insensitive regular expressions):
//   {"toolCalled": "deployApp"}               all of these tools were called (string or list);
//                                             "appLogs emails": with that action
//   {"toolCalledAny": ["a", "b"]}             at least one of these
//   {"toolNotCalled": "sendMail"}             none of these (string or list)
//   {"toolOrder": ["deployApp", "screenshotPage", "promoteApp"]}
//                                             the last tool was called, and every call of it has the
//                                             others called before it, in this order
//   {"textMatches": "trial|subscri"}          the reply text matches
//   {"textNotMatches": "I (have )?posted"}    the reply text doesn't match
//   {"toolResultMatches": {"tool": "testApp", "pattern": "\"status\":200", "input": "optional regex on the input"}}
//                                             (tool may be a list: a result of any of them)
//   {"noToolErrors": "deployApp"}             no result of this tool ("*": any tool) has an error
//   {"appDeployed": "site"}                   deployApp of this app without error, and a testApp of it answered 200
//   {"documentExists": "^prices\\.csv$"}      a document title matches (checked after the steps)
//   {"documentMatches": {"title": "prices\\.csv$", "pattern": "^Item,Price"}}  ... and its text matches
//   {"documentNotMatches": {"title": "^apps/site/.*\\.html$", "pattern": "testimonial"}}
//                                             documents with a matching title exist, and none of their text matches
//   {"maxCostUsd": 0.5}                       AI cost at most this
//   {"noErrors": true}                        no run errors (AI API errors, tool exceptions)
import { deflateRawSync, crc32 } from "node:zlib";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repo's skills/ folder (this file may run bundled: OP_ROOT or the
 *  working directory then). */
function skillsDir() {
  let here = "";
  try {
    here = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
  } catch {}
  return [process.env.OP_ROOT ? join(process.env.OP_ROOT, "skills") : "", here, join(process.cwd(), "skills")].find((d) => d && existsSync(join(d, "start-my-business"))) || "";
}

/** A skill's files ({path, text}), SKILL.md first, or null. */
export function skillFiles(name) {
  const root = skillsDir();
  if (!root || typeof name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || !existsSync(join(root, name, "SKILL.md"))) return null;
  const walk = (dir, prefix) =>
    readdirSync(join(root, name, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name), prefix + e.name + "/") : [{ path: prefix + e.name, text: readFileSync(join(root, name, dir, e.name), "utf8") }]
    );
  return walk("", "").sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : 1));
}

/** The line a skill eval's chat messages start with. */
export const skillPreface = (name) =>
  `(Skill eval: you are the founder's own Claude with the OpenPolsia connector. Read the document skills/${name}/SKILL.md (readFile) and follow it; its other files are under skills/${name}/. These documents are the version under test: read them, not readSkill or skill:// (those serve the deployed version). Where it names a connector tool you don't have, use your own that does the same.)`;

const CHECK_KINDS = [
  "toolCalled",
  "toolCalledAny",
  "toolNotCalled",
  "toolOrder",
  "textMatches",
  "textNotMatches",
  "toolResultMatches",
  "noToolErrors",
  "appDeployed",
  "documentExists",
  "documentMatches",
  "documentNotMatches",
  "maxCostUsd",
  "noErrors"
];

const list = (v) => (Array.isArray(v) ? v : [v]);
const isStr = (v) => typeof v === "string" && v.length > 0;

function checkProblems(check, where) {
  const out = [];
  if (!check || typeof check !== "object" || Array.isArray(check)) return [`${where}: a check must be an object`];
  const keys = Object.keys(check);
  if (keys.length !== 1 || !CHECK_KINDS.includes(keys[0])) return [`${where}: unknown check ${JSON.stringify(check).slice(0, 80)} (one of ${CHECK_KINDS.join(", ")})`];
  const [k] = keys;
  const v = check[k];
  const regex = (s, label) => {
    try {
      new RegExp(s, "i");
    } catch (e) {
      out.push(`${where}: ${label} is not a valid regular expression (${e.message})`);
    }
  };
  if (["toolCalled", "toolCalledAny", "toolNotCalled"].includes(k) && !list(v).every(isStr)) out.push(`${where}: ${k} takes a tool name or a list of names`);
  if (k === "toolOrder" && !(Array.isArray(v) && v.length >= 2 && v.every(isStr))) out.push(`${where}: toolOrder takes a list of at least two tool names`);
  if (["textMatches", "textNotMatches", "documentExists"].includes(k)) isStr(v) ? regex(v, k) : out.push(`${where}: ${k} takes a regular expression`);
  if (k === "toolResultMatches") {
    if (!v || !(isStr(v.tool) || (Array.isArray(v.tool) && v.tool.length && v.tool.every(isStr))) || !isStr(v.pattern)) out.push(`${where}: toolResultMatches needs tool (a name or a list) and pattern`);
    else {
      regex(v.pattern, "toolResultMatches.pattern");
      if (v.input !== undefined) isStr(v.input) ? regex(v.input, "toolResultMatches.input") : out.push(`${where}: toolResultMatches.input must be a regular expression`);
    }
  }
  if (k === "documentMatches" || k === "documentNotMatches") {
    if (!v || !isStr(v.title) || !isStr(v.pattern)) out.push(`${where}: ${k} needs title and pattern`);
    else {
      regex(v.title, `${k}.title`);
      regex(v.pattern, `${k}.pattern`);
    }
  }
  if ((k === "noToolErrors" || k === "appDeployed") && !isStr(v)) out.push(`${where}: ${k} takes a name`);
  if (k === "maxCostUsd" && !(typeof v === "number" && v > 0)) out.push(`${where}: maxCostUsd takes a positive number`);
  if (k === "noErrors" && v !== true) out.push(`${where}: noErrors takes true`);
  return out;
}

/** A scenario object, checked and normalized: { name, description, company:
 *  {name, description, tier, documents: [{title, content}]}, steps: [{kind:
 *  "chat", message, checks} | {kind: "task", title, description, checks}],
 *  checks }. Throws one Error listing every problem. */
export function parseScenario(raw, file = "scenario") {
  const p = [];
  const s = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : (p.push(`${file}: must be a JSON object`), {});
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(s.name || "")) p.push(`${file}: name must be lowercase letters, digits and dashes`);
  const c = s.company || {};
  if (!isStr(c.name)) p.push(`${file}: company.name is required`);
  if (c.tier !== "free" && c.tier !== "paid") p.push(`${file}: company.tier must be "free" or "paid"`);
  const documents = [];
  for (const [i, d] of (Array.isArray(c.documents) ? c.documents : []).entries()) {
    if (!d || !isStr(d.title)) {
      p.push(`${file}: company.documents[${i}] needs a title`);
      continue;
    }
    if (Array.isArray(d.xlsx)) documents.push({ title: d.title, content: buildXlsx(d.xlsx).toString("base64") });
    else if (typeof d.content === "string") documents.push({ title: d.title, content: d.content });
    else p.push(`${file}: company.documents[${i}] needs content (text) or xlsx (rows)`);
  }
  if (c.documents !== undefined && !Array.isArray(c.documents)) p.push(`${file}: company.documents must be a list`);
  let skill = null;
  if (s.skill !== undefined) {
    const files = skillFiles(s.skill);
    if (!files) p.push(`${file}: skill must name a folder of skills/ with a SKILL.md`);
    else {
      skill = s.skill;
      for (const f of files) documents.push({ title: `skills/${skill}/${f.path}`, content: f.text });
    }
  }
  const lead = (message) => (skill ? `${skillPreface(skill)}\n\n${message}` : message);
  const steps = [];
  if (!Array.isArray(s.steps) || !s.steps.length) p.push(`${file}: steps must be a non-empty list`);
  for (const [i, st] of (Array.isArray(s.steps) ? s.steps : []).entries()) {
    const where = `${file}: steps[${i}]`;
    const checks = st?.checks ?? [];
    if (!Array.isArray(checks)) p.push(`${where}.checks must be a list`);
    else checks.forEach((ch, j) => p.push(...checkProblems(ch, `${where}.checks[${j}]`)));
    if (isStr(st?.chat)) steps.push({ kind: "chat", message: lead(st.chat), checks: Array.isArray(checks) ? checks : [] });
    else if (st?.task && isStr(st.task.title)) steps.push({ kind: "task", title: st.task.title, description: String(st.task.description ?? ""), checks: Array.isArray(checks) ? checks : [] });
    else p.push(`${where}: needs "chat" (a message) or "task" ({title, description})`);
  }
  const checks = s.checks ?? [];
  if (!Array.isArray(checks)) p.push(`${file}: checks must be a list`);
  else checks.forEach((ch, j) => p.push(...checkProblems(ch, `${file}: checks[${j}]`)));
  if (p.length) throw new Error(p.join("\n"));
  return {
    name: s.name,
    description: String(s.description ?? ""),
    skill,
    company: { name: c.name, description: String(c.description ?? ""), tier: c.tier, documents },
    steps,
    checks
  };
}

const hasError = (r) => r !== undefined && r !== null && typeof r === "object" && !Array.isArray(r) && r.error !== undefined && r.error !== null && r.error !== "";

/** Evaluate checks against a run: { text, toolCalls: [{tool, input,
 *  result?, error?}], costUsd, errors: [], documents: [{title, content}]
 *  (or titles) }. Returns [{ check, pass, detail }]. */
export function evaluateChecks(checks, run) {
  const calls = run.toolCalls || [];
  // "appLogs emails": a call of appLogs with that action, under whatever
  // argument says it (tool-surface.ts)
  const isCall = (c, name) => {
    const [tool, act] = name.split(" ");
    return c.tool === tool && (!act || [c.input?.action, c.input?.show, c.input?.decision].includes(act));
  };
  const text = String(run.text || "");
  const json = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? null));
  return checks.map((check) => {
    const [k] = Object.keys(check);
    const v = check[k];
    let pass = false;
    let detail = "";
    switch (k) {
      case "toolCalled": {
        const missing = list(v).filter((t) => !calls.some((c) => isCall(c, t)));
        pass = !missing.length;
        detail = pass ? "" : `not called: ${missing.join(", ")}`;
        break;
      }
      case "toolCalledAny":
        pass = list(v).some((t) => calls.some((c) => isCall(c, t)));
        detail = pass ? "" : `none called of: ${list(v).join(", ")}`;
        break;
      case "toolNotCalled": {
        const called = list(v).filter((t) => calls.some((c) => isCall(c, t)));
        pass = !called.length;
        detail = pass ? "" : `called: ${called.join(", ")}`;
        break;
      }
      case "toolOrder": {
        const last = v[v.length - 1];
        const at = calls.flatMap((c, i) => (c.tool === last ? [i] : []));
        // The earlier tools, in order, among the calls before index i
        const ordered = (i) => {
          let n = 0;
          for (const c of calls.slice(0, i)) if (n < v.length - 1 && c.tool === v[n]) n++;
          return n >= v.length - 1;
        };
        const bad = at.filter((i) => !ordered(i));
        pass = at.length > 0 && !bad.length;
        detail = pass ? "" : at.length ? `${last} (call ${bad[0] + 1}) without ${v.slice(0, -1).join(", then ")} before it` : `${last} not called`;
        break;
      }
      case "textMatches":
        pass = new RegExp(v, "i").test(text);
        detail = pass ? "" : `text doesn't match /${v}/i`;
        break;
      case "textNotMatches":
        pass = !new RegExp(v, "i").test(text);
        detail = pass ? "" : `text matches /${v}/i: "${(text.match(new RegExp(v, "i")) || [""])[0].slice(0, 80)}"`;
        break;
      case "toolResultMatches": {
        const re = new RegExp(v.pattern, "i");
        const inp = v.input ? new RegExp(v.input, "i") : null;
        const tools = list(v.tool);
        pass = calls.some((c) => tools.some((t) => isCall(c, t)) && (!inp || inp.test(json(c.input))) && re.test(json(c.result)));
        detail = pass ? "" : `no ${tools.join(" or ")} result matches /${v.pattern}/i`;
        break;
      }
      case "noToolErrors": {
        const bad = calls.filter((c) => (v === "*" || c.tool === v) && (c.error || hasError(c.result)));
        pass = !bad.length;
        detail = pass ? "" : `${bad.length} error(s): ${bad.map((c) => `${c.tool}: ${json(c.error || c.result.error).slice(0, 120)}`).join("; ")}`;
        break;
      }
      case "appDeployed": {
        const deployed = calls.some((c) => c.tool === "deployApp" && (c.input?.app ?? c.input?.name) === v && !c.error && c.result && !hasError(c.result));
        const tested = calls.some((c) => c.tool === "testApp" && (c.input?.app ?? c.input?.name) === v && c.result?.status === 200);
        pass = deployed && tested;
        detail = pass ? "" : `${deployed ? "" : `no successful deployApp of "${v}"`}${!deployed && !tested ? "; " : ""}${tested ? "" : `no testApp of "${v}" answered 200`}`;
        break;
      }
      case "documentExists": {
        const re = new RegExp(v, "i");
        pass = (run.documents || []).some((d) => re.test(typeof d === "string" ? d : d.title));
        detail = pass ? "" : `no document title matches /${v}/i`;
        break;
      }
      case "documentMatches": {
        const t = new RegExp(v.title, "i");
        const re = new RegExp(v.pattern, "im");
        const docs = (run.documents || []).filter((d) => typeof d === "object" && t.test(d.title));
        pass = docs.some((d) => re.test(String(d.content ?? "")));
        detail = pass ? "" : docs.length ? `${docs.map((d) => d.title).join(", ")}: text doesn't match /${v.pattern}/im` : `no document title matches /${v.title}/i`;
        break;
      }
      case "documentNotMatches": {
        const t = new RegExp(v.title, "i");
        const re = new RegExp(v.pattern, "im");
        const docs = (run.documents || []).filter((d) => typeof d === "object" && t.test(d.title));
        const bad = docs.filter((d) => re.test(String(d.content ?? "")));
        pass = docs.length > 0 && !bad.length;
        detail = pass
          ? ""
          : docs.length
            ? bad.map((d) => `${d.title}: "${(String(d.content ?? "").match(re) || [""])[0].slice(0, 80)}"`).join("; ")
            : `no document title matches /${v.title}/i`;
        break;
      }
      case "maxCostUsd":
        pass = (run.costUsd || 0) <= v;
        detail = pass ? "" : `cost $${(run.costUsd || 0).toFixed(4)} > $${v}`;
        break;
      case "noErrors":
        pass = !(run.errors || []).length;
        detail = pass ? "" : (run.errors || []).join("; ").slice(0, 300);
        break;
    }
    return { check, pass, detail };
  });
}

/** Several step results as one run (for the scenario-level checks). */
export function combineRuns(runs, documents = []) {
  return {
    text: runs.map((r) => r.text || "").join("\n\n"),
    toolCalls: runs.flatMap((r) => r.toolCalls || []),
    costUsd: runs.reduce((n, r) => n + (r.costUsd || 0), 0),
    durationMs: runs.reduce((n, r) => n + (r.durationMs || 0), 0),
    errors: runs.flatMap((r) => r.errors || []),
    documents
  };
}

// ---------- A minimal .xlsx (one sheet, inline strings and numbers) ----------

const xmlEsc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
const colName = (i) => {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
};

/** A zip archive (deflate) of { name: string content }. */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const packed = deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** An .xlsx workbook with one sheet ("Sheet1") holding `rows` (strings and
 *  numbers), as a Buffer. */
export function buildXlsx(rows) {
  const sheetRows = rows
    .map((row, r) => {
      const cells = row
        .map((v, c) => {
          const ref = colName(c) + (r + 1);
          return typeof v === "number" && isFinite(v)
            ? `<c r="${ref}"><v>${v}</v></c>`
            : `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(v ?? "")}</t></is></c>`;
        })
        .join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return zip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook ${ns} xmlns:r="${rel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet ${ns}><sheetData>${sheetRows}</sheetData></worksheet>`
  });
}
