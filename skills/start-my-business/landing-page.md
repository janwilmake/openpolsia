# The landing page

A design that fits the business, a starting page, and the visual check before every `promoteApp`.

## Pick a direction

Pick one direction for this business and its buyers (two at most: one leads, the other adds a detail) and tell the founder in one line. Describe it in your own words: never copy another site's design, text, logo or images.

- **Editorial**: writers, coaches, consultants, courses. Serif headlines (Georgia, "Iowan Old Style"), a narrow text column, wide margins, thin rules between sections, one ink-like accent.
- **Bold product**: apps, gadgets, something new to show. A huge heavy sans headline (system-ui at weight 800), a dark or saturated hero, one bright accent, big step numbers.
- **Warm local service**: trades, food, care, pets, beauty. Warm off-white and one earthy colour, rounded corners, the town and opening hours near the top, the call or book button always in reach on a phone.
- **Minimal SaaS**: B2B tools and services. Neutral greys, one blue or green accent, a split hero with a simple product sketch in HTML and CSS, a three-step row, a short FAQ.
- **Playful maker**: creators, hobby products, events, kids. Two bright colours, bigger type, a tilted card or a wavy SVG divider.

Layout: not one centred column. Vary it: a split hero, a band in the accent colour, a row of three, a text-and-picture row that alternates sides, a full-width sign-up at the end. Each section has a job: who it's for, what they get, how it works, the offer, the sign-up.

Motion: small and quick, CSS only. The hero rises in on load, sections ease in as they scroll into view (where the browser supports it), buttons lift on hover. With `prefers-reduced-motion: reduce`, nothing moves (the template does this).

Fast: one HTML file with inline CSS, no fonts or scripts from other sites, images small (width and height set, loading="lazy" below the first screen).

## The starting page

Copy it to apps/site/index.html. Set the direction in :root (colours, fonts, radius), replace every [bracket] with the business's own words, and add, drop or reorder sections to fit. Next to it apps/site/index.js from signup-form.md: it saves the sign-ups, on every plan.

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>[Name]: [what it is, for whom]</title>
<meta name="description" content="[One sentence: what they get]">
<meta property="og:title" content="[Name]: [what it is, for whom]">
<style>
:root {
  --bg: #fbf8f3; --ink: #1d1a16; --muted: #5f574d; --band: #f1e7da;
  --accent: #b4491f; --on-accent: #fff;
  --font: system-ui, -apple-system, "Segoe UI", sans-serif;
  --display: Georgia, "Iowan Old Style", serif;
  --radius: 14px; --max: 68rem;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.6 var(--font); }
