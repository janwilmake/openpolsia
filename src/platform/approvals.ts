// /approvals: the founder's inbox of what their AI can't approve itself
// (confirmations.ts), across all their companies, newest first: live Stripe
// writes, an app's live rule, ads, handovers and admins, deletes a restore
// doesn't undo. One card at a time (what, company, who asked, when, until when)
// with Approve and Decline (a waiting post: as it goes out, where and when,
// with Post and Reject; no passkey), so a batch goes one after the other after a
// call: a decision goes on to the next card (next, n), Later to the next
// without one, See all shows every card (all are in the page: CSS,
// pages/approval-look.ts). A card (its amount, customer or rule is on its page), a handover
// and an admin have Review instead. Approving needs a passkey check in the last STEPUP_MS (stepup.ts);
// declining doesn't, nor does only putting something on sale (stripe-sell.ts).
// - GET /approvals: the list (only the signed-in user's own rows, of
//   companies they still own). ?done=<id>: what came of the last one.
// - GET /approvals/<id>: its page; a card's is the confirm link's own page
//   (stripe-approval-link.ts approvalPage), the rest here.
// - POST /approvals/<id> decision=approve|reject (same-origin only, worker.ts
//   isCrossSiteWrite): checked again (theirs, waiting, not expired, still
//   what the page showed (seen), the asking connection still connected), used
//   once, then run. A handover or an admin needs a passkey check made for it alone.
// - /approvals/verify, /approvals/passkeys: stepup.ts.
// The pages have a strict CSP and are never framed (CONSENT_HEADERS). Their one
// script, by nonce, is the passkey's (passkey-client.ts): without a check,
// Confirm asks for it in place, then sends the form (the POST checks as
// before); after a check with a passkey from before, the "both sites" offer.
import { escapeHtml, type Env } from "./types";
import type { Auth } from "./auth";
import { signInRedirect } from "./sign-in";
import { recordAudit } from "./audit";
import { CONSENT_HEADERS, consentPage, deleteMessagePageHTML } from "../mcp/pages/mcp-consent";
import { CARD_ACTION_LABEL, CONFIRM_ID, INBOX_PATH, aiAccessAsk, autoConnectAsk, seenOf, claimConfirmation, closeCardConfirmation, confirmationOf, inboxRows, postRows, isHandover, needsOwnCheck, settleConfirmation, type ConfirmationRow } from "./confirmations";
import { approvalsMenu, handleStepup, hasStepup, stepupGate, useStepup, verifyHref, withBothSites, withPageScript, PASSKEYS_PATH, STEPUP_MS } from "./stepup";
import { approvalPage, approvalView, LINK_ONLY_ACTIONS } from "../capabilities/payments/stripe-approval-link";
import { usableGrant } from "./claude-org";
import { confirmedAutoConnect, confirmedTeamAction } from "../mcp/mcp-members";
import { confirmedAiAccess } from "./ai-access";
import { ATTEST_NOTE, attestText, customerDataSince } from "./customer-data";
import { codeProblem } from "./claude-org";
import { CODE_MS, codeRecord, dropCode } from "./domain-proof";
import { cloudflareConnectAvailable, origin as cloudflareSite, startTeamConnect } from "../capabilities/domains/domain-cloudflare";
import { confirmedDelete } from "../mcp/delete-company";
import { confirmedAct } from "../mcp/confirmed-act";
import type { Card } from "./cards";
import { approvalLook, confettiHTML } from "./pages/approval-look";
import { MARK } from "./pages/site-kit";
import { postApprovalView, postPartHTML, postRejectHTML, postTargets, postTitle, type postSeenOf } from "../capabilities/social/post-approval";
import { othersTiktok } from "../capabilities/social/social";
import { companyDo } from "./company-region";

