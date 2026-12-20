// Who the founder is, before their first campaign, and sanctions
// (Firmkit company files: research/ads-legal.md "Sanctions and KYC"):
// - KYC: Stripe Identity on the BV's account (a document and a selfie): 18
//   or older by the full date of birth, neither the document's country nor
//   the address blocked, the ID's name matching the founder's account or
//   the company's person. Anything missing or not matching goes to a person
//   (status review), never verified by itself. (Reusing a verified Stripe
//   Connect account was dropped: an account a company had before an
//   ownership transfer would verify someone else.) The session is redacted
//   at Stripe once read (only name, birth year and country stay here).
// - Country blocks: Russia, Belarus, Iran, North Korea, Syria and the
//   occupied regions of Ukraine (the company's country, the document's
//   country and address, the click's IP country and region).
// - Lists: the EU, UN, UK and US (OFAC SDN) lists, loaded daily as
//   normalized names. The founder, their verified name, the business and
//   the advertiser are screened at every launch and daily. A possible match
//   pauses everything and freezes the ads' money (nothing goes back) until an admin
//   decides: a person, never the code alone (GDPR art. 22).
// - The gate (interim, decided by Claude; Jan confirms in TODO.md): the EU,
//   UN and UK lists are required (they bind a Dutch BV). OFAC's servers
//   refuse Cloudflare (525), so its copy is pushed from outside Workers
//   (scripts/ofac-push.mjs, the admin's sanctions upload); it screens
//   whenever it is loaded, launches never wait for it, and an admin gets a
//   daily "OFAC list stale" email while it is older than OFAC_FRESH_DAYS.
import type { Env } from "../../platform/types";
import { alertOwner, sendOwnerEmail } from "../../platform/owner-alert";
import { getIdentity } from "../../platform/company-identity";
import { bvStripe, type BalanceEnv } from "./ads-balance";
import { bannedReason, recordKey } from "./ads-risk";

const nowIso = (now = Date.now()) => new Date(now).toISOString();
const DAY_MS = 86_400_000;

/** Countries we never sell ads to or for (EU Reg. 833/2014 art. 5n; Stripe's own bars). */
export const BLOCKED_COUNTRIES = ["RU", "BY", "IR", "KP", "SY"];
export const blockedCountry = (c: unknown) => BLOCKED_COUNTRIES.includes(String(c || "").toUpperCase());
/** Occupied regions of Ukraine (ISO 3166-2 codes and names as addresses and Cloudflare give them) */
const OCCUPIED = /^(UA-?)?(43|40|14|09|23|65)$|crimea|krym|sevastopol|donetsk|luhansk|lugansk|zaporizh|kherson/i;
export const blockedRegion = (country: unknown, region: unknown) => String(country || "").toUpperCase() === "UA" && OCCUPIED.test(String(region || "").trim());

// ---------- KYC ----------

export interface KycRow {
  user_id: string;
  status: "pending" | "verified" | "failed" | "review";
  method: string | null;
  session_id: string | null;
  name: string | null;
  birth_year: number | null;
  country: string | null;
  reason: string | null;
  verified_at: string | null;
}

async function setKyc(db: D1Database, userId: string, sets: Record<string, unknown>, now = Date.now()): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO ad_kyc (user_id, status, updated_at) VALUES (?, 'pending', ?)`).bind(userId, nowIso(now)).run();
  const keys = Object.keys(sets);
  await db.prepare(`UPDATE ad_kyc SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE user_id = ?`).bind(...keys.map((k) => sets[k] ?? null), nowIso(now), userId).run();
}

/** The founder's verification. */
export async function kycOf(db: D1Database, userId: string, _now = Date.now()): Promise<KycRow | null> {
  return db.prepare(`SELECT * FROM ad_kyc WHERE user_id = ?`).bind(userId).first<KycRow>();
}

/** A Stripe Identity check for the founder (a link to give them), or their status when done. */
export async function startKyc(env: BalanceEnv, userId: string, returnUrl: string, now = Date.now()): Promise<{ verified: true } | { url: string } | { error: string }> {
  const k = await kycOf(env.DB, userId, now);
  if (k?.status === "verified") return { verified: true };
  if (k?.status === "failed") return { error: `The identity check failed: ${k.reason || "ask support"}. Ads aren't possible for this account.` };
  if (k?.status === "review") return { error: "The identity check waits for a person's review (we email the founder)." };
  const s = await bvStripe(env, "POST", "/v1/identity/verification_sessions", {
    type: "document",
    options: { document: { require_matching_selfie: "true", require_live_capture: "true", require_id_number: "false" } },
    metadata: { user_id: userId, ads_kyc: "1" },
    return_url: returnUrl
  });
  if (!s?.id || !s?.url) return { error: "Stripe didn't give an identity check; try again." };
  await setKyc(env.DB, userId, { status: "pending", method: "identity", session_id: s.id }, now);
  return { url: String(s.url) };
}

