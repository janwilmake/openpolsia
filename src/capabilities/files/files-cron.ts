// The files' crons and a move's copy (files.ts): the interrupted cleanups,
// the reconcile against R2, an app's files copied to another company. Only
// the worker's crons and a move use them: they come with the Worker's
// second part, not with what serves apps.

import { copyForMove, thereForMove } from "./copy-object";
import { MAX_LIST, RECONCILE_GRACE_MS, cleanupPrefix, newVer, runFilesCleanup, validCompanyId, type FilesBindings } from "./files";
import { FileIndex, fileIndex, prefixEnd, type FileFix } from "./file-index";
import { companyDo } from "../../platform/company-region";
import { within } from "../hosting/app-copies";

/** Cron: finish the cleanups that were interrupted (oldest first; one that
 *  failed waits, see cleanupBackoffMs). */
export async function sweepFileCleanups(env: FilesBindings, maxPrefixes = 20): Promise<void> {
  if (!env.FILES) return;
  const { results } = await env.DB.prepare("SELECT prefix FROM file_cleanup WHERE next_at IS NULL OR next_at <= ? ORDER BY created_at LIMIT ?").bind(new Date().toISOString(), maxPrefixes).all<{ prefix: string }>();
  for (const r of results || []) {
    try {
      await runFilesCleanup(env, r.prefix, { maxBatches: 20 });
    } catch (e) {
      console.error("files cleanup sweep failed", String(e).slice(0, 200));
    }
  }
}

// ---------- Reconcile (cron) ----------

/** A company too large to check file by file is counted again this often. */
const RECOUNT_LARGE_MS = 86400_000;
/** Rows read, and fixes written, per call to the index */
const RECONCILE_PAGE = 2000;
/** A company's object gets this long for each answer: then the next company
 *  has its turn */
const ANSWER_MS = 30_000;

/** Correct the usage rows of a few companies from what R2 really holds
 *  (a put that crashed after its reservation, concurrent replacements):
 *  the companies with files (file_total, written by their objects) checked
 *  longest ago first, or the ones asked for (only). A company
 *  with more than maxObjects files is skipped (and marked checked). Then
 *  the company's kept total is counted again and a difference logged; for
 *  those large ones at most once a day, and one per run. One that fails is
 *  logged, marked checked, and not in the answer. */
