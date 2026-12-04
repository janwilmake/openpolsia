// The AI's bash for one company run (justBash in llm-operator.ts): the
// sandbox with the company documents (bash-sandbox.ts) and its curl, wired
// to the real world through the guard (net-guard.ts):
//
//   https://openpolsia.com/api/images/transform   in-process, this company
//   https://openpolsia.com/api/files/...          in-process, this company's
//                                                  files (files.ts)
//   https://stripe.openpolsia.com/v1/...          in-process, Stripe's API for
//                                                  this company (stripe-proxy.ts);
//                                                  $STRIPE_KEY is a test key
//                                                  sent only there; with live
//                                                  payments on, $STRIPE_LIVE_KEY
//                                                  (money-moving calls wait for
//                                                  the founder, stripe-tools.ts)
//   the company's own apps (<slug>.openpolsia.app, <app>--<slug>...,
//     previews with their token, its own domains)  in-process, not counted
//     as visits
//   other companies' apps (their openpolsia.app addresses and domains)
//                                                  as for any visitor
//   other openpolsia.com and openpolsia.app addresses   blocked
//   everything else                                the public internet, if
//                                                  the guard allows it
//
// Every request is counted against the company's daily cap and logged in
// the company DO (bash_net_log, the last NET_LOG_KEEP; admins see them in
// /admin/api/company/:id as netLog): method, host, path without query,
// status, bytes. Never the query, a header or a body.

import type { Env } from "./types";
import { BinaryStrings, ResponseOrigins, bashClientIp, forAppRequest, BASH_DAILY_REQUESTS, createGuardedFetch, makePlaceholder, hostBlockReason, resolveDoh, type NetLogEntry, type Route, type SecretRef } from "./net-guard";
import { DocsSandbox, type DocStore, type FolderLimit, type SavedFile } from "./bash-sandbox";
import { secretNames, secretsVersion, secretValues, maskValues, recordSecretUse } from "./secrets";
import { reserveDailyLimit } from "./caps";
import { handleImageTransform, IMAGE_TRANSFORM_PATH } from "./image-transform";
import { handleFilesApi, FILES_API_PATH, trashedFileName } from "./files";
import { addTrash, type Trashed } from "./trash";
import { forwardToApp } from "./app-edge";
import { parseAppHost, resolveAppHost, MAIN_APP, MAX_APP_BYTES_PAID, MAX_APP_FILES, MAX_MAIN_APP_BYTES, MAX_MAIN_APP_FILES, type AppTarget, type CompanyApps } from "./apps";
import { getDomainByHostname, isServable, targetOf } from "./domains";
import { activeOwnDomains, ownDomainRedirect, sentToOwnDomain } from "./app-address";
import { PLATFORM_DOMAIN, onSitesDomain, siteLabel } from "./hosts";
import { isValidSlug } from "./slugs";
import { STRIPE_API_HOST } from "./stripe-connect";
import { AI_HOLDER, AI_LIVE_HOLDER } from "./stripe-apps";
import { aiStripeHandler } from "./stripe-tools";

export const NET_LOG_KEEP = 500;

export const NET_LOG_TABLE_SQL = `CREATE TABLE IF NOT EXISTS bash_net_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  method TEXT NOT NULL,
  host TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL
)`;

export function logNetRequest(sql: any, companyId: string, e: NetLogEntry) {
  try {
    sql.exec(
      "INSERT INTO bash_net_log (at, method, host, path, status, bytes_out, bytes_in, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      new Date().toISOString(),
      e.method,
      e.host.slice(0, 253),
      e.path.slice(0, 200),
      String(e.status),
      e.bytesOut,
      e.bytesIn,
      e.kind
    );
    sql.exec("DELETE FROM bash_net_log WHERE id <= (SELECT MAX(id) FROM bash_net_log) - ?", NET_LOG_KEEP);
  } catch (err) {
    console.error("bash net log failed", String(err).slice(0, 200));
  }
  console.log(JSON.stringify({ bash_fetch: e.host, method: e.method, path: e.path, status: e.status, bytes_in: e.bytesIn, bytes_out: e.bytesOut, kind: e.kind, company: companyId }));
}