/** Stripe Identity's result (the BV's verified webhook): the session read back with its verified data. */
export async function kycEvent(env: BalanceEnv & Partial<Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">>, session: { id: string; status?: string; metadata?: Record<string, string> }, now = Date.now()): Promise<void> {
  if (session.metadata?.ads_kyc !== "1") return;
  const userId = String(session.metadata?.user_id || "");
  const row = await env.DB.prepare(`SELECT * FROM ad_kyc WHERE user_id = ? AND session_id = ?`).bind(userId, session.id).first<KycRow>();
  // Once decided (a redelivered event, or a person's decision): nothing changes
  if (!row || row.status !== "pending") return;
  if (session.status !== "verified") {
    if (session.status === "canceled") await setKyc(env.DB, userId, { status: "pending", session_id: null, reason: "canceled" }, now);
    return;
  }
  const s = await bvStripe(env, "GET", `/v1/identity/verification_sessions/${session.id}`, { expand: ["verified_outputs", "verified_outputs.dob", "last_verification_report", "last_verification_report.document.number"] });
  const out = s?.verified_outputs || {};
  const doc = s?.last_verification_report?.document || {};
  const name = [out.first_name, out.last_name].filter(Boolean).join(" ").slice(0, 200);
  const dob = out?.dob || doc?.dob || {};
  const docCountry = String(doc?.issuing_country || "").toUpperCase() || null;
  const addr = out?.address || doc?.address || {};
  const addrCountry = String(addr?.country || "").toUpperCase() || null;
  const age = dob?.year && dob?.month && dob?.day ? ageOn(Number(dob.year), Number(dob.month), Number(dob.day), now) : null;
  // The founder's own names: their account and the company's person
  const user = await env.DB.prepare(`SELECT name FROM "user" WHERE id = ?`).bind(userId).first<{ name: string | null }>();
  const { results: people } = await env.DB.prepare(`SELECT i.name FROM company_identity i JOIN "company" c ON c.id = i.company_id WHERE c.user_id = ?`).bind(userId).all<{ name: string | null }>();
  const own = [user?.name, ...(people ?? []).map((p) => p.name)].filter(Boolean) as string[];
  const failed =
    age !== null && age < 18 ? "under 18" : blockedCountry(docCountry) || blockedCountry(addrCountry) || blockedRegion(addrCountry, addr?.state) ? "a blocked country" : null;
  // The person's ID as their keys (hashed): the document's country and number, and name with date of birth.
  // Someone banned from ads under another account: a person reviews it
  const docNumber = String(doc?.number || "").replace(/[\s-]/g, "").toUpperCase();
  if (docNumber && docCountry) await recordKey(env, userId, "id", `doc:${docCountry}:${docNumber}`, now);
  if (name && dob?.year && dob?.month && dob?.day) await recordKey(env, userId, "id", `name:${nameKey(name)}:${dob.year}-${dob.month}-${dob.day}`, now);
  const banned = failed ? null : await bannedReason(env.DB, userId);
  const review =
    !failed && (banned ? `matches a person banned from ads (${banned})`.slice(0, 200) : age === null || !name ? "no full date of birth or name" : !own.some((n) => namesMatch(n, name)) ? "the ID's name doesn't match the account" : null);
  await setKyc(
    env.DB,
    userId,
    { status: failed ? "failed" : review ? "review" : "verified", name, birth_year: Number(dob?.year) || null, country: docCountry || addrCountry, reason: failed || review, verified_at: failed || review ? null : nowIso(now) },
    now
  );
  if (review) {
    // A person looks at the document and selfie at Stripe (kept until they decide: admin kyc-decide redacts then)
    if (env.ADMIN_EMAILS && env.RESEND_API_KEY)
      await sendOwnerEmail(env as any, "Ads: an identity check to review", `<p>An identity check for ads needs a person: ${escape(review)} (user ${escape(userId)}, Stripe Identity session ${escape(session.id)}). Decide in the admin (kyc-decide).</p>`).catch(() => {});
    return;
  }
  await redactKyc(env, session.id);
}

