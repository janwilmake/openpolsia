// The ads tools (ads.ts), the same on both brands: ads (status, report,
// pause, resume, stop) and adCampaign (draft, propose, launch, discard).
// A campaign runs only after the founder's click on a confirm link
// (propose gives it; the card's action approves and launches it).
import { tool } from "ai";
import { z } from "zod/v4";
import type { ToolContext } from "../../mcp/tools/context";
import { siteOf, ownDomainsOf } from "../../mcp/tools/context";
import { createCard, CARD_REJECTED, type CardActions } from "../../platform/cards";
import { makeApprovalLink } from "../payments/stripe-approval-link";
import { docImage } from "../social/social-meta";
import { linkSite } from "../../platform/brand";
import { money } from "../payments/wallet";
import { ADS, ADS_CAMPAIGN_ACTION, AD_NETWORKS, AD_NETWORK_LABEL, ADS_FEE_BPS, ADS_SELLER, AD_BALANCE } from "./ads-const";
import { balanceView, createTopUp, refundTopUps, setBusinessNumbers, type BalanceEnv } from "./ads-balance";
import { startKyc } from "./ads-kyc";
import type { AdsEnv } from "./ad-network";
import {
  adsReport,
  adsStatus,
  approveCampaign,
  campaignView,
  cardLines,
  discardCampaign,
  draftCampaign,
  eligible,
  getCampaign,
  launchCampaign,
  markProposed,
  pauseCampaign,
  resumeCampaign,
  stopCampaign,
  endCompanyAds,
  videoSpecText
} from "./ads";

const noEnv = { error: "Ads aren't available here." };
const VIDEO_HINT = `Each video is its own ad. Meta 1 to 3: ${videoSpecText("meta")}. Snapchat 1, full screen: ${videoSpecText("snapchat")}. A wrong format, size, length or shape is refused with the reason.`;

