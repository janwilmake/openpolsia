# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/cdce09eb89679f2f84fe4a5bcf96241b1d812341/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make 897c57ed47f999948ec8be0b708f730bac52877acac6724ac4c8dc74d69421b5
get template-plan b01c08b5a015e18d34893bc731b245afa15d35ea24ad87daf201d566ecc8b02a
get template-film d3aae06f0145dfe95bad2f77e661054bb1a5de425b1e8d67343dcba6c22d5a0a
get template-parts c6154f2a2c40a5f74ee35e8a0763ba43d4ca3722a95522380fda59badfc9a4a9
get template-check 27bb4178ceec83c8c4a0f688cc69e3321ad7fd2942db830e67b8ac08932439e6
get template-edges 27cfe50199a5722ae57bec8a020de8d01dffc99ac79481885b20c79491e4edaf
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py edges.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