const BACK = { href: INBOX_PATH, label: "Approvals" };
const pageOf = (title: string, message: string, status = 200) => new Response(deleteMessagePageHTML(title, message, BACK), { status, headers: CONSENT_HEADERS });
const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const back303 = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
type CardsStub = { mcpAppData(company: { id: string; slug: string; name: string }, what: "cards"): Promise<{ cards: Card[] }>; mcpPostSeen(company: { id: string; slug: string; name: string }, cardId: string): ReturnType<typeof postSeenOf> };

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
/** "5 min ago", "3 h ago", "2 days ago", then the date */
function ago(ms: number, now: number): string {
  const min = Math.max(0, Math.floor((now - ms) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} h ago`;
  const days = Math.floor(min / 1440);
  return days < 7 ? `${days} day${days === 1 ? "" : "s"} ago` : day(ms);
}

/** What the list adds to a card's form: where it goes on, and Later */
interface Extra {
  fields: string;
  later: string;
}
/** One card of the list */
export interface Item {
  id: string;
  title: string;
  company: string;
  askedBy: string;
  created: number;
  expires: number;
  /** Its page first: no Approve in the list */
  review: boolean;
  seen: string;
  /** A waiting post: itself, with its buttons */
  post?: (x: Extra) => string;
  /** A live Stripe request: what it sends, from the request itself */
  facts?: string[];
  /** It only puts something on sale: no passkey (stripe-sell.ts) */
  sells?: boolean;
}

/** Posts shown in full in the list; more than these have Review */
const POSTS_SHOWN = 20;

/** The waiting posts of the companies they own or are an admin of, each as
 *  its confirm page shows it. One that can't be read now has Review. */
async function posts(env: Env, userId: string, origin: string): Promise<Item[]> {
  const rows = await postRows(env.DB, userId);
  const list = await Promise.all(
    rows.map(async (r, i): Promise<Item | null> => {
      const item: Item = { id: r.id, title: "A post", company: r.company_name, askedBy: "", created: r.created_at, expires: r.expires_at, review: true, seen: "" };
      if (i >= POSTS_SHOWN) return item;
      try {
        const ref = { id: r.company_id, slug: r.company_slug || "", name: r.company_name };
        const stub = companyDo(env, r.company_id) as unknown as CardsStub;
        const now = await stub.mcpPostSeen(ref, String(r.card_id));
        if (!now) {
          await closeCardConfirmation(env.DB, r.company_id, String(r.card_id), "done");
          return null;
        }
        item.askedBy = now.card.proposed_by || "";
        const error = "error" in now.shown ? now.shown.error : null;
        if ("error" in now.shown) return { ...item, title: "Post", post: (x) => postRejectHTML(`This post can't go out as it is: ${error}`, `${INBOX_PATH}/${r.id}`, x) };
        const [view, theirs] = await Promise.all([
          postApprovalView(env, ref, now.card, origin, now.shown),
          postTargets(env, r.company_id, now.card).then((t) => othersTiktok(env.DB, r.company_id, t.postsTo, now.card.proposed_by, userId))
        ]);
        return { ...item, title: postTitle(view), post: (x) => postPartHTML(view, `${INBOX_PATH}/${r.id}`, theirs?.line ?? null, x) };
      } catch (e) {
        console.error("waiting post not shown", String(e).slice(0, 120));
        return item;
      }
    })
  );
  return list.filter((x): x is Item => !!x);
}

/** The rows with a card read from their companies (a card no longer waiting: closed) */
async function items(env: Env, userId: string): Promise<Item[]> {
  const rows = await inboxRows(env.DB, userId);
  const byCompany = new Map<string, Promise<Card[]>>();
  const cardsOf = (r: (typeof rows)[number]) => {
    if (!byCompany.has(r.company_id)) {
      const stub = companyDo(env, r.company_id) as unknown as CardsStub;
      byCompany.set(r.company_id, stub.mcpAppData({ id: r.company_id, slug: r.company_slug || "", name: r.company_name }, "cards").then((x) => x.cards, () => [] as Card[]));
    }
    return byCompany.get(r.company_id)!;
  };
  const out: Item[] = [];
  for (const r of rows) {
    let title = r.title;
    let askedBy = r.asked_by || "";
    let review = needsOwnCheck(r);
    let facts: string[] | undefined;
    let sells: boolean | undefined;
    if (r.kind === "card") {
      const card = (await cardsOf(r)).find((c) => c.id === r.card_id);
      const action = String((card?.payload as any)?._action || "");
      if (!card || card.status !== "pending" || !LINK_ONLY_ACTIONS.includes(action)) {
        if (r.expires_at > Date.now()) await closeCardConfirmation(env.DB, r.company_id, String(r.card_id), "done");
        continue;
      }
      title = `${CARD_ACTION_LABEL[action] || "Approve"}: ${card.title}`;
      askedBy = String((card as any).proposed_by || askedBy || "");
      review = true;
      if (action === "stripe_live_request") {
        const v = approvalView(r.company_name, card);
        facts = [...v.amounts, ...v.what].slice(0, 6);
        sells = v.sells;
      }
    }
    out.push({ id: r.id, title, company: r.company_name, askedBy, created: r.created_at, expires: r.expires_at, review, seen: await seenOf(r), facts, sells });
  }
  return out;
}

