// What dailyIdeas knows of the founder's companies, from D1 only: what was
// done (the call log, mcp_call, as short facts of ours: "put site live",
// "read 4 emails", never an argument or a text beyond an app's name), the
// numbers of 7 days and the 7 before, and what was started and not finished.
// For the few companies it shows in full, also what only the company's
// object knows (doFacts): its apps, cards and mail, its latest log entries
// and the names of the documents that look like its context.
import { moneyText } from "../../capabilities/payments/money";
import type { AppLine, DoOverview } from "../../mcp/mcp-apps";
import type { LogEntry } from "../company-log";
import type { Env } from "../types";
import { companyDo } from "../company-region";

const DAY = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString();
export const utcDay = (ms: number) => iso(ms).slice(0, 10);

/** One D1 read for several companies: ?1 is their ids as JSON */
const IDS = `(SELECT value FROM json_each(?1))`;

/** What a failed read gives: no rows, and not the same as none */
const UNREAD: never[] = [];

async function rows<T>(what: string, p: Promise<D1Result<T>>): Promise<T[]> {
  try {
    return (await p).results ?? [];
  } catch (e) {
    console.error("ideas", what, "not read", String((e as Error)?.message || e).slice(0, 160));
    return UNREAD;
  }
}

// ---------- What was done ----------

/** What a group of calls says: n of them (or of their files), in `app` ("" when none) */
type Say = (n: number, app: string) => string;
const times = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("#", String(n)));
/** Tools (and links' uses: "upload") that make one fact together; any other tool makes none */
const FACTS: { tools: string[]; say: Say }[] = [
  { tools: ["rollbackApp"], say: (_, app) => `rolled ${app} back` },
  { tools: ["writeFile", "editFile", "upload", "upload-files", "bashWrite", "commitFolder"], say: (n, app) => times(n, "changed 1 file", "changed # files") + (app ? ` in apps/${app}` : " in the documents") },
  { tools: ["deleteApp"], say: (_, app) => `deleted ${app || "an app"}` },
  { tools: ["readMail"], say: (n) => times(n, "read 1 email", "read # emails") },
  { tools: ["draftReply"], say: (n) => times(n, "drafted 1 reply", "drafted # replies") },
  { tools: ["draftMail"], say: (n) => times(n, "drafted 1 email", "drafted # emails") },
  { tools: ["sendMail"], say: (n) => times(n, "sent 1 email", "sent # emails") },
  { tools: ["draftNewsletter", "sendToList"], say: () => "worked on a newsletter" },
  { tools: ["proposeCard"], say: (n) => times(n, "proposed 1 post or other card", "proposed # posts or other cards") },
  { tools: ["decideCard"], say: (n) => times(n, "decided 1 card", "decided # cards") },
  { tools: ["connectSocial", "inviteSocial", "socialLink"], say: () => "started connecting a social account" },
  { tools: ["socialConnect"], say: () => "connected a social account" },
  { tools: ["setupPayments"], say: () => "worked on setting up payments" },
  { tools: ["stripeWrite"], say: (n) => times(n, "made 1 change at Stripe", "made # changes at Stripe") },
  { tools: ["checkDomain"], say: () => "looked for a domain" },
  { tools: ["setupDomain", "assignDomain"], say: () => "worked on the domain" },
  { tools: ["setupMailDomain"], say: () => "worked on email at the domain" },
  { tools: ["ads", "adCampaign"], say: () => "worked on ads" },
  { tools: ["phoneNumber", "phoneCompliance"], say: () => "worked on a phone number" },
  { tools: ["runAppScript", "importAppData"], say: () => "changed an app's data" },
  { tools: ["shareLinks"], say: () => "made share links" },
  { tools: ["updateCompany"], say: () => "changed the company's details" },
  { tools: ["members"], say: () => "worked on the team" }
];
const TOOLS = [...new Set(["promoteApp", "deployApp", ...FACTS.flatMap((f) => f.tools)])];

export interface Done {
  facts: string[];
  /** Something went live */
  live: boolean;
  /** Apps whose last deploy failed */
  failed: string[];
}

