// Phone compliance through Twilio's API, driven by the founder's AI (the
// phoneCompliance tool), all in the company's subaccount with its own
// credentials:
// - addresses (some countries' numbers need one);
// - regulatory bundles for numbers outside the US (e.g. NL local: a KvK
//   extract and a local address): the regulation's requirements, documents
//   uploaded from the company's files, the bundle made and submitted;
// - Trust Hub: the company's secondary customer profile under our ISV
//   primary profile (TWILIO_PRIMARY_PROFILE_SID), then SHAKEN/STIR for
//   A-level attestation of its US calls;
// - A2P 10DLC for texting US numbers: the A2P profile and the brand, then
//   a campaign on a messaging service with the company's US numbers.
// Twilio vets most of it in 24 to 72 hours: the records keep the SIDs and
// the last status (phone_compliance), and "status" reads them again. The
// facts stay at Twilio. Fees (the brand, the campaign) show in the
// subaccount's usage and are charged with it (phone.ts).
import { phoneAccount, subCreds, liveNumbers, PHONE, PHONE_MARKUP_BPS, type PhoneEnv, type PhoneAccountRow } from "./phone";
import { twilio, TwilioError, TWILIO_HOSTS, type TwilioCreds } from "./twilio";
import { walletNumbers, MICROS, money } from "../payments/wallet";
import { ScopedFiles } from "../files/files";
import { reserveDailyLimit } from "../../platform/caps";

/** Trust Hub policies (Twilio's guides; the same in every account). */
export const TRUST_POLICIES = {
  secondaryProfile: "RNdfbf3fae0e1107f8aded0e7cead80bf5",
  shakenStir: "RN7a97559effdf62d00f4298208492a5ea",
  a2pProfile: "RNb0d4771c2c98518d916a3d4cd70a8f8b"
} as const;

export const COMPLIANCE_ACTIONS = ["status", "requirements", "address", "document", "bundle", "profile", "shaken", "a2p", "campaign", "submit", "remove"] as const;
export type ComplianceAction = (typeof COMPLIANCE_ACTIONS)[number];

const nowIso = () => new Date().toISOString();
const MAX_FILE = 5 * 1024 * 1024;

interface Rec {
  sid: string;
  company_id: string;
  kind: string;
  label: string | null;
  status: string | null;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

async function save(db: D1Database, companyId: string, kind: string, sid: string, label: string, status: string | null, detail?: unknown): Promise<void> {
  await db
    .prepare(
      `INSERT INTO phone_compliance (sid, company_id, kind, label, status, detail, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT(sid) DO UPDATE SET status = excluded.status, detail = COALESCE(excluded.detail, phone_compliance.detail), updated_at = excluded.updated_at`
    )
    .bind(sid, companyId, kind, label.slice(0, 120), status, detail === undefined ? null : JSON.stringify(detail).slice(0, 4000), nowIso())
    .run();
}

async function records(db: D1Database, companyId: string, kind?: string): Promise<Rec[]> {
  const { results } = kind
    ? await db.prepare(`SELECT * FROM phone_compliance WHERE company_id = ? AND kind = ? ORDER BY created_at`).bind(companyId, kind).all<Rec>()
    : await db.prepare(`SELECT * FROM phone_compliance WHERE company_id = ? ORDER BY created_at`).bind(companyId).all<Rec>();
  return results ?? [];
}

/** Text fields: strings only, trimmed, a few hundred characters each. */
function cleanFields(o: unknown, max = 40): Record<string, string | string[]> | null {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(o as Record<string, unknown>).slice(0, max)) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.trim().slice(0, 500);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === "string").map((x) => (x as string).trim().slice(0, 500)).slice(0, 10);
  }
  return out;
}

const need = (f: Record<string, unknown>, keys: string[]) => keys.filter((k) => !f[k] || (typeof f[k] === "string" && !(f[k] as string).trim()));

async function owner(env: PhoneEnv, row: PhoneAccountRow): Promise<string> {
  // Twilio's status emails go to us (the ISV), not the founder
  const admin = String(env.ADMIN_EMAILS || "").split(",")[0]?.trim();
  if (admin) return admin;
  const u = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(row.user_id).first<{ email: string }>();
  return u?.email || "";
}

