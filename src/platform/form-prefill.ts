// Forms the founder's AI can fill in before they open them, without a tool
// per form. A form declares its fields once (FormField): the page draws them
// (mcp/pages/form-page.ts), the AI reads what they mean (fieldsForAI), and
// the draft the AI wrote is checked against them (readDraft).
//
// The draft is a document in the company's files, forms/<form>.json, written
// with the writeFile every AI has. Everyone in the team can read and write
// those files, so:
// - what is in it is untrusted: known fields only, text only, at most as long
//   as the page takes, and then the form's own checks as for typed answers;
// - who the business is (`saved` fields: names, address, phone, tax number)
//   never comes from it, only from the saved details (company-identity.ts);
// - it fills in, it never sends: only the signed-in owner's yes on the page.
import { trashDocuments } from "./trash";
import { companyDo, type CompanyDoEnv } from "./company-region";

/** Text as people see it: without the characters that hide something in it or
 *  turn it around (direction marks, zero-width ones, Unicode's tag characters
 *  and the like). A joiner or an emoji style stays only inside an emoji, so a
 *  family stays one emoji; the flags of England, Scotland and Wales, which are
 *  made of tag characters, become a black flag. */
export const visible = (s: string): string =>
  s
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}]/gu, "")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/(?<![\p{Extended_Pictographic}\d#*])\ufe0f/gu, "")
    .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])\u200d|\u200d(?!\p{Extended_Pictographic})/gu, "");

export interface FormField {
  name: string;
  label: string;
  /** One line under the label */
  hint?: string;
  /** For the AI, when label and hint don't say enough */
  means?: string;
  /** Default text. pick: one of options, as a list; radio: the same, all shown; many: some of them */
  kind?: "text" | "area" | "pick" | "radio" | "many";
  options?: readonly (readonly [value: string, label: string])[];
  /** Characters */
  max?: number;
  /** Who the business is: from the saved details, never from the draft */
  saved?: true;
  optional?: true;
  /** Beside the next one, where there is room */
  half?: true;
  type?: "email" | "tel";
  /** The browser's autocomplete */
  auto?: string;
}

export interface FormSpec {
  /** forms/<id>.json */
  id: string;
  fields: readonly FormField[];
}

export type Answers = Record<string, string | string[]>;
export const draftPath = (f: FormSpec): string => `forms/${f.id}.json`;
/** A draft is a few answers; anything longer isn't one */
export const DRAFT_MAX = 16_000;

export interface Draft {
  answers: Answers;
  /** Names in it that this form doesn't take from a draft, and why not */
  ignored: { personal: string[]; unknown: string[]; wrong: string[]; /** Unknown ones that don't look like a field's name: only counted, since what is written there can be anything */ others: number };
  /** Nothing of it could be read */
  error?: string;
}

const none = (error?: string): Draft => ({ answers: {}, ignored: { personal: [], unknown: [], wrong: [], others: 0 }, ...(error ? { error } : {}) });
const MAX_NAMES = 20;

/** The answers of a draft that this form takes from one. Never throws. */
export function readDraft(spec: FormSpec, text: string | null): Draft {
  if (text === null) return none();
  if (text.length > DRAFT_MAX) return none(`larger than ${DRAFT_MAX / 1000} KB`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return none("not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return none("not a JSON object of field names and answers");
  const out = none();
  const say = (l: string[], name: string) => void (l.length < MAX_NAMES && l.push(name.slice(0, 40)));
  for (const [name, v] of Object.entries(raw)) {
    const f = spec.fields.find((x) => x.name === name);
    if (!f && !/^[A-Za-z]{1,40}$/.test(name)) out.ignored.others++;
    else if (!f) say(out.ignored.unknown, name);
    else if (f.saved) say(out.ignored.personal, name);
    else {
      const a = answer(f, v);
      if (a === null) say(out.ignored.wrong, name);
      else if (a.length) out.answers[name] = a;
    }
  }
  return out;
}

/** One answer as the page's form would send it; null: not one */
function answer(f: FormField, v: unknown): string | string[] | null {
  const allowed = (s: string) => !f.options || f.options.some(([o]) => o === s);
  if (f.kind === "many") return Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === "string" && allowed(x)) ? [...new Set(v as string[])] : null;
  if (typeof v !== "string") return null;
  const s = visible(v).trim();
  return s.length <= (f.max ?? 200) && (!s || allowed(s)) ? s : null;
}

/** What the AI needs to fill the form in: each field, its answers, and where it goes */
export const fieldsForAI = (spec: FormSpec) =>
  spec.fields.map((f) => ({
    field: f.name,
    means: f.means ?? (f.hint ? `${f.label}: ${f.hint}` : f.label),
    ...(f.options && f.options.length < 40 ? { [f.kind === "many" ? "someOf" : "oneOf"]: f.options.map(([v, l]) => (l.toLowerCase().replace(/ /g, "_") === v.toLowerCase() ? v : `${v} (${l})`)) } : {}),
    ...(f.optional ? { optional: true } : {}),
    goesIn: f.saved ? "saved details" : "draft"
  }));

// ---------- The document, in the company's object ----------

type Sql = { exec(q: string, ...a: unknown[]): Iterable<Record<string, unknown>> };

/** In the object (company-do.ts formDraft): the draft's text, cut just over
 *  the most one may be; drop: into the trash, like any deleted document */
export function formDraftIn(sql: Sql, path: string, drop: boolean): string | null {
  if (!/^forms\/[a-z-]{1,40}\.json$/.test(path)) return null;
  if (drop) {
    trashDocuments(sql, { paths: [path] }, "form");
    return null;
  }
  const r = [...sql.exec("SELECT substr(content, 1, ?) AS t FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", DRAFT_MAX + 1, path)][0];
  return r ? String(r.t ?? "") : null;
}

const stub = (env: CompanyDoEnv, companyId: string) => companyDo(env, companyId) as unknown as { formDraft(path: string, drop?: boolean): Promise<string | null> };

/** The company's draft of this form. None, or its object doesn't answer: empty */
export async function draftOf(env: CompanyDoEnv, companyId: string, spec: FormSpec): Promise<Draft> {
  try {
    return readDraft(spec, await stub(env, companyId).formDraft(draftPath(spec)));
  } catch (e) {
    console.error("form draft not read", companyId, spec.id, String(e).slice(0, 120));
    return none();
  }
}

/** Used: the draft goes to the trash */
export const dropDraft = (env: CompanyDoEnv, companyId: string, spec: FormSpec): Promise<unknown> =>
  stub(env, companyId)
    .formDraft(draftPath(spec), true)
    .catch((e) => console.error("form draft not dropped", companyId, spec.id, String(e).slice(0, 120)));
