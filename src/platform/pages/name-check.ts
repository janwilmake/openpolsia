// /name-check: type a name, see at once which domains nobody has registered
// and what each costs a year, and start a business with one of them.
// Why, and the other checkers: Firmkit company files, plans/channel-name.md.
//
// No endpoint of ours: the visitor's own browser asks the registries (RDAP,
// name-pick.ts NAME_ENDINGS), one look-up per ending per press. So we don't
// see what people type, it costs us nothing, and there is nothing here to
// abuse. The registries see the visitor's IP address and the name: the page
// says so under the field. Their terms allow look-ups by a person, not bulk
// ones: never look up while typing, or a list.
//
// A 404 from a registry means "no registration found", not "you can use it":
// names can be reserved or premium, and trademarks, company registers and
// social names aren't looked at. The page says what it did and didn't check.
// Never write that a name is free to use.
//
// Written naming OpenPolsia (brandText renames it on firmkit.ai).
import { LABEL_MAX, NAME_CHECK_PATH, NAME_COOKIE, NAME_COOKIE_PATH, NAME_ENDINGS, NAME_PRICES_CHECKED } from "../name-pick";
import { SITE, appLd, copyBox, faqBlock, faqLd, page, type FooterLinks } from "./site-kit";

/** To paste in the visitor's own AI: we make up no names ourselves */
const ASK_YOUR_AI = `Help me find a name for my business.

First ask me, one question at a time: what I sell, who buys it, and in which country.

Then give me 10 names. Short, easy to say and to spell, and not tied to one product. For each name, search the web for a business in my field that already uses it, and tell me what you found. Leave out the ones that are taken. Don't tell me a name is legally safe: you can't know that.

I check the domains here: ${SITE}${NAME_CHECK_PATH}?ref=name-ai`;

const FAQ: [string, string][] = [
  ["Does this mean I can use the name?", "No. It means we found no registration for that domain. Another business can still use the name, or own it as a trademark. Look in the places under the result, and ask a trademark lawyer when a lot depends on it."],
  ["What does a domain cost in the second year?", "Here, the same as in the first: Cloudflare's price plus 10%. It only changes when the registry or Cloudflare changes its price. Many sellers show a low first year and a higher price after it, so compare the second year."],
  ["Who sees the name I type?", "The registries of these endings, because your browser asks them directly. We don't get the names you check. Only when you press <b>Start with</b> a name do we take that one name along, to put it in the first message to your AI."],
  ["Why don't you show .nl, .co or .io?", "Their registries don't offer a check like this that works from a web page, or allow too few. Your AI can check .co and .io for you once OpenPolsia is connected; .nl not yet."],
  ["Do I have to buy the domain here?", "No. Buy it where you like and connect it: that's free for your website."]
];

const CSS = `
.nc{padding:72px 0 0}
.nc h1{font-size:clamp(32px,4.4vw,50px);line-height:1.08;max-width:24ch}
.nc form{display:flex;flex-wrap:wrap;gap:8px;max-width:620px;margin-top:26px}
.nc form label{flex:1 0 100%;font-weight:600}
.nc input[type=text]{flex:1 1 0;min-width:0;font:inherit;font-size:18px;color:var(--ink);background:var(--card);border:1px solid var(--rule);border-radius:999px;padding:14px 20px;outline:none}
.nc input[type=text]:focus{border-color:var(--forest);box-shadow:0 0 0 3px rgba(31,92,67,.18)}
.nc form .btn{flex:none;cursor:pointer}
.nc form .btn:disabled{opacity:.5;cursor:default}
.nc .small{font-size:14px;color:var(--muted);max-width:60ch;margin-top:12px}
#nc-out{max-width:760px;margin-top:26px}
#nc-out[hidden]{display:none}
#nc-say{min-height:1.5em;font-weight:600}
.nc-list{list-style:none;margin:10px 0 0;padding:0;border:1px solid var(--rule);border-radius:16px;background:var(--card);overflow:hidden}
.nc-list li+li{border-top:1px solid var(--rule)}
.nc-list li>*{display:grid;grid-template-columns:20px minmax(0,1fr) auto;align-items:center;gap:0 12px;padding:12px 18px;margin:0;font-weight:400}
.nc-list label{cursor:pointer}
.nc-list label:has(input:checked){background:rgba(31,92,67,.1)}
.nc-list input{grid-row:1/3;width:18px;height:18px;margin:0;padding:0;accent-color:var(--forest)}
.nc-list .n{grid-column:2/4;overflow-wrap:anywhere;font-weight:600}
.nc-list .st{grid-column:2;font-size:14px;color:var(--muted)}
.nc-list .pr{font-size:15px;font-variant-numeric:tabular-nums;white-space:nowrap}
.nc-list .taken .n{color:var(--muted);font-weight:400}
#nc-go{margin-top:16px;max-width:100%;overflow-wrap:anywhere}
#nc-go[hidden]{display:none}
.nc-look{margin-top:20px}
.nc-look a{display:inline-block;margin:6px 16px 0 0}
@media (max-width:620px){.nc{padding-top:44px}.nc input[type=text]{font-size:17px;padding:13px 16px}.nc-list li>*{padding:12px 14px}#nc-go{display:block;text-align:center}}
`;