/** What Stripe keeps of a check (the document and selfie images), once it is decided: redacted. */
export async function redactKyc(env: BalanceEnv, sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  await bvStripe(env, "POST", `/v1/identity/verification_sessions/${sessionId}/redact`, {}).catch((e) => console.error("ads: identity redact failed", String((e as Error)?.message || e).slice(0, 200)));
}

/** Full years on `now` (UTC) for a date of birth. */
export function ageOn(year: number, month: number, day: number, now = Date.now()): number {
  const d = new Date(now);
  let age = d.getUTCFullYear() - year;
  if (d.getUTCMonth() + 1 < month || (d.getUTCMonth() + 1 === month && d.getUTCDate() < day)) age--;
  return age;
}

/** Two people's names match when they share the family name and one other word (accents and order aside). */
export function namesMatch(a: string, b: string): boolean {
  const wa = nameKey(a).split(" ").filter(Boolean);
  const wb = new Set(nameKey(b).split(" ").filter(Boolean));
  const shared = wa.filter((w) => wb.has(w));
  return shared.length >= 2 || (shared.length === 1 && wa.length === 1);
}

// ---------- Sanctions lists ----------

/** Lower-case words without accents, sorted and joined: one key per name. */
export function nameKey(raw: string): string {
  const words = String(raw || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length >= 2 && !FILLER.has(w));
  return [...new Set(words)].sort().join(" ");
}

/** Legal forms and filler words: not distinctive in a name, left out of every key (the lists' and the screened) */
const FILLER = new Set(["ltd", "llc", "llp", "inc", "bv", "nv", "gmbh", "ag", "sa", "sas", "sarl", "srl", "spa", "co", "corp", "company", "limited", "plc", "oy", "ab", "as", "the", "and", "of", "de", "van", "der", "ooo", "ao", "pao", "zao", "oao", "jsc", "pjsc", "cjsc", "ojsc", "fze", "fzco", "fzc", "fzllc", "tov", "joint", "stock"]);

/** One CSV line (quotes, doubled quotes), with a separator. */
export function splitCsv(l: string, sep = ","): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < l.length; i++) {
    const ch = l[i];
    if (q) {
      if (ch === '"' && l[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) out.push(cur), (cur = "");
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** CSV records from lines: a quoted field that spans lines is joined (OFAC's
 *  remarks and some names do). A record that runs past 100,000 characters
 *  (a stray quote) fails the load: the last copy stays. */
export async function* csvRecords(lines: AsyncIterable<string>): AsyncGenerator<string> {
  let cur: string | null = null;
  for await (const l of lines) {
    cur = cur === null ? l : `${cur}\n${l}`;
    if ((cur.match(/"/g)?.length || 0) % 2 === 0) {
      yield cur;
      cur = null;
    } else if (cur.length > 100_000) throw new Error("a quoted field that never ends: not a well-formed CSV");
  }
  if (cur !== null) yield cur;
}

/** OFAC's CSV records, checked: an id in the first column and a known
 *  third column (SDN.CSV: the type; ALT.CSV: aka, fka, nka). More than 2%
 *  others: not that file, the load fails. */
async function* ofacCsv(lines: AsyncIterable<string>, file: string, third: RegExp): AsyncGenerator<string[]> {
  let ok = 0;
  let bad = 0;
  for await (const r of csvRecords(lines)) {
    // Blank lines and the DOS end-of-file mark OFAC's files end with
    if (!r.replace(/\x1a/g, "").trim()) continue;
    const c = splitCsv(r);
    if (/^\d+$/.test(c[0]?.trim() || "") && third.test(c[2]?.trim() || "")) {
      ok++;
      yield c;
    } else bad++;
  }
  if (!ok || bad > ok * 0.02) throw new Error(`not OFAC's ${file} (${bad} of ${ok + bad} records don't fit)`);
}

/** "LAST, First" as "First LAST" (OFAC's individuals). */
const lastFirst = (n: string) => n.replace(/^(.+?), (.+)$/, "$2 $1");
const xmlText = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .trim();

/** OFAC's SDN.XML (the same list as SDN.CSV and ALT.CSV together): the
 *  entries' names (aliases false, as SDN.CSV) or their aliases (true, as
 *  ALT.CSV), first name before last name. */
export async function* ofacXmlNames(lines: AsyncIterable<string>, aliases: boolean): AsyncGenerator<string> {
  let entry = { first: "", last: "" };
  let aka: { first: string; last: string } | null = null;
  for await (const l of lines) {
    for (const m of l.matchAll(/<(\/?)(aka|sdnEntry)\b[^>]*>|<(firstName|lastName)>([^<]*)<\/(?:firstName|lastName)>/g)) {
      if (m[2] === "aka") {
        if (!m[1]) aka = { first: "", last: "" };
        else if (aka) {
          const n = `${aka.first} ${aka.last}`.trim();
          if (n && aliases) yield n;
          aka = null;
        }
      } else if (m[2] === "sdnEntry") {
        if (m[1]) {
          const n = `${entry.first} ${entry.last}`.trim();
          if (n && !aliases) yield n;
        }
        entry = { first: "", last: "" };
        aka = null;
      } else if (m[3]) {
        (aka || entry)[m[3] === "firstName" ? "first" : "last"] = xmlText(m[4]);
      }
    }
  }
}

/** The lines of a download, streamed (never the whole file at once). */
async function* linesOf(url: string): AsyncGenerator<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), headers: { "user-agent": "ads-sanctions-check" } });
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    const parts = (rest + (value || "")).split(/\r?\n/);
    rest = done ? "" : parts.pop() || "";
    if (rest.length > 1_000_000) throw new Error(`${url}: a line too long`);
    for (const p of parts) yield p;
    if (done) break;
  }
}