export async function reconcileFileUsage(
  env: FilesBindings,
  opts: { companies?: number; maxObjects?: number; now?: number; only?: string[] } = {}
): Promise<{ company: string; fixed: number }[]> {
  if (!env.FILES) return [];
  const bucket = env.FILES;
  const now = opts.now ?? Date.now();
  const results = opts.only
    ? opts.only.map((company_id) => ({ company_id }))
    : (
        await env.DB.prepare(
          `SELECT t.company_id FROM file_total t JOIN "company" c ON c.id = t.company_id LEFT JOIN file_reconcile r ON r.company_id = t.company_id WHERE t.files > 0 ORDER BY r.checked_at IS NOT NULL, r.checked_at LIMIT ?`
        )
          .bind(opts.companies ?? 3)
          .all<{ company_id: string }>()
      ).results;
  let large = 0;
  const out: { company: string; fixed: number }[] = [];
  for (const { company_id: companyId } of results || []) {
    if (!validCompanyId(companyId)) continue;
    /** null: not checked */
    let fixed: number | null = null;
    try {
      const prefix = `${companyId}/`;
      const inR2 = new Map<string, number>();
      let cursor: string | undefined;
      let tooMany = false;
      for (;;) {
        const r = await bucket.list({ prefix, limit: MAX_LIST, ...(cursor ? { cursor } : {}) });
        for (const o of r.objects) inR2.set(o.key, o.size);
        if (inR2.size > (opts.maxObjects ?? 20_000)) {
          tooMany = true;
          break;
        }
        if (!r.truncated) break;
        cursor = (r as any).cursor;
        if (!cursor) break;
      }
      const index = new FileIndex((op) => within(fileIndex(env, companyId).run(op), ANSWER_MS));
      if (!tooMany) {
        const rows: { key: string; size: number; updated_at: string }[] = [];
        for (let after: string | undefined; ;) {
          const page = await index.range(prefix, `${companyId}0`, RECONCILE_PAGE, after);
          rows.push(...page);
          if (page.length < RECONCILE_PAGE) break;
          after = page[page.length - 1].key;
        }
        const settled = (r: { updated_at: string }) => now - Date.parse(r.updated_at) > RECONCILE_GRACE_MS;
        const fixes: FileFix[] = [];
        const seen = new Set<string>();
        for (const row of rows) {
          seen.add(row.key);
          if (!settled(row)) continue;
          const size = inR2.get(row.key);
          if (size === undefined) fixes.push({ key: row.key, was: row.updated_at, size: null });
          else if (size !== Number(row.size)) fixes.push({ key: row.key, was: row.updated_at, size });
        }
        for (const [key, size] of inR2) if (!seen.has(key)) fixes.push({ key, add: size });
        for (let i = 0; i < fixes.length; i += RECONCILE_PAGE) await index.fix(fixes.slice(i, i + RECONCILE_PAGE));
        fixed = fixes.length;
      }
      try {
        // A large one: once a day (by when whoever decides last counted it),
        // and one per run
        if (!tooMany || !large) {
          const r = await index.recount(tooMany ? RECOUNT_LARGE_MS : 0, now);
          if (!r.skipped) {
            if (tooMany) large++;
            if (r.off) console.error(JSON.stringify({ file_total_off: companyId, files: r.off.files, bytes: r.off.bytes }));
          }
        }
      } catch (e) {
        // The files were checked: the company is done, the next ones still
        // get their turn
        console.error("files reconcile: total not counted", companyId, String(e).slice(0, 200));
      }
      fixed ??= 0;
    } catch (e) {
      // (this company again at its next turn, the next one now)
      console.error("files reconcile: company not checked", companyId, String(e).slice(0, 200));
    }
    // Trash copies nobody lists, logged (doc-files.ts unlistedTrash): only its object knows
    try {
      const own = env.COMPANY_DO && (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO }, companyId) as unknown as { unlistedTrash?(c: string): Promise<unknown> });
      if (own && typeof own.unlistedTrash === "function") await within(own.unlistedTrash(companyId), ANSWER_MS);
    } catch (e) {
      console.error("files reconcile: trash not looked at", companyId, String(e).slice(0, 200));
    }
    await env.DB.prepare("INSERT INTO file_reconcile (company_id, checked_at) VALUES (?, ?) ON CONFLICT(company_id) DO UPDATE SET checked_at = excluded.checked_at").bind(companyId, new Date(now).toISOString()).run();
    if (fixed) console.log(JSON.stringify({ files_reconciled: companyId, fixed }));
    if (fixed !== null) out.push({ company: companyId, fixed });
  }
  return out;
}

/** One company's reconcile in bounded calls, by key, whatever its size
 *  (the admin, for a company past reconcileFileUsage's maxObjects): each
 *  page takes R2's next `limit` keys after `after` and the index's rows in
 *  the same keys, and fixes them as the cron does. next: the key to go on
 *  after in the next call; null: done, and then the kept total is counted
 *  again (off: how far it was). */
