// The one look of our own emails (src/platform/email-layout.ts):
//   node scripts/check.mjs email-layout
// - every platform email with an HTML part, rendered in both brands, is made
//   by emailLayout: the logo and name on top, dark mode, the footer, its own
//   links and words; a file that starts to use the layout needs a sample here;
// - the words are the link, never a written-out address, but for the list in
//   email-addresses.ts, which check.mjs also holds each email any set sends to;
// - no way around it: only email-layout.ts makes a LaidOutHtml (so tsc
//   refuses raw HTML to sendPlatformEmail), and only the files below send
//   email by another door.
// To look at every email in a browser: scripts/email-previews.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ALL_BRANDS, type Brand } from "../src/platform/brand";
import { emailButton, emailLayout, finishEmail, isLaidOut, letterLayout, wordsFor, writtenOut, type EmailLink } from "../src/platform/email-layout";
import { BV_ALL_FROM } from "../src/platform/entity";
import { escapeHtml } from "../src/platform/types";
import { ideasEmail } from "../src/platform/ideas/email";
import { inviteMail, personName } from "../src/platform/invite-why";
import { renderNotice } from "../src/platform/notices";
import { LANG_CODES } from "../src/platform/strings";
import { janWelcome } from "../src/platform/waitlist";
import { addressProblem, SENT_FOR } from "./email-addresses";
import { sendPlatformEmail, type PlatformEmail } from "../src/capabilities/email/mail";
import { SENT_FOR_PER_DAY, viaName } from "../src/capabilities/email/platform-email";
import { sampleReminders } from "../src/capabilities/payments/stripe-onboarding-reminder";
import { sampleConfirmReminders } from "../src/capabilities/payments/stripe-confirm-reminder";
import { ownerEmail, restEmail } from "../src/capabilities/email/owner-mail";
import { alertMail } from "../src/platform/owner-alert";
import { adminCard, onboardingUrl } from "../src/platform/admin-card";

