// A move of a big app to another company, in the background (the move
// tool starts it: mcp-move.ts; app-move-steps.ts has each company's half).
// For every app (MOVE_LIMITS.inOneCall), built for the big ones: hundreds
// of Durable Objects, one of hundreds of MB, many files (a move in one tool
// call was cut off by the client after about 4 minutes, its copy left
// half-way). The same steps as the move in one call, but a chunk at
// a time from the old company's alarm (beside its crons, as
// import-jobs.ts), each chunk recorded in app_move_job, so a restart, a
// deploy or an error goes on where it stopped; and paced, so the shared D1
// and the companies' objects aren't flooded (a fast bulk copy overloaded
// D1 once).
//
// The app keeps serving from the old company the whole time; deploys,
// rollbacks, scripts, restores and imports wait (MoveOut.jobHolds), but its
// crons run and it may make new objects. The order:
//   prepare  the target app, turned off ("move"), with its versions and
//            their files, and its secrets (sealed, as in the move)
//   files    its files, a page of filesPage at a time (COPY_AT_ONCE at
//            once, the page's index rows in one write to the target's DO)
//   objects  each object: its write mark set inside it (watch, below),
//            then exported page by page (a large object's rows and keys in
//            pages of MOVE_LIMITS.pageBytes, the export's own cursor) into
//            the target's object, its counts compared; unwritten at its
//            end, it is "copied", else "dirty" (copied again at once, up
//            to MOVE_JOB_TRIED_RETRIES times a round; after that it waits
//            for the round's check: one written on every request can't
//            loop). Small ones (smallBytes)
//            `parallel` at a time, each whole in one step; large ones one
//            at a time, a page per call. The target's object runs none of
//            the app's code meanwhile (app-move-steps.ts importSandbox)
//   scan     the copied ones asked again; dirty ones copied again, up to
//            `rounds` rounds while that shrinks; objects made meanwhile added
//   delta    the files written since, and the ones deleted since taken
//            away there too (prune)
//   rest     (more than restOver objects, with BIG_MOVES) the ones unwritten since their
//            copy, a batch at a time while the app runs: each checked as in
//            verify under a freeze of its own of a moment, restarted there
//            (its alarm in the freeze only: here it still runs), then left
//            at rest (AppHost.rest: its mark goes when anything starts it
//            again, sets its alarm, or with another release). Most objects of an app with
//            thousands are visitors who don't come back within the hour
//   freeze   the copy's hold (no new objects, crons wait), then every
//            object read-only, a batch at a time, its facet restarted (its
//            WebSockets close: they connect again to a read-only object).
//            The ones in use first, so a busy one stops it before those at
//            rest. One still at rest is done with that one call: nothing ran in
//            it since its check, so verify and restart skip it, and the
//            final check only asks for its mark once more. So the read-only
//            time goes by the objects in use, not by all of them
//   verify   each object asked once more: unwritten since its copy, it is
//            done ("ok", its alarm read); written or new, copied again now,
//            read-only, counts checked exactly
//   restart  the target's objects start again from their data, and their
//            alarms are set there (MoveIn.alarm), one request each (an
//            alarm the freeze put off keeps its own time)
//   final    every object asked once more right before the switch (a
//            socket that outlived the restart): written ones copied again,
//            restarted and checked (only those again: redo); after
//            `finalPasses` such passes it stops, naming them and why
//            (it renews the freeze of each object it asks)
//   switch   one step: the rest of its rows (documents, sign-ups, visits),
//            the files checked, the app turned on there, its domains
//            switched (recorded before: a step cut off there is finished or
//            switched back), the old app to the trash (outFinish); a
//            failure puts all of it back and tries again
//   after    the target's crons go on, sign-ups saved during the switch, a
//            last pass over the files, the old objects' marks put back
//            (unmark), both companies' activity
// Nothing switches before every object is "ok" and the files are all
// there. A chunk is idempotent: an object's import starts by emptying it,
// its tables, indexes, views and triggers are taken away there before
// they are made (sent twice, they are made again), a page of rows is one
// transaction (sent twice, its rows are there: the second fails on its
// keys and counts as done), keys and files are puts. minutesLeft is the
// estimate of what is left at the pace the job really had (pace).
// Every step on the target names the target app's incarnation (into):
// another app of the name there (another move's) is never written. It
// names this job too (moveJob): the target keeps its copy while the job
// runs or waits paused, and replaces it once the job ended without taking
// it away (copyState in app-move-copy.ts), never after a fixed hour.
// A read of an object that hits a passing error (its AppHost restarted
// under the call: "Network connection lost.", a busy one) is asked again
// (checkTries, within the step's budget), `checks` at once (checksFrozen
// while read-only). A call refused at Cloudflare's subrequest depth
// (DEPTH) ends the step: the next comes after a rest (depthWaitMs) with a
// smaller call budget (callCap, growing back on good steps), not counted
// as an error; more than depthYields rests in a row without progress
// (depthYieldsFrozen while read-only) count as one.
// After `retries` errors in a row the job stops ("paused": the freeze
// lifted, the target's copy kept); the same move call goes on from there,
// cancel takes the copy away again (also with the target company gone).
// A switch that can't be put back stops as "half": the old app turned
// off, nothing undone or copied again, the founder told.
//
// The write mark (watch): the runtime's own import mark (app-runtime.ts
// __markWritten, the table _openpolsia_import, in every runtime): the
// object marks it at its first write of rows, inside the object, whatever
// wrote (a request, an RPC call, an alarm, a WebSocket handler, a stream).
// A change of its schema alone (a table made or dropped, no row written)
// isn't a write there: a hash of its schema is compared too. The job puts
// a clean mark of its own in (the object's earlier one kept, and put back
// when the job ends) through the internal script and import operations;
// neither marks it written by itself.

import type { Env } from "../../platform/types";
import { MOVE_LIMITS, type MoveAs, type MoveIn, type MoveObject, type MoveOut } from "./app-move";
import { objectRequest, stuckPage } from "./app-move-steps";
import { FREEZE_LIMITS } from "./app-host";
import { EDGE_LIMITS } from "./app-edge";
import { IMPORT_MARK_TABLE, MOVE_IMPORT_OP, SCRIPT_OP } from "./runtime-api";
import { cleanupPrefix } from "../files/files";
import { fileIndex } from "../files/file-index";
import { holdCompany, LOCK_MS, releaseCompany } from "../../platform/company-lock";
import { findCompany, type McpCompany } from "../../mcp/mcp-account";
import { appServes } from "../domains/domain-catchall";
import { movePaymentsHistory, paymentsAllAt, paymentsSwitch, paymentsThere, planPaymentsMove, retagAccounts, type PaymentsMovePlan } from "../payments/stripe-move";
import { applyDomainMove, domainsMoved, planDomainMove, undoDomainMove, type DomainMovePlan } from "../domains/domain-manage";
import { MOVE_SWITCH, countsDiffer, recordMove } from "../../mcp/mcp-move";
import { TRASH_DAYS } from "../../platform/trash";
import { SINCE_HEADS_AT_ONCE } from "../files/files-cron";
import { isCopy } from "../files/copy-object";
import { blockLeft } from "../../platform/outside-eu";
import { companyDo } from "../../platform/company-region";

/** The app's rows before this table (app-move-steps.ts ROW_TABLES:
 *  versions and their files, which its objects need there) are copied
 *  first; the rest (documents, sign-ups, visits) at the switch. */
const MOVE_ROWS_FIRST = 2;
/** An object's earlier mark not known (a step cut off between its watch and its record) */
const UNKNOWN = JSON.stringify("unknown");

/** Times an object may be written during its background copy in one round
 *  and be copied again at once; after that it waits for the round's check
 *  (more rounds, else the freeze). Two: one written now and then still
 *  moves in the background; one written on every request can't loop. */
export const MOVE_JOB_TRIED_RETRIES = 2;

export const MOVE_JOB_LIMITS = {
  /** One step's wall time and calls (the alarm comes back for the next) */
  stepMs: 15_000,
  stepCalls: 300,
  /** Between two steps */
  gapMs: 1_000,
  /** Paced: at most this fast on average (a step that did more waits longer) */
  bytesPerSecond: 4_000_000,
  objectsPerSecond: 10,
  filesPerSecond: 300,
  /** ... and their bytes, only for the estimate (dryRun, minutesLeft):
   *  three streams at once, each through the target's object */
  fileBytesPerSecond: 40_000_000,
  /** Files per page: one call to the target (a list, a get and a put per
   *  file, a head too on a later pass: under the 1,000 subrequests of one
   *  call; at most COPY_PAGE_BYTES), COPY_AT_ONCE at a time within the
   *  call's six connections, its index rows in one write to the target's
   *  own DO. (Until 23 Dec 2026 5 a second and 25 a page, one by one, from
   *  when each file was a row in the shared D1: 666,000 files took 44
   *  hours.) filesPerSecond is a ceiling: the connections set the pace. */
  filesPage: 200,
  /** How far back a pass over the files written since (sincePass) looks
   *  before the moment it starts: a write the index dated a little earlier
   *  (another object's clock, a write under way) is still in it */
  sinceMarginMs: 60_000,
  /** Objects frozen, checked, restarted or given their alarm at once */
  batch: 20,
  /** Over this many objects, the ones unwritten since their copy are put
   *  at rest before the freeze (settleSome); each is frozen for restMs at
   *  most then (a step cut off: it lapses), never with an alarm due sooner
   *  than restAlarmMs */
  restOver: 200,
  restMs: 60_000,
  restAlarmMs: 3 * 60_000,
  /** ... and this many of those frozen, or asked, at once: one short call each */
  restBatch: 50,
  /** Background rounds over the written objects before the freeze */
  rounds: 3,
  /** An object written while read-only is copied again at most this often */
  frozenTries: 3,
  /** An object whose copy doesn't match is copied again at most this often */
  restarts: 2,
  /** The freeze, renewed when less than renewMs is left (more than the
   *  old copy's read-only time after the switch, MOVE_LIMITS.afterMs) */
  freezeMs: FREEZE_LIMITS.maxMs,
  renewMs: 7 * 60_000,
  /** ... one short call each, and not for those with more than this left
   *  (the last check renews each object it asks) */
  renewOverMs: 10 * 60_000,
  /** Errors in a row before the job stops (paused) */
  retries: 5,
  /** A freeze that found an object still busy (requests running after
   *  FREEZE_LIMITS.drainMs): all of it thawed at once, tried again after
   *  freezeWaitMs (doubled each time) with writes working meanwhile, at
   *  most freezeTries times; then the job stops (paused): too busy */
  freezeTries: 3,
  freezeWaitMs: 60_000,
  /** A check of an object (written, its alarm, a read of its data) that
   *  hit a passing error (TRANSIENT: its AppHost restarted under the call)
   *  is asked again, this often, waitMs apart; and at most `checks` such
   *  calls run at once */
  checkTries: 3,
  checkWaitMs: 1_000,
  checks: 6,
  /** Cloudflare's subrequest depth reached (DEPTH): the step ends and the
   *  next comes after this rest, not counted as an error, up to depthYields
   *  times in a row */
  depthWaitMs: 30_000,
  depthYields: 10,
  /** ... while read-only (freeze to switch): the read-only time short */
  depthYieldsFrozen: 3,
  /** The call budget after a rest: never below this */
  depthMinCalls: 12,
  /** ... while read-only (verify, final): the read-only time short */
  checksFrozen: 12,
  /** Objects up to this size (their last reported one) are copied several
   *  at once, each whole in one step (most apps' many objects are small) */
  smallBytes: 1_000_000,
  /** ... this many at once (each a handful of calls; paced by objectsPerSecond) */
  parallel: 6,
  /** ... and one with more pages than this is copied alone after all */
  smallPages: 8,
  /** The last check before the switch, again over what it found, at most
   *  this often: then the job stops and says which objects and why */
  finalPasses: 4,
  /** This many renewals that came too late (tooLate): it stops */
  lateTries: 4,
  /** How often it checks that its copy in the target is still there */
  checkMs: 60_000,
  /** A group (params.group): how often one looks whether the others are
   *  there; what was written in a longer wait is copied again before the
   *  freeze; a last check older than this is done again (twice at most) */
  groupWaitMs: 5_000,
  gatherFreshMs: 60_000,
  finalFreshMs: 5 * 60_000,
  /** Switches undone after they happened, before it stops (paused) */
  undoTries: 2,
  /** How often a switch is put back before it stays half moved */
  backTries: 3,
  /** ... and at most these to learn where the account is, before a group ends half */
  whereTries: 30,
  /** ... a try sooner than this after the last one isn't counted */
  tryMs: 10_000,
  /** ... the switch begins only with this much of each one's freeze left */
  switchLeftMs: 4 * 60_000,
  /** Its locks on the two companies renewed this often (company-lock.ts
   *  LOCK_MS: they lapse after 5 minutes without) */
  lockMs: 60_000
};

/** The target's copy isn't there any more (deleted, another app of the name) */
const COPY_GONE = /isn't being moved here|isn't this move's copy/;

type Step = (step: string, a?: Record<string, unknown>) => Promise<any>;
type Obj = { env: "preview" | "production"; cls: string; name: string };
type Phase = "prepare" | "files" | "objects" | "scan" | "delta" | "prune" | "rest" | "freeze" | "verify" | "restart" | "alarms" | "final" | "switch" | "after" | "unmark" | "thaw";

/** What the job needs of the old company's DO. */
export interface MoveJobDeps {
  env: Env;
  /** This company's SQL (the job's rows) */
  sql: any;
  companyId: string;
  /** A step of this company's half, run here (move-steps.ts) */
  src: Step;
  /** A step of the target company's half (default: its DO's moveStep) */
  dst?: (companyId: string) => Step;
}

/** Fixed when it starts (the move tool's plan). */
export interface MoveJobParams {
  name: string;
  as: MoveAs;
  /** The same company (a new name) */
  renamed: boolean;
  withDomains: boolean;
  userId: string;
  client: string | null;
  /** How that connection signed in (audit.ts); a job from before has none */
  signedIn?: import("../../platform/audit").SignIn | null;
  /** The target app's incarnation (its own: never a copy another try left) */
  targetIncarnation: string;
  /** The app's folder here: its images, fonts, PDFs and audio are copied
   *  from it (doc-files.ts; a job from before: apps/<name>) */
  fromFolder?: string;
  off: boolean;
  secrets: string[];
  /** The move tool's words for it (its final answer) */
  moves: string[];
  /** Its files' bytes when it started (minutesLeft) */
  fileBytes?: number;
  /** BIG_MOVES was on for it: many objects are put at rest (many) */
  big?: boolean;
  stays: string[];
  after: string[];
  /** It switches together with others (kind "payments": the company's own
   *  Stripe account with every app that uses it), all of them or none. The
   *  lead's job switches them all; pay: what goes along (stripe-move.ts) */
  group?: { id: string; lead: boolean; pay?: PaymentsMovePlan };
}

/** What an app's switch needs, once its copy is on (Run.ready) */
interface Ready {
  domains: DomainMovePlan | null;
  served: string[];
  signupsAfter: number;
  fingerprint: string;
}

interface Cur extends Obj {
  rid: number;
  epoch: string;
  /** A hash of its schema when its mark was set */
  schema?: string;
  step: "start" | "pages" | "finish";
  cursor?: unknown;
  others?: unknown;
  seq?: unknown;
  pending?: boolean;
  finishing?: boolean;
  /** Copied again from its start (a finish that may have run, or a copy that didn't match) */
  restarts?: number;
  frozen: boolean;
  bytes: number;
}

/** The last check's objects by the class their code ran in: the freeze's
 *  ("moving": the freeze held there), the app's own, or not known; and how
 *  often a WebSocket woke one without a call. Counts only */
type Held = { moving: number; own: number; unknown: number; woke: number };
interface JobState {
  phase: Phase;
  beginning?: boolean;
  began?: boolean;
  rows?: [number, number] | null;
  rowsPending?: boolean;
  rowsDone?: boolean;
  secretsDone?: boolean;
  added: { secrets: string[] };
  filesCursor?: string | null;
  /** The files pass under way covers only the files written since this
   *  (ISO, the file index's updated_at): the short pass after the full one */
  filesSince?: string | null;
  /** ... and written before this (ISO: when it began), so it ends */
  filesUntil?: string | null;
  /** When the last full pass over the changed files began (ISO, less
   *  sinceMarginMs): the short pass after it starts from here */
  deltaFrom?: string | null;
  /** When the last short pass began (ISO, less sinceMarginMs): the switch
   *  counts only the files written before it (those after come with the
   *  pass after the switch), and that pass looks at these first */
  sinceFrom?: string | null;
  /** The pass after the switch: its look at the files written since
   *  sinceFrom is done, now every file once more */
  afterSinceDone?: boolean;
  round: number;
  lastDirty?: number;
  cur?: Cur | null;
  scan?: number;
  freezing?: { rid: number; started: number; renewal: boolean; back: Phase; held?: boolean; others?: boolean; woken?: boolean } | null;
  /** The background check after a stop, and the last check: asked the
   *  objects at rest up to this rowid (-1: all) */
  restAt?: number;
  /** ... the platform's release their marks are of (toRest): another one takes them all away */
  restOf?: string;
  frozenUntil?: number | null;
  frozenAt?: number | null;
  /** The read-only time (readOnlyMsOf): the freeze windows closed so far
   *  (ms), and when the open one began */
  readOnlyMs?: number;
  readOnlyFrom?: number | null;
  tries?: number;
  /** The switch's domains, recorded before they switch (a step cut off
   *  after it finds them here: finished, or switched back) */
  switching?: {
    domains: DomainMovePlan | null;
    others?: DomainMovePlan[];
    paidAt?: string;
    /** It really was at the new company (recorded before it is put back) */
    was?: true;
    /** How often it couldn't be put back; then it stays: half, because of this */
    tries?: number;
    half?: string;
    /** ... and the account stays with the old company: it couldn't follow */
    stays?: string;
    /** ... the tries that couldn't read where the account is, and when the last one was */
    blind?: number;
    triedAt?: number;
  } | null;
  /** The freeze renewed while that isn't known (holdFrozen) */
  holding?: { rid: number; started: number; restDone?: boolean } | null;
  /** The payments switched then (ISO); their history moved with it */
  paidAt?: string;
  payDone?: boolean;
  /** Switches undone after they happened (each copies its objects again) */
  undone?: number;
  /** In a group: 1, all copied and waiting for the others; 2, caught up
   *  with what was written while it waited: ready to be read-only */
  gather?: number;
  gatherAt?: number;
  /** When its last check before the switch ended, and how often it was
   *  done again because the others weren't there yet */
  finalAt?: number;
  finalAgain?: number;
  fin?: { trashId: string; documentsTrashId?: string; lateRows?: string; readOnlySeconds: number; finalChecks?: number; inFreeze?: Held } | null;
  /** The sign-ups the switch's step copied there (ids after lo, up to hi):
   *  only those go when it is undone (new ones made there stay) */
  tail?: { lo: number; hi?: number } | null;
  /** Its marks put back, then: done (its result) or half (its message) */
  unmarkThen?: { status: "done" | "half"; extra: Record<string, string> } | null;
  afterStep?: number;
  /** ... its last pass over the files failed: nothing is deleted there */
  afterFailed?: boolean;
  warnings?: string[];
  /** After the thaw: stopped, cancelled, or on from thawFrom */
  thawThen?: "paused" | "cancelled" | "running" | null;
  /** The phase it stopped in */
  thawFrom?: Phase | null;
  /** The target company is gone (cancelled without its steps) */
  targetGone?: boolean;
  keptAt?: number;
  /** Its locks on both companies (company-lock.ts): neither is deleted while it runs */
  locks?: Record<string, string>;
  locksAt?: number;
  /** Its measured pace (an honest minutesLeft): since when, and the work
   *  done since in moveJobEstimate's seconds */
  pace?: { at: number; work: number } | null;
  /** The last check found objects written: only those are copied,
   *  restarted and checked again (rowids), how often, and why */
  redo?: number[] | null;
  finalPasses?: number;
  /** What the last check found the objects' code running in (Held) */
  held?: Held;
  /** How often a renewal came too late (lateTries) */
  lates?: number;
  /** ... found while it wasn't known whether it had switched: frozen again
   *  from the start once that is known */
  lapsed?: boolean;
  redoWhy?: string[] | null;
  /** Steps in a row that ended on Cloudflare's subrequest depth (DEPTH)
   *  without moving on */
  depthInRow?: number;
  /** A step's call budget after such a rest (growing back on good steps) */
  callCap?: number | null;
  /** Small ones that turned out larger (or whose copy didn't match): copied
   *  alone, page by page (rowids) */
  alone?: number[];
  /** Objects written during their background copy in this round: how many
   *  times (rowid -> count). One written MOVE_JOB_TRIED_RETRIES times is not
   *  copied again before the round's check (scan), so one the app writes
   *  all the time ends in the freeze instead of being copied again forever
   *  while it runs; one written once is simply copied again at once */
  tried?: { round: number; n: Record<string, number> } | null;
  /** Freezes in a row that found an object busy, and the next not before */
  freezeFails?: number;
  freezeAfter?: number | null;
}

