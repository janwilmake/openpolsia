// The move tool: one domain, app, repo or the phone to another company of the
// same owner, one at a time (they aren't always tied to one folder: an app,
// its repo and its domains each move on their own; the phone takes the app
// that answers it along: phone-move.ts). An account tool: it spans
// two companies, so it runs here in the worker and drives each company DO's
// half (CompanyDO.moveStep: app-move.ts, repos.ts) and the domain rows in D1
// (domain-manage.ts planDomainMove, applyDomainMove).
//
// Rules for every kind: the founder owns both companies; a name that exists
// in the target is refused (an app or a repo gets another one only with
// `as`, which also renames an app inside one company; a repo there with the
// same history counts as moved already); nothing is lost: copied into
// the target, checked there, only then taken out of the source (into its
// trash for 7 days, so restoreFromTrash there undoes the source side); a
// failure before the switch deletes the target's copy again and leaves the
// source as it was. Neither company can be deleted meanwhile, and nothing
// moves in or out of one that is being deleted (company-lock.ts). dryRun
// says what would move and what would stay. Each move is recorded in both
// companies' activity (team activity) and noted in their chats. Secret
// values never leave the company DOs (the source seals them for the target).
// An app's withPayments: the source's own Stripe account switches with the
// app, as it is (stripe-move.ts). An app moves in the background
// (app-move-job.ts: the answer comes at once with its job), whatever its
// size; only one that switches with the phone, or that the
// job refuses (an import runs, the free plan), still moves in the call
// (MOVE_LIMITS.inOneCall). A copy in the target that a stopped move left
// is replaced by the next move (copyState in app-move-copy.ts), never after a fixed hour.
import type { Env } from "../platform/types";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";
import { findCompany, notFound, type McpCompany, type McpState } from "./mcp-account";
import { appServes } from "../capabilities/domains/domain-catchall";
import { applyDomainMove, planDomainMove, undoDomainMove, type DomainMovePlan } from "../capabilities/domains/domain-manage";
import { mailMoveText, planMailMove } from "../capabilities/email/mail-move";
import { EDGE_LIMITS } from "../capabilities/hosting/app-edge";
import { lockCompany, type CompanyLock } from "../platform/company-lock";
import { recordAudit, emailOf, type SignIn, signInOf } from "../platform/audit";
import { normalizeRepoName, repoPageUrl } from "../capabilities/git/repos";
import { brandOfHost } from "../platform/brand";
import { APP_DAILY_REQUESTS, MAIN_APP, MAX_APP_BYTES, MAX_FREE_SITE_BYTES, validAppName } from "../capabilities/hosting/apps";
import { bigMovesOn, MOVE_LIMITS, type MoveAs, type MoveOutPlan } from "../capabilities/hosting/app-move";
import { stuckPage } from "../capabilities/hosting/app-move-steps";
import { FILES_GONE_WARNING, again, moveJobEstimate, pruneAfterPage, type MoveJobParams } from "../capabilities/hosting/app-move-job";
import { HOST_LABEL_MAX, MAX_NEW_APP_NAME_LENGTH, previewLabelLength } from "../platform/slugs";
import { TRASH_DAYS } from "../platform/trash";
import { chargeBeforeMove, finishPhoneMove, planPhoneMove, switchPhone } from "../capabilities/phone/phone-move";
import type { PhoneAppSettings } from "../capabilities/phone/phone-settings";
import { isSharing } from "../capabilities/payments/stripe-sharing";
import { movePaymentsHistory, paymentsMoveText, paymentsSwitch, planPaymentsMove, retagAccounts, type PaymentsMovePlan } from "../capabilities/payments/stripe-move";
import { getAccount } from "../capabilities/payments/stripe-connect";
import { companyDo } from "../platform/company-region";
import { blockLeft } from "../platform/outside-eu";
import { runCompanyMove, type Invite } from "./mcp-move-company";

// "company": a whole company, by a script (mcp-move-company.ts). "payments":
// the company's own Stripe account with every app that uses it, together.
// Both only at /mcp/latest (unreleased.ts)
const KINDS = ["domain", "app", "repo", "phone", "company", "payments"] as const;
type Kind = (typeof KINDS)[number];
/** The kinds an error may name (it is read at /mcp too) */
const NAMED_KINDS = KINDS.filter((k) => k !== "company" && k !== "payments");
/** The most apps that move together with an account */
const MAX_TOGETHER = 25;

// The stores review the description as /mcp has it (unreleased.ts
// UNRELEASED_TEXTS keeps that text there); this one is /mcp/latest's.
export const MOVE_TOOL: McpToolDef = {
  name: "move",
  description:
    "Move one thing to another company the founder owns, with its data: a domain (or one address on it), an app, a repo or the phone. One at a time; the answer says what stays behind and the next call. " +
    'It is copied and checked, then the source\'s copy goes to its trash (7 days). dryRun: true first shows what would move and stay; then move on the founder\'s word. ' +
    'domain: the target\'s app must serve there already; its email setup and "*" go along. app: one with own domains needs withDomains: true; its users sign in again there. ' +
    "withPayments (app): the source's own Stripe account goes along as it is (no app staying there may use it; the target must have none: two can't merge). " +
    'Several apps use it: kind "payments" (name: the company) moves it with all of them at once. ' +
    'phone: not to a company that has a phone already. ' +
    "A big app (over 200 Durable Objects or 200 MB of data, or 2,000 files) moves in the background: the answer comes at once with a job id; it serves from the old company meanwhile and is read-only only for the last check; the same call again (or job) shows how far it is, goes on after an error, cancel: true stops it. " +
    "What moves with each kind: readSkill start-my-business account-and-team.md.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...KINDS] },
      name: { type: "string", description: 'example.com or app.example.com; the app ("site"); the repo; a number or "phone"' },
      from: { type: "string", description: "The company it is in (slug or id)" },
      to: { type: "string", description: "The company it goes to (slug or id)" },
      app: { type: "string", description: "domain: the target's app it serves (default: same name)" },
      as: { type: "string", description: 'app or repo: its name there ("site": the website); payments: an ending for every app\'s name there ("-back")' },
      withDomains: { type: "boolean", description: "app: its own domains (also a catch-all *.example.com) move with it" },
      withPayments: { type: "boolean", description: "app: the source company's own Stripe account (test and live) moves with it" },
      dryRun: { type: "boolean", description: "Only say what would move and stay" },
      job: { type: "string", description: "app: a background move's id (its progress)" },
      cancel: { type: "boolean", description: "app: stop its background move" }
    },
    required: ["kind", "name", "from", "to"],
    additionalProperties: false
  }
};

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
/** An answer made here, read back */
export const answered = (a: McpCallAnswer): Record<string, any> => ("content" in a ? JSON.parse((a.content[0] as { text: string }).text) : {});

type Step = (step: string, a?: Record<string, unknown>) => Promise<any>;
/** One company DO's half of a move. */
function stepsOf(env: Env, companyId: string): Step {
  const stub = companyDo(env, companyId) as unknown as { moveStep(companyId: string, step: string, a: Record<string, unknown>): Promise<unknown> };
  return (step, a = {}) => stub.moveStep(companyId, step, a) as Promise<any>;
}
const isErr = (v: unknown): v is { error: string } => !!v && typeof v === "object" && typeof (v as { error?: unknown }).error === "string";

interface Ctx {
  env: Env;
  state: Mover;
  from: McpCompany;
  to: McpCompany;
  name: string;
  /** An app's or a repo's new name there; payments: the ending of each app's */
  as?: string;
  dryRun: boolean;
  /** The delete it runs for (company-lock.ts) */
  holder?: string;
  /** The phone with its app: "The number … is safe" (movePhoneKind) */
  numbers?: string;
  /** An app: the source's own Stripe account goes along (stripe-move.ts) */
  withPayments?: boolean;
  /** What went along with it, for the record ("with payments (live acct_…)") */
  also?: string;
  /** app: its background move (app-move-job.ts), and whether to stop it */
  job?: string;
  cancel?: boolean;
}

/** Recorded in both companies' activity and chats (not for a dry run). */
export async function recordMove(c: Pick<Ctx, "env" | "state" | "from" | "to" | "name" | "as" | "dryRun">, kind: Kind, ok: boolean, what: string) {
  return record(c as Ctx, kind, ok, what);
}
async function record(c: Ctx, kind: Kind, ok: boolean, what: string) {
  if (c.dryRun) return;
  const db = c.env.DB;
  const label = await emailOf(db, c.state.grant.user_id);
  const detail = `${kind} ${c.name}: ${c.from.slug} -> ${c.to.slug}${c.as ? ` as ${c.as}` : ""}${c.also ? ` ${c.also}` : ""}${ok ? "" : " (failed)"}`;
  await Promise.all(
    (c.from.id === c.to.id ? [c.from] : [c.from, c.to]).map(async (co) => {
      await recordAudit(db, { companyId: co.id, kind: "mcp", actorId: c.state.grant.user_id, label, via: c.state.grant.client_name, signedIn: moverSignIn(c.state), action: "move", detail, ok });
      if (!ok) return;
      const stub = companyDo(c.env, co.id) as unknown as { mcpAccountNote(what: string, actor?: string): Promise<void> };
      await stub.mcpAccountNote(co.id === c.from.id ? `moved ${what} to ${c.to.name}` : `moved ${what} here from ${c.from.name}`, label || undefined).catch(() => {});
    })
  );
}

/** What a move needs of who asks (an agent's session; deleteCompany's move) */
export type Mover = Pick<McpState, "origin"> & { grant: Pick<McpState["grant"], "user_id" | "client_name"> & { client_id?: string }; signedIn?: SignIn };
/** How who asks signed in (audit.ts): given (deleteCompany's move, a job), or by their connection */
export const moverSignIn = (s: Mover): SignIn | null => s.signedIn ?? (s.grant.client_id ? signInOf(s.grant.client_id) : null);

/** onlyRegistration (deleteCompany's move, never the tool): a bought domain
 *  without its addresses, email and "*" (domain-manage.ts planDomainMove).
 *  lock: the source's, held by the delete it runs for. */
