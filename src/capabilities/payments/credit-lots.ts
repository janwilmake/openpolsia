// The wallet's credit as lots (Jan, 8 Dec 2026): every credit added is a
// lot with its own date; spending takes the oldest first (FIFO), and each
// lot expires its validity after it was added. What is left of a lot is
// what expires, what the founder is warned about 30 days before, and (for
// paid lots only) what is refunded when the account closes.
//
// - Validity: 24 months from when it was added (as before), and under
//   pricing v3's billing part (PRICING_V3_BILLING_FROM, the notice's date)
//   12 months, with credit added before that date counted as added on it.
// - Paid credit: top-ups, recharges, monthly top-ups (and a dispute won on
//   one of them): refunded to its payment when the account closes. Earned
//   credit (the builder share) is treated like paid credit for expiry but
//   has no payment to refund to. Bonus credit (the card-save bonus, the
//   subscribers' 2 months, an admin's adjustment, the free allowance which
//   isn't in the ledger at all) is never refunded or paid out.
// - A debit of a payment (its refund or dispute) takes from that payment's
//   own lot first; a credit back of a charge (a phone number not bought)
//   gives back to the lots its charge took from (the newest takes first).
// - Open holds (what companies drew and will book) count as spent, oldest
//   first, as before.
// Pure walk (creditLots) plus the reads; wallet.ts expireCredits books
// the expiry, billing-cycle.ts warns.

/** Ledger kinds that add credit (a lot each). */
export const CREDIT_KINDS = ["topup", "recharge", "monthly", "adjustment", "dispute_won", "builder_share", "plan_credit", "card_bonus"] as const;
/** Lots refunded to their payment when the account closes. */
export const REFUNDABLE_KINDS = ["topup", "recharge", "monthly", "dispute_won"] as const;
/** Lots never refunded or paid out. */
export const BONUS_KINDS = ["adjustment", "plan_credit", "card_bonus"] as const;

/** Credit is valid this many months after it was added; credit added
 *  before `from` counts as added then (the terms of 2027-02-01; Jan, 8 Dec
 *  2026: was 24 months, so nobody loses credit before 1 Feb 2028). */
export const CREDIT_VALID = { months: 12, from: "2027-02-01T00:00:00.000Z" } as const;

/** Credit moved to a company's ad balance (-) and back (+): ads-balance.ts
 *  topUpFromWallet. Takes from paid lots first, so a bonus never becomes
 *  ads money while the paid credit stays refundable to a card. */
export const CREDIT_TO_ADS = "ads_balance";

/** The wallet refund of a deleted account waits this long (usage booked, a recharge in flight settled, an open top-up Checkout (24 hours) paid or expired): account.ts refundClosedWallets */
export const WALLET_REFUND_DELAY_MS = 2 * 86400_000;

export interface LedgerLine {
  id: number;
  kind: string;
  amount_micros: number;
  stripe_id: string | null;
  created_at: string;
}

export interface Lot {
  id: number;
  kind: string;
  stripeId: string | null;
  /** What was added (micro-dollars) */
  micros: number;
  /** What is left of it */
  left: number;
  /** When it was added (ISO) */
  addedAt: string;
  /** When it counts as added (ISO) */
  at: string;
  /** When it expires (ISO) */
  expiresAt: string;
}

export interface ExpiryRule {
  validMonths: number;
  /** Credit added before this counts as added on it (ISO), or null */
  floor: string | null;
}

/** The rule: CREDIT_VALID (the same for everyone, flags or not). */
export function expiryRule(_env?: unknown, _now?: number): ExpiryRule {
  return { validMonths: CREDIT_VALID.months, floor: CREDIT_VALID.from };
}

/** `iso` plus `months` (UTC; the 31st of a shorter month: its last day's end). */
export function addMonths(iso: string, months: number): string {
  const d = new Date(iso);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d.getUTCDate(), last));
  return t.toISOString();
}

const isCredit = (k: string) => (CREDIT_KINDS as readonly string[]).includes(k);

/**
 * The lots of one account's ledger (its lines in the order they were
 * booked), with what is left of each: debits take the oldest lot first (a
 * payment's own refund or dispute: that payment's lot first, and what it
 * takes from others while its own credit is on ads is theirs there), credits back
 * return to the lots the last debits took from, a balance below zero is
 * paid by the next lot, and `reserved` (open holds) is taken last, oldest
 * first. Lots in order of their date (then booking).
 */
