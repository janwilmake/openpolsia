// Mail and cards: sendMail, readMail, listMail, proposeCard, listCards,
// draftReply and markNoReply. Mail from outside comes between untrusted
// markers (cards.ts).
import { tool } from "ai";
import { z } from "zod/v4";
import { replyFromFor, resolveFrom, sendCompanyEmail, shortHash, singleAddress, verifiedMailDomains } from "../../capabilities/email/mail";
import { companyBrand } from "../../platform/brand";

/** sendMail: the same email to the same address this soon is a retry */
const DUPLICATE_MS = 10 * 60_000;
import { COLD_MAIL_REFUSAL, CONTACTED_VIA_HINT, ELSEWHERE_LIMITS, blockForFounder, markSaidNo } from "../../capabilities/email/outreach";
import { CARD_KINDS, POST_CHANNELS, TIKTOK_PRIVACY, createCard, draftReply, emailForAI, emailMeta, isTrustedEmail, listCards, markNoReply, waitingReplyEmails, wrapUntrusted } from "../../platform/cards";
import { YOUTUBE_PRIVACY } from "../../capabilities/social/post-settings";
import { emailColleagues } from "../../capabilities/social/social-team";
import { postImagesAtProposal } from "../../capabilities/social/social";
import { docImage } from "../../capabilities/social/social-meta";
import { siteOf, type ToolContext } from "./context";
import { isWeeklyUpdateMail, recordWeeklyUpdate } from "../../platform/weekly-review";
// Muse: only the cards about email (mcp-no-money.ts)
import { museCard } from "../mcp-no-money";
import { MUSE_SECRET_REFUSAL, museSecretIn, museTokensOf } from "../muse-files";

