// Which version of an app is live, near the visitor. A company's object is
// in one place, often on another continent than its visitors; with APP_NEAR
// (app-copies.ts nearOn) an isolate asks a small object in its own region:
//
//   isolate ─ record ─▶ AppRegion (one per company and region) ─▶ company DO
//           ─ files, code ─▶ Workers KV (app-copies.ts) ─▶ company DO
//
// Three parts: NearControl, the company's door as the edge then uses it;
// AppRegion, the object; RegionPush, the company DO's side.
//
// Most sites are quiet, so AppRegion answers at once from what it stored, also
// hours later, and asks the company DO in the background once a record is
// refreshMs old. That is right because a change can't get lost:
// - a region is registered with the company DO (app_region) by each time it
//   asks, and serves a record for leaseMs after that at most. The company DO
//   keeps the registration longer (rowMs): no region serves what it isn't
//   told about;
// - recordsChanged marks the company as owing a push (app_near_owed) in the
//   same step as the change. That goes when every region confirmed the
//   records that differ from what it has; the alarm tries until then, also
//   after a restart;
// - records have a number that only goes up per app environment (number): an
//   answer or push that is late never replaces a newer one, and an isolate
//   that knows a newer one than its region asks the company DO.
// What changes without recordsChanged (the plan, the daily limit, account
// secrets) is seen by that background check: one visit may get the state
// before. Not a stop that ended (a budget, a limit, no card): such a record
// isn't served once it is refreshMs old. An isolate keeps a record 2 s, so a deploy is seen everywhere that
// long after the push; the tools wait for the push (told) and say so when a
// region didn't confirm it.
//
// It also has the company's addresses (host-near.ts): read from D1 itself in
// the background as visits come by, in memory only, and used for hostsMs
// after that read, as long as an isolate keeps an address. So nobody has to
// tell it of a change, and none can get lost.
//
// Turned off for a company, its regions are told to forget at its next
// change, so nothing old is there when it is turned on again.

import { firstHere } from "../../platform/fresh-server";
import { DurableObject } from "cloudflare:workers";
import { OneAtATime } from "../../platform/one-at-a-time";
import type { Env } from "../../platform/types";
import { codeId, dropCode, dropCopies, nearCode, nearFile, nearOn, within, writeCode, writeFiles, type BuiltCode } from "./app-copies";
import type { EdgeControl } from "./app-edge";
import type { AppEnv, AppRecord, EdgeReport, RecordVersion, SandboxCode } from "./app-serve";
import { companyHosts, listedFacts, type AskHost, type CompanyHosts, type HostFacts } from "./host-lookup";
import type { StaticSignup } from "./static-signups";
import { companyDo, type CompanyRegion } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

declare module "../../platform/types" {
  interface Env {
    /** Apps' records near their visitors (app-region.ts) */
    APP_REGION?: DurableObjectNamespace;
  }
}

export const REGION_LIMITS = {
  /** A region checks a record older than this in the background ... */
  refreshMs: 60_000,
  /** ... and serves one at most this long after it last asked; the company
   *  DO tells it of changes for longer (it notes when one asked once an hour,
   *  and their clocks may differ) */
  leaseMs: 24 * 3_600_000,
  rowMs: 26 * 3_600_000,
  noteMs: 3_600_000,
  /** An isolate waits this long for its region, then asks the company DO */
  askMs: 300,
  /** Each region has this long for a push; tried again after retryMs, then
   *  each time twice as long, up to retryMaxMs */
  pushMs: 2_000,
  retryMs: 5_000,
  retryMaxMs: 600_000,
  /** The copy of replaced code is deleted again after this: later than any
   *  isolate that still had the old record could write it back */
  codeLateMs: 600_000,
  /** The code's new copy comes before the push, if it takes no longer */
  copyMs: 800,
  /** The company's addresses are used this long after they were read (not
   *  longer than EDGE_LIMITS.hostMs), and read again after hostsReadMs */
  hostsMs: 10_000,
  hostsReadMs: 5_000
};

/** n: for companies with APP_NEAR; not in the stamp. */
interface Numbered {
  n?: number;
}
export type NearRecord = AppRecord & Numbered;
export type NearUnchanged = { unchanged: true; stamp: string } & Numbered;