export async function runMoveTool(env: Env, state: Mover, a: Record<string, any>, o: { onlyRegistration?: boolean; lock?: CompanyLock; invite?: Invite } = {}): Promise<McpCallAnswer> {
  const userId = state.grant.user_id;
  if (!KINDS.includes(a.kind)) return fail(`kind: ${NAMED_KINDS.map((k) => `"${k}"`).join(", ")}`);
  const kind = a.kind as Kind;
  // A whole company: its plan (dryRun), then the rest after each step (never for deleteCompany's move)
  if (kind === "company") return o.onlyRegistration || o.lock ? fail('kind "company" is the founder\'s own call.') : runCompanyMove(env, state, a, { move: (e, s, x) => runMoveTool(e, s, x), invite: o.invite });
  if (typeof a.name !== "string" || !a.name.trim()) return fail(kind === "domain" ? "name: e.g. example.com or app.example.com" : kind === "phone" ? 'name: one of the company\'s numbers, or "phone"' : `name: the ${kind}'s name`);
  if (typeof a.from !== "string" || !a.from || typeof a.to !== "string" || !a.to) return fail("from and to: the two companies (slug or id; listCompanies)");
  if (a.app !== undefined && kind !== "domain") return fail('app is for kind "domain" only (the app the address goes to).');
  if (a.withDomains !== undefined && kind !== "app") return fail('withDomains is for kind "app" only.');
  if (a.withPayments !== undefined && kind !== "app") return fail('withPayments is for kind "app" only.');
  if (a.as !== undefined && ((kind !== "app" && kind !== "repo" && kind !== "payments") || typeof a.as !== "string")) return fail('as is for kinds "app" and "repo" only (its new name).');
  if ((a.job !== undefined || a.cancel !== undefined) && kind !== "app" && kind !== "payments") return fail('job and cancel are for kind "app" only (its background move).');
  const [from, to] = await Promise.all([findCompany(env.DB, userId, a.from), findCompany(env.DB, userId, a.to)]);
  if (!from) return notFound(a.from);
  // A background move's progress or its cancel needs only the old company
  // (the target may be gone, or not the founder's anymore)
  if ((kind === "app" || kind === "payments") && (a.cancel === true || a.job) && from.role === "owner" && (!to || to.role !== "owner")) {
    const there = { id: String(a.to), slug: String(a.to), name: String(a.to) } as McpCompany;
    const c: Ctx = { env, state, from, to: there, name: a.name.trim(), dryRun: a.dryRun === true, ...(typeof a.job === "string" && a.job ? { job: a.job.trim() } : {}), ...(a.cancel === true ? { cancel: true } : {}) };
    // (Never going on: that needs the target to be the founder's)
    return (await (kind === "app" ? jobCall(c, false, true) : groupCall(c, true))) ?? fail(`No background move of ${c.name} in ${from.slug}.`);
  }
  if (!to) return notFound(a.to);
  for (const c of [from, to]) if (c.role !== "owner") return fail(`Only between companies the founder owns: they are ${c.role === "admin" ? "an admin" : "a member"} of ${c.name}.`);
  const as = (kind === "app" || kind === "repo") && a.as ? String(a.as).trim().toLowerCase() : "";
  const was = kind === "repo" ? normalizeRepoName(a.name) : a.name.trim().toLowerCase();
  if (kind === "app" && as && as !== was && (!validAppName(as) || as.length > MAX_NEW_APP_NAME_LENGTH || previewLabelLength(as, to.slug) > HOST_LABEL_MAX)) {
    return fail(`as: 2-${MAX_NEW_APP_NAME_LENGTH} lowercase letters, digits and single hyphens, e.g. "brand-site".`);
  }
  if (kind === "repo" && as && normalizeRepoName(as) !== as) return fail(`as: a repo's name, lowercase letters, digits, dots, dashes or underscores (at most 25), e.g. "${freeRepoName(from.slug, was || "repo")}".`);
  const renamed = !!as && as !== was;
  // The account's apps: one ending for all their names (their own are in the old company's trash for 7 days: the way back)
  const ending = kind === "payments" && a.as !== undefined && a.cancel !== true ? String(a.as).trim().toLowerCase() : undefined;
  if (ending !== undefined && !/^-[a-z0-9]+(-[a-z0-9]+)*$/.test(ending)) return fail('as: for kind "payments" an ending for every app\'s name there, a hyphen with lowercase letters or digits, e.g. "-back".');
  // Within one company: only an address to another app, or an app's new name
  if (from.id === to.id && !(renamed && kind === "app") && !(kind === "domain" && typeof a.app === "string" && a.app)) {
    return fail(
      kind === "domain"
        ? "from and to are the same company: give app (the app of the company the address should serve) to move it there."
        : `from and to are the same company${kind === "app" ? ": give as, the app's new name, to rename it" : ""}.`
    );
  }
  if (a.withPayments === true && from.id === to.id) return fail("withPayments is for a move to another company: inside one company the payments stay where they are.");
  const c: Ctx = {
    env,
    state,
    from,
    to,
    name: a.name.trim(),
    ...(renamed ? { as } : ending ? { as: ending } : {}),
    dryRun: a.dryRun === true,
    holder: o.lock?.holder,
    withPayments: a.withPayments === true,
    ...(typeof a.job === "string" && a.job ? { job: a.job.trim() } : {}),
    ...(a.cancel === true ? { cancel: true } : {})
  };
  const locks: CompanyLock[] = [];
  let out: { ok: boolean; answer: McpCallAnswer; what: string; later?: true };
  try {
    // A background move's progress, resume or cancel: its own steps (the job takes the locks)
    const job = kind === "app" ? await jobCall(c, a.withDomains === true) : kind === "payments" ? await groupCall(c) : null;
    if (job) return job;
    const opens = kind === "app" || kind === "payments" || kind === "phone" ? await leavesBlock(c) : null;
    if (opens) return fail(opens);
    for (const co of c.dryRun ? [] : new Set([...(o.lock ? [] : [from.id]), to.id])) {
      const l = await lockCompany(env.DB, co, "move");
      if ("busy" in l) return fail(`${(co === to.id ? to : from).name} is being deleted: nothing moved.`);
      locks.push(l);
    }
    out = kind === "domain" ? await moveDomainKind(c, a.app, o.onlyRegistration) : kind === "repo" ? await moveRepoKind(c) : kind === "phone" ? await movePhoneKind(c) : kind === "payments" ? await movePaymentsKind(c) : await moveAppKind(c, a.withDomains === true);
  } catch (e) {
    console.error("move failed", kind, String((e as Error)?.stack || e).slice(0, 500));
    out = { ok: false, answer: fail(`The move stopped on an unexpected error: ${String((e as Error)?.message || e).slice(0, 200)}. Check both companies (listApps, listRepos, domainStatus list) before trying again.`), what: `${kind} ${c.name}` };
  } finally {
    for (const l of locks) await l.release();
  }
  // A background move is recorded when it ends (app-move-job.ts)
  if (!out.later) await record(c, kind, out.ok, out.what);
  return out.answer;
}

/** The owner's block of services outside the EU, left by this move
 *  (outside-eu.ts blockLeft); not read now: said, and nothing moves. null: go on. */
const leavesBlock = (c: Ctx, fresh = false): Promise<string | null> => blockLeft(c.env.DB, c.from, c.to, fresh).catch((e) => String((e as Error)?.message || e));

// ---------- Domain ----------

async function moveDomainKind(c: Ctx, app: unknown, onlyRegistration = false): Promise<{ ok: boolean; answer: McpCallAnswer; what: string }> {
  const dst = stepsOf(c.env, c.to.id);
  const src = stepsOf(c.env, c.from.id);
  const what = c.name.toLowerCase();
  const plan = await planDomainMove(c.env.DB, {
    userId: c.state.grant.user_id,
    from: c.from,
    to: c.to,
    name: c.name,
    app: typeof app === "string" && app ? app : null,
    targetApps: (names) => dst("appsState", { names }),
    onlyAddress: c.from.id === c.to.id,
    onlyRegistration,
    // Its email goes along (mail-move.ts)
    mail: (domains) => planMailMove(c.env, { from: c.from, to: c.to, domains })
  });
  if ("error" in plan) return { ok: false, answer: fail(plan.error), what };
  const summary = domainSummary(plan, c);
  if (c.dryRun) return { ok: true, answer: answer({ dryRun: true, kind: "domain", from: c.from.slug, to: c.to.slug, ...summary, next: "Call again without dryRun to move it." }), what };
  const done = await applyDomainMove(c.env, plan, c.from, c.to, typeof app === "string" ? app : null);
  if (!done.ok) return { ok: false, answer: fail(done.error), what };
  const replyCopies = plan.mail ? await moveReplyCopies(plan.mail.domains.map((d) => d.domain), src, dst, c) : [];
  return {
    ok: true,
    what: `domain ${plan.name}`,
    answer: answer({
      moved: true,
      kind: "domain",
      from: c.from.slug,
      to: c.to.slug,
      ...summary,
      ...(done.connected ? { connecting: `being put on ${done.connected} in ${c.to.slug}: live within minutes (domainStatus there)` } : {}),
      ...(done.connectError ? { notConnected: done.connectError } : {}),
      ...(replyCopies.length ? { replyCopy: replyCopies } : {}),
      ...(done.forwards?.length ? { forwards: done.forwards } : {}),
      note:
        (plan.hostnames.length
          ? "Each address serves the target's app from the next request on: same certificate, same DNS, no downtime."
          : `Nothing ran on it, so nothing served changes. Put an app on it in ${c.to.slug} with setupDomain${plan.registration ? " (or move again with app)" : ""}.`) +
        (plan.mail ? ` Its email is ${c.to.slug}'s now (emailSetupStatus there), sending and receiving without a gap; its mail history stays in ${c.from.slug}.` : "") +
        (plan.hostnames.length ? " Tell the founder in one line." : "")
    })
  };
}

function domainSummary(plan: DomainMovePlan, c: Ctx) {
  const mail = plan.mail ? mailMoveText(plan.mail, c.from, c.to) : { moves: [], stays: [] };
  const stays = [...plan.stays, ...mail.stays];
  return {
    domain: plan.name,
    moves: [
      ...(plan.registration ? [`the registration of ${plan.registration.domain} (renewals stay on the founder's card)`] : []),
      ...(plan.zones || []).map((z) => `the DNS of ${z.zone} (the same zone, records and nameservers: nothing changes at the registrar)`),
      ...(plan.wildcards || []).map((z) => `"*.${z}": apps in ${c.to.slug} get names under it from then on; the addresses already given keep working`),
      ...plan.hostnames.map((h) => `${h.hostname}${h.env === "preview" ? " (preview)" : ""}: ${h.fromApp} in ${c.from.slug} -> ${h.toApp} in ${c.to.slug}${h.live ? "" : " (not live yet: its setup goes on there)"}`),
      ...plan.aliases.map((x) => `${x} (redirects to its address, moves with it)`),
      ...mail.moves
    ],
    ...(stays.length ? { stays } : {})
  };
}

/** A domain's email moved: its addresses' reply copies (setupEmail
 *  replyCopy, in each company's own database) go along, best effort; what
 *  the answer says when one couldn't. */
async function moveReplyCopies(domains: string[], src: Step, dst: Step, c: Ctx): Promise<string[]> {
  const out: string[] = [];
  for (const domain of domains) {
    const why = (e: unknown) => ({ error: String((e as Error)?.message || e).slice(0, 120) });
    const listed = await src("mailReplyCopy", { domain, op: "list" }).catch(why);
    if (isErr(listed)) {
      out.push(`Reply copies on ${domain} (setupEmail replyCopy), if any, couldn't be read in ${c.from.slug} (${listed.error}): set them again in ${c.to.slug}.`);
      continue;
    }
    const addresses: string[] = Array.isArray(listed?.addresses) ? listed.addresses : [];
    if (!addresses.length) continue;
    const added = await dst("mailReplyCopy", { domain, op: "add", addresses }).catch(why);
    if (isErr(added)) {
      out.push(`Reply copies of ${addresses.join(", ")} couldn't be set in ${c.to.slug} (${added.error}): setupEmail replyCopy there.`);
      continue;
    }
    await src("mailReplyCopy", { domain, op: "drop", addresses }).catch(() => null);
    out.push(`Replies to mail from ${addresses.join(", ")} still also go to that address itself (reply copy, moved).`);
  }
  return out;
}