export function creditLots(lines: LedgerLine[], rule: ExpiryRule, reserved = 0): Lot[] {
  const lots: Lot[] = [];
  // (lot index, micros) per take, so a credit back can give it back
  const takes: [number, number][] = [];
  // What went to ads: what comes back from there goes back to these, not to
  // what was spent since. DEBT: to whichever lot pays the balance below zero
  const adTakes: [number, number][] = [];
  const DEBT = -1;
  let owed = 0;
  /** Up to `want` of what went to ads (the newest first) now belongs to other lots: from the entries `of`, to `to` in turn. */
  const reassign = (of: (lot: number) => boolean, to: [number, number][]) => {
    for (const [lot, micros] of to) {
      let want = micros;
      for (let k = adTakes.length - 1; k >= 0 && want > 0; k--) {
        if (!of(adTakes[k][0])) continue;
        const n = Math.min(want, adTakes[k][1]);
        adTakes[k][1] -= n;
        want -= n;
        if (adTakes[k][1]) adTakes.splice(k, 0, [lot, n]);
        else adTakes[k] = [lot, n];
      }
    }
  };
  const order = () => lots.map((_, i) => i).sort((a, b) => (lots[a].at < lots[b].at ? -1 : lots[a].at > lots[b].at ? 1 : lots[a].id - lots[b].id));
  const take = (want: number, first: number[] = [], giveBack: [number, number][] | null = takes) => {
    let need = want;
    for (const i of [...first, ...order()]) {
      if (need <= 0) break;
      const n = Math.min(need, lots[i].left);
      if (n <= 0) continue;
      lots[i].left -= n;
      giveBack?.push([i, n]);
      need -= n;
    }
    return need;
  };
  for (const l of [...lines].sort((a, b) => a.id - b.id)) {
    const amount = Math.round(Number(l.amount_micros) || 0);
    if (!amount) continue;
    if (amount > 0 && isCredit(l.kind)) {
      const at = rule.floor && l.created_at < rule.floor ? rule.floor : l.created_at;
      lots.push({ id: l.id, kind: l.kind, stripeId: l.stripe_id, micros: amount, left: amount, addedAt: l.created_at, at, expiresAt: addMonths(at, rule.validMonths) });
      // A balance below zero is paid first
      if (owed > 0) {
        const n = Math.min(owed, amount);
        lots[lots.length - 1].left -= n;
        takes.push([lots.length - 1, n]);
        owed -= n;
        reassign((i) => i === DEBT, [[lots.length - 1, n]]);
      }
    } else if (amount > 0) {
      // A charge given back (phone number not bought): to the lots the last
      // spending took from (never to a refund's, dispute's or expiry's)
      let back = amount;
      const ads = l.kind === CREDIT_TO_ADS;
      // (from ads, what belongs to the debt first: it pays it)
      if (ads) adTakes.sort((a, b) => Number(a[0] === DEBT) - Number(b[0] === DEBT));
      if (owed > 0) {
        let n = Math.min(owed, back);
        owed -= n;
        back -= n;
        // What came back from ads is used up by the debt: its lot has it as spent
        while (ads && n > 0 && adTakes.length) {
          const t = adTakes[adTakes.length - 1];
          const m = Math.min(n, t[1]);
          if (t[0] !== DEBT) takes.push([t[0], m]);
          t[1] -= m;
          n -= m;
          if (!t[1]) adTakes.pop();
        }
        // A charge given back paid it: the lots the charge took from have what comes back from ads for it
        while (!ads && n > 0 && takes.length && adTakes.some(([i]) => i === DEBT)) {
          const t = takes[takes.length - 1];
          const m = Math.min(n, t[1]);
          reassign((i) => i === DEBT, [[t[0], m]]);
          t[1] -= m;
          n -= m;
          if (!t[1]) takes.pop();
        }
      }
      const from = ads ? adTakes : takes;
      while (back > 0 && from.length) {
        const t = from[from.length - 1];
        const n = Math.min(back, t[1]);
        // (a debt nothing of the above paid: never seen, the newest credit)
        if (t[0] === DEBT) t[0] = lots.length - 1;
        lots[t[0]].left += n;
        t[1] -= n;
        back -= n;
        if (!t[1]) from.pop();
      }
    } else {
      const pinned = l.kind === "refund" || l.kind === "dispute";
      const own =
        l.kind === CREDIT_TO_ADS
          ? order().filter((i) => (REFUNDABLE_KINDS as readonly string[]).includes(lots[i].kind))
          : l.stripe_id && pinned
            ? lots.map((x, i) => (x.stripeId === l.stripe_id ? i : -1)).filter((i) => i >= 0)
            : [];
      if (pinned && own.length && adTakes.length) {
        // The payment's credit is (partly) on ads, so its refund took other
        // lots' credit: that much of what is on ads is now those lots'
        const took: [number, number][] = [];
        const short = take(-amount, own, took);
        owed += short;
        reassign((i) => own.includes(i), [...took.filter(([i]) => !own.includes(i)), ...(short ? [[DEBT, short] as [number, number]] : [])]);
      } else {
        const short = take(-amount, own, l.kind === CREDIT_TO_ADS ? adTakes : pinned || l.kind === "expiry" ? null : takes);
        owed += short;
        if (short && l.kind === CREDIT_TO_ADS) adTakes.push([DEBT, short]);
      }
    }
  }
  if (reserved > 0) take(reserved);
  return order().map((i) => lots[i]);
}

