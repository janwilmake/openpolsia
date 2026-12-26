# The template: put it on the computer

One script gets the template from OpenPolsia's public repo into /work/film:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
# name, sha256: the code of this version, at its own commit, or nothing
get() {
  curl -fsSL --retry 3 -o "$1.md" "https://raw.githubusercontent.com/janwilmake/openpolsia/f534e60bed358ec7d1efb2800b25ff677f459231/skills/edit-video/$1.md" && echo "$2  $1.md" | sha256sum -c --status - && cat "$1.md" >> all.md && return
  echo "$1.md of this version didn't come"; exit 1
}
get template-make 3ea3cb2333c199896132396af1e3737f9998dc3a19e00da77af5a5c664d7d78d
get template-plan 909dab142f63380b26ad98ea28bc51bd28ee873ac13ae0fef40ec2b87af6aa5d
get template-film 49cf8d9c5b86e39e4db2b8df2e3e435a699cf1198aaa0966263f48d540cb49ca
get template-parts 246c73c64fbfc7f7ccd7dff9d61e8957ae05d38f477d3b98e863061f2d69c8bd
get template-check 35f7c4746adc0bbed73e871ddf6bcb1e2e4012fad8eea6931b7193f5c5c7bfdf
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls make.py plan.py brand.py check.py index.html parts.js film.js draw.js
```

A file didn't come: read it with `readSkill` (the names after get, with .md) and write each block under a "## film/..." heading to that file yourself, unchanged. Never take another version of the code, and don't change the numbers.

How it works: plan.py works out the times; make.py cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; the computer's own `hyperframes` turns that page into the video. The fonts are open ones from Fontsource, as they were on one fixed day; a font that doesn't come stops it, never another one in its place; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.
