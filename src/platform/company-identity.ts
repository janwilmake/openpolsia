// The company's identity (migration 0070): who the company is to registrars,
// ad networks and on invoices. One record per company, named neutrally so
// every use shares it: domain purchases (the registrant, domain-sales.ts)
// now; the ads advertiser profile and invoices later.
//
// Who sets it: the founder, on the domains page or through their own agent
// (updateCompany identity: the founder's session, never an app), or a
// domain purchase with "save for next time" on. The founder can delete it
// (the page, or updateCompany clearIdentity); it goes with the company.
// Every field is checked as a registrar needs it (cleanIdentity): a person's
// or legal name, a working email, an E.164 phone, the full postal address
// with a state or province, a two-letter country.
//
// A company without details of its own has its owner's: the ones last saved
// for another company of theirs under their account's own email (a client's
// name saved with that email spreads too). Read, never copied: changed there,
// changed here; saving details here ends it. Only the owner sees whose they are.

export interface CompanyIdentity {
  name: string;
  organization?: string;
  email: string;
  /** E.164, e.g. +31612345678 */
  phone: string;
  street: string;
  city: string;
  postalCode: string;
  /** State or province (registrars require one) */
  state: string;
  /** ISO 3166-1 alpha-2, e.g. NL */
  country: string;
}

export const IDENTITY_FIELDS = ["name", "organization", "email", "phone", "street", "city", "postalCode", "state", "country"] as const;
const REQUIRED: (keyof CompanyIdentity)[] = ["name", "email", "phone", "street", "city", "postalCode", "state", "country"];

/** For a country without states: what to put there. */
export const STATE_HINT = "No states where you live? Use your province or region (in the Netherlands, e.g. Noord-Holland), or else your city.";

const PHONE = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** A phone as registrars take it: E.164, digits only after the +
 *  ("+31 (0)6 1234-5678", "0031 6 12345678" -> "+31612345678"). */
export function normalizePhone(raw: string): string {
  return String(raw || "")
    .replace(/\(0\)/g, "")
    .replace(/[\s().\-/]/g, "")
    .replace(/^00/, "+");
}

const clean = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max);

/** A full identity from loose input (the form's names or the API's), or what's wrong. */
export function cleanIdentity(f: Record<string, unknown>): { identity: CompanyIdentity } | { error: string } {
  const name = clean(f.name, 100);
  const email = clean(f.email, 254).toLowerCase();
  const phone = normalizePhone(clean(f.phone, 40));
  const street = clean(f.street, 200);
  const city = clean(f.city, 100);
  const postalCode = clean(f.postalCode ?? f.postal_code, 20);
  const country = clean(f.country, 3).toUpperCase();
  const state = clean(f.state, 100);
  const organization = clean(f.organization, 100);
  if (name.length < 2) return { error: "Enter the registrant's full name." };
  if (!EMAIL.test(email)) return { error: "Enter a working email address: the registrar may send a verification email there." };
  if (!PHONE.test(phone)) return { error: "Enter the phone number with the country code, e.g. +31 6 12345678." };
  if (street.length < 2 || city.length < 1 || postalCode.length < 2) return { error: "Enter the full address: street, city and postal code." };
  if (!/^[A-Z]{2}$/.test(country)) return { error: "Enter the country as its two-letter code, e.g. NL or US." };
  // Registrars require it (Cloudflare refuses an address without one)
  if (state.length < 2) return { error: `Enter the state or province. ${STATE_HINT}` };
  return { identity: { name, email, phone, street, city, postalCode, state, country, ...(organization ? { organization } : {}) } };
}

interface Row {
  company_id: string;
  name: string | null;
  organization: string | null;
  email: string | null;
  phone: string | null;
  street: string | null;
  city: string | null;
  postal_code: string | null;
  state: string | null;
  country: string | null;
  updated_by: string | null;
  updated_at: string;
}

export type SavedIdentity = Partial<CompanyIdentity> & { updatedAt: string; updatedBy: string | null; /** Not this company's own: the owner's details, saved for the company of this name */ sameAs?: string };