export function recentNetLog(sql: any, limit = 100): Record<string, unknown>[] {
  try {
    return [...sql.exec("SELECT at, method, host, path, status, bytes_out, bytes_in, kind FROM bash_net_log ORDER BY id DESC LIMIT ?", limit)];
  } catch {
    return [];
  }
}

/** A revision per document, counted up by SQLite on every insert and
 *  update (whoever writes: a tool, another run, the dashboard), so bash sees
 *  changes without measuring or hashing documents. Created in ensureInit. */
export const DOC_REV_SQL = `
  CREATE TABLE IF NOT EXISTS document_rev (id TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER IF NOT EXISTS document_rev_insert AFTER INSERT ON document BEGIN
    INSERT OR REPLACE INTO document_rev (id, rev) VALUES (NEW.id, COALESCE((SELECT rev FROM document_rev WHERE id = NEW.id), 0) + 1);
  END;
  CREATE TRIGGER IF NOT EXISTS document_rev_update AFTER UPDATE ON document BEGIN
    INSERT OR REPLACE INTO document_rev (id, rev) VALUES (NEW.id, COALESCE((SELECT rev FROM document_rev WHERE id = NEW.id), 0) + 1);
  END;
  CREATE TRIGGER IF NOT EXISTS document_rev_delete AFTER DELETE ON document BEGIN
    DELETE FROM document_rev WHERE id = OLD.id;
  END;
  CREATE TABLE IF NOT EXISTS document_source (id TEXT PRIMARY KEY, host TEXT NOT NULL, saved_at TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS document_source_update AFTER UPDATE ON document BEGIN
    DELETE FROM document_source WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS document_source_delete AFTER DELETE ON document BEGIN
    DELETE FROM document_source WHERE id = OLD.id;
  END;
`;

/** The source of a document an outside agent wrote or uploaded (MCP): the
 *  company AI reads it between untrusted markers, like a download. */
export const MCP_DOC_SOURCE = "mcp";

/** Mark documents as written by an outside agent (after the write: any
 *  other write clears the mark, see the trigger). */
export function markMcpDocuments(sql: any, ids: string[]) {
  for (const id of ids) {
    try {
      sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, MCP_DOC_SOURCE, new Date().toISOString());
    } catch (e) {
      console.error("document source failed", String(e).slice(0, 200));
    }
  }
}

/** Where a document came from when bash saved it from a curl answer (or in
 *  a run that downloaded data): untrusted content, wrapped in UNTRUSTED
 *  markers when the AI reads it later. Any later write by anything else
 *  clears it (trigger); bash records it again after its own write. */
export function documentSource(sql: any, id: string): string | null {
  try {
    const r = [...sql.exec("SELECT host FROM document_source WHERE id = ?", id)][0] as any;
    return r ? String(r.host) : null;
  } catch {
    return null;
  }
}

export function recordDocumentSources(sql: any, files: { id: string; from?: string }[], runDownloaded: boolean) {
  for (const f of files) {
    // A file built from downloads in this run (e.g. curl | jq > file) counts too
    const host = f.from || (runDownloaded ? "a bash run that downloaded data with curl" : null);
    if (!host) continue;
    try {
      sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", f.id, host.slice(0, 253), new Date().toISOString());
    } catch (e) {
      console.error("document source failed", String(e).slice(0, 200));
    }
  }
}