/** One compliance step for the company. `fields`: the step's facts; `file`:
 *  a path in the company's files (document). */
export async function phoneCompliance(env: PhoneEnv, companyId: string, action: ComplianceAction, input: { country?: string; type?: string; fields?: unknown; file?: string; documents?: string[]; name?: string; draft?: boolean; sid?: string }) {
  const row = await phoneAccount(env.DB, companyId);
  if (!row || row.status === "setup" || row.status === "closed") return { error: 'Phone isn\'t on for this company: setupPhone on first.' };
  const creds = await subCreds(env, row);
  if (!creds) return { error: "Phone's credentials couldn't be read." };
  if (action !== "status" && action !== "requirements" && !(await reserveDailyLimit(env.DB, `phone_compliance:${companyId}`, 60))) return { error: "Enough compliance steps for today." };
  try {
    switch (action) {
      case "status":
        return await status(env, companyId, creds);
      case "requirements":
        return await requirements(creds, input.country, input.type);
      case "address":
        return await address(env, companyId, creds, cleanFields(input.fields) || {});
      case "document":
        return await document(env, companyId, creds, input);
      case "bundle":
        return await bundle(env, row, creds, input);
      case "profile":
        return await profile(env, row, creds, cleanFields(input.fields) || {}, input.draft === true);
      case "shaken":
        return await shaken(env, row, creds, input.draft === true);
      case "a2p":
        return await a2p(env, row, creds, cleanFields(input.fields) || {});
      case "campaign":
        return await campaign(env, row, creds, cleanFields(input.fields) || {});
      case "submit":
        return await submit(env, row, creds, String(input.sid || ""));
      case "remove":
        return await remove(env, row, creds, String(input.sid || ""));
    }
  } catch (e) {
    if (e instanceof TwilioError) return { error: e.message };
    throw e;
  }
  return { error: `action: one of ${COMPLIANCE_ACTIONS.join(", ")}.` };
}

// ---------- Reading ----------

const NUMBER_TYPES: Record<string, string> = { local: "local", mobile: "mobile", tollfree: "toll-free", national: "national" };

async function requirements(creds: TwilioCreds, country?: string, type?: string) {
  const iso = String(country || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(iso)) return { error: "country: two letters, like NL." };
  const nt = NUMBER_TYPES[String(type || "local")];
  if (!nt) return { error: "type: local, mobile, tollfree or national." };
  const r = await twilio(creds, "GET", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Regulations`, { IsoCountry: iso, NumberType: nt, EndUserType: "business", IncludeConstraints: true, PageSize: 5 });
  const regs = Array.isArray(r?.results) ? r.results : [];
  if (!regs.length) return { country: iso, type: nt, needed: "nothing: Twilio has no regulation for these numbers (an address may still be asked for when buying)." };
  return {
    country: iso,
    type: nt,
    regulations: regs.map((g: any) => ({
      name: g.friendly_name,
      endUser: (g.requirements?.end_user || []).map((e: any) => ({ type: e.type, fields: e.fields })),
      documents: (g.requirements?.supporting_document || []).map((alts: any[]) =>
        (Array.isArray(alts) ? alts : [alts]).map((d: any) => ({ name: d.name, type: d.type, accepted: (d.accepted_documents || []).map((x: any) => x.type || x.name), fields: d.fields }))
      )
    })),
    how: 'One of each document group: setupPhone document (type, fields, file from the company\'s files; an address is type "address" with fields {address_sids: ["AD..."]}), then bundle with the end user\'s fields and the documents\' SIDs.'
  };
}

async function refresh(creds: TwilioCreds, r: Rec): Promise<{ status: string | null; detail?: unknown }> {
  const a = (sid: string) => `${TWILIO_HOSTS.api}/Accounts/${creds.user}`;
  switch (r.kind) {
    case "address": {
      const x = await twilio(creds, "GET", `${a(r.sid)}/Addresses/${r.sid}.json`);
      return { status: x.validated ? (x.verified ? "verified" : "validated") : "not validated" };
    }
    case "document": {
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/SupportingDocuments/${r.sid}`);
      return { status: x.status ?? null, detail: x.failure_reason ? { failure: x.failure_reason } : undefined };
    }
    case "bundle": {
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${r.sid}`);
      return { status: x.status ?? null, detail: x.failure_reason ? { failure: x.failure_reason } : undefined };
    }
    case "profile": {
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${r.sid}`);
      return { status: x.status ?? null, detail: x.errors ? { errors: x.errors } : undefined };
    }
    case "shaken":
    case "a2p_profile": {
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.trusthub}/TrustProducts/${r.sid}`);
      return { status: x.status ?? null, detail: x.errors ? { errors: x.errors } : undefined };
    }
    case "brand": {
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.messaging}/a2p/BrandRegistrations/${r.sid}`);
      return { status: x.status ?? null, detail: x.failure_reason || x.errors ? { failure: x.failure_reason, errors: x.errors } : undefined };
    }
    case "campaign": {
      const service = (JSON.parse(r.detail || "{}") as { service?: string }).service;
      if (!service) return { status: r.status };
      const x = await twilio(creds, "GET", `${TWILIO_HOSTS.messaging}/Services/${service}/Compliance/Usa2p/${r.sid}`);
      return { status: x.campaign_status ?? null, detail: { service, ...(x.errors?.length ? { errors: x.errors } : {}) } };
    }
    default:
      return { status: r.status };
  }
}

