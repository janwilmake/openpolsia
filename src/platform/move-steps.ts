// One company's half of a move (the move tool, mcp-move.ts): the steps the
// worker calls on each company DO (CompanyDO.moveStep), here apart so the
// checks run them on fake companies (scripts/company-move-test.ts).
import type { Env } from "./types";
import type { CompanyApps } from "../capabilities/hosting/apps";
import { repoMoveSource, copyRepoFrom, repoMoveDone, dropRepoCopy, repoRefs, type RepoCtx } from "../capabilities/git/repos";
import { appFilesSize, cleanupFiles, cleanupPrefix, copyAppFilesPage } from "../capabilities/files/files";

export interface MoveStepDeps {
  apps: CompanyApps;
  env: Env;
  /** This company's id */
  companyId: string;
  repoCtx: () => Promise<RepoCtx>;
}

/** Runs one step; `changed` says whether it changed what the company shows
 *  (apps, repos), for the DO to refresh its dashboards. */
export async function runMoveStep(d: MoveStepDeps, step: string, a: Record<string, any>): Promise<{ out: unknown; changed: boolean }> {
  const apps = d.apps;
  const s = (v: unknown) => String(v ?? "");
  const objectOf = (o: any) => ({ env: o?.env === "preview" ? ("preview" as const) : ("production" as const), cls: s(o?.cls), name: s(o?.name) });
  // The app's name and folder where it goes (app-move.ts MoveAs); a worker
  // from before it says nothing (during a deploy): the same as here
  const as = { name: s(a.as?.name || a.name), folder: s(a.as?.folder), tag: s(a.as?.tag || "0") };
  const read = (out: unknown) => ({ out, changed: false });
  const wrote = (out: unknown) => ({ out, changed: true });
  switch (step) {
    // An app leaves (app-move.ts MoveOut)
    case "outPlan":
      return read(apps.moveOut.plan(s(a.name)));
    case "outRows":
      return read(apps.moveOut.rowsPage(s(a.name), s(a.incarnation), Array.isArray(a.cursor) ? [Number(a.cursor[0]) || 0, Number(a.cursor[1]) || 0] : null, as));
    case "outSecrets":
      return read(await apps.moveOut.secrets((Array.isArray(a.names) ? a.names : []).map(s), s(a.to), s(a.name), as.name));
    case "outHold":
      return read(apps.moveOut.hold(s(a.name), s(a.incarnation), s(a.fingerprint)));
    case "outFreeze":
      return read(await apps.moveOut.freeze(s(a.name), s(a.incarnation), s(a.fingerprint)));
    case "outUnfreeze":
      await apps.moveOut.unfreeze(s(a.name));
      return read({ ok: true });
    case "outObject":
      return read(await apps.moveOut.objectOp(s(a.name), s(a.incarnation), objectOf(a.object), a.op === "counts" ? "counts" : "export", a.cursor ?? null));
    case "outFinish":
      return wrote(await apps.moveOut.finish(s(a.name), s(a.incarnation), { slug: s(a.toSlug), name: s(a.toName) }, Number(a.signupsAfter) || 0, s(a.fingerprint), a.renamed === true ? as : undefined));
    // An app comes in (app-move.ts MoveIn)
    case "inCheck":
      return read(await apps.moveIn.check(a.plan, Array.isArray(a.sealed) ? a.sealed : [], a.renamed === true));
    case "inBegin":
      return wrote(await apps.moveIn.begin(a.app, s(a.incarnation)));
    case "inRows":
      return read(apps.moveIn.rows(s(a.name), s(a.text), a.late === true));
    case "inSecrets":
      return read(await apps.moveIn.secrets(Array.isArray(a.sealed) ? a.sealed : [], s(a.name)));
    case "inObject":
      return read(await apps.moveIn.objectOp(s(a.name), objectOf(a.object), a.body && typeof a.body === "object" ? a.body : {}));
    case "inAlarm":
      return read(await apps.moveIn.alarm(s(a.name), objectOf(a.object), Number(a.at)));
    case "inEnable":
      return wrote(
        await apps.moveIn.enable(
          s(a.name),
          a.off === true,
          (Array.isArray(a.alarms) ? a.alarms : []).map((x: any) => ({ ...objectOf(x), at: Number(x?.at) })).filter((x: { at: number }) => Number.isFinite(x.at)),
          { company: s(a.from), app: s(a.fromApp), incarnation: s(a.source) }
        )
      );
    case "inDone":
      return wrote(apps.moveIn.done(s(a.name)));
    // Whether an app is still here (MoveIn.waits, asked by the company it went to)
    case "outHas":
      return read({ here: apps.moveOut.has(s(a.name), s(a.incarnation)) });
    case "inAbort": {
      const out = apps.moveIn.abort(s(a.name), {
        incarnation: a.incarnation ? s(a.incarnation) : undefined,
        documents: Array.isArray(a.documents) ? a.documents.map(s) : [],
        secrets: Array.isArray(a.secrets) ? a.secrets.map(s) : []
      });
      // The files copied so far go too (queued: the cron finishes it)
      if (a.files && out.removed) await cleanupFiles(d.env, cleanupPrefix(d.companyId, s(a.name)));
      return wrote(out);
    }
    // The app's files (R2): its size, one page copied here from the old company (there it is fromApp)
    case "filesSize":
      return read(await appFilesSize(d.env, d.companyId, s(a.name)));
    case "filesPage":
      return read(await copyAppFilesPage(d.env, { from: s(a.from), fromApp: s(a.fromApp || a.name), to: d.companyId, app: s(a.name), cursor: a.cursor ? s(a.cursor) : null, onlyChanged: a.onlyChanged === true }));
    // The apps here and what they serve (a domain's move checks its target app)
    case "appsState":
      return read(apps.moveTargets((Array.isArray(a.names) ? a.names : []).map(s)));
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
    case "repoDrop":
      return wrote(await dropRepoCopy(await d.repoCtx(), s(a.name)));
    default:
      return read({ error: `Unknown move step ${step.slice(0, 40)}.` });
  }
}
