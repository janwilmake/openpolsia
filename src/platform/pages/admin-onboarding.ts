// /admin/onboarding (JSON: GET /admin/api/onboarding): who signs up, what we
// found out about them and where they stand, to see what kind of customers
// come in and pick a niche. The founder research (one researcher per sign-up,
// ~/.openpolsia/founder-research-brief.md) pushes its findings with
// POST /admin/api/onboarding/<user id>: headline, business, niche, fit,
// finding, next, links, a small photo. Where they stand comes from
// founder_step (founder-step.ts), the waiting list and their companies.
// Admin only (admin.ts audits every call); the rows go with the account
// (account.ts). Shows people who signed up in the last 60 days, and everyone
// with a profile.
import { STEPS, stepOfId, type StepId } from "../founder-step";
import { notEvalUser } from "../evals";
import { AUTO_CHARGE_READY_SQL } from "../pricing";
import { escapeHtml as esc } from "../types";

const DAY = 86_400_000;
/** At most this many people (the researched ones first) */
export const ROWS_MAX = 1000;
export const FITS = ["fit", "maybe", "low", "competitor", "risk"] as const;
export type Fit = (typeof FITS)[number];
/** A photo as a data: URL, at most this long (about 48 KB of image) */
const PHOTO_MAX = 66_000;
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const httpsUrl = (v: unknown, max = 300): string | null => {
  if (typeof v !== "string" || v.length > max) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
};

export interface Profile {
  headline: string | null;
  business: string | null;
  niche: string | null;
  fit: Fit | null;
  finding: string | null;
  next: string | null;
  links: string[];
  photo: string | null;
  photoSource: string | null;
  updatedAt: string | null;
}
export interface OnboardingRow {
  id: string;
  email: string | null;
  name: string | null;
  country: string | null;
  brand: string;
  joined: string | null;
  /** Google's picture from the sign-in, when there is no photo of our own */
  image: string | null;
  step: StepId | null;
  since: string | null;
  stuck: boolean;
  reason: string | null;
  ai: string | null;
  companies: string | null;
  phone: boolean;
  /** The plan and summary they pasted after the interview (first-run.ts), their own text */
  firstPlan?: { summary: string; plan: string; at: string } | null;
  /** Their card is ready to charge (pricing.ts, the gate) */
  card: boolean;
  signupLinks: string[];
  profile: Profile | null;
}

const TEXT_FIELDS = { headline: 200, business: 400, finding: 600, next: 300 } as const;

/** A POST body checked: only the keys it has change; null clears one. */
export function profileChange(body: Record<string, unknown> | null): { change: Partial<Profile> } | { error: string } {
  if (!body) return { error: "Send a JSON object." };
  const known = new Set([...Object.keys(TEXT_FIELDS), "niche", "fit", "links", "photo", "photoSource"]);
  const unknown = Object.keys(body).filter((k) => !known.has(k));
  if (unknown.length) return { error: `Unknown fields: ${unknown.join(", ")}. Known: ${[...known].join(", ")}.` };
  const change: Partial<Profile> = {};
  for (const [k, max] of Object.entries(TEXT_FIELDS) as [keyof typeof TEXT_FIELDS, number][]) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v === null || v === "") change[k] = null;
    else if (typeof v !== "string" || v.trim().length > max) return { error: `${k}: text of at most ${max} characters, or null.` };
    else change[k] = v.trim();
  }
  if ("niche" in body) {
    const v = body.niche;
    if (v === null || v === "") change.niche = null;
    else if (typeof v !== "string" || v.trim().length > 40) return { error: "niche: one short label (at most 40 characters), or null." };
    else change.niche = v.trim().toLowerCase().replace(/\s+/g, " ");
  }
  if ("fit" in body) {
    if (body.fit === null) change.fit = null;
    else if (!FITS.includes(body.fit as Fit)) return { error: `fit: one of ${FITS.join(", ")}, or null.` };
    else change.fit = body.fit as Fit;
  }
  if ("links" in body) {
    if (!Array.isArray(body.links) || body.links.length > 8) return { error: "links: a list of at most 8 https addresses." };
    const links = body.links.map((l) => httpsUrl(l));
    if (links.some((l) => !l)) return { error: "links: each an https address of at most 300 characters." };
    change.links = links as string[];
  }
  if ("photo" in body) {
    const v = body.photo;
    if (v === null || v === "") change.photo = null;
    else if (typeof v !== "string" || v.length > PHOTO_MAX || !PHOTO_RE.test(v)) return { error: "photo: a data:image/jpeg, png or webp base64 URL of at most about 48 KB (crop to a 160 px square first), or null." };
    else change.photo = v;
  }
  if ("photoSource" in body) {
    if (body.photoSource === null || body.photoSource === "") change.photoSource = null;
    else {
      const u = httpsUrl(body.photoSource);
      if (!u) return { error: "photoSource: the https address the picture is from, or null." };
      change.photoSource = u;
    }
  }
  if (!Object.keys(change).length) return { error: "Nothing to change." };
  return { change };
}

