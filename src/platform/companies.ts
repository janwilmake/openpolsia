// Making a company, and deleting one for good: at the end of its days in the
// trash (company-trash.ts: what deleteCompany does), and with the account.
import { late } from "../late";
import { retireDpa } from "./company-dpa";
import { retirePhoneAi } from "../capabilities/phone/phone-ai-gate";
import { endPayer } from "../capabilities/payments/payer";
import { forgetCompanyParents } from "./company-tree";
import { endCompanyAds } from "../capabilities/ads/ads";
import { forgetMeet } from "../capabilities/meet/meet-events";
import { closeCompanyWalletStatement } from "../capabilities/payments/wallet";
import { forgetMembers } from "./members";
import { forgetAutoConnect } from "./claude-org";
import { forgetAudit } from "./audit";
import { reserveDailyLimit } from "./caps";
import { dailyLimit, isPaidAccount } from "./paid-limits";
import { holdCurrentSlug, slugHeldFor } from "./slug-hold";
import { newCompanySlug, plainCompanySlug } from "./slugs";
import { forgetMcpCompany } from "../mcp/mcp-oauth";
import { forgetCompanyIdeas } from "./ideas/forget";
import { forgetBusinessFit } from "./business-fit";
import { forgetSetupItemsWith } from "./setup-measure";
import { forgetSocialAccounts } from "../capabilities/social/social";
import { removeCompanyDomains } from "../capabilities/domains/domains";
import { removeMailDomain } from "../capabilities/email/mail-domain";
import { removeCompanyStripe } from "../capabilities/payments/stripe-connect";
import { clearIdentity } from "./company-identity";
import { dropCompanyCard } from "../capabilities/payments/company-stripe";
import { euChoiceOpen, newCompanyObject, placeForFounder, regionForPlace } from "./company-place";
import { cleanupFiles, cleanupPrefix } from "../capabilities/files/files";
import type { Company, Env } from "./types";
import type { BrandId } from "./brand";
import { companyDo, type CompanyRegion } from "./company-region";

export interface NewCompanyUser {
  id: string;
  email?: string | null;
  name?: string | null;
}

/** New companies a day per account that never paid (paid-limits.ts) */
export const NEW_COMPANIES_PER_DAY = 10;

/** One more company today? Counts it: createCompany's, a claimed trial's and
 *  /start's are one limit. */
export async function mayMakeCompany(db: D1Database, userId: string): Promise<boolean> {
  return reserveDailyLimit(db, `mcp_new_company:${userId}`, dailyLimit(NEW_COMPANIES_PER_DAY, await isPaidAccount(db, userId)));
}

/** The first name of a new company, from how it was started. */
export function newCompanyName(method: string, sourceInput: string | undefined, id: string): string {
  if (method === "describe") return (sourceInput || "").slice(0, 60) || "My Company";
  if (method === "website") {
    try {
      return new URL(sourceInput || "").hostname;
    } catch {
      return "Website Company";
    }
  }
  if (method === "existing") {
    const input = (sourceInput || "").trim();
    const host = input.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i)?.[1];
    return host || input.slice(0, 60) || "My Business";
  }
  // ("surprise", which an old tool list may still send: createCompany)
  return "My Company";
}

/**
 * A new company: its row, then the company DO's /init. Nothing runs by
 * itself: the founder's own agent does the setup work.
 */
