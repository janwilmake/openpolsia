// Ads for the owner (admin.ts calls this after it checked the admin and
// wrote the audit line), and Snap's, Microsoft's and TikTok's one-time sign-in.
//
//   GET  /admin/api/ads                     networks, switches, every open campaign, accounts
//   POST /admin/api/ads/tick                the 15-minute check now (numbers, caps, closes)
//   POST /admin/api/ads/campaign            {action, ...}: draft {company, input}; approve,
//        launch, validate (Google's validateOnly: the network checks it, nothing made but Performance Max's text assets), pause, resume, stop,
//        read (the network's numbers, nothing saved), sync, close,
//        finish-ad {id} (TikTok: the ad of a paused campaign that was made before a TikTok account was linked; stays paused);
//        transfer-settle {id, moved: true|false} (a transfer to TikTok whose answer got lost: did it arrive?);
//        purge {id}; forget-account {company, network}; suspended {company, network, reason};
//        end-service {company, reason: stopped|error} (campaigns stop, what they didn't use goes back to the founder's balance);
//        probe (Microsoft: the signed-in user, its roles and accounts);
//        google-account-check (would Google let our manager make a client account: validateOnly, nothing made or saved); month-end {company, period}; balance-adjust {company, usd, reason, ref};
//        sanctions-load; sanctions-decide {hit, decision: cleared|confirmed}; kyc-decide {user, decision: verified|failed|reset};
//        sanctions-upload {source: ofac|ofac_alt, text}: OFAC's file pushed from outside Workers (scripts/ofac-push.mjs), then everyone screened;
//        stripe-webhook-events;
//        the fraud rules (ads-risk.ts): standing {user} (tier, limits, hold, ban, keys); hold-clear {user};
//        notice-decide {id, decision: pause|upheld|rejected, note} (DSA reports: ads-notice.ts); landing-accept {id}
//        (the landing page as it is now becomes the approved one: ads-landing.ts);
//        stop-founder {user, reason} (every campaign paused, Tier 0 until hold-clear); ban {user, reason}
//        (and stopped); unban {user}. resume (an admin's) also resumes what only support may (rejected, overspend)
//   GET  /admin/api/ads/<snapchat|microsoft|tiktok>/connect   the network's sign-in (302; with a bearer token: {url})
//   GET  /api/ads/<snapchat|microsoft|tiktok>/callback        back from it: the token stored sealed (TikTok's on firmkit.ai only)
//
// approve is the admin's own test path: only for a company whose owner is
// an admin (our own companies), never a founder's. close skips the
// settle wait; purge deletes a closed campaign's row (test clean-up).
import { adminEmails, escapeHtml, type Env } from "../../platform/types";
import type { Auth } from "../../platform/auth";
import { sha256Hex } from "../../platform/encode";
import { issueToken, oneTimeHash, takeToken } from "../../platform/one-time";
import { ADS, AD_NETWORKS, type AdNetworkId } from "./ads-const";
import { adsKilled, adsLive, type AdsEnv } from "./ad-network";
import {
  NETWORKS,
  adsTick,
  campaignView,
  checkCampaign,
  closeCampaign,
  draftCampaign,
  finishAd,
  getCampaign,
  launchCampaign,
  validateCampaign,
  networksView,
  recordSuspension,
  endCompanyAds,
  pauseCampaign,
  resumeCampaign,
  stopCampaign,
  holdAndStop,
  decideNotice,
  type CampaignRow
} from "./ads";
import { acceptLanding } from "./ads-landing";
import { ADMIN_TEST } from "./ads-approval";
import { ADS_STRIPE_EVENTS } from "./ads-stripe-hook";
import { banPerson, bannedReason, founderStanding, holdOf, linkedUsers } from "./ads-risk";
import { snapAuthorizeUrl, snapExchangeCode } from "./ads-snap";
import { googleAccountCheck } from "./ads-google";
import { msAuthorizeUrl, msExchangeCode, msProbe } from "./ads-microsoft";
import { settleTransfer, tiktokAuthorizeUrl, tiktokExchangeCode, transfersView } from "./ads-tiktok";
import { bvStripe, closeMonth } from "./ads-balance";
import { loadSanctionLists, loadSanctionText, ofacState, redactKyc, screenAll } from "./ads-kyc";