/** The company DO's methods used here (company-do.ts). */
export interface NearFar extends EdgeControl {
  appNearRecord(app: string, env: AppEnv, known: string | undefined, region: string): Promise<NearRecord | NearUnchanged>;
  appNearCode(app: string, env: AppEnv, versionId: string): Promise<BuiltCode>;
}

/** rec null: still the stamp that was asked with. */
export type RegionAnswer = { rec: NearRecord | null; stamp: string } & Numbered;
export interface RegionDoor {
  ask(companyId: string, region: string, app: string, env: AppEnv, known?: string): Promise<RegionAnswer | null>;
  push(rec: NearRecord): Promise<void>;
  forget(): Promise<void>;
  host(companyId: string, ...of: Parameters<AskHost>): Promise<HostFacts | null>;
}

/** Says no to visitors, and can end without a push (a new day or month). */
const stops = (r: AppRecord) => r.overLimit || !!r.budget || !!r.full || (r.version?.kind === "worker" && !r.version.loaderId);

/** a is from before b. */
const before = (a: Numbered, b: Numbered) => a.n !== undefined && b.n !== undefined && a.n < b.n;

// ---------- Regions ----------

const MIDDLE_EAST = new Set("AE BH IL IQ IR JO KW LB OM PS QA SA SY YE".split(" "));
const EASTERN_EUROPE = new Set("AL BA BG BY CY CZ EE FI GR HR HU LT LV MD ME MK PL RO RS RU SI SK TR UA XK".split(" "));

/** The region of a request, as Cloudflare names places for objects. */
export function regionOf(cf: unknown): DurableObjectLocationHint {
  const c = (cf || {}) as { continent?: string; country?: string; longitude?: string };
  if (c.country && MIDDLE_EAST.has(c.country)) return "me";
  switch (c.continent) {
    case "NA":
      return Number(c.longitude) < -100 ? "wnam" : "enam";
    case "SA":
      return "sam";
    case "AS":
      return "apac";
    case "OC":
      return "oc";
    case "AF":
      return "afr";
  }
  return c.country && EASTERN_EUROPE.has(c.country) ? "eeur" : "weur";
}

export function regionStub(env: Env, companyId: string, region: string): RegionDoor {
  const ns = env.APP_REGION!;
  // The hint counts for the first get only: that is when it is made
  return ns.get(ns.idFromName(`${companyId}:${region}`), { locationHint: region as DurableObjectLocationHint }) as unknown as RegionDoor;
}

// ---------- The edge's side ----------

/** The company's door for one request of the edge: its region and the copies
 *  first, the company DO (far) for all else and when they fail. */
export class NearControl implements EdgeControl {
  /** Who answered this request (app-timing.ts) */
  from: { record?: "region" | "company"; code?: "copy" | "company" } = {};
  constructor(
    private env: Env,
    private companyId: string,
    private far: NearFar,
    private hold: (p: Promise<unknown>) => void,
    private region: string,
    private appEnv: AppEnv
  ) {}

  async record(app: string, env: AppEnv, known?: NearRecord): Promise<NearRecord | NearUnchanged> {
    if (this.env.APP_REGION) {
      try {
        const a = await within(regionStub(this.env, this.companyId, this.region).ask(this.companyId, this.region, app, env, known?.stamp), REGION_LIMITS.askMs);
        const behind = !!a && !!known && a.stamp !== known.stamp && before(a, known);
        if (a && !behind) {
          this.from.record = "region";
          return a.rec ?? { unchanged: true, stamp: a.stamp, n: a.n };
        }
      } catch {
        // Down, slow or just being made: the company DO
      }
    }
    this.from.record = "company";
    return this.far.appEdgeRecord(app, env, known?.stamp);
  }

  code(app: string, env: AppEnv, v: Pick<RecordVersion, "id" | "loaderId" | "copy">): Promise<SandboxCode> {
    const id = codeId(v);
    this.from.code = id ? "copy" : "company";
    if (!id) return this.far.appEdgeCode(app, env, v.id);
    const far = () => {
      this.from.code = "company";
      return this.far.appNearCode(app, env, v.id);
    };
    return nearCode(this.env, { companyId: this.companyId, app, env, id }, far, this.hold);
  }

