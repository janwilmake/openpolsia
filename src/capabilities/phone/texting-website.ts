// The company's website in the texting registration (texting-page.ts,
// texting-prefill.ts): its pages as the carriers get them, and which of its
// live addresses is the website. Filled in only when that is clear: there is
// one, or what anyone can see names one (the company's email address, the
// address its site gives as canonical). Else the founder picks. The main
// address set here isn't enough: that is the first one added.
import { companyBrand } from "../../platform/brand";
import { isPlatformApex, onSitesDomain } from "../../platform/hosts";
import { hostBlockReason, readCapped as readBody } from "../../platform/net-guard";
import { landingText } from "../ads/ads-landing";
import { registrable } from "../analytics/gsc";
import { ACTIVE_DOMAINS_SQL, isActiveDomain, websiteAddress, type DomainLike } from "../hosting/app-address";
import type { PhoneEnv } from "./phone";

/** Serves our own hosts in-process (self-fetch.ts); without it they aren't read */
export type Self = ((request: Request) => Promise<Response>) | undefined;
type Sent = { /** Another website it sent us on to */ to?: string };
type Read = ({ text: string; all?: string; links?: string[]; /** The address it gives as its own */ canonical?: string } & Sent) | ({ why: string } & Sent);

const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");
/** One website per domain: www, an app on a subdomain and the domain itself are one */
const domainOf = (host: string) => registrable(host) ?? bare(host);

