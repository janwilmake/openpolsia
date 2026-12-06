// The pages of team accounts (social-team.ts): a colleague's invite (what
// the company may do with their account, said before they sign in; one
// button per network), the approval page of one post card for their own
// accounts, and the page that disconnects their accounts. The secret link
// pages' look and headers (pages/mcp-secret.ts): no script, nothing from
// elsewhere, never framed or cached, no referrer; forms post back here.
import { escapeHtml } from "../../../platform/types";
import { page } from "../../../mcp/pages/mcp-secret";

const e = escapeHtml;

/** The invite: who asks, what the company and its AI may do, one button per network. */
export function inviteHTML(v: {
  companyName: string;
  name: string | null;
  email: string | null;
  networks: { id: string; label: string; done: boolean; href?: string }[];
  daysLeft: number;
  error?: string;
  /** Opened from the invite email we sent: its code (posted back: it confirms the email) */
  code?: string;
  confirmed?: boolean;
  /** Posts waiting for their accounts (approval links), from the invite email's link */
  waiting?: { title: string; url: string }[];
  done?: string;
}): string {
  const code = v.code ? `<input type="hidden" name="v" value="${e(v.code)}">` : "";
  const buttons = v.networks
    .map((n) =>
      n.done
        ? `<p class="can">${e(n.label)}: connected.</p>`
        : n.href
          ? `<p><a href="${e(n.href)}">${e(n.label)}</a></p>`
          : `<form method="post" style="margin:0 0 8px"><input type="hidden" name="network" value="${e(n.id)}">${code}<button type="submit">${e(n.label)}</button></form>`
    )
    .join("\n");
  return page(
    `Connect your account to ${v.companyName}`,
    `<h1>Connect your account</h1>
<p class="can">${e(v.companyName)} invites you${v.name ? `, ${e(v.name)},` : ""} to connect your own social accounts.</p>
<div class="box">The company owner and their AI can draft posts for this account. A post goes out only after you or the company owner approve it; the owner's AI approves only on the owner's word, and can delete the posts it made.${
      v.email ? ` You get an email to approve each one (${e(v.email)}${v.confirmed ? "" : ", once you confirm it from the email we sent you"}).` : ""
    } You can disconnect any time.</div>
${v.done ? `<p class="can">${e(v.done)}</p>` : ""}
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
${buttons}
${v.code && !v.confirmed ? `<form method="post" style="margin:16px 0 8px"><input type="hidden" name="confirm" value="1">${code}<button type="submit">Confirm ${e(v.email || "my email")}</button></form>` : ""}
${
  v.waiting?.length
    ? `<p class="muted">Posts waiting for you:</p>${v.waiting.map((w) => `<p class="can"><a href="${e(w.url)}">${e(w.title)}</a></p>`).join("\n")}`
    : ""
}
<p class="muted">You sign in at the network yourself. This link works ${v.daysLeft} more day${v.daysLeft === 1 ? "" : "s"}, each network once.</p>`
  );
}

/** One post card for a colleague's own accounts: the post, Approve and Reject. */
export function approveHTML(v: {
  companyName: string;
  accounts: string;
  title: string;
  text: string;
  thread: string[];
  firstComment: string | null;
  /** Our own signed links to the post's images and videos */
  media: { type: "image" | "video"; name: string; url: string }[];
  /** Per network: its settings (YouTube's audience, Reddit's subreddit) */
  settings: [string, string][];
  when: string | null;
  /** The post's content hash: the form says what they read */
  hash: string;
  /** Handled already, or the outcome of their click: one line */
  state?: string;
  error?: string;
  open: boolean;
  leaveUrl: string;
}): string {
  const pre = (t: string) => `<div class="box" style="white-space:pre-wrap">${e(t)}</div>`;
  return page(
    "Approve a post",
    `<h1>${e(v.title)}</h1>
<p class="muted">${e(v.companyName)} · for ${e(v.accounts)}${v.when ? ` · posts ${e(v.when)}` : ""}</p>
${pre(v.text)}
${v.thread.map((t, i) => `<p class="muted">${i + 2}/</p>${pre(t)}`).join("\n")}
${v.firstComment ? `<p class="muted">First comment</p>${pre(v.firstComment)}` : ""}
${v.media
  .map((m) =>
    m.type === "video"
      ? `<video src="${e(m.url)}" controls preload="metadata" style="max-width:100%;margin:0 0 8px"></video>`
      : `<img src="${e(m.url)}" alt="${e(m.name)}" style="max-width:100%;margin:0 0 8px">`
  )
  .join("\n")}
${v.settings.map(([k, s]) => `<p class="muted">${e(k)}: ${e(s)}</p>`).join("\n")}
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
${v.state ? `<p class="can">${e(v.state)}</p>` : ""}
${
  v.open
    ? `<form method="post" style="margin:0 0 8px"><input type="hidden" name="action" value="approve"><input type="hidden" name="h" value="${e(v.hash)}"><button type="submit">${v.when ? "Approve" : "Approve and post"}</button></form>
<form method="post" style="margin:0 0 8px"><input type="hidden" name="action" value="reject"><input type="hidden" name="h" value="${e(v.hash)}"><button type="submit">Reject</button></form>
<p class="muted">The company owner can also decide it.</p>`
    : ""
}
<p class="muted"><a href="${e(v.leaveUrl)}">Disconnect your account from ${e(v.companyName)}</a></p>`
  );
}

/** A colleague's accounts at the company, each with Disconnect. */
export function leaveHTML(v: { companyName: string; accounts: { key: string; label: string }[]; done?: string; error?: string }): string {
  return page(
    "Your accounts",
    `<h1>Your accounts at ${e(v.companyName)}</h1>
${v.done ? `<p class="can">${e(v.done)}</p>` : ""}
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
${
  v.accounts.length
    ? v.accounts
        .map((a) => `<form method="post" style="margin:0 0 8px"><input type="hidden" name="account" value="${e(a.key)}"><button type="submit">Disconnect ${e(a.label)}</button></form>`)
        .join("\n")
    : `<p class="can">None connected.</p>`
}
<p class="muted">Disconnecting deletes the access here and asks the network to revoke it. Posts already out stay.</p>`
  );
}
