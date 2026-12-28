// What outlives a deleted company, or costs money: the domains bought here
// and its phone numbers. deleteCompany's first answer (delete-company.ts)
// lists them and asks one thing for all of them: move to another company of
// the founder, or delete too.
// - Moving (mcp-move.ts) runs before anything is deleted. All of it is
//   checked first; what can't move stops the delete, with why. What moved
//   before a stop stays moved, and the next list has only the rest.
// - A domain goes as a registration (renewal, DNS zone): its addresses,
//   email and "*" are the deleted company's and go with it.
// - Deleting them: the domain's auto-renew off (it stays the founder's
//   until its end: the domains tool, the dashboard), the phone closed at
//   once, its last calls charged. A restore brings no number back.
import type { Env } from "../platform/types";
import { formatPhone } from "../capabilities/phone/phone-format";
import { closePhone, liveNumbers, type PhoneEnv } from "../capabilities/phone/phone";
import { PHONE_TAKEN_SQL, phoneStuck } from "../capabilities/phone/phone-move";
import { setDomainAutoRenew } from "../capabilities/domains/domain-manage";
import { DOMAIN_SALES, connectRuns, type RegRow } from "../capabilities/domains/domain-sales";
import { atOpenprovider } from "../capabilities/domains/openprovider";
import { getAccount } from "../capabilities/payments/stripe-connect";
import type { SignIn } from "../platform/audit";
import type { CompanyLock } from "../platform/company-lock";
import { effectiveParents, placementRows } from "../platform/company-tree";
import { answered, runMoveTool, type Mover } from "./mcp-move";

interface Co {
  id: string;
  name: string;
}

export interface Keeps {
  domains: RegRow[];
  numbers: { number: string; country: string; app: string | null }[];
  /** On their way in from another registrar (domain-openprovider.ts): the delete waits for them */
  moving: string[];
  /** Where they may go: the founder's other companies, the parent first */
  targets: Co[];
  /** Why not (all of) the others */
  notes: string[];
  /** Live payments: the founder's own Stripe account goes on */
  stripe: boolean;
}

const some = (l: string[]) => (l.length > 3 ? `${l.slice(0, 2).join(", ")} and ${l.length - 2} more` : l.join(", ").replace(/, ([^,]*)$/, " and $1"));
export const keysOf = (k: Pick<Keeps, "domains" | "numbers">) => [...k.domains.map((d) => d.domain), ...k.numbers.map((n) => n.number)];
/** The day a domain ends without another renewal (one paid already still runs) */
function endOf(d: RegRow): string | null {
  if (!d.expires_at) return null;
  const end = new Date(d.expires_at);
  if (renewalPaid(d)) end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end.toISOString().slice(0, 10);
}
export const renewalPaid = (d: RegRow) => !!d.expires_at && d.renewal_paid_for === d.expires_at;

/** The company's bought domains (being registered too) and live numbers. */
export async function keepsOf(db: D1Database, companyId: string): Promise<Pick<Keeps, "domains" | "numbers" | "moving">> {
  const [{ results }, numbers, moving] = await Promise.all([
    db.prepare(`SELECT * FROM domain_registration WHERE company_id = ? AND sandbox = 0 AND state IN ('paid', 'registering', 'registered') ORDER BY domain`).bind(companyId).all<RegRow>(),
    liveNumbers(db, companyId),
    db.prepare(`SELECT domain FROM domain_transfer_in WHERE company_id = ? AND state IN ('started', 'requested') ORDER BY domain`).bind(companyId).all<{ domain: string }>()
  ]);
  return { domains: results || [], numbers, moving: (moving.results || []).map((d) => d.domain) };
}

/** closed: the founder's companies the asking connection may not hear of
 *  (ai-access.ts closedFor): no targets, not named. */
