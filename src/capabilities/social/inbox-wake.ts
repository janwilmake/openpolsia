// A new direct message in our own company's social inbox tells its phone app
// (a signed POST to /phone/social, as /phone/forget): the app starts whoever
// answers, for texts and these together. Only what it is and its id: the
// words stay in the inbox. An app without that path answers 404.
//
// Only our own company for now, as its inbox app (APP_COMPANY_MAIL).
import type { Env } from "../../platform/types";
import { APP_COMPANY_MAIL } from "../hosting/app-company-mail";
import { liveNumbers, phoneAccount } from "../phone/phone";
import { deliverPhoneRequest } from "../phone/phone-deliver";

/** How long a webhook or poll waits for the app */
const WAIT_MS = 5000;

/** Never throws: a message is in the inbox whatever comes of this. */
export async function wakeForMessages(env: Env, companyId: string, added: { id: string; network: string; kind: string; edited?: true }[]): Promise<void> {
  // (an edit is no news, and a comment or mention waits for the founder's own look)
  const news = added.filter((m) => m.kind === "dm" && !m.edited);
  if (!news.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([tell(env, companyId, news), new Promise((done) => (timer = setTimeout(done, WAIT_MS)))]);
  } catch (e) {
    console.error("social inbox: the phone app not told", companyId, String((e as Error)?.name || "error").slice(0, 60));
  } finally {
    clearTimeout(timer);
  }
}

async function tell(env: Env, companyId: string, news: { id: string; network: string }[]): Promise<void> {
  const company = await env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string }>();
  if (company?.slug !== APP_COMPANY_MAIL.company) return;
  const row = await phoneAccount(env.DB, companyId);
  if (!row?.account_sid || row.status !== "active") return;
  const sid = row.account_sid;
  const apps = [...new Set((await liveNumbers(env.DB, companyId)).map((n) => n.app).filter((a): a is string => !!a))];
  const body = new URLSearchParams({ Messages: news.map((m) => `${m.network}:${m.id}`).join(",") }).toString();
  await Promise.all(apps.map((app) => deliverPhoneRequest(env, companyId, sid, { app, env: "production", method: "POST", path: "/phone/social", query: "", contentType: "application/x-www-form-urlencoded", body })));
}
