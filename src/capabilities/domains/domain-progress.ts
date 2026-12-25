// A domain's setup as one short list of steps, for the steps view in the
// founder's chat (mcp-apps/domain.html) and, as the same JSON, for AIs
// without views: domainSteps and setupDomain connect answer it as
// `progress` (mcp-dashboard.ts stepsOf).
//
// The path says how the domain is set up; each path has its own steps, in
// order, each done, waiting (with the one thing to do, and who does it) or a
// problem (with why):
//   bought     bought here (domain-sales.ts): registration, site, mail
//   moved      its nameservers moved here (domain-dns-move.ts, or an
//              admin's grant): nameservers, site, mail
//   dns        DNS stays at the founder's provider: records, site, mail
//   subdomain  one address below a domain (shop.example.com): records, site
//   preview    an app's preview address: records, site
//   platform   no own domain: the company's addresses here (website and
//              <slug>@<mail domain>), all done; the next step is an own domain
//
// Read only: nothing here (nor the view) changes anything. Email starts by
// itself only in setupDomain connect (mcp-dashboard.ts autoMail), where we
// add its records ourselves and nothing is in the way (mailStartOf:
// "ready"); otherwise the mail step says what the founder can ask their AI.
// Email is done only when it sends and receives here, and a round trip
// passed (setupEmail test). A domain with mail elsewhere (MX records) keeps
// it: the step stays open, and sending from it here too is the founder's
// choice (createMailDomain asks Resend for receiving only on a domain
// without any MX, and planMailRecords never writes over a record). Verified
// email shows each of its records (checks: DKIM, SPF, DMARC, MX, leftovers,
// a new domain's first day; mail-dns.ts); one we put right keeps the step
// open with one ask, one we don't (DNS elsewhere, or the founder removed
// ours) is a hint.
//
// Pure, but for mailStartOf (DNS, the gate, Resend's slots) and the
// scripts' checks: scripts/domain-progress-test.ts.
import type { Env } from "../../platform/types";
import { companyPassesGate } from "../../platform/plan";
import { CARD_GATE } from "../../platform/pricing";
import { mxHosts } from "./domain-dns";
import { NEW_DOMAIN_QUIET_MS } from "./domain-setup";
import { endingOf } from "./openprovider";
import { UNAVAILABLE, mailDomainCap, resendDomainUse } from "../email/mail-domain";
import { requireDpa } from "../../platform/subprocessors";

export type ProgressPath = "bought" | "moved" | "dns" | "subdomain" | "preview" | "platform";
export type StepState = "done" | "waiting" | "problem";
/** founder: they do it (or tell their AI to); us: the platform or their AI, by itself */
export type StepWho = "founder" | "us";

export interface ProgressRecord {
  type: string;
  name: string;
  value: string;
  priority?: number;
  /** As DNS (or the mail provider) shows it now; null: not known */
  ok: boolean | null;
}

export interface ProgressStep {
  key: "registration" | "nameservers" | "records" | "site" | "mail";
  name: string;
  state: StepState;
  who: StepWho;
  /** done: what it is now; waiting: the one thing to do; problem: why */
  todo: string;
  /** One more line (a reminder, the renewal) */
  note?: string;
  nameServers?: string[];
  records?: ProgressRecord[];
  /** A link that does the step (Connect with Cloudflare) */
  link?: string;
  /** An address that works now */
  address?: string;
  /** What the founder can say to their AI for it (the view's button sends
   *  it as their message; the view itself never changes anything) */
  ask?: string;
  /** When it got this state, where known (ISO): done, when it was done;
   *  otherwise when it started (the view shows it on hover) */
  since?: string;
  /** Website: each of its addresses (www and the bare domain), with its own state */
  addresses?: AddressState[];
  /** Email: each mail record, done or to fix (mail-dns.ts) */
  checks?: MailCheckView[];
}

/** One mail record's check (mail-dns.ts MailCheck, without the record) */
export interface MailCheckView {
  key: string;
  name: string;
  state: "done" | "fix" | "waiting";
  todo: string;
  /** We put it right (the DNS is ours); else advice */
  weFix?: boolean;
}