/** The company's details: its own, else its owner's (above), or null. */
export async function getIdentity(db: D1Database, companyId: string): Promise<SavedIdentity | null> {
  const own = await ownIdentity(db, companyId);
  if (own) return own;
  const r = await db
    .prepare(
      `SELECT i.*, o.name AS same_as FROM "company" c
         JOIN "user" u ON u.id = c.user_id
         JOIN "company" o ON o.user_id = c.user_id AND o.id != c.id
         JOIN company_identity i ON i.company_id = o.id AND lower(i.email) = lower(u.email)
        WHERE c.id = ? ORDER BY i.updated_at DESC, i.company_id LIMIT 1`
    )
    .bind(companyId)
    .first<Row & { same_as: string }>()
    .catch(() => null);
  return r && { ...identityOfRow(r), sameAs: r.same_as };
}

/** Only the company's own (fields as saved; may be partial if saved by hand
 *  long ago), or null. Null too when the table isn't there yet. */
async function ownIdentity(db: D1Database, companyId: string): Promise<SavedIdentity | null> {
  const r = await db
    .prepare(`SELECT * FROM company_identity WHERE company_id = ?`)
    .bind(companyId)
    .first<Row>()
    .catch(() => null);
  return r && identityOfRow(r);
}

function identityOfRow(r: Row): SavedIdentity {
  const out: Partial<CompanyIdentity> = {};
  const set = (k: keyof CompanyIdentity, v: string | null) => {
    if (v) (out as Record<string, string>)[k] = v;
  };
  set("name", r.name);
  set("organization", r.organization);
  set("email", r.email);
  set("phone", r.phone);
  set("street", r.street);
  set("city", r.city);
  set("postalCode", r.postal_code);
  set("state", r.state);
  set("country", r.country);
  return { ...out, updatedAt: r.updated_at, updatedBy: r.updated_by };
}

/** The required fields a saved identity lacks. */
export function missingFields(i: Partial<CompanyIdentity> | null): string[] {
  return REQUIRED.filter((k) => !i?.[k]);
}

/** The company's details (its own or its owner's) when complete and valid, else null. */
export async function completeIdentity(db: D1Database, companyId: string): Promise<CompanyIdentity | null> {
  const i = await getIdentity(db, companyId);
  if (!i) return null;
  const c = cleanIdentity(i as Record<string, unknown>);
  return "identity" in c ? c.identity : null;
}

/** Save (replace) the company's identity. */
export async function saveIdentity(db: D1Database, companyId: string, i: CompanyIdentity, by: "page" | "agent" | "purchase"): Promise<void> {
  await db
    .prepare(
      `INSERT INTO company_identity (company_id, name, organization, email, phone, street, city, postal_code, state, country, updated_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT(company_id) DO UPDATE SET name = ?2, organization = ?3, email = ?4, phone = ?5, street = ?6, city = ?7, postal_code = ?8, state = ?9, country = ?10, updated_by = ?11, updated_at = ?12`
    )
    .bind(companyId, i.name, i.organization || null, i.email, i.phone, i.street, i.city, i.postalCode, i.state, i.country, by, new Date().toISOString())
    .run();
}

/** Merge a partial update into the saved identity and save it when the
 *  result is complete and valid (updateCompany identity). */
export async function updateIdentity(db: D1Database, companyId: string, patch: Record<string, unknown>, by: "page" | "agent"): Promise<{ identity: CompanyIdentity } | { error: string }> {
  const c = await mergedIdentity(db, companyId, patch);
  if ("error" in c) return c;
  await saveIdentity(db, companyId, c.identity, by);
  return c;
}

/** The saved identity with a partial update merged in and checked, not
 *  saved yet (updateCompany saves it only once its other changes went through).
 *  Merged with its own only: a client's name never gets the owner's address. */
export async function mergedIdentity(db: D1Database, companyId: string, patch: Record<string, unknown>): Promise<{ identity: CompanyIdentity } | { error: string }> {
  const now = (await ownIdentity(db, companyId)) || {};
  const merged: Record<string, unknown> = { ...now };
  for (const k of IDENTITY_FIELDS) if (patch[k] !== undefined) merged[k] = patch[k];
  const c = cleanIdentity(merged);
  const sameAs = "error" in c && (await getIdentity(db, companyId))?.sameAs;
  return sameAs ? { error: `${c.error} This company has no details of its own (it uses those of ${sameAs}): give all fields to save its own, or change them at ${sameAs}.` } : c;
}

/** Delete it (the founder's choice, or the company deleted). */
export async function clearIdentity(db: D1Database, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM company_identity WHERE company_id = ?`).bind(companyId).run().catch(() => null);
}
