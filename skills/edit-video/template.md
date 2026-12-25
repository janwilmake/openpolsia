# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, the address of this version in git, its sha256: the code is this version, or it isn't used
get() {
  for from in "https://raw.githubusercontent.com/janwilmake/openpolsia/main/skills/edit-video/$1.md" "https://api.github.com/repos/janwilmake/openpolsia/git/blobs/$2"; do
    curl -fsSL -H "Accept: application/vnd.github.raw" -o "$1.md" "$from" && echo "$3  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  done
  echo "$1.md of this version didn't come"; exit 1
}
get template-make bc73d3ed9e16b4f2d398eb44235bcdaae7409fa9 4eae1624e163d8a4d5d86a105e6a9f06a9dee4cca70dd5923c45948bc29e8935
get template-plan c7a024cb018476e5f644f733ce9765623bc0d921 4c6d57e0e4c91d1aa8b36b2e7dbf2a4f21e009847dccbaf67cfeeec28f057ad3
get template-film d38e225261a3b53a886994f6e645036ae9c06dee 5c8d18f9e48a14270fdf02ec7ac6651059cffb90dec305b1c066fa77cd76888f
get template-parts f50d0d0ca037e269582b17fc5036a1a61f1e52bf 7ab9b7f5b95639b6f6fb31f298565471e77fff9791e4d355afe7d3046c5a0eec
get template-check 01a983b99cc1baef935f277268fdbaa73c191d10 108a1980a3007e20bcb1d0a6be4888ff6646f73211713ddd7664a931ee17201d
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
