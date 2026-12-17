// Tests for the brand kit recipe of the start-my-business skill
// (skills/start-my-business/brand-kit.md): its files exactly as the skill
// serves them, deployed to a preview (scripts/recipe-app.ts) and run: the
// brand page (logo, icon, the colors and each pair's WCAG contrast, too low
// said plainly, escaped), the SVGs as files, /og.png and /icon.png rendered
// with env.BROWSER at their sizes once per version and then read from
// env.FILES, a new version rendered again, an unsafe or missing SVG refused,
// a failed render said plainly, a wrong color refused. env.BROWSER and
// env.FILES are faked.
// Run: node scripts/check.mjs brand-kit
import assert from "node:assert/strict";
import { test, done, recipeFiles, skillFile, swap, setup } from "./recipe-app";
import { parseAppSettings } from "../src/capabilities/hosting/apps";

const FILES = recipeFiles("start-my-business", "brand-kit.md");
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const shots: any[] = [];
let browserDown = false;
const browser = {
  screenshot: async (o: any) => {
    shots.push(o);
    if (browserDown) throw new Error("Browser: the daily limit is reached");
    return PNG;
  }
};
const files = (o: { name?: string; tagline?: string; colors?: string; icon?: string } = {}) => {
  let c = FILES["config.js"];
  if (o.name) c = swap(c, 'name: "Acme"', `name: ${JSON.stringify(o.name)}`);
  if (o.tagline) c = swap(c, 'tagline: ""', `tagline: ${JSON.stringify(o.tagline)}`);
  if (o.colors) c = swap(c, /colors: \{[^}]*\}/, `colors: ${o.colors}`);
  return { ...FILES, "config.js": c, ...(o.icon !== undefined ? { "icon.svg": o.icon } : {}) };
};
const brand = (o: Parameters<typeof files>[0] = {}) => setup("brand", files(o), { browser, files: true });

/** WCAG 2 contrast, written out here to check the app's */
function wcag(a: string, b: string) {
  const lum = (h: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

await test("the skill serves the brand app's five files; its settings pass deployApp's checks; the example colors pass", () => {
  assert.deepEqual(Object.keys(FILES).sort(), ["config.js", "icon.svg", "index.js", "logo.svg", "openpolsia.json"]);
  const s: any = parseAppSettings(FILES["openpolsia.json"]);
  assert.ok(!s.error, s.error);
  assert.equal(s.browser, true);
  assert.match(skillFile("start-my-business", "SKILL.md"), /brand-kit\.md/);
  const c = { ink: "#1b1b1f", paper: "#fbfaf7", primary: "#2f5d50", accent: "#e8b04a" };
  for (const [fg, bg] of [["ink", "paper"], ["paper", "primary"], ["ink", "accent"]] as const) assert.ok(wcag(c[fg], c[bg]) >= 4.5, `${fg} on ${bg}`);
});

await test("brand: the page shows the logo, the icon, the colors with each pair's contrast (too low said), the font and the preview image; escaped", async () => {
  const t = await brand({ name: "Klei & <Co>", tagline: "Pots <b>by</b> hand", colors: '{ ink: "#777777", paper: "#ffffff", primary: "#000000", accent: "#ffcc00" }' });
  const r = await t.req("/");
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<h1>Klei &#38; &#60;Co&#62;<\/h1><p>Pots &#60;b&#62;by&#60;\/b&#62; hand<\/p>/);
  assert.match(html, /<div class="logo"><svg xmlns/);
  assert.match(html, /<div class="icon"><svg xmlns/);
  assert.match(html, /<code>#ffcc00<\/code>/);
  // #777 on white is 4.48: too low; white on black 21; #777 on #ffcc00
  assert.match(html, /ink on paper<\/td><td>4\.48 : 1<\/td><td><b>too low<\/b>/);
  assert.match(html, /paper on primary<\/td><td>21\.00 : 1<\/td><td>AA/);
  assert.match(html, new RegExp(`ink on accent</td><td>${wcag("#777777", "#ffcc00").toFixed(2)} : 1`));
  assert.match(html, /<img src="\/og\.png"/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.equal(shots.length, 0, "the page renders nothing");
  const svg = await t.req("/icon.svg");
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get("content-type")!, /svg/);
});

await test("brand: /og.png (1200 x 630) and /icon.png (512) are rendered once per version, then read from env.FILES; a new version renders again", async () => {
  shots.length = 0;
  const t = await brand({ tagline: "Pottery, made slowly" });
  const og = await t.req("/og.png");

  assert.equal(og.status, 200);
  assert.equal(og.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await og.arrayBuffer()), PNG);
  assert.equal(shots.length, 1);
  assert.equal(shots[0].width, 1200);
  assert.equal(shots[0].height, 630);
  assert.equal(shots[0].type, "png");
  assert.match(shots[0].html, /<h1>Acme<b>\.<\/b><\/h1><p>Pottery, made slowly<\/p>/);
  assert.match(shots[0].html, /<div class="i"><svg xmlns/);
  assert.match(shots[0].html, /background:#fbfaf7/);
  assert.deepEqual(new Uint8Array(await (await t.req("/og.png")).arrayBuffer()), PNG);
  assert.equal(shots.length, 1, "kept: not rendered again");
  const icon = await t.req("/icon.png");
  assert.equal(icon.status, 200);
  assert.equal(shots.length, 2);
  assert.deepEqual([shots[1].width, shots[1].height], [512, 512]);
  // The installable web app's small icon (the mobile-app skill), its own render
  const small = await t.req("/icon-192.png");
  assert.equal(small.status, 200);
  assert.equal(small.headers.get("content-type"), "image/png");
  assert.equal(shots.length, 3);
  assert.deepEqual([shots[2].width, shots[2].height], [192, 192]);
  assert.match(shots[2].html, /width:192px;height:192px/);
  await t.req("/icon-192.png");
  assert.equal(shots.length, 3, "kept: not rendered again");
  assert.match((await t.req("/og-card")).headers.get("content-type")!, /text\/html/);
  // Another tagline: another card, rendered again
  const other = await setup("brand", files({ tagline: "Pottery, made fast" }), { browser, files: true });
  await other.req("/og.png");
  assert.equal(shots.length, 4);
});

await test("brand: an icon with a script, an event handler or an outside link isn't used; a missing one is said; a failed render is a 503; a wrong color is refused", async () => {
  for (const bad of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
    "<html>not an svg</html>"
  ]) {
    const t = await brand({ icon: bad });
    const html = await (await t.req("/")).text();
    assert.match(html, /icon\.svg is missing/, bad);
    assert.doesNotMatch(html, /alert\(1\)|evil\.example|foreignObject/, bad);
    assert.equal((await t.req("/og.png")).status, 500, bad);
  }
  const t = await brand();
  browserDown = true;
  try {
    shots.length = 0;
    const r = await t.req("/icon.png");
    assert.equal(r.status, 503);
    assert.ok((await t.logs()).some((l) => /render failed Browser: the daily limit/.test(l)));
  } finally {
    browserDown = false;
  }
  assert.equal((await t.req("/icon.png")).status, 200, "made once the browser works again");
  const wrong = await brand({ colors: '{ ink: "black", paper: "#fff", primary: "#2f5d50", accent: "#e8b04a" }' });
  const r = await wrong.req("/");
  assert.equal(r.status, 500);
  assert.match(await r.text(), /colors ink, paper must be like #2f5d50/);
});

done();