async function status(env: PhoneEnv, companyId: string, creds: TwilioCreds) {
  const out: Record<string, unknown>[] = [];
  for (const r of await records(env.DB, companyId)) {
    let s: { status: string | null; detail?: unknown } = { status: r.status };
    try {
      s = await refresh(creds, r);
      await save(env.DB, companyId, r.kind, r.sid, r.label || r.kind, s.status, s.detail);
    } catch {
      // Twilio didn't answer: the last status seen
    }
    out.push({ kind: r.kind, sid: r.sid, label: r.label, status: s.status, ...(s.detail ? { detail: s.detail } : r.detail ? { detail: JSON.parse(r.detail) } : {}), since: r.created_at.slice(0, 10) });
  }
  return {
    records: out,
    note: out.length ? "Twilio vets bundles, profiles, brands and campaigns in 24 to 72 hours; ask again later." : "Nothing yet. US numbers for calls need no paperwork; others: requirements first.",
    trustHub: env.TWILIO_PRIMARY_PROFILE_SID ? "ready" : "not set up yet on the platform (profile, shaken, a2p wait for it)"
  };
}

// ---------- Addresses and documents ----------

async function address(env: PhoneEnv, companyId: string, creds: TwilioCreds, f: Record<string, string | string[]>) {
  const missing = need(f, ["customerName", "street", "city", "region", "postalCode", "country"]);
  if (missing.length) return { error: `fields needs ${missing.join(", ")} (customerName: the business's legal name; country: two letters).` };
  const country = String(f.country).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return { error: "country: two letters." };
  const x = await twilio(creds, "POST", `${TWILIO_HOSTS.api}/Accounts/${creds.user}/Addresses.json`, {
    CustomerName: String(f.customerName),
    Street: String(f.street),
    StreetSecondary: f.streetSecondary ? String(f.streetSecondary) : undefined,
    City: String(f.city),
    Region: String(f.region),
    PostalCode: String(f.postalCode),
    IsoCountry: country,
    FriendlyName: `${f.customerName}`.slice(0, 64)
  });
  await save(env.DB, companyId, "address", x.sid, `${f.city}, ${country}`, x.validated ? "validated" : "not validated");
  return { addressSid: x.sid, validated: !!x.validated, note: "Give it as addressSid when buying a number that needs an address, or in a document of type address." };
}