const ROOT = process.env.OP_ROOT || process.cwd();
let failed = 0;
async function test(name: string, fn: () => unknown) {
  try {
    await fn();
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

// ---------- Every platform email, one sample each ----------

interface Sample { name: string; from: string; subject: string; text: string; html: string; link: string }

/** The next notice (research/notice-mailer.md), as it is sent */
const doc = readFileSync(join(ROOT, "research/notice-mailer.md"), "utf8");
const section = doc.slice(doc.indexOf("## The notice: terms-2027-02"));
const NOTICE = { subject: section.match(/Subject: `([^`]+)`/)![1], body: section.match(/```\n([\s\S]*?)\n```/)![1] };

async function samples(brand: Brand): Promise<Sample[]> {
  const site = `https://${brand.siteDomain}`;
  const notice = renderNotice(NOTICE, { userId: "u", email: "sam@example.com", name: "Sam Baker", brand, companies: 1, plan: "free", planCompanies: 0, planUnitCents: null, moves: true });
  if ("error" in notice) throw new Error(notice.error);
  const [founder, client] = await sampleReminders("secret", brand);
  const [waitingOne, waitingSeveral] = await sampleConfirmReminders("secret", brand);
  const now = Date.parse("2026-12-15T09:00:00Z");
  const numbers = { visitors: 41, visitorsBefore: 30, signups: 2, signupsBefore: 1, revenue: [{ currency: "eur", amount: 4800 }], revenueBefore: [], measuredBefore: true, quiet: false };
  const idea = (name: string, title: string, pitch: string, button: string) => ({ company: { id: name, name }, lastActive: "2026-12-14T09:00:00Z", numbers, status: "Two people asked about delivery.", title, pitch, button, url: `${site}/i/sample` });
  const ideas = {
    subject: "Two ideas for today",
    ...ideasEmail({ brand, lang: "en", now, stopUrl: `${site}/ideas/stop/sample`, turnOn: `${site}/ideas/on/sample`, ideas: [idea("Sample Bakery", "Offer delivery on Saturday", "Two visitors asked for it this week. A small form on the order page is enough to see who wants it.", "Set it up"), idea("Second Shop", "Write to the people who signed up", "Two new sign-ups since Monday, and nobody wrote to them yet.", "Draft the email")] })
  };
  // A customer's email sent on to the owner (owner-mail.ts): their words, a link in them dead
  const told = { brand, company: "Sample Bakery", now, follow: `${site}/mail/follow/sample`, stop: `${site}/mail/stop/sample` };
  const customer = {
    from: '"Ann de Vries" <ann@shop.example>',
    to: `sample-bakery@${brand.mailDomain}`,
    subject: "Do you deliver on Saturday?",
    text: "Hi,\n\nI saw your sourdough on https://sample-bakery.example and would like two loaves on Saturday morning. Do you deliver to Utrecht-Oost?\n\nThanks,\nAnn",
    attachments: ["address.pdf"]
  };
  // The admins' card about one person (admin-notes.ts): only to the admins
  const card = adminCard({
    brand,
    kind: "New sign-up",
    person: { id: "u_sample", name: "Sam Baker", email: "sam@example.com", picture: "https://lh3.googleusercontent.com/a/sample" },
    rows: [{ label: "Links", links: ["https://sample-bakery.example/", "https://instagram.com/samplebakery"] }, { label: "Came from", value: "google.com (Search)" }, { label: "AI tapped", value: "Claude ×2, ChatGPT (our listing)" }],
    texts: [{ label: "Found", text: "A sourdough bakery in Utrecht; orders by phone only." }]
  });
  return [
    { name: "admin-card", from: "src/platform/admin-card.ts", ...card, link: onboardingUrl(brand, "u_sample") },
    { name: "owner-mail", from: "src/capabilities/email/owner-mail.ts", ...ownerEmail({ ...told, mail: customer }), link: told.stop },
    { name: "owner-mail-rest", from: "src/capabilities/email/owner-mail.ts", ...restEmail({ ...told, limit: 20 }), link: told.stop },
    { name: "notice", from: "src/platform/notices.ts", ...notice, link: `${site}/` },
    { name: "daily-ideas", from: "src/platform/ideas/email.ts", ...ideas, link: `${site}/ideas/stop/sample` },
    { name: "payments-reminder-founder", from: "src/capabilities/payments/stripe-onboarding-reminder.ts", ...founder, link: `${site}/payments-reminder/stop/` },
    { name: "payments-reminder-client", from: "src/capabilities/payments/stripe-onboarding-reminder.ts", ...client, link: `${site}/payments-reminder/stop/` },
    { name: "confirm-reminder-one", from: "src/capabilities/payments/stripe-confirm-reminder.ts", ...waitingOne, link: `${site}/approvals/cf_` },
    { name: "confirm-reminder-several", from: "src/capabilities/payments/stripe-confirm-reminder.ts", ...waitingSeveral, link: `${site}/approvals` },
    // (sent in OpenPolsia's look only: to the admins)
    { name: "owner-alert", from: "src/platform/owner-alert.ts", ...alertMail("Openprovider balance is low", `<p>12.00 left. Renewals and purchases there fail without it: <a href="${site}/admin/domains">top it up</a>.</p>`, brand), link: `${site}/admin/domains` }
  ];
}
const all = new Map<Brand, Sample[]>();
for (const b of ALL_BRANDS) all.set(b, await samples(b));

const times = (s: string, part: string | RegExp) => s.split(part).length - 1;
for (const [brand, list] of all)
  for (const s of list)
    await test(`${brand.name}, ${s.name}: in the layout`, () => {
      assert.ok(isLaidOut(s.html), "not made by emailLayout");
      assert.equal(times(s.html, /<html\b/), 1, "one document, not one in another");
      assert.ok(s.html.includes(`<img src="https://${brand.siteDomain}/logo-512.png" width="28" height="28" alt="${brand.name}"`), "the brand's logo");
      assert.match(s.html, /<meta name="color-scheme" content="light dark">/);
      assert.match(s.html, /@media \(prefers-color-scheme:dark\)/);
      const foot = s.html.slice(s.html.indexOf('class="el-foot"'));
      assert.ok(foot.includes(`>${brand.name} · `) && foot.includes(`<a href="https://${brand.siteDomain}/"`), "the footer: the brand and its site");
      for (const other of ALL_BRANDS) if (other !== brand) assert.ok(!s.html.includes(other.name) && !s.html.includes(other.siteDomain), `names ${other.name}`);
      assert.ok(s.html.includes(`href="${s.link}`) && s.text.includes(s.link), `its own link (${s.link}) in both parts`);
      assert.equal(addressProblem(s.subject, s.html), null);
      assert.doesNotMatch(s.html, /undefined|\[object|\{\{/);
      assert.doesNotMatch(s.text, /<[a-z]/i, "the text part is text");
    });

await test("the confirm reminder's footer, one request or several: at most one of these emails a day", async () => {
  for (const m of await sampleConfirmReminders("secret", ALL_BRANDS[0])) {
    assert.match(m.text, /\nAt most one of these emails a day\. Stop these reminders: https:\/\//);
    assert.match(m.html, /At most one of these emails a day\. <a href="[^"]+"[^>]*>Stop these reminders<\/a>/);
    assert.doesNotMatch(m.text + m.html, /One email per request/);
  }
});

// ---------- The layout itself ----------

const BV_FOOT = "Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam";
const accounts: Record<string, string> = { "old@example.com": "2026-12-15T23:59:59.000Z", "new@example.com": "2026-12-16T00:00:00.000Z" };
let reads = 0;
(globalThis as any).__workersEnv = Object.assign((globalThis as any).__workersEnv ?? {}, {
  BV_FROM: "2026-12-16T00:00:00Z",
  DB: { prepare: () => ({ bind: (to: string) => ({ first: async () => (reads++, accounts[to] ? { at: accounts[to] } : null) }) }) }
});

await test("the footer names Wilmake B.V. on mail to an account made since 16 December 2026, and to everyone from 21 December 2026", async () => {
  const brand = ALL_BRANDS[0];
  const from = Date.parse(BV_ALL_FROM);
  const at = (now: number) => emailLayout({ brand, bodyHtml: "<p>Hi</p>", now });
  assert.ok(at(from).includes(`${brand.name} · ${BV_FOOT} · <a`));
  const open = at(from - 1);
  assert.ok(!open.includes("Wilmake"));
  const sent = async (to: string) => (await finishEmail({ brand, to, text: "Hi", html: open }))!;
  assert.ok((await sent("New@example.com")).includes(`${brand.name} · ${BV_FOOT} · <a`), "the BV's account");
  // An older account: W's footer until 20 December 2026, the BV's from 21 December. No account: the footer as the mail was made
  assert.ok((await sent("old@example.com")).includes(Date.now() < from ? `${brand.name} · <a` : `${brand.name} · ${BV_FOOT} · <a`), "old@example.com");
  assert.ok((await sent("nobody@example.com")).includes(`${brand.name} · <a`), "nobody@example.com");
  reads = 0;
  assert.equal(await finishEmail({ brand, to: "new@example.com", text: "Hi", html: at(from) }), at(from));
  assert.equal(reads, 0, "no read when it is known");
  // The notice knows it from its recipient
  const n = (moves: boolean) => renderNotice({ subject: "x", body: "y" }, { userId: "u", email: "old@example.com", name: "A", brand, companies: 0, plan: "free", planCompanies: 0, planUnitCents: null, moves }) as { html: string };
  if (Date.now() < from) assert.deepEqual([n(true), n(false)].map((x) => x.html.includes(BV_FOOT)), [false, true]);
});

/** The body of a letter, its button as [words](address) */
const bodyOf = (text: string, links: EmailLink[] = []) => {
  const h = letterLayout(ALL_BRANDS[1], text, { links });
  return h.slice(h.indexOf('class="el-body"'), h.indexOf('class="el-foot"')).replace(/^[^>]*>|<\/td><\/tr><tr><td $/g, "").replace(/<table.*?<a class="el-btn-a" href="([^"]*)"[^>]*>(.*?)<\/a>.*?<\/table>|<table.*?<a href="([^"]*)" class="el-btn-a"[^>]*>(.*?)<\/a>.*?<\/table>/g, (_m, a, b, c, d) => `[${d ?? b}](${c ?? a})`);
};
const a = (url: string, words: string) => `<a href="${escapeHtml(url)}">${words}</a>`;

await test("the words are the link: the ones our code names, in a sentence, after a colon, in brackets, with two addresses in one line", () => {
  const u = "https://firmkit.ai/call", v = "https://firmkit.ai/waitlist/call?a=1&b=2";
  const links = [{ url: u, words: "grab a time here" }, { url: v, words: "leave your number here" }, { url: u, words: "Turn it off" }, { url: v, words: "disconnect that AI" }, { url: u, words: "Terms" }, { url: v, words: "your card" }];
  const p = (text: string) => bodyOf(text, links);
  assert.equal(p(`A quick call: grab a time here ${u}, or leave your number here ${v} and I'll ring you.`), `<p>A quick call: ${a(u, "grab a time here")}, or ${a(v, "leave your number here")} and I'll ring you.</p>`);
  assert.equal(p(`Not you? Turn it off at ${u} and disconnect that AI at ${v}.`), `<p>Not you? ${a(u, "Turn it off")} and ${a(v, "disconnect that AI")}.</p>`);
  assert.equal(p(`Terms: ${u} (as of today). Bye`), `<p>${a(u, "Terms")} (as of today). Bye</p>`);
  assert.equal(p(`Add your card (${v}), then go on.`), `<p>Add ${a(v, "your card")}, then go on.</p>`);
  assert.equal(p(`Add your card by Friday: ${v}`), `<p>Add ${a(v, "your card")} by Friday.</p>`, "words further back");
  assert.equal(p(`To go on: leave your number here at ${v}`), `<p>To go on: ${a(v, "leave your number here")}.</p>`, "the sentence still ends");
  assert.equal(p(`- Terms: ${u}`), `<ul><li>${a(u, "Terms")}</li></ul>`);
  assert.equal(bodyOf("https://www.acme.example: the shop", [{ url: "https://www.acme.example", show: "www.acme.example" }]), `<p>${a("https://www.acme.example", "www.acme.example")}: the shop</p>`);
});

await test("nobody else's words hide an address: only a link our code gave, to exactly that address", () => {
  const links = [{ url: "https://firmkit.ai/billing", words: "your card" }, { url: "https://firmkit.ai/pay/c1", button: "Pay for it" }];
  const evil = "https://evil.example/x";
  for (const text of [`Pay for it: ${evil}`, `Add your card (${evil})`, `Claim your prize: ${evil}`, `[Pay](${evil})`, "Claim your prize: https://firmkit.ai/terms", `<a href="${evil}">Pay</a>`]) {
    const html = bodyOf(text, links);
    assert.ok(writtenOut(html).length === 1 && !html.includes("](https"), html);
    for (const [, href, words] of html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)) assert.equal(words, href, "the address is its own words");
  }
});

await test("a text as long as anyone makes it: once through it", () => {
  const card = { url: "https://firmkit.ai/billing", words: "your card" }, pay = { url: "https://firmkit.ai/pay/c1", button: "Pay for it" };
  const n = 20_000;
  for (const [what, text, has] of [
    ["spaces before a link", `Add your card${" ".repeat(200_000)}${card.url}`, ">your card</a>"],
    ["spaces before the button", `${" ".repeat(200_000)}x${" ".repeat(200_000)}: ${pay.url}`, ">Pay for it</a>"],
    ["sentences before the button", `${"Off. ".repeat(50_000)}Pay for it: ${pay.url}`, "Off.</p><table"],
    ["addresses on one line", "https://a.example/x ".repeat(n), "</a> <a"],
    ["our words, again and again", `your card (${card.url}) `.repeat(n), "your card</a> <a"],
    ["our words once, then addresses", `your card ${`${card.url} `.repeat(n)}`, ">your card</a>"],
    ["what starts as an address", `https://${".".repeat(200_000)}`, "https://"],
    ["empty lines", "a\n" + " \n".repeat(100_000) + "b", "<p>b</p>"]
  ]) {
    const t = performance.now(), html = bodyOf(text, [card, pay]);
    letterLayout(ALL_BRANDS[1], text, { links: [card, pay] });
    const ms = performance.now() - t;
    assert.ok(letterLayout(ALL_BRANDS[1], text, { links: [card, pay] }).includes(has), `${what}: ${html.slice(0, 120)}`);
    assert.ok(ms < 1500, `${what}: ${Math.round(ms)} ms`);
  }
});

await test("one button, its words not said twice; the rest of the line and the lines after it follow", () => {
  const url = "https://firmkit.ai/x?a=1&b=2", e = escapeHtml(url);
  assert.equal(bodyOf("Hi <b>,\n\nTwo things:\n- one, https://a.example/b.\n- two\n\nFirmkit"), '<p>Hi &lt;b&gt;,</p><p>Two things:</p><ul><li>one, <a href="https://a.example/b">https://a.example/b</a>.</li><li>two</li></ul><p>Firmkit</p>', "no links given: none made");
  assert.equal(bodyOf(`Wasn't you? Remove it (7 days): ${url}\n\nBye`, [{ url, button: "Remove" }]), `<p>Wasn't you? Remove it (7 days):</p>[Remove](${e})<p>Bye</p>`);
  assert.equal(bodyOf(`It is off. Turn it on: ${url}`, [{ url, button: "Turn it on" }]), `<p>It is off.</p>[Turn it on](${e})`);
  assert.equal(bodyOf(`Raise it: ${url} Or it starts again on 1 January.`, [{ url, button: "Open" }, { url, button: "Raise it" }]), `[Raise it](${e})<p>Or it starts again on 1 January.</p>`, "the button the text names");
  assert.equal(bodyOf(`To keep it, turn it on by Friday: ${url}. It then renews.\nBye`, [{ url, button: "Open" }]), `<p>To keep it, turn it on by Friday. It then renews.</p>[Open](${e})<p>Bye</p>`, "inside a sentence: the address goes, the button follows");
  assert.equal(bodyOf(`Retry on billing: https://firmkit.ai/billing\nOr pay on the domain page: ${url}`, [{ url: "https://firmkit.ai/billing", button: "Open billing" }, { url, button: "Open", words: "pay on the domain page" }]), `<p>Retry on billing:</p>[Open billing](https://firmkit.ai/billing)<p>Or ${a(url, "pay on the domain page")}.</p>`, "one button, then words");
  const full = letterLayout(ALL_BRANDS[1], `Sign in: ${url}`, { links: [{ url, button: "Sign in", full: true }] });
  assert.equal(times(full, `>${e}</a>`), 1, "and the whole address under it");
  assert.deepEqual(writtenOut(full), [], "(which is no address in the text)");
});

await test("a letter from Jan: the words are links, no logo, button, footer or colours", async () => {
  for (const brand of ALL_BRANDS) {
    const m = janWelcome(brand, "Ann", "https://rose.example");
    const html = await finishEmail({ brand, to: "new@example.com", text: m.text, look: m.look, personal: m.personal });
    assert.ok(html.includes(`${a(`https://${brand.siteDomain}/call`, "grab a time here")}, or ${a(`https://${brand.siteDomain}/waitlist/call`, "leave your number here")} and I'll ring you.`), html);
    assert.deepEqual(writtenOut(html), []);
    assert.doesNotMatch(html, /<img|<table|el-|color|<style/);
    assert.ok(m.text.includes(`here https://${brand.siteDomain}/call,`), "the text keeps the addresses");
    // Without a link of theirs: it asks for one
    const ask = janWelcome(brand, null, null), h = await finishEmail({ brand, to: "new@example.com", text: ask.text, look: ask.look, personal: ask.personal });
    assert.ok(h.includes(`Got a website or socials? ${a(`https://${brand.siteDomain}/waitlist/call`, "Drop them here")}.</p>`) && h.includes(`${a(`https://${brand.siteDomain}/call`, "grab a time here")}, or ${a(`https://${brand.siteDomain}/waitlist/call`, "leave your number here")} and I'll ring you.`), h);
    assert.deepEqual(writtenOut(h), []);
    // In every language: each address has its words, nothing left to fill in, and their link is never called theirs
    for (const lang of LANG_CODES)
      for (const link of ["https://name.com", null]) {
        const w = janWelcome(brand, "Ann", link, lang), out = await finishEmail({ brand, to: "new@example.com", text: w.text, look: w.look, personal: w.personal });
        assert.deepEqual(writtenOut(out), [], lang);
        assert.equal(times(out, "<a "), link ? 3 : 4, `${lang}: the call, the number, the interview, and without a link where to add one`);
        assert.ok(!/[{}[\]]/.test(w.subject + w.text) && w.text.includes("Ann") && w.text.includes(brand.name) && w.text.includes("name.com") === !!link, w.text);
      }
  }
});

await test("the words before an address in our own texts, in every language", () => {
  assert.equal(wordsFor("Off.\n- Vous pouvez : {site}/start", "{site}/start"), "Vous pouvez");
  assert.equal(wordsFor('Changed your mind? Click "Leave": {site}/dashboard', "{site}/dashboard"), 'Click "Leave"');
});

await test("sent: the text as it is, the HTML made from it in the mail's brand", async () => {
  const real = globalThis.fetch;
  let body: any;
  globalThis.fetch = (async (_u: string, init: RequestInit) => ((body = JSON.parse(String(init.body))), new Response('{"id":"1"}'))) as typeof fetch;
  const text = "Your domain is live on OpenPolsia.\n\nSee it: https://openpolsia.com/dashboard\n\nOpenPolsia";
  assert.equal(await sendPlatformEmail("k", { to: "new@example.com", subject: "s", text, brand: ALL_BRANDS[1], look: { links: [{ url: "https://openpolsia.com/dashboard", button: "Dashboard" }] } }), true);
  globalThis.fetch = real;
  assert.equal(body.text, "Your domain is live on Firmkit.\n\nSee it: https://firmkit.ai/dashboard\n\nFirmkit");
  assert.ok(isLaidOut(body.html) && !body.html.includes("penPolsia") && !body.html.includes("openpolsia") && body.html.includes(BV_FOOT));
  assert.match(body.html, /href="https:\/\/firmkit\.ai\/dashboard"[^>]*>Dashboard<\/a>/);
});

await test("preheader, why and button text are escaped; none without them", () => {
  const brand = ALL_BRANDS[0];
  const html = emailLayout({ brand, bodyHtml: emailButton(brand, "<b>Go</b>", 'https://x.example/?a=1&b="2"'), preheader: "<i>pre</i>", why: "<u>why</u>" });
  assert.ok(html.includes("&lt;b&gt;Go&lt;/b&gt;") && html.includes('href="https://x.example/?a=1&amp;b=&quot;2&quot;"'));
  assert.ok(html.includes("&lt;i&gt;pre&lt;/i&gt;") && html.includes("&lt;u&gt;why&lt;/u&gt;"));
  assert.ok(!emailLayout({ brand, bodyHtml: "" }).includes("display:none"));
});

// ---------- No way around it ----------

/** Email by another door than sendPlatformEmail, and why its HTML isn't in our look */
const OTHER_DOORS: Record<string, string> = {
  "src/capabilities/email/mail.ts": "the doors themselves",
  "src/capabilities/email/company-send.ts": "a company's own mail (sendMail, reply cards, our mail app) is text",
  "src/capabilities/email/app-mail.ts": "an app's own mail to its visitors, in the app's look",
  "src/capabilities/email/inbound-mail.ts": "a company's received mail forwarded to its founder, as text",
  "src/capabilities/email/mail-test.ts": "setupEmail test: one plain test mail from the company's own address to our test inbox (the mail in goes by sendPlatformEmail)",
  "src/capabilities/email/newsletter.ts": "a founder's newsletter to their subscribers, in the company's name",
  "src/capabilities/hosting/apps.ts": "no send: the how-to for an app's own mail",
  "src/capabilities/hosting/app-runtime.ts": "an app's sign-in emails, in the app's name",
  "src/capabilities/email/platform-email.ts": "sendPlatformEmail's work",
  "src/platform/platform-mail.ts": "the door to Cloudflare, behind sendPlatformEmail",
  "src/platform/notices.ts": "the notice mailer: its own batches, laid out (Rendered.html)"
};
const files = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" })
  .map((f) => relative(ROOT, join(ROOT, "src", f)))
  .filter((f) => f.endsWith(".ts") && !f.includes("/runtimes/"))
  .map((path) => ({ path, code: readFileSync(join(ROOT, path), "utf8") }));

await test("only email-layout.ts makes a LaidOutHtml (elsewhere tsc refuses raw HTML)", () => {
  const makers = files.filter((f) => /\bas (?:unknown as )?LaidOutHtml\b/.test(f.code)).map((f) => f.path);
  assert.deepEqual(makers, ["src/platform/email-layout.ts"]);
  const mail = files.find((f) => f.path === "src/capabilities/email/mail.ts")!.code;
  assert.match(mail, /export type PlatformEmail = \{[^\n]*html\?: LaidOutHtml;/, "sendPlatformEmail takes only laid-out HTML");
});

await test("no file sends email by another door, unless it is listed here with the reason", () => {
  const doors = files.filter((f) => /\b(?:resendSend|sendPlatformMail)\(|api\.resend\.com\/emails(?:\/batch)?["`]/.test(f.code)).map((f) => f.path);
  const unlisted = doors.filter((p) => !OTHER_DOORS[p]);
  assert.deepEqual(unlisted, [], "send a platform email with sendPlatformEmail and emailLayout, or add the file to OTHER_DOORS with the reason");
  assert.deepEqual(Object.keys(OTHER_DOORS).filter((p) => !doors.includes(p)), [], "listed, but sends nothing any more");  // The email test's door is one send, only to our test inbox
  const test = files.find((f) => f.path === "src/capabilities/email/mail-test.ts")!.code;
  assert.equal(test.match(/\bresendSend\(/g)?.length, 1, "mail-test.ts: exactly one resendSend");
  assert.equal(test.match(/\bsendPlatformMail\(|api\.resend\.com/g), null, "mail-test.ts: no other door");
  const send = test.slice(test.indexOf("resendSend("), test.indexOf("resendSend(") + 600);
  assert.match(send, /\bto: \[`mailtest\.\$\{id\}@\$\{brandMail\(brand\)\.companyMailDomain\}`\]/, "mail-test.ts: its one send goes to our mailtest. inbox only");
});

await test("every POST to Resend's /emails is resendPost's (mail.ts): one 429 retry and one unverified-domain fallback", () => {
  // (app-runtime.ts: an app's own sign-in mail, sent from the app through the gateway)
  const raw = files.filter((f) => /^(?!\s*(?:\/\/|\*)).*(?<!['"`])\bfetch\(\s*[`"]https:\/\/api\.resend\.com(?:\/emails(?:\/batch)?[`"]|\$\{)/m.test(f.code)).map((f) => f.path);
  assert.deepEqual(raw.sort(), ["src/capabilities/email/mail.ts", "src/capabilities/hosting/app-runtime.ts"]);
  const mail = files.find((f) => f.path === "src/capabilities/email/mail.ts")!.code;
  assert.equal(times(mail, /\bfetch\(/), 1, "mail.ts: one fetch, resendPost's");
  for (const f of files) if (f.path !== "src/capabilities/email/mail.ts" && /\bresendSend\(/.test(f.code)) assert.doesNotMatch(f.code, /status === 429\) \{\s*await new Promise/, `${f.path}: Resend's 429 retry is resendSend's (retry429)`);
});

/** Letters from a person: no look (PlatformEmail.personal) */
const LETTERS: Record<string, string> = {
  "src/platform/waitlist.ts": "Jan's welcome to the waiting list, from jan@"
};
await test("only a letter from Jan goes without the look", () => {
  const found = files.filter((f) => /\bpersonal: true,/.test(f.code) && !f.path.endsWith("/mail.ts")).map((f) => f.path);
  assert.deepEqual(found, Object.keys(LETTERS), "every platform email has our look; only a person's own letter may go without: add it to LETTERS with the reason");
  for (const p of found) assert.equal(times(files.find((f) => f.path === p)!.code, /\bpersonal: true,/), 1, p);
  // (nothing else turns it off)
  assert.match(files.find((f) => f.path === "src/capabilities/email/platform-email.ts")!.code, /const html = await finishEmail\(\{ brand, to, text, html: given, look: mail\.look, personal: mail\.personal \|\| !!person \}\)/);
});

/** Letters one person sends another through us (PlatformEmail.sentFor):
 *  from "<name> via <brand>", Reply-To them, plain, through Resend */
const SENT_FOR_FILES: Record<string, string> = {
  "src/mcp/mcp-members.ts": "the handover: the owner's letter to the new owner",
  "src/platform/invite-why.ts": "the team invite: the inviter's letter to someone who may never have heard of us",
  "src/capabilities/social/social-team.ts": "the social invite to a colleague, for the founder whose AI asked",
  "src/capabilities/payments/stripe-client-setup.ts": "payments setup: the builder's letter to their client"
};
await test("a person's letter to another (sentFor): only in the files listed, each with why", () => {
  const found = files.filter((f) => /\bsentFor\b/.test(f.code) && !/\/(?:mail|platform-email|platform-mail)\.ts$/.test(f.path)).map((f) => f.path).sort();
  assert.deepEqual(found, Object.keys(SENT_FOR_FILES).sort(), "a mail one person sends another goes as their letter: add the file to SENT_FOR_FILES with why");
});

await test("personName: a name as words, else null (the letter names them by their email)", () => {
  assert.equal(personName("Sam Baker"), "Sam Baker");
  assert.equal(personName("  J. van der Berg "), "J. van der Berg");
  assert.equal(personName("ＰａｙＰａｌ"), "PayPal", "as a mail app reads it (NFKC)");
  assert.equal(personName("Zoë Müller"), "Zoë Müller", "accents stay in the text");
  for (const bad of ['Baker, "Sam" <sam@evil.example>', "Booking.com", "paypal。com", "paypal．com", "paypal｡com", "x".repeat(61), "=?utf-8?B?PGNlb0BiYW5rLmNvbT4=?=", "Firmkit Security", "FIRMKIT support", "Open Polsia", "ＦｉｒｍＫｉｔ", "12345", null, ""])
    assert.equal(personName(bad), null, String(bad));
  assert.equal(personName("Sam\r\nBcc: x"), "Sam Bcc x", "no header in it");
  assert.equal(personName("Sam? =x"), "Sam x", "no = or ?");
});

await test("viaName: the From name in ASCII (accents off, the rest left out), else the brand's", () => {
  assert.equal(viaName("Sam Baker", "Firmkit"), "Sam Baker via Firmkit");
  assert.equal(viaName("José Ñúñez", "Firmkit"), "Jose Nunez via Firmkit");
  assert.equal(viaName("Zoë Müller-Lüdenscheidt", "OpenPolsia"), "Zoe Muller-Ludenscheidt via OpenPolsia");
  assert.equal(viaName("Ana 李", "Firmkit"), "Ana via Firmkit", "what has no ASCII form is left out");
  assert.equal(viaName("李小龙", "Firmkit"), "Firmkit", "no letters left");
  assert.equal(viaName("Firmkit Security", "Firmkit"), "Firmkit");
  assert.equal(viaName("paypal。com", "Firmkit"), "Firmkit");
  assert.equal(viaName(null, "OpenPolsia"), "OpenPolsia");
  for (const n of ["José Ñúñez", "Ærøskøbing", "Đặng Thị", "ＰａｙＰａｌ"]) assert.match(viaName(n, "Firmkit"), /^[\x20-\x7e]+$/, n);
});

/** One mail as it goes to Resend (sendPlatformEmail with a fake fetch): the
 *  Cloudflare binding on, to see it isn't used; daily_cap counted in a map.
 *  refuse: Resend says the first address's domain isn't verified */
const caps = new Map<string, number>();
async function onTheWire(mail: PlatformEmail, key?: string, refuse = false): Promise<{ sent: boolean; url: string; key: string | null; body: any; bodies: any[]; cloudflare: number }> {
  const real = globalThis.fetch;
  const w = (globalThis as any).__workersEnv;
  const had = { PLATFORM_MAIL: w.PLATFORM_MAIL, DB: w.DB };
  let cloudflare = 0;
  w.PLATFORM_MAIL = { send: async () => (cloudflare++, { messageId: "cf" }) };
  w.DB = {
    prepare: (sql: string) => ({
      bind: (...a: any[]) => ({
        first: async () => {
          if (!sql.includes("INSERT INTO daily_cap")) return null;
          const n = (caps.get(a[1]) ?? 0) + 1;
          if (n > a[2]) return null;
          caps.set(a[1], n);
          return { n };
        },
        run: async () => ({})
      })
    })
  };
  const bodies: any[] = [];
  let got = { url: "", key: null as string | null };
  globalThis.fetch = (async (u: string, init: RequestInit) => {
    got = { url: String(u), key: new Headers(init.headers).get("idempotency-key") };
    bodies.push(JSON.parse(String(init.body)));
    return refuse && bodies.length === 1 ? new Response('{"message":"The firmkit.ai domain is not verified"}', { status: 403 }) : new Response('{"id":"1"}');
  }) as typeof fetch;
  try {
    const sent = await sendPlatformEmail("k", mail, key);
    return { sent, ...got, body: bodies.at(-1), bodies, cloudflare };
  } finally {
    globalThis.fetch = real;
    Object.assign(w, had);
  }
}

const SAMPLE_CARD = (brand: Brand) => ({ line: "Sourdough bread, baked every morning in Utrecht.", slug: "sample-bakery", hosts: [`sample-bakery.${brand.appsDomain}`] });
const SAM = { email: "sam@example.com", name: "Sam Baker", verified: true };

await test("the team invite on the wire: from the inviter via the brand, Reply-To them, a plain letter with one link of ours, through Resend", async () => {
  for (const brand of ALL_BRANDS) {
    const link = `https://${brand.siteDomain}/invite/opiv_sample`;
    const m = inviteMail({ to: "alex@example.com", url: link, company: "Sample Bakery", by: SAM, why: "Can you do the photos and the opening hours?", card: SAMPLE_CARD(brand), brand, days: 7 });
    const sent = await onTheWire(m, "team-invite:inv_1");
    assert.ok(sent.sent);
    assert.equal(sent.url, "https://api.resend.com/emails");
    assert.equal(sent.cloudflare, 0, "not through Cloudflare, even with it on");
    assert.equal(sent.key, "team-invite:inv_1", "the idempotency key kept");
    assert.equal(sent.body.from, `"Sam Baker via ${brand.name}" <noreply@${brand.mailDomain}>`);
    assert.equal(sent.body.reply_to, "sam@example.com");
    assert.equal(sent.body.subject, "Sam Baker invited you to Sample Bakery");
    assert.equal(
      sent.body.text,
      [
        "Hi,",
        "",
        `Sam Baker (sam@example.com) invited you to join Sample Bakery on ${brand.name}:`,
        "",
        "“Can you do the photos and the opening hours?”",
        "",
        "Sample Bakery: Sourdough bread, baked every morning in Utrecht.",
        "",
        `Join Sample Bakery: ${link}`,
        "",
        "It's for alex@example.com. The link works 7 days. Reply to this email to reach Sam Baker. Don't know Sam Baker? Ignore this email.",
        "",
        `Sent by ${brand.name} for Sam Baker`
      ].join("\n")
    );
    assert.equal(sent.body.headers, undefined, "no List-Unsubscribe or other headers on a personal mail");
    const html: string = sent.body.html;
    assert.ok(!isLaidOut(html), "a letter, not our look");
    assert.doesNotMatch(html, /<img|<table|<style|el-btn/, "no images, button or layout");
    assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((h) => h[1]), [link], "one link, ours, written out");
    assert.ok(html.includes(`<a href="${link}">${link}</a>`), "the link's words are its address");
    assert.ok(!html.includes(brand.appsDomain) && !sent.body.text.includes(brand.appsDomain), "no link to another domain");
    assert.equal(addressProblem(sent.body.subject, html), null);
    assert.ok(SENT_FOR.test(sent.body.subject));
  }
});

await test("the team invite: an address not verified: no Reply-To and no reply line; no name, or one that holds an address: the email, and the brand's name in From", async () => {
  const brand = ALL_BRANDS[1];
  const card = { line: null, slug: "acme", hosts: [] };
  for (const name of [null, "Go to evil.example now"]) {
    const sent = await onTheWire(inviteMail({ to: "a@example.com", url: "https://firmkit.ai/invite/x", company: "Acme", by: { email: "owner@example.com", name }, why: null, card, brand, days: 1 }));
    assert.equal(sent.body.from, `"${brand.name}" <noreply@${brand.mailDomain}>`);
    assert.equal(sent.body.reply_to, undefined, "not verified: no Reply-To");
    assert.equal(sent.body.subject, "owner@example.com invited you to Acme");
    assert.equal(sent.body.text, "Hi,\n\nowner@example.com invited you to join Acme on Firmkit.\n\nJoin Acme: https://firmkit.ai/invite/x\n\nIt's for a@example.com. The link works 1 day. Don't know owner@example.com? Ignore this email.\n\nSent by Firmkit for owner@example.com");
    assert.ok(!/evil/.test(JSON.stringify(sent.body)));
  }
});

await test("a person's letter: a name with accents goes in ASCII in From, as written in the text; from OpenPolsia's address (firmkit.ai not verified at Resend) it says via OpenPolsia", async () => {
  const brand = ALL_BRANDS.find((b) => b.id === "firmkit")!;
  const m = inviteMail({ to: "a@example.com", url: "https://firmkit.ai/invite/x", company: "Acme", by: { email: "zoe@example.com", name: "Zoë", verified: true }, why: null, card: { line: null, slug: "acme", hosts: [] }, brand, days: 7 });
  const sent = await onTheWire(m, "team-invite:inv_2", true);
  assert.ok(sent.sent);
  assert.deepEqual(sent.bodies.map((b) => b.from), ['"Zoe via Firmkit" <noreply@firmkit.ai>', '"Zoe via OpenPolsia" <noreply@openpolsia.com>']);
  assert.ok(sent.body.subject === "Zoë invited you to Acme" && sent.body.text.includes("Zoë (zoe@example.com) invited you"), "the text keeps the name as written");
  assert.equal(sent.key, "team-invite:inv_2:openpolsia");
});

await test("one sender: at most SENT_FOR_PER_DAY letters a day, all kinds together; another sender isn't held up", async () => {
  caps.clear();
  const brand = ALL_BRANDS[1];
  const letter = (email: string, subject: string) => ({ to: "x@example.com", subject, text: "Hi", brand, sentFor: { name: "Sam", email, verified: true } });
  for (let i = 0; i < SENT_FOR_PER_DAY; i++) assert.ok((await onTheWire(letter("Sam@Example.com", i % 2 ? "Sam invited you to A" : "Sam wants to hand A over to you"))).sent, `letter ${i + 1}`);
  const over = await onTheWire(letter("sam@example.com", "Sam invited you to B"));
  assert.equal(over.sent, false);
  assert.equal(over.bodies.length, 0, "nothing sent");
  assert.ok((await onTheWire(letter("ann@example.com", "Ann invited you to C"))).sent);
  // Our own mail isn't counted
  assert.ok((await onTheWire({ to: "x@example.com", subject: "s", text: "Hi", brand })).sent);
});

await test("a mail of ours that isn't a person's: as before (brand's name, no Reply-To, our look, Cloudflare when on)", async () => {
  const sent = await onTheWire({ to: "a@example.com", subject: "s", text: "Hi", brand: ALL_BRANDS[1] });
  assert.equal(sent.cloudflare, 1);
});

await test("every file that uses emailLayout has a sample above", () => {
  const users = files.filter((f) => f.path !== "src/platform/email-layout.ts" && /\bemailLayout\(/.test(f.code)).map((f) => f.path).sort();
  assert.deepEqual(users, [...new Set([...all.values()].flat().map((s) => s.from))].sort());
});

// For the previews (email-previews.ts): the notice has its own sender
const keep = process.env.OP_EMAIL_CAPTURE;
if (keep) {
  const { subject, text, html } = all.get(ALL_BRANDS[1])!.find((s) => s.name === "notice")!;
  writeFileSync(join(keep, "notice.json"), JSON.stringify({ test: "email-layout-test", key: "notice", mail: { subject, text, html } }));
}

process.exit(failed ? 1 : 0);
