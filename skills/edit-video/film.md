# film.json: the whole edit in one file

make.py reads it, with the clips and their word files next to it. You give times in the clips, in seconds: those of the words are in in.mp4.json (each word with its start and end). The times in the film are worked out.

```json
{
  "size": "vertical",
  "language": "en",
  "line": "wave",
  "sound": "soft",
  "brand": { "name": "Saltmarsh Bakery", "slogan": "Bread worth waking up for.", "address": "saltmarsh.example", "color": "#a8432a", "font": "Gelasio", "logo": "logo.svg" },
  "spelling": { "Marlowe,": "Marlow,", "200": "two hundred" },
  "beats": [
    { "type": "hook", "clip": "in.mp4", "from": 2.4, "to": 4.9, "focus": [0.27, 0.28, 0.46, 0.38] },
    { "type": "title", "text": "A loaf that", "accent": "sings.", "clip": "hands.mp4", "from": 1, "to": 2.8, "mute": true },
    { "type": "clip", "clip": "in.mp4", "parts": [[12.2, 14.0], [14.6, 16.9]], "focus": [0.27, 0.28, 0.46, 0.38], "tag": "24 hours", "spelling": { "sinks": "sings" } },
    { "type": "card", "kicker": "Why it takes a day", "number": "24 h", "title": "Slow dough, loud crust", "clip": "hands.mp4", "from": 4, "to": 7, "mute": true },
    { "type": "clip", "clip": "screen.mp4", "from": 3, "to": 6.8, "crop": [0, 0.04, 1, 0.42], "voice": { "clip": "in.mp4", "from": 17.5, "to": 21.4 }, "mark": [[0.05, 0.12, 0.7, 0.05]], "quote": "Two loaves, Saturday" },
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
| spelling | a word as it was heard -> as it must be, with its punctuation; "" leaves it out of the captions (it is still heard). A name heard as two words: the first becomes the name, the second nothing: `{ "Kestrel": "Kestrelby", "B": "" }`, in that beat when the second is a word of its own elsewhere. For the whole film; the same word meant otherwise in one place: `spelling` in that beat |

## The brand

`color` fills the full-colour screens and tints the hook. Optional: `paper` and `ink` (the quiet screens and the text), `mode` "dark" for a dark brand without a `paper`. Anything unreadable is moved until it reads: give the real colours and don't correct them yourself. `font`: any open font Fontsource has (Google Fonts are), by its name; a paid brand font: the nearest open one. `logo`: svg, png, jpg or webp next to film.json; a one-colour logo is redrawn in the text's colour, one that would drown gets a tile; without a logo the name is set large. Wide empty or white margins are cut off by themselves; a white background stays as a tile, so take the transparent version when there is one.

## The beats

Every beat may have words: from its own clip (`clip`, with `from` and `to`, or `parts`: several pieces after each other), or another piece under it (`voice`: `clip`, `from`, `to`, or `parts`; `voiceAt`: seconds later). `seconds` sets a length; left out, it is as long as its words, its picture and the time to read it.

- **hook**: the words large, lit as they are spoken, over the clip's picture under a veil in the brand's colour; with a `crop` the screen stands whole on the brand's colour, the words by it. Up to 9 words. `text` instead of a voice: words without one. The voice is in a sound file: `clip` for the picture and `voice` for the words. `full`: true, or a clip without a picture: on the full colour.
- **title**: `text` and `accent` (in italics). With a clip over its picture, without one (or with `full`) about 1.5 seconds of full colour, once in a film. The voice says the title itself: its words light up as they are said, without captions. Only some of its words are said: they would stand there twice, so take other words. A long compound may be broken where you put its hyphen.
- **clip**: the picture, large, with captions. Boxes are [x, y, width, height] in parts of the whole picture, 0 to 1.
  - `crop`: the part that is shown, for screens. It is shown whole, on a quiet ground, with the words beside it (wide) or under it. Without it the picture fills its place and loses an edge: right for a person, wrong for a screen. The whole screen of a phone is refused: too small to read. Its shape in pixels: vertical, about as wide as high; square, 3:2 to 2:1; wide, about 4:3. Of a desktop that is half to two thirds of the width: the window's part that matters, without menu bar and tabs, never the whole desktop. Cut between words and rows, not through them.
  - `focus`: a box that stays whole and free of words: a head with its hair, with some room for moving. Or a point [x, y] the camera leans to.
  - `zoom`: a box to move into, at `zoomAt` seconds of the beat; at most 0.8 of the picture's (or the crop's) width and height, else there is nothing to come closer to.
  - `mark`: boxes to highlight, at `markAt`; one box around all lines of a headline. A quote that begins or ends inside a line: a box per line, with more than 0.012 of the crop's height between them, else they become one block that covers other words too. Only on a still picture: they don't scroll along.
  - `fill`: true: a site or app that may fill the picture; its top and foot (in wide: its sides) can fall off, the words stand over it, and the camera stays still. With a `crop`: that piece fills it. Only when that is what you want; else a `crop` alone.
  - `hide`: boxes to cover for good, in the colour next to them; in a chat beat too. A box a little wider than the letters on every side. Only on what stands still during the piece, just beside the box too: `make.py plan` says when it moves, and `final` then makes no film. Look at each one's edges in a still at full size.
  - `speed`: 2 to 8 for scrolling and waiting; it has no sound of its own then. `mute`: true: the picture without its voice.
  - `quote` or `label`: a line in italics, with or without marks, from `sayAt`. A quote is exactly what is on the screen or said then; your own words are a label.
- **chat**: a question by voice and its answer in text, from a recording of a chat. First the words large by their bubble, lit as they are said; then the answer under it, line by line; then `quote` (at most 9 words, exactly from the answer) or `label`. It takes `clip`, `from` and `to` (the question as it is said, at most 12 words: of a longer one the part that asks), `at` (a moment when bubble and answer both stand there, still), `bubble` and `answer` (their boxes; the answer at most 6 lines, without the icons under it), and if you like `mark`, `tag`, `hide`. Measure the boxes: look at that moment large (`sheet x.jpg 42`), each box a little wider than the bubble or the letters; `make.py plan` says when one goes through letters. Waiting for the answer is gone by itself, and the answer stays as long as its lines and the quote take to read (`seconds` only for longer). `{ "type": "chat", "clip": "in.mp4", "from": 34.1, "to": 35.2, "at": 42, "bubble": [0.15, 0.14, 0.81, 0.09], "answer": [0.04, 0.25, 0.92, 0.11], "quote": "Two loaves, Saturday" }`
- **card**: `kicker`, `number`, `title`, `text`; one or two of them are enough. With a `clip` (`mute` it if it talks) the card lies over the picture, below the head in `focus`; with a `crop` it stands beside or under the screen. A card over a person has room for a number and a title, not for `text` too. Without a voice it stays at most 2.6 seconds.
- **end**: logo, name, slogan, address; at least 3.2 seconds.
- `tag` on a clip or card: a short word on its edge (above a screen), gone with the beat; the next beat has the same one: it stays.

The picture is shorter than the voice: it holds its last frame. More than half a second of that looks broken (check.py says so): give it more picture.

## When it looks wrong

| you see | change |
|---|---|
| a word far smaller than the others | it is too long for a line: give it a hyphen in `spelling`, there it may break |
| a phone screen nobody can read | a tighter `crop`, or `zoom` |
| a face against the edge, or words over it | `focus` as a box around the head |
| the voice before or after the mouth | the clip didn't go through `make.py take`, or its words are from before that: both again |
| a hook with small letters | fewer words; the head leaves them little room |
| a long time with only the chord | the next question sooner, or a voice under it (`voice`) |
| a cut that clicks or bites | move `from` or `to` a word; make.py keeps to whole words |
| many beats of one length | cut the weakest sentence, not a bit of each |
| a screen that is small | a `crop` of the right shape (above), a shorter title |
| "The font didn't come" | its name as on fontsource.org, once more; else the nearest open font |
| a card nobody finishes | fewer words; then `seconds` |
| the picture or the strip shows speech, but no words | `words` leaves out a repeated phrase ("show me ... show me"): cut that piece out (`ffmpeg -ss 12 -t 4 -i in.mp4 piece.mp4`), run `words` on it alone and use it as `clip` or `voice` |
| the wrong word lit | the words file: correct its start in in.mp4.json |
| a word cut or lit too late or early | a stutter can start too late, and with drums or hiss under it a word up to 0.7 s early: look at the strip, correct its start |
