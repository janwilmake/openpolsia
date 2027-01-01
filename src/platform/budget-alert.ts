// The text of the budget's card and email to the owner (CompanyDO
// budgetAlert): 80% of the included amount used, or the apps stopped.
// Companies are free: an account gets FREE_ALLOWANCE_USD of usage a month
// for all its companies together, then its wallet pays (pricing.ts).
import { FREE_ALLOWANCE_USD } from "./pricing";
import { usageAppLabel, usd, type UsageStatus } from "./usage";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
/** Used under an old plan that ended this month (or before who pays changed) */
const notCharged = (s: UsageStatus) => (s.free && s.free >= 0.005 ? ` ${usd(s.free)} of it isn't charged.` : "");
const PAUSED_PAGE = 'visitors see a "paused for this month" page';

/** The same when someone in the team pays (payer-of.ts): the payer's email,
 *  and the owner's (and the card the team sees), which says who pays and
 *  what the company used, nothing of the payer's wallet. */
export function payerAlertText(kind: "warn" | "reached", s: UsageStatus, o: { company: string; payer: string; limitUsd: number; page: string }): { payer: { title: string; line: string; next: string }; owner: { title: string; line: string; next: string } } {
  const top = s.apps[0] ? ` Most of it: ${usageAppLabel(s.apps[0].app)} (${usd(s.apps[0].usd)}).` : "";
  const cost = `${o.company}'s apps cost ${usd(s.cost)} so far this month${s.allowance ? "" : `, ${usd(s.included)} of it included`}.${notCharged(s)}${top}`;
  const limit = `${usd(o.limitUsd)} a month`;
  const free = { title: `${o.company}: this month's free usage is used up`, line: cost };
  if (kind === "warn") {
    return {
      payer: { ...free, next: `From here your wallet pays, up to your limit for it (${limit}). Its usage, your limit and card: ${o.page}` },
      owner: { ...free, next: `${o.payer} pays for it.` }
    };
  }
  const paused = { title: `${o.company}'s apps are paused`, line: `${cost} They wait: ${PAUSED_PAGE}. The website's pages and files stay online.` };
  const resets = day(s.resetsAt);
  const [why, fix] =
    s.stop === "cap"
      ? [`Your limit for it is reached (${limit}).`, `Raise it: ${o.page}`]
      : s.stop === "empty"
        ? ["Your wallet has no credit left for it.", `Add credit: ${o.page}`]
        : s.stop === "unchecked"
          ? ["We couldn't charge your wallet: a fault on our side. Our team was told.", "You don't have to do anything."]
          : ["This month's budget is used.", `Its usage: ${o.page}`];
  return {
    payer: { ...paused, line: `${paused.line} ${why}`, next: `${fix} Or it starts again on ${resets}.` },
    // (that it stopped and who can fix it; not how their wallet stands)
    owner: { ...paused, next: `${o.payer} pays for it and knows. They can fix it, you can pay instead (the company's page), or it starts again on ${resets}.` }
  };
}

/** account: the one email for all the account's companies (company-do.ts
 *  budgetAlert: a stop under the account's free allowance, not a company's
 *  own wallet cap), without one company's numbers. credit: the account's
 *  wallet has credit, so a used up allowance stops nothing. */
