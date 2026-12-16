// Sends an email of ours (mail.ts sendPlatformEmail, platformEmailOutcome).
// Behind late(): what serves apps doesn't need it at its start.
import { brandMail, brandText, DEFAULT_BRAND } from "../../platform/brand";
import { finishEmail } from "../../platform/email-layout";
import { sendPlatformMail } from "../../platform/platform-mail";
import { singleAddress } from "./address";
import { fallbackKey, isUnverifiedDomainRefusal, undeliverable, type PlatformEmail } from "./mail";

/** What platformEmailOutcome (mail.ts) says it does */
export async function postPlatformEmail(resendApiKey: string, mail: PlatformEmail, idempotencyKey?: string): Promise<"sent" | "refused" | "unknown"> {
  const to = singleAddress(mail.to);
  if (!to || !resendApiKey || undeliverable(to)) return "refused";
  const brand = mail.brand || DEFAULT_BRAND;
  const b = (s: string) => (mail.textIsData ? s : brandText(s, brand));
  let status = 0;
  // (409: the same key is still being handled)
  const failed = () => (status >= 400 && status < 500 && ![408, 409, 429].includes(status) ? "refused" : "unknown");
  try {
    const text = b(mail.text);
    const given = mail.html && b(mail.html);
    const html = await finishEmail({ brand, to, text, html: given, look: mail.look, personal: mail.personal }).catch((e) => {
      // (better plain than not sent)
      console.error("platform email: no HTML made", String(e).slice(0, 160));
      return given;
    });
    const post = (address: string, key: string | undefined) =>
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
          ...(key ? { "Idempotency-Key": key.slice(0, 256) } : {})
        },
        body: JSON.stringify({
          from: `${mail.fromName || brand.name} <${address}>`,
          to: [to],
          subject: b(mail.subject),
          text,
          ...(html ? { html } : {}),
          ...(mail.headers ? { headers: mail.headers } : {}),
          ...(mail.tags ? { tags: mail.tags } : {}),
          ...(mail.replyTo ? { reply_to: mail.replyTo } : {})
        })
      });
    const postRetried = async (address: string, key: string | undefined) => {
      let r = await post(address, key);
      // Resend's rate limit is the account's (app email shares it): once more a second later
      if (r.status === 429) {
        await new Promise((ok) => setTimeout(ok, 1000));
        r = await post(address, key);
      }
      return r;
    };
    const own = mail.from || brandMail(brand).platformFrom;
    const fallback = mail.from || brandMail(DEFAULT_BRAND).platformFrom;
    const resend = async () => {
      let res = await postRetried(own, idempotencyKey);
      if (!res.ok && own !== fallback && isUnverifiedDomainRefusal(res.status, await res.text().catch(() => ""))) {
        console.log(`platform email: ${brand.mailDomain} not verified at Resend, sent from ${fallback}`);
        res = await postRetried(fallback, fallbackKey(idempotencyKey));
      }
      status = res.status;
      if (!res.ok) console.log("platform email failed", res.status);
      return res.ok;
    };
    // Mail one can unsubscribe from (headers) stays with Resend: Cloudflare takes transactional mail only
    if (mail.headers) return (await resend()) ? "sent" : failed();
    const content = { subject: b(mail.subject), text, ...(html ? { html } : {}), ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) };
    return (await sendPlatformMail({ from: { email: own, name: mail.fromName || brand.name }, to, ...content }, idempotencyKey, resend)) ? "sent" : failed();
  } catch (e) {
    console.log("platform email failed", String(e).slice(0, 120));
    return "unknown";
  }
}
