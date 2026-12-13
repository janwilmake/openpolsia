// The founder's domains over MCP: one account tool, domains, for the
// domains bought or imported here (domain-sales.ts, domain-admin.ts), across
// every company the founder owns (domain-manage.ts). Owner only: the money
// (renewals on their card) and the registration are the owner's.
// Buying stays checkDomain (with a name) and the founder's click on the
// page; connecting an app stays setupDomain / removeDomain.
import { DNS_CHANGES_PER_DAY, reserveDailyLimit } from "../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../platform/paid-limits";
import type { Env } from "../platform/types";
import type { McpCallAnswer, McpToolDef } from "./mcp-tools";
import type { McpState } from "./mcp-account";
import { addRecord, dnsOf, nextRenewalPriceCents, removeRecord, requestTransferOut, updateRecord, DOMAIN_SALES, type DnsRow } from "../capabilities/domains/domain-sales";
import { domainsPageUrl, listOwnerDomains, ownedDnsZone, ownedReg, ownerDnsZones, setDomainAutoRenew } from "../capabilities/domains/domain-manage";
import { runMoveTool } from "./mcp-move";
import { registrarConfigured } from "../capabilities/domains/registrar";
import { wrapUntrusted } from "../platform/cards";

const ACTIONS = ["list", "dns", "addRecord", "updateRecord", "deleteRecord", "autoRenew", "move", "transferOut"] as const;

export const DOMAINS_TOOL: McpToolDef = {
  name: "domains",
  description:
    `The domains bought (or moved) here, in every company the founder owns.\n` +
    `[list] Every domain bought (or moved) here, in every company the founder owns: its company, end date, auto-renew, the renewal price a year (Cloudflare's price + 10%), the app addresses on it. company null: that company was deleted, the domain ends on its date (it can still be transferred out).\n` +
    `[dns] The DNS records of a domain bought or moved here, with ids. Records the platform needs (an app's address, the company's email: DKIM, SPF, MX) are marked neededFor.\n` +
    `[addRecord] type A, AAAA, CNAME, TXT, MX, SRV or CAA; name: @ or a label; content (SRV: "priority weight port target"; CAA: 'flags tag "value"'); priority for MX; proxied.\n` +
    `[updateRecord] The fields to change; not SRV or CAA: delete and add again.\n` +
    `[deleteRecord] One record, by its id.\n` +
    `[records] The records are those of a domain bought here or whose DNS moved here (domainStatus records has them with ids, list says which: dnsHere); elsewhere the founder changes them at their provider. The ones the platform needs (neededFor) are never changed or deleted here. Records only on the founder's word. To buy a domain: buyDomain.\n` +
    `[autoRenew] on false: the founder cancels; the domain ends on its date and isn't renewed (website and email on it stop). on true needs a card saved for renewals (else the answer has the page where the founder adds one) and time before the charge (35 days before the end). Only on the founder's word.\n` +
    `[transferOut] To another registrar: the auth code is emailed within 5 days (not in the first 60 days). Only on the founder's word, and only for a domain bought or moved here (not one whose DNS alone moved here).\n` +
    `[move] To another company of the founder's (company; app: the app there), as the move tool does with kind "domain".`,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS], description: "Default list" },
      domain: { type: "string", description: "e.g. example.com" },
      id: { type: "string", description: "updateRecord, deleteRecord: the record's id (dns)" },
      type: { type: "string", enum: ["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "CAA"] },
      name: { type: "string", description: '"@" (the domain itself), a label (www), or the full name' },
      content: { type: "string", description: "The value: an address, a host name or the text" },
      priority: { type: "integer", minimum: 0, maximum: 65535, description: "MX only (default 10)" },
      proxied: { type: "boolean", description: "A, AAAA, CNAME: through Cloudflare's proxy (default off)" },
      on: { type: "boolean", description: "autoRenew: true on, false off" },
      company: { type: "string", description: "Slug or id" },
      app: { type: "string", description: "move: the app there that its addresses serve (site is the website)" }
    },
    additionalProperties: false
  }
};

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string, extra: Record<string, unknown> = {}) => answer({ error, ...extra }, true);
const result = (r: { ok: boolean; error?: string; [k: string]: unknown }) => {
  const { ok, ...rest } = r;
  return answer(rest, !ok);
};