// ---------- Repo ----------

async function moveRepoKind(c: Ctx): Promise<{ ok: boolean; answer: McpCallAnswer; what: string }> {
  const src = stepsOf(c.env, c.from.id);
  const dst = stepsOf(c.env, c.to.id);
  const what = `repo ${c.name}${c.as ? ` (as ${c.as})` : ""}`;
  let site: string | undefined;
  try {
    site = brandOfHost(new URL(c.state.origin).hostname).siteDomain;
  } catch {}
  const source = await src("repoSource", { name: c.name });
  if (isErr(source)) return { ok: false, answer: fail(source.error), what };
  const done = (trash: boolean) => src("repoDone", { name: source.name, tokenId: source.tokenId, artifactName: source.artifactName, trash });
  // Its name there (as), and the folder it mirrors there: its own repos/<name> follows the name
  const there: string = c.as ?? source.name;
  const folder: string = c.as && source.folder === `repos/${source.name}` ? `repos/${c.as}` : source.folder;
  const clash = await c.env.DB.prepare(`SELECT 1 AS x FROM company_repo WHERE company_id = ? AND name = ?`).bind(c.to.id, there).first().catch(() => null);
  const stays = source.folder
    ? [`The documents it mirrors (${source.folder}/) stay in ${c.from.slug}: they are that company's documents${source.folder.startsWith("apps/") ? `; move the app that uses them with moveToCompany {kind: "app", name: "${source.folder.split("/")[1]}", from: "${c.from.slug}", to: "${c.to.slug}"}` : ""}. In ${c.to.slug}, manageRepo restoreFiles puts a commit's files into documents${folder !== source.folder ? ` (its folder there is ${folder}/)` : ""}.`]
    : [];
  const summary = {
    repo: there,
    ...(c.as ? { was: source.name } : {}),
    public: source.public,
    moves: [`${source.name}${c.as ? `, as ${c.as}` : ""} with its whole history (every branch and tag)${source.public ? ", public" : ""}`],
    addresses: { before: repoPageUrl(c.from.slug, source.name, site), after: repoPageUrl(c.to.slug, there, site) },
    ...(stays.length ? { stays } : {})
  };
  const note = `Its page is now ${summary.addresses.after}; the old address no longer answers (no redirect), so update clones: git remote set-url origin ${source.public ? summary.addresses.after + ".git" : `<a clone link from listRepos clone in ${c.to.slug}>`}. Tell the founder in one line.`;
  const trashed = (gone: { trashId?: string } | { error: string }) =>
    isErr(gone)
      ? { oldCopy: `It is in ${c.to.slug}, but the old one in ${c.from.slug} couldn't be put in its trash (${gone.error}): manageRepo delete it there.` }
      : { oldCopy: `In ${c.from.slug}'s trash until it is purged (${TRASH_DAYS} days, trash id ${gone.trashId}): restoreFromTrash there brings it back.` };
  if (clash) {
    // The same history there already (an earlier copy): it moved, but for
    // the old one going to its trash. Another history: refused, with as
    const [mine, theirs] = await Promise.all([src("repoRefs", { name: source.name }), dst("repoRefs", { name: there })]);
    const unread = isErr(mine) ? mine.error : isErr(theirs) ? theirs.error : null;
    const differ = unread ? `and the two histories couldn't be compared (${unread})` : refsDiffer(mine as RepoRefs, theirs as RepoRefs);
    if (differ) {
      await done(false);
      return {
        ok: false,
        answer: fail(
          `${c.to.slug} already has a repo named "${there}" ${unread ? differ : `with another history (${differ})`}. Give it another name there: the same call with as, e.g. as: "${freeRepoName(c.from.slug, source.name)}". Or delete that one there first (manageRepo delete), or move to another company.`
        ),
        what
      };
    }
    const target = theirs as RepoRefs;
    const already = `${c.to.slug} has "${there}" already, with the same history (every branch and tag at the same commit, the same default branch): nothing is copied, only ${c.from.slug}'s goes to its trash.`;
    // Its page and clone address there are the one that is there (public or not)
    const kept = { ...summary, public: target.public };
    const keptNote = `Its page is now ${summary.addresses.after}; the old address no longer answers (no redirect), so update clones: git remote set-url origin ${target.public ? summary.addresses.after + ".git" : `<a clone link from listRepos clone in ${c.to.slug}>`}. Tell the founder in one line.`;
    if (c.dryRun) {
      await done(false);
      return { ok: true, answer: answer({ dryRun: true, kind: "repo", from: c.from.slug, to: c.to.slug, ...kept, alreadyThere: already, next: "Call again without dryRun to move it." }), what };
    }
    // Checked again as it goes: a push meanwhile keeps it where it is
    const gone = await src("repoDone", { name: source.name, tokenId: source.tokenId, artifactName: source.artifactName, trash: true, refs: target.refs, remote: source.remote, secret: source.secret });
    if (isErr(gone) && (gone as { changed?: boolean }).changed) return { ok: false, what, answer: fail(`Not moved: ${gone.error} ${c.from.slug}'s repo is unchanged. Try again.`) };
    return { ok: true, what, answer: answer({ moved: true, kind: "repo", from: c.from.slug, to: c.to.slug, ...kept, alreadyThere: already, ...trashed(gone), note: keptNote }) };
  }
  if (c.dryRun) {
    await done(false);
    return { ok: true, answer: answer({ dryRun: true, kind: "repo", from: c.from.slug, to: c.to.slug, ...summary, next: "Call again without dryRun to move it." }), what };
  }
  const copy = await dst("repoCopy", { name: there, folder, public: source.public, empty: source.empty, remote: source.remote, secret: source.secret, docsCommit: source.docsCommit });
  if (isErr(copy)) {
    await done(false);
    return { ok: false, answer: fail(`Not moved: ${copy.error} ${c.from.slug}'s repo is unchanged.`), what };
  }
  const gone = await src("repoDone", { name: source.name, tokenId: source.tokenId, artifactName: source.artifactName, trash: true, refs: copy.refs, remote: source.remote, secret: source.secret });
  if (isErr(gone) && (gone as { changed?: boolean }).changed) {
    const dropped = await dst("repoDrop", { name: there });
    return {
      ok: false,
      what,
      answer: fail(`Not moved: ${gone.error} ${c.from.slug}'s repo is unchanged${isErr(dropped) ? `; the copy in ${c.to.slug} couldn't be deleted (${dropped.error}): manageRepo delete it there` : ""}. Try again.`)
    };
  }
  return {
    ok: true,
    what,
    answer: answer({
      moved: true,
      kind: "repo",
      from: c.from.slug,
      to: c.to.slug,
      ...summary,
      branches: copy.branches,
      tags: copy.tags,
      commits: copy.commits,
      ...trashed(gone),
      note
    })
  };
}

/** A repo's branches and tags (ref -> commit) and default branch (repos.ts repoRefs) */
type RepoRefs = { refs: Record<string, string>; head?: string | null; public?: boolean };

/** Where two repos' branches and tags differ (a few named), or their
 *  default branch, or null when every one is at the same commit. */
function refsDiffer(a: RepoRefs, b: RepoRefs): string | null {
  const names = [...new Set([...Object.keys(a.refs || {}), ...Object.keys(b.refs || {})])].sort();
  const off = names.filter((n) => a.refs?.[n] !== b.refs?.[n]).map((n) => n.replace(/^refs\/(heads|tags)\//, ""));
  if (off.length) return `${off.slice(0, 3).join(", ")}${off.length > 3 ? ` and ${off.length - 3} more` : ""} at another commit or only on one side`;
  const branch = (h: string | null | undefined) => (h || "none").replace(/^refs\/heads\//, "");
  if ((a.head ?? null) !== (b.head ?? null)) return `the default branch is ${branch(a.head)} here and ${branch(b.head)} there`;
  return null;
}

/** A repo name to offer where its own is taken (at most 25 characters). */
function freeRepoName(slug: string, name: string): string {
  const n = `${slug}-${name}`;
  return n.length <= 25 ? n : `${name.slice(0, 23).replace(/[-._]+$/, "")}-2`;
}

// ---------- Phone ----------

/** The whole phone account (phone-move.ts). The app that answers it moves
 *  first, as kind "app"; the account switches at that app's switch, so a
 *  call always finds both in one company. */
async function movePhoneKind(c: Ctx): Promise<{ ok: boolean; answer: McpCallAnswer; what: string }> {
  const what = "its phone";
  const dst = stepsOf(c.env, c.to.id);
  const plan = await planPhoneMove(c.env, c.from, c.to, c.name);
  if ("error" in plan) return { ok: false, answer: fail(plan.error), what };
  const has = async (co: McpCompany) => !!plan.app && !!(await stepsOf(c.env, co.id)("appsState", { names: [plan.app] }))?.[plan.app];
  // Not here (anymore): it moved before, or it is gone and only the numbers are left
  const app = !plan.done && (await has(c.from)) ? plan.app : null;
  const numbers = `${plan.numbers.length === 1 ? "the number" : plan.numbers.length ? "the numbers" : "the phone account"} ${plan.numbers.join(", ")}`.trim();
  const moves = [`${numbers}, with what is paid, the spend cap, recordings and paperwork`];
  const body = { kind: "phone", from: c.from.slug, to: c.to.slug };
  const safe = `T${numbers.slice(1)} ${plan.numbers.length > 1 ? "are" : "is"} safe`;
  if (app && c.dryRun) {
    const dry = await moveAppKind({ ...c, name: app, numbers: safe }, true);
    const d = answered(dry.answer);
    return { ok: dry.ok, what, answer: dry.ok ? answer({ ...d, ...body, moves: [...moves, ...d.moves] }) : dry.answer };
  }
  if (c.dryRun) return { ok: true, what, answer: answer({ dryRun: true, ...body, moves, next: "Call again without dryRun to move it." }) };
  if (!plan.done) {
    await chargeBeforeMove(c.env, c.from.id);
    const phone = { go: () => switchPhone(c.env, plan.accountSid, c.from, c.to), back: () => switchPhone(c.env, plan.accountSid, c.to, c.from, Date.now(), { holder: c.holder }) };
    if (app) {
      const moved = await moveAppKind({ ...c, name: app, numbers: safe }, true, phone);
      if (!moved.ok) return { ...moved, what };
      const d = answered(moved.answer);
      moves.push(...(d.moves ?? []));
    } else {
      const r = await phone.go();
      if (!r.ok) return { ok: false, what, answer: fail(`Not moved: ${r.error}`) };
    }
  }
  // The numbers' addresses at Twilio (calls work without it too)
  const apps = plan.app ? ((await dst("phoneApps").catch(() => [])) as { app: string; production: PhoneAppSettings | null }[]) : [];
  const routes = (Array.isArray(apps) ? apps : []).find((x) => x.app === plan.app)?.production ?? null;
  const done = await finishPhoneMove(c.env, c.to, plan.app, routes);
  return {
    ok: true,
    what,
    answer: answer({
      moved: true,
      ...body,
      numbers: plan.numbers,
      app: routes ? plan.app : null,
      moves,
      ...(done.ok ? {} : { warning: `Calls already go to ${c.to.slug}, but Twilio still has the old addresses: call this again to set them.` }),
      note: `${routes ? `${plan.app} in ${c.to.slug} answers the calls.` : `No app answers ${plan.numbers.length === 1 ? "it" : "them"}: setupPhone assign in ${c.to.slug}.`} Tell the founder in one line.`
    })
  };
}

// ---------- App ----------

/** After its domains switch, the old copy keeps answering this long: the
 *  edge's host cache, then one record check (null: that; tests set 0) */
export const MOVE_SWITCH: { waitMs: number | null } = { waitMs: null };

/** also: something that switches in the same moment (the phone it answers) */
type Also = Record<"go" | "back", () => Promise<{ ok: true } | { ok: false; error: string; stuck?: true; unknown?: true }>>;

/** What a background move starts with (jobStart) */
interface Prepared {
  name: string;
  incarnation: string;
  params: MoveJobParams;
  files: number;
}

/** together: it moves with others (movePaymentsKind): checked and prepared
 *  only, for a background move whatever its size. */
async function moveAppKind(c: Ctx, withDomains: boolean, also?: Also, inGroup = false): Promise<{ ok: boolean; answer: McpCallAnswer; what: string; later?: true; prepared?: Prepared }> {
  const src = stepsOf(c.env, c.from.id);
  const dst = stepsOf(c.env, c.to.id);
  const name = c.name.toLowerCase();
  // Its name there, and the same company: only a new name
  const there = c.as ?? name;
  const same = c.from.id === c.to.id;
  let what = `app ${name}${c.as ? ` (as ${c.as})` : ""}`;
  const plan: MoveOutPlan | { error: string } = await src("outPlan", { name });
  if (isErr(plan)) return { ok: false, answer: fail(plan.error), what };
  const folder = c.as ? `apps/${c.as}` : plan.folder;
  const as: MoveAs = { name: there, folder, tag: Date.now().toString(36) };
  const tied = await tiedTo(c, name);
  if (tied) return { ok: false, answer: fail(tied), what };
  const files = await src("filesSize", { name });
  // In the background (app-move-job.ts), up to a limit: a big app always,
  // and every other one too (MOVE_LIMITS.inOneCall), unless it switches
  // with the phone (that switches in one call), or the job
  // refuses it here (an import runs, the free plan): then in this call
  const fileCount = Number(files?.files) || 0;
  const fileBytes = Number(files?.bytes) || 0;
  const big = plan.objects.length > MOVE_LIMITS.objects || plan.objectBytes > MOVE_LIMITS.objectBytes || fileCount > MOVE_LIMITS.files;
  const bigMoves = bigMovesOn(c.env, [c.from.id, c.to.id]);
  let background = big || inGroup;
  if (!background && !MOVE_LIMITS.inOneCall && !also && !c.numbers) {
    const refused = await src("jobCheck", { name }).catch((e: unknown) => ({ error: String((e as Error)?.message || e) }));
    background = !isErr(refused);
  }
  if (big || inGroup) {
    const size = `${(plan.objectBytes / 1048576).toFixed(0)} MB in ${plan.objects.length} Durable Object${plan.objects.length === 1 ? "" : "s"}${fileCount ? `, ${fileCount} files (${(fileBytes / 1048576).toFixed(0)} MB)` : ""}`;
    const L = { ...MOVE_LIMITS, ...(bigMoves ? MOVE_LIMITS.big : {}) };
    if (plan.objects.length > L.jobObjects || plan.objectBytes > L.jobBytes || fileCount > L.jobFiles || fileBytes > L.jobFileBytes) {
      return {
        ok: false,
        what,
        answer: fail(
          `${name}'s data is ${size}; a move takes at most ${L.jobObjects.toLocaleString("en-US")} Durable Objects with ${L.jobBytes / 1073741824} GB of data, and ${L.jobFiles.toLocaleString("en-US")} files of ${L.jobFileBytes / 1073741824} GB. Write to support to move it.`
        )
      };
    }
    if (also || c.numbers) return { ok: false, what, answer: fail(`${name} is too big to move with the phone in one step (${size}). Write to support to move it.`) };
    const refused = await src("jobCheck", { name }).catch((e: unknown) => ({ error: String((e as Error)?.message || e) }));
    if (isErr(refused)) return { ok: false, what, answer: fail(refused.error) };
  }
  // Its own domains: move with it (withDomains), else the exact next calls
  // (not those it added for its own users, app-user-domains.ts: they always go along)
  const userHost = (await c.env.DB.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by IS NOT NULL LIMIT 1`).bind(c.from.id, name).first<{ hostname: string }>())?.hostname;
  const { hosts, served } = await appServes(c.env.DB, c.from.id, name);
  let domains: DomainMovePlan | null = null;
  if (served.length || userHost) {
    if (served.length && !withDomains) {
      return {
        ok: false,
        what,
        answer: fail(
          `${name} serves ${served.join(", ")} in ${c.from.slug}. Move it with its domains: the same call with withDomains: true (they switch with the app, no downtime). Or keep them in ${c.from.slug}: setupDomain remove there first (then they stop serving).`,
          { domains: served }
        )
      };
    }
    const p = await planDomainMove(c.env.DB, { userId: c.state.grant.user_id, from: c.from, to: c.to, name: hosts[0]?.hostname || userHost || served[0].slice(2), ofApp: name, app: c.as, targetApps: async (names) => Object.fromEntries(names.map((n) => [n, "pending" as const])) });
    if ("error" in p) return { ok: false, answer: fail(p.error), what };
    domains = p;
  }
  const sec = await src("outSecrets", { names: plan.secrets, to: c.to.id, name, as });
  if (isErr(sec)) return { ok: false, answer: fail(sec.error), what };
  const check = await dst("inCheck", { plan: { ...plan, name: there, folder }, sealed: sec.sealed, renamed: same });
  if (isErr(check)) {
    const more = !(check as { taken?: true }).taken
      ? ""
      : inGroup
        ? c.as ? " Or give another ending (as)." : ` Give it another name first, here: moveToCompany {kind: "app", name: "${name}", from: "${c.from.slug}", to: "${c.from.slug}", as: "${freeName(c.from.slug, name)}"}${served.length ? " with withDomains: true" : ""}. Or give all of them an ending there: the same call with as, e.g. as: "-back" (the way back while their own names are in the trash).`
        : c.numbers ? ` ${c.numbers} in ${c.from.name}.` : ` Or give it another name there: the same call with as, e.g. as: "${freeName(c.from.slug, name)}".`;
    return { ok: false, answer: fail(check.error + more), what };
  }
  // The source's own Stripe account along (withPayments): checked now, switched with the app
  let pay: PaymentsMovePlan | null = null;
  if (c.withPayments) {
    const users = await src("stripeApps");
    if (isErr(users) || !Array.isArray(users?.apps)) {
      return { ok: false, answer: fail(isErr(users) && !/^Unknown move step/.test(users.error) ? users.error : "The platform is being updated: try again in a few minutes."), what };
    }
    const { apps, links } = users as { apps: string[]; links: string[] };
    const p = await planPaymentsMove(c.env, {
      from: c.from,
      to: c.to,
      owner: c.state.grant.user_id,
      apps: [{ app: name, as: there }],
      staying: apps.filter((n) => n !== name),
      linksStaying: links.filter((n) => n !== name && !apps.includes(n)),
      uses: plan.payments || links.includes(name)
    });
    if (isErr(p)) return { ok: false, answer: fail(p.error), what };
    pay = p;
  }
  const payText = pay ? paymentsMoveText(pay) : null;
  // Without it: the source's own account stays (said, with the way to take it along)
  const ownStripe = plan.payments && !same && !pay ? !!(await getAccount(c.env.DB, c.from.id, "live").catch(() => null)) : false;
  // ... and so do its sales on the founder's own account (stripe-owner.ts)
  const soldThere = !same && !pay && !inGroup ? await isSharing(c.env.DB, c.from.id).catch(() => false) : false;

  // What moves and what stays, in words
  const regs = domains?.hostnames.length
    ? ((
        await c.env.DB.prepare(`SELECT domain FROM domain_registration WHERE company_id = ? AND state = 'registered'`).bind(c.from.id).all<{ domain: string }>()
      ).results || []).filter((r) => domains!.hostnames.some((h) => h.hostname === r.domain || h.hostname.endsWith("." + r.domain)))
    : [];
  const moves = [
    `${name}${c.as ? `, as ${c.as}` : ""} (${plan.live ? "live" : plan.preview ? "preview only" : "not deployed"}${plan.off ? ", turned off" : ""}) with ${plan.versions} version${plan.versions === 1 ? "" : "s"} (rollback history)`,
    ...(plan.documents ? [`${plan.documents} document${plan.documents === 1 ? "" : "s"} in ${plan.folder}/${c.as ? ` (to ${folder}/)` : ""}${plan.folderShared ? ` (copied: another app in ${c.from.slug} uses that folder, so they stay there too)` : ""}`] : []),
    ...(plan.objects.length ? [`its data: ${plan.objects.length} Durable Object${plan.objects.length === 1 ? "" : "s"} (about ${(plan.objectBytes / 1048576).toFixed(1)} MB; KV namespaces and D1 databases included)`] : []),
    ...(files?.files ? [`${files.files} file${files.files === 1 ? "" : "s"} (${(files.bytes / 1048576).toFixed(1)} MB; R2 buckets included)`] : []),
    ...(plan.secrets.length ? [`secrets ${plan.secrets.join(", ")} (copied; values never shown${check.secretsSame.length ? `; ${check.secretsSame.join(", ")} already there with the same value` : ""})`] : []),
    ...(plan.crons.length ? [`crons ${plan.crons.join(", ")}`] : []),
    ...(plan.signups ? [`${plan.signups} sign-up${plan.signups === 1 ? "" : "s"}`] : []),
    "its analytics",
    ...(domains ? domains.hostnames.map((h) => `${h.hostname}${h.env === "preview" ? " (preview)" : ""} (switches with the app)`) : []),
    ...(domains?.catchalls || []).map((x) => `*.${x.zone}: every subdomain (switches with the app; the domain itself moves with kind "domain")`),
    ...(domains?.appUsers ? [`${domains.appUsers.count} domain${domains.appUsers.count === 1 ? "" : "s"} its users connected (switch with the app; billed to ${c.to.slug} from then on)`] : []),
    ...(payText ? [payText.moves] : [])
  ];
  const stays = [
    ...(sec.missing.length ? [`secrets ${sec.missing.join(", ")}: listed by the app but not set in ${c.from.slug} (set them in ${c.to.slug} with uploadSecretLink)`] : []),
    ...(sec.account?.length ? [`secrets ${sec.account.join(", ")}: the owner's account secrets, not copied (they reach ${c.to.slug}'s apps only as account secrets do there: listSecrets)`] : []),
    ...plan.orphans.map((o) => `the data of ${o.cls} "${o.name}" (${o.env}): its class isn't in the app's version anymore, so it can't be read to copy (it stays with the old copy in ${c.from.slug}'s trash)`),
    ...(plan.subscribers && !same ? [`${plan.subscribers} newsletter subscriber${plan.subscribers === 1 ? "" : "s"} who joined on it: the list is ${c.from.slug}'s, the company they said yes to`] : []),
    ...(same ? [] : regs).map((r) => `the registration of ${r.domain} (renewals) stays in ${c.from.slug}: moveToCompany {kind: "domain", name: "${r.domain}", from: "${c.from.slug}", to: "${c.to.slug}"} to move it too`),
    ...(same ? [] : plan.repos).map((r) =>
      c.as
        ? `repo ${r} stays in ${c.from.slug}: it mirrors ${plan.folder}/, and the app's folder is ${folder}/ there (createRepo makes one for it)`
        : `repo ${r} (mirrors ${plan.folder}/) stays in ${c.from.slug}: moveToCompany {kind: "repo", name: "${r}", from: "${c.from.slug}", to: "${c.to.slug}"} next`
    ),
    ...(payText?.stays ?? [])
  ];
  const after = [
    ...(name === MAIN_APP ? [`${c.from.slug}'s short address says "Not live yet": it has no website then.`] : there === MAIN_APP ? [`It is ${c.to.slug}'s website: its short address serves it.`] : []),
    ...(same && name !== MAIN_APP ? ["Its preview and live addresses have the new name: the old ones stop."] : []),
    ...(name === MAIN_APP && c.as && check.free ? [`On the free plan it is an app like the others then: at most ${MAX_APP_BYTES / 1048576} MB at its next deploy (the website: ${MAX_FREE_SITE_BYTES / 1048576} MB), and ${APP_DAILY_REQUESTS.free.toLocaleString("en-US")} visits a day.`] : []),
    ...(plan.auth ? [`Its users sign in again (sign-in is per ${same ? "app" : "company"}).`] : []),
    ...(plan.payments && !same && !pay
      ? [
          `Payments run on ${c.to.slug}'s Stripe account from now on (setupPayments there if it has none); what its apps may ask of live Stripe is allowed again there (decideApproval).${ownStripe ? ` ${c.from.slug}'s own live Stripe account stays there: withPayments: true takes it along instead.` : ""}`
        ]
      : []),
    ...(soldThere
      ? [`What ${c.from.slug} sold on the founder's own Stripe account (subscriptions, payment links) stays ${c.from.slug}'s: Stripe's events for it don't reach ${c.to.slug}. With withPayments: true they do${plan.payments ? "" : ` (with the last app of ${c.from.slug} that takes payments)`}.`]
      : []),
    ...(payText?.after ?? []),
    ...(plan.email && !same ? [`Its email goes out with ${c.to.slug}'s email setup.`] : [])
  ];
  const bg = background
    ? {
        background: {
          objects: plan.objects.length,
          dataMB: Math.round(plan.objectBytes / 104857.6) / 10,
          files: fileCount,
          filesMB: Math.round(fileBytes / 104857.6) / 10,
          minutes: moveJobEstimate({ objects: plan.objects.length, bytes: plan.objectBytes, files: fileCount, fileBytes }),
          how: `It copies in the background while ${name} keeps serving from ${c.from.slug} (deploys wait until it is done); read-only only for the last check before the switch.`
        }
      }
    : {};
  // Better known before the copy than at its end (a dry run says it)
  const d = plan.deployFirst ?? [];
  const deployFirst = d.length
    ? {
        first: `Deploy ${name} again before the move${d.some((o) => o.env === "production") ? " and put it live" : ""}${d.some((o) => o.env === "preview") ? " (its preview too)" : ""}: ${d.slice(0, 3).map((o) => `${o.cls} "${o.name}" (${o.env}, ${Math.round(o.bytes / 1048576)} MB)`).join(", ")}${d.length > 3 ? ` and ${d.length - 3} more` : ""} on its older runtime can run out of memory during the copy.`
      }
    : {};
  // A copy another move left there half-way (it stopped): this one replaces it
  const replaces = typeof check.replaces === "string" ? { replaces: check.replaces } : {};
  if (c.dryRun) {
    return {
      ok: true,
      what,
      answer: answer({
        dryRun: true,
        kind: "app",
        app: there,
        from: c.from.slug,
        to: c.to.slug,
        moves,
        ...deployFirst,
        ...replaces,
        ...(stays.length ? { stays } : {}),
        ...(after.length ? { after } : {}),
        ...paymentsField(pay),
        ...bg,
        next: background ? "Call again without dryRun: it starts in the background and answers at once with its job." : "Call again without dryRun to move it."
      })
    };
  }
  if (background) {
    const params: MoveJobParams = {
      name,
      as,
      renamed: same,
      withDomains,
      userId: c.state.grant.user_id,
      client: c.state.grant.client_name ?? null,
      signedIn: moverSignIn(c.state),
      targetIncarnation: new Date().toISOString(),
      fromFolder: plan.folder,
      off: plan.off,
      secrets: plan.secrets,
      moves,
      fileBytes,
      ...(bigMoves ? { big: true } : {}),
      stays,
      after
    };
    const prepared: Prepared = { name, incarnation: plan.incarnation, params, files: fileCount };
    if (inGroup) return { ok: true, what, answer: answer({}), prepared };
    // (Its payments switch with it: a group of one)
    const started = pay ? await src("jobStartAll", { apps: [prepared], to: c.to.id, pay }) : await src("jobStart", { ...prepared, to: c.to.id });
    if (pay && !isErr(started)) started.job = started.jobs[0].job;
    if (isErr(started)) return { ok: false, what, answer: fail(`Not moved: ${started.error}`) };
    return {
      ok: true,
      later: true,
      what,
      answer: answer({
        started: true,
        job: started.job,
        kind: "app",
        app: there,
        from: c.from.slug,
        to: c.to.slug,
        moves,
        ...replaces,
        ...(stays.length ? { stays } : {}),
        ...(after.length ? { after } : {}),
        ...paymentsField(pay),
        ...bg,
        next: `The same call again (or with job "${started.job}") says how far it is; listApps in ${c.from.slug} shows it too. cancel: true stops it. Tell the founder in one line it runs, and about how long.`
      })
    };
  }

  // What switches with the app: the phone (also), its payments
  const payments = pay ? paymentsSwitch(c.env, pay) : null;
  const together: Also | undefined = also ?? payments ?? undefined;
  if (pay) {
    c.also = payText!.detail;
    what += " with its payments";
  }

  // ----- The copy -----
  const incarnation = new Date().toISOString();
  const added = { documents: [] as string[], secrets: [] as string[] };
  let began = false;
  let held = false;
  let frozenAt = 0;
  let enabledAt = 0;
  let signupsAfter = 0;
  const abort = async (why: string) => {
    if (began) await dst("inAbort", { name: there, incarnation, documents: added.documents, secrets: added.secrets, files: true }).catch((e: unknown) => console.error("move abort failed", String(e).slice(0, 200)));
    if (held) await src("outUnfreeze", { name }).catch(() => {});
    return { ok: false, what, answer: fail(`Not moved: ${why} ${c.from.slug}'s ${name} is as it was${frozenAt ? " (writes work again)" : ""}, and nothing of it is left in ${c.to.slug}.`) };
  };
  /** Every page of the files (R2) copied here; a cut-short copy throws */
  const copyFiles = async (onlyChanged: boolean, whose: { before?: string } = {}) => {
    let n = 0;
    let cur: string | null = null;
    for (let i = 0; ; i++) {
      if (i >= 5000) throw new Error(`${name} has more files than a move copies (500,000). Write to support to move it.`);
      const page = () => dst("filesPage", { from: c.from.id, fromApp: name, fromFolder: plan.folder, name: there, cursor: cur, onlyChanged, ...whose });
      const p = await (whose.before ? again(page) : page());
      if (isErr(p)) throw new Error(p.error);
      n += p.copied;
      cur = p.cursor;
      if (!cur) return n;
    }
  };
  // From here no deploys, rollbacks, scripts or new objects until the switch
  const h = await src("outHold", { name, incarnation: plan.incarnation, fingerprint: plan.fingerprint });
  if (isErr(h)) return { ok: false, what, answer: fail(`Not moved: ${h.error}`) };
  held = true;
  try {
    // Its rows: the app row first (the target's begins with it), then versions, files, documents, sign-ups, analytics
    let cursor: unknown = null;
    for (let i = 0; ; i++) {
      if (i >= 20_000) throw new Error(`${name} has more rows than a move copies. Write to support to move it.`);
      const text = await src("outRows", { name, incarnation: plan.incarnation, cursor, as });
      if (isErr(text)) return abort(text.error);
      const page = JSON.parse(text as string) as { app?: Record<string, unknown>; rows: { table: string; rows: { id?: number }[] }[]; cursor: unknown };
      for (const g of page.rows) if (g.table === "static_signup") for (const r of g.rows) signupsAfter = Math.max(signupsAfter, Number(r.id) || 0);
      if (page.app) {
        // The old company still runs the platform's version from before `as`
        if (page.app.name !== there) return abort("the platform is being updated: try again in a few minutes.");
        began = true;
        // (whose: the copy there is alive while this sends steps, copyState in app-move-copy.ts)
        const b = await dst("inBegin", { app: page.app, incarnation, moveFrom: c.from.id, moveFromApp: name });
        if (isErr(b)) {
          // Nothing of this move is there: what has the name isn't ours to clear
          began = false;
          return abort(b.error);
        }
      }
      const r = await dst("inRows", { name: there, text });
      if (isErr(r)) return abort(r.error);
      added.documents.push(...(r.documents || []));
      cursor = page.cursor;
      if (!cursor) break;
    }
    const s = await dst("inSecrets", { sealed: sec.sealed, name: there });
    if (isErr(s)) return abort(s.error);
    added.secrets.push(...s.added);
    // The files, a first pass while the app still runs
    await copyFiles(false);

    // ----- The freeze: its data only reads while it is copied -----
    const fz = await src("outFreeze", { name, incarnation: plan.incarnation, fingerprint: plan.fingerprint });
    if (isErr(fz)) return abort(fz.error);
    frozenAt = Date.now();
    for (const o of plan.objects) {
      const object = { env: o.env, cls: o.cls, name: o.name };
      // One object from the start, again when a try stops on the way (begin
      // empties it there: a retry never doubles a row or a key)
      let copied: { alarm?: unknown } | { error: string } = { error: "not copied" };
      for (let attempt = 1; attempt <= MOVE_TRIES; attempt++) {
        copied = await copyObject(c, { name, there, incarnation: plan.incarnation }, object).catch((e: unknown) => ({ error: String((e as Error)?.message || e).slice(0, 300) }));
        if (!isErr(copied)) break;
      }
      if (isErr(copied)) return abort(copied.error);
      // Its alarm, once its data is in: a request of its own to the new
      // object (all of them in the switch's one request hit Cloudflare's
      // subrequest depth limit), tried again in a fresh one
      const at = copied.alarm;
      if (typeof at === "number" && Number.isFinite(at)) {
        let set: unknown = null;
        for (let attempt = 1; attempt <= MOVE_TRIES; attempt++) {
          set = await dst("inAlarm", { name: there, object, at }).catch((e: unknown) => ({ error: String((e as Error)?.message || e).slice(0, 200) }));
          if (!isErr(set)) break;
        }
        if (isErr(set)) return abort(set.error);
      }
    }
    // What was written to its files meanwhile (writes through env.FILES don't freeze)
    await copyFiles(true);
    // ... and what it deleted since the first pass
    for (let cur: string | null = null; ; ) {
      const p: any = await dst("filesPrune", { from: c.from.id, fromApp: name, name: there, cursor: cur, limit: 100, into: incarnation });
      if (isErr(p)) return abort(p.error);
      if (!(cur = p.cursor || null)) break;
    }
    const [have, want] = await Promise.all([dst("filesSize", { name: there }), src("filesSize", { name })]);
    if (!isErr(have) && !isErr(want) && have.files < want.files) return abort(`its files didn't all copy (${have.files} of ${want.files}).`);
    enabledAt = Date.now();
    const en = await dst("inEnable", { name: there, off: plan.off, from: c.from.id, fromApp: name, source: plan.incarnation });
    if (isErr(en)) return abort(en.error);
  } catch (e) {
    return abort(String((e as Error)?.message || e).slice(0, 300));
  }

  // ----- The switch: its domains point here, then the old copy goes -----
  const warnings: string[] = [];
  let alsoSwitched = false;
  let why = "the old copy couldn't be put away";
  let fin: any;
  try {
    // The copy takes minutes: an address given to it meanwhile isn't in the plan, and would stay behind
    const now = (await appServes(c.env.DB, c.from.id, name)).served;
    if (now.join() !== served.join()) return abort(`its domains changed meanwhile (${now.join(", ") || "none"} now): move it again.`);
    // The owner's block turned on during the copy: nothing switches
    const opens = await leavesBlock(c, true);
    if (opens) return abort(opens.replace(/^Not moved: /, ""));
    if (together) {
      const p = await together.go();
      // (stuck: it may have switched and isn't back: tried again below, the copy there kept until it is)
      if (!p.ok && !p.stuck) return abort(p.error);
      alsoSwitched = true;
      if (!p.ok) throw new Error(p.error);
    }
    // Its payments came: the app's keys and signing secret there now, before Stripe's next event
    if (pay) {
      const ready = await dst("stripeMoved", { modes: pay.accounts.map((x) => x.mode), name: there }).catch((e: unknown) => ({ error: String(e) }));
      const missing = isErr(ready) ? [ready.error] : ((ready?.errors ?? []) as string[]);
      if (missing.length) warnings.push(`Its payment keys in ${c.to.slug} aren't made yet (${missing.join("; ").slice(0, 200)}): its next request makes them.`);
    }
    if (domains) {
      const d = await applyDomainMove(c.env, domains, c.from, c.to);
      if (!d.ok) {
        why = "its domains couldn't switch";
        throw new Error(d.error);
      }
      // The edge keeps a hostname's company for a few seconds: the old copy
      // answers until every isolate asks again (else a visitor gets a 404)
      const wait = MOVE_SWITCH.waitMs ?? EDGE_LIMITS.hostMs + EDGE_LIMITS.freshMs + 1_000;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    fin = await src("outFinish", { name, incarnation: plan.incarnation, toSlug: c.to.slug + (c.as ? ` as ${c.as}` : ""), toName: c.to.name, signupsAfter, fingerprint: plan.fingerprint, as, renamed: same });
  } catch (e) {
    fin = { error: String((e as Error)?.message || e).slice(0, 200) };
  }
  if (isErr(fin)) {
    // Back as it was: the domains (and the phone) to the old copy (it still runs), the new one away
    const lost = (e: unknown) => ({ ok: false as const, error: String(e) });
    // (undoDomainMove goes by where the domains are: a switch may have
    // happened with its answer lost, or not at all)
    if (domains || alsoSwitched) {
      const pointing = also ? "numbers" : domains ? "domains" : "payments";
      let back: { ok: boolean; error?: string; unknown?: true } = alsoSwitched ? await together!.back().catch(lost) : { ok: true };
      if (back.ok && domains) back = await undoDomainMove(c.env, domains, c.from, c.to, c.holder);
      if (!back.ok) {
        console.error("move: not switched back", back.error);
        if (back.unknown)
          return {
            ok: false,
            what,
            answer: fail(
              `Not known where ${name}'s ${pointing} point now: ${why} (${fin.error}), and which company they are in couldn't be read. Both copies are kept (${name} in ${c.from.slug}, ${there} in ${c.to.slug}): turn off or delete neither, and don't move it again yet. ${pointing === "domains" ? "domainStatus" : "stripeStatus"} in both companies says which one has them once it answers; then write to support with that.`
            )
          };
        await dst("inDone", { name: there }).catch(() => {});
        return {
          ok: false,
          what,
          answer: fail(
            `Half moved: ${there} runs in ${c.to.slug} and its ${pointing} point there, but ${why} (${fin.error}) and the ${pointing} couldn't be switched back. Turn the old one off: setAppEnabled {name: "${name}", enabled: false, company: "${c.from.slug}"}, then deleteApp it there once the new one is checked.`
          )
        };
      }
    }
    return abort(`${why} (${fin.error}).`);
  }
  // The old copy is away: this one's crons and alarms run from here on (it
  // asks the old company itself when this doesn't arrive: MoveIn.waits)
  await dst("inDone", { name: there }).catch((e: unknown) => console.error("move: crons not started yet", String(e).slice(0, 200)));
  // Its payments: the account's history under the new company too, and the
  // old company's keys of those modes forgotten (revoked at the switch)
  if (pay) {
    const modes = pay.accounts.map((x) => x.mode);
    await movePaymentsHistory(c.env, pay, incarnation).catch((e: unknown) => {
      console.error("move: payments history not moved", String(e).slice(0, 200));
      warnings.push(`Its payments run in ${c.to.slug}, but their past events and revenue are still listed under ${c.from.slug}: write to support.`);
    });
    // The old company's keys (revoked already): forgotten there, tried twice
    let gone: unknown = null;
    for (let i = 0; i < 2 && !(gone && !isErr(gone)); i++) gone = await src("stripeMoved", { modes, gone: true }).catch((e: unknown) => ({ error: String(e) }));
    if (!gone || isErr(gone)) {
      console.error("move: old keys not forgotten", String((gone as { error?: string } | null)?.error).slice(0, 200));
      warnings.push(`${c.from.slug} still keeps its old payment keys (they no longer work): its own new Stripe setup may fail until support clears them.`);
    }
    const untagged = await retagAccounts(c.env, pay);
    if (untagged.length) warnings.push(`Stripe still tags ${untagged.join(", ")} with ${c.from.slug} (it works as it is; a new Stripe setup in ${c.from.slug} may find it again: write to support then).`);
  }
  // A new name in one company: what the platform keeps under it goes along
  if (same) {
    const named = ["stripe_app_rule", "stripe_app_refusal", "stripe_delivery", "meet_meeting"];
    await c.env.DB.batch(named.map((t) => c.env.DB.prepare(`UPDATE OR IGNORE ${t} SET app = ? WHERE company_id = ? AND app = ?`).bind(there, c.to.id, name))).catch((e: unknown) => {
      console.error("move: rules not renamed", String(e).slice(0, 200));
      warnings.push("Its payment rules and video meetings stayed under its old name: set the rules again (decideApproval stopAllowing or allowAgain).");
    });
  }
  const freezeSeconds = frozenAt ? Math.round((Date.now() - frozenAt) / 100) / 10 : 0;
  // Sign-ups saved in the old company during the copy
  if (fin.lateRows) {
    const late = (JSON.parse(fin.lateRows).rows[0]?.rows || []).length;
    if (late) {
      const r = await dst("inRows", { name: there, text: fin.lateRows, late: true }).catch((e: unknown) => ({ error: String(e) }));
      if (isErr(r)) {
        console.error("move: late sign-ups not copied", r.error.slice(0, 200));
        warnings.push(`${late} sign-up${late === 1 ? "" : "s"} saved during the move stayed with the old copy (in ${c.from.slug}'s trash): restore it there to read them.`);
      }
    }
  }
  // A last pass over the files: what the old copy wrote until it stopped
  let allThere = false;
  try {
    await copyFiles(true, { before: new Date(enabledAt).toISOString() });
    allThere = true;
  } catch (e) {
    console.error("move: last files pass", String(e).slice(0, 200));
    warnings.push(`Files the old copy wrote in its last seconds may not be here: they are with the old copy in ${c.from.slug} (its trash) for ${TRASH_DAYS} days.`);
  }
  // ... and what it deleted since the prune (only with every file it wrote
  // there: one it renamed is under one of its names)
  try {
    if (!allThere) throw new Error("the last files pass failed");
    for (let cur: string | null = null; ; ) {
      const p = await pruneAfterPage(dst, src, { from: c.from.id, fromApp: name, name: there, before: new Date(enabledAt).toISOString(), into: incarnation }, String(fin.trashId), cur);
      if (isErr(p)) throw new Error(p.error);
      if (!(cur = p.cursor)) break;
    }
  } catch (e) {
    console.error("move: files deleted meanwhile not looked up", String(e).slice(0, 200));
    warnings.push(FILES_GONE_WARNING);
  }
  return {
    ok: true,
    what,
    answer: answer({
      moved: true,
      kind: "app",
      app: there,
      ...(c.as ? { was: name } : {}),
      from: c.from.slug,
      to: c.to.slug,
      moves,
      ...replaces,
      ...(stays.length ? { stays } : {}),
      ...(after.length ? { after } : {}),
      ...paymentsField(pay),
      ...(plan.objects.length ? { readOnlySeconds: freezeSeconds } : {}),
      ...(warnings.length ? { warnings } : {}),
      oldCopy: `In ${c.from.slug}'s trash for ${TRASH_DAYS} days (trash id ${fin.trashId}${fin.documentsTrashId ? `, its documents ${fin.documentsTrashId}` : ""}): restoreFromTrash there brings the old copy back, turned off.`,
      note: `listApps in ${c.to.slug} shows its addresses${domains ? " (its own domains serve it from there already)" : " (its preview and live addresses are the target company's now)"}. Tell the founder in one line${stays.length ? ", with what stays" : ""}.`
    })
  };
}

/** The accounts withPayments moves (or would), per mode */
const paymentsField = (p: PaymentsMovePlan | null) => (p ? { payments: Object.fromEntries(p.accounts.map((x) => [x.mode, x.accountId])) } : {});

/** Whether the caller began this move (an older job doesn't say) */
const byUs = (c: Ctx, j: Record<string, any>) => !j.by || j.by === c.state.grant.user_id;

/** A background move that isn't this call's: one an earlier owner began (its
 *  accounts and companies aren't the caller's to see: ended, it is as if it
 *  weren't there; stopped, only its cancel is theirs), or one to another
 *  company than the call names, which never goes on by it. undefined: it is. */
function notOurs(c: Ctx, j: Record<string, any>, holds: boolean, statusOnly: boolean): McpCallAnswer | null | undefined {
  if (!byUs(c, j)) {
    if (!holds) return c.job || c.cancel ? fail(`No background move of ${c.name} in ${c.from.slug}.`) : null;
    return c.cancel ? undefined : fail(`${c.name} is held by a move an earlier owner of ${c.from.slug} began: cancel: true takes it away.`);
  }
  // (Asked for its progress alone: to may be a name we can't look up any more)
  if (holds && j.to !== c.to.id && !c.cancel && !statusOnly) return fail(`${c.name} is being moved to another company already, not to ${c.to.slug}: the same call with that company says how far it is and goes on; cancel: true stops it.`, { job: j.job, to: j.to, status: j.status });
  return undefined;
}

/** An app's background move (app-move-job.ts) in from: its progress; goes
 *  on after it stopped (paused), unless a dry run; cancel stops it. null:
 *  none of it here, the move goes on as a new one. */
async function jobCall(c: Ctx, withDomains: boolean, statusOnly = false): Promise<McpCallAnswer | null> {
  const src = stepsOf(c.env, c.from.id);
  const j = await src("jobStatus", { name: c.name.toLowerCase(), ...(c.job ? { job: c.job } : {}) }).catch((e: unknown) => ({ error: String((e as Error)?.message || e) }));
  // (A company on the platform's version from before these: none there)
  if (isErr(j)) return c.job || c.cancel ? fail(j.error) : null;
  if (!j) return c.job ? fail(`No background move ${c.job} in ${c.from.slug}.`) : c.cancel ? fail(`No background move of ${c.name} in ${c.from.slug}.`) : null;
  const holds = j.status === "running" || j.status === "paused";
  const other = notOurs(c, j, holds, statusOnly);
  if (other !== undefined) return other;
  // An earlier one, ended: a new move, unless it was asked for or it moved the app away
  if (!holds && !c.job) {
    if (c.cancel) return fail(`The background move of ${c.name} ${j.status === "done" ? "is done" : j.status === "half" ? "is half done (see the same call without cancel)" : "was cancelled"} already.`);
    if (j.status === "cancelled") return null;
    // Done: its result, unless the app is back here; half: its state while the old app is here
    const here = !!(await src("appsState", { names: [c.name.toLowerCase()] }))?.[c.name.toLowerCase()];
    if (j.status === "half" ? !here : here) return null;
  }
  // (With others: they stop, go on and switch together)
  const base = !byUs(c, j) ? { kind: "app", app: c.name, from: c.from.slug } : { ...(j.group ? { group: j.group } : {}), job: j.job, kind: "app", app: j.there, from: c.from.slug, to: j.to === c.to.id ? c.to.slug : j.to };
  if (c.cancel) {
    if (c.dryRun) return answer({ dryRun: true, ...base, status: j.status, next: "Call again without dryRun to stop it: the copy in the target goes, the app writes as before." });
    const r = await src("jobCancel", { job: j.job });
    if (isErr(r)) return fail(r.error, base);
    return answer({ ...base, status: "cancelling", note: `It stops within a minute: the copy in the target goes, ${j.app} in ${c.from.slug} runs as before. Tell the founder in one line.` });
  }
  if (j.status === "paused" && !c.dryRun && !statusOnly) {
    if (j.withPayments && !c.withPayments) return fail(`This move takes ${c.from.slug}'s own Stripe account to ${c.to.slug} with it: call again with withPayments: true to go on, or cancel: true.`, base);
    if (c.withPayments && !j.withPayments) return fail("withPayments isn't for this move, which began without it: call again without it to go on (payments then run on the target's Stripe setup), or cancel: true.", base);
    const opens = await leavesBlock(c, true);
    if (opens) return fail(opens, base);
    const r = await src("jobResume", { job: j.job, withDomains });
    if (isErr(r)) return fail(r.error, base);
    return answer({ ...base, status: "running", resumed: true, progress: j.progress, stoppedOn: j.lastError, note: "It goes on where it stopped. The same call again says how far it is." });
  }
  if (j.status === "done" && j.result) return answer(j.result);
  return answer({
    ...base,
    status: j.status,
    step: j.step,
    progress: j.progress,
    ...(j.minutesLeft ? { minutesLeft: j.minutesLeft } : {}),
    ...(j.readOnlySince ? { readOnlySince: j.readOnlySince } : {}),
    ...(j.lastError ? { lastError: j.lastError } : {}),
    next:
      j.status === "paused"
        ? "It stopped on the error above; the app runs as before in the old company. The same call again (not dryRun) goes on where it stopped; cancel: true takes the copy away."
        : j.status === "cancelled"
          ? "Cancelled: nothing moved."
          : j.status === "half"
            ? "Half moved (lastError says what to do): nothing more happens by itself. Tell the founder."
            : "The same call again later says how far it is."
  });
}

/** Of a group (kind "payments"), as jobCall: its progress, going on, its
 *  cancel. null: none here that is under way, or asked for. */
async function groupCall(c: Ctx, statusOnly = false): Promise<McpCallAnswer | null> {
  const src = stepsOf(c.env, c.from.id);
  const g = await src("jobGroup", c.job ? { group: c.job } : {}).catch((e: unknown) => ({ error: String((e as Error)?.message || e) }));
  if (isErr(g)) return fail(/^Unknown move step/.test(g.error) ? "The platform is being updated: try again in a few minutes." : g.error);
  const none = `No move of ${c.from.slug}'s Stripe account with its apps${c.job ? ` ${c.job}` : ""} in ${c.from.slug}.`;
  // (An app that moves alone with the account: its own call is kind "app")
  if (!g) return c.job || c.cancel ? fail(none) : null;
  const holds = g.status === "running" || g.status === "paused";
  const other = notOurs(c, g, holds, statusOnly);
  if (other !== undefined) return other;
  if (!holds && !c.job) {
    if (c.cancel) return fail(`${none} The last one ${g.status === "done" ? "is done" : g.status === "half" ? "is half done" : "was cancelled"}.`);
    // Ended: a new one, unless it moved the account away, or it is half
    // moved with an old app still here (the new ones are live there)
    const names = (g.apps as Record<string, any>[]).map((x) => String(x.app));
    const old = g.status === "half" ? await src("appsState", { names }) : null;
    if (isErr(old)) return fail(old.error);
    const stuck = !!old && names.some((n) => old[n]);
    if (g.status === "cancelled") return null;
    if (!stuck && ((await getAccount(c.env.DB, c.from.id, "live")) || (await getAccount(c.env.DB, c.from.id, "test")) || (await isSharing(c.env.DB, c.from.id)))) return null;
  }
  const apps = g.apps as Record<string, any>[];
  const base = !byUs(c, g) ? { kind: "payments", from: c.from.slug } : { group: g.group, kind: "payments", from: c.from.slug, to: g.to === c.to.id ? c.to.slug : g.to, payments: g.payments };
  // (Under way with the names it began with: another ending is another move)
  if (holds && c.as && !c.cancel && !statusOnly && apps.some((x) => x.there !== x.app + c.as)) return fail(`This move began with other names there (${apps.map((x) => x.there).join(", ")}): the same call without as says how far it is and goes on; cancel: true stops it.`, base);
  if (c.cancel) {
    if (c.dryRun) return answer({ dryRun: true, ...base, status: g.status, next: "Call again without dryRun to stop it: the copies in the target go, the apps and payments run as before." });
    const r = await src("jobCancel", { job: g.job });
    if (isErr(r)) return fail(r.error, base);
    return answer({ ...base, status: "cancelling", note: `It stops within minutes: the copies in the target go, the apps in ${c.from.slug} and its payments run as before. Tell the founder in one line.` });
  }
  if (g.status === "paused" && !c.dryRun && !statusOnly) {
    const opens = await leavesBlock(c, true);
    if (opens) return fail(opens, base);
    const r = await src("jobResume", { job: g.job, withDomains: true });
    if (isErr(r)) return fail(r.error, base);
    return answer({ ...base, status: "running", resumed: true, stoppedOn: apps.map((x) => x.lastError).find((e) => e && !/^[^ ]+, which moves together with it, stopped/.test(e)), note: "All of them go on where they stopped. The same call again says how far they are." });
  }
  if (g.status === "done") return answer({ ...base, moved: true, apps: apps.map((x) => x.result ?? { app: x.there }) });
  const left = apps.map((x) => Number(x.minutesLeft) || 0);
  return answer({
    ...base,
    status: g.status,
    apps: apps.map((x) => ({ app: x.there, job: x.job, status: x.status, step: x.step, progress: x.progress, ...(x.lastError ? { lastError: x.lastError } : {}) })),
    ...(left.some(Boolean) ? { minutesLeft: left.reduce((n, x) => n + x, 0) } : {}),
    next:
      g.status === "paused"
        ? "They stopped on the error above; the apps and payments run as before in the old company. The same call again (not dryRun) goes on; cancel: true takes the copies away."
        : g.status === "cancelled"
          ? "Cancelled: nothing moved."
          : g.status === "half"
            ? "Half moved (lastError says what to do): nothing more happens by itself. Tell the founder."
            : "The same call again later says how far they are."
  });
}

/** kind "payments" from a company whose apps moved before (none left that
 *  takes payments): what it sold on the founder's own account follows them,
 *  at once; nothing is copied. */
async function moveSales(c: Ctx, pay: PaymentsMovePlan): Promise<{ ok: boolean; answer: McpCallAnswer; what: string }> {
  const what = "its sales on the founder's Stripe account";
  const text = paymentsMoveText(pay);
  const head = { kind: "payments", from: c.from.slug, to: c.to.slug, ...paymentsField(pay), moves: [text.moves], ...(text.stays.length ? { stays: text.stays } : {}), after: text.after };
  if (c.dryRun) return { ok: true, what, answer: answer({ dryRun: true, ...head, next: "Call again without dryRun to move it: at once, nothing is copied." }) };
  const at = new Date();
  const r = await paymentsSwitch(c.env, pay, at.toISOString()).go();
  if (!r.ok) return { ok: false, what, answer: fail(`Not moved: ${r.error}.`) };
  const warnings: string[] = [];
  // (events of the last days that no app got: asked again, in the new company)
  await movePaymentsHistory(c.env, pay, new Date(at.getTime() - 7 * 86400_000).toISOString()).catch((e: unknown) => {
    console.error("move: sales history not moved", String(e).slice(0, 200));
    warnings.push(`They reach ${c.to.slug} from now on, but past events and revenue are still listed under ${c.from.slug}: write to support before deleting it.`);
  });
  const modes = pay.accounts.map((x) => x.mode);
  await stepsOf(c.env, c.from.id)("stripeMoved", { modes, gone: true }).catch((e: unknown) => console.error("move: old keys not forgotten", String(e).slice(0, 200)));
  // The apps there: their live keys and signing secrets now, before Stripe's next event
  const dst = stepsOf(c.env, c.to.id);
  const there = await dst("stripeApps").catch(() => null);
  for (const name of (isErr(there) ? [] : (there?.apps ?? [])) as string[]) {
    const ready = await dst("stripeMoved", { modes, name }).catch((e: unknown) => ({ error: String(e) }));
    const missing = isErr(ready) ? [ready.error] : ((ready?.errors ?? []) as string[]);
    if (missing.length) warnings.push(`${name}'s payment keys in ${c.to.slug} aren't made yet (${missing.join("; ").slice(0, 200)}): its next request makes them.`);
  }
  await retagAccounts(c.env, pay);
  return { ok: true, what, answer: answer({ moved: true, ...head, ...(warnings.length ? { warnings } : {}) }) };
}

/** kind "payments": the company's own Stripe account (test and live) with
 *  every app that uses it, their own domains too. Each is a background
 *  move; they are read-only and switch together, in one step with the
 *  account (app-move-job.ts groups): all of them, or none. */
async function movePaymentsKind(c: Ctx): Promise<{ ok: boolean; answer: McpCallAnswer; what: string; later?: true }> {
  const src = stepsOf(c.env, c.from.id);
  const no = (error: string, extra: Record<string, unknown> = {}) => ({ ok: false, what: "its Stripe account", answer: fail(error, extra) });
  const said = c.name.toLowerCase();
  if (![c.from.slug, c.from.id.toLowerCase(), "stripe", "payments"].includes(said)) return no(`name: the company whose Stripe account moves, the same as from ("${c.from.slug}").`);
  const users = await src("stripeApps");
  if (isErr(users)) return no(users.error);
  const names = [...new Set([...(users.apps as string[]), ...(users.links as string[])])].sort();
  if (!names.length) {
    if (c.as) return no(`No app in ${c.from.slug} uses its Stripe account, so as has nothing to name: the same call without it.`);
    const sales = await planPaymentsMove(c.env, { from: c.from, to: c.to, owner: c.state.grant.user_id, apps: [], staying: [], linksStaying: [], uses: true });
    if (!isErr(sales) && sales.accounts.some((x) => x.founders)) return await moveSales(c, sales);
    if (isErr(sales) && (await isSharing(c.env.DB, c.from.id).catch(() => false))) return no(sales.error);
  }
  const there = (n: string) => n + (c.as ?? "");
  const unfit = c.as ? names.filter((n) => !validAppName(there(n)) || there(n).length > MAX_NEW_APP_NAME_LENGTH || previewLabelLength(there(n), c.to.slug) > HOST_LABEL_MAX) : [];
  if (unfit.length) return no(`as: with "${c.as}" ${unfit.map(there).join(", ")} ${unfit.length === 1 ? "isn't a name an app can have" : "aren't names an app can have"} (at most ${MAX_NEW_APP_NAME_LENGTH} characters, and its preview address must fit in a host name): a shorter ending.`, { apps: names });
  // One's new name is another's own: Stripe's events of the two would be taken for each other's (stripe-move.ts goes by the name)
  const chained = c.as ? names.filter((n) => names.includes(there(n))) : [];
  if (chained.length) return no(`as: with "${c.as}" ${chained.join(", ")} would get the name of another app that moves (${chained.map(there).join(", ")}): another ending.`, { apps: names });
  if (!names.length) return no(`No app in ${c.from.slug} uses its Stripe account: move any app with withPayments: true to take the account along.`);
  if (names.length > MAX_TOGETHER) return no(`${names.length} apps use ${c.from.slug}'s Stripe account; at most ${MAX_TOGETHER} move together. Write to support.`);
  const pay = await planPaymentsMove(c.env, { from: c.from, to: c.to, owner: c.state.grant.user_id, apps: names.map((n) => ({ app: n, as: there(n) })), staying: [], linksStaying: [], uses: true });
  if (isErr(pay)) return no(pay.error);
  const what = `its Stripe account with ${names.join(", ")}`;
  // Each app as its own move, checked (a few at a time)
  const apps: { name: string; error?: string; d: Record<string, any>; prepared?: Prepared }[] = [];
  for (let i = 0; i < names.length; i += 4) {
    apps.push(
      ...(await Promise.all(
        names.slice(i, i + 4).map(async (name) => {
          const r = await moveAppKind({ ...c, name, as: c.as && there(name), withPayments: false }, true, undefined, true);
          const d = answered(r.answer);
          return { name, d, ...(r.ok ? {} : { error: String(d.error) }), prepared: r.prepared };
        })
      ))
    );
  }
  const refused = apps.filter((x) => x.error);
  if (refused.length) return { ...no(`Not moved: ${refused.map((x) => `${x.name}: ${x.error}`).join(" ")} (${names.join(", ")} use ${c.from.slug}'s Stripe account, so they move together.)`, { apps: names }), what };
  const text = paymentsMoveText(pay);
  const head = { kind: "payments", from: c.from.slug, to: c.to.slug, ...paymentsField(pay), moves: [text.moves, ...names.map((n) => `the app ${n}${c.as ? ` (as ${there(n)})` : ""}, with its data and own domains`)], ...(text.stays.length ? { stays: text.stays } : {}), ...(text.after.length ? { after: text.after } : {}) };
  // (Payments go on with the account: the app's own line about the target's Stripe setup isn't so here)
  const own = (list: unknown) => ((list as string[] | undefined) ?? []).filter((x) => !/^Payments run on /.test(x));
  if (c.dryRun) {
    const minutes = apps.reduce((n, x) => n + (Number(x.d.background?.minutes) || 0), 0);
    return {
      ok: true,
      what,
      answer: answer({
        dryRun: true,
        ...head,
        apps: apps.map((x) => ({ app: there(x.name), moves: x.d.moves, ...(x.d.first ? { first: x.d.first } : {}), ...(x.d.replaces ? { replaces: x.d.replaces } : {}), ...(x.d.stays ? { stays: x.d.stays } : {}), ...(own(x.d.after).length ? { after: own(x.d.after) } : {}), background: x.d.background })),
        background: { minutes, how: `They copy in the background while they serve from ${c.from.slug} (deploys wait); all are read-only together for the last check, then switch at once with the Stripe account: all of them, or none.` },
        next: "Call again without dryRun: it starts in the background and answers at once with its group."
      })
    };
  }
  const list = apps.map((x) => ({ ...x.prepared!, params: { ...x.prepared!.params, after: own(x.prepared!.params.after) } }));
  const started = await src("jobStartAll", { apps: list, to: c.to.id, pay });
  if (isErr(started)) return { ...no(`Not moved: ${started.error}`), what };
  return {
    ok: true,
    later: true,
    what,
    answer: answer({
      started: true,
      group: started.group,
      ...head,
      apps: (started.jobs as { job: string; app: string }[]).map((x) => ({ ...x, app: there(x.app) })),
      next: `The same call again (or with job "${started.group}") says how far they are; cancel: true stops all of them. Tell the founder in one line it runs, and about how long.`
    })
  };
}

/** A name to offer where its own is taken. */
function freeName(slug: string, name: string): string {
  const n = `${slug}-${name}`;
  return n.length <= MAX_NEW_APP_NAME_LENGTH ? n : `${name}-2`;
}

/** Why the app can't leave its name: the company's numbers go to it (unless
 *  this is their move), and would go to nothing. */
async function tiedTo(c: Ctx, name: string): Promise<string | null> {
  const all = async (sql: string) => ((await c.env.DB.prepare(sql).bind(c.from.id, name).all<{ x: string }>()).results || []).map((r) => r.x);
  const numbers = c.numbers ? [] : await all(`SELECT number AS x FROM phone_number WHERE company_id = ? AND app = ? AND released_at IS NULL ORDER BY number`);
  if (numbers.length) {
    return `${name} answers ${numbers.join(", ")} in ${c.from.slug}: ${c.as ? "" : 'move the phone (kind "phone"), which takes the app along, or '}point ${numbers.length === 1 ? "it" : "them"} at another app first (setupPhone assign).`;
  }
  return null;
}

/** How often one object's copy, or its alarm, is tried before the move stops */
const MOVE_TRIES = 3;

/** One Durable Object's data copied from the frozen original into the new
 *  app's object, from the start (begin empties it), and checked: rows and
 *  bytes per table, keys. Its counts (with its alarm), or why not; a step
 *  that couldn't be reached throws. */
async function copyObject(c: Ctx, app: { name: string; there: string; incarnation: string }, object: { env: string; cls: string; name: string }): Promise<{ alarm?: unknown } | { error: string }> {
  const src = stepsOf(c.env, c.from.id);
  const dst = stepsOf(c.env, c.to.id);
  const parse = (v: unknown) => (isErr(v) ? v : JSON.parse(v as string));
  const out = (cursor: unknown) => src("outObject", { name: app.name, incarnation: app.incarnation, object, op: "export", cursor }).then(parse);
  const put = async (body: Record<string, unknown>) => {
    const r = parse(await dst("inObject", { name: app.there, object, body }));
    if (isErr(r)) throw new Error(r.error);
    return r;
  };
  const counts = parse(await src("outObject", { name: app.name, incarnation: app.incarnation, object, op: "counts" }));
  if (isErr(counts)) return counts;
  await put({ phase: "begin" });
  let page = await out(null);
  if (isErr(page)) return page;
  const schema = page.schema;
  await put({ phase: "tables", tables: schema.tables.map((t: { name: string; sql: string; config?: unknown }) => ({ name: t.name, sql: t.sql, ...(t.config ? { config: t.config } : {}) })) });
  let cur = page.cursor;
  for (let i = 0; cur; i++) {
    if (i >= 200_000) return { error: `${object.cls} "${object.name}" has more pages than a move copies.` };
    page = await out(cur);
    if (isErr(page)) return page;
    const stuck = stuckPage(cur, page.cursor);
    if (stuck) return { error: `${object.cls} "${object.name}" (${object.env}): ${stuck}` };
    if (page.rows?.length) await put({ phase: "rows", rows: page.rows });
    if (page.kv?.length) await put({ phase: "kv", kv: page.kv });
    cur = page.cursor;
  }
  const fin = await put({ phase: "finish", others: schema.others, seq: schema.seq });
  const differ = countsDiffer(counts, fin);
  if (differ) return { error: `the copy of ${object.cls} "${object.name}" (${object.env}) doesn't match the original (${differ}).` };
  return counts;
}

interface Counts {
  /** ints: a sum over the whole numbers of 2^53 and more; index: "broken"
   *  when a full-text index hasn't each row once (a runtime before r45 says neither) */
  tables: Record<string, { rows: number; bytes: number; ints?: number; index?: string }>;
  kv: number;
}
/** Where the target's counts differ from the source's (rows, bytes and
 *  whole numbers per table, keys), or null. */
export function countsDiffer(a: Counts, b: Counts): string | null {
  const names = new Set([...Object.keys(a.tables || {}), ...Object.keys(b.tables || {})]);
  for (const t of names) {
    const x = a.tables?.[t];
    const y = b.tables?.[t];
    if (!x || !y) return `table ${t} ${x ? "missing" : "extra"}`;
    if (x.rows !== y.rows) return `table ${t}: ${y.rows} rows of ${x.rows}`;
    if (x.bytes !== y.bytes) return `table ${t}: ${y.bytes} bytes of ${x.bytes}`;
    if (x.ints !== undefined && y.ints !== undefined && x.ints !== y.ints) return `table ${t}: whole numbers changed`;
    if (y.index) return `table ${t}: its full-text index doesn't have each row once`;
  }
  if ((a.kv || 0) !== (b.kv || 0)) return `${b.kv} keys of ${a.kv}`;
  return null;
}