interface JobRow {
  id: string;
  app: string;
  incarnation: string;
  to_company: string;
  params: string;
  state: string;
  status: string;
  cancel: number;
  errors_in_row: number;
  next_at: number;
  started_at: string;
}

const isErr = (v: unknown): v is { error: string } => !!v && typeof v === "object" && typeof (v as { error?: unknown }).error === "string";
class Pause extends Error {}
/** An error that passes: the call didn't reach the object or its answer
 *  didn't come back (its AppHost or its sandbox restarted under it) */
const TRANSIENT = /Network connection lost|Durable Object (was )?reset|object reset|code (was|has been) updated|internal error|Connection (reset|closed)|disconnected|timed? ?out|HTTP 503 [\s\S]*This app is busy/i;
/** Cloudflare's subrequest depth limit. An object's AppHost called the
 *  company DO back around each call the job made: its registration, its
 *  size during the call when it changed (app-host.ts noteSize,
 *  appObjectSize), its usage at once when it was idle again (flushLater,
 *  flushLines, appEdgeReport), one hop deeper than the call. Cloudflare
 *  counts a call the company DO makes as part of the newest request it is
 *  handling, so while those came in, each wave of calls of a long job step
 *  went a level deeper, until a call was refused (likely; not measured on
 *  Cloudflare). The job's own operations are quiet now (objectRequest,
 *  alarmOp quiet: nothing calls back, the company DO counts and notes from
 *  the answers); this stays for what else may: asking again at once only
 *  goes deeper, so the step ends, the next comes after a rest
 *  (depthWaitMs), with fewer calls (callCap), never counted toward a pause. */
const DEPTH = /Subrequest depth limit exceeded|looped back into the Workers runtime/i;
/** ... matched on the error itself, after the object's own words
 *  (`Cls "name" (env): `: a class or object named "SessionTimeout" or
 *  "disconnected-users" makes no error a passing one). "overloaded" is
 *  none: the step waits a minute on it (a shared database overloaded). */
export function passingError(error: string): boolean {
  const m = /^[A-Za-z_$][\w$]* "(?:[^"\\]|\\.)*" \((?:production|preview)\): /.exec(error);
  return TRANSIENT.test(m ? error.slice(m[0].length) : error);
}
/** The target company is gone: the job is cancelled */
class Gone extends Error {}
const words = (e: unknown) => String((e as Error)?.message || e).slice(0, 400);
const mb = (b: number) => Math.round((Number(b) || 0) / 104857.6) / 10;
const objOf = (r: any): Obj => ({ env: r.env === "preview" ? "preview" : "production", cls: String(r.cls), name: String(r.name) });
type Err = { error: string };
const err = (error: string): Err => ({ error });

/** The work of a move in seconds, as the job paces it: about 0.4 s per
 *  object, its data at bytesPerSecond, its files at filesPerSecond (or at
 *  fileBytesPerSecond, whichever takes longer). */
function moveJobWork(o: { objects: number; bytes: number; files: number; fileBytes?: number }): number {
  const L = MOVE_JOB_LIMITS;
  return o.objects * 0.4 + o.bytes / L.bytesPerSecond + Math.max(o.files / L.filesPerSecond, (o.fileBytes || 0) / L.fileBytesPerSecond);
}

/** About how long it takes (minutes), from its sizes: at its pace, about
 *  0.4 s per object and a minute for the rest. */
export function moveJobEstimate(o: { objects: number; bytes: number; files: number; fileBytes?: number }): number {
  return Math.max(1, Math.ceil((moveJobWork(o) + 60) / 60));
}

/** About 0.1 s per check of an object (written, or its alarm) */
const CHECK_SECONDS = 0.1;

/** The checks still ahead (all copied already, it said a minute while
 *  1,951 objects were still to check): the background check (written),
 *  the read-only one and the last one (written and alarm each), the
 *  current pass from where it is (after: objects it hasn't reached) */
export function checksAhead(phase: string | undefined, objects: number, after: number): number {
  switch (phase) {
    case "prepare":
    case "files":
    case "objects":
      return 5 * objects;
    case "scan":
      return after + 4 * objects;
    case "delta":
    case "prune":
    case "rest":
    case "freeze":
      return 4 * objects;
    case "verify":
      return 2 * after + 2 * objects;
    case "restart":
    case "alarms":
      return 2 * objects;
    case "final":
      return 2 * after;
    default:
      return 0;
  }
}

/** The minutes left of a running job: the estimate of what is left, at the
 *  pace it really had (its time per second of estimated work, once it did
 *  a minute's worth: the estimate alone said 15 minutes for hours). */
export function moveJobMinutesLeft(left: { objects: number; bytes: number; files: number; fileBytes?: number; checks?: number }, pace: { at: number; work: number } | null | undefined, now = Date.now()): number {
  const est = moveJobWork(left) + (left.checks || 0) * CHECK_SECONDS + 60;
  const spent = pace ? (now - pace.at) / 1000 : 0;
  const factor = pace && pace.work >= 20 && spent >= 60 ? Math.min(200, Math.max(0.25, spent / pace.work)) : 1;
  return Math.max(1, Math.ceil((est * factor) / 60));
}

/** Its tables in the old company, made by its first job (app-move.ts reads
 *  app_move_job where it is): one row per move (its state: where it is;
 *  cancel: asked for, never written by a step), one per object while it
 *  runs (copied under which mark, its alarm, its mark from before). */
export function ensureMoveJobTables(sql: any): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS app_move_job (
  id TEXT PRIMARY KEY, app TEXT NOT NULL, incarnation TEXT NOT NULL, to_company TEXT NOT NULL, params TEXT NOT NULL, state TEXT NOT NULL, status TEXT NOT NULL,
  cancel INTEGER NOT NULL DEFAULT 0, objects INTEGER NOT NULL DEFAULT 0, objects_done INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, bytes_done INTEGER NOT NULL DEFAULT 0,
  files INTEGER NOT NULL DEFAULT 0, files_done INTEGER NOT NULL DEFAULT 0, errors_in_row INTEGER NOT NULL DEFAULT 0, last_error TEXT, result TEXT,
  next_at INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS app_move_job_object (
  job TEXT NOT NULL, env TEXT NOT NULL, cls TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
  epoch TEXT, schema TEXT, alarm INTEGER, alarm_pre INTEGER, frozen INTEGER NOT NULL DEFAULT 0, prior TEXT, rest INTEGER NOT NULL DEFAULT 0, alarm_there INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (job, env, cls, name))`);
  // (made before `rest`: at rest since its check, settleSome)
  try {
    sql.exec("SELECT rest FROM app_move_job_object LIMIT 0");
  } catch {
    sql.exec("ALTER TABLE app_move_job_object ADD COLUMN rest INTEGER NOT NULL DEFAULT 0");
  }
  // (... and before `alarm_there`: an alarm was set at the target; those of
  // a job under way may have one)
  try {
    sql.exec("SELECT alarm_there FROM app_move_job_object LIMIT 0");
  } catch {
    sql.exec("ALTER TABLE app_move_job_object ADD COLUMN alarm_there INTEGER NOT NULL DEFAULT 0");
    sql.exec("UPDATE app_move_job_object SET alarm_there = 1");
  }
  // (... and before `until`: read-only at least until then)
  try {
    sql.exec("SELECT until FROM app_move_job_object LIMIT 0");
  } catch {
    sql.exec("ALTER TABLE app_move_job_object ADD COLUMN until INTEGER NOT NULL DEFAULT 0");
  }
}

// ---------- Each company's own steps for it (move-steps.ts) ----------

/** The old company: the copy's hold (no deploys, new objects or crons
 *  until the switch, for ms), then these objects read-only for ms (each
 *  waits for its requests in progress) and their facets restarted, so
 *  their WebSockets close (they connect again to the read-only object;
 *  a handler of an open one would write past the freeze). */
/** rest: their marks (settleSome); one still at rest is only frozen, one
 *  that isn't is left as it is (rested: false; the job freezes it with the
 *  others). renew: read-only already, now for longer: nothing restarts
 *  (what runs in them began read-only). late: one's freeze had ended by its
 *  own clock, so it may have been written: all of it from the start. */
export async function freezeSome(out: MoveOut, name: string, incarnation: string, objects: Obj[], ms: number, rest?: string[], renew = false): Promise<{ ok: true; alarms: (number | null)[]; rested?: boolean[]; late?: boolean } | Err> {
  const a = out.p.app(name);
  if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile.`);
  if (!out.jobHolds(name)) return err(`${name} has no background move.`);
  out.keep(name, ms);
  const companyId = await out.p.companyId();
  if (rest || renew) {
    const r = await Promise.all(objects.map((o, i) => out.p.host(a, o.env, companyId, o.cls, o.name).freeze(a.created_at, ms, rest && (rest[i] || "-"), undefined, renew && !rest).catch((e) => ({ error: words(e) }))));
    const bad = r.find((x) => "error" in x) as Err | undefined;
    // (an AppHost from before marks: frozen, and not at rest)
    return bad ? err(`Couldn't freeze ${name}'s data for the switch: ${bad.error.slice(0, 200)}`) : { ok: true, alarms: [], rested: r.map((x) => "rested" in x && x.rested === true), ...(renew && !rest && r.some((x) => !("late" in x) || x.late) ? { late: true } : {}) };
  }
  const alarms: (number | null)[] = [];
  const results = await Promise.all(
    objects.map(async (o, i) => {
      const host = out.p.host(a, o.env, companyId, o.cls, o.name);
      // Its alarm as it is before the freeze (one due meanwhile is put off: AppHost.alarm)
      const v = out.p.version(o.env === "preview" ? a.preview_version : a.production_version);
      alarms[i] = v ? await host.alarmOp(await out.p.specFor(a, o.env, v, o.cls, o.name), "get", null, true).catch(() => null) : null;
      const r = await host.freeze(a.created_at, ms).catch((e) => ({ error: words(e) }));
      if (!("error" in r)) await host.abortApp("This app is moving to another company: connect again in a moment.").catch(() => {});
      return r;
    })
  );
  const bad = results.find((r) => "error" in r) as Err | undefined;
  if (!bad) return { ok: true, alarms: alarms.map((x) => (typeof x === "number" ? x : null)) };
  // One still busy (that one as it was): this batch writes again at once,
  // the job thaws the rest and tries later (MOVE_JOB_LIMITS.freezeTries)
  const busy = results.some((r) => "error" in r && /still busy with/.test(r.error));
  if (busy) await Promise.all(objects.map((o) => out.p.host(a, o.env, companyId, o.cls, o.name).unfreeze().catch(() => {})));
  return { ...err(`Couldn't freeze ${name}'s data for the switch: ${bad.error.slice(0, 200)}`), ...(busy ? { busy: true } : {}) };
}

/** Objects copied and not written since, put at rest while the app runs
 *  (MOVE_JOB_LIMITS.restOver): each read-only for a moment, its facet
 *  restarted, asked as the last checks ask (its write mark and schema, its
 *  alarm), then its mark set and writes work again (AppHost.rest). "busy":
 *  in use now, an alarm due soon, or not to be asked: the freeze has it. */
export async function settleSome(out: MoveOut, name: string, incarnation: string, objects: (Obj & { epoch: string; schema: string })[]): Promise<{ ok: true; done: { how: "rest" | "written" | "busy"; alarm: number | null }[] } | Err> {
  const L = MOVE_JOB_LIMITS;
  const a = out.p.app(name);
  if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile.`);
  if (!out.jobHolds(name)) return err(`${name} has no background move.`);
  const companyId = await out.p.companyId();
  const done = await Promise.all(
    objects.map(async (o) => {
      const busy = { how: "busy" as const, alarm: null };
      const v = out.p.version(o.env === "preview" ? a.preview_version : a.production_version);
      if (!v || !o.epoch) return busy;
      const host = out.p.host(a, o.env, companyId, o.cls, o.name);
      let frozen = false;
      try {
        const f = await host.freeze(a.created_at, L.restMs, undefined, 0);
        if ("error" in f) return busy;
        frozen = true;
        await host.abortApp("This app is moving to another company: connect again in a moment.");
        const w = await objectWatch(out, name, incarnation, o, "written", o.epoch, { schema: o.schema });
        if (isErr(w)) return busy;
        if (JSON.parse(w).written === true) return { how: "written" as const, alarm: null };
        // (One due sooner could have been put off by this freeze, and would end its rest)
        const at = await host.alarmOp(await out.p.specFor(a, o.env, v, o.cls, o.name), "get", null, true);
        const alarm = typeof at === "number" ? at : null;
        if (alarm !== null && alarm < Date.now() + L.restAlarmMs) return busy;
        if ((await host.rest(a.created_at, o.epoch, alarm)) !== true) return busy;
        frozen = false;
        return { how: "rest" as const, alarm };
      } catch (e) {
        console.error("move job: an object not put at rest", o.cls, words(e).slice(0, 200));
        return busy;
      } finally {
        // (no WebSocket connected in this moment: AppHost refuses them)
        if (frozen) await host.unfreeze().catch(() => {});
      }
    })
  );
  return { ok: true, done };
}

/** ... which of these are read-only (writing: or not) and still at rest */
export async function restedSome(out: MoveOut, name: string, incarnation: string, objects: Obj[], rest: string[], writing = false): Promise<{ ok: true; rested: boolean[] } | Err> {
  const a = out.p.app(name);
  if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile.`);
  const companyId = await out.p.companyId();
  return { ok: true, rested: await Promise.all(objects.map((o, i) => out.p.host(a, o.env, companyId, o.cls, o.name).rested(rest[i] || "-", writing).catch(() => false))) };
}

/** ... and back: these objects write again; last: the copy's hold goes
 *  too (the job still holds deploys). */
export async function thawSome(out: MoveOut, name: string, objects: Obj[], last: boolean): Promise<{ ok: true }> {
  const a = out.p.app(name);
  if (last) out.release(name);
  if (a) {
    const companyId = await out.p.companyId();
    await Promise.all(objects.map((o) => out.p.host(a, o.env, companyId, o.cls, o.name).unfreeze().catch(() => {})));
  }
  return { ok: true };
}

/** Whether an object's alarm, at now, is only the one it had before the
 *  freeze (pre), put off by it: AppHost.alarm sets a due one to its own
 *  freeze's end and a second. Each object's freeze ends freezeMs after
 *  the batch that froze it (or renewed it: every few minutes, a batch at
 *  a time), anywhere from the job's freeze (frozenAt) until now: a later
 *  time than pre in that window. (Measured from the job's freeze alone, a
 *  batch frozen or renewed minutes later looked like a new alarm, and the
 *  last check copied it again on every pass.) */
export function freezeMovedAlarm(at: number | null, pre: number | null, frozenAt: number | null, now: number, ms = MOVE_JOB_LIMITS.freezeMs): boolean {
  if (at === null || pre === null || frozenAt === null || at <= pre) return false;
  const slack = 120_000;
  return at >= frozenAt + ms + 1000 - slack && at <= now + ms + 1000 + slack;
}

/** When the app's current read-only window began (a job from before
 *  readOnlyFrom: its first freeze) */
function readOnlyStart(s: Pick<JobState, "readOnlyFrom" | "frozenAt">): number | null {
  return (s.readOnlyFrom === undefined ? s.frozenAt : s.readOnlyFrom) ?? null;
}

/** How long the app has been read-only in this job (readOnlySeconds), in
 *  ms: its freeze windows added up. A window opens with a freeze and
 *  closes when it ends by itself (frozenUntil: each object's freeze ends
 *  after its limit), at a thaw or at the switch. A switch whose count of
 *  files fails goes back to the short pass and freezes again: the time
 *  between, writes working, doesn't count. (Measured from the first
 *  freeze, a move with a few short freezes said 9 hours read-only.) */
export function readOnlyMsOf(s: Pick<JobState, "readOnlyMs" | "readOnlyFrom" | "frozenAt" | "frozenUntil">, now: number): number {
  const from = readOnlyStart(s);
  return (s.readOnlyMs || 0) + (from ? Math.max(0, Math.min(now, s.frozenUntil ?? now) - from) : 0);
}

/** A freeze begins at at: a window of its own, unless the last one still
 *  holds then (its objects read-only until frozenUntil). The last one's
 *  end no longer caps it (frozenUntil is set again once this freeze is
 *  done): a freeze stopped half-way counts until its thaw. */
export function readOnlyOpen(s: Pick<JobState, "readOnlyMs" | "readOnlyFrom" | "frozenAt" | "frozenUntil">, at: number): void {
  const from = readOnlyStart(s);
  if (from && s.frozenUntil && s.frozenUntil <= at) {
    s.readOnlyMs = (s.readOnlyMs || 0) + Math.max(0, s.frozenUntil - from);
    s.readOnlyFrom = at;
  } else s.readOnlyFrom = from || at;
  s.frozenUntil = null;
}

/** Writes work again (a thaw, its freeze ended): the window closes */
function readOnlyClose(s: Pick<JobState, "readOnlyMs" | "readOnlyFrom" | "frozenAt" | "frozenUntil">, now: number): void {
  s.readOnlyMs = readOnlyMsOf(s, now);
  s.readOnlyFrom = null;
}

/** Whether the app is read-only now (the status's readOnlySince): under a
 *  freeze, or in the short pass after a failed switch while the last
 *  freeze still holds */
function readOnlyNow(s: JobState, now: number): boolean {
  if (!readOnlyStart(s)) return false;
  const holds = (s.frozenUntil ?? 0) > now;
  if (s.phase === "freeze") return !!s.freezing || holds;
  return ["verify", "restart", "alarms", "final", "switch"].includes(s.phase) || (["delta", "prune"].includes(s.phase) && holds);
}

/** From its freeze on: read-only until it switched, or thaws */
const FROZEN: Phase[] = ["freeze", "verify", "restart", "alarms", "final", "switch"];

const readOnlySecondsOf = (s: JobState) => Math.round(readOnlyMsOf(s, Date.now()) / 100) / 10;

/** A short hash of a text (an object's schema) */
function hashOf(t: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16) + ":" + t.length;
}

/** Its schema, as one text (its tables, indexes, views and triggers; not
 *  the runtime's own). The first form also had SQLite's own (sqlite_stat1,
 *  which ANALYZE and PRAGMA optimize make and change without a write of
 *  the app's: a read-only object looked written); a hash says its form
 *  ("v2:"; the first had none), so one taken before is compared as it was taken. */
const SCHEMA_SQL_1 = `(SELECT group_concat(x, char(10)) FROM (SELECT type || ' ' || name || ' ' || coalesce(sql, '') AS x FROM sqlite_master WHERE substr(name, 1, 12) != '_openpolsia_' AND substr(name, 1, 4) != '_cf_' ORDER BY type, name))`;
const SCHEMA_SQL = `(SELECT group_concat(x, char(10)) FROM (SELECT type || ' ' || name || ' ' || coalesce(sql, '') AS x FROM sqlite_master WHERE substr(name, 1, 12) != '_openpolsia_' AND substr(name, 1, 4) != '_cf_' AND substr(name, 1, 7) != 'sqlite_' ORDER BY type, name))`;
const schemaHash = (t: string) => "v2:" + hashOf(t);
const schemaSqlOf = (hash: string) => (hash.startsWith("v2:") ? SCHEMA_SQL : SCHEMA_SQL_1);
const schemaHashOf = (hash: string, t: string) => (hash.startsWith("v2:") ? schemaHash(t) : hashOf(t));

