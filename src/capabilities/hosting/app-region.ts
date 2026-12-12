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
// AppRegion answers from its records, as old as an isolate may use them
// (REGION_LIMITS): it checks with the company DO in the background after
// freshMs, waits for that a moment after blockMs, and has no answer after
// staleMs: then the isolate asks the company DO itself. Each check also
// registers the region there (app_region: which record it has), so the
// company DO pushes a record that changed to it. An isolate keeps a record
// freshMs, so a deploy is seen everywhere that long after the push. The tools
// wait for the push (told) and say so when a region didn't confirm it.
//
// Records are ordered by RecordOrder.built, the company DO's clock: an
// answer that was on its way while a newer one was pushed is dropped, and an
// isolate that knows a newer one than its region asks the company DO.

import { DurableObject } from "cloudflare:workers";
import { OneAtATime } from "../../platform/one-at-a-time";
import type { Env } from "../../platform/types";
import { codeId, dropCode, dropCopies, nearCode, nearFile, nearOn, within, writeCode, writeFiles, type BuiltCode } from "./app-copies";
import type { EdgeControl } from "./app-edge";
import type { AppEnv, AppRecord, EdgeReport, RecordVersion, SandboxCode } from "./app-serve";
import type { StaticSignup } from "./static-signups";

declare module "../../platform/types" {
  interface Env {
    /** Apps' records near their visitors (app-region.ts) */
    APP_REGION?: DurableObjectNamespace;
  }
}

export const REGION_LIMITS = {
  /** As EDGE_LIMITS (app-edge.ts) has them for an isolate */
  freshMs: 2_000,
  blockMs: 10_000,
  staleMs: 60_000,
  /** A record older than blockMs: the company DO's answer is waited for this
   *  long (with the way to the region it stays under askMs) */
  waitMs: 200,
  /** An isolate waits this long for its region, then asks the company DO */
  askMs: 300,
  /** A record that didn't change is stored this often, for its age after the
   *  object left memory (each is a row written) */
  saveMs: 20_000,
  /** A region nobody asked for this long is gone */
  idleMs: 86_400_000,
  /** A push: each region has this long; tried again after retryMs, until
   *  giveUpMs (by then it has no record young enough to use) */
  pushMs: 2_000,
  retryMs: 5_000,
  giveUpMs: 120_000,
  /** The code's new copy comes before the push, if it takes no longer */
  copyMs: 800
};

/** Beside a record, for companies with APP_NEAR; not in its stamp. */
export interface RecordOrder {
  built?: number;
}
export type NearRecord = AppRecord & RecordOrder;
type Unchanged = { unchanged: true; stamp: string } & RecordOrder;

/** The company DO's methods used here (company-do.ts). */
export interface NearFar extends EdgeControl {
  appNearRecord(app: string, env: AppEnv, known: string | undefined, region: string): Promise<NearRecord | Unchanged>;
  appNearCode(app: string, env: AppEnv, versionId: string): Promise<BuiltCode>;
  appRegionGone(region: string): Promise<void>;
}

/** rec null: still the stamp that was asked with. age: ms since the company
 *  DO said so. */
export type RegionAnswer = { rec: NearRecord | null; stamp: string; age: number } & RecordOrder;
export interface RegionDoor {
  ask(companyId: string, region: string, app: string, env: AppEnv, known?: string): Promise<RegionAnswer | null>;
  push(rec: NearRecord): Promise<void>;
  forget(): Promise<void>;
}

/** a is from before b. */
const before = (a: RecordOrder, b: RecordOrder) => a.built !== undefined && b.built !== undefined && a.built < b.built;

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

function regionStub(env: Env, companyId: string, region: string): RegionDoor {
  const ns = env.APP_REGION!;
  // The hint counts for the first get only: that is when it is made
  return ns.get(ns.idFromName(`${companyId}:${region}`), { locationHint: region as DurableObjectLocationHint }) as unknown as RegionDoor;
}

