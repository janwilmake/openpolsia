// The region move: an existing company from Cloudflare's default region to
// its EU jurisdiction (research/eu-region.md "Moving"). Operator only: the
// admin API (POST /admin/api/region-move/<step>, a bearer token), driven by
// scripts/move-region.mjs, one step after the other. No MCP tool.
//
// Each step can run again (and the script resumes where the last stopped):
// what it did is in the company's row (D1: region, region_moving_at), the
// old object's hold and record, and its list of app objects
// (region-move-object.ts). The steps:
//
//   preflight     nothing changes: the EU object proves ctx.id.jurisdiction
//                 "eu" from inside, a probe key goes through the EU bucket, the
//                 sizes (rows per table, app objects per app, R2 keys and
//                 bytes), what stops a move
//   drain         the old object starts no cron runs or import pages; until
//                 those running ended (their reports reach it only now)
//   freeze        the old object refuses every other call (its hold), then
//                 region_moving_at (every call for the company waits); the
//                 copies near visitors emptied
//   freeze-objects  each app object refuses all but the move's reads
//   (wait)        REGION_MOVE_WAIT_MS from region_moving_at: every isolate's
//                 list says "moving" by then
//   copy-company  the object's storage, page by page, into the EU object;
//                 its counts checked
//   copy-objects  each app object (with its facet: the app's database)
//   copy-files    the R2 keys under <id>/ and mcp-staging/<id>/ into the EU
//                 bucket (a key there with the same size and etag is skipped)
//   verify        both sides again: rows and bytes per table, keys and a
//                 checksum of the company object, every app object, every
//                 R2 key's size and etag
//   switch        region = 'eu', region_moving_at cleared (the copies near
//                 visitors start empty, their numbers higher than the old
//                 copy's: written again by the new object)
//   rearm         the alarms in the new object and each app object
//
//   abort         before the switch: the EU copies deleted, everything as it was
//   delete-old    a day after the switch at the earliest: the old objects'
//                 data and the old R2 keys (the old objects keep refusing);
//                 a key written after the freeze must be in the EU copy as it
//                 is. Also of a company in the trash or deleted since
import { REGION_MOVE_WAIT_MS, companyDoIn, canBeEu, type CompanyRegion } from "./company-region";
import { isRegionFiles } from "./region-files";
import { restorePointsText } from "./region-move-object";
import { STORAGE_PAGE, checksumsDiffer, countsDiffer, type ChecksumCursor, type StorageCounts } from "./region-move-storage";
import { exactly } from "../capabilities/files/files";
import type { Env } from "./types";

/** How long the old copies stay after the switch before delete-old may run */
export const REGION_OLD_KEEP_MS = 24 * 3600_000;

export const MOVE_STEP = {
  /** One request's work at most (the script asks again) */
  stepMs: 20_000,
  /** R2 keys listed at once, and copied at once */
  r2Page: 200,
  r2Concurrency: 6,
  /** R2 objects one request copies at most (two subrequests each) */
  r2PerStep: 300,
  /** Bytes one request copies at most (the script waits 120 s for an answer) */
  r2BytesPerStep: 512 * 1024 ** 2,
  /** R2 list pages the preflight reads at most per prefix (1000 keys each) */
  r2SizePages: 50,
  /** A single put's limit (R2: 5 GiB); larger ones are copied by hand */
  r2MaxBytes: 5 * 1024 ** 3 - 5 * 1024 ** 2
};

export const REGION_MOVE_STEPS = ["status", "preflight", "drain", "freeze", "freeze-objects", "copy-company", "copy-objects", "copy-files", "verify", "switch", "rearm", "abort", "delete-old"] as const;
export type RegionMoveStepName = (typeof REGION_MOVE_STEPS)[number];

/** What a step reaches. */
export interface MoveWorld {
  db: D1Database;
  /** The company's object in a region (null: the default), past companyDo */
  object(companyId: string, region: CompanyRegion | null): { regionMove(op: string, input: Record<string, unknown>): Promise<any> };
  /** The default bucket and the EU one (null: env.FILES is no region router) */
  buckets: { from: R2Bucket; to: R2Bucket } | null;
  /** Can the namespace hold EU objects (not on workerd here) */
  canBeEu: boolean;
  /** An app object's EU copy, probed (none: no app objects) */
  now(): number;
}

export function moveWorld(env: Env): MoveWorld {
  const files = env.FILES;
  return {
    db: env.DB,
    object: (companyId, region) => companyDoIn(env as { COMPANY_DO: DurableObjectNamespace }, companyId, region) as any,
    buckets: isRegionFiles(files) ? { from: files.bucket(null), to: files.bucket("eu") } : null,
    canBeEu: canBeEu(env.COMPANY_DO),
    now: () => Date.now()
  };
}

