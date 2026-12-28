// One company's half of a move (the move tool, mcp-move.ts): the steps the
// worker calls on each company DO (CompanyDO.moveStep), here apart so the
// checks run them on fake companies (scripts/company-move-test.ts).
import type { Env } from "./types";
import type { CompanyApps } from "../capabilities/hosting/apps";
import { repoMoveSource, copyRepoFrom, repoMoveDone, dropRepoCopy, repoRefs, reposToEu, type RepoCtx } from "../capabilities/git/repos";
import { appFilesSize, cleanupFiles, cleanupPrefix } from "../capabilities/files/files";
import { copyAppFilesPage } from "../capabilities/files/files-cron";
import { CompanyTrash } from "./trash";
import { copyCompanyFilesPage, copyDocFilesPage, filesPrefix, trashFolder } from "../capabilities/files/doc-files";
import { companyLeft, companySecretsIn, companySecretsOut, docsIn, docsOut, moveInState, saveMoveIn, type MovedDoc } from "./company-move-steps";
import { MoveInSteps, MoveOutSteps, moveUsageReport } from "../capabilities/hosting/app-move-steps";
import { copyBeat } from "../capabilities/hosting/app-move-copy";
import { REPLY_COPY_SQL } from "../capabilities/email/mail";
import { controlMoveJob, freezeSome, restedSome, settleSome, intoError, keepCopy, moveGroupStatus, moveJobStatus, objectWatch, pruneFilesPage, restartCopy, signupsMax, startMoveJob, startMoveJobs, thawSome, undoSwitch } from "../capabilities/hosting/app-move-job";

export interface MoveStepDeps {
  apps: CompanyApps;
  env: Env;
  /** This company's id */
  companyId: string;
  repoCtx: () => Promise<RepoCtx>;
  /** The company's own database (a domain's move: its reply copies) */
  sql?: any;
}

/** Runs one step; `changed` says whether it changed what the company shows
 *  (apps, repos), for the DO to refresh its dashboards. */
export async function runMoveStep(d: MoveStepDeps, step: string, a: Record<string, any>): Promise<{ out: unknown; changed: boolean }> {
  try {
    return await moveStepOf(d, step, a);
  } finally {
    // What the step's object operations used (app-move-steps.ts quietAfter)
    await moveUsageReport(d.apps.moveOut.p);
  }
}

