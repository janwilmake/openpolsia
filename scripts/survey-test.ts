// Tests for the forms and surveys recipe of the grow skill
// (skills/grow/survey.md): the survey app's files exactly as the skill
// serves them, deployed to a preview (scripts/recipe-app.ts) and run: the
// form from config.js (every question type, escaped, ?ref= kept), answers
// checked (required, options, scale range, email, lengths) and shown again
// with the errors, kept as JSON by question id with the email and ref, the
// hidden field and the per-visitor limit, the email to the founder (reply to
// the person) only with notify, and a failed email never losing an answer.
// Run: node scripts/check.mjs survey
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup, form, emails, setResendDown } from "./recipe-app";

const SURVEY = recipeFiles("grow", "survey.md");
const QUESTIONS = `questions: [
    { id: "role", label: "What describes you best?", type: "choice", options: ["Founder", "Freelancer", "Other <b>"], required: true },
    { id: "pain", label: "What is <hard>?", type: "text", required: true },
    { id: "price", label: "How likely?", type: "scale", min: 1, max: 5 },
    { id: "tools", label: "Which tools?", type: "multi", options: ["Notion", "Excel", "Paper"] },
    { id: "company", label: "Company", type: "short" },
    { id: "email", label: "Your email", type: "email" }
  ],`;
const files = (notify = "") => {
  const config = swap(swap(SURVEY["config.js"], /questions: \[[\s\S]*?\n  \],/, QUESTIONS), 'notify: ""', `notify: "${notify}"`);
  return { ...SURVEY, "config.js": config, ...(notify ? { "openpolsia.json": '{"email": true}' } : {}) };
};
const ANSWER = { role: "Founder", pain: "Invoices\nand chasing them", price: "4", company: "Acme", email: "Ada@Example.com", ref: "newsletter" };

await test("the skill serves the survey app's two files; SKILL.md names survey.md", () => {
  assert.deepEqual(Object.keys(SURVEY).sort(), ["config.js", "index.js"]);
  assert.match(skillFile("grow", "SKILL.md"), /survey\.md/);
});

await test("survey: the form has every question type, escaped, the hidden field, and keeps ?ref=; unknown paths 404", async () => {
  const t = await setup("survey", files());
  const r = await t.req("/?ref=Newsletter");
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<form method="post" action="\/">/);
  assert.match(html, /type="radio" name="role" value="Founder" required/);
  assert.match(html, /value="Other &#60;b&#62;"/);
  assert.match(html, /What is &#60;hard&#62;\?/);
  assert.match(html, /<textarea id="pain" name="pain" maxlength="3000" required>/);
  assert.equal(html.match(/name="price" value="\d"/g)?.length, 5);
  assert.match(html, /type="checkbox" name="tools" value="Paper"/);
  assert.match(html, /type="email" name="email"/);
  assert.match(html, /name="ref" value="newsletter"/);
  assert.match(html, /name="website_url" tabindex="-1"/);
  assert.match(html, /use it only to improve Acme/);
  assert.match(await (await t.req("/?ref=%3Cscript%3E")).text(), /name="ref" value=""/);
  assert.equal((await t.req("/admin")).status, 404);
});

await test("survey: an answer is kept by question id with its email and ref, then /thanks; no email without notify", async () => {
  emails.length = 0;
  const t = await setup("survey", files());
  const body = new URLSearchParams(ANSWER);
  body.append("tools", "Paper");
  body.append("tools", "Notion");
  const r = await t.req("/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() });
  assert.equal(r.status, 303);
  assert.match(r.headers.get("location")!, /\/thanks$/);
  assert.equal((await t.req("/thanks")).status, 200);
  const rows = await t.rows("SELECT answers, email, ref FROM response");
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].answers), { role: "Founder", pain: "Invoices\nand chasing them", price: 4, tools: ["Notion", "Paper"], company: "Acme", email: "ada@example.com" });
  assert.equal(rows[0].email, "ada@example.com");
  assert.equal(rows[0].ref, "newsletter");
  // The skill's queries work
  assert.deepEqual(await t.rows("SELECT j.value AS answer, COUNT(*) AS n FROM response, json_each(response.answers, '$.tools') AS j GROUP BY 1 ORDER BY 1"), [{ answer: "Notion", n: 1 }, { answer: "Paper", n: 1 }]);
  assert.deepEqual(await t.rows("SELECT ROUND(AVG(json_extract(answers, '$.price')), 1) AS average FROM response"), [{ average: 4 }]);
  // Only the required ones
  assert.equal((await t.req("/", form({ role: "Other <b>", pain: "x" }))).status, 303);
  assert.deepEqual(JSON.parse((await t.rows("SELECT answers FROM response ORDER BY id DESC LIMIT 1"))[0].answers), { role: "Other <b>", pain: "x" });
  assert.equal(emails.length, 0);
});