export async function runDomainsTool(env: Env, state: McpState, args: Record<string, any>): Promise<McpCallAnswer> {
  const a: Record<string, any> = { ...args, action: args.action ?? "list" };
  const userId = state.grant.user_id;
  if (!ACTIONS.includes(a.action)) return fail(`action: ${ACTIONS.map((x) => `"${x}"`).join(", ")}`);
  if (!registrarConfigured(env)) return answer({ domains: [], note: "No domains are bought or moved here yet. checkDomain with a name checks one to buy." });
  if (a.action === "list") {
    const list = await listOwnerDomains(env, userId, state.origin);
    const dnsHere = await ownerDnsZones(env.DB, userId);
    return answer({
      domains: list,
      ...(dnsHere.length ? { dnsHere, dnsHereNote: "Registered elsewhere, DNS here (Use Firmkit DNS): dns, addRecord, updateRecord and deleteRecord work on them." } : {}),
      ...(list.length ? {} : { note: "No domains bought or moved here in the founder's companies. checkDomain with a name checks one to buy; a domain at another provider is connected with setupDomain." })
    });
  }
  if (typeof a.domain !== "string" || !a.domain.trim()) return fail("domain: e.g. example.com (list shows them)");
  const found = await ownedReg(env.DB, userId, a.domain);
  const dnsOnly = found ? null : await ownedDnsZone(env.DB, userId, a.domain);
  if (!found && !dnsOnly) return fail(`${String(a.domain).slice(0, 100)} isn't a domain bought or moved here in a company the founder owns (list shows them).`);
  if (dnsOnly) {
    // Registered elsewhere: only its DNS records are managed here
    if (!["dns", "addRecord", "updateRecord", "deleteRecord"].includes(a.action)) return fail(`${dnsOnly.row.domain} is registered elsewhere; only its DNS is here (dns, addRecord, updateRecord, deleteRecord). Renewals and transfers are at its registrar.`);
    return dnsActions(env, a, dnsOnly.row, dnsOnly.company);
  }
  const { row, company } = found!;
  const page = domainsPageUrl(state.origin, company.id);
  if (!company.slug && a.action !== "dns" && a.action !== "transferOut") return fail(`${row.domain}'s company was deleted: it ends on ${String(row.expires_at || "").slice(0, 10) || "its date"} and isn't renewed. transferOut takes it to another registrar.`);

  switch (a.action) {
    case "dns":
    case "addRecord":
    case "updateRecord":
    case "deleteRecord":
      return dnsActions(env, a, row, company);
    case "autoRenew": {
      if (typeof a.on !== "boolean") return fail("on: true (renew every year) or false (cancel: it ends on its date)");
      const r = await setDomainAutoRenew(env, row, a.on, state.origin);
      return result(r.ok ? { ...r, renewalPerYearUsd: nextRenewalPriceCents(row) / 100 } : { ...r, page: r.page ?? page });
    }
    case "move": {
      // The move tool's domain kind (mcp-move.ts), from the domain's company
      if (typeof a.company !== "string" || !a.company) return fail("company: the company it goes to (slug or id; listCompanies)");
      return runMoveTool(env, state, { kind: "domain", name: row.domain, from: company.id, to: a.company, ...(typeof a.app === "string" && a.app ? { app: a.app } : {}) });
    }
    case "transferOut": {
      const u = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>();
      const r = await requestTransferOut(env, { companyId: company.id, domain: row.domain, userEmail: String(u?.email || "") });
      return r.ok ? answer({ requested: true, domain: row.domain, note: `The authorization code is emailed to the registrant within ${DOMAIN_SALES.transferDays} days; then the founder starts the transfer at the new registrar.` }) : fail(r.error);
    }
  }
  return fail("Unknown action.");
}

/** dns, addRecord, updateRecord, deleteRecord: a domain bought here or a
 *  zone moved here (Use Firmkit DNS), the founder's own either way */
async function dnsActions(env: Env, a: Record<string, any>, row: DnsRow, company: { id: string; slug: string | null }): Promise<McpCallAnswer> {
  switch (a.action) {
    case "dns": {
      const d = await dnsOf(env, row);
      if ("error" in d) return fail(d.error);
      return answer({
        domain: row.domain,
        company: company.slug,
        // Values can be anyone's text (TXT): marked as data
        records: wrapUntrusted(
          `DNS records of ${row.domain}`,
          d.records.map((r) => `${r.id} ${r.type} ${r.name} ${r.content}${r.type === "MX" && r.priority !== undefined ? ` priority ${r.priority}` : ""}${r.proxied ? " proxied" : ""}${r.neededFor ? ` [needed: ${r.neededFor}]` : ""}`).join("\n") || "(none)"
        ),
        note: "Each line: id, type, name, value. Records marked needed stay as they are."
      });
    }
    default: {
      if (a.action !== "addRecord" && (typeof a.id !== "string" || !a.id)) return fail("id: the record's id (dns lists them)");
      const paid = await isPaidCompany(env.DB, company.id);
      if (!(await reserveDailyLimit(env.DB, `domain_dns:${company.id}`, paidCeiling(DNS_CHANGES_PER_DAY, paid)))) return fail(`Limit: ${paidCeiling(DNS_CHANGES_PER_DAY, paid)} DNS changes a day per company.${paid ? "" : payLifts(null, false, true)}`);
      const f = { type: a.type, name: a.name, content: a.content, priority: a.priority, proxied: a.proxied };
      if (a.action === "addRecord") {
        const r = await addRecord(env, row, f);
        return r.ok ? answer({ added: true, domain: row.domain, id: r.id ?? null, note: "Live within minutes (DNS caches can take up to the TTL)." }) : fail(r.error);
      }
      if (a.action === "updateRecord") {
        const given = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));
        if (!Object.keys(given).length) return fail("Give the fields to change: type, name, content, priority or proxied.");
        const r = await updateRecord(env, row, a.id, given);
        return r.ok ? answer({ updated: true, domain: row.domain, id: a.id }) : fail(r.error);
      }
      const r = await removeRecord(env, row, a.id);
      return r.ok ? answer({ deleted: true, domain: row.domain, id: a.id }) : fail(r.error);
    }
  }
}