/** Where each list is and how its names are read. */
export const SANCTION_SOURCES: Record<string, { url: string; names: (lines: AsyncGenerator<string>) => AsyncGenerator<string> }> = {
  ofac: {
    // OFAC's Sanctions List Service. It refuses Cloudflare's connections
    // (525), so the copy is usually pushed (scripts/ofac-push.mjs; SDN.XML
    // there fills both OFAC sources: loadSanctionText)
    url: "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV",
    async *names(lines) {
      for await (const c of ofacCsv(lines, "SDN.CSV", /^(individual|vessel|aircraft|-0-)$/i)) if (c[1] && c[1].trim() !== "-0-") yield lastFirst(c[1]);
    }
  },
  ofac_alt: {
    url: "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV",
    async *names(lines) {
      for await (const c of ofacCsv(lines, "ALT.CSV", /^(aka|fka|nka)$/i)) if (c[3] && c[3].trim() !== "-0-") yield lastFirst(c[3]);
    }
  },
  eu: {
    url: "https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw",
    async *names(lines) {
      let col = -1;
      for await (const l of lines) {
        const c = splitCsv(l, ";");
        if (col < 0) {
          col = c.findIndex((h) => /NameAlias_WholeName/i.test(h));
          continue;
        }
        if (c[col]) yield c[col];
      }
    }
  },
  uk: {
    // The FCDO's UK Sanctions List (OFSI's consolidated list closed in 2026)
    url: "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv",
    async *names(lines) {
      let head: string[] | null = null;
      for await (const l of lines) {
        const c = splitCsv(l);
        if (!head) {
          if (c.some((h) => /^Name 6$/i.test(h.trim()))) head = c.map((h) => h.trim().toLowerCase());
          continue;
        }
        const at = (n: string) => c[head!.indexOf(n)] || "";
        const n = [at("name 1"), at("name 2"), at("name 3"), at("name 4"), at("name 5"), at("name 6")].filter(Boolean).join(" ");
        if (n) yield n;
      }
    }
  },
  un: {
    url: "https://scsanctions.un.org/resources/xml/en/consolidated.xml",
    async *names(lines) {
      let cur: string[] = [];
      for await (const l of lines) {
        for (const m of l.matchAll(/<(FIRST_NAME|SECOND_NAME|THIRD_NAME|FOURTH_NAME)>([^<]*)</g)) cur.push(m[2]);
        for (const m of l.matchAll(/<ALIAS_NAME>([^<]+)</g)) yield m[1];
        if (/<\/(INDIVIDUAL|ENTITY)>/.test(l)) {
          if (cur.length) yield cur.join(" ");
          cur = [];
        }
      }
    }
  }
};