/** The page's script. Everything it shows is set as text, never as HTML:
 *  the name is the visitor's, the dates are a registry's. */
export const NAME_SCRIPT = `(function () {
  var ENDS = ${JSON.stringify(NAME_ENDINGS.map((e) => [e.tld, e.rdap, e.cents]))};
  var f = document.getElementById("nc-form"), u = document.getElementById("nc-name"), b = f.querySelector("button");
  var out = document.getElementById("nc-out"), list = document.getElementById("nc-list"), say = document.getElementById("nc-say"), look = document.getElementById("nc-look"), go = document.getElementById("nc-go");
  var known = {}, run = 0;
  // "Ember & Wick" -> emberandwick; a whole address (emberwick.com) -> its name
  function labelOf(v) {
    v = v.trim().toLowerCase().replace(/^https?:\\/\\//, "").replace(/^www\\./, "").split(/[\\/?#]/)[0];
    v = v.replace(/\\.(co\\.uk|com|net|org|shop|studio|store|co|io|ai|app|dev|eu|nl|be|de|fr|es|uk)$/, "").replace(/&/g, " and ");
    if (v.normalize) v = v.normalize("NFKD");
    return v.replace(/[^a-z0-9-]/g, "").replace(/^-+|-+$/g, "");
  }
  function el(tag, text, cls) { var e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; }
  function ask(name, rdap) {
    if (known[name]) return Promise.resolve(known[name]);
    var c = new AbortController(), t = setTimeout(function () { c.abort(); }, 7000);
    return fetch(rdap + name, { credentials: "omit", referrerPolicy: "no-referrer", signal: c.signal }).then(function (r) {
      if (r.status === 404) return { s: "none" };
      if (!r.ok) return { s: "unknown" };
      return r.json().then(function (j) {
        var e = (j.events || []).filter(function (x) { return x && x.eventAction === "registration"; })[0];
        var y = e && /^\\d{4}/.exec(String(e.eventDate));
        return { s: "taken", y: y ? y[0] : "" };
      }, function () { return { s: "taken", y: "" }; });
    }).catch(function () { return { s: "unknown" }; }).then(function (a) {
      clearTimeout(t);
      if (a.s !== "unknown") known[name] = a;
      return a;
    });
  }
  function pick(name) {
    go.textContent = "Start with " + name;
    go.setAttribute("data-name", name);
    go.hidden = false;
  }
  go.addEventListener("click", function () {
    document.cookie = "${NAME_COOKIE}=" + go.getAttribute("data-name") + "; Path=${NAME_COOKIE_PATH}; Max-Age=86400; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
  });
  function row(name, cents) {
    var li = el("li"), box = el("div"), state = el("span", "Looking...", "st");
    box.appendChild(el("span", name, "n")); box.appendChild(state); li.appendChild(box);
    list.appendChild(li);
    return function (a) {
      li.className = a.s;
      state.textContent = a.s === "none" ? "No registration found" : a.s === "taken" ? "Taken" + (a.y ? ", since " + a.y : "") : "The registry didn't answer. Try again in a minute.";
      if (a.s !== "none") return;
      var l = el("label"), r = el("input");
      r.type = "radio"; r.name = "nc-pick"; r.value = name;
      r.addEventListener("change", function () { pick(name); });
      l.appendChild(r);
      while (box.firstChild) l.appendChild(box.firstChild);
      l.appendChild(el("span", "$" + (cents / 100).toFixed(2) + " a year", "pr"));
      li.replaceChild(l, box);
    };
  }
  function links(words) {
    var q = encodeURIComponent(words);
    look.textContent = "";
    [["Google", "https://www.google.com/search?q=" + encodeURIComponent('"' + words + '"')], ["Etsy shops", "https://www.etsy.com/search/shops?search_query=" + q], ["Instagram", "https://www.instagram.com/" + labelOf(words).replace(/-/g, "") + "/"], ["Trademarks (TMview)", "https://www.tmdn.org/tmview/"]].forEach(function (l) {
      var a = el("a", l[0]); a.href = l[1]; a.target = "_blank"; a.rel = "noopener noreferrer"; look.appendChild(a);
    });
  }
  f.addEventListener("submit", function (e) {
    e.preventDefault();
    var words = u.value.trim(), label = labelOf(words), me = ++run;
    out.hidden = false; go.hidden = true; list.textContent = "";
    if (label.length < 2 || label.length > ${LABEL_MAX}) {
      look.parentNode.hidden = list.hidden = true;
      say.textContent = label.length < 2 ? "Type a name with at least two plain letters or digits." : "That's too long for a domain people will type: at most ${LABEL_MAX} letters.";
      return;
    }
    look.parentNode.hidden = list.hidden = false;
    say.textContent = "Asking the registries...";
    b.disabled = true;
    links(words);
    var n = 0, unknown = 0;
    Promise.all(ENDS.map(function (x) {
      var name = label + "." + x[0], show = row(name, x[2]);
      return ask(name, x[1]).then(function (a) { if (a.s === "none") n++; if (a.s === "unknown") unknown++; show(a); });
    })).then(function () {
      if (me !== run) return;
      b.disabled = false;
      var first = list.querySelector("input");
      if (first) { first.checked = true; pick(first.value); }
      say.textContent = (n ? "No registration found for " + n + " of " + ENDS.length + ". The first year and renewal cost the same." : unknown ? "Not every registry answered." : "All " + ENDS.length + " are taken. Try a second word, such as what you make or your town.");
    });
  });
})();`;

