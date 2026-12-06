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
}): string {
  const buttons = v.networks
    .map((n) =>
      n.done
        ? `<p class="can">${e(n.label)}: connected.</p>`
        : n.href
          ? `<p><a href="${e(n.href)}">${e(n.label)}</a></p>`
          : `<form method="post" style="margin:0 0 8px"><input type="hidden" name="network" value="${e(n.id)}"><button type="submit">${e(n.label)}</button></form>`
    )
    .join("\n");
  return page(
    `Connect your account to ${v.companyName}`,
    `<h1>Connect your account</h1>
<p class="can">${e(v.companyName)} invites you${v.name ? `, ${e(v.name)},` : ""} to connect your own social accounts.</p>
<div class="box">The company owner and their AI can draft posts for this account. A post goes out only after you or the company owner approve it.${
      v.email ? ` You get an email to approve each one (${e(v.email)}).` : ""
    } You can disconnect any time.</div>
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
${buttons}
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
  media: string[];
  when: string | null;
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
${v.media.length ? `<p class="muted">With ${e(v.media.join(", "))}</p>` : ""}
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
${v.state ? `<p class="can">${e(v.state)}</p>` : ""}
${
  v.open
    ? `<form method="post" style="margin:0 0 8px"><input type="hidden" name="action" value="approve"><button type="submit">${v.when ? "Approve" : "Approve and post"}</button></form>
<form method="post" style="margin:0 0 8px"><input type="hidden" name="action" value="reject"><button type="submit">Reject</button></form>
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