async function document(env: PhoneEnv, companyId: string, creds: TwilioCreds, input: { fields?: unknown; file?: string; name?: string }) {
  const f = (input.fields && typeof input.fields === "object" ? input.fields : {}) as Record<string, unknown>;
  const type = typeof f.type === "string" ? f.type : "";
  if (!/^[a-z0-9_]{2,80}$/.test(type)) return { error: 'fields.type: the document type from requirements (e.g. "business_registration", "address").' };
  const attributes = cleanFields(f.attributes) || {};
  const name = String(input.name || type).slice(0, 64);
  if (!input.file) {
    const x = await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/SupportingDocuments`, { FriendlyName: name, Type: type, Attributes: JSON.stringify(attributes) });
    await save(env.DB, companyId, "document", x.sid, type, x.status ?? null);
    return { documentSid: x.sid, status: x.status };
  }
  if (!env.FILES) return { error: "Files aren't available here." };
  const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "company" } });
  const got = await files.get(String(input.file)).catch((e) => ({ error: String((e as Error).message) }) as const);
  if (!got || "error" in got) return { error: `No file ${input.file} in the company's files (listFiles).` };
  if (got.size > MAX_FILE) return { error: "The file is larger than 5 MB (Twilio's limit)." };
  if (!/^(application\/pdf|image\/jpeg|image\/png)/.test(got.contentType)) return { error: "Twilio takes PDF, JPEG or PNG files." };
  const bytes = await new Response(got.body).arrayBuffer();
  const form = new FormData();
  form.append("FriendlyName", name);
  form.append("Type", type);
  form.append("Attributes", JSON.stringify(attributes));
  form.append("File", new Blob([bytes], { type: got.contentType }), String(input.file).split("/").pop() || "document");
  const x = await twilio(creds, "POST", `${TWILIO_HOSTS.numbersUpload}/RegulatoryCompliance/SupportingDocuments`, {}, { body: form, timeoutMs: 60_000 });
  await save(env.DB, companyId, "document", x.sid, type, x.status ?? null);
  return { documentSid: x.sid, status: x.status };
}

// ---------- Regulatory bundle ----------

async function bundle(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, input: { country?: string; type?: string; fields?: unknown; documents?: string[]; draft?: boolean }) {
  const iso = String(input.country || "").toUpperCase();
  const nt = NUMBER_TYPES[String(input.type || "local")];
  if (!/^[A-Z]{2}$/.test(iso) || !nt) return { error: "country (two letters) and type (local, mobile, tollfree, national)." };
  const docs = (input.documents || []).filter((d) => /^(RD|AD)[0-9a-f]{32}$/.test(d));
  if (!docs.length) return { error: "documents: the SIDs of the supporting documents (setupPhone document), RD..." };
  const endUser = cleanFields(input.fields) || {};
  if (!Object.keys(endUser).length) return { error: "fields: the business end user's fields from requirements (e.g. business_name)." };
  const email = await owner(env, row);
  const b = await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles`, { FriendlyName: `${iso} ${nt} business`, Email: email, IsoCountry: iso, NumberType: nt, EndUserType: "business" });
  await save(env.DB, row.company_id, "bundle", b.sid, `${iso} ${nt} business`, b.status ?? "draft");
  const eu = await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/EndUsers`, { FriendlyName: String(endUser.business_name || "business").slice(0, 64), Type: "business", Attributes: JSON.stringify(endUser) });
  for (const sid of [eu.sid, ...docs]) await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${b.sid}/ItemAssignments`, { ObjectSid: sid });
  const ev = await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${b.sid}/Evaluations`);
  if (ev?.status && ev.status !== "compliant") {
    await save(env.DB, row.company_id, "bundle", b.sid, `${iso} ${nt} business`, "draft", { evaluation: ev.results });
    return { bundleSid: b.sid, submitted: false, evaluation: ev.results, note: "Not complete: add what the evaluation names, then make the bundle again." };
  }
  if (input.draft) return { bundleSid: b.sid, submitted: false, draft: true, note: "Complete, kept as a draft: submit (sid) sends it for review, remove deletes it." };
  const s = await twilio(creds, "POST", `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${b.sid}`, { Status: "pending-review" });
  await save(env.DB, row.company_id, "bundle", b.sid, `${iso} ${nt} business`, s.status ?? "pending-review");
  return { bundleSid: b.sid, submitted: true, status: s.status, note: "Twilio reviews it (usually 1 to 3 days). Once twilio-approved, buy with bundleSid." };
}

// ---------- Trust Hub: secondary customer profile, SHAKEN/STIR ----------