/** One address of a website as Cloudflare has it (hostState) */
export interface AddressState {
  hostname: string;
  state: StepState;
  /** live; waiting for DNS; certificate being issued; or the error */
  kind: "live" | "dns" | "certificate" | "failed";
  todo: string;
  /** live: since when; otherwise when it was added (ISO) */
  since?: string;
  /** Observed now (domain-probe.ts): when, and when to look again (seconds) */
  checkedAt?: string;
  retryAfter?: number;
}

export interface DomainProgress {
  domain: string;
  path: ProgressPath;
  /** In a few words: what waits on whom */
  waitingOn: string;
  done: boolean;
  steps: ProgressStep[];
  /** The next step once these are done (platform: an own domain) */
  next?: string;
  /** Other addresses on the domain (another app's, a preview) */
  others?: { hostname: string; app: string; live: boolean }[];
  /** When this was read (the view checks again only from a fresh answer) */
  checkedAt?: string;
  /** What happened, with times, oldest first (the view's hover) */
  timeline?: { at: string; text: string }[];
}

// ---------- What the caller knows ----------

export interface AddressFacts {
  hostname: string;
  app: string;
  env: "production" | "preview";
  live: boolean;
  /** The status line as domainSteps says it */
  status?: string;
  problem?: string | null;
  boughtHere?: boolean;
  /** Its zone is here (moved or granted) */
  dnsHere?: boolean;
  /** dnsHere: nothing is left but the certificate (liveHere / previewHere done) */
  hereDone?: boolean;
  /** At the founder's provider: the records to add, each with its state */
  records?: ProgressRecord[];
  /** At the founder's provider: the bare domain's (or www's) own record(s),
   *  and how to add it there; the step waits on them until it is live */
  bareRecords?: ProgressRecord[];
  bareHowTo?: string;
  /** The records are right; the certificate is being made */
  recordOk?: boolean;
  /** A move without downtime: its own steps (text) */
  moving?: boolean;
  /** Bought here: still within the hours we said, or past them */
  settling?: "wait" | "late" | "stopped";
  provider?: string;
  connectWithCloudflare?: string;
  /** When it was added, and first live (ISO) */
  since?: string | null;
  liveSince?: string | null;
  /** Every address of it (itself and the bare domain or www it redirects
   *  from), each as Cloudflare has it: the step is done only when all are */
  hosts?: AddressState[];
}

export interface MailFacts {
  domain: string;
  address: string;
  status: "verified" | "pending" | "failed" | "paused";
  receiving: boolean;
  records: ProgressRecord[];
  connectWithCloudflare?: string;
  /** When it was set up, and verified (ISO) */
  since?: string | null;
  /** Verified: DKIM, SPF, DMARC, MX, leftovers, age (mail-dns.ts) */
  checks?: MailCheckView[];
  /** Its DNS is ours: a fix is ours to make */
  dnsHere?: boolean;
  /** The one thing for the founder's AI when a check needs a fix we make */
  ask?: string;
  /** A record to fix that we don't make (their provider, or their own choice): advice, the step stays done */
  hint?: string;
  verifiedAt?: string | null;
  /** We asked the mail provider to receive too (the domain had no MX) */
  receivingPlanned?: boolean;
  /** Where its mail goes now, when not here */
  mx?: string[];
  /** Its latest round trip (mail-test.ts): done only after one passed */
  test?: { state: "none" | "pending" | "passed" | "failed"; at?: string; why?: string; note?: string };
}

/** Whether email can start on a domain without one (mailStartOf) */
export type MailStart =
  | { kind: "ready" }
  | { kind: "offer" }
  | { kind: "mx"; mx: string[] }
  | { kind: "later"; at: string }
  | { kind: "card" }
  | { kind: "unavailable"; why: string }
  | { kind: "wait" };