export async function readKeeps(env: Env, companyId: string, userId: string, closed?: ReadonlySet<string>): Promise<Keeps> {
  const db = env.DB;
  const [had, live] = await Promise.all([keepsOf(db, companyId), getAccount(db, companyId, "live")]);
  const out: Keeps = { ...had, targets: [], notes: [], stripe: !!live?.charges_enabled };
  if (!keysOf(out).length) return out;
  const { results } = await db
    .prepare(`SELECT c.id, c.name, EXISTS (SELECT 1 FROM phone_account p WHERE p.company_id = c.id AND ${PHONE_TAKEN_SQL}) AS phone FROM "company" c WHERE c.user_id = ?1 AND c.id != ?2 ORDER BY LOWER(c.name), c.id`)
    .bind(userId, companyId)
    .all<Co & { phone: number }>();
  const others = (results || []).filter((c) => !closed?.has(c.id));
  if (!others.length) return out;
  const onlyDomain = out.domains.length ? ` Your AI can move only the ${out.domains.length === 1 ? "domain" : "domains"}.` : "";
  const stuck = out.numbers.length ? await phoneStuck(env as PhoneEnv, companyId) : null;
  if (stuck) {
    out.notes.push(`The ${out.numbers.length === 1 ? "number" : "numbers"} can't move now: ${stuck}.${onlyDomain}`);
    return out;
  }
  // A company has one phone: where there is one already, ours can't go
  const taken = out.numbers.length ? others.filter((c) => c.phone) : [];
  out.targets = others.filter((c) => !taken.includes(c)).map((c) => ({ id: c.id, name: c.name }));
  if (taken.length) out.notes.push(`Not to ${some(taken.map((c) => c.name))}: phone is on there already.${out.targets.length ? "" : onlyDomain}`);
  const parent = effectiveParents(await placementRows(db, userId), new Set([companyId, ...others.map((c) => c.id)])).get(companyId);
  out.targets.sort((a, b) => Number(b.id === parent) - Number(a.id === parent));
  return out;
}

/** What the company has that outlives it, for deleteCompany's answer: one
 *  choice for all of it, nothing chosen yet. */
export interface DeleteChoiceView {
  items: string[];
  deleteHint: string;
  targets: { id: string; name: string }[];
  notes: string[];
}

/** The list and the choice (null: nothing bought here) */
export function choiceView(k: Keeps, now = Date.now()): DeleteChoiceView | null {
  if (!keysOf(k).length) return null;
  const [d, n] = [k.domains.length, k.numbers.length];
  const ends = k.domains.map((r) => ({ domain: r.domain, end: endOf(r) }));
  // No transfer in a new domain's first 60 days (domain-sales.ts requestTransferOut)
  const free = Math.max(0, ...k.domains.map((r) => (r.registered_at && !atOpenprovider(r.domain) ? Date.parse(r.registered_at) + DOMAIN_SALES.transferLockDays * 86_400_000 : 0)));
  const code = d === 1 ? "its transfer code" : "their transfer codes";
  return {
    items: [...k.domains.map((r) => r.domain), ...k.numbers.map((x) => formatPhone(x.number, x.country))],
    deleteHint: [
      n ? (n === 1 ? "The number is gone for good." : "The numbers are gone for good.") : "",
      ...ends.map((e) => `${e.domain} isn't renewed and ends on ${e.end ?? "its date"}.`),
      d ? (free > now ? `Your AI can get ${code} from ${new Date(free).toISOString().slice(0, 10)} (${DOMAIN_SALES.transferLockDays} days after buying).` : `Until then your AI can get ${code}.`) : "",
      k.domains.some((r) => r.auto_renew && !renewalPaid(r)) ? "After an undo: turn auto-renew on again." : ""
    ]
      .filter(Boolean)
      .join(" "),
    targets: k.targets,
    notes: k.notes
  };
}

export const CHANGED = "This changed meanwhile.";