/** The class an object's code runs in (Held), and how often a WebSocket woke it */
export async function signOf(ask: () => Promise<number>): Promise<{ cls: keyof Held; woke: number }> {
  try {
    return { cls: "moving", woke: await ask() };
  } catch (e) {
    // (workerd's words; an AppHost from before freezeSign misses that one: unknown)
    return { cls: /not implement the method "?__openpolsiaMoving/.test(String(e)) ? "own" : "unknown", woke: 0 };
  }
}

/** One of the app's objects in the old company: its alarm, or its write
 *  mark (header): watch (a clean mark of this epoch; the row from before,
 *  if any, answered as prior; its schema's hash), written (whether the
 *  object wrote rows or changed its schema since, and why: rows, another
 *  mark, its mark gone, schema), unmark (the row from before back, written
 *  since or not), as JSON. gone: the app is in the trash (moved): its row
 *  there. An object that can't be asked is an error, never "written" (a
 *  hiccup counted as a write copied it again, and again in the last check). */
export async function objectWatch(
  out: MoveOut,
  name: string,
  incarnation: string,
  o: Obj,
  op: "alarm" | "watch" | "written" | "unmark",
  epoch: string,
  x: { prior?: unknown; schema?: string; gone?: string; sign?: boolean } = {}
): Promise<string | Err> {
  let a = out.p.app(name);
  if (x.gone) {
    // Its objects after the switch: the row kept in the trash
    const t = [...out.p.sql.exec("SELECT data FROM trash WHERE id = ? AND kind = 'app'", x.gone)][0] as { data: string } | undefined;
    a = t ? JSON.parse(t.data).row : undefined;
  } else if (!out.isMoving(name)) return err(`${name} isn't being moved.`);
  if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
  const v = out.p.version(o.env === "preview" ? a.preview_version : a.production_version);
  if (!v) return err(`${name} has no ${o.env} version.`);
  try {
    if (op === "alarm") {
      const at = await out.p.host(a, o.env, await out.p.companyId(), o.cls, o.name).alarmOp(await out.p.specFor(a, o.env, v, o.cls, o.name), "get", null, true);
      return JSON.stringify({ ok: true, alarm: typeof at === "number" ? at : null });
    }
    // SQL through the internal script operation (a row it deletes marks
    // nothing: the mark's own update finds no row then)
    const sqlOf = async (statements: string[]) => {
      const r = await objectRequest(out.p, a!, v, o, SCRIPT_OP, { kind: "sql", statements });
      if (isErr(r)) throw new Error(r.error);
      return ((JSON.parse(r).rows || []) as Record<string, unknown>[])[0] ?? null;
    };
    // A row put in by the import operation, which also makes the object
    // look its mark up again at its next write
    const put = async (row: { run: string; at: number; dirty: number }) => {
      const r = await objectRequest(out.p, a!, v, o, MOVE_IMPORT_OP, { phase: "rows", rows: [{ table: IMPORT_MARK_TABLE, cols: ["id", "run", "at", "dirty"], rowid: false, rows: [[1, row.run, row.at, row.dirty]] }] });
      if (isErr(r)) throw new Error(r.error);
    };
    if (op === "written") {
      const was = String(x.schema ?? "");
      let row: Record<string, unknown> | null;
      try {
        row = await sqlOf([`SELECT (SELECT run FROM ${IMPORT_MARK_TABLE} WHERE id = 1) AS run, (SELECT dirty FROM ${IMPORT_MARK_TABLE} WHERE id = 1) AS dirty, ${schemaSqlOf(was)} AS s`]);
      } catch (e) {
        // Its mark is gone (the object was emptied): written; anything else is an error
        if (!/no such table/i.test(words(e))) throw e;
        row = null;
      }
      const why = !row ? "its mark is gone" : row.run !== epoch ? "another mark" : Number(row.dirty) !== 0 ? "rows written" : !!was && schemaHashOf(was, String(row.s ?? "")) !== was ? "its schema changed" : null;
      // (a note only: an AppHost from before it, or one that fails, is "unknown")
      const sign = x.sign ? await signOf(async () => out.p.host(a!, o.env, await out.p.companyId(), o.cls, o.name).freezeSign(await out.p.specFor(a!, o.env, v, o.cls, o.name))) : null;
      return JSON.stringify({ ok: true, written: why !== null, ...(why ? { why } : {}), ...(sign ? { sign } : {}) });
    }
    const was = await sqlOf([`CREATE TABLE IF NOT EXISTS ${IMPORT_MARK_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT, at INTEGER, dirty INTEGER NOT NULL DEFAULT 0)`, `DELETE FROM ${IMPORT_MARK_TABLE} RETURNING run, at, dirty`]);
    if (op === "watch") {
      await put({ run: epoch, at: Date.now(), dirty: 0 });
      const schema = await sqlOf([`SELECT ${SCHEMA_SQL} AS s`]);
      return JSON.stringify({ ok: true, prior: was ? { run: was.run, at: was.at, dirty: Number(was.dirty) || 0 } : null, schema: schemaHash(String(schema?.s ?? "")) });
    }
    // unmark: no mark before, none now; else the one from before, written
    // if it was or the object wrote since (a later import asks for replace)
    // (unknown: lost to a step cut off; a written one is the safe one)
    const p = (x.prior === "unknown" ? { run: "", at: 0, dirty: 1 } : x.prior) as { run: string; at: number; dirty: number } | null;
    if (!p) await sqlOf([`DROP TABLE IF EXISTS ${IMPORT_MARK_TABLE}`]);
    else await put({ run: String(p.run ?? ""), at: Number(p.at) || 0, dirty: p.dirty || (was && Number(was.dirty)) ? 1 : 0 });
    return JSON.stringify({ ok: true });
  } catch (e) {
    return err(`${o.cls} "${o.name}" (${o.env}): ${words(e).slice(0, 200)}`);
  }
}

/** The new company: its copy is still there (another move into the same
 *  name replaces it only once this job no longer holds it: copyState in app-move-copy.ts;
 *  gone anyway, the job starts over). */
export function keepCopy(inn: MoveIn, name: string, incarnation: string): { ok: true } | Err {
  const a = inn.p.app(name);
  return a && a.created_at === incarnation ? { ok: true } : err(`${name} isn't being moved here.`);
}

/** ... these objects of the copy start again from their data (as enable
 *  does for all at once), a batch at a time. */
export async function restartCopy(inn: MoveIn, name: string, objects: Obj[]): Promise<{ ok: true } | Err> {
  const a = inn.p.app(name);
  if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
  const companyId = await inn.p.companyId();
  await Promise.all(objects.map((o) => inn.p.host(a, o.env, companyId, o.cls, o.name).abortApp("The app moved here.").catch(() => {})));
  return { ok: true };
}

/** ... the switch didn't happen (or is about to be tried): what its step
 *  put here goes (the documents of its folder, which holds only what the
 *  move brought: MoveIn check; the sign-ups it copied, ids after lo up to
 *  hi), and the app is turned off again, waiting. Sign-ups and visits it
 *  got while it was on stay (the next try adds the old copy's to them). */
export function undoSwitch(inn: MoveIn, name: string, incarnation: string, tail?: { lo: number; hi?: number } | null): { ok: true } | Err {
  const sql = inn.p.sql;
  const a = inn.p.app(name);
  if (!a || a.created_at !== incarnation) return err(`${name} isn't being moved here.`);
  const prefix = a.folder + "/";
  sql.exec("DELETE FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix);
  if (tail) {
    try {
      sql.exec("DELETE FROM static_signup WHERE app = ? AND id > ? AND id <= ?", name, Number(tail.lo) || 0, tail.hi ?? Number.MAX_SAFE_INTEGER);
    } catch {}
  }
  if (a.disabled_by !== "move") {
    sql.exec("UPDATE app SET disabled_at = ?, disabled_reason = 'Moving here from another company', disabled_by = 'move' WHERE name = ?", new Date().toISOString(), name);
    sql.exec("DELETE FROM app_move_in WHERE app = ?", name);
    inn.p.afterEnable(name);
  }
  return { ok: true };
}

/** The new company: the highest sign-up id of the app (the switch's step
 *  copies its sign-ups after it) */
export function signupsMax(inn: MoveIn, name: string): { max: number } {
  try {
    return { max: Number(([...inn.p.sql.exec("SELECT MAX(id) AS m FROM static_signup WHERE app = ?", name)][0] as any)?.m) || 0 };
  } catch {
    return { max: 0 };
  }
}

/** The target's steps that write: they name the target app's incarnation
 *  (into), and do nothing to another app of the name (move-steps.ts). */
export function intoError(inn: MoveIn, step: string, a: Record<string, any>): Err | null {
  if (typeof a.into !== "string" || step === "inBegin" || step === "inAbort") return null;
  return inn.p.app(String(a.name ?? ""))?.created_at === a.into ? null : err(`${String(a.name ?? "")} isn't this move's copy here (another app of the name).`);
}

/** The new company: the files there that its old copy deleted since (one
 *  page of the target's, each looked up in the old company): deleted there
 *  too (a step there, with its incarnation: into). After the switch
 *  (before: its time) the new copy has files of its own: only what was put
 *  there before it, by the move (its mark), and in two calls
 *  (pruneAfterPage): a page says which are gone, and keys deletes those. */
export async function pruneFilesPage(
  env: Env,
  o: { from: string; fromApp: string; to: string; app: string; cursor: string | null; limit: number; before?: string; keys?: string[] }
): Promise<{ deleted: number; cursor: string | null; gone?: string[] }> {
  const files = (env as any).FILES as R2Bucket | undefined;
  if (!files) return { deleted: 0, cursor: null };
  const fromPrefix = cleanupPrefix(o.from, o.fromApp);
  const toPrefix = cleanupPrefix(o.to, o.app);
  const old = (h: R2Object | null): h is R2Object => !!h && (!o.before || h.uploaded.getTime() < Date.parse(o.before));
  /** (a few at a time, as every R2 call of a move) */
  const heads = async (keys: string[]) => {
    const out: (R2Object | null)[] = [];
    for (let i = 0; i < keys.length; i += SINCE_HEADS_AT_ONCE) out.push(...(await Promise.all(keys.slice(i, i + SINCE_HEADS_AT_ONCE).map((k) => files.head(k)))));
    return out;
  };
  const list = o.keys ? null : await files.list({ prefix: toPrefix, limit: o.limit, ...(o.cursor ? { cursor: o.cursor } : {}) });
  const there = list ? list.objects.filter(old).map((h) => h.key) : o.keys!.filter((k) => k.startsWith(toPrefix));
  const from = await heads(there.map((k) => fromPrefix + k.slice(toPrefix.length)));
  let gone = there.filter((_, i) => !from[i]);
  // Right before the delete, after every other look: the new copy may have
  // written one just now (R2 has no condition on a delete: what is left is
  // the moment between the two)
  if (o.keys) gone = (await heads(gone)).filter((h): h is R2Object => old(h) && isCopy(h)).map((h) => h.key);
  const cursor = list?.truncated ? list.cursor : null;
  if (o.before && !o.keys) return { deleted: 0, gone, cursor };
  if (gone.length) {
    await files.delete(gone);
    await fileIndex(env, o.to).forget(gone, o.before);
  }
  return { deleted: gone.length, cursor };
}

/** A step after the switch, tried again after an error (checkTries): nobody
 *  resumes it, and each can run twice */
export async function again(step: () => Promise<any>): Promise<any> {
  for (let i = 1; ; i++) {
    const v = await step().catch((e: unknown) => ({ error: words(e) }));
    if (!isErr(v) || i >= MOVE_JOB_LIMITS.checkTries) return v;
    await new Promise((r) => setTimeout(r, MOVE_JOB_LIMITS.checkWaitMs * i));
  }
}

/** After the switch, one page of the files the old copy deleted since the
 *  prune, deleted in the new one too: only once the old copy, in the trash,
 *  is known to be whole still (outWhole: it wasn't being deleted for good
 *  while this looked). An error: nothing of the page was deleted. */
export async function pruneAfterPage(
  dst: (step: string, a: Record<string, unknown>) => Promise<any>,
  src: (step: string, a: Record<string, unknown>) => Promise<any>,
  a: { from: string; fromApp: string; name: string; before: string; into?: string },
  trashId: string,
  cursor: string | null
): Promise<{ deleted: number; cursor: string | null } | Err> {
  const page = await again(() => dst("filesGone", { ...a, cursor }));
  if (isErr(page)) return page;
  let deleted = 0;
  if (page.gone.length) {
    const w = await again(() => src("outWhole", { trashId }));
    if (isErr(w)) return w;
    if (w.whole !== true) return err("the old copy isn't whole");
    const r = await again(() => dst("filesGone", { ...a, keys: page.gone }));
    if (isErr(r)) return r;
    deleted = Number(r.deleted) || 0;
  }
  return { deleted, cursor: page.cursor || null };
}
/** What the move's answer says when that didn't work */
export const FILES_GONE_WARNING = "Files the app deleted in the move's last minutes may still be there.";

/** The background move of an app, as listApps shows it (null: none, or
 *  one that ended more than a day ago). */
export function moveJobView(sql: any, name: string): Record<string, unknown> | null {
  let r: any;
  try {
    r = [...sql.exec("SELECT * FROM app_move_job WHERE app = ? ORDER BY started_at DESC LIMIT 1", name)][0];
  } catch {
    return null;
  }
  if (!r || (r.finished_at && Date.parse(r.finished_at) < Date.now() - 86_400_000)) return null;
  return {
    job: r.id,
    status: r.status,
    step: phaseWords(JSON.parse(r.state), r.status),
    objects: `${r.objects_done} of ${r.objects}`,
    dataMB: `${mb(r.bytes_done)} of ${mb(r.bytes)}`,
    files: `${r.files_done} of ${r.files}`,
    ...(r.last_error ? { lastError: String(r.last_error).slice(0, 300) } : {})
  };
}

// ---------- In the old company (move-steps.ts: jobStart, jobStatus, ...) ----------

interface NewJob {
  name: string;
  incarnation: string;
  to: string;
  params: MoveJobParams;
  objects: MoveObject[];
  files: number;
}

/** A new job: the app held from now on. */
export function startMoveJob(sql: any, a: NewJob, held: (name: string) => boolean): { job: string } | { error: string } {
  const r = startMoveJobs(sql, [a], held);
  return "error" in r ? r : { job: r.jobs[0].job };
}

/** New jobs, all or none; pay: they switch together, with the company's
 *  own Stripe account (the first one's job leads: params.group). */
export function startMoveJobs(sql: any, list: NewJob[], held: (name: string) => boolean, pay?: PaymentsMovePlan): { jobs: { job: string; app: string }[]; group?: string } | { error: string } {
  ensureMoveJobTables(sql);
  const busy = list.find((a) => held(a.name));
  if (busy) return { error: `${busy.name} is being moved already: move with the same arguments says how far it is.` };
  const newId = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const group = pay ? newId("mg") : undefined;
  const now = new Date().toISOString();
  const jobs = list.map((a, i) => {
    const id = newId("mv");
    const state: JobState = { phase: "prepare", added: { secrets: [] }, round: 0 };
    const params: MoveJobParams = group ? { ...a.params, group: { id: group, lead: i === 0, ...(i === 0 ? { pay } : {}) } } : a.params;
    const bytes = a.objects.reduce((n, o) => n + (Number(o.bytes) || 0), 0);
    sql.exec(
      `INSERT INTO app_move_job (id, app, incarnation, to_company, params, state, status, objects, bytes, files, next_at, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, 0, ?, ?)`,
      id,
      a.name,
      a.incarnation,
      a.to,
      JSON.stringify(params),
      JSON.stringify(state),
      a.objects.length,
      bytes,
      a.files,
      now,
      now
    );
    for (const o of a.objects) {
      sql.exec("INSERT OR IGNORE INTO app_move_job_object (job, env, cls, name, bytes, status) VALUES (?, ?, ?, ?, ?, 'todo')", id, o.env, o.cls, o.name, Number(o.bytes) || 0);
    }
    return { job: id, app: a.name };
  });
  return { jobs, ...(group ? { group } : {}) };
}

/** The jobs of a group, its lead first */
function groupRows(sql: any, group: string): JobRow[] {
  return ([...sql.exec("SELECT * FROM app_move_job WHERE json_extract(params, '$.group.id') = ? ORDER BY json_extract(params, '$.group.lead') DESC, app", group)] as unknown) as JobRow[];
}

/** A group as the move tool reports it: by its id, or the latest one here.
 *  Its status is its jobs' together (they stop, go on and switch as one). */
export function moveGroupStatus(sql: any, group?: string): Record<string, unknown> | null {
  if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'app_move_job'")].length) return null;
  const id = group || ([...sql.exec("SELECT json_extract(params, '$.group.id') AS g FROM app_move_job WHERE json_extract(params, '$.group.id') IS NOT NULL ORDER BY started_at DESC LIMIT 1")][0] as { g?: string } | undefined)?.g;
  const rows = id ? groupRows(sql, id) : [];
  if (!rows.length) return null;
  const apps = rows.map((r) => moveJobStatus(sql, { job: r.id })!);
  const status = ["half", "running", "paused", "cancelled"].find((x) => apps.some((a) => a.status === x)) ?? "done";
  const pay = (JSON.parse(rows[0].params) as MoveJobParams).group?.pay;
  return { group: id, job: rows[0].id, by: (JSON.parse(rows[0].params) as MoveJobParams).userId, to: rows[0].to_company, status, apps, payments: Object.fromEntries((pay?.accounts ?? []).map((x) => [x.mode, x.accountId])) };
}

/** The job, as the move tool reports it: by id, or the latest of the app. */
export function moveJobStatus(sql: any, a: { job?: string; name?: string }): Record<string, unknown> | null {
  // (A company that never had one has no table: none, and none made)
  if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'app_move_job'")].length) return null;
  const r = (
    a.job
      ? [...sql.exec("SELECT * FROM app_move_job WHERE id = ?", a.job)][0]
      : [...sql.exec("SELECT * FROM app_move_job WHERE app = ? ORDER BY started_at DESC LIMIT 1", a.name || "")][0]
  ) as any;
  if (!r) return null;
  let state: JobState | null = null;
  let params: MoveJobParams | null = null;
  try {
    state = JSON.parse(r.state);
    params = JSON.parse(r.params);
  } catch {}
  let after = Number(r.objects) || 0;
  if (r.status === "running" && state?.scan && ["scan", "verify", "final"].includes(state.phase)) {
    try {
      after = Number(([...sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object WHERE job = ? AND rowid > ?", r.id, state.scan)][0] as any)?.n) || 0;
    } catch {}
  }
  const files = Math.max(0, r.files - r.files_done);
  // (Those at rest are done but for one short call each)
  let atRest = 0;
  if (r.status === "running" && state && ["delta", ...FROZEN].includes(state.phase)) {
    try {
      atRest = Number(([...sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object WHERE job = ? AND rest = 1", r.id)][0] as any)?.n) || 0;
    } catch {}
  }
  const awake = Math.max(0, (Number(r.objects) || 0) - atRest);
  const left = r.status === "running" ? moveJobMinutesLeft({ objects: Math.max(0, r.objects - r.objects_done), bytes: Math.max(0, r.bytes - r.bytes_done), files, fileBytes: r.files ? ((params?.fileBytes || 0) * files) / r.files : 0, checks: checksAhead(state?.phase, awake, Math.min(after, awake)) + atRest / 10 }, state?.pace) : null;
  return {
    job: r.id,
    by: params?.userId,
    app: r.app,
    there: params?.as.name || r.app,
    to: r.to_company,
    status: r.status,
    ...(r.cancel && r.status === "running" ? { cancelling: true } : {}),
    phase: state?.phase || "",
    step: phaseWords(state, r.status) + (r.status === "running" && state?.callCap && Number(r.next_at) > Date.now() && /Subrequest depth/i.test(String(r.last_error || "")) ? ` (resting until ${new Date(Number(r.next_at)).toISOString().slice(11, 19)} UTC: Cloudflare's call depth)` : ""),
    progress: { objects: `${r.objects_done} of ${r.objects}`, dataMB: `${mb(r.bytes_done)} of ${mb(r.bytes)}`, files: `${r.files_done} of ${r.files}` },
    ...(left !== null ? { minutesLeft: left } : {}),
    ...(r.status === "running" && state && readOnlyNow(state, Date.now()) ? { readOnlySince: new Date(readOnlyStart(state)!).toISOString() } : {}),
    ...(r.last_error ? { lastError: String(r.last_error) } : {}),
    ...(params?.group ? { group: params.group.id, ...(params.group.pay ? { withPayments: true } : {}) } : {}),
    startedAt: r.started_at,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(r.result ? { result: JSON.parse(r.result) } : {})
  };
}

function phaseWords(s: JobState | null, status?: string): string {
  if (status === "half") return "half moved: see lastError";
  switch (s?.phase) {
    case "prepare":
      return "copying its versions and secrets";
    case "files":
      return "copying its files";
    case "objects":
      return `copying its data while it runs (round ${(s.round || 0) + 1})`;
    case "scan":
      // (Waiting after a freeze that found it busy: tooBusy)
      if (status === "running" && s.freezeAfter && s.freezeAfter > Date.now()) return `the app was too busy to freeze: writes work, it tries again at ${new Date(s.freezeAfter).toISOString().slice(11, 19)} UTC`;
      return "checking what was written meanwhile";
    case "delta":
    case "prune":
      return "copying the files changed meanwhile";
    case "rest":
      return "checking the objects not in use now, while it runs";
    case "freeze":
      // (In a group: the others still copy; writes work)
      if (!s.freezing && s.gather) return "copied: waiting for the other apps that move with it";
    // falls through
    case "verify":
      return s.redo?.length ? `read-only: copying again what the last check found (${s.redo.length})` : "read-only for the last check: copying what changed since";
    case "final":
      return `read-only: the last check before the switch${s.finalPasses ? ` (again: ${s.finalPasses})` : ""}`;
    case "restart":
    case "alarms":
    case "switch":
      return "switching to the new company";
    case "after":
      return "moved: its last files";
    case "thaw":
      return "stopping: writes work again";
    default:
      return "";
  }
}

/** Go on after it stopped (paused), or ask it to cancel (the target's copy
 *  goes, the old app writes again; its next step does it: never written
 *  over by a step in progress). withDomains: its own domains may move now. */
export function controlMoveJob(sql: any, id: string, what: "resume" | "cancel", o: { withDomains?: boolean } = {}): { ok: true; status: string } | { error: string } {
  const asked = [...sql.exec("SELECT * FROM app_move_job WHERE id = ?", id)][0] as any;
  if (!asked) return { error: "No such move job here." };
  const group = (JSON.parse(asked.params) as MoveJobParams).group;
  // (A group stops and goes on as one)
  const all = (group ? groupRows(sql, group.id) : [asked]).map((r: any) => ({ r, state: JSON.parse(r.state) as JobState, params: JSON.parse(r.params) as MoveJobParams }));
  const now = new Date().toISOString();
  const half = all.find((x) => x.r.status === "half");
  if (half) return { error: `It is half moved and stays so: ${String(half.r.last_error || "")}` };
  if (what === "resume") {
    let resumed = false;
    for (const { r, state, params } of all) {
      // (One still stopping because another stopped: on again once its writes work)
      const stopping = !!group && r.status === "running" && state.phase === "thaw" && state.thawThen === "paused";
      if (r.status !== "paused" && !stopping) continue;
      if (o.withDomains) params.withDomains = true;
      // Its pace measured anew (not over the pause)
      state.pace = null;
      if (stopping) state.thawThen = "running";
      sql.exec("UPDATE app_move_job SET status = 'running', errors_in_row = 0, next_at = 0, params = ?, state = ?, updated_at = ? WHERE id = ?", JSON.stringify(params), JSON.stringify(state), now, r.id);
      resumed = true;
    }
    return { ok: true, status: resumed ? "running" : asked.status };
  }
  if (asked.status === "done" || asked.status === "cancelled") return { error: `It ${asked.status === "done" ? "moved already" : "was cancelled already"}.` };
  const over = all.find(({ r, state }) => r.status === "done" || state.phase === "after" || state.phase === "unmark" || state.fin || state.unmarkThen);
  if (over) return { error: over.state.unmarkThen?.status === "half" ? "It is half moved and stays so." : "It moved already: only its last steps are left." };
  for (const { r } of all) if (r.status !== "cancelled") sql.exec("UPDATE app_move_job SET cancel = 1, status = 'running', next_at = 0, updated_at = ? WHERE id = ?", now, r.id);
  return { ok: true, status: "cancelling" };
}

// ---------- The alarm's step ----------

/** The company DO's alarm: a step of its job, this company's half run
 *  here, the other's by its moveStep. */
export async function moveJobOf(env: Env, ctx: DurableObjectState, d: { moveStep(companyId: string, step: string, a: Record<string, unknown>): Promise<unknown> }): Promise<void> {
  const own = String((await ctx.storage.get("companyId")) || "");
  await moveJobTick({ env, sql: ctx.storage.sql, companyId: own, src: (step, a = {}) => d.moveStep(own, step, a) });
}

/** One step of the job that is due (the old company's alarm). */
export async function moveJobTick(d: MoveJobDeps): Promise<void> {
  const r = [...d.sql.exec("SELECT * FROM app_move_job WHERE status = 'running' AND next_at <= ? ORDER BY next_at LIMIT 1", Date.now())][0] as JobRow | undefined;
  if (!r) return;
  ensureMoveJobTables(d.sql);
  await new Run(d, r).step();
}

class Run {
  private params: MoveJobParams;
  private state: JobState;
  private started = Date.now();
  private calls = 0;
  private bytes = 0;
  private files = 0;
  private fileBytes = 0;
  private objects = 0;
  /** Objects checked in this step (read: written, alarm) */
  private checked = 0;
  /** The step ends now (paced), the alarm comes back at next */
  private yieldAt: number | null = null;
  private dstStep: Step;
  private from: McpCompany | null = null;
  private to: McpCompany | null = null;
  /** This step ended the job (paused, cancelled, half, done) */
  private ended = false;

  constructor(
    private d: MoveJobDeps,
    private r: JobRow
  ) {
    this.params = JSON.parse(r.params);
    this.state = JSON.parse(r.state);
    const to = r.to_company;
    const step: Step = d.dst
      ? d.dst(to)
      : to === d.companyId
        ? d.src
        : (s, a = {}) => (companyDo(d.env, to) as unknown as { moveStep(c: string, s: string, a: Record<string, unknown>): Promise<unknown> }).moveStep(to, s, a);
    // Every step there names this move's copy (intoError), and whose it is:
    // the copy's record there, alive while this job holds it (copyState in app-move-copy.ts)
    this.dstStep = (s, a = {}) => step(s, { ...a, into: this.params.targetIncarnation, moveFrom: d.companyId, moveFromApp: this.params.name, moveJob: r.id });
  }

  private get there(): string {
    return this.params.as.name;
  }

  private left(): boolean {
    return this.yieldAt === null && Date.now() - this.started < MOVE_JOB_LIMITS.stepMs && this.calls < this.budget();
  }
  /** Another rest on DEPTH: counted unless the step moved on (an object
   *  or file copied, its check further, another phase); false past
   *  depthYields in a row (depthYieldsFrozen while read-only): an error */
  private restAgain(from: { phase: string; scan: number; cur: string }): boolean {
    const s = this.state;
    const moved = this.objects > 0 || this.files > 0 || s.phase !== from.phase || (s.scan ?? 0) !== from.scan || JSON.stringify(s.cur?.cursor ?? null) !== from.cur;
    s.depthInRow = moved ? 0 : (s.depthInRow ?? 0) + 1;
    const frozen = ["freeze", "verify", "restart", "alarms", "final", "switch"].includes(s.phase);
    return s.depthInRow <= (frozen ? MOVE_JOB_LIMITS.depthYieldsFrozen : MOVE_JOB_LIMITS.depthYields);
  }
  /** This step's calls: stepCalls, or fewer after a rest (callCap) */
  private budget(): number {
    return Math.min(MOVE_JOB_LIMITS.stepCalls, this.state.callCap || Infinity);
  }
  /** How many objects a batch takes now: `most`, or after a rest (callCap)
   *  what the budget left has room for (`per` calls each) */
  private room(per: number, most: number): number {
    if (!this.state.callCap) return most;
    return Math.max(1, Math.min(most, Math.floor((this.budget() - this.calls) / per)));
  }

  /** A step on either side: its answer, an error thrown on the way as an answer */
  private async call(side: "src" | "dst", step: string, a: Record<string, unknown> = {}, calls = 1): Promise<any> {
    this.calls += calls;
    try {
      return await (side === "src" ? this.d.src : this.dstStep)(step, a);
    } catch (e) {
      return { error: words(e) };
    }
  }
  /** A read of the old company's object (written, alarm, counts, export):
   *  asked again after a passing error (TRANSIENT) instead of failing the
   *  step. (Each check wakes an object's AppHost; one in a thousand calls
   *  lost its connection, and with every check an error, an app of 1,951
   *  objects failed nearly every step: paused, resumed, paused again.) */
  private async read(a: Record<string, unknown>): Promise<any> {
    if (a.op === "written" || a.op === "alarm") this.checked++;
    for (let i = 1; ; i++) {
      const v = await this.call("src", "outObject", a);
      // (Not past the step's own budget: the next step asks again)
      if (!isErr(v) || i >= MOVE_JOB_LIMITS.checkTries || !passingError(v.error) || !this.left()) return v;
      await new Promise((r) => setTimeout(r, MOVE_JOB_LIMITS.checkWaitMs * i));
    }
  }
  /** fn over the list, at most `checks` at once (checksFrozen while
   *  read-only), in its order; after one throws, no more start */
  private async each<T, R>(list: T[], fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(list.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < list.length && !failed) {
        const i = next++;
        try {
          out[i] = await fn(list[i], i);
        } catch (e) {
          failed = true;
          throw e;
        }
      }
    };
    const most = this.state.phase === "verify" || this.state.phase === "final" ? MOVE_JOB_LIMITS.checksFrozen : MOVE_JOB_LIMITS.checks;
    await Promise.all(Array.from({ length: Math.min(most, list.length) }, worker));
    return out;
  }
  private async must(side: "src" | "dst", step: string, a: Record<string, unknown> = {}, calls = 1): Promise<any> {
    const v = await this.call(side, step, a, calls);
    if (isErr(v)) throw new Error(v.error);
    return v;
  }
  private parsed(v: unknown): any {
    if (isErr(v)) throw new Error(v.error);
    return typeof v === "string" ? JSON.parse(v) : v;
  }

  /** Its state and counts (never cancel: asked for apart, controlMoveJob) */
  private save(extra: Record<string, unknown> = {}) {
    const sql = this.d.sql;
    const done = [...sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM app_move_job_object WHERE job = ? AND status IN ('copied', 'ok')", this.r.id)][0] as any;
    const total = [...sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM app_move_job_object WHERE job = ?", this.r.id)][0] as any;
    const cols: Record<string, unknown> = {
      state: JSON.stringify(this.state),
      ...(Number(total.n) ? { objects: Number(total.n), objects_done: Number(done.n) || 0, bytes: Number(total.b) || 0, bytes_done: Math.min(Number(total.b) || 0, (Number(done.b) || 0) + (this.state.cur?.bytes || 0)) } : {}),
      updated_at: new Date().toISOString(),
      ...extra
    };
    const keys = Object.keys(cols);
    sql.exec(`UPDATE app_move_job SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...keys.map((k) => cols[k] as any), this.r.id);
  }

  /** Ends the job: its status, its object rows gone (it keeps its row) */
  private end(status: "paused" | "cancelled" | "done" | "half", extra: Record<string, unknown> = {}) {
    this.ended = true;
    if (status !== "paused") this.d.sql.exec("DELETE FROM app_move_job_object WHERE job = ?", this.r.id);
    this.save({ status, ...(status === "paused" ? {} : { finished_at: new Date().toISOString() }), ...extra });
  }

  /** Asked to cancel (controlMoveJob): it stops, unless it moved already */
  private cancelAsked(): void {
    const c = [...this.d.sql.exec("SELECT cancel FROM app_move_job WHERE id = ?", this.r.id)][0] as { cancel: number } | undefined;
    if (!c?.cancel) return;
    const s = this.state;
    if (s.phase === "after" || s.phase === "unmark" || s.fin || (s.phase === "thaw" && s.thawThen === "cancelled")) return;
    if (s.phase !== "thaw") s.thawFrom = s.phase;
    s.phase = "thaw";
    s.thawThen = "cancelled";
    if (s.cur?.frozen) s.cur = null;
    this.save();
  }

  /** Both companies' locks, renewed; false: one is being deleted */
  private async keepLocks(): Promise<boolean> {
    const s = this.state;
    const locks = (s.locks ??= {});
    let all = true;
    for (const co of new Set([this.d.companyId, ...(s.targetGone ? [] : [this.r.to_company])])) {
      const h = await holdCompany(this.d.env.DB, co, locks[co]);
      if (h) locks[co] = h;
      else all = false;
    }
    if (all) s.locksAt = Date.now();
    return all;
  }

  async step(): Promise<void> {
    let next = Date.now() + MOVE_JOB_LIMITS.gapMs;
    // Where it was (a step that ends on DEPTH but moved on is no rest in a row)
    const from = { phase: this.state.phase, scan: this.state.scan ?? 0, cur: JSON.stringify(this.state.cur?.cursor ?? null) };
    // More of the old app's freeze to renew at once (holdFrozen)
    let more = false;
    try {
      // A switch cut off is settled first, whatever is asked: until then
      // either copy may be the live one
      // (the two companies stay locked meanwhile: no delete, no handover)
      if (this.state.switching) await this.keepLocks().catch(() => {});
      if (this.state.switching)
        await this.settle("a switch was cut off").catch(async (e) => {
          more = await this.holdFrozen().catch(() => false);
          throw e;
        });
      // (in a group by its lead: the others hold still until it is)
      if (this.others().some((x) => x.state.switching)) {
        await this.holdFrozen().catch(() => {});
        this.save({ next_at: Date.now() + MOVE_JOB_LIMITS.groupWaitMs });
        return;
      }
      this.cancelAsked();
      this.groupCheck();
      // Once a minute: both companies locked while it runs (let go when it
      // ends), the target still there (deleted: the job is cancelled, writes
      // work again here, nothing is left there to take away), both still
      // the founder's (else it stops)
      if (!this.state.locksAt || Date.now() - this.state.locksAt >= MOVE_JOB_LIMITS.lockMs) {
        const moved = this.state.phase === "after" || this.state.phase === "unmark" || !!this.state.fin;
        if (!this.state.targetGone && !(await this.d.env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(this.r.to_company).first())) {
          this.state.targetGone = true;
          if (!moved) {
            if (this.state.phase !== "thaw") this.state.thawFrom = this.state.phase;
            this.state.phase = "thaw";
            this.state.thawThen = "cancelled";
            this.state.cur = null;
          }
        }
        if (!this.state.targetGone && !moved && this.state.phase !== "thaw") {
          await this.companies();
          // (At the switch it asks itself, once it knows that nothing switched yet)
          if (this.state.phase !== "switch") await this.blockAsked();
        }
        // (Stopping needs none: writes work again in any case)
        if (!(await this.keepLocks()) && this.state.phase !== "thaw") throw new Pause("one of the two companies is being deleted.");
      }
      await this.keepTarget();
      while (this.left() && !this.ended) {
        const more = await this.phaseStep();
        if (!more || this.ended) break;
        this.cancelAsked();
      }
      const elapsed = Date.now() - this.started;
      const L = MOVE_JOB_LIMITS;
      const work = moveJobWork({ objects: this.objects, bytes: this.bytes, files: this.files, fileBytes: this.fileBytes }) + this.checked * CHECK_SECONDS;
      if (work > 0 && !this.ended) {
        this.state.pace ??= { at: this.started, work: 0 };
        this.state.pace.work += work;
      }
      const pace = Math.max((this.bytes / L.bytesPerSecond) * 1000, (this.objects / L.objectsPerSecond) * 1000, (this.files / L.filesPerSecond) * 1000) - elapsed;
      next = Math.max(this.yieldAt ?? 0, Date.now() + Math.max(L.gapMs, pace));
      if (this.state.depthInRow) this.state.depthInRow = 0;
      // A smaller budget after a rest grows back, a quarter a good step
      if (this.state.callCap) this.state.callCap = this.state.callCap * 1.25 >= MOVE_JOB_LIMITS.stepCalls ? null : Math.ceil(this.state.callCap * 1.25);
      // (Ended: what ended it stays to be read)
      this.save({ errors_in_row: 0, next_at: next, ...(this.state.phase === "thaw" || this.ended ? {} : { last_error: null }) });
    } catch (e) {
      const msg = words(e);
      console.error("move job step failed", this.r.id, msg.slice(0, 200));
      const n = (Number(this.r.errors_in_row) || 0) + 1;
      // A shared database that is overloaded: wait longer (never push on)
      const wait = /overloaded/i.test(msg) ? 60_000 : Math.min(5 * 60_000, 2_000 * 2 ** n);
      if (this.ended) {
        // (Its status is written already)
      } else if (e instanceof Gone && !this.state.fin && this.state.phase !== "after" && this.state.phase !== "unmark") {
        // Cancelled: writes work again here, nothing is left there to take away
        this.state.targetGone = true;
        if (this.state.phase !== "thaw") this.state.thawFrom = this.state.phase;
        this.state.phase = "thaw";
        this.state.thawThen = "cancelled";
        this.state.cur = null;
        this.save({ errors_in_row: 0, last_error: msg, next_at: Date.now() + MOVE_JOB_LIMITS.gapMs });
      } else if (!(e instanceof Pause) && DEPTH.test(msg) && this.restAgain(from)) {
        // Too deep (DEPTH): a rest, then on from where it was, with fewer
        // calls a step (half of this one's): not an error
        const L = MOVE_JOB_LIMITS;
        this.state.callCap = Math.max(L.depthMinCalls, Math.floor(Math.min(this.calls, this.budget()) / 2));
        this.save({ errors_in_row: Number(this.r.errors_in_row) || 0, last_error: msg, next_at: Date.now() + L.depthWaitMs });
      } else if (this.state.phase === "after" || this.state.phase === "unmark" || this.state.unmarkThen || this.state.phase === "thaw" || this.state.switching) {
        // It moved or is half moved (only its last steps are left: never
        // thawed, never copied again), it is stopping, or where its domains
        // are isn't known yet (settle): tried again, never stopped (at once
        // while its freeze is being renewed: holdFrozen)
        this.save({ errors_in_row: n, last_error: msg, next_at: Date.now() + (!this.state.switching ? wait : more ? MOVE_JOB_LIMITS.gapMs : Math.min(wait, LOCK_MS / 5)) });
      } else if (e instanceof Pause || n >= MOVE_JOB_LIMITS.retries) {
        // Stopped: writes work again first, then it waits for the founder
        this.state.thawFrom = this.state.phase;
        this.state.thawThen = "paused";
        this.state.phase = "thaw";
        this.save({ errors_in_row: 0, last_error: msg, next_at: Date.now() + MOVE_JOB_LIMITS.gapMs });
      } else this.save({ errors_in_row: n, last_error: msg, next_at: Date.now() + wait });
    } finally {
      // Ended (done, cancelled, paused, half): the locks go
      const st = [...this.d.sql.exec("SELECT status FROM app_move_job WHERE id = ?", this.r.id)][0] as { status: string } | undefined;
      if (st && st.status !== "running" && this.state.locks && Object.keys(this.state.locks).length) {
        for (const [co, h] of Object.entries(this.state.locks)) await releaseCompany(this.d.env.DB, co, h);
        this.state.locks = {};
        this.state.locksAt = 0;
        this.d.sql.exec("UPDATE app_move_job SET state = ? WHERE id = ?", JSON.stringify(this.state), this.r.id);
      }
    }
  }

  /** The target's copy, checked once a minute: gone (cleared by another
   *  move, deleted), the job starts again with a new one. */
  private async keepTarget() {
    const s = this.state;
    if (!s.began || s.targetGone || ["after", "unmark", "thaw", "switch"].includes(s.phase) || s.fin || s.unmarkThen || s.switching) return;
    if (s.keptAt && Date.now() - s.keptAt < MOVE_JOB_LIMITS.checkMs) return;
    const k = await this.call("dst", "inKeep", { name: this.there, incarnation: this.params.targetIncarnation });
    if (isErr(k)) {
      if (!COPY_GONE.test(k.error)) throw new Error(k.error);
      // Its copy there is gone: from the start (writes work again first)
      const frozen = [...this.d.sql.exec("SELECT 1 FROM app_move_job_object WHERE job = ? AND frozen = 1 LIMIT 1", this.r.id)].length > 0;
      this.state = { phase: frozen ? "thaw" : "prepare", thawThen: "running", thawFrom: "prepare", added: s.added, round: 0, locks: s.locks, locksAt: s.locksAt };
      this.d.sql.exec("UPDATE app_move_job_object SET status = 'todo', epoch = NULL, alarm = NULL, rest = 0 WHERE job = ?", this.r.id);
      this.fresh();
      return;
    }
    s.keptAt = Date.now();
  }

  /** A new copy there: its own incarnation and versions' tag (never a
   *  sandbox or an object of the copy before: MoveAs) */
  private fresh() {
    this.params.targetIncarnation = new Date().toISOString();
    this.params.as = { ...this.params.as, tag: Date.now().toString(36) };
    this.save({ params: JSON.stringify(this.params) });
  }

  // ----- A group: its jobs stop, freeze and switch as one -----

  /** The other jobs of its group, as they are now */
  private others(): Run[] {
    const g = this.params.group;
    return g ? groupRows(this.d.sql, g.id).filter((r) => r.id !== this.r.id).map((r) => new Run(this.d, r)) : [];
  }

  /** One of the group stopped: this one too. One that writes again (too
   *  busy to freeze, its copy started over) while this one is read-only:
   *  this one writes again too, and they gather again. */
  private groupCheck(): void {
    const s = this.state;
    if (!this.params.group || s.fin || ["after", "unmark", "thaw"].includes(s.phase)) return;
    const others = this.others();
    const by = (status: string) => others.find((x) => x.r.status === status);
    if (by("cancelled")) {
      this.d.sql.exec("UPDATE app_move_job SET cancel = 1 WHERE id = ?", this.r.id);
      this.cancelAsked();
      return;
    }
    const stopped = by("paused");
    if (stopped) throw new Pause(`${stopped.params.name}, which moves together with it, stopped: ${String((stopped.r as any).last_error || "").slice(0, 300)}`);
    const now = Date.now();
    const frozen = s.phase === "freeze" ? !!s.freezing : FROZEN.includes(s.phase);
    const writes = (x: Run) => !FROZEN.includes(x.state.phase) && !((x.state.frozenUntil ?? 0) > now) && !x.state.fin;
    if (!frozen || !others.some(writes)) return;
    s.thawFrom = "freeze";
    s.thawThen = "running";
    s.phase = "thaw";
    s.freezing = null;
    this.save();
  }

  /** Before its freeze: until all of the group are copied, and each has
   *  caught up with what was written while it waited. true: freeze now */
  private gathered(): boolean {
    const s = this.state;
    const others = this.others();
    if (!s.gather) {
      s.gather = 1;
      s.gatherAt = Date.now();
    }
    if (others.every((x) => !!x.state.gather)) {
      if (s.gather === 1) {
        s.gather = 2;
        if (Date.now() - (s.gatherAt ?? 0) > MOVE_JOB_LIMITS.gatherFreshMs) {
          s.phase = "scan";
          s.scan = 0;
          s.round = Math.max(s.round, MOVE_JOB_LIMITS.rounds - 1);
          this.save();
          return false;
        }
      }
      if (others.every((x) => x.state.gather === 2 && (FROZEN.includes(x.state.phase) || (x.state.frozenUntil ?? 0) > Date.now()))) return true;
    }
    this.save();
    this.yieldAt = Date.now() + MOVE_JOB_LIMITS.groupWaitMs;
    return false;
  }

  /** Before the switch: until all of the group are read-only and checked,
   *  with enough of their freeze left; only the lead goes on */
  private togetherNow(): boolean {
    const L = MOVE_JOB_LIMITS;
    const now = Date.now();
    const wait = () => {
      this.yieldAt = Date.now() + L.groupWaitMs;
      return false;
    };
    if (!this.params.group!.lead) return wait();
    const all = [this as Run, ...this.others()];
    if (!all.every((x) => x.state.phase === "switch" && !x.state.lapsed && (x.state.frozenUntil ?? 0) - now > L.switchLeftMs)) return wait();
    const old = all.filter((x) => now - (x.state.finalAt ?? 0) > L.finalFreshMs && (x.state.finalAgain ?? 0) < 2);
    for (const x of old) {
      x.state.finalAgain = (x.state.finalAgain ?? 0) + 1;
      x.state.phase = "final";
      x.state.scan = 0;
      x.save();
    }
    return old.length ? wait() : true;
  }

  /** One piece of the current phase; false: nothing more in this step. */
  private async phaseStep(): Promise<boolean> {
    // The freeze is renewed before it ends (a long last copy)
    const s = this.state;
    if (s.frozenUntil && ["verify", "restart", "alarms", "final", "switch", "freeze"].includes(s.phase) && (!s.freezing || s.freezing.renewal) && !s.switching) {
      if (Date.now() >= s.frozenUntil || s.lapsed) {
        s.lapsed = false;
        // It ended (also half-way a renewal): what was written since is found again
        readOnlyClose(s, Date.now());
        s.freezing = null;
        s.frozenUntil = null;
        s.phase = "freeze";
      } else if (!s.freezing && s.frozenUntil - Date.now() < MOVE_JOB_LIMITS.renewMs) {
        s.freezing = { rid: 0, started: Date.now(), renewal: true, back: s.phase };
        s.phase = "freeze";
      }
    }
    switch (s.phase) {
      case "prepare":
        return this.prepare();
      case "files":
      case "delta":
        return this.filesPass(s.phase === "delta");
      case "prune":
        return this.prune();
      case "objects":
        return this.objectsPass();
      case "scan":
        return this.scan();
      case "rest":
        return this.toRest();
      case "freeze":
        return this.freeze();
      case "verify":
        return this.verify();
      case "restart":
        return this.restart();
      case "alarms":
        return this.alarms();
      case "final":
        return this.final();
      case "unmark":
        return this.unmark();
      case "switch":
        return this.switchOver();
      case "after":
        return this.afterSwitch();
      case "thaw":
        return this.thaw();
    }
  }

  // ----- prepare: the app there, its versions, its secrets -----

  private async prepare(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    // Only its versions and their files (the tables before MOVE_ROWS_FIRST):
    // the rest at the switch
    const rowsOf = async (cursor: [number, number] | null) => {
      const page = JSON.parse((await this.must("src", "outRows", { name: p.name, incarnation: this.r.incarnation, cursor, as: p.as })) as string);
      const next = page.cursor && page.cursor[0] < MOVE_ROWS_FIRST ? page.cursor : null;
      return JSON.stringify({ ...page, rows: page.rows.filter((g: { table: string }) => g.table === "app_version" || g.table === "app_file"), cursor: next });
    };
    /** A page of rows there; sent again after a step was cut off, its rows
     *  are there already (the first one's key refuses it, nothing else is
     *  written) */
    const rowsThere = async (text: string, cursor: [number, number] | null) => {
      const resent = s.rowsPending === true;
      s.rowsPending = true;
      this.save();
      const r = await this.call("dst", "inRows", { name: this.there, text });
      if (isErr(r) && !(resent && /UNIQUE constraint/i.test(r.error))) throw new Error(r.error);
      s.rows = cursor;
      s.rowsPending = false;
      s.rowsDone = !cursor;
      this.save();
    };
    if (!s.began) {
      if (s.beginning) {
        // A try cut off before: what it put there goes first (only the app
        // of this job's incarnation)
        await this.call("dst", "inAbort", { name: this.there, incarnation: p.targetIncarnation, secrets: s.added.secrets, files: false });
        s.added.secrets = [];
        s.secretsDone = false;
        this.fresh();
      }
      s.beginning = true;
      s.rows = null;
      s.rowsPending = false;
      s.rowsDone = false;
      this.save();
      const text = await rowsOf(null);
      const page = JSON.parse(text as string) as { app?: Record<string, unknown>; cursor: [number, number] | null };
      if (!page.app || page.app.name !== this.there) throw new Pause("the platform is being updated: move again in a few minutes.");
      await this.must("dst", "inBegin", { app: page.app, incarnation: p.targetIncarnation });
      s.began = true;
      this.save();
      await rowsThere(text as string, page.cursor);
    }
    while (!s.rowsDone && this.left()) {
      const text = await rowsOf(s.rows ?? null);
      await rowsThere(text as string, (JSON.parse(text as string) as { cursor: [number, number] | null }).cursor);
    }
    if (!s.rowsDone) return false;
    if (!s.secretsDone) {
      const sec = await this.must("src", "outSecrets", { names: p.secrets, to: this.r.to_company, name: p.name, as: p.as });
      // Only the ones it says it added count as its own (cancel takes
      // those away): never one of the founder's of the same name. One added
      // by a try cut off before it answered stays (the next try finds it)
      const r = await this.must("dst", "inSecrets", { sealed: sec.sealed, name: this.there });
      s.added.secrets = [...new Set([...s.added.secrets, ...(r.added || [])])];
      s.secretsDone = true;
      this.save();
    }
    s.keptAt = Date.now();
    s.phase = "files";
    s.filesCursor = null;
    this.save();
    return true;
  }

  // ----- files: a page at a time, paced -----

  private async filesPass(onlyChanged: boolean): Promise<boolean> {
    const s = this.state;
    const since = onlyChanged && s.filesSince ? s.filesSince : null;
    // A pass that begins: when (for the short pass after it, and for the switch's count)
    if (onlyChanged && !s.filesCursor) {
      const at = new Date(Date.now() - MOVE_JOB_LIMITS.sinceMarginMs).toISOString();
      if (since) {
        s.sinceFrom = at;
        s.filesUntil = new Date().toISOString();
      } else s.deltaFrom = at;
    }
    const page = await this.must("dst", "filesPage", { from: this.d.companyId, fromApp: this.params.name, fromFolder: this.params.fromFolder, name: this.there, cursor: s.filesCursor ?? null, onlyChanged, ...(since ? { since, ...(s.filesUntil ? { until: s.filesUntil } : {}) } : {}), limit: MOVE_JOB_LIMITS.filesPage });
    this.files += Number(page.copied) || 0;
    this.fileBytes += Number(page.bytes) || 0;
    if (!onlyChanged) this.d.sql.exec("UPDATE app_move_job SET files_done = files_done + ? WHERE id = ?", Number(page.copied) || 0, this.r.id);
    s.filesCursor = page.cursor || null;
    if (!s.filesCursor) {
      if (!onlyChanged) s.phase = "objects";
      else if (!since) s.phase = "prune";
      else {
        // The short pass done: the freeze (what it wrote since comes after the switch)
        s.filesSince = s.filesUntil = null;
        s.phase = "freeze";
        s.freezing = null;
      }
    }
    this.save();
    // The next page in the same step while there are more, as long as it
    // has time and calls; once they are all there, a step that copied
    // files ends (paced: filesPerSecond), so the next phase starts in a step
    // of its own
    return s.filesCursor ? true : !this.files;
  }

  /** The files its old copy deleted meanwhile go there too, a page at a time */
  private async prune(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    const r = await this.must("dst", "filesPrune", { from: this.d.companyId, fromApp: p.name, name: this.there, cursor: s.filesCursor ?? null, limit: MOVE_JOB_LIMITS.filesPage });
    this.files += r.deleted;
    s.filesCursor = r.cursor;
    if (!s.filesCursor) {
      // (many objects: first those not in use are put at rest, toRest; not
      // while an earlier freeze still holds)
      s.phase = this.many() && !((s.frozenUntil ?? 0) > Date.now()) ? "rest" : "delta";
      if (s.phase === "rest") s.scan = 0;
      // Then the files written during that pass (an app that writes all the
      // time: a crawler), from the index: a few pages. (A job from before
      // deltaFrom: all those written since the job began)
      s.filesSince = s.deltaFrom || new Date((Date.parse(this.r.started_at) || Date.now()) - MOVE_JOB_LIMITS.sinceMarginMs).toISOString();
    }
    this.save();
    return !r.deleted;
  }

  // ----- objects: one at a time, a page at a time -----

  private nextObject(statuses: string[], skip: number[] = []): any {
    return [
      ...this.d.sql.exec(
        `SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND status IN (${statuses.map(() => "?").join(", ")}) AND rowid NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 1`,
        this.r.id,
        ...statuses,
        JSON.stringify(skip)
      )
    ][0];
  }

  /** Written during their background copy this round as often as allowed:
   *  left for the round's check */
  private triedThisRound(): number[] {
    const t = this.state.tried;
    if (!t || t.round !== this.state.round || !t.n) return [];
    return Object.entries(t.n)
      .filter(([, k]) => k >= MOVE_JOB_TRIED_RETRIES)
      .map(([rid]) => Number(rid));
  }

  /** Written during its background copy: counted for this round */
  private triedNow(rid: number): void {
    const t = this.state.tried;
    const n = t && t.round === this.state.round && t.n ? { ...t.n } : {};
    n[String(rid)] = (n[String(rid)] ?? 0) + 1;
    this.state.tried = { round: this.state.round, n };
  }

  private async objectsPass(): Promise<boolean> {
    const s = this.state;
    if (!s.cur) {
      if (await this.copySmall(false)) return true;
      const o = this.nextObject(["todo", "dirty"], this.triedThisRound());
      if (!o) {
        s.phase = "scan";
        s.scan = 0;
        this.save();
        return true;
      }
      s.cur = { ...objOf(o), rid: Number(o.rid), epoch: "", step: "start", frozen: false, bytes: 0 };
    }
    return this.copyObject();
  }

  /** The current object copied (or as far as this step goes): from its
   *  clean mark on, page by page, then its counts and whether it wrote. */
  private async copyObject(): Promise<boolean> {
    const s = this.state;
    const c = s.cur!;
    const p = this.params;
    const sql = this.d.sql;
    const object: Obj = { env: c.env, cls: c.cls, name: c.name };
    // (Its reads asked again after a passing error; its watch, which sets the mark, once)
    const out = (op: string, cursor: unknown = null, extra: Record<string, unknown> = {}) =>
      op === "watch" ? this.call("src", "outObject", { name: p.name, incarnation: this.r.incarnation, object, op, cursor, ...extra }) : this.read({ name: p.name, incarnation: this.r.incarnation, object, op, cursor, ...extra });
    const put = async (body: Record<string, unknown>) => this.call("dst", "inObject", { name: this.there, object, body });
    const again = () => {
      // From its start once more (a new mark: what it wrote meanwhile is in the new copy)
      if ((c.restarts || 0) >= MOVE_JOB_LIMITS.restarts) return false;
      s.cur = { ...object, rid: c.rid, epoch: "", step: "start", frozen: c.frozen, bytes: 0, restarts: (c.restarts || 0) + 1 };
      this.save();
      return true;
    };
    if (c.step === "start") {
      c.epoch = `${this.r.id}:${crypto.randomUUID().slice(0, 8)}`;
      // Its mark from before this job, kept to be put back when it ends
      // (once; never one of this job's own). "unknown" until the watch
      // answered: a step cut off in between puts a written one back
      sql.exec("UPDATE app_move_job_object SET prior = COALESCE(prior, ?) WHERE job = ? AND rowid = ?", UNKNOWN, this.r.id, c.rid);
      const w = this.parsed(await out("watch", c.epoch));
      c.schema = String(w.schema ?? "");
      if (!String(w.prior?.run ?? "").startsWith(this.r.id + ":")) sql.exec("UPDATE app_move_job_object SET prior = ? WHERE job = ? AND rowid = ? AND prior = ?", JSON.stringify(w.prior ?? null), this.r.id, c.rid, UNKNOWN);
      const first = this.parsed(await out("export"));
      this.parsed(await put({ phase: "begin" }));
      this.parsed(await put({ phase: "tables", tables: first.schema.tables.map((t: { name: string; sql: string; config?: unknown }) => ({ name: t.name, sql: t.sql, ...(t.config ? { config: t.config } : {}) })) }));
      c.cursor = first.cursor;
      c.others = first.schema.others;
      c.seq = first.schema.seq;
      c.step = c.cursor ? "pages" : "finish";
      c.bytes = 0;
      this.objects++;
      this.save();
    }
    while (c.step === "pages" && this.left()) {
      const text = await out("export", c.cursor);
      const page = this.parsed(text);
      const stuck = stuckPage(c.cursor, page.cursor);
      if (stuck) throw new Error(`${c.cls} "${c.name}" (${c.env}): ${stuck}`);
      const resumed = c.pending === true;
      c.pending = true;
      this.save();
      if (page.rows?.length) {
        // The same page sent again after a step was cut off: its rows are
        // there already, or the first of them (asked again at another
        // size). again: only those that aren't go in; a runtime before r45
        // puts in all or none (the counts tell when some are missing)
        const r = await put({ phase: "rows", rows: page.rows, ...(resumed ? { again: true } : {}) });
        // (A full-text table over external content, ext, takes the same row
        // twice without an error, and its counts are its content table's. So
        // where the runtime doesn't answer again, neither an answer nor a
        // refused row says what of that index is there, now or on the pages
        // after: that object again from its start)
        const tables = (c.cursor as { tables?: { ext?: string }[] }).tables ?? [];
        const unsure = isErr(r) ? /UNIQUE constraint|constraint failed/i.test(r.error) : this.parsed(r).again !== true;
        if (resumed && unsure && tables.some((t) => t.ext)) {
          if (again()) return true;
          throw new Error(`${c.cls} "${c.name}" (${c.env}): the copy was cut off too often in a full-text table. Cancel this move and start it again.`);
        }
        if (isErr(r) && !(resumed && /UNIQUE constraint|constraint failed/i.test(r.error))) throw new Error(r.error);
      }
      if (page.kv?.length) this.parsed(await put({ phase: "kv", kv: page.kv }));
      const n = typeof text === "string" ? text.length : 0;
      this.bytes += n;
      c.bytes += n;
      c.cursor = page.cursor;
      c.pending = false;
      if (!c.cursor) c.step = "finish";
      this.save();
    }
    if (c.step !== "finish" || !this.left()) return false;
    const resumedFinish = c.finishing === true;
    c.finishing = true;
    this.save();
    const fin = await put({ phase: "finish", others: c.others, seq: c.seq });
    if (isErr(fin)) {
      // A finish that may have run already (the step was cut off): copied again
      if (resumedFinish && again()) return true;
      throw new Error(fin.error);
    }
    const finished = this.parsed(fin);
    const counts = this.parsed(await out("counts"));
    const written = this.parsed(await out("written", c.epoch, { schema: c.schema })).written === true;
    if (written) {
      if (c.frozen) {
        s.tries = (s.tries || 0) + 1;
        if (s.tries > MOVE_JOB_LIMITS.frozenTries) throw new Error(`${c.cls} "${c.name}" (${c.env}) was written while read-only, ${s.tries - 1} times.`);
      }
      sql.exec("UPDATE app_move_job_object SET status = 'dirty' WHERE job = ? AND rowid = ?", this.r.id, c.rid);
      if (!c.frozen) this.triedNow(c.rid);
    } else {
      const differ = countsDiffer(counts, finished);
      if (differ) {
        // Unwritten, yet another copy: from its start (a few times)
        if (again()) return true;
        throw new Error(`the copy of ${c.cls} "${c.name}" (${c.env}) doesn't match the original (${differ}).`);
      }
      sql.exec(
        "UPDATE app_move_job_object SET status = ?, epoch = ?, schema = ?, alarm = ? WHERE job = ? AND rowid = ?",
        c.frozen ? "ok" : "copied",
        c.epoch,
        c.schema ?? "",
        this.alarmOf(c.rid, counts.alarm),
        this.r.id,
        c.rid
      );
    }
    s.cur = null;
    this.save();
    return true;
  }

  /** Small objects (MOVE_JOB_LIMITS.smallBytes) copied several at once,
   *  each whole in this step: false if none is left (the others are copied
   *  one at a time, page by page, copyObject). One cut off on the way is
   *  copied again from its start (its import begins by emptying it). */
  private async copySmall(frozen: boolean): Promise<boolean> {
    const L = MOVE_JOB_LIMITS;
    if (L.parallel <= 1 || !this.left()) return false;
    // (In the background: not the ones written during their copy this round)
    const alone = [...(this.state.alone ?? []), ...(frozen ? [] : this.triedThisRound())];
    const list = [
      ...this.d.sql.exec(
        `SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND status IN ('todo', 'dirty') AND bytes <= ? AND rowid NOT IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT ?`,
        this.r.id,
        L.smallBytes,
        JSON.stringify(alone),
        this.room(8, L.parallel)
      )
    ] as any[];
    if (!list.length) return false;
    const done = await Promise.allSettled(list.map((o) => this.copyWhole(o, frozen)));
    this.save();
    const bad = done.find((d): d is PromiseRejectedResult => d.status === "rejected");
    if (bad) throw bad.reason;
    return true;
  }

  /** One small object copied whole: its clean mark, its data, its counts
   *  and whether it wrote meanwhile, as copyObject does in steps. More
   *  pages than smallPages, or a copy that doesn't match: copied alone. */
  private async copyWhole(o: any, frozen: boolean): Promise<void> {
    const L = MOVE_JOB_LIMITS;
    const s = this.state;
    const p = this.params;
    const sql = this.d.sql;
    const rid = Number(o.rid);
    const object = objOf(o);
    // (Its reads asked again after a passing error; its watch, which sets the mark, once)
    const out = (op: string, cursor: unknown = null, extra: Record<string, unknown> = {}) =>
      op === "watch" ? this.call("src", "outObject", { name: p.name, incarnation: this.r.incarnation, object, op, cursor, ...extra }) : this.read({ name: p.name, incarnation: this.r.incarnation, object, op, cursor, ...extra });
    const put = (body: Record<string, unknown>) => this.call("dst", "inObject", { name: this.there, object, body });
    const alone = () => {
      s.alone = [...new Set([...(s.alone ?? []), rid])];
    };
    const epoch = `${this.r.id}:${crypto.randomUUID().slice(0, 8)}`;
    sql.exec("UPDATE app_move_job_object SET prior = COALESCE(prior, ?) WHERE job = ? AND rowid = ?", UNKNOWN, this.r.id, rid);
    const w = this.parsed(await out("watch", epoch));
    const schema = String(w.schema ?? "");
    if (!String(w.prior?.run ?? "").startsWith(this.r.id + ":")) sql.exec("UPDATE app_move_job_object SET prior = ? WHERE job = ? AND rowid = ? AND prior = ?", JSON.stringify(w.prior ?? null), this.r.id, rid, UNKNOWN);
    const first = this.parsed(await out("export"));
    this.parsed(await put({ phase: "begin" }));
    this.parsed(await put({ phase: "tables", tables: first.schema.tables.map((t: { name: string; sql: string; config?: unknown }) => ({ name: t.name, sql: t.sql, ...(t.config ? { config: t.config } : {}) })) }));
    let cursor = first.cursor;
    for (let i = 0; cursor; i++) {
      if (i >= L.smallPages) return alone();
      const text = await out("export", cursor);
      const page = this.parsed(text);
      const stuck = stuckPage(cursor, page.cursor);
      if (stuck) throw new Error(`${object.cls} "${object.name}" (${object.env}): ${stuck}`);
      if (page.rows?.length) this.parsed(await put({ phase: "rows", rows: page.rows }));
      if (page.kv?.length) this.parsed(await put({ phase: "kv", kv: page.kv }));
      this.bytes += typeof text === "string" ? text.length : 0;
      cursor = page.cursor;
    }
    const finished = this.parsed(await put({ phase: "finish", others: first.schema.others, seq: first.schema.seq }));
    const counts = this.parsed(await out("counts"));
    const written = this.parsed(await out("written", epoch, { schema })).written === true;
    this.objects++;
    if (written) {
      if (frozen) {
        s.tries = (s.tries || 0) + 1;
        if (s.tries > L.frozenTries) throw new Error(`${object.cls} "${object.name}" (${object.env}) was written while read-only, ${s.tries - 1} times.`);
      }
      sql.exec("UPDATE app_move_job_object SET status = 'dirty' WHERE job = ? AND rowid = ?", this.r.id, rid);
      if (!frozen) this.triedNow(rid);
      return;
    }
    // Unwritten, yet another copy: alone, from its start (a few times)
    if (countsDiffer(counts, finished)) return alone();
    sql.exec("UPDATE app_move_job_object SET status = ?, epoch = ?, schema = ?, alarm = ? WHERE job = ? AND rowid = ?", frozen ? "ok" : "copied", epoch, schema, this.alarmOf(rid, counts.alarm), this.r.id, rid);
  }

  // ----- scan: the copied ones written since? Another round, or the freeze -----

  private batch(where: string, after: number, ...args: unknown[]): any[] {
    return this.some(where, after, this.room(4, MOVE_JOB_LIMITS.batch), ...args);
  }
  private some(where: string, after: number, most: number, ...args: unknown[]): any[] {
    return [...this.d.sql.exec(`SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND ${where} AND rowid > ? ORDER BY rowid LIMIT ?`, this.r.id, ...args, after, most)];
  }
  /** These are read-only for freezeMs from at (when that was asked) */
  private heldFor(list: any[], at: number): void {
    this.d.sql.exec("UPDATE app_move_job_object SET until = ? WHERE job = ? AND rowid IN (SELECT value FROM json_each(?))", at + MOVE_JOB_LIMITS.freezeMs, this.r.id, JSON.stringify(list.map((o) => o.rid)));
  }
  /** A renewal found a freeze that had ended: the whole freeze again
   *  (phaseStep), at most lateTries times, then it stops. (An AppHost of an
   *  earlier release can't say its freeze still held: the same) */
  private tooLate(): true {
    this.state.lates = (this.state.lates || 0) + 1;
    if (this.state.lates >= MOVE_JOB_LIMITS.lateTries) throw new Pause(`the freeze of an object ended before it was renewed ${this.state.lates} times (or a part of the platform was still being updated). Writes work again; resume in a few minutes to try again.`);
    this.state.frozenUntil = 1;
    this.save();
    return true;
  }
  /** All of them are read-only until then */
  private heldUntil(): number {
    return Number(([...this.d.sql.exec("SELECT MIN(until) AS t FROM app_move_job_object WHERE job = ?", this.r.id)][0] as any)?.t) || 0;
  }

  /** Whether each of these wrote since its copy (its mark) */
  private async writtenSince(list: any[]): Promise<boolean[]> {
    return (await this.writtenWhy(list)).map((w) => w !== null);
  }
  /** ... and why (null: it didn't) */
  private async writtenWhy(list: any[], held?: Held): Promise<(string | null)[]> {
    const p = this.params;
    return this.each(list, async (o) => {
      const r = this.parsed(await this.read({ name: p.name, incarnation: this.r.incarnation, object: objOf(o), op: "written", cursor: o.epoch, schema: o.schema, ...(held ? { sign: true } : {}) }));
      if (held) {
        const k: unknown = r.sign?.cls;
        held[k === "moving" || k === "own" ? k : "unknown"]++;
        held.woke += Number(r.sign?.woke) || 0;
      }
      return r.written === true ? String(r.why || "written") : null;
    });
  }

  /** The alarm it carries over: the one read now, unless the freeze put it
   *  off (freezeMovedAlarm): then the one it had (due already: it runs at
   *  once there) */
  private alarmOf(rid: number, now: unknown): number | null {
    const at = typeof now === "number" ? now : null;
    const pre = ([...this.d.sql.exec("SELECT alarm_pre FROM app_move_job_object WHERE job = ? AND rowid = ?", this.r.id, rid)][0] as any)?.alarm_pre;
    const s = this.state;
    const from = s.frozenAt ?? s.freezing?.started ?? null;
    return freezeMovedAlarm(at, typeof pre === "number" ? pre : null, from, Date.now()) ? pre : at;
  }

  /** Objects the app made since the list was made: added to it */
  private async addNew(): Promise<void> {
    const plan = await this.must("src", "outPlan", { name: this.params.name });
    if (plan.incarnation !== this.r.incarnation) throw new Pause(`${this.params.name} changed meanwhile.`);
    for (const o of plan.objects as MoveObject[]) {
      this.d.sql.exec("INSERT OR IGNORE INTO app_move_job_object (job, env, cls, name, bytes, status) VALUES (?, ?, ?, ?, ?, 'todo')", this.r.id, o.env, o.cls, o.name, Number(o.bytes) || 0);
    }
  }

  private async scan(): Promise<boolean> {
    const s = this.state;
    // (after a stop: those at rest may have been used since)
    if (await this.askRested("copied")) return true;
    const list = this.batch("status = 'copied'", s.scan || 0);
    if (list.length) {
      const w = await this.writtenSince(list);
      list.forEach((o, i) => w[i] && this.d.sql.exec("UPDATE app_move_job_object SET status = 'dirty' WHERE job = ? AND rowid = ?", this.r.id, o.rid));
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    s.restAt = 0;
    await this.addNew();
    const d = [...this.d.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM app_move_job_object WHERE job = ? AND status IN ('todo', 'dirty')", this.r.id)][0] as any;
    const dirty = Number(d.n) || 0;
    const bytes = Number(d.b) || 0;
    const total = [...this.d.sql.exec("SELECT COALESCE(SUM(bytes), 0) AS b FROM app_move_job_object WHERE job = ?", this.r.id)][0] as any;
    const last = s.lastDirty ?? Number(total.b) + 1;
    // Another round while it shrinks; the rest is copied under the freeze
    if (dirty && s.round + 1 < MOVE_JOB_LIMITS.rounds && bytes < last / 2) {
      s.round++;
      s.lastDirty = bytes;
      s.phase = "objects";
    } else {
      s.phase = "delta";
      s.filesCursor = null;
      s.filesSince = null;
    }
    this.save();
    return true;
  }

  // ----- rest: the objects not in use checked now, while the app runs -----

  private many(): boolean {
    return !!this.params.big && Number(([...this.d.sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object WHERE job = ?", this.r.id)][0] as any).n) > MOVE_JOB_LIMITS.restOver;
  }

  private async toRest(): Promise<boolean> {
    const s = this.state;
    const job = this.r.id;
    if (!s.scan) s.restOf = this.release();
    const list = [...this.d.sql.exec("SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND status = 'copied' AND rowid > ? ORDER BY rowid LIMIT ?", job, s.scan || 0, this.room(8, MOVE_JOB_LIMITS.batch))] as any[];
    if (list.length) {
      const r = await this.must("src", "outSettleSome", { name: this.params.name, incarnation: this.r.incarnation, objects: list.map((o) => ({ ...objOf(o), epoch: o.epoch, schema: o.schema })) }, list.length * 5);
      this.checked += list.length * 2;
      const how = (i: number) => r.done[i] as { how: string; alarm: number | null };
      const rest = list.filter((_, i) => how(i).how === "rest");
      // There it starts from its data, as restart does. (Its alarm in the
      // freeze only, alarms: this one still runs meanwhile)
      if (rest.length) await this.must("dst", "inRestart", { name: this.there, objects: rest.map(objOf) });
      list.forEach((o, i) => {
        const x = how(i);
        if (x.how === "rest") this.d.sql.exec("UPDATE app_move_job_object SET status = 'ok', rest = 1, alarm = ?, alarm_pre = ? WHERE job = ? AND rowid = ?", x.alarm, x.alarm, job, o.rid);
        else if (x.how === "written") this.d.sql.exec("UPDATE app_move_job_object SET status = 'dirty' WHERE job = ? AND rowid = ?", job, o.rid);
      });
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    s.phase = "delta";
    s.scan = 0;
    s.filesCursor = null;
    this.save();
    return true;
  }

  /** The next ones at rest (a mark each: their epoch), after a rowid */
  private resting(after: number, until = Number.MAX_SAFE_INTEGER): any[] {
    return this.some("rest = 1 AND until < ?", after, this.room(1, MOVE_JOB_LIMITS.restBatch), until);
  }
  /** Asks a batch of those at rest whether they still are ("copied": while
   *  the app writes; "ok": read-only, and now for longer); false once all were (restAt) */
  private async askRested(lost: "copied" | "ok"): Promise<boolean> {
    const s = this.state;
    if ((s.restAt ?? 0) < 0) return false;
    const at = this.resting(s.restAt ?? 0);
    if (at.length) {
      const a = { name: this.params.name, incarnation: this.r.incarnation, objects: at.map(objOf), rest: at.map((o) => o.epoch) };
      const now = Date.now();
      const r = lost === "copied" ? await this.must("src", "outRested", { ...a, writing: true }, at.length) : await this.must("src", "outFreezeSome", { ...a, ms: MOVE_JOB_LIMITS.freezeMs }, at.length);
      if (lost === "ok") this.heldFor(at.filter((_, i) => r.rested?.[i] === true), now);
      this.awake(at, r.rested ?? [], lost);
    }
    s.restAt = at.length ? Number(at[at.length - 1].rid) : -1;
    this.save();
    return at.length > 0;
  }
  /** Used since: one like the others again */
  private awake(list: any[], rested: boolean[], status: "copied" | "ok", rest = 0): void {
    list.forEach((o, i) => rested[i] !== true && this.d.sql.exec("UPDATE app_move_job_object SET rest = ?, status = ? WHERE job = ? AND rowid = ?", rest, status, this.r.id, o.rid));
  }

  // ----- freeze: the hold, then every object read-only, in batches -----

  private async freeze(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    const ms = MOVE_JOB_LIMITS.freezeMs;
    if (!s.freezing) {
      if (this.params.group && !this.gathered()) return (s.phase as Phase) !== "freeze";
      if (this.tooMany()) return true;
      s.freezing = { rid: 0, started: Date.now(), renewal: false, back: "verify" };
      // (the last check asks all those at rest, also after one that lapsed half-way)
      s.restAt = 0;
      readOnlyOpen(s, s.freezing.started);
    }
    const f = s.freezing;
    if (!f.held) {
      // The hold first (no new objects from here), then the list once more
      await this.must("src", "outFreezeSome", { name: p.name, incarnation: this.r.incarnation, objects: [], ms });
      if (!f.renewal) {
        this.d.sql.exec("UPDATE app_move_job_object SET status = 'copied' WHERE job = ? AND status = 'ok' AND rest = 0", this.r.id);
        await this.addNew();
        s.tries = 0;
        // (All of them restarted there again, not only what a check found)
        s.redo = null;
      }
      f.held = true;
      this.save();
    }
    // The ones in use first: too busy, and those at rest never stopped writing
    const frozen = async (list: any[]) => {
      // Recorded before it is asked: a batch that stops half-way is thawed whole
      this.d.sql.exec("UPDATE app_move_job_object SET frozen = 1 WHERE job = ? AND rowid IN (SELECT value FROM json_each(?))", this.r.id, JSON.stringify(list.map((o) => o.rid)));
      this.save();
    };
    // (a renewal: one short call each, and only for those that need it)
    const L = MOVE_JOB_LIMITS;
    const over = f.renewal ? f.started + L.renewOverMs : Number.MAX_SAFE_INTEGER;
    const now = Date.now();
    const most = f.renewal ? this.room(1, L.restBatch) : this.room(3, L.batch);
    const list = f.others ? [] : this.some(`rest = ${f.woken ? 2 : 0} AND until < ?`, f.rid, most, over);
    if (list.length) {
      await frozen(list);
      const fz = await this.call("src", "outFreezeSome", { name: p.name, incarnation: this.r.incarnation, objects: list.map(objOf), ms, renew: f.renewal }, list.length * (f.renewal ? 1 : 3));
      if (isErr(fz) && (fz as { busy?: boolean }).busy) return this.tooBusy(fz.error);
      if (isErr(fz)) throw new Error(fz.error);
      if (fz.late) return this.tooLate();
      this.heldFor(list, now);
      // Their alarms before the freeze (once: a renewal finds the put-off ones)
      if (!f.renewal) list.forEach((o, i) => this.d.sql.exec("UPDATE app_move_job_object SET alarm_pre = ? WHERE job = ? AND rowid = ?", fz.alarms?.[i] ?? null, this.r.id, o.rid));
      if (f.woken) list.forEach((o) => this.d.sql.exec("UPDATE app_move_job_object SET rest = 0 WHERE job = ? AND rowid = ?", this.r.id, o.rid));
      f.rid = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    // Then those at rest: one short call each. One used since (rest = 2) is
    // frozen after them, as the ones in use
    if (!f.woken) {
      if (!f.others) f.rid = 0;
      f.others = true;
      const at = this.resting(f.rid, over);
      if (at.length) {
        await frozen(at);
        const fz = await this.must("src", "outFreezeSome", { name: p.name, incarnation: this.r.incarnation, objects: at.map(objOf), ms, rest: at.map((o) => o.epoch) }, at.length);
        this.heldFor(at.filter((_, i) => fz.rested?.[i] === true), now);
        this.awake(at, fz.rested ?? [], f.renewal ? "ok" : "copied", 2);
        f.rid = Number(at[at.length - 1].rid);
        this.save();
        return true;
      }
      f.woken = true;
      f.others = false;
      f.rid = 0;
      this.save();
      if (!f.renewal) this.tooMany();
      return true;
    }
    s.frozenUntil = this.heldUntil() || f.started + ms;
    s.freezing = null;
    s.freezeFails = 0;
    if (f.renewal) s.phase = f.back;
    else {
      s.frozenAt ??= f.started;
      s.phase = "verify";
      s.scan = 0;
    }
    this.save();
    return true;
  }

  /** Those not at rest are each read again in the freeze: not over
   *  jobBusyObjects of them (it stops before, writes work again). (Without
   *  BIG_MOVES an app starts with no more than that, and may grow.)
   *  After a release of the platform none is at rest any more: writes work
   *  again, and from the background check on they are put at rest anew
   *  (true). Once for each release: toRest notes the new one. */
  private tooMany(): boolean {
    if (!this.params.big) return false;
    const s = this.state;
    const n = Number(([...this.d.sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object WHERE job = ? AND rest <> 1", this.r.id)][0] as any).n) || 0;
    const most = MOVE_LIMITS.jobBusyObjects;
    if (n <= most) return false;
    if (s.restOf !== undefined && s.restOf !== this.release()) {
      s.freezing = null;
      s.thawFrom = "freeze";
      s.thawThen = "running";
      s.phase = "thaw";
      this.save({ last_error: "A release of the platform came during the move: its objects not in use are checked once more, while the app runs." });
      return true;
    }
    throw new Pause(`${n.toLocaleString("en-US")} of its Durable Objects are in use; a move takes at most ${most.toLocaleString("en-US")} of those (the app would be read-only too long). Resume at a quieter moment.`);
  }

  private release(): string {
    return (this.d.env as { RELEASE?: { id?: string } }).RELEASE?.id ?? "";
  }

  /** An object still busy with requests: writes work again at once (all
   *  it froze, the hold), then the background check and the freeze again
   *  after a wait (freezeAfter, while the app writes); freezeTries such
   *  freezes in a row: it stops (paused), too busy now. */
  private tooBusy(error: string): boolean {
    const s = this.state;
    const L = MOVE_JOB_LIMITS;
    const n = (s.freezeFails ?? 0) + 1;
    const last = n >= L.freezeTries;
    s.freezing = null;
    s.freezeFails = last ? 0 : n;
    s.freezeAfter = last ? null : Date.now() + L.freezeWaitMs * 2 ** (n - 1);
    s.thawFrom = "freeze";
    s.thawThen = last ? "paused" : "running";
    s.phase = "thaw";
    this.save({
      last_error: last
        ? `${this.params.name} was too busy to freeze for the switch: ${n} times an object still had requests running after ${FREEZE_LIMITS.drainMs / 1000} seconds (${error.slice(0, 200)}). Writes work as before; the same move call tries again, best at a quieter moment.`
        : error
    });
    return true;
  }

  // ----- verify: read-only now; each one unwritten since its copy, or copied again -----

  private async verify(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    if (s.cur) return this.copyObject();
    const list = this.batch("status = 'copied'", s.scan || 0);
    if (list.length) {
      const w = await this.writtenSince(list);
      const alarms = await this.each(list, async (o, i) => (w[i] ? null : this.parsed(await this.read({ name: p.name, incarnation: this.r.incarnation, object: objOf(o), op: "alarm" })).alarm));
      list.forEach((o, i) => this.d.sql.exec("UPDATE app_move_job_object SET status = ?, alarm = ? WHERE job = ? AND rowid = ?", w[i] ? "dirty" : "ok", this.alarmOf(o.rid, alarms[i]), this.r.id, o.rid));
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    if (await this.copySmall(true)) return true;
    const o = this.nextObject(["todo", "dirty"]);
    if (o) {
      s.cur = { ...objOf(o), rid: Number(o.rid), epoch: "", step: "start", frozen: true, bytes: 0 };
      return this.copyObject();
    }
    s.phase = "restart";
    s.scan = 0;
    this.save();
    return true;
  }

  // ----- restart and alarms: the target's objects start from their data, their alarms set -----

  private async restart(): Promise<boolean> {
    const s = this.state;
    // After a last check that found some: only those (copied again)
    const list = s.redo ? this.batch("rowid IN (SELECT value FROM json_each(?))", s.scan || 0, JSON.stringify(s.redo)) : this.batch("rest = 0", s.scan || 0);
    if (list.length) {
      await this.must("dst", "inRestart", { name: this.there, objects: list.map(objOf) });
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    s.phase = "alarms";
    s.scan = 0;
    this.save();
    return true;
  }

  /** Each object's alarm as it was set there, before the switch (MoveIn.alarm:
   *  a request of its own each; one due meanwhile comes back soon after) */
  private async alarms(): Promise<boolean> {
    const s = this.state;
    // (none any more, and one set there by an earlier try: gone there too)
    const due = "(alarm IS NOT NULL OR alarm_there = 1)";
    const list = s.redo ? this.batch(`${due} AND rowid IN (SELECT value FROM json_each(?))`, s.scan || 0, JSON.stringify(s.redo)) : this.batch(due, s.scan || 0);
    if (list.length) {
      this.d.sql.exec("UPDATE app_move_job_object SET alarm_there = 1 WHERE job = ? AND rowid IN (SELECT value FROM json_each(?))", this.r.id, JSON.stringify(list.map((o) => o.rid)));
      const r = await Promise.all(list.map((o) => (o.alarm === null ? this.call("dst", "inAlarmOff", { name: this.there, object: objOf(o) }) : this.call("dst", "inAlarm", { name: this.there, object: objOf(o), at: Number(o.alarm) }))));
      const bad = r.find(isErr);
      if (bad) throw new Error(bad.error);
      list.forEach((o) => o.alarm === null && this.d.sql.exec("UPDATE app_move_job_object SET alarm_there = 0 WHERE job = ? AND rowid = ?", this.r.id, o.rid));
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    s.phase = "final";
    s.scan = 0;
    this.save();
    return true;
  }

  /** Every object asked once more right before the switch (read-only all
   *  along, but a WebSocket that outlived the freeze's restart may have
   *  written): one that did is copied again (verify), restarted and given
   *  its alarm there (only those), then all are checked again. At most
   *  finalPasses times: then it stops (writes work again) and says which
   *  objects and why, instead of staying read-only. */
  private async final(): Promise<boolean> {
    const s = this.state;
    // Those at rest: nothing started them since, or they are asked as the others
    if (await this.askRested("ok")) return true;
    if (!s.scan) {
      if (this.tooMany()) return true;
      s.redoWhy = [];
      s.held = { moving: 0, own: 0, unknown: 0, woke: 0 };
    }
    const list = this.batch("status = 'ok' AND rest = 0", s.scan || 0);
    if (list.length) {
      const p = this.params;
      // Read-only for longer in the same go: so no renewal of all of them comes in between
      const now = Date.now();
      const [w, fz] = await Promise.all([this.writtenWhy(list, (s.held ??= { moving: 0, own: 0, unknown: 0, woke: 0 })), this.must("src", "outFreezeSome", { name: p.name, incarnation: this.r.incarnation, objects: list.map(objOf), ms: MOVE_JOB_LIMITS.freezeMs, renew: true }, list.length)]);
      if (fz.late) return this.tooLate();
      this.heldFor(list, now);
      // An alarm set (or deleted) while read-only counts as a write too
      const alarms = await this.each(list, async (o) => this.alarmOf(o.rid, this.parsed(await this.read({ name: p.name, incarnation: this.r.incarnation, object: objOf(o), op: "alarm" })).alarm));
      const when = (t: unknown) => (typeof t === "number" ? new Date(t).toISOString() : "none");
      list.forEach((o, i) => {
        const why = w[i] ?? ((alarms[i] ?? null) !== (o.alarm ?? null) ? `its alarm changed (${when(o.alarm)} to ${when(alarms[i])})` : null);
        if (!why) return;
        this.d.sql.exec("UPDATE app_move_job_object SET status = 'dirty' WHERE job = ? AND rowid = ?", this.r.id, o.rid);
        if ((s.redoWhy ??= []).length < 5) s.redoWhy.push(`${o.cls} "${o.name}" (${o.env}): ${why}`);
      });
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    s.scan = s.restAt = 0;
    s.frozenUntil = Math.max(s.frozenUntil ?? 0, this.heldUntil());
    const dirty = [...this.d.sql.exec("SELECT rowid AS rid FROM app_move_job_object WHERE job = ? AND status = 'dirty' ORDER BY rowid", this.r.id)].map((o: any) => Number(o.rid));
    if (!dirty.length) {
      s.phase = "switch";
      s.finalAt = Date.now();
      s.redo = s.redoWhy = null;
      this.save();
      return true;
    }
    s.finalPasses = (s.finalPasses || 0) + 1;
    if (s.finalPasses >= MOVE_JOB_LIMITS.finalPasses) {
      const n = s.finalPasses;
      throw new Pause(`the last check before the switch found objects written while read-only ${n} times in a row (${dirty.length} now: ${(s.redoWhy ?? []).join("; ")}). Writes work again; resume to try again.`);
    }
    s.redo = dirty;
    s.phase = "verify";
    this.save();
    return true;
  }

  // ----- switch: one step, all of it or none -----

  private async companies(): Promise<void> {
    const db = this.d.env.DB;
    const [from, to] = await Promise.all([findCompany(db, this.params.userId, this.d.companyId), findCompany(db, this.params.userId, this.r.to_company)]);
    if (!to && !(await db.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(this.r.to_company).first())) throw new Gone("the target company was deleted.");
    if (!from || !to || from.role !== "owner" || to.role !== "owner") throw new Pause("the founder no longer owns both companies.");
    this.from = from;
    this.to = to;
  }

  /** The owner turned on the block of AI and phone outside the EU after this
   *  began (or while it was stopped), and the target has none: it stops, as
   *  a new move is refused (outside-eu.ts). Not read now: tried again. */
  private async blockAsked(): Promise<void> {
    const opens = await blockLeft(this.d.env.DB, this.from!, this.to!, true);
    if (opens) throw new Pause(`It stopped before the switch: ${this.params.name} runs and writes in ${this.from!.name} as before, and its copy is kept. Once the owner decided, the same call goes on; cancel: true takes the copy away. ${opens}`);
  }

  /** Half moved: the domains (or the payments) point at the new copy and
   *  couldn't be put back. It stays so (nothing undone, nothing copied
   *  again): the founder turns the old one off. In a group all of it is
   *  sent there again (as far as it goes): the account and every app that
   *  uses it stay on one side. */
  private async half(why: string): Promise<void> {
    const s = this.state;
    const all = [this as Run, ...this.others()];
    const paid = !!s.switching?.paidAt;
    const from = this.from?.slug ?? this.d.companyId;
    const to = this.to?.slug ?? "the target company";
    const missing: string[] = [];
    const notes: string[] = [];
    let paidThere = paid;
    if (paid) {
      let unsure = false;
      const w = s.switching!;
      const pay = this.params.group!.pay!;
      const payments = paymentsSwitch(this.d.env, pay, w.paidAt);
      const db = this.d.env.DB;
      const g = w.stays ? { ok: false as const, error: w.stays } : await payments.go(true);
      // (by what is there now, never by an answer that may be lost)
      paidThere = g.ok || (await paymentsAllAt(db, pay, { id: this.r.to_company }).catch(() => false));
      if (g.ok || paidThere) await this.paymentsAfter(pay, notes).catch((e: unknown) => missing.push(`the payments' history: ${words(e)}`));
      else {
        const there = await paymentsThere(db, pay).catch(() => null);
        // Maybe it is all there: the next try reads it (never ended as if it weren't)
        unsure = there !== false && !w.stays;
        missing.push(`the Stripe account (${there === null ? `where it is couldn't be read` : there ? `not all of it` : `still ${from}'s`}): ${g.error}`);
        // It stays in the old company, from now on (recorded first: the
        // events that came meanwhile go to its apps again)
        if (there === false && !w.stays && (w.tries || 0) + 1 >= 2 * MOVE_JOB_LIMITS.backTries) {
          w.stays = g.error;
          this.save();
        }
        if (w.stays) {
          await payments.eventsBack().then((r) => !r.ok && missing.push(r.error));
          notes.push(`${from}'s apps that take its payments are off: new events from Stripe are handled again once one of them is on.`);
        }
      }
      for (const d of [w.domains, ...(w.others ?? [])]) {
        if (!d || (await domainsMoved(this.d.env.DB, d, { id: this.r.to_company }).catch(() => false))) continue;
        const r = await applyDomainMove(this.d.env, d, { id: this.d.companyId }, { id: this.r.to_company }).catch((e: unknown) => ({ ok: false as const, error: words(e) }));
        if (!r.ok) missing.push(`${d.hostnames.map((h) => h.hostname).join(", ") || "its domains"}: ${r.error}`);
      }
      // (as with putting it back: a passing error must not leave the account behind)
      // Tries that couldn't read where the account is are counted apart; once it
      // is decided that it stays, a few more for the events and the domains
      if (Date.now() - (w.triedAt || 0) >= MOVE_JOB_LIMITS.tryMs) {
        w.triedAt = Date.now();
        if (unsure) w.blind = (w.blind || 0) + 1;
        else w.tries = (w.tries || 0) + 1;
      }
      const again = unsure ? (w.blind || 0) < MOVE_JOB_LIMITS.whereTries : (w.tries || 0) < (w.stays ? 3 : 2) * MOVE_JOB_LIMITS.backTries;
      if (missing.length > (w.stays ? 1 : 0) && again) {
        this.save();
        throw new Error(`${why}, and not all of it could follow to ${to} yet (${missing.join("; ")}): asked again`);
      }
    }
    // The old ones off at once (they would write again once the freeze ends);
    // all of them before any is written down as half: one cut off here is
    // done again (switching.half), never some of them half and others not
    const offs: Awaited<ReturnType<Run["call"]>>[] = [];
    for (const x of all) offs.push(await x.call("src", "outOff", { name: x.params.name, incarnation: x.r.incarnation, reason: `Half moved to ${this.to?.slug ?? "another company"}: the copy there serves its domains.` }));
    const stays = paid && !paidThere;
    for (const [i, x] of all.entries()) {
      const p = x.params;
      const off = offs[i];
      const what = paidThere ? "the company's Stripe account and the domains" : "its domains";
      const text = `Half moved: ${x.there} runs in ${to} and ${what} point there, but ${why}, and ${paid ? "they" : "the domains"} couldn't be switched back. ${
        isErr(off) ? `Turn the old one off: setAppEnabled {name: "${p.name}", enabled: false, company: "${from}"} (it couldn't be: ${off.error}).` : `The old one in ${from} is turned off; ${stays ? `don't delete it while the account is there` : `delete it there once the new one is checked`}.`
      }${missing.length ? ` Not there: ${missing.join("; ")}.` : ""}${notes.length ? ` ${notes.join(" ")}` : ""}`.slice(0, 1_500);
      console.error("move job: half moved", x.r.id, why.slice(0, 200));
      // Its objects' marks back first, then it ends (nothing else happens)
      x.state.switching = null;
      x.state.phase = "unmark";
      x.state.scan = 0;
      x.state.unmarkThen = { status: "half", extra: { last_error: text } };
      x.save({ last_error: text, next_at: 0 });
    }
  }

  /** The old apps are in the trash (a step cut off after it; in a group
   *  they go together): it switched, each on to its last steps */
  private async switchedAlready(all: Run[] = [this]): Promise<boolean> {
    const here = await Promise.all(all.map(async (x) => !!(await x.must("src", "outHas", { name: x.params.name, incarnation: x.r.incarnation })).here));
    if (here.every(Boolean)) return false;
    // (outFinishAll takes all or none; cut off in between, the rest goes now)
    const left = all.filter((_, i) => here[i]);
    if (left.length) {
      if (!this.from || !this.to) await this.companies();
      for (const x of left) [x.from, x.to] = [this.from, this.to];
      await this.must("src", "outFinishAll", { apps: left.map((x) => x.finishArgs({ domains: null, served: [], signupsAfter: x.state.tail?.hi ?? 0, fingerprint: "" })), rest: true });
    }
    for (const x of all) {
      const t = [...this.d.sql.exec("SELECT id FROM trash WHERE kind = 'app' AND name = ? ORDER BY deleted_at DESC LIMIT 1", x.params.name)][0] as { id: string } | undefined;
      x.moved({ trashId: t?.id || "" }, this.state.switching?.paidAt);
    }
    return true;
  }

  /** It switched: on to its last steps */
  private moved(fin: { trashId: string; documentsTrashId?: string; lateRows?: string }, paidAt?: string) {
    const s = this.state;
    if (paidAt) s.paidAt = paidAt;
    s.switching = null;
    s.tail = null;
    s.fin = {
      trashId: String(fin.trashId),
      ...(fin.documentsTrashId ? { documentsTrashId: String(fin.documentsTrashId) } : {}),
      ...(fin.lateRows ? { lateRows: String(fin.lateRows) } : {}),
      readOnlySeconds: readOnlySecondsOf(s),
      finalChecks: (s.finalPasses || 0) + 1,
      ...(s.held ? { inFreeze: s.held } : {})
    };
    s.phase = "after";
    s.afterStep = 0;
    s.scan = 0;
    this.save({ next_at: 0 });
  }

  /** A switch that began and didn't end well: it happened after all (on to
   *  its last steps), or its domains and payments are back at the old
   *  company ("back"), or they can't be (half moved). Where they are not
   *  known: an error, tried again until it is (step). */
  private async settle(why: string): Promise<"back" | "moved" | "half"> {
    const s = this.state;
    const w = s.switching!;
    const all = [this as Run, ...this.others()];
    if (await this.switchedAlready(all)) return "moved";
    // It stays there (decided before a step was cut off): the rest of that
    if (w.half) {
      await this.companies().catch(() => {});
      await this.half(w.half);
      return "half";
    }
    const db = this.d.env.DB;
    const [from, to] = [{ id: this.d.companyId }, { id: this.r.to_company }];
    const plans = [w.domains, ...(w.others ?? [])].filter((d): d is DomainMovePlan => !!d);
    const pay = w.paidAt ? this.params.group!.pay! : null;
    // Whether any of it got there at all, recorded before it goes back: the
    // new copies were live then, so all is copied again (copyAgain)
    if (!w.was) {
      try {
        const there = [...(await Promise.all(plans.map((d) => domainsMoved(db, d, to)))), pay ? await paymentsThere(db, pay) : false];
        if (there.some(Boolean)) {
          w.was = true;
          this.save();
        }
      } catch (e) {
        throw new Error(`${why}, and where its domains${pay ? " or payments" : ""} point couldn't be read (${words(e)}): asked again`);
      }
    }
    let bad = "";
    let unknown = false;
    const note = (r: { ok: true } | { ok: false; error: string; unknown?: true }) => {
      if (r.ok) return;
      bad ||= r.error;
      unknown ||= !!r.unknown;
    };
    // (The payments first: while they can't go back, the domains stay with them)
    const payments = pay ? paymentsSwitch(this.d.env, pay, w.paidAt) : null;
    if (payments) note(await payments.accountBack());
    if (!bad) for (const d of plans) note(await undoDomainMove(this.d.env, d, from, to));
    // (What came meanwhile, sent again to the apps here: only once all is
    // back. A half move sends the account there again, its events as they are)
    if (!bad && payments) note(await payments.eventsBack());
    if (unknown) throw new Error(`${why}, and where its domains${pay ? " or payments" : ""} point couldn't be read (${bad}): asked again`);
    if (bad) {
      // Asked a few times: a passing error must not leave it half
      w.tries = (w.tries || 0) + 1;
      if (w.tries < MOVE_JOB_LIMITS.backTries) {
        this.save();
        throw new Error(`${why}, and it couldn't be put back yet (${bad}): asked again`);
      }
      // (recorded first: from here it is never put back)
      w.half = `${why} (${bad})`.slice(0, 600);
      this.save();
      await this.companies().catch(() => {});
      await this.half(w.half);
      return "half";
    }
    // Off there again, whatever comes next (a pause, a freeze that ended):
    // never two live copies. Not there (its copy or its company went): fine
    if (await this.d.env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(this.r.to_company).first())
      for (const x of all) {
        const off = await x.unready();
        if (isErr(off) && !COPY_GONE.test(off.error)) throw new Error(`${why}, and the new copy couldn't be turned off (${off.error}): asked again`);
        // (its copy there is gone: keepTarget begins a new one)
        if (isErr(off)) {
          x.state.phase = "final";
          x.state.keptAt = 0;
        }
      }
    for (const x of all) {
      x.state.holding = null;
      x.save();
    }
    s.switching = null;
    this.save();
    if (w.was) for (const x of all) x.copyAgain(why);
    return "back";
  }

  /** While where a switch ended isn't known, the old app stays read-only (in a
   *  group each of them, in its own step):
   *  its freeze renewed before it ends, a batch at a time. (One that ended
   *  all the same: lapsed, so all is frozen and checked again after it.)
   *  true: there is more to renew. */
  private async holdFrozen(): Promise<boolean> {
    const s = this.state;
    const L = MOVE_JOB_LIMITS;
    if (!s.frozenUntil || (!s.holding && s.frozenUntil - Date.now() >= L.renewMs)) return false;
    s.holding ??= { rid: 0, started: Date.now() };
    if (Date.now() >= s.frozenUntil) s.lapsed = true;
    // (those at rest: one call each; one used since is with the others)
    while (!s.holding.restDone) {
      const at = this.resting(s.holding.rid);
      if (at.length) {
        const fz = await this.must("src", "outFreezeSome", { name: this.params.name, incarnation: this.r.incarnation, objects: at.map(objOf), ms: L.freezeMs, rest: at.map((o) => o.epoch) }, at.length);
        this.awake(at, fz.rested ?? [], "ok");
      } else s.holding.restDone = true;
      s.holding.rid = at.length ? Number(at[at.length - 1].rid) : 0;
      if (!this.left()) return true;
    }
    for (;;) {
      const list = this.batch("rest = 0", s.holding.rid);
      const fz = await this.call("src", "outFreezeSome", { name: this.params.name, incarnation: this.r.incarnation, objects: list.map(objOf), ms: L.freezeMs, renew: !s.lapsed }, list.length * 3 + 1);
      if (isErr(fz)) throw new Error(fz.error);
      if (fz.late) {
        // (the same ones again, from the start)
        s.lapsed = true;
        continue;
      }
      if (!list.length) break;
      s.holding.rid = Number(list[list.length - 1].rid);
      if (!this.left()) return true;
    }
    s.frozenUntil = s.holding.started + L.freezeMs;
    s.holding = null;
    return false;
  }

  /** The new copy was live for a moment: a visitor or one of Stripe's
   *  events may have written there, and the old app gets that event again.
   *  All its objects are copied from the start, in the background (writes
   *  work again meanwhile); the second time it stops instead. */
  private copyAgain(why: string) {
    const s = this.state;
    s.undone = (s.undone || 0) + 1;
    this.d.sql.exec("UPDATE app_move_job_object SET status = 'dirty', rest = 0 WHERE job = ? AND status IN ('ok', 'copied')", this.r.id);
    s.thawFrom = "objects";
    s.thawThen = s.undone >= MOVE_JOB_LIMITS.undoTries ? "paused" : "running";
    s.phase = "thaw";
    s.freezing = s.cur = s.tried = s.holding = null;
    s.lastDirty = undefined;
    s.round = 0;
    this.save({ last_error: `the switch was undone: ${why}`.slice(0, 500), next_at: 0 });
  }

  private finishArgs(r: Ready): Record<string, unknown> {
    const p = this.params;
    return {
      name: p.name,
      incarnation: this.r.incarnation,
      toSlug: this.to!.slug + (p.as.name !== p.name ? ` as ${p.as.name}` : ""),
      toName: this.to!.name,
      signupsAfter: r.signupsAfter,
      fingerprint: r.fingerprint,
      as: p.as,
      renamed: p.renamed,
      frozenAlready: true
    };
  }

  /** What its switch put there goes; the copy waits again */
  private unready() {
    return this.call("dst", "inUndoSwitch", { name: this.there, incarnation: this.params.targetIncarnation, tail: this.state.tail ?? null });
  }

  /** Right before the switch: its domains' plan, the rest of its rows
   *  there, its files counted, the copy turned on. null: back to an
   *  earlier phase (something new); an error leaves nothing there. */
  private async ready(): Promise<Ready | null> {
    const s = this.state;
    const p = this.params;
    const sql = this.d.sql;
    const from = this.from!;
    const to = this.to!;
    // Its own domains: they switch with it (withDomains), else it waits for that
    const { hosts, served } = await appServes(this.d.env.DB, from.id, p.name);
    // ... and those it added for its own users (app-user-domains.ts): they always go along
    const userHost = (await this.d.env.DB.prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by IS NOT NULL LIMIT 1`).bind(from.id, p.name).first<{ hostname: string }>())?.hostname;
    if (served.length && !p.withDomains) {
      throw new Pause(`${p.name} serves ${served.join(", ")} now: move again with the same arguments and withDomains: true (they switch with the app).`);
    }
    const plan = await this.must("src", "outPlan", { name: p.name });
    const known = Number(([...sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object WHERE job = ? AND status = 'ok'", this.r.id)][0] as any).n) || 0;
    if ((plan.objects as MoveObject[]).length > known) {
      // Something new (the hold lapsed): checked again
      s.phase = "freeze";
      s.freezing = null;
      this.save();
      return null;
    }
    let domains: DomainMovePlan | null = null;
    if (served.length || userHost) {
      const d = await planDomainMove(this.d.env.DB, { userId: p.userId, from, to, name: hosts[0]?.hostname || userHost || served[0].slice(2), ofApp: p.name, app: p.as.name !== p.name ? p.as.name : undefined, targetApps: async (names) => Object.fromEntries(names.map((n) => [n, "pending" as const])) });
      if ("error" in d) throw new Pause(d.error);
      domains = d;
    }
    // From a clean start there: what an earlier try put there goes
    await this.must("dst", "inUndoSwitch", { name: this.there, incarnation: p.targetIncarnation, tail: s.tail ?? null });
    s.tail = { lo: Number((await this.must("dst", "inSignupsMax", { name: this.there })).max) || 0 };
    this.save();
    // The rest of its rows: documents, sign-ups, visits
    let cursor: unknown = [MOVE_ROWS_FIRST, 0];
    let signupsAfter = 0;
    for (let i = 0; cursor; i++) {
      if (i >= 20_000) throw new Error(`${p.name} has more rows than a move copies.`);
      const text = await this.must("src", "outRows", { name: p.name, incarnation: this.r.incarnation, cursor, as: p.as });
      const page = JSON.parse(text as string) as { rows: { table: string; rows: { id?: number }[] }[]; cursor: unknown };
      for (const g of page.rows) if (g.table === "static_signup") for (const r of g.rows) signupsAfter = Math.max(signupsAfter, Number(r.id) || 0);
      await this.must("dst", "inRows", { name: this.there, text });
      cursor = page.cursor;
    }
    s.tail = { lo: s.tail!.lo, hi: Number((await this.must("dst", "inSignupsMax", { name: this.there })).max) || 0 };
    this.save();
    // Its files all there (a last pass after the switch copies the rest)
    // (only those written before the last short pass began: what was written
    // since comes with the pass after the switch; an app that writes all
    // the time would never have them all here at once)
    const [have, want] = await Promise.all([this.must("dst", "filesSize", { name: this.there }), this.must("src", "filesSize", { name: p.name, ...(s.sinceFrom ? { before: s.sinceFrom } : {}) })]);
    if (have.files < want.files) {
      s.phase = "delta";
      s.filesCursor = null;
      s.filesSince = null;
      this.save();
      return null;
    }
    await this.must("dst", "inEnable", { name: this.there, off: p.off, alarms: [], from: this.d.companyId, fromApp: p.name, source: this.r.incarnation, restarted: true });
    return { domains, served, signupsAfter, fingerprint: plan.fingerprint };
  }

  /** The payments' plan as it is right before the switch: nothing that
   *  would have refused it came meanwhile, and no app here uses the account
   *  that doesn't go along */
  private async paymentsReady(all: Run[]): Promise<PaymentsMovePlan> {
    const users = await this.must("src", "stripeApps");
    const goes = new Set(all.map((x) => x.params.name));
    const plan = await planPaymentsMove(this.d.env, {
      from: this.from!,
      to: this.to!,
      owner: this.params.userId,
      apps: all.map((x) => ({ app: x.params.name, as: x.there })),
      staying: (users.apps as string[]).filter((n) => !goes.has(n)),
      linksStaying: [],
      uses: true
    });
    if ("error" in plan) throw new Pause(`its payments can't go along now: ${plan.error}`);
    // What the founder agreed to: these accounts, not others linked since
    const ids = (x: PaymentsMovePlan) => x.accounts.map((a) => `${a.mode} ${a.accountId}`).sort().join();
    if (ids(plan) !== ids(this.params.group!.pay!)) throw new Pause(`the company's Stripe accounts changed since the move began: cancel it and move again.`);
    this.params.group!.pay = plan;
    this.save({ params: JSON.stringify(this.params) });
    return plan;
  }

  /** After the switch: the account's history under the new company (Stripe's
   *  events still due go by it: an error is tried again), the old company's
   *  keys forgotten (revoked at the switch), Stripe's tag */
  private async paymentsAfter(pay: PaymentsMovePlan, warnings: string[]): Promise<void> {
    // (Since a little before it: an event of that moment that no app got)
    const at = Date.parse(this.state.paidAt ?? this.state.switching?.paidAt ?? this.r.started_at);
    await movePaymentsHistory(this.d.env, pay, new Date(at - 10 * 60_000).toISOString());
    const users = await this.call("src", "stripeApps");
    // (Not the moved ones: half moved, their old copies are still there)
    const began = isErr(users) ? [] : (users.apps as string[]).filter((n) => !pay.apps.some((a) => a.app === n));
    if (began.length) warnings.push(`${began.join(", ")} in ${pay.from.slug} began to use its Stripe account as it moved, and stayed: move ${began.length === 1 ? "it" : "them"} to ${pay.to.slug} too, or set up payments again in ${pay.from.slug} (setupPayments).`);
    const gone = await this.call("src", "stripeMoved", { modes: pay.accounts.map((x) => x.mode), gone: true });
    if (isErr(gone)) warnings.push(`${pay.from.slug} still keeps its old payment keys (they no longer work): its own new Stripe setup may fail until support clears them.`);
    const untagged = await retagAccounts(this.d.env, pay);
    if (untagged.length) warnings.push(`Stripe still tags ${untagged.join(", ")} with ${pay.from.slug} (it works as it is; a new Stripe setup in ${pay.from.slug} may find it again: write to support then).`);
  }

  private async switchOver(): Promise<boolean> {
    const s = this.state;
    const sql = this.d.sql;
    const group = this.params.group;
    if (!this.left() || Date.now() - this.started > MOVE_JOB_LIMITS.stepMs / 3) {
      // A step of its own (it needs its time)
      this.yieldAt = Date.now();
      return false;
    }
    await this.companies();
    const from = this.from!;
    const to = this.to!;
    // It switched already (a step cut off after it): on to the rest
    // (a group's switch is always recorded first: settle)
    if (!group && (await this.switchedAlready())) return true;
    if (group && !this.togetherNow()) return false;
    const all = [this as Run, ...this.others()];
    for (const x of all) [x.from, x.to] = [from, to];
    const undo = () => Promise.all(all.map((x) => x.unready()));
    const ready: Ready[] = [];
    let pay: PaymentsMovePlan | null = null;
    let fins: { trashId: string; documentsTrashId?: string; lateRows?: string }[];
    try {
      if (group) pay = await this.paymentsReady(all);
      let again = false;
      for (let i = 0; i < all.length && !again; i += 3) {
        // (Each one's outcome waited for: none still puts things there while they are undone)
        const got = await Promise.allSettled(all.slice(i, i + 3).map((x) => x.ready()));
        const bad = got.findIndex((g) => g.status === "rejected");
        if (bad >= 0) {
          const e = (got[bad] as PromiseRejectedResult).reason;
          const app = all[i + bad].params.name;
          throw all.length === 1 ? e : e instanceof Pause ? new Pause(`${app}: ${e.message}`) : new Error(`${app}: ${words(e)}`);
        }
        for (const g of got) {
          const v = (g as PromiseFulfilledResult<Ready | null>).value;
          if (v) ready.push(v);
          else again = true;
        }
      }
      if (again) {
        await undo();
        if (s.phase === "freeze") return true;
        this.yieldAt = Date.now();
        return false;
      }
      // An address given to one while its rows were copied isn't in the plan: from the start again, with it
      for (const [i, x] of all.entries()) {
        const now = (await appServes(this.d.env.DB, from.id, x.params.name)).served;
        if (now.join() !== ready[i].served.join()) throw new Error(`${all.length > 1 ? `${x.params.name}: ` : ""}its domains changed meanwhile (${now.join(", ") || "none"} now)`);
        // What would refuse the old copy's end is asked before anything switches, not after
        await x.must("src", "outReady", { name: x.params.name, incarnation: x.r.incarnation, fingerprint: ready[i].fingerprint });
      }
      // Another app may have begun to use the account while they got ready
      if (group) pay = await this.paymentsReady(all);
      // The owner's block turned on meanwhile: nothing switches
      await this.blockAsked();
      // A cancel asked meanwhile: it stops here, before anything switches
      if (all.some((x) => ([...sql.exec("SELECT cancel FROM app_move_job WHERE id = ?", x.r.id)][0] as any)?.cancel)) throw new Error("cancelled");
      const domains = ready.map((r) => r.domains);
      if (pay || domains.some(Boolean)) {
        // Recorded before they switch: a step cut off after it puts them back first (settle)
        const others = domains.slice(1).filter((d): d is DomainMovePlan => !!d);
        s.switching = { domains: domains[0], ...(others.length ? { others } : {}), ...(pay ? { paidAt: new Date().toISOString() } : {}) };
        this.save();
      }
      if (pay) {
        const g = await paymentsSwitch(this.d.env, pay, s.switching!.paidAt).go(true);
        if (!g.ok) throw new Error(g.error);
        // The apps' keys and signing secrets there now, before Stripe's next event
        const modes = pay.accounts.map((x) => x.mode);
        for (const x of all) {
          const r = await x.call("dst", "stripeMoved", { modes, name: x.there });
          const missing = isErr(r) ? [r.error] : ((r?.errors ?? []) as string[]);
          if (missing.length) (x.state.warnings ??= []).push(`Its payment keys in ${to.slug} aren't made yet (${missing.join("; ").slice(0, 200)}): its next request makes them.`);
        }
      }
      for (const d of domains) {
        const r = d ? await applyDomainMove(this.d.env, d, from, to) : { ok: true as const };
        if (!r.ok) throw new Error(`its domains couldn't switch (${r.error})`);
      }
      if (domains.some(Boolean)) {
        const wait = MOVE_SWITCH.waitMs ?? EDGE_LIMITS.hostMs + EDGE_LIMITS.freshMs + 1_000;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      const fin = all.length > 1 ? await this.call("src", "outFinishAll", { apps: all.map((x, i) => x.finishArgs(ready[i])) }) : await this.call("src", "outFinish", this.finishArgs(ready[0]));
      if (isErr(fin)) throw new Error(`the old cop${all.length > 1 ? "ies" : "y"} couldn't be put away (${fin.error})`);
      fins = all.length > 1 ? fin.done : [fin];
    } catch (e) {
      if (s.switching && (await this.settle(words(e))) !== "back") return true;
      await undo();
      if (words(e) === "cancelled") {
        this.cancelAsked();
        return true;
      }
      throw e;
    }
    const paidAt = s.switching?.paidAt;
    all.forEach((x, i) => x.moved(fins[i], paidAt));
    return true;
  }

  // ----- after: crons, late sign-ups, last files, the record -----

  private async afterSwitch(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    const warnings = (s.warnings ??= []);
    // Its payments' history first: Stripe's events still due go by it
    if (p.group?.pay && !s.payDone) {
      await this.paymentsAfter(p.group.pay, warnings);
      s.payDone = true;
      this.save();
    }
    if ((s.afterStep || 0) === 0) {
      await this.must("dst", "inDone", { name: this.there });
      if (p.renamed) {
        const named = ["stripe_app_rule", "stripe_app_refusal", "stripe_delivery", "meet_meeting"];
        await this.d.env.DB.batch(named.map((t) => this.d.env.DB.prepare(`UPDATE OR IGNORE ${t} SET app = ? WHERE company_id = ? AND app = ?`).bind(this.there, this.r.to_company, p.name))).catch((e: unknown) => {
          console.error("move job: rules not renamed", String(e).slice(0, 200));
          warnings.push("Its payment rules and video meetings stayed under its old name: set the rules again (decideApproval stopAllowing or allowAgain).");
        });
      }
      const late = s.fin?.lateRows ? (JSON.parse(s.fin.lateRows).rows[0]?.rows || []).length : 0;
      if (late) {
        const r = await this.call("dst", "inRows", { name: this.there, text: s.fin!.lateRows, late: true });
        if (isErr(r)) warnings.push(`${late} sign-up${late === 1 ? "" : "s"} saved during the move stayed with the old copy (in the old company's trash): restore it there to read them.`);
      }
      s.afterStep = 2;
      s.filesCursor = null;
      this.save();
    }
    if (s.afterStep === 2) {
      // What the old copy wrote to its files until it stopped: first those
      // the index has as written since the last short pass (a few pages:
      // there at once), then every file once more (one the index missed)
      const since = s.sinceFrom && !s.afterSinceDone ? s.sinceFrom : null;
      // (until the switch only the move wrote there)
      const before = s.finalAt ? { before: new Date(s.finalAt).toISOString() } : {};
      const page = await again(() => this.call("dst", "filesPage", { from: this.d.companyId, fromApp: p.name, fromFolder: p.fromFolder, name: this.there, cursor: s.filesCursor ?? null, onlyChanged: true, ...before, ...(since ? { since } : {}), limit: MOVE_JOB_LIMITS.filesPage }));
      if (isErr(page)) {
        if (!since) s.afterFailed = true;
        if (!since) warnings.push(`Files the old copy wrote in its last seconds may not be there: they are with the old copy in its trash for ${TRASH_DAYS} days.`);
        s.filesCursor = null;
      } else {
        this.files += Number(page.copied) || 0;
        s.filesCursor = page.cursor || null;
      }
      if (s.filesCursor) {
        this.save();
        return !(page as any).copied;
      }
      if (since) {
        s.afterSinceDone = true;
        this.save();
        return true;
      }
      s.afterStep = 3;
      s.filesCursor = null;
      this.save();
    }
    // What the old copy deleted since the prune (its files go on while it is
    // read-only) goes there too. Only with every file it wrote there: one it
    // renamed is under one of its names
    if (s.afterStep === 3) {
      if (s.afterFailed) warnings.push(FILES_GONE_WARNING);
      else if (s.finalAt && s.fin?.trashId && (await this.pruneAfter(new Date(s.finalAt).toISOString(), s.fin.trashId, warnings))) return true;
      s.afterStep = 4;
      s.filesCursor = null;
      this.save();
    }
    await this.companies().catch(() => {});
    const from = this.from;
    const to = this.to;
    const result = {
      moved: true,
      kind: "app",
      app: this.there,
      ...(p.as.name !== p.name ? { was: p.name } : {}),
      from: from?.slug ?? this.d.companyId,
      to: to?.slug ?? this.r.to_company,
      moves: p.moves,
      ...(p.stays.length ? { stays: p.stays } : {}),
      ...(p.after.length ? { after: p.after } : {}),
      ...(p.group?.pay ? { payments: Object.fromEntries(p.group.pay.accounts.map((x) => [x.mode, x.accountId])) } : {}),
      readOnlySeconds: s.fin?.readOnlySeconds ?? 0,
      ...(s.fin?.finalChecks ? { finalChecks: s.fin.finalChecks } : {}),
      ...(s.fin?.inFreeze ? { inFreeze: s.fin.inFreeze } : {}),
      ...(warnings.length ? { warnings } : {}),
      oldCopy: `In ${from?.slug ?? "the old company"}'s trash for ${TRASH_DAYS} days (trash id ${s.fin?.trashId}${s.fin?.documentsTrashId ? `, its documents ${s.fin.documentsTrashId}` : ""}): restoreFromTrash there brings the old copy back, turned off.`,
      note: `listApps in ${to?.slug ?? "the new company"} shows its addresses. Tell the founder in one line${p.stays.length ? ", with what stays" : ""}.`
    };
    // A cancel that came once it had switched: it moved, and says so
    if (([...this.d.sql.exec("SELECT cancel FROM app_move_job WHERE id = ?", this.r.id)][0] as any)?.cancel) warnings.push("The cancel came after it had switched: it moved.");
    if (from && to) await this.record(true, from, to);
    // Its old objects' marks back (in the trash), then it is done
    s.phase = "unmark";
    s.scan = 0;
    s.unmarkThen = { status: "done", extra: { result: JSON.stringify(result) } };
    this.save();
    return true;
  }

  /** A page of that; true while there are more. Whatever is in the way: a
   *  warning, never a file deleted that the old copy may still have had */
  private async pruneAfter(before: string, trashId: string, warnings: string[]): Promise<boolean> {
    const s = this.state;
    const page = await pruneAfterPage((step, a) => this.call("dst", step, a), (step, a) => this.call("src", step, a), { from: this.d.companyId, fromApp: this.params.name, name: this.there, before }, trashId, s.filesCursor ?? null);
    if (isErr(page)) {
      console.error("move job: files deleted meanwhile not looked up", page.error.slice(0, 200));
      warnings.push(FILES_GONE_WARNING);
      return false;
    }
    this.files += page.deleted;
    s.filesCursor = page.cursor;
    this.save();
    return !!s.filesCursor;
  }

  /** Each object's mark from before the job back (unmark), a batch at a
   *  time; then the job ends as it was to (done, half). Errors only noted:
   *  a mark left is what an import's replace asks about, nothing more. */
  private async unmark(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    const then = s.unmarkThen ?? { status: "done" as const, extra: {} };
    const list = this.batch("prior IS NOT NULL", s.scan || 0);
    if (list.length) {
      const gone = then.status === "done" ? s.fin?.trashId : undefined;
      await Promise.all(
        list.map(async (o) => {
          const r = await this.call("src", "outObject", { name: p.name, incarnation: this.r.incarnation, object: objOf(o), op: "unmark", prior: JSON.parse(o.prior), ...(gone ? { gone } : {}) });
          if (isErr(r)) console.error("move job: mark not put back", String(r.error).slice(0, 200));
        })
      );
      s.scan = Number(list[list.length - 1].rid);
      this.save();
      return true;
    }
    this.end(then.status, then.extra);
    return false;
  }

  private async record(ok: boolean, from: McpCompany, to: McpCompany) {
    const p = this.params;
    await recordMove(
      { env: this.d.env, state: { grant: { user_id: p.userId, client_name: p.client }, signedIn: p.signedIn ?? undefined } as any, from, to, name: p.name, ...(p.as.name !== p.name ? { as: p.as.name } : {}), dryRun: false },
      "app",
      ok,
      `app ${p.name}${p.as.name !== p.name ? ` (as ${p.as.name})` : ""}`
    ).catch((e: unknown) => console.error("move job: not recorded", String(e).slice(0, 200)));
  }

  // ----- thaw: writes work again (stopped, or cancelled) -----

  private async thaw(): Promise<boolean> {
    const s = this.state;
    const p = this.params;
    const sql = this.d.sql;
    const list = [...sql.exec("SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND frozen = 1 ORDER BY rowid LIMIT ?", this.r.id, this.room(1, MOVE_JOB_LIMITS.restBatch))] as any[];
    if (list.length) {
      await this.must("src", "outThawSome", { name: p.name, objects: list.map(objOf), last: false }, list.length);
      sql.exec(`UPDATE app_move_job_object SET frozen = 0 WHERE job = ? AND rowid IN (${list.map(() => "?").join(", ")})`, this.r.id, ...list.map((o) => o.rid));
      this.save();
      return true;
    }
    await this.must("src", "outThawSome", { name: p.name, objects: [], last: true });
    // On again later: what was checked read-only is checked once more (one
    // at rest keeps its mark until it is used)
    sql.exec("UPDATE app_move_job_object SET rest = 0, status = 'copied' WHERE job = ? AND rest = 2", this.r.id);
    sql.exec("UPDATE app_move_job_object SET status = 'copied' WHERE job = ? AND status = 'ok' AND rest = 0", this.r.id);
    s.restAt = 0;
    readOnlyClose(s, Date.now());
    s.freezing = null;
    s.frozenUntil = null;
    s.frozenAt = null;
    // A copy read-only now isn't one any more (a background one goes on)
    if (s.cur?.frozen) s.cur = null;
    s.redo = s.redoWhy = null;
    s.finalPasses = s.lates = 0;
    s.lapsed = false;
    s.gather = s.finalAgain = 0;
    // A cancel asked while it stopped: cancelled, not paused
    const asked = !!([...sql.exec("SELECT cancel FROM app_move_job WHERE id = ?", this.r.id)][0] as any)?.cancel;
    const then = asked ? "cancelled" : s.thawThen || "paused";
    // (Stopped: a later resume has all its freezes again)
    if (then !== "running") {
      s.freezeFails = 0;
      s.freezeAfter = null;
    }
    const from = s.thawFrom || "scan";
    if (then === "cancelled") {
      // The objects' marks as they were before it (an import later asks for replace as before)
      const marked = [...sql.exec("SELECT rowid AS rid, * FROM app_move_job_object WHERE job = ? AND prior IS NOT NULL ORDER BY rowid LIMIT ?", this.r.id, MOVE_JOB_LIMITS.batch)] as any[];
      if (marked.length) {
        await Promise.all(
          marked.map(async (o) => {
            const r = await this.call("src", "outObject", { name: p.name, incarnation: this.r.incarnation, object: objOf(o), op: "unmark", prior: JSON.parse(o.prior) });
            if (isErr(r)) console.error("move job: mark not put back", String(r.error).slice(0, 200));
          })
        );
        sql.exec(`UPDATE app_move_job_object SET prior = NULL WHERE job = ? AND rowid IN (${marked.map(() => "?").join(", ")})`, this.r.id, ...marked.map((o) => o.rid));
        this.save();
        return true;
      }
      // Its copy there goes (only the app of this job's incarnation, the
      // secrets it added); nothing to do when the company is gone
      // (Never once it switched or half did: the copy there is the live one)
      if ((s.began || s.beginning) && !s.targetGone && !s.fin && !s.unmarkThen) {
        if (s.began) await this.call("dst", "inUndoSwitch", { name: this.there, incarnation: p.targetIncarnation });
        const ab = await this.call("dst", "inAbort", { name: this.there, incarnation: p.targetIncarnation, secrets: s.added.secrets, files: true });
        if (isErr(ab)) throw new Error(ab.error);
      }
      s.phase = "prepare";
      s.thawThen = s.thawFrom = null;
      this.end("cancelled");
      await this.companies().catch(() => {});
      if (this.from && this.to) await this.record(false, this.from, this.to);
      return false;
    }
    // Paused (or on at once): it goes on where it was; from the freeze on,
    // from the background check (what was written since is found again)
    if (["prepare", "files", "objects", "scan", "delta", "prune", "rest"].includes(from)) {
      s.phase = from;
      // In the short pass: it begins again (a new end, a new count's
      // boundary), so what was written while it stood still is in it
      if (from === "delta" && s.filesSince) s.filesCursor = null;
    }
    else {
      s.phase = "scan";
      s.cur = null;
      s.round = Math.max(s.round, MOVE_JOB_LIMITS.rounds - 1);
      // (many objects: what was written is copied once more while the app
      // runs, so those not in use can be put at rest again: toRest)
      if (this.many()) {
        s.round = MOVE_JOB_LIMITS.rounds - 2;
        s.lastDirty = Number.MAX_SAFE_INTEGER;
      }
    }
    // (Stopped in the background check itself: on from where it was, so a
    // resume converges; nothing is read-only then. From the freeze on: all again)
    if (s.phase === "scan" && from !== "scan") s.scan = 0;
    s.thawThen = s.thawFrom = null;
    if (then === "running") {
      this.save();
      // After a freeze that found it busy: on after the wait (tooBusy)
      if (s.freezeAfter && s.freezeAfter > Date.now()) {
        this.yieldAt = s.freezeAfter;
        return false;
      }
      return true;
    }
    this.end("paused");
    return false;
  }
}
