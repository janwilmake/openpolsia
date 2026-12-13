// Finding a founder's public page, so that "Is this you?" is often enough
// and they needn't look up a link (mcp-founder-intro.ts asks it). Through
// Exa (exa.ts), only when their AI is about to ask them (founder-intro.ts
// takeAsk) and at most once in 30 days (takeLookup). Paid like any other
// search of theirs (search-pay.ts): nothing left, no search.
//
// What goes into the search: their name, their company's name and
// description, and of their email the domain when it is their own, else its
// first part when it looks like a username: never both, so never the
// address, and never an id. What comes
// out is a question, not a fact: nothing of it is stored or logged.
//
// A search on a name alone gives other people with a similar one, so a page
// only counts when their full name, username or domain really is on it, and
// when it is unclear which of several people it is, the answer is none.
import { SearchRefused, paidSearch } from "../capabilities/payments/search-pay";
import { exaOn, exaSearch, type ExaResult } from "./exa";
import { hostBlockReason } from "./net-guard";
import type { Env } from "./types";

export interface Candidate {
  url: string;
  line: string;
}

export interface Known {
  name: string;
  company: string;
  about: string;
  /** Their own domain, "" for a mail provider's */
  domain: string;
  /** "" when it doesn't look like a username */
  handle: string;
}

/** Mail providers: their domain says nothing about who someone is */
const MAIL_PROVIDERS = new Set(
  (
    "gmail.com googlemail.com outlook.com hotmail.com live.com msn.com passport.com icloud.com me.com mac.com yahoo.com ymail.com rocketmail.com aol.com " +
    "proton.me protonmail.com pm.me gmx.com gmx.de gmx.net gmx.at gmx.ch web.de t-online.de freenet.de mail.com mail.ru yandex.com yandex.ru fastmail.com fastmail.fm " +
    "hey.com zoho.com zohomail.com tutanota.com tuta.com tuta.io duck.com mailbox.org posteo.de posteo.net hushmail.com qq.com 163.com 126.com naver.com daum.net " +
    "ziggo.nl kpnmail.nl planet.nl home.nl xs4all.nl hetnet.nl telenet.be skynet.be orange.fr wanadoo.fr free.fr laposte.net sfr.fr libero.it virgilio.it uol.com.br bol.com.br " +
    "btinternet.com sky.com comcast.net verizon.net att.net cox.net shaw.ca rogers.com bigpond.com"
  ).split(" ")
);
/** yahoo.nl, hotmail.co.uk, outlook.fr, live.nl: the same in other countries */
const PROVIDER_FAMILY = /^(?:yahoo|hotmail|outlook|live|gmx|icloud)\.[a-z.]{2,6}$/;
const ROLE_NAMES = /^(?:info|hello|hi|contact|mail|email|admin|office|support|sales|team|me|founder|ceo|owner|billing|accounts?|noreply|test)$/;

/** Lower case, without accents, every other sign a space */
const words = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const has = (text: string, phrase: string): boolean => !!phrase && ` ${words(text)} `.includes(` ${words(phrase)} `);

