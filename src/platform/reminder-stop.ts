// The founder's stop link for our reminders: /weekly-review/stop/<user id>.<signature>
// (the path is from the older weekly review, whose emails ended on 24 December
// 2026; the connect reminder, connect-reminder.ts, still sends it). Stopping
// is for good and for every company of theirs (weekly_review_stop, migration
// 0052); connect-welcome.ts, connect-reminder.ts and notices.ts read it.
import { brandOfHost, type Brand } from "./brand";
import { b64url, timingSafeEqual } from "./encode";
import { escapeHtml } from "./types";
import type { Env } from "./types";

/** The stop link: /weekly-review/stop/<user id>.<signature> */
export const STOP_PATH = "/weekly-review/stop/";

async function stopSignature(secret: string, userId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("weekly-review-stop:" + userId))));
}

/** The founder's stop link, on the brand's site. */
export async function stopUrl(secret: string, userId: string, brand: Brand): Promise<string> {
  return `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(userId)}.${await stopSignature(secret, userId)}`;
}

/** The stop link: opening it (GET) shows a button, which a mail scanner
 *  doesn't click; that button or a mail client's one-click unsubscribe
 *  (POST) stops the reminders, for every company of theirs. The link is the key (signed with BETTER_AUTH_SECRET); nothing
 *  else changes. */
export async function handleReminderStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const brand = brandOfHost(url.hostname);
  const page = (status: number, title: string, line: string, button = "") =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(brand.name)}</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1>${line ? `<p style="color:#555">${escapeHtml(line)}</p>` : ""}${button ? `<form method="post"><button style="padding:12px 20px;font:inherit">${escapeHtml(button)}</button></form>` : ""}</body></html>`,
      { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } }
    );
  const token = url.pathname.slice(STOP_PATH.length);
  const dot = token.lastIndexOf(".");
  let userId = "";
  try {
    userId = dot > 0 ? decodeURIComponent(token.slice(0, dot)) : "";
  } catch {}
  if (!userId || userId.length > 200 || !env.BETTER_AUTH_SECRET || !timingSafeEqual(token.slice(dot + 1), await stopSignature(env.BETTER_AUTH_SECRET, userId))) {
    return page(404, "Link not valid", "This stop link isn't valid. Copy the whole link from the email.");
  }
  if (request.method === "GET") return page(200, "Stop these reminders?", "", "Stop the emails");
  await env.DB.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING`).bind(userId, new Date().toISOString()).run();
  return page(200, "Stopped", "You won't get these reminders again.");
}
