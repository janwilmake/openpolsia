// The one-time clean-up for accounts deleted before #1072: their address can
// still be in the notes about the team (chat-note.ts) and in the activity's
// details (audit.ts) of companies they had left. The address itself is gone
// from our tables, so it can't be searched for; this looks at the addresses
// that are there and belong to nobody now: no account, no open invite. In
// three groups, per company, by what our own texts say of them:
//
// - deleted: a note or entry of ours that only somebody with an account can
//   have (they joined, left, were removed, got a role, invited somebody), and
//   no account has the address now. An address can't be changed here, so that
//   account was deleted. Only these are ever replaced.
// - invited: only an invite, or an ask about the team, names them. They never
//   came, or had an account, never joined and deleted it: can't be told apart.
// - other: any other text. Customers, suppliers and others the company wrote
//   down itself, and maybe somebody who deleted their account.
//
// Counting is the default and changes nothing. It answers with numbers and
// company ids only, never an address. Admin API only (admin.ts):
//   GET  /admin/api/forgotten?limit=1..50&after=<id>   counts, a page at a time
//   POST /admin/api/forgotten {company, replace: true, expect: <its deleted addresses>}
// scripts/forgotten-count.mjs counts the activity alone, before a deploy.
import { companyDo } from "./company-region";
import { wholeAddress } from "./company-log";
import type { Env } from "./types";

export type Group = "deleted" | "invited" | "other";
export interface Named {
  email: string;
  group: Group;
}
type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };

