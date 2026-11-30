import { Company, escapeHtml } from "../types";
import { needsYouHTML, pendingCount, NEEDS_YOU_CSS, NEEDS_YOU_SCRIPT } from "./needs-you";
import { appsCardHTML, APPS_SCRIPT } from "./apps-card";
import { reposHTML, REPOS_CSS, REPOS_SCRIPT } from "./repos";
import { sidePanelHTML, SIDE_PANEL_CSS, SIDE_PANEL_SCRIPT } from "./side-panel";

const NEEDS_YOU_EMPTY = `<div class="section needs-you needs-you-empty"><h3>Needs you</h3><div class="section-item pane-empty">Nothing needs you right now. When the AI prepares a post, an email reply or a decision for you, it shows up here.</div></div>`;

/** Top of the middle column: the "Needs you" cards, or a short note when
 *  there are none. The browser's renderNeedsYouBox() gives the same HTML. */
function needsYouBoxHTML(cards: any[] | undefined): string {
  return needsYouHTML(cards) || NEEDS_YOU_EMPTY;
}

function dataCard(
  title: string,
  items: any[],
  renderItem: (item: any) => string,
  showAllHref?: string | null
): string {
  const showAllLink = showAllHref
    ? `<a href="${showAllHref}" class="show-all">Manage →</a>`
    : "";
  if (!items || items.length === 0) {
    return `<div class="section"><h3>${title}</h3><div class="section-item" style="color:#aaa">No ${title.replace(/<[^>]*>/g, '').toLowerCase()} yet</div></div>`;
  }
  return `<div class="section"><h3>${title} ${showAllLink}</h3>${items.map((item) => `<div class="section-item">${renderItem(item)}</div>`).join("")}</div>`;
}

/** Status label and badge class of a custom domain (same rules as the
 *  client's domainStatus()). */
function domainStatus(d: any): { label: string; badge: string } {
  if (!d.verified) return { label: "Verify ownership", badge: "todo" };
  if (d.status === "active" && d.sslStatus === "active") return { label: "Active", badge: "completed" };
  if (d.status === "active") return { label: "SSL pending", badge: "in_progress" };
  if (!d.status || d.status === "pending") return { label: "Pending", badge: "todo" };
  return { label: String(d.status).replace(/_/g, " "), badge: "failed" };
}

/** "Use your own domain" part of the Website card. The client re-renders it
 *  with renderDomainBox() (keep both in sync). */
function domainBox(domain: any, eligible: boolean, inactive = false): string {
  const btn = "font-size:12px;color:#666;cursor:pointer;text-decoration:underline;margin-right:12px";
  let inner: string;
  if (domain) {
    const st = domainStatus(domain);
    const h = escapeHtml(domain.hostname);
    const target = escapeHtml(domain.cname?.target || "fallback.openpolsia.com");
    inner = `<div style="font-size:13px;display:flex;justify-content:space-between;gap:8px;align-items:center"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${domain.active ? `<a href="https://${h}" target="_blank" class="item-link" style="display:inline">${h}</a>` : h}</span><span class="badge badge-${st.badge}" style="flex:none">${escapeHtml(st.label)}</span></div>`;
    if (!domain.active) {
      const code = (v: string) => `<code style="word-break:break-all">${escapeHtml(v)}</code>`;
      inner += `<div class="item-meta" style="line-height:1.5">Add ${domain.verified ? "this DNS record" : "these DNS records"} at your domain provider:</div>`;
      if (domain.txtRequired) {
        inner += `<div class="item-meta" style="line-height:1.5">This domain was used on OpenPolsia before, so please confirm you own it:</div>`;
        inner += `<div class="item-meta" style="line-height:1.5">TXT ${code(domain.txt?.name || "")} = ${code(domain.txt?.value || "")}</div>`;
      }
      inner += `<div class="item-meta" style="line-height:1.5">CNAME <code style="word-break:break-all">${h}</code> &rarr; <code>${target}</code></div>`;
      inner += `<div class="item-meta" style="line-height:1.5">A subdomain like www is easiest. For a root domain (without www) your DNS provider must support CNAME flattening or an ALIAS record. DNS changes can take up to an hour.</div>`;
      if (domain.verified && domain.status !== "active") inner += `<div class="item-meta">Waiting for the CNAME record.</div>`;
      if (domain.status === "active") inner += `<div class="item-meta">DNS found. The certificate is being issued, usually within minutes.</div>`;
    }
    inner += (domain.errors || []).map((e: string) => `<div class="item-meta" style="color:#c0392b">${escapeHtml(e)}</div>`).join("");
    inner += `<div style="margin-top:6px"><a onclick="checkDomain()" style="${btn}">Check again</a><a onclick="removeDomain()" style="${btn}">Remove</a></div>`;
  } else if (!eligible) {
    inner = inactive
      ? `<div class="item-meta">Use your own domain: available once this company is active.</div>`
      : `<div class="item-meta">Use your own domain: available on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a></div>`;
  } else {
    inner = `<a onclick="toggleDomainForm()" style="${btn}">Use your own domain</a>`;
  }
  return inner + `<div id="domain-msg" class="item-meta" style="color:#c0392b"></div>`;
}