/** The company documents for the sandbox. */
export function sqlDocStore(sql: any): DocStore {
  return {
    list: () =>
      ([...sql.exec(
        "SELECT d.id, d.title, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id ORDER BY d.created_at DESC, d.rowid DESC"
      )] as any[]).map((r) => ({ id: String(r.id), title: String(r.title), rev: Number(r.rev) || 0 })),
    rev: (id) => {
      const r = [...sql.exec("SELECT COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", id)][0] as any;
      return r ? Number(r.rev) || 0 : null;
    },
    content: (id) => {
      const r = [...sql.exec("SELECT content FROM document WHERE id = ?", id)][0] as any;
      return r ? String(r.content) : null;
    },
    source: (id) => documentSource(sql, id),
    // Only when saving into an app folder: its documents' stored sizes
    folderSizes: (folder) => {
      const prefix = folder + "/";
      const out = new Map<string, number>();
      for (const r of [...sql.exec(
        "SELECT title, length(CAST(content AS BLOB)) AS bytes FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC, rowid DESC",
        prefix.length,
        prefix
      )] as any[]) {
        if (!out.has(String(r.title))) out.set(String(r.title), Number(r.bytes) || 0);
      }
      return out;
    },
    create: (title, content) => {
      const id = crypto.randomUUID();
      sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, title, content, new Date().toISOString());
      return id;
    },
    update: (id, content) => {
      sql.exec("UPDATE document SET content = ? WHERE id = ?", content, id);
    }
  };
}

/** App folders keep the limits deployApp checks (apps.ts; the larger,
 *  paid size here: deployApp holds a free company to its own). */