export async function createCompanyRecord(
  env: Env,
  user: NewCompanyUser,
  method: string,
  sourceInput: string | undefined,
  /** The brand to make it in, else the founder's (user.brand) */
  brand?: BrandId,
  /** id: the company's id, made by the caller (an agent trial's row names
   *  it first, mcp-trial.ts). plainSlug: co-<id> instead of one from the
   *  name (an agent trial: its hosts say nothing about anyone). region:
   *  the owner's choice (createCompany region), over the founder's place;
   *  only where euChoiceOpen (company-place.ts), else it throws */
  opts: { id?: string; plainSlug?: boolean; region?: CompanyRegion } = {}
): Promise<{ id: string; name: string; slug: string; active: number | null }> {
  const id = opts.id || crypto.randomUUID();
  const now = new Date().toISOString();
  const name = newCompanyName(method, sourceInput, id);
  // The slug: host name label and email address, words joined by single
  // hyphens, with a short id suffix for uniqueness (never a reserved slug,
  // see slugs.ts)
  // (one held for a company that stopped using it, slug-hold.ts: co-<id>)
  const made = opts.plainSlug ? plainCompanySlug(id) : newCompanySlug(name, id);
  const slug = made !== plainCompanySlug(id) && (await slugHeldFor(env.DB, made)) ? plainCompanySlug(id) : made;

  // Near the founder (company-place.ts). Read before the row is there: after
  // it, nothing waits between the row and the object's first get()
  const place = await placeForFounder(env.DB, user.id);
  // ... and a founder in Europe: in the EU (company-region.ts), said by the
  // row before the object is made
  // (or there on the owner's choice: createCompany region "eu")
  if (opts.region && !euChoiceOpen(env, user.id)) throw new Error("EU companies can't be made here yet");
  const region = opts.region ?? regionForPlace(env, place, Date.now(), user.id);

  // Active (pricing v3: no slots, plan.ts). Its brand is the founder's
  // (the host they signed up on, brand.ts), or the one asked (createCompany
  // over firmkit.ai): a Firmkit company gets its addresses on firmkit.cloud.
  await env.DB.prepare(
    `INSERT INTO "company" (id, user_id, name, slug, description, method, source_input, created_at, active, activated_at, last_used_at, brand${region ? ", region" : ""})
     VALUES (?2, ?1, ?3, ?4, ?5, ?6, ?5, ?7, 1, ?7, ?7, COALESCE(?8, (SELECT brand FROM "user" WHERE id = ?1))${region ? ", ?9" : ""})`
  )
    .bind(user.id, id, name, slug, sourceInput || null, method, now, brand ?? null, ...(region ? [region] : []))
    .run();

  // Initialize the Durable Object. Without it the company has no name, slug
  // or owner's address inside: tried twice, else the row goes again
  const stub = newCompanyObject(env, id, place, region);
  const init = () =>
    stub
      .fetch(
        new Request("https://do/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            companyId: id,
            companyName: name,
            companySlug: slug,
            userEmail: user.email || undefined,
            userName: user.name || undefined
          })
        })
      )
      .then((r) => (r.ok ? "" : `status ${r.status}`))
      .catch((e) => String(e).slice(0, 120) || "failed");
  const failed = (await init()) && (await init());
  if (failed) {
    await env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
    throw new Error("company not set up: " + failed);
  }
  return { id, name, slug, active: 1 };
}

/** Its agents, triggers, ideas, social accounts and calls end (toTrash: a
 *  deleted company that can come back, company-trash.ts). */
export async function endConnections(env: Env, companyId: string, toTrash = false): Promise<void> {
  // Outside agents (MCP) stop working on it first
  await forgetMcpCompany(env.DB, companyId).catch((e) => console.log("mcp forget on company delete failed", String(e).slice(0, 120)));
  // ... and the daily ideas about it: their links and codes stop working
  await forgetCompanyIdeas(env.DB, companyId).catch((e) => console.log("ideas forget on company delete failed", String(e).slice(0, 120)));
  // ... and its social accounts go (tokens revoked at the networks)
  await forgetSocialAccounts(env, companyId).catch((e) => console.log("social accounts forget on company delete failed", String(e).slice(0, 120)));
  // ... and its calls end, its own call presets and call rows go (its call
  // files go with its files below; meet-events.ts)
  await forgetMeet(env, companyId, toTrash).catch((e) => console.log("meet forget on company delete failed", String(e).slice(0, 120)));
}