// ---------- The edge's side ----------

/** The company's door for one request of the edge: its region and the copies
 *  first, the company DO (far) for all else and when they fail. */
export class NearControl implements EdgeControl {
  constructor(
    private env: Env,
    private companyId: string,
    private far: NearFar,
    private hold: (p: Promise<unknown>) => void,
    private o: { region: string; careful: boolean; limits?: Partial<typeof REGION_LIMITS> }
  ) {}

  /** age: how long ago the company DO said so, when the region answers. */
  async record(app: string, env: AppEnv, known?: NearRecord): Promise<(NearRecord | Unchanged) & { age?: number }> {
    const L = { ...REGION_LIMITS, ...this.o.limits };
    if (this.env.APP_REGION) {
      try {
        const a = await within(regionStub(this.env, this.companyId, this.o.region).ask(this.companyId, this.o.region, app, env, known?.stamp), L.askMs);
        const behind = !!a && !!known && a.stamp !== known.stamp && before(a, known);
        // An older one doesn't do where the edge waits longer for the company
        // DO's word (EDGE_LIMITS.carefulWaitMs)
        const careful = !!a && a.age >= L.blockMs && (this.o.careful || !!(a.rec || known)?.version?.database);
        if (a && !behind && !careful) return a.rec ? { ...a.rec, age: a.age } : { unchanged: true, stamp: a.stamp, built: a.built, age: a.age };
      } catch {
        // Down, slow or just being made: the company DO
      }
    }
    return this.far.appEdgeRecord(app, env, known?.stamp);
  }

  code(app: string, env: AppEnv, v: Pick<RecordVersion, "id" | "loaderId" | "copy">): Promise<SandboxCode> {
    const id = codeId(v);
    if (!id) return this.far.appEdgeCode(app, env, v.id);
    return nearCode(this.env, { companyId: this.companyId, app, env, id }, () => this.far.appNearCode(app, env, v.id), this.hold);
  }

  appEdgeFile(filesId: string, path: string) {
    return nearFile(this.env, this.companyId, filesId, path, () => this.far.appEdgeFile(filesId, path), this.hold);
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
  /** When the company DO last said so */
  at: number;
  saved: number;
}

const recKey = (app: string, env: AppEnv) => `rec/${env}/${app}`;

export class AppRegion extends DurableObject<Env> implements RegionDoor {
  private recs = new Map<string, Held>();
  private checks = new OneAtATime<void>(30_000);
  private who: { companyId: string; region: string } | null = null;
  private used = 0;

  /** The record of an app environment; null: none young enough. */
  async ask(companyId: string, region: string, app: string, env: AppEnv, known?: string): Promise<RegionAnswer | null> {
    const L = REGION_LIMITS;
    this.who = { companyId, region };
    const now = Date.now();
    if (now - this.used > 3_600_000) {
      this.used = now;
      this.ctx.waitUntil(this.noteUsed(now));
    }
    const key = recKey(app, env);
    const age = (h: Held | undefined) => (h ? Date.now() - h.at : Infinity);
    let held = await this.held(key);
    if (age(held) >= L.freshMs) {
      const check = this.check(key, app, env, held?.rec.stamp).catch((e) => console.error("app region: not checked", String(e).slice(0, 200)));
      this.ctx.waitUntil(check);
      if (age(held) >= L.blockMs && age(held) < L.staleMs) {
        await within(check, L.waitMs).catch(() => {});
        held = this.recs.get(key);
      }
    }
    if (!held || age(held) >= L.staleMs) return null;
    const { rec } = held;
    return { rec: rec.stamp === known ? null : rec, stamp: rec.stamp, built: rec.built, age: Math.max(0, age(held)) };
  }

  /** The company DO: this record changed. Stored before it is confirmed. */
  async push(rec: NearRecord): Promise<void> {
    await this.take(rec);
  }