interface Company {
  id: string;
  slug: string | null;
  region: string | null;
  moving: string | null;
  /** No live row (in the trash, or deleted): only status and delete-old */
  gone?: boolean;
}

export type Answer = Record<string, any>;

const said = (e: unknown) => String((e as Error)?.message || e).slice(0, 400);
const prefixes = (id: string) => [`${id}/`, `mcp-staging/${id}/`];

async function companyOf(w: MoveWorld, ref: string): Promise<Company | null> {
  return (
    (await w.db
      .prepare(`SELECT id, slug, region, region_moving_at AS moving FROM "company" WHERE id = ?1 OR slug = lower(?1)`)
      .bind(String(ref || "").trim())
      .first<Company>()) ?? null
  );
}

/** A company without a live row whose old copy a move left: in the trash
 *  (its row there), or deleted (by id: the old object's own hold says where
 *  it went). Its old copies can still be deleted; nothing else runs. */
async function goneCompany(w: MoveWorld, ref: string): Promise<Company | null> {
  const id = String(ref || "").trim();
  if (!id) return null;
  const t = await w.db
    .prepare(`SELECT company_id AS id, company FROM company_trash WHERE company_id = ?1 OR json_extract(company, '$.slug') = lower(?1)`)
    .bind(id)
    .first<{ id: string; company: string }>()
    .catch(() => null);
  const cid = t?.id ?? id;
  const st = await ask(w, { id: cid, slug: null, region: null, moving: null }, null, "status").catch(() => null);
  const hold = st?.hold as { state: string; to: string } | null | undefined;
  if (hold?.state !== "moved" || !st?.record?.switchedAt) return null;
  return { id: cid, slug: null, region: hold.to, moving: null, gone: true };
}

/** One step, by name: the admin API's answer. */
export async function runRegionMoveStep(w: MoveWorld, step: string, body: Record<string, any>): Promise<{ status: number; body: Answer }> {
  if (!(REGION_MOVE_STEPS as readonly string[]).includes(step)) return { status: 404, body: { error: `No step ${step}.` } };
  const c = (await companyOf(w, String(body.company || ""))) ?? (step === "status" || step === "delete-old" ? await goneCompany(w, String(body.company || "")) : null);
  if (!c) return { status: 404, body: { error: "No such company (a company in the trash isn't moved; once moved, its old copies can still be deleted: status, delete-old)." } };
  const to = String(body.to || "eu");
  if (to !== "eu") return { status: 400, body: { error: `Only "eu" is a region to move to.` } };
  try {
    const out = await STEPS[step as RegionMoveStepName](w, c, to as CompanyRegion, body);
    return { status: out.error ? 409 : 200, body: { company: c.id, step, ...out } };
  } catch (e) {
    return { status: 500, body: { company: c.id, step, error: said(e) } };
  }
}

type Step = (w: MoveWorld, c: Company, to: CompanyRegion, body: Record<string, any>) => Promise<Answer>;

/** The old object's answer to a step, its refusal thrown. */
async function ask(w: MoveWorld, c: Company, region: CompanyRegion | null, op: string, input: Record<string, unknown> = {}): Promise<Answer> {
  return (await w.object(c.id, region).regionMove(op, { companyId: c.id, ...input })) as Answer;
}
async function must(w: MoveWorld, c: Company, region: CompanyRegion | null, op: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const r = await ask(w, c, region, op, input);
  if (r?.error) throw new Error(`${op}: ${r.error}`);
  return r;
}

async function recordOf(w: MoveWorld, c: Company): Promise<Answer | null> {
  return ((await ask(w, c, null, "status")) as Answer).record ?? null;
}
async function saveRecord(w: MoveWorld, c: Company, moveId: string, set: Answer): Promise<Answer> {
  return (await must(w, c, null, "record", { moveId, set })).record;
}

/** The time the wait ends (region_moving_at + REGION_MOVE_WAIT_MS). */
function waitEnds(c: Company): number | null {
  const at = c.moving ? Date.parse(c.moving) : NaN;
  return Number.isFinite(at) ? at + REGION_MOVE_WAIT_MS : null;
}
function waited(w: MoveWorld, c: Company): Answer | null {
  const end = waitEnds(c);
  if (end === null) return { error: "The company isn't being moved (no region_moving_at)." };
  const left = end - w.now();
  return left > 0 ? { error: `Waiting ${Math.ceil(left / 1000)} s more: every isolate sees the move by then (REGION_MOVE_WAIT_MS).`, waitMs: left } : null;
}

