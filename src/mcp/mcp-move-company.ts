// moveToCompany kind "company" (only at /mcp/latest: unreleased.ts): a whole
// company into another one of the same owner, in practice a new one in the
// EU (createCompany region "eu"), by a script with no judgement between its
// steps. The recipe: skills/start-my-business/move-company.md.
//
// dryRun: true is the script's plan. One answer with, in order, every call
// to make (steps: each one's args, sent as they are): each app (withDomains
// when it has own domains; withPayments on the last app that uses the old
// company's own Stripe account, when the new one has none), the phone (it
// takes the app that answers it, so before the domains), each domain (its
// addresses went with their apps: the rest of it, with its DNS here), each repo,
// and last this kind itself. Each step is dry-run here
// (its own dryRun), so its blockers are the ones it would answer; a domain
// whose addresses move with their apps first is checked for what blocks it
// regardless (its email's own check, "*"): a domain's email setup goes
// along with it (mail-move.ts). The dry runs go a few at a time within
// PLAN_LIMITS; one not started in time is marked checked: false. Then what
// this kind carries and what stays.
//
// Without dryRun: the rest, once the apps, domains, repos and
// phone are gone from the old company (else refused, with the steps left):
// - the company's documents (all that are left: no app folder holds an app
//   anymore) with each one's id, creation time, revision number and source
//   mark (an outside agent's or a download's stays untrusted), and its
//   stored files (<id>/files/, every kind), get then put, so into the new
//   company's region bucket (region-files.ts). The documents keep no older
//   versions (doc-store.ts: a revision number only); a repo that mirrors a
//   folder has its history and moves as kind "repo". The company's own
//   skills (skills/<name>/) are documents: their index follows.
// - its company secrets, sealed for the new company by the old company's
//   object, checked by the new one's: never in an answer, never in the clear here.
// - settings, where the new company has none of its own: the wallet cap,
//   the one-liner, stage and KPIs; the saved identity and postal address (company_identity), the
//   setup plan (setup-plan.ts) and the
//   DPA accepted (its last record, as accepted, with a dpa.accept entry in
//   the new company's activity) only when the new company is new (isNewTarget:
//   another company of the founder's may be another business; then they
//   are listed to confirm there). Its name, slug and description stay the
//   new company's.
// - its team: each member invited again with their role (they accept as
//   any invite; an admin waits for the founder's confirm link). Never added.
// Nothing is overwritten in the new company (a document, file, secret or
// setting of its own is kept, and named); the same call again goes on where
// it stopped (company_move_in in the new company's object) and is safe after
// it finished (it copies what came since). The old company is not deleted:
// next is deleteCompany, then updateCompany slug in the new one takes the
// old slug (slug-hold.ts).
// Same rules as the other kinds (mcp-move.ts): the founder owns both, over
// their own connection; both locked meanwhile (company-lock.ts); a dry run
// changes nothing.
import { planMissing } from "../platform/setup-plan";
import type { Env } from "../platform/types";
import type { McpCallAnswer } from "./mcp-tools";
import { findCompany, notFound, type McpCompany } from "./mcp-account";
import { companyDo } from "../platform/company-region";
import { lockCompany, type CompanyLock } from "../platform/company-lock";
import { getAccount } from "../capabilities/payments/stripe-connect";
import { sharedRead } from "../capabilities/payments/stripe-sharing";
import { liveNumbers, phoneAccount } from "../capabilities/phone/phone";
import { FILES_REPO } from "../capabilities/git/repos";
import { setCompanyCap } from "../capabilities/payments/wallet";
import { isAutoGrant, isBlocked } from "../platform/claude-org";
import { emailOf, recordAudit } from "../platform/audit";
import { DPA_ACTION } from "../platform/company-dpa";
import { moverSignIn, recordMove, type Mover } from "./mcp-move";
import { planMailMove } from "../capabilities/email/mail-move";
import { STILL_THEIRS, outsideDomain, wildcardsToMove } from "../capabilities/domains/domain-manage";

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
const readAnswer = (a: McpCallAnswer): Record<string, any> => ("content" in a ? JSON.parse((a.content[0] as { text: string }).text) : {});
const refused = (a: McpCallAnswer) => !("content" in a) || a.isError === true;
const isErr = (v: unknown): v is { error: string } => !!v && typeof v === "object" && typeof (v as { error?: unknown }).error === "string";

/** How much one call does before it answers "the same call again goes on"
 *  (a Worker's subrequests and time; tests set them small) */
export const COMPANY_MOVE_LIMITS = { ms: 25_000, steps: 300 };

/** The plan's own dry runs of its steps: so many at a time, and none started
 *  after ms (a company with a hundred apps answers within a call; a step not
 *  checked says so: its own dryRun before it runs). Tests set them small. */
export const PLAN_LIMITS = { ms: 20_000, parallel: 6 };

/** The move tool itself (mcp-move.ts runMoveTool), for each step's dry run */
type MoveTool = (env: Env, state: Mover, a: Record<string, any>) => Promise<McpCallAnswer>;
/** members invite in the new company (mcp-members.ts runMembersTool, as the founder) */
export type Invite = (a: Record<string, unknown>) => Promise<McpCallAnswer>;

export interface CompanyMoveOpts {
  move: MoveTool;
  invite?: Invite;
}

type Step = (step: string, a?: Record<string, unknown>) => Promise<any>;
function stepsOf(env: Env, companyId: string): Step {
  const stub = companyDo(env, companyId) as unknown as { moveStep(companyId: string, step: string, a: Record<string, unknown>): Promise<unknown> };
  return (step, a = {}) => stub.moveStep(companyId, step, a) as Promise<any>;
}