export function adsTools(ctx: ToolContext) {
  // The company's image documents are read here, in its DO (loadImage)
  const env = () => (ctx.env?.DB ? ({ ...(ctx.env as unknown as AdsEnv), adsDocs: (p: string) => docImage(ctx.sql, p) } as AdsEnv) : null);
  const company = () => ({ id: ctx.companyId, slug: ctx.companySlug });
  const row = async (id: unknown) => (env() ? getCampaign(env()!.DB, ctx.companyId, String(id || "")) : null);
  /** Close the open card of a campaign (a new proposal or a discard). */
  const closeCard = (cardId: string | null, why: string) => {
    if (!cardId) return;
    const n = [...ctx.sql.exec("UPDATE card SET status = 'rejected', decided_at = ?, result = ? WHERE id = ? AND status = 'pending' RETURNING id", new Date().toISOString(), why, cardId)].length;
    if (n) ctx.onDataChange?.("card");
  };

  return {
    ads: tool({
      description:
        `Paid ads for the company.\n` +
        `[status] The networks, whether ads are live, and the campaigns. Ads are run by ${ADS_SELLER.name} on its own ad accounts (Google, Meta, Snapchat, Microsoft; TikTok later), paid from the company's ad balance: network spend + ${ADS_FEE_BPS / 100}% + VAT where it applies. Skill run-ads.\n` +
        `[report] Spend (network cost and fee apart), impressions, clicks, conversions, of one campaign or all.\n` +
        `[pause] Stops a campaign for now.\n` +
        `[resume] Goes on with a paused campaign.\n` +
        `[stop] Ends a campaign; what it didn't use goes back to the ad balance once the network's numbers are final.`,
      inputSchema: z.object({
        action: z.enum(["status", "report", "pause", "resume", "stop"]).optional().describe("Default status"),
        campaign: z.string().optional().describe("report (optional), pause, resume, stop: the campaign's id (adc_...)"),
        month: z.string().optional().describe("report: one month, YYYY-MM (default: lifetime); per network: network cost apart from our fee, impressions, clicks, the network's account id")
      }),
      execute: async ({ action, campaign, month }) => {
        const e = env();
        if (!e) return noEnv;
        if (!action || action === "status") return adsStatus(e, company());
        if (action === "report") return adsReport(e, ctx.companyId, campaign || undefined, month && /^\d{4}-\d{2}$/.test(month) ? month : undefined);
        const r = await row(campaign);
        if (!r) return { error: "campaign: the id of one of this company's campaigns (ads status lists them)." };
        try {
          const out = action === "pause" ? await pauseCampaign(e, r, "founder") : action === "resume" ? await resumeCampaign(e, r) : await stopCampaign(e, r, "founder");
          if (!out.ok) return { error: out.error };
        } catch (err) {
          return { error: `The network refused: ${String((err as Error)?.message || err).slice(0, 300)}` };
        }
        if (action === "stop") closeCard(r.card_id, "Closed: the campaign was stopped.");
        ctx.onDataChange?.("ads");
        return { campaign: campaignView((await row(r.id))!) };
      }
    }),

    adCampaign: tool({
      description:
        "An ad campaign, for the founder's approval.\n" +
        "[draft] A new campaign, or change one (campaign id) before it is approved: network, name, countries, landing page, texts, keywords (Google), images from the company's files (Google Performance Max, Meta, Snapchat) or videos instead (Meta, Snapchat), daily budget at the network, total cap (fee and VAT included; reserved from the company's ad balance at launch).\n" +
        "[propose] A card for the founder and a confirm link to give them; their confirmation approves it and launches it.\n" +
        "[launch] Again, when the launch after approval didn't go through.\n" +
        "[discard] A draft or proposal.\n" +
        "[rules] Never for political or social-issue ads (anywhere), gambling, medicines and medical devices, health or weight-loss claims, financial products, credit and crypto, tobacco, e-cigarettes, alcohol, weapons, adult content, dating and escort. Write the texts from the company's site and documents; never claim what the business doesn't offer. Skill run-ads.",
      inputSchema: z.object({
        action: z.enum(["draft", "propose", "launch", "discard"]),
        campaign: z.string().optional().describe("draft (to change one), propose, launch, discard: the campaign's id"),
        network: z.enum(AD_NETWORKS).optional().describe("draft: where it runs (ads status says which are available)"),
        name: z.string().optional().describe("draft: a short name for the founder"),
        countries: z.array(z.string()).optional().describe("draft: two-letter country codes it shows in, e.g. [\"NL\", \"BE\"]"),
        landingUrl: z.string().optional().describe("draft: the https page people land on (the company's site)"),
        automated: z.boolean().optional().describe(`draft, Google and Meta: the network's AI picks who sees it (Google Performance Max: Search, YouTube, Gmail, Display, Maps; Meta Advantage+ audience). Default: true up to $${ADS.automatedMaxDailyUsd} a day (Meta: youngest age 25 at most). false: Google Search on the keywords; Meta everyone in the countries from ageMin`),
        headlines: z.array(z.string()).optional().describe("draft: Google 3 to 15 of up to 30 characters; Meta 1 to 3 of up to 40 (one ad per variation); Snapchat 1 of up to 34"),
        longHeadlines: z.array(z.string()).optional().describe("draft, Google Performance Max: 1 to 5 of up to 90 characters"),
        descriptions: z.array(z.string()).optional().describe("draft: Google 2 to 4 of up to 90 characters (Performance Max 2 to 5, one of at most 60); Meta 1 to 3 ad texts (up to 500; 125 show before 'more'); Snapchat none or 1"),
        keywords: z.array(z.string()).optional().describe("draft, Google: Search 1 to 50 phrases people search for; Performance Max up to 25, optional (search themes)"),
        images: z.array(z.string()).optional().describe("draft: JPEG or PNG company files (listFiles) or uploaded images (uploadLink). Google Performance Max: a landscape 1.91:1 (1200x628) and a square 1:1 (1200x1200), up to 10, portrait 4:5 too; Meta 1 to 3, one ad each (1080x1080, 1080x1350, 1200x628); Snapchat 1 (1080x1920)"),
        videos: z.array(z.string()).optional().describe(`draft, Meta and Snapchat, instead of images: MP4 or MOV company files (listFiles) or uploaded videos (uploadLink). ${VIDEO_HINT}`),
        logo: z.string().optional().describe("draft, Google Performance Max: the business's square logo (at least 128x128), a company file"),
        image: z.string().optional().describe("draft: one image (as images with one)"),
        dailyBudgetUsd: z.number().optional().describe(`draft: what the network may spend a day (USD); the company pays network spend + ${ADS_FEE_BPS / 100}% + VAT where it applies`),
        totalCapUsd: z.number().optional().describe("draft: the most the campaign costs in total, fee and VAT included (USD); reserved from the ad balance at launch, the unused part goes back"),
        startDate: z.string().optional().describe("draft: YYYY-MM-DD (default: at launch)"),
        endDate: z.string().optional().describe("draft: YYYY-MM-DD (default: until the cap)"),
        ageMin: z.number().optional().describe("draft: youngest age to show to, 18 or more (default 18)"),
        category: z.enum(["job", "housing", "credit", "none"]).optional().describe("draft: a job, housing or credit ad (it then reaches all adults, 18+, no other age limit)"),
        notRestricted: z.boolean().optional().describe("draft: true once you checked it isn't for anything in the list above")
      }),
      execute: async (a) => {
        const e = env();
        if (!e) return noEnv;
        if (a.action === "draft") {
          // Ads land on the company's own pages (its addresses here, its own domains)
          const own = Object.values(ownDomainsOf(ctx)).flatMap((d: any) => [d?.production].filter((h): h is string => typeof h === "string"));
          const out = await draftCampaign(e, company(), a, a.campaign || undefined, Date.now(), own);
          if (!out.ok) return { error: out.error };
          if (out.row.status === "draft" && out.row.card_id) closeCard(out.row.card_id, "Replaced: the campaign changed. A new card asks again.");
          return { campaign: campaignView(out.row), next: "Show the founder what it says, then adCampaign propose." };
        }
        const r = await row(a.campaign);
        if (!r) return { error: "campaign: the id of one of this company's campaigns (ads status lists them)." };
        if (a.action === "discard") {
          const out = await discardCampaign(e.DB, ctx.companyId, r.id);
          if (!out.ok) return { error: out.error };
          closeCard(r.card_id, "Closed: the campaign was discarded.");
          return { discarded: r.id };
        }
        if (a.action === "launch") {
          const out = await launchCampaign(e, ctx.companyId, r.id);
          if (!out.ok) return { error: out.error };
          ctx.onDataChange?.("ads");
          return { campaign: campaignView(out.row) };
        }
        // propose
        if (r.status !== "draft" && r.status !== "proposed") return { error: `It is ${r.status}: only a draft is proposed.` };
        const ok = await eligible(e, ctx.companyId);
        if (!ok.ok) return { error: ok.error };
        const lines = cardLines(r);
        closeCard(r.card_id, "Replaced by a new card for this campaign.");
        const host = linkSite(ctx.mcp?.origin).host;
        const card = createCard(
          ctx.sql,
          siteOf(ctx),
          {
            kind: "decision",
            title: `Ad campaign: ${r.name} on ${AD_NETWORK_LABEL[r.network]}`.slice(0, 120),
            body: `Confirm on ${host} to reserve ${money(r.total_cap_cents / 100)} from the company's ad balance and launch it; it stops at that cap. You can pause or stop it any time; what it doesn't use goes back to the ad balance.`,
            payload: { ...Object.fromEntries(lines.map(([k, v]) => [k.toLowerCase().replace(/\s+/g, "_"), v])), _action: ADS_CAMPAIGN_ACTION, _campaign: r.id, _hash: r.spec_hash }
          },
          "mcp",
          { allowAction: true }
        );
        if ("error" in card) return { error: card.error };
        ctx.onDataChange?.("card");
        if (!(await markProposed(e.DB, ctx.companyId, r.id, card.card.id, r.spec_hash))) {
          closeCard(card.card.id, "Closed: the campaign changed meanwhile.");
          return { error: "The campaign changed meanwhile; read it again (ads) and propose again." };
        }
        const link = ctx.mcp?.grantId
          ? await makeApprovalLink(ctx.db, { grantId: ctx.mcp.grantId, userId: ctx.mcp.userId || "", origin: ctx.mcp.origin || "", companyId: ctx.companyId, cardId: card.card.id })
          : { error: "No confirm link from here: the founder confirms it from pendingApprovals." };
        return {
          card: card.card.id,
          ...("url" in link ? { approvalUrl: link.url, expiresInMinutes: link.expiresInMinutes } : { note: link.error }),
          next: "url" in link
            ? `Give the founder this link (one use, ${link.expiresInMinutes} minutes): ${link.url} They open it signed in, check the campaign and click Confirm; it is then approved and launched. Until then nothing is reserved or made.`
            : "The card waits in pendingApprovals; approving it there gives the founder a confirm link."
        };
      }
    }),

    adBalance: tool({
      description:
        `The company's ad balance.\n` +
        `[status] The ad balance: how much money for ads is left, what is refundable, the business's numbers.\n` +
        `[topup] A payment link for the founder (method: ask how they pay); a deposit, VAT is invoiced monthly on use; at most $${AD_BALANCE.capPerFounderUsd} held per founder account.\n` +
        `[refund] What is unused of top-ups from the last ${AD_BALANCE.refundDays} days, back to the payment it came from.\n` +
        `[end] Ends the company's ads service (every campaign stops; the rest is refunded once they are closed); only with the founder's yes.\n` +
        `[business] The registration number (KvK and the like) and VAT number (a company without one is treated as a consumer).\n` +
        `[verify] The founder's identity check, once before the first campaign (a link for them).\n` +
        `[rules] The ad balance is held with ${ADS_SELLER.name}, the seller of the ads, apart from the usage wallet, which never pays for ads (adsStatus balance shows it).`,
      inputSchema: z.object({
        action: z.enum(["status", "topup", "refund", "end", "business", "verify"]).optional().describe("Default status"),
        amountUsd: z.number().optional().describe(`topup: ${AD_BALANCE.topUpMinUsd} to ${AD_BALANCE.topUpMaxUsd}`),
        method: z
          .enum(["ideal", "bank_transfer", "card"])
          .optional()
          .describe("topup: ideal (Dutch banks; iDEAL | Wero) or bank_transfer (any SEPA bank, 1 to 2 working days), both in euros with no limit of their own; card (3D Secure, no prepaid cards) only up to the account's card limit (status shows it). Default: ideal in the Netherlands, bank_transfer elsewhere in Europe, else card"),
        confirm: z.boolean().optional().describe("end: true, once the founder said yes"),
        registrationNumber: z.string().optional().describe("business: the business register number, as the founder gives it"),
        vatNumber: z.string().optional().describe("business: the VAT number with its country code, as the founder gives it")
      }),
      execute: async (a) => {
        const e = env() as BalanceEnv | null;
        if (!e) return noEnv;
        const owner = await e.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(ctx.companyId).first<{ user_id: string }>();
        if (!owner) return noEnv;
        const action = a.action || "status";
        if (action === "topup") {
          const r = await createTopUp(e, { companyId: ctx.companyId, userId: owner.user_id, usd: Number(a.amountUsd), returnOrigin: ctx.mcp?.origin || "https://openpolsia.com", ...(a.method ? { method: a.method } : {}) });
          if (!r.ok) return { error: r.error };
          const how = r.method === "card" ? "by card" : r.method === "ideal" ? `by iDEAL, €${r.chargeEur?.toFixed(2)}` : `by bank transfer, €${r.chargeEur?.toFixed(2)}: the page shows the IBAN and reference; it arrives in 1 to 2 working days`;
          return { url: r.url, amountUsd: r.amountUsd, method: r.method, ...(r.chargeEur ? { chargeEur: r.chargeEur } : {}), next: `Give the founder this payment page (${ADS_SELLER.name}, ${how}). The balance shows the money once it is paid.` };
        }
        if (action === "refund") {
          try {
            const r = await refundTopUps(e, ctx.companyId, owner.user_id, { reason: "within14days", recentOnly: true });
            return r.refundedUsd ? { refundedUsd: r.refundedUsd, leftUsd: r.left, note: "Back to the card it came from, within a few days." } : { error: `Nothing to refund: only unused money from top-ups of the last ${AD_BALANCE.refundDays} days goes back now (the rest when the ads service ends: action end).` };
          } catch (err) {
            return { error: String((err as Error)?.message || err).slice(0, 300) };
          }
        }
        if (action === "end") {
          if (a.confirm !== true) return { error: "Ending stops every campaign of the company and refunds the rest of the ad balance; it can't run ads afterwards. Ask the founder; with their yes, confirm: true." };
          const { results } = await e.DB.prepare(`SELECT card_id FROM ad_campaign WHERE company_id = ? AND status = 'proposed'`).bind(ctx.companyId).all<{ card_id: string | null }>();
          await endCompanyAds(e, ctx.companyId, "ended by the founder");
          for (const row of results ?? []) closeCard(row.card_id, "Closed: the ads service ended.");
          ctx.onDataChange?.("ads");
          return { ended: true, note: "Every campaign stops; what isn't used is refunded to the cards it came from once they are closed (a few days)." };
        }
        if (action === "verify") {
          // Who the founder is, once, before their first campaign (Stripe Identity: a document and a selfie)
          const r = await startKyc(e, owner.user_id, `${ctx.mcp?.origin || "https://openpolsia.com"}/?ads_verify=done`);
          if ("error" in r) return { error: r.error };
          if ("verified" in r) return { verified: true };
          return { url: r.url, next: "Give the founder this link: they show an ID document and take a selfie at Stripe (a few minutes). Campaigns can launch once it is verified." };
        }
        if (action === "business") {
          const r = await setBusinessNumbers(e.DB, ctx.companyId, a);
          if (!r.ok) return { error: r.error };
        }
        return balanceView(e, ctx.companyId, owner.user_id);
      }
    })
  };
}

