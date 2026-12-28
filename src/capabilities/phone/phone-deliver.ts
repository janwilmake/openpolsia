// A request to a company's app about its phone (phone-hook.ts: Twilio's;
// phone-ai.ts: the AI's): through the company DO, which signs it with the
// app's PHONE_SECRET (apps.ts deliverPhone).
import type { Env } from "../../platform/types";
import { companyDo } from "../../platform/company-region";
import { phoneAccountBySid } from "./phone";

/** A request again while its app moves (tests set waitMs 0) */
export const PHONE_RETRY = { times: 5, waitMs: 1500 };

export type Delivered = { status: number; contentType: string; body: string; error?: string; moving?: boolean };
export interface PhoneDelivery {
  app: string;
  env: "production" | "preview";
  method: string;
  path: string;
  query: string;
  contentType: string;
  body: string;
}

async function deliverTo(env: Env, companyId: string, request: PhoneDelivery): Promise<Delivered> {
  try {
    const res = await companyDo(env, companyId).fetch(
      new Request("https://do/phone/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request)
      })
    );
    return res.ok ? await res.json() : { status: 502, contentType: "text/plain", body: "", error: `company answered ${res.status}` };
  } catch (e) {
    return { status: 502, contentType: "text/plain", body: "", error: String((e as Error)?.message || e).slice(0, 200) };
  }
}

/** To the app, wherever it is: while it moves to another company with its
 *  number (its data only reads for some seconds, or it is there already),
 *  asked again, where the account is by then. Twilio waits 15 seconds. */
export async function deliverPhoneRequest(env: Env, companyId: string, accountSid: string, request: PhoneDelivery): Promise<Delivered> {
  let out = await deliverTo(env, companyId, request);
  for (let i = 0, at = companyId; i < PHONE_RETRY.times && (out.moving || out.status === 404); i++) {
    const now = await phoneAccountBySid(env.DB, accountSid);
    if (!now || (now.company_id === at && !out.moving)) break;
    if (now.company_id === at) await new Promise((r) => setTimeout(r, PHONE_RETRY.waitMs));
    out = await deliverTo(env, (at = now.company_id), request);
  }
  if (out.error) console.log("phone: delivery", companyId, request.app, out.status, out.error.slice(0, 200));
  return out;
}