function websiteCard(site: any, href: string, label: string, companyId: string, domain?: any, domainEligible?: boolean, inactive = false): string {
  const s = site || { visitors: 0, views: 0, signups: 0, totalLeads: 0, referrers: [], recentLeads: [] };
  const stat = (n: number, l: string) =>
    `<div style="flex:1"><div style="font-size:20px;font-weight:700">${n}</div><div style="font-size:11px;color:#888">${l}</div></div>`;
  const refs = (s.referrers || []).length
    ? `<div class="item-meta" style="margin-top:8px">From: ${s.referrers.map((r: any) => `${escapeHtml(r.host)} (${r.n})`).join(", ")}</div>`
    : "";
  const leads = (s.recentLeads || []).slice(0, 3).length
    ? `<div class="section-item" style="font-size:12px;line-height:1.7">${(s.recentLeads || [])
        .slice(0, 3)
        .map(
          (l: any) =>
            `<div style="display:flex;justify-content:space-between;gap:8px"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(l.email)}</span><span style="color:#888;flex:none">${escapeHtml(String(l.created_at).slice(5, 10))}</span></div>`
        )
        .join("")}</div>`
    : "";
  const csv = s.totalLeads > 0 ? `<a href="/api/company/${companyId}/site/leads.csv" class="show-all">Download all (${s.totalLeads}) →</a>` : "";
  return `<div class="section website-card"><h3>Website ${csv}</h3>
    <div class="section-item"><a href="${href}" target="_blank" class="item-link">${label}</a></div>
    <div class="section-item" id="domain-box" data-eligible="${domainEligible ? "1" : "0"}" data-inactive="${inactive ? "1" : "0"}" data-domain="${escapeHtml(JSON.stringify(domain || null))}">${domainBox(domain || null, !!domainEligible, inactive)}</div>
    <div class="section-item"><div style="display:flex;gap:8px;text-align:center">${stat(s.visitors, "visitors")}${stat(s.views, "page views")}${stat(s.signups, "sign-ups")}</div><div class="item-meta" style="text-align:center;margin-top:4px">last 7 days</div>${refs}</div>
    ${leads || `<div class="section-item" style="color:#aaa">No sign-ups yet. Share your website to get the first ones.</div>`}
  </div>`;
}

export interface BillingData {
  hasActiveSubscription: boolean;
  taskCredits: number;
  tasksUsed: number;
  subscribedCompanyCount: number;
  /** When the founder can next swap their active company (ISO), or null */
  nextSwitchAt?: string | null;
}

const plural = (n: number) => `${n} ${n === 1 ? "company" : "companies"}`;

