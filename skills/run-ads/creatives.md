# Creatives and the reports

Patterns for texts, images and video. Fill them from the company's own site and documents; never invent facts, prices, results or reviews.

## 2 to 3 variations

Each variation is one angle, so the network learns which one works. Pick 2 or 3:

| Angle | Headline | Image or video |
|---|---|---|
| The outcome | "Get paid in 2 days" | the result: the paid invoice on a phone |
| The problem | "Still chasing payments?" | the moment before: the pile of unpaid invoices |
| The offer | "Free for your first 10 invoices" | the product or the founder at work, the offer in the text |
| Proof (only if the business has it) | "Used by 40 studios" | a real customer's work, with their consent |

Change one thing per variation (the angle), keep the rest the same, so the numbers say which angle won.

## Google Search (responsive search ad)

Headlines: 3 to 15, at most 30 characters each, all different. Google mixes them, so each must stand alone.

- The search itself: "Invoice App for Freelancers"
- The outcome: "Get Paid in 2 Days"
- What makes it different: "No Monthly Fee"
- The place, for a local business: "Accountant in Utrecht"
- The call to action: "Start Free Today"
- The brand: "Acme Invoices"

Descriptions: 2 to 4, at most 90 characters, full sentences.

- What it is and for whom: "Send invoices in a minute and get paid by card or iDEAL. Made for freelancers."
- Why now: "Free to start. No card needed. Your first invoice in under five minutes."

Long headlines (Performance Max): 1 to 5, at most 90 characters: the outcome and for whom. "Send an invoice in a minute and get paid by card or iDEAL"

Keywords: 5 to 20 phrases people type when they need it, not the brand alone (Performance Max: optional, as hints). Phrase match: "invoice app freelancer", "send invoice online". Leave out words for jobs, free downloads or competitors' brands.

## Meta (Facebook, Instagram)

Per variation (up to 3; the 1st headline goes with the 1st text and the 1st image):

- Headline (40 characters): the outcome or the offer. "Your first invoice in 5 minutes"
- Text (125 characters show before "more"): the problem in the customer's words, then what the business does, then the step. "Chasing payments again? Acme sends the invoice and the reminder for you. Try it free."
- Image: 1080x1080 (square) or 1080x1350 (4:5, more of the feed); 1200x628 for the right column.
- Or a video instead of the image (Short video, below): 9:16 for Reels and Stories, 4:5 or 1:1 for the feeds.

## Snapchat

- Headline (34 characters): short and direct. "Invoices done in 5 minutes"
- Image: portrait 1080x1920, the product big in the middle, nothing important in the top or bottom 150 pixels.
- Or a video instead: 9:16 at 1080x1920, 3 to 180 seconds.
- The business's name shows on the ad by itself.

## Images

What the founder makes or photographs (`uploadLink`), or what the site already has. JPEG or PNG, under 5 MB.

- One subject, big, in daylight: the product, the result, or the founder at work. A phone photo of the real thing beats stock.
- Little or no text on the image: the headline carries it. At most a short offer ("First 10 free").
- The logo small in a corner, or not at all (Google shows it apart).
- Sizes: square 1200x1200 (all networks), landscape 1200x628 (Google, Meta), portrait 1080x1350 (Meta feed), full-screen 1080x1920 (Snapchat, Stories, Reels). Keep text out of the top and bottom 250 pixels of 1080x1920.
- Google Performance Max: at least one landscape and one square, and the square logo (at least 128x128, 1200x1200 best).
- Never: before-and-after of someone's body, a made-up customer or result, a person who didn't agree. An AI-made realistic person or scene says so in the ad.

## Short video

For Reels, Stories, Snapchat and YouTube: 9:16 (1080x1920), 6 to 15 seconds, sound off by default, so captions on screen. Filmed on a phone is fine.

1. 0 to 2 s, the hook: the problem or the result, moving ("Still chasing payments?").
2. 2 to 8 s: the product or the work, close up, one step at a time.
3. Last 2 s: the offer and the step, as text ("First 10 invoices free. acme.example").

Make 2 to 3 versions with different hooks; the rest the same.

What `adCampaign` takes (`videos`, instead of images):

- Meta: 1 to 3 videos, one ad each. Feeds: anything from 1.91:1 to 4:5 (16:9, 4:3, 1:1, 4:5). Stories and Reels: 9:16 or taller (a phone's screen recording too). At least 600 pixels wide, 1 second to 20 minutes. H.264 or HEVC.
- Snapchat: 1 video, 9:16 at 1080x1920, 3 to 180 seconds, H.264 only.
- Both: MP4 or MOV, at most 100 MB. For Snapchat, export a phone's HEVC video as MP4 (H.264) first.
- Keep text and the logo out of the top 14% and the bottom 35%: the buttons and the caption cover them in Reels and Stories.
- Only music the founder has the rights to. The networks mute or reject an ad with other music.

The founder uploads it with `uploadLink`. Google Performance Max takes no video from here; it may make its own short video from the images and texts.

## The weekly report (to the founder)

```text
Ads, week of <date>: <campaign> on <network>
Spent: $<network cost> at the network + $<fee> fee = $<charged> (of the $<total cap> cap)
Seen <impressions> times, <clicks> clicks (<ctr>%), $<cost per click> a click
On the site: <visits> visits and <sign-ups> sign-ups from the ad (getAnalytics, ref <ref>)
Next: <one change, or "keep it running", or "stop it">
```

## The daily line (Ads log)

```text
<date> <campaign> on <network>: <status>. $<network cost> + $<fee> of $<total cap>; <clicks> clicks, $<cost per click> a click; <visits> visits, <sign-ups> sign-ups (ref <ref>). <paused: why | card: what | nothing>
```

## What `adCampaign` draft checks

- headlines: Google 3 to 15, at most 30 characters; Meta 1 to 3, at most 40 (one ad per variation); Snapchat 1, at most 34.
- longHeadlines (Performance Max): 1 to 5, at most 90. descriptions: Google 2 to 4, at most 90 (Performance Max 2 to 5, one of at most 60); Meta 1 to 3 ad texts, at most 500 (125 show before "more"); Snapchat none or 1.
- keywords: Google Search 1 to 50; Performance Max up to 25, optional (search themes).
- images: JPEG or PNG company files (`listFiles`) or uploads (`uploadLink`). Performance Max a landscape 1.91:1 (1200x628) and a square 1:1 (1200x1200), up to 10, portrait 4:5 too; Meta 1 to 3, one ad each (1080x1080, 1080x1350, 1200x628); Snapchat 1 (1080x1920). logo: square, at least 128x128.
- videos (Meta, Snapchat, instead of images): Meta 1 to 3, MP4 or MOV (H.264 or HEVC), 1.91:1 to 4:5 or 9:16 and taller, at least 600x314, 1 to 1200 seconds, up to 100 MB; Snapchat 1, MP4 or MOV (H.264), 9:16 at 1080x1920, 3 to 180 seconds, up to 100 MB. A wrong one is refused with the reason.
- automated (Google, Meta): default true up to $50 a day; Google Performance Max shows on Search, YouTube, Gmail, Display and Maps, Meta uses Advantage+ audience (youngest age 25 at most). false: Google Search on the keywords; Meta everyone in the countries from ageMin.
- dailyBudgetUsd is what the network may spend a day; the company pays network spend + 10% + VAT where it applies. totalCapUsd includes fee and VAT, is set aside from the founder's balance at launch, and the unused part comes back.
