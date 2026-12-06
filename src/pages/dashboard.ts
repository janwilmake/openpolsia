import { MARKDOWN_SCRIPT, MARKDOWN_CSS } from "./markdown";
import { CHAT_ITEMS_CSS, CHAT_ITEMS_SCRIPT } from "./chat-items";
import { Company, escapeHtml } from "../types";
import { LOCAL_SITES_DOMAIN, SITES_DOMAIN } from "../hosts";
import { needsYouHTML, pendingCount, NEEDS_YOU_CSS, NEEDS_YOU_SCRIPT } from "./needs-you";
import { appsColumnHTML, APPS_SCRIPT, APPS_CSS, type AppsColumnInput } from "./apps-card";
import { emailBoxHTML, EMAIL_BOX_SCRIPT } from "./email-box";
import { REPOS_CSS, REPOS_SCRIPT } from "./repos";
import { sidePanelHTML, SIDE_PANEL_CSS, SIDE_PANEL_SCRIPT } from "./side-panel";
import { secretsHTML, SECRETS_CSS, SECRETS_SCRIPT } from "./secrets-card";
import { paymentsHTML, PAYMENTS_CSS, PAYMENTS_SCRIPT } from "./payments-panel";
import { usageHTML, USAGE_CSS, USAGE_SCRIPT } from "./usage-panel";
import { trashBoxHTML, TRASH_CSS, TRASH_SCRIPT } from "./trash-box";
import { agentsHTML, AGENTS_CSS, AGENTS_SCRIPT } from "./agents-panel";
import type { GrantListItem } from "../mcp-oauth";

const NEEDS_YOU_EMPTY = `<div class="section needs-you needs-you-empty"><h3>Needs you</h3><div class="section-item pane-empty">Nothing needs you right now.</div></div>`;

/** Top of the middle column: the "Needs you" cards, or a short note when
 *  there are none. The browser's renderNeedsYouBox() gives the same HTML. */
function needsYouBoxHTML(cards: any[] | undefined): string {
  return needsYouHTML(cards) || NEEDS_YOU_EMPTY;
}

export interface BillingData {
  hasActiveSubscription: boolean;
  taskCredits: number;
  tasksUsed: number;
  subscribedCompanyCount: number;
  /** When the founder can next swap their active company (ISO), or null */
  nextSwitchAt?: string | null;
  /** The subscription is past_due or unpaid (Stripe couldn't charge) */
  paymentFailed?: boolean;
}

const plural = (n: number) => `${n} ${n === 1 ? "company" : "companies"}`;

/** The top of the Business section: the company's one-line description
 *  (the name is in the top bar), then the plan (server-rendered only; a
 *  change of plan reloads the page). Payments and usage follow
 *  (#payments-box, #usage-box). */
function businessHeadHTML(company: Company, billing: BillingData | undefined, inactive: boolean): string {
  const d = company.description ? escapeHtml(company.description) : "";
  const desc = d ? `<div class="biz-desc" title="${d}">${d}</div>` : "";
  const manage = (label: string) => `<button type="button" class="link-btn" onclick="manageSubscription()">${label}</button>`;
  const pricing = `<a href="/pricing">Pricing</a>`;
  const row = (value: string) => `<div class="biz-row"><span>Plan</span><span>${value}</span></div>`;
  const plan = !billing
    ? ""
    : billing.hasActiveSubscription
      ? inactive
        ? row(`Paid · covers ${plural(billing.subscribedCompanyCount)} · this one is inactive · ${manage("Manage")} · ${pricing}`)
        : row(`<span class="badge badge-completed">Active</span> ${plural(billing.subscribedCompanyCount)} · ${manage("Manage")} · ${pricing}`)
      : billing.paymentFailed
        ? row(`<span class="biz-failed">Payment failed</span> · ${manage("Fix billing")}`)
        : `${row("Free")}
          <div class="biz-start"><button type="button" class="billing-btn billing-btn-sm" onclick="openBillingModal()">Start free trial</button><span class="item-meta">3 days, then $50/mo · ${pricing}</span></div>`;
  return desc || plan ? `<div class="section-item biz-head">${desc}${plan}</div>` : "";
}