/** The founder-only card action (the company DO's founder path, only by
 *  the confirm link): approve exactly what the card said, then launch. */
export function adsCardActions(o: { env: AdsEnv; sql?: any; companyId: () => Promise<string | null> }): CardActions {
  if (o.sql) o = { ...o, env: { ...o.env, adsDocs: (p: string) => docImage(o.sql, p) } };
  return {
    [ADS_CAMPAIGN_ACTION]: async (p) => {
      const companyId = await o.companyId();
      if (!companyId) return { error: "This company isn't known here; try again." };
      const out = await approveCampaign(o.env, companyId, String(p._campaign || ""), String(p._hash || ""));
      return "error" in out ? { error: out.error, close: out.close } : { result: out.result };
    },
    // Rejected: the campaign is a draft again (the AI can change and propose it)
    [ADS_CAMPAIGN_ACTION + CARD_REJECTED]: async (p) => {
      const companyId = await o.companyId();
      if (companyId) {
        await o.env.DB.prepare(`UPDATE ad_campaign SET status = 'draft', card_id = NULL, updated_at = ? WHERE id = ? AND company_id = ? AND status = 'proposed'`)
          .bind(new Date().toISOString(), String(p._campaign || ""), companyId)
          .run();
      }
      return { result: "Rejected: nothing was reserved or made." };
    }
  };
}