  appEdgeFile(filesId: string, path: string) {
    return nearFile(this.env, this.appEnv, this.companyId, filesId, path, () => this.far.appEdgeFile(filesId, path), this.hold);
  }
  appEdgeRecord(app: string, env: AppEnv, known?: string) {
    return this.far.appEdgeRecord(app, env, known);
  }
  appEdgeCode(app: string, env: AppEnv, versionId: string) {
    return this.far.appEdgeCode(app, env, versionId);
  }
  appEdgeReport(report: EdgeReport) {
    return this.far.appEdgeReport(report);
  }
  appStaticSignup(app: string, env: AppEnv, signup: StaticSignup, visitor: string) {
    return this.far.appStaticSignup(app, env, signup, visitor);
  }
}

// ---------- The object ----------

interface Held {
  rec: NearRecord;
  /** When this region last asked the company DO about it: the lease. 0: a
   *  push came first, or the app isn't there: not served */
  at: number;
}

const recKey = (app: string, env: AppEnv) => `rec/${env}/${app}`;

export class AppRegion extends DurableObject<Env> implements RegionDoor {
  private recs = new Map<string, Held>();
  private checks = new OneAtATime<void>(30_000);
  private cleanup = false;
  private hosts: { got: CompanyHosts; at: number } | null = null;
  private hostsAsked = -Infinity;

  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
  }

  /** The record of an app environment; null: none it may serve, the isolate
   *  asks the company DO itself (and this region does for the next one). */
  async ask(companyId: string, region: string, app: string, env: AppEnv, known?: string): Promise<RegionAnswer | null> {
    this.readHosts(companyId);
    const key = recKey(app, env);
    const held = await this.held(key);
    const age = held ? Date.now() - held.at : Infinity;
    if (age >= REGION_LIMITS.refreshMs) {
      const check = this.checks.get(key, () => this.check(companyId, region, app, env, held?.rec), { keep: (p) => this.ctx.waitUntil(p) });
      this.ctx.waitUntil(check.catch((e) => console.error("app region: not checked", String(e).slice(0, 200))));
    }
    if (!held || age >= REGION_LIMITS.leaseMs || (age >= REGION_LIMITS.refreshMs && stops(held.rec))) return null;
    const { rec } = held;
    return { rec: rec.stamp === known ? null : rec, stamp: rec.stamp, n: rec.n };
  }

  /** What D1 said in the last hostsMs about an address of this company;
   *  null: ask D1. */
  async host(companyId: string, ...[by, value]: Parameters<AskHost>): Promise<HostFacts | null> {
    this.readHosts(companyId);
    return this.hosts && Date.now() - this.hosts.at < REGION_LIMITS.hostsMs ? listedFacts(this.hosts.got, by, value) : null;
  }

  /** In the background, one read per hostsReadMs, also when it fails. Its
   *  age counts from before the read. */
  private readHosts(companyId: string) {
    const at = Date.now();
    if (at - this.hostsAsked < REGION_LIMITS.hostsReadMs) return;
    this.hostsAsked = at;
    const read = async () => {
      const got = await companyHosts(this.env.DB, companyId);
      if (!this.hosts || this.hosts.at < at) this.hosts = { got, at };
    };
    this.ctx.waitUntil(read().catch((e) => console.error("app region: addresses not read", String(e).slice(0, 200))));
  }

  /** The company DO: this record changed. Stored before it is confirmed. */
  async push(rec: NearRecord): Promise<void> {
    await this.take(recKey(rec.app, rec.env), rec);
  }

  /** The company is gone, or APP_NEAR is off for it. */
  async forget(): Promise<void> {
    this.recs.clear();
    this.hosts = null;
    this.cleanup = false;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Nothing stays here once no record may be served anymore. */
  async alarm(): Promise<void> {
    const kept = (await this.ctx.storage.list({ prefix: "rec/" })) as Map<string, Held>;
    if ([...kept.values()].some((h) => Date.now() - h.at < REGION_LIMITS.leaseMs)) await this.ctx.storage.setAlarm(Date.now() + REGION_LIMITS.leaseMs);
    else await this.forget();
  }

  private async held(key: string): Promise<Held | undefined> {
    if (!this.recs.has(key)) {
      const kept = (await this.ctx.storage.get(key)) as Held | undefined;
      // (pushed meanwhile: that one)
      if (kept && !this.recs.has(key)) this.recs.set(key, kept);
    }
    return this.recs.get(key);
  }

  private async check(companyId: string, region: string, app: string, env: AppEnv, known?: NearRecord): Promise<void> {
    const key = recKey(app, env);
    const began = Date.now();
    const company = companyDo(this.env, companyId) as unknown as NearFar;
    const got = await company.appNearRecord(app, env, known?.stamp, region);
    if (got.n === undefined) {
      // No such app or company, or APP_NEAR is off for it: not registered
      if (this.recs.delete(key)) await this.ctx.storage.delete(key);
      return;
    }
    // (unchanged, maybe with a later number: it was another one meanwhile)
    await this.take(key, "unchanged" in got ? { ...known!, n: got.n } : got, began);
  }

  /** Keep a record unless the one here is newer; asked: when this region
   *  asked the company DO for it. */
  private async take(key: string, got: NearRecord, asked?: number): Promise<void> {
    const was = await this.held(key);
    const rec = was && before(got, was.rec) ? was.rec : got;
    this.recs.set(key, { rec, at: rec.found ? Math.max(was?.at ?? 0, asked ?? 0) : 0 });
    // (only a longer lease: no answer waits for that write)
    await this.ctx.storage.put(key, this.recs.get(key), { allowUnconfirmed: rec.n === was?.rec.n });
    if (this.cleanup) return;
    this.cleanup = true;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + REGION_LIMITS.leaseMs);
  }
}