/** Its own domains, email domain and Stripe rows go. */
export async function releaseOutside(env: Env, companyId: string): Promise<void> {
  // Release its custom domains (Cloudflare custom hostnames + D1 rows)
  // (force: the rows go even if Cloudflare fails; the failure is logged)
  await removeCompanyDomains(env, companyId, true).catch((e) => console.log("custom domain release on company delete failed", String(e).slice(0, 120)));
  // ... and its email domain at Resend
  await removeMailDomain(env, companyId, true).catch((e) => console.log("mail domain release on company delete failed", String(e).slice(0, 120)));
  // ... and its payment keys, test account and Stripe rows
  await removeCompanyStripe(env, companyId).catch((e) => console.log("stripe cleanup on company delete failed", String(e).slice(0, 120)));
}

/** Its ads stop, and the wallet pays nothing more for it (toTrash: what it
 *  used is booked; its months close with its row, company-trash.ts). */
export async function endMoney(env: Env, companyId: string, toTrash = false): Promise<void> {
  // Its ads stop; what they didn't use goes back to the owner's balance once they closed (ads-balance.ts)
  await endCompanyAds(env as any, companyId, "company deleted").catch((e) => console.log("ads end on company delete failed", String(e).slice(0, 120)));

  // What its apps used of the founder's wallet is booked (wallet.ts), then
  // whatever it still holds goes back, so no hold stays reserved forever
  const stub = companyDo(env, companyId);
  try {
    await (stub as unknown as { appWalletFinal(toTrash: boolean): Promise<unknown> }).appWalletFinal(toTrash);
  } catch (e) {
    console.log("wallet final booking on company delete failed", String(e).slice(0, 120));
  }
  if (!toTrash) await closeCompanyWalletStatement(env.DB, companyId).run().catch((e: unknown) => console.log("wallet release on company delete failed", String(e).slice(0, 120)));
}

// What deleting really purges (the DPA §7 and /security say it so; checked
// 15 Dec 2026):
// - deleteCompany: the row moves to company_trash, out of use at once; money
//   settled, its agents, triggers, ideas, social accounts, calls, domains,
//   email domain and Stripe test account end (company-trash.ts). The data
//   stays 7 days for restoreFromTrash, except what was read from its social
//   accounts: that goes at once (company-do.ts trashOn, social-retention.ts).
// - Day 7 (the 15-minute cron) or an account deleted (account.ts: own
//   companies at once, no trash): deleteCompanyEverything below. The
//   object's SQLite is emptied (documents, email, chat, cards, log, secrets,
//   analytics) and deleteAll(); each app's database object is wiped by the
//   object's alarm (5 tries, then kept in D1 and retried by the cron until
//   done: delete-retry.ts); repos deleted at Artifacts (a failure: the same
//   queue); the D1 rows (members,
//   invites, activity, attestations, identity, tree, payer, social, meet,
//   Stripe rows, the setup plan's measures) and the row; R2's folder queued with the row's delete and
//   finished by the 15-minute cron (files.ts).
// - Kept on purpose: mcp_call 30 days, mail_record_* 90 days (counts), billing,
//   ad and domain records (law), usage counts without personal data.
// - Left at providers under their own rules: Twilio (recordings, texts, the
//   closed subaccount), Resend (sent and received email), RealtimeKit
//   (meetings, recordings 7 days), the founder's own live Stripe account.
// - Then up to 30 days in Cloudflare's point-in-time history of D1 and the
//   Durable Objects (not restored by us except after a fault).
/**
 * Delete a company and everything of it for good (the owner was checked by
 * the caller): outside agents forget it first, then the DO's data, its
 * domains, email domain and Stripe rows, the row, and its files in R2. Also
 * one in the trash whose days are over (company-trash.ts).
 */