/** What was done in each company from `from` up to `to` (ISO) */
export async function doneIn(db: D1Database, ids: string[], from: string, to: string): Promise<Map<string, Done>> {
  const out = new Map<string, Done>();
  if (!ids.length) return out;
  type Row = { company_id: string; tool: string; live: number; place: string | null; ok: number; n: number; last: string };
  const [calls, sales] = await Promise.all([
    // place: the app the call was about, "" for anything else
    rows<Row>(
      "calls",
      db
        .prepare(
          `SELECT company_id, tool, live, ok, SUM(n) AS n, MAX(at) AS last,
                  CASE WHEN app IS NOT NULL THEN app WHEN path LIKE 'apps/%' THEN substr(path, 6, instr(substr(path, 6) || '/', '/') - 1) ELSE '' END AS place
             FROM (SELECT company_id, at, tool, ok,
                          CASE WHEN json_valid(args) THEN json_extract(args, '$.app') END AS app,
                          CASE WHEN json_valid(args) THEN COALESCE(json_extract(args, '$.path'), json_extract(args, '$.title'), json_extract(args, '$.folder')) END AS path,
                          CASE WHEN tool = 'promoteApp' OR (tool = 'deployApp' AND json_valid(args) AND json_extract(args, '$.goLive') = 1) THEN 1 ELSE 0 END AS live,
                          CASE WHEN tool IN ('upload', 'upload-files') AND json_valid(args) THEN COALESCE(json_extract(args, '$.saved'), 1)
                               WHEN tool = 'draftMail' AND json_valid(args) AND json_extract(args, '$.id') IS NOT NULL THEN 0
                               WHEN tool = 'bashWrite' AND json_valid(args) THEN COALESCE(json_extract(args, '$.files'), 1) ELSE 1 END AS n
                     FROM mcp_call
                    WHERE company_id IN ${IDS} AND at >= ?2 AND at < ?3 AND tool IN (${TOOLS.map((t) => `'${t}'`).join(", ")}))
            GROUP BY company_id, tool, live, ok, place`
        )
        .bind(JSON.stringify(ids), from, to)
        .all<Row>()
    ),
    rows<{ company_id: string; n: number }>(
      "sales",
      db.prepare(`SELECT company_id, COUNT(*) AS n FROM stripe_charge WHERE company_id IN ${IDS} AND mode = 'live' AND captured > 0 AND created_at >= ?2 AND created_at < ?3 GROUP BY company_id`).bind(JSON.stringify(ids), from, to).all()
    )
  ]);
  const appName = (v: unknown) => (/^[a-z0-9][a-z0-9-]{0,39}$/.test(String(v)) ? String(v) : "");
  for (const id of ids) {
    const mine = calls.filter((r) => r.company_id === id).map((r) => ({ ...r, app: appName(r.place), n: Number(r.n) || 0 }));
    const ok = mine.filter((r) => Number(r.ok));
    const deploys = (list: typeof mine, live: boolean) => {
      const apps = new Map<string, number>();
      for (const r of list) if ((r.tool === "deployApp" || r.tool === "promoteApp") && !!Number(r.live) === live) apps.set(r.app || "site", (apps.get(r.app || "site") || 0) + r.n);
      return [...apps];
    };
    const live = deploys(ok, true);
    const facts = [...live.map(([app, n]) => `put ${app} live${n > 1 ? ` ${n} times` : ""}`), ...deploys(ok, false).map(([app, n]) => times(n, `made a preview of ${app}`, `made # previews of ${app}`))];
    for (const f of FACTS) {
      const byApp = new Map<string, number>();
      for (const r of ok) if (f.tools.includes(r.tool)) byApp.set(r.app, (byApp.get(r.app) || 0) + r.n);
      for (const [app, n] of byApp) if (n > 0) facts.push(f.say(n, app || (f.tools[0] === "rollbackApp" ? "site" : "")));
    }
    const sold = Number(sales.find((s) => s.company_id === id)?.n) || 0;
    if (sold) facts.unshift(times(sold, "made 1 sale", "made # sales"));
    const last = (app: string, good: boolean) => mine.filter((r) => r.tool === "deployApp" && (r.app || "site") === app && !!Number(r.ok) === good).reduce((m, r) => (r.last > m ? r.last : m), "");
    const tried = [...new Set(mine.filter((r) => r.tool === "deployApp").map((r) => r.app || "site"))];
    // The same fact once (one tool with and without an app's name)
    out.set(id, { facts: [...new Set(facts)], live: live.length > 0, failed: tried.filter((app) => last(app, false) > last(app, true)) });
  }
  return out;
}

// ---------- The numbers ----------

