// What signs the tokens for calls in the browser (phone-browser.ts): per
// phone account at Twilio one standard API key and one TwiML app, made at
// the first token. The apps' own key can't sign: Twilio takes no token from
// a restricted key. A standard key may do almost everything in the account,
// so no app ever gets it: it stays sealed here (phone_browser).
// The row is the account's, not the company's, and sealed for the account's
// SID: a phone that moves to another company (phone-move.ts) keeps it, and
// one opened again after a close is another account, with its own.
import { open, seal } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { TWILIO_HOSTS, twilio, type TwilioCreds } from "./twilio";

const KEY_NAME = "phone:browser-key";
type KeyEnv = Pick<Env, "DB" | "BETTER_AUTH_SECRET">;

export interface BrowserKey {
  keySid: string;
  secret: string;
  /** The TwiML app: where Twilio asks what a call from the browser does */
  appSid: string;
}

/** The account's key and TwiML app, made when there are none. creds: the
 *  subaccount's own. voiceUrl: phone-hook.ts, BROWSER_HOOK_APP. */
export async function browserKey(env: KeyEnv, creds: TwilioCreds, voiceUrl: string): Promise<BrowserKey> {
  // Throws when the table isn't there yet: before anything is made at Twilio
  const read = async (): Promise<BrowserKey | null> => {
    const r = await env.DB.prepare(`SELECT key_sid, key_secret_sealed, app_sid FROM phone_browser WHERE account_sid = ?`).bind(creds.user).first<{ key_sid: string; key_secret_sealed: string; app_sid: string }>();
    const secret = r && (await open(env.BETTER_AUTH_SECRET, creds.user, KEY_NAME, r.key_secret_sealed));
    // (sealed with an older platform secret: made again)
    if (r && !secret) await dropBrowserKey(env, creds);
    return r && secret ? { keySid: r.key_sid, secret, appSid: r.app_sid } : null;
  };
  const had = await read();
  if (had) return had;
  const app = await twilio(creds, "POST", `${TWILIO_HOSTS.api}/Accounts/${creds.user}/Applications.json`, { FriendlyName: "calls in the browser", VoiceUrl: voiceUrl, VoiceMethod: "POST" });
  if (!/^AP[0-9a-f]{32}$/.test(String(app?.sid))) throw new Error("Twilio made no TwiML app.");
  let key: any;
  try {
    key = await twilio(creds, "POST", `${TWILIO_HOSTS.iam}/Keys`, { AccountSid: creds.user, FriendlyName: "calls in the browser" });
    if (!key?.sid || !key?.secret) throw new Error("Twilio made no key.");
    await env.DB.prepare(`INSERT INTO phone_browser (account_sid, key_sid, key_secret_sealed, app_sid, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_sid) DO NOTHING`)
      .bind(creds.user, key.sid, await seal(env.BETTER_AUTH_SECRET, creds.user, KEY_NAME, key.secret), app.sid, new Date().toISOString())
      .run();
    const now = await read();
    if (!now) throw new Error("the key wasn't saved.");
    // Two pages asked at once: the first one's stay, these go
    if (now.keySid !== key.sid) await undo(creds, key.sid, app.sid);
    return now;
  } catch (e) {
    await undo(creds, key?.sid, app.sid);
    throw e;
  }
}

/** The key ends, and with it at once every token it signed: the founder
 *  replaced the apps' key, or phone closed. The next token makes a new one. */
export async function dropBrowserKey(env: KeyEnv, creds: TwilioCreds): Promise<void> {
  const r = await env.DB.prepare(`DELETE FROM phone_browser WHERE account_sid = ? RETURNING key_sid, app_sid`).bind(creds.user).first<{ key_sid: string; app_sid: string }>().catch(() => null);
  if (r) await undo(creds, r.key_sid, r.app_sid);
}

async function undo(creds: TwilioCreds, keySid: string | undefined, appSid: string): Promise<void> {
  const gone = (url: string) => twilio(creds, "DELETE", url).catch((e) => console.error("phone: browser key or app not deleted", String((e as Error)?.message || e).slice(0, 200)));
  if (keySid) await gone(`${TWILIO_HOSTS.iam}/Keys/${keySid}`);
  await gone(`${TWILIO_HOSTS.api}/Accounts/${creds.user}/Applications/${appSid}.json`);
}