// ---------- The company DO's side ----------

/** app_region: who is told of an app environment's changes: the record it
 *  confirmed (stamp; '': not known, a push is on its way or got lost) and
 *  when it last asked. app_near_owed: one row while regions may have to be
 *  told something, with a count of the changes. app_near: the record's number, and the
 *  code and files last copied. app_code_old: copies of code to delete. */
export const APP_REGION_SQL = `
  CREATE TABLE IF NOT EXISTS app_region (
    region TEXT NOT NULL, app TEXT NOT NULL, env TEXT NOT NULL,
    stamp TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (region, app, env)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS app_near_owed (id INTEGER PRIMARY KEY, changes INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_near (
    app TEXT NOT NULL, env TEXT NOT NULL, n INTEGER NOT NULL, stamp TEXT NOT NULL,
    code TEXT, files TEXT,
    PRIMARY KEY (app, env)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS app_code_old (
    id TEXT NOT NULL, app TEXT NOT NULL, env TEXT NOT NULL, at INTEGER NOT NULL, tried INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (id, app, env)
  ) WITHOUT ROWID;
`;

export const TOLD_LATE = "In some parts of the world the first visitors may still see the previous version: a server there didn't confirm the change yet. We keep trying until it does.";

interface PushHost {
  sql: any;
  env: Env;
  companyId(): Promise<string>;
  /** The company's region: its object's own id's (app-copies.ts nearOn) */
  region: CompanyRegion | null;
  record(app: string, env: AppEnv): Promise<NearRecord>;
  code(app: string, env: AppEnv, versionId: string): Promise<BuiltCode>;
  file(filesId: string, path: string): string | null;
  /** Where an app's versions have their files */
  filesIds(app: string): string[];
  alarmWithin(ms: number): Promise<void>;
  waitUntil(p: Promise<unknown>): void;
  /** The company is in the trash: no region has anything of it */
  off?(): boolean;
}

type Key = { app: string; env: AppEnv };

export class RegionPush {
  private again = false;
  private running: Promise<void> | null = null;
  /** Put live or on preview just now: copied also when no region has it */
  private fresh = new Map<string, Key>();
  private tries = 0;
  constructor(private o: PushHost) {}

  private rows<T>(q: string, ...a: unknown[]): T[] {
    return [...this.o.sql.exec(q, ...a)] as T[];
  }

  /** Any record may have changed. Synchronous up to the mark: it is stored
   *  with the change itself, or neither is. */
  changed(key?: Key) {
    const on = !!this.o.env?.APP_NEAR;
    if (on && key) this.fresh.set(`${key.env}/${key.app}`, key);
    if (this.rows("SELECT 1 FROM app_region LIMIT 1").length) this.owe();
    else if (!on && !this.rows("SELECT 1 FROM app_near WHERE code IS NOT NULL LIMIT 1").length) return;
    this.start();
  }

