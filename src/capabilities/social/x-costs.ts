// What the use of X's API costs, taken from the wallet of the company's
// owner (X's price + 10%, x-price.ts), with the ledger every resold service
// uses (payments/wallet.ts chargeWallet; one recharge from the saved card
// when it is short, as unipile.ts and the app domains). Kind X_READS_KIND.
//
// Who calls X, and who pays (from X_CHARGED.from; before it nothing is
// charged here):
// - A post, each post of its thread, its first comment (social.ts publishTo,
//   publishReply) and an answer from the inbox (inbox.ts sendSocialReply):
//   xPaid. The money is taken right before X is asked and given back when X
//   refuses it or doesn't answer, so two at once can't spend one dollar and
//   a post never goes out unpaid. The charge is keyed by the card and the
//   post in it: after a crash between X's answer and our record, approving
//   again uses the charge that is there.
// - Reads someone asks for: a post's numbers (social-posts.ts), the post a
//   card quotes or answers (x-parent.ts), who liked and reposted
//   (x-engagement.ts, charged since 24 Dec 2026): what X returned, once per
//   X account, post and UTC day (as X counts: an account in two companies is
//   paid by the first that reads), the money checked before.
// - Reads we start: new mentions and DMs for the inbox (inbox-x.ts,
//   inbox-x-dm.ts): the same, and at most X_INBOX_MONTH_MICROS a company and
//   month; then they wait.
// - The name of who wrote a mention, a DM or the post a card answers or
//   quotes (x-read.ts readXNames; Jan, 30 Dec 2026: the founder pays X's
//   $0.010 + 10%, before it was on us): only of someone the company doesn't
//   know yet (x-known.ts), once per X account, person and UTC day, the
//   inbox's within the same month's most. No credit for it: the message or
//   post is read all the same, without the name.
// - No read starts a recharge: only credit that is there. What it uses does
//   bring the next recharge closer, as all use does (the pages say so).
// - Carried by us: the look at a newly connected account, whether it has X
//   Premium (a long text or a video), and deleting.
import { capDay, freeKey, releaseDailyAmount, reserveDailyAmount, reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { userOfScope } from "./personal";
import { chargeWallet, money, walletNumbers } from "../payments/wallet";
import { rechargeNow } from "../payments/wallet-stripe";
import { pausedRefusal } from "../payments/billing-state";
import { X_ANSWER_MICROS, X_DM_MICROS, X_DM_READ_MICROS, X_FROM_LABEL, X_NAME_READ_MICROS, X_POST_MICROS, X_POST_READ_MICROS, X_PROFILE_READ_MICROS, X_READS_KIND, X_READS_LABEL, isX, xCharged, xPartCost, xPrice, type XLink } from "./x-price";

/** Until X_CHARGED.from we pay: X posts with a link (X's dear ones, $0.20)
 *  per person's companies and UTC day, and for the platform */
export const X_FREE_LINK_POSTS = 10;
export const X_FREE_LINK_POSTS_PLATFORM = 200;
/** What the inbox's own reads of X may cost a company a month ($3: about
 *  545 mentions, or 270 DMs; 181 mentions by as many new people, with their names) */
export const X_INBOX_MONTH_MICROS = 3_000_000;

/** Who pays: the company's owner; for a person's own account (its scope) that person */
const ownerOf = async (db: D1Database, companyId: string): Promise<string | null> =>
  userOfScope(companyId) ?? (await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>())?.user_id ?? null;

/** The owner's credit pays `micros` as it is now (all a read may use) */
export const hasCredit = async (db: D1Database, ownerId: string, micros: number): Promise<boolean> => micros <= 0 || (await walletNumbers(db, ownerId)).available >= micros;
/** ... or does after one recharge from the saved card (posts and answers) */
async function canPay(env: Env, ownerId: string, micros: number): Promise<boolean> {
  if (await hasCredit(env.DB, ownerId, micros)) return true;
  const rc = await rechargeNow(env, ownerId, Date.now(), { needCents: Math.ceil(micros / 10_000) }).catch(() => "failed" as const);
  return rc === "charged" && (await hasCredit(env.DB, ownerId, micros));
}

const short = (micros: number) =>
  `This costs ${xPrice(micros)} on X (X's price + 10%) and the company's usage wallet can't pay it: nothing was sent. The founder adds credit (walletSettings topUp) or turns on auto-recharge, then approves it again.`;
const dayFull = (n: number) => `X: at most ${n} posts with a link or a quote a day (UTC) while they are free, until ${X_FROM_LABEL}. Approve again tomorrow, or leave the links out.`;
const OURS_FULL = "Posts with a link on X are paused for today on our side. Approve again tomorrow, or leave the link out.";

// ---------- Posts and answers ----------

interface Charge {
  ref: string;
  userId: string;
  /** What the try took, and what of it isn't given back */
  micros: number;
  left: number;
}
/** The charges of one post (refs `<key>:<try>`, what was given back of one
 *  `<key>:<try>:less` and `:back`): the one still open, and the next try's number */
async function charges(db: D1Database, key: string): Promise<{ open: Charge | null; next: number }> {
  // A range on the UNIQUE ref (its index), not LIKE
  const { results } = await db.prepare(`SELECT ref, user_id, amount_micros FROM wallet_ledger WHERE ref >= ? AND ref < ?`).bind(`${key}:`, `${key}:~`).all<{ ref: string; user_id: string; amount_micros: number }>();
  const rows = results ?? [];
  const tries = rows
    .filter((r) => /^\d+$/.test(r.ref.slice(key.length + 1)))
    .map((t) => ({ ref: t.ref, userId: t.user_id, micros: -Number(t.amount_micros), left: rows.reduce((sum, r) => (r.ref === t.ref || r.ref.startsWith(`${t.ref}:`) ? sum - Number(r.amount_micros) : sum), 0) }));
  return { open: tries.find((t) => t.left > 0) ?? null, next: tries.length };
}
const giveBack = async (db: D1Database, companyId: string, c: Charge, why: string) => {
  await chargeWallet(db, { userId: c.userId, companyId, kind: X_READS_KIND, micros: -c.left, ref: `${c.ref}:back`, note: `${X_READS_LABEL}: ${why}, given back`, prepaid: false }).catch((e) =>
    // The charge stays open: approving again uses it
    console.error("x cost not given back", companyId, String((e as Error)?.message || e).slice(0, 160))
  );
};

/** Send something to X, paid. key: what it is (a retry of the same finds its
 *  own charge). The answer's linked: whether X made a link of a "maybe". */
export async function xPaid<T extends object>(
  env: Env,
  companyId: string,
  o: { key: string; micros: number; link?: XLink; what: string },
  send: () => Promise<(T & { linked?: boolean }) | { error: string }>
): Promise<T | { error: string }> {
  const db = env.DB;
  if (!xCharged()) return freeFor(env, companyId, o.link, send);
  let charge: Charge;
  try {
    const owner = await ownerOf(db, companyId);
    if (!owner) return { error: "No such company." };
    const paused = await pausedRefusal(env, owner);
    if (paused) return { error: paused };
    let { open, next } = await charges(db, o.key);
    // The post changed since, or the company did: that charge isn't this one's
    if (open && (open.micros !== o.micros || open.userId !== owner)) {
      await giveBack(db, companyId, open, "a post that changed");
      open = null;
    }
    charge = open ?? { ref: `${o.key}:${next}`, userId: owner, micros: o.micros, left: o.micros };
    if (!open) {
      const take = () => chargeWallet(db, { userId: owner, companyId, kind: X_READS_KIND, micros: o.micros, ref: charge.ref, note: `${X_READS_LABEL}: ${o.what}`, prepaid: true });
      let r = await take();
      if (r === "short" && (await canPay(env, owner, o.micros))) r = await take();
      if (r === "short") return { error: short(o.micros) };
      if (r === "dup") return { error: "This is being sent to X already." };
    }
  } catch (e) {
    console.error("x cost not taken", companyId, String((e as Error)?.message || e).slice(0, 160));
    return { error: "The wallet couldn't be charged right now: nothing was sent to X. Approve again in a minute." };
  }
  let out: (T & { linked?: boolean }) | { error: string };
  try {
    out = await send();
  } catch (e) {
    await giveBack(db, companyId, charge, "not sent");
    throw e;
  }
  if ("error" in out) await giveBack(db, companyId, charge, "not sent");
  // A name with a dot X made no link of, or didn't say so: an ordinary post
  else if (o.link === "maybe" && !out.linked) {
    const less = xPartCost("https://x.com").micros - X_POST_MICROS;
    await chargeWallet(db, { userId: charge.userId, companyId, kind: X_READS_KIND, micros: -less, ref: `${charge.ref}:less`, note: `${X_READS_LABEL}: no link in the post, the difference given back`, prepaid: false }).catch((e) =>
      console.error("x cost difference not given back", companyId, String((e as Error)?.message || e).slice(0, 160))
    );
  }
  return out;
}

/** Until X_CHARGED.from: on us, X's dear posts within the day's most */
async function freeFor<T extends object>(env: Env, companyId: string, link: XLink | undefined, send: () => Promise<T | { error: string }>): Promise<T | { error: string }> {
  if (!link || link === "no") return send();
  const day = capDay();
  const own = await freeKey(env.DB, "x_link_post", companyId);
  if (!(await reserveDailyLimit(env.DB, own, X_FREE_LINK_POSTS))) return { error: dayFull(X_FREE_LINK_POSTS) };
  const back = () => releaseDailyAmount(env.DB, own, 1, day);
  if (!(await reserveDailyLimit(env.DB, "x_link_post", X_FREE_LINK_POSTS_PLATFORM))) {
    await back();
    return { error: OURS_FULL };
  }
  const out = await send();
  if ("error" in out) await Promise.all([back(), releaseDailyAmount(env.DB, "x_link_post", 1, day)]);
  return out;
}

/** The key of one post of a card (part 0: the post, then its replies) */
export const postKey = (companyId: string, card: string, channel: string, part: number) => `x_post:${companyId}:${card}:${channel}:${part}`;

/** Why a card's posts on X can't be paid now, all of them together, or null:
 *  asked before the first one goes out, so a thread doesn't stop half-way */
export async function xCantPay(env: Env, companyId: string, parts: { channel: string; text: string; payload: Record<string, unknown> }[]): Promise<string | null> {
  const costs = parts.filter((p) => isX(p.channel)).map((p) => xPartCost(p.text, p.payload));
  if (!costs.length) return null;
  if (!xCharged()) {
    // A planned post: the free ones of the day it goes out (counted again then)
    const at = Math.max(Date.now(), ...parts.map((p) => Date.parse(String(p.payload.scheduledAt)) || 0));
    const links = xCharged(at) ? 0 : costs.filter((c) => c.link !== "no").length;
    if (!links) return null;
    const used = await env.DB.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = ?`).bind(capDay(at), await freeKey(env.DB, "x_link_post", companyId)).first<{ n: number }>().catch(() => null);
    return (Number(used?.n) || 0) + links > X_FREE_LINK_POSTS ? dayFull(X_FREE_LINK_POSTS) : null;
  }
  const owner = await ownerOf(env.DB, companyId);
  if (!owner) return "No such company.";
  const need = costs.reduce((sum, c) => sum + c.micros, 0);
  return (await pausedRefusal(env, owner)) ?? ((await canPay(env, owner, need)) ? null : short(need));
}

/** A rejected card: a charge whose post was cut off (the object restarted
 *  while it was sent) and isn't on the card is given back */
export async function xDropped(env: Env, companyId: string, card: string, payload: Record<string, any>): Promise<void> {
  if (!xCharged()) return;
  for (const ch of (Array.isArray(payload.channels) ? payload.channels.map(String) : []).filter(isX)) {
    const { open } = await charges(env.DB, postKey(companyId, card, ch, payload._posted?.[ch] ? payload._refs?.[ch]?.length ?? 1 : 0));
    if (open) await giveBack(env.DB, companyId, open, "a post that didn't go out");
  }
}

/** For the agent that proposes something that costs on X: the wallet can't
 *  pay it as it is now (nothing is refused yet, nothing charged) */
export async function xShortNote(env: Env, companyId: string, micros: number): Promise<string | null> {
  if (!xCharged() || !micros) return null;
  const owner = await ownerOf(env.DB, companyId);
  if (!owner || (await walletNumbers(env.DB, owner)).available >= micros) return null;
  return "The wallet can't pay it now: the founder adds credit (walletSettings topUp) before it goes out, unless auto-recharge is on.";
}

/** What an answer from the inbox costs */
export const answerMicros = (dm: boolean) => (dm ? X_DM_MICROS : X_ANSWER_MICROS);

// ---------- Reads someone asked for ----------

/** What X returned of one post on one UTC day: the post (0 or 1) and the profiles per list */
export interface XReads {
  post: number;
  likes: number;
  reposts: number;
}
export const NONE: XReads = { post: 0, likes: 0, reposts: 0 };
/** What these reads cost the company (micro-dollars, X's price + 10%) */
export const xReadsMicros = (r: XReads): number => r.post * X_POST_READ_MICROS + (r.likes + r.reposts) * X_PROFILE_READ_MICROS;
export const most = (a: XReads, b: XReads): XReads => ({ post: Math.max(a.post, b.post), likes: Math.max(a.likes, b.likes), reposts: Math.max(a.reposts, b.reposts) });
/** The ledger refs of one post's reads on one day: x_reads:<X account>:<post>:<day>:<post>:<likes>:<reposts>, the day's most so far */
export const readsRef = (accountId: string, postId: string, day: string) => `x_reads:${accountId}:${postId}:${day}:`;

/** What was already paid for this post's reads today (the most of each its rows hold), and how many rows that is */
export async function paidToday(db: D1Database, prefix: string): Promise<XReads & { rows: number }> {
  // A range on the UNIQUE ref (its index), not LIKE
  const { results } = await db.prepare(`SELECT ref FROM wallet_ledger WHERE ref >= ? AND ref < ?`).bind(prefix, `${prefix}~`).all<{ ref: string }>();
  let out = NONE;
  for (const r of results ?? []) {
    const m = /^(\d+):(\d+):(\d+)$/.exec(r.ref.slice(prefix.length));
    if (m) out = most(out, { post: Number(m[1]), likes: Number(m[2]), reposts: Number(m[3]) });
  }
  return { ...out, rows: results?.length ?? 0 };
}

/** Tries at booking one read when others of the same post book at the same time */
const BOOK_TRIES = 6;

/** Book what X returned (never more), less what this post's reads paid today
 *  already (X counts each once a day), to the owner's wallet: one row. Not
 *  prepaid: the reads happened (hasCredit checked first). Reads that overlap
 *  (a post's numbers and who liked it) don't pay for the same thing twice: a
 *  row is booked only if none came since we looked, else we look again; after
 *  BOOK_TRIES it is on us. what: for a read of the post alone. The
 *  micro-dollars charged (0: nothing new, or the ledger didn't take it) and
 *  the reads they paid for. */
export async function chargeXReads(
  db: D1Database,
  o: { ownerId: string; companyId: string; accountId: string; postId: string; day: string; read: XReads; what?: string; now?: number }
): Promise<{ micros: number; paid: XReads }> {
  const prefix = readsRef(o.accountId, o.postId, o.day);
  for (let i = 0; i < BOOK_TRIES; i++) {
    const before = await paidToday(db, prefix);
    const total = most(before, o.read);
    const paid = { post: total.post - before.post, likes: total.likes - before.likes, reposts: total.reposts - before.reposts };
    const micros = xReadsMicros(paid);
    if (micros <= 0) return { micros: 0, paid: NONE };
    const profiles = paid.likes + paid.reposts;
    const r = await chargeWallet(db, {
      userId: o.ownerId,
      companyId: o.companyId,
      kind: X_READS_KIND,
      micros,
      ref: `${prefix}${total.post}:${total.likes}:${total.reposts}`,
      note: `${X_READS_LABEL}: ${o.what ?? `who liked and reposted a post (${profiles} profile${profiles === 1 ? "" : "s"}${paid.post ? " and the post" : ""})`}, ${o.day}`,
      day: o.day,
      prepaid: false,
      now: o.now,
      seen: { prefix, rows: before.rows }
    });
    if (r === "charged") return { micros, paid };
  }
  console.error("x reads not booked: others of the same post kept coming in between", o.companyId);
  return { micros: 0, paid: NONE };
}

/** The standard line of a wallet that can't pay (as app-user-domains.ts) */
export const walletShort = (micros: number) =>
  `The company's usage wallet can't pay for these X reads (up to ${money(Math.max(micros, 10_000) / 1_000_000)}, X's price + 10%): the founder adds credit (walletSettings topUp). Reads on X never charge the card by themselves.`;

/** Before n posts (or, each: something else) are read: why they can't be
 *  paid, or null. (As if none was read today yet: a cent more at most.) */
export async function xReadRefusal(env: Env, companyId: string, n: number, each = X_POST_READ_MICROS): Promise<string | null> {
  if (!xCharged() || !n) return null;
  const owner = await ownerOf(env.DB, companyId);
  if (!owner) return "No such company.";
  return (await pausedRefusal(env, owner)) ?? ((await hasCredit(env.DB, owner, n * each)) ? null : walletShort(n * each));
}
/** The posts X returned, booked: what they cost (0 before X_CHARGED.from).
 *  The reads happened: the ledger's trouble is logged, never thrown. */
export async function bookPostReads(env: Env, companyId: string, accountId: string, ids: readonly string[], what: string): Promise<number> {
  if (!xCharged() || !ids.length) return 0;
  const day = capDay();
  let sum = 0;
  try {
    const ownerId = await ownerOf(env.DB, companyId);
    if (!ownerId) return 0;
    for (const postId of new Set(ids)) sum += (await chargeXReads(env.DB, { ownerId, companyId, accountId, postId, day, read: { ...NONE, post: 1 }, what })).micros;
  } catch (e) {
    console.error("x reads not booked", companyId, String((e as Error)?.message || e).slice(0, 160));
  }
  return sum;
}

// ---------- Reads we start: the inbox ----------

export const X_INBOX_NO_MONEY = "New X mentions and DMs aren't read now: the company's usage wallet has no credit for them. The founder adds credit (walletSettings topUp), and the newest 60 come within the hour.";
export const X_INBOX_MONTH_FULL = `New X mentions and DMs aren't read until next month: reading them cost ${money(X_INBOX_MONTH_MICROS / 1_000_000)} this month, the most we let it. Then the newest 60 come; look in the X app until then.`;
export const X_INBOX_NO_NAMES = "Who wrote some new X messages isn't shown: the company's usage wallet has no credit for the names, or the inbox's most for this month is used.";
/** The month's counter in daily_cap: a day no month ends after, so it is pruned with the month */
const monthKey = (now = Date.now()) => `${capDay(now).slice(0, 7)}-31`;
const inboxKey = (companyId: string) => `x_inbox:${companyId}`;

/** Room for the inbox's next read: the largest of `sizes` that this month's
 *  most and the credit there is allow (size 0: none, and why). done: what
 *  was booked for it; the rest of the room is given back. */
export async function xInboxRoom(env: Env, companyId: string, each: number, sizes: readonly number[]): Promise<{ size: number; note?: string; done: (booked: number) => Promise<void> }> {
  const none = async () => {};
  if (!xCharged()) return { size: sizes[0], done: none };
  const owner = await ownerOf(env.DB, companyId);
  if (!owner || (await pausedRefusal(env, owner))) return { size: 0, note: X_INBOX_NO_MONEY, done: none };
  const { available } = await walletNumbers(env.DB, owner);
  const month = monthKey();
  for (const size of sizes) {
    if (available < size * each) continue;
    if (!(await reserveDailyAmount(env.DB, inboxKey(companyId), size * each, X_INBOX_MONTH_MICROS, month))) continue;
    return { size, done: (booked) => releaseDailyAmount(env.DB, inboxKey(companyId), Math.max(0, size * each - booked), month) };
  }
  return { size: 0, note: available < sizes[sizes.length - 1] * each ? X_INBOX_NO_MONEY : X_INBOX_MONTH_FULL, done: none };
}

/** What X returned one by one, booked: each id once a UTC day per X account,
 *  as X counts them. What they cost (0 before X_CHARGED.from); the ledger's
 *  trouble is logged, never thrown. */
async function bookEach(env: Env, companyId: string, ids: readonly string[], o: { ref: string; each: number; what: string }): Promise<number> {
  if (!xCharged() || !ids.length) return 0;
  const day = capDay();
  let sum = 0;
  try {
    const userId = await ownerOf(env.DB, companyId);
    if (!userId) return 0;
    for (const id of new Set(ids)) if ((await chargeWallet(env.DB, { userId, companyId, kind: X_READS_KIND, micros: o.each, ref: `${o.ref}:${id}:${day}`, note: `${X_READS_LABEL}: ${o.what}, ${day}`, day, prepaid: false })) === "charged") sum += o.each;
  } catch (e) {
    console.error("x reads not booked", companyId, String((e as Error)?.message || e).slice(0, 160));
  }
  return sum;
}
/** The DM events X returned */
export const bookDmReads = (env: Env, companyId: string, accountId: string, events: readonly string[]) =>
  bookEach(env, companyId, events, { ref: `x_dm:${accountId}`, each: X_DM_READ_MICROS, what: "a DM read for the inbox" });
/** The people X named */
export const bookNameReads = (env: Env, companyId: string, accountId: string, people: readonly string[]) =>
  bookEach(env, companyId, people, { ref: `x_name:${accountId}`, each: X_NAME_READ_MICROS, what: "the name of who wrote a message or post" });
