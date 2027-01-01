import { pricingV3BillingOn } from "./pricing";
import { COMPANY_PAID_SQL } from "./plan";
import { forgetSwitch } from "./subprocessors";
import { forgetOutsideEu } from "./outside-eu";
import { forgetDpaWaits } from "./dpa-waits";
import { companyCap, usdOf, walletNumbers } from "../capabilities/payments/wallet";
import { payerOf, payersReady } from "../capabilities/payments/payer-of";
import { payerLinks, payerPageUrl, payerWalletEmpty } from "../capabilities/payments/payer";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types";
import { firstHere } from "./fresh-server";
import type { DeleteFacts } from "./delete-facts";
import { late } from "../late";
import type { AccountsGone } from "../capabilities/social/account-cards";
import { TRASH_SQL, listTrash, type CompanyTrash } from "./trash";
import { ensureLog } from "./company-log-table";
import type { PassMaterial, passWrite } from "./context-pass";

import {
  visitorHash,
  ensureAnalytics,
  pruneAnalytics,
  hitFrom,
  AnalyticsBuffer,
  MAX_HITS_PER_BATCH,
  analyticsTotals,
  clearAnalytics,
  trafficDays,
  trafficKeptFrom
} from "../capabilities/analytics/analytics";
import { CARD_PEOPLE_COLUMNS, CARD_TABLE_SQL, asPlatform, createCard, markDecidedBy, withProposer, resetInterruptedActionCards, tellOutreachCards, cardActionOf, POST_UPLOAD_SQL, nextScheduledPostAt, nextUploadAt, postDueScheduled, stepUploads, type SiteRef } from "./cards";
import { MAIL_RECORD_SQL, addReplyCounts, clearMailRecord, copyMailRecord, mailCopyAt, mailRecordOf, recordEvent, recordReplied, recordUnsubscribed } from "../capabilities/email/mail-record";
import { sendPlatformEmail, ownDomainAddress, addressIn, MAIL_QUOTA_TABLE_SQL } from "../capabilities/email/mail";
import { companyBrand, linkSite } from "./brand";
import { reserveDailyCap, reserveDailyLimit } from "./caps";
import { usd, type CloudAnswer, type UsageStatus } from "./usage";
import { walletCheck } from "../capabilities/payments/wallet-stripe";
import { CompanyApps, ensureAppTables, validAppName, MAIN_APP, type AppsWithModels, type ServedInfo } from "../capabilities/hosting/apps";
import type { BuiltCode } from "../capabilities/hosting/app-copies";
import type { NearRecord, NearUnchanged } from "../capabilities/hosting/app-region";
import { missingRecord, type AppEnv, type AppRecord, type EdgeReport, type ReportAnswer, type HostSpec, type SandboxCode } from "../capabilities/hosting/app-serve";
import { alarmWithCrons, earlierAlarm, CRON_LIMITS } from "../capabilities/hosting/app-crons";
import type { CronReport } from "../capabilities/hosting/app-cron-runner";
import type { AppAuthInfo } from "../capabilities/hosting/app-auth";
import type { AppCompanyAnswer, AppCompanyCreds } from "../capabilities/hosting/app-company";
import type { DoorAnswer, DoorArgs, DoorOp } from "../capabilities/computer/computer-work";
import type { ImportClaim } from "../capabilities/hosting/app-import-runner";
import type { R2Report } from "../capabilities/hosting/import-jobs";
import { submitIndexNow } from "../capabilities/hosting/app-seo";

/** Emails about scheduled posts that didn't go out, per company and UTC day */
const SOCIAL_EMAILS_PER_DAY = 3;
/** The alarm runs its upkeep at least this often while a company has apps. */
const UPKEEP_MS = 24 * 3600_000;
/** Scheduled posts are tried again this long after a run that failed as a whole. */
const POSTS_RETRY_MS = 5 * 60_000;
/** How often counted visits are copied to D1 for /dashboard (syncTraffic): fresh enough for a monthly number, two writes per company at most */
const TRAFFIC_SYNC_MS = 5 * 60_000;
import { WINDOW_MS, WritePace } from "./write-pace";
import { REPO_TABLE_SQL, REPO_COLUMN_MIGRATIONS, REPO_PROXY_TOKEN_TABLE_SQL } from "../capabilities/git/repo-tables";
import type { RepoCtx } from "../capabilities/git/repos";
import type { SourceView } from "../capabilities/hosting/app-provenance";
import { indexedApps, indexedDocuments, indexedRepos, indexedSite, repoIndexKey, writeRepoIndex } from "../capabilities/git/repo-index";
import { SECRET_TABLE_SQL, SECRET_COLUMN_MIGRATIONS, listSecrets, cancelOpenLinks, closeSecretRequests, accountSecretsChanged, noOpenLink, openLinksWaiting, parseLevel, setAccountSecretsFor } from "./secrets";
import type { SecretsCardView } from "./pages/account-pages";
import type { postSeenOf } from "../capabilities/social/post-approval";
import type { ColleaguePost } from "../capabilities/social/social-team";
import { NET_LOG_TABLE_SQL, DOC_REV_SQL, recentNetLog } from "./doc-store";
import { cleanupFiles, cleanupPrefix } from "../capabilities/files/files";
import { FileIndexObject, type FileIndexOp } from "../capabilities/files/file-index";
import type { McpCaller, McpCallAnswer, McpDeps, McpToolDef } from "../mcp/mcp-tools";
import { mcpNote } from "../mcp/mcp-note";
import { chatNote } from "./chat-note";
import type { UploadAnswer, UploadRequest } from "../mcp/mcp-upload";
import type { AppUploadUrl, DoneAnswer, SignAnswer } from "../mcp/mcp-upload-large";
import type { SecretSaveAnswer } from "../mcp/mcp-secret";
import type { FounderCardAnswer, FounderCardDeps, FounderCardInput } from "./founder-cards";
import type { McpAppCompany } from "../mcp/mcp-apps";
import type { CompanyFacts } from "./source-funnel";
import type { AppEmail, AppMailAnswer, AppMailEvent, SuppressReason } from "../capabilities/email/app-mail";
import type { SubscribeAnswer, SubscribeInput } from "../capabilities/email/list-door";
import { backfillLegacyContacts, blockForFounder, forgetStripeContacts, recordStripeContact, outreachEvent, outreachInbound, outreachSuppress, readStop, recordContact, type OutreachEvent, type OutreachSuppressReason } from "../capabilities/email/outreach";
import { alertOwner, claimAccountAlert, releaseAccountAlert } from "./owner-alert";
import type { MeetNotesInput } from "../capabilities/meet/meet-events";
import { escapeHtml } from "./types";
import { canBeEu, ObjectRegionCheck, type CompanyRegion } from "./company-region";
import { regionEnv } from "./region-files";
import { repoStore } from "../capabilities/git/repo-store";

/** Storage key of a deleted company whose apps' objects are still being wiped. */
const DESTROYED_KEY = "destroyed";