async function profile(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, f: Record<string, string | string[]>, draft = false) {
  const primary = env.TWILIO_PRIMARY_PROFILE_SID;
  if (!primary) return { error: "Trust Hub isn't set up on the platform yet (our primary profile). Calls work without it, with lower caller ID attestation." };
  const existing = (await records(env.DB, row.company_id, "profile")).find((r) => r.status !== "twilio-rejected");
  if (existing) return { error: `The company has a profile already (${existing.sid}, ${existing.status}). phoneStatus paperwork shows it.` };
  const missing = need(f, [
    "business_name",
    "business_type",
    "business_industry",
    "business_registration_identifier",
    "business_registration_number",
    "business_regions_of_operation",
    "website_url",
    "rep_first_name",
    "rep_last_name",
    "rep_email",
    "rep_phone_number",
    "rep_business_title",
    "rep_job_position",
    "address_sid"
  ]);
  if (missing.length) {
    return {
      error: `fields needs ${missing.join(", ")}. business_type e.g. "Limited Liability Corporation"; business_registration_identifier e.g. "EIN" or "Other"; regions e.g. "EUROPE"; rep_job_position one of Director, GM, VP, CEO, CFO, General Counsel; address_sid from setupPhone address.`
    };
  }
  const email = await owner(env, row);
  const p = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/CustomerProfiles`, { FriendlyName: String(f.business_name).slice(0, 64), Email: email, PolicySid: TRUST_POLICIES.secondaryProfile });
  await save(env.DB, row.company_id, "profile", p.sid, String(f.business_name), p.status ?? "draft");
  const info = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/EndUsers`, {
    Type: "customer_profile_business_information",
    FriendlyName: "business information",
    Attributes: JSON.stringify({
      business_name: f.business_name,
      business_identity: "direct_customer",
      business_type: f.business_type,
      business_industry: f.business_industry,
      business_registration_identifier: f.business_registration_identifier,
      business_registration_number: f.business_registration_number,
      business_regions_of_operation: f.business_regions_of_operation,
      website_url: f.website_url,
      ...(f.social_media_profile_urls ? { social_media_profile_urls: f.social_media_profile_urls } : {})
    })
  });
  const rep = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/EndUsers`, {
    Type: "authorized_representative_1",
    FriendlyName: "authorized representative",
    Attributes: JSON.stringify({
      first_name: f.rep_first_name,
      last_name: f.rep_last_name,
      email: f.rep_email,
      phone_number: f.rep_phone_number,
      business_title: f.rep_business_title,
      job_position: f.rep_job_position
    })
  });
  const doc = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/SupportingDocuments`, { Type: "customer_profile_address", FriendlyName: "address", Attributes: JSON.stringify({ address_sids: String(f.address_sid) }) });
  for (const sid of [info.sid, rep.sid, doc.sid, primary]) await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${p.sid}/EntityAssignments`, { ObjectSid: sid });
  const ev = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${p.sid}/Evaluations`, { PolicySid: TRUST_POLICIES.secondaryProfile });
  if (ev?.status && ev.status !== "compliant") {
    await save(env.DB, row.company_id, "profile", p.sid, String(f.business_name), "draft", { evaluation: ev.results });
    return { profileSid: p.sid, submitted: false, evaluation: ev.results };
  }
  if (draft) return { profileSid: p.sid, submitted: false, draft: true, note: "Complete, kept as a draft: submit (sid) sends it for review, remove deletes it." };
  const s = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${p.sid}`, { Status: "pending-review" });
  await save(env.DB, row.company_id, "profile", p.sid, String(f.business_name), s.status ?? "pending-review");
  return { profileSid: p.sid, submitted: true, status: s.status, next: "Once twilio-approved: shaken (A-level caller ID for US calls) and, for US texting, a2p." };
}

async function approvedProfile(env: PhoneEnv, companyId: string): Promise<Rec | null> {
  return (await records(env.DB, companyId, "profile")).find((r) => r.status === "twilio-approved") || null;
}

async function shaken(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, draft = false) {
  // A draft may sit on a profile still in draft or review; a submission needs it approved
  const prof = (await approvedProfile(env, row.company_id)) || (draft ? (await records(env.DB, row.company_id, "profile")).filter((r) => r.status !== "twilio-rejected").at(-1) || null : null);
  if (!prof) return { error: "SHAKEN/STIR needs the company's Trust Hub profile approved first (profile; status shows it)." };
  const us = (await liveNumbers(env.DB, row.company_id)).filter((n) => n.country === "US");
  if (!us.length) return { error: "No US numbers: SHAKEN/STIR is for calls from US numbers." };
  // The numbers on the profile first (only those qualify)
  for (const n of us) {
    await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${prof.sid}/ChannelEndpointAssignments`, { ChannelEndpointType: "phone-number", ChannelEndpointSid: n.sid }).catch((e) => {
      if (!(e instanceof TwilioError && e.status === 409)) throw e;
    });
  }
  let t = (await records(env.DB, row.company_id, "shaken")).find((r) => r.status !== "twilio-rejected");
  let sid = t?.sid;
  if (!sid) {
    const email = await owner(env, row);
    const p = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts`, { FriendlyName: "SHAKEN/STIR", Email: email, PolicySid: TRUST_POLICIES.shakenStir });
    sid = p.sid as string;
    await save(env.DB, row.company_id, "shaken", sid, "SHAKEN/STIR", p.status ?? "draft");
    await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}/EntityAssignments`, { ObjectSid: prof.sid });
  }
  for (const n of us) {
    await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}/ChannelEndpointAssignments`, { ChannelEndpointType: "phone-number", ChannelEndpointSid: n.sid }).catch((e) => {
      if (!(e instanceof TwilioError && e.status === 409)) throw e;
    });
  }
  if (draft) return { shakenSid: sid, submitted: false, draft: true, numbers: us.map((n) => n.number), note: "Kept as a draft: submit (sid) once the profile is approved, remove deletes it." };
  if (!t || t.status === "draft") {
    const s = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}`, { Status: "pending-review" });
    await save(env.DB, row.company_id, "shaken", sid, "SHAKEN/STIR", s.status ?? "pending-review");
  }
  return { shakenSid: sid, numbers: us.map((n) => n.number), note: "Submitted; once approved, the company's US calls carry A-level attestation. Numbers bought later: run shaken again." };
}