/** <link rel="canonical"> */
function canonicalOf(html: string, base: URL): { canonical?: string } {
  // It is in the head
  const tag = /<link\s(?=[^>]{0,1000}\brel\s?=\s?["']?canonical\b)[^>]{0,2000}>/i.exec(html.slice(0, 200_000))?.[0];
  const to = tag && /\shref\s?=\s?["']?([^"'\s>]{1,1000})/i.exec(tag)?.[1];
  try {
    const u = to ? new URL(to, base) : null;
    return u?.protocol === "https:" ? { canonical: u.origin } : {};
  } catch {
    return {};
  }
}

/** Where a page's links go. A bounded piece of a bounded number of tags, so a page can't make it slow. */
function linksOf(html: string, base: URL): string[] {
  const out: string[] = [];
  const tag = /<a\s/gi;
  for (let n = 0; n < 3000 && tag.exec(html); n++) {
    const m = /^[^>]*?[\s"']href\s{0,20}=\s{0,20}["']?([^"'\s>]{1,1000})/i.exec(html.slice(tag.lastIndex - 1, tag.lastIndex + 2000));
    if (m) out.push(sameLink(m[1].replace(/&amp;/g, "&"), base));
  }
  return out;
}

/** A page as anyone gets it, without a cookie, `all` with the text that is hidden at first too (a form in a popup): ours (also our own company's, on the brand's site) served in-process, others over the internet (public hosts only). */
export async function readPage(env: Pick<PhoneEnv, "DB">, self: Self, address: string, ms = 10_000): Promise<Read> {
  let u = new URL(address);
  /** Another website it sent us on to */
  const sent = () => (bare(u.hostname) === bare(new URL(address).hostname) ? {} : { to: u.origin });
  try {
    for (let hop = 0; hop < 4; hop++) {
      const host = u.hostname.toLowerCase();
      if (u.protocol !== "https:" || u.port) return { why: "no https" };
      const own = onSitesDomain(host) || isPlatformApex(host) || !!(await env.DB.prepare(`SELECT 1 AS x FROM custom_domain WHERE hostname = ? AND verified_at IS NOT NULL LIMIT 1`).bind(host).first().catch(() => null));
      if (!own && hostBlockReason(host)) return { why: "not a public website" };
      if (own && !self) return { text: "" };
      const req = new Request(u.toString(), { headers: { accept: "text/html,*/*" }, redirect: "manual", signal: AbortSignal.timeout(ms) });
      const res = own ? await self!(req) : await fetch(req);
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (to) {
        res.body?.cancel().catch(() => {});
        u = new URL(to, u);
        continue;
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        return { why: `it answers ${res.status}`, ...sent() };
      }
      if (!/^text\//.test(res.headers.get("content-type") || "")) {
        res.body?.cancel().catch(() => {});
        return { text: "", ...sent() };
      }
      const body = new TextDecoder().decode(await readBody(res, 2_000_000));
      return { text: landingText(body, { max: 400_000 }), all: landingText(body, { all: true, max: 400_000 }), links: linksOf(body, u), ...sent(), ...canonicalOf(body, u) };
    }
    return { why: "too many redirects" };
  } catch {
    return { why: "no answer", ...sent() };
  }
}

/** A link as compared: without its #part and last slash */
export const sameLink = (to: string, base?: URL): string => {
  try {
    const u = new URL(to, base);
    return (u.host.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search).toLowerCase();
  } catch {
    return "";
  }
};

export interface Website {
  /** Clear: its address, and what says so */
  site?: { url: string; from: string };
  /** Not clear: the addresses to pick from */
  choice?: { url: string; what: string }[];
}
/** At most this many addresses are looked at, `at` at a time, for at most this long together */
const LOOK = { hosts: 12, at: 4, ms: 8_000 };

/** emails: the company's own addresses on record, beside its email domain here */
export async function websiteOf(env: PhoneEnv, companyId: string, emails: (string | undefined)[], self: Self): Promise<Website> {
  const db = env.DB;
  const none = () => ({ results: [] as never[] });
  const [c, apps, rows, mail, brand] = await Promise.all([
    db.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string | null }>().catch(() => null),
    db.prepare(`SELECT name, live FROM company_app WHERE company_id = ?`).bind(companyId).all<{ name: string; live: number | null }>().catch(none),
    db.prepare(ACTIVE_DOMAINS_SQL("?")).bind(companyId).all<DomainLike>().catch(none),
    db.prepare(`SELECT domain FROM mail_domain WHERE company_id = ? AND is_default = 1 AND status = 'verified' LIMIT 1`).bind(companyId).first<{ domain: string }>().catch(() => null),
    companyBrand(db, companyId)
  ]);
  /** company_app.live: 1 live, 2 live but it only redirects */
  const live = (app: string) => apps.results.find((a) => a.name === app)?.live;
  const app = (r: DomainLike) => r.app_name || "site";
  const hosts = rows.results.filter((r) => r.env !== "preview" && isActiveDomain(r));
  if (!hosts.length) return c?.slug && live("site") === 1 ? { site: { url: `${websiteAddress(c.slug, null, brand.appsDomain)}/`, from: "your website here" } } : {};
  // The website's own first, then a domain itself before an app on a subdomain
  const sub = (r: DomainLike) => bare(r.hostname) !== domainOf(r.hostname);
  hosts.sort((a, b) => Number(app(b) === "site") - Number(app(a) === "site") || Number(sub(a)) - Number(sub(b)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Read>((done) => (timer = setTimeout(done, LOOK.ms, { why: "no answer" })));
  const todo = hosts.slice(0, LOOK.hosts);
  const looked: { r: DomainLike; page: Read }[] = [];
  const end = Date.now() + LOOK.ms;
  const next = todo.entries();
  await Promise.all(Array.from({ length: LOOK.at }, async () => {
    for (const [i, r] of next) looked[i] = { r, page: Date.now() < end ? await Promise.race([readPage(env, self, `https://${r.hostname}/`, LOOK.ms / 2), late]) : { why: "no answer" } };
  }));
  clearTimeout(timer);

  /** Per domain: its address, and whether it is one of theirs here */
  const found = new Map<string, { url: string; what: string; here: boolean }>();
  for (const { r, page } of looked)
    if (!page.to && live(app(r)) !== 2 && !found.has(domainOf(r.hostname)))
      found.set(domainOf(r.hostname), { url: `https://${r.hostname}/`, what: `${app(r) === "site" ? "your website here" : `your app ${app(r)}`}${"why" in page ? ", but it didn't open for us just now" : ""}`, here: true });
  // Where they send visitors, or what the website says is its address, can be a website that isn't here
  const elsewhere = (origin: string | undefined, what: string) => {
    const host = origin ? new URL(origin).hostname : "";
    if (host && !onSitesDomain(host) && (isPlatformApex(host) || !hostBlockReason(host)) && !found.has(domainOf(host))) found.set(domainOf(host), { url: `${origin}/`, what, here: false });
  };
  for (const to of new Set(looked.filter((x) => !sub(x.r)).map((x) => x.page.to))) elsewhere(to, `where visitors of ${looked.filter((x) => x.page.to === to && !sub(x.r)).map((x) => x.r.hostname).join(", ")} go`);
  const main = looked.find((x) => app(x.r) === "site" && !x.page.to)?.page;
  const canonical = main && "canonical" in main ? main.canonical : undefined;
  elsewhere(canonical, "the address your website here gives as its own");

  const only = [...found.values()];
  if (only.length === 1 && only[0].here) return { site: { url: only[0].url, from: "your domain" } };
  const says = new Map<string, string>();
  if (canonical) says.set(domainOf(new URL(canonical).hostname), "the address your website gives as its own");
  for (const at of [mail?.domain, ...emails.map((m) => m?.split("@")[1])]) if (at) says.set(domainOf(at), "the domain of your email address");
  const named = [...says].filter(([d]) => found.has(d));
  if (named.length === 1) return { site: { url: found.get(named[0][0])!.url, from: named[0][1] } };
  return only.length ? { choice: only.map(({ url, what }) => ({ url, what })) } : {};
}
