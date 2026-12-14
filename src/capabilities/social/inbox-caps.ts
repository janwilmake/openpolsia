// The social inbox's daily caps per account (inbox.ts), by network. Here,
// not in platform/caps.ts: that file is in the Worker's first part, at its
// size limit (check:app-part); these are read only by the inbox, which
// loads with the second part. A provider adds its network here.

/** Polls that read a network, per account and UTC day (one each; the cron
 *  polls every 15 minutes, X hourly, Bluesky every 30 minutes: these leave
 *  room). X bills each post read (about $0.001, owned reads) and isn't
 *  metered into a company's usage yet, so its polls are few and each post
 *  read also takes a place of x_read. Default 96. */
export const SOCIAL_READS_PER_DAY: Partial<Record<string, number>> = {
  x: 24,
  bluesky: 60,
  mastodon: 100,
  telegram: 100,
  instagram: 100,
  facebook: 100,
  threads: 100,
  gbp: 24,
  whatsapp: 0,
  unipile_linkedin: 12,
  unipile_instagram: 12,
  unipile_whatsapp: 12,
  unipile_telegram: 12
};

/** Answers (replies and DMs) one account sends per UTC day, on approval.
 *  X bills each one (about $0.015) and isn't metered yet: few, and each
 *  also takes a place of x_post. Default 20. */
export const SOCIAL_REPLIES_PER_DAY: Partial<Record<string, number>> = {
  x: 10,
  bluesky: 50,
  mastodon: 50,
  telegram: 100,
  instagram: 50,
  facebook: 50,
  threads: 50,
  gbp: 50,
  whatsapp: 1000,
  unipile_linkedin: 20,
  unipile_instagram: 20,
  unipile_whatsapp: 20,
  unipile_telegram: 20
};
