// What signs the tokens for calls in the browser (phone-browser.ts): per
// phone account at Twilio one standard API key and one TwiML app, made at
// the first token. The apps' own key can't sign: Twilio takes no token from
// a restricted key. A standard key may do almost everything in the account,
// so no app ever gets it: it stays sealed here (phone_browser).
// The row is the account's, not the company's, and sealed for the account's
// SID: a phone that moves to another company (phone-move.ts) keeps it, and
// one opened again after a close is another account, with its own.
import { reserveDailyLimit } from "../../platform/caps";
import { open, seal } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { TWILIO_HOSTS, TwilioError, twilio, type TwilioCreds } from "./twilio";

const KEY_NAME = "phone:browser-key";
/** Per account: how often a minute a key may be made (or an ended one
 *  deleted) at Twilio. When that keeps failing, the pages' tries stop here,
 *  and it works again within a minute after Twilio does */
export const KEY_TRIES_PER_MINUTE = 5;
/** The row's name: the account, and in Ireland the account there, whose key
 *  and TwiML app are its own */
const rowOf = (creds: TwilioCreds) => (creds.region ? `${creds.user}:${creds.region}` : creds.user);
/** Where keys are made: in Ireland the older Keys resource, the one Twilio's
 *  docs show for it (manage-regional-api-credentials) */
const keysAt = (creds: TwilioCreds, sid?: string) =>
  creds.region ? `${TWILIO_HOSTS.api}/Accounts/${creds.user}/Keys${sid ? `/${sid}` : ""}.json` : `${TWILIO_HOSTS.iam}/Keys${sid ? `/${sid}` : ""}`;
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
  let may = false;
  const mayTry = async () => {
    may ||= await reserveDailyLimit(env.DB, `phone_browser_key:${rowOf(creds)}:${Math.floor(Date.now() / 60_000)}`, KEY_TRIES_PER_MINUTE);
    if (!may) throw new Error("too many tries to make the key this minute.");
  };
  // Throws when the table isn't there yet: before anything is made at Twilio
  const read = async (): Promise<BrowserKey | null> => {
    const r = await env.DB.prepare(`SELECT key_sid, key_secret_sealed, app_sid FROM phone_browser WHERE account_sid = ?`).bind(rowOf(creds)).first<{ key_sid: string; key_secret_sealed: string; app_sid: string }>();
    const secret = r && (await open(env.BETTER_AUTH_SECRET, rowOf(creds), KEY_NAME, r.key_secret_sealed));
    // (ended, but Twilio didn't delete it yet; or sealed with an older platform secret: made again)
    if (r && !secret) await mayTry();
    if (r && !secret && !(await dropBrowserKey(env, creds))) throw new Error("the old key isn't deleted yet.");
    return r && secret ? { keySid: r.key_sid, secret, appSid: r.app_sid } : null;
  };
  const had = await read();
  if (had) return had;
  await mayTry();
  const app = await twilio(creds, "POST", `${TWILIO_HOSTS.api}/Accounts/${creds.user}/Applications.json`, { FriendlyName: "calls in the browser", VoiceUrl: voiceUrl, VoiceMethod: "POST" });
  if (!/^AP[0-9a-f]{32}$/.test(String(app?.sid))) throw new Error("Twilio made no TwiML app.");
  let key: any;
  try {
    key = await twilio(creds, "POST", keysAt(creds), { AccountSid: creds.region ? undefined : creds.user, FriendlyName: "calls in the browser" });
    if (!key?.sid || !key?.secret) throw new Error("Twilio made no key.");
    await env.DB.prepare(`INSERT INTO phone_browser (account_sid, key_sid, key_secret_sealed, app_sid, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_sid) DO NOTHING`)
      .bind(rowOf(creds), key.sid, await seal(env.BETTER_AUTH_SECRET, rowOf(creds), KEY_NAME, key.secret), app.sid, new Date().toISOString())
      .run();
    const now = await read();
    if (!now) throw new Error("the key wasn't saved.");
    // Two pages asked at once: the first one's stay, these go
    if (now.keySid !== key.sid) await undo(creds, key.sid, app.sid);
    return now;
  } catch (e) {
    // Saved, but reading it back failed: its row goes first, or every later
    // token would be signed with a key that is gone. The row can't be
    // reached: the key stays too, so a saved one keeps working
    const kept = key?.sid && !(await env.DB.prepare(`DELETE FROM phone_browser WHERE account_sid = ? AND key_sid = ?`).bind(rowOf(creds), key.sid).run().catch(() => null));
    if (kept) console.error("phone: browser key kept, its row couldn't be checked", key.sid, app.sid);
    else await undo(creds, key?.sid, app.sid);
    throw e;
  }
}

/** The key ends, and with it at once every token it signed: the founder
 *  replaced the apps' key, or phone closed. The next token makes a new one.
 *  Its secret goes first, so nothing is signed with it any more. Twilio
 *  doesn't delete it: the row keeps its SID, and the next token tries again
 *  (browserKey's read) before a new key is made. False: a token it
 *  signed may still work (Twilio still has it, or our database failed). */
export async function dropBrowserKey(env: KeyEnv, creds: TwilioCreds): Promise<boolean> {
  const r = await env.DB.prepare(`UPDATE phone_browser SET key_secret_sealed = '' WHERE account_sid = ? RETURNING key_sid, app_sid`).bind(rowOf(creds)).first<{ key_sid: string; app_sid: string }>().catch((e) => {
    // (before migration 0212 there is no key)
    if (/no such table/i.test(String(e))) return null;
    console.error("phone: browser key not ended", String(e).slice(0, 200));
    return false as const;
  });
  if (!r) return r === null;
  if (!(await undo(creds, r.key_sid, r.app_sid))) return false;
  await env.DB.prepare(`DELETE FROM phone_browser WHERE account_sid = ? AND key_sid = ?`).bind(rowOf(creds), r.key_sid).run().catch((e) => console.error("phone: browser key's row not deleted", String(e).slice(0, 200)));
  return true;
}

/** Both gone at Twilio (asked twice; not there any more is fine too)? */
async function undo(creds: TwilioCreds, keySid: string | undefined, appSid: string): Promise<boolean> {
  const gone = async (url: string, times = 2): Promise<boolean> => {
    try {
      await twilio(creds, "DELETE", url);
      return true;
    } catch (e) {
      if (e instanceof TwilioError && e.status === 404) return true;
      if (times > 1) return gone(url, times - 1);
      console.error("phone: browser key or app not deleted", url.split("/").pop(), String((e as Error)?.message || e).slice(0, 200));
      return false;
    }
  };
  const key = !keySid || (await gone(keysAt(creds, keySid)));
  return (await gone(`${TWILIO_HOSTS.api}/Accounts/${creds.user}/Applications/${appSid}.json`)) && key;
}