export interface ProgressFacts {
  domain: string;
  addresses: AddressFacts[];
  registration?: { state: string; registeredAt: string | null; expiresAt: string | null; autoRenew: boolean | null; renewal?: string; error?: string | null } | null;
  dnsMove?: { state: string; nameServers: string[]; since?: string | null; activeSince?: string | null } | null;
  /** The zone is the company's here and in use (bought, moved and active, granted) */
  zoneOurs: boolean;
  mail?: MailFacts | null;
  mailStart?: MailStart | null;
  now?: number;
}

const DAY = 86_400_000;
/** Email records here not verified after this long: something at one of
 *  their names may be in the way (planMailRecords leaves those out) */
const MAIL_STUCK_MS = 3600_000;
/** Cloudflare may email the registrant a link: if so, confirm within this many days */
const REGISTRANT_CONFIRM_DAYS = 15;
/** A country ending at Openprovider: what its registry may ask (endingOf
 *  after) is shown this long: .se 14 days to click, .de 30 to answer */
const REGISTRY_ASKS_DAYS = 30;

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const step = (s: ProgressStep): ProgressStep => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as unknown as ProgressStep;

/** The address the steps are about: the website's on the domain itself or
 *  its www, else the first live version's, else the first. */
function mainOf(domain: string, list: AddressFacts[]): AddressFacts | null {
  const top = (a: AddressFacts) => a.hostname === domain || a.hostname === "www." + domain;
  return list.find((a) => a.env === "production" && a.app === "site" && top(a)) ?? list.find((a) => a.env === "production" && top(a)) ?? list.find((a) => a.env === "production") ?? list[0] ?? null;
}

export function pathOf(f: ProgressFacts): ProgressPath {
  const main = mainOf(f.domain, f.addresses);
  const top = !main || main.hostname === f.domain || main.hostname === "www." + f.domain;
  if (top && (f.registration || main?.boughtHere)) return "bought";
  if (top && (f.dnsMove || f.zoneOurs || main?.dnsHere)) return "moved";
  if (main?.env === "preview") return "preview";
  if (!top) return "subdomain";
  return "dns";
}

// ---------- The steps ----------

export function domainProgress(f: ProgressFacts): DomainProgress {
  const now = f.now ?? Date.now();
  const path = pathOf(f);
  const main = mainOf(f.domain, f.addresses);
  const steps: ProgressStep[] = [];

  if (path === "bought") {
    const r = f.registration;
    // Country endings at Openprovider: each registry's own rule, not Cloudflare's email
    const ending = endingOf(f.domain);
    const askedUntil = r?.registeredAt ? Date.parse(r.registeredAt) + (ending ? REGISTRY_ASKS_DAYS : REGISTRANT_CONFIRM_DAYS) * DAY : 0;
    const asks = askedUntil <= now ? undefined : ending ? ending.after : `Cloudflare may email you a link to confirm your address. If you get one, click it by ${day(new Date(askedUntil).toISOString())}, or the domain is suspended. No email? Then usually nothing is needed.`;
    const renews = r?.expiresAt ? `Until ${day(r.expiresAt)}${r.autoRenew === false ? ", auto-renew off" : r.autoRenew ? ", renews by itself" : ""}` : "";
    steps.push(
      step(
        !r || r.state === "registered"
          ? {
              key: "registration",
              name: "Registration",
              state: "done",
              who: "us",
              todo: renews || "Registered here",
              note: asks || (r?.renewal ? `Renewal: ${r.renewal}` : undefined)
            }
          : r.state === "paid" || r.state === "registering"
            ? { key: "registration", name: "Registration", state: "waiting", who: "us", todo: "Being registered (minutes)" }
            : { key: "registration", name: "Registration", state: "problem", who: "us", todo: r.error ? `Not registered: ${r.error}` : `Not registered (${r.state})` }
      )
    );
  } else if (path === "moved") {
    const m = f.dnsMove;
    steps.push(
      step(
        !m || m.state === "active"
          ? { key: "nameservers", name: "Nameservers", state: "done", who: "us", todo: "DNS runs here" }
          : { key: "nameservers", name: "Nameservers", state: "waiting", who: "founder", todo: "At your registrar, replace the nameservers with these two", nameServers: m.nameServers }
      )
    );
  } else {
    steps.push(recordsStep(main, f.zoneOurs, f.domain));
  }

  steps.push(siteStep(path, main, f));

  if (path === "bought" || path === "moved" || path === "dns") steps.push(mailStep(path, f, now));

  const others = f.addresses.filter((a) => a !== main).map((a) => ({ hostname: a.hostname, app: a.app, live: a.live }));
  const timeline = timelineOf(f, main);
  return { ...finish({ domain: f.domain, path, steps: steps.map((s) => timed(s, f, main)), ...(others.length ? { others } : {}) }), checkedAt: new Date(now).toISOString(), ...(timeline.length ? { timeline } : {}) };
}