/** What to run next (the script follows it). */
async function status(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  const st = await ask(w, c, null, "status");
  const hold = st.hold as { state: string; moveId: string } | null;
  const rec = (st.record ?? null) as Answer | null;
  const objects = (st.objects ?? {}) as Record<string, number>;
  const base = { region: c.region, movingSince: c.moving, hold, moveId: rec?.moveId ?? null, objects, record: rec ? summary(rec) : null };
  let next: string | null = null;
  let waitMs = 0;
  if (c.region === to) {
    // Switched in D1, the old object not told yet (that call failed): switch
    // again tells it; then rearm. Done only once rearm ran
    if (hold?.state === "frozen" && rec) next = "switch";
    else if (rec && !rec.rearmedAt && !c.gone) next = "rearm";
    const deleteAfter = rec?.switchedAt && !rec.deletedAt ? new Date(Number(rec.switchedAt) + REGION_OLD_KEEP_MS).toISOString() : null;
    return { ...base, ...(c.gone ? { gone: true } : {}), next, done: !next, deleteOldFrom: deleteAfter, deleted: !!rec?.deletedAt };
  }
  if (c.region !== null) return { ...base, error: `The company is in the ${c.region} region.` };
  if (!hold) next = c.moving ? "abort" : "preflight";
  else if (hold.state === "draining") next = rec?.drainedAt ? "freeze" : "drain";
  else if (hold.state === "moved") next = "rearm";
  else if (!c.moving) next = "freeze";
  else if (objects.listed) next = "freeze-objects";
  // A region near visitors didn't confirm it forgot the old copy: asked again
  else if ((rec?.near?.errors as unknown[] | undefined)?.length) next = "freeze";
  else {
    const end = waitEnds(c)!;
    if (end > w.now()) {
      next = "wait";
      waitMs = end - w.now();
    } else if (!rec?.company?.done) next = "copy-company";
    else if (objects.out) next = "copy-objects";
    else if (!rec?.files?.done) next = "copy-files";
    else if (!rec?.verifiedAt) next = "verify";
    else next = "switch";
  }
  return { ...base, next, ...(waitMs ? { waitMs } : {}) };
}

/** A record without its cursors (for the script's output). */
function summary(r: Answer): Answer {
  const { company, files, verify, ...rest } = r;
  return {
    ...rest,
    ...(company ? { company: { done: !!company.done, pages: company.pages ?? 0, ...(company.counts ? { tables: Object.keys(company.counts.tables).length, kv: company.counts.kv } : {}) } } : {}),
    ...(files ? { files: { done: !!files.done, keys: files.keys ?? 0, bytes: files.bytes ?? 0 } } : {}),
    ...(verify ? { verify: { company: !!verify.company, objects: !!verify.objects, files: !!verify.files?.done } } : {})
  };
}

// ---------- preflight ----------