  /** The company is gone. */
  async forget(): Promise<void> {
    this.recs.clear();
    this.used = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Nobody asked for a day: the company DO needn't push here anymore. */
  async alarm(): Promise<void> {
    const used = Math.max(this.used, Number(await this.ctx.storage.get("used")) || 0);
    const who = this.who ?? ((await this.ctx.storage.get("who")) as typeof this.who);
    if (Date.now() - used < REGION_LIMITS.idleMs) return this.ctx.storage.setAlarm(used + REGION_LIMITS.idleMs);
    // (when that fails, Cloudflare runs the alarm again)
    if (who) await this.company(who.companyId).appRegionGone(who.region);
    await this.forget();
  }

  private company(companyId: string): NearFar {
    return this.env.COMPANY_DO.get(this.env.COMPANY_DO.idFromName(companyId)) as unknown as NearFar;
  }

  private async noteUsed(now: number) {
    await this.ctx.storage.put({ used: now, who: this.who });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + REGION_LIMITS.idleMs);
  }

  private async held(key: string): Promise<Held | undefined> {
    const hit = this.recs.get(key);
    if (hit) return hit;
    const kept = (await this.ctx.storage.get(key)) as { rec: NearRecord; at: number } | undefined;
    // (pushed meanwhile: that one)
    if (kept && !this.recs.has(key)) this.recs.set(key, { ...kept, saved: kept.at });
    return this.recs.get(key);
  }

  private check(key: string, app: string, env: AppEnv, known: string | undefined): Promise<void> {
    return this.checks.get(
      key,
      async () => {
        const { companyId, region } = this.who!;
        const got = await this.company(companyId).appNearRecord(app, env, known, region);
        if (!("unchanged" in got)) return this.take(got);
        const held = this.recs.get(key);
        if (held && held.rec.stamp === got.stamp) await this.keep(key, { ...held.rec, built: got.built }, held);
      },
      { keep: (p) => this.ctx.waitUntil(p) }
    );
  }

  private async take(rec: NearRecord): Promise<void> {
    const key = recKey(rec.app, rec.env);
    const held = await this.held(key);
    if (held && before(rec, held.rec)) return;
    // An app that isn't there isn't registered (anyone can ask for any
    // name), so its first deploy isn't pushed: not kept
    if (!rec.found) {
      this.recs.delete(key);
      if (held) await this.ctx.storage.delete(key);
      return;
    }
    await this.keep(key, rec, held);
  }

  private async keep(key: string, rec: NearRecord, was: Held | undefined) {
    const at = Date.now();
    const same = was?.rec.stamp === rec.stamp;
    const save = !same || at - was!.saved >= REGION_LIMITS.saveMs;
    this.recs.set(key, { rec, at, saved: save ? at : was!.saved });
    // (only the age of one that is the same: no answer waits for that write)
    if (save) await this.ctx.storage.put(key, { rec, at }, { allowUnconfirmed: same });
  }
}

// ---------- The company DO's side ----------

/** app_region: the regions that have an app environment's record, and which
 *  ("": a push to it failed). app_copy: the code and files last copied. */
export const APP_REGION_SQL = `
  CREATE TABLE IF NOT EXISTS app_region (
    region TEXT NOT NULL, app TEXT NOT NULL, env TEXT NOT NULL, stamp TEXT NOT NULL,
    PRIMARY KEY (region, app, env)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS app_copy (
    app TEXT NOT NULL, env TEXT NOT NULL, code TEXT, files TEXT,
    PRIMARY KEY (app, env)
  ) WITHOUT ROWID;
`;

export const TOLD_LATE = "In some parts of the world visitors may see the previous version for up to a minute longer: a server there didn't confirm the change yet.";

interface PushHost {
  sql: any;
  env: Env;
  companyId(): Promise<string>;
  record(app: string, env: AppEnv): Promise<NearRecord>;
  code(app: string, env: AppEnv, versionId: string): Promise<BuiltCode>;
  file(filesId: string, path: string): string | null;
  /** Where an app's versions have their files */
  filesIds(app: string): string[];
  alarmWithin(ms: number): Promise<void>;
  waitUntil(p: Promise<unknown>): void;
}

type Key = { app: string; env: AppEnv };

export class RegionPush {
  private again = false;
  private running: Promise<void> | null = null;
  /** Put live or on preview just now: copied also when no region has it */
  private fresh = new Map<string, Key>();
  private failing = new Map<string, number>();
  constructor(private o: PushHost) {}

