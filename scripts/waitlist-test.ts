// Tests for the waitlist with referrals recipe of the grow skill
// (skills/grow/waitlist.md): the waitlist app's files exactly as the skill
// serves them, deployed to a preview (scripts/recipe-app.ts) and run: join
// (the same answer for a new and a known address, one email per 10
// minutes, the hidden field, the per-visitor limit, the IP only hashed),
// the emailed link shows a button and only its same-site POST confirms, the
// place in line among confirmed people, a confirmed friend's referral moves
// the referrer up `boost` places (an unconfirmed one doesn't, a bad code is
// ignored, boost 0 turns it off), leaving deletes the row, and the
// "invites" cron emails the first `invite` places, 5 per run, once each.
// Run: node scripts/check.mjs waitlist
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, setResendDown } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const WL = recipeFiles("grow", "waitlist.md");
const files = (o: { boost?: number; invite?: number; inviteUrl?: string } = {}) => {
  let config = swap(WL["config.js"], 'product: "Acme"', 'product: "Ledgerly"');
  if (o.boost !== undefined) config = swap(config, "boost: 3", `boost: ${o.boost}`);
  if (o.invite !== undefined) config = swap(config, "invite: 0", `invite: ${o.invite}`);
  if (o.inviteUrl !== undefined) config = swap(config, 'inviteUrl: ""', `inviteUrl: "${o.inviteUrl}"`);
  return { ...WL, "config.js": config };
};
type T = Awaited<ReturnType<typeof setup>>;

/** Join; the token from the email it sent (when it sent one) */
async function join(t: T, email: string, extra: Record<string, string> = {}, ip?: string): Promise<string | null> {
  const before = emails.length;
  const r = await t.req("/join", { ...form({ email, ...extra }), ...(ip ? { ip } : {}) });
  assert.equal(r.status, 303, email);
  assert.match(r.headers.get("location")!, /\/check$/);
  if (emails.length === before) return null;
  const mail = emails.at(-1);
  assert.equal(mail.to, email.toLowerCase());
  return mail.html.match(/\/me\/([0-9a-f]{32})/)[1];
}
const confirm = async (t: T, token: string) => assert.equal((await t.req(`/me/${token}`, { method: "POST" })).status, 303);
const place = async (t: T, token: string) => Number((await (await t.req(`/me/${token}`)).text()).match(/<p class="big">(\d+)<\/p>/)?.[1]);
const codeOf = async (t: T, token: string) => (await t.rows(`SELECT code FROM entry WHERE token = '${token}'`))[0].code as string;