img { max-width: 100%; height: auto; display: block; }
a { color: inherit; }
.wrap { max-width: var(--max); margin: 0 auto; padding: 0 1.25rem; }
header .wrap { display: flex; flex-wrap: wrap; gap: .75rem 1.5rem; align-items: center; justify-content: space-between; padding-block: 1rem; }
nav { display: flex; flex-wrap: wrap; gap: 1.25rem; align-items: center; }
.logo { font: 700 1.25rem var(--display); text-decoration: none; }
.btn { display: inline-block; background: var(--accent); color: var(--on-accent); border: 0; border-radius: var(--radius); padding: .8rem 1.3rem; font: 600 1rem var(--font); text-decoration: none; cursor: pointer; transition: transform .2s, box-shadow .2s; }
.btn:hover { transform: translateY(-2px); box-shadow: 0 8px 20px rgb(0 0 0 / .15); }
h1, h2 { font-family: var(--display); line-height: 1.1; letter-spacing: -.01em; margin: 0 0 1rem; }
h1 { font-size: clamp(2.2rem, 5.5vw, 4rem); }
h2 { font-size: clamp(1.6rem, 3.5vw, 2.4rem); }
.lead { font-size: 1.2rem; color: var(--muted); max-width: 34rem; }
.hero .wrap { display: grid; gap: 2.5rem; grid-template-columns: 1.2fr 1fr; align-items: center; padding-block: clamp(3rem, 8vw, 6rem); }
.art { aspect-ratio: 4 / 3; border-radius: calc(var(--radius) * 2); background: radial-gradient(circle at 30% 30%, var(--accent), transparent 60%), var(--band); }
section:not(.hero) .wrap { padding-block: clamp(2.5rem, 6vw, 4.5rem); }
.band { background: var(--band); }
.steps { display: grid; gap: 1.5rem; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); list-style: none; padding: 0; margin: 0; counter-reset: s; }
.steps li::before { counter-increment: s; content: counter(s); display: block; font: 700 2.5rem var(--display); color: var(--accent); }
form { display: flex; flex-wrap: wrap; gap: .6rem; max-width: 30rem; }
input { flex: 1 1 14rem; padding: .8rem 1rem; border: 1px solid rgb(0 0 0 / .25); border-radius: var(--radius); font: inherit; background: #fff; color: #111; }
footer { color: var(--muted); font-size: .9rem; padding-block: 2rem; }
@media (max-width: 760px) { .hero .wrap { grid-template-columns: 1fr; } .hide-sm { display: none; } }
@media (prefers-reduced-motion: no-preference) {
  .hero .wrap > * { animation: rise .45s ease-out both; }
  .hero .wrap > :nth-child(2) { animation-delay: .1s; }
  @supports (animation-timeline: view()) {
    section:not(.hero) .wrap { animation: drift linear both; animation-timeline: view(); animation-range: entry 0% entry 80%; }
  }
}
@keyframes rise { from { opacity: 0; transform: translateY(16px); } }
@keyframes drift { from { opacity: .2; transform: translateY(2rem); } }
</style>
</head>
<body>
<header><div class="wrap">
  <a class="logo" href="/">[Name]</a>
  <nav><a class="hide-sm" href="#how">How it works</a><a class="btn" href="#join">[Get early access]</a></nav>
</div></header>
<main>
<section class="hero"><div class="wrap">
  <div>
    <h1>[The outcome the buyer wants, in their words]</h1>
    <p class="lead">[Who it's for and what they get, in one or two sentences.]</p>
    <a class="btn" href="#join">[Get early access]</a>
  </div>
  <div class="art" role="img" aria-label="[What the picture stands for]"></div>
</div></section>
<section id="how" class="band"><div class="wrap">
  <h2>How it works</h2>
  <ol class="steps">
    <li><b>[Step one]</b><br>[One line.]</li>
    <li><b>[Step two]</b><br>[One line.]</li>
    <li><b>[Step three]</b><br>[One line.]</li>
  </ol>
</div></section>
<section id="join"><div class="wrap">
  <h2>[The offer, plainly]</h2>
  <p class="lead">[What happens after they sign up.]</p>
  <form method="post" action="/signup">
    <input type="email" name="email" required placeholder="you@example.com" aria-label="Email">
    <input type="text" name="_gotcha" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
    <button class="btn" type="submit">[Get early access]</button>
  </form>
</div></section>
</main>
<footer><div class="wrap">[Name] · <a href="mailto:[company address]">[company address]</a></div></footer>
</body>
</html>
```

The .art block is a CSS shape: swap it for the founder's own picture (an img with width, height and alt), or an HTML sketch of the product.

## The visual check

Before every `promoteApp` of a page people look at, after `deployApp` and `testApp`:

1. `screenshotPage` app "site" (the preview) with device "desktop", then device "phone" (once with fullPage true, to see the whole page).
2. Look at each picture and check:
   - The headline and the main button are readable in the first screen.
   - Nothing runs off the side, overlaps or is cut off; no sideways scrolling on the phone.
   - Enough contrast: text on the background, on the accent band and on the buttons.
   - Images load (no broken icon or empty box) and aren't stretched.
   - The sign-up form or the main button is visible and looks clickable.
   - The navigation fits on the phone (wraps neatly or hides extras; no menu that needs a script that isn't there).
   - No leftover placeholder: no lorem ipsum, no [bracket] from the template, no "Your headline here" (a marked "[Add a real customer review]" is the one allowed kind).
3. Fix what fails, `deployApp` again, and screenshot again. At most 3 rounds.
4. Only then `promoteApp`. Still wrong after 3 rounds: tell the founder what, and ask before you promote.