/** The domain's events with times, from the facts (the last 10) */
function timelineOf(f: ProgressFacts, main: AddressFacts | null): { at: string; text: string }[] {
  const out: { at: string; text: string }[] = [];
  const add = (at: string | null | undefined, text: string) => at && Date.parse(at) && out.push({ at, text });
  add(f.registration?.registeredAt, "registered");
  add(f.dnsMove?.since, "nameserver move started");
  add(f.dnsMove?.activeSince, "nameservers active");
  if (main) {
    add(main.since, `${main.hostname} added, certificate requested`);
    add(main.liveSince, `${main.hostname} live`);
    for (const h of main.hosts ?? []) if (h.hostname !== main.hostname) add(h.since, h.state === "done" ? `${h.hostname} live` : `${h.hostname} added, certificate requested`);
  }
  add(f.mail?.since, "email set up");
  add(f.mail?.verifiedAt, "email verified");
  if (f.mail?.test && f.mail.test.state !== "none") add(f.mail.test.at, `mail test ${f.mail.test.state === "pending" ? "started" : f.mail.test.state}`);
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-10);
}

/** When a step got its state, where the facts say (done: when it was done;
 *  otherwise when it started) */
function timed(s: ProgressStep, f: ProgressFacts, main: AddressFacts | null): ProgressStep {
  const done = s.state === "done";
  const at =
    s.key === "registration" ? (done ? f.registration?.registeredAt : null)
    : s.key === "nameservers" ? (done ? f.dnsMove?.activeSince : f.dnsMove?.since)
    : s.key === "records" || s.key === "site" ? (done ? main?.liveSince : main?.since)
    : s.key === "mail" ? (done ? f.mail?.verifiedAt : f.mail?.since)
    : null;
  return at ? { ...s, since: at } : s;
}

function recordsStep(main: AddressFacts | null, zoneOurs: boolean, domain: string): ProgressStep {
  const name = "DNS records";
  if (!main) return step({ key: "records", name, state: "waiting", who: "founder", todo: "Nothing connected yet: ask your AI to connect it", ask: `Connect ${domain} to my website.` });
  if (main.live) {
    // The founder's DNS: the bare domain (or www) waits for its own record there
    const other = !(main.dnsHere || zoneOurs) ? main.hosts?.find((h) => h.hostname !== main.hostname && h.state !== "done" && h.kind === "dns") : undefined;
    if (other && main.bareRecords?.length) {
      const these = main.bareRecords.length > 1 ? "these records" : "this record";
      // An old record there (parking, the old site): replace it
      const todo = other.state === "problem" ? `${other.hostname}: ${other.todo}; replace it with ${these} at the domain's provider` : `${other.hostname}: add ${these} at the domain's provider`;
      return step({ key: "records", name, state: other.state, who: "founder", todo, records: main.bareRecords, ...(main.bareHowTo ? { note: main.bareHowTo } : {}) });
    }
    return step({ key: "records", name, state: "done", who: main.dnsHere || zoneOurs ? "us" : "founder", todo: "In place" });
  }
  if (main.dnsHere || zoneOurs) {
    return main.hereDone
      ? step({ key: "records", name, state: "done", who: "us", todo: "In place" })
      : step({ key: "records", name, state: "waiting", who: "us", todo: "Your AI adds the record here (setupDomain addRecord)", ask: `Add the DNS record for ${main.hostname}.` });
  }
  if (main.moving) return step({ key: "records", name, state: "waiting", who: "founder", todo: "Moving without downtime: the steps are in the answer (domainSteps)" });
  const rows = main.records ?? [];
  if (main.recordOk || (rows.length && rows.every((r) => r.ok))) return step({ key: "records", name, state: "done", who: "founder", todo: "In place", records: rows.length ? rows : undefined });
  return step({
    key: "records",
    name,
    state: main.problem ? "problem" : "waiting",
    who: "founder",
    todo: main.problem ? main.problem : `Add ${rows.length === 1 ? "this record" : "these records"} at ${main.provider || "your domain's DNS provider"}`,
    records: rows.length ? rows : undefined,
    link: main.connectWithCloudflare
  });
}