await test("the skill serves the waitlist app's three files; its settings pass deployApp's checks; SKILL.md names waitlist.md", () => {
  assert.deepEqual(Object.keys(WL).sort(), ["config.js", "index.js", "openpolsia.json"]);
  const s: any = parseAppSettings(WL["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.email, true);
  assert.deepEqual(s.crons.map((c: any) => c.name), ["invites"]);
  assert.match(skillFile("grow", "SKILL.md"), /waitlist\.md/);
});

await test("waitlist: the page keeps ?r= and ?ref=; joining emails a confirm link; the link shows a button; only a same-site POST confirms; then place 1", async () => {
  emails.length = 0;
  const t = await setup("waitlist", files());
  const home = await (await t.req("/?r=abcd2345&ref=Podcast")).text();
  assert.match(home, /<form method="post" action="\/join">/);
  assert.match(home, /name="r" value="abcd2345"/);
  assert.match(home, /name="ref" value="podcast"/);
  assert.match(await (await t.req("/?r=abcd2345")).text(), /name="ref" value="friend"/);
  const token = (await join(t, "Ada@Example.com", { name: "Ada" }))!;
  assert.match(emails[0].subject, /^Confirm your place on the Ledgerly waitlist$/);
  assert.match(emails[0].html, /without a click you're not on the list/);
  const shown = await (await t.req(`/me/${token}`)).text();
  assert.match(shown, /<form method="post" action="\/me\/[0-9a-f]{32}"><button type="submit">Confirm my place/);
  assert.equal((await t.rows("SELECT confirmed_at FROM entry"))[0].confirmed_at, null, "a GET confirms nothing");
  assert.equal((await t.req(`/me/${token}`, { method: "POST", origin: "https://evil.example" })).status, 403);
  await confirm(t, token);
  assert.equal(await place(t, token), 1);
  const mine = await (await t.req(`/me/${token}`)).text();
  const code = await codeOf(t, token);
  assert.match(code, /^[a-z2-9]{8}$/);
  assert.match(mine, new RegExp(`value="https://waitlist--preview-abcd1234--acme\\.openpolsia\\.app/\\?r=${code}"`));
  assert.match(mine, /moves you up 3 places\. Friends so far: 0/);
  assert.match(mine, /https:\/\/wa\.me\/\?text=/);
  assert.equal((await t.req("/me/" + "0".repeat(32))).status, 404);
  assert.equal((await t.req("/me/nope")).status, 404);
});

await test("waitlist: a known address gets the same answer, at most one email per 10 minutes; the hidden field and a bad address; 5 joins per visitor a day, the IP hashed", async () => {
  emails.length = 0;
  const t = await setup("waitlist", files());
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const token = (await join(t, "ada@example.com"))!;
    assert.equal(await join(t, "ADA@example.com"), null, "no second email within 10 minutes");
    clock += 11 * 60_000;
    assert.equal(await join(t, "ada@example.com"), token, "the same link again");
    await confirm(t, token);
    clock += 11 * 60_000;
    await join(t, "ada@example.com");
    assert.match(emails.at(-1).subject, /^Your place on the Ledgerly waitlist$/);
  } finally {
    Date.now = realNow;
  }
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM entry"))[0].n, 1);
  const n = emails.length;
  assert.equal((await t.req("/join", form({ email: "bot@example.com", website_url: "x" }))).status, 303);
  assert.equal(emails.length, n);
  assert.equal((await t.req("/join", form({ email: "not an address" }))).status, 400);
  for (let i = 0; i < 5; i++) await join(t, `p${i}@example.com`, {}, "198.51.100.9");
  assert.equal((await t.req("/join", { ...form({ email: "p6@example.com" }), ip: "198.51.100.9" })).status, 429);
  assert.doesNotMatch(JSON.stringify(await t.rows("SELECT * FROM visitor_day")), /198\.51/);
});

await test("waitlist: a confirmed friend moves the referrer up 3 places; unconfirmed friends, bad codes and a known address don't; boost 0 turns it off", async () => {
  emails.length = 0;
  const t = await setup("waitlist", files());
  const tokens: string[] = [];
  for (const e of ["a", "b", "c", "d", "e", "f"]) {
    const tk = (await join(t, `${e}@example.com`))!;
    await confirm(t, tk);
    tokens.push(tk);
  }
  assert.equal(await place(t, tokens[5]), 6);
  const code = await codeOf(t, tokens[5]);
  const friend = (await join(t, "friend@example.com", { r: code }))!;
  assert.equal(await place(t, tokens[5]), 6, "not before the friend confirms");
  await confirm(t, friend);
  await confirm(t, friend);
  assert.equal(await place(t, tokens[5]), 3, "up 3 places, once");
  assert.deepEqual((await t.rows(`SELECT refs, ref FROM entry WHERE token = '${tokens[5]}'`))[0], { refs: 1, ref: null });
  assert.equal((await t.rows("SELECT ref FROM entry WHERE email = 'friend@example.com'"))[0].ref, null);
  await join(t, "a@example.com", { r: code });
  const ghost = (await join(t, "ghost@example.com", { r: "zzzzzzzz" }))!;
  await confirm(t, ghost);
  assert.equal((await t.rows(`SELECT refs FROM entry WHERE token = '${tokens[5]}'`))[0].refs, 1);
  assert.equal(await place(t, friend), 7);
  // Leaving deletes the row; the others move up
  assert.equal((await t.req(`/me/${tokens[0]}/leave`, { method: "POST" })).status, 200);
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM entry WHERE email = 'a@example.com'"))[0].n, 0);
  assert.equal(await place(t, tokens[5]), 2);
  assert.equal((await t.req(`/me/${tokens[0]}`)).status, 404);
  const off = await setup("waitlist", files({ boost: 0 }));
  const first = (await join(off, "x@example.com"))!;
  await confirm(off, first);
  assert.doesNotMatch(await (await off.req(`/me/${first}`)).text(), /Friends so far/);
  const f2 = (await join(off, "y@example.com", { r: await codeOf(off, first) }))!;
  await confirm(off, f2);
  assert.equal((await off.rows("SELECT referred_by FROM entry WHERE email = 'y@example.com'"))[0].referred_by, null);
});

await test("waitlist: the invites cron emails the first `invite` places, 5 a run, once each; nothing at 0 or without an https inviteUrl; a failed email isn't marked", async () => {
  const run = async (o: { invite: number; inviteUrl?: string }, people: number) => {
    emails.length = 0;
    const t = await setup("waitlist", files(o));
    for (let i = 0; i < people; i++) await confirm(t, (await join(t, `w${i}@example.com`))!);
    await join(t, "unconfirmed@example.com");
    emails.length = 0;
    return t;
  };
  const zero = await run({ invite: 0, inviteUrl: "https://ledgerly.example/start" }, 2);
  assert.equal((await zero.cron("invites")).error, undefined);
  assert.equal(emails.length, 0);
  const nourl = await run({ invite: 5 }, 2);
  await nourl.cron("invites");
  assert.equal(emails.length, 0);
  assert.ok((await nourl.logs()).some((l) => /inviteUrl isn't an https address/.test(l)));
  const t = await run({ invite: 7, inviteUrl: "https://ledgerly.example/start" }, 9);
  await t.cron("invites");
  assert.deepEqual(emails.map((e) => e.to), ["w0@example.com", "w1@example.com", "w2@example.com", "w3@example.com", "w4@example.com"]);
  assert.match(emails[0].html, /https:\/\/ledgerly\.example\/start/);
  assert.equal(emails[0].subject, "You're in");
  setResendDown(true);
  try {
    await t.cron("invites");
  } finally {
    setResendDown(false);
  }
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM entry WHERE invited_at IS NOT NULL"))[0].n, 5, "a failed email isn't marked");
  await t.cron("invites");
  await t.cron("invites");
  assert.deepEqual(emails.slice(5).map((e) => e.to), ["w5@example.com", "w6@example.com"], "only the first 7, once each");
  const invited = (await t.rows("SELECT token FROM entry WHERE email = 'w0@example.com'"))[0].token;
  assert.match(await (await t.req(`/me/${invited}`)).text(), /<h1>You're in<\/h1>[\s\S]*https:\/\/ledgerly\.example\/start/);
});

done();