/** Load one list as a new version; the old version goes once the new one is
 *  in. Versions only move forward: of two loads at once, the later one's
 *  stays whole and the earlier one's rows go. */
export async function loadSanctionList(
  env: Pick<Env, "DB">,
  source: string,
  now = Date.now(),
  fetchLines: (url: string) => AsyncGenerator<string> = linesOf,
  namesOf?: (lines: AsyncGenerator<string>) => AsyncGenerator<string>,
  format = "src"
): Promise<number> {
  const src = SANCTION_SOURCES[source];
  if (!src) throw new Error("unknown list");
  // Ordered by time and always after the live version (a load right after
  // another in the same millisecond is still the later one), unique per load,
  // with its file's format (SDN.XML's aliases count other than ALT.CSV's)
  const liveAt = Date.parse(String((await env.DB.prepare(`SELECT version FROM ad_sanction_source WHERE source = ?`).bind(source).first<{ version: string }>())?.version || "").split("~")[0]) || 0;
  const version = `${nowIso(Math.max(now, liveAt + 1))}~${crypto.randomUUID().slice(0, 8)}~${format}`;
  try {
    return await loadVersion(env, source, version, format, (namesOf || src.names)(fetchLines(src.url)), now);
  } catch (e) {
    // A load that stopped half-way: its rows go (they never were live)
    await env.DB.prepare(`DELETE FROM ad_sanction_name WHERE source = ? AND version = ?`).bind(source, version).run().catch(() => {});
    throw e;
  }
}

