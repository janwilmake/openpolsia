// "Text us": a page (/account/text) with a button that opens a text to us in
// the US and Canada, WhatsApp elsewhere, with a first message filled in. It
// holds a code (good once, half an hour); the message that brings it links
// the number it came from to the account. Our company's phone app then hears
// which account a text is from, for the founder's eyes: a sender's number can
// be faked, so the link opens nothing and changes nothing on an account.
// The newest code wins, also for a number that was another account's.
//
// Off: only our admins see the page until TEXT_US_OPEN is true. Nothing
// links to it yet. Before it opens: its lines on /privacy, an answer to the
// number that names the account (someone can forward their own filled-in
// message, and who sends it is then linked to them), and a link that ends
// (a number can get another owner).
import type { Auth } from "./auth";
import { brandOfHost } from "./brand";
import { pendingCount } from "./confirmations";
import { countryOf } from "./founder-country";
import { findToken, issueToken, oneTimeHash, releaseToken, takeToken } from "./one-time";
import { signedInPage } from "./pages/account-pages";
import { signInRedirect } from "./sign-in";
import { adminEmails, escapeHtml, type Env } from "./types";
import { liveNumbers } from "../capabilities/phone/phone";
import { cleanE164, whatsappSender } from "../capabilities/phone/whatsapp";

export const TEXT_US_PATH = "/account/text";
export const TEXT_US_OPEN = false;
/** The company whose phone and WhatsApp people reach us on */
const COMPANY = "firmkit";
export const TEXT_US_CODE = /\bfk-([a-hjkmnp-z2-9]{10})\b/i;
export const CODE_MS = 30 * 60_000;
/** What a message waits for the look-up (Twilio waits 15 s for the app's answer) */
const LOOK_MS = 1500;
/** a-z and 2-9 without the look-alikes (i l o 0 1), as TEXT_US_CODE */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

const hashOf = (code: string) => oneTimeHash("text-us", code.toLowerCase());

async function newCode(db: D1Database, user: string): Promise<string> {
  // (256 isn't a multiple of 31: what is over is thrown away, so each letter is as likely)
  let code = "";
  while (code.length < 10) for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 248 && code.length < 10) code += ALPHABET[b % 31];
  return "fk-" + (await issueToken(db, "text-us", { user }, CODE_MS, "", Date.now(), code));
}

/** A message came in on a company's phone or WhatsApp, its signature checked
 *  (phone-hook.ts): whose number it is from. null: not known, or not our own
 *  company. Never throws and takes at most LOOK_MS: no message is lost for this. */