  /** One row, however many apps and regions: this runs at each change. */
  private owe() {
    this.o.sql.exec("INSERT INTO app_near_owed (id, changes) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET changes = changes + 1");
  }

  private start() {
    this.again = true;
    this.running ??= this.run()
      .then(
        () => true,
        (e) => (console.error("apps: regions not told", String(e).slice(0, 200)), false)
      )
      .then((ok) => {
        this.running = null;
        // (a change that came just as it ended)
        if (ok && this.again) this.start();
      });
    this.o.waitUntil(this.running);
  }

  /** A record was built: a region with another one is told (what changed may
   *  not have come through changed: the plan, the daily limit). */
  built(rec: AppRecord) {
    if (!this.owed() && this.rows("SELECT 1 FROM app_region WHERE app = ? AND env = ? AND stamp <> ? LIMIT 1", rec.app, rec.env, rec.stamp).length) this.changed();
  }

  /** A record's number: up by one when it isn't the last one's stamp. None
   *  for an app that never was here (anyone can ask for any name). */
  number(rec: AppRecord): number | undefined {
    const was = this.rows<{ n: number; stamp: string }>("SELECT n, stamp FROM app_near WHERE app = ? AND env = ?", rec.app, rec.env)[0];
    if (was?.stamp === rec.stamp) return was.n;
    if (was) this.o.sql.exec("UPDATE app_near SET n = n + 1, stamp = ? WHERE app = ? AND env = ?", rec.stamp, rec.app, rec.env);
    else if (rec.found) this.o.sql.exec("INSERT INTO app_near (app, env, n, stamp) VALUES (?, ?, 1, ?)", rec.app, rec.env, rec.stamp);
    else return undefined;
    return (was?.n ?? 0) + 1;
  }

  /** The change reached every region; or a sentence for who made it. */
  async told(): Promise<string | null> {
    if (!nearOn(this.o.env, await this.o.companyId(), this.o.region)) return null;
    const late = this.running && (await within(this.running, REGION_LIMITS.pushMs).then(() => false, () => true));
    if (!late && !this.owed()) return null;
    await this.o.alarmWithin(REGION_LIMITS.retryMs);
    return TOLD_LATE;
  }

  /** What regions didn't confirm: from the company DO's alarm, and when it
   *  starts. */
  retry() {
    if (this.owed() || this.rows("SELECT 1 FROM app_code_old WHERE tried = 0 OR at < ? LIMIT 1", Date.now() - REGION_LIMITS.codeLateMs).length) this.start();
  }
  /** The count of changes not all regions confirmed; 0: none. */
  private owed(): number {
    return this.rows<{ changes: number }>("SELECT changes FROM app_near_owed")[0]?.changes ?? 0;
  }

  /** A region asked, with the record it had (known), and gets this one.
   *  sure: nothing changed since it was read. */
  has(region: string, rec: NearRecord, known: string | undefined, sure: boolean) {
    const of = [region, rec.app, rec.env];
    const now = Date.now();
    const row = this.rows<{ at: number }>("SELECT at FROM app_region WHERE region = ? AND app = ? AND env = ?", ...of)[0];
    if (!row) {
      if (rec.n === undefined) return;
      this.o.sql.exec("INSERT INTO app_region (region, app, env, stamp, at) VALUES (?, ?, ?, ?, ?)", ...of, rec.stamp, now);
    } else if (now - row.at >= REGION_LIMITS.noteMs) this.o.sql.exec("UPDATE app_region SET at = ? WHERE region = ? AND app = ? AND env = ?", now, ...of);
    // It has another one until this answer arrives, which may get lost
    const behind = known !== undefined && known !== rec.stamp;
    if (sure && !behind) return;
    this.o.sql.exec("UPDATE app_region SET stamp = '' WHERE region = ? AND app = ? AND env = ?", ...of);
    this.owe();
    this.start();
  }

  /** The company is deleted: the regions and copies go, in the background. */
  destroy() {
    const env = this.o.env;
    const regions = this.regions();
    const copied = this.rows("SELECT 1 FROM app_near LIMIT 1").length > 0;
    for (const t of ["app_region", "app_near", "app_near_owed"]) this.o.sql.exec(`DELETE FROM ${t}`);
    this.o.sql.exec("DELETE FROM app_code_old");
    this.again = false;
    if (!regions.length && !copied) return;
    const go = async () => {
      const companyId = await this.o.companyId();
      await Promise.all([...regions.map((r) => regionStub(env, companyId, r).forget()), dropCopies(env, companyId)]);
    };
    this.o.waitUntil(go().catch((e) => console.error("apps: regions and copies not cleared", String(e).slice(0, 200))));
  }