export const appFolderLimit: FolderLimit = (title) => {
  const m = title.match(/^apps\/([a-z0-9-]{2,30})\//);
  if (!m || m[1].includes("--")) return null;
  const main = m[1] === MAIN_APP;
  return { folder: `apps/${m[1]}`, maxFiles: main ? MAX_MAIN_APP_FILES : MAX_APP_FILES, maxBytes: main ? MAX_MAIN_APP_BYTES : MAX_APP_BYTES_PAID };
};

/** Which company app an openpolsia.app host serves (as the worker decides
 *  it for visitors, see resolveCompanyHost in worker.ts), a redirect, or null. */
async function platformTarget(env: Env, url: URL): Promise<AppTarget | Response | null> {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!onSitesDomain(host)) return null;
  const appHost = parseAppHost(host);
  if (appHost) return resolveAppHost(new Request(url.href), env, appHost);
  const sub = siteLabel(host);
  if (sub && isValidSlug(sub) && sub !== "www") {
    const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE slug = ?`).bind(sub).first<{ id: string; slug: string }>();
    if (!company) return new Response("Company not found", { status: 404 });
    const ownHost = (await activeOwnDomains(env.DB, company.id))[MAIN_APP]?.production;
    return { companyId: company.id, slug: company.slug, app: MAIN_APP, env: "production", via: "subdomain", ...(ownHost ? { ownHost } : {}) };
  }
  return null;
}

export interface CompanyBashOptions {
  sql: any;
  env: Env;
  companyId: string;
  tier: "free" | "paid";
  apps?: CompanyApps;
  onSaved?: (files: SavedFile[]) => void;
  /** Company files changed through the files API (the dashboard refreshes) */
  onFilesChanged?: () => void;
  /** The company slug now (cards for live payments the founder approves) */
  slug?: () => string;
  /** A card was added (the dashboard refreshes) */
  onCard?: () => void;
  /** A file went to the trash (DELETE on the files API, trash.ts) */
  onTrashed?: (t: Trashed) => void;
  /** Why this run may not delete another file now (its budget), or null */
  trashAllowed?: () => string | null;
}

export interface CompanyBash {
  sandbox: DocsSandbox;
  secrets: SecretRef[];
  /** Answers with a body in this run so far (their text is untrusted) */
  responsesSoFar: () => number;
}

export function createCompanyBash(o: CompanyBashOptions): CompanyBash {
  const { sql, env, companyId, tier, apps } = o;
  const binary = new BinaryStrings();
  const origins = new ResponseOrigins();
  const suffix = [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const secrets: SecretRef[] = secretNames(sql).map((name) => ({ name, placeholder: makePlaceholder(name, suffix) }));
  // $STRIPE_KEY: OpenPolsia's test key for this company, pinned to
  // stripe.openpolsia.com and made on first use (stripe-apps.ts). A company
  // secret of that name (added before) stays the founder's.
  const stripe = apps?.stripe?.available() && !secrets.some((s) => s.name === "STRIPE_KEY") ? apps.stripe : null;
  if (stripe) secrets.push({ name: "STRIPE_KEY", placeholder: makePlaceholder("STRIPE_KEY", suffix), onlyRoute: "stripe", onlyHost: `https://${STRIPE_API_HOST}` });
  // $STRIPE_LIVE_KEY: made once the founder has a live account
  const live = !!stripe;
  if (live) secrets.push({ name: "STRIPE_LIVE_KEY", placeholder: makePlaceholder("STRIPE_LIVE_KEY", suffix), onlyRoute: "stripe", onlyHost: `https://${STRIPE_API_HOST}` });
  const pinnedNames = [...(stripe ? ["STRIPE_KEY"] : []), ...(live ? ["STRIPE_LIVE_KEY"] : [])];
  // Not secret: where $STRIPE_KEY works
  const plainEnv: Record<string, string> = stripe ? { STRIPE_API_HOST } : {};
  const stripeKeyValue = async (): Promise<Record<string, string>> => {
    const key = stripe ? await stripe.aiKey(false) : null;
    const liveKey = live ? await stripe!.aiLiveKey(false) : null;
    return { ...(key ? { STRIPE_KEY: key } : {}), ...(liveKey ? { STRIPE_LIVE_KEY: liveKey } : {}) };
  };
  const dns = new Map<string, Promise<string[]>>();
  const limit = BASH_DAILY_REQUESTS[tier];
  const clientIp = bashClientIp(companyId);

  const ownApp = (target: AppTarget): Route => {
    if (!apps) return { kind: "blocked", reason: "the company's apps aren't reachable here" };
    return { kind: "internal", label: "own_app", handle: async (req) => apps.serveForCompany(target, forAppRequest(req, await clientIp)) };
  };
  const toTarget = (target: AppTarget): Route =>
    target.companyId === companyId
      ? ownApp(target)
      : { kind: "internal", label: "other_app", handle: async (req) => forwardToApp(forAppRequest(req, await clientIp), env, target) };

  const route = async (u: URL): Promise<Route> => {
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    // OpenPolsia's Stripe API: only this company's keys work here
    if (host === STRIPE_API_HOST) {
      return { kind: "internal", label: "stripe", handle: aiStripeHandler({ env, companyId, sql, slug: o.slug || (() => ""), onCard: o.onCard }) };
    }
    if (host === PLATFORM_DOMAIN || host === "www." + PLATFORM_DOMAIN) {
      if (u.pathname === IMAGE_TRANSFORM_PATH) {
        return { kind: "internal", label: "images", handle: (req) => handleImageTransform(env, { companyId, tier, source: "bash" }, req) };
      }
      if (u.pathname === FILES_API_PATH || u.pathname.startsWith(FILES_API_PATH + "/")) {
        return {
          kind: "internal",
          label: "files",
          handle: (req) =>
            handleFilesApi(
              env,
              {
                companyId,
                tier,
                hasApp: (name) => !!apps?.hasApp(name),
                onChange: o.onFilesChanged,
                // A DELETE keeps the file in the trash (files.ts, trash.ts)
                trashAllowed: o.trashAllowed,
                trash: (f) => {
                  const item = addTrash(sql, {
                    id: f.id,
                    kind: "file",
                    name: trashedFileName(f),
                    data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType }
                  });
                  o.onTrashed?.(item);
                  return item;
                }
              },
              req
            )
        };
      }
      return { kind: "blocked", reason: `OpenPolsia's own pages and APIs aren't reachable from bash (except ${IMAGE_TRANSFORM_PATH} and ${FILES_API_PATH}/)` };
    }
    // Company hosts (openpolsia.app); openpolsia.com hosts other than the
    // APIs above are blocked by the guard (hostBlockReason)
    if (onSitesDomain(host)) {
      const t = await platformTarget(env, u);
      if (!t) return { kind: "blocked", reason: "this OpenPolsia address isn't reachable from bash" };
      if (t instanceof Response) return { kind: "internal", label: "openpolsia", handle: async () => t };
      // Its live app is on an active own domain: what visitors get (a GET is
      // sent there, curl -L follows it to the own domain, answered below;
      // other methods are answered here)
      const route = toTarget(t);
      if (t.ownHost && t.env === "production" && route.kind === "internal") {
        const ownHost = t.ownHost;
        const serve = route.handle;
        return { kind: "internal", label: route.label, handle: async (req) => (sentToOwnDomain(req) ? ownDomainRedirect(req, ownHost, "production") : serve(req)) };
      }
      return route;
    }
    // A company's own domain (Cloudflare for SaaS): answered like the
    // worker answers it, not through a round trip to our own zone
    if (!hostBlockReason(host)) {
      const d = await getDomainByHostname(env, host);
      if (d && isServable(d)) {
        const t = targetOf(d);
        const company = await env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(d.company_id).first<{ slug: string }>();
        if (company) return toTarget({ companyId: d.company_id, slug: company.slug, app: t.app, env: t.env, via: "custom-domain" });
      }
    }
    return { kind: "public" };
  };

  let responses = 0;
  const guard = createGuardedFetch({
    route,
    publicFetch: (req) => fetch(req),
    resolve: (host) => {
      let p = dns.get(host);
      if (!p) {
        p = resolveDoh(host);
        dns.set(host, p);
        p.catch(() => dns.delete(host));
      }
      return p;
    },
    reserve: () => reserveDailyLimit(env.DB, `bash_fetch:${companyId}`, limit),
    dailyLimit: limit,
    log: (e) => logNetRequest(sql, companyId, e),
    secrets,
    // Cheap, once per curl call: a deleted, added or replaced secret is
    // noticed within the run
    // (and $STRIPE_KEY once it is made)
    secretState: () => ({
      version: secretsVersion(sql) + (stripe ? "|" + stripe.tag(AI_HOLDER) + "|" + stripe.tag(AI_LIVE_HOLDER) : ""),
      names: [...secretNames(sql), ...pinnedNames]
    }),
    secretValues: async () => ({ ...(await secretValues(sql, env.BETTER_AUTH_SECRET, companyId)), ...(await stripeKeyValue()) }),
    // Replaced or deleted values (last 30 days) are masked too, and every
    // payment key of the company (an app may echo its own)
    maskValues: async () => ({ ...(apps?.stripe ? await apps.stripe.maskValues() : {}), ...(await maskValues(sql, env.BETTER_AUTH_SECRET, companyId)) }),
    // Where each secret went (host only), for the Secrets card
    onSecretUse: (names, host) => recordSecretUse(sql, names, host),
    // $STRIPE_KEY: the company's test account and the AI's key, on first use
    preparePinned: async (names) => {
      if (!stripe) return;
      if (names.includes("STRIPE_KEY")) await stripe.aiKey(true);
      if (names.includes("STRIPE_LIVE_KEY") && !(await stripe.aiLiveKey(true))) {
        throw new Error("live payments aren't set up for this company yet: the founder verifies with Stripe first (setupPayments)");
      }
    },
    binary,
    origins
  });

  const sandbox = new DocsSandbox({
    store: sqlDocStore(sql),
    fetch: guard.fetch,
    beginCommand: guard.beginCommand,
    mask: guard.mask,
    requestCount: guard.requestsThisCommand,
    responseCount: () => {
      const n = guard.responsesThisCommand();
      responses += n;
      return n;
    },
    env: { ...plainEnv, ...Object.fromEntries(secrets.map((s) => [s.name, s.placeholder])) },
    commandEnv: () => {
      // A secret added during the run gets its placeholder now (the same
      // array is the guard's list, so it is filled in too)
      try {
        for (const name of secretNames(sql)) if (!secrets.some((s) => s.name === name)) secrets.push({ name, placeholder: makePlaceholder(name, suffix) });
      } catch {}
      return { ...plainEnv, ...Object.fromEntries(secrets.map((s) => [s.name, s.placeholder])) };
    },
    binary,
    origins,
    folderLimit: appFolderLimit,
    onSaved: (files) => {
      // The write cleared any earlier source (trigger); record this one
      recordDocumentSources(sql, files, responses > 0);
      o.onSaved?.(files);
    }
  });
  return { sandbox, secrets, responsesSoFar: () => responses };
}

