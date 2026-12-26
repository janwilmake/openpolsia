# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/af32b27d0b5e29fe590458c79d25db6d857659bf/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make a58a7348ed9714865577bc19e795704ffbfb89f543ee926405cb053b63a37820
get template-plan c235acdb85273f24a4e64fbd9d802682fb15e2c74db99a1a7d24a0a6244acb5f
get template-film eea8b1c775a1185fd61c9cabd75a63e709dc0fbddc04b232034309bed51677f1
get template-parts 6aaefac105aae6316363cdf9cd11cc6916474607dce05951924169c92ab8f447
get template-check a22b6d7bd0707f7a6346946add3f3ceae6d14f1d57d99843c8d44f8bbea1598a
get template-edges bff4af5a0c972ea871025983f59efbeaa30bc39346dcaac6a3af929f03ee6651
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py edges.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