/**
 * The accounts that may have credit counted from before `cutoff` still
 * left (at least `minMicros`), by user id after `after`: credit counted
 * from before it, plus charges given back, minus all spending, expiry
 * included (refunds, disputes and credit moved to ads left out: they may
 * take newer lots), or any credit that came back from ads (spending since
 * took newer lots meanwhile). An upper bound of what creditLots finds left
 * of those lots, so no account is missed, and accounts whose old credit is
 * used up drop out in SQL.
 */
export async function expiryCandidates(db: D1Database, rule: ExpiryRule, cutoff: string, o: { minMicros: number; limit: number; userId?: string; extra?: string }): Promise<string[]> {
  const kinds = CREDIT_KINDS.map((k) => `'${k}'`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT user_id FROM wallet_ledger WHERE (?4 IS NULL OR user_id = ?4) ${o.extra ?? ""}
        GROUP BY user_id
       HAVING SUM(CASE WHEN amount_micros > 0 AND kind IN (${kinds}) THEN (CASE WHEN MAX(created_at, ?2) < ?1 THEN amount_micros ELSE 0 END)
                       WHEN amount_micros > 0 THEN amount_micros
                       WHEN kind IN ('refund', 'dispute', '${CREDIT_TO_ADS}') THEN 0
                       ELSE amount_micros END) >= ?3
           OR MAX(kind = '${CREDIT_TO_ADS}' AND amount_micros > 0) = 1
        ORDER BY user_id LIMIT ${Math.max(1, Math.floor(o.limit))}`
    )
    .bind(cutoff, rule.floor ?? "", o.minMicros, o.userId ?? null)
    .all<{ user_id: string }>();
  return (results ?? []).map((r) => r.user_id);
}

/** One account's ledger lines and open holds, as creditLots needs them. */
export async function lotsOf(db: D1Database, userId: string, rule: ExpiryRule): Promise<Lot[]> {
  const [{ results }, held] = await Promise.all([
    db.prepare(`SELECT id, kind, amount_micros, stripe_id, created_at FROM wallet_ledger WHERE user_id = ? ORDER BY id`).bind(userId).all<LedgerLine>(),
    db.prepare(`SELECT COALESCE(SUM(MAX(held_micros - booked_micros, 0)), 0) AS n FROM wallet_month WHERE user_id = ? AND closed = 0`).bind(userId).first<{ n: number }>()
  ]);
  return creditLots(results ?? [], rule, Number(held?.n) || 0);
}

/** What has expired by `now` and is still left (micro-dollars). */
export const expiredLeft = (lots: Lot[], now = Date.now()) => lots.filter((l) => Date.parse(l.expiresAt) <= now).reduce((a, l) => a + l.left, 0);

/** What expires within `days` from now (still left), and the first date. */
export function expiringSoon(lots: Lot[], now = Date.now(), days = 30): { micros: number; first: string | null } {
  const soon = lots.filter((l) => l.left > 0 && Date.parse(l.expiresAt) > now && Date.parse(l.expiresAt) <= now + days * 86400_000);
  return { micros: soon.reduce((a, l) => a + l.left, 0), first: soon.length ? soon.map((l) => l.expiresAt).sort()[0] : null };
}

/** The paid credit still left and not expired, per payment (for the
 *  refund when the account closes): its lots of one payment together.
 *  credit: what that payment added. */
export function refundableOf(lots: Lot[], now = Date.now()): { stripe_id: string; credit: number; micros: number }[] {
  const by = new Map<string, { stripe_id: string; credit: number; micros: number }>();
  for (const l of lots) {
    if (!l.stripeId || !(REFUNDABLE_KINDS as readonly string[]).includes(l.kind) || Date.parse(l.expiresAt) <= now) continue;
    const p = by.get(l.stripeId) ?? { stripe_id: l.stripeId, credit: 0, micros: 0 };
    if (l.kind !== "dispute_won") p.credit += l.micros;
    p.micros += l.left;
    by.set(l.stripeId, p);
  }
  return [...by.values()].filter((p) => p.micros > 0).reverse();
}