export async function reconcileFilesPages(
  env: FilesBindings,
  companyId: string,
  o: { after?: string | null; pages?: number; limit?: number; now?: number } = {}
): Promise<{ checked: number; fixed: number; next: string | null; off?: { files: number; bytes: number } | null }> {
  if (!env.FILES || !validCompanyId(companyId)) throw new Error("files reconcile: no bucket, or not a company id");
  const prefix = `${companyId}/`;
  const end = `${companyId}0`;
  const now = o.now ?? Date.now();
  const limit = Math.min(Math.max(o.limit ?? MAX_LIST, 1), MAX_LIST);
  const index = fileIndex(env, companyId);
  const settled = (r: { updated_at: string }) => now - Date.parse(r.updated_at) > RECONCILE_GRACE_MS;
  let after = o.after || null;
  let checked = 0;
  let fixed = 0;
  for (let p = 0; p < Math.max(1, o.pages ?? 1); p++) {
    const r = await env.FILES.list({ prefix, limit, ...(after ? { startAfter: after } : {}) });
    const inR2 = new Map(r.objects.map((x) => [x.key, x.size]));
    // These keys: up to R2's last one, or to the end of the company
    const last = r.truncated && r.objects.length ? r.objects[r.objects.length - 1].key : null;
    const rows: { key: string; size: number; updated_at: string }[] = [];
    for (let from = after ?? undefined; ; ) {
      const page = await index.range(prefix, end, RECONCILE_PAGE, from);
      const within = last === null ? page : page.filter((x) => x.key <= last);
      rows.push(...within);
      if (page.length < RECONCILE_PAGE || within.length < page.length) break;
      from = page[page.length - 1].key;
    }
    const fixes: FileFix[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.key);
      if (!settled(row)) continue;
      const size = inR2.get(row.key);
      if (size === undefined) fixes.push({ key: row.key, was: row.updated_at, size: null });
      else if (size !== Number(row.size)) fixes.push({ key: row.key, was: row.updated_at, size });
    }
    for (const [key, size] of inR2) if (!seen.has(key)) fixes.push({ key, add: size });
    for (let i = 0; i < fixes.length; i += RECONCILE_PAGE) await index.fix(fixes.slice(i, i + RECONCILE_PAGE));
    checked += Math.max(rows.length, inR2.size);
    fixed += fixes.length;
    if (last === null) {
      const rc = await index.recount(0, now);
      if (fixed) console.log(JSON.stringify({ files_reconciled: companyId, fixed }));
      return { checked, fixed, next: null, off: rc.skipped ? null : rc.off };
    }
    after = last;
  }
  if (fixed) console.log(JSON.stringify({ files_reconciled: companyId, fixed, next: after }));
  return { checked, fixed, next: after };
}

/** Files of a page copied at once (copyAppFilesPage). Each copy holds two
 *  of a call's six connections (the source's body while it streams into
 *  the put), so three; more would make Cloudflare cut the oldest
 *  ("Response closed due to connection limit"). More at once means more
 *  calls at once (runners, as the move kit's import has). */
export const COPY_AT_ONCE = 3;
/** The since mode's heads of the old files at once (they are light) */
export const SINCE_HEADS_AT_ONCE = 10;
/** A page's bytes at most (files up to 100 MB each): the rest of the listed
 *  page comes in the next call, from an "after:<key>" cursor */
export const COPY_PAGE_BYTES = 256 * 1024 * 1024;

/** One page of an app's files copied to the same app in another company
 *  (same paths, type and bytes; the usage row counts for the new company).
 *  onlyChanged: a later pass copies only what is missing there or newer
 *  here (written during the copy), and gives a file that is there without
 *  its row its row (a page cut off before its rows were written). since
 *  (ISO): only the files the old company's index says were written at or
 *  after it, copied as onlyChanged does (a pass over what an app that
 *  writes all the time added during the last full pass: a few pages, not
 *  every file again); with until, only those written before it (a pass
 *  that ends: what is written while it runs comes in a later one).
 *  before: the switch's time, in the passes after it (thereForMove). The old
 *  company's files stay (its trash deletes them after 7 days). Bypasses
 *  the daily limits: a move is one operation of the platform, checked
 *  against the quota before it starts. */
