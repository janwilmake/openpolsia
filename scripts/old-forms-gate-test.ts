// Who agreed that a website's old sign-up forms save (platform/old-forms-gate.ts,
// migration 0166), with Node's SQLite standing in for D1: on only after the
// email to the owner of now went out, and from the day it names (a no
// before that day: nothing was ever saved), off for good after a no (the signed
// link, a GET that only asks, or the AI), never on again after it; a new
// owner wasn't told; the admin's dry run (who would get the email, its text)
// with the company's object and the page check faked.
// Run: node scripts/check.mjs old-forms
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { forgetOldForms, handleOldFormsStop, oldFormsDryRun, oldFormsStopUrl, stopOldForms, toldOldForms, OLD_FORMS_STOP_PATH } from "../src/platform/old-forms-gate";
import { oldFormsOn } from "../src/capabilities/hosting/static-signups";
import { brandOf } from "../src/platform/brand";

const ROOT = process.env.OP_ROOT || process.cwd();

function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (db.prepare(q).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(q).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

function world(withTable = true) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT, email TEXT);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, slug TEXT, brand TEXT);
    INSERT INTO "user" VALUES ('u1', 'Ann Smith', 'ann@example.com'), ('u2', 'Bo', 'bo@example.com'), ('u3', NULL, 'cy@example.com');
    INSERT INTO "company" VALUES ('c1', 'u1', 'Kites', 'kites', NULL), ('c2', 'u2', 'Bakery', 'bakery', 'firmkit'), ('c3', 'u3', 'Shop', 'shop', NULL), ('c4', 'u1', 'Paid', 'paid', NULL);`);
  db.exec(readFileSync(join(ROOT, "migrations/0085_company_audit.sql"), "utf8"));
  if (withTable) db.exec(readFileSync(join(ROOT, "migrations/0166_old_forms.sql"), "utf8"));
  const told: string[] = [];
  const env: any = {
    DB: d1(db),
    BETTER_AUTH_SECRET: "test-secret",
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        oldFormsChanged: async () => void told.push(id),
        // Every company has its website; c1 a shop app too, with a preview
        appNames: async () => (id === "c1" ? ["site", "shop"] : ["site"]),
        appEdgeRecord: async (app: string, env: string) =>
          env === "preview" && app !== "shop"
            ? { found: true, disabled: false, main: app === "site", tier: "free", version: null }
            : {
                found: true,
                disabled: false,
                main: app === "site",
                tier: id === "c4" ? "paid" : "free",
                previewToken: "tok",
                version: { kind: id === "c4" ? "worker" : "static", filesId: `${id}-${app}-${env}`, files: ["index.html", "about/index.html", "thanks.html", "style.css"] }
              },
        appEdgeFile: async (f: string, path: string) => (path === "style.css" ? "form{}" : `<form>${f} ${path}</form>`)
      })
    }
  };
  const audit = () => db.prepare(`SELECT company_id, actor_kind, actor_id, via, action FROM company_audit ORDER BY id`).all() as any[];
  return { db, env, told, audit };
}

await test("on only after the email to its owner of now went out; a new owner wasn't told; nothing before", async () => {
  const { env, told, audit } = world();
  assert.equal(await oldFormsOn(env.DB, "c1"), false);
  assert.equal(await toldOldForms(env, { companyId: "c1", userId: "u2", mailId: "m0", day: "2026-12-18" }), false, "not its owner");
  // Sent on the 17th, naming the 18th: from the 18th, wherever the owner is
  assert.equal(await toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "2026-12-18" }, Date.parse("2026-12-17T09:00:00Z")), true);
  assert.equal(await oldFormsOn(env.DB, "c1", Date.parse("2026-12-17T20:00:00Z")), false, "not the evening the email came");
  assert.equal(await oldFormsOn(env.DB, "c1", Date.parse("2026-12-18T11:59:00Z")), false, "not before the 18th has begun everywhere");
  assert.equal(await oldFormsOn(env.DB, "c1", Date.parse("2026-12-18T12:00:00Z")), true);
  await assert.rejects(() => toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "18 December" }), /YYYY-MM-DD/);
  await assert.rejects(() => toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "2026-02-31" }), /YYYY-MM-DD/);
  assert.deepEqual(told, ["c1"], "the company's object reads it again at once");
  assert.equal(audit()[0].action, "oldforms.told");
  await assert.rejects(() => toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "", day: "2026-12-18" }), /id of the email/);
  // Handed over: the new owner wasn't told
  await env.DB.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
  assert.equal(await oldFormsOn(env.DB, "c1"), false);
  // An email that names a day already begun: from when it was sent
  assert.equal(await toldOldForms(env, { companyId: "c1", userId: "u2", mailId: "m2", day: "2026-12-18" }, Date.parse("2026-12-20T09:00:00Z")), true);
  assert.equal(await oldFormsOn(env.DB, "c1", Date.parse("2026-12-20T08:59:00Z")), false);
  assert.equal(await oldFormsOn(env.DB, "c1", Date.parse("2026-12-20T09:00:00Z")), true);
});

await test("a no the evening the email came, before its day: nothing is ever saved", async () => {
  const { env } = world();
  await toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "2026-12-18" }, Date.parse("2026-12-17T09:00:00Z"));
  await stopOldForms(env, "c1", { kind: "user", userId: "u1", via: "link" }, Date.parse("2026-12-17T19:00:00Z"));
  for (const at of ["2026-12-17T20:00:00Z", "2026-12-18T12:00:00Z", "2027-01-01T00:00:00Z"]) assert.equal(await oldFormsOn(env.DB, "c1", Date.parse(at)), false, at);
});

await test("no, for good: by the AI, also before we told anyone; a later email doesn't turn it on; the second no changes nothing", async () => {
  const { env, audit } = world();
  assert.deepEqual(await stopOldForms(env, "c2", { kind: "mcp", userId: "u2", label: "bo@example.com", via: "mcp" }), { ok: true });
  assert.equal(await toldOldForms(env, { companyId: "c2", userId: "u2", mailId: "m1", day: "2026-12-01" }), false);
  assert.equal(await oldFormsOn(env.DB, "c2"), false);
  await toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "2026-12-01" });
  assert.equal(await oldFormsOn(env.DB, "c1"), true);
  await stopOldForms(env, "c1", { kind: "mcp", userId: "u1", via: "mcp" });
  assert.equal(await oldFormsOn(env.DB, "c1"), false);
  assert.deepEqual(await stopOldForms(env, "c1", { kind: "mcp", userId: "u1", via: "mcp" }), { ok: true });
  assert.deepEqual(audit().filter((a) => a.action === "oldforms.no").map((a) => [a.company_id, a.via]), [["c2", "mcp"], ["c1", "mcp"]], "one entry per no");
  // Deleted for good: the row goes
  await forgetOldForms(env.DB, "c1");
  assert.equal(await env.DB.prepare(`SELECT COUNT(*) AS n FROM old_form_company WHERE company_id = 'c1'`).first().then((r: any) => r.n), 0);
});

await test("the link in the email: a GET only asks (a mail scanner can't say no), the button does; a forged, cut or old owner's link is refused", async () => {
  const { env, audit } = world();
  await toldOldForms(env, { companyId: "c1", userId: "u1", mailId: "m1", day: "2026-12-01" });
  const link = await oldFormsStopUrl("test-secret", "c1", "u1", brandOf(null));
  assert.ok(link.startsWith("https://openpolsia.com" + OLD_FORMS_STOP_PATH), link);
  const go = (u: string, method = "GET") => handleOldFormsStop(new Request(u, { method }), env, new URL(u));
  const ask = await go(link);
  assert.equal(ask.status, 200);
  const page = await ask.text();
  assert.match(page, /Stop saving sign-ups for Kites\?/);
  assert.match(page, /<form method="post"><button/);
  assert.equal(await oldFormsOn(env.DB, "c1"), true, "a GET says no to nothing");
  for (const bad of [link.slice(0, -2), link.replace("c1.", "c2."), link + ".x", "https://openpolsia.com" + OLD_FORMS_STOP_PATH + "c1"]) assert.equal((await go(bad, "POST")).status, 404, bad);
  assert.equal(await oldFormsOn(env.DB, "c1"), true);
  assert.equal((await go(link, "PUT")).status, 405);
  const done = await go(link, "POST");
  assert.equal(done.status, 200);
  assert.match(await done.text(), /save nothing anymore/);
  assert.equal(await oldFormsOn(env.DB, "c1"), false);
  assert.deepEqual({ ...audit().at(-1) }, { company_id: "c1", actor_kind: "user", actor_id: "u1", via: "link", action: "oldforms.no" });
  // Handed over since: the old owner's link is no key anymore
  await env.DB.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c2'`).run();
  assert.equal((await go(await oldFormsStopUrl("test-secret", "c2", "u1", brandOf(null)), "POST")).status, 404);
});