// ---------- A2P 10DLC (texting US numbers) ----------

async function walletFor(env: PhoneEnv, row: PhoneAccountRow): Promise<string | null> {
  const have = (await walletNumbers(env.DB, row.user_id)).available / MICROS;
  return have < PHONE.minWalletA2pUsd ? `Registering for US texting costs Twilio's fees + ${PHONE_MARKUP_BPS / 100}% (charged with the usage); the wallet needs ${money(PHONE.minWalletA2pUsd)} available, it has ${money(Math.max(0, have))}. walletSettings topUp, then again.` : null;
}

async function a2p(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, f: Record<string, string | string[]>) {
  const prof = await approvedProfile(env, row.company_id);
  if (!prof) return { error: "US texting needs the company's Trust Hub profile approved first (profile)." };
  const short = await walletFor(env, row);
  if (short) return { error: short };
  const companyType = String(f.company_type || "private");
  if (!["private", "public", "non-profit", "government"].includes(companyType)) return { error: "fields.company_type: private, public, non-profit or government." };
  if (companyType === "public" && need(f, ["stock_exchange", "stock_ticker"]).length) return { error: "A public company needs fields.stock_exchange and stock_ticker." };
  let tp = (await records(env.DB, row.company_id, "a2p_profile")).find((r) => r.status !== "twilio-rejected");
  if (!tp) {
    const email = await owner(env, row);
    const p = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts`, { FriendlyName: "A2P messaging profile", Email: email, PolicySid: TRUST_POLICIES.a2pProfile });
    const eu = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/EndUsers`, {
      Type: "us_a2p_messaging_profile_information",
      FriendlyName: "A2P messaging profile",
      Attributes: JSON.stringify({ company_type: companyType, ...(companyType === "public" ? { stock_exchange: f.stock_exchange, stock_ticker: f.stock_ticker } : {}) })
    });
    for (const sid of [eu.sid, prof.sid]) await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${p.sid}/EntityAssignments`, { ObjectSid: sid });
    const ev = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${p.sid}/Evaluations`, { PolicySid: TRUST_POLICIES.a2pProfile });
    if (ev?.status && ev.status !== "compliant") {
      await save(env.DB, row.company_id, "a2p_profile", p.sid, "A2P messaging profile", "draft", { evaluation: ev.results });
      return { a2pProfileSid: p.sid, submitted: false, evaluation: ev.results };
    }
    const s = await twilio(creds, "POST", `${TWILIO_HOSTS.trusthub}/TrustProducts/${p.sid}`, { Status: "pending-review" });
    await save(env.DB, row.company_id, "a2p_profile", p.sid, "A2P messaging profile", s.status ?? "pending-review");
    tp = (await records(env.DB, row.company_id, "a2p_profile")).find((r) => r.sid === p.sid)!;
  }
  const brand = (await records(env.DB, row.company_id, "brand")).find((r) => r.status !== "FAILED");
  if (brand) return { a2pProfileSid: tp.sid, brandSid: brand.sid, status: brand.status, note: "The brand is registered already; status shows its vetting." };
  const brandType = f.brand_type === "SOLE_PROPRIETOR" ? "SOLE_PROPRIETOR" : "STANDARD";
  const b = await twilio(creds, "POST", `${TWILIO_HOSTS.messaging}/a2p/BrandRegistrations`, { CustomerProfileBundleSid: prof.sid, A2PProfileBundleSid: tp.sid, BrandType: brandType });
  await save(env.DB, row.company_id, "brand", b.sid, `A2P brand (${brandType})`, b.status ?? "PENDING");
  return { a2pProfileSid: tp.sid, brandSid: b.sid, status: b.status, next: "Once the brand is APPROVED (status): campaign." };
}

