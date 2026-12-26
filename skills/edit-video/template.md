# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/aaa895f9f365e42375ee1c9cdd1668dbbf2d2582/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make 60512590692e136d57d283077e3b32eee1ca896b53ac02b5d6e242369ab5c782
get template-plan 617153e8debfd190b2af35c238aadf5a6c389989d0097b18fb2e125696eb52c1
get template-film d3aae06f0145dfe95bad2f77e661054bb1a5de425b1e8d67343dcba6c22d5a0a
get template-parts c6154f2a2c40a5f74ee35e8a0763ba43d4ca3722a95522380fda59badfc9a4a9
get template-check 7ed479865c18e4be729480b739acceac94e3d46b0160901af0196bc12ec997f4
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