/** One call of the script */
export interface PlanStep {
  /** moveToCompany's arguments, as they are */
  args: Record<string, unknown>;
  what: string;
  /** What stops it now (its own dry run's answer, or checked here) */
  blockers?: string[];
  /** Its dry run's background estimate (an app) */
  background?: unknown;
  note?: string;
  /** false: the plan's time ran out before its own dry run (run that first) */
  checked?: false;
}

const NOT_ARGS = ["app", "as", "withDomains", "withPayments", "job", "cancel"];

export async function runCompanyMove(env: Env, state: Mover, a: Record<string, any>, o: CompanyMoveOpts): Promise<McpCallAnswer> {
  for (const k of NOT_ARGS) if (a[k] !== undefined) return fail(`${k} isn't for kind "company": the plan (dryRun: true) gives each app's, domain's and repo's own call.`);
  if (typeof a.from !== "string" || !a.from || typeof a.to !== "string" || !a.to) return fail("from and to: the two companies (slug or id; listCompanies)");
  // Only the founder's own connection (not a colleague's by their Claude organisation)
  if (isAutoGrant({ client_id: String((state.grant as { client_id?: unknown }).client_id ?? "") })) return fail("A whole company moves only over the founder's own connection.");
  const userId = state.grant.user_id;
  const [from, to] = await Promise.all([findCompany(env.DB, userId, a.from), findCompany(env.DB, userId, a.to)]);
  if (!from) return notFound(a.from);
  if (!to) return notFound(a.to);
  for (const c of [from, to]) if (c.role !== "owner") return fail(`Only between companies the founder owns: they are ${c.role === "admin" ? "an admin" : "a member"} of ${c.name}.`);
  if (from.id === to.id) return fail("from and to are the same company.");
  const name = typeof a.name === "string" ? a.name.trim().toLowerCase() : "";
  if (name !== from.slug && name !== from.id.toLowerCase() && name !== String(a.from).trim().toLowerCase()) return fail(`name: the company that moves, the same as from ("${from.slug}").`);
  const c = { env, state, from, to, o };
  if (a.dryRun === true) {
    const plan = await planOf(c, true);
    if (isErr(plan)) return fail(plan.error);
    return answer({ dryRun: true, kind: "company", from: from.slug, to: to.slug, ...plan, next: plan.blocked ? "Clear the blockers first (each says how), then ask for the plan again." : plan.unchecked ? "Run each step's args in order; a step with checked: false: its own dryRun (its args with dryRun: true) right before you run it, once the steps before it are done (an app in the background: the same call again until it says moved). Then the last step, again until done: true." : "Run each step's args in order (each app's own dryRun first is fine; an app in the background: the same call again until it says moved). Then the last step, again until done: true." });
  }
  return runRest(c);
}

interface Ctx {
  env: Env;
  state: Mover;
  from: McpCompany;
  to: McpCompany;
  o: CompanyMoveOpts;
}

const all = async <T>(env: Env, sql: string, ...args: unknown[]): Promise<T[]> => ((await env.DB.prepare(sql).bind(...args).all<T>().catch(() => ({ results: [] as T[] }))).results || []) as T[];
const first = async <T>(env: Env, sql: string, ...args: unknown[]): Promise<T | null> => (await env.DB.prepare(sql).bind(...args).first<T>().catch(() => null)) ?? null;

// ---------- The plan ----------

/** What the old company still has that moves by another kind, in order,
 *  each dry-run (dry: false skips those: only whether anything is left). */
