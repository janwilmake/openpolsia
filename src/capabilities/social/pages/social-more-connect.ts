// The connect forms of Telegram and Discord (/connect/<network>/<token>,
// social-connect.ts; social-more.ts checks what is pasted): like Bluesky's
// form, for the founder signed in as the company's owner. Telegram: the
// bot's token (from @BotFather) and the channel; Discord: a channel's
// webhook URL. The secret link pages' look and headers (pages/mcp-secret.ts):
// no script, nothing from elsewhere, the form posts back to our own site. A
// token or webhook URL is never put back into the page (the channel is).
import { escapeHtml } from "../../../platform/types";
import { page } from "../../../mcp/pages/mcp-secret";
import { connectHead } from "./social-connect";

export interface MoreFormView {
  companyName: string;
  /** A colleague connecting through an invite (social-team.ts) */
  colleague?: boolean;
  /** Someone connecting the company's account through a social link (social-link.ts) */
  contributor?: boolean;
  minutesLeft: number;
  error?: string;
  /** Telegram: the channel typed before an error (never the token) */
  keep?: string;
}

export function moreFormHTML(network: "telegram" | "discord", v: MoreFormView): string {
  const left = Math.max(1, v.minutesLeft);
  const label = network === "telegram" ? "Telegram" : "Discord";
  const fields =
    network === "telegram"
      ? `<input type="password" name="token" aria-label="Bot token" placeholder="Bot token: 123456789:ABC…" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>
<input type="text" name="channel" aria-label="Channel" placeholder="Channel: @yourchannel" value="${escapeHtml(v.keep || "")}" autocomplete="off" autocapitalize="off" spellcheck="false" required>`
      : `<input type="password" name="webhook" aria-label="Webhook URL" placeholder="https://discord.com/api/webhooks/…" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus>`;
  const how =
    network === "telegram"
      ? "@BotFather → /newbot gives the token. Add the bot to your channel as an admin with Post messages on."
      : "Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.";
  return page(
    `Connect ${label} to ${v.companyName}`,
    `${connectHead(label, v.companyName)}
<p class="muted">Posts go out only when ${v.contributor ? "the company owner approves them" : v.colleague ? "you or the company owner approve them" : "you approve them"}.</p>
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post">
${fields}
<button type="submit">Connect</button>
</form>
<p class="can">${how} Works once, for ${left} more minute${left === 1 ? "" : "s"}.</p>`
  );
}
