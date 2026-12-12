// What Stripe still needs from an account, in plain words.

/** Labels in the order they are said. */
const LABELS = [
  "your name",
  "date of birth",
  "address",
  "email",
  "phone number",
  "ID number",
  "a photo of your ID",
  "a proof of address",
  "your role in the business",
  "the type of business",
  "the tax or company registration number",
  "the company's details",
  "the owners and directors",
  "what the business sells",
  "a support phone number",
  "a bank account for payouts",
  "your OK on Stripe's terms",
  "a few other details"
] as const;
type Label = (typeof LABELS)[number];

/** One of Stripe's requirement fields (requirements.currently_due) as a label. */
export function labelOf(field: string): Label {
  const f = field.toLowerCase();
  if (f.startsWith("tos_acceptance")) return "your OK on Stripe's terms";
  if (f === "external_account" || f.startsWith("external_account")) return "a bank account for payouts";
  if (f === "business_type") return "the type of business";
  if (f === "business_profile.support_phone") return "a support phone number";
  if (f.startsWith("business_profile.") || f.startsWith("settings.")) return "what the business sells";
  if (/^(owners|directors|executives)/.test(f) || /\.(owner|director|executive)$/.test(f)) return "the owners and directors";
  if (/^company\.(tax_id|vat_id|registration_number)/.test(f)) return "the tax or company registration number";
  if (f.startsWith("company.")) return "the company's details";
  // A person: individual.*, representative.*, person_<id>.*
  if (/^(individual|representative|person_[a-z0-9]+)\./.test(f)) {
    const rest = f.slice(f.indexOf(".") + 1);
    if (/^(first_name|last_name|full_name_aliases)/.test(rest)) return "your name";
    if (rest.startsWith("dob")) return "date of birth";
    if (rest.startsWith("address")) return "address";
    if (rest.startsWith("email")) return "email";
    if (rest.startsWith("phone")) return "phone number";
    if (/^(id_number|ssn_last_4)/.test(rest)) return "ID number";
    if (rest.startsWith("verification.additional_document")) return "a proof of address";
    if (rest.startsWith("verification")) return "a photo of your ID";
    if (rest.startsWith("relationship")) return "your role in the business";
  }
  return "a few other details";
}

/** "a, b and c" */
function list(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** What Stripe still needs, one line in plain words (never a field name),
 *  or null when Stripe lists nothing. */
export function dueInWords(due: string[]): string | null {
  const have = new Set(due.filter((f) => typeof f === "string" && f).map(labelOf));
  if (!have.size) return null;
  const items: string[] = LABELS.filter((l) => have.has(l));
  return `Stripe still needs: ${list(items)}.`;
}