export function dashboardHTML(
  userName: string,
  companies: Company[],
  selectedCompany: Company | null,
  companyData: any,
  host: string,
  billing?: BillingData
) {
  const isLocal = host.includes("localhost");
  const baseDomain = isLocal ? `localhost.localhost:${host.split(":")[1] || "8787"}` : "openpolsia.com";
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
  // Layout: left panel (tabs) | Needs you + compact cards | chat. The
  // browser re-renders the panes, #needs-you-box and #cards-box in
  // refreshDashboard() (keep both in sync).
  const companySection =
    selectedCompany && companyData
      ? `
    ${sidePanelHTML(companyData, cIdSafe)}
    <main class="mid" id="dashboard-content">
      <div class="mid-box" id="needs-you-box">${needsYouBoxHTML(companyData.cards)}</div>
      <div class="mid-box" id="cards-box">
              ${websiteCard(companyData.site, `${protocol}://${escapeHtml(selectedCompany.slug)}.${baseDomain}`, `${escapeHtml(selectedCompany.slug)}.${baseDomain}`, cIdSafe, companyData.customDomain, isSubscribed && !selectedInactive, selectedInactive)}
              ${appsCardHTML(companyData.apps, protocol, baseDomain, selectedCompany.slug)}
              ${reposHTML(companyData.repos)}
              ${billing && !billing.hasActiveSubscription ? `
              <div class="section billing-card">
                <h3>Business</h3>
                <div class="section-item" style="text-align:center;padding:16px 0">
                  <div style="font-size:18px;font-weight:700;margin-bottom:4px">Hire Your AI Employee</div>
                  <div style="font-size:13px;color:#666;margin-bottom:12px">$1.64/day &middot; Works while you sleep</div>
                  <button onclick="openBillingModal()" class="billing-btn">Start free trial</button>
                  <div style="font-size:11px;color:#999;margin-top:8px">3-day trial &middot; $50/mo &middot; <a href="/pricing" style="color:#999">See pricing</a></div>
                </div>
              </div>` : ''}
              ${billing && billing.hasActiveSubscription ? `
              <div class="section billing-card">
                <h3>Business</h3>
                <div class="section-item">
                  <div style="display:flex;justify-content:space-between;align-items:center">
                    <span class="badge badge-completed">Active</span>
                    <a onclick="manageSubscription()" style="font-size:12px;color:#666;cursor:pointer;text-decoration:underline">Manage</a>
                  </div>
                  <div style="margin-top:10px;font-size:13px;color:#555">
                    No credit limit &middot; <a href="/pricing" style="color:#555">See pricing</a>
                  </div>
                </div>
              </div>` : ''}
              ${dataCard(`Email`, companyData.emails.slice(0, 3), (e: any) => { const out = e.from_addr.toLowerCase().endsWith('@openpolsia.com'); return `<a href="/dashboard/${cIdSafe}/emails#${escapeHtml(e.id)}" class="item-link"><span class="email-dir">${out ? '→' : '←'}</span> <strong>${escapeHtml(e.subject)}</strong><div class="item-meta">${out ? 'To' : 'From'}: ${escapeHtml(out ? e.to_addr : e.from_addr)}</div></a>`; }, `/dashboard/${cIdSafe}/emails`)}
      </div>
    </main>`
      : `<p class="empty">No companies yet. <a href="/new">Create your first company</a></p>`;

  const chatHTML = `<section class="chat-widget" id="chat-widget" aria-label="Chat">
    <div class="chat-header">
      <span>Chat</span>
      <button class="chat-close" onclick="toggleChat()" aria-label="Close chat">&times;</button>
    </div>
    <div class="chat-messages" id="chat-messages"></div>
    ${selectedInactive ? `
    <div class="chat-input-area">
      <div class="chat-inactive">This company is inactive, so the chat is off. <button type="button" class="link-btn" onclick="openActivateModal()">Make it active</button> or <button type="button" class="link-btn" onclick="openBillingModal()">add a company to your plan</button>.</div>
    </div>` : `
    <div class="chat-input-area">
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

    /* Layout. Desktop: left panel (tabs) | Needs you + cards | chat, each
       column scrolling on its own under the topbar. Small screens: one
       column (Needs you, tabs, cards) and the chat full screen behind a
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
      grid-template-columns: 300px minmax(340px, 400px) minmax(0, 1fr);
    }
    .side, .mid {
      min-height: 0;
      overflow-y: auto;
      border-right: 1px solid var(--line);
    }
    .mid-box { padding: 0 20px; }
    #needs-you-box { padding-top: 16px; }
    #cards-box { padding-bottom: 24px; }
    .container { padding: 24px; }
    @media (max-width: 1200px) {
      .layout { grid-template-columns: 260px 340px minmax(0, 1fr); }
    }

    /* Sections */
    .section {
      margin-bottom: 24px;
    }
    .mid .section-item { font-size: 14px; padding: 8px 0; }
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
      .mid { display: contents; }
      .side, .mid { border-right: none; overflow: visible; }
      #needs-you-box { order: 1; }
      .side { order: 2; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); margin-bottom: 16px; }
      #cards-box { order: 3; padding-bottom: 88px; }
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
    .chat-messages {
      flex: 1;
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

    /* Tool call/result in chat */
    .chat-tool {
      margin-bottom: 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      font-size: 12px;
      border-radius: 6px;
      overflow: hidden;
    }
    .chat-tool-header {
      padding: 6px 10px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      user-select: none;
    }
    .chat-tool-call .chat-tool-header { background: #f0f4ff; color: #004085; }
    .chat-tool-result .chat-tool-header { background: #f0faf0; color: #155724; }
    .chat-tool-toggle { font-size: 10px; transition: transform 0.15s; }
    .chat-tool.open .chat-tool-toggle { transform: rotate(90deg); }
    .chat-tool-name { font-weight: 600; }
    .chat-tool-body {
      display: none;
      padding: 6px 10px;
      font-family: 'SF Mono', Monaco, Consolas, monospace;
      font-size: 11px;
      line-height: 1.4;
      max-height: 150px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .chat-tool-call .chat-tool-body { background: #f7f9ff; color: #333; }
    .chat-tool-result .chat-tool-body { background: #f7fdf7; color: #333; }
    .chat-tool.open .chat-tool-body { display: block; }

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
      .chat-tool-call .chat-tool-header { background: #1a2233; color: #6fa8dc; }
      .chat-tool-result .chat-tool-header { background: #1a2a1a; color: #6fcf6f; }
      .chat-tool-call .chat-tool-body { background: #141c2a; color: #ccc; }
      .chat-tool-result .chat-tool-body { background: #142014; color: #ccc; }
      .chat-input-area input { color: #e0e0e0; }
      .chat-send { color: #e0e0e0; }
      .chat-send:hover { color: #999; }
      .empty { color: #999; }
      .empty a { color: #e0e0e0; }
    }
${NEEDS_YOU_CSS}
${REPOS_CSS}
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
        var el = document.getElementById('chat-messages');
        if (el) el.scrollTop = el.scrollHeight;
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

    function buyTasks() {
      var qty = prompt('How many task credits to purchase? ($1 each)', '10');
      if (!qty) return;
      var n = parseInt(qty, 10);
      if (!n || n < 1) return;
      fetch('/api/billing/buy-tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ quantity: n }),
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

    var streamingPollTimer = null;

    function loadChat() {
      if (!COMPANY_ID) return;
      fetch('/api/company/' + COMPANY_ID + '/chat', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          renderChat(data.messages);
          checkStreaming();
        });
    }

    function checkStreaming() {
      if (!COMPANY_ID) return;
      fetch('/api/company/' + COMPANY_ID + '/chat/streaming', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.message && data.message.content !== undefined) {
            showStreamingBubble(data.message.content);
            // Poll for updates
            if (streamingPollTimer) clearTimeout(streamingPollTimer);
            streamingPollTimer = setTimeout(checkStreaming, 500);
          } else {
            // Streaming done — reload chat to get final message
            removeStreamingBubble();
            if (streamingPollTimer) {
              clearTimeout(streamingPollTimer);
              streamingPollTimer = null;
              // Reload to pick up the finalized message
              fetch('/api/company/' + COMPANY_ID + '/chat', { credentials: 'include' })
                .then(function(r) { return r.json(); })
                .then(function(d) { renderChat(d.messages); });
            }
          }
        });
    }

    function showStreamingBubble(text) {
      var el = document.getElementById('chat-messages');
      if (!el) return;
      var bubble = document.getElementById('streaming-bubble');
      if (!bubble) {
        bubble = document.createElement('div');
        bubble.id = 'streaming-bubble';
        bubble.className = 'chat-msg chat-agent';
        el.appendChild(bubble);
      }
      var rendered = text ? renderMarkdown(text) : '';
      bubble.innerHTML = '<div class="chat-role">assistant</div>'
        + '<div class="chat-text rendered-md chat-streaming">' + rendered + '</div>';
      el.scrollTop = el.scrollHeight;
    }

    function removeStreamingBubble() {
      var bubble = document.getElementById('streaming-bubble');
      if (bubble) bubble.remove();
    }

    function renderChat(messages) {
      var el = document.getElementById('chat-messages');
      if (!el) return;
      if (!messages || messages.length === 0) {
        el.innerHTML = '<div style="color:#999;font-size:14px;padding:8px 0">No messages yet</div>';
        return;
      }
      el.innerHTML = messages.map(function(m) {
        if (m.type === 'tool_call' || m.type === 'tool_result') {
          return renderToolMsg(m);
        }
        var cls = m.role === 'user' ? 'chat-user' : 'chat-agent';
        var rendered = m.role === 'user' ? esc(m.content) : renderMarkdown(m.content);
        return '<div class="chat-msg ' + cls + '">'
          + '<div class="chat-role">' + esc(m.role) + (m.source === 'email' ? ' <span class="chat-via">via email</span>' : '') + '</div>'
          + '<div class="chat-text rendered-md">' + rendered + '</div>'
          + '</div>';
      }).join('');
      el.scrollTop = el.scrollHeight;
    }

    var isSending = false;

    function sendMessage() {
      if (COMPANY_INACTIVE) return;
      var input = document.getElementById('chat-input');
      var text = input.value.trim();
      if (!text || !COMPANY_ID || isSending) return;
      input.value = '';
      isSending = true;

      // Stop any active streaming poll and remove its bubble
      if (streamingPollTimer) { clearTimeout(streamingPollTimer); streamingPollTimer = null; }
      removeStreamingBubble();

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
      el.scrollTop = el.scrollHeight;

      fetch('/api/company/' + COMPANY_ID + '/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ content: text }),
      }).then(function(response) {
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var contentBlocks = []; // {type:'text',content:''} | {type:'tool_call',...} | {type:'tool_result',...}
        var currentText = null;
        var ndjsonBuf = '';

        function addTextDelta(delta) {
          if (!currentText) {
            currentText = { type: 'text', content: '' };
            contentBlocks.push(currentText);
          }
          currentText.content += delta;
        }

        function addToolEvent(ev) {
          currentText = null;
          contentBlocks.push(ev);
        }

        function renderBlocks() {
          var html = '';
          for (var i = 0; i < contentBlocks.length; i++) {
            var block = contentBlocks[i];
            if (block.type === 'text') {
              html += '<div class="rendered-md">' + renderMarkdown(block.content) + '</div>';
            } else {
              html += renderToolMsg({
                type: block.type,
                content: JSON.stringify(block.type === 'tool_call'
                  ? { tool: block.tool, input: block.input }
                  : { tool: block.tool, result: block.result })
              });
            }
          }
          return html;
        }

        function read() {
          reader.read().then(function(result) {
            if (result.done) {
              isSending = false;
              textEl.classList.remove('chat-streaming');
              textEl.innerHTML = renderBlocks();
              el.scrollTop = el.scrollHeight;
              // Reload from DB to get canonical ordering
              loadChat();
              return;
            }
            ndjsonBuf += decoder.decode(result.value, { stream: true });
            var lines = ndjsonBuf.split('\\n');
            ndjsonBuf = lines.pop();
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (!line) continue;
              try {
                var ev = JSON.parse(line);
                if (ev.t === 'd') {
                  addTextDelta(ev.v);
                } else if (ev.t === 'c') {
                  addToolEvent({ type: 'tool_call', tool: ev.tool, input: ev.input });
                } else if (ev.t === 'r') {
                  addToolEvent({ type: 'tool_result', tool: ev.tool, result: ev.result });
                }
              } catch(e) {
                addTextDelta(line);
              }
            }
            textEl.innerHTML = renderBlocks();
            el.scrollTop = el.scrollHeight;
            read();
          });
        }
        read();
      }).catch(function(err) {
        isSending = false;
        textEl.classList.remove('chat-streaming');
        textEl.textContent = 'Error: ' + err.message;
      });
    }

    function renderToolMsg(m) {
      var isCall = m.type === 'tool_call';
      var cls = isCall ? 'chat-tool-call' : 'chat-tool-result';
      var parsed = {};
      try { parsed = JSON.parse(m.content); } catch(e) {}
      var toolName = parsed.tool || 'unknown';
      var label = isCall ? 'Called' : 'Result';
      var body = isCall
        ? JSON.stringify(parsed.input || {}, null, 2)
        : JSON.stringify(parsed.result || parsed, null, 2);
      return '<div class="chat-tool ' + cls + '" onclick="this.classList.toggle(&quot;open&quot;)">'
        + '<div class="chat-tool-header">'
        + '<span class="chat-tool-toggle">▶</span>'
        + '<span class="chat-tool-name">' + esc(label + ': ' + toolName) + '</span>'
        + '</div>'
        + '<div class="chat-tool-body">' + esc(body) + '</div>'
        + '</div>';
    }

    function renderMarkdown(text) {
      var html = esc(text);
      html = html.replace(/\`\`\`([\\s\\S]*?)\`\`\`/g, '<pre><code>$1</code></pre>');
      html = html.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
      html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
      html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
      html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');
      html = html.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>');
      html = html.replace(/\\*(.+?)\\*/g, '<em>$1</em>');
      html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
      html = html.replace(/^- (.+)$/gm, '<li>$1</li>');
      html = html.replace(/(<li>.*<\\/li>)/gs, '<ul>$1</ul>');
      // Tables
      html = html.replace(/((?:^\\|.+\\|\\s*$\\n?)+)/gm, function(table) {
        var rows = table.trim().split('\\n').filter(function(r) { return r.trim(); });
        if (rows.length < 2) return table;
        var isSep = function(r) { return /^\\|[\\s:-]+\\|$/.test(r.replace(/[\\s:-]/g, function(c) { return c === '|' ? '|' : ''; }).replace(/[^|]/g, '')); };
        // Check if row 2 is the separator
        var sepIdx = -1;
        for (var i = 0; i < rows.length; i++) {
          if (/^\\|[\\s:|-]+\\|$/.test(rows[i]) && /---/.test(rows[i])) { sepIdx = i; break; }
        }
        if (sepIdx < 1) return table;
        var parseRow = function(r) {
          return r.replace(/^\\|/, '').replace(/\\|$/, '').split('|').map(function(c) { return c.trim(); });
        };
        var thead = '<thead><tr>' + parseRow(rows[sepIdx - 1]).map(function(c) { return '<th>' + c + '</th>'; }).join('') + '</tr></thead>';
        var bodyRows = rows.slice(sepIdx + 1);
        var tbody = bodyRows.length > 0 ? '<tbody>' + bodyRows.map(function(r) {
          return '<tr>' + parseRow(r).map(function(c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody>' : '';
        return '<table>' + thead + tbody + '</table>';
      });
      html = html.replace(/^(?!<[hupblt])(\\S.+)$/gm, '<p>$1</p>');
      return html;
    }

    function esc(s) {
      var d = document.createElement('div');
      d.textContent = s;
      return d.innerHTML;
    }

    // --- "Needs you" cards ---
${NEEDS_YOU_SCRIPT}
    // --- Apps ---
${APPS_SCRIPT}
    // --- Git repos ("Code") ---
${REPOS_SCRIPT}
    // --- Left panel: Tasks | Routines | Documents ---
${SIDE_PANEL_SCRIPT}
    var NEEDS_YOU_EMPTY = ${JSON.stringify(NEEDS_YOU_EMPTY)};
    function renderNeedsYouBox(cards) { return renderNeedsYou(cards) || NEEDS_YOU_EMPTY; }
    // --- SSE auto-update ---
    function renderSection(title, items, renderItem, showAllHref) {
      var showAllLink = showAllHref ? '<a href="' + showAllHref + '" class="show-all">Manage →</a>' : '';
      if (!items || items.length === 0) {
        return '<div class="section"><h3>' + esc(title) + '</h3><div class="section-item" style="color:#aaa">No ' + title.toLowerCase() + ' yet</div></div>';
      }
      return '<div class="section"><h3>' + title + ' ' + showAllLink + '</h3>' + items.map(function(item) {
        return '<div class="section-item">' + renderItem(item) + '</div>';
      }).join('') + '</div>';
    }

    // --- Custom domain (Website card); mirrors domainBox() on the server ---
    var DOMAIN_STATE = (function() {
      var box = document.getElementById('domain-box');
      var d = null;
      try { d = box ? JSON.parse(box.getAttribute('data-domain') || 'null') : null; } catch (e) {}
      return { eligible: !!box && box.getAttribute('data-eligible') === '1', inactive: !!box && box.getAttribute('data-inactive') === '1', domain: d, formOpen: false, busy: false, msg: '' };
    })();

    function domainStatus(d) {
      if (!d.verified) return { label: 'Verify ownership', badge: 'todo' };
      if (d.status === 'active' && d.sslStatus === 'active') return { label: 'Active', badge: 'completed' };
      if (d.status === 'active') return { label: 'SSL pending', badge: 'in_progress' };
      if (!d.status || d.status === 'pending') return { label: 'Pending', badge: 'todo' };
      return { label: String(d.status).replace(/_/g, ' '), badge: 'failed' };
    }

    function renderDomainBox() {
      var s = DOMAIN_STATE, d = s.domain;
      var btn = 'font-size:12px;color:#666;cursor:pointer;text-decoration:underline;margin-right:12px';
      var html;
      if (d) {
        var st = domainStatus(d), h = esc(d.hostname).replace(/"/g, '&quot;'), target = esc((d.cname && d.cname.target) || 'fallback.openpolsia.com');
        html = '<div style="font-size:13px;display:flex;justify-content:space-between;gap:8px;align-items:center"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
          + (d.active ? '<a href="https://' + h + '" target="_blank" class="item-link" style="display:inline">' + h + '</a>' : h)
          + '</span><span class="badge badge-' + st.badge + '" style="flex:none">' + esc(st.label) + '</span></div>';
        if (!d.active) {
          var code = function(v) { return '<code style="word-break:break-all">' + esc(v || '') + '</code>'; };
          html += '<div class="item-meta" style="line-height:1.5">Add ' + (d.verified ? 'this DNS record' : 'these DNS records') + ' at your domain provider:</div>';
          if (d.txtRequired) {
            html += '<div class="item-meta" style="line-height:1.5">This domain was used on OpenPolsia before, so please confirm you own it:</div>';
            html += '<div class="item-meta" style="line-height:1.5">TXT ' + code(d.txt && d.txt.name) + ' = ' + code(d.txt && d.txt.value) + '</div>';
          }
          html += '<div class="item-meta" style="line-height:1.5">CNAME <code style="word-break:break-all">' + h + '</code> &rarr; <code>' + target + '</code></div>';
          html += '<div class="item-meta" style="line-height:1.5">A subdomain like www is easiest. For a root domain (without www) your DNS provider must support CNAME flattening or an ALIAS record. DNS changes can take up to an hour.</div>';
          if (d.verified && d.status !== 'active') html += '<div class="item-meta">Waiting for the CNAME record.</div>';
          if (d.status === 'active') html += '<div class="item-meta">DNS found. The certificate is being issued, usually within minutes.</div>';
        }
        html += (d.errors || []).map(function(e) { return '<div class="item-meta" style="color:#c0392b">' + esc(e) + '</div>'; }).join('');
        html += '<div style="margin-top:6px">' + (s.busy ? '<span class="item-meta">Working...</span>'
          : '<a onclick="checkDomain()" style="' + btn + '">Check again</a><a onclick="removeDomain()" style="' + btn + '">Remove</a>') + '</div>';
      } else if (!s.eligible) {
        html = s.inactive
          ? '<div class="item-meta">Use your own domain: available once this company is active.</div>'
          : '<div class="item-meta">Use your own domain: available on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a></div>';
      } else if (s.formOpen) {
        html = '<div style="font-size:13px;margin-bottom:6px">Use your own domain</div>'
          + '<div style="display:flex;gap:6px"><input id="domain-input" type="text" placeholder="www.mybusiness.com" maxlength="253" autocomplete="off" spellcheck="false"'
          + ' onkeydown="if(event.key===\\'Enter\\')connectDomain()"'
          + ' style="flex:1;min-width:0;padding:6px 8px;font-size:13px;border:1px solid #ccc;border-radius:4px;background:transparent;color:inherit" />'
          + '<button onclick="connectDomain()" class="billing-btn billing-btn-sm"' + (s.busy ? ' disabled' : '') + '>' + (s.busy ? 'Connecting...' : 'Connect') + '</button></div>'
          + '<div class="item-meta" style="line-height:1.5">A subdomain like www.mybusiness.com is easiest. <a onclick="toggleDomainForm()" style="cursor:pointer;text-decoration:underline">Cancel</a></div>';
      } else {
        html = '<a onclick="toggleDomainForm()" style="' + btn + '">Use your own domain</a>';
      }
      return html + '<div id="domain-msg" class="item-meta" style="color:#c0392b">' + esc(s.msg || '') + '</div>';
    }

    function paintDomainBox() {
      var box = document.getElementById('domain-box');
      if (!box) return;
      var input = document.getElementById('domain-input');
      var typed = input ? input.value : '';
      box.innerHTML = renderDomainBox();
      var again = document.getElementById('domain-input');
      if (again && typed) again.value = typed;
    }

    function toggleDomainForm() {
      DOMAIN_STATE.formOpen = !DOMAIN_STATE.formOpen;
      DOMAIN_STATE.msg = '';
      paintDomainBox();
      var input = document.getElementById('domain-input');
      if (input) input.focus();
    }

    function domainRequest(method, body) {
      DOMAIN_STATE.busy = true;
      DOMAIN_STATE.msg = '';
      paintDomainBox();
      return fetch('/api/company/' + COMPANY_ID + '/domain', {
        method: method,
        credentials: 'include',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
      })
        .then(function(r) { return r.json().catch(function() { return { error: 'Something went wrong.' }; }); })
        .then(function(data) {
          DOMAIN_STATE.busy = false;
          if (data.error) {
            DOMAIN_STATE.msg = data.error;
          } else {
            if (typeof data.eligible === 'boolean') DOMAIN_STATE.eligible = data.eligible;
            DOMAIN_STATE.domain = data.domain || null;
            DOMAIN_STATE.formOpen = false;
          }
          paintDomainBox();
        })
        .catch(function() {
          DOMAIN_STATE.busy = false;
          DOMAIN_STATE.msg = 'Something went wrong. Please try again.';
          paintDomainBox();
        });
    }

    function connectDomain() {
      var input = document.getElementById('domain-input');
      var hostname = input ? input.value.trim() : '';
      if (!hostname) { DOMAIN_STATE.msg = 'Enter a domain, for example www.mybusiness.com.'; paintDomainBox(); return; }
      domainRequest('POST', { hostname: hostname });
    }

    function checkDomain() { domainRequest('GET'); }

    function removeDomain() {
      if (!DOMAIN_STATE.domain) return;
      if (!confirm('Remove ' + DOMAIN_STATE.domain.hostname + '? Your website stays on its openpolsia.com address.')) return;
      domainRequest('DELETE');
    }

    // A domain that isn't live yet: refresh its status from Cloudflare once
    if (DOMAIN_STATE.domain && !DOMAIN_STATE.domain.active) checkDomain();

    function refreshDashboard() {
      if (!COMPANY_ID) return;
      fetch('/api/company/' + COMPANY_ID + '/data', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          var el = document.getElementById('dashboard-content');
          if (!el || !data.tasks) return;

          var cId = COMPANY_ID;
          paintSidePanel(data);

          var emailsHtml = renderSection('Email', data.emails.slice(0, 3), function(e) {
            var out = /@openpolsia\.com$/.test(String(e.from_addr).toLowerCase());
            return '<a href="/dashboard/' + cId + '/emails#' + sideEsc(e.id) + '" class="item-link">'
              + '<span class="email-dir">' + (out ? '→' : '←') + '</span> '
              + '<strong>' + sideEsc(e.subject) + '</strong>'
              + '<div class="item-meta">' + (out ? 'To' : 'From') + ': ' + sideEsc(out ? e.to_addr : e.from_addr) + '</div>'
              + '</a>';
          }, '/dashboard/' + cId + '/emails');

          var typedDomain = (document.getElementById('domain-input') || {}).value || '';
          var site = data.site || { visitors: 0, views: 0, signups: 0, totalLeads: 0, referrers: [], recentLeads: [] };
          var stat = function(n, l) { return '<div style="flex:1"><div style="font-size:20px;font-weight:700">' + n + '</div><div style="font-size:11px;color:#888">' + l + '</div></div>'; };
          var refs = (site.referrers || []).length
            ? '<div class="item-meta" style="margin-top:8px">From: ' + site.referrers.map(function(r) { return esc(r.host) + ' (' + r.n + ')'; }).join(', ') + '</div>'
            : '';
          var recent = (site.recentLeads || []).slice(0, 3);
          var leads = recent.length ? '<div class="section-item" style="font-size:12px;line-height:1.7">' + recent.map(function(l) {
            return '<div style="display:flex;justify-content:space-between;gap:8px"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(l.email) + '</span>'
              + '<span style="color:#888;flex:none">' + esc(String(l.created_at).slice(5, 10)) + '</span></div>';
          }).join('') + '</div>' : '';
          var csv = site.totalLeads > 0 ? '<a href="/api/company/' + cId + '/site/leads.csv" class="show-all">Download all (' + site.totalLeads + ') →</a>' : '';
          var linksHtml = '<div class="section website-card"><h3>Website ' + csv + '</h3>'
            + '<div class="section-item"><a href="' + PROTOCOL + '://' + COMPANY_SLUG + '.' + BASE_DOMAIN + '" target="_blank" class="item-link">' + COMPANY_SLUG + '.' + BASE_DOMAIN + '</a></div>'
            + (document.getElementById('domain-box') ? '<div class="section-item" id="domain-box">' + renderDomainBox() + '</div>' : '')
            + '<div class="section-item"><div style="display:flex;gap:8px;text-align:center">' + stat(site.visitors, 'visitors') + stat(site.views, 'page views') + stat(site.signups, 'sign-ups') + '</div>'
            + '<div class="item-meta" style="text-align:center;margin-top:4px">last 7 days</div>' + refs + '</div>'
            + (leads || '<div class="section-item" style="color:#aaa">No sign-ups yet. Share your website to get the first ones.</div>')
            + '</div>';

          // Preserve the billing card from the server-rendered HTML
          var billingCardHtml = '';
          var existingBillingCard = el.querySelector('.billing-card');
          if (existingBillingCard) {
            billingCardHtml = existingBillingCard.outerHTML;
          }

          var cardState = saveCardState(el);

          document.getElementById('needs-you-box').innerHTML = renderNeedsYouBox(data.cards);
          document.getElementById('cards-box').innerHTML = linksHtml + renderApps(data.apps) + renderRepos(data.repos) + billingCardHtml + emailsHtml;
          restoreCardState(cardState);
          var domainInput = document.getElementById('domain-input');
          if (domainInput && typedDomain) domainInput.value = typedDomain;
        });
    }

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
        if (data.type === 'chat' && !isSending) loadChat();
      });
      es.addEventListener('connected', function() {});
      es.onerror = function() {
        es.close();
        setTimeout(connectSSE, 3000);
      };
    }

    paintLocalTimes(document.getElementById('activate-modal'));
    loadChat();
    connectSSE();
  </script>
</body>
</html>`;
}