function siteStep(path: ProgressPath, main: AddressFacts | null, f: ProgressFacts): ProgressStep {
  const name = path === "preview" ? "Preview" : main && main.app !== "site" ? `App ${main.app}` : "Website";
  if (!main) return step({ key: "site", name, state: "waiting", who: "founder", todo: "Not on a website yet: ask your AI to connect it", ask: `Connect ${f.domain} to my website.` });
  // Done only when every address is live (www and the bare domain both)
  const addresses = main.hosts?.length ? main.hosts : undefined;
  const open = addresses?.find((h) => h.state !== "done");
  if (main.live && !open) return step({ key: "site", name, state: "done", who: "us", todo: "Live", address: `https://${main.hostname}`, addresses });
  // An address waiting for DNS at the founder's provider waits on them; the rest is ours
  const theirs = open?.kind === "dns" && path === "dns" && !main.dnsHere && !f.zoneOurs;
  if (main.live && open) return step({ key: "site", name, state: open.state, who: theirs ? "founder" : "us", todo: open.hostname === main.hostname ? `${open.hostname}: ${open.todo}` : `https://${main.hostname} is live; ${open.hostname}: ${open.todo}`, address: `https://${main.hostname}`, addresses });
  return { ...siteWaiting(path, main, f, name), ...(addresses ? { addresses } : {}) };
}

function siteWaiting(path: ProgressPath, main: AddressFacts, f: ProgressFacts, name: string): ProgressStep {
  const own = main.hosts?.find((h) => h.hostname === main.hostname);
  if (path === "bought") {
    if (main.settling === "stopped" || main.settling === "late") return step({ key: "site", name, state: "problem", who: "us", todo: main.status || "Not live: on our side, email support" });
    return step({ key: "site", name, state: "waiting", who: "us", todo: "Secure connection being made (minutes, sometimes hours)" });
  }
  if (path === "moved" && f.dnsMove && f.dnsMove.state !== "active") return step({ key: "site", name, state: "waiting", who: "founder", todo: "Waits for the nameservers" });
  const recordsDone = main.dnsHere || f.zoneOurs ? !!main.hereDone : !!main.recordOk || (!!main.records?.length && main.records.every((r) => r.ok));
  if (path === "moved" && !recordsDone) return step({ key: "site", name, state: "waiting", who: "us", todo: "Your AI adds the record here (setupDomain addRecord)", ask: `Add the DNS record for ${main.hostname}.` });
  if (!recordsDone) return step({ key: "site", name, state: "waiting", who: "founder", todo: "Waits for the DNS records" });
  if (own && own.state !== "done") return step({ key: "site", name, state: own.state, who: "us", todo: `${own.hostname}: ${own.todo}` });
  return step({ key: "site", name, state: "waiting", who: "us", todo: "Secure connection being made (usually minutes)" });
}

