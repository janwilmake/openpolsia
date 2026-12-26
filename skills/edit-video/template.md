# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/f7de8960e89f87e2b2eec791897561d0eccd01c0/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make 897c57ed47f999948ec8be0b708f730bac52877acac6724ac4c8dc74d69421b5
get template-plan bdb42f77bb4bae312f00610ba37c519e055092becda665b93a5e9f84115af5cf
get template-film 08ff082721b7e9160d170ac8c1515eb9e88c532363f29f12c4a693ed01450640
get template-parts ca9e68ac0696a36c36b70a2794ded19ddbfa8c10962f567a9fde80518a9d3e9e
get template-check c3a300aeb4ceb7df8782e135701b544dbe74793becf65befc2db51f904a0be28
get template-edges 14c6a7df7cb5ceffe01a85751d47138dff458cf4b278daca818f283ee474d147
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py edges.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
