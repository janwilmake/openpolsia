// Sends an email of ours (mail.ts sendPlatformEmail, platformEmailOutcome).
// Behind late(): what serves apps doesn't need it at its start.
import { brandMail, brandText, DEFAULT_BRAND } from "../../platform/brand";
import { finishEmail } from "../../platform/email-layout";
import { sendPlatformMail } from "../../platform/platform-mail";
import { singleAddress } from "./address";
import { fallbackKey, isUnverifiedDomainRefusal, undeliverable, type PlatformEmail } from "./mail";

/** The From name of a mail one person sends another through us
 *  (PlatformEmail.sentFor): "Sam Baker via Firmkit", as Google Docs and
 *  calendars do. Their name only as words: nothing a mail app could read as
 *  an address or a second sender ("@", "<", quotes, commas, a domain);
 *  without one, the brand's own name. */
export function viaName(name: string | null | undefined, brandName: string): string {
  const n = String(name ?? "")
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}"<>@,;:\\()[\]]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const said = n.length <= 60 && !/\.\p{L}{2,}|\/\//u.test(n) && /\p{L}/u.test(n) ? n : "";
  return said ? `${said} via ${brandName}` : brandName;
}

/** What platformEmailOutcome (mail.ts) says it does */
export async function postPlatformEmail(resendApiKey: string, mail: PlatformEmail, idempotencyKey?: string): Promise<"sent" | "refused" | "unknown"> {
  const to = singleAddress(mail.to);
  if (!to || !resendApiKey || undeliverable(to)) return "refused";
  const brand = mail.brand || DEFAULT_BRAND;
  const b = (s: string) => (mail.textIsData ? s : brandText(s, brand));
  // A person's mail to another: their name in From, answers to them
  const person = mail.sentFor;
  const personAt = person && singleAddress(person.email);
  const replyTo = mail.replyTo || (personAt && !undeliverable(personAt) ? personAt : undefined);
  const fromName = mail.fromName || (person ? viaName(person.name, brand.name) : brand.name);
  let status = 0;
  // (409: the same key is still being handled)
  const failed = () => (status >= 400 && status < 500 && ![408, 409, 429].includes(status) ? "refused" : "unknown");
  try {
    const text = b(mail.text);
    const given = mail.html && b(mail.html);
    const html = await finishEmail({ brand, to, text, html: given, look: mail.look, personal: mail.personal || !!person }).catch((e) => {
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
          from: `${person ? `"${fromName}"` : fromName} <${address}>`,
          to: [to],
          subject: b(mail.subject),
          text,
          ...(html ? { html } : {}),
          ...(mail.headers ? { headers: mail.headers } : {}),
          ...(mail.tags ? { tags: mail.tags } : {}),
          ...(replyTo ? { reply_to: replyTo } : {})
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
    // Mail one can unsubscribe from (headers) stays with Resend: Cloudflare takes transactional mail only.
    // So does a person's mail to another (sentFor): an invite to someone who
    // never heard of us goes from the sender with a history at the inbox
    if (mail.headers || person) return (await resend()) ? "sent" : failed();
    const content = { subject: b(mail.subject), text, ...(html ? { html } : {}), ...(replyTo ? { replyTo } : {}) };
    return (await sendPlatformMail({ from: { email: own, name: fromName }, to, ...content }, idempotencyKey, resend)) ? "sent" : failed();
  } catch (e) {
    console.log("platform email failed", String(e).slice(0, 120));
    return "unknown";
  }
}