export async function textUsFrom(db: D1Database, companyId: string, form: URLSearchParams): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = async () => {
    const company = await db.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
    return company?.slug === COMPANY ? await textUsAccount(db, form.get("From"), form.get("Body")) : null;
  };
  try {
    return await Promise.race([look(), new Promise<null>((done) => (timer = setTimeout(done, LOOK_MS, null)))]);
  } catch (e) {
    console.error("text us: number not looked up", String((e as Error)?.name || "error").slice(0, 60));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A message to us: a code in it links the number, once (not to an account
 *  that is being deleted). The email of the account the number belongs to, or null. */
export async function textUsAccount(db: D1Database, from: unknown, body: unknown, now = Date.now()): Promise<string | null> {
  const number = cleanE164(from);
  if (!number) return null;
  const code = TEXT_US_CODE.exec(String(body ?? ""))?.[1];
  const hash = code && (await hashOf(code));
  const user = hash && (await findToken(db, "text-us", hash))?.user_id;
  if (user && (await takeToken(db, "text-us", hash, { user }, now))) {
    try {
      await db
        .prepare(
          `INSERT INTO text_us_number (number, user_id, linked_at) SELECT ?1, u.id, ?3 FROM "user" u WHERE u.id = ?2 AND NOT EXISTS (SELECT 1 FROM account_deletion d WHERE d.user_id = u.id)
           ON CONFLICT(number) DO UPDATE SET user_id = excluded.user_id, linked_at = excluded.linked_at`
        )
        .bind(number, user, new Date(now).toISOString())
        .run();
    } catch (e) {
      // Not linked: the code is good again, for the next try
      await releaseToken(db, "text-us", hash, user);
      throw e;
    }
  }
  const who = await db.prepare(`SELECT u.email FROM text_us_number n JOIN "user" u ON u.id = n.user_id WHERE n.number = ?`).bind(number).first<{ email: string }>();
  return who?.email ?? null;
}

/** Where people reach us: a toll-free number for texts, and our WhatsApp */
async function ourNumbers(db: D1Database): Promise<{ text: string | null; whatsapp: string | null }> {
  const company = await db.prepare(`SELECT id FROM "company" WHERE slug = ?`).bind(COMPANY).first<{ id: string }>();
  if (!company) return { text: null, whatsapp: null };
  const [numbers, sender] = await Promise.all([liveNumbers(db, company.id), whatsappSender(db, company.id)]);
  return { text: numbers.find((n) => n.app && /^\+18(?:00|33|44|55|66|77|88)\d{7}$/.test(n.number))?.number ?? null, whatsapp: sender?.number ?? null };
}

const button = (href: string, label: string, main: boolean) => `<a class="${main ? "cta big" : ""}" href="${escapeHtml(href)}">${label}</a>`;

export async function handleTextUs(request: Request, env: Env, url: URL, auth: Auth, open = TEXT_US_OPEN): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInRedirect(request, TEXT_US_PATH);
  const { id, email } = session.user;
  if (!open && !adminEmails(env).includes(email.toLowerCase())) return Response.redirect(url.origin + "/account", 302);
  // Disconnect (same origin: worker.ts isCrossSiteWrite): only a number of their own
  if (request.method === "POST") {
    const number = new URLSearchParams((await request.text()).slice(0, 200)).get("number") || "";
    await env.DB.prepare(`DELETE FROM text_us_number WHERE number = ? AND user_id = ?`).bind(number, id).run();
    return new Response(null, { status: 303, headers: { Location: TEXT_US_PATH, "Cache-Control": "no-store" } });
  }
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  const brand = brandOfHost(url.hostname);
  const [ours, linked] = await Promise.all([ourNumbers(env.DB), env.DB.prepare(`SELECT number FROM text_us_number WHERE user_id = ? ORDER BY linked_at`).bind(id).all<{ number: string }>()]);
  const message = `Hi ${brand.name}! (${await newCode(env.DB, id)}) `;
  const said = encodeURIComponent(message);
  // (?&body: iPhones want the &, Android the ?)
  const text = ours.text && ["sms:" + ours.text + "?&body=" + said, "Text us"];
  const whatsapp = ours.whatsapp && ["https://wa.me/" + ours.whatsapp.slice(1) + "?text=" + said, "WhatsApp us"];
  const near = ["US", "CA"].includes(countryOf(request) ?? "");
  const ways = (near ? [text, whatsapp] : [whatsapp, text]).filter((w): w is string[] => !!w);
  const numbers = linked.results ?? [];
  const body = `<div class="head"><h1>Text us</h1></div>
<div class="card">${ways.length ? `<p>${ways.map(([href, label], i) => button(href, label, i === 0)).join(" &nbsp; ")}</p>
<p class="hint">Your first message is filled in. Its code tells us which account you are, works once and for 30 minutes. Write your question behind it.</p>
<p class="hint">Texts only work in the US and Canada, and your carrier may charge for them. Reply STOP to get no more.</p>` : `<p>We can't be texted right now.</p>`}</div>
${numbers.length ? `<div class="card"><h2>Your numbers</h2>${numbers.map((n) => `<form class="act" method="post" action="${TEXT_US_PATH}"><span>${escapeHtml(n.number)}</span> <button class="sec" name="number" value="${escapeHtml(n.number)}">Disconnect</button></form>`).join("")}</div>` : ""}`;
  return new Response(signedInPage({ title: "Text us", brand, email, me: session.user, body, approvals: await pendingCount(env.DB, id) }), {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" }
  });
}