  private rows<T>(q: string, ...a: unknown[]): T[] {
    return [...this.o.sql.exec(q, ...a)] as T[];
  }

  /** Any record may have changed: what the regions have is looked at, in the
   *  background. */
  changed(key?: Key) {
    if (!this.o.env?.APP_NEAR) return;
    if (key) this.fresh.set(`${key.env}/${key.app}`, key);
    this.again = true;
    this.running ??= this.run()
      .catch((e) => console.error("apps: regions not told", String(e).slice(0, 200)))
      .finally(() => (this.running = null));
    this.o.waitUntil(this.running);
  }

  /** A record was built: a region with another one is told (what changed may
   *  not have come through changed: the plan, the daily limit). */
  built(rec: AppRecord) {
    if (this.o.env?.APP_NEAR && this.rows("SELECT 1 FROM app_region WHERE app = ? AND env = ? AND stamp <> ? LIMIT 1", rec.app, rec.env, rec.stamp).length) this.changed();
  }

  /** The change reached every region; or a sentence for who made it. */
  async told(): Promise<string | null> {
    if (!this.o.env?.APP_NEAR) return null;
    const late = this.running && (await within(this.running, REGION_LIMITS.pushMs).then(() => false, () => true));
    return late || this.owed() ? TOLD_LATE : null;
  }

  /** A region that didn't confirm: from the company DO's alarm. */
  retry() {
    if (this.o.env?.APP_NEAR && this.owed()) this.changed();
  }
  private owed(): boolean {
    return this.rows("SELECT 1 FROM app_region WHERE stamp = '' LIMIT 1").length > 0;
  }

  /** A region checked, and has this record now. */
  has(region: string, rec: AppRecord) {
    if (!rec.found) return;
    const row = this.rows<{ stamp: string }>("SELECT stamp FROM app_region WHERE region = ? AND app = ? AND env = ?", region, rec.app, rec.env)[0];
    if (row?.stamp !== rec.stamp) this.o.sql.exec("INSERT OR REPLACE INTO app_region (region, app, env, stamp) VALUES (?, ?, ?, ?)", region, rec.app, rec.env, rec.stamp);
    this.failing.delete(region);
  }
  gone(region: string) {
    this.o.sql.exec("DELETE FROM app_region WHERE region = ?", region);
    this.failing.delete(region);
  }

  /** The company is deleted: the regions and copies go, in the background. */
  destroy() {
    const env = this.o.env;
    const regions = this.rows<{ region: string }>("SELECT DISTINCT region FROM app_region");
    const copied = this.rows("SELECT 1 FROM app_copy LIMIT 1").length > 0;
    this.o.sql.exec("DELETE FROM app_region");
    this.o.sql.exec("DELETE FROM app_copy");
    if (!regions.length && !copied) return;
    const go = async () => {
      const companyId = await this.o.companyId();
      await Promise.all([...(env.APP_REGION ? regions.map((r) => regionStub(env, companyId, r.region).forget()) : []), dropCopies(env, companyId)]);
    };
    this.o.waitUntil(go().catch((e) => console.error("apps: regions and copies not cleared", String(e).slice(0, 200))));
  }

