// In every email of ours the words are the link: its HTML never shows a
// written-out address, but for the ones here, with why. Checked on each email
// any check set sends (check.mjs puts this in the sender) and on every sample
// (email-layout-test.ts, email-previews.ts).
import { writtenOut } from "../src/platform/email-layout";

/** Not a page of ours: those our code links */
const THEIRS = /^https?:\/\/(?!(?:www\.)?(?:firmkit\.(?:ai|cc)|openpolsia\.com)(?:\/|$))/;
/** A page of ours */
const OURS = /^https:\/\/(?:firmkit\.(?:ai|cc)|openpolsia\.com)\//;
/** The letters one person sends another through us (PlatformEmail.sentFor) */
export const SENT_FOR = / invited you to | wants to hand .* over to you$| invites you to connect your social accounts$|^Set up payments for /;

/** Addresses that stay written out. mail: the subject; address: which */
export const WRITTEN_OUT: { mail: RegExp; address: RegExp; why: string }[] = [
  { mail: /^Weekly update/, address: /./, why: "the founder's own AI wrote it: nobody else's words hide an address" },
  { mail: /: (a post|an answer) for your .* to approve$/, address: THEIRS, why: "in the post itself, as it will go out" },
  { mail: /^(Your scheduled post|\d+ scheduled posts) didn't go out/, address: THEIRS, why: "where the networks say the rest was posted, between their own error texts" },
  { mail: /^Your ad campaign ".*": approved$/, address: THEIRS, why: "the landing page: what they approved, to the letter" },
  { mail: / invited you to /, address: THEIRS, why: "in the inviter's own words: nobody else's words hide an address" },
  { mail: SENT_FOR, address: OURS, why: "a letter one person sends another (PlatformEmail.sentFor): its one link of ours written out, as anyone's mail app does, so they see it is our site" },
  { mail: /^A report about your ads/, address: THEIRS, why: "the pages someone reported, as they wrote them" },
  { mail: /^Confirmed in the chat/, address: THEIRS, why: "an address in what they said yes to (an ad's page, a repo), to the letter" },
  { mail: /: it has its own Stripe account now$/, address: /^https:\/\/buy\.stripe\.com\//, why: "the payment links to find and replace on their site: to copy" }
];
/** Under the button, for what signs in or confirms something */
export const FULL_LINK: { mail: RegExp; why: string }[] = [
  { mail: /^(Sign in to|Inloggen bij|Anmelden bei|Connexion à|Inicia sesión en|Entrar em) /, why: "signs in: they see it is our site, and can open it in another browser" },
  { mail: /^Confirm: delete your .* account$/, why: "deletes the account: they see it is our site" },
  { mail: /^Confirm forwarding of email for /, why: "to someone who may not know us: they see where it goes" },
  { mail: /^Confirm your email address for /, why: "to someone who may not know us (a domain's registrant): they see where it goes" },
  { mail: /^We received your report/, why: "to someone who may not know us: they see where it goes" },
  { mail: / invites you to connect your social accounts$/, why: "confirms their address, to someone who may not know us" },
  { mail: /^Hand .* over to .*\?$/, why: "gives a company away: they see it is our site" }
];

/** What is wrong with this email's links, or null */
export function addressProblem(subject: string, html: string): string | null {
  const shown = writtenOut(html).find((a) => !WRITTEN_OUT.some((w) => w.mail.test(subject) && w.address.test(a)));
  if (shown) return `"${subject}" shows ${shown.slice(0, 80)}: give its words in look.links (EmailLink), or add it to WRITTEN_OUT with why`;
  if (html.includes('class="el-full"') && !FULL_LINK.some((f) => f.mail.test(subject))) return `"${subject}" writes the button's link out: add it to FULL_LINK with why`;
  return null;
}