const seenField = (seen: string) => `<input type="hidden" name="seen" value="${seen}">`;

/** Of one visit: how many were decided before this page (n, at most 99) */
const countOf = (v: string | null) => (/^\d{1,2}$/.test(v || "") ? Number(v) : 0);

/** banner: what to do before approving (empty: checked). top: the menu. n:
 *  how many were decided just now (the bar). window: Approve asks for the
 *  passkey in place, and that one check approves for STEPUP_MS (said under it) */
export function inboxPage(top: string, list: Item[], banner: string, done: string | null, n: number, now = Date.now(), window = false): Response {
  const e = escapeHtml;
  const many = list.length > 1;
  const card = (i: Item, at: number) => {
    const expired = i.expires <= now;
    const meta = [i.company, i.askedBy ? `asked by ${i.askedBy}` : "", ago(i.created, now), i.post || i.expires === Number.MAX_SAFE_INTEGER ? "" : expired ? "expired" : `until ${day(i.expires)}`].filter(Boolean).map(e).join(" · ");
    const path = `${INBOX_PATH}/${e(i.id)}`;
    const next = many ? list[(at + 1) % list.length].id : "";
    const x: Extra = {
      fields: `<input type="hidden" name="next" value="${at + 1 < list.length ? e(next) : ""}"><input type="hidden" name="n" value="${n}">`,
      later: many ? `<a class="later" href="#${e(next)}" title="Later">Later</a>` : ""
    };
    const acts = i.post
      ? i.post(x)
      : expired
        ? `<p class="can">Expired: ask your AI again if you still want it.</p>${many ? `<div class="actions">${x.later}</div>` : ""}`
        : `${i.facts?.length ? `<ul class="gone">${i.facts.map((f) => `<li>${e(f)}</li>`).join("")}</ul>` : ""}${
            i.review
              ? `${i.sells ? "" : banner}<form method="get" action="${path}"><button type="submit" class="primary">Review</button>${x.later}</form>`
              : `${banner}<form method="post" action="${path}" data-passkey>${seenField(i.seen)}${x.fields}<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Approve</button><button type="submit" name="decision" value="reject" class="no" title="Decline">Decline</button>${x.later}</div></form><p class="foot">${window ? `<span class="muted">Approves for ${STEPUP_MS / 60_000} minutes</span> · ` : ""}<a href="${path}">Details</a></p>`
          }`;
    const left = list.length;
    return `<section class="c${many ? " more" : ""}" id="${e(i.id)}"><div class="top"><span class="bar"><i style="width:${Math.round((100 * (n + 0.5)) / (n + left))}%"></i></span><span>${left} left</span>${many ? `<a href="#all">See all</a>` : ""}</div>
<div class="sheet"><h2>${e(i.title)}</h2><p class="muted">${meta}</p>${acts}</div></section>`;
  };
  const body = `<h1 class="lbl">Approvals</h1>${done ? `<p class="done" role="status">${done}</p>` : ""}
${list.length ? `<div class="deck-in" id="all">${list.map(card).join("\n")}</div>` : allDone(n)}
<p class="foot"><a href="${PASSKEYS_PATH}">Passkeys</a></p>`;
  return new Response(consentPage("Approvals", body, top).replace("<main>", '<main class="deck">'), { headers: CONSENT_HEADERS });
}

/** Nothing waits; after decisions (n) with confetti */
const allDone = (n: number) =>
  `<div class="caught">${n ? confettiHTML() : ""}<div class="face" aria-hidden="true">${MARK}</div><h2>You're all caught up</h2><p class="muted">${n ? `${n} decided just now.` : "Nothing waits for you."}</p><a class="go" href="/dashboard">Your companies</a></div>`;

