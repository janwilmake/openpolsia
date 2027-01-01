// The company page's texts while something waits for the owner's yes
// (dpa-waits.ts, outside-eu.ts; migration 0223), and the yes to email and
// sign-in. Apart from those two, which every server starts with.
import { recordAudit } from "./audit";
import { dpaWaits, forgetDpaWaits } from "./dpa-waits";

export const OUTSIDE_EU_SWITCH = "Block AI and phone services outside the EU";
/** What it does, off and on: also true for a maker or a place we add later */
export const OUTSIDE_EU_HINT = "Off: AI and phone work, and may process or keep data outside the EU. On: AI models that don't run in the EU, and calls, texts and WhatsApp, stop working. Services your apps use through your own keys aren't blocked.";
/** The public line (/security, research/eu-region.md) */
export const OUTSIDE_EU_RULE = "In an EU company, AI models and phone (calls, texts, WhatsApp) may process or keep data outside the EU. They work unless the owner blocks them on the company's page.";
/** On the card while they wait for the owner's yes */
export const OUTSIDE_EU_WAITS = "AI and phone services outside the EU";
export const OUTSIDE_EU_WAITS_HINT = "Off until the owner says yes: AI models, and calls, texts and WhatsApp, may process or keep data outside the EU. Services your apps use through your own keys aren't blocked.";

/** In the switch's card and the MCP answer */
export const WAITS_OFF = ["Email from the company and its apps (sign-in links still go out)", "Sign-in with Google and Microsoft in its apps (email links still work)"];

/** The owner's yes (the caller checked that it is the owner). In the company's activity. */
export async function allowWaiting(db: D1Database, companyId: string, who: { userId: string; label?: string | null }): Promise<boolean> {
  const r = await db.prepare(`UPDATE "company" SET dpa_waits_at = NULL WHERE id = ? AND user_id = ? AND customer_data_at IS NOT NULL AND dpa_waits_at IS NOT NULL`).bind(companyId, who.userId).run();
  forgetDpaWaits(companyId);
  if (!r.meta?.changes) return false;
  await recordAudit(db, { companyId, kind: "user", actorId: who.userId, label: who.label ?? null, via: "page", signedIn: "website", action: "company.allowEmailAndSignIn", detail: "email through Resend, sign-in with Google and Microsoft" });
  return true;
}

/** In the switch's card, above the owner's button */
export const DPA_WAITS_ASK = "Email through Resend (in the US) and sign-in with Google or Microsoft can work with this on. Resend's data processing agreement is part of its terms; Google and Microsoft work under their own. They are off here until the owner says yes. Forwarding has its own switch, under Addresses.";
export const waitsOff = async (db: D1Database, companyId: string): Promise<string[]> => ((await dpaWaits(db, companyId).catch(() => false)) ? WAITS_OFF : []);
