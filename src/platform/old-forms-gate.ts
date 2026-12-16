// Who agreed, so to say, that a website's old sign-up forms save
// (capabilities/hosting/old-forms.ts; Jan, 16 December 2026: the founder must
// know before we collect anything for them). One row per company, migration
// 0166:
// - toldOldForms: the owner was told, by an email of ours that went out.
//   The company's old forms save from the day that email names (its start
//   everywhere: 12:00 UTC), so a no before then means nothing was saved.
//   Whoever sends that email calls this with its id and that day, right after
//   the send; nothing calls it yet (Jan sends it by hand). An owner who
//   comes later wasn't told: off until they are. A handover is seen within
//   about 2 minutes (the object's minute, the edge's record).
// - stopOldForms: no, for good. No later email turns it on again. By the
//   owner's or an admin's AI (updateCompany oldForms: false). What was saved
//   stays in the sign-up list; the founder deletes it there.
// Read by the company's object for the edge's record (static-signups.ts
// oldFormsOn): a no reaches visitors within seconds, and a page still open
// after it isn't saved either (app-serve.ts OLD_FORM_ACTION).
// - oldFormsDryRun: who would get the email (admin.ts), with every page of
//   every app (live and preview) that would change. Reads only.
import { recordAudit, type AuditActorKind } from "./audit";
import { platformAppUrl } from "../capabilities/hosting/app-address";
import { OLD_FORM_ACTION, type AppEnv, type AppRecord } from "../capabilities/hosting/app-serve";
import type { SaveOldForms } from "../capabilities/hosting/static-signups";
import type { Env } from "./types";

export const OLD_FORMS_TOLD = "oldforms.told";
export const OLD_FORMS_NO = "oldforms.no";

type GateEnv = Pick<Env, "DB" | "COMPANY_DO">;
const isMissing = (e: unknown) => /no such table/i.test(String((e as Error)?.message ?? e));

/** The company's object reads it again now (else within a minute). */
async function seen(env: GateEnv, companyId: string): Promise<void> {
  try {
    await (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { oldFormsChanged(): Promise<void> }).oldFormsChanged();
  } catch (e) {
    console.error("old forms: the company's object wasn't told", companyId, String(e).slice(0, 200));
  }
}

/** The start of a day (YYYY-MM-DD) for everyone: its midnight in the last
 *  time zone (UTC-12). Null: not a day. */