const CERT_FAILED = new Set(["validation_timed_out", "issuance_timed_out", "deployment_timed_out", "expired", "deleted"]);
const hm = (iso: string | null | undefined) => (iso && Date.parse(iso) ? `, started ${new Date(Date.parse(iso)).toISOString().slice(11, 16)} UTC` : "");

/** One address as Cloudflare has it (a custom_domain or domain_alias row):
 *  live, waiting for DNS to point here, its certificate being issued, or
 *  failed with Cloudflare's error. */
export function hostState(h: { hostname: string; status: string | null; ssl_status: string | null; cf_id?: string | null; verified_at?: string | null; verification?: string | null; created_at?: string | null; active_at?: string | null }): AddressState {
  const since = (h.status === "active" && h.ssl_status === "active" ? h.active_at : h.created_at) || undefined;
  const at = since ? { since } : {};
  if (h.status === "active" && h.ssl_status === "active") return { hostname: h.hostname, state: "done", kind: "live", todo: "live", ...at };
  let errors: string[] = [];
  try {
    const v = JSON.parse(h.verification || "{}");
    if (Array.isArray(v?.errors)) errors = v.errors.filter((e: unknown): e is string => typeof e === "string" && !!e);
  } catch {}
  if (h.ssl_status && CERT_FAILED.has(h.ssl_status)) return { hostname: h.hostname, state: "problem", kind: "failed", todo: `certificate failed (${h.ssl_status.replace(/_/g, " ")})${errors[0] ? `: ${errors[0]}` : ""}`, ...at };
  if (h.cf_id && h.status === "active") return { hostname: h.hostname, state: "waiting", kind: "certificate", todo: `certificate being issued (usually 1–5 min)${hm(h.created_at)}`, ...at };
  if (errors[0] && h.cf_id) return { hostname: h.hostname, state: "waiting", kind: "dns", todo: `waiting for DNS to point here: ${errors[0]}`, ...at };
  return { hostname: h.hostname, state: "waiting", kind: "dns", todo: `waiting for DNS to point here${hm(h.created_at)}`, ...at };
}