async function campaign(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, f: Record<string, string | string[]>) {
  const brand = (await records(env.DB, row.company_id, "brand")).find((r) => r.status === "APPROVED");
  if (!brand) return { error: "A campaign needs the A2P brand APPROVED first (a2p; status shows it)." };
  const existing = (await records(env.DB, row.company_id, "campaign")).find((r) => r.status !== "FAILED");
  if (existing) return { error: `The company has a campaign already (${existing.sid}, ${existing.status}); status shows it.` };
  const short = await walletFor(env, row);
  if (short) return { error: short };
  const missing = need(f, ["description", "message_flow", "usecase"]);
  const samples = Array.isArray(f.message_samples) ? f.message_samples.filter((s) => s.length >= 20) : [];
  if (missing.length || samples.length < 2) {
    return { error: `fields needs ${[...missing, ...(samples.length < 2 ? ["message_samples (2 to 5, each 20+ characters)"] : [])].join(", ")}. usecase e.g. CUSTOMER_CARE, ACCOUNT_NOTIFICATION, MIXED; description 40+ characters; message_flow: how people opt in.` };
  }
  if (String(f.description).length < 40) return { error: "fields.description: at least 40 characters." };
  const us = (await liveNumbers(env.DB, row.company_id)).filter((n) => n.country === "US");
  // A messaging service whose numbers keep their own SMS URL (our hook)
  const svc = await twilio(creds, "POST", `${TWILIO_HOSTS.messaging}/Services`, { FriendlyName: "US texting", UseInboundWebhookOnNumber: true });
  await save(env.DB, row.company_id, "service", svc.sid, "US texting", "made");
  const c = await twilio(creds, "POST", `${TWILIO_HOSTS.messaging}/Services/${svc.sid}/Compliance/Usa2p`, {
    BrandRegistrationSid: brand.sid,
    Description: String(f.description),
    MessageFlow: String(f.message_flow),
    MessageSamples: samples.slice(0, 5),
    UsAppToPersonUsecase: String(f.usecase),
    HasEmbeddedLinks: f.has_embedded_links === "true",
    HasEmbeddedPhone: f.has_embedded_phone === "true",
    ...(f.opt_in_message ? { OptInMessage: String(f.opt_in_message) } : {}),
    ...(f.privacy_policy_url ? { PrivacyPolicyUrl: String(f.privacy_policy_url) } : {})
  });
  await save(env.DB, row.company_id, "campaign", c.sid, String(f.usecase), c.campaign_status ?? "PENDING", { service: svc.sid });
  for (const n of us) await twilio(creds, "POST", `${TWILIO_HOSTS.messaging}/Services/${svc.sid}/PhoneNumbers`, { PhoneNumberSid: n.sid }).catch(() => {});
  return { campaignSid: c.sid, messagingService: svc.sid, numbers: us.map((n) => n.number), status: c.campaign_status, note: "Campaign vetting takes days; texts to US numbers go out once it is VERIFIED." };
}