export interface Money {
  currency: string;
  amount: number;
}
export interface Numbers {
  visitors: number;
  visitorsBefore: number;
  /** Forms sent: every form a visitor posted, log-ins and spam included */
  signups: number;
  signupsBefore: number;
  revenue: Money[];
  revenueBefore: Money[];
  /** Its visitors were counted before these 7 days: without that (new here) a zero is no comparison */
  measuredBefore: boolean;
  /** Read, and next to nothing in the 14 days: under 10 visitors, no forms sent, no revenue */
  quiet: boolean;
}
export const noNumbers = (): Numbers => ({ visitors: 0, visitorsBefore: 0, signups: 0, signupsBefore: 0, revenue: [], revenueBefore: [], measuredBefore: false, quiet: false });
/** Nothing is a zero in the currency of `like`: "$0" next to "$2.99" */
export const moneyLine = (m: Money[], like: Money[] = []): string =>
  m.map((x) => moneyText(x.amount, x.currency)).join(" + ") || (like.length ? moneyText(0, like[0].currency).replace(/\.0+/, "") : "0");

/** Each company's last 7 days (today included) and the 7 before: visitors
 *  and forms sent (signups: every form post, not who signed up) as its analytics count them (company_traffic_day), revenue
 *  as the dashboard does (live charges less refunds and lost disputes) */
export async function numbersOf(db: D1Database, ids: string[], now = Date.now()): Promise<Map<string, Numbers>> {
  const out = new Map(ids.map((id) => [id, noNumbers()]));
  if (!ids.length) return out;
  const week = utcDay(now - 6 * DAY);
  const before = utcDay(now - 13 * DAY);
  const [traffic, revenue] = await Promise.all([
    rows<{ company_id: string; v: number; vb: number; s: number; sb: number; first: string }>(
      "traffic",
      db
        .prepare(
          `SELECT company_id, SUM(CASE WHEN day >= ?2 THEN visitors ELSE 0 END) AS v, SUM(CASE WHEN day >= ?3 AND day < ?2 THEN visitors ELSE 0 END) AS vb,
                  SUM(CASE WHEN day >= ?2 THEN signups ELSE 0 END) AS s, SUM(CASE WHEN day >= ?3 AND day < ?2 THEN signups ELSE 0 END) AS sb, MIN(day) AS first
             FROM company_traffic_day WHERE company_id IN ${IDS} AND day <= ?4 GROUP BY company_id`
        )
        .bind(JSON.stringify(ids), week, before, utcDay(now))
        .all()
    ),
    rows<{ company_id: string; currency: string; now: number; amount: number }>(
      "revenue",
      db
        .prepare(
          `SELECT company_id, lower(currency) AS currency, created_at >= ?2 AS now, SUM(captured - refunded - disputed_lost) AS amount
             FROM stripe_charge WHERE company_id IN ${IDS} AND mode = 'live' AND created_at >= ?3 GROUP BY company_id, 2, 3 ORDER BY amount DESC`
        )
        .bind(JSON.stringify(ids), week, before)
        .all()
    )
  ]);
  for (const t of traffic) {
    const n = out.get(t.company_id);
    if (n) Object.assign(n, { visitors: Number(t.v) || 0, visitorsBefore: Number(t.vb) || 0, signups: Number(t.s) || 0, signupsBefore: Number(t.sb) || 0, measuredBefore: t.first < week });
  }
  for (const r of revenue) if (Number(r.amount) > 0) out.get(r.company_id)?.[Number(r.now) ? "revenue" : "revenueBefore"].push({ currency: r.currency, amount: Number(r.amount) });
  if (traffic !== UNREAD && revenue !== UNREAD) for (const n of out.values()) n.quiet = n.visitors + n.visitorsBefore < 10 && !(n.signups + n.signupsBefore) && !n.revenue.length && !n.revenueBefore.length;
  return out;
}

// ---------- Started and not finished ----------

/** From D1: domains, email and payments on their way */
export async function unfinishedOf(db: D1Database, userId: string, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const j = JSON.stringify(ids);
  const [domains, mail, stripe, owner] = await Promise.all([
    rows<{ company_id: string; hostname: string }>("domains", db.prepare(`SELECT company_id, hostname FROM custom_domain WHERE company_id IN ${IDS} AND active_at IS NULL AND added_by IS NULL ORDER BY hostname`).bind(j).all()),
    rows<{ company_id: string; domain: string }>("mail domains", db.prepare(`SELECT company_id, domain FROM mail_domain WHERE company_id IN ${IDS} AND status != 'verified' ORDER BY domain`).bind(j).all()),
    rows<{ company_id: string; mode: string; on_now: number }>("payments", db.prepare(`SELECT company_id, mode, charges_enabled AS on_now FROM stripe_account WHERE company_id IN ${IDS}`).bind(j).all()),
    rows<{ on_now: number }>("owner payments", db.prepare(`SELECT charges_enabled AS on_now FROM stripe_owner_account WHERE user_id = ?`).bind(userId).all())
  ]);
  const shared = owner.some((o) => Number(o.on_now));
  for (const id of ids) {
    const list = out.get(id)!;
    list.push(...domains.filter((d) => d.company_id === id).map((d) => `the domain ${d.hostname} isn't connected yet`));
    list.push(...mail.filter((d) => d.company_id === id).map((d) => `email at ${d.domain} isn't set up yet`));
    const live = stripe.find((s) => s.company_id === id && s.mode === "live");
    if (live && !Number(live.on_now)) list.push("live payments were started and not finished");
    else if (!live && !shared) list.push(stripe.some((s) => s.company_id === id) ? "payments work in test mode only" : "payments aren't set up");
  }
  return out;
}