  private regions(): string[] {
    return this.rows<{ region: string }>("SELECT DISTINCT region FROM app_region").map((r) => r.region);
  }

  private async run(): Promise<void> {
    const L = REGION_LIMITS;
    const companyId = await this.o.companyId();
    this.o.sql.exec("DELETE FROM app_region WHERE at < ?", Date.now() - L.rowMs);
    while (this.again) {
      this.again = false;
      const owed = this.owed();
      if (!nearOn(this.o.env, companyId, this.o.region) || this.o.off?.()) {
        if (owed) await this.retryLater();
        for (const r of this.rows<Key & { code: string }>("SELECT app, env, code FROM app_near WHERE code IS NOT NULL")) this.replaced(r, null);
        await Promise.all(this.regions().map((region) => this.forgotten(companyId, region)));
        if (!this.regions().length) this.o.sql.exec("DELETE FROM app_near_owed");
        continue;
      }
      const keys = new Map(this.fresh);
      this.fresh.clear();
      for (const k of this.rows<Key>("SELECT app, env FROM app_region UNION SELECT app, env FROM app_near WHERE code IS NOT NULL OR files IS NOT NULL")) keys.set(`${k.env}/${k.app}`, { app: k.app, env: k.env });
      const told = await Promise.all([...keys.values()].map((k) => this.tell(companyId, k)));
      // (changed again meanwhile: still owed)
      if (told.every(Boolean)) this.o.sql.exec("DELETE FROM app_near_owed WHERE changes = ?", owed);
    }
    this.tries = this.owed() ? this.tries + 1 : 0;
    // (nobody waits for this: KV can be slow)
    this.o.waitUntil(this.dropOld(companyId).catch((e) => console.error("apps: old code not deleted", String((e as Error)?.name || "error").slice(0, 60))));
  }

  private retryLater() {
    return this.o.alarmWithin(Math.min(REGION_LIMITS.retryMs * 2 ** this.tries, REGION_LIMITS.retryMaxMs));
  }

  /** This code isn't the app's anymore: its copy is to be deleted. */
  private replaced({ app, env, code }: Key & { code: string }, now: string | null) {
    this.o.sql.exec("INSERT OR REPLACE INTO app_code_old (id, app, env, at) VALUES (?, ?, ?, ?)", code, app, env, Date.now());
    this.o.sql.exec("UPDATE app_near SET code = ? WHERE app = ? AND env = ?", now, app, env);
  }

  /** Each is deleted at once, and again after codeLateMs; one that fails is
   *  tried again then. */
  private async dropOld(companyId: string): Promise<void> {
    const late = Date.now() - REGION_LIMITS.codeLateMs;
    if (!this.rows("SELECT 1 FROM app_code_old LIMIT 1").length) return;
    await this.o.alarmWithin(REGION_LIMITS.codeLateMs + 1_000);
    for (const { id, app, env, at } of this.rows<Key & { id: string; at: number }>("SELECT * FROM app_code_old WHERE tried = 0 OR at < ?", late)) {
      // (the app may be back on that code: its copy stays)
      const back = this.rows("SELECT 1 FROM app_near WHERE code = ? AND app = ? AND env = ?", id, app, env).length > 0;
      this.o.sql.exec("UPDATE app_code_old SET tried = 1 WHERE id = ? AND app = ? AND env = ?", id, app, env);
      try {
        if (!back) await within(dropCode(this.o.env, { companyId, app, env, id }), REGION_LIMITS.pushMs);
        if (back || at < late) this.o.sql.exec("DELETE FROM app_code_old WHERE id = ? AND app = ? AND env = ? AND at = ?", id, app, env, at);
      } catch (e) {
        console.error("apps: old code not deleted", String((e as Error)?.name || "error").slice(0, 60));
      }
    }
  }