export async function copyAppFilesPage(
  env: FilesBindings,
  o: { from: string; fromApp: string; to: string; app: string; cursor?: string | null; onlyChanged?: boolean; limit?: number; since?: string; until?: string; before?: string }
): Promise<{ copied: number; bytes: number; cursor: string | null }> {
  if (!env.FILES) return { copied: 0, bytes: 0, cursor: null };
  const R2 = env.FILES;
  const fromPrefix = cleanupPrefix(o.from, o.fromApp);
  const toPrefix = cleanupPrefix(o.to, o.app);
  const after = o.cursor?.startsWith("after:") ? o.cursor.slice(6) : null;
  const limit = Math.min(o.limit || 100, 500);
  let list: { objects: R2Object[]; truncated: boolean };
  if (o.since) {
    // The old company's rows written since, then each file as R2 has it
    // now (one deleted meanwhile: none; the prune of the last full pass,
    // or the old copy's trash, has it)
    const rows = await fileIndex(env, o.from).range(fromPrefix, prefixEnd(fromPrefix), limit, after ?? undefined, o.since, o.until);
    // (a few at a time, as the copies: never hundreds of R2 calls at once)
    const found: (R2Object | null)[] = [];
    for (let i = 0; i < rows.length; i += SINCE_HEADS_AT_ONCE) found.push(...(await Promise.all(rows.slice(i, i + SINCE_HEADS_AT_ONCE).map((r) => R2.head(r.key)))));
    const objects = found.filter((h): h is R2Object => !!h);
    // (a page whose files are all gone goes on after its last row)
    if (!objects.length && rows.length === limit) return { copied: 0, bytes: 0, cursor: "after:" + rows[rows.length - 1].key };
    list = { objects, truncated: rows.length === limit };
  } else list = await R2.list({ prefix: fromPrefix, limit, ...(after ? { startAfter: after } : o.cursor ? { cursor: o.cursor } : {}) });
  // (at most COPY_PAGE_BYTES, at least one file)
  const heads: R2Object[] = [];
  let pageBytes = 0;
  for (const h of list.objects) {
    if (heads.length && pageBytes + h.size > COPY_PAGE_BYTES) break;
    heads.push(h);
    pageBytes += h.size;
  }
  const cut = heads.length < list.objects.length;
  const target = (h: R2Object) => toPrefix + h.key.slice(fromPrefix.length);
  const index = fileIndex(env, o.to);
  const indexed = o.onlyChanged || o.since ? new Set((await index.rows(heads.map(target))).map((r) => r.key)) : null;
  // The page's rows in one write to the index, also those copied before a
  // failure: never a file there without its row
  const rows: { key: string; size: number; ver: string }[] = [];
  // (a file there without its row: added only if still without one, as the
  // reconcile does: never over a row the app wrote meanwhile)
  const adds: FileFix[] = [];
  let copied = 0;
  let bytes = 0;
  const one = async (head: R2Object) => {
    const key = target(head);
    let there: R2Object | null = null;
    if (indexed) {
      there = await R2.head(key);
      // Copied already, or written there since (never overwritten by an older one)
      if (there && thereForMove(there, head, o.before)) {
        if (!indexed.has(key)) adds.push({ key, add: there.size });
        return;
      }
    }
    const obj = await copyForMove(R2, head.key, key, o.before ? there : undefined);
    if (!obj) return;
    rows.push({ key, size: obj.size, ver: newVer() });
    copied++;
    bytes += obj.size;
  };
  // (a failure stops the others taking more; the rows go once every copy
  // under way has ended, then the first error)
  const queue = [...heads];
  let failed: { e: unknown } | null = null;
  await Promise.all(Array.from({ length: Math.min(COPY_AT_ONCE, queue.length) }, async () => {
    for (let head = queue.shift(); head && !failed; head = queue.shift()) {
      try {
        await one(head);
      } catch (e) {
        failed ??= { e };
      }
    }
  }));
  if (rows.length) await index.put(rows);
  if (adds.length) await index.fix(adds);
  if (failed) throw (failed as { e: unknown }).e;
  // (the next page begins after this page's last key: also after R2's own
  // cursor of a job from before, never the two mixed)
  const cursor = cut || list.truncated ? "after:" + heads[heads.length - 1].key : null;
  return { copied, bytes, cursor };
}