/** The networks whose token comes from an admin's sign-in: their
 *  registered redirect URIs (only these origins and paths). */
type OAuthNetwork = "snapchat" | "microsoft" | "tiktok";
const OAUTH: Record<OAuthNetwork, { label: string; origins: string[]; callback: string; /** The code's name in the callback (default code) */ codeParam?: string; ready: (e: AdsEnv) => boolean; authorize: (e: AdsEnv, redirect: string, state: string) => string; exchange: (e: AdsEnv, code: string, redirect: string) => Promise<void> }> = {
  snapchat: { label: "Snapchat", origins: ["https://firmkit.cc", "https://openpolsia.com"], callback: "/api/ads/snapchat/callback", ready: (e) => !!e.SNAP_ADS_CLIENT_ID && !!e.SNAP_ADS_CLIENT_SECRET, authorize: snapAuthorizeUrl, exchange: snapExchangeCode },
  microsoft: { label: "Microsoft Advertising", origins: ["https://openpolsia.com"], callback: "/api/ads/microsoft/callback", ready: (e) => !!e.MSADS_CLIENT_ID && !!e.MSADS_CLIENT_SECRET, authorize: msAuthorizeUrl, exchange: msExchangeCode },
  tiktok: { label: "TikTok", origins: ["https://firmkit.ai"], callback: "/api/ads/tiktok/callback", codeParam: "auth_code", ready: (e) => !!e.TIKTOK_ADS_APP_ID && !!e.TIKTOK_ADS_APP_SECRET, authorize: tiktokAuthorizeUrl, exchange: tiktokExchangeCode }
};
/** The callbacks' paths (worker.ts) */
export const ADS_OAUTH_PATHS = Object.values(OAUTH).map((o) => o.callback);
const STATE_MS = 10 * 60_000;
/** A pushed sanctions file (sanctions-upload), at most (characters). The
 *  script pushes the CSVs (a few MB); SDN.XML (about 30 MB) is for a manual
 *  push only: the body, its text and the parsed string together come near
 *  the Worker's 128 MB. */
const UPLOAD_MAX = 34_000_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** With whose name its ad shows (TikTok: the linked account chosen for it), and what an admin has to do for it */
const adminView = (r: CampaignRow) => {
  const ext = JSON.parse(r.ext || "{}");
  const waits = r.network === "tiktok" && r.status === "paused" && ext.campaign && !ext.ad;
  return { ...campaignView(r), ...(ext.identityName ? { showsAs: String(ext.identityName) } : {}), ...(waits ? { waitsFor: "its ad: a linked TikTok account, then finish-ad" } : {}), ...(r.status === "active" && ext.crossed ? { mayBeOff: `it may be off at the network: a resume and an earlier off passed each other (${ext.crossed}); pause and resume it` } : {}) };
};