/** Apps shown with their own visitors, per company */
const APPS_SHOWN = 10;

/** What only the company's object knows. Null when it doesn't answer in time */
export async function doFacts(
  env: Pick<Env, "COMPANY_DO" | "DB">,
  company: { id: string; name: string; slug: string },
  origin: string,
  ms = 8000
): Promise<{ site: string; quiet: string[]; apps: Record<string, string>; unfinished: string[]; waits: string[]; log: LogEntry[]; contextDocs: string[]; messages: NonNullable<DoOverview["messages"]> } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stub = companyDo(env, company.id) as unknown as { mcpAppData(c: { id: string; name: string; slug: string }, what: "overview", origin: string): Promise<DoOverview> };
    const o = await Promise.race([stub.mcpAppData({ id: company.id, name: company.name, slug: company.slug }, "overview", origin), new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]);
    if (!o) return null;
    const site = o.apps.find((a) => a.main);
    // Turned off by the founder (or moving here): no outage, and nothing of
    // it is unfinished. Turned off by us: the founder has to know
    const quiet = (a: AppLine) => a.state === "off" && (a.offBy === "founder" || a.offBy === "move");
    const offWords = (a: AppLine) => (a.offBy === "founder" ? "turned off by the founder, on purpose" : a.offBy === "move" ? "moving here from another company" : "turned off by us, not by the founder");
    // Nothing before can also be "not measured yet": then it isn't said
    const seen = (a: AppLine) => (a.visitors === null || a.visitors === undefined ? "" : `, ${times(a.visitors, "1 visitor", "# visitors")} in 7 days${a.visitorsBefore ? `, ${a.visitorsBefore} in the 7 before` : ""}`);
    const own = o.apps.filter((a) => a.state === "live" || a.state === "off").sort((x, y) => Number(y.main) - Number(x.main) || (y.visitors ?? 0) - (x.visitors ?? 0));
    const unfinished = o.apps.flatMap((a) =>
      quiet(a)
        ? []
        : [
            ...(a.state === "off" ? [`${a.name} was turned off by us: the founder asks support why`] : a.state === "preview" ? [`${a.name} has a preview that never went live`] : a.previewNewer ? [`${a.name} has a newer preview that isn't live`] : []),
            ...(a.errors ? [`${a.name} fails: ${times(a.errors, "1 error", "# errors")} for visitors in 7 days`] : [])
          ]
    );
    return {
      site: site?.state === "live" ? `live${site.address ? `: ${site.address}` : ""}` : site?.state === "preview" ? "a preview only" : site?.state === "off" ? offWords(site) : "none yet",
      quiet: o.apps.filter(quiet).map((a) => a.name),
      // Each app's own visitors (the company's numbers are all its apps together), the busiest
      apps: {
        ...Object.fromEntries(own.slice(0, APPS_SHOWN).map((a) => [a.name, (a.state === "off" ? offWords(a) : "live") + seen(a)])),
        ...(own.length > APPS_SHOWN ? { more: `${own.length - APPS_SHOWN} quieter ones: listApps` } : {})
      },
      unfinished,
      waits: [...(o.mailWaiting ? [times(o.mailWaiting, "1 email waits for a reply", "# emails wait for a reply")] : []), ...(o.cards ? [times(o.cards, "1 card waits for the founder", "# cards wait for the founder")] : [])],
      // What the founder, the team and routines meant and did (company-log.ts)
      log: o.log ?? [],
      contextDocs: o.contextDocs ?? [],
      // What the messages to people the founder knows brought (founder-step.ts dms)
      messages: o.messages ?? {}
    };
  } catch (e) {
    console.error("ideas company not read", String((e as Error)?.message || e).slice(0, 160));
    return null;
  } finally {
    clearTimeout(timer);
  }
}