async function moveStepOf(d: MoveStepDeps, step: string, a: Record<string, any>): Promise<{ out: unknown; changed: boolean }> {
  const apps = d.apps;
  // Each company's own steps (app-move-steps.ts)
  const out = new MoveOutSteps(apps.moveOut);
  const inn = new MoveInSteps(apps.moveIn);
  // A background move's steps here name its copy: never another app of the name
  const into = intoError(apps.moveIn, step, a);
  if (into) return { out: into, changed: false };
  const s = (v: unknown) => String(v ?? "");
  // Whose move a step is (moveFrom: the old company, moveFromApp, moveJob:
  // a background move's id), and a step for a copy coming in here: its
  // move is alive (copyState in app-move-copy.ts; a silent one is replaced by the next)
  const from = a.moveFrom ? { from: s(a.moveFrom), ...(a.moveFromApp ? { fromApp: s(a.moveFromApp) } : {}), ...(a.moveJob ? { job: s(a.moveJob) } : {}) } : {};
  if (typeof a.into === "string" || COPY_STEPS.has(step)) copyBeat(apps.moveIn.p, s(a.name), { ...(typeof a.into === "string" ? { incarnation: a.into } : {}), ...from });
  const objectOf = (o: any) => ({ env: o?.env === "preview" ? ("preview" as const) : ("production" as const), cls: s(o?.cls), name: s(o?.name) });
  const objectsOf = (v: unknown) => (Array.isArray(v) ? v.slice(0, 200).map(objectOf) : []);

  // The app's name and folder where it goes (app-move.ts MoveAs); a worker
  // from before it says nothing (during a deploy): the same as here
  const as = { name: s(a.as?.name || a.name), folder: s(a.as?.folder), tag: s(a.as?.tag || "0") };
  const read = (out: unknown) => ({ out, changed: false });
  const wrote = (out: unknown) => ({ out, changed: true });
  switch (step) {
    // An app leaves (app-move.ts MoveOut)
    case "outPlan":
      return read(await out.plan(s(a.name)));
    case "outRows":
      return read(out.rowsPage(s(a.name), s(a.incarnation), Array.isArray(a.cursor) ? [Number(a.cursor[0]) || 0, Number(a.cursor[1]) || 0] : null, as));
    case "outSecrets":
      return read(await out.secrets((Array.isArray(a.names) ? a.names : []).map(s), s(a.to), s(a.name), as.name));
    case "outHold":
      return read(await out.hold(s(a.name), s(a.incarnation), s(a.fingerprint)));
    case "outFreeze":
      return read(await out.freeze(s(a.name), s(a.incarnation), s(a.fingerprint)));
    case "outUnfreeze":
      await apps.moveOut.unfreeze(s(a.name));
      return read({ ok: true });
    case "outObject":
      // A background move's: its alarm, its write watch (app-move-job.ts)
      if (a.op === "alarm" || a.op === "watch" || a.op === "written" || a.op === "unmark")
        return read(await objectWatch(apps.moveOut, s(a.name), s(a.incarnation), objectOf(a.object), a.op, s(a.cursor), { prior: a.prior ?? null, ...(a.schema ? { schema: s(a.schema) } : {}), ...(a.gone ? { gone: s(a.gone) } : {}) }));
      return read(await out.objectOp(s(a.name), s(a.incarnation), objectOf(a.object), a.op === "counts" ? "counts" : "export", a.cursor ?? null));
    case "outFinish":
      return wrote(
        await out.finish(s(a.name), s(a.incarnation), { slug: s(a.toSlug), name: s(a.toName) }, Number(a.signupsAfter) || 0, s(a.fingerprint), a.renamed === true ? as : undefined, a.frozenAlready === true)
      );
    case "outReady":
      return read(await out.refusal(s(a.name), s(a.incarnation), s(a.fingerprint)));
    // A group of background moves: all their old copies, or none
    case "outFinishAll":
      return wrote(
        await out.finishAll(
          (Array.isArray(a.apps) ? a.apps : []).map((x: any) => ({ name: s(x.name), incarnation: s(x.incarnation), to: { slug: s(x.toSlug), name: s(x.toName) }, signupsAfter: Number(x.signupsAfter) || 0, fingerprint: s(x.fingerprint) })),
          a.rest === true
        )
      );
    // A half moved app's old copy, turned off (the founder may turn it on or delete it)
    case "outOff": {
      if (!apps.moveOut.has(s(a.name), s(a.incarnation))) return read({ error: `${s(a.name)} isn't here.` });
      const r = apps.setDisabled(s(a.name), true, s(a.reason));
      if (!("error" in r)) apps.moveOut.p.sql.exec("UPDATE app SET disabled_by = 'founder' WHERE name = ?", s(a.name));
      return wrote(r);
    }
    // Whether a background move may start (also asked for its dry run)
    case "jobCheck": {
      const plan = await out.plan(s(a.name));
      return read("error" in plan ? plan : { error: (await jobRefusal(apps, plan.name, plan.objects.length)) ?? undefined });
    }
    // A background move (app-move-job.ts): its freeze in batches, and the job itself
    case "outFreezeSome":
      return read(await freezeSome(apps.moveOut, s(a.name), s(a.incarnation), objectsOf(a.objects), Math.min(Math.max(Number(a.ms) || 0, 1000), 15 * 60_000), Array.isArray(a.rest) ? a.rest.map(s) : undefined));
    case "outSettleSome":
      return read(await settleSome(apps.moveOut, s(a.name), s(a.incarnation), (Array.isArray(a.objects) ? a.objects : []).map((x: any) => ({ ...objectOf(x), epoch: s(x?.epoch), schema: s(x?.schema) }))));
    case "outRested":
      return read(await restedSome(apps.moveOut, s(a.name), s(a.incarnation), objectsOf(a.objects), (Array.isArray(a.rest) ? a.rest : []).map(s), a.writing === true));
    case "outThawSome":
      return read(await thawSome(apps.moveOut, s(a.name), objectsOf(a.objects), a.last === true));
    // A background move (app-move-job.ts) starts, goes on or stops: then the alarm runs its steps
    // (jobStartAll: several that switch together with the company's own Stripe account, all started or none)
    case "jobStart":
    case "jobStartAll": {
      const jobs = [];
      for (const x of step === "jobStart" ? [a] : (a.apps as Record<string, any>[])) {
        const plan = await out.plan(s(x.name));
        if ("error" in plan) return read(plan);
        if (plan.incarnation !== s(x.incarnation)) return read({ error: `${s(x.name)} changed meanwhile: try again.` });
        const why = await jobRefusal(apps, plan.name, plan.objects.length);
        if (why) return read({ error: why });
        jobs.push({ name: plan.name, incarnation: plan.incarnation, to: s(a.to), params: x.params, objects: plan.objects, files: Number(x.files) || 0 });
      }
      apps.moveOut.jobs = true;
      const held = (n: string) => apps.moveOut.isMoving(n);
      const started = step === "jobStart" ? startMoveJob(apps.moveOut.p.sql, jobs[0], held) : startMoveJobs(apps.moveOut.p.sql, jobs, held, a.pay);
      apps.moveOut.p.wake?.();
      return wrote(started);
    }
    case "jobGroup":
      return read(moveGroupStatus(apps.moveOut.p.sql, a.group ? s(a.group) : undefined));
    case "jobStatus":
      return read(moveJobStatus(apps.moveOut.p.sql, { job: a.job ? s(a.job) : undefined, name: s(a.name) }));
    case "jobResume":
    case "jobCancel": {
      const done = controlMoveJob(apps.moveOut.p.sql, s(a.job), step === "jobResume" ? "resume" : "cancel", { withDomains: a.withDomains === true });
      apps.moveOut.p.wake?.();
      return wrote(done);
    }
    // An app comes in (app-move.ts MoveIn)
    case "inCheck":
      return read(await inn.check(a.plan, Array.isArray(a.sealed) ? a.sealed : [], a.renamed === true));
    case "inBegin":
      return wrote(await inn.begin(a.app, s(a.incarnation), a.moveFrom ? { company: s(a.moveFrom), app: a.moveFromApp ? s(a.moveFromApp) : undefined, job: a.moveJob ? s(a.moveJob) : undefined } : {}));
    case "inRows":
      return read(inn.rows(s(a.name), s(a.text), a.late === true));
    case "inSecrets":
      return read(await inn.secrets(Array.isArray(a.sealed) ? a.sealed : [], s(a.name)));
    case "inObject":
      return read(await inn.objectOp(s(a.name), objectOf(a.object), a.body && typeof a.body === "object" ? a.body : {}));
    case "inAlarm":
      return read(await inn.alarm(s(a.name), objectOf(a.object), Number(a.at)));
    // (none any more: a step of its own, a version from before it would set one)
    case "inAlarmOff":
      return read(await inn.alarm(s(a.name), objectOf(a.object), null));
    case "inEnable":
      return wrote(
        await inn.enable(
          s(a.name),
          a.off === true,
          (Array.isArray(a.alarms) ? a.alarms : []).map((x: any) => ({ ...objectOf(x), at: Number(x?.at) })).filter((x: { at: number }) => Number.isFinite(x.at)),
          { company: s(a.from), app: s(a.fromApp), incarnation: s(a.source) },
          a.restarted === true
        )
      );
    case "inKeep":
      return read(keepCopy(apps.moveIn, s(a.name), s(a.incarnation)));
    case "inRestart":
      return read(await restartCopy(apps.moveIn, s(a.name), objectsOf(a.objects)));
    case "inUndoSwitch":
      return wrote(undoSwitch(apps.moveIn, s(a.name), s(a.incarnation), a.tail && typeof a.tail === "object" ? { lo: Number(a.tail.lo) || 0, ...(a.tail.hi !== undefined ? { hi: Number(a.tail.hi) || 0 } : {}) } : null));
    case "inSignupsMax":
      return read(signupsMax(apps.moveIn, s(a.name)));
    // Files its old copy deleted meanwhile, deleted here too (a page)
    case "filesPrune":
      // Only for a background move's own copy (deletes files): never without into
      if (typeof a.into !== "string") return read({ error: "filesPrune is for a background move's copy (into)." });
      return read(await pruneFilesPage(d.env, { from: s(a.from), fromApp: s(a.fromApp), to: d.companyId, app: s(a.name), cursor: a.cursor ? s(a.cursor) : null, limit: Math.min(Math.max(Number(a.limit) || 25, 1), 100) }));
    // The same after the switch, where the new copy has files of its own. (A
    // step of its own: a version from before it refuses, and deletes nothing)
    case "filesGone":
      if (typeof a.into !== "string" || typeof a.before !== "string" || !a.before) return read({ error: "filesGone is for a move's copy after its switch (into, before)." });
      return read(await pruneFilesPage(d.env, { from: s(a.from), fromApp: s(a.fromApp), to: d.companyId, app: s(a.name), cursor: a.cursor ? s(a.cursor) : null, limit: 100, before: a.before, ...(Array.isArray(a.keys) ? { keys: a.keys.map(s) } : {}) }));
    // The old copy, in the trash since the switch: all of it still there
    case "outWhole":
      return read({ whole: new CompanyTrash(apps.moveOut.p.sql, {}).whole(s(a.trashId)) });
    case "inDone":
      return wrote(apps.moveIn.done(s(a.name)));
    // Whether an app is still here (MoveIn.waits, asked by the company it went to)
    case "outHas":
      return read({ here: apps.moveOut.has(s(a.name), s(a.incarnation)) });
    case "inAbort": {
      const folder = inn.p.app(s(a.name))?.folder;
      const out = inn.abort(s(a.name), {
        incarnation: a.incarnation ? s(a.incarnation) : undefined,
        documents: Array.isArray(a.documents) ? a.documents.map(s) : [],
        secrets: Array.isArray(a.secrets) ? a.secrets.map(s) : []
      });
      // The files copied so far go too (queued: the cron finishes it)
      if (a.files && out.removed) await cleanupFiles(d.env, cleanupPrefix(d.companyId, s(a.name)));
      // ... and its folder's images, fonts, PDFs and audio (the folder had
      // none: inCheck), into the trash: one uploaded there meanwhile isn't lost
      if (a.files && out.removed && folder)
        await trashFolder({ sql: apps.moveIn.p.sql, env: d.env, companyId: d.companyId }, folder, { by: "move", name: `${folder}/ (files of a move that stopped)`, ids: [] }).catch((e) => console.error("move abort: doc files not trashed", String(e).slice(0, 200)));
      return wrote(out);
    }
    // The app's files (R2): its size, one page copied here from the old company (there it is fromApp)
    case "filesSize":
      return read(await appFilesSize(d.env, d.companyId, s(a.name), typeof a.before === "string" && a.before ? a.before : undefined));
    // (then the folder's images, fonts, PDFs and audio: company files at
    // their paths, doc-files.ts; a cursor "docs:..." pages those)
    case "filesPage": {
      const cursor = a.cursor ? s(a.cursor) : null;
      const limit = Number(a.limit) > 0 ? { limit: Number(a.limit) } : {};
      const whose = typeof a.before === "string" && a.before ? { before: a.before } : {};
      if (!cursor?.startsWith("docs:")) {
        const since = typeof a.since === "string" && a.since ? { since: a.since, ...(typeof a.until === "string" && a.until ? { until: a.until } : {}) } : {};
        const r = await copyAppFilesPage(d.env, { from: s(a.from), fromApp: s(a.fromApp || a.name), to: d.companyId, app: s(a.name), cursor, onlyChanged: a.onlyChanged === true, ...whose, ...limit, ...since });
        return read(r.cursor ? r : { ...r, cursor: "docs:" });
      }
      const folder = inn.p.app(s(a.name))?.folder || `apps/${s(a.name)}`;
      const r = await copyDocFilesPage(d.env, {
        from: s(a.from),
        fromFolder: a.fromFolder ? s(a.fromFolder) : `apps/${s(a.fromApp || a.name)}`,
        to: d.companyId,
        folder,
        cursor: cursor.slice(5) || null,
        ...whose,
        ...limit
      });
      return read({ ...r, cursor: r.cursor ? "docs:" + r.cursor : null });
    }
    // The apps here and what they serve (a domain's move checks its target app)
    case "appsState":
      return read(apps.moveTargets((Array.isArray(a.names) ? a.names : []).map(s)));
    // A domain's email moved (mail-move.ts): its addresses' reply copies
    // (setupEmail replyCopy) listed here, added there, then dropped here
    case "mailReplyCopy":
      return read(mailReplyCopyStep(d.sql, a));
    // The apps here that answer calls (a phone's move points its numbers at one)
    case "phoneApps":
      return read(apps.phoneApps());
    // Payments (stripe-move.ts): the apps here that ask for "stripe", and
    // those that link to Stripe's payment pages; the company's Stripe
    // account of those modes went (its keys here go) or came (the moved
    // app's keys and signing secret made now, before Stripe's next event)
    case "stripeApps":
      return read({ apps: apps.stripeApps().map((x) => x.app), links: apps.paymentLinkApps() });
    case "stripeMoved": {
      const modes = (Array.isArray(a.modes) ? a.modes : []).filter((m: unknown): m is "test" | "live" => m === "test" || m === "live");
      if (a.gone === true) return read({ forgotten: await apps.stripe.forgetModes(modes) });
      apps.stripe.fresh();
      const errors: string[] = [];
      const own = apps.stripeApps().find((x) => x.app === s(a.name));
      if (own) {
        const settings = { webhook: own.webhook, events: own.events };
        for (const [env, mode, on] of [["production", "live", own.production], ["preview", "test", own.preview]] as const) {
          if (!on || !modes.includes(mode)) continue;
          const r = await apps.stripe.ensureApp(own.app, env, settings);
          if (r.error) errors.push(`${env}: ${r.error}`);
        }
      }
      return read({ ok: true, errors });
    }
    // A whole company (company-move-steps.ts; mcp-move-company.ts): what
    // is left in the old one (with its stored files, counted), its
    // documents and company secrets, its files; how far a move into this one got
    case "companyLeft": {
      const left = companyLeft(apps.moveOut.p.sql);
      let files = 0;
      let fileBytes = 0;
      let cursor: string | undefined;
      let more = false;
      for (let i = 0; d.env.FILES && i < 20; i++) {
        const l = await d.env.FILES.list({ prefix: filesPrefix(d.companyId), limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const o of l.objects) {
          files++;
          fileBytes += o.size;
        }
        more = l.truncated;
        if (!l.truncated) break;
        cursor = (l as { cursor?: string }).cursor;
      }
      return read({ ...left, files, fileBytes, ...(more ? { filesMore: true } : {}) });
    }
    case "docsOut":
      return read(docsOut(apps.moveOut.p.sql, a.cursor ? s(a.cursor) : null));
    case "docsIn": {
      const r = docsIn(apps.moveIn.p.sql, (Array.isArray(a.docs) ? a.docs : []) as MovedDoc[]);
      saveMoveIn(apps.moveIn.p.sql, s(a.from), { docsCursor: a.cursor ? s(a.cursor) : null, docsDone: !a.cursor });
      return wrote(r);
    }
    case "companySecretsOut": {
      const secret = apps.moveOut.p.authSecret();
      if (!secret) return read({ error: "Secrets aren't available right now." });
      return read(await companySecretsOut(apps.moveOut.p.sql, secret, d.companyId, s(a.to)));
    }
    case "companySecretsIn": {
      const secret = apps.moveIn.p.authSecret();
      if (!secret) return read({ error: "Secrets aren't available right now." });
      return wrote(await companySecretsIn(apps.moveIn.p.sql, secret, d.companyId, Array.isArray(a.sealed) ? a.sealed : []));
    }
    case "companyFilesPage": {
      const r = await copyCompanyFilesPage(d.env, { from: s(a.from), to: d.companyId, cursor: a.cursor ? s(a.cursor) : null, ...(Number(a.limit) > 0 ? { limit: Number(a.limit) } : {}) });
      saveMoveIn(apps.moveIn.p.sql, s(a.from), { filesCursor: r.cursor, filesDone: !r.cursor });
      return read(r);
    }
    case "companyMoveIn":
      return read(a.restart === true ? saveMoveIn(apps.moveIn.p.sql, s(a.from), { restart: true }) : moveInState(apps.moveIn.p.sql, s(a.from)));
    // A repo (repos.ts)
    case "repoSource":
      return read(await repoMoveSource(await d.repoCtx(), s(a.name)));
    case "repoCopy":
      return wrote(await copyRepoFrom(await d.repoCtx(), { name: s(a.name), folder: s(a.folder), public: a.public === true, empty: a.empty === true, remote: s(a.remote), secret: s(a.secret), docsCommit: s(a.docsCommit) }));
    case "repoDone":
      return wrote(
        await repoMoveDone(await d.repoCtx(), {
          name: s(a.name),
          tokenId: s(a.tokenId),
          artifactName: s(a.artifactName),
          trash: a.trash === true,
          ...(a.refs && typeof a.refs === "object" ? { refs: a.refs as Record<string, string>, remote: s(a.remote), secret: s(a.secret) } : {})
        })
      );
    // Its branches and tags: whether a repo of the name in the target is this one already
    case "repoRefs":
      return read(await repoRefs(await d.repoCtx(), s(a.name)));
    // An EU company's repos from before the EU storage (repo-eu.ts)
    case "reposToEu": {
      const r = await reposToEu(await d.repoCtx());
      return { out: r, changed: r.done.some((x) => "copied" in x) };
    }
    case "repoDrop":
      return wrote(await dropRepoCopy(await d.repoCtx(), s(a.name)));
    default:
      return read({ error: `Unknown move step ${step.slice(0, 40)}.` });
  }
}

/** A domain's email moved (mail-move.ts): its addresses' reply copies
 *  (setupEmail replyCopy, in this company's own database) listed (op
 *  list), added (add) or dropped (drop), only addresses on that domain. */
export function mailReplyCopyStep(sql: any, a: Record<string, any>): { addresses: string[] } | { error: string } {
  if (!sql) return { error: "This company's database isn't reachable here." };
  const domain = String(a.domain ?? "").toLowerCase();
  if (!/^[a-z0-9.-]{3,253}$/.test(domain)) return { error: "domain: the email domain" };
  const on = (x: string) => x.endsWith("@" + domain);
  if (a.op === "list") {
    sql.exec(REPLY_COPY_SQL);
    const rows = [...sql.exec("SELECT address FROM mail_reply_copy WHERE substr(address, -length(?) - 1) = '@' || ? ORDER BY address LIMIT 200", domain, domain)] as { address: string }[];
    return { addresses: rows.map((r) => r.address) };
  }
  if (a.op !== "add" && a.op !== "drop") return { error: "op: list, add or drop" };
  const list = (Array.isArray(a.addresses) ? a.addresses : []).map((x: unknown) => String(x ?? "").toLowerCase()).filter(on).slice(0, 200);
  sql.exec(REPLY_COPY_SQL);
  for (const x of list) {
    if (a.op === "add") sql.exec("INSERT INTO mail_reply_copy (address, at) VALUES (?, ?) ON CONFLICT(address) DO NOTHING", x, new Date().toISOString());
    else sql.exec("DELETE FROM mail_reply_copy WHERE address = ?", x);
  }
  return { addresses: list };
}

/** The target's steps of a move in one call that write to its copy there
 *  (a background move's name it: into) */
const COPY_STEPS = new Set(["inRows", "inSecrets", "inObject", "inAlarm", "inEnable", "filesPage"]);

/** Why a background move of the app can't start here now, or null: an
 *  import into it runs (its data would change past the move's marks), or
 *  the company is on the free plan (its objects besides the main one are
 *  read-only there: their copies' checks would never pass). */
async function jobRefusal(apps: CompanyApps, name: string, objects: number): Promise<string | null> {
  if ((apps as any).doImportBusy?.has(name)) return `An import into ${name} is running: move it once that is done.`;
  try {
    if ([...apps.moveOut.p.sql.exec("SELECT 1 FROM app_import_job WHERE app = ? AND status IN ('running', 'paused') LIMIT 1", name)].length)
      return `A bulk import into ${name} is running or stopped half-way (importAppData): finish or cancel it first, then move.`;
  } catch {}
  if (objects > 1 && (await apps.tier()) !== "paid") return `${name}'s Durable Objects besides its main one are read-only without a saved card, so they can't be copied in the background. Add the card with a monthly top-up or auto-recharge first (whoami autoCharge says how), then move.`;
  return null;
}