export async function handleAdsAdmin(request: Request, env: Env, url: URL, actor: { userId: string; label: string }): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/admin/api/ads" && !path.startsWith("/admin/api/ads/")) return null;
  const e = { ...env, adsAdmin: true } as unknown as AdsEnv;
  const method = request.method;

  if (path === "/admin/api/ads" && method === "GET") {
    const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE status != 'closed' OR closed_at > ? ORDER BY created_at DESC LIMIT 200`).bind(new Date(Date.now() - 30 * 86400_000).toISOString()).all<CampaignRow>();
    const { results: accounts } = await env.DB.prepare(`SELECT * FROM ad_account ORDER BY created_at DESC LIMIT 200`).all();
    const snap = await env.DB.prepare(`SELECT updated_at FROM ad_network_token WHERE network = 'snapchat'`).first<{ updated_at: string }>();
    return json({
      live: adsLive(e),
      kill: adsKilled(e),
      open: String(env.ADS || ""),
      snapSignedIn: !!env.SNAP_ADS_REFRESH_TOKEN || !!snap,
      microsoftSignedIn: !!(await env.DB.prepare(`SELECT 1 AS x FROM ad_network_token WHERE network = 'microsoft'`).first()) || !!env.MSADS_REFRESH_TOKEN,
      tiktokSignedIn: !!(await env.DB.prepare(`SELECT 1 AS x FROM ad_network_token WHERE network = 'tiktok'`).first()),
      networks: networksView(e),
      sanctions: {
        lists: (await env.DB.prepare(`SELECT source, names, loaded_at FROM ad_sanction_source`).all()).results,
        ofac: await ofacState(env.DB),
        open: (await env.DB.prepare(`SELECT id, user_id, company_id, screened, matched, created_at FROM ad_sanction_hit WHERE status = 'open' ORDER BY id DESC LIMIT 50`).all()).results
      },
      kyc: (await env.DB.prepare(`SELECT user_id, status, method, country, reason, verified_at FROM ad_kyc ORDER BY updated_at DESC LIMIT 50`).all()).results,
      notices: (await env.DB.prepare(`SELECT id, kind, urls, hosts, status, created_at, paused_at, csam FROM dsa_notice WHERE status IN ('open', 'paused') ORDER BY id DESC LIMIT 50`).all()).results,
      landingsChanged: (await env.DB.prepare(`SELECT campaign_id, url, last_why, changed_at FROM ad_landing WHERE status = 'changed' LIMIT 50`).all()).results,
      holds: (await env.DB.prepare(`SELECT user_id, reason, created_at FROM ad_hold WHERE cleared_at IS NULL ORDER BY created_at DESC LIMIT 50`).all()).results,
      bans: (await env.DB.prepare(`SELECT user_id, reason, actor, created_at FROM ad_ban WHERE lifted_at IS NULL ORDER BY id DESC LIMIT 50`).all()).results,
      // Money moved to prepaid ad accounts (TikTok), less what was spent there; null: not read (migration 0221 not applied)
      transfers: await transfersView(env.DB).catch(() => null),
      campaigns: (results ?? []).map((r) => ({ company: r.company_id, ...adminView(r), ext: JSON.parse(r.ext || "{}"), reservedMicros: r.reserved_micros, chargedMicros: r.charged_micros, spentMicros: r.spent_micros, overageMicros: r.overage_micros })),
      accounts
    });
  }

  if (path === "/admin/api/ads/tick" && method === "POST") return json(await adsTick(e));

  if (path === "/admin/api/ads/campaign" && method === "POST") {
    // OFAC's SDN.XML is the largest body (about 30 MB): anything far past it isn't read
    if (Number(request.headers.get("content-length") || 0) > UPLOAD_MAX + 1_000_000) return json({ error: "Too large" }, 413);
    const b = (await request.json().catch(() => ({}))) as Record<string, any>;
    const action = String(b.action || "");
    if (action === "sanctions-load") {
      // The lists now (the cron does it daily)
      return json(await loadSanctionLists(env));
    }
    if (action === "sanctions-upload") {
      // OFAC's file from outside Workers (its servers refuse Cloudflare): loaded like a download, then everyone with ads screened again
      const text = typeof b.text === "string" ? b.text : "";
      if (!text || text.length > UPLOAD_MAX) return json({ error: `source (ofac: SDN.CSV or SDN.XML; ofac_alt: ALT.CSV) and text (the file, at most ${UPLOAD_MAX / 1_000_000} MB)` }, 400);
      let loaded: Record<string, number>;
      try {
        loaded = await loadSanctionText(env, String(b.source || ""), text);
      } catch (err) {
        return json({ error: String((err as Error)?.message || err).slice(0, 300) }, 400);
      }
      // Kept with the admin's audit trail: which list, how many names, the file's hash
      await env.DB.prepare(`INSERT INTO admin_audit (at, actor, method, path, company_id, detail) VALUES (?, ?, 'POST', '/admin/api/ads/campaign', NULL, ?)`)
        .bind(new Date().toISOString(), actor.label, JSON.stringify({ action: "sanctions-upload", source: b.source, loaded, chars: text.length, sha256: await sha256Hex(text) }))
        .run();
      try {
        return json({ source: b.source, loaded, screened: await screenAll(env) });
      } catch (err) {
        return json({ source: b.source, loaded, screenError: String((err as Error)?.message || err).slice(0, 300) });
      }
    }
    if (action === "kyc-decide") {
      // A person's decision on an identity check in review (or a reset to try again)
      const user = String(b.user || "");
      if (!["verified", "failed", "reset"].includes(String(b.decision)) || !user) return json({ error: "user and decision: verified | failed | reset" }, 400);
      const before = await env.DB.prepare(`SELECT session_id FROM ad_kyc WHERE user_id = ?`).bind(user).first<{ session_id: string | null }>();
      const r = await env.DB.prepare(
        b.decision === "reset" ? `DELETE FROM ad_kyc WHERE user_id = ?1` : `UPDATE ad_kyc SET status = ?2, reason = ?3, verified_at = CASE WHEN ?2 = 'verified' THEN ?4 ELSE NULL END, updated_at = ?4 WHERE user_id = ?1`
      )
        .bind(user, ...(b.decision === "reset" ? [] : [b.decision, `${b.decision} by ${actor.label}`, new Date().toISOString()]))
        .run();
      // Decided: the document and selfie go at Stripe
      if (b.decision !== "reset") await redactKyc(e as any, before?.session_id ?? null);
      return json({ changed: r.meta?.changes || 0 });
    }
    if (action === "sanctions-decide") {
      // A person's decision on a possible match: cleared (unfrozen when nothing else is open) or confirmed (stays frozen, no refund)
      const hit = await env.DB.prepare(`SELECT * FROM ad_sanction_hit WHERE id = ? AND status = 'open'`).bind(Number(b.hit) || 0).first<{ id: number; user_id: string }>();
      if (!hit || (b.decision !== "cleared" && b.decision !== "confirmed")) return json({ error: "hit (an open one) and decision: cleared | confirmed" }, 400);
      await env.DB.prepare(`UPDATE ad_sanction_hit SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?`).bind(b.decision, actor.label, new Date().toISOString(), hit.id).run();
      // A true match: the person is banned from ads too (every account that shares their ID, a card or their email)
      if (b.decision === "confirmed") await banPerson(env.DB, hit.user_id, `a confirmed sanctions match (${actor.label})`, actor.label);
      if (b.decision === "cleared") {
        const other = await env.DB.prepare(`SELECT 1 AS x FROM ad_sanction_hit WHERE user_id = ? AND status IN ('open', 'confirmed')`).bind(hit.user_id).first();
        if (!other) await env.DB.prepare(`UPDATE ad_profile SET frozen_at = NULL, frozen_reason = NULL WHERE frozen_reason = 'sanctions' AND company_id IN (SELECT id FROM "company" WHERE user_id = ?)`).bind(hit.user_id).run();
      }
      return json({ decided: b.decision });
    }
    if (action === "stripe-webhook-events") {
      // The BV's webhook endpoint listens to what the hook handles (identity checks too)
      const list = await bvStripe(e as any, "GET", "/v1/webhook_endpoints", { limit: 20 });
      const ep = (list?.data || []).find((w: any) => String(w?.url || "").endsWith("/api/webhooks/ads-stripe"));
      if (!ep) return json({ error: "No endpoint for /api/webhooks/ads-stripe" }, 404);
      const events = ADS_STRIPE_EVENTS;
      const up = await bvStripe(e as any, "POST", `/v1/webhook_endpoints/${ep.id}`, { enabled_events: events });
      return json({ endpoint: up.id, events: up.enabled_events, livemode: up.livemode });
    }
    if (action === "standing" || action === "hold-clear" || action === "stop-founder" || action === "ban" || action === "unban") {
      const user = await env.DB.prepare(`SELECT id FROM "user" WHERE id = ?`).bind(String(b.user || "")).first<{ id: string }>();
      if (!user) return json({ error: "user: a user id" }, 400);
      const now = new Date().toISOString();
      if (action === "hold-clear") {
        const r = await env.DB.prepare(`UPDATE ad_hold SET cleared_at = ?, cleared_by = ? WHERE user_id = ? AND cleared_at IS NULL`).bind(now, actor.label, user.id).run();
        return json({ cleared: r.meta?.changes || 0, note: "Paused campaigns stay paused: the founder (or an admin) resumes them." });
      }
      if (action === "unban") {
        const r = await env.DB.prepare(`UPDATE ad_ban SET lifted_at = ?, lifted_by = ? WHERE user_id = ? AND lifted_at IS NULL`).bind(now, actor.label, user.id).run();
        return json({ lifted: r.meta?.changes || 0 });
      }
      const reason = String(b.reason || "").trim().slice(0, 300);
      if (action === "ban") {
        if (!reason) return json({ error: "reason" }, 400);
        await banPerson(env.DB, user.id, reason, actor.label);
        // Every account of the same person stops too
        let paused = 0;
        for (const u of await linkedUsers(env.DB, user.id)) paused += await holdAndStop(e, u, "banned", `banned from ads: ${reason}`);
        return json({ banned: true, paused });
      }
      if (action === "stop-founder") {
        if (!reason) return json({ error: "reason (e.g. a network's warning)" }, 400);
        return json({ paused: await holdAndStop(e, user.id, "review", reason) });
      }
      return json({
        standing: await founderStanding(e, user.id),
        hold: await holdOf(env.DB, user.id),
        banned: await bannedReason(env.DB, user.id),
        sameperson: (await linkedUsers(env.DB, user.id)).filter((u) => u !== user.id),
        strikes: (await env.DB.prepare(`SELECT campaign_id, network, detail, created_at FROM ad_strike WHERE user_id = ? ORDER BY id DESC LIMIT 20`).bind(user.id).all()).results
      });
    }
    if (action === "notice-decide") {
      // A person's decision on a report (DSA art. 16): pause (credible: now), upheld (its campaigns stop), rejected; both sides told
      const decision = String(b.decision || "");
      if (!["pause", "upheld", "rejected"].includes(decision)) return json({ error: "id and decision: pause | upheld | rejected (and a note: why)" }, 400);
      return json(await decideNotice(e, Number(b.id) || 0, decision as "pause" | "upheld" | "rejected", String(b.note || "").trim(), actor.label));
    }
    if (action === "landing-accept") {
      // A person takes a campaign's landing page as it is now as its approved page (then it may be resumed)
      return json({ accepted: await acceptLanding(env.DB, String(b.id || "")) });
    }
    if (action === "network-state") {
      // Read only: a campaign's status at the network from its ids (also one already purged here), e.g. after a stop
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string }>();
      if (!company) return json({ error: "No such company" }, 404);
      const network = String(b.network || "");
      if (!(AD_NETWORKS as readonly string[]).includes(network) || !b.ext || typeof b.ext !== "object") return json({ error: "network and ext" }, 400);
      const net = NETWORKS[network as AdNetworkId];
      const account = await env.DB.prepare(`SELECT * FROM ad_account WHERE company_id = ? AND network = ?`).bind(company.id, network).first<any>();
      if (!account || !net.state) return json({ error: account ? "This network has no status read" : "No account at the network" }, 400);
      const ext = Object.fromEntries(Object.entries(b.ext as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, String(v).slice(0, 100)]));
      try {
        return json({ network, account: account.external_id, state: await net.state(e, account, { ...ext, account: account.external_id }) });
      } catch (err) {
        return json({ error: String((err as Error)?.message || err).slice(0, 500) }, 502);
      }
    }
    if (action === "probe") {
      // Microsoft: who the signed-in user is and what it may use (nothing changed)
      return json(await msProbe(e));
    }
    if (action === "google-account-check") {
      // Google: whether our manager may make client accounts (always validateOnly: nothing made, nothing saved)
      const why = NETWORKS.google.unavailable(e);
      return why ? json({ error: `Google Ads isn't available: ${why}` }, 400) : json(await googleAccountCheck(e));
    }
    if (action === "balance-adjust") {
      // An admin's correction of what a company's ads hold (our error, a test): booked once per call, with its reason; it pays for the next campaign, never goes to the founder's balance
      const company = await env.DB.prepare(`SELECT id, user_id FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string; user_id: string }>();
      const cents = Math.round(Number(b.usd) * 100);
      const reason = String(b.reason || "").trim().slice(0, 200);
      const key = String(b.ref || "");
      if (!company || !Number.isFinite(cents) || !cents || Math.abs(cents) > 100000 || !reason || !/^[A-Za-z0-9_-]{6,64}$/.test(key)) return json({ error: "company, usd (not 0, at most 1000 either way), reason and ref (your own id for this correction: a retry books it once)" }, 400);
      const prof = await env.DB.prepare(`SELECT frozen_at, ended_at FROM ad_profile WHERE company_id = ?`).bind(company.id).first<{ frozen_at: string | null; ended_at: string | null }>();
      if (prof?.frozen_at || prof?.ended_at) return json({ error: "The company's ads are frozen or the service ended" }, 400);
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, note, created_at) VALUES (?, ?, 'adjustment', ?, ?, ?, ?)`)
        .bind(company.id, company.user_id, cents * 10_000, `adjust:${company.id}:${key}`, `${reason} (${actor.label})`, new Date().toISOString())
        .run();
      return json({ adjusted: r.meta?.changes ? cents / 100 : 0, ...(r.meta?.changes ? {} : { note: "booked before with this ref" }) });
    }
    if (action === "month-end") {
      // What a company's ads ran for in a month, fixed now (the cron does it in the first days of the next month)
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string }>();
      const period = String(b.period || "");
      if (!company || !/^\d{4}-\d{2}$/.test(period)) return json({ error: "company and period (YYYY-MM)" }, 400);
      try {
        return json({ month: await closeMonth(env.DB, company.id, period) });
      } catch (err) {
        return json({ error: String((err as Error)?.message || err).slice(0, 500) }, 502);
      }
    }
    if (action === "end-service") {
      // We stop the ads service of a company (reason "stopped") or after our error ("error"): campaigns stop, the rest is refunded
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string }>();
      if (!company) return json({ error: "No such company" }, 404);
      const why = b.reason === "error" ? "error" : "stopped";
      return json({ ended: why, stopped: await endCompanyAds(e, company.id, why) });
    }
    if (action === "suspended") {
      // A network suspended this company's account: recorded, no new account there for it or its owner
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string }>();
      if (!company) return json({ error: "No such company" }, 404);
      const network = String(b.network || "");
      if (!(AD_NETWORKS as readonly string[]).includes(network) || !String(b.reason || "").trim()) return json({ error: "network and reason" }, 400);
      return json(await recordSuspension(e, company.id, network as AdNetworkId, String(b.reason), actor.label));
    }
    if (action === "draft" || action === "forget-account") {
      const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ?1 OR slug = ?1`).bind(String(b.company || "")).first<{ id: string; slug: string }>();
      if (!company) return json({ error: "No such company" }, 404);
      if (action === "forget-account") {
        const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ad_campaign WHERE company_id = ? AND network = ? AND status != 'closed'`).bind(company.id, String(b.network || "")).first<{ n: number }>();
        if (Number(open?.n)) return json({ error: "It has campaigns that aren't closed" }, 400);
        const r = await env.DB.prepare(`DELETE FROM ad_account WHERE company_id = ? AND network = ?`).bind(company.id, String(b.network || "")).run();
        return json({ forgotten: r.meta?.changes || 0 });
      }
      const out = await draftCampaign(e, company, b.input && typeof b.input === "object" ? b.input : {});
      return out.ok ? json({ campaign: campaignView(out.row) }) : json({ error: out.error }, 400);
    }
    if (action === "transfer-settle") {
      // Also for a campaign purged since
      if (typeof b.moved !== "boolean") return json({ error: "id and moved: true (it arrived) or false (it didn't: the campaign's next launch sends it once more)" }, 400);
      const done = await settleTransfer(env.DB, String(b.id || ""), b.moved, actor.label);
      return done ? json({ settled: b.moved ? "sent" : "refused" }) : json({ error: "No transfer of this campaign waits for an answer" }, 400);
    }
    const row = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE id = ?`).bind(String(b.id || "")).first<CampaignRow>();
    if (!row) return json({ error: "No such campaign" }, 404);
    try {
      if (action === "approve") {
        // Our own companies only: the owner is an admin
        const owner = await env.DB.prepare(`SELECT u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(row.company_id).first<{ email: string | null }>();
        if (!owner?.email || !adminEmails(env).includes(owner.email.toLowerCase())) return json({ error: "Only for a company an admin owns: a founder approves their own campaigns." }, 403);
        const moved = await env.DB.prepare(`UPDATE ad_campaign SET status = 'approved', approved_at = ?1, approved_by = (SELECT user_id FROM "company" WHERE id = ?3), updated_at = ?1 WHERE id = ?2 AND status IN ('draft', 'proposed')`).bind(new Date().toISOString(), row.id, row.company_id).run();
        if (!moved.meta?.changes) return json({ error: `It is ${row.status}` }, 400);
        await env.DB.prepare(`INSERT INTO ad_approval (campaign_id, spec_hash, company_id, user_id, declarations, consumer, created_at, emailed_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
          .bind(row.id, row.spec_hash, row.company_id, actor.userId, ADMIN_TEST, new Date().toISOString(), new Date().toISOString())
          .run();
        const out = await launchCampaign(e, row.company_id, row.id);
        return json(out.ok ? { campaign: adminView(out.row) } : { error: out.error }, out.ok ? 200 : 400);
      }
      if (action === "validate") {
        // The network checks it as it would be made (Google's validateOnly): nothing spent; only Performance Max's text assets are made
        const out = await validateCampaign(e, row);
        return json(out.ok ? { valid: true } : { valid: false, error: out.error });
      }
      if (action === "launch") {
        const out = await launchCampaign(e, row.company_id, row.id);
        return json(out.ok ? { campaign: adminView(out.row) } : { error: out.error }, out.ok ? 200 : 400);
      }
      if (action === "finish-ad") {
        const out = await finishAd(e, row.company_id, row.id);
        return json(out.ok ? { campaign: adminView(out.row) } : { error: out.error }, out.ok ? 200 : 400);
      }
      if (action === "pause" || action === "resume" || action === "stop") {
        const out = action === "pause" ? await pauseCampaign(e, row, "admin") : action === "resume" ? await resumeCampaign(e, row, Date.now(), "admin") : await stopCampaign(e, row, "admin");
        if (!out.ok) return json({ error: out.error }, 400);
      } else if (action === "read") {
        // The network's own lifetime numbers now, read only (nothing saved)
        const account = await env.DB.prepare(`SELECT * FROM ad_account WHERE company_id = ? AND network = ?`).bind(row.company_id, row.network).first<any>();
        if (!account) return json({ error: "No account at the network" }, 400);
        return json({ network: row.network, account: account.external_id, currency: account.currency, ext: JSON.parse(row.ext || "{}"), stats: await NETWORKS[row.network].stats(e, account, JSON.parse(row.ext || "{}")) });
      } else if (action === "sync") {
        await checkCampaign(e, row);
      } else if (action === "close") {
        if (row.status !== "stopped") return json({ error: "Only a stopped campaign closes" }, 400);
        await closeCampaign(e, row);
      } else if (action === "purge") {
        if (row.status !== "closed") return json({ error: "Only a closed campaign is purged" }, 400);
        const r = await env.DB.prepare(`DELETE FROM ad_campaign WHERE id = ? AND status = 'closed'`).bind(row.id).run();
        return json({ purged: r.meta?.changes || 0 });
      } else return json({ error: "action: draft, approve, launch, finish-ad, transfer-settle, validate, pause, resume, stop, read, sync, close, purge, forget-account, suspended" }, 400);
    } catch (err) {
      return json({ error: String((err as Error)?.message || err).slice(0, 500) }, 502);
    }
    const after = await getCampaign(env.DB, row.company_id, row.id);
    return json({ campaign: after ? { ...adminView(after), ext: JSON.parse(after.ext || "{}") } : null });
  }

  const connect = path.match(new RegExp(`^/admin/api/ads/(${Object.keys(OAUTH).join("|")})/connect$`));
  if (connect && method === "GET") {
    const o = OAUTH[connect[1] as OAuthNetwork];
    if (!o.ready(e)) return json({ error: `${o.label}: its app keys first` }, 400);
    const origin = o.origins.includes(url.origin) ? url.origin : o.origins[o.origins.length - 1];
    const redirect = origin + o.callback;
    const state = await issueToken(env.DB, "ads-oauth", { user: actor.userId, payload: { network: connect[1], redirect } }, STATE_MS);
    const to = o.authorize(e, redirect, state);
    if (actor.label.startsWith("token:")) return json({ url: to, note: `Open it in a browser signed in to ${origin} as this admin, within 10 minutes.` });
    return Response.redirect(to, 302);
  }
  return json({ error: "Not found" }, 404);
}

const page = (title: string, msg: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(msg)}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer" }
  });

/** Back from a network's sign-in: only for the admin who started it
 *  (one-use state, 10 minutes, the same signed-in admin), on a registered
 *  origin. The token is stored sealed and never shown. */
export async function handleAdsOAuthCallback(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const network = (Object.keys(OAUTH) as OAuthNetwork[]).find((n) => OAUTH[n].callback === url.pathname);
  if (!network) return null;
  const o = OAUTH[network];
  if (request.method !== "GET") return page("Not here", "Open it in your browser.", 405);
  if (!o.origins.includes(url.origin)) return page("Not here", "Wrong address.", 404);
  // Only the signed-in admin who started it can use (and so burn) the state
  const session = await auth.api.getSession({ headers: request.headers });
  const email = (session?.user?.email || "").toLowerCase();
  if (!session || !adminEmails(env).includes(email)) return page("Not allowed", "Sign in as the admin who started this, then start again.", 403);
  const state = url.searchParams.get("state") || "";
  const taken = state ? await takeToken<{ network: string; redirect: string }>(env.DB, "ads-oauth", await oneTimeHash("ads-oauth", state), { user: session.user.id }) : null;
  const row = taken && taken.payload.network === network ? { redirect_uri: taken.payload.redirect } : null;
  if (!row || row.redirect_uri !== url.origin + o.callback) return page("Link expired", `Start again from the admin (connect ${o.label}).`, 400);
  const err = url.searchParams.get("error");
  const code = url.searchParams.get(o.codeParam || "code") || "";
  if (err || !code) return page("Not connected", `${o.label} said: ${String(err || "no code").slice(0, 100)}`, 400);
  try {
    await o.exchange(env as unknown as AdsEnv, code, row.redirect_uri);
  } catch (e) {
    console.error(`ads: ${network} token exchange failed`, String((e as Error)?.message || e).slice(0, 200));
    return page("Not connected", `${o.label} refused the code. Start again.`, 502);
  }
  return page(`${o.label} connected`, `Ads can use our ${o.label} account now. The token is stored sealed; it isn't shown. (New ad accounts a day: ${ADS.accountsPerDay}.)`);
}
