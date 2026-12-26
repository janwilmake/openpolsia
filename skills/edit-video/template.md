# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/eb02846e0b5dbc7a4499455e44ec50db7fc6a9f6/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make bca44c1fb427bf3e47aadd3e3eb1231246b53c4acf3023bbdcb7c776df15f88c
get template-plan c235acdb85273f24a4e64fbd9d802682fb15e2c74db99a1a7d24a0a6244acb5f
get template-film eea8b1c775a1185fd61c9cabd75a63e709dc0fbddc04b232034309bed51677f1
get template-parts b5f739bb3758c4d20dccd76c2e6a99abc0bfb9fa68b3964b54f40076bb0731b6
get template-check 133c44bb20e42f5e057733de225232aff9784c8db1b0fff3147c848193073bde
get template-edges 366aae54dae7ba0b4e5015b00c58d73bc3ecabceffd76dc950796c57437d0046
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py edges.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