function mailStep(path: ProgressPath, f: ProgressFacts, now: number): ProgressStep {
  const name = "Email";
  const m = f.mail;
  const setUp = `Set up email on ${f.domain}.`;
  if (m) {
    if (m.status === "verified") {
      // Its records (mail-dns.ts): one we put right keeps the step open, with the one ask;
      // one we don't (the founder's provider, or they removed ours) is advice, the step done
      const fix = m.checks?.find((c) => c.state === "fix" && c.weFix);
      const young = m.checks?.find((c) => c.key === "age" && c.state === "waiting");
      const note = [young?.todo, m.hint].filter(Boolean).join(". ") || undefined;
      const more = { address: m.address, checks: m.checks?.length ? m.checks : undefined, note };
      const works = m.receiving ? `${m.address}: sends and receives` : `${m.address}: sends`;
      if (fix && m.ask) return step({ key: "mail", name, state: "waiting", who: "us", todo: `${works}. ${fix.name}: ${fix.todo}`, ask: m.ask, ...more });
      // Done only when it sends and receives here, and a round trip passed (setupEmail test)
      if (m.receiving) {
        const t = m.test;
        if (t?.state === "passed") return step({ key: "mail", name, state: "done", who: "us", todo: `${works}; test passed`, ...more });
        if (t?.state === "pending") return step({ key: "mail", name, state: "waiting", who: "us", todo: `${works}; the test mails are on their way (about a minute)`, ...more });
        if (t?.state === "failed") return step({ key: "mail", name, state: "problem", who: "us", todo: `Test failed: ${t.why || "see setupEmail test"}`, ask: `Test email on ${f.domain} again.`, ...more });
        return step({ key: "mail", name, state: "waiting", who: "founder", todo: `${works}; not tested yet`, ask: `Test email on ${f.domain}.`, ...more });
      }
      if (m.receivingPlanned) return step({ key: "mail", name, state: "waiting", who: "us", todo: `${works}; receiving starts once its MX record is checked (minutes)`, ...more });
      // Its mail goes elsewhere. No ask yet: no tool moves receiving here (TODO.md)
      return step({ key: "mail", name, state: "waiting", who: "founder", todo: `${works}; mail to it still goes to ${m.mx?.length ? m.mx.slice(0, 2).join(", ") : "the old host"}`, ...more });
    }
    if (m.status === "paused") return step({ key: "mail", name, state: "problem", who: "founder", todo: `Paused: needs ${CARD_GATE} (billing page)` });
    if (m.status === "failed") return step({ key: "mail", name, state: "problem", who: "founder", todo: "Its records never came in (72 hours): set it up again", ask: setUp });
    const rows = m.records.filter((r) => !r.ok);
    const checking = "Records in place: the mail provider is checking (minutes)";
    if (path !== "dns") {
      // Ours: we added what we could; a record left out had something at its name
      const stuck = rows.length && m.since && now - Date.parse(m.since) > MAIL_STUCK_MS;
      if (!stuck) return step({ key: "mail", name, state: "waiting", who: "us", todo: checking });
      return step({
        key: "mail",
        name,
        state: "waiting",
        who: "founder",
        todo: `Not verified yet: something already at ${rows.length === 1 ? "this name" : "these names"} may be in the way. Yours to choose: replace it with ${rows.length === 1 ? "this record" : "these records"}`,
        records: rows,
        ask: `Why isn't email on ${f.domain} verified yet?`
      });
    }
    return step({
      key: "mail",
      name,
      state: "waiting",
      who: "founder",
      todo: rows.length ? `Add ${rows.length === 1 ? "this record" : "these records"} at your DNS provider` : checking,
      records: m.records,
      link: m.connectWithCloudflare
    });
  }
  const s = f.mailStart;
  if (!s) return step({ key: "mail", name, state: "waiting", who: "founder", todo: "Not set up: ask your AI", ask: setUp });
  switch (s.kind) {
    case "ready":
      return step({ key: "mail", name, state: "waiting", who: "founder", todo: "Ready: ask your AI to set it up (hello@ by default)", ask: setUp });
    case "offer":
      return step({ key: "mail", name, state: "waiting", who: "founder", todo: "Ask your AI to set it up, then add its records at your DNS provider", ask: setUp });
    case "mx":
      return step({
        key: "mail",
        name,
        state: "waiting",
        who: "founder",
        todo: `Mail goes to ${s.mx.slice(0, 2).join(", ")}; nothing sends from it here yet`,
        note: "Sending from this domain here too is optional; its mail keeps going where it goes.",
        ask: `Also send email from ${f.domain} here.`
      });
    case "later":
      return step({ key: "mail", name, state: "waiting", who: "founder", todo: `From ${s.at}: ask your AI to set it up (a new domain's first day lands in spam)`, ask: setUp });
    case "wait":
      return step({ key: "mail", name, state: "waiting", who: "us", todo: path === "moved" ? "After the nameservers" : "After the website" });
    case "card":
      return step({ key: "mail", name, state: "waiting", who: "founder", todo: `Needs ${CARD_GATE} (billing page)` });
    case "unavailable":
      return step({ key: "mail", name, state: "problem", who: "us", todo: s.why });
  }
}

function finish(p: Omit<DomainProgress, "waitingOn" | "done">): DomainProgress {
  const open = p.steps.find((s) => s.state !== "done");
  const done = !open;
  // An address of the website: which, and what it waits for
  const host = open?.addresses?.find((h) => h.state !== "done");
  const what = host ? (host.kind === "certificate" ? `certificate for ${host.hostname}` : host.kind === "dns" ? `DNS for ${host.hostname}` : host.hostname) : open?.name.toLowerCase();
  const waitingOn = done ? "All set" : `${open!.state === "problem" ? "Problem" : open!.who === "founder" ? "Waiting on you" : "Waiting on us"}: ${what}`;
  return { ...p, waitingOn, done };
}