async function planOf(c: Ctx, dry: boolean): Promise<{ error: string } | Record<string, any>> {
  const { env, from, to } = c;
  const src = stepsOf(env, from.id);
  const left = await src("companyLeft");
  if (isErr(left)) return left;
  const base = { from: from.slug, to: to.slug };
  const dryRun = async (args: Record<string, unknown>): Promise<{ error?: string; d: Record<string, any> }> => {
    const r = await c.o.move(env, c.state, { ...args, ...base, dryRun: true }).catch((e: unknown) => answer({ error: String((e as Error)?.message || e).slice(0, 300) }, true));
    const d = readAnswer(r);
    return refused(r) ? { error: String(d.error ?? "refused"), d } : { d };
  };
  const steps: PlanStep[] = [];
  // Each step's own dry run, queued and run at the end a few at a time
  // within PLAN_LIMITS (read-only, so their order doesn't matter)
  const checks: { step: PlanStep; run: () => Promise<void> }[] = [];
  const check = (step: PlanStep, run: () => Promise<void>) => {
    if (dry) checks.push({ step, run });
  };

  // The phone, and the app that answers it (it moves with the phone)
  const phone = await phoneAccount(env.DB, from.id).catch(() => null);
  const phoneLive = !!phone?.account_sid && phone.status !== "closed";
  const numbers = phoneLive ? await liveNumbers(env.DB, from.id).catch(() => []) : [];
  const phoneApp = numbers.find((n) => n.app)?.app ?? null;

  // The apps: those that use Stripe last; the old company's own account
  // (stripe-move.ts) along with them, when the new one has none
  const apps = (left.apps as { name: string }[]).map((x) => x.name).filter((n) => n !== phoneApp);
  const users = (await src("stripeApps").catch(() => null)) as { apps?: string[]; links?: string[] } | null;
  const paying = new Set([...(users?.apps ?? []), ...(users?.links ?? [])]);
  const ordered = [...apps.filter((n) => !paying.has(n)), ...apps.filter((n) => paying.has(n))];
  const payingHere = ordered.filter((n) => paying.has(n));
  const [ownLive, ownTest, theirsLive, theirsTest] = await Promise.all(
    [
      [from.id, "live"],
      [from.id, "test"],
      [to.id, "live"],
      [to.id, "test"]
    ].map(([id, mode]) => getAccount(env.DB, id, mode as "live" | "test").catch(() => null))
  );
  // (what it sold on the founder's own account goes the same way, unless it moved)
  const sells = !!(await sharedRead(() => env.DB.prepare(`SELECT 1 AS x FROM stripe_shared_company WHERE company_id = ? AND moved_to IS NULL`).bind(from.id).first(), null));
  const own = !!(ownLive || ownTest) || sells;
  // (with those, what stops it is its own dry run's answer)
  const theirs = !!(theirsLive || theirsTest) && !sells;
  // Several apps use it: they move together with it (kind "payments")
  const together = own && !theirs && payingHere.length > 1 ? payingHere : [];
  const withPaymentsApp = own && !theirs && payingHere.length === 1 ? payingHere[0] : null;
  const hostsOf = new Map<string, string[]>();
  for (const h of await all<{ hostname: string; app_name: string }>(env, `SELECT hostname, app_name FROM custom_domain WHERE company_id = ? AND added_by IS NULL ORDER BY hostname`, from.id)) {
    hostsOf.set(h.app_name, [...(hostsOf.get(h.app_name) ?? []), h.hostname]);
  }
  // Every subdomain of a zone to an app (domain-catchall.ts): with that app
  for (const z of await all<{ zone: string; app_name: string }>(env, `SELECT zone, app_name FROM domain_catchall WHERE company_id = ? AND state != 'removing' ORDER BY zone`, from.id)) {
    hostsOf.set(z.app_name, [...(hostsOf.get(z.app_name) ?? []), `*.${z.zone}`]);
  }
  for (const app of ordered.filter((n) => !together.includes(n))) {
    const hosts = (hostsOf.get(app) ?? []).map((hostname) => ({ hostname }));
    const args: Record<string, unknown> = { kind: "app", name: app, ...base, ...(hosts.length ? { withDomains: true } : {}), ...(app === withPaymentsApp ? { withPayments: true } : {}) };
    const step: PlanStep = { args, what: `the app ${app}${hosts.length ? ` with ${hosts.map((h) => h.hostname).join(", ")}` : ""}${app === withPaymentsApp ? ` and ${from.slug}'s ${ownLive || ownTest ? "own Stripe account" : "live sales"}` : ""}` };
    check(step, async () => {
      const r = await dryRun(args);
      if (r.error) (step.blockers ??= []).unshift(r.error);
      else if (r.d.background) step.background = r.d.background;
    });
    if (dry && own && theirs && paying.has(app)) (step.blockers ??= []).push(`${app} uses ${from.slug}'s own Stripe account, and ${to.slug} has one too: two Stripe accounts can't merge. Moved without it, its payments run on ${to.slug}'s account; ${from.slug}'s stays and ends with deleteCompany. Say so to the founder, or close one of the accounts first.`);
    steps.push(step);
  }
  if (together.length) {
    const hosts = together.flatMap((n) => hostsOf.get(n) ?? []);
    const step: PlanStep = {
      args: { kind: "payments", name: from.slug, ...base },
      what: `${from.slug}'s ${ownLive || ownTest ? "own Stripe account" : "live sales"} with the ${together.length} apps that use it (${together.join(", ")})${hosts.length ? ` and their domains (${hosts.join(", ")})` : ""}, all at once`
    };
    check(step, async () => {
      const r = await dryRun(step.args);
      if (r.error) (step.blockers ??= []).unshift(r.error);
      else if (r.d.background) step.background = r.d.background;
    });
    steps.push(step);
  }

  // The phone, after the other apps: it takes the app that answers it (and
  // that app's own domains), before the domains whose addresses it serves
  if (phoneLive) {
    const step: PlanStep = { args: { kind: "phone", name: "phone", ...base }, what: `the phone (${numbers.map((n) => n.number).join(", ") || "its account"})${phoneApp ? ` with the app ${phoneApp}` : ""}` };
    check(step, async () => {
      const d = await dryRun(step.args);
      if (d.error) (step.blockers ??= []).unshift(d.error);
      else if (d.d.background) step.background = d.d.background;
    });
    steps.push(step);
  }

  // No app of it takes payments (they moved before, or the phone's does):
  // what it sold on the founder's own account, on its own
  if (sells && !payingHere.length) {
    const step: PlanStep = { args: { kind: "payments", name: from.slug, ...base }, what: `what ${from.slug} sold on the founder's own Stripe account (subscriptions, payment links), so Stripe's events for it reach ${to.slug}` };
    if (!phoneApp || !paying.has(phoneApp))
      check(step, async () => {
        const r = await dryRun(step.args);
        if (r.error) (step.blockers ??= []).unshift(r.error);
      });
    steps.push(step);
  }

  // The domains: after the apps and the phone (their addresses go with them), then the registration
  const regs = await all<{ domain: string; state: string }>(env, `SELECT domain, state FROM domain_registration WHERE company_id = ? AND state IN ('paid', 'registering', 'registered') ORDER BY domain`, from.id);
  const mails = await all<{ domain: string }>(env, `SELECT domain FROM mail_domain WHERE company_id = ? AND status != 'failed'`, from.id);
  /** The email domains that go with a domain */
  const movingMail: string[] = [];
  const wilds = await all<{ zone: string }>(env, `SELECT zone FROM domain_wildcard WHERE company_id = ?`, from.id);
  const under = (host: string, domain: string) => host === domain || host.endsWith("." + domain);
  // Registered elsewhere: with its DNS here, or only its email (domain-manage.ts outsideDomain)
  const zones = await all<{ domain: string }>(env, `SELECT zone AS domain FROM owned_zone o WHERE company_id = ? AND ${STILL_THEIRS}`, from.id);
  const outside: string[] = [];
  for (const { domain } of [...zones, ...mails].sort((a, b) => a.domain.length - b.domain.length || a.domain.localeCompare(b.domain))) {
    if (!regs.some((r) => under(domain, r.domain)) && !outside.some((o) => under(domain, o))) outside.push(domain);
  }
  for (const r of [...regs.map((x) => ({ ...x, here: true })), ...outside.map((domain) => ({ domain, state: "registered", here: false }))]) {
    const step: PlanStep = { args: { kind: "domain", name: r.domain, ...base }, what: `the domain ${r.domain} (${r.here ? "its registration and renewals" : zones.some((z) => under(z.domain, r.domain)) ? "its DNS here; its registrar stays" : "its email; its registrar and DNS stay"})` };
    const blockers: string[] = [];
    if (r.state !== "registered") blockers.push(`${r.domain} isn't registered yet (${r.state}): move it once it is.`);
    // Its email setup goes along with it (mail-move.ts); what would stop that
    // is checked here too, as the domain's own dry run can't run before its
    // addresses moved with their apps
    const mail = mails.filter((m) => under(m.domain, r.domain));
    if (mail.length) movingMail.push(...mail.map((m) => m.domain));
    const mailCheck = mail.length && r.state === "registered" ? () => planMailMove(env, { from, to, domains: mail.map((m) => m.domain) }) : null;
    const wild = wilds.filter((w) => under(w.zone, r.domain));
    // Its "*" goes along (domain-manage.ts), unless the new company has one there too
    const star = wild.length ? await wildcardsToMove(env.DB, from, to, r.domain) : null;
    if (star && "error" in star) blockers.push(star.error);
    const onItsWay = r.here ? null : await outsideDomain(env.DB, from, r.domain);
    if (onItsWay && "error" in onItsWay) blockers.push(onItsWay.error);
    const on = await all<{ hostname: string }>(env, `SELECT hostname FROM custom_domain WHERE company_id = ? AND (hostname = ? OR hostname LIKE ?)`, from.id, r.domain, "%." + r.domain);
    const notes: string[] = [];
    if (on.length) notes.push(`Its addresses (${on.map((h) => h.hostname).join(", ")}) move with their apps first; then this moves the ${r.here ? "registration" : "rest"}.`);
    if (mail.length) notes.push(`Its email setup on ${mail.map((m) => m.domain).join(", ")} goes along (the same sending setup and records, no gap; its mail history stays in ${from.slug}).`);
    if (wild.length) notes.push(`Its ${wild.map((w) => `"*.${w.zone}"`).join(", ")} goes along (as proven as it is here).`);
    if (notes.length) step.note = notes.join(" ");
    if (blockers.length && dry) step.blockers = blockers;
    if (!blockers.length && r.state === "registered") {
      // With email: its email's own check (the domain's own dry run would
      // want the apps its mail goes to in the target already, which earlier
      // steps of this plan move); else, without addresses on apps, the
      // domain's own dry run
      if (!mailCheck && !on.length) {
        check(step, async () => {
          const d = await dryRun(step.args);
          if (d.error) (step.blockers ??= []).push(d.error);
        });
      } else if (mailCheck) {
        check(step, async () => {
          const m = await mailCheck().catch((e: unknown) => ({ error: String((e as Error)?.message || e).slice(0, 300) }));
          if ("error" in m) (step.blockers ??= []).push(m.error);
        });
      }
    }
    steps.push(step);
  }

  // The repos
  const repos = (await all<{ name: string }>(env, `SELECT name FROM company_repo WHERE company_id = ? ORDER BY name`, from.id)).map((r) => r.name).filter((n) => n !== FILES_REPO);
  for (const repo of repos) {
    const step: PlanStep = { args: { kind: "repo", name: repo, ...base }, what: `the repo ${repo} with its whole history` };
    check(step, async () => {
      const d = await dryRun(step.args);
      if (d.error) (step.blockers ??= []).push(d.error);
    });
    steps.push(step);
  }

  // The steps' own dry runs, a few at a time; none started after the time is up
  const unchecked = await runChecks(checks);

  const before = steps.length;
  const carries = await carriesOf(c, left);
  steps.push({ args: { kind: "company", name: from.slug, ...base }, what: "the rest: documents, files, secrets, settings, team (the same call again until done: true)" });
  const blocked = steps.some((s) => s.blockers?.length);
  return {
    ...(before ? { left: before } : {}),
    steps,
    ...(blocked ? { blocked: true } : {}),
    ...(unchecked ? { unchecked: `${unchecked} step${unchecked === 1 ? "" : "s"} (checked: false) not dry-run here: the plan's time ran out. Run each one's own dryRun right before you run it, after the steps before it.` } : {}),
    carries,
    stays: await staysOf(c, (await settingsOf(c)).confirm, movingMail),
    afterwards: [`deleteCompany {company: "${from.slug}"}: its first call lists what goes, the second (with its code, on the founder's yes) deletes it.`, `Then updateCompany {company: "${to.slug}", slug: "${from.slug}"}: the new company takes the old slug.`],
    recipe: "readSkill start-my-business move-company.md"
  };
}

/** Each step's queued dry run, PLAN_LIMITS.parallel at a time; one not
 *  started by PLAN_LIMITS.ms is marked checked: false. How many weren't. */
async function runChecks(checks: { step: PlanStep; run: () => Promise<void> }[]): Promise<number> {
  const until = Date.now() + PLAN_LIMITS.ms;
  let next = 0;
  let skipped = 0;
  const worker = async () => {
    while (next < checks.length) {
      const c = checks[next++];
      if (Date.now() >= until) {
        c.step.checked = false;
        skipped++;
        continue;
      }
      await c.run().catch((e: unknown) => {
        (c.step.blockers ??= []).push(`Its dry run failed: ${String((e as Error)?.message || e).slice(0, 200)}`);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(PLAN_LIMITS.parallel, checks.length)) }, worker));
  return skipped;
}

/** What the last step carries, in words (counts, never values) */
async function carriesOf(c: Ctx, left: Record<string, any>): Promise<Record<string, unknown>> {
  const { env, from, to } = c;
  const s = await settingsOf(c);
  const members = await membersOf(c);
  return {
    documents: `${left.outsideApps} document${left.outsideApps === 1 ? "" : "s"} (${mb(left.outsideBytes)}) outside the apps' folders, with each one's revision number and source mark${left.documents > left.outsideApps ? `; ${left.documents - left.outsideApps} more in apps' folders move with their apps` : ""}`,
    files: `${left.files}${left.filesMore ? "+" : ""} stored file${left.files === 1 ? "" : "s"} (${mb(left.fileBytes)}), into ${to.slug}'s region`,
    secrets: left.secrets.length ? `${left.secrets.length} company secret${left.secrets.length === 1 ? "" : "s"} (${(left.secrets as string[]).join(", ")}), values never shown` : "no company secrets",
    settings: [...s.carry.map((x) => `${x} (${to.slug} has none)`), ...s.kept.map((x) => `${x}: ${to.slug}'s own stays`)],
    team: members.length ? members.map((m) => `${m.email} invited again as ${m.role === "admin" ? "an admin (waits for the founder's confirm link)" : "a member"}`) : ["nobody besides the founder"],
    ...(from.name !== to.name ? { name: `${to.slug} keeps its own name, slug and description` } : {})
  };
}

const mb = (bytes: number) => `${(Number(bytes || 0) / 1048576).toFixed(1)} MB`;

/** What stays with the old company (and goes with deleteCompany); first
 *  the legal entity's settings not copied (confirm in the target) */
async function staysOf(c: Ctx, confirm: string[] = [], movingMail: string[] = []): Promise<string[]> {
  const { env, from } = c;
  const n = async (sql: string) => Number((await first<{ n: number }>(env, sql, from.id))?.n) || 0;
  const [social, ads, invites] = await Promise.all([
    n(`SELECT COUNT(*) AS n FROM social_account WHERE company_id = ?`),
    n(`SELECT COUNT(*) AS n FROM ad_account WHERE company_id = ?`),
    n(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ${Date.now()}`)
  ]);
  return [
    ...confirm.map((x) => `confirm in the target: ${x}`),
    `social accounts${social ? ` (${social})` : ""}: connectSocial again in the new company`,
    `ads${ads ? ` (${ads} account${ads === 1 ? "" : "s"})` : ""} and the ad balance`,
    "the company's own analytics history (each app's moves with it)",
    movingMail.length
      ? `the mail archive (inbox, sent, threads); the email setup on ${movingMail.join(", ")} goes with its domain`
      : "the company's email and its mail archive",
    "the chat, the activity log and the company log",
    "open approvals and cards",
    "newsletter subscribers (they said yes to that company)",
    "the old company's own Stripe account when no app takes it along (withPayments)",
    "approval rules (the posting rule, apps' live Stripe rules): the founder gives them again in the new company",
    "the old company's trash",
    ...(invites ? [`${invites} open invite${invites === 1 ? "" : "s"} nobody accepted yet: invite them in the new company if still wanted`] : [])
  ];
}

// ---------- Settings ----------

const IDENTITY_COLS = ["name", "organization", "email", "phone", "street", "city", "postal_code", "state", "country"] as const;
/** Migration 0214: carried where the table has them */
const IDENTITY_MORE = ["legal_form", "registration_number", "role", "trade_name", "registration_for", "role_for"] as const;
const DPA_COLS = ["legal_name", "reg_no", "address", "contact_email", "dpa_version", "dpa_hash", "accepted_by", "accepted_by_email", "accepted_at"] as const;

/** How long before the first move into it a company counts as made for the
 *  move (the recipe makes it, then starts moving at once) */
export const NEW_TARGET_DAYS = 7;
/** The legal entity's settings (who the business is: the saved identity and
 *  postal address, the DPA) and what fits only that business (the setup
 *  plan): copied only into a new company */
const ENTITY_SETTINGS = ["the saved identity and postal address", "the DPA accepted", "the setup plan"];

/** The new company was made for this move: made at most NEW_TARGET_DAYS
 *  before the first move into it from the old one (its activity), or before
 *  now when none came yet. An older company of the founder's may be another
 *  business (another legal entity): its identity and DPA are the founder's
 *  to confirm there. */
async function isNewTarget(c: Ctx): Promise<boolean> {
  const { env, from, to } = c;
  const made = await first<{ created_at: string | null }>(env, `SELECT created_at FROM "company" WHERE id = ?`, to.id);
  const firstMove = await first<{ at: string | null }>(env, `SELECT MIN(at) AS at FROM company_audit WHERE company_id = ? AND action = 'move' AND ok = 1 AND detail LIKE ?`, to.id, `%: ${from.slug} -> ${to.slug}%`);
  const start = firstMove?.at ? Date.parse(firstMove.at) : Date.now();
  const at = Date.parse(String(made?.created_at ?? ""));
  return Number.isFinite(at) && Number.isFinite(start) && at >= start - NEW_TARGET_DAYS * 86_400_000;
}
const confirmThere = (c: Ctx, label: string) =>
  label === "the DPA accepted"
    ? `the DPA accepted: ${c.to.slug} is older than this move, so maybe another business: accept the DPA there if it is the same one`
    : label === "the setup plan"
      ? `the setup plan: ${c.to.slug} is older than this move, so maybe another business: it keeps its own; write the plan there again if it is the same one`
      : `${label}: ${c.to.slug} is older than this move, so maybe another business: save it there if it is the same one`;

/** Which settings the old company has, and whether the new one has its own */
async function settingsOf(c: Ctx): Promise<{ carry: string[]; kept: string[]; confirm: string[] }> {
  const { env, from, to } = c;
  const has = async (sql: string, id: string) => !!(await first(env, sql, id));
  const pairs: [string, string][] = [
    ["the saved identity and postal address", `SELECT 1 AS x FROM company_identity WHERE company_id = ?`],
    ["the DPA accepted", `SELECT 1 AS x FROM company_dpa WHERE company_id = ? AND deleted_at IS NULL`],
    ["the wallet cap", `SELECT 1 AS x FROM wallet_company WHERE company_id = ?`],
    ["the one-liner, stage and KPIs", `SELECT 1 AS x FROM "company" WHERE id = ? AND (context_line IS NOT NULL OR context_stage IS NOT NULL OR context_kpis IS NOT NULL)`],
    // (before migration 0208 the query fails: has() reads it as none)
    ["the setup plan", `SELECT 1 AS x FROM "company" WHERE id = ? AND (setup_plan IS NOT NULL OR setup_hidden IS NOT NULL)`]
  ];
  const carry: string[] = [];
  const kept: string[] = [];
  const confirm: string[] = [];
  const isNew = await isNewTarget(c);
  for (const [label, sql] of pairs) {
    if (!(await has(sql, from.id))) continue;
    if (await has(sql, to.id)) kept.push(label);
    else if (!isNew && ENTITY_SETTINGS.includes(label)) confirm.push(confirmThere(c, label));
    else carry.push(label);
  }
  return { carry, kept, confirm };
}

/** Copy the settings the new company has none of. What was carried, and what stayed its own. */
async function carrySettings(c: Ctx): Promise<{ carried: string[]; already: string[]; kept: string[]; confirm: string[]; errors: string[] }> {
  const { env, from, to, state } = c;
  const db = env.DB;
  const carried: string[] = [];
  const already: string[] = [];
  const kept: string[] = [];
  const confirm: string[] = [];
  const isNew = await isNewTarget(c);
  const errors: string[] = [];
  const now = new Date().toISOString();
  /** The new company's own: the same as the old one's (an earlier call carried it), or its own */
  const same = (a: Record<string, unknown> | null, b: Record<string, unknown>, cols: readonly string[]) => (a && cols.every((k) => (a[k] ?? null) === (b[k] ?? null)) ? "already" : "kept");
  const tryIt = async (label: string, f: () => Promise<"carried" | "already" | "kept" | null>) => {
    try {
      const r = await f();
      if (r === "carried") carried.push(label);
      else if (r === "already") already.push(label);
      else if (r === "kept") kept.push(label);
    } catch (e) {
      errors.push(`${label}: ${String((e as Error)?.message || e).slice(0, 160)}`);
    }
  };
  await tryIt("the saved identity and postal address", async () => {
    const r = await db.prepare(`SELECT * FROM company_identity WHERE company_id = ?`).bind(from.id).first<Record<string, unknown>>();
    if (!r) return null;
    const cols = [...IDENTITY_COLS, ...IDENTITY_MORE.filter((k) => k in r)];
    const there = await db.prepare(`SELECT ${cols.join(", ")} FROM company_identity WHERE company_id = ?`).bind(to.id).first<Record<string, unknown>>();
    if (there) return same(there, r, cols);
    if (!isNew) {
      confirm.push(confirmThere(c, "the saved identity and postal address"));
      return null;
    }
    await db
      .prepare(`INSERT INTO company_identity (company_id, ${cols.join(", ")}, updated_by, updated_at) VALUES (?, ${cols.map(() => "?").join(", ")}, 'move', ?)`)
      .bind(to.id, ...cols.map((k) => r[k] ?? null), now)
      .run();
    return "carried";
  });
  await tryIt("the DPA accepted", async () => {
    const r = await db.prepare(`SELECT ${DPA_COLS.join(", ")} FROM company_dpa WHERE company_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`).bind(from.id).first<Record<string, unknown>>();
    if (!r) return null;
    const there = await db.prepare(`SELECT ${DPA_COLS.join(", ")} FROM company_dpa WHERE company_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`).bind(to.id).first<Record<string, unknown>>();
    if (there) return same(there, r, DPA_COLS);
    if (!isNew) {
      confirm.push(confirmThere(c, "the DPA accepted"));
      return null;
    }
    // As accepted (who, when, which version and text): the same business, moved; said in its activity
    await db
      .prepare(`INSERT INTO company_dpa (company_id, ${DPA_COLS.join(", ")}, via) VALUES (?, ${DPA_COLS.map(() => "?").join(", ")}, 'move')`)
      .bind(to.id, ...DPA_COLS.map((k) => r[k] ?? null))
      .run();
    await recordAudit(db, {
      companyId: to.id,
      kind: "mcp",
      actorId: state.grant.user_id,
      label: await emailOf(db, state.grant.user_id),
      via: state.grant.client_name ?? null,
      signedIn: moverSignIn(state),
      action: DPA_ACTION,
      detail: `version ${r.dpa_version}: ${r.legal_name} (by move from ${from.id}, as accepted there ${r.accepted_at})`.slice(0, 400)
    });
    return "carried";
  });
  await tryIt("the wallet cap", async () => {
    const r = await db.prepare(`SELECT cap_cents FROM wallet_company WHERE company_id = ?`).bind(from.id).first<{ cap_cents: number }>();
    if (!r) return null;
    const there = await db.prepare(`SELECT cap_cents FROM wallet_company WHERE company_id = ?`).bind(to.id).first<Record<string, unknown>>();
    if (there) return same(there, r, ["cap_cents"]);
    await setCompanyCap(db, state.grant.user_id, to.id, Number(r.cap_cents));
    return "carried";
  });
  await tryIt("the one-liner, stage and KPIs", async () => {
    const r = await db.prepare(`SELECT context_line, context_stage, context_kpis, context_source FROM "company" WHERE id = ?`).bind(from.id).first<Record<string, string | null>>();
    if (!r || (r.context_line == null && r.context_stage == null && r.context_kpis == null)) return null;
    const t = await db.prepare(`SELECT context_line, context_stage, context_kpis FROM "company" WHERE id = ?`).bind(to.id).first<Record<string, string | null>>();
    if (t && (t.context_line != null || t.context_stage != null || t.context_kpis != null)) return same(t, r, ["context_line", "context_stage", "context_kpis"]);
    await db
      .prepare(`UPDATE "company" SET context_line = ?, context_stage = ?, context_kpis = ?, context_source = ?, context_updated_at = ? WHERE id = ? AND context_line IS NULL AND context_stage IS NULL AND context_kpis IS NULL`)
      .bind(r.context_line, r.context_stage, r.context_kpis, r.context_source ?? "founder", now, to.id)
      .run();
    return "carried";
  });
  // The setup plan (setup-plan.ts): the AI's items and what the founder clicked away, where the new company has neither
  await tryIt("the setup plan", async () => {
    // (before migration 0208: none to carry)
    const r = await db
      .prepare(`SELECT setup_plan, setup_source, setup_at, setup_hidden FROM "company" WHERE id = ?`)
      .bind(from.id)
      .first<Record<string, string | null>>()
      .catch((e) => (planMissing(e) ? null : Promise.reject(e)));
    if (!r || (r.setup_plan == null && r.setup_hidden == null)) return null;
    const t = await db.prepare(`SELECT setup_plan, setup_hidden FROM "company" WHERE id = ?`).bind(to.id).first<Record<string, string | null>>();
    if (t && (t.setup_plan != null || t.setup_hidden != null)) return same(t, r, ["setup_plan", "setup_hidden"]);
    // (another company of the founder's may be another business)
    if (!isNew) {
      confirm.push(confirmThere(c, "the setup plan"));
      return null;
    }
    await db
      .prepare(`UPDATE "company" SET setup_plan = ?, setup_source = ?, setup_at = ?, setup_hidden = ? WHERE id = ? AND setup_plan IS NULL AND setup_hidden IS NULL`)
      .bind(r.setup_plan, r.setup_source, r.setup_at, r.setup_hidden, to.id)
      .run();
    return "carried";
  });
  return { carried, already, kept, confirm, errors };
}

// ---------- The team ----------

async function membersOf(c: Ctx): Promise<{ userId: string; email: string; role: string; why: string }[]> {
  const rows = await all<{ user_id: string; role: string; email: string; why: string | null }>(
    c.env,
    `SELECT m.user_id, m.role, u.email,
       (SELECT i.why FROM company_invite i WHERE i.company_id = m.company_id AND i.accepted_by = m.user_id ORDER BY i.accepted_at DESC LIMIT 1) AS why
     FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? ORDER BY u.email`,
    c.from.id
  );
  return rows.filter((r) => r.user_id !== c.state.grant.user_id && r.email).map((r) => ({ userId: r.user_id, email: String(r.email).toLowerCase(), role: r.role === "admin" ? "admin" : "member", why: r.why ?? "" }));
}

/** Each member of the old company invited again (never added): who is in
 *  the new one already, blocked there (taken out of its team: claude-org.ts
 *  isBlocked) or was ever invited there (open, accepted, revoked or expired:
 *  the new company's own decision, or an earlier call's) is left as is. */
async function reinvite(c: Ctx): Promise<{ email: string; role: string; result: string; confirmUrl?: string }[]> {
  const out: { email: string; role: string; result: string; confirmUrl?: string }[] = [];
  for (const m of await membersOf(c)) {
    const inTeam = await first(c.env, `SELECT 1 AS x FROM company_member WHERE company_id = ? AND user_id = ?`, c.to.id, m.userId);
    if (inTeam) {
      out.push({ email: m.email, role: m.role, result: "in the team already" });
      continue;
    }
    if (await isBlocked(c.env.DB, c.to.id, m.email).catch(() => true)) {
      out.push({ email: m.email, role: m.role, result: `not invited: taken out of ${c.to.slug}'s team before (the founder can invite them there again)` });
      continue;
    }
    const invited = await first<{ open: number }>(c.env, `SELECT MAX(CASE WHEN accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS open FROM company_invite WHERE company_id = ? AND lower(email) = ? HAVING COUNT(*) > 0`, Date.now(), c.to.id, m.email);
    if (invited) {
      out.push({ email: m.email, role: m.role, result: invited.open ? "invited already" : `not invited: invited to ${c.to.slug} before (revoked, expired or left); the founder can invite them there again` });
      continue;
    }
    if (!c.o.invite) {
      out.push({ email: m.email, role: m.role, result: `not invited here: manageTeam invite {company: "${c.to.slug}", email: "${m.email}", role: "${m.role}"}` });
      continue;
    }
    const r = await c.o.invite({ action: "invite", company: c.to.id, email: m.email, role: m.role, why: m.why }).catch((e: unknown) => answer({ error: String((e as Error)?.message || e).slice(0, 200) }, true));
    const d = readAnswer(r);
    if (refused(r)) out.push({ email: m.email, role: m.role, result: `not invited: ${String(d.error ?? "refused").slice(0, 300)}` });
    else if (d.waiting && d.confirmUrl) out.push({ email: m.email, role: m.role, result: "waits for the founder's confirm (an admin)", confirmUrl: String(d.confirmUrl) });
    else if (d.waiting) out.push({ email: m.email, role: m.role, result: "invited; it goes out by itself later (team shows it)" });
    else out.push({ email: m.email, role: m.role, result: d.emailed === false ? "invited; the email didn't go out: team shows the invite" : "invited (emailed)" });
  }
  return out;
}

// ---------- The rest ----------

async function runRest(c: Ctx): Promise<McpCallAnswer> {
  const { env, from, to } = c;
  const src = stepsOf(env, from.id);
  const dst = stepsOf(env, to.id);
  // What moves by another kind must be gone first
  const left = await planOf(c, false);
  if (isErr(left)) return fail(left.error);
  if (left.left) {
    const plan = await planOf(c, true);
    const steps = isErr(plan) ? left.steps : plan.steps;
    return fail(`${from.slug} still has what moves by its own call (apps, domains, repos, the phone): run these steps first, then this one again.`, { steps: (steps as PlanStep[]).filter((s) => s.args.kind !== "company") });
  }
  const locks: CompanyLock[] = [];
  try {
    for (const co of [from, to]) {
      const l = await lockCompany(env.DB, co.id, "move");
      if ("busy" in l) return fail(l.busy === "delete" ? `${co.name} is being deleted: nothing moved.` : `${co.name} is locked by another operation: nothing moved. Try again in a minute.`);
      locks.push(l);
    }
    const until = Date.now() + COMPANY_MOVE_LIMITS.ms;
    let budget = COMPANY_MOVE_LIMITS.steps;
    const more = () => budget > 0 && Date.now() < until;

    // The company secrets: sealed for the new company there, checked here
    const out = await src("companySecretsOut", { to: to.id });
    if (isErr(out)) return fail(`Not moved: ${out.error}`);
    const sin = out.sealed.length ? await dst("companySecretsIn", { sealed: out.sealed }) : { added: [], already: [], kept: [] };
    if (isErr(sin)) return fail(`Not moved: ${sin.error}`);
    const secrets = { added: sin.added, already: sin.already, ...(sin.kept.length ? { kept: sin.kept, keptNote: `${to.slug} has its own value for these: kept (manageSecret there to change it)` } : {}), ...(out.unreadable.length ? { unreadable: out.unreadable } : {}) };

    const settings = await carrySettings(c);

    // Documents, then files: a page at a time, where the last call stopped
    let st = await dst("companyMoveIn", { from: from.id });
    if (isErr(st)) return fail(`Not moved: ${st.error}`);
    if (st.docsDone && st.filesDone) st = await dst("companyMoveIn", { from: from.id, restart: true });
    const docs = { copied: 0, already: 0, bytes: 0, conflicts: [] as string[] };
    let cursor: string | null = st.docsCursor;
    let docsDone = !!st.docsDone;
    while (!docsDone && more()) {
      budget -= 2;
      const page = await src("docsOut", { cursor });
      if (isErr(page)) return fail(`Stopped: ${page.error} The same call again goes on.`);
      const r = await dst("docsIn", { from: from.id, docs: page.docs, cursor: page.cursor });
      if (isErr(r)) return fail(`Stopped: ${r.error} The same call again goes on.`);
      docs.copied += r.copied;
      docs.already += r.already;
      docs.bytes += r.bytes;
      docs.conflicts.push(...r.conflicts);
      cursor = page.cursor;
      docsDone = !cursor;
    }
    const files = { copied: 0, already: 0, bytes: 0, conflicts: [] as string[] };
    let fcursor: string | null = st.filesCursor;
    let filesDone = !!st.filesDone;
    while (docsDone && !filesDone && more()) {
      budget -= 1;
      const r = await dst("companyFilesPage", { from: from.id, cursor: fcursor });
      if (isErr(r)) return fail(`Stopped: ${r.error} The same call again goes on.`);
      files.copied += r.copied;
      files.already += r.already;
      files.bytes += r.bytes;
      files.conflicts.push(...r.conflicts);
      fcursor = r.cursor;
      filesDone = !fcursor;
    }
    const done = docsDone && filesDone;
    // The team last, once the rest is there
    const team = done ? await reinvite(c) : [];
    await recordMove({ env, state: c.state, from, to, name: from.slug, dryRun: false }, "company", true, done ? "the rest of the company (documents, files, secrets, settings, team)" : "part of the company's documents and files");
    const list = (l: string[]) => (l.length > 20 ? [...l.slice(0, 20), `and ${l.length - 20} more`] : l);
    return answer({
      moved: true,
      done,
      kind: "company",
      from: from.slug,
      to: to.slug,
      documents: { copied: docs.copied, already: docs.already, MB: Math.round(docs.bytes / 104857.6) / 10, ...(docs.conflicts.length ? { conflicts: list(docs.conflicts), conflictsNote: `${to.slug} has a document at these paths with other text (its own, or one of the two changed since an earlier call): kept; ${from.slug}'s stays there until its delete: read both and ask the founder which to keep` } : {}), ...(docsDone ? {} : { more: true }) },
      files: { copied: files.copied, already: files.already, MB: Math.round(files.bytes / 104857.6) / 10, ...(files.conflicts.length ? { conflicts: list(files.conflicts), conflictsNote: `${to.slug} has its own file at these paths: kept` } : {}), ...(filesDone ? {} : { more: true }) },
      secrets,
      settings: {
        carried: settings.carried,
        ...(settings.already.length ? { already: settings.already } : {}),
        ...(settings.kept.length ? { kept: settings.kept.map((x) => `${x}: ${to.slug}'s own`) } : {}),
        ...(settings.errors.length ? { errors: settings.errors } : {}),
        ...(settings.carried.concat(settings.already).some((x) => x.startsWith("the wallet cap")) ? { walletCapNote: `Each company has its own cap a month: until ${from.slug} is deleted, both can spend up to theirs this month.` } : {})
      },
      ...(done ? { team } : {}),
      stays: await staysOf(c, settings.confirm),
      next: done
        ? `Check ${to.slug} (listApps, listFiles, listSecrets, team), then deleteCompany {company: "${from.slug}"} (its first call lists what goes; the second, with its code, on the founder's yes), then updateCompany {company: "${to.slug}", slug: "${from.slug}"}. Tell the founder in one line.`
        : "Not all of it yet: the same call again goes on where it stopped."
    });
  } finally {
    for (const l of locks) await l.release();
  }
}