await test("survey: wrong answers come back with the form, the values and the errors, and nothing is kept", async () => {
  const t = await setup("survey", files());
  const cases: [Record<string, string>, RegExp][] = [
    [{ pain: "x" }, /Please answer this question/],
    [{ role: "Boss", pain: "x" }, /Please pick from the list/],
    [{ role: "Founder", pain: "x", price: "9" }, /Please pick a number/],
    [{ role: "Founder", pain: "x", price: "2.5" }, /Please pick a number/],
    [{ role: "Founder", pain: "x", email: "nope" }, /valid email address/],
    [{ role: "Founder", pain: "x", tools: "Word" }, /Please pick from the list/],
    [{ role: "Founder", pain: "x".repeat(3001) }, /At most 3000 characters/],
    [{ role: "Founder", pain: "x", company: "y".repeat(201) }, /At most 200 characters/]
  ];
  for (const [fields, err] of cases) {
    const r = await t.req("/", form(fields));
    assert.equal(r.status, 400, JSON.stringify(fields).slice(0, 80));
    const html = await r.text();
    assert.match(html, err);
    if (fields.pain === "x") assert.match(html, />x<\/textarea>/, "the values stay");
  }
  assert.deepEqual(await t.rows("SELECT name FROM sqlite_master WHERE name = 'response'"), []);
  assert.equal((await t.req("/", { method: "PUT" })).status, 405);
});

await test("survey: the hidden field is thanked and dropped; at most 10 answers per visitor a day; the IP only hashed", async () => {
  const t = await setup("survey", files());
  const bot = await t.req("/", form({ ...ANSWER, website_url: "http://spam.example" }));
  assert.equal(bot.status, 303);
  assert.deepEqual(await t.rows("SELECT name FROM sqlite_master WHERE name = 'response'"), []);
  for (let i = 0; i < 10; i++) assert.equal((await t.req("/", { ...form(ANSWER), ip: "198.51.100.7" })).status, 303);
  assert.equal((await t.req("/", { ...form(ANSWER), ip: "198.51.100.7" })).status, 429);
  assert.equal((await t.req("/", { ...form(ANSWER), ip: "198.51.100.8" })).status, 303);
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM response"))[0].n, 11);
  const stored = JSON.stringify(await t.rows("SELECT * FROM visitor_day"));
  assert.doesNotMatch(stored, /198\.51/);
});

await test("survey: with notify, the founder gets each answer (escaped, reply to the person); without email on or with Resend down, the answer stays and it's logged", async () => {
  emails.length = 0;
  const t = await setup("survey", files("founder@acme.example"));
  assert.equal((await t.req("/", form({ ...ANSWER, pain: "<script>x</script>" }))).status, 303);
  assert.equal(emails.length, 1);
  const mail = emails[0];
  assert.equal(mail.to, "founder@acme.example");
  assert.equal(mail.reply_to, "ada@example.com");
  assert.match(mail.subject, /^Help us build the right thing: answer 1 \(from newsletter\)$/);
  assert.match(mail.html, /&#60;script&#62;x&#60;\/script&#62;/);
  assert.doesNotMatch(mail.html, /<script>/);
  // No email given: no reply_to
  await t.req("/", form({ role: "Founder", pain: "x" }));
  assert.equal(emails[1].reply_to, undefined);
  setResendDown(true);
  try {
    assert.equal((await t.req("/", form({ role: "Founder", pain: "y" }))).status, 303);
  } finally {
    setResendDown(false);
  }
  assert.equal((await t.rows("SELECT COUNT(*) AS n FROM response"))[0].n, 3);
  assert.ok((await t.logs()).some((l) => /answer email failed/.test(l)));
  const off = await setup("survey", { ...files("founder@acme.example"), "openpolsia.json": "{}" });
  assert.equal((await off.req("/", form({ role: "Founder", pain: "z" }))).status, 303);
  assert.ok((await off.logs()).some((l) => /email is off/.test(l)));
});

done();