/** What came of the last one, as HTML (a post's address as a link) */
function doneHTML(r: ConfirmationRow): string {
  const what = r.title || (r.kind === "post" ? "Post" : "Request");
  const text = escapeHtml(`${what}: ${r.result || (r.status === "declined" ? "declined" : "done")}`);
  return r.kind === "post" ? text.replace(/https:\/\/[^\s"'<>]+[^\s"'<>.,)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`) : text;
}

/** What approving means, under the title */
const MEANS: Record<string, string> = {
  delete: "A restore from the trash doesn't undo this part.",
  act: "This can't be undone.",
  owner: "They would own the company, and choose whether you stay as an admin.",
  team: "Admins also change settings, domains, social accounts and the team.",
  less: "They lose an admin's rights here.",
  aiAccess: "From then on an AI reaches this company only through your Claude organisation: everyone's own AI connection, yours too, is refused here. You or an admin turn it off on the company's page.",
  autoConnect: "It stays on until you turn it off. Everyone this Claude organisation has, now or later, with an address at that domain joins as a member and sees the documents, email and app data. Admins, and you, keep an admin's rights through it: whoever runs that Claude organisation can act here as any of you. Compare the address with the Issuer URL in Claude's own settings."
};

/** The record that shows the domain is theirs: made by us, or to add (with one
 *  click where its DNS is at Cloudflare) */
function codeBox(env: Env, r: ConfirmationRow, url: URL): string {
  const added = url.searchParams.get("dns");
  const org = autoConnectAsk(r);
  if (!org?.code) return "";
  const e = escapeHtml;
  if (!(org.code.at > Date.now() - CODE_MS)) return `<div class="box">This code ran out (they work 24 hours). Decline this and start again on the company's page.</div>`;
  if (org.code.ours) return "";
  const rec = codeRecord(org.domain, org.code);
  const said = added === "done" ? "Added at Cloudflare. It can take a minute." : added === "not_cloudflare" ? `${org.domain}'s DNS isn't at Cloudflare: add the record yourself.` : added ? "That didn't work at Cloudflare: add the record yourself, or try again." : "";
  return `<div class="box">${said ? `<p><b>${e(said)}</b></p>` : ""}<p>First add this record to the DNS of ${e(org.domain)}, and leave it there:</p><ul class="gone"><li>Type: TXT</li><li>Name: ${e(org.code.name)} <span class="muted">(${e(rec.name)})</span></li><li>Value: ${e(rec.value)}</li></ul>${
    cloudflareConnectAvailable(env) ? `<p><a href="${e(`${cloudflareSite(env)}${INBOX_PATH}/${r.id}/cloudflare?from=${url.hostname}`)}">Add it with Cloudflare</a> <span class="muted">(if its DNS is there)</span></p>` : ""
  }<p class="muted">Until ${e(at(org.code.at + CODE_MS))}</p></div>`;
}

/** An admin taken out or made a member (asked through auto-connect) */
function lessRights(r: ConfirmationRow): boolean {
  try {
    const p = JSON.parse(r.payload);
    return r.kind === "team" && (p.action === "remove" || (p.action === "role" && p.role === "member"));
  } catch {
    return false;
  }
}

/** The box for a Claude organisation let into a company that holds customer
 *  data (customer-data.ts), or "": ticked once, for everyone who joins by it */
async function attestBox(env: Env, r: ConfirmationRow & { company_name: string | null }): Promise<string> {
  if (!autoConnectAsk(r) || !(await customerDataSince(env.DB, r.company_id))) return "";
  return `<p><label><input type="checkbox" name="attest" value="1" required> ${escapeHtml(attestText(r.company_name || "this company"))}</label></p><p class="muted">${escapeHtml(ATTEST_NOTE)}</p>`;
}

/** A team, delete or act confirmation's own page. top: the menu, only where
 *  it takes more than one visit (a Claude organisation: a DNS record first) */
async function itemPage(r: ConfirmationRow & { company_name: string | null }, banner: string, path: string, box = "", top = ""): Promise<Response> {
  const e = escapeHtml;
  const what = r.kind === "delete" ? "Delete it" : "Confirm";
  let said: string[] = [];
  try {
    const p = JSON.parse(r.payload);
    said = [p.why ? `What they should do: ${p.why}` : "", p.task ? `The first message for their AI: ${p.task}` : ""].filter(Boolean);
  } catch {}
  const org = autoConnectAsk(r);
  if (org) said = [`Claude organisation: ${org.issuer}`, `Addresses at: ${org.domain}`];
  const body = `${banner}<h1>${e(r.title)}</h1>
<p class="muted">${e(r.company_name || "")}${r.asked_by ? ` · asked by ${e(r.asked_by)}` : ""} · ${e(at(r.created_at))} · until ${e(at(r.expires_at))}</p>
${said.length ? `<ul class="gone">${said.map((l) => `<li>${e(l)}</li>`).join("")}</ul>` : ""}<div class="box">${MEANS[org ? "autoConnect" : aiAccessAsk(r) ? "aiAccess" : isHandover(r) ? "owner" : lessRights(r) ? "less" : r.kind] ?? ""} Only approve what you asked for yourself.</div>
<form method="post" action="${e(path)}">${seenField(await seenOf(r))}${box}<div class="actions"><button type="submit" name="decision" value="approve" class="primary">${what}</button><button type="submit" name="decision" value="reject" formnovalidate>Decline</button></div></form>`;
  return new Response(consentPage(r.title, body, top), { headers: CONSENT_HEADERS });
}

/** Everything under /approvals, or null for other paths. */
export async function handleApprovals(request: Request, env: Env, url: URL, auth: Auth, ctx: ExecutionContext): Promise<Response | null> {
  const r = await approvals(request, env, url, auth, ctx);
  return r && approvalLook(r);
}

async function approvals(request: Request, env: Env, url: URL, auth: Auth, ctx: ExecutionContext): Promise<Response | null> {
  const path = url.pathname;
  if (path !== INBOX_PATH && !path.startsWith(INBOX_PATH + "/")) return null;
  const own = await handleStepup(request, env, url, auth);
  if (own) return own;
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open it in your browser.", 405);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return request.method === "GET" ? signInRedirect(request, /\/cloudflare$/.test(path) ? path + url.search : path) : pageOf("Signed out", "Sign in, then try again.", 401);
  const user = { id: session.user.id, email: session.user.email as string, name: session.user.name ?? null, image: session.user.image ?? null };
  if (path === INBOX_PATH) {
    if (request.method !== "GET") return pageOf("Not here", "Use the buttons on the list.", 405);
    const doneId = url.searchParams.get("done");
    const done = doneId ? await confirmationOf(env.DB, doneId, user.id) : null;
    const doneLine = done && done.status !== "pending" ? doneHTML(done) : null;
    const gate = (await hasStepup(request, env, user.id)) ? { banner: "", script: null } : await stepupGate(env, user.id, url, path, null, Date.now(), true);
    const list = [...(await items(env, user.id)), ...(await posts(env, user.id, url.origin))].sort((a, b) => b.created - a.created);
    // Confirm in place only where the list has an Approve that needs the passkey (posts and Review don't)
    const inPlace = !!gate.script && list.some((i) => !i.post && !i.review && i.expires > Date.now());
    const page = inboxPage(await approvalsMenu(env, url, user), list, gate.banner, doneLine, countOf(url.searchParams.get("n")), Date.now(), inPlace);
    return withBothSites(request, env, user.id, url, inPlace ? await withPageScript(page, gate.script!) : page);
  }

  // "Add it with Cloudflare" on a Claude organisation's page: to Cloudflare's
  // sign-in, which comes back to one site of ours (so this is on it, signed
  // in there too), and then to the page it started from (teamCallback)
  const cf = path.match(/^\/approvals\/(cf_[A-Za-z0-9_-]{16})\/cloudflare$/);
  if (cf) {
    const row = request.method === "GET" ? await confirmationOf(env.DB, cf[1], user.id) : null;
    const org = row?.owned && row.status === "pending" ? autoConnectAsk(row) : null;
    if (!row || !org?.code || !cloudflareConnectAvailable(env)) return pageOf("Not here", "Open it from the page of what waits for you.", 404);
    return startTeamConnect(env, user.id, { companyId: row.company_id, domain: org.domain, code: org.code, confirmation: row.id, host: url.searchParams.get("from") || url.hostname });
  }
  const id = path.slice(INBOX_PATH.length + 1);
  const row = await confirmationOf(env.DB, id, user.id);
  if (!row) return pageOf("Unknown", "This doesn't wait for you, or it is for another account.", 404);
  if (!row.owned) return pageOf("Not yours", "This company was deleted, or it isn't yours any more.", 404);
  // Decided in the list (it sent next, empty on the last card): back to it, at the next card
  const onward = (form: URLSearchParams) => {
    const next = form.get("next");
    return next === null ? null : back303(`${INBOX_PATH}?done=${encodeURIComponent(row.id)}&n=${Math.min(99, countOf(form.get("n")) + 1)}${CONFIRM_ID.test(next) ? `#${next}` : ""}`);
  };
  // A card: the confirm link's own page and click, from the inbox entry
  if (row.kind === "card" || row.kind === "post") {
    const sent = request.method === "POST" ? await request.clone().text().catch(() => "") : "";
    const r = await approvalPage(request, env, url, { confirmation: row.id }, { id: user.id, email: user.email, via: "link" }, ctx);
    // 200 to a click: decided (anything else says why not, on its page)
    return (request.method === "POST" && r.status === 200 && onward(new URLSearchParams(sent.length <= 2000 ? sent : ""))) || r;
  }
  if (row.status !== "pending") return pageOf("Already handled", `This isn't waiting any more (${row.status}). Nothing was done now.`, 410);
  if (row.expires_at <= Date.now()) return pageOf("Expired", "This waited 7 days, the most. Ask your AI again if you still want it.", 410);
  const only = needsOwnCheck(row) ? row.id : null;
  const stepped = await hasStepup(request, env, user.id, only ? { purpose: only } : {});
  const org = autoConnectAsk(row);
  const box = await attestBox(env, row);
  if (request.method === "GET") {
    // Without a check, Confirm asks for the passkey right there (for this one alone: only)
    const gate = stepped ? { banner: "", script: null } : await stepupGate(env, user.id, url, path, only);
    const page = await itemPage(row, gate.banner, path, codeBox(env, row, url) + box, autoConnectAsk(row) ? await approvalsMenu(env, url, user) : "");
    return withBothSites(request, env, user.id, url, gate.script ? await withPageScript(page, gate.script) : page);
  }

  const body = await request.text().catch(() => "");
  const form = new URLSearchParams(body.length <= 2000 ? body : "");
  const decision = form.get("decision");
  if (decision !== "approve" && decision !== "reject") return pageOf("Nothing done", "Click Confirm or Decline on the page.", 400);
  if (decision === "approve") {
    if (form.get("seen") !== (await seenOf(row))) return pageOf("It changed", "Your AI asked for this again with other details after this page was made. Nothing was done: open it again and look.", 409);
    if (box && form.get("attest") !== "1") return pageOf("Tick the box", "This company holds customer data: it needs your word about the data processing agreement. Nothing was done: go back and tick it.", 400);
    if (!stepped) return back303(verifyHref(path, only));
    // Before the passkey check is used: is the code in the domain's DNS?
    const missing = org ? await codeProblem(env, row.company_id, org.domain, org.code) : null;
    if (missing) return new Response(deleteMessagePageHTML("Not yet", `${missing} Nothing was done.`, { href: path, label: "Back" }), { status: 409, headers: CONSENT_HEADERS });
    // (the founder's own ask on the domains page has no connection: domain-sales-routes.ts; on the company page: auto-connect-page.ts)
    const own = (row.kind === "act" || !!org || aiAccessAsk(row)) && !row.grant_id;
    const grant = row.grant_id ? await usableGrant(env, row.grant_id) : null;
    if (!own && (!grant || grant.user_id !== user.id)) return pageOf("Connection revoked", "The agent that asked was disconnected, so this no longer works. Nothing was done.", 410);
    // A handover's or an admin's check is for it alone, once
    if (only && !(await useStepup(request, env, user.id, only))) return back303(verifyHref(path, only));
  }
  if (!(await claimConfirmation(env.DB, row.id, user.id, decision === "approve" ? "approved" : "declined", decision === "approve" ? row : undefined))) return pageOf("Already handled", "This isn't waiting any more, or it changed just now. Nothing was done.", 410);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const out = decision === "reject" ? { ok: true, text: "Declined: nothing was done." } : org ? await confirmedAutoConnect(env, row, org, !!box) : aiAccessAsk(row) ? await confirmedAiAccess(env, row, user) : row.kind === "team" ? await confirmedTeamAction(env, waitUntil, row) : row.kind === "act" ? await confirmedAct(env, row) : await confirmedDelete(env, waitUntil, row);
  await settleConfirmation(env.DB, row.id, out.text, !out.ok);
  if (org && (decision === "reject" || !out.ok)) await dropCode(env, org.code?.ours);
  // The company's activity (audit.ts): the owner's click, done or not (a deleted company's goes with it)
  await recordAudit(env.DB, {
    companyId: row.company_id,
    kind: "user",
    actorId: user.id,
    label: user.email || null,
    via: "link",
    action: `confirmation.${decision}`,
    detail: JSON.stringify({ confirmation: row.id, kind: row.kind, title: row.title.slice(0, 120) }),
    ok: out.ok
  }).catch(() => {});
  return onward(form) ?? back303(`${INBOX_PATH}?done=${encodeURIComponent(row.id)}`);
}
