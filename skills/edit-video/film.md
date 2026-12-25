# film.json: the whole edit in one file

make.py reads it, with the clips and their word files (in.mp4 and in.mp4.json) next to it. You give times in the clips; the times in the film are worked out.

```json
{
  "size": "vertical",
  "language": "en",
  "line": "wave",
  "sound": "soft",
  "brand": { "name": "Saltmarsh Bakery", "slogan": "Bread worth waking up for.", "address": "saltmarsh.example", "color": "#a8432a", "font": "Gelasio", "logo": "logo.svg" },
  "spelling": { "Marlowe,": "Marlow,", "200": "two hundred" },
  "beats": [
    { "type": "hook", "clip": "in.mp4", "from": 2.4, "to": 4.9 },
    { "type": "title", "text": "A loaf that", "accent": "sings.", "clip": "in.mp4", "from": 5.7, "to": 8.4 },
    { "type": "clip", "clip": "in.mp4", "parts": [[12.2, 14.0], [14.6, 16.9]], "focus": [0.5, 0.45], "tag": "24 hours" },
    { "type": "card", "kicker": "Why it takes a day", "number": "24 h", "title": "Slow dough, loud crust", "text": "Nothing is added. It only gets time." },
    { "type": "clip", "clip": "screen.mp4", "from": 3, "to": 6, "crop": [0, 0.04, 1, 0.5], "voice": { "clip": "in.mp4", "from": 17.5, "to": 21.4 }, "mark": [[0.05, 0.12, 0.7, 0.05]], "quote": "Two loaves, Saturday" },
    { "type": "end" }
  ]
}
```

## The film

| field | what |
|---|---|
| size | vertical (1080x1920, the default), square (1080x1080), wide (1920x1080) |
| fps | 30; 60 only for a screen recording with fast scrolling (twice the time to make) |
| language | en, nl, de, pt...: the quotation marks |
| line | the motif: wave (calm, water, food), steps (progress, building), peaks (outdoors, growth), pulse (health, sound, tech), straight (sober) |
| sound | soft or none |
| spelling | a word as it was heard -> as it must be, with its punctuation; "" leaves it out of the captions |

## The brand

`color` fills the full-colour screens. Optional: `paper` and `ink` (the quiet screens and the text), `mode` "dark" for a dark brand without a `paper`. Anything unreadable is moved until it reads: give the real colours and don't correct them yourself. `font`: any open font Fontsource has (Google Fonts are), by its name; a paid brand font: the nearest open one. `logo`: svg, png, jpg or webp next to film.json; a one-colour logo is redrawn in the text's colour, one that would drown gets a tile; without a logo the name is set large.

## The beats

Every beat may have words: from its own clip (`clip`, with `from` and `to`, or `parts`: several pieces after each other), or another piece under it (`voice`: `clip`, `from`, `to`, or `parts`; `voiceAt`: seconds later). `seconds` sets a length; left out, it is as long as its words, its picture and the time to read it.

- **hook**: full colour, the words large, lit as they are spoken. Up to 9 words. `text` instead of a clip: words without a voice.
- **title**: `text` and `accent` (in italics). A long compound may be broken where you put its hyphen.
- **clip**: the picture in a card with captions. Boxes are [x, y, width, height] in parts of the whole picture, 0 to 1.
  - `crop`: the part that is shown; for a screen a piece about as wide as it is high.
  - `focus`: [x, y], where the camera leans to: the eyes, or the button.
  - `zoom`: a box to move into, at `zoomAt` seconds of the beat.
  - `mark`: boxes to highlight, at `markAt`. Only on a still picture: they don't scroll along.
  - `hide`: boxes to cover for good. Only on what stands still.
  - `speed`: 2 to 8 for scrolling and waiting; it has no sound of its own then. `mute`: true: the picture without its voice.
  - `quote` or `label`: a line in italics, with or without marks, from `sayAt`.
- **card**: `kicker`, `number`, `title`, `text`; one or two of them are enough.
- **end**: logo, name, slogan, address.
- `tag` on a clip or card: a short word that stays on the line above.

The picture is shorter than the voice: it holds its last frame. More than half a second of that looks broken: give it more picture.

## When it looks wrong

| you see | change |
|---|---|
| a caption far smaller than the others | a very long word: spell it with a hyphen in `spelling`, or say it on a card |
| a phone screen nobody can read | a tighter `crop`, or `zoom` |
| a face against the edge | `focus` on the eyes |
| a cut that clicks or bites | move `from` or `to` a word; make.py keeps to whole words |
| many beats of one length | cut the weakest sentence, not a bit of each |
| a card nobody finishes | fewer words; then `seconds` |
| the wrong word lit | the words file: correct its start in in.mp4.json |