export async function deleteCompanyEverything(env: Env, waitUntil: (p: Promise<unknown>) => void, company: Pick<Company, "id">, userId: string): Promise<void> {
  const companyId = company.id;
  // From here on no restore, also when this is cut off (the cron goes on)
  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE company_trash SET purge_at = ?1 WHERE company_id = ?2 AND purge_at > ?1`).bind(now, companyId).run();
  await endConnections(env, companyId);
  // ... and what its agent recorded about its business type and gaps
  await forgetBusinessFit(env.DB, companyId).catch((e) => console.log("business fit forget on company delete failed", String(e).slice(0, 120)));
  await endMoney(env, companyId);
  // Destroy the Durable Object's data
  await companyDo(env, companyId).fetch(new Request("https://do/destroy", { method: "DELETE" }));
  await releaseOutside(env, companyId);

  // ... and who in the team paid for it: told it ended (payer.ts)
  await endPayer(env, companyId, "deleted", { tell: false }).catch((e) => console.log("payer end on company delete failed", String(e).slice(0, 120)));
  // ... and its team: members, invites, a transfer waiting (members.ts)
  await forgetMembers(env.DB, companyId).catch((e) => console.log("members forget on company delete failed", String(e).slice(0, 120)));
  await forgetAutoConnect(env.DB, companyId).catch((e) => console.log("auto-connect forget on company delete failed", String(e).slice(0, 120)));
  // ... and everyone's placements of it and under it (company-tree.ts)
  await forgetCompanyParents(env.DB, companyId).catch((e) => console.log("company parents forget on company delete failed", String(e).slice(0, 120)));
  // ... and its activity (audit.ts)
  await forgetAudit(env.DB, companyId).catch((e) => console.log("audit forget on company delete failed", String(e).slice(0, 120)));
  // ... its DPA acceptances stay 7 years, proof of the contract (company-dpa.ts)
  await retireDpa(env.DB, companyId).catch((e) => console.log("dpa retire on company delete failed", String(e).slice(0, 120)));
  // ... and so does its owner's yes to AI on the phone (phone-ai-optin.ts)
  await retirePhoneAi(env.DB, companyId).catch((e) => console.log("phone ai retire on company delete failed", String(e).slice(0, 120)));
  // (who was told about its old sign-up forms, 18 Dec: old_form_company, unused since 24 Dec until it is dropped)
  await env.DB.prepare(`DELETE FROM old_form_company WHERE company_id = ?`).bind(companyId).run().catch((e) => console.log("old forms forget on company delete failed", String(e).slice(0, 120)));
  // (the older weekly review's state, ended 24 Dec: weekly_review, until it is dropped)
  await env.DB.prepare(`DELETE FROM weekly_review WHERE company_id = ?`).bind(companyId).run().catch((e) => console.log("weekly review forget on company delete failed", String(e).slice(0, 120)));
  // ... its apps' Open Access objects (app-open-pages.ts)
  // (credit that came after the delete's check: kept, so its refunds still reach it)
  await (await late())
    .openWipe(env, companyId)
    .then((kept) => {
      if (kept) console.error("open access kept on company delete", companyId, kept.kept.slice(0, 200));
    })
    .catch((e) => console.log("open access forget on company delete failed", String(e).slice(0, 120)));
  // ... and its own card and billing details (company-card.ts)
  await dropCompanyCard(env, companyId, userId).catch((e) => console.log("company card forget on company delete failed", String(e).slice(0, 120)));
  // ... and its saved identity (company-identity.ts)
  // Its slug stays its own for a year (slug-hold.ts): deleted at once (an
  // account's delete), not from the trash, where it was held already
  // ... and how its setup plan went (setup-measure.ts): in the batch with the row, so no run or save writes one in between
  const setupItems = await forgetSetupItemsWith(env.DB, companyId).catch((e) => (console.log("setup items forget on company delete failed", String(e).slice(0, 120)), []));
  await holdCurrentSlug(env.DB, companyId, "deleted");
  await clearIdentity(env.DB, companyId);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, userId),
    env.DB.prepare(`DELETE FROM company_trash WHERE company_id = ? AND user_id = ?`).bind(companyId, userId),
    // Its files in R2 go too, only once the company row is gone: queued in
    // the same batch as the row's delete, so a run cut off after it still
    // leaves them to the cron (files.ts runFilesCleanup); started below
    env.DB.prepare(`INSERT OR IGNORE INTO file_cleanup (prefix, company_id, created_at) VALUES (?, ?, ?)`).bind(cleanupPrefix(companyId), companyId, now),
    ...setupItems
  ]);
  waitUntil(cleanupFiles(env, cleanupPrefix(companyId)));
}