const linksOf = (s: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(s || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** Saves a change to one person's profile. 404: no such account.
 *  before: the profile as it was (null: there was none) */
/** SQL: true for who only came in through a company's Claude organisation
 *  (auto-connect) and never accepted the terms themselves. We don't look them
 *  up (privacy policy, "Joining through Claude"): not on the list the founder
 *  research works from, also not with notes from before, and nothing new about
 *  them is kept (scripts/owner-yes-check.sql counts such notes). */
const ONLY_BY_CLAUDE = (id: string) => `(EXISTS (SELECT 1 FROM claude_org_person cp WHERE cp.user_id = ${id} AND cp.joined = 1) AND NOT EXISTS (SELECT 1 FROM user_terms ut WHERE ut.user_id = ${id} AND ut.status = 'accepted'))`;

export async function saveProfile(db: D1Database, userId: string, change: Partial<Profile>, by: string, now = new Date()): Promise<{ ok: true; profile: Profile; before: Profile | null } | { error: string; status: number }> {
  const user = await db.prepare(`SELECT id, ${ONLY_BY_CLAUDE("\"user\".id")} AS by_claude FROM "user" WHERE id = ? AND ${notEvalUser("id")}`).bind(userId).first<{ id: string; by_claude: number }>();
  if (!user) return { error: "No such account (or an eval or trial account)", status: 404 };
  if (user.by_claude) return { error: "Not saved: they only joined through their company's Claude, and we don't look those people up (privacy policy).", status: 409 };
  const row = await db.prepare(`SELECT * FROM founder_profile WHERE user_id = ?`).bind(userId).first<Record<string, any>>();
  const p: Profile = { ...profileOf(row), ...change, updatedAt: now.toISOString() };
  await db
    .prepare(
      `INSERT INTO founder_profile (user_id, headline, business, niche, fit, finding, next, links, photo, photo_source, updated_at, updated_by)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(user_id) DO UPDATE SET headline = excluded.headline, business = excluded.business, niche = excluded.niche, fit = excluded.fit,
         finding = excluded.finding, next = excluded.next, links = excluded.links, photo = excluded.photo, photo_source = excluded.photo_source,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`
    )
    .bind(userId, p.headline, p.business, p.niche, p.fit, p.finding, p.next, JSON.stringify(p.links), p.photo, p.photoSource, p.updatedAt, by)
    .run();
  return { ok: true, profile: p, before: row ? profileOf(row) : null };
}

function profileOf(r: Record<string, any> | null | undefined): Profile {
  return {
    headline: r?.headline ?? null,
    business: r?.business ?? null,
    niche: r?.niche ?? null,
    fit: FITS.includes(r?.fit) ? r!.fit : null,
    finding: r?.finding ?? null,
    next: r?.next ?? null,
    links: linksOf(r?.links),
    photo: r?.photo ?? null,
    photoSource: r?.photo_source ?? null,
    updatedAt: r?.updated_at ?? null
  };
}

/** leaveOut: our own addresses (our-emails.ts), lowercase. only: this one
 *  person (/admin/onboarding/<id>), however long ago they signed up */
export async function onboardingRows(db: D1Database, leaveOut: string[] = [], now = Date.now(), only?: string): Promise<OnboardingRow[]> {
  const from = new Date(now - 60 * DAY).toISOString();
  const { results } = await db
    .prepare(
      `SELECT u.id, u.email, u.name, u.image, u.country, COALESCE(u.brand, 'openpolsia') AS brand, u."createdAt" AS joined,
              s.step, s.since, s.stuck, s.reason, fi.links AS signup_links, (w.phone IS NOT NULL) AS phone, ${AUTO_CHARGE_READY_SQL("u.id")} AS card,
              (SELECT g.client_name FROM mcp_grant g WHERE g.user_id = u.id AND g.revoked_at IS NULL ORDER BY COALESCE(g.last_used_at, g.created_at) DESC LIMIT 1) AS ai,
              (SELECT GROUP_CONCAT(c.name, ' · ') FROM company c WHERE c.user_id = u.id) AS companies,
              fp.summary AS first_summary, fp.plan AS first_plan, fp.updated_at AS first_plan_at,
              p.user_id AS has_profile, p.headline, p.business, p.niche, p.fit, p.finding, p.next, p.links, p.photo, p.photo_source, p.updated_at
         FROM "user" u
         LEFT JOIN founder_step s ON s.user_id = u.id
         LEFT JOIN founder_intro fi ON fi.user_id = u.id
         LEFT JOIN waitlist_contact w ON w.user_id = u.id
         LEFT JOIN founder_profile p ON p.user_id = u.id
         LEFT JOIN first_plan fp ON fp.user_id = u.id
        WHERE ${notEvalUser("u.id")} AND NOT ${ONLY_BY_CLAUDE("u.id")} AND ${only === undefined ? `(u."createdAt" >= ? OR p.user_id IS NOT NULL)` : "u.id = ?"}
        ORDER BY (p.user_id IS NOT NULL) DESC, u."createdAt" DESC LIMIT ${ROWS_MAX}`
    )
    .bind(only ?? from)
    .all<Record<string, any>>();
  return (results ?? [])
    .sort((a, b) => String(b.joined ?? "").localeCompare(String(a.joined ?? "")))
    .filter((r) => !leaveOut.includes(String(r.email || "").toLowerCase()))
    .map((r) => ({
      id: r.id,
      email: r.email ?? null,
      name: r.name ?? null,
      country: r.country ?? null,
      brand: r.brand,
      joined: r.joined ?? null,
      image: httpsUrl(r.image, 2000),
      step: stepOfId(r.step) ? (r.step as StepId) : null,
      since: r.since ?? null,
      stuck: !!r.stuck,
      reason: r.reason ?? null,
      ai: r.ai ?? null,
      companies: r.companies ?? null,
      phone: !!r.phone,
      card: Number(r.card) === 1,
      signupLinks: linksOf(r.signup_links).map((l) => httpsUrl(l)).filter((l): l is string => !!l),
      firstPlan: r.first_plan ? { summary: String(r.first_summary ?? ""), plan: String(r.first_plan), at: String(r.first_plan_at ?? "") } : null,
      profile: r.has_profile ? profileOf(r) : null
    }));
}

const FIT_COLOR: Record<Fit, string> = { fit: "#2f5d46", maybe: "#8a6d1f", low: "#777", competitor: "#5b4b8a", risk: "#a33" };
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "");
const host = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

/** The page. filter: ?niche= and ?fit= (exact; "none": without one). one:
 *  the page of one person (/admin/onboarding/<id>: the admins' emails link it) */
export function adminOnboardingHTML(rows: OnboardingRow[], filter: { niche?: string | null; fit?: string | null } = {}, one = false): string {
  const count = (key: (r: OnboardingRow) => string) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const nicheOf = (r: OnboardingRow) => r.profile?.niche || "none";
  const fitOf = (r: OnboardingRow) => r.profile?.fit || "none";
  const q = (niche?: string | null, fit?: string | null) => {
    const p = new URLSearchParams();
    if (niche) p.set("niche", niche);
    if (fit) p.set("fit", fit);
    const s = p.toString();
    return `/admin/onboarding${s ? `?${s}` : ""}`;
  };
  const chips = (pairs: [string, number][], on: string | null | undefined, link: (v: string | null) => string) =>
    `<a class="chip${!on ? " on" : ""}" href="${esc(link(null))}">all <b>${rows.length}</b></a>` +
    pairs.map(([v, n]) => `<a class="chip${on === v ? " on" : ""}" href="${esc(link(v))}">${esc(v)} <b>${n}</b></a>`).join("");
  const shown = rows.filter((r) => (!filter.niche || nicheOf(r) === filter.niche) && (!filter.fit || fitOf(r) === filter.fit));
  const researched = rows.filter((r) => r.profile).length;
  const card = (r: OnboardingRow) => {
    const p = r.profile;
    const who = r.name || r.email || r.id;
    const pic = p?.photo || r.image;
    const initials = who
      .split(/[\s@.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("");
    const step = r.step ? STEPS[r.step].name : r.companies ? "–" : "No company";
    const links = [...new Set([...(p?.links ?? []), ...r.signupLinks])].slice(0, 6);
    return `<article class="card${r.stuck ? " stuck" : ""}">
<div class="top">${pic ? `<img src="${esc(pic)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : `<span class="ini">${esc(initials || "?")}</span>`}
<div><h3>${esc(who)}</h3><small>${esc([r.country, r.brand, day(r.joined)].filter(Boolean).join(" · "))}</small>
${p?.fit ? `<span class="fit" style="background:${FIT_COLOR[p.fit]}">${esc(p.fit)}</span>` : ""}${p?.niche ? `<span class="niche">${esc(p.niche)}</span>` : ""}</div></div>
${p?.headline ? `<p class="head">${esc(p.headline)}</p>` : ""}
${p?.business ? `<p>${esc(p.business)}</p>` : ""}
${p?.finding ? `<p><b>Found:</b> ${esc(p.finding)}</p>` : ""}
${p?.next ? `<p><b>Next:</b> ${esc(p.next)}</p>` : ""}
${r.firstPlan ? `<details class="fp"><summary>Interview plan · ${esc(day(r.firstPlan.at))}</summary><p>${esc(r.firstPlan.summary)}</p><pre>${esc(r.firstPlan.plan)}</pre></details>` : ""}
<p class="st"><b>${esc(step)}</b>${r.stuck ? " · stuck" : ""}${r.reason ? ` <small>${esc(r.reason)}</small>` : ""}</p>
<p class="facts">${[r.ai ? `AI: ${r.ai}` : "no AI", r.companies ? `Companies: ${r.companies}` : null, r.phone ? "left a number" : null, r.card ? "card on file" : null]
      .filter(Boolean)
      .map((x) => esc(x!))
      .join(" · ")}</p>
${links.length ? `<p class="links">${links.map((l) => `<a href="${esc(l)}" rel="noreferrer noopener" target="_blank">${esc(host(l))}</a>`).join(" ")}</p>` : ""}
<p class="meta"><small>${esc(r.email || "")}${p?.updatedAt ? ` · researched ${esc(day(p.updatedAt))}` : " · not researched yet"}${p?.photoSource ? ` · <a href="${esc(p.photoSource)}" rel="noreferrer noopener" target="_blank">photo</a>` : ""}</small></p>
</article>`;
  };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Onboarding — Admin</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;background:#faf9f6;color:#111}
main{max-width:1400px;margin:0 auto;padding:32px 20px}
h1{font-family:Georgia,'Times New Roman',serif;font-size:32px;margin:0 0 4px}
p.note{color:#555;font-size:14px;margin:4px 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 10px}
.chips span{color:#555;font-size:13px;padding:5px 4px}
.chip{border:1px solid #ddd;border-radius:999px;padding:4px 11px;font-size:13px;color:#111;text-decoration:none;background:#fff}
.chip.on{background:#111;color:#fff;border-color:#111}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px;margin-top:16px}
.card{background:#fff;border:1px solid #e6e3da;border-radius:12px;padding:14px;font-size:13px;line-height:1.4}
.card.stuck{box-shadow:inset 3px 0 #b7791f}
.top{display:flex;gap:12px;align-items:flex-start}
.top img,.ini{width:56px;height:56px;border-radius:50%;object-fit:cover;flex:none;background:#e4e2da}
.ini{display:flex;align-items:center;justify-content:center;font-weight:600;color:#555}
h3{margin:0;font-size:15px}
small{color:#777}
.fit,.niche{display:inline-block;margin:4px 4px 0 0;border-radius:999px;padding:1px 8px;font-size:11px}
.fit{color:#fff}.niche{border:1px solid #ccc}
.card p{margin:8px 0 0}.head{font-weight:600}
.facts{color:#555}.links a{margin-right:8px;color:#2f5d46}
.fp summary{cursor:pointer;color:#2f5d46;font-weight:600}.fp pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.45 ui-monospace,Menlo,monospace;background:#f6f5f0;padding:8px;border-radius:6px;max-height:320px;overflow:auto}
</style></head><body><main>
<h1>Onboarding</h1>
${one ? `<p class="note"><a href="/admin/onboarding">Everyone</a></p><div class="grid">${shown.map(card).join("") || '<p class="note">Nobody with this id (or an eval or trial account, or someone who only joined through a company&#39;s Claude: we don&#39;t look those people up).</p>'}</div>` : `<p class="note">${rows.length} people: who signed up in the last 60 days, and everyone researched. ${researched} researched.${rows.length >= ROWS_MAX ? ` Cut at ${ROWS_MAX}: the oldest sign-ups without research are left out.` : ""} The founder research adds to this (POST /admin/api/onboarding/&lt;user id&gt;).</p>
<div class="chips"><span>Niche</span>${chips(count(nicheOf), filter.niche, (v) => q(v, filter.fit))}</div>
<div class="chips"><span>Fit</span>${chips(count(fitOf), filter.fit, (v) => q(filter.niche, v))}</div>
<div class="grid">${shown.map(card).join("") || '<p class="note">Nobody here.</p>'}</div>`}
</main></body></html>`;
}

/** only: the page of this one person (/admin/onboarding/<id>) */
export async function adminOnboardingResponse(db: D1Database, leaveOut: string[], url: URL, only?: string): Promise<Response> {
  const rows = await onboardingRows(db, leaveOut, Date.now(), only).catch((e) => (console.error("onboarding rows failed", String(e).slice(0, 120)), null));
  const html = rows
    ? adminOnboardingHTML(rows, only === undefined ? { niche: url.searchParams.get("niche"), fit: url.searchParams.get("fit") } : {}, only !== undefined)
    : "<!doctype html><title>Onboarding</title><p>Not available (migration 0172 not applied, or the query failed).</p>";
  return new Response(html, {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data: https://*.googleusercontent.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer"
    }
  });
}