  private async run(): Promise<void> {
    const companyId = await this.o.companyId();
    if (!nearOn(this.o.env, companyId)) return;
    while (this.again) {
      this.again = false;
      const keys = new Map(this.fresh);
      this.fresh.clear();
      for (const k of this.rows<Key>("SELECT app, env FROM app_region UNION SELECT app, env FROM app_copy")) keys.set(`${k.env}/${k.app}`, { app: k.app, env: k.env });
      await Promise.all([...keys.values()].map((k) => this.tell(companyId, k)));
    }
    if (this.owed()) await this.o.alarmWithin(REGION_LIMITS.retryMs);
  }

  private async tell(companyId: string, { app, env }: Key): Promise<void> {
    const L = REGION_LIMITS;
    let rec: NearRecord;
    try {
      rec = await this.o.record(app, env);
    } catch (e) {
      console.error("apps: no record for the regions", String(e).slice(0, 200));
      this.o.sql.exec("UPDATE app_region SET stamp = '' WHERE app = ? AND env = ?", app, env);
      return;
    }
    const copied = this.copy(companyId, rec).catch((e) => console.error("apps: not copied", String((e as Error)?.name || "error").slice(0, 60)));
    this.o.waitUntil(copied);
    await within(copied, L.copyMs).catch(() => {});
    const regions = this.rows<{ region: string }>("SELECT region FROM app_region WHERE app = ? AND env = ? AND stamp <> ?", app, env, rec.stamp);
    await Promise.all(
      regions.map(async ({ region }) => {
        const at = [region, app, env];
        try {
          await within(regionStub(this.o.env, companyId, region).push(rec), L.pushMs);
          this.failing.delete(region);
          if (rec.found) this.o.sql.exec("UPDATE app_region SET stamp = ? WHERE region = ? AND app = ? AND env = ?", rec.stamp, ...at);
          else this.o.sql.exec("DELETE FROM app_region WHERE region = ? AND app = ? AND env = ?", ...at);
        } catch (e) {
          const since = this.failing.get(region) ?? Date.now();
          this.failing.set(region, since);
          console.error("apps: region not told", region, String(e).slice(0, 200));
          // It registers again when it next checks
          if (Date.now() - since >= L.giveUpMs) this.gone(region);
          else this.o.sql.exec("UPDATE app_region SET stamp = '' WHERE region = ? AND app = ? AND env = ?", ...at);
        }
      })
    );
  }

  /** The code and files of this record in KV, the code before it gone (it may
   *  hold a secret that was replaced). */
  private async copy(companyId: string, rec: NearRecord): Promise<void> {
    const { app, env, version: v } = rec;
    const of = { companyId, app, env };
    const was = this.rows<{ code: string | null; files: string | null }>("SELECT code, files FROM app_copy WHERE app = ? AND env = ?", app, env)[0];
    if (!rec.found) {
      if (!was) return;
      this.o.sql.exec("DELETE FROM app_copy WHERE app = ? AND env = ?", app, env);
      return dropCopies(this.o.env, companyId, { app, filesIds: this.o.filesIds(app) });
    }
    if (!v) return;
    const id = codeId(v);
    // (a live version has its preview's files: copied once)
    const files = this.rows("SELECT 1 FROM app_copy WHERE files = ? LIMIT 1", v.filesId).length > 0;
    if (was && was.code === id && files && was.files === v.filesId) return;
    this.o.sql.exec("INSERT OR REPLACE INTO app_copy (app, env, code, files) VALUES (?, ?, ?, ?)", app, env, id, v.filesId);
    if (was?.code && was.code !== id) await dropCode(this.o.env, { ...of, id: was.code });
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
  codeGiven(app: string, env: AppEnv, v: RecordVersion, id: string) {
    const was = this.rows<{ code: string | null }>("SELECT code FROM app_copy WHERE app = ? AND env = ?", app, env)[0];
    if (!was) this.o.sql.exec("INSERT INTO app_copy (app, env, code, files) VALUES (?, ?, ?, NULL)", app, env, id);
    else if (was.code !== id) this.changed();
  }
}