  /** Off for this company: a region has nothing of it anymore. */
  private async forgotten(companyId: string, region: string): Promise<void> {
    try {
      await within(regionStub(this.o.env, companyId, region).forget(), REGION_LIMITS.pushMs);
      this.o.sql.exec("DELETE FROM app_region WHERE region = ?", region);
    } catch (e) {
      console.error("apps: region not told", region, String(e).slice(0, 200));
    }
  }

  /** True: every region has this app environment's record as it is now. */
  private async tell(companyId: string, { app, env }: Key): Promise<boolean> {
    let rec: NearRecord;
    try {
      rec = await this.o.record(app, env);
    } catch (e) {
      console.error("apps: no record for the regions", String(e).slice(0, 200));
      await this.retryLater();
      return false;
    }
    const regions = this.rows<{ region: string }>("SELECT region FROM app_region WHERE app = ? AND env = ? AND stamp <> ?", app, env, rec.stamp);
    if (regions.length) {
      // First the alarm: this instance can stop before it is done. And what
      // a region has isn't known from here until it confirms: a push whose
      // answer got lost may have arrived
      await this.retryLater();
      this.o.sql.exec("UPDATE app_region SET stamp = '' WHERE app = ? AND env = ? AND stamp <> ? AND stamp <> ''", app, env, rec.stamp);
    }
    const copied = this.copy(companyId, rec).catch((e) => console.error("apps: not copied", String((e as Error)?.name || "error").slice(0, 60)));
    this.o.waitUntil(copied);
    await within(copied, REGION_LIMITS.copyMs).catch(() => {});
    const told = await Promise.all(
      regions.map(async ({ region }) => {
        try {
          await within(regionStub(this.o.env, companyId, region).push(rec), REGION_LIMITS.pushMs);
          this.o.sql.exec("UPDATE app_region SET stamp = ? WHERE region = ? AND app = ? AND env = ?", rec.stamp, region, app, env);
          return true;
        } catch (e) {
          console.error("apps: region not told", region, String(e).slice(0, 200));
          return false;
        }
      })
    );
    return told.every(Boolean);
  }

  /** The code and files of this record in KV, the code before it to be
   *  deleted (it may hold a secret that was replaced). */
  private async copy(companyId: string, rec: NearRecord): Promise<void> {
    const { app, env, version: v } = rec;
    const of = { companyId, app, env };
    const was = this.rows<{ code: string | null; files: string | null }>("SELECT code, files FROM app_near WHERE app = ? AND env = ?", app, env)[0];
    if (!rec.found) {
      if (!was?.code && !was?.files) return;
      if (was.code) this.replaced({ app, env, code: was.code }, null);
      this.o.sql.exec("UPDATE app_near SET code = NULL, files = NULL WHERE app = ? AND env = ?", app, env);
      return dropCopies(this.o.env, companyId, { app, filesIds: this.o.filesIds(app) });
    }
    if (!v) return;
    const id = codeId(v);
    // (a live version has its preview's files: copied once)
    const files = this.rows("SELECT 1 FROM app_near WHERE files = ? LIMIT 1", v.filesId).length > 0;
    if (was && was.code === id && files && was.files === v.filesId) return;
    if (was?.code && was.code !== id) this.replaced({ app, env, code: was.code }, id);
    this.o.sql.exec("UPDATE app_near SET code = ?, files = ? WHERE app = ? AND env = ?", id, v.filesId, app, env);
    if (!files) {
      const paths = v.files.filter((p) => !v.serverModules.includes(p));
      this.o.waitUntil(writeFiles(this.o.env, companyId, v.filesId, paths, (p) => this.o.file(v.filesId, p)).catch((e) => console.error("apps: files not copied", String((e as Error)?.name || "error").slice(0, 60))));
    }
    if (id && was?.code !== id) {
      const built = await this.o.code(app, env, v.id);
      if (built.id === id) await writeCode(this.o.env, { ...of, id }, built.code);
    }
  }

  /** The edge is about to copy this code (CompanyApps.nearCode): noted, so it
   *  goes when it is replaced. */
  codeGiven(app: string, env: AppEnv, id: string) {
    const was = this.rows<{ code: string | null }>("SELECT code FROM app_near WHERE app = ? AND env = ?", app, env)[0];
    if (was && !was.code) this.o.sql.exec("UPDATE app_near SET code = ? WHERE app = ? AND env = ?", id, app, env);
    else if (was && was.code !== id) this.start();
  }
}
