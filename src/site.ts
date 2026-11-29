// Company websites (slug.openpolsia.com): cookie-free visitor counts and a
// sign-up endpoint. Every HTML page gets a small script that sends any form
// with an email field to /__openpolsia/signup, so AI-written landing pages
// collect real sign-ups without extra code.

export const SIGNUP_PATH = "/__openpolsia/signup";

const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|curl|wget|python|httpclient|headless|lighthouse|monitor|uptime|scan|fetch/i;

/** Requests that shouldn't count as a visit: bots, prefetches. */
export function isCountable(request: Request): boolean {
  const ua = request.headers.get("user-agent") || "";
  if (!ua || BOT_RE.test(ua)) return false;
  const purpose = request.headers.get("sec-purpose") || request.headers.get("purpose") || "";
  if (/prefetch|prerender/i.test(purpose)) return false;
  // Only top-level page loads (not the dashboard's preview iframe)
  const dest = request.headers.get("sec-fetch-dest");
  if (dest && dest !== "document") return false;
  // The owner opening their site from the OpenPolsia dashboard isn't a visitor
  const ref = request.headers.get("referer") || "";
  if (/^https?:\/\/(www\.)?openpolsia\.com(\/|$)/i.test(ref)) return false;
  return true;
}

/** Anonymous visitor id: a hash of IP + browser that changes every day, so
 *  visits can be counted without cookies and can't be linked across days. */
export async function visitorHash(request: Request, companyId: string, pepper: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${pepper}|${companyId}|${day}|${ip}|${ua}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** An IPv4 address as is; an IPv6 address cut to its /64 prefix (one
 *  household or server usually has a whole /64). */
export function ipPrefix(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

/** Like visitorHash but from the IP alone (any browser), for limits that a
 *  changed user agent shouldn't get around. */
export async function ipHash(request: Request, companyId: string, pepper: string): Promise<string> {
  const ip = ipPrefix(request.headers.get("cf-connecting-ip") || "");
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${pepper}|ip|${companyId}|${day}|${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The site that sent the visitor, or null for direct visits and own pages.
 *  A source tag in the link (?ref=x, added to links in post cards) wins
 *  over the Referer header, which many apps strip. */
export function referrerHost(request: Request): string | null {
  const tag = (new URL(request.url).searchParams.get("ref") || "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9._-]{0,39}$/.test(tag)) return tag;
  const ref = request.headers.get("referer");
  if (!ref) return null;
  try {
    const host = new URL(ref).hostname.replace(/^www\./, "").toLowerCase();
    if (host === new URL(request.url).hostname.toLowerCase()) return null;
    return host || null;
  } catch {
    return null;
  }
}

const SIGNUP_SCRIPT = `<script>(function(){
var P=${JSON.stringify(SIGNUP_PATH)};
function q(f,s){try{return f.querySelector(s)}catch(e){return null}}
function emailField(f){return q(f,'input[type=email]')||q(f,'input[name*=email i]')||q(f,'input[id*=email i]')||q(f,'input[placeholder*=email i]')}
function note(f,text,ok){var d=document.createElement('div');d.setAttribute('role','status');d.style.cssText='margin-top:8px;padding:12px 16px;border-radius:8px;font:inherit;'+(ok?'background:#ecfdf3;color:#065f46':'background:#fef2f2;color:#991b1b');d.textContent=text;return d}
document.addEventListener('submit',function(e){
var f=e.target;if(!f||f.tagName!=='FORM')return;var em=emailField(f);if(!em)return;
e.preventDefault();e.stopImmediatePropagation();
var data={email:(em.value||'').trim(),page:location.pathname};
var n=q(f,'input[name*=name i]:not([type=email])');if(n)data.name=(n.value||'').trim();
var m=q(f,'textarea');if(m)data.message=(m.value||'').trim();
var b=q(f,'button,[type=submit]');if(b)b.disabled=true;
var old=f.parentNode&&f.parentNode.querySelector('[data-op-note]');if(old)old.remove();
fetch(P,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
.then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})})
.then(function(res){if(res.ok){f.replaceWith(note(f,"Thanks! You're on the list.",true))}else{if(b)b.disabled=false;var d=note(f,(res.j&&res.j.error)||'Something went wrong, please try again.',false);d.setAttribute('data-op-note','');f.after(d)}})
.catch(function(){if(b)b.disabled=false;var d=note(f,'Something went wrong, please try again.',false);d.setAttribute('data-op-note','');f.after(d)});
},true);
})();</script>`;

export function injectSignupScript(html: string): string {
  const i = html.toLowerCase().lastIndexOf("</body>");
  return i === -1 ? html + SIGNUP_SCRIPT : html.slice(0, i) + SIGNUP_SCRIPT + html.slice(i);
}

/** Read a sign-up from JSON (the script) or a plain HTML form post. */
export async function readSignup(request: Request): Promise<{ email?: string; name?: string; message?: string; page?: string; json: boolean }> {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) {
    const b = await request.json<any>().catch(() => ({}));
    return { email: b?.email, name: b?.name, message: b?.message, page: b?.page, json: true };
  }
  const form = await request.formData().catch(() => null);
  const get = (k: string) => {
    if (!form) return undefined;
    for (const [key, value] of form.entries()) {
      if (key.toLowerCase().includes(k) && typeof value === "string") return value;
    }
    return undefined;
  };
  return { email: get("email"), name: get("name"), message: get("message"), page: new URL(request.url).pathname, json: false };
}

export function thanksPage(ok: boolean, text: string): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ok ? "Thanks" : "Sign-up"}</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:80px auto;padding:0 20px;text-align:center"><p style="font-size:18px">${text}</p><p><a href="/">Back</a></p></body>`,
    { status: ok ? 200 : 400, headers: { "Content-Type": "text/html;charset=utf-8" } }
  );
}

/** Website numbers for the last `days` days plus the newest sign-ups. */
export function siteSummary(sql: any, days: number, leadLimit: number) {
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const totals = [...sql.exec(
    "SELECT COALESCE(SUM(views), 0) AS views, COALESCE(SUM(visitors), 0) AS visitors, COALESCE(SUM(signups), 0) AS signups FROM site_day WHERE day >= ?",
    since
  )][0] as any;
  const referrers = [...sql.exec(
    "SELECT host, SUM(n) AS n FROM site_ref WHERE day >= ? GROUP BY host ORDER BY n DESC LIMIT 5",
    since
  )];
  const totalLeads = ([...sql.exec("SELECT COUNT(*) AS n FROM lead")][0] as any).n;
  const recentLeads = [...sql.exec(
    "SELECT email, name, message, created_at FROM lead ORDER BY created_at DESC LIMIT ?",
    leadLimit
  )];
  return { days, views: totals.views, visitors: totals.visitors, signups: totals.signups, totalLeads, referrers, recentLeads };
}
