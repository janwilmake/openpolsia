// Who agreed, so to say, that a website's old sign-up forms save
// (capabilities/hosting/old-forms.ts; Jan, 16 December 2026: the founder must
// know before we collect anything for them). One row per company, migration
// 0166:
// - toldOldForms: the owner was told, by an email of ours that went out.
//   The company's old forms save from the day that email names (its start
//   everywhere: 12:00 UTC), so a no before then means nothing was saved.
//   Whoever sends that email calls this with its id and that day, right after
//   the send; nothing calls it yet (the text waits for Jan). An owner who
//   comes later wasn't told: off until they are. A handover is seen within
//   about 2 minutes (the object's minute, the edge's record).
// - stopOldForms: no, for good. No later email turns it on again. By the
//   signed link in that email (oldFormsStopUrl, handleOldFormsStop) or by the
//   owner's or an admin's AI (updateCompany oldForms: false). What was saved
//   stays in the sign-up list; the founder deletes it there.
// Read by the company's object for the edge's record (static-signups.ts
// oldFormsOn): a no reaches visitors within seconds, and a page still open
// after it isn't saved either (app-serve.ts OLD_FORM_ACTION).
// - oldFormsDryRun: who would get the email (admin.ts), with its text and
//   every page of every app (live and preview) that would change. Reads only.
import { recordAudit, type AuditActorKind } from "./audit";
import { brandOf, brandOfHost, type Brand } from "./brand";
import { platformAppUrl } from "../capabilities/hosting/app-address";
import { OLD_FORM_ACTION, type AppEnv, type AppRecord } from "../capabilities/hosting/app-serve";
import type { SaveOldForms } from "../capabilities/hosting/static-signups";
import { b64url, timingSafeEqual } from "./encode";
import { escapeHtml, type Env } from "./types";

export const OLD_FORMS_STOP_PATH = "/old-forms/stop/";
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
/** A day as the email names it: "18 December" */
export const oldFormsDay = (day: string) => new Date(`${day}T12:00:00.000Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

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
export async function stopOldForms(env: GateEnv, companyId: string, who: { kind: AuditActorKind; userId: string; label?: string | null; via: "link" | "mcp" }, now = Date.now()): Promise<{ ok: true } | { error: string }> {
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

// ---------- The link in the email ----------

async function signature(secret: string, companyId: string, userId: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`old-forms-stop:${companyId}:${userId}`))));
}

/** /old-forms/stop/<company id>.<owner's user id>.<signature>, on the brand's site */
export async function oldFormsStopUrl(secret: string, companyId: string, userId: string, brand: Brand): Promise<string> {
  return `https://${brand.siteDomain}${OLD_FORMS_STOP_PATH}${encodeURIComponent(companyId)}.${encodeURIComponent(userId)}.${await signature(secret, companyId, userId)}`;
}

/** Opening it (GET) shows one button, so a mail scanner that opens every link
 *  can't say no; the button (POST) does. The link is the key, for as long as
 *  that user owns the company. */
export async function handleOldFormsStop(request: Request, env: GateEnv & Pick<Env, "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
  const brand = brandOfHost(url.hostname);
  const page = (status: number, title: string, line: string, button = "") =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(brand.name)}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p style="color:#555">${escapeHtml(line)}</p>${button ? `<form method="post"><button style="padding:12px 20px;font:inherit">${escapeHtml(button)}</button></form>` : ""}</body></html>`,
      { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Frame-Options": "DENY" } }
    );
  const [companyId, userId, sig, more] = url.pathname.slice(OLD_FORMS_STOP_PATH.length).split(".").map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return "";
    }
  });
  const invalid = () => page(404, "Link not valid", "This link isn't valid (anymore). Copy the whole link from the email.");
  if (!companyId || !userId || !sig || more !== undefined || !env.BETTER_AUTH_SECRET || !timingSafeEqual(sig, await signature(env.BETTER_AUTH_SECRET, companyId, userId))) return invalid();
  const company = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, userId).first<{ name: string }>();
  if (!company) return invalid();
  if (request.method !== "POST") return page(200, `Stop saving sign-ups for ${company.name}?`, "The old sign-up forms on its website then save nothing, for good. Sign-ups you already have stay.", "Stop saving");
  const out = await stopOldForms(env, companyId, { kind: "user", userId, via: "link" });
  if ("error" in out) return page(503, "Not now", out.error);
  return page(200, "Stopped", `The old sign-up forms on ${company.name}'s website save nothing anymore.`);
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

/** The email, as Jan approved it (16 December 2026; "forms": every page and
 *  app of the website, not only its home page). day: from when they save, as
 *  oldFormsDay says it. */
export function oldFormsMail(p: { company: string; name: string | null; day: string; stopUrl: string }): { subject: string; text: string } {
  return {
    subject: `The sign-up forms on ${p.company}`,
    text:
      `Hi ${p.name?.trim().split(/\s+/)[0] || "there"}, the sign-up forms on your website didn't save anyone. That was a mistake in our old builder, sorry.\n\n` +
      `We've fixed it: from ${p.day}, sign-ups are saved for you, and you get an email when the first one comes in.\n\n` +
      `Rather not? Turn it off: ${p.stopUrl}\n\n` +
      `Jan`
  };
}

type DryRunEnv = GateEnv & Pick<Env, "BETTER_AUTH_SECRET">;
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
  mail?: { subject: string; text: string };
}

/** A page of companies (by id; next for the next page): those with a page,
 *  in any app served from files (live or preview), that has an old sign-up
 *  form we would save (old-forms.ts), with what the gate knows of them.
 *  day: YYYY-MM-DD, the day the email would name. */
export async function oldFormsDryRun(env: DryRunEnv, save: SaveOldForms, o: { after: string; limit: number; day: string }): Promise<{ scanned: number; companies: OldFormsCandidate[]; failed: string[]; next: string | null }> {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.slug, c.name, c.user_id, c.brand, u.email, u.name AS owner_name FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id > ? ORDER BY c.id LIMIT ?`
  )
    .bind(o.after, o.limit)
    .all<{ id: string; slug: string; name: string; user_id: string; brand: string | null; email: string | null; owner_name: string | null }>();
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
        wouldGet,
        ...(wouldGet && env.BETTER_AUTH_SECRET ? { mail: oldFormsMail({ company: c.name, name: c.owner_name, day: oldFormsDay(o.day), stopUrl: await oldFormsStopUrl(env.BETTER_AUTH_SECRET, c.id, c.user_id, brandOf(c.brand)) }) } : {})
      });
    } catch (e) {
      failed.push(c.id);
      console.error("old forms dry run failed", c.id, String(e).slice(0, 200));
    }
  }
  return { scanned: rows.length, companies, failed, next: rows.length === o.limit ? rows[rows.length - 1].id : null };
}