// ---------- Drafts: submit, remove ----------

const SUBMIT_URL: Record<string, (sid: string) => { url: string; policy?: string }> = {
  bundle: (sid) => ({ url: `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${sid}` }),
  profile: (sid) => ({ url: `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${sid}`, policy: TRUST_POLICIES.secondaryProfile }),
  shaken: (sid) => ({ url: `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}`, policy: TRUST_POLICIES.shakenStir }),
  a2p_profile: (sid) => ({ url: `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}`, policy: TRUST_POLICIES.a2pProfile })
};

async function recordOf(env: PhoneEnv, companyId: string, sid: string): Promise<Rec | null> {
  if (!/^[A-Z]{2}[0-9a-f]{32}$/.test(sid)) return null;
  return env.DB.prepare(`SELECT * FROM phone_compliance WHERE company_id = ? AND sid = ?`).bind(companyId, sid).first<Rec>();
}

/** Send a draft (bundle, profile, SHAKEN/STIR, A2P profile) for review. */
async function submit(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, sid: string) {
  const r = await recordOf(env, row.company_id, sid);
  if (!r || !SUBMIT_URL[r.kind]) return { error: "sid: a draft bundle, profile or SHAKEN/STIR of this company (status lists them)." };
  if (r.status !== "draft") return { error: `It is ${r.status}, not a draft.` };
  if (r.kind === "shaken" && !(await approvedProfile(env, row.company_id))) return { error: "The company's profile must be approved before SHAKEN/STIR is submitted." };
  const { url, policy } = SUBMIT_URL[r.kind](sid);
  const ev = await twilio(creds, "POST", `${url}/Evaluations`, policy ? { PolicySid: policy } : {});
  if (ev?.status && ev.status !== "compliant") {
    await save(env.DB, row.company_id, r.kind, sid, r.label || r.kind, "draft", { evaluation: ev.results });
    return { sid, submitted: false, evaluation: ev.results };
  }
  const s = await twilio(creds, "POST", url, { Status: "pending-review" });
  await save(env.DB, row.company_id, r.kind, sid, r.label || r.kind, s.status ?? "pending-review");
  return { sid, submitted: true, status: s.status };
}

const REMOVE_URL: Record<string, (sid: string, account: string) => string> = {
  address: (sid, account) => `${TWILIO_HOSTS.api}/Accounts/${account}/Addresses/${sid}.json`,
  document: (sid) => `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/SupportingDocuments/${sid}`,
  bundle: (sid) => `${TWILIO_HOSTS.numbers}/RegulatoryCompliance/Bundles/${sid}`,
  profile: (sid) => `${TWILIO_HOSTS.trusthub}/CustomerProfiles/${sid}`,
  shaken: (sid) => `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}`,
  a2p_profile: (sid) => `${TWILIO_HOSTS.trusthub}/TrustProducts/${sid}`
};

/** Delete a record at Twilio (a draft, an address, a document) and here. */
async function remove(env: PhoneEnv, row: PhoneAccountRow, creds: TwilioCreds, sid: string) {
  const r = await recordOf(env, row.company_id, sid);
  if (!r || !REMOVE_URL[r.kind]) return { error: "sid: an address, document, bundle or profile of this company (status lists them); brands and campaigns can't be removed here." };
  try {
    await twilio(creds, "DELETE", REMOVE_URL[r.kind](sid, creds.user));
  } catch (e) {
    if (!(e instanceof TwilioError && e.status === 404)) throw e;
  }
  await env.DB.prepare(`DELETE FROM phone_compliance WHERE company_id = ? AND sid = ?`).bind(row.company_id, sid).run();
  return { removed: sid, kind: r.kind };
}