const ADDRESS = /[\p{L}\p{N}_.%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
const addresses = (text: string): string[] => [...new Set((text.match(ADDRESS) ?? []).map((a) => a.toLowerCase()))];
const RANK: Record<Group, number> = { deleted: 2, invited: 1, other: 0 };

/** Who a note names. team: written by teamNote; every other note has words
 *  of others in it and proves nothing. */
export function inNote(content: string, team: boolean): Named[] {
  const text = content.replace(/^\(Note: /, "");
  return addresses(text).map((email) => {
    if (!team) return { email, group: "other" };
    const a = wholeAddress(email).source;
    const had = (re: string) => new RegExp(re, "iu").test(text);
    const account =
      // Who does something in the team, but not "<address> had their invite sent
      // again", nor "<an AI app's own name> asked to"
      had(`^${a} (?!had their invite |asked to )`) ||
      had(`(?:^| )(?:removed|made|lets) ${a} (?:\\(|an? |back in |pay )`) ||
      had(`took back that ${a} may pay`) ||
      had(`\\((?:invited )?by ${a}(?:\\)|'s invite link)`) ||
      had(`handed the company over to ${a};`);
    return { email, group: account ? "deleted" : "invited" };
  });
}

/** Who an activity entry's detail names */
export function inEntry(e: { action: string; detail: string; ok: number }): Named[] {
  let d: Record<string, unknown> = {};
  try {
    const v = JSON.parse(e.detail);
    if (v && typeof v === "object") d = v;
  } catch {}
  const is = (v: unknown, email: string) => typeof v === "string" && v.trim().toLowerCase() === email;
  return addresses(e.detail).map((email) => {
    const team = e.action === "members" || e.action === "manageTeam" || e.action === "team";
    if (e.action === "autoConnect.letBackIn" && is(d.email, email)) return { email, group: "deleted" };
    if (e.action === "invite.accept" && is(d.invitedBy, email)) return { email, group: "deleted" };
    if (team && e.ok === 1 && (d.action === "remove" || d.action === "role") && is(d.email, email)) return { email, group: "deleted" };
    // (a confirmation about the team has its title: "Invite <address> as an admin")
    return { email, group: (team && is(d.email, email)) || (e.action.startsWith("confirmation.") && d.kind === "team") ? "invited" : "other" };
  });
}

/** In the company's object: who each note names. Reads only: no set-up, no table made. */
export function notesNaming(sql: Sql): Named[][] {
  if (![...sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'chat_message'")].length) return [];
  return [...sql.exec("SELECT * FROM chat_message WHERE instr(content, '@') > 0")].map((r) => inNote(String(r.content), r.source === "team")).filter((n) => n.length);
}

type Counts = Record<Group, { addresses: number; notes: number; activity: number }>;
const none = (): Counts => ({ deleted: { addresses: 0, notes: 0, activity: 0 }, invited: { addresses: 0, notes: 0, activity: 0 }, other: { addresses: 0, notes: 0, activity: 0 } });

/** One company's numbers. known: addresses with an account or an open invite.
 *  An address is in one group: the strongest any line here gives it. A line
 *  that names two groups counts once in each. */
export function tally(notes: Named[][], activity: Named[][], known: ReadonlySet<string>): { counts: Counts; deleted: string[] } {
  const group = new Map<string, Group>();
  for (const { email, group: g } of [...notes, ...activity].flat()) if (!known.has(email) && RANK[g] >= RANK[group.get(email) ?? "other"]) group.set(email, g);
  const counts = none();
  for (const g of group.values()) counts[g].addresses++;
  for (const [kind, lines] of [["notes", notes], ["activity", activity]] as const)
    for (const line of lines) for (const g of new Set(line.flatMap((n) => group.get(n.email) ?? []))) counts[g][kind]++;
  return { counts, deleted: [...group].filter(([, g]) => g === "deleted").map(([e]) => e) };
}

// ---------- In the worker ----------

interface ForgottenStub {
  notesNaming(): Promise<Named[][]>;
  forgetPerson(email: string): Promise<number>;
}
const stub = (env: Env, id: string) => companyDo(env, id) as unknown as ForgottenStub;

async function entriesOf(db: D1Database, companyId: string): Promise<Named[][]> {
  const { results } = await db.prepare(`SELECT action, detail, ok FROM company_audit WHERE company_id = ? AND instr(detail, '@') > 0`).bind(companyId).all<{ action: string; detail: string; ok: number }>();
  return (results ?? []).map(inEntry).filter((n) => n.length);
}

async function knownOf(db: D1Database, emails: string[], now: number): Promise<Set<string>> {
  if (!emails.length) return new Set();
  const list = JSON.stringify(emails);
  const { results } = await db
    .prepare(
      `SELECT lower(email) AS e FROM "user" WHERE lower(email) IN (SELECT value FROM json_each(?1))
       UNION SELECT lower(email) FROM company_invite WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?2 AND lower(email) IN (SELECT value FROM json_each(?1))`
    )
    .bind(list, now)
    .all<{ e: string }>();
  return new Set((results ?? []).map((r) => r.e));
}

async function look(env: Env, companyId: string, now: number) {
  const [notes, activity] = await Promise.all([stub(env, companyId).notesNaming(), entriesOf(env.DB, companyId)]);
  return tally(notes, activity, await knownOf(env.DB, [...new Set([...notes, ...activity].flat().map((n) => n.email))], now));
}

/** The numbers of a page of companies; only those with any. unread: the
 *  companies that couldn't be read, so the numbers are not complete. */
export async function countForgotten(env: Env, o: { limit?: number; after?: string } = {}, now = Date.now()) {
  const limit = Math.min(Math.max(Math.floor(Number(o.limit) || 50), 1), 50);
  const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE id > ? ORDER BY id LIMIT ?`).bind(o.after ?? "", limit + 1).all<{ id: string }>();
  const page = (results ?? []).slice(0, limit).map((r) => r.id);
  const companies: { id: string; counts: Counts }[] = [];
  const unread: string[] = [];
  for (let i = 0; i < page.length; i += 10)
    await Promise.all(
      page.slice(i, i + 10).map(async (id) => {
        try {
          const { counts } = await look(env, id, now);
          if (Object.values(counts).some((c) => c.addresses)) companies.push({ id, counts });
        } catch (e) {
          console.error("forgotten: not read", id, String((e as Error)?.name ?? "error"));
          unread.push(id);
        }
      })
    );
  return { read: page.length - unread.length, unread, companies, next: (results ?? []).length > limit ? page[page.length - 1] : null };
}

/** Replace the "deleted" group's addresses in one company, as a deletion does
 *  (forgetIn). expect: how many the count said; another number changes nothing. */
export async function replaceForgotten(env: Env, companyId: string, expect: number, now = Date.now()): Promise<{ status: number; body: Record<string, unknown> }> {
  const { deleted } = await look(env, companyId, now);
  if (deleted.length !== expect) return { status: 409, body: { error: `Nothing was changed: ${deleted.length} addresses now, not ${expect}. Count again.`, addresses: deleted.length } };
  for (const email of deleted) await forgetIn(env, companyId, email);
  return { status: 200, body: { ok: true, replaced: deleted.length } };
}

/** One company names this address no more: its cards, log and notes
 *  (forgetPerson, company-do.ts) and its activity's details. Throws when it
 *  couldn't: a deletion's cron tries again (account.ts). */
export async function forgetIn(env: Env, companyId: string, email: string): Promise<void> {
  await stub(env, companyId).forgetPerson(email);
  const { results } = await env.DB.prepare(`SELECT id, detail FROM company_audit WHERE company_id = ? AND instr(lower(detail), ?) > 0`).bind(companyId, email.toLowerCase()).all<{ id: number; detail: string }>();
  for (const r of results ?? []) {
    const detail = String(r.detail).replace(wholeAddress(email), "deleted account");
    if (detail !== r.detail) await env.DB.prepare(`UPDATE company_audit SET detail = ? WHERE id = ?`).bind(detail, r.id).run();
  }
}