/** No own domain: the company's addresses here, nothing to set up. */
export function platformProgress(o: { website: string | null; mail: string }): DomainProgress {
  return finish({
    domain: o.website ? o.website.replace(/^https?:\/\//, "") : "",
    path: "platform",
    steps: [
      o.website
        ? step({ key: "site", name: "Website", state: "done", who: "us", todo: "Live", address: o.website })
        : step({ key: "site", name: "Website", state: "waiting", who: "us", todo: "Not live yet: your AI puts it live (deployApp)" }),
      step({ key: "mail", name: "Email", state: "done", who: "us", todo: `${o.mail}: sends and receives`, address: o.mail })
    ],
    next: "Your own domain, if you want one: buy one here (domainStatus price) or connect one you have (setupDomain connect)"
  });
}

// ---------- Can mail start by itself? ----------

/** For a zone without an email domain of this company: may its mail start
 *  now (ready: only where we add the records ourselves, and only
 *  setupDomain connect starts it), or what waits. The cheap checks first;
 *  nothing here changes anything. */
export async function mailStartOf(
  env: Env,
  o: { companyId: string; ownerId: string | null; domain: string; path: ProgressPath; zoneActive: boolean; registeredAt?: string | null; siteRecordsDone?: boolean; now?: number }
): Promise<MailStart> {
  const now = o.now ?? Date.now();
  if (!env.RESEND_API_KEY) return { kind: "unavailable", why: UNAVAILABLE };
  const ours = o.path === "bought" || o.path === "moved";
  // Ours but the nameservers aren't set yet; the founder's DNS: after the website's records
  if (ours && !o.zoneActive) return { kind: "wait" };
  if (!ours && !o.siteRecordsDone) return { kind: "wait" };
  // Mail elsewhere (Google Workspace, ...): theirs to choose; null (no clear answer): left alone too
  const mx = await mxHosts(o.domain);
  if (mx === null) return { kind: "wait" };
  // A null MX (".": "no mail here") isn't mail elsewhere: sending only
  if (mx.length && !(mx.length === 1 && mx[0] === ".")) return { kind: "mx", mx };
  if (!ours) return { kind: "offer" };
  // A domain bought less than a day ago is on spam lists (NEW_DOMAIN_QUIET_MS):
  // its verified email would land in spam, so mail waits
  if (o.registeredAt && Date.parse(o.registeredAt) + NEW_DOMAIN_QUIET_MS > now) return { kind: "later", at: `${new Date(Date.parse(o.registeredAt) + NEW_DOMAIN_QUIET_MS).toISOString().slice(0, 16).replace("T", " ")} UTC` };
  if (!o.ownerId || !(await companyPassesGate(env, o.companyId, o.ownerId))) return { kind: "card" };
  // Resend's slots: full means nobody's set-up starts (the owner hears it from createMailDomain)
  const use = await resendDomainUse(env).catch(() => null);
  if (use && use.used >= use.limit) return { kind: "unavailable", why: UNAVAILABLE };
  // One domain waiting for its records per founder (mail-domain.ts WAITING_SQL)
  const waiting = await env.DB.prepare(`SELECT m.domain FROM mail_domain m JOIN "company" c ON c.id = m.company_id WHERE c.user_id = ? AND m.status = 'pending' LIMIT 1`)
    .bind(o.ownerId)
    .first<{ domain: string }>()
    .catch(() => null);
  // (Not named: it may be another company's of the same founder)
  if (waiting) return { kind: "unavailable", why: "Another email domain is still waiting for its records: one at a time" };
  // What createMailDomain refuses too: the company's cap, a DPA it needs
  const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = ? AND status != 'failed'`)
    .bind(o.companyId)
    .first<{ n: number }>()
    .catch(() => null);
  if ((n?.n ?? 0) >= mailDomainCap(env)) return { kind: "unavailable", why: `This company has ${n!.n} email domains, the most it can have` };
  const noDpa = await requireDpa(env.DB, o.companyId, "resend").catch(() => null);
  if (noDpa) return { kind: "unavailable", why: noDpa };
  return { kind: "ready" };
}