async function loadVersion(env: Pick<Env, "DB">, source: string, version: string, format: string, names: AsyncGenerator<string>, now: number): Promise<number> {
  let lettered = 0;
  const seen = new Set<string>();
  let batch: D1PreparedStatement[] = [];
  let rows: [string, string][] = [];
  const flush = async () => {
    if (rows.length) {
      batch.push(env.DB.prepare(`INSERT INTO ad_sanction_name (source, version, name_key, name) VALUES ${rows.map(() => "(?, ?, ?, ?)").join(", ")}`).bind(...rows.flatMap(([k, n]) => [source, version, k, n])));
      rows = [];
    }
    if (batch.length >= 50) {
      await env.DB.batch(batch);
      batch = [];
    }
  };
  for await (const name of names) {
    const key = nameKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (/[a-z]/.test(key)) lettered++;
    rows.push([key, name.slice(0, 200)]);
    if (rows.length >= 25) await flush();
  }
  await flush();
  if (batch.length) await env.DB.batch(batch);
  // Too few names (or far fewer than last time, from a file of the same format): a broken download, the old version stays
  const last = await env.DB.prepare(`SELECT names, version FROM ad_sanction_source WHERE source = ?`).bind(source).first<{ names: number; version: string }>();
  const prev = last && (last.version.split("~")[2] || "src") === format ? last : null;
  // Names are mostly letters (a wrong column gives ids)
  const wrong = seen.size < 200 ? `only ${seen.size} names` : prev && seen.size < prev.names * 0.8 ? `only ${seen.size} names (last time ${prev.names})` : lettered < seen.size * 0.9 ? "names without letters: the wrong file or column" : null;
  if (wrong) {
    await env.DB.prepare(`DELETE FROM ad_sanction_name WHERE source = ? AND version = ?`).bind(source, version).run();
    throw new Error(`${source}: ${wrong}`);
  }
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO ad_sanction_source (source, version, names, loaded_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(source) DO UPDATE SET version = ?2, names = ?3, loaded_at = ?4 WHERE ad_sanction_source.version < ?2`).bind(source, version, seen.size, nowIso(now)),
    // Older versions go; a later load's rows stay
    env.DB.prepare(`DELETE FROM ad_sanction_name WHERE source = ?1 AND version < (SELECT version FROM ad_sanction_source WHERE source = ?1)`).bind(source)
  ]);
  // A later load won meanwhile: this one's rows go too
  const live = await env.DB.prepare(`SELECT version FROM ad_sanction_source WHERE source = ?`).bind(source).first<{ version: string }>();
  if (live?.version !== version) {
    await env.DB.prepare(`DELETE FROM ad_sanction_name WHERE source = ? AND version = ?`).bind(source, version).run();
    throw new Error(`${source}: a later load replaced this one`);
  }
  return seen.size;
}

/** Daily (worker.ts): every list, each on its own (one that fails keeps its last version). */
export async function loadSanctionLists(env: Pick<Env, "DB">, now = Date.now()): Promise<Record<string, number | string>> {
  const out: Record<string, number | string> = {};
  for (const s of Object.keys(SANCTION_SOURCES)) {
    try {
      out[s] = await loadSanctionList(env, s, now);
    } catch (e) {
      out[s] = String((e as Error)?.message || e).slice(0, 200);
      console.error("ads: sanctions list not loaded", s, out[s]);
    }
  }
  return out;
}

/** The lists a launch needs, loaded within 3 days: the EU's, the UN's and the UK's (they bind a Dutch BV). */
export const REQUIRED_LISTS = ["eu", "un", "uk"] as const;
/** OFAC's (pushed from outside Workers): screened whenever loaded; older than OFAC_FRESH_DAYS, an admin hears of it daily. */
export const OFAC_LISTS = ["ofac", "ofac_alt"] as const;
export const OFAC_FRESH_DAYS = 7;

/** The required lists are loaded and fresh enough to screen with. */
export async function listsReady(db: D1Database, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(`SELECT COUNT(*) AS n FROM ad_sanction_source WHERE source IN (${REQUIRED_LISTS.map(() => "?").join(", ")}) AND loaded_at > ?`)
    .bind(...REQUIRED_LISTS, nowIso(now - 3 * DAY_MS))
    .first<{ n: number }>();
  return (Number(r?.n) || 0) >= REQUIRED_LISTS.length;
}

/** OFAC's copy (its names and its aliases): the older of the two loads, and whether both are younger than OFAC_FRESH_DAYS. */
export async function ofacState(db: D1Database, now = Date.now()): Promise<{ fresh: boolean; loadedAt: string | null; stale: string[]; lists: Record<string, { loadedAt: string; names: number; file: string }> }> {
  const { results } = await db.prepare(`SELECT source, version, loaded_at, names FROM ad_sanction_source WHERE source IN ('ofac', 'ofac_alt')`).all<{ source: string; version: string; loaded_at: string; names: number }>();
  const lists = Object.fromEntries((results ?? []).map((r) => [r.source, { loadedAt: r.loaded_at, names: Number(r.names) || 0, file: r.version.endsWith("~xml") ? "SDN.XML" : r.source === "ofac" ? "SDN.CSV" : "ALT.CSV" }]));
  const cut = nowIso(now - OFAC_FRESH_DAYS * DAY_MS);
  const stale = OFAC_LISTS.filter((s) => !lists[s] || lists[s].loadedAt <= cut);
  const loaded = OFAC_LISTS.map((s) => lists[s]?.loadedAt).filter(Boolean).sort() as string[];
  return { fresh: !stale.length, loadedAt: loaded.length === OFAC_LISTS.length ? loaded[0] : null, stale, lists };
}

/** Daily (the sanctions cron): an admin email while OFAC's copy is missing or stale. Launches go on meanwhile. */
export async function ofacStaleAlert(env: Pick<Env, "DB"> & Partial<Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">>, now = Date.now()): Promise<boolean> {
  const s = await ofacState(env.DB, now);
  if (s.fresh || !env.ADMIN_EMAILS || !env.RESEND_API_KEY) return false;
  return alertOwner(
    env as any,
    "ads_ofac_stale",
    "Ads: OFAC list stale",
    `<p>OFAC's SDN list (${s.stale.map((x) => (x === "ofac" ? "names" : "aliases")).join(" and ")}) ${s.stale
      .map((x) => (s.lists[x] ? `${s.lists[x].file} was last loaded ${escape(s.lists[x].loadedAt.slice(0, 16).replace("T", " "))} UTC, more than ${OFAC_FRESH_DAYS} days ago` : `${x === "ofac" ? "SDN.CSV" : "ALT.CSV"} was never loaded`))
      .join("; ")}. Launches go on with the EU, UN and UK lists; the last OFAC copy still screens.</p><p>Push a fresh copy from a laptop or CI: <code>node scripts/ofac-push.mjs</code> (OFAC refuses Cloudflare's connections, so Workers can't fetch it).</p>`,
    20 * 3600_000
  );
}

/** The lines of a pushed file (walked, not split into one big array). */
async function* textLines(text: string): AsyncGenerator<string> {
  for (let at = 0; at < text.length; ) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    yield text.slice(at, end > at && text[end - 1] === "\r" ? end - 1 : end);
    at = end + 1;
  }
}

/** OFAC's file pushed by an admin (scripts/ofac-push.mjs), loaded like a
 *  download: SDN.CSV as "ofac", ALT.CSV as "ofac_alt", or SDN.XML as
 *  "ofac", which fills both (its names as SDN.CSV's, its aliases as
 *  ALT.CSV's, so the counts stay comparable). */
export async function loadSanctionText(env: Pick<Env, "DB">, source: string, text: string, now = Date.now()): Promise<Record<string, number>> {
  if (!(OFAC_LISTS as readonly string[]).includes(source)) throw new Error("Only OFAC's lists are pushed (ofac: SDN.CSV or SDN.XML; ofac_alt: ALT.CSV); the others load from their sources.");
  if (/^\uFEFF?\s*</.test(text.slice(0, 200))) {
    if (source !== "ofac" || !/<sdnList\b/.test(text.slice(0, 2000))) throw new Error("An XML file is OFAC's SDN.XML, pushed as ofac.");
    return {
      ofac: await loadSanctionList(env, "ofac", now, () => textLines(text), (l) => ofacXmlNames(l, false), "xml"),
      ofac_alt: await loadSanctionList(env, "ofac_alt", now, () => textLines(text), (l) => ofacXmlNames(l, true), "xml")
    };
  }
  return { [source]: await loadSanctionList(env, source, now, () => textLines(text)) };
}

/** List names that contain every word of this name, or whose own words are
 *  all in it (two distinctive words at least), or that equal it. Legal forms
 *  left out; at most 6 words (the rest ignored). */
export async function screenName(db: D1Database, name: string): Promise<{ source: string; name: string }[]> {
  const words = nameKey(name).split(" ").filter(Boolean).slice(0, 6);
  const key = words.join(" ");
  if (!words.length) return [];
  const live = `EXISTS (SELECT 1 FROM ad_sanction_source s WHERE s.source = n.source AND s.version = n.version)`;
  if (words.length < 2) {
    const { results } = await db.prepare(`SELECT n.source, n.name FROM ad_sanction_name n WHERE n.name_key = ? AND ${live} LIMIT 5`).bind(key).all<{ source: string; name: string }>();
    return results ?? [];
  }
  const { results } = await db
    .prepare(`SELECT n.source, n.name FROM ad_sanction_name n WHERE ${words.map(() => `(' ' || n.name_key || ' ') LIKE ?`).join(" AND ")} AND ${live} LIMIT 5`)
    .bind(...words.map((w) => `% ${w} %`))
    .all<{ source: string; name: string }>();
  if (results?.length) return results;
  // The other way: a listed name (two words or more) whose words are all in this one ("Wagner Group" in "Wagner Group Trading")
  const subsets: string[] = [];
  for (let m = 1; m < 1 << words.length; m++) {
    const pick = words.filter((_, i) => m & (1 << i));
    // Listed names of two words or more inside this one, and one distinctive word (4 letters or more: Rosneft, Hamas)
    if (pick.length < words.length && (pick.length >= 2 || pick[0].length >= 4)) subsets.push([...pick].sort().join(" "));
  }
  if (!subsets.length) return [];
  const { results: inner } = await db
    .prepare(`SELECT n.source, n.name FROM ad_sanction_name n WHERE n.name_key IN (${subsets.map(() => "?").join(", ")}) AND ${live} LIMIT 5`)
    .bind(...subsets)
    .all<{ source: string; name: string }>();
  return inner ?? [];
}

/**
 * Screen a founder (their account name, verified name, the company's
 * identity and advertiser) and refuse what is blocked. A possible match:
 * an open hit, the money of the founder's ads frozen and their campaigns paused
 * by the caller, the owner told. "clear" | "blocked" (with why).
 */
export async function screenFounder(env: Pick<Env, "DB"> & Partial<Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">>, userId: string, companyId: string | null, extra: string[] = [], now = Date.now()): Promise<{ ok: true } | { ok: false; why: string; hit: boolean }> {
  const open = await env.DB.prepare(`SELECT matched FROM ad_sanction_hit WHERE user_id = ? AND status IN ('open', 'confirmed') LIMIT 1`).bind(userId).first<{ matched: string }>();
  if (open) return { ok: false, why: "A sanctions check is open for this account: a person reviews it.", hit: true };
  if (!(await listsReady(env.DB, now))) return { ok: false, why: "The sanctions lists aren't loaded yet: nothing launches until they are (they load daily).", hit: false };
  const user = await env.DB.prepare(`SELECT name FROM "user" WHERE id = ?`).bind(userId).first<{ name: string | null }>();
  const kyc = await env.DB.prepare(`SELECT name, country FROM ad_kyc WHERE user_id = ?`).bind(userId).first<{ name: string | null; country: string | null }>();
  const ident = companyId ? await getIdentity(env.DB, companyId) : null;
  if (blockedCountry(ident?.country) || blockedCountry(kyc?.country)) return { ok: false, why: "We don't run ads for businesses or people in Russia, Belarus, Iran, North Korea or Syria.", hit: false };
  const names = [...new Set([user?.name, kyc?.name, ident?.name, ident?.organization, ...extra].map((n) => String(n || "").trim()).filter((n) => n.length >= 3))];
  for (const n of names) {
    const found = await screenName(env.DB, n);
    // A pair a person already cleared isn't raised again
    const m: typeof found = [];
    for (const f of found) {
      const cleared = await env.DB.prepare(`SELECT 1 AS x FROM ad_sanction_hit WHERE user_id = ? AND screened = ? AND matched = ? AND status = 'cleared'`).bind(userId, n.slice(0, 200), `${f.source}: ${f.name}`.slice(0, 300)).first();
      if (!cleared) m.push(f);
    }
    if (m.length) {
      const matched = `${m[0].source}: ${m[0].name}`;
      await env.DB.prepare(`INSERT INTO ad_sanction_hit (user_id, company_id, screened, matched, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)`).bind(userId, companyId, n.slice(0, 200), matched.slice(0, 300), nowIso(now)).run();
      // Every company of the founder: frozen (nothing runs or is refunded) until a person decides
      await env.DB.prepare(
        `INSERT INTO ad_profile (company_id, frozen_at, frozen_reason, updated_at) SELECT id, ?1, 'sanctions', ?1 FROM "company" WHERE user_id = ?2
         ON CONFLICT(company_id) DO UPDATE SET frozen_at = COALESCE(frozen_at, ?1), frozen_reason = COALESCE(frozen_reason, 'sanctions'), updated_at = ?1`
      )
        .bind(nowIso(now), userId)
        .run();
      if (env.ADMIN_EMAILS && env.RESEND_API_KEY)
        await sendOwnerEmail(env as any, "Ads: a possible sanctions match to review", `<p>A screening found a possible match: <b>${escape(n)}</b> against <b>${escape(matched)}</b> (user ${escape(userId)}). The founder's ads are paused and their money frozen. Decide in the admin (ads sanctions).</p>`).catch(() => {});
      return { ok: false, why: "A sanctions check needs a person's review: the ads are paused meanwhile.", hit: true };
    }
  }
  return { ok: true };
}
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Daily: every founder with ads (open campaigns or money on a balance) screened again. */
export async function screenAll(env: Pick<Env, "DB"> & Partial<Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">>, now = Date.now()): Promise<{ screened: number; hits: number }> {
  if (!(await listsReady(env.DB, now))) return { screened: 0, hits: 0 };
  let hits = 0;
  let screened = 0;
  for (let page = 0; page < 40; page++) {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT user_id, company_id FROM (
         SELECT user_id, company_id FROM ad_campaign WHERE user_id IS NOT NULL AND status IN ('approved', 'launching', 'active', 'paused', 'stopped')
         UNION SELECT user_id, company_id FROM ad_balance_ledger GROUP BY company_id, user_id HAVING SUM(amount_micros) > 0) ORDER BY user_id, company_id LIMIT 500 OFFSET ?`
    )
      .bind(page * 500)
      .all<{ user_id: string; company_id: string }>();
    for (const r of results ?? []) {
      try {
        const out = await screenFounder(env, r.user_id, r.company_id, [], now);
        if (!out.ok && out.hit) hits++;
        screened++;
      } catch (e) {
        console.error("ads: screening failed", r.user_id, String((e as Error)?.message || e).slice(0, 200));
      }
    }
    if ((results?.length || 0) < 500) break;
  }
  return { screened, hits };
}