export function mailTools(ctx: ToolContext) {
  const sql = ctx.sql;
  /** Muse: an email or card that holds a secret preview address is off-limits as a whole (muse-files.ts) */
  const secret = (item: unknown) => ctx.mcp?.noMoney === "Muse" && museSecretIn(JSON.stringify(item), museTokensOf(ctx));
  const site = () => siteOf(ctx);
  return {
    sendMail: tool({
      description:
        "Send an email from the company. Without from, it goes out from the company's default address (whoami). from may be any address on one of the company's verified own email domains (e.g. sales@example.com; mailDomainStatus lists them). Daily limit per company, whatever the address. " +
        `Only to people who wrote to the company, signed up on its site, bought from it, are in its team, or contacted the founder elsewhere (contactedVia; at most ${ELSEWHERE_LIMITS.daily} a day). No cold email: a first email or a follow-up to anyone else is refused; write it for the founder to send from their own mailbox, through their own Google or Microsoft connection in this chat (don't send it through an app's email instead). To a sign-up or with contactedVia OpenPolsia adds a link to stop. ` +
        "A reply to a copy (listMail copy) is refused: OpenPolsia can't send as that mailbox.",
      inputSchema: z.object({
        to: z.string().describe("Recipient email address"),
        subject: z.string().describe("Email subject"),
        body: z.string().describe("Email body (plain text)"),
        from: z.string().optional().describe("Address to send from, on a verified own email domain of the company; leave out for the default address"),
        contactedVia: z
          .string()
          .max(80)
          .optional()
          .describe(
            'Only for someone who contacted the company or the founder elsewhere (WhatsApp, a call, in person, social media, the founder\'s own mailbox, an app): how, in a few words, e.g. "WhatsApp, 12 Dec, asked about prices". When you don\'t know, ask the founder; never guess or make it up, and never use it for a list or an address you found. Kept in the company\'s activity'
          )
      }),
      execute: async ({ to, subject, body, from, contactedVia }) => {
        // The same email again within 10 minutes: said so, not sent again
        // (a retry after a timeout); one Resend may have sent without us
        // seeing the answer goes once too (the idempotency key, same window)
        const recipient = singleAddress(to);
        const bucket = Math.floor(Date.now() / DUPLICATE_MS);
        // (From the same address: the one it would go out from)
        const fromAsked = resolveFrom(ctx.companySlug, await verifiedMailDomains(ctx.db, ctx.companyId), from, await companyBrand(ctx.db, ctx.companyId));
        const fromAddr = "address" in fromAsked ? fromAsked.address : "";
        const dup = recipient && fromAddr
          ? ([...sql.exec(
              "SELECT id, created_at FROM email WHERE origin = 'sent' AND to_addr = ? AND from_addr = ? AND subject = ? AND (body = ? OR substr(body, 1, ?) = ?) AND created_at > ? ORDER BY created_at DESC LIMIT 1",
              recipient,
              fromAddr,
              subject,
              body,
              body.length,
              body,
              new Date(Date.now() - DUPLICATE_MS).toISOString()
            )][0] as { id: string; created_at: string } | undefined)
          : undefined;
        if (dup) return { duplicate: true, email_id: dup.id, note: `The same email went to ${recipient} at ${dup.created_at}; not sent again. Change the text to send another.` };
        const idempotencyKey = `mail-${ctx.companyId}-${bucket}-${await shortHash(`${to}\n${subject}\n${body}\n${from || ""}`)}`;
        const out = await sendCompanyEmail(ctx, { to, subject, body, ...(from ? { from } : {}) }, { idempotencyKey, contactedVia, freeLimit: ctx.mcp?.noMoney === "Muse" });
        if ("error" in out && out.error === COLD_MAIL_REFUSAL) return { error: `${COLD_MAIL_REFUSAL} ${CONTACTED_VIA_HINT}` };
        if ("sent" in out) ctx.onDataChange?.("email");
        // A weekly review set up before sendWeeklyUpdate emails the founder
        // this way: it counts as set up too (weekly-review.ts)
        if ("sent" in out && ctx.mcp && isWeeklyUpdateMail(to, subject, ctx.userEmail)) {
          await recordWeeklyUpdate(ctx.db, ctx.companyId).catch(() => {});
        }
        return out;
      }
    }),

    readMail: tool({
      description: "Read a specific email by ID",
      inputSchema: z.object({
        id: z.string().describe("Email ID to read")
      }),
      execute: async ({ id }) => {
        const email = [...sql.exec("SELECT * FROM email WHERE id = ?", id)][0];
        if (!email) return { error: "Email not found" };
        if (secret(email)) return { error: MUSE_SECRET_REFUSAL };
        // Mail from outside the company: its text inside untrusted markers
        return isTrustedEmail(email, ctx.userEmail) ? email : emailForAI(email);
      }
    }),

    listMail: tool({
      description:
        "List emails, newest first. With needsReply: only the customer emails waiting for a reply, oldest first. Mail from outside shows its subject inside untrusted markers; readMail has the text. outreach \"reply\": an answer to a first email the company sent them earlier; \"said_no\": they said no (never write to them again). copy \"received\" or \"sent\": a copy of mail to or from copy_of's own mailbox (not to the company): never answered from the company, never waits for a reply.",
      inputSchema: z.object({
        limit: z.number().default(20).describe("Max emails to return"),
        needsReply: z.boolean().optional().describe("Only customer emails waiting for a reply (oldest first)")
      }),
      execute: async ({ limit, needsReply }) => {
        const rows = needsReply
          ? waitingReplyEmails(sql, limit)
          : [...sql.exec("SELECT * FROM email ORDER BY created_at DESC LIMIT ?", limit)];
        return { emails: rows.map((e: any) => (secret(e) ? { id: e.id, created_at: e.created_at, hidden: MUSE_SECRET_REFUSAL } : isTrustedEmail(e, ctx.userEmail) ? e : emailMeta(e))) };
      }
    }),

    proposeCard: tool({
      description:
        "Put something the founder must do or decide in their approvals as a card (pendingApprovals): a post to publish, an offer or price, a decision. A reply to a customer email: draftReply. Keep it short and ready to use. A post is never posted by this call: only the founder's approval posts it, from the accounts connected with connectSocial. " +
        "Per network: X 280 characters, Bluesky 300, Threads 500, Mastodon the server's limit (usually 500), LinkedIn (profile or company page) 3,000, Instagram 2,200 and always an image or video (payload.media), a Facebook Page text or one photo, " +
        "YouTube a video (payload.video; description 5,000 bytes; the founder chooses youtube.privacyStatus), Reddit a title (300) and the subreddit the founder names, Pinterest one image (500 characters), Telegram 4,096 (1,024 with media), Discord 2,000.",
      inputSchema: z.object({
        kind: z.enum(CARD_KINDS).describe("post, email_reply, decision or other"),
        title: z.string().describe("Short title, e.g. 'Reply to Anna about pricing' (max 120 chars)"),
        body: z.string().default("").describe("One or two lines of context for the founder: why, and what happens when they approve"),
        payload: z
          .object({
            to: z.string().optional().describe("email_reply: recipient address"),
            subject: z.string().optional().describe("email_reply: subject"),
            body: z.string().optional().describe("email_reply: the full draft email (plain text)"),
            inReplyToEmailId: z.string().optional().describe("email_reply: id of the email being answered (fills in to and subject when omitted)"),
            text: z.string().optional().describe("post: the exact text to post"),
            link: z.string().optional().describe("post: a link to share, usually the company website"),
            title: z.string().optional().describe("post: a title for Reddit, a Pin or a YouTube video"),
            media: z
              .array(z.string())
              .optional()
              .describe(
                'post: images or videos to post with it, paths as listFiles shows them (uploaded images and company files), e.g. ["posts/launch.jpg"]; up to 10. X up to 4 images (JPEG, PNG, GIF, WebP; 5 MB each), Bluesky up to 4 (JPEG, PNG, WebP; 1 MB each), LinkedIn (profile or page) JPEG, PNG or GIF images; no video on these three. Instagram needs one (JPEG, or MP4/MOV), Threads takes JPEG/PNG and MP4/MOV, a Facebook Page one JPEG/PNG photo, Mastodon up to 4 images or one video'
              ),
            alt: z.array(z.string()).optional().describe("post: alt text for each image in media, same order (X, Bluesky, LinkedIn); describe what the image shows"),
            channels: z
              .array(z.string())
              .optional()
              .describe(
                `post: where it goes: networks (${POST_CHANNELS.join(", ")}: the founder's own account there) and/or accounts by id from listSocialAccounts (e.g. linkedin:3fa9c2d1e0: a colleague's, or another of the founder's). Default all networks but tiktok, youtube, pinterest, telegram and discord (those only when named; instagram only with media). On approval it is posted where an account is connected; the rest get links for the founder (Instagram, linkedin_page, mastodon and discord have none). A colleague's account: they get an email to approve it (or the founder approves)`
              ),
            video: z.string().optional().describe("post on tiktok or youtube: the video, a company file's path as listFiles gives it (MP4, MOV or WebM; text is its caption or description)"),
            youtube: z
              .object({
                privacyStatus: z.enum(YOUTUBE_PRIVACY).optional().describe("Who can see it: the founder's choice (no default: never choose it yourself)"),
                title: z.string().optional().describe("The video's title (100 characters; else payload.title, else the text's first line)"),
                madeForKids: z.boolean().optional().describe("Made for kids: only as the founder says")
              })
              .optional()
              .describe("post on youtube: the founder's choices, asked first. Missing choices: decideCard youtube"),
            reddit: z
              .object({
                subreddit: z.string().optional().describe('The subreddit the founder named, e.g. "SaaS" (they read its rules; many ban self-promotion or AI-written posts). Without one Reddit stays a link'),
                kind: z.enum(["link", "self"]).optional().describe("link (the card's link; default when there is one) or self (a text post)")
              })
              .optional()
              .describe("post on reddit: where and how"),
            scheduledAt: z
              .string()
              .optional()
              .describe('post: when it goes out, ISO with its offset (e.g. "2026-12-08T09:00:00+01:00"), at most 90 days ahead: the founder\'s approval then schedules it instead of posting at once. Only a time the founder chose'),
            timeZone: z.string().optional().describe("post: the founder's IANA time zone (e.g. Europe/Amsterdam), so its time reads in it; remembered for the company"),
            thread: z
              .array(z.string())
              .optional()
              .describe("post: the posts after the first (up to 10), as replies in order on X, Bluesky, Threads and Mastodon; elsewhere they join the post's text. Each fits the network's length"),
            firstComment: z
              .string()
              .optional()
              .describe("post: a reply posted right after it (e.g. the link), on X, Bluesky, Threads and Mastodon; a comment on LinkedIn, a LinkedIn page (and a Facebook Page that allows it); elsewhere it joins the text"),
            tiktok: z
              .object({
                privacy_level: z.enum(TIKTOK_PRIVACY).optional().describe("Who can see it: the founder's choice from the options listSocialAccounts shows for TikTok (no default: never choose it yourself)"),
                allow_comment: z.boolean().optional().describe("Comments on: only if the founder turns them on"),
                allow_duet: z.boolean().optional().describe("Duets on: only if the founder turns them on"),
                allow_stitch: z.boolean().optional().describe("Stitches on: only if the founder turns them on"),
                brand_organic: z.boolean().optional().describe("It promotes the founder's own business (labeled Promotional content)"),
                brand_content: z.boolean().optional().describe("A paid partnership for a third party (labeled Paid partnership; can't be private)"),
                is_aigc: z.boolean().optional().describe("Made with AI (labeled AI-generated)")
              })
              .optional()
              .describe(
                "post on tiktok: TikTok's settings, each as the founder said: ask them first (TikTok requires their own choice). Before they approve, show them the video (fileLink) and tell them: By posting, you agree to TikTok's Music Usage Confirmation. Missing choices: decideCard tiktok"
              )
          })
          .passthrough()
          .default({})
          .describe("Kind-specific data. decision/other may carry any small fields, e.g. {price, offer}")
      }),
      execute: async ({ kind, title, body, payload }) => {
        // Images for X, Bluesky and LinkedIn: each network's rules, now
        const images = kind === "post" ? await postImagesAtProposal(ctx.env, ctx.companyId, payload as Record<string, unknown>, (p) => docImage(sql, p)) : {};
        if ("error" in images) return images;
        const made = createCard(sql, site(), { kind, title, body, payload }, ctx.mcp ? "mcp" : "operator");
        if (!("card" in made)) return made;
        const out = images.note ? { ...made, mediaNote: images.note } : made;
        ctx.onDataChange?.("card");
        // Colleagues' accounts on a post: each colleague gets their approval link (social-team.ts)
        if (out.card.kind === "post") {
          const sent = await emailColleagues(ctx, out.card).catch(() => ({ emailed: [] as string[], notEmailed: [] as string[], unconfirmed: [] as string[], unknown: [] as string[] }));
          if (sent.emailed.length || sent.notEmailed.length || sent.unconfirmed.length || sent.unknown.length) {
            return {
              ...out,
              ...(sent.emailed.length ? { approvalEmailed: sent.emailed } : {}),
              ...(sent.unconfirmed.length ? { emailNotConfirmed: sent.unconfirmed, confirmNote: "Their email isn't confirmed yet: no post goes there until they use the invite email's link (it lists this post for them); the founder can approve meanwhile." } : {}),
              ...(sent.notEmailed.length ? { notEmailed: sent.notEmailed, note: "Not emailed (no email, or the day's limit): the founder approves those." } : {}),
              ...(sent.unknown.length ? { unknownAccounts: sent.unknown, warning: "No connected account has these ids (listSocialAccounts): they stay links unless fixed (decideCard edit can't change channels: propose a new card)." } : {})
            };
          }
        }
        return out;
      }
    }),

    listCards: tool({
      description:
        "List the founder's cards: the ones waiting for them first, then the 20 most recently decided (status approved, rejected or done; result holds their answer or the email send result).",
      inputSchema: z.object({}),
      // A reply card drafted from a customer email holds text from outside:
      // the agent gets it between untrusted markers
      execute: async () => {
        const fromOf = (c: any) => (c.origin === "meeting" ? "a follow-up card drafted from a call" : "a reply card drafted from a customer email");
        return {
          cards: listCards(sql, site()).filter((c: any) => ctx.mcp?.noMoney !== "Muse" || (museCard(c) && !secret(c))).map((c: any, _i: number, _a: any[], from = fromOf(c)) =>
            c.origin === "customer_email" || c.origin === "meeting"
              ? {
                  ...c,
                  title: wrapUntrusted(`title of ${from}`, String(c.title ?? "")),
                  body: wrapUntrusted(`body of ${from}`, String(c.body ?? "")),
                  payload: wrapUntrusted(`payload of ${from}`, JSON.stringify(c.payload ?? {}))
                }
              : c
          )
        };
      }
    }),

    draftReply: tool({
      description:
        "Draft a reply to a customer email that waits for one (needs_reply in listMail). It becomes an email_reply card in pendingApprovals; the founder edits and sends it. It goes out from the address the customer wrote to when that is on one of the company's verified own email domains, else from the default address. Not for a copy (listMail copy): the answer says what to do instead.",
      inputSchema: z.object({
        emailId: z.string().describe("Id of the email you answer"),
        body: z.string().describe("The full draft reply (plain text). Leave a clear placeholder for anything you can't answer from the website or documents."),
        subject: z.string().optional().describe("Defaults to Re: <their subject>"),
        to: z.string().optional().describe("Leave out to reply to the sender; give their Reply-To address to use that instead"),
        note: z.string().optional().describe("One line for the founder, e.g. 'sales lead' or 'needs your price'")
      }),
      execute: async ({ emailId, body, subject, to, note }) => {
        const out = draftReply(sql, site(), { emailId, body, subject, to, note });
        if (!("card" in out)) return out;
        ctx.onDataChange?.("card");
        // The address it will go out from (as approving it decides)
        const original = [...sql.exec("SELECT to_addr FROM email WHERE id = ?", emailId)][0] as { to_addr?: string } | undefined;
        const rows = await verifiedMailDomains(ctx.db, ctx.companyId);
        const brand = await companyBrand(ctx.db, ctx.companyId);
        const asked = resolveFrom(ctx.companySlug, rows, replyFromFor(original?.to_addr), brand);
        const from = "error" in asked ? resolveFrom(ctx.companySlug, rows, undefined, brand) : asked;
        return { ...out, ...("address" in from ? { from: from.address } : {}) };
      }
    }),

    markNoReply: tool({
      description:
        "Mark a customer email as needing no answer (spam, a newsletter, a receipt, a notification). saidNo: the sender asked not to be emailed again (in any words or language): the company, and the founder's other companies, never email them again until they write again.",
      inputSchema: z.object({
        emailId: z.string().describe("Email id"),
        saidNo: z.boolean().optional().describe("The sender asked not to be emailed (again)")
      }),
      execute: async ({ emailId, saidNo }) => {
        if (!saidNo) return markNoReply(sql, emailId);
        const out = markSaidNo(sql, emailId);
        if ("error" in out) return out;
        if (ctx.env) await blockForFounder(ctx.env, ctx.companyId, out.address, "no");
        markNoReply(sql, emailId);
        ctx.onDataChange?.("email");
        return { ok: true, saidNo: true, note: "This address gets no more email from the company or the founder's other companies, unless they write again." };
      }
    }),
  };
}