async function preflight(w: MoveWorld, c: Company, to: CompanyRegion, body: Answer): Promise<Answer> {
  const blockers: string[] = [];
  if (!w.canBeEu) blockers.push("This namespace can't hold EU objects (workerd on a dev machine has no jurisdictions).");
  if (!w.buckets) blockers.push("No EU bucket here (env.FILES is no region router).");
  if (c.region !== null) blockers.push(`The company is in the ${c.region} region already.`);
  if (c.moving) blockers.push(`A move is on since ${c.moving}: run status.`);
  if (blockers.length) return { ok: false, blockers };
  const old = await ask(w, c, null, "probe");
  if (old.hold) blockers.push(`The old object holds a move already (${old.hold.state}): run status.`);
  if (old.jurisdiction) blockers.push(`The old object is in the ${old.jurisdiction} jurisdiction, not the default.`);
  // The EU object, from inside (nothing is written to it)
  const eu = await ask(w, c, to, "probe");
  if (eu.jurisdiction !== to) blockers.push(`The EU object says its jurisdiction is ${JSON.stringify(eu.jurisdiction)}, not "${to}": nothing is moved.`);
  if (eu.data) blockers.push(`The EU object holds data already${eu.mark ? ` (an earlier move's: ${eu.mark}; abort it)` : ""}: look at it by hand.`);
  // The EU bucket: a probe key, put, read and deleted (a platform key: no company's)
  const probe = await filesProbe(w);
  if (probe) blockers.push(probe);
  const sizes = await ask(w, c, null, "sizes", { to });
  for (const b of [...(sizes.blockers ?? []), ...(sizes.cannot ?? [])]) blockers.push(String(b));
  if (sizes.restorePoints?.length && body.dropRestorePoints !== true) blockers.push(restorePointsText(sizes.restorePoints));
  if (sizes.hostProbe && sizes.hostProbe.jurisdiction !== to) blockers.push(`An app object's EU copy says its jurisdiction is ${JSON.stringify(sizes.hostProbe.jurisdiction)}.`);
  const files = w.buckets ? await filesSizes(w, c) : null;
  if (files?.euKeys) blockers.push(`The EU bucket holds ${files.euKeys} keys of this company already (an earlier move? abort it).`);
  if (files?.tooLarge.length) blockers.push(`R2 keys over one put's limit (copy them by hand first): ${files.tooLarge.slice(0, 5).join(", ")}`);
  return {
    ok: !blockers.length,
    blockers,
    jurisdiction: eu.jurisdiction,
    sizes: {
      object: sizes.counts,
      appObjects: sizes.objects,
      files: files ? { keys: files.keys, bytes: files.bytes, byPrefix: files.byPrefix, ...(files.more ? { more: true } : {}) } : null
    },
    running: { cronRuns: sizes.cronRuns, importPages: sizes.importPages, sweeps: sizes.sweeps }
  };
}

async function filesProbe(w: MoveWorld): Promise<string | null> {
  if (!w.buckets) return "No EU bucket here (env.FILES is no region router).";
  const key = `status/region-move-probe/${crypto.randomUUID()}`;
  const text = `region move probe ${new Date(w.now()).toISOString()}`;
  try {
    await w.buckets.to.put(key, text);
    const got = await w.buckets.to.get(key);
    const back = got ? await got.text() : null;
    await w.buckets.to.delete(key);
    if (back !== text) return "The EU bucket: the probe key didn't read back.";
    if (await w.buckets.to.head(key)) return "The EU bucket: the probe key wasn't deleted.";
    return null;
  } catch (e) {
    return `The EU bucket: ${said(e)}`;
  }
}

async function filesSizes(w: MoveWorld, c: Company) {
  // (more: past r2SizePages pages a prefix: "at least"; copy-files has no such limit)
  const out = { keys: 0, bytes: 0, euKeys: 0, more: false, tooLarge: [] as string[], byPrefix: {} as Record<string, { keys: number; bytes: number }> };
  for (const prefix of prefixes(c.id)) {
    const p = { keys: 0, bytes: 0 };
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (++pages > MOVE_STEP.r2SizePages) {
        out.more = true;
        break;
      }
      const page = await w.buckets!.from.list({ prefix, cursor, limit: 1000 });
      for (const o of page.objects) {
        p.keys++;
        p.bytes += o.size;
        if (o.size > MOVE_STEP.r2MaxBytes) out.tooLarge.push(o.key);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    out.byPrefix[prefix] = p;
    out.keys += p.keys;
    out.bytes += p.bytes;
    out.euKeys += (await w.buckets!.to.list({ prefix, limit: 1 })).objects.length;
  }
  return out;
}

// ---------- drain, freeze ----------

async function drain(w: MoveWorld, c: Company, to: CompanyRegion, body: Answer): Promise<Answer> {
  if (c.region !== null) return { error: `The company is in the ${c.region} region.` };
  const rec = await recordOf(w, c);
  if (!rec) {
    // The first step that changes anything: the checks that matter again
    if (c.moving) return { error: "region_moving_at is set without a move: abort first." };
    const eu = await ask(w, c, to, "probe");
    if (!w.canBeEu || eu.jurisdiction !== to) return { error: `The EU object's jurisdiction is ${JSON.stringify(eu.jurisdiction)}: run preflight.` };
    if (eu.data) return { error: "The EU object holds data: run preflight." };
    if (!w.buckets) return { error: "No EU bucket here (env.FILES is no region router)." };
  }
  const moveId = rec?.moveId ?? body.moveId ?? crypto.randomUUID();
  const r = await ask(w, c, null, "drain", { moveId, to, ...(body.dropRestorePoints === true ? { dropRestorePoints: true } : {}) });
  // (freeze checks again: nothing new starts while it drains)
  if (r.ready) await saveRecord(w, c, moveId, { drainedAt: w.now() });
  return { moveId, ...r };
}

async function freeze(w: MoveWorld, c: Company, _to: CompanyRegion): Promise<Answer> {
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move: drain first." };
  const r = await ask(w, c, null, "freeze", { moveId: rec.moveId });
  if (r.error) return r;
  // Every call for the company waits from now on (the old object refuses already)
  const now = new Date(w.now()).toISOString();
  await w.db.prepare(`UPDATE "company" SET region_moving_at = ? WHERE id = ? AND region IS NULL AND region_moving_at IS NULL`).bind(now, c.id).run();
  const row = await companyOf(w, c.id);
  if (!row?.moving) throw new Error("region_moving_at wasn't set.");
  return { ...r, movingSince: row.moving, copyFrom: new Date(waitEnds(row)!).toISOString() };
}

async function freezeObjects(w: MoveWorld, c: Company): Promise<Answer> {
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  return ask(w, c, null, "freeze-objects", { moveId: rec.moveId });
}

// ---------- copy ----------

async function copyCompany(w: MoveWorld, c: Company, to: CompanyRegion, body: Answer): Promise<Answer> {
  const late = waited(w, c);
  if (late) return late;
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  const moveId = rec.moveId as string;
  let cc = rec.company as { started?: boolean; cursor?: unknown; others?: unknown; seq?: unknown; pages?: number; done?: boolean; counts?: StorageCounts } | undefined;
  if (cc?.done) return { done: true };
  const end = w.now() + MOVE_STEP.stepMs;
  const imp = (step: Answer) => must(w, c, to, "import", { moveId, to, step });
  let finishing = false;
  try {
    if (!cc?.started) {
      await imp({ phase: "begin" });
      const first = await must(w, c, null, "export", { moveId, cursor: null });
      await imp({ phase: "tables", tables: first.schema.tables });
      cc = { started: true, cursor: first.cursor, others: first.schema.others, seq: first.schema.seq, pages: 0 };
      await saveRecord(w, c, moveId, { company: cc });
    }
    while (cc!.cursor && w.now() < end) {
      const page = await must(w, c, null, "export", { moveId, cursor: cc!.cursor, ...(Number(body.pageBytes) > 0 ? { maxBytes: Math.min(Number(body.pageBytes), STORAGE_PAGE.maxBytes) } : {}) });
      if (page.rows?.length) await imp({ phase: "rows", rows: page.rows });
      if (page.kv?.length) await imp({ phase: "kv", kv: page.kv });
      cc = { ...cc!, cursor: page.cursor ?? null, pages: (cc!.pages ?? 0) + 1 };
      await saveRecord(w, c, moveId, { company: cc });
    }
    if (cc!.cursor) return { done: false, pages: cc!.pages };
    finishing = true;
    const fin = await imp({ phase: "finish", others: cc!.others, seq: cc!.seq });
    const old = (await must(w, c, null, "counts")).counts as StorageCounts;
    const d = countsDiffer(old, fin.counts);
    if (d.length) throw new Error(`the copy's counts differ: ${d.join("; ")}`);
    await saveRecord(w, c, moveId, { company: { done: true, pages: cc!.pages, counts: fin.counts } });
    return { done: true, pages: cc!.pages, tables: Object.keys(fin.counts.tables).length, kv: fin.counts.kv };
  } catch (e) {
    // A page: from the last page saved next time (a page imported again is
    // the same rows: storageImport replaces them). The start or the end:
    // from the start again (begin empties the new object)
    if (finishing || !cc?.started) {
      await saveRecord(w, c, moveId, { company: null }).catch(() => {});
      return { error: `copy-company: ${said(e)} (it starts over next time)` };
    }
    return { error: `copy-company: ${said(e)} (it resumes next time)` };
  }
}

async function copyObjects(w: MoveWorld, c: Company): Promise<Answer> {
  const late = waited(w, c);
  if (late) return late;
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  const r = await ask(w, c, null, "copy-objects", { moveId: rec.moveId });
  if (r.errors?.length) return { ...r, error: r.errors.join("; ") };
  return r;
}

type FilesState = { p: number; after: string | null; keys: number; bytes: number; done?: boolean };

async function copyFiles(w: MoveWorld, c: Company, _to: CompanyRegion): Promise<Answer> {
  const late = waited(w, c);
  if (late) return late;
  if (!w.buckets) return { error: "No EU bucket here (env.FILES is no region router)." };
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  const { from, to } = w.buckets;
  const ps = prefixes(c.id);
  let f: FilesState = rec.files ?? { p: 0, after: null, keys: 0, bytes: 0 };
  if (f.done) return { done: true, keys: f.keys, bytes: f.bytes };
  // Each key copied unless the EU bucket has it already with the same size
  // and etag (a copy asked again after verify found a difference, or after
  // a step that stopped half way): so copy-files can always run again
  const end = w.now() + MOVE_STEP.stepMs;
  let copied = 0;
  let bytes = 0;
  let skipped = 0;
  while (f.p < ps.length && w.now() < end && copied < MOVE_STEP.r2PerStep && bytes < MOVE_STEP.r2BytesPerStep) {
    const opts = { prefix: ps[f.p], ...(f.after ? { startAfter: f.after } : {}) };
    const [page, there] = await Promise.all([from.list({ ...opts, limit: MOVE_STEP.r2Page }), to.list({ ...opts, limit: 1000 })]);
    const have = new Map(there.objects.map((o) => [o.key, o]));
    const objs = page.objects;
    let i = 0;
    for (; i < objs.length; i += MOVE_STEP.r2Concurrency) {
      if (i && (w.now() >= end || bytes >= MOVE_STEP.r2BytesPerStep)) break;
      const group = objs.slice(i, i + MOVE_STEP.r2Concurrency);
      await Promise.all(
        group.map(async (o) => {
          const y = have.get(o.key);
          if (y && y.size === o.size && y.etag === o.etag) return void skipped++;
          await copyKey(from, to, o.key);
          bytes += o.size;
        })
      );
      for (const o of group) {
        f.keys++;
        f.bytes += o.size;
      }
      copied += group.length;
    }
    if (i < objs.length) f.after = objs[i - 1].key;
    else if (page.truncated && objs.length) f.after = objs[objs.length - 1].key;
    else f = { ...f, p: f.p + 1, after: null };
    await saveRecord(w, c, rec.moveId, { files: f });
  }
  if (f.p >= ps.length) {
    f = { ...f, done: true };
    await saveRecord(w, c, rec.moveId, { files: f });
  }
  return { done: !!f.done, keys: f.keys, bytes: f.bytes, ...(skipped ? { skipped } : {}) };
}

/** One key into the other bucket: its body, content headers and own
 *  metadata; R2 checks the bytes against the old MD5 where it has one. */
export async function copyKey(from: R2Bucket, to: R2Bucket, key: string): Promise<void> {
  const o = await from.get(key);
  if (!o) throw new Error(`${key}: gone from the old bucket during the move.`);
  const md5 = /^[0-9a-f]{32}$/i.test(o.etag) ? o.etag : undefined;
  await to.put(key, exactly(o.body, o.size), {
    httpMetadata: o.httpMetadata,
    customMetadata: o.customMetadata,
    ...(o.storageClass && o.storageClass !== "Standard" ? { storageClass: o.storageClass } : {}),
    ...(md5 ? { md5 } : {})
  } as R2PutOptions);
}

// ---------- verify ----------

async function verify(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  const late = waited(w, c);
  if (late) return late;
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  const moveId = rec.moveId as string;
  if (!rec.company?.done || !rec.files?.done) return { error: "Copy first (copy-company, copy-objects, copy-files)." };
  let v = (rec.verify ?? {}) as { company?: boolean; counted?: boolean; sums?: { old: ChecksumCursor | null; new: ChecksumCursor | null }; objects?: boolean; files?: FilesState };
  // The company object: its counts, then a checksum of every table and the
  // keys (a value changed to one of the same length after its page was
  // copied: a call that was inside the object when it froze)
  if (!v.company) {
    const again = async (why: string) => {
      await saveRecord(w, c, moveId, { company: null, verify: null });
      return { error: `The company object's copy differs (copied again next time): ${why}` };
    };
    if (!v.counted) {
      const [a, b] = await Promise.all([must(w, c, null, "counts"), must(w, c, to, "counts")]);
      const d = countsDiffer(a.counts, b.counts);
      if (d.length) return again(d.slice(0, 10).join("; "));
      v = { ...v, counted: true };
    }
    const end = w.now() + MOVE_STEP.stepMs;
    let sums = v.sums ?? { old: null, new: null };
    for (;;) {
      const [a, b] = await Promise.all([must(w, c, null, "checksum", { cursor: sums.old }), must(w, c, to, "checksum", { cursor: sums.new })]);
      if (!a.cursor !== !b.cursor) return again("the checksums' lengths differ");
      if (!a.cursor) {
        const d = checksumsDiffer(a.sums, b.sums);
        if (d.length) return again(`checksums of ${d.slice(0, 10).join(", ")}`);
        break;
      }
      sums = { old: a.cursor, new: b.cursor };
      if (w.now() >= end) {
        await saveRecord(w, c, moveId, { verify: { ...v, sums } });
        return { done: false, step: "the company object's checksum" };
      }
    }
    v = { ...v, company: true, sums: undefined };
    await saveRecord(w, c, moveId, { verify: v });
  }
  // Every app object, on both sides
  if (!v.objects) {
    const r = await ask(w, c, null, "verify-objects", { moveId });
    if (r.error) return r;
    if (r.differ?.length) {
      await saveRecord(w, c, moveId, { verify: null });
      return { error: `App objects differ (copied again next time): ${r.differ.slice(0, 10).join("; ")}`, objects: r.objects };
    }
    if (r.left) return { done: false, objects: r.objects };
    v = { ...v, objects: true };
    await saveRecord(w, c, moveId, { verify: v });
  }
  // Every R2 key: the same keys, sizes and (one-part uploads) MD5s
  if (!w.buckets) return { error: "No EU bucket here (env.FILES is no region router)." };
  let f: FilesState = v.files ?? { p: 0, after: null, keys: 0, bytes: 0 };
  const ps = prefixes(c.id);
  const end = w.now() + MOVE_STEP.stepMs;
  while (f.p < ps.length && w.now() < end) {
    const opts = { prefix: ps[f.p], limit: 1000, ...(f.after ? { startAfter: f.after } : {}) };
    const [a, b] = await Promise.all([w.buckets.from.list(opts), w.buckets.to.list(opts)]);
    const bad = filesDiffer(a.objects, b.objects);
    if (bad.length) {
      await saveRecord(w, c, moveId, { files: null, verify: { ...v, files: null } });
      return { error: `R2 keys differ (copied again next time): ${bad.slice(0, 10).join("; ")}` };
    }
    for (const o of a.objects) {
      f.keys++;
      f.bytes += o.size;
    }
    if (a.truncated && a.objects.length) f = { ...f, after: a.objects[a.objects.length - 1].key };
    else if (b.truncated) {
      await saveRecord(w, c, moveId, { files: null, verify: { ...v, files: null } });
      return { error: `The EU bucket holds more keys under ${ps[f.p]} than the old bucket (copied again next time).` };
    } else f = { ...f, p: f.p + 1, after: null };
    v = { ...v, files: f };
    await saveRecord(w, c, moveId, { verify: v });
  }
  if (f.p < ps.length) return { done: false, files: { keys: f.keys } };
  if (f.keys !== rec.files.keys || f.bytes !== rec.files.bytes) {
    await saveRecord(w, c, moveId, { files: null, verify: { ...v, files: null } });
    return { error: `R2: ${f.keys} keys (${f.bytes} bytes) now, ${rec.files.keys} (${rec.files.bytes}) when copied: copied again next time.` };
  }
  await saveRecord(w, c, moveId, { verify: { ...v, files: { ...f, done: true } }, verifiedAt: w.now() });
  return { done: true, files: { keys: f.keys, bytes: f.bytes } };
}

/** Two listed pages of the same prefix: what differs (empty: the same). */
export function filesDiffer(a: R2Object[], b: R2Object[]): string[] {
  const out: string[] = [];
  const there = new Map(b.map((o) => [o.key, o]));
  const here = new Set(a.map((o) => o.key));
  for (const x of a) {
    const y = there.get(x.key);
    if (!y) out.push(`${x.key}: not in the copy`);
    else if (x.size !== y.size) out.push(`${x.key}: ${x.size} bytes, the copy ${y.size}`);
    else if (/^[0-9a-f]{32}$/i.test(x.etag) && x.etag !== y.etag) out.push(`${x.key}: MD5 ${x.etag}, the copy ${y.etag}`);
  }
  for (const y of b) if (!here.has(y.key)) out.push(`${y.key}: only in the copy`);
  return out;
}

// ---------- switch, rearm ----------

async function switchRegion(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  if (c.region === to) {
    // Switched in D1 already; the old object still frozen when the call
    // telling it failed: told now (then rearm runs)
    const st = await ask(w, c, null, "status");
    const rec = st.record as Answer | null;
    if (st.hold?.state === "frozen" && rec) {
      const at = Number(rec.switchingAt) || w.now();
      await must(w, c, null, "switched", { moveId: rec.moveId, at });
      return { ok: true, switchedAt: new Date(at).toISOString(), told: true };
    }
    return { ok: true, already: true };
  }
  const late = waited(w, c);
  if (late) return late;
  const st = await ask(w, c, null, "status");
  const rec = st.record as Answer | null;
  if (!rec?.verifiedAt) return { error: "Not verified: run verify." };
  // Every region near visitors forgot the old copy's records (a region that
  // didn't: freeze asks them again). The new copy's numbers are higher
  // anyway (near), so this is the second guard
  const near = rec.near as { errors?: string[] } | undefined;
  if (near?.errors?.length) return { error: `Regions near visitors didn't confirm they forgot the old copy: ${near.errors.slice(0, 5).join("; ")}. Run freeze again (it asks them again), then switch.` };
  const left = Object.entries((st.objects ?? {}) as Record<string, number>).filter(([s, n]) => n && !["verified", "skip"].includes(s));
  if (left.length) return { error: `App objects not verified: ${left.map(([s, n]) => `${n} ${s}`).join(", ")}.` };
  const moveId = rec.moveId as string;
  // The new object's own copies' bookkeeping starts empty
  await must(w, c, to, "near", { moveId, to });
  const at = w.now();
  await saveRecord(w, c, moveId, { switchingAt: at });
  const r = await w.db.prepare(`UPDATE "company" SET region = ?, region_moving_at = NULL WHERE id = ? AND region IS NULL AND region_moving_at IS NOT NULL`).bind(to, c.id).run();
  if (!r.meta?.changes) throw new Error("The row didn't change (moved or aborted meanwhile?).");
  await must(w, c, null, "switched", { moveId, at });
  return { ok: true, switchedAt: new Date(at).toISOString() };
}

async function rearm(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  if (c.region !== to) return { error: "Not switched yet." };
  const rec = await recordOf(w, c);
  if (!rec) return { error: "No move." };
  const moveId = rec.moveId as string;
  if (rec.rearmedAt) return { done: true };
  if (!rec.newArmed) {
    await must(w, c, to, "rearm", { moveId, to });
    await saveRecord(w, c, moveId, { newArmed: true });
  }
  const r = await must(w, c, null, "rearm-objects", { moveId });
  if (r.left) return { done: false, objects: r.objects };
  await saveRecord(w, c, moveId, { rearmedAt: w.now() });
  return { done: true, objects: r.objects };
}

// ---------- abort, delete-old ----------

async function abort(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  if (c.region === to) return { error: "Switched already: the company is in the EU. (Moving it back is another move.)" };
  const rec = await recordOf(w, c);
  if (rec) {
    const moveId = rec.moveId as string;
    // The EU copies: files, the company object, the app objects (by the old one's list)
    if (w.buckets) {
      const end = w.now() + MOVE_STEP.stepMs;
      for (const prefix of prefixes(c.id)) {
        for (;;) {
          if (w.now() > end) return { done: false, step: "deleting the EU copy's files" };
          const page = await w.buckets.to.list({ prefix, limit: 1000 });
          if (!page.objects.length) break;
          await w.buckets.to.delete(page.objects.map((o) => o.key));
        }
      }
    }
    await must(w, c, to, "wipe", { moveId, to });
    const r = await must(w, c, null, "abort", { moveId });
    if (r.left) return { done: false, objects: r.objects };
  }
  await w.db.prepare(`UPDATE "company" SET region_moving_at = NULL WHERE id = ? AND region IS NULL`).bind(c.id).run();
  return { done: true };
}

async function deleteOld(w: MoveWorld, c: Company, to: CompanyRegion): Promise<Answer> {
  if (c.region !== to || c.moving) return { error: "Not moved: delete-old only runs after the switch." };
  // (a company in the trash or deleted: its old copies go all the same)
  const rec = await recordOf(w, c);
  if (!rec?.switchedAt) return { error: "No move's switch recorded in the old object." };
  if (rec.deletedAt) return { done: true };
  if (!rec.rearmedAt && !c.gone) return { error: "Re-arm first (rearm)." };
  const from = Number(rec.switchedAt) + REGION_OLD_KEEP_MS;
  if (w.now() < from) return { error: `The old copies stay until ${new Date(from).toISOString()} (a day after the switch).` };
  if (!w.buckets) return { error: "No EU bucket here (env.FILES is no region router)." };
  const moveId = rec.moveId as string;
  // The old keys: one written after the freeze began (a write the copy
  // may have missed: between its list and the switch, or an isolate that
  // still had the old place) must be in the EU copy as it is; then deleted
  const since = Number(rec.frozenAt) || Number(rec.startedAt) || 0;
  const end = w.now() + MOVE_STEP.stepMs;
  for (const prefix of prefixes(c.id)) {
    for (;;) {
      if (w.now() > end) return { done: false, step: "deleting the old files" };
      const page = await w.buckets.from.list({ prefix, limit: 1000 });
      if (!page.objects.length) break;
      const lateKeys: string[] = [];
      for (const o of page.objects) {
        if (o.uploaded.getTime() <= since) continue;
        const y = await w.buckets.to.head(o.key);
        if (!y || y.size !== o.size || y.etag !== o.etag) lateKeys.push(o.key);
      }
      if (lateKeys.length) return { error: `Old keys written after the freeze that the EU copy doesn't have as they are: ${lateKeys.slice(0, 10).join(", ")}. Copy them by hand (or delete them if the EU copy is newer), then run delete-old again.` };
      await w.buckets.from.delete(page.objects.map((o) => o.key));
    }
  }
  const r = await must(w, c, null, "delete-old", { moveId });
  if (r.left) return { done: false, objects: r.objects };
  return { done: true };
}

const STEPS: Record<RegionMoveStepName, Step> = {
  status: (w, c, to) => status(w, c, to),
  preflight,
  drain,
  freeze,
  "freeze-objects": (w, c) => freezeObjects(w, c),
  "copy-company": copyCompany,
  "copy-objects": (w, c) => copyObjects(w, c),
  "copy-files": copyFiles,
  verify: (w, c, to) => verify(w, c, to),
  switch: (w, c, to) => switchRegion(w, c, to),
  rearm: (w, c, to) => rearm(w, c, to),
  abort: (w, c, to) => abort(w, c, to),
  "delete-old": (w, c, to) => deleteOld(w, c, to)
};

/** POST /admin/api/region-move/<step> {company, to: "eu"} (admin.ts). */
export async function handleRegionMoveAdmin(request: Request, env: Env, url: URL, body: Record<string, any> | null): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
  const step = url.pathname.slice("/admin/api/region-move/".length);
  const out = await runRegionMoveStep(moveWorld(env), step, body ?? {});
  return Response.json(out.body, { status: out.status, headers: { "cache-control": "no-store" } });
}