export function knownOf(v: { name: string; email: string; company: string; about: string }): Known {
  const at = v.email.lastIndexOf("@");
  const local = v.email.slice(0, at).toLowerCase().replace(/\+.*$/, "");
  const domain = v.email.slice(at + 1).toLowerCase();
  const own = at > 0 && !MAIL_PROVIDERS.has(domain) && !PROVIDER_FAMILY.test(domain) && !hostBlockReason(domain);
  // One word of letters and digits that isn't just their first or last name
  const username = /^[a-z][a-z0-9_-]{4,29}$/.test(local) && !ROLE_NAMES.test(local) && !words(v.name).split(" ").includes(local);
  // An address someone wrote in a description stays here
  const clean = (s: string, max: number) => s.replace(/\S+@\S+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return { name: clean(v.name, 80), company: clean(v.company, 80), about: clean(v.about, 160), domain: own ? domain : "", handle: username && !own ? local : "" };
}

/** How sure a page is theirs: 0 no, 1 only their name fits, 2 something only
 *  they have does too. It must be about them, not just mention them: their
 *  name or username in its title or address, or it is on their domain. */
export function fit(k: Known, r: ExaResult): 0 | 1 | 2 {
  let host: string;
  try {
    host = new URL(r.url).hostname.toLowerCase();
  } catch {
    return 0;
  }
  // Ours or a private one: not a page about them
  if (hostBlockReason(host)) return 0;
  const head = `${r.title} ${r.url}`;
  const all = `${head} ${r.highlight} ${r.text}`;
  const full = words(k.name);
  const named = full.includes(" ") && (has(head, full) || has(r.url, full.replace(/ /g, "")));
  const onDomain = !!k.domain && (host === k.domain || host.endsWith(`.${k.domain}`));
  // A username is often a word too: only as a whole part of the address, or @it
  const profile = !!k.handle && (new RegExp(`@${k.handle}(?![\\w-])`, "i").test(head) || [...host.split("."), ...new URL(r.url).pathname.toLowerCase().split("/")].includes(k.handle));
  if (onDomain || profile) return 2;
  if (!named) return 0;
  return has(all, k.domain) || has(all, k.company) ? 2 : 1;
}

/** Whose page it is: a profile's address, else the site */
const who = (r: ExaResult): string => {
  const u = new URL(r.url);
  return u.hostname.replace(/^www\./, "") + (/(?:linkedin|github|x|twitter|instagram|facebook|medium)\.com$/.test(u.hostname) ? u.pathname.split("/").slice(0, 3).join("/") : "");
};

/** The pages worth asking about, at most 3, one per site */
export function pick(k: Known, results: ExaResult[]): Candidate[] {
  const seen = new Set<string>();
  const fits = results
    .map((r) => ({ r, n: fit(k, r) }))
    .filter((x) => x.n > 0 && /^https:/i.test(x.r.url))
    .sort((a, b) => b.n - a.n)
    .filter((x) => !seen.has(who(x.r)) && !!seen.add(who(x.r)));
  const sure = fits.filter((x) => x.n === 2);
  // The name alone: only when it is one page's, else it may be anyone
  const use = sure.length ? sure : fits.length === 1 ? fits : [];
  return use.slice(0, 3).map(({ r }) => ({ url: r.url, line: (r.title || r.highlight).replace(/\s+/g, " ").trim().slice(0, 160) }));
}

/** The name leads: with the company's words first, the pages are about its
 *  trade, not about them */
export const queryOf = (k: Known, people: boolean): string =>
  people
    ? [k.name, k.company, k.domain, k.handle].filter(Boolean).join(" ")
    : `Personal website or profile of ${k.name}${k.handle ? ` (${k.handle})` : ""}${k.domain ? `, ${k.domain}` : ""}${k.company ? `, founder of ${k.company}` : ""}${k.about ? `: ${k.about}` : ""}`;

type Payer = Parameters<typeof paidSearch>[1];

/** Search for them: the open web first, people's profiles only when that
 *  gives nothing. */
export async function searchFor(env: Env, o: Payer, k: Known): Promise<Candidate[]> {
  if (!words(k.name).includes(" ") && !k.handle && !k.domain) return [];
  // Both searches together: a lone profile with the name is no answer when
  // the web already showed others
  const all: ExaResult[] = [];
  for (const people of [false, true]) {
    const ask = () => exaSearch(env, { query: queryOf(k, people), limit: 10, textChars: 3000, ...(people ? { category: "people" as const } : {}), timeoutMs: 8_000 });
    all.push(...(await paidSearch(env, o, "search", ask)));
    const found = pick(k, all);
    if (found.length) return found;
  }
  return [];
}

/** Candidates for a founder, or none: also when Exa is off, slow or down.
 *  The caller counted it (founder-intro.ts takeLookup). */
export async function lookUpFounder(env: Env, o: Payer): Promise<Candidate[]> {
  if (!exaOn(env)) return [];
  try {
    // Their own company: one they work on for a client (company_parent) last
    const r = await env.DB
      .prepare(
        `SELECT u.name, u.email, c.name AS company, c.description AS about FROM "user" u LEFT JOIN "company" c ON c.user_id = u.id
          WHERE u.id = ?1 ORDER BY EXISTS (SELECT 1 FROM company_parent p WHERE p.user_id = ?1 AND p.company_id = c.id),
            NOT EXISTS (SELECT 1 FROM company_app a WHERE a.company_id = c.id AND a.live > 0), c.created_at LIMIT 1`
      )
      .bind(o.userId)
      .first<{ name: string | null; email: string; company: string | null; about: string | null }>();
    if (!r) return [];
    return await searchFor(env, o, knownOf({ name: r.name ?? "", email: r.email, company: r.company ?? "", about: r.about ?? "" }));
  } catch (e) {
    // The reason only: never the query or what came back
    if (!(e instanceof SearchRefused)) console.error("founder lookup failed", String((e as Error)?.message || e).slice(0, 80));
    return [];
  }
}