export class CompanyDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
  }

  /** This company's region: its own id's jurisdiction (company-region.ts).
   *  Its apps' objects and runners are made there too. */
  private region(): CompanyRegion | undefined {
    return (this.ctx.id as { jurisdiction?: string } | undefined)?.jurisdiction === "eu" ? "eu" : undefined;
  }

  /** Every way in (each public method, fetch, alarm; ensureInit too) awaits
   *  this first: does the company's row say the region this object's id
   *  has? No: every call refuses, rather than its apps' objects or files
   *  index being made in the wrong one. Not known now (D1 unreadable or
   *  backing off, no row): an object that ran /init or holds tables goes on
   *  and checks again 5 s later; one with neither (a stray) refuses
   *  (ObjectRegionCheck). check:company-region fails on a public method
   *  whose first statement isn't this. */
  private regionChecked = false;
  private regionCheck?: ObjectRegionCheck;
  private async regionGate(): Promise<void> {
    if (this.regionChecked) return;
    if (!this.env.DB || !canBeEu(this.env.COMPANY_DO)) return void (this.regionChecked = true);
    const stored = (await this.ctx.storage.get("companyId")) as string | undefined;
    // Tables of its own (not Cloudflare's _cf_ ones): it holds data, no stray
    const hasTables = !stored && this.ctx.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' LIMIT 1`).toArray().length > 0;
    this.regionCheck ??= new ObjectRegionCheck(this.region() ?? null);
    await this.regionCheck.check(this.env, stored, this.ctx.id.name, hasTables);
    this.regionChecked = this.regionCheck.done;
  }

  /** Does this object run that release, and does the second part load in it
   *  (release-check.ts)? */
  async release(asked: string): Promise<"good" | "broken" | "another"> {
    await this.regionGate();
    if (this.env.RELEASE?.id !== asked) return "another";
    return late().then(() => "good" as const, () => "broken" as const);
  }

  private initialized = false;
  private alarmsChecked = false;
  /** ensureInit runs from the alarm handler (see alarm) */
  private inAlarm = false;
  private _apps?: CompanyApps;
  /** The repo list last written to D1 (repo-index.ts); undefined: not read
   *  from storage yet. Writes run one after another (repoIndexRun). */
  private repoIndexWritten?: string | null;
  /** The slug with the skills/ documents' ids and revisions last indexed (skill-index.ts) */
  private skillGate?: string | null;
  /** The apps with App Provenance last written to D1 (provenance-index.ts) */
  private provenanceWritten?: string | null;
  private repoIndexRun: Promise<unknown> = Promise.resolve();

  /** The company's repo names, live apps and website to D1 when they
   *  changed (repo-index.ts). */
  private syncRepoIndex(): Promise<{ repos: number; apps: number }> {
    const run = this.repoIndexRun.then(async () => {
      if (!this.env.DB) return { repos: 0, apps: 0 };
      const companyId = (await this.ctx.storage.get("companyId")) as string | undefined;
      if (!companyId) return { repos: 0, apps: 0 };
      if (this.repoIndexWritten === undefined) this.repoIndexWritten = ((await this.ctx.storage.get("repoIndex")) as string | undefined) ?? null;
      const names = indexedRepos(this.ctx.storage.sql);
      const apps = indexedApps(this.ctx.storage.sql);
      const site = indexedSite(this.ctx.storage.sql);
      const docs = indexedDocuments(this.ctx.storage.sql);
      const key = repoIndexKey(names, apps, site, docs);
      const counts = { repos: names.length, apps: apps.length };
      // Its own skills (skill-index.ts), on their own: a failure there
      // leaves the repos and apps to be written
      // Only when a document under skills/ changed since, or the slug they're
      // served under (the gate: it, with their ids and revisions), so a visit
      // doesn't load the second part
      const docIds = String(([...this.ctx.storage.sql.exec(`SELECT group_concat(d.id || ':' || COALESCE(r.rev, 0)) AS g FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.title LIKE 'skills/%'`)][0] as any)?.g ?? "");
      const slug = docIds ? await this.storedSlug() : "";
      const gate = docIds && `${slug}:${docIds}`;
      if (this.skillGate === undefined) this.skillGate = ((await this.ctx.storage.get("skillGate")) as string | undefined) ?? null;
      // (never written and none: nothing to do, as most companies)
      if (gate !== (this.skillGate ?? ""))
        await (await late())
          .syncSkillIndex(this.ctx.storage.sql, this.env.DB, companyId, slug)
          .then(() => this.ctx.storage.put("skillGate", (this.skillGate = gate)))
          .catch((e) => console.error("skill index not written", String(e).slice(0, 200)));
      // Its apps in the public index of App Provenance (provenance-index.ts,
      // in the second part), on their own: only for a company that has a
      // signed statement or rows there (most never do, and a visit doesn't
      // load the second part for it)
      if (this.provenanceWritten === undefined) this.provenanceWritten = ((await this.ctx.storage.get("provenanceIndex")) as string | undefined) ?? null;
      let signed = false;
      try {
        signed = [...this.ctx.storage.sql.exec("SELECT 1 FROM app_source WHERE status = 'signed' LIMIT 1")].length > 0;
      } catch {}
      if (signed || (this.provenanceWritten ?? "[]") !== "[]") {
        const l = await late();
        const prov = l.indexedProvenance(this.ctx.storage.sql);
        const provKey = l.provenanceIndexKey(prov);
        if (provKey !== (this.provenanceWritten ?? "[]"))
          await l
            .writeProvenanceIndex(this.env.DB, companyId, prov)
            .then(() => this.ctx.storage.put("provenanceIndex", (this.provenanceWritten = provKey)))
            .catch((e) => console.error("provenance index not written", String(e).slice(0, 200)));
      }
      if (key === this.repoIndexWritten) return counts;
      await writeRepoIndex(this.env.DB, companyId, names, apps, site, docs);
      this.repoIndexWritten = key;
      await this.ctx.storage.put("repoIndex", key);
      return counts;
    });
    this.repoIndexRun = run.catch((e) => console.error("repo index not written", String(e).slice(0, 200)));
    return run;
  }

  /** One file of the company's own skills (skill-index.ts), for skill://
   *  over MCP, after the worker checked the person is in the company
   *  (company-skills.ts); null when it isn't one. as: the name it is served by. */
  async companySkillFile(name: string, path: string, as: string): Promise<string | null> {
    await this.regionGate();
    return (await late()).skillFileText(this.ctx.storage.sql, String(name), String(path), String(as));
  }

  /** "Show revenue publicly" (revenue-public.ts): the numbers read from the
   *  company's Stripe account now and kept here (its region) while the
   *  owner's switch is on; the page reads them (revenueSnapshot), off
   *  deletes them (revenueClear). */
  async revenueRefresh(companyId: string, why?: string) {
    await this.regionGate();
    // One at a time: a second ask gets the running one's answer
    return (await late()).refreshRevenue(this.env, String(companyId), this.ctx.storage, Date.now(), why === "on" ? "on" : "daily");
  }
  async revenueSnapshot(): Promise<unknown> {
    await this.regionGate();
    return (await this.ctx.storage.get("revenuePublic")) ?? null;
  }
  /** Its last try (revenue-public.ts RevenueState), for the owner's card */
  async revenueState(): Promise<unknown> {
    await this.regionGate();
    return (await this.ctx.storage.get("revenuePublicState")) ?? null;
  }
  async revenueClear(): Promise<void> {
    await this.regionGate();
    await (await late()).clearRevenueStorage(this.ctx.storage);
  }

  // --- The index of the company's files in R2 (file-index.ts): every read
  // and write of its rows comes here, from the worker, the other objects
  // and this one ---

  private _fileIndex?: FileIndexObject;
  private get fileIndexObject(): FileIndexObject {
    return (this._fileIndex ??= new FileIndexObject({
      sql: this.ctx.storage.sql,
      db: this.env.DB,
      storedCompanyId: () => this.ctx.storage.get("companyId") as Promise<string | undefined>,
      destroyed: async () => !!(await this.ctx.storage.get(DESTROYED_KEY)),
      background: (p) => this.ctx.waitUntil(p),
      // (the cold ops: crons, cleanups and tools, with the second part)
      cold: () => late()
    }));
  }

  async fileIndex(companyId: string, op: FileIndexOp): Promise<unknown> {
    await this.regionGate();
    return this.fileIndexObject.fileIndex(companyId, op);
  }

  /** The next base64 documents from before into company files (doc-files.ts moveDocFilesCron). */
  async docFilesMove(companyId: string, o: { max?: number } = {}): Promise<unknown> {
    await this.regionGate();
    if (!this.hasApps() || (await this.ctx.storage.get("companyId")) !== companyId) return { error: "not this company" };
    await this.ensureInit();
    return (await late()).moveDocFilesHere({ sql: this.ctx.storage.sql, env: this.env, companyId, onSize: (d) => this.apps.noteFilesDelta(d) }, { max: Number(o?.max) || undefined });
  }

  /** Log the copies in the trash folder that nothing lists (doc-files.ts, asked by reconcileFileUsage). */
  async unlistedTrash(companyId: string): Promise<string[]> {
    await this.regionGate();
    if (!this.hasApps() || (await this.ctx.storage.get("companyId")) !== companyId) return [];
    await this.ensureInit();
    return (await late()).unlistedTrash({ sql: this.ctx.storage.sql, env: this.env, companyId });
  }

  /** An app's preview address now (it holds the preview's token: never in
   *  D1), for /dashboard's link to an app with only a preview, after the
   *  worker checked the session is in the company (worker.ts). null: no
   *  such app, no preview, or turned off. */
  async appPreviewUrl(name: string): Promise<string | null> {
    await this.regionGate();
    await this.ensureInit();
    await this.apps.ownDomains().catch(() => null);
    const app = this.apps.list(await this.storedSlug()).find((a) => a.name === String(name));
    return app && !app.disabled && app.previewUrl && app.preview ? app.previewUrl : null;
  }

  /** The company's apps (see apps.ts). */
  private get apps(): CompanyApps {
    return (this._apps ??= new CompanyApps({
      sql: this.ctx.storage.sql,
      state: this.ctx,
      env: this.env,
      inTrash: () => this.inTrash(),
      companyId: async () => ((await this.ctx.storage.get("companyId")) as string) || this.ctx.id.toString(),
      ...(this.region() ? { region: this.region()! } : {}),
      isPaid: () => this.isPaid(),
      allowanceMode: () => this.allowanceMode(),
      agentTrial: () => this.isUnclaimedAgentTrial(),
      onServed: (info) => this.onServed(info),
      // What the edge counted (app-edge.ts): hits with the visitor already hashed
      onHits: (hits) => {
        let n = 0;
        for (const hit of hits) if (this.analyticsBuffer.add(hit)) n++;
        if (n) this.hitsSoon();
      },
      // A promote's changed pages to IndexNow (app-seo.ts)
      indexNow: (s) => submitIndexNow(s),
      // A live version's statement signed, or its source turned off: the
      // public index of App Provenance (provenance-index.ts)
      onSourceChanged: () => {
        this.ctx.waitUntil(this.syncRepoIndex().catch(() => {}));
      },
      // Live crons changed: the alarm may have to come earlier (app-crons.ts)
      onCronsChanged: () => {
        this.ensureAlarm().catch((e) => console.error("ensureAlarm failed", String(e).slice(0, 200)));
      },
      // The monthly budget: 80% of the included amount used, or reached,
      // once a month each (a stop once per reason)
      onBudget: (kind, status) => {
        this.ctx.waitUntil(this.budgetAlert(kind, status).catch((e) => console.error("budget alert failed", String(e).slice(0, 200))));
      },
      // ... or the wallet couldn't be charged: the platform's own problem
      onUnchecked: (status, dbTrouble) => {
        this.ctx.waitUntil(this.budgetUnchecked(status, dbTrouble).catch((e) => console.error("budget admin alert failed", String(e).slice(0, 200))));
      },
      // The wallet (wallet.ts): after a draw, auto-recharge or the
      // wallet-low email, in the background (wallet-stripe.ts)
      onWalletDraw: (userId, empty) => {
        this.ctx.waitUntil(
          walletCheck(this.env, userId)
            .catch((e) => console.error("wallet check failed", String(e).slice(0, 200)))
            // Someone else than the owner pays and can't: 7 days on the owner's wallet (payer.ts)
            .then(() => (empty ? this.payerEmpty(userId) : undefined))
            .catch((e) => console.error("payer check failed", String(e).slice(0, 200)))
        );
      },
      // Eval companies send no app email (dry run)
      evalCompany: () => this.isEvalCompany(),
      // Live app email paused for its bounces or complaints (app-mail.ts)
      onAppMailPaused: (reason, ownerKnows) => {
        this.ctx.waitUntil(this.appMailPausedAlert(reason, ownerKnows).catch((e) => console.error("app mail pause alert failed", String(e).slice(0, 200))));
      },
      // A newsletter approved: the alarm sends it in batches (newsletter.ts)
      onNewsletterQueued: () => {
        this.ensureAlarm().catch((e) => console.error("ensureAlarm failed", String(e).slice(0, 200)));
      },
      // A bulk import started or resumed: the alarm runs its steps (import-jobs.ts)
      onImportQueued: () => {
        this.ensureAlarm().catch((e) => console.error("ensureAlarm failed", String(e).slice(0, 200)));
      },
      // An app with "source": "public" commits each live version (app-provenance.ts)
      repoCtx: async () => this.ownRepoCtx(((await this.ctx.storage.get("companyId")) as string) || this.ctx.id.toString()),
      // A purged app incarnation's Open Access objects (credit was refunded
      // before the delete); credit that came after: kept, in the log
      onOpenGone: (name, key, inc) => {
        this.ctx.waitUntil(
          (async () => {
            const companyId = (await this.ctx.storage.get("companyId")) as string;
            if (!companyId) return;
            const l = await late();
            const out = await l.openWipe(this.env, companyId, key, inc);
            if (out) l.addEntry(this.ctx.storage.sql as never, { who: "Open Access", mode: "engine", intention: `Delete the app ${name} for good`, did: out.kept.slice(0, 1000), result: "failed" });
          })().catch((e) => console.error("app open access wipe failed", String(e).slice(0, 200)))
        );
      },
      onAppDeleted: (name, deletedAt) => {
        this.releaseAppDomains(name, deletedAt);
        // Its payment keys stop working (stripe-apps.ts)
        this.ctx.waitUntil(this.apps.stripe.revokeApp(name).catch((e) => console.error("app payment keys revoke failed", String(e).slice(0, 200))));
        // Its files (both environments) in R2, in the background; queued in
        // D1 first, so the cron finishes what this doesn't (files.ts)
        this.ctx.waitUntil(
          (async () => {
            const companyId = (await this.ctx.storage.get("companyId")) as string;
            if (companyId) await cleanupFiles(this.env, cleanupPrefix(companyId, name), deletedAt);
          })().catch((e) => console.error("app files cleanup failed", String(e).slice(0, 200)))
        );
        // Its numbers go too (a new app with this name starts at zero)
        this.analyticsBuffer.drop(name);
        try {
          clearAnalytics(this.ctx.storage.sql, name);
        } catch {}
      }
    }));
  }

  /** A deleted app's custom domains (Cloudflare hostnames and D1 rows), in
   *  the background; force: the rows go even when Cloudflare fails. Not one
   *  connected after it was deleted (the next website's: its domain can be
   *  there before it is). */
  private releaseAppDomains(name: string, deletedAt?: string) {
    this.ctx.waitUntil(
      (async () => {
        const companyId = (await this.ctx.storage.get("companyId")) as string;
        if (!companyId) return;
        const { removeAppDomain, removeAppUserDomains } = await late();
        for (const env of ["production", "preview"] as const) {
          await removeAppDomain(this.env, companyId, { app: name, env }, true, deletedAt);
        }
        // ... and the ones it added for its users (app-user-domains.ts)
        await removeAppUserDomains(this.env, companyId, name, deletedAt);
      })().catch((e) => console.error("app domain release failed", String(e).slice(0, 200)))
    );
  }

  /** Every app request, once resolved to (app, env) and answered: counted
   *  here, once, for every app and environment (analytics.ts). After the
   *  response is known and in the background, in memory first: it never
   *  delays or fails the response; if counting fails, the visit is just not
   *  counted. */
  private onServed(info: ServedInfo) {
    const hit = hitFrom(info.request, info.response, info.app, info.env, { exception: info.exception, country: info.country });
    if (!hit) return;
    const request = info.request;
    this.ctx.waitUntil(
      (async () => {
        if (hit.view) {
          const companyId = ((await this.ctx.storage.get("companyId")) as string) || this.ctx.id.toString();
          hit.visitor = await visitorHash(request, companyId, this.env.BETTER_AUTH_SECRET);
        }
        if (this.analyticsBuffer.add(hit)) this.hitsSoon();
      })().catch((e) => console.error("visit count failed", String(e).slice(0, 200)))
    );
  }

  /** Hits were counted in memory: written now, or with more (write-pace.ts). */
  private hitsSoon() {
    if (!this.analyticsPace.wait() || this.analyticsBuffer.size >= MAX_HITS_PER_BATCH) this.flushAnalytics();
    else if (!this.analyticsTimer) this.analyticsTimer = setTimeout(() => this.flushAnalytics(), WINDOW_MS);
  }

  // --- The edge's door (RPC from the worker, app-edge.ts): only the worker
  // calls these ---

  /** Whether this DO has apps at all. A deleted company's DO is wiped
   *  (/destroy): the edge's checks must not bring it back (ensureInit would
   *  make its tables again), so without the app table nothing is served.
   *  One in the trash answers the same; alsoTrashed: look at its data. */
  private hasApps(alsoTrashed = false): boolean {
    if (!alsoTrashed && this.inTrash()) return false;
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app'").toArray().length > 0;
  }

  // --- A company in the trash (company-trash.ts): for 7 days this object
  // answers as a wiped one, with its data still here. Only who must not get
  // email any more is still written down ---

  private trashed?: boolean;
  private inTrash(): boolean {
    return (this.trashed ??= this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'company_trashed'").toArray().length > 0);
  }

  /** Into the trash (after appWalletFinal): crons, objects and alarms stop,
   *  the regions forget its apps, its repos' links end, what was read from
   *  its social accounts goes. Can run again. */
  async trashOn(): Promise<void> {
    await this.regionGate();
    await this.ensureInit(true);
    this.flushAnalytics();
    this.apps.writeHeld();
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS company_trashed (id INTEGER PRIMARY KEY)");
    this.trashed = true;
    this.apps.toTrash();
    const l = await late();
    // What was read from its social accounts goes now (they are disconnected; social-retention.ts)
    l.forgetAllSocialData(this.ctx.storage.sql);
    await l.revokeAllRepoLinks(this.ctx.storage.sql, repoStore(this.env, this.region()));
  }

  /** Its Git repos from before the EU storage (repo-eu.ts), also of a company
   *  in the trash: what is outside the EU, whether one can be moved (reads only),
   *  move the next one, or delete old copies by name. */
  async reposToEu(companyId: string, step: "state" | "check" | "transfer" | "delete-old", names: string[] = []): Promise<unknown> {
    await this.regionGate();
    if ((await this.ctx.storage.get("companyId")) !== companyId) return { error: "This step is for another company." };
    await this.ensureInit(true);
    const l = await late();
    const ctx = await this.ownRepoCtx(companyId);
    if (step === "check") return l.checkToEu(ctx, String(names[0]));
    if (step === "transfer") return l.transferToEu(ctx);
    if (step === "delete-old") return l.deleteOldCopies(ctx, names.map(String));
    return l.outsideState(ctx);
  }

  /** Back, under this slug. Can run again. */
  async trashOff(slug: string): Promise<void> {
    await this.regionGate();
    // (trashOn never got here)
    if (!this.inTrash()) return void (await this.ctx.storage.put("companySlug", slug));
    // (first: a newer release may have added tables and columns)
    await this.ensureInit(true);
    await this.ctx.storage.put("companySlug", slug);
    this.ctx.storage.sql.exec("DROP TABLE company_trashed");
    this.trashed = false;
    this.apps.fromTrash();
    await this.ensureAlarm();
    this.listPosts();
    this.ctx.waitUntil(this.apps.payerChanged().catch((e) => console.error("wallet not read after the restore", String(e).slice(0, 200))));
  }

  /** What a delete takes along that only this object knows: also its apps'
   *  Durable Objects (how many, their last reported bytes), the names of
   *  the company's and apps' secrets (never a value) and its emails, for
   *  deleteCompany's list (delete-company.ts). */
  async deleteFacts(): Promise<DeleteFacts> {
    await this.regionGate();
    await this.ensureInit();
    const count = (q: string) => Number(([...this.ctx.storage.sql.exec(q)][0] as { n: number } | undefined)?.n) || 0;
    const apps = this.apps.list(await this.storedSlug());
    let signups = 0;
    for (const a of apps) if (a.production) signups += (await this.apps.signupSummary(a.name).catch(() => null))?.total ?? 0;
    let subscribers = 0;
    try {
      subscribers = count("SELECT COUNT(*) AS n FROM list_subscriber");
    } catch {}
    // The rest (data, secrets, emails, crons) from the second part: only a delete asks
    const { crons, ...more } = (await late()).deleteFactsMore(this.ctx.storage.sql);
    return {
      apps: apps.map((a) => ({ name: a.name, live: !!a.production, crons: a.production ? crons[a.name] || 0 : 0 })),
      repos: ([...this.ctx.storage.sql.exec("SELECT name FROM repo ORDER BY name")] as unknown as { name: string }[]).map((r) => r.name),
      documents: count("SELECT COUNT(*) AS n FROM document"),
      signups,
      subscribers,
      ...more
    };
  }

  /** The record of one app environment, or "unchanged" for this stamp. */
  async appEdgeRecord(app: string, env: AppEnv, known?: string): Promise<AppRecord | { unchanged: true; stamp: string }> {
    await this.regionGate();
    if (!this.hasApps()) return missingRecord(String(app), env === "preview" ? "preview" : "production");
    await this.ensureInit();
    return this.apps.edgeRecord(String(app), env === "preview" ? "preview" : "production", typeof known === "string" ? known : undefined);
  }

  /** A worker version's code and env strings, for a cold load at the edge. */
  async appEdgeCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode> {
    await this.regionGate();
    if (!this.hasApps()) throw new Error("This company has no apps.");
    await this.ensureInit();
    return this.apps.edgeCode(String(app), env === "preview" ? "preview" : "production", String(versionId));
  }

  // --- ... and from near the visitor (APP_NEAR: app-region.ts, app-copies.ts) ---

  /** The record for a region's object, which is told of its changes. */
  async appNearRecord(app: string, env: AppEnv, known: string | undefined, region: string): Promise<NearRecord | NearUnchanged> {
    await this.regionGate();
    if (!this.hasApps()) return missingRecord(String(app), this.envOf(env));
    await this.ensureInit();
    return this.apps.nearRecord(String(app), this.envOf(env), typeof known === "string" ? known : undefined, String(region));
  }

  /** A version's code for a copy of it, with what it is a copy of. */
  async appNearCode(app: string, env: AppEnv, versionId: string): Promise<BuiltCode> {
    await this.regionGate();
    if (!this.hasApps()) throw new Error("This company has no apps.");
    await this.ensureInit();
    return this.apps.nearCode(String(app), this.envOf(env), String(versionId));
  }

  /** An app empties its cache (ctx.cache.purge, app-cache.ts). */
  async appCachePurge(app: string, env: AppEnv): Promise<void> {
    await this.regionGate();
    if (!this.hasApps()) return;
    await this.ensureInit();
    this.apps.purgeCache(String(app), env === "preview" ? "preview" : "production");
  }

  /** An app's own domain went live (domain-setup.ts): its live pages
   *  offered to search engines there (IndexNow). */
  async appDomainLive(app: string): Promise<number> {
    await this.regionGate();
    if (!this.hasApps()) return 0;
    await this.ensureInit();
    return this.apps.ownDomainLive(String(app));
  }

  /** One file of a version, for the edge's file cache. */
  async appEdgeFile(filesId: string, path: string): Promise<string | null> {
    await this.regionGate();
    if (!this.hasApps()) return null;
    await this.ensureInit();
    return this.apps.edgeFile(String(filesId), String(path));
  }

  /** A batch of counts, usage, log lines, errors and hits from the edge (or
   *  an AppHost, or an object's WebSocket handlers). */
  async appEdgeReport(report: EdgeReport): Promise<ReportAnswer> {
    await this.regionGate();
    // A deleted company: what the edge counted for it is dropped
    if (!this.hasApps()) return { overLimit: false };
    await this.ensureInit();
    return this.apps.edgeReport(report);
  }

  /** May this app add a hostname for one of its users now
   *  (app-user-domains.ts): "on", "off" or "gone". */
  async appDomainsSwitch(app: string): Promise<"on" | "off" | "gone"> {
    await this.regionGate();
    if (this.inTrash() || !this.hasApps()) return "gone";
    await this.ensureInit();
    return this.apps.domainsSwitch(String(app));
  }

  /** Its live apps that use AI models or have video calls (outside-eu-switch.ts). */
  async appsWithModels(): Promise<AppsWithModels> {
    await this.regionGate();
    if (!this.hasApps()) return { ai: [], meet: [], secrets: [] };
    await this.ensureInit();
    return this.apps.appsWithModels();
  }

  /** An app's AI call before it runs, and after (app-ai.ts aiDeps). */
  async appAiHold(app: string, env: AppEnv, id: string, neurons: number): Promise<string | null> {
    await this.regionGate();
    if (!this.hasApps()) return "This company has no apps.";
    await this.ensureInit();
    return this.apps.aiHold(String(app), this.envOf(env), String(id), Number(neurons));
  }
  async appAiSettle(id: string, neurons: number): Promise<void> {
    await this.regionGate();
    if (!this.hasApps()) return;
    await this.ensureInit();
    await this.apps.aiSettle(String(id), Number(neurons));
  }

  /** A form's draft its AI wrote (form-prefill.ts): its text, or (drop) to the trash. */
  async formDraft(path: string, drop = false): Promise<string | null> {
    await this.regionGate();
    await this.ensureInit();
    const text = (await late()).formDraftIn(this.ctx.storage.sql, String(path), drop);
    if (drop) await this.ensureAlarm();
    return text;
  }

  /** The company's own computer asks: minutes from the wallet, files in and
   *  out (computer-work.ts ComputerWork.door; mcp/tools/computer.ts) */
  async computerDoor(op: DoorOp, a: DoorArgs): Promise<DoorAnswer> {
    await this.regionGate();
    return (await late()).computerDoor(await this.mcpDeps(), op, a);
  }

  /** An app's Google Places call before it runs, and after (app-places-api.ts placesDeps). */
  async appPlacesHold(app: string, env: AppEnv, id: string, micros: number, _sku?: string): Promise<string | null> {
    await this.regionGate();
    if (!this.hasApps()) return "This company has no apps.";
    await this.ensureInit();
    return this.apps.placesHold(String(app), this.envOf(env), String(id), Number(micros));
  }
  async appPlacesSettle(app: string, env: AppEnv, id: string, micros: number, sku: string): Promise<void> {
    await this.regionGate();
    if (!this.hasApps()) return;
    await this.ensureInit();
    await this.apps.placesSettle(String(app), this.envOf(env), String(id), Number(micros), String(sku || ""));
  }

  // --- The AppHosts' door (RPC from app-host.ts): an app's Durable Objects ---

  private envOf(env: unknown): AppEnv {
    return env === "preview" ? "preview" : "production";
  }

  /** A worker version's code and env strings (also class App), for an AppHost. */
  async appHostCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode> {
    await this.regionGate();
    if (!this.hasApps()) throw new Error("This company has no apps.");
    await this.ensureInit();
    return this.apps.edgeCode(String(app), this.envOf(env), String(versionId));
  }

  /** The current spec of an object, for its alarm (null: do nothing). */
  async appHostSpec(app: string, env: AppEnv, cls: string, name: string, incarnation: string): Promise<{ spec: HostSpec } | { wait: string; ms?: number } | { gone: string }> {
    await this.regionGate();
    // (in the trash: its alarm waits, a restore brings it back)
    if (this.inTrash()) return { wait: "The company was deleted." };
    if (!this.hasApps()) return { gone: "This company has no apps." };
    await this.ensureInit();
    return this.apps.hostSpec(String(app), this.envOf(env), String(cls), String(name), String(incarnation));
  }

  /** A cron's runner reports a run's result (app-cron-runner.ts). */
  async appCronDone(report: CronReport): Promise<void> {
    await this.regionGate();
    if (!this.hasApps()) return;
    await this.ensureInit();
    await this.apps.cronDone(report);
  }

  /** A runner of a bulk R2 import asks for a page (app-import-runner.ts). */
  async appImportClaim(job: string, slot: number): Promise<ImportClaim> {
    await this.regionGate();
    if (!this.hasApps()) return { stop: "This company has no apps." };
    await this.ensureInit();
    return this.apps.importClaim(String(job), Number(slot));
  }

  /** A runner of a bulk R2 import reports a page (app-import-runner.ts). */
  async appImportReport(report: R2Report & { id: string; lease: string }): Promise<{ go: boolean }> {
    await this.regionGate();
    if (!this.hasApps()) return { go: false };
    await this.ensureInit();
    return this.apps.importReport(report);
  }

  /** An object is used for the first time (the limits count it). */
  async appObjectRegister(app: string, env: AppEnv, cls: string, name: string, incarnation: string): Promise<{ ok: true } | { error: string }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    await this.ensureInit();
    return this.apps.registerObject(String(app), this.envOf(env), String(cls), String(name), String(incarnation));
  }

  /** Reconciliation (usage-reconcile.ts): Cloudflare's numbers for the
   *  complete days; the answer has ours for the days asked. */
  async appUsageCloud(input: { settled?: unknown; days?: unknown }): Promise<CloudAnswer | null> {
    await this.regionGate();
    if (!this.hasApps()) return null;
    await this.ensureInit();
    return this.apps.usageCloud(input || {});
  }

  /** Admin: the app versions per runtime (runtimes/index.ts), after moving
   *  those on an insecure or retired runtime to the current one. */
  async appRuntimes(): Promise<{ runtimes: Record<string, number>; moved: Record<string, number> }> {
    await this.regionGate();
    if (!this.hasApps()) return { runtimes: {}, moved: {} };
    await this.ensureInit();
    return this.apps.settleRuntimes();
  }

  /** Admin: move an app to the current runtime after its check (apps.ts upgradeRuntime). */
  async appUpgradeRuntime(app: string, opts: { force?: boolean; paths?: string[] } = {}): Promise<Record<string, unknown>> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    await this.ensureInit();
    return this.apps.upgradeRuntime(String(app), { force: opts?.force === true, paths: Array.isArray(opts?.paths) ? opts.paths.map(String) : undefined });
  }

  /** An app's verified source for its public page (worker.ts /source/<host>,
   *  app-provenance.ts sourceView): only while its live version has "source": "public" */
  async sourceView(app: string, version?: string): Promise<SourceView | null> {
    await this.regionGate();
    if (!this.hasApps()) return null;
    await this.ensureInit();
    return (await late()).sourceView(this.ctx.storage.sql, String(app), typeof version === "string" ? version : undefined);
  }

  /** The apps' monthly budget, set from the admin API only (founders have no
   *  field for it): lower than the default (usage.ts USAGE_CAPS), or above it up to $500
   *  for a paid company while raising is allowed (usage.ts raiseAllowed). */
  async appSetBudget(value: unknown, force = false): Promise<{ usage: UsageStatus } | { error: string }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    await this.ensureInit();
    const out = await this.apps.setBudget(value, force === true);
    if ("error" in out) return out;
    return { usage: out.status };
  }

  /** The owner's wallet changed (a top-up, a refund, a new cap;
   *  wallet-stripe.ts notifyCompanies): the budget is decided again, so a
   *  stop for an empty wallet lifts at once. */
  async appWalletChanged(): Promise<{ ok: true }> {
    await this.regionGate();
    if (!this.hasApps()) return { ok: true };
    await this.ensureInit();
    await this.apps.walletChanged();
    return { ok: true };
  }

  /** Who pays for the company changed (payer.ts): what was used until now
   *  stays with who paid, from here on the new payer's. */
  async appPayerChanged(): Promise<{ ok: true }> {
    await this.regionGate();
    if (!this.hasApps()) return { ok: true };
    await this.ensureInit();
    await this.apps.payerChanged();
    return { ok: true };
  }

  private async payerEmpty(userId: string): Promise<void> {
    const companyId = ((await this.ctx.storage.get("companyId")) as string) || "";
    if (await payerWalletEmpty(this.env, companyId, userId)) await this.apps.payerChanged();
  }

  /** The company is being deleted (companies.ts): what its apps used of the
   *  owner's wallet is booked for the last time, and its months close.
   *  toTrash: what a restore in the same month needs is kept. */
  async appWalletFinal(toTrash = false): Promise<{ ok: true }> {
    await this.regionGate();
    if (this.inTrash()) return { ok: true };
    await this.ensureInit();
    await this.apps.walletFinal(toTrash);
    return { ok: true };
  }

  /** The admin's override of reconciliation: a month's Cloudflare numbers
   *  set aside (ignore) or taken again. */
  async appIgnoreCloud(month: string, ignore = true): Promise<{ usage: UsageStatus } | { error: string }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    if (!/^\d{4}-\d{2}$/.test(String(month))) return { error: "month must be YYYY-MM" };
    await this.ensureInit();
    const usage = await this.apps.ignoreCloud(String(month), ignore !== false);
    return { usage };
  }

  // --- Sign-in for apps (app-auth.ts): the broker and AppGateway call these ---

  /** Does this app environment sign in ("auth"; a preview on its app
   *  host only with its token)? */
  async appAuthInfo(app: string, env: AppEnv, previewToken: string | null): Promise<AppAuthInfo | { error: string }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "no apps" };
    await this.ensureInit();
    return this.apps.authInfo(String(app), this.envOf(env), typeof previewToken === "string" ? previewToken : null);
  }

  /** A sign-in token's id, taken once: false when it was used before. */
  async appAuthConsume(jti: string, exp: number): Promise<boolean> {
    await this.regionGate();
    if (!this.hasApps()) return false;
    await this.ensureInit();
    return this.apps.authConsume(String(jti), Number(exp));
  }

  /** env.COMPANY's pass for a person the platform verified (AppGateway's
   *  /verify, app-auth.ts), or null without "auth": true. */
  async appCompanyPass(app: string, env: AppEnv, email: string): Promise<string | null> {
    await this.regionGate();
    if (!this.hasApps()) return null;
    await this.ensureInit();
    return this.apps.companyPass(String(app), this.envOf(env), String(email));
  }

  // --- env.COMPANY of apps with "auth" (app-company.ts): AppCompany calls this ---

  /** One call of an app's env.COMPANY: who the app's request signs in, their
   *  role now, then the MCP's own tools as them (app-company-run.ts). */
  async appCompanyCall(app: string, env: AppEnv, creds: AppCompanyCreds, op: string, args: unknown[]): Promise<AppCompanyAnswer> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps.", status: 404 };
    const { runAppCompany } = await late();
    const deps = await this.mcpDeps();
    return runAppCompany({ ...deps, apps: this.apps }, { app: String(app), env: this.envOf(env), creds: creds && typeof creds === "object" ? creds : { pass: null, agentPass: null, method: "GET", upgrade: null, origin: null, host: null, site: null, mode: null }, op: String(op), args: Array.isArray(args) ? args : [] });
  }

  // --- Email from the apps (app-mail.ts): AppGateway, the Resend webhook,
  // the unsubscribe page and the admin API call these ---

  async appMailSend(app: string, env: AppEnv, email: AppEmail, idempotencyKey?: string): Promise<AppMailAnswer> {
    await this.regionGate();
    if (!this.hasApps()) return { status: 403, body: { statusCode: 403, name: "restricted_api_key", message: "This company has no apps." } };
    await this.ensureInit();
    const out = await this.apps.appMailSend(String(app), this.envOf(env), email, typeof idempotencyKey === "string" ? idempotencyKey : undefined);
    this.copyMailSoon();
    return out;
  }

  async appMailEvent(ev: AppMailEvent): Promise<{ ok: true }> {
    await this.regionGate();
    if (!this.hasApps(true)) return { ok: true };
    await this.ensureInit(true);
    const out = this.apps.appMailEvent({ ...ev, env: this.envOf(ev?.env) });
    this.copyMailSoon();
    return out;
  }

  /** What came back for an email of the company itself (mail-record.ts): a
   *  bounce or complaint can pause it (app-mail.ts COMPANY_MAIL_PAUSE). */
  async companyMailEvent(ev: { resendId: string; what: "delivered" | "bounced" | "complained"; at: number }): Promise<{ ok: true }> {
    await this.regionGate();
    // (No tables: nothing was counted, or the company is deleted: no ensureInit, which would make them again)
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_sent'").toArray().length) return { ok: true };
    const what = ev.what === "bounced" || ev.what === "complained" ? ev.what : "delivered";
    recordEvent(this.ctx.storage.sql, String(ev.resendId), what, Number(ev.at) || Date.now());
    this.copyMailSoon();
    // (In the trash nothing is sent, and nobody could be told: after a restore the next one decides)
    if (what === "delivered" || this.inTrash()) return { ok: true };
    await this.ensureInit();
    const reason = this.apps.mail.pauseCompanyMail();
    if (reason) this.ctx.waitUntil(this.appMailPausedAlert(reason, false, true).catch((e) => console.error("company mail pause alert failed", String(e).slice(0, 200))));
    return { ok: true };
  }

  /** A person (authenticated, not automated) wrote to the company. */
  private countReply(address: string): void {
    recordReplied(this.ctx.storage.sql, address);
    this.copyMailSoon();
  }

  private mailCopying = false;
  /** New email counts go to D1 (mail-record.ts): now when the last copy was
   *  five minutes ago, else by the alarm. */
  private copyMailSoon(): void {
    const at = this.mailCopying ? null : mailCopyAt(this.ctx.storage.sql);
    if (at === null) return;
    this.mailCopying = true;
    const work = async () => {
      if (at <= Date.now() && !(await this.copyMailNow())) return;
      const next = mailCopyAt(this.ctx.storage.sql);
      const want = next === null ? null : earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(next, Date.now() + 1000));
      if (want !== null) await this.ctx.storage.setAlarm(want);
    };
    this.ctx.waitUntil(
      work()
        .catch((e) => console.error("mail record copy failed", String(e).slice(0, 200)))
        .finally(() => (this.mailCopying = false))
    );
  }

  /** false: this company's counts aren't copied (an eval's, or no D1) */
  private async copyMailNow(): Promise<boolean> {
    const companyId = (await this.ctx.storage.get("companyId")) as string | undefined;
    if (!companyId || !this.env.DB || (await this.isEvalCompany())) return false;
    await copyMailRecord({ sql: this.ctx.storage.sql, db: this.env.DB, companyId });
    return true;
  }

  async appMailSuppress(address: string, reason: SuppressReason): Promise<{ ok: true }> {
    await this.regionGate();
    if (!this.hasApps(true)) return { ok: true };
    await this.ensureInit(true);
    const r: SuppressReason[] = ["bounced", "complained", "suppressed", "unsubscribed"];
    if (reason === "unsubscribed") {
      recordUnsubscribed(this.ctx.storage.sql, "app", String(address));
      this.copyMailSoon();
    }
    return this.apps.appMailSuppress(String(address), r.includes(reason) ? reason : "unsubscribed");
  }

  // --- The newsletter (newsletter.ts): AppGateway (a sign-up's consent)
  // and the confirm and unsubscribe pages call these ---

  async listSubscribe(app: string, env: AppEnv, input: SubscribeInput): Promise<SubscribeAnswer> {
    await this.regionGate();
    if (!this.hasApps()) return { ok: false, error: "This company has no apps." };
    await this.ensureInit();
    const i = input && typeof input === "object" ? input : ({} as SubscribeInput);
    return this.apps.newsletter.subscribe(String(app), this.envOf(env), { email: String(i.email || ""), form: i.form ? String(i.form) : null, page: i.page ? String(i.page) : null, ref: i.ref ? String(i.ref) : null });
  }

  async listConfirm(env: AppEnv, email: string, askedAt: number): Promise<{ ok: true; already?: boolean } | { error: string }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This sign-up isn't known (anymore)." };
    await this.ensureInit();
    return this.apps.newsletter.confirm(this.envOf(env), String(email), Number(askedAt));
  }

  async listUnsubscribe(email: string): Promise<{ ok: true }> {
    await this.regionGate();
    if (!this.hasApps(true)) return { ok: true };
    await this.ensureInit(true);
    recordUnsubscribed(this.ctx.storage.sql, "newsletter", String(email));
    this.copyMailSoon();
    return this.apps.newsletter.unsubscribe(String(email));
  }

  /** Admin: the company's app email (paused, today's numbers). */
  async appMailStatus(): Promise<Record<string, unknown>> {
    await this.regionGate();
    if (!this.hasApps()) return { apps: false };
    await this.ensureInit();
    return { ...(await this.apps.mail.status()), record: await mailRecordOf(this.ctx.storage.sql) };
  }

  /** Admin: pause (with a reason) or turn back on the company's live app email. */
  async appMailSetPaused(paused: boolean, reason?: string): Promise<Record<string, unknown>> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    await this.ensureInit();
    if (!paused) return this.apps.mail.unpause();
    return { ok: true, paused: this.apps.mail.pause(String(reason || "paused by OpenPolsia.").slice(0, 300)) };
  }

  /** All companies' rates were over and this one caused it (app-mail.ts
   *  checkBreaker, which tells the owner): paused. */
  async appMailStop(reason: string): Promise<{ paused: boolean }> {
    await this.regionGate();
    await this.ensureInit();
    return { paused: this.apps.mail.pause(String(reason).slice(0, 300), Date.now(), true) };
  }

  /** Live app email was paused: a card and an email for the founder, an
   *  alert for the owner (unless they know). companyMail: only the company's
   *  own email to people who never wrote. */
  private async appMailPausedAlert(reason: string, ownerKnows = false, companyMail = false) {
    const sql = this.ctx.storage.sql;
    const slug = await this.storedSlug();
    const companyId = ((await this.ctx.storage.get("companyId")) as string) || "";
    // Each pause of the company's own email is told (one complaint is enough for the next); the apps' once in 6 hours
    const kind = companyMail ? `company_mail_paused:${companyId}:${this.apps.mail.paused("company_paused")?.at ?? ""}` : `app_mail_paused:${companyId}`;
    const title = companyMail ? "Your company's email to new people is paused" : "Your company's email is paused";
    const stopped = companyMail ? "Your company's own email to people who never wrote to it (sign-ups, subscribers, people you know from elsewhere) stopped" : "Email from your apps, newsletters and email to sign-ups stopped";
    const line = `${stopped}: ${reason} Answers to people who wrote, and email to buyers, still go${companyMail ? ", and so do your apps' email and newsletters" : ""}. This protects the delivery of your email and everyone's on OpenPolsia.`;
    const next = companyMail
      ? "Check who you write to first: only people who asked for it, at an address they gave you themselves, and stop when someone doesn't want it. Then write to OpenPolsia and we turn it back on."
      : "Check that your forms only email the person who filled them in, with what they asked for (a confirmation, a receipt), and that a bot can't type in other people's addresses. In Claude, ask Open Polsia to show the app email log (appLogs emails). Once it is fixed, write to OpenPolsia and we turn it back on.";
    try {
      asPlatform(() => createCard(sql, slug, { kind: "other", title, body: `${line}\n\n${next}` }));
    } catch (e) {
      console.error("app mail card failed", String(e).slice(0, 200));
    }
    if (!ownerKnows) await alertOwner(this.env, kind, `${companyMail ? "Company" : "App"} email paused: ${slug}`, `<p>${companyMail ? "The company's own email to people who never wrote, of" : "Live app email of"} ${escapeHtml(slug)} (${escapeHtml(companyId)}) is paused: ${escapeHtml(reason)}</p><p>Unpause: POST /admin/api/company/${escapeHtml(companyId)}/app-mail {"paused": false}</p>`).catch(() => false);
    const to = (await this.ctx.storage.get("userEmail")) as string;
    if (!to || !this.env.RESEND_API_KEY || !(await reserveDailyCap(this.env.DB, "app_mail_email"))) return;
    await sendPlatformEmail(
      this.env.RESEND_API_KEY,
      { to, subject: title, text: ["Hi,", "", line, "", next, "", "OpenPolsia"].join("\n"), brand: await companyBrand(this.env.DB, companyId) },
      companyMail ? kind : `app-mail-paused-${companyId}-${new Date().toISOString().slice(0, 13)}`
    );
  }

  // --- Who the company may email (outreach.ts): the Resend webhook, the
  // opt-out page, inbound mail and Stripe call these ---

  /** A bounce, suppression or complaint of one of the company's emails. */
  async outreachEvent(ev: OutreachEvent): Promise<{ ok: true }> {
    await this.regionGate();
    await this.ensureInit(true);
    const type = ev?.type === "complained" || ev?.type === "suppressed" ? ev.type : "bounced";
    const out = outreachEvent(this.ctx.storage.sql, {
      type,
      to: String(ev?.to || ""),
      ...(ev?.bounceType ? { bounceType: String(ev.bounceType) } : {}),
      ...(ev?.bounceSubType ? { bounceSubType: String(ev.bounceSubType) } : {})
    });
    if (out.block) await this.blockForFounder(out.block.address, out.block.reason);
    return { ok: true };
  }

  /** The opt-out link: the company (and the founder's other companies)
   *  never write to the address again. */
  async outreachOptOut(address: string): Promise<{ ok: true }> {
    await this.regionGate();
    await this.ensureInit(true);
    outreachSuppress(this.ctx.storage.sql, String(address), "optout");
    await this.blockForFounder(String(address), "optout");
    recordUnsubscribed(this.ctx.storage.sql, "company", String(address));
    this.copyMailSoon();
    return { ok: true };
  }

  /** Someone the company knows now: an authenticated forwarded mail, a live
   *  Stripe buyer who paid (inbound-mail.ts, stripe-connect.ts). */
  async outreachContact(address: string, source: "forward" | "stripe" | "invoice", ref?: string): Promise<{ ok: true }> {
    await this.regionGate();
    await this.ensureInit();
    if (source === "stripe") recordStripeContact(this.ctx.storage.sql, String(address), String(ref || ""));
    else recordContact(this.ctx.storage.sql, String(address), source === "invoice" ? "invoice" : "forward");
    return { ok: true };
  }

  /** Mail of a person that a routing rule forwarded or dropped
   *  (inbound-mail.ts): a clear stop blocks them. */
  async outreachHeard(mail: { from_addr: string; subject: string; body: string; contact?: string }): Promise<{ ok: true }> {
    await this.regionGate();
    await this.ensureInit();
    const block = readStop(this.ctx.storage.sql, { from_addr: String(mail?.from_addr || ""), subject: String(mail?.subject || "").slice(0, 1000), body: String(mail?.body || "").slice(0, 20_000) }, !!mail?.contact);
    if (block) await this.blockForFounder(block.address, block.reason);
    if (mail?.contact) this.countReply(String(mail.contact));
    return { ok: true };
  }

  /** A full refund or a dispute: the buyers those payments made known aren't any more. */
  async outreachForgetPayments(refs: string[]): Promise<{ ok: true }> {
    await this.regionGate();
    await this.ensureInit();
    forgetStripeContacts(this.ctx.storage.sql, (Array.isArray(refs) ? refs : []).map(String).slice(0, 10));
    return { ok: true };
  }

  /** The same block for every company of the founder (D1, hashed). */
  private async blockForFounder(address: string, reason: OutreachSuppressReason): Promise<void> {
    const companyId = ((await this.ctx.storage.get("companyId")) as string) || "";
    if (companyId) await blockForFounder(this.env, companyId, address, reason);
  }

  /** An object's database size. */
  /** An object is busy: its place among the company's busy objects. */
  async appObjectLease(app: string, env: AppEnv, cls: string, name: string, alarm = false): Promise<{ ok: true; ms: number; free: number } | { error: string; retryMs?: number }> {
    await this.regionGate();
    if (!this.hasApps()) return { error: "This company has no apps." };
    await this.ensureInit();
    return this.apps.objectLease(String(app), this.envOf(env), String(cls), String(name), Date.now(), alarm === true);
  }

  async appObjectSize(app: string, env: AppEnv, cls: string, name: string, bytes: number): Promise<void> {
    await this.regionGate();
    if (!this.hasApps()) return;
    await this.ensureInit();
    this.apps.noteObjectSize(String(app), this.envOf(env), String(cls), String(name), Number(bytes));
  }

  // --- MCP (RPC from mcp.ts): an outside agent's tools, after the worker
  // checked its token, grant and that the user still owns the company ---

  private async mcpDeps(): Promise<McpDeps> {
    await this.ensureInit();
    // Counted visits first, as before the dashboard reads numbers
    if (this.analyticsBuffer.size) this.flushAnalytics();
    const storage = this.ctx.storage;
    const companyId = ((await storage.get("companyId")) as string) || this.ctx.id.toString();
    const [slug, paid, mailFrom, evalCompany] = await Promise.all([
      this.storedSlug(),
      this.apps.tier().then((t) => t === "paid"),
      ownDomainAddress(this.env.DB, companyId).catch(() => null),
      this.isEvalCompany(),
      this.apps.ownDomains().catch(() => ({}))
    ]);
    return {
      sql: storage.sql,
      db: this.env.DB,
      env: this.env,
      apps: this.apps,
      artifacts: repoStore(this.env, this.region()),
      companyId,
      companySlug: slug || "unknown",
      companyName: ((await storage.get("companyName")) as string) || "Unknown Company",
      userEmail: ((await storage.get("userEmail")) as string) || undefined,
      userName: ((await storage.get("userName")) as string) || undefined,
      mailFrom: mailFrom || undefined,
      resendApiKey: this.env.RESEND_API_KEY,
      mailDryRun: evalCompany,
      paid,
      onDataChange: (type) => this.onTaskData(type),
      transact: (fn) => storage.transactionSync(fn),
      onMetadataUpdate: async (updates) => {
        if (updates.slug) await storage.put("companySlug", updates.slug);
        if (updates.name) await storage.put("companyName", updates.name);
      },
      onSecretChange: (name, saved, accountOf) => this.afterSecretChange(name, saved, accountOf)
    };
  }

  /** After a secret was added, replaced, moved or deleted (by link, or
   *  deleteSecret and moveSecret over MCP): apps that get it start a new
   *  sandbox; a new value also closes the "Add key" cards left for that
   *  name. One of the owner's account secrets (accountOf: their id): every
   *  company they own hears it. */
  private async afterSecretChange(name: string, saved: boolean, accountOf?: string): Promise<void> {
    this.apps.recordsChanged();
    if (accountOf) {
      this.apps.accountSecretsChanged();
      this.ctx.waitUntil(accountSecretsChanged(this.env, accountOf, ((await this.ctx.storage.get("companyId")) as string) || undefined));
    }
    if (!saved) return;
    closeSecretRequests(this.ctx.storage.sql, name);
  }

  /** The owner's account secrets changed in another of their companies
   *  (secrets.ts accountSecretsChanged): this one's apps read them again. */
  async accountSecretsChanged(): Promise<void> {
    await this.regionGate();
    await this.ensureInit();
    this.apps.accountSecretsChanged();
  }

  /** The company page's Secrets card (account-pages.ts), after the worker
   *  checked the session is an admin or the owner here: names, levels and
   *  the apps that use each, never a value; the owner's account secrets for
   *  the owner; the open links that wait (mcp-secret.ts). */
  async secretsCard(userId: string): Promise<SecretsCardView> {
    await this.regionGate();
    await this.ensureInit();
    const sql = this.ctx.storage.sql;
    const account = await this.apps.accountSecrets(true);
    const owner = !!account.ownerId && account.ownerId === String(userId);
    return {
      secrets: listSecrets(sql, account, owner).map((s) => ({ name: s.name, level: s.level, apps: s.apps, ...(s.openLink ? { byLink: s.setAt } : {}) })),
      openLinks: await openLinksWaiting(this.env.DB, await this.companyIdNow()),
      owner,
      accountOn: account.on,
      shared: account.shared
    };
  }

  /** The card's actions (moving a secret is the MCP's moveSecret), after the
   *  worker checked the session is an admin or the owner: cancel an open
   *  link, and the owner's switch for their account secrets here. */
  async secretsCardAction(userId: string, input: { op?: unknown; on?: unknown; name?: unknown; level?: unknown }): Promise<{ ok: true } | { error: string }> {
    await this.regionGate();
    await this.ensureInit();
    if (input?.op === "cancelLink") {
      const level = parseLevel(input.level);
      if (typeof level !== "string") return level;
      const out = await cancelOpenLinks(this.env.DB, await this.companyIdNow(), String(input.name ?? ""), level);
      return out.cancelled ? { ok: true } : { error: noOpenLink(String(input.name ?? "").slice(0, 64), out.used) };
    }
    const sql = this.ctx.storage.sql;
    const account = await this.apps.accountSecrets(true);
    const owner = !!account.ownerId && account.ownerId === String(userId);
    if (input?.op !== "account") return { error: "Unknown action." };
    if (!owner) return { error: "Only the owner turns their account secrets on here." };
    setAccountSecretsFor(sql, input.on === true ? account.ownerId : null);
    this.apps.accountSecretsChanged();
    this.onTaskData("secrets");
    return { ok: true };
  }

  /** Only its owner is or was ever in it (stripe-owner.ts onlyItsOwner, the
   *  account secrets' rule): Get paid's "Stripe once per founder" (get-paid.ts) */
  async onlyItsOwner(): Promise<boolean> {
    await this.regionGate();
    await this.ensureInit();
    const account = await this.apps.accountSecrets(true);
    return !!account.ownerId && !account.failed && !account.shared;
  }

  private async companyIdNow(): Promise<string> {
    return ((await this.ctx.storage.get("companyId")) as string) || this.ctx.id.toString();
  }

  /** tools/list for an MCP grant (mcp-tools.ts). */
  async mcpTools(caller: McpCaller): Promise<McpToolDef[]> {
    await this.regionGate();
    const { mcpContext, mcpToolList } = await late();
    return mcpToolList(mcpContext(await this.mcpDeps(), caller));
  }

  /** tools/call for an MCP grant: one of the scope's tools, or unknownTool. */
  async mcpCall(caller: McpCaller, name: string, args: unknown): Promise<McpCallAnswer> {
    await this.regionGate();
    const { mcpContext, mcpRunTool } = await late();
    const ctx = mcpContext(await this.mcpDeps(), caller);
    // The cards this call makes name the caller as their proposer (cards.ts):
    // someone in the team by their email, the owner by the one the DO keeps
    const who = typeof caller?.who === "string" ? caller.who : caller?.role === "owner" ? ((await this.ctx.storage.get("userEmail")) as string) || null : null;
    try {
      return await withProposer(who, () => mcpRunTool(ctx, String(name), args));
    } finally {
      // createRepo, deleteRepo, restoreFromTrash...: /dashboard's list
      this.ctx.waitUntil(this.syncRepoIndex().catch(() => {}));
    }
  }

  /** The founder decides or edits a card over MCP (decideCard, mcp-apps.ts),
   *  after the worker checked the grant and that its user owns the company:
   *  the dashboard's own path (founder-cards.ts), with the same headers. No
   *  live Stripe request runs from it (only
   *  the founder's confirm link: stripe-approval-link.ts). by: who decides
   *  (their email), approver: their user id (social.ts tiktokOwnYes). */
  async mcpFounderCard(company: McpAppCompany, id: string, op: "decide" | "edit", input: FounderCardInput, by?: string, approver?: string): Promise<FounderCardAnswer> {
    await this.regionGate();
    const { companyRequest, founderCard, mcpFounderDeps } = await late();
    await this.ensureInit();
    const deps = { ...mcpFounderDeps(await this.founderCardDeps(companyRequest(company))), approver };
    const out = await founderCard(deps, String(id), op === "edit" ? "edit" : "decide", input && typeof input === "object" ? input : {});
    // Who decided it (their agent's decideCard), in the card and its answer
    if (op !== "edit" && out.status === 200 && out.body.card && typeof by === "string") {
      markDecidedBy(this.ctx.storage.sql, String(id), by, "mcp");
      await this.personalApproved(company.id, id, by);
      if (out.body.card.status !== "pending") out.body.card = { ...out.body.card, decided_by: by.slice(0, 320) };
    }
    // A post just scheduled, or one that waited for this one: the alarm comes for it
    if (this.nextPostAt() !== null) await this.ensureAlarm();
    this.onTaskData("card");
    return out;
  }

  /** Its posts from somebody's personal account: their page says who approved (social/personal.ts) */
  private async personalApproved(companyId: string, id: string, by?: string): Promise<void> {
    await (await late()).personalPostApproved(this.env.DB, companyId, String(id), by).catch(() => {});
  }

  /** A colleague's approval link (social-team.ts, after the worker checked
   *  the signed link and found their accounts): the post card as it goes
   *  to those channels, or null. */
  async socialColleaguePost(company: McpAppCompany, id: string, channels: string[]): Promise<ColleaguePost | null> {
    await this.regionGate();
    const { colleaguePost, companyRequest } = await late();
    await this.ensureInit();
    return colleaguePost(this.ctx.storage.sql, await this.site(companyRequest(company)), String(id), (channels || []).map(String));
  }

  /** Social messages a poll or webhook read, and an account's going (social/inbox.ts) */
  async socialInboxIngest(msgs: unknown[]) {
    await this.regionGate();
    await this.ensureInit();
    return (await late()).storeInboxMessages(this.ctx.storage.sql, msgs as any);
  }
  /** The people on X whose name this company has, those just bought too (social/x-known.ts) */
  async socialXNames(ids: string[], bought?: any) {
    await this.regionGate();
    await this.ensureInit();
    return (await late()).xNames(this.ctx.storage.sql, ids, bought);
  }
  /** key: one account's; "" with network: a whole network's (WhatsApp) */
  async socialInboxForget(key: string, network?: string) {
    await this.regionGate();
    await this.ensureInit();
    return (await late()).forgetInboxAccount(this.ctx.storage.sql, key, network);
  }
  async socialInboxPrune() {
    await this.regionGate();
    if (!this.hasApps()) return 0;
    await this.ensureInit();
    return (await late()).pruneInboxMessages(this.ctx.storage.sql);
  }

  /** The pending post cards for a colleague's accounts (the invite email's
   *  link lists them: social-team.ts waitingForColleague). */
  async socialColleagueCards(_company: McpAppCompany, channels: string[]): Promise<{ id: string; title: string }[]> {
    await this.regionGate();
    const { colleagueCards } = await late();
    await this.ensureInit();
    return colleagueCards(this.ctx.storage.sql, (channels || []).map(String));
  }

  /** A colleague approves or rejects a post card for their own accounts
   *  (cards.ts decidePostForAccounts): the same posting as the founder's
   *  approval, on those channels only. */
  async socialColleagueDecide(
    company: McpAppCompany,
    id: string,
    channels: string[],
    action: "approve" | "reject",
    who: string,
    seen?: string
  ): Promise<{ status: string; result: string | null } | { error: string; changed?: true }> {
    await this.regionGate();
    const { colleagueDecide, companyRequest, decideSocialReplyForColleague } = await late();
    await this.ensureInit();
    const deps = await this.founderCardDeps(companyRequest(company));
    const out = await colleagueDecide(this.ctx.storage.sql, await deps.site(), String(id), (channels || []).map(String), action === "reject" ? "reject" : "approve", String(who).slice(0, 40), {
      publisher: deps.publisher!,
      site: deps.site
    }, typeof seen === "string" ? seen : "", (i, ch, a) => decideSocialReplyForColleague(this.env, this.ctx.storage.sql, company.id, i, ch, a));
    // Who decided it: the colleague, by name (cards.ts)
    if ("status" in out) markDecidedBy(this.ctx.storage.sql, String(id), String(who).slice(0, 40), "colleague link");
    if (this.nextPostAt() !== null) await this.ensureAlarm();
    this.onTaskData("card");
    return out;
  }

  /** The founder's click on a confirm link (stripe-approval-link.ts), after
   *  the worker checked the link, the founder's session, the grant and the
   *  owner (an admin too for a post): approving sends a live Stripe request
   *  once, stores an app's rule (stripeCardActions) or the posting rule
   *  (post-rule.ts), or posts a post card (markOnly: none of its channels
   *  has an account, so it is marked as posted). Only cards of the
   *  link-only actions, and post cards. seen: a post as its page showed it
   *  (mcpPostSeen); cards.ts checks it next to the post's claim. */
  async mcpLinkCardDecision(company: McpAppCompany, id: string, decision: "approve" | "reject", by?: string, via: "link" | "chat" = "link", seen?: string, markOnly?: boolean, approver?: string): Promise<FounderCardAnswer> {
    await this.regionGate();
    const { companyRequest, linkCardDecision } = await late();
    await this.ensureInit();
    const out = await linkCardDecision({ sql: this.ctx.storage.sql, deps: { ...(await this.founderCardDeps(companyRequest(company))), approver }, id: String(id), decision, by, via, seen, markOnly });
    if (out.status === 200) await this.personalApproved(company.id, id, by);
    // A post just scheduled, or one that waited for this one: the alarm comes for it
    if (this.nextPostAt() !== null) await this.ensureAlarm();
    this.onTaskData("card");
    return out;
  }

  /** A post card's confirm page (stripe-approval-link.ts): the post and
   *  its hash, from one read of the card (post-approval.ts postSeenOf) */
  async mcpPostSeen(company: McpAppCompany, id: string): ReturnType<typeof postSeenOf> {
    await this.regionGate();
    const { companyRequest, postSeenOf } = await late();
    await this.ensureInit();
    return postSeenOf(this.ctx.storage.sql, (await this.founderCardDeps(companyRequest(company))).publisher, String(id));
  }

  /** postRule allow over MCP (mcp-apps.ts): a card asking the owner for the
   *  posting rule, approved only by their confirm link (post-rule.ts). */
  async mcpPostRuleCard(company: McpAppCompany, rule: { networks: string[]; maxPerDay: number | null }, by?: string): Promise<{ cardId: string } | { error: string }> {
    await this.regionGate();
    const { postRuleCard, companyRequest } = await late();
    await this.ensureInit();
    const slug = await this.slug(companyRequest(company));
    return withProposer(typeof by === "string" ? by : null, () =>
      postRuleCard({ sql: this.ctx.storage.sql, slug }, { networks: Array.isArray(rule?.networks) ? rule.networks.map(String) : [], maxPerDay: typeof rule?.maxPerDay === "number" ? rule.maxPerDay : null })
    );
  }

  /** stripeRule allow over MCP (mcp-apps.ts) for a kind the founder
   *  refused: a card asking them again, approved only by a confirm link. */
  async mcpAppRuleCard(company: McpAppCompany, rule: { app: string; kind: string; allows: string }, by?: string): Promise<{ cardId: string; existing: boolean } | { error: string }> {
    await this.regionGate();
    const { appRuleCard, companyRequest } = await late();
    await this.ensureInit();
    const slug = await this.slug(companyRequest(company));
    return withProposer(typeof by === "string" ? by : null, () =>
      appRuleCard({ sql: this.ctx.storage.sql, slug }, { app: String(rule.app), kind: String(rule.kind), allows: String(rule.allows), via: "mcp" })
    );
  }

  /** The DO's part of the MCP apps (mcp-apps.ts): the open cards, or the
   *  apps, cards, mail and usage of the overview. origin: the connection's
   *  host (mcp.ts issuer): addresses on its brand's apps domain. */
  async mcpAppData(company: McpAppCompany, what: "cards" | "overview" | { card: string }, origin?: string) {
    await this.regionGate();
    const { appDataInDo, companyRequest } = await late();
    await this.ensureInit();
    // Counted visits first, as before the dashboard reads numbers
    if (what === "overview") this.flushAnalytics();
    else this.listPosts();
    const request = companyRequest(company);
    await this.apps.ownDomains().catch(() => ({}));
    const apps = origin ? this.apps.shownOn(linkSite(origin).brand) : this.apps;
    return appDataInDo({ sql: this.ctx.storage.sql, apps, slug: await this.slug(request), site: await this.site(request, apps) }, what);
  }

  /** Open Access (app-open-pages.ts): a line in the company log for each
   *  top-up its apps' agents made in another company's app */
  async openLog(did: string): Promise<void> {
    await this.regionGate();
    const { addEntry } = await late();
    await this.ensureInit();
    const r = addEntry(this.ctx.storage.sql as never, { who: "Open Access", mode: "engine", intention: "Buy credit in another company's app for an agent", did: String(did).slice(0, 1000), result: "done" });
    if ("error" in r) throw new Error(r.error);
  }

  /** The owner's own reply to a forwarded email, sent on to who wrote it
   *  (owner-reply.ts); the worker proved it is the owner's */
  async ownerReply(company: { id: string; slug: string; name: string }, reply: { code: string; proof: string; text: string; check?: boolean }) {
    await this.regionGate();
    const { ownerReplyInDo } = await late();
    await this.ensureInit();
    const sql = this.ctx.storage.sql;
    return ownerReplyInDo({ sql, resendApiKey: this.env.RESEND_API_KEY, companySlug: company.slug, companyName: company.name, mailDryRun: await this.isEvalCompany(), db: this.env.DB, companyId: company.id, env: this.env }, this.env.BETTER_AUTH_SECRET, reply);
  }

  /** What deciding a card needs (founder-cards.ts), from the request's
   *  x-company-* headers (the worker's, after it checked the owner). Only
   *  the founder's decision passes the founder-only card actions. */
  private async founderCardDeps(request: Request): Promise<FounderCardDeps> {
    const { adsCardActions, docImage, postRuleCardActions, repoCardActions, socialPublisher, socialReplyCardActions, stripeCardActions } = await late();
    const sql = this.ctx.storage.sql;
    const companyId = async () => request.headers.get("x-company-id") || ((await this.ctx.storage.get("companyId")) as string) || null;
    return {
      sender: {
        sql,
        resendApiKey: this.env.RESEND_API_KEY,
        companySlug: await this.slug(request),
        companyName: request.headers.get("x-company-name") || ((await this.ctx.storage.get("companyName")) as string) || "Open Polsia",
        mailDryRun: await this.isEvalCompany(),
        db: this.env.DB,
        companyId: (await companyId()) || undefined,
        userEmail: ((await this.ctx.storage.get("userEmail")) as string) || undefined,
        env: this.env
      },
      site: () => this.site(request),
      // Approving a post card posts it from the company's connected accounts (social.ts)
      publisher: socialPublisher(this.env, companyId, (path) => docImage(sql, path)),
      actions: async () => ({
        ...this.apps.cardActions(),
        ...repoCardActions(await this.repoCtx(request)),
        // Live payments: an approved request runs once; Stripe's verification opens (stripe-tools.ts)
        ...stripeCardActions({ env: this.env, sql, companyId, stripe: this.apps.stripe }),
        // Ads: the founder's confirmed campaign is approved and launched (ads.ts)
        ...adsCardActions({ env: this.env, sql, companyId }),
        // An answer to a comment, mention or DM goes out (social/inbox.ts)
        ...socialReplyCardActions({ env: this.env, sql, companyId }),
        // The posting rule the owner allowed on its confirm link (post-rule.ts)
        ...postRuleCardActions({ env: this.env, companyId })
      })
    };
  }

  // --- The one-time context pass (context-pass.ts), after admin.ts checked
  // the admin: the FIRM.md's path, the material, the write ---

  /** A light read for a list of many companies: no init, no alarm */
  async passProfile(): Promise<string | null> {
    await this.regionGate();
    if (this.inTrash()) return null;
    return (await late()).profilePath(this.ctx.storage.sql);
  }

  async passMaterial(): Promise<PassMaterial> {
    await this.regionGate();
    await this.ensureInit();
    let apps: { name: string; kind?: string | null; production?: unknown; preview?: unknown; disabled?: unknown }[] = [];
    try {
      apps = this.apps.list(await this.storedSlug());
    } catch {}
    return (await late()).passMaterial(this.ctx.storage.sql, apps);
  }

  async passWrite(o: { profileMarkdown?: string; did: string }): Promise<ReturnType<typeof passWrite>> {
    await this.regionGate();
    await this.ensureInit();
    const sql = this.ctx.storage.sql;
    const { passWrite, pushMomentum } = await late();
    const out = passWrite(sql, o);
    if ("conflict" in out) return out;
    if (out.document) this.onTaskData("document");
    if (!("error" in out.log)) await pushMomentum(this.env.DB, sql, await this.companyIdNow());
    return out;
  }

  /** The owner's funnel per source (source-funnel.ts): has an app been
   *  live, has a live app taken a sign-up. Reads only; a DO without apps
   *  (never used, or wiped) isn't set up for this. */
  async funnelFacts(): Promise<CompanyFacts> {
    await this.regionGate();
    if (!this.hasApps()) return { live: false, signup: false };
    const { companyFunnelFacts } = await late();
    if (this.analyticsBuffer.size) this.flushAnalytics();
    return companyFunnelFacts(this.ctx.storage.sql);
  }

  /** The setup plan's facts only this object knows (setup-plan.ts; source-funnel.ts companySetupFacts), also without apps */
  async setupFacts(): Promise<import("./source-funnel").ObjectSetupFacts> {
    await this.regionGate();
    const { companySetupFacts } = await late();
    return companySetupFacts(this.ctx.storage.sql);
  }

  /** Someone who was in the team deleted their account (account.ts): the
   *  cards they proposed or decided name "deleted account" instead, the notes
   *  about the team "a former member" (company-log.ts). */
  async forgetPerson(email: string): Promise<number> {
    await this.regionGate();
    if (!this.hasApps(true)) return 0;
    await this.ensureInit(true);
    const e = String(email || "").trim().toLowerCase();
    if (!e) return 0;
    const sql = this.ctx.storage.sql;
    let n = 0;
    for (const col of ["proposed_by", "decided_by"]) {
      try {
        n += sql.exec(`UPDATE card SET ${col} = 'deleted account' WHERE lower(${col}) = ?`, e).rowsWritten;
      } catch {}
    }
    // ... and the log entries they wrote (company-log.ts)
    return n + (await late()).forgetLogPerson(sql, e);
  }

  /** The company's part of its owner's data export (account.ts): document
   *  titles and texts (up to docBudget characters in all; past it, titles
   *  only), email metadata (no bodies), cards, tasks, apps, repos, the
   *  trash, secret names (never values), how many list subscribers (not
   *  who), and the company log. Reads only; a wiped DO (no app table)
   *  answers nothing. */
  async accountExport(docBudget: number): Promise<Record<string, unknown>> {
    await this.regionGate();
    if (!this.hasApps()) return { empty: true };
    const { listRepos, logExport } = await late();
    await this.ensureInit();
    const sql = this.ctx.storage.sql;
    const all = (q: string, ...args: unknown[]): Record<string, unknown>[] => {
      try {
        return [...sql.exec(q, ...args)] as Record<string, unknown>[];
      } catch {
        return [];
      }
    };
    let budget = Math.max(0, Number(docBudget) || 0);
    const documents = all("SELECT id, title, length(content) AS chars, created_at FROM document ORDER BY created_at").map((d) => {
      const chars = Number(d.chars) || 0;
      if (chars > budget) return { ...d, content: null, contentLeftOut: "too large for the export: download it with readFile" };
      budget -= chars;
      const row = all("SELECT content FROM document WHERE id = ?", String(d.id))[0];
      return { ...d, content: row ? String(row.content) : null };
    });
    const pick = (r: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in r).map((k) => [k, r[k]]));
    const emails = all("SELECT * FROM email ORDER BY created_at").map((e) => pick(e, ["id", "subject", "from_addr", "to_addr", "reply_to", "origin", "needs_reply", "created_at"]));
    const cards = all("SELECT * FROM card ORDER BY created_at").map((c) => pick(c, ["id", "kind", "title", "body", "status", "origin", "created_at", "decided_at", "result", "proposed_by", "decided_by", "decided_via"]));
    const tasks = all("SELECT id, title, description, status, created_at FROM task ORDER BY created_at");
    const socialMessages = all("SELECT id, network, account_key, kind, author_handle, url, received_at, replied_at, edited_at FROM social_message ORDER BY received_at");
    let apps: unknown = [];
    try {
      apps = this.apps.list(await this.storedSlug());
    } catch {}
    let repos: unknown = [];
    let trash: unknown = [];
    let secrets: string[] = [];
    try {
      repos = listRepos(sql);
    } catch {}
    try {
      trash = listTrash(sql, 0, -1).map((t) => ({ kind: t.kind, name: t.name, deletedAt: t.deletedAt, purgeAt: t.purgeAt }));
    } catch {}
    try {
      secrets = listSecrets(sql).map((x) => x.name);
    } catch {}
    const subscribers = Number(all("SELECT COUNT(*) AS n FROM list_subscriber")[0]?.n) || 0;
    // The whole log, oldest first (company-log.ts)
    return { documents, emails, socialMessages, cards, tasks, apps, repos, trash, secretNames: secrets, listSubscribers: subscribers, log: logExport(sql) };
  }

  /** A note in the chat about an account tool's write over MCP
   *  (activateCompany, deleteCompany: mcp-account.ts). */
  /** An image document of a post card, for Meta to fetch (the worker has
   *  checked the signed media link: social-meta.ts handleMetaMedia). */
  async socialMedia(path: string): Promise<{ contentType: string; base64: string } | null> {
    await this.regionGate();
    await this.ensureInit();
    const { docImage } = await late();
    const d = docImage(this.ctx.storage.sql, String(path));
    return d ? { contentType: d.contentType, base64: d.base64 } : null;
  }

  /** A move between two companies of the same owner (mcp-move.ts, the
   *  worker drives it; app-move.ts, repos.ts): one step on this company's
   *  side. companyId must be this DO's own (a step meant for another
   *  company stops here). */
  async moveStep(companyId: string, step: string, a: Record<string, any>): Promise<unknown> {
    await this.regionGate();
    await this.ensureInit();
    const own = (await this.ctx.storage.get("companyId")) as string | undefined;
    if (!own || own !== companyId) return { error: "This step is for another company." };
    const apps = this.apps;
    const { runMoveStep } = await late();
    const { out, changed } = await runMoveStep(
      {
        apps,
        env: this.env,
        companyId: own,
        repoCtx: () => this.ownRepoCtx(own),
        sql: this.ctx.storage.sql
      },
      String(step),
      a && typeof a === "object" ? a : {}
    );
    if (changed) {
      // What the dashboards and the repo index show changed
      this.ctx.waitUntil(this.syncRepoIndex().catch(() => {}));
      this.onTaskData("apps");
    }
    return out;
  }

  /** Accounts stop here (social.ts stopPersonalIn): the posts scheduled on
   *  them are cancelled, and the chat says so. How many. */
  async socialAccountsLeft(accounts: { network: string; key: string; accountId: string }[], who: string, why: AccountsGone): Promise<number> {
    await this.regionGate();
    if (!this.hasApps()) return 0;
    await this.ensureInit();
    const { n, note } = (await late()).accountsLeft(this.ctx.storage.sql, accounts, who, why);
    if (note) await this.teamNote(note);
    return n;
  }

  async mcpAccountNote(what: string, actor?: string): Promise<void> {
    await this.regionGate();
    await this.ensureInit();
    mcpNote({ sql: this.ctx.storage.sql, onDataChange: (type) => this.onTaskData(type), mcp: { actor: typeof actor === "string" ? actor.slice(0, 320) : undefined } }, String(what).slice(0, 300));
  }

  // --- Calls (meet-events.ts): RealtimeKit's events for an app, and a
  // call's notes document ---

  /** Hand one RealtimeKit event to the app that made the meeting. */
  async meetDeliver(app: string, env: AppEnv, payload: string, eventId?: string): Promise<{ status: number; error?: string; unwanted?: boolean }> {
    await this.regionGate();
    await this.ensureInit();
    return this.apps.deliverMeetEvent(String(app), env === "preview" ? "preview" : "production", String(payload), await this.storedSlug(), typeof eventId === "string" ? eventId.slice(0, 100) : undefined);
  }

  /** Write a call's notes document (and its follow-up draft card). */
  async meetNotes(input: MeetNotesInput): Promise<{ title?: string; card?: string; error?: string }> {
    await this.regionGate();
    await this.ensureInit();
    const slug = await this.storedSlug();
    const companyName = ((await this.ctx.storage.get("companyName")) as string) || slug;
    const site: SiteRef = { slug, domain: (await this.apps.ownDomains())[MAIN_APP]?.production || null, sitesDomain: this.apps.sitesDomain() };
    const { writeMeetNotes } = await late();
    const out = writeMeetNotes({ sql: this.ctx.storage.sql, site, companyName }, input);
    return out;
  }

  /** A note about the team (mcp-members.ts: someone joined, a transfer),
   *  said as it is: a person did it on a page, not an agent. */
  async teamNote(text: string): Promise<void> {
    await this.regionGate();
    await this.ensureInit();
    if (chatNote(this.ctx.storage.sql, String(text).slice(0, 300), "team")) this.onTaskData("chat");
  }

  /** Someone left the team, was removed or got a lower role
   *  (team-shrank.ts teamLinksOff): every repo clone and push link stops,
   *  and, for someone who left, every preview address gets a new token
   *  (they knew the old ones). The repo links revoked; throws when a repo
   *  couldn't be done. */
  async teamLinksOff(previews: boolean): Promise<{ repoLinks: number; previews: number }> {
    await this.regionGate();
    await this.ensureInit();
    const rotated = previews ? this.apps.rotatePreviewTokens() : 0;
    const repoLinks = await (await late()).revokeTeamRepoLinks(this.ctx.storage.sql, repoStore(this.env, this.region()));
    return { repoLinks, previews: rotated };
  }

  /** An ownership transfer (mcp-members.ts): open cards of these actions
   *  (the old owner's live Stripe ones) are rejected, so the new owner
   *  can't approve what was asked in the old owner's name. The count. */
  async teamCloseCards(actions: string[], why: string): Promise<number> {
    await this.regionGate();
    await this.ensureInit();
    const list = (Array.isArray(actions) ? actions : []).map(String).slice(0, 20);
    if (!list.length) return 0;
    const rows = [
      ...this.ctx.storage.sql.exec(
        `UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') IN (${list.map(() => "?").join(", ")}) RETURNING id`,
        new Date().toISOString(),
        String(why).slice(0, 300),
        ...list
      )
    ];
    if (rows.length) this.onTaskData("card");
    return rows.length;
  }

  /** A new owner (an ownership transfer, mcp-members.ts): the founder's
   *  address the company's own emails go to (alerts). */
  async teamOwner(email: string, name: string): Promise<void> {
    await this.regionGate();
    await this.ensureInit();
    await this.ctx.storage.put({ userEmail: String(email || "").slice(0, 320), userName: String(name || "").slice(0, 200) });
    // Only the new owner's account secrets count here now, once they turn
    // them on; the old owner's values stay masked (secrets.ts)
    await this.apps.ownerChanged().catch((e) => console.error("owner: account secrets not reread", String(e).slice(0, 120)));
  }

  /** An upload over MCP (mcp-upload.ts), after the worker checked its link
   *  and grant: unpacked into the folder's documents and files. */
  async mcpUpload(caller: McpCaller, u: UploadRequest, body: ReadableStream<Uint8Array>): Promise<UploadAnswer> {
    await this.regionGate();
    const { receiveUpload } = await late();
    // Then the indexes (a skills/ folder uploaded: company skills)
    return receiveUpload(await this.mcpDeps(), caller, u, body).finally(() => this.ctx.waitUntil(this.syncRepoIndex().catch(() => {})));
  }

  /** Large uploads (mcp-upload-large.ts), after the worker checked the
   *  link and its grant: /sign's files checked and signed */
  async mcpUploadSign(caller: McpCaller, x: { linkHash: string; files: { path: string; size: number }[] }): Promise<SignAnswer> {
    await this.regionGate();
    const { signLargeUpload } = await late();
    return signLargeUpload(await this.mcpDeps(), caller, { linkHash: String(x.linkHash), files: Array.isArray(x.files) ? x.files : [] });
  }

  /** ... and /done (or the cron's pass once the session is over): what
   *  landed indexed and billed, or deleted */
  async mcpUploadDone(x: { linkHash: string; final: boolean; discard?: string }): Promise<DoneAnswer> {
    await this.regionGate();
    const { finishLargeUpload } = await late();
    return finishLargeUpload(await this.mcpDeps(), { linkHash: String(x.linkHash), final: x.final === true, ...(x.discard ? { discard: String(x.discard).slice(0, 200) } : {}) });
  }

  /** An app's env.FILES.uploadUrl and confirm (app-files.ts): a refusal as
   *  {error, status}, since RPC keeps only an error's message */
  async appUploadUrl(x: { app: string; env: string; path: string; size: number; contentType?: string }): Promise<AppUploadUrl | { error: string; status: number }> {
    await this.regionGate();
    const { signAppUpload, asRefusal } = await late();
    return signAppUpload(await this.mcpDeps(), { app: String(x.app), env: String(x.env), path: String(x.path), size: Number(x.size), ...(x.contentType !== undefined ? { contentType: x.contentType } : {}) }).catch(asRefusal);
  }
  async appUploadConfirm(x: { app: string; env: string; path: string }): Promise<{ path: string; size: number } | { error: string; status: number }> {
    await this.regionGate();
    const { confirmAppUpload, asRefusal } = await late();
    return confirmAppUpload(await this.mcpDeps(), { app: String(x.app), env: String(x.env), path: String(x.path) }).catch(asRefusal);
  }

  /** The drop zone's replace (uploadFiles, mcp-upload-files.ts), after the
   *  worker checked its token and grant: the folder's documents to the
   *  trash, once, before its first file. */
  async mcpUploadBegin(caller: McpCaller, folder: string): Promise<UploadAnswer> {
    await this.regionGate();
    const { beginDropZone } = await late();
    return beginDropZone(await this.mcpDeps(), caller, String(folder)).finally(() => this.ctx.waitUntil(this.syncRepoIndex().catch(() => {})));
  }

  /** A secret's value by one-time link (mcp-secret.ts), after the worker
   *  checked the link and its grant: stored as the dashboard stores it. */
  async mcpSecret(name: string, value: string, onlyNew?: boolean, level?: string, userId?: string, open?: boolean): Promise<SecretSaveAnswer> {
    await this.regionGate();
    const { receiveSecret } = await late();
    const out = await receiveSecret(await this.mcpDeps(), String(name), String(value), onlyNew === true, level ? String(level) : undefined, userId ? String(userId) : undefined, open === true);
    const visitors = out.ok ? await this.apps.near.told() : null;
    return visitors && out.ok ? { ...out, visitors } : out;
  }

  /** Whether an open secret link can still add this name (mcp-secret.ts):
   *  null when that can't be told now. */
  async mcpSecretFree(name: string, level?: string): Promise<boolean | null> {
    await this.regionGate();
    const { secretNameFree } = await late();
    return secretNameFree(await this.mcpDeps(), String(name), level ? String(level) : undefined);
  }

  private analyticsReady = false;
  private analyticsBuffer = new AnalyticsBuffer();
  private analyticsPace = new WritePace();
  private analyticsTimer: ReturnType<typeof setTimeout> | null = null;

  /** Analytics tables and the daily retention cleanup (see analytics.ts).
   *  Never throws: on failure it is tried again next time. */
  private ensureAnalyticsReady(): boolean {
    if (this.analyticsReady) return true;
    try {
      ensureAnalytics(this.ctx.storage.sql);
      pruneAnalytics(this.ctx.storage.sql);
      this.analyticsReady = true;
    } catch (e) {
      console.error("analytics setup failed", String(e).slice(0, 200));
    }
    return this.analyticsReady;
  }

  /** Write the counted hits (and run the daily cleanup). Called by the
   *  timer, when the buffer is full, on the alarm and before numbers are
   *  read. Never throws: a failed write loses those counts. */
  private flushAnalytics() {
    if (this.analyticsTimer) clearTimeout(this.analyticsTimer);
    this.analyticsTimer = null;
    if (!this.ensureAnalyticsReady()) return;
    try {
      this.analyticsBuffer.flush(this.ctx.storage.sql);
    } catch (e) {
      console.error("analytics flush failed", String(e).slice(0, 200));
      return;
    }
    this.syncTraffic();
  }

  private trafficSyncedAt = 0;
  private trafficBackfilled = false;
  private trafficRun: Promise<void> | null = null;

  /** /dashboard's visitors and sign-ups (migration 0112): the production
   *  daily totals copied to D1 after counting, at most every
   *  TRAFFIC_SYNC_MS; yesterday and today, the first time since the DO
   *  started every day since the start of last month (older rows go).
   *  Never throws; a failed copy is tried again next time. */
  private syncTraffic(now = Date.now()) {
    if (!this.env.DB || this.trafficRun || now - this.trafficSyncedAt < TRAFFIC_SYNC_MS) return;
    this.trafficSyncedAt = now;
    const first = !this.trafficBackfilled;
    this.trafficRun = (async () => {
      const companyId = (await this.ctx.storage.get("companyId")) as string | undefined;
      if (!companyId) return;
      const d = new Date(now);
      const lastMonth = trafficKeptFrom(now).slice(0, 10);
      const days = trafficDays(this.ctx.storage.sql, first ? lastMonth : new Date(now - 86_400_000).toISOString().slice(0, 10));
      const at = d.toISOString();
      const db = this.env.DB;
      const writes = days.map((r) =>
        db
          .prepare(
            `INSERT INTO company_traffic_day (company_id, day, visitors, signups, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(company_id, day) DO UPDATE SET visitors = excluded.visitors, signups = excluded.signups, updated_at = excluded.updated_at`
          )
          .bind(companyId, r.day, r.visitors, r.forms, at)
      );
      if (first) writes.push(db.prepare(`DELETE FROM company_traffic_day WHERE company_id = ? AND day < ?`).bind(companyId, lastMonth));
      if (writes.length) await db.batch(writes);
      this.trafficBackfilled = true;
    })()
      .catch((e) => console.error("traffic not copied", String(e).slice(0, 200)))
      .finally(() => {
        this.trafficRun = null;
      });
  }

  /** Set up the tables and recover from restarts. A company in the trash
   *  (inTrash) refuses, except who says it is meant. */
  private async ensureInit(alsoTrashed = false) {
    if (!alsoTrashed && this.inTrash()) throw new Error("This company was deleted.");
    await this.regionGate();
    if (this.initialized) {
      if (!this.alarmsChecked) await this.scheduleDueAlarm();
      return;
    }
    const sql = this.ctx.storage.sql;

    sql.exec(`
      CREATE TABLE IF NOT EXISTS document (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_message (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'message',
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    sql.exec(CARD_TABLE_SQL);
    sql.exec(POST_UPLOAD_SQL);
    ensureAppTables(sql);
    sql.exec(REPO_TABLE_SQL);
    sql.exec(REPO_PROXY_TOKEN_TABLE_SQL);
    sql.exec(MAIL_QUOTA_TABLE_SQL);
    sql.exec(MAIL_RECORD_SQL);
    addReplyCounts(sql);
    this.ensureAnalyticsReady();
    // Company secrets (secrets.ts) and the company AI's old bash request
    // log (doc-store.ts; kept, nothing writes it now)
    sql.exec(SECRET_TABLE_SQL);
    sql.exec(NET_LOG_TABLE_SQL);
    // Document revisions (triggers; doc-store.ts)
    sql.exec(DOC_REV_SQL);
    // What an agent deleted, kept for 7 days (trash.ts)
    sql.exec(TRASH_SQL);
    // What the team meant, did and how it went (company-log.ts)
    ensureLog(sql);
    // (Dropped on 30 Nov 2026: the tables site_day, site_visitor, site_ref,
    // site_migration, lead and signup_ip; the columns task.assigned_to and
    // company_secret.hosts.)

    // Migrate: add missing columns
    const migrations: [string, string, string][] = [
      ["task", "description", "TEXT NOT NULL DEFAULT ''"],
      ["task", "recurrence", "TEXT"],
      ["task", "next_run_at", "TEXT"],
      ["chat_message", "type", "TEXT NOT NULL DEFAULT 'message'"],
      ["chat_message", "task_id", "TEXT"],
      ["task", "setup", "INTEGER NOT NULL DEFAULT 0"],
      ["task", "routine", "TEXT"],
      ["task", "attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["task", "paused", "INTEGER NOT NULL DEFAULT 0"],
      ["card", "origin", "TEXT NOT NULL DEFAULT 'operator'"],
      ["email", "reply_to", "TEXT"],
      ["email", "needs_reply", "INTEGER NOT NULL DEFAULT 0"],
      ["email", "origin", "TEXT"],
      // An answer to earlier outreach email: reply | said_no (outreach.ts)
      ["email", "outreach", "TEXT"],
      // What the receiving server said about an inbound email (SPF, DKIM, DMARC)
      ["email", "auth", "TEXT"],
      // An inbound email a person wrote (not automated): needs_reply as it arrived (outreach.ts)
      ["email", "person", "INTEGER"],
      // A copy of someone's own mailbox: the mailbox (copied-mail.ts)
      ["email", "copy_of", "TEXT"],
      // Its Message-ID: the owner's reply to its forward answers in its thread (owner-reply.ts)
      ["email", "message_id", "TEXT"],
      // Resend's id of an inbound email: stored once (POST /emails)
      ["email", "received_id", "TEXT"],
      ["chat_message", "source", "TEXT"],
      // The run a row belongs to (a chat turn, a task run of the old AI)
      ["chat_message", "run_id", "TEXT"],
      // 'support': made from the admin API (shown as "via OpenPolsia
      // support"); scope: its tool scope (admin_read), NULL for all tools
      ["task", "source", "TEXT"],
      ["task", "scope", "TEXT"],
      // The last run's model, tokens and cost (JSON), for the admin API
      ["task", "run_usage", "TEXT"],
      // The address an app's email went out from (app-mail.ts)
      ["app_email", "from_addr", "TEXT"],
      ...REPO_COLUMN_MIGRATIONS,
      // Who proposed and who decided a card (cards.ts)
      ...CARD_PEOPLE_COLUMNS,
      // A retired secret's app (secret levels: secrets.ts)
      ...SECRET_COLUMN_MIGRATIONS,
    ];
    for (const [table, col, def] of migrations) {
      try {
        // Read the result: a cursor left open blocks the ALTER TABLE below
        // (SQLITE_LOCKED) for the next missing column on the same table.
        sql.exec(`SELECT ${col} FROM ${table} LIMIT 1`).toArray();
      } catch {
        sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
    sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS email_received ON email (received_id) WHERE received_id IS NOT NULL");
    // (The company AI's tables stay as they are since step 9 of
    // research/mcp-only.md: task, chat_message, bash_net_log and the
    // document_rev triggers; listTasks still reads the founder's tasks.)
    // A task that ran when the company AI stopped: back to todo
    sql.exec("UPDATE task SET status = 'todo' WHERE status = 'in_progress'");
    // Once: people who wrote before outreach existed count as known (outreach.ts)
    try {
      backfillLegacyContacts(sql);
    } catch (e) {
      console.error("legacy contacts not backfilled", String(e).slice(0, 200));
    }

    // Founder-only cards (payload._action: undoing app scripts, clone links,
    // live payments) interrupted by the restart can be approved again
    // A scheduled post interrupted while it went out: the founder is told
    const posting = [...sql.exec("SELECT 1 FROM card WHERE status = 'sending' AND kind = 'post' LIMIT 1")].length > 0;
    const interrupted = resetInterruptedActionCards(sql);
    if (posting) this.listPosts();
    if (interrupted.length) {
      this.ctx.waitUntil(
        this.tellScheduledFailed(interrupted.map((c) => ({ ...c, error: "It was interrupted while it went out: check the accounts first (a post may have gone out just now)." }))).catch((e) =>
          console.error("interrupted post note failed", String(e).slice(0, 200))
        )
      );
    }
    // Cards that only approved a deletion, a promotion or a Git restore are
    // gone: the AI does these itself now (deleting goes to the trash)
    sql.exec(
      "UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE status IN ('pending', 'sending') AND json_valid(payload) AND json_extract(payload, '$._action') IN ('delete_app', 'promote_app', 'repo_restore')",
      new Date().toISOString(),
      "Not needed anymore: the AI does this itself now (a deletion can be undone for 7 days)."
    );
    // First emails to prospects that waited for the founder: they don't go
    // out any more (outreach.ts); the card says why and keeps its text
    tellOutreachCards(sql);
    // A reply that was being sent when the object restarted: back to the
    // founder (the email table shows whether it went out)
    sql.exec(
      "UPDATE card SET status = 'pending', result = ? WHERE status = 'sending'",
      "May already have been sent: check Emails before sending again."
    );
    // Founder emails that waited for the company AI when it stopped: they
    // stay in the inbox, unanswered
    await this.ctx.storage.delete("founderEmailQueue");
    // Once: the document "Business Profile" becomes FIRM.md (firm-md.ts, in
    // the second part: asked for once per company)
    if (!(await this.ctx.storage.get("firmMd"))) await (await late()).firmMdOnce(this.ctx.storage).catch((e) => console.error("FIRM.md", e));

    this.initialized = true;
    await this.scheduleDueAlarm();
  }

  /** After a restart (once per instance): an alarm for the next cron of an
   *  app (not inside the alarm handler, which sets it after the due crons
   *  ran) */
  private async scheduleDueAlarm() {
    this.alarmsChecked = true;
    if (this.inAlarm) return;
    // A change its regions didn't confirm before this restart (app-region.ts)
    this.apps.near.retry();
    // Each source repo follows its app's live version (app-provenance.ts)
    this.apps.sourceCheck();
    const cron = earlierAlarm(await this.ctx.storage.getAlarm(), this.apps.nextCronAt());
    if (cron !== null) await this.ctx.storage.setAlarm(cron);
    // ... or for the next purge of the trash
    const purge = this.nextPurgeAt();
    const purgeAlarm = purge === null ? null : earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(purge, Date.now() + 1000));
    if (purgeAlarm !== null) await this.ctx.storage.setAlarm(purgeAlarm);
    // ... and at most a day away while the company has apps (upkeep)
    const upkeep = earlierAlarm(await this.ctx.storage.getAlarm(), this.upkeepAt());
    if (upkeep !== null) await this.ctx.storage.setAlarm(upkeep);
    // ... or the next scheduled post (cards.ts)
    const postAt = this.nextPostAt();
    const postAlarm = postAt === null ? null : earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(postAt, Date.now() + 1000));
    if (postAlarm !== null) await this.ctx.storage.setAlarm(postAlarm);
    // ... or the next step of a bulk import (import-jobs.ts)
    const jobAt = this.importJobAt();
    const jobAlarm = jobAt === null ? null : earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(jobAt, Date.now() + 1000));
    if (jobAlarm !== null) await this.ctx.storage.setAlarm(jobAlarm);
  }

  /** After a run that failed as a whole, the next one waits until here:
   *  the posts are still due, and the alarm would come back every second */
  private postsWaitUntil = 0;

  /** When the next scheduled post is due, or the next step of a video that
   *  goes ahead of its post (ms), or null. */
  private nextPostAt(): number | null {
    const at = nextScheduledPostAt(this.ctx.storage.sql);
    const next = Math.min(at === null ? Infinity : Math.max(at, this.postsWaitUntil), this.uploadAt() ?? Infinity);
    return next < Infinity ? next : null;
  }
  private uploadsWaitUntil = 0;
  private uploadAt(): number | null {
    const at = nextUploadAt(this.ctx.storage.sql);
    return at === null ? null : Math.max(at, this.uploadsWaitUntil);
  }

  /** What posts from the alarm go out with (postScheduled, uploadStep) */
  private async alarmPost() {
    const sql = this.ctx.storage.sql;
    const companyId = async () => ((await this.ctx.storage.get("companyId")) as string) || null;
    const { docImage, socialPublisher } = await late();
    return { publisher: socialPublisher(this.env, companyId, (path) => docImage(sql, path)), site: () => this.site(new Request("https://do/scheduled-posts")) };
  }

  /** The videos that go to a network ahead of their post (cards.ts
   *  stepUploads), then the alarm for the next step or the post. */
  private async uploadStep(): Promise<void> {
    const at = this.uploadAt();
    if (at === null || at > Date.now()) return;
    try {
      await stepUploads(this.ctx.storage.sql, await this.alarmPost());
      this.onTaskData("card");
    } catch (e) {
      this.uploadsWaitUntil = Date.now() + POSTS_RETRY_MS;
      console.error("video upload step failed", String(e).slice(0, 200));
    }
    const next = this.nextPostAt();
    const want = next === null ? null : earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(next, Date.now() + 100));
    if (want !== null) await this.ctx.storage.setAlarm(want);
  }

  /** Scheduled posts whose time has come go out (cards.ts postDueScheduled:
   *  each claimed once, as an approval posts it); a failure goes back to
   *  the founder's approvals and the founder gets an email. */
  private async postScheduled(): Promise<void> {
    const at = nextScheduledPostAt(this.ctx.storage.sql);
    if (at === null || Math.max(at, this.postsWaitUntil) > Date.now()) return;
    const sql = this.ctx.storage.sql;
    const slug = await this.storedSlug();
    const failures = await postDueScheduled(sql, slug || "unknown", await this.alarmPost());
    this.onTaskData("card");
    await this.tellScheduledFailed(failures);
  }

  /** Scheduled posts that didn't go out (or were interrupted while they
   *  went out): a note in the chat and one summary email to the founder
   *  per run, at most SOCIAL_EMAILS_PER_DAY a day per company (and the
   *  platform's social_email cap). */
  private async tellScheduledFailed(failures: { id: string; title: string; error: string }[]): Promise<void> {
    if (!failures.length) return;
    const sql = this.ctx.storage.sql;
    mcpNote({ sql, onDataChange: (type) => this.onTaskData(type) }, `couldn't post ${failures.length === 1 ? "a scheduled post" : `${failures.length} scheduled posts`}: ${failures.map((f) => `\`${f.title.slice(0, 60)}\``).join(", ")} (back in your approvals)`.slice(0, 300));
    const to = (await this.ctx.storage.get("userEmail")) as string;
    const id = ((await this.ctx.storage.get("companyId")) as string) || "";
    if (!to || !id || !this.env.RESEND_API_KEY || (await this.isEvalCompany().catch(() => false))) return;
    if (!(await reserveDailyLimit(this.env.DB, `social_email:${id}`, SOCIAL_EMAILS_PER_DAY))) return;
    if (!(await reserveDailyCap(this.env.DB, "social_email"))) return;
    const one = failures.length === 1;
    const shown = failures.slice(0, 10);
    const subject = (one ? `Your scheduled post didn't go out: ${failures[0].title}` : `${failures.length} scheduled posts didn't go out`).slice(0, 150);
    const text = [
      "Hi,",
      "",
      one ? `Your scheduled post "${failures[0].title}" didn't go out (or not everywhere):` : `${failures.length} of your scheduled posts didn't go out (or not everywhere):`,
      "",
      ...shown.flatMap((f) => [...(one ? [] : [`- ${f.title}`]), f.error, ""]),
      ...(failures.length > shown.length ? [`And ${failures.length - shown.length} more.`, ""] : []),
      `${one ? "It waits" : "They wait"} in your approvals again: in Claude, ask Open Polsia for your approvals (listApprovals) to check and post ${one ? "it" : "them"}.`,
      "",
      "OpenPolsia"
    ].join("\n");
    await sendPlatformEmail(this.env.RESEND_API_KEY, { to, subject, text, brand: await companyBrand(this.env.DB, id) }, `social-scheduled-failed-${id}-${shown.map((f) => f.id).join(",").slice(0, 60)}-${new Date().toISOString().slice(0, 13)}`).catch((e) =>
      console.error("scheduled post email failed", String(e).slice(0, 200))
    );
  }

  /** The alarm's upkeep (usage to D1, retired app databases, logs) once
   *  a day while the company has apps, or keeps addresses it mailed
   *  (app-mail.ts prune). Null without. */
  private upkeepAt(): number | null {
    try {
      return this.apps.hasApps() || this.apps.mail.keepsAddresses() ? Date.now() + UPKEEP_MS : null;
    } catch {
      return null;
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.regionGate();
    try {
      return await this.handleFetch(request);
    } finally {
      // A repo page's Delete repository and the like: /dashboard's list
      if (new URL(request.url).pathname !== "/app-serve") this.ctx.waitUntil(this.syncRepoIndex().catch(() => {}));
    }
  }

  private async handleFetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    // Admin: analytics totals per app. Before
    // ensureInit and read-only: creates nothing, schedules nothing
    if (url.pathname === "/analytics/totals" && request.method === "GET") {
      let apps: ReturnType<typeof analyticsTotals> = [];
      try {
        apps = analyticsTotals(sql);
      } catch {}
      return Response.json({ apps });
    }
    // Deleted already, its apps' objects still being wiped: asked again
    if (url.pathname === "/destroy" && request.method === "DELETE" && (await this.ctx.storage.get(DESTROYED_KEY))) {
      await this.keepOnlySweep();
      return Response.json({ ok: true });
    }
    const destroy = url.pathname === "/destroy" && request.method === "DELETE";
    if (this.inTrash() && !destroy) return Response.json({ error: "This company was deleted." }, { status: 410 });
    await this.ensureInit(destroy);
    // Counted visits are written before anything (the admin API, the MCP
    // tools) reads numbers; serving doesn't wait for it
    if (url.pathname !== "/app-serve" && this.analyticsBuffer.size) this.flushAnalytics();

    // DELETE /destroy — wipe all DO data
    if (destroy) {
      // What is in the trash goes first (apps' objects and repos live
      // outside this DO)
      await (await this.trash()).purgeAll();
      sql.exec("DELETE FROM document");
      sql.exec("DELETE FROM task");
      sql.exec("DELETE FROM chat_message");
      sql.exec("DELETE FROM email");
      sql.exec("DELETE FROM card");
      sql.exec("DELETE FROM company_log");
      sql.exec("DELETE FROM mail_quota");
      // How its email arrived stays in D1 for 90 days (mail-record.ts): the last counts
      // first (D1 failing doesn't stop the delete)
      await this.copyMailNow().catch((e) => console.error("mail record not copied before the delete", String(e).slice(0, 200)));
      clearMailRecord(sql);
      sql.exec("DELETE FROM company_secret");
      sql.exec("DELETE FROM company_secret_use");
      sql.exec("DELETE FROM company_secret_retired");
      sql.exec("DELETE FROM app_secret");
      sql.exec("DELETE FROM secret_setting");
      sql.exec("DELETE FROM account_secret_kept");
      sql.exec("DELETE FROM bash_net_log");
      // The old repos host's sign-in handoffs (no longer made: repos-host.ts)
      sql.exec("DROP TABLE IF EXISTS repo_handoff");
      clearAnalytics(sql);
      this.apps.destroyAll();
      // Its Git repos go too (Artifacts storage is billed)
      const destroyedId = (await this.ctx.storage.get("companyId")) as string | undefined;
      await (await late()).deleteAllRepos(sql, repoStore(this.env, this.region()), this.env.DB, destroyedId);
      if (destroyedId && this.env.DB) await writeRepoIndex(this.env.DB, destroyedId, []).catch((e) => console.error("repo index not cleared", String(e).slice(0, 200)));
      // Its apps in the index of App Provenance, only if it ever had one there
      if (destroyedId && this.env.DB && (await this.ctx.storage.get("provenanceIndex")) !== undefined)
        await (await late()).writeProvenanceIndex(this.env.DB, destroyedId, []).catch((e) => console.error("provenance index not cleared", String(e).slice(0, 200)));
      // Its skills' rows, only if it ever had an index (most companies never do)
      if (destroyedId && this.env.DB && (await this.ctx.storage.get("skillGate")) !== undefined)
        await (await late()).writeSkillIndex(this.env.DB, destroyedId, []).catch((e) => console.error("skill index not cleared", String(e).slice(0, 200)));
      // Its apps' objects are wiped on their own: with more than one
      // invocation reaches, the list of them stays until the alarm has
      // done it (wipeDestroyed)
      if (this.apps.sweepPending()) {
        await this.keepOnlySweep();
        await this.wipeDestroyed().catch((e) => console.error("objects not swept", String(e).slice(0, 200)));
      } else await this.deleteEverything();
      this.repoIndexWritten = undefined;
      this.provenanceWritten = undefined;
      return Response.json({ ok: true });
    }

    // --- Apps (see apps.ts). /app-serve is internal (forwardToApp in
    // app-edge.ts; nothing calls it since the company AI is gone). Apps are
    // served at the edge, which reaches this DO by RPC (appEdge* above) ---
    if (url.pathname === "/app-serve") {
      return this.apps.serveFromWorker(request);
    }
    if (url.pathname === "/apps" && request.method === "GET") {
      return Response.json({ apps: await this.appsList(request) });
    }
    // --- Stripe events for the company's apps (internal: the worker calls
    // them for the Connect webhook, see stripe-connect.ts) ---
    if (url.pathname === "/stripe/targets" && request.method === "POST") {
      const b = await request.json<{ mode?: string; type?: string }>().catch(() => ({}) as { mode?: string; type?: string });
      const mode = b.mode === "live" ? "live" : "test";
      return Response.json({ targets: typeof b.type === "string" ? this.apps.stripeWebhookTargets(mode, b.type) : [] });
    }
    // An app's live request that needs the founder's approval (AppGateway,
    // stripe-proxy.ts): the card, and the answer the app gets
    if (url.pathname === "/stripe/approval" && request.method === "POST") {
      const b = await request.json<{ held?: any; holder?: unknown; kind?: any }>().catch(() => ({}) as { held?: any; holder?: unknown; kind?: any });
      const h = b.held;
      const holder = typeof b.holder === "string" ? b.holder : "";
      if (!/^app:[a-z0-9-]+:production$/.test(holder) || !h || typeof h.method !== "string" || typeof h.path !== "string" || typeof h.query !== "string" || typeof h.body !== "string") {
        return Response.json({ error: { type: "invalid_request_error", message: "Bad approval request." } }, { status: 400 });
      }
      const companyId = ((await this.ctx.storage.get("companyId")) as string) || "";
      if (!companyId) return Response.json({ error: { type: "api_error", message: "Unknown company." } }, { status: 500 });
      return (await late()).askApproval(
        { sql, env: this.env, companyId, slug: await this.slug(request) },
        { method: h.method, path: h.path, query: h.query, body: h.body },
        holder,
        b.kind && typeof b.kind.kind === "string" && Array.isArray(b.kind.reasons) ? { kind: b.kind.kind.slice(0, 500), reasons: b.kind.reasons.map(String).slice(0, 10) } : undefined
      );
    }
    if (url.pathname === "/stripe/deliver" && request.method === "POST") {
      const b = await request.json<{ app?: string; env?: string; payload?: string }>().catch(() => ({}) as { app?: string; env?: string; payload?: string });
      if (typeof b.app !== "string" || typeof b.payload !== "string") return Response.json({ error: "app and payload are required" }, { status: 400 });
      return Response.json(await this.apps.deliverStripeEvent(b.app, b.env === "production" ? "production" : "preview", b.payload, await this.slug(request)));
    }
    // --- Phone (internal: phone-hook.ts forwards Twilio's checked requests
    // to an app; phone.ts says when the apps' key changed) ---
    if (url.pathname === "/phone/deliver" && request.method === "POST") {
      const b = await request.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
      if (typeof b.app !== "string" || typeof b.path !== "string") return Response.json({ error: "app and path are required" }, { status: 400 });
      return Response.json(
        await this.apps.deliverPhone(
          b.app,
          b.env === "preview" ? "preview" : "production",
          { method: String(b.method || "POST"), path: b.path, query: String(b.query || ""), contentType: String(b.contentType || ""), body: String(b.body ?? "") },
          await this.slug(request)
        )
      );
    }
    // --- Mail to an app (internal: email/app-email.ts): the email for its
    // handler (EMAIL_OP's body, streamed on), or, with `why`, a line in its
    // log: the company inbox has it instead ---
    if (url.pathname === "/app-email" && request.method === "POST") {
      const [app, rule, why] = ["app", "rule", "why"].map((k) => url.searchParams.get(k) || "");
      return Response.json(why ? await this.apps.emailKept(app, rule, why) : await this.apps.deliverEmail(app, rule, request.body, Number(request.headers.get("x-mail-size")), request.headers.get("x-mail-note")));
    }
    if (url.pathname === "/phone/changed" && request.method === "POST") {
      // (also the switch "Only use providers with a data processing agreement": its apps' phone keys, subprocessors.ts,
      // and the owner's block of services outside the EU, outside-eu.ts: this object's copy
      // of it, so it holds, or is lifted, at once)
      forgetSwitch();
      forgetOutsideEu();
      forgetDpaWaits();
      this.apps.phoneChanged();
      return Response.json({ ok: true });
    }
    // GET /app-logs?app=<name>&env=production|preview&limit=50 — the last
    // log lines of one app environment, for the admin API
    if (url.pathname === "/app-logs" && request.method === "GET") {
      const app = url.searchParams.get("app") || "";
      const env = url.searchParams.get("env") === "preview" ? "preview" : "production";
      if (!validAppName(app)) return Response.json({ error: "Unknown app" }, { status: 400 });
      const out = this.apps.dashboardLogs(app, env, Number(url.searchParams.get("limit")) || 50);
      return Response.json(out, { status: "error" in out ? 404 : 200 });
    }
    // Admin kill switch (internal: the admin API calls it)
    const appToggle = url.pathname.match(/^\/apps\/([^/]+)\/(disable|enable)$/);
    if (appToggle && request.method === "POST" && validAppName(appToggle[1])) {
      const b = await request.json<{ reason?: string }>().catch(() => ({}) as { reason?: string });
      const out = this.apps.setDisabled(appToggle[1], appToggle[2] === "disable", b.reason);
      const visitors = out.error ? null : await this.apps.near.told();
      if (visitors) out.visitors = visitors;
      return Response.json(out, { status: out.error ? 404 : 200 });
    }

    // POST /admin/eval-init: an eval company (evals.ts): its metadata and
    // optional seed documents
    if (url.pathname === "/admin/eval-init" && request.method === "POST") {
      const b = await request.json<{
        companyId: string;
        companySlug: string;
        companyName: string;
        userEmail?: string;
        userName?: string;
        documents?: { title?: unknown; content?: unknown }[];
      }>();
      if (!b?.companyId) return Response.json({ error: "companyId is required" }, { status: 400 });
      const docs = (Array.isArray(b.documents) ? b.documents : []).slice(0, 20);
      for (const d of docs) {
        if (typeof d?.title !== "string" || !d.title.trim() || typeof d.content !== "string") {
          return Response.json({ error: "documents need a title and text content" }, { status: 400 });
        }
        if (d.content.length > 1_500_000) return Response.json({ error: `document ${d.title} is too large` }, { status: 400 });
      }
      await this.ctx.storage.put({
        companyId: b.companyId,
        companySlug: b.companySlug,
        companyName: b.companyName,
        userEmail: b.userEmail || "",
        userName: b.userName || "",
        evalCompany: true
      });
      this.evalKnown = true;
      const now = new Date().toISOString();
      for (const d of docs) {
        sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", crypto.randomUUID(), String(d.title).trim(), d.content, now);
      }
      return Response.json({ ok: true, documents: docs.length });
    }

    // POST /init: a new company's metadata (companies.ts). Nothing runs by
    // itself: the founder's own agent does the setup work
    if (url.pathname === "/init" && request.method === "POST") {
      const body = await request.json<{
        companyId: string;
        companyName: string;
        companySlug: string;
        userEmail?: string;
        userName?: string;
      }>();
      await this.ctx.storage.put({
        companyId: body.companyId,
        companySlug: body.companySlug,
        companyName: body.companyName,
        userEmail: body.userEmail || "",
        userName: body.userName || ""
      });
      mcpNote({ sql, onDataChange: (type) => this.onTaskData(type) }, "created this company. No setup tasks run: the founder's own agent does that work");
      return Response.json({ ok: true, tasks_created: 0 });
    }

    // POST /owner: an agent trial's company was claimed (mcp-trial.ts): the
    // founder's address and name, so their email (budget, posts) reaches
    // them. Internal: only the worker calls it, after the claim
    if (url.pathname === "/owner" && request.method === "POST") {
      const body = await request.json<{ userEmail?: unknown; userName?: unknown }>().catch(() => ({}) as { userEmail?: unknown; userName?: unknown });
      await this.ctx.storage.put({ userEmail: String(body.userEmail || "").slice(0, 320), userName: String(body.userName || "").slice(0, 200) });
      mcpNote({ sql, onDataChange: (type) => this.onTaskData(type) }, "the founder kept this company: an agent started it as a trial");
      // The founder's account secrets reach it only once they turn them on (secrets.ts)
      await this.apps.ownerChanged().catch((e) => console.error("owner: account secrets not reread", String(e).slice(0, 120)));
      // Its addresses move from the trials' firmkit.dev to its brand's apps
      // domain now (apps.ts sitesDomain), not when the cache would expire
      await this.apps.ownDomains(true).catch((e) => console.error("owner: apps' addresses not reread", String(e).slice(0, 120)));
      // New preview tokens: the agent that made the trial knew the old
      // preview addresses, and mustn't see the founder's later previews
      try {
        if (this.hasApps()) this.apps.rotatePreviewTokens();
      } catch (e) {
        console.error("owner: preview tokens not rotated", String(e).slice(0, 120));
      }
      return Response.json({ ok: true });
    }
    // GET /trial-summary: what an agent trial made, for its claim page
    // (mcp-trial.ts): counts only
    if (url.pathname === "/trial-summary" && request.method === "GET") {
      const count = (table: string) => {
        try {
          return Number(([...sql.exec(`SELECT COUNT(*) AS n FROM ${table}`)][0] as { n?: number } | undefined)?.n) || 0;
        } catch {
          return 0;
        }
      };
      return Response.json({ documents: count("document"), apps: count("app") });
    }

    // --- The repo pages, the raw host and the clone proxy (repos-host.ts).
    // Internal: only the worker calls these, after it checked who asks ---
    if (url.pathname.startsWith("/repos-host/")) {
      return (await late()).handleRepoHostRoute(await this.repoCtx(request), request, url);
    }

    // GET /admin-data — the company's data for the admin API, bounded so
    // very large companies still load. Long texts are cut in SQL (with
    // `truncated` and the full `length`); ?full=1 returns documents and chat
    // in full.
    if (url.pathname === "/admin-data" && request.method === "GET") {
      const full = url.searchParams.get("full") === "1";
      const docMax = full ? null : 20_000;
      const documents = this.boundedRows("document", "content", docMax, "ORDER BY created_at DESC");
      const tasks = [...sql.exec("SELECT * FROM task ORDER BY created_at DESC")];
      const chat = this.boundedRows("chat_message", "content", docMax, "WHERE type = 'message' ORDER BY created_at ASC");
      const emails = this.boundedRows("email", "body", 5_000, "ORDER BY created_at DESC");
      const logs = this.boundedRows(
        "chat_message",
        "content",
        2_000,
        "WHERE type IN ('tool_call', 'tool_result') ORDER BY created_at DESC LIMIT 300"
      );
      const logsTotal = ([...sql.exec("SELECT COUNT(*) AS n FROM chat_message WHERE type IN ('tool_call', 'tool_result')")][0] as any).n;
      const apps = await this.appsList(request);
      // The AI's bash requests (host, path without query, status, bytes)
      // and the secrets' names, dates and recent hosts (never a value)
      const netLog = recentNetLog(sql, 100);
      const secrets = listSecrets(sql);
      return Response.json({ documents, tasks, chat, emails, logs, logsTotal, apps, netLog, secrets });
    }

    // POST /emails — insert an inbound email
    if (url.pathname === "/emails" && request.method === "POST") {
      const body = await request.json<{
        subject: string;
        body: string;
        from_addr: string;
        to_addr: string;
        reply_to?: string;
        origin?: string;
        /** An email from a customer that a person wrote (not automated) */
        needs_reply?: boolean;
        /** What the receiving server said (inbound-mail.ts authSummary) */
        auth?: string;
        /** The authenticated From of a person (fromAuthenticated) */
        contact?: string;
        /** A copy of someone's own mailbox (inbound-mail.ts copiedFrom) */
        copy?: { of?: unknown; sent?: unknown };
        message_id?: string;
        /** Resend's id of it: a second try of the same email
         *  (inbound-mail.ts) finds it by this and stores nothing */
        received_id?: string;
      }>();
      const before = body.received_id && [...sql.exec("SELECT id FROM email WHERE received_id = ?", body.received_id)][0];
      if (before) return Response.json({ id: before.id, before: true });
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const copyAddr = typeof body.copy?.of === "string" ? addressIn(body.copy.of) : "";
      const copy = copyAddr ? { of: copyAddr, sent: body.copy?.sent === true } : null;
      sql.exec(
        "INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at, auth, person, copy_of, message_id, received_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, body.subject, body.body, body.from_addr, body.to_addr, body.reply_to || null,
        // sent | founder | member (a colleague: internal, still untrusted
        // text for the AI) | external (from outside: untrusted for the AI)
        ["sent", "founder", "member", "external"].includes(body.origin || "") ? body.origin : "external",
        body.needs_reply ? 1 : 0,
        now,
        typeof body.auth === "string" ? body.auth.slice(0, 200) : null,
        // A person wrote it (not automated, not the founder): kept when needs_reply changes
        body.needs_reply ? 1 : 0,
        copy?.of || null,
        typeof body.message_id === "string" && /^<[^<>\s]{1,250}>$/.test(body.message_id) ? body.message_id : null,
        body.received_id || null
      );
      // A copy sent from the mailbox is the team's own mail to someone: no
      // contact, no answer to earlier outreach email
      if (body.origin === "external" && !copy?.sent) {
        try {
          // A person who wrote, as the receiving server proved: known (outreach.ts)
          if (typeof body.contact === "string" && body.contact) recordContact(sql, body.contact, "mail", now);
          // A clear stop blocks that address for the company and the
          // founder; a reply to earlier outreach email is tagged
          const r = outreachInbound(sql, { id, from_addr: body.from_addr, subject: body.subject, body: body.body, needs_reply: !!body.needs_reply }, !!body.contact);
          if (r.block) await this.blockForFounder(r.block.address, r.block.reason);
        } catch (e) {
          console.error("outreach reply check failed", String(e).slice(0, 200));
        }
        if (typeof body.contact === "string" && body.contact) this.countReply(body.contact);
      }
      return Response.json({ id, ...(copy ? { copy } : {}) });
    }

    return new Response("Not found", { status: 404 });
  }

  /** What repos.ts needs without a request (a move's steps, an app's live
   *  source: app-provenance.ts) */
  private async ownRepoCtx(companyId: string): Promise<RepoCtx> {
    return {
      sql: this.ctx.storage.sql,
      db: this.env.DB,
      artifacts: repoStore(this.env, this.region()),
      companyId,
      companySlug: (await this.storedSlug()) || "unknown",
      paidSubscriber: (await this.apps.tier()) === "paid",
      authSecret: this.env.BETTER_AUTH_SECRET,
      env: this.env
    };
  }

  /** What repos.ts needs, for owner requests (not for creating repos). */
  private async repoCtx(request: Request): Promise<RepoCtx> {
    return {
      sql: this.ctx.storage.sql,
      db: this.env.DB,
      artifacts: repoStore(this.env, this.region()),
      companyId: request.headers.get("x-company-id") || ((await this.ctx.storage.get("companyId")) as string) || "unknown",
      companySlug: await this.slug(request),
      companyName: request.headers.get("x-company-name") || ((await this.ctx.storage.get("companyName")) as string) || undefined,
      authSecret: this.env.BETTER_AUTH_SECRET,
      // (the files repo reads the stored files: files-repo.ts)
      env: this.env
    };
  }

  /** The company's trash with every kind's handler (trash.ts). */
  private async trash(request?: Request): Promise<CompanyTrash> {
    const companyId = request?.headers.get("x-company-id") || ((await this.ctx.storage.get("companyId")) as string) || this.ctx.id.toString();
    const slug = request ? await this.slug(request) : (await this.storedSlug()) || "unknown";
    const repo: RepoCtx = {
      sql: this.ctx.storage.sql,
      db: this.env.DB,
      artifacts: repoStore(this.env, this.region()),
      companyId,
      companySlug: slug,
      paidSubscriber: (await this.apps.tier()) === "paid",
      authSecret: this.env.BETTER_AUTH_SECRET
    };
    const { companyTrash } = await late();
    return companyTrash({ sql: this.ctx.storage.sql, env: this.env, companyId, apps: this.apps, repo, slug: () => slug, transact: (fn) => this.ctx.storage.transactionSync(fn) });
  }

  /** The company slug: from the request's header (mcp-apps.ts, the
   *  worker), else the stored one. */
  private async slug(request: Request): Promise<string> {
    return request.headers.get("x-company-slug") || (await this.storedSlug()) || "unknown";
  }

  /** The company slug for work without a request (alarms, budget alerts,
   *  admin runs): D1 is the truth, since a slug can change (updateCompany,
   *  or migration 0037 that turned "_" into "-"); the copy in storage is
   *  the fallback and is refreshed when it differs. "" when neither has one.
   *  D1 is read once per instance: a slug changed later (updateCompany) is
   *  written to storage too, so storage is right from then on. */
  private slugChecked = false;
  private async storedSlug(): Promise<string> {
    const stored = ((await this.ctx.storage.get("companySlug")) as string) || "";
    if (this.slugChecked) return stored;
    const companyId = (await this.ctx.storage.get("companyId")) as string | undefined;
    if (!companyId || !this.env.DB) return stored;
    try {
      const row = await this.env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
      this.slugChecked = true;
      if (!row?.slug) return stored;
      if (row.slug !== stored) await this.ctx.storage.put("companySlug", row.slug);
      return row.slug;
    } catch {
      return stored;
    }
  }

  /** The apps with their addresses (an active own domain where there is one). */
  private async appsList(request: Request) {
    const slug = await this.slug(request);
    await this.apps.ownDomains();
    return this.apps.list(slug);
  }

  /** The company website for cards and links: its slug and, when active,
   *  its own domain (cards.ts tags links to either). apps: as shown
   *  (shownOn, an MCP connection's apps domain). */
  private async site(request: Request, apps: CompanyApps = this.apps): Promise<SiteRef> {
    const slug = await this.slug(request);
    return { slug, domain: (await apps.ownDomains())[MAIN_APP]?.production || null, sitesDomain: apps.sitesDomain() };
  }

  /** An eval company (evals.ts, made by POST /admin/api/eval/company). */
  private async isEvalCompany(): Promise<boolean> {
    if (this.evalKnown !== null) return this.evalKnown;
    if ((await this.ctx.storage.get("evalCompany")) === true) return (this.evalKnown = true);
    // Also from D1 (eval_company), in case the flag never reached this
    // object; only a definite answer is kept
    const companyId = (await this.ctx.storage.get("companyId")) as string | undefined;
    if (!companyId) return false;
    const row = await this.env.DB.prepare(`SELECT 1 AS e FROM eval_company WHERE id = ?`).bind(companyId).first();
    this.evalKnown = !!row;
    if (row) await this.ctx.storage.put("evalCompany", true);
    return this.evalKnown;
  }
  private evalKnown: boolean | null = null;

  /** The apps used 80% of this month's included amount, or reached the
   *  budget (the included amount and, for a paid company, what the wallet
   *  may pay): the owner gets an email (platform address, once a month
   *  each, a stop once per reason: usage_alert) and a card on the
   *  dashboard. The account's free allowance used up (by all its companies
   *  together: apps.ts allowanceSpent): one email and card for them all. */
  private async budgetAlert(kind: "warn" | "reached", s: UsageStatus) {
    const sql = this.ctx.storage.sql;
    const slug = await this.storedSlug();
    const companyId = ((await this.ctx.storage.get("companyId")) as string) || "";
    // The texts are in the second part; the alert is claimed for the month
    // already, so a part that doesn't load still gets the card and email out
    const l = await late().catch((e) => (console.error("budget alert texts didn't load", String(e).slice(0, 120)), null));
    // Someone in the team pays (payer-of.ts): the email goes to them too, each their own text
    const who = await payerOf(this.env, companyId).catch(() => null);
    const pays =
      who?.arrangement
        ? await this.env.DB.prepare(`SELECT u.email, u.brand, c.name FROM "user" u, "company" c WHERE u.id = ? AND c.id = ?`).bind(who.userId, companyId).first<{ email: string; brand: string | null; name: string }>().catch(() => null)
        : null;
    const texts = pays && l ? l.payerAlertText(kind, s, { company: pays.name || slug, payer: pays.email, limitUsd: who!.limitCents! / 100, page: payerPageUrl(await companyBrand(this.env.DB, companyId), companyId) }) : null;
    // (the owner's own limit, without what a payer before them spent: wallet.ts skip)
    const cap = who && !pays && s.wallet && (await payersReady(this.env).catch(() => false)) ? await companyCap(this.env.DB, companyId).catch(() => s.wallet!.cap) : null;
    // A stop under the account's free allowance holds for all its companies
    // at once (the allowance and the wallet are the account's, a paused
    // wallet is our fault): one email, not one per company (24 Dec 2026: 33).
    // A company's own wallet cap, and a charge that failed in one company
    // (unchecked), stay per company.
    const accountStop = kind === "reached" && !!s.allowance && s.stop !== "cap" && s.stop !== "unchecked" && !!who && !who.arrangement;
    // The free allowance used while there is credit: nothing stops, so the
    // text is a note, not a warning (not read: the text for either)
    const credit = kind === "warn" && !!s.allowance && !!who && !pays && usdOf((await walletNumbers(this.env.DB, who.userId).catch(() => null))?.balance ?? 0) >= 0.01;
    const { title, line, next } =
      texts?.owner ??
      (l
        ? l.budgetAlertText(kind, cap === null ? s : { ...s, wallet: { ...s.wallet!, cap } }, { account: accountStop, credit })
        : kind === "reached"
          ? { title: "Your apps paused: this month's budget is reached", line: "Your apps used what this month allows, so their code is paused.", next: "In Claude, ask Open Polsia what costs most (appUsage) and how to start them again." }
          : { title: "Your apps used most of this month's budget", line: "Your apps used most of what this month allows.", next: "In Claude, ask Open Polsia what costs most (appUsage)." });
    // The free allowance is the account's: all its companies find it used up
    // within minutes. One email and card a month, not one per company.
    const shared =
      kind === "warn" && s.allowance && who && !who.arrangement
        ? `free_used:${who.userId}:${s.month}`
        : accountStop
          ? // per day for the wallet's stops: empty again after a top-up, or
            // paused again later, is told again; without a wallet once a month
            `stopped:${who!.userId}:${s.stop && s.stop !== "included" ? new Date().toISOString().slice(0, 10) : s.month}:${s.stop || "included"}`
          : null;
    const to = (await this.ctx.storage.get("userEmail")) as string;
    // Only a company that can send takes the account's claim
    const canSend = !!to && !!this.env.RESEND_API_KEY;
    const claimed = !!shared && canSend && (await claimAccountAlert(this.env.DB, shared));
    if (shared && canSend && !claimed) return;
    if (texts && pays && this.env.RESEND_API_KEY && (await reserveDailyCap(this.env.DB, "usage_email"))) {
      const t = texts.payer;
      await sendPlatformEmail(
        this.env.RESEND_API_KEY,
        { to: pays.email, subject: t.title, text: ["Hi,", "", t.line, "", t.next, "", "OpenPolsia"].join("\n"), look: { links: payerLinks(payerPageUrl(await companyBrand(this.env.DB, companyId), companyId)) }, brand: await companyBrand(this.env.DB, companyId) },
        `usage-payer-${kind}${s.stop ? "-" + s.stop : ""}-${companyId}-${who!.arrangement}-${s.month}`
      ).catch((e) => console.error("payer's budget email failed", String(e).slice(0, 120)));
    }
    try {
      asPlatform(() => createCard(sql, slug, { kind: "other", title, body: `${line}\n\n${next}` }));
    } catch (e) {
      console.error("budget card failed", String(e).slice(0, 200));
    }
    const sent =
      !!to &&
      !!this.env.RESEND_API_KEY &&
      (await reserveDailyCap(this.env.DB, "usage_email")) &&
      (await sendPlatformEmail(
        this.env.RESEND_API_KEY,
        { to, subject: title, text: ["Hi,", "", line, "", next, "", "OpenPolsia"].join("\n"), brand: await companyBrand(this.env.DB, companyId) },
        `usage-${kind}${s.stop && s.stop !== "included" ? "-" + s.stop : ""}-${companyId}-${s.month}`
      ));
    // (not sent: the account's next company that finds it tells them)
    // (only a claim this company took: another's stays)
    if (!sent && claimed) await releaseAccountAlert(this.env.DB, shared!);
  }

  /** A company's apps stopped because its usage couldn't be charged: an
   *  email to the admins (no D1 needed), once a month per company. */
  private async budgetUnchecked(s: UsageStatus, dbTrouble: boolean) {
    const id = ((await this.ctx.storage.get("companyId")) as string) || "";
    const why = dbTrouble ? "D1 gave no answer for too long" : "the draw itself fails (see the logs: wallet: draw failed, apps: allowance not drawn)";
    console.error(JSON.stringify({ budget_unchecked: id, db_trouble: dbTrouble, cost: s.cost, cap: s.cap }));
    await alertOwner(this.env, null, "Budget: a company's apps stopped, its usage couldn't be charged", `<p>Company ${id.replace(/[^\w-]/g, "")}: ${usd(s.cost)} used this month, ${usd(s.cap)} covered; ${why}. They start again with the first draw that works.</p>`);
  }

  /** An agent trial nobody claimed yet and that hasn't ended (agent_trial,
   *  mcp-trial.ts): its apps never go live (apps.ts liveLocked), also once
   *  it expired and waits for deletion. A D1 without the table: no trials;
   *  any other failure throws (liveLocked refuses then). */
  private async isUnclaimedAgentTrial(): Promise<boolean> {
    const companyId = (await this.ctx.storage.get("companyId")) as string;
    if (!companyId) return false;
    try {
      return !!(await this.env.DB.prepare(`SELECT 1 AS t FROM agent_trial WHERE company_id = ? AND claimed_at IS NULL AND ended_at IS NULL`).bind(companyId).first());
    } catch (e) {
      if (/no such table/i.test(String(e))) return false;
      throw e;
    }
  }

  /** The company's included usage comes from the account's free allowance
   *  (pricing.ts). Before v3's billing part only for a company with the paid
   *  limits: one without a card keeps the free included amount per company
   *  until then. Throws when D1 fails (the caller keeps what it knew). */
  private async allowanceMode(): Promise<boolean> {
    const companyId = (await this.ctx.storage.get("companyId")) as string;
    if (!companyId) return false;
    const r = await this.env.DB.prepare(`SELECT ${COMPANY_PAID_SQL(await payersReady(this.env))} AS ready FROM company c WHERE c.id = ?`).bind(companyId).first<{ ready: number }>();
    return !!r && (r.ready === 1 || pricingV3BillingOn(this.env));
  }

  /** The company has the paid limits (plan.ts COMPANY_PAID_SQL). */
  private async isPaid(): Promise<boolean> {
    const companyId = (await this.ctx.storage.get("companyId")) as string;
    if (!companyId) return false;
    const r = await this.env.DB.prepare(`SELECT ${COMPANY_PAID_SQL(await payersReady(this.env))} AS ok FROM company c WHERE c.id = ?`).bind(companyId).first<{ ok: number }>();
    return r?.ok === 1;
  }

  /** All rows of a table with one long text column cut to `max` characters
   *  inside SQL (so the full text is never loaded), plus `truncated` and the
   *  full `length`. `max` null returns the column in full. */
  private boundedRows(table: string, col: string, max: number | null, rest: string) {
    const sql = this.ctx.storage.sql;
    const cols = ([...sql.exec(`PRAGMA table_info(${table})`)] as any[]).map((c) =>
      c.name === col && max ? `substr(${col}, 1, ${max}) AS ${col}` : c.name
    );
    const rows = [...sql.exec(
      `SELECT ${cols.join(", ")}, length(${col}) AS length, ${max ? `length(${col}) > ${max}` : "0"} AS truncated FROM ${table} ${rest}`
    )] as any[];
    for (const r of rows) r.truncated = r.truncated === 1;
    return rows;
  }

  /** Make sure an alarm is set for the next cron of an app (app-crons.ts),
   *  the trash's next purge or the upkeep, without moving an earlier
   *  alarm. Called after live crons change outside the alarm (promote)
   *  and after a deletion. */
  private async ensureAlarm() {
    let at: number | null = null;
    const cronAt = this.apps.nextCronAt();
    if (cronAt !== null && (at === null || cronAt < at)) at = cronAt;
    // ... or the next purge of the trash
    const purgeAt = this.nextPurgeAt();
    if (purgeAt !== null && (at === null || purgeAt < at)) at = Math.max(purgeAt, Date.now() + 1000);
    // ... at most a day away while the company has apps (upkeep)
    const upkeepAt = this.upkeepAt();
    if (upkeepAt !== null && (at === null || upkeepAt < at)) at = upkeepAt;
    // ... or the next scheduled post
    const postAt = this.nextPostAt();
    if (postAt !== null && (at === null || postAt < at)) at = Math.max(postAt, Date.now() + 1000);
    // ... or the next batch of a newsletter being sent (newsletter.ts)
    const listAt = this.newsletterAt();
    if (listAt !== null && (at === null || listAt < at)) at = Math.max(listAt, Date.now() + 1000);
    // ... or the next step of a bulk import (import-jobs.ts)
    const jobAt = this.importJobAt();
    if (jobAt !== null && (at === null || jobAt < at)) at = Math.max(jobAt, Date.now() + 1000);
    const want = earlierAlarm(await this.ctx.storage.getAlarm(), at);
    if (want !== null) await this.ctx.storage.setAlarm(want);
  }

  /** One step of a bulk import (import-jobs.ts) and of a background move
   *  (app-move-job.ts), then the alarm for the next; their errors end in
   *  the job's row, never in the alarm. */
  private async importJobStep(): Promise<void> {
    if (!this.hasApps()) return;
    try {
      await this.apps.importJobTick();
    } catch (e) {
      console.error("import job step failed", String(e).slice(0, 200));
    }
    if (this.apps.moveOut?.jobNextAt() != null) await late().then((l) => l.moveJobOf(this.env, this.ctx, this)).catch((e) => console.error("move job step failed", String(e).slice(0, 200)));
    const job = earlierAlarm(await this.ctx.storage.getAlarm(), this.importJobAt());
    if (job !== null) await this.ctx.storage.setAlarm(Math.max(job, Date.now() + 1000));
  }

  /** When a running bulk import or background move has its next step (ms), or null. */
  private importJobAt(): number | null {
    try {
      const at = this.hasApps() ? Math.min(this.apps.importJobNextAt() ?? Infinity, this.apps.moveOut.jobNextAt() ?? Infinity) : Infinity;
      return at < Infinity ? at : null;
    } catch {
      return null;
    }
  }

  /** When a newsletter being sent has its next batch (ms), or null. */
  private newsletterAt(): number | null {
    try {
      return this.hasApps() ? this.apps.newsletter.nextAt() : null;
    } catch {
      return null;
    }
  }

  /** When the next item in the trash is due to be deleted for good (ms), or null. */
  private nextPurgeAt(): number | null {
    try {
      const r = [...this.ctx.storage.sql.exec("SELECT MIN(purge_at) AS at FROM trash")][0] as { at: string | null } | undefined;
      return r?.at ? Date.parse(r.at) : null;
    } catch {
      return null;
    }
  }

  /** Crons of worker apps run like routines: only while the owner passes
   *  the gate (isPaid). */
  private async cronsAllowed(): Promise<boolean> {
    // A yes is trusted a few minutes: a cron every minute doesn't ask D1
    // every minute (a no pauses the crons, so it is never cached)
    if (Date.now() - this.cronsAllowedAt < CRON_LIMITS.allowedCacheMs) return true;
    const ok = await this.cronsAllowedNow();
    this.cronsAllowedAt = ok ? Date.now() : 0;
    return ok;
  }
  private cronsAllowedAt = 0;

  /** No plan slots: the same gate as worker apps. */
  private cronsAllowedNow(): Promise<boolean> {
    return this.isPaid();
  }

  /** The posts that wait, on the founder's /approvals (post-approval.ts
   *  postsWaiting), one after the other */
  private postsListed: Promise<void> = Promise.resolve();
  private listPosts(): void {
    this.postsListed = this.postsListed
      .then(async () => {
        const id = (await this.ctx.storage.get("companyId")) as string | undefined;
        if (id) await (await late()).postsWaiting(this.env.DB, id, this.ctx.storage.sql);
      })
      .catch((e) => console.error("waiting posts not listed", String(e).slice(0, 120)));
    this.ctx.waitUntil(this.postsListed);
  }

  /** A tool changed company data: something deleted into the trash needs
   *  the alarm for its purge. */
  private onTaskData(type: string) {
    // A post scheduled, moved or cancelled (social-posts.ts): the alarm follows
    if (type === "card" || type === "schedule") this.listPosts();
    if (type === "trash" || type === "schedule") this.ensureAlarm().catch((e) => console.error("ensureAlarm failed", String(e).slice(0, 200)));
  }

  /** A deleted company with objects still to wipe: everything goes but
   *  that list (and the id they are found by). */
  private async keepOnlySweep() {
    const sql = this.ctx.storage.sql;
    // First: from here on the alarm finishes it, also after a restart
    await this.ctx.storage.put(DESTROYED_KEY, true);
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    const tables = [...sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'")] as unknown as { name: string }[];
    for (const { name } of tables) {
      if (name === "app_object_sweep" || /^(_cf_|sqlite_)/i.test(name)) continue;
      sql.exec(`DROP TABLE IF EXISTS "${name.replace(/"/g, '""')}"`);
    }
    for (;;) {
      const keys = [...(await this.ctx.storage.list({ limit: 128 })).keys()].filter((k) => k !== "companyId" && k !== DESTROYED_KEY);
      if (!keys.length) break;
      await this.ctx.storage.delete(keys);
    }
  }

  /** All storage, and the alarm: deleteAll leaves that one (our
   *  compatibility date), and it would make the tables again. */
  private async deleteEverything() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** The alarm of a deleted company: the rest of its apps' objects, then
   *  the list itself. False for every other company. */
  private async wipeDestroyed(): Promise<boolean> {
    if (!(await this.ctx.storage.get(DESTROYED_KEY))) return false;
    await this.apps.sweepObjects();
    if (this.apps.sweepPending()) return true;
    await this.deleteEverything();
    return true;
  }

  async alarm() {
    // A deleted company's wipe first: deleting is safe in any region, and a
    // destroyed object (no row, maybe no companyId) would fail the region
    // check forever. Before ensureInit, which would make its tables again.
    if (await this.wipeDestroyed()) return;
    await this.regionGate();
    // In the trash: only what still has to stop
    if (this.inTrash()) {
      await this.apps.sweepObjects();
      this.apps.near.retry();
      return;
    }
    // A fresh instance's ensureInit leaves the cron alarm to this handler
    // (it would set a past one: the cron that is due right now)
    this.inAlarm = true;
    try {
      await this.ensureInit();
    } finally {
      this.inAlarm = false;
    }
    // Counted visits are written, and old numbers removed (once a day); so
    // are app log lines, and the usage that waits
    this.flushAnalytics();
    this.apps.writeHeld();
    // Addresses mailed more than a week ago (app-mail.ts)
    try {
      this.apps.mail.prune();
    } catch (e) {
      console.error("app mail prune failed", String(e).slice(0, 200));
    }
    // Source repos follow their apps; statements that wait are tried (app-provenance.ts)
    this.apps.sourceCheck();
    // Old app database copies past their days after the move (apps.ts)
    try {
      this.apps.sweepRetiredFacets();
    } catch (e) {
      console.error("retired facets sweep failed", String(e).slice(0, 200));
    }
    // The crons of worker apps that are due run (and ones that come due
    // meanwhile, on time); then the alarm is set for the next (app-crons.ts).
    // Beside the rest of the alarm: slow runs don't hold up posts or a
    // newsletter batch
    const crons = alarmWithCrons({
      runDueCrons: () => this.apps.startDueCrons(() => this.cronsAllowed()),
      nextCronAt: () => this.apps.nextCronAt(),
      // A bulk import's step (up to IMPORT_JOB_LIMITS.stepMs) as the task
      // part: crons that come due meanwhile still run on time
      // ... and the videos on their way to a network (uploadStep)
      runTasks: async () => void (await Promise.all([this.importJobStep(), this.uploadStep()])),
      getAlarm: () => this.ctx.storage.getAlarm(),
      setAlarm: (at) => this.ctx.storage.setAlarm(at)
    });
    // Upkeep again in a day at most, while the company has apps
    const upkeep = earlierAlarm(await this.ctx.storage.getAlarm(), this.upkeepAt());
    if (upkeep !== null) await this.ctx.storage.setAlarm(upkeep);
    // The trash: what is past its 7 days is deleted for good, and the alarm
    // comes back for the next one (trash.ts)
    this.ctx.waitUntil(
      (async () => {
        const purgeAt = this.nextPurgeAt();
        if (purgeAt !== null && purgeAt <= Date.now()) await (await this.trash()).purgeDue();
        const next = earlierAlarm(await this.ctx.storage.getAlarm(), this.nextPurgeAt());
        if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
      })().catch((e) => console.error("trash purge failed", String(e).slice(0, 200)))
    );
    // Scheduled posts whose time has come, within the alarm (each claimed
    // once: an eviction mid-post leaves it 'sending' with its _firedAt,
    // which the restart hands back to the founder); then the alarm for the next
    try {
      await this.postScheduled();
    } catch (e) {
      this.postsWaitUntil = Date.now() + POSTS_RETRY_MS;
      console.error("scheduled posts failed", String(e).slice(0, 200));
    }
    const nextPost = this.nextPostAt();
    if (nextPost !== null) {
      const want = earlierAlarm(await this.ctx.storage.getAlarm(), Math.max(nextPost, Date.now() + 1000));
      if (want !== null) await this.ctx.storage.setAlarm(want);
    }
    // The apps' usage to D1 and back (at most every few minutes)
    this.ctx.waitUntil(this.apps.mirrorUsageNow().catch((e) => console.error("usage mirror failed", String(e).slice(0, 200))));
    // How the company's email arrives, to D1 (mail-record.ts)
    this.copyMailSoon();
    // Regions that didn't confirm a change (app-region.ts)
    this.apps.near.retry();
    // Objects still to stop after the budget was reached (in batches)
    this.ctx.waitUntil(this.apps.stopObjects());
    // Deleted apps' objects still to stop or wipe (in batches too)
    this.ctx.waitUntil(this.apps.sweepObjects().catch((e) => console.error("objects not swept", String(e).slice(0, 200))));
    // A newsletter being sent: its next batch, and the alarm for the one after
    if (this.hasApps()) {
      try {
        await this.apps.newsletter.tick();
      } catch (e) {
        console.error("newsletter batch failed", String(e).slice(0, 200));
      }
      const next = earlierAlarm(await this.ctx.storage.getAlarm(), this.newsletterAt());
      if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
    }
    // The trash purged a repo, or this DO hasn't written its list yet
    this.ctx.waitUntil(this.syncRepoIndex().catch(() => {}));
    await crons;
  }
}
