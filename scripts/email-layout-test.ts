// The one look of our own emails (src/platform/email-layout.ts):
//   node scripts/check.mjs email-layout
// - every platform email with an HTML part, rendered in both brands, is made
//   by emailLayout: the logo and name on top, dark mode, the footer, its own
//   links and words; a file that starts to use the layout needs a sample here;
// - no way around it: only email-layout.ts makes a LaidOutHtml (so tsc
//   refuses raw HTML to sendPlatformEmail), and only the files below send
//   email by another door.
// To look at every email in a browser: scripts/email-previews.ts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ALL_BRANDS, type Brand } from "../src/platform/brand";
import { emailButton, emailLayout, finishEmail, isLaidOut, letterLayout, type Look } from "../src/platform/email-layout";
import { BV_ALL_FROM } from "../src/platform/entity";
import { escapeHtml } from "../src/platform/types";
import { ideasEmail } from "../src/platform/ideas/email";
import { inviteMail } from "../src/platform/invite-why";
import { renderNotice } from "../src/platform/notices";
import { connectEmail } from "../src/platform/weekly-review";
import { sendPlatformEmail } from "../src/capabilities/email/mail";
import { sampleReminders } from "../src/capabilities/payments/stripe-onboarding-reminder";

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

/** The notice of the move (research/notice-mailer.md), as it is sent */
const doc = readFileSync(join(ROOT, "research/notice-mailer.md"), "utf8");
const section = doc.slice(doc.indexOf("## The notice: move-subprocessors-2027-01"));
const NOTICE = { subject: section.match(/Subject: `([^`]+)`/)![1], body: section.match(/```\n([\s\S]*?)\n```/)![1] };

async function samples(brand: Brand): Promise<Sample[]> {
  const site = `https://${brand.siteDomain}`;
  const notice = renderNotice(NOTICE, { userId: "u", email: "sam@example.com", name: "Sam Baker", brand, companies: 1, plan: "free", planCompanies: 0, planUnitCents: null, moves: true });
  if ("error" in notice) throw new Error(notice.error);
  const connect = connectEmail({ brand, firstName: "Sam", companyName: "Sample Bakery", n: 1, stopUrl: `${site}/weekly-review/stop/sample` });
  const [founder, client] = await sampleReminders("secret", brand);
  const invite = inviteMail({ to: "alex@example.com", url: `${site}/invite/sample`, company: "Sample Bakery", by: { email: "sam@example.com", name: "Sam Baker" }, why: "Can you do the photos and the opening hours?", card: { line: "Sourdough bread, baked every morning in Utrecht.", site: `sample-bakery.${brand.appsDomain}`, slug: "sample-bakery", hosts: [`sample-bakery.${brand.appsDomain}`] }, brand, days: 7 });
  const now = Date.parse("2026-12-15T09:00:00Z");
  const numbers = { visitors: 41, visitorsBefore: 30, signups: 2, signupsBefore: 1, revenue: [{ currency: "eur", amount: 4800 }], revenueBefore: [], measuredBefore: true, quiet: false };
  const idea = (name: string, title: string, pitch: string, button: string) => ({ company: { id: name, name }, lastActive: "2026-12-14T09:00:00Z", numbers, status: "Two people asked about delivery.", title, pitch, button, url: `${site}/i/sample` });
  const ideas = {
    subject: "Two ideas for today",
    ...ideasEmail({ brand, lang: "en", now, stopUrl: `${site}/ideas/stop/sample`, turnOn: `${site}/ideas/on/sample`, ideas: [idea("Sample Bakery", "Offer delivery on Saturday", "Two visitors asked for it this week. A small form on the order page is enough to see who wants it.", "Set it up"), idea("Second Shop", "Write to the people who signed up", "Two new sign-ups since Monday, and nobody wrote to them yet.", "Draft the email")] })
  };
  return [
    { name: "notice", from: "src/platform/notices.ts", ...notice, link: `${site}/` },
    { name: "connect-reminder", from: "src/platform/weekly-review.ts", ...connect, link: `${site}/agents` },
    { name: "daily-ideas", from: "src/platform/ideas/email.ts", ...ideas, link: `${site}/ideas/stop/sample` },
    { name: "team-invite", from: "src/platform/invite-why.ts", ...invite, link: `${site}/invite/sample` },
    { name: "payments-reminder-founder", from: "src/capabilities/payments/stripe-onboarding-reminder.ts", ...founder, link: `${site}/payments-reminder/stop/` },
    { name: "payments-reminder-client", from: "src/capabilities/payments/stripe-onboarding-reminder.ts", ...client, link: `${site}/payments-reminder/stop/` }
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
      assert.doesNotMatch(s.html, /undefined|\[object|\{\{/);
      assert.doesNotMatch(s.text, /<[a-z]/i, "the text part is text");
    });

// ---------- The layout itself ----------

const BV_FOOT = "Wilmake B.V., Herengracht 161, 1015 BJ Amsterdam";
const accounts: Record<string, string> = { "old@example.com": "2026-12-15T23:59:59.000Z", "new@example.com": "2026-12-16T00:00:00.000Z" };
let reads = 0;
(globalThis as any).__workersEnv = Object.assign((globalThis as any).__workersEnv ?? {}, {
  BV_FROM: "2026-12-16T00:00:00Z",
  DB: { prepare: () => ({ bind: (to: string) => ({ first: async () => (reads++, accounts[to] ? { at: accounts[to] } : null) }) }) }
});

await test("the footer names Wilmake B.V. on mail to an account made since 16 December 2026, and to everyone from 16 January 2027", async () => {
  const brand = ALL_BRANDS[0];
  const from = Date.parse(BV_ALL_FROM);
  const at = (now: number) => emailLayout({ brand, bodyHtml: "<p>Hi</p>", now });
  assert.ok(at(from).includes(`${brand.name} · ${BV_FOOT} · <a`));
  const open = at(from - 1);
  assert.ok(!open.includes("Wilmake"));
  const sent = async (to: string) => (await finishEmail({ brand, to, text: "Hi", html: open }))!;
  assert.ok((await sent("New@example.com")).includes(`${brand.name} · ${BV_FOOT} · <a`), "the BV's account");
  for (const to of ["old@example.com", "nobody@example.com"]) assert.ok((await sent(to)).includes(`${brand.name} · <a`), to);
  reads = 0;
  assert.equal(await finishEmail({ brand, to: "new@example.com", text: "Hi", html: at(from) }), at(from));
  assert.equal(await finishEmail({ brand, to: "new@example.com", text: "Hi", personal: true }), undefined, "a letter from Jan: text only");
  assert.equal(reads, 0, "no read when it is known");
  // The notice knows it from its recipient
  const n = (moves: boolean) => renderNotice({ subject: "x", body: "y" }, { userId: "u", email: "old@example.com", name: "A", brand, companies: 0, plan: "free", planCompanies: 0, planUnitCents: null, moves }) as { html: string };
  if (Date.now() < from) assert.deepEqual([n(true), n(false)].map((x) => x.html.includes(BV_FOOT)), [false, true]);
});

await test("a letter from its text: every word and link of it, one button, words on it not said twice", () => {
  const brand = ALL_BRANDS[1];
  const url = "https://firmkit.ai/x?a=1&b=2";
  const body = (text: string, look?: Look) => {
    const h = letterLayout(brand, text, look);
    return h.slice(h.indexOf('class="el-body"'), h.indexOf('class="el-foot"')).replace(/^[^>]*>|<\/td><\/tr><tr><td $/g, "").replace(/<table.*?<a class="el-btn-a" href="([^"]*)"[^>]*>(.*?)<\/a>.*?<\/table>|<table.*?<a href="([^"]*)" class="el-btn-a"[^>]*>(.*?)<\/a>.*?<\/table>/g, (_m, a, b, c, d) => `[${d ?? b}](${c ?? a})`);
  };
  assert.equal(body("Hi <b>,\n\nTwo things:\n- one, https://a.example/b.\n- two\n\nFirmkit"), '<p>Hi &lt;b&gt;,</p><p>Two things:</p><ul><li>one, <a href="https://a.example/b">https://a.example/b</a>.</li><li>two</li></ul><p>Firmkit</p>', "no page of ours: no button");
  const btn = { button: { label: "Remove", url } };
  assert.equal(body(`Wasn't you? Remove it (7 days): ${url}\n\nBye`, btn), `<p>Wasn't you? Remove it (7 days):</p>[Remove](${escapeHtml(url)})<p>Bye</p>`);
  assert.equal(body(`See ${url} for more.\nBye`, btn), `<p>See <a href="${escapeHtml(url)}">${escapeHtml(url)}</a> for more.</p>[Remove](${escapeHtml(url)})<p>Bye</p>`, "a link inside a sentence stays there");
  assert.equal(times(body(`Remove: ${url}`, { ...btn, fullLink: true }), `>${escapeHtml(url)}</a>`), 1, "the whole link, small");
  // The button found in the text: the words before its link, in any language, else the page's
  assert.equal(body("It is off. Turn it on: https://firmkit.ai/dashboard"), "<p>It is off.</p>[Turn it on](https://firmkit.ai/dashboard)");
  assert.equal(body("Raise it: https://firmkit.ai/pay/c1 Or it starts again on 1 January."), "[Raise it](https://firmkit.ai/pay/c1)<p>Or it starts again on 1 January.</p>");
  assert.equal(body("To keep it, click Retry next to it on your billing page: https://firmkit.ai/billing\nOr pay: https://firmkit.ai/dashboard/c1/domains"), '<p>To keep it, click Retry next to it on your billing page:</p>[Open billing](https://firmkit.ai/billing)<p>Or pay: <a href="https://firmkit.ai/dashboard/c1/domains">https://firmkit.ai/dashboard/c1/domains</a></p>', "one button");
  for (const no of ["- Pay: https://firmkit.ai/billing", "Add a card (https://firmkit.ai/billing) first.", "Pay: https://evil.example/billing", "Terms: https://firmkit.ai/terms"]) assert.ok(!body(no).includes("]("), no);
  assert.ok(!body("Pay: https://firmkit.ai/billing", { button: null }).includes("]("), "none when the caller says so");
});

await test("the emails that sign in or confirm something: a button, and the whole link under it", () => {
  const brand = ALL_BRANDS[1];
  for (const path of ["/account/delete/x", "/mail-forward/confirm?t=x", "/report/confirm?n=1&t=x", "/connect/invite/x?v=y"]) {
    const url = escapeHtml(`https://firmkit.ai${path}`);
    const html = letterLayout(brand, `To go on, open this:\n\nhttps://firmkit.ai${path}`);
    assert.deepEqual([times(html, `href="${url}"`), times(html, `>${url}</a>`)], [2, 1], path);
  }
});

await test("sent: the text as it is, the HTML made from it in the mail's brand", async () => {
  const real = globalThis.fetch;
  let body: any;
  globalThis.fetch = (async (_u: string, init: RequestInit) => ((body = JSON.parse(String(init.body))), new Response('{"id":"1"}'))) as typeof fetch;
  const text = "Your domain is live on OpenPolsia.\n\nSee it: https://openpolsia.com/dashboard\n\nOpenPolsia";
  assert.equal(await sendPlatformEmail("k", { to: "new@example.com", subject: "s", text, brand: ALL_BRANDS[1], look: { button: { label: "Dashboard", url: "https://openpolsia.com/dashboard" } } }), true);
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
  "src/capabilities/email/mail.ts": "the doors themselves; a company's own mail (sendMail, reply cards) is text",
  "src/capabilities/email/app-mail.ts": "an app's own mail to its visitors, in the app's look",
  "src/capabilities/email/inbound-mail.ts": "a company's received mail forwarded to its founder, as text",
  "src/capabilities/email/newsletter.ts": "a founder's newsletter to their subscribers, in the company's name",
  "src/capabilities/hosting/apps.ts": "no send: the how-to for an app's own mail",
  "src/capabilities/hosting/app-runtime.ts": "an app's sign-in emails, in the app's name",
  "src/platform/owner-alert.ts": "alerts and reports to the admins only",
  "src/capabilities/email/platform-email.ts": "sendPlatformEmail's work",
  "src/platform/platform-mail.ts": "the door to Cloudflare, behind sendPlatformEmail and owner-alert.ts",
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
  assert.deepEqual(Object.keys(OTHER_DOORS).filter((p) => !doors.includes(p)), [], "listed, but sends nothing any more");
});

/** Letters from a person: text only, no look (PlatformEmail.personal) */
const LETTERS: Record<string, string> = {
  "src/platform/waitlist.ts": "Jan's welcome to the waiting list, from jan@"
};
await test("only a letter from Jan goes without the look", () => {
  const found = files.filter((f) => /\bpersonal: true\b/.test(f.code) && !f.path.endsWith("/mail.ts")).map((f) => f.path);
  assert.deepEqual(found, Object.keys(LETTERS), "every platform email has our look; only a person's own letter may go without: add it to LETTERS with the reason");
  for (const p of found) assert.equal(times(files.find((f) => f.path === p)!.code, /\bpersonal: true\b/), 1, p);
  // (nothing else turns it off)
  assert.match(files.find((f) => f.path === "src/capabilities/email/platform-email.ts")!.code, /const html = await finishEmail\(\{ brand, to, text, html: given, look: mail\.look, personal: mail\.personal \}\)/);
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