await test("before migration 0166: nothing is on, a no says try later, the dry run still lists", async () => {
  const { env } = world(false);
  await assert.rejects(() => oldFormsOn(env.DB, "c1"), /no such table/);
  assert.deepEqual(await stopOldForms(env, "c1", { kind: "mcp", userId: "u1", via: "mcp" }), { error: "This isn't available yet. Try again later." });
  await forgetOldForms(env.DB, "c1");
  const out = await oldFormsDryRun(env, async (h) => h.replace("<form>", '<form action="/signup?f=old">'), { after: "", limit: 10, day: "2026-12-18" });
  assert.deepEqual(out.companies.map((c) => c.id), ["c1", "c2", "c3"]);
});

await test("the admin's dry run: whose home page has an old form that would save, who would get the email (not told, no no), its text with the link; never a worker app with the plan; pages", async () => {
  const { env } = world();
  await toldOldForms(env, { companyId: "c2", userId: "u2", mailId: "m1", day: "2026-12-01" });
  await stopOldForms(env, "c3", { kind: "mcp", userId: "u3", via: "mcp" });
  // Every page has a form that would save; c1's shop pages two
  const save = async (html: string) => html.replace("<form>", '<form action="/signup?f=old">') + (html.includes("shop") ? '<form action="/signup?f=old"></form>' : "");
  const out = await oldFormsDryRun(env, save, { after: "", limit: 10, day: "2026-12-18" });
  assert.equal(out.scanned, 4);
  assert.equal(out.next, null);
  assert.deepEqual(
    out.companies.map((c) => [c.id, c.pages.length, !!c.told, !!c.no, c.wouldGet]),
    [["c1", 9, false, false, true], ["c2", 3, true, false, false], ["c3", 3, false, true, false]]
  );
  // Every page of every app served from files, live and preview; never a CSS file
  assert.deepEqual(out.companies[0].pages.map((p) => `${p.app}/${p.env}/${p.path}:${p.forms}`), [
    "site/production/index.html:1",
    "site/production/about/index.html:1",
    "site/production/thanks.html:1",
    "shop/production/index.html:2",
    "shop/production/about/index.html:2",
    "shop/production/thanks.html:2",
    "shop/preview/index.html:2",
    "shop/preview/about/index.html:2",
    "shop/preview/thanks.html:2"
  ]);
  const mail = out.companies[0].mail!;
  assert.equal(mail.subject, "The sign-up forms on Kites");
  assert.equal(
    mail.text,
    "Hi Ann, the sign-up forms on your website didn't save anyone. That was a mistake in our old builder, sorry.\n\nWe've fixed it: from 18 December, sign-ups are saved for you, and you get an email when the first one comes in.\n\nRather not? Turn it off: " +
      (await oldFormsStopUrl("test-secret", "c1", "u1", brandOf(null))) +
      "\n\nJan"
  );
  assert.equal(out.companies[1].mail, undefined, "told already: no email");
  // Nothing that would change: not listed
  assert.deepEqual((await oldFormsDryRun(env, async (h) => h, { after: "", limit: 10, day: "2026-12-18" })).companies, []);
  const page = await oldFormsDryRun(env, save, { after: "", limit: 2, day: "2026-12-18" });
  assert.equal(page.next, "c2");
  assert.deepEqual((await oldFormsDryRun(env, save, { after: "c2", limit: 2, day: "2026-12-18" })).companies.map((c) => c.id), ["c3"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