/** Why the click can't go on (nothing was changed), or null. */
export function choiceProblem(k: Keeps, f: URLSearchParams): string | null {
  if (k.moving.length) return `${k.moving[0]} is moving here from another registrar: try again when it is here.`;
  const keys = keysOf(k);
  const seen = new Set((f.get("seen") ?? "").split(" "));
  // Bought after the founder saw the list
  if (keys.some((x) => !seen.has(x))) return CHANGED;
  if (!keys.length) return null;
  const busy = k.domains.find((d) => d.state !== "registered");
  if (busy) return `${busy.domain} is being registered: try again in a few minutes.`;
  // Put on its app right now (it would make addresses for a company that is gone)
  const running = k.domains.find((d) => connectRuns(d));
  if (running) return `${running.domain} is being set up: try again in a few minutes.`;
  const choice = f.get("with");
  if (choice === "delete") return null;
  if (choice !== "move" || !k.targets.length) return `Choose what happens to ${keys.length === 1 ? "it" : "them"}.`;
  return k.targets.some((t) => t.id === f.get("to")) ? null : "Choose where to move it.";
}

/** What stopped a click, and what it did already (else: nothing) */
interface Stopped {
  error: string;
  did?: string;
}

/** The founder's choice, done before anything of the company is deleted.
 *  Stopped: what didn't go and why. lock: the delete's own, renewed between
 *  the steps; gone: another click took over. by: who moves them, for the
 *  companies' activity. */
export async function doChoice(env: Env, o: { companyId: string; userId: string; origin: string; by: string; signedIn: SignIn; keeps: Keeps; f: URLSearchParams; lock: CompanyLock }): Promise<Stopped | { did?: string }> {
  const { keeps: k } = o;
  if (!keysOf(k).length) return {};
  if (o.f.get("with") === "move") {
    const to = o.f.get("to")!;
    const mover: Mover = { grant: { user_id: o.userId, client_name: o.by }, origin: o.origin, signedIn: o.signedIn };
    const toName = k.targets.find((t) => t.id === to)?.name ?? "";
    const move = async (a: { kind: string; name: string }, dryRun: boolean) => {
      const r = await runMoveTool(env, mover, { ...a, from: o.companyId, to, dryRun }, { onlyRegistration: true, lock: o.lock });
      return "isError" in r && r.isError ? String(answered(r).error).replace(/\bthe target company\b/gi, () => toName) : null;
    };
    const all = [
      // The phone first: its app may take its own addresses on the domain along
      ...(k.numbers.length ? [{ kind: "phone", name: k.numbers[0].number, what: some(k.numbers.map((n) => formatPhone(n.number, n.country))) }] : []),
      ...k.domains.map((d) => ({ kind: "domain", name: d.domain, what: d.domain }))
    ];
    for (const dryRun of [true, false]) {
      for (const { what, ...a } of all) {
        if (!(await o.lock.renew())) return { error: BUSY };
        const why = await move(a, dryRun);
        if (why) return { error: `${what} didn't move: ${why}` };
      }
    }
    return {};
  }
  // The phone first: only Twilio can refuse here
  let did: string | undefined;
  if (k.numbers.length) {
    await closePhone(env as PhoneEnv, o.companyId, "company deleted");
    if ((await liveNumbers(env.DB, o.companyId)).length) return { error: `${some(k.numbers.map((n) => formatPhone(n.number, n.country)))}: the phone company didn't close it. Try again in a few minutes.` };
    did = `The ${k.numbers.length === 1 ? "number is" : "numbers are"} gone, the company is still here.`;
  }
  for (const d of k.domains) {
    // This year's renewal paid already: Cloudflare carries it out, and the
    // next one finds no company (domain-sales.ts runDomainRenewals)
    if (renewalPaid(d)) continue;
    if (!(await o.lock.renew())) return { error: BUSY, did };
    const r = await setDomainAutoRenew(env, d, false, o.origin);
    if (!r.ok) return { error: `${d.domain}: ${r.error}`, did };
  }
  return { did };
}

const BUSY = "It is being deleted already.";

/** After the choice: what came since, or didn't go (the delete stops). */
export async function leftOver(env: Env, companyId: string, f: URLSearchParams): Promise<boolean> {
  const now = await keepsOf(env.DB, companyId);
  const seen = new Set((f.get("seen") ?? "").split(" "));
  return now.moving.length > 0 || now.numbers.length > 0 || now.domains.some((d) => f.get("with") !== "delete" || !seen.has(d.domain));
}