export function budgetAlertText(kind: "warn" | "reached", s: UsageStatus, o: { account?: boolean; credit?: boolean } = {}): { title: string; line: string; next: string } {
  const resets = day(s.resetsAt);
  const w = s.wallet;
  const top = s.apps[0] ? ` Most of it: ${usageAppLabel(s.apps[0].app)} (${usd(s.apps[0].usd)})${s.topDriver ? `, mainly ${s.topDriver.toLowerCase()}` : ""}.` : "";
  // Counted with Cloudflare's own numbers, which were higher than ours
  // (only while it counts: RECONCILE_ENFORCE)
  const cloud =
    s.cloudCost !== null && s.cost - s.markup > s.ourCost
      ? ` This uses Cloudflare's own measurement of your app databases (through ${day(s.cloudThrough + "T00:00:00Z")}), which came out higher than OpenPolsia's count (${usd(s.ourCost)}).`
      : "";
  const free = `your account's ${usd(FREE_ALLOWANCE_USD)} of free usage a month (all your companies together)`;
  const included = s.allowance ? free : `the ${usd(s.included)} included`;
  // What the founder can do next
  const next = kind === "warn"
    ? `A new month starts on ${resets}. In Claude, ask Open Polsia what costs most (appUsage)${w?.allowed ? ", or add credit (walletSettings topUp, walletSettings autoRecharge)" : ""}.`
    : !w
      ? `It starts again on ${resets}. In Claude, ask Open Polsia what costs most (appUsage).`
      : s.stop === "unchecked" || s.stop === "paused"
        ? "You don't have to do anything: our team was told and looks into it. Your apps start again once it works."
        : s.stop === "cap"
        ? `It starts again on ${resets}, or sooner with a higher wallet cap for this company (in Claude: walletSettings limits; you confirm a raise by a link). Ask Open Polsia what costs most (appUsage).`
        : `It starts again on ${resets}, or as soon as you add credit (in Claude: walletSettings topUp, or walletSettings autoRecharge). Ask Open Polsia what costs most (appUsage).`;

  // The allowance is the account's: one email for all its companies, about
  // none of them (company-do.ts budgetAlert)
  if (kind === "warn" && s.allowance && o.credit && w?.allowed) {
    return {
      title: "Your wallet credit now pays for your apps",
      line: `Your account used this month's ${usd(FREE_ALLOWANCE_USD)} of free usage (all your companies together). From here your wallet credit pays, up to each company's monthly limit. You don't have to do anything: your apps keep running while there is credit.`,
      next: `The next free usage starts on ${resets}. In Claude, ask Open Polsia what costs most (appUsage) or what is left (wallet).`
    };
  }
  if (kind === "warn" && s.allowance) {
    const after = !w
      ? `Companies your wallet doesn't pay for pause until next month once they need more: ${PAUSED_PAGE}.`
      : w.allowed
        ? `From here your prepaid wallet pays, up to each company's monthly limit; without credit apps that need more pause: ${PAUSED_PAGE}.`
        : `Apps that need more pause for now: wallet spending is paused while OpenPolsia's daily check of usage is behind, a fault on our side (your credit isn't touched): ${PAUSED_PAGE}.`;
    return { title: "This month's free usage is used up", line: `Your account's ${usd(FREE_ALLOWANCE_USD)} of free usage a month (all your companies together) is used up. ${after}`, next };
  }
  if (kind === "warn") {
    const after = !w
      ? `When it is used up they pause until next month: ${PAUSED_PAGE}.`
      : w.allowed
        ? `Above it, your prepaid wallet pays, up to ${usd(w.cap)} a month for this company; without credit they pause: ${PAUSED_PAGE}.`
        : `Above it they pause for now: wallet spending is paused while OpenPolsia's daily check of usage is behind, a fault on our side (your credit isn't touched): ${PAUSED_PAGE}.`;
    return {
      title: `Your apps used ${Math.round((s.cost / Math.max(s.included, 0.01)) * 100)}% of this month's included amount`,
      line: `Your apps cost ${usd(s.cost)} so far this month, of the ${usd(s.included)} included.${cloud}${top} ${after}`,
      next
    };
  }
  // A fault on our side leads: the wallet has credit, it may not pay now
  if (s.stop === "paused" && w) {
    const what = o.account ? "Apps in your companies that need more than their free usage" : "Your apps";
    return {
      title: "Your apps are paused: a fault on our side",
      line: `${what} are paused for now: OpenPolsia's daily check of app usage is behind, and until it runs again no wallet pays for usage (your credit isn't touched). ${o.account ? "They wait" : "They don't run until then"}: ${PAUSED_PAGE}, scheduled jobs wait. Your websites' pages and files stay online.`,
      next
    };
  }
  if (o.account) {
    const empty = s.stop === "empty";
    return {
      title: empty ? "Your apps are paused: your wallet is empty" : "Your apps are paused: this month's free usage is used",
      line: `Used up: ${free}${empty ? ", and your wallet has no credit left" : ""}. Apps ${empty ? "your wallet pays for" : "your wallet doesn't pay for"} that need more wait: ${PAUSED_PAGE}, scheduled jobs wait. Your websites' pages and files stay online. Each company's usage is on its dashboard.`,
      next
    };
  }
  const why = {
    included,
    paused: `${included}, and wallet spending is paused for now: OpenPolsia's daily check of usage is behind`,
    empty: `${included}${w && w.used > 0 ? ` and ${usd(w.used)} from your wallet` : ""}, and your wallet has no credit left`,
    cap: `${included} and this company's ${usd(w?.cap ?? 0)} monthly wallet cap`,
    unchecked: `${included}, and your wallet couldn't be charged: a fault on our side`
  }[s.stop || "included"];
  return {
    title: s.stop === "empty" ? "Your apps are paused: your wallet is empty" : s.stop === "cap" ? "Your apps are paused: this company's wallet cap is used" : s.stop === "unchecked" ? "Your apps are paused: a fault on our side" : "Your apps are paused: this month's budget is used",
    line: `Your apps cost ${usd(s.cost)} this month.${notCharged(s)} Used up: ${why}.${cloud}${top} They don't run until then: ${PAUSED_PAGE}, scheduled jobs wait. Your website's pages and files stay online.`,
    next
  };
}