export function oldFormsStart(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = Date.parse(`${day}T12:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(day) ? t : null;
}

/** The email that tells the company's owner went out, naming day (YYYY-MM-DD):
 *  its old forms save from that day (not before the email). False: not its
 *  owner, or somebody said no before. */
export async function toldOldForms(env: GateEnv, p: { companyId: string; userId: string; mailId: string; day: string }, now = Date.now()): Promise<boolean> {
  if (!p.mailId) throw new Error("toldOldForms: the id of the email that was sent");
  const start = oldFormsStart(p.day);
  if (start === null) throw new Error("toldOldForms: the day the email names, as YYYY-MM-DD");
  const r = await env.DB.prepare(
    `INSERT INTO old_form_company (company_id, told_user, told_at, told_mail)
     SELECT id, user_id, ?3, ?4 FROM "company" WHERE id = ?1 AND user_id = ?2
     ON CONFLICT(company_id) DO UPDATE SET told_user = excluded.told_user, told_at = excluded.told_at, told_mail = excluded.told_mail WHERE no_at IS NULL
     RETURNING company_id`
  )
    .bind(p.companyId, p.userId, new Date(Math.max(start, now)).toISOString(), p.mailId)
    .first();
  if (!r) return false;
  await recordAudit(env.DB, { companyId: p.companyId, kind: "system", action: OLD_FORMS_TOLD, detail: `the owner was told that the website's old sign-up forms save from ${p.day}` });
  await seen(env, p.companyId);
  return true;
}

/** No, for good (the caller checked who it is). Also before we told anyone. */
export async function stopOldForms(env: GateEnv, companyId: string, who: { kind: AuditActorKind; userId: string; label?: string | null; via: "mcp" }, now = Date.now()): Promise<{ ok: true } | { error: string }> {
  let first: unknown;
  try {
    first = await env.DB.prepare(
      `INSERT INTO old_form_company (company_id, no_at, no_by, no_via) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(company_id) DO UPDATE SET no_at = excluded.no_at, no_by = excluded.no_by, no_via = excluded.no_via WHERE no_at IS NULL
       RETURNING company_id`
    )
      .bind(companyId, new Date(now).toISOString(), who.userId, who.via)
      .first();
  } catch (e) {
    if (isMissing(e)) return { error: "This isn't available yet. Try again later." };
    throw e;
  }
  if (first) await recordAudit(env.DB, { companyId, kind: who.kind, actorId: who.userId, label: who.label ?? null, via: who.via, action: OLD_FORMS_NO, detail: "the website's old sign-up forms save nothing, for good" });
  await seen(env, companyId);
  return { ok: true };
}

/** The company is deleted for good. */
export async function forgetOldForms(db: D1Database, companyId: string): Promise<void> {
  await db
    .prepare(`DELETE FROM old_form_company WHERE company_id = ?`)
    .bind(companyId)
    .run()
    .catch((e) => {
      if (!isMissing(e)) throw e;
    });
}

// ---------- Who would get the email (a dry run) ----------

type Edge = {
  appNames(): Promise<string[]>;
  appEdgeRecord(app: string, env: AppEnv): Promise<AppRecord | { unchanged: true }>;
  appEdgeFile(filesId: string, path: string): Promise<string | null>;
};
/** At most this many pages read per company */
const DRY_RUN_PAGES = 300;
export interface OldFormsCandidate {
  id: string;
  slug: string;
  company: string;
  owner: string | null;
  ownerName: string | null;
  /** Every page of its apps served from files, live and preview, with the
   *  old forms on it that would save */
  pages: { app: string; env: AppEnv; path: string; forms: number }[];
  /** More pages than were read */
  more?: true;
  told: string | null;
  no: string | null;
  /** Gets the email: forms to save, not told yet, no no */
  wouldGet: boolean;
}

/** A page of companies (by id; next for the next page): those with a page,
 *  in any app served from files (live or preview), that has an old sign-up
 *  form we would save (old-forms.ts), with what the gate knows of them. */
export async function oldFormsDryRun(env: GateEnv, save: SaveOldForms, o: { after: string; limit: number }): Promise<{ scanned: number; companies: OldFormsCandidate[]; failed: string[]; next: string | null }> {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.slug, c.name, c.user_id, u.email, u.name AS owner_name FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id > ? ORDER BY c.id LIMIT ?`
  )
    .bind(o.after, o.limit)
    .all<{ id: string; slug: string; name: string; user_id: string; email: string | null; owner_name: string | null }>();
  const rows = results || [];
  const gate = new Map<string, { told_at: string | null; told_user: string | null; no_at: string | null }>();
  if (rows.length) {
    const r = await env.DB.prepare(`SELECT company_id, told_at, told_user, no_at FROM old_form_company WHERE company_id IN (${rows.map(() => "?").join(",")})`)
      .bind(...rows.map((c) => c.id))
      .all<{ company_id: string; told_at: string | null; told_user: string | null; no_at: string | null }>()
      .catch((e) => {
        if (isMissing(e)) return { results: [] };
        throw e;
      });
    for (const g of r.results || []) gate.set(g.company_id, g);
  }
  const count = (h: string) => h.split(`action="${OLD_FORM_ACTION}"`).length - 1;
  const companies: OldFormsCandidate[] = [];
  const failed: string[] = [];
  for (const c of rows) {
    try {
      const edge = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(c.id)) as unknown as Edge;
      const pages: OldFormsCandidate["pages"] = [];
      let read = 0;
      let more = false;
      for (const app of await edge.appNames()) {
        for (const appEnv of ["production", "preview"] as AppEnv[]) {
          const rec = await edge.appEdgeRecord(app, appEnv);
          if ("unchanged" in rec || !rec.found || rec.disabled || !rec.version) continue;
          const v = rec.version;
          // Served from files (app-serve.ts serveRecord): a static app, or the
          // website's worker without the plan
          if (!(v.kind === "static" || (rec.main && rec.tier !== "paid" && v.files.includes("index.html")))) continue;
          const files = new Set(v.files);
          const isPage = (pathname: string) => {
            const path = pathname.replace(/^\/+/, "");
            return !path || [path, `${path}.html`, `${path.replace(/\/$/, "")}/index.html`].some((f) => f.endsWith(".html") && files.has(f));
          };
          const url = new URL(platformAppUrl(app, c.slug, appEnv, rec.previewToken));
          for (const path of v.files.filter((f) => /\.html?$/i.test(f))) {
            if (read++ >= DRY_RUN_PAGES) {
              more = true;
              break;
            }
            const html = await edge.appEdgeFile(v.filesId, path);
            if (!html) continue;
            const out = await save(html, { url: new URL("/" + path.replace(/(^|\/)index\.html$/, "$1"), url), isPage, siteKey: null });
            const forms = count(out) - count(html);
            if (forms > 0) pages.push({ app, env: appEnv, path, forms });
          }
        }
      }
      if (!pages.length) continue;
      const g = gate.get(c.id);
      const told = g?.told_at && g.told_user === c.user_id ? g.told_at : null;
      const wouldGet = !told && !g?.no_at && !!c.email;
      companies.push({
        id: c.id,
        slug: c.slug,
        company: c.name,
        owner: c.email,
        ownerName: c.owner_name,
        pages,
        ...(more ? { more: true as const } : {}),
        told,
        no: g?.no_at ?? null,
        wouldGet
      });
    } catch (e) {
      failed.push(c.id);
      console.error("old forms dry run failed", c.id, String(e).slice(0, 200));
    }
  }
  return { scanned: rows.length, companies, failed, next: rows.length === o.limit ? rows[rows.length - 1].id : null };
}