export function nameCheckPage(footer: FooterLinks): string {
  const description = "Type a business name and see which domains nobody has registered, with the price for every year, not only the first. We don't get the names you check.";
  const body = `
  <section class="nc"><div class="wrap">
    <h1>Check your business name, and what the domain really costs</h1>
    <p class="sec-sub">See which domains nobody has registered yet, with the price for every year, not only the first.</p>
    <form id="nc-form" autocomplete="off">
      <label for="nc-name">Your business name</label>
      <input id="nc-name" type="text" maxlength="80" placeholder="Ember &amp; Wick" autocapitalize="words" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-form-type="other" required>
      <button class="btn btn-ink" type="submit">Check</button>
    </form>
    <noscript><p class="small">This check runs in your browser and needs JavaScript.</p></noscript>
    <p class="small">Your browser asks the domain registries directly. They see the name and your IP address; we don't get the name, unless you press <b>Start with</b>.</p>
    <div id="nc-out" hidden>
      <p id="nc-say" role="status"></p>
      <ul class="nc-list" id="nc-list"></ul>
      <a class="btn btn-ink" id="nc-go" href="${NAME_COOKIE_PATH}?ref=name-check" hidden>Start with this name</a>
      <div class="nc-look">
        <b>Look here too. We didn't check these:</b>
        <div id="nc-look"></div>
        <p class="small">We looked at one thing: is the name registered with these ${NAME_ENDINGS.length} endings? Not at trademarks, company registers or social media. A registry can keep a name back or ask more for a popular word; you see the final price before you pay. Prices of ${NAME_PRICES_CHECKED}, without VAT.</p>
      </div>
    </div>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>From a name to a business</h2>
    <div class="prose"><ul>
      <li><b>You sign in</b>, and open your own AI: Claude or Grok. Stay in this browser and the name goes along.</li>
      <li><b>It asks you a few questions</b>, one at a time, and makes a plan for your first week.</li>
      <li><b>Then it builds your website</b>, and later payments, email and the domain. You approve what goes live. Free to start, no card.</li>
    </ul></div>
  </div></section>
  <section class="sec"><div class="wrap">
    <h2>No name yet? Ask your own AI</h2>
    <p class="sec-sub">Paste this in Claude, ChatGPT or Grok. Then check the names you like here.</p>
    ${copyBox("Paste in your AI", ASK_YOUR_AI)}
  </div></section>
  <section class="sec"><div class="wrap"><h2>Questions</h2>${faqBlock(FAQ)}<p class="note">More: <a href="/domains">your own domain</a>, <a href="/website">websites</a>, <a href="/pricing">pricing</a>.</p></div></section>
  <script>${NAME_SCRIPT}</script>`;
  return page({
    path: NAME_CHECK_PATH,
    title: "Business name and domain check, with the price for every year | OpenPolsia",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd(NAME_CHECK_PATH, description), faqLd(FAQ)]
  });
}