/** JSON for inside a <script> (no "</script>", no HTML comment openers). */
function safeJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function dashboardHTML(
  userName: string,
  companies: Company[],
  selectedCompany: Company | null,
  companyData: any,
  host: string,
  billing?: BillingData,
  /** "Connected agents" when there is no company (with one: companyData) */
  mcpGrants?: GrantListItem[]
) {
  const isLocal = host.includes("localhost");
  // Where the company's apps are (hosts.ts): openpolsia.app, never the
  // dashboard's own domain
  const baseDomain = isLocal ? `${LOCAL_SITES_DOMAIN}:${host.split(":")[1] || "8787"}` : SITES_DOMAIN;
  const protocol = isLocal ? "http" : "https";
  const eName = escapeHtml(userName);

  // Subscribers choose which companies their plan covers (company.active,
  // see plan.ts). An inactive company keeps its website and apps online,
  // but the AI doesn't work on it and the chat is off. Free plan: n/a.
  const subscribedCount = billing?.subscribedCompanyCount ?? 0;
  const isSubscribed = billing?.hasActiveSubscription ?? false;
  const selectedInactive = isSubscribed && !!selectedCompany && selectedCompany.active !== 1;
  const activeCompanies = companies.filter((c) => c.active === 1);
  const freeSlot = activeCompanies.length < subscribedCount;
  const nextSwitch = billing?.nextSwitchAt || null;

  const companySwitcher =
    companies.length > 0
      ? `<select id="company-select" onchange="switchCompany(this.value)" aria-label="Company">
        ${companies.map((c) => `<option value="${escapeHtml(c.id)}" ${selectedCompany && c.id === selectedCompany.id ? "selected" : ""}>${isSubscribed ? (c.active === 1 ? "● " : "○ ") : ""}${escapeHtml(c.name)}${isSubscribed && c.active !== 1 ? " (inactive)" : ""}</option>`).join("")}
      </select>
      <a href="/new" class="topbar-btn" title="New company">+ New</a>
      <a onclick="deleteCompany()" class="topbar-btn topbar-delete" title="Delete company">&times;</a>`
      : "";

  const setupWaiting = selectedInactive && (companyData?.tasks || []).some((t: any) => t.setup === 1 && t.status === "todo");
  const eSelName = selectedCompany ? escapeHtml(selectedCompany.name) : "";
  const inactiveBanner = selectedInactive
    ? `<div class="inactive-banner" role="status">
    <div class="inactive-text"><strong>This company is inactive.</strong> Your plan covers ${plural(subscribedCount)}.${setupWaiting ? " Its setup starts when you make it active." : ""} Its website and apps stay online; the AI doesn&#39;t work on it and the chat is off.</div>
    <div class="inactive-actions"><button type="button" class="billing-btn billing-btn-sm" onclick="openActivateModal()">Make active</button><button type="button" class="card-btn" onclick="openBillingModal()">Add a company to my plan</button></div>
  </div>`
    : "";
  const localTime = (iso: string) => `<span class="local-time" data-at="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 16).replace("T", " "))} UTC</span>`;
  const activateModal = selectedInactive
    ? `<div class="modal-overlay" id="activate-modal" style="display:none" onclick="if(event.target===this)closeActivateModal()">
    <div class="modal-box">
      <div class="modal-header">
        <h2 style="font-family:Georgia,serif;font-size:22px;font-weight:700">Make ${eSelName} active</h2>
        <button class="chat-close" onclick="closeActivateModal()" aria-label="Close">&times;</button>
      </div>
      <div class="modal-body">
        ${freeSlot
          ? `<p class="modal-text">Your plan has a free slot: ${eSelName} becomes active right away and the AI starts working on it.</p>`
          : `<p class="modal-text">Your plan covers ${plural(subscribedCount)} and ${subscribedCount === 1 ? "it is" : "they are all"} active. Pick one to pause; its website and apps stay online.</p>
        <div class="activate-list">${activeCompanies
          .map((c, i) => `<label><input type="radio" name="replace-company" value="${escapeHtml(c.id)}"${i === 0 ? " checked" : ""}${nextSwitch ? " disabled" : ""}> ${escapeHtml(c.name)}</label>`)
          .join("")}</div>
        <p class="modal-note">You can switch once a day. ${nextSwitch ? `Next switch possible: ${localTime(nextSwitch)}.` : "After this switch, the next one is possible in 24 hours."}</p>`}
        <button type="button" id="activate-btn" class="billing-btn" style="width:100%;padding:12px" onclick="submitActivate()"${!freeSlot && nextSwitch ? " disabled" : ""}>Make active</button>
        <div id="activate-msg" class="card-error" style="display:none"></div>
        <div class="modal-note" style="text-align:center">Or <button type="button" class="link-btn" onclick="closeActivateModal();openBillingModal()">add a company to your plan</button>.</div>
      </div>
    </div>
  </div>`
    : "";

  const cIdSafe = selectedCompany ? escapeHtml(selectedCompany.id) : "";

  const hasLayout = !!(selectedCompany && companyData);
  // The Apps column's input; the browser keeps the same object (APPS_STATE)
  // and re-renders it with renderAppsColumn()
  const appsInput: AppsColumnInput | null = selectedCompany && companyData
    ? {
        apps: companyData.apps || [],
        signups: companyData.signups || {},
        domains: companyData.customDomains || [],
        companyId: selectedCompany.id,
        cloudflare: !!companyData.domainCloudflare,
        slug: selectedCompany.slug,
        protocol,
        baseDomain,
        eligible: isSubscribed && !selectedInactive,
        inactive: selectedInactive,
        subscribed: isSubscribed
      }
    : null;
  // Layout, four columns: left panel (tabs; its Documents list links to the
  // repos host) | Needs you + Email | Business, Apps (the website first),
  // Secrets | chat. The browser
  // re-renders the panes, #needs-you-box, #email-box, #cards-box and, in the
  // Business section, #payments-box and #usage-box in refreshDashboard()
  // (keep both in sync); #secrets-box only after its own save or delete, so
  // a key being typed survives the live updates.
  const companySection =
    selectedCompany && companyData
      ? `
    ${sidePanelHTML(companyData, cIdSafe, `/repos-login?slug=${encodeURIComponent(selectedCompany.slug)}`)}
    <main class="mid" id="dashboard-content">
      <div class="mid-box" id="repo-link-box" hidden></div>
      <div class="mid-box" id="needs-you-box">${needsYouBoxHTML(companyData.cards)}</div>
      <div class="mid-box" id="email-box">${emailBoxHTML(companyData.emails, selectedCompany.id)}</div>
      <div class="mid-box" id="trash-box">${trashBoxHTML(companyData.trash)}</div>
    </main>
    <section class="apps-col" id="apps-col" aria-label="Apps">
      <div class="mid-box" id="business-box">
        <div class="section business-card">
          <h3>Business</h3>
          ${businessHeadHTML(selectedCompany, billing, selectedInactive)}
          <div id="payments-box">${paymentsHTML(companyData.payments, selectedCompany.id)}</div>
          <div id="usage-box">${usageHTML(companyData.usage)}</div>
        </div>
      </div>
      <div class="mid-box" id="cards-box">${appsColumnHTML(appsInput!)}</div>
      <div class="mid-box" id="secrets-box">${secretsHTML(companyData.secrets)}</div>
      <div class="mid-box" id="agents-box">${agentsHTML(companyData.mcpGrants)}</div>
    </section>`
      : `<p class="empty">No companies yet. <a href="/new">Create your first company</a></p>${
          mcpGrants?.length ? `<div class="mid-box" id="agents-box">${agentsHTML(mcpGrants)}</div>` : ""
        }`;

  const chatHTML = `<section class="chat-widget" id="chat-widget" aria-label="Chat">
    <div class="chat-header">
      <span>Chat</span>
      <button class="chat-close" onclick="toggleChat()" aria-label="Close chat">&times;</button>
    </div>
    <div class="chat-scroll">
      <div class="chat-messages" id="chat-messages"></div>
      <button type="button" class="chat-jump" id="chat-jump" hidden>↓ New messages</button>
    </div>
    ${selectedInactive ? `
    <div class="chat-input-area">
      <div class="chat-inactive">This company is inactive, so the chat is off. <button type="button" class="link-btn" onclick="openActivateModal()">Make it active</button> or <button type="button" class="link-btn" onclick="openBillingModal()">add a company to your plan</button>.</div>
    </div>` : `
    <div class="chat-input-area">
      <div class="chat-note" id="chat-note" role="status" hidden></div>
      <div class="chat-input-wrap">
        <input type="text" id="chat-input" placeholder="Ask Polsia anything..." onkeydown="if(event.key==='Enter')sendMessage()" />
        <button class="chat-send" onclick="sendMessage()" aria-label="Send">→</button>
      </div>
    </div>`}
  </section>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${(() => { const n = pendingCount(companyData?.cards); return n ? `(${n}) ` : ""; })()}Dashboard — Open Polsia</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #fff; --fg: #111; --muted: #777; --line: #ddd; --line-soft: #eee;
      --hover: #f3f3f3; --switch-off: #d1d1d6; --chat-bg: #fafafa; --user-bubble: #eef4fb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #121212; --fg: #e0e0e0; --muted: #8a8a8a; --line: #333; --line-soft: #262626;
        --hover: #1f1f1f; --switch-off: #48484a; --chat-bg: #181818; --user-bubble: #1c2733;
      }
    }
    body {
      font-family: Georgia, 'Times New Roman', serif;
      color: var(--fg);
      background: var(--bg);
    }

    /* Topbar */
    .topbar {
      border-bottom: 1px solid #ddd;
      padding: 12px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      font-size: 14px;
      flex: none;
    }
    .topbar-left {
      display: flex;
      align-items: center;
      gap: 16px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .topbar h1 {
      font-family: Georgia, 'Times New Roman', serif;
      font-size: 28px;
      font-weight: 700;
      font-style: italic;
    }
    .topbar select {
      background: #fff;
      color: #111;
      border: 1px solid #ccc;
      padding: 6px 12px;
      border-radius: 4px;
      font-size: 13px;
      font-family: inherit;
      max-width: 200px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .topbar-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 4px 12px;
      background: #fff;
      color: #111;
      border: 1px solid #ccc;
      border-radius: 4px;
      font-size: 13px;
      text-decoration: none;
      cursor: pointer;
    }
    .topbar-btn:hover { background: #f5f5f5; }
    .topbar-delete { color: #c0392b; border-color: #ddd; }
    .topbar-delete:hover { background: #fdf0f0; }
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 16px;
      font-size: 13px;
    }
    .topbar-right span { color: #888; }
    .topbar-right a {
      color: #888;
      text-decoration: underline;
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .topbar-right a:hover { color: #111; }

    /* Layout. Desktop: left panel (tabs) | Needs you + Email | Apps | chat,
       each column scrolling on its own under the topbar. Medium screens:
       Needs you + Email above Apps in one column. Small screens: one column
       (Needs you, tabs, apps, email) and the chat full screen behind a
       floating button. */
    body.has-layout {
      display: flex;
      flex-direction: column;
      height: 100vh;
      height: 100dvh;
      overflow: hidden;
    }
    .layout {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: repeat(3, minmax(280px, 360px)) minmax(380px, 1fr);
    }
    .side, .mid, .apps-col {
      min-height: 0;
      overflow-y: auto;
      border-right: 1px solid var(--line);
    }
    .mid-box { padding: 0 20px; }
    #needs-you-box, #business-box { padding-top: 16px; }
    #cards-box, #email-box { padding-bottom: 24px; }
    .container { padding: 24px; }
    @media (min-width: 900px) and (max-width: 1279px) {
      .layout {
        grid-template-columns: 240px minmax(300px, 380px) minmax(0, 1fr);
        grid-template-rows: minmax(0, 2fr) minmax(0, 3fr);
        grid-template-areas: "side mid chat" "side apps chat";
      }
      .side { grid-area: side; }
      .mid { grid-area: mid; border-bottom: 1px solid var(--line); }
      .apps-col { grid-area: apps; }
      .chat-widget { grid-area: chat; }
    }

    /* Sections */
    .section {
      margin-bottom: 24px;
    }
    .mid .section-item, .apps-col .section-item { font-size: 14px; padding: 8px 0; }
    .mid .item-link strong { font-size: 14px; }
    .section h3 {
      font-family: Georgia, 'Times New Roman', serif;
      font-size: 17px;
      font-weight: 700;
      padding-bottom: 8px;
      border-bottom: 2px solid #111;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: baseline;
    }
    .show-all {
      font-size: 13px;
      font-weight: normal;
      color: #666;
      text-decoration: none;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
    }
    .show-all:hover { text-decoration: underline; }

    /* Section items */
    .section-item {
      padding: 10px 0;
      border-bottom: 1px solid #eee;
      font-size: 15px;
      line-height: 1.5;
    }
    .section-item:last-child { border-bottom: none; }
    .item-link {
      color: inherit;
      text-decoration: none;
      display: block;
    }
    .item-link:hover { color: #555; }
    .item-link strong {
      font-size: 15px;
    }
    .item-desc {
      font-size: 13px;
      color: #555;
      margin-top: 3px;
      line-height: 1.4;
    }
    .item-meta {
      margin-top: 4px;
      font-size: 12px;
      color: #888;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
    }
    .email-dir {
      font-size: 13px;
      color: #888;
    }
    /* Badges */
    .badge {
      display: inline-block;
      padding: 1px 7px;
      border-radius: 3px;
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
    }
    .badge-todo { background: #e2e3e5; color: #383d41; }
    .badge-in_progress { background: #cce5ff; color: #004085; }
    .badge-completed { background: #d4edda; color: #155724; }
    .badge-recurring { background: #e8daef; color: #6c3483; }
    .badge-rejected { background: #f5b7b1; color: #78281f; }
    .badge-failed { background: #f8d7da; color: #721c24; }

    /* Chat FAB: small screens only (the chat is always visible on desktop) */
    .chat-fab {
      position: fixed;
      bottom: 20px;
      right: 16px;
      padding: 12px 24px;
      background: #111;
      color: #fff;
      border: none;
      border-radius: 24px;
      font-family: Georgia, 'Times New Roman', serif;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 2px 12px rgba(0,0,0,0.15);
      z-index: 1000;
      display: none;
    }
    .chat-fab:hover { background: #333; }

    /* Chat: the remaining width on desktop */
    .chat-widget {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      background: var(--chat-bg);
      overflow: hidden;
    }
    .chat-header {
      padding: 14px 24px;
      font-size: 18px;
      font-weight: 700;
      border-bottom: 1px solid #ddd;
      flex-shrink: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .chat-header .chat-close { display: none; }
    .chat-messages > *, .chat-input-wrap { width: 100%; max-width: 780px; margin-left: auto; margin-right: auto; }

    @media (max-width: 899px) {
      body.has-layout { display: block; height: auto; overflow: visible; }
      body.has-layout.chat-open { overflow: hidden; }
      .layout { display: flex; flex-direction: column; }
      .mid, .apps-col { display: contents; }
      .side, .mid, .apps-col { border-right: none; overflow: visible; }
      #needs-you-box { order: 1; }
      #email-box { order: 4; padding-bottom: 88px; }
      .side { order: 2; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); margin-bottom: 16px; }
      #cards-box { order: 3; padding-bottom: 0; }
      #business-box, #secrets-box, #agents-box { order: 3; }
      #trash-box { order: 4; }
      .mid-box { padding: 0 16px; }
      .tabs { position: static; padding: 8px 16px 0; }
      .chat-fab { display: block; }
      .chat-fab.hidden { display: none; }
      .chat-widget { position: fixed; inset: 0; z-index: 1001; display: none; background: var(--bg); }
      .chat-widget.open { display: flex; }
      .chat-header { padding: 12px 16px; }
      .chat-header .chat-close { display: inline-block; }
      .topbar { padding: 10px 16px; }
      .topbar h1 { font-size: 22px; }
      .topbar-right span { display: none; }
    }
    .chat-close {
      background: none;
      border: none;
      font-size: 24px;
      cursor: pointer;
      color: #888;
      line-height: 1;
      padding: 0 4px;
    }
    .chat-close:hover { color: #111; }
    .chat-scroll { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
    .chat-messages {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 20px 24px;
    }
    .chat-msg.chat-user .chat-text { background: var(--user-bubble); border-radius: 10px; padding: 8px 12px; }
    @media (max-width: 899px) {
      .chat-messages { padding: 16px; }
    }
    .chat-msg {
      margin-bottom: 14px;
      font-size: 14px;
      line-height: 1.6;
    }
    .chat-msg .chat-role {
      font-weight: 700;
      font-size: 11px;
      text-transform: uppercase;
      margin-bottom: 2px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      letter-spacing: 0.3px;
    }
    .chat-msg.chat-user .chat-role { color: #2980b9; }
    .chat-via { font-weight: 400; text-transform: none; color: #888; margin-left: 4px; }
    .chat-msg.chat-agent .chat-role { color: #888; }
    .chat-msg .chat-text { color: #222; }
${MARKDOWN_CSS}
    .chat-msg .chat-text.rendered-md { font-size: 14px; line-height: 1.6; }
    .chat-msg .chat-text.rendered-md p { margin-bottom: 6px; }
    .chat-msg .chat-text.rendered-md pre { padding: 8px; font-size: 12px; }
    .chat-msg .chat-text.rendered-md h1, .chat-msg .chat-text.rendered-md h2, .chat-msg .chat-text.rendered-md h3 { margin: 8px 0 4px; }
    .chat-msg .chat-text.rendered-md ul { margin: 0 0 6px 16px; }
    .chat-input-area {
      flex-shrink: 0;
      padding: 12px 24px 20px;
    }
    .chat-input-wrap {
      display: flex;
      align-items: center;
      border: 1px solid #ccc;
      border-radius: 12px;
      background: var(--bg);
      box-shadow: 0 1px 4px rgba(0,0,0,0.05);
    }
    .chat-input-wrap:focus-within { border-color: #888; }
    .chat-input-area input {
      flex: 1;
      min-width: 0;
      border: none;
      padding: 14px 16px;
      font-size: 15px;
      outline: none;
      font-family: Georgia, 'Times New Roman', serif;
      background: transparent;
      color: inherit;
    }
    @media (max-width: 899px) {
      .chat-input-area { padding: 8px 12px 12px; }
    }
    .chat-send {
      padding: 14px 20px;
      background: none;
      color: #111;
      border: none;
      font-size: 20px;
      cursor: pointer;
    }
    .chat-send:hover { color: #555; }
    .chat-send:disabled { opacity: 0.3; cursor: not-allowed; }
    .chat-streaming::after {
      content: '\\25CF';
      animation: blink 1s infinite;
      margin-left: 2px;
    }
    @keyframes blink { 50% { opacity: 0; } }

    .chat-note { font-size: 13px; color: #8a6100; margin: 0 auto 6px; max-width: 780px; }
    .chat-more { text-align: center; font-size: 13px; color: #888; padding: 0 0 10px; }
    @media (prefers-color-scheme: dark) { .chat-note { color: #e0b252; } }
    /* Tool calls in chat: one item per call (chat-items.ts) */
${CHAT_ITEMS_CSS}
    /* Billing modal */
    .modal-overlay {
      position: fixed;
      top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0,0,0,0.4);
      z-index: 2000;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .modal-box {
      background: #fff;
      border-radius: 12px;
      width: 420px;
      max-width: 90vw;
      box-shadow: 0 8px 30px rgba(0,0,0,0.15);
      overflow: hidden;
    }
    .modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 20px 24px 0;
    }
    .modal-body {
      padding: 20px 24px 24px;
    }

    /* Billing card */
    .billing-btn {
      display: inline-block;
      padding: 10px 24px;
      background: #111;
      color: #fff;
      border: none;
      border-radius: 6px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .billing-btn:hover { background: #333; }
    .billing-btn-sm { padding: 6px 16px; font-size: 12px; }

    .empty {
      font-size: 18px;
      color: #666;
      text-align: center;
      padding: 60px 0;
    }
    .empty a {
      color: #111;
      text-decoration: underline;
    }

    @media (prefers-color-scheme: dark) {
      body { background: #121212; color: #e0e0e0; }
      .topbar { border-bottom-color: #333; }
      .topbar select { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
      .topbar-btn { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
      .topbar-btn:hover { background: #2a2a2a; }
      .topbar-delete { color: #e74c3c; }
      .topbar-delete:hover { background: #2a1515; }
      .topbar-right span { color: #888; }
      .topbar-right a { color: #888; }
      .topbar-right a:hover { color: #e0e0e0; }
      .section h3 { border-bottom-color: #e0e0e0; }
      .section-item { border-bottom-color: #2a2a2a; }
      .item-link { color: #e0e0e0; }
      .item-link:hover { color: #bbb; }
      .item-desc { color: #999; }
      .item-meta { color: #777; }
      .show-all { color: #999; }
      .billing-btn { background: #e0e0e0; color: #111; }
      .billing-btn:hover { background: #ccc; }
      .modal-box { background: #1e1e1e; }
      .modal-box select { background: #2a2a2a; color: #e0e0e0; border-color: #444; }
      .chat-fab { background: #e0e0e0; color: #111; }
      .chat-fab:hover { background: #ccc; }
      .chat-input-wrap { border-color: #444; }
      .chat-input-wrap:focus-within { border-color: #777; }
      .chat-header { border-bottom-color: #333; }
      .chat-close { color: #888; }
      .chat-close:hover { color: #e0e0e0; }
      .chat-msg .chat-text { color: #ccc; }
      .chat-input-area input { color: #e0e0e0; }
      .chat-send { color: #e0e0e0; }
      .chat-send:hover { color: #999; }
      .empty { color: #999; }
      .empty a { color: #e0e0e0; }
    }
${NEEDS_YOU_CSS}
${REPOS_CSS}
${SECRETS_CSS}
${AGENTS_CSS}
${TRASH_CSS}
${PAYMENTS_CSS}
${USAGE_CSS}
${APPS_CSS}
${SIDE_PANEL_CSS}
    .inactive-banner { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px 20px; flex-wrap: wrap; padding: 10px 24px; background: #fff4e5; color: #5c3b00; border-bottom: 1px solid #f0d9b5; font: 13px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .inactive-text { flex: 1 1 320px; }
    .inactive-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .inactive-actions .card-btn { padding: 6px 12px; }
    .chat-inactive { width: 100%; max-width: 780px; margin: 0 auto; padding: 12px 16px; border: 1px solid #f0d9b5; border-radius: 12px; background: #fff4e5; color: #5c3b00; font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .link-btn { background: none; border: none; padding: 0; font: inherit; color: inherit; text-decoration: underline; cursor: pointer; }
    .chat-inactive .link-btn { font-weight: 600; }
    .modal-text { font-size: 14px; line-height: 1.5; margin-bottom: 14px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .modal-note { font-size: 12px; color: var(--muted); line-height: 1.5; margin: 10px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .activate-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 8px; font: 14px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .activate-list label { display: flex; gap: 8px; align-items: center; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; cursor: pointer; }
    .billing-btn:disabled { opacity: 0.5; cursor: default; }
    /* Business: name and plan, then payments and usage, one list of rows */
    .business-card #payments-box:has(+ #usage-box:not(:empty)) .section-item:last-child { border-bottom: 1px solid var(--line-soft); }
    .business-card .biz-head:has(+ #payments-box:empty + #usage-box:empty) { border-bottom: none; }
    .biz-desc { font-size: 13px; color: var(--muted); line-height: 1.4; margin-bottom: 6px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
    .biz-row { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; padding: 2px 0; }
    .biz-row > span:first-child { flex: none; }
    .biz-row > span:last-child { text-align: right; }
    .biz-row .badge { margin-right: 4px; }
    .biz-start { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 6px; }
    .biz-start .item-meta { margin-top: 0; }
    .biz-row a, .biz-start a { color: inherit; }
    .biz-failed { color: #c33; }
    @media (max-width: 899px) { .inactive-banner { padding: 10px 16px; } }
    @media (prefers-color-scheme: dark) {
      .inactive-banner, .chat-inactive { background: #2b2113; color: #f3d9a4; border-color: #4a3a1f; }
    }
  </style>
</head>
<body${hasLayout ? ' class="has-layout"' : ""}>
  <div class="topbar">
    <div class="topbar-left">
      <h1 style="white-space:nowrap"><svg class="brand-mark" aria-hidden="true" viewBox="0 0 100 100" width="0.9em" height="0.9em" style="vertical-align:-0.08em;margin-right:0.3em;font-style:normal" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/><path d="M76 10 H90 V24"/><circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/><circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/><path d="M36 64 Q50 74 64 64"/></svg>Open Polsia</h1>
      ${companySwitcher}
    </div>
    <div class="topbar-right">
      <span>${eName}</span>
      <a onclick="signOut()">Sign out</a>
    </div>
  </div>

  ${inactiveBanner}
  ${hasLayout ? `<div class="layout" id="layout">
    ${companySection}
    ${chatHTML}
  </div>` : `<div class="container">${companySection}</div>`}

${activateModal}
  <!-- Billing Modal -->
  <div class="modal-overlay" id="billing-modal" style="display:none" onclick="if(event.target===this)closeBillingModal()">
    <div class="modal-box">
      <div class="modal-header">
        <h2 style="font-family:Georgia,serif;font-size:22px;font-weight:700" id="billing-modal-title">Subscribe to Open Polsia</h2>
        <button class="chat-close" onclick="closeBillingModal()">&times;</button>
      </div>
      <div class="modal-body" id="billing-modal-new">
        <div style="margin-bottom:20px">
          <div style="font-size:15px;margin-bottom:8px"><strong>AI Employee Companies</strong></div>
          <div style="font-size:13px;color:#666;margin-bottom:12px">$50/mo per company &middot; 3-day free trial &middot; <a href="/pricing" target="_blank" style="color:#666">See pricing</a></div>
          <div style="display:flex;align-items:center;gap:12px">
            <label style="font-size:13px">Number of companies:</label>
            <select id="billing-qty" style="padding:6px 10px;border:1px solid #ccc;border-radius:4px;font-size:14px">
              <option value="1">1 company</option>
              <option value="2">2 companies</option>
              <option value="3">3 companies</option>
              <option value="5">5 companies</option>
              <option value="10">10 companies</option>
            </select>
          </div>
        </div>
        <div style="border-top:1px solid #eee;padding-top:16px;margin-bottom:16px">
          <div style="font-size:13px;color:#666" id="billing-summary">Total: $50/mo (3-day free trial)</div>
        </div>
        <button onclick="startCheckout()" class="billing-btn" style="width:100%;padding:12px">Start free trial</button>
        <div style="font-size:11px;color:#999;text-align:center;margin-top:8px">You can cancel anytime during the trial</div>
      </div>
      <div class="modal-body" id="billing-modal-upgrade" style="display:none">
        <div style="margin-bottom:16px">
          <div style="font-size:15px;margin-bottom:8px"><strong>Add a company to your plan</strong></div>
          <div style="font-size:13px;color:#666;margin-bottom:12px">Your plan covers <strong>${plural(subscribedCount)}</strong> and you have <strong>${companies.length}</strong>.${selectedInactive ? ` The new slot goes to ${eSelName}.` : ""} $50/mo per company.</div>
          <div style="display:flex;align-items:center;gap:12px">
            <label style="font-size:13px">New company count:</label>
            <select id="upgrade-qty" style="padding:6px 10px;border:1px solid #ccc;border-radius:4px;font-size:14px">
              ${Array.from({ length: 10 }, (_, i) => subscribedCount + 1 + i).filter((n) => n <= 100).map((n) => `<option value="${n}"${n === subscribedCount + 1 ? ' selected' : ''}>${n} companies</option>`).join('')}
            </select>
          </div>
        </div>
        <div style="border-top:1px solid #eee;padding-top:16px;margin-bottom:16px">
          <div style="font-size:13px;color:#666" id="upgrade-summary"></div>
        </div>
        <button onclick="submitUpgrade()" id="upgrade-btn" class="billing-btn" style="width:100%;padding:12px">Upgrade plan</button>
        <div style="font-size:11px;color:#999;text-align:center;margin-top:8px">Prorated charges apply immediately</div>
      </div>
    </div>
  </div>

  ${hasLayout ? `<button class="chat-fab" id="chat-fab" onclick="toggleChat()">Chat</button>` : ""}

  <script>
    var COMPANY_ID = '${cIdSafe}';
    var COMPANY_SLUG = '${selectedCompany ? escapeHtml(selectedCompany.slug) : ""}';
    var BASE_DOMAIN = '${baseDomain}';
    var PROTOCOL = '${protocol}';
    var COMPANY_INACTIVE = ${selectedInactive ? "true" : "false"};
    // The Apps column's data (see apps-card.ts); refreshDashboard updates it
    var APPS_STATE = ${appsInput ? safeJson(appsInput) : "null"};

    // Desktop: the chat is always visible. Small screens: the Chat button
    // opens it full screen, the close button hides it again.
    function toggleChat(force) {
      var widget = document.getElementById('chat-widget');
      var fab = document.getElementById('chat-fab');
      if (!widget) return;
      var isOpen = typeof force === 'boolean' ? force : !widget.classList.contains('open');
      widget.classList.toggle('open', isOpen);
      if (fab) fab.classList.toggle('hidden', isOpen);
      document.body.classList.toggle('chat-open', isOpen);
      if (isOpen) {
        var input = document.getElementById('chat-input');
        if (input) input.focus();
        if (chatFollow) chatFollow.jump();
      }
    }
    document.addEventListener('keydown', function(e) {
      var widget = document.getElementById('chat-widget');
      if (e.key === 'Escape' && widget && widget.classList.contains('open')) toggleChat(false);
    });

    function switchCompany(id) {
      window.location.href = '/dashboard/' + id;
    }
    function deleteCompany() {
      if (!COMPANY_ID) return;
      if (!confirm('Are you sure you want to delete this company? This cannot be undone.')) return;
      fetch('/api/companies/' + COMPANY_ID, {
        method: 'DELETE',
        credentials: 'include',
      }).then(function(r) {
        if (r.ok) window.location.href = '/dashboard';
      });
    }
    function signOut() {
      fetch('/api/auth/sign-out', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({}),
      }).then(function() { window.location.href = '/'; });
    }

    var IS_SUBSCRIBED = ${isSubscribed ? "true" : "false"};


    function openBillingModal() {
      document.getElementById('billing-modal').style.display = 'flex';
      if (IS_SUBSCRIBED) {
        document.getElementById('billing-modal-title').textContent = 'Add a company to your plan';
        document.getElementById('billing-modal-new').style.display = 'none';
        document.getElementById('billing-modal-upgrade').style.display = 'block';
      } else {
        document.getElementById('billing-modal-title').textContent = 'Subscribe to Open Polsia';
        document.getElementById('billing-modal-new').style.display = 'block';
        document.getElementById('billing-modal-upgrade').style.display = 'none';
        updateBillingSummary();
      }
    }
    function closeBillingModal() {
      document.getElementById('billing-modal').style.display = 'none';
    }
    function updateBillingSummary() {
      var qty = parseInt(document.getElementById('billing-qty').value, 10) || 1;
      document.getElementById('billing-summary').textContent = 'Total: $' + (qty * 50) + '/mo (3-day free trial)';
    }
    // Attach change listener
    (function() {
      var sel = document.getElementById('billing-qty');
      if (sel) sel.addEventListener('change', updateBillingSummary);
    })();

    function startCheckout() {
      var qty = parseInt(document.getElementById('billing-qty').value, 10) || 1;
      fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ quantity: qty }),
      }).then(function(r) { return r.json(); })
        .then(function(data) { if (data.url) window.location.href = data.url; });
    }

    function updateUpgradeSummary() {
      var el = document.getElementById('upgrade-qty');
      var summary = document.getElementById('upgrade-summary');
      if (!el || !summary) return;
      var qty = parseInt(el.value, 10) || 1;
      summary.textContent = 'New total: $' + (qty * 50) + '/mo for ' + qty + ' companies';
    }
    (function() {
      var sel = document.getElementById('upgrade-qty');
      if (sel) {
        sel.addEventListener('change', updateUpgradeSummary);
        updateUpgradeSummary();
      }
    })();

    function submitUpgrade() {
      var qty = parseInt(document.getElementById('upgrade-qty').value, 10);
      if (!qty) return;
      var btn = document.getElementById('upgrade-btn');
      btn.textContent = 'Upgrading...';
      btn.disabled = true;
      fetch('/api/billing/update-quantity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ quantity: qty, activateCompanyId: COMPANY_INACTIVE ? COMPANY_ID : undefined }),
      }).then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.ok) {
            window.location.reload();
          } else {
            btn.textContent = 'Upgrade plan';
            btn.disabled = false;
            alert(data.error || 'Failed to upgrade');
          }
        }).catch(function() {
          btn.textContent = 'Upgrade plan';
          btn.disabled = false;
          alert('Network error');
        });
    }

    // --- Active / inactive company (see plan.ts) ---
    function openActivateModal() {
      var m = document.getElementById('activate-modal');
      if (m) m.style.display = 'flex';
    }
    function closeActivateModal() {
      var m = document.getElementById('activate-modal');
      if (m) m.style.display = 'none';
    }
    function activateMsg(html) {
      var e = document.getElementById('activate-msg');
      if (!e) return;
      e.innerHTML = html || '';
      e.style.display = html ? '' : 'none';
      paintLocalTimes(e);
    }
    function submitActivate() {
      var btn = document.getElementById('activate-btn');
      var picked = document.querySelector('input[name="replace-company"]:checked');
      if (!btn || !COMPANY_ID) return;
      btn.disabled = true;
      btn.textContent = 'Working...';
      activateMsg('');
      fetch('/api/companies/' + COMPANY_ID + '/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(picked ? { replaceCompanyId: picked.value } : {})
      }).then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok, j: j }; }); })
        .then(function(res) {
          if (res.ok) { window.location.reload(); return; }
          btn.disabled = false;
          btn.textContent = 'Make active';
          var j = res.j || {};
          activateMsg(sideEsc(j.error || 'Something went wrong, please try again.')
            + (j.nextSwitchAt ? ' Next switch possible: <span class="local-time" data-at="' + sideEsc(j.nextSwitchAt) + '">' + sideEsc(String(j.nextSwitchAt).slice(0, 16).replace('T', ' ')) + ' UTC</span>.' : ''));
        })
        .catch(function() { btn.disabled = false; btn.textContent = 'Make active'; activateMsg('Network error, please try again.'); });
    }

    function manageSubscription() {
      fetch('/api/billing/portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      }).then(function(r) { return r.json(); })
        .then(function(data) { if (data.url) window.location.href = data.url; });
    }

    // --- Chat ---
    // One item per tool call, its result folded in (chat-items.ts). The
    // newest rows are loaded first (older ones when scrolled to the top),
    // then only rows after the cursor (last). While a turn runs that this
    // tab didn't send (another tab, an email, or after a reload),
    // /chat/streaming (indexes only) is polled for the text so far, and new
    // rows are loaded when the cursor moved.
${CHAT_ITEMS_SCRIPT}
    var chatRows = [];
    var chatLastMark = null;
    var chatMore = false;
    var chatRuns = [];
    var chatRunningNow = false;
    var chatStreamingText = '';
    var chatLoadingOlder = false;
    var chatPollTimer = null;
    // Follows the bottom only while the founder is there (chatFollower)
    var chatFollow = null;

    function chatApi(q) { return '/api/company/' + COMPANY_ID + '/chat' + (q || ''); }
    chatRowsUrl = function(ids) { return chatApi('/rows?ids=' + ids.map(encodeURIComponent).join(',')); };
    chatOnFull = function() { renderChat(true); };

    function chatTake(data) {
      chatRuns = data.runs || [];
      chatRunningNow = !!data.running;
      chatStreamingText = data.streaming || '';
      if (data.last) chatLastMark = data.last;
    }
    /** Rows after the cursor are the newest: a row seen before (a message
     *  moved to the end, e.g. an email that waited for its turn) moves too */
    function chatMerge(rows) {
      var fresh = {};
      for (var j = 0; j < rows.length; j++) fresh[rows[j].id] = true;
      chatRows = chatRows.filter(function(r) { return !fresh[r.id]; }).concat(rows);
    }

    /** reset: the newest page again (a first load, or the chat was cleared) */
    function loadChat(reset) {
      if (!COMPANY_ID) return;
      var incremental = !reset && chatLastMark !== null;
      fetch(incremental ? chatApi('?after=' + encodeURIComponent(chatLastMark)) : chatApi('?limit=150'), { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          // The open stream paints the turn this tab sent
          if (isSending) return;
          if (data.reset) { chatLastMark = null; loadChat(true); return; }
          if (incremental) chatMerge(data.messages || []);
          else { chatRows = data.messages || []; chatMore = !!data.more; }
          chatTake(data);
          renderChat();
          if (data.running) chatPollSoon();
          else stopChatPoll();
        });
    }

    function loadOlderChat() {
      if (!chatMore || chatLoadingOlder || !chatRows.length || isSending) return;
      chatLoadingOlder = true;
      // (rows of an old run can share a time: the id breaks the tie)
      fetch(chatApi('?limit=150&before=' + encodeURIComponent(chatRows[0].created_at) + '&beforeId=' + encodeURIComponent(chatRows[0].id)), { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          chatLoadingOlder = false;
          var known = {};
          for (var i = 0; i < chatRows.length; i++) known[chatRows[i].id] = true;
          chatRows = (data.messages || []).filter(function(r) { return !known[r.id]; }).concat(chatRows);
          chatMore = !!data.more;
          var el = document.getElementById('chat-messages');
          var fromBottom = el ? el.scrollHeight - el.scrollTop : 0;
          renderChat(true);
          if (chatFollow) chatFollow.keep(fromBottom);
        }, function() { chatLoadingOlder = false; });
    }

    function stopChatPoll() {
      if (chatPollTimer) clearTimeout(chatPollTimer);
      chatPollTimer = null;
    }
    function chatPollSoon() {
      stopChatPoll();
      chatPollTimer = setTimeout(chatPoll, 700);
    }
    function chatPoll() {
      chatPollTimer = null;
      if (isSending || !COMPANY_ID) return;
      fetch(chatApi('/streaming'), { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (isSending) return;
          chatRuns = data.runs || [];
          // A step was stored, or the turn ended: the new rows
          if (!data.message || data.last !== chatLastMark) { loadChat(); return; }
          chatStreamingText = data.message.content || '';
          showStreamingBubble(chatStreamingText);
          chatPollSoon();
        })
        .catch(function() { if (!isSending) chatPollSoon(); });
    }

    function streamingBubbleHTML(text) {
      return '<div id="streaming-bubble" class="chat-msg chat-agent"><div class="chat-role">assistant</div>'
        + '<div class="chat-text rendered-md chat-streaming">' + (text ? renderMarkdown(text) : '') + '</div></div>';
    }
    function showStreamingBubble(text) {
      var el = document.getElementById('chat-messages');
      if (!el) return;
      var mark = chatFollow ? chatFollow.mark() : 0;
      var bubble = document.getElementById('streaming-bubble');
      if (bubble) bubble.outerHTML = streamingBubbleHTML(text);
      else el.insertAdjacentHTML('beforeend', streamingBubbleHTML(text));
      if (chatFollow) chatFollow.after(mark);
    }

    function chatTextHTML(m) {
      var cls = m.role === 'user' ? 'chat-user' : 'chat-agent';
      // A connected agent's note: plain text and code spans, never links
      var rendered = m.role === 'user' ? esc(m.content) : m.source === 'mcp' ? esc(m.content).replace(/\\x60([^\\x60]+)\\x60/g, '<code>$1</code>') : renderMarkdown(m.content);
      return '<div class="chat-msg ' + cls + '">'
        + '<div class="chat-role">' + esc(m.role) + (m.source === 'email' ? ' <span class="chat-via">via email</span>' : m.source === 'support' ? ' <span class="chat-via">via OpenPolsia support</span>' : m.source === 'mcp' ? ' <span class="chat-via">connected agent</span>' : '') + '</div>'
        + '<div class="chat-text rendered-md">' + rendered + '</div>'
        + '</div>';
    }

    /** The loaded rows. A call without a result waits (spinner) only while
     *  its own run is running. Follows the bottom only while the founder is
     *  there; keepScroll: leave the scroll alone (older rows, an opened item). */
    function renderChat(keepScroll) {
      var el = document.getElementById('chat-messages');
      if (!el) return;
      var mark = chatFollow ? chatFollow.mark() : 0;
      var items = chatItems(chatRows);
      var html = chatMore ? '<div class="chat-more"><button type="button" class="link-btn" onclick="loadOlderChat()">Earlier messages</button></div>' : '';
      var shown = false;
      for (var k = 0; k < items.length; k++) {
        var it = items[k];
        if (it.kind === 'tool') {
          html += chatToolHTML(it, !!it.run && chatRuns.indexOf(it.run) >= 0);
          shown = true;
        } else if (it.row.role === 'user' || String(it.row.content || '').trim()) {
          // (an empty reply, from before, shows nothing)
          html += chatTextHTML(it.row);
          shown = true;
        }
      }
      if (chatRunningNow) { html += streamingBubbleHTML(chatStreamingText); shown = true; }
      el.innerHTML = shown || chatMore ? html : '<div style="color:#999;font-size:14px;padding:8px 0">No messages yet</div>';
      if (chatFollow && !keepScroll) chatFollow.after(mark);
    }

    /** A short line above the input (e.g. the AI is still answering) */
    function chatNote(text) {
      var note = document.getElementById('chat-note');
      if (!note) return;
      note.textContent = text || '';
      note.hidden = !text;
    }

    var isSending = false;

    function sendMessage() {
      if (COMPANY_INACTIVE) return;
      var input = document.getElementById('chat-input');
      var text = input.value.trim();
      if (!text || !COMPANY_ID || isSending) return;
      // One turn at a time (the server turns a second one away too)
      if (chatRunningNow) {
        chatNote("I'm still answering your last message. Send this one when I'm done.");
        return;
      }
      chatNote('');
      input.value = '';
      isSending = true;

      // This tab's stream paints the turn from now on
      stopChatPoll();
      var oldBubble = document.getElementById('streaming-bubble');
      if (oldBubble) oldBubble.remove();

      var el = document.getElementById('chat-messages');

      // Add user message immediately
      var userDiv = document.createElement('div');
      userDiv.className = 'chat-msg chat-user';
      userDiv.innerHTML = '<div class="chat-role">user</div><div class="chat-text">' + esc(text) + '</div>';
      el.appendChild(userDiv);

      // Add assistant placeholder
      var assistantDiv = document.createElement('div');
      assistantDiv.className = 'chat-msg chat-agent';
      assistantDiv.innerHTML = '<div class="chat-role">assistant</div><div class="chat-text chat-streaming"></div>';
      el.appendChild(assistantDiv);
      var textEl = assistantDiv.querySelector('.chat-text');
      if (chatFollow) chatFollow.jump();

      // The stream ended (or broke off): the stored chat is the truth. A
      // turn that still runs on the server is then followed by polling.
      function done() {
        if (!isSending) return;
        isSending = false;
        textEl.classList.remove('chat-streaming');
        loadChat();
      }

      fetch('/api/company/' + COMPANY_ID + '/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ content: text }),
      }).then(function(response) {
        if (!response.ok) {
          // Not taken (e.g. a turn still runs): the message goes back in the box
          return response.json().catch(function() { return {}; }).then(function(d) {
            isSending = false;
            userDiv.remove();
            assistantDiv.remove();
            if (!input.value) input.value = text;
            chatNote((d && d.error) || 'Something went wrong. Please try again.');
            loadChat();
          });
        }
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        // In order: {kind:'text', content} and one {kind:'tool'} per call
        var blocks = [];
        var currentText = null;
        var calls = {};
        var ndjsonBuf = '';

        function addTextDelta(delta) {
          if (!currentText) {
            currentText = { kind: 'text', content: '' };
            blocks.push(currentText);
          }
          currentText.content += delta;
        }
        function addCall(ev) {
          currentText = null;
          var it = { kind: 'tool', tool: String(ev.tool || ''), input: ev.input, callId: ev.id || null, key: String(ev.id || ('live' + blocks.length)), done: false };
          blocks.push(it);
          if (ev.id) calls[ev.id] = it;
        }
        function addResult(ev) {
          var it = ev.id ? calls[ev.id] : null;
          if (!it) {
            for (var i = 0; i < blocks.length; i++) {
              if (blocks[i].kind === 'tool' && !blocks[i].done && !blocks[i].callId && blocks[i].tool === ev.tool) { it = blocks[i]; break; }
            }
          }
          if (!it) {
            currentText = null;
            it = { kind: 'tool', tool: String(ev.tool || ''), input: undefined, callId: ev.id || null, key: String(ev.id || ('live' + blocks.length)), done: false };
            blocks.push(it);
          }
          it.done = true;
          it.result = ev.result;
        }

        function renderBlocks() {
          var html = '';
          for (var i = 0; i < blocks.length; i++) {
            var block = blocks[i];
            if (block.kind === 'text') html += '<div class="rendered-md">' + renderMarkdown(block.content) + '</div>';
            else html += chatToolHTML(block, true);
          }
          return html;
        }

        function read() {
          reader.read().then(function(result) {
            if (result.done) {
              textEl.innerHTML = renderBlocks();
              done();
              return;
            }
            ndjsonBuf += decoder.decode(result.value, { stream: true });
            var lines = ndjsonBuf.split('\\n');
            ndjsonBuf = lines.pop();
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (!line) continue;
              var ev;
              try {
                ev = JSON.parse(line);
              } catch(e) {
                addTextDelta(line);
                continue;
              }
              if (ev.t === 'd') addTextDelta(ev.v);
              else if (ev.t === 'c') addCall(ev);
              else if (ev.t === 'r') addResult(ev);
            }
            var mark = chatFollow ? chatFollow.mark() : 0;
            textEl.innerHTML = renderBlocks();
            if (chatFollow) chatFollow.after(mark);
            read();
          }, done);
        }
        read();
      }).catch(function(err) {
        // The request didn't go through
        if (!isSending) return;
        isSending = false;
        textEl.classList.remove('chat-streaming');
        textEl.textContent = 'Error: ' + err.message;
      });
    }

${MARKDOWN_SCRIPT}
    function esc(s) {
      var d = document.createElement('div');
      d.textContent = s;
      return d.innerHTML;
    }

    // --- "Needs you" cards ---
${NEEDS_YOU_SCRIPT}
    // --- Apps ---
${APPS_SCRIPT}
    // --- Email box ---
${EMAIL_BOX_SCRIPT}
    // --- Git repo cards (restore, customer clone link) ---
${REPOS_SCRIPT}
    // --- The trash (trash-box.ts): Restore, Delete now, Undo in the chat ---
${TRASH_SCRIPT}
    // --- Secrets (API keys for the AI's bash) ---
${SECRETS_SCRIPT}
    // --- Connected agents (agents-panel.ts) ---
${AGENTS_SCRIPT}
    // --- Payments (payments-panel.ts) ---
${PAYMENTS_SCRIPT}
    // --- Usage this month (usage-panel.ts) ---
${USAGE_SCRIPT}
    // --- Left panel: Tasks | Routines | Documents ---
${SIDE_PANEL_SCRIPT}
    var NEEDS_YOU_EMPTY = ${JSON.stringify(NEEDS_YOU_EMPTY)};
    function renderNeedsYouBox(cards) { return renderNeedsYou(cards) || NEEDS_YOU_EMPTY; }
    // --- SSE auto-update ---
    function refreshDashboard() {
      if (!COMPANY_ID) return;
      fetch('/api/company/' + COMPANY_ID + '/data', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          var el = document.getElementById('dashboard-content');
          if (!el || !data.tasks) return;

          paintSidePanel(data);

          var cards = document.getElementById('cards-box');

          var cardState = saveCardState(el);
          document.getElementById('needs-you-box').innerHTML = renderNeedsYouBox(data.cards);
          document.getElementById('email-box').innerHTML = renderEmailBox(data.emails, COMPANY_ID);
          var trashBox = document.getElementById('trash-box');
          if (trashBox) trashBox.innerHTML = renderTrashBox(data.trash);
          var agentsBox = document.getElementById('agents-box');
          if (agentsBox && data.mcpGrants !== undefined) {
            agentsBox.innerHTML = renderAgents(data.mcpGrants);
            paintLocalTimes(agentsBox);
          }
          restoreCardState(cardState);

          if (APPS_STATE && cards) {
            APPS_STATE.apps = data.apps || [];
            APPS_STATE.signups = data.signups || {};
            if (data.customDomains) APPS_STATE.domains = data.customDomains;
            if (typeof data.domainCloudflare === 'boolean') APPS_STATE.cloudflare = data.domainCloudflare;
            cards.innerHTML = renderAppsColumn(appsInput());
            paintLocalTimes(cards);
            mountAnalyticsPanels(cards);
          }
          // Business: usage this month
          var useBox = document.getElementById('usage-box');
          if (useBox && data.usage !== undefined) useBox.innerHTML = renderUsage(data.usage);
          // Business: payments, keeping the country the founder picked and
          // the test mode fold open
          var payBox = document.getElementById('payments-box');
          if (payBox && data.payments !== undefined) {
            var paySel = document.getElementById('pay-country');
            var payPicked = paySel ? paySel.value : null;
            var payFold = payBox.querySelector('details.pay-test');
            var payFoldOpen = !!(payFold && payFold.open);
            payBox.innerHTML = renderPayments(data.payments);
            var paySel2 = document.getElementById('pay-country');
            if (paySel2 && payPicked) paySel2.value = payPicked;
            var payFold2 = payBox.querySelector('details.pay-test');
            if (payFold2 && payFoldOpen) payFold2.open = true;
            paintLocalTimes(payBox);
          }
        });
    }

    var sseConnectedOnce = false;
    function connectSSE() {
      if (!COMPANY_ID) return;
      var es = new EventSource('/api/company/' + COMPANY_ID + '/sse');
      es.addEventListener('update', function(e) {
        var data = JSON.parse(e.data || '{}');
        if (data.type === 'company') {
          // Company metadata changed — reload to update topbar
          window.location.reload();
          return;
        }
        refreshDashboard();
        if (data.type === 'chat' && !isSending) loadChat(!!data.reset);
      });
      // The stream ends every few minutes (see /sse): catch up on a reconnect
      es.addEventListener('connected', function() {
        if (sseConnectedOnce) {
          refreshDashboard();
          // A reply stored while the stream was down would otherwise wait for a reload
          if (!isSending) loadChat();
        }
        sseConnectedOnce = true;
      });
      es.onerror = function() {
        es.close();
        setTimeout(connectSSE, 1000);
      };
    }

    paintLocalTimes(document.getElementById('activate-modal'));
    paintLocalTimes(document.getElementById('cards-box'));
    paintLocalTimes(document.getElementById('business-box'));
    paintLocalTimes(document.getElementById('agents-box'));
    mountAnalyticsPanels(document.getElementById('cards-box'));
    appsPollDomains();
    appsCfNotice();
    var chatScroller = document.getElementById('chat-messages');
    if (chatScroller) chatFollow = chatFollower(chatScroller, document.getElementById('chat-jump'), true);
    loadChat();
    if (chatScroller) chatScroller.addEventListener('scroll', function() { if (chatScroller.scrollTop < 60) loadOlderChat(); });
    connectSSE();
  </script>
</body>
</html>`;
}
