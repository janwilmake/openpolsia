// How a picture or a video on the computer looks, as one JPEG: the picture,
// or frames spread over the video, each with its time in it. ffmpeg only,
// within one short call (computer-work.ts peek).
import { shq } from "./computer-rules";

const FRAMES = 9;
const COLUMNS = 3;
const GAP = 6;
/** No side over 1900 pixels: a chat shows no larger picture */
const WIDTH = 1200;
const CELL = { w: Math.floor((WIDTH - (COLUMNS - 1) * GAP) / COLUMNS / 2) * 2, h: 628 };

/** (never larger than it is; a tall one by its height) */
const fit = (w: number, h: number) => `scale=w='min(iw,${w})':h='min(ih,${h})':force_original_aspect_ratio=decrease:force_divisible_by=2`;

export const lookCommand = (path: string): string => `f=${shq(path)}
[ -f "$f" ] || { echo "There is no file $f" >&2; exit 1; }
d=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f" 2>/dev/null)
v=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$f" 2>/dev/null)
[ -n "$v" ] || { echo "There is no picture in $f" >&2; exit 1; }
case "$d" in ''|N/A|0.0*) exec ffmpeg -nostdin -v error -i "$f" -frames:v 1 -vf "${fit(WIDTH, 1400)}" -q:v 4 -f mjpeg -;; esac
t=$(mktemp -d); trap 'find "$t" -delete' EXIT
for i in $(seq 1 ${FRAMES}); do
  s=$(awk -v d="$d" -v i="$i" 'BEGIN { printf "%.2f", d * (i - 0.5) / ${FRAMES} }')
  awk -v s="$s" 'BEGIN { printf "%d:%05.2f", int(s / 60), s - 60 * int(s / 60) }' > "$t/$i.txt"
  ffmpeg -nostdin -v error -ss "$s" -i "$f" -frames:v 1 -vf "${fit(CELL.w, CELL.h)},drawtext=textfile=$t/$i.txt:expansion=none:x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=5" -q:v 3 "$t/$i.jpg" &
  [ $((i % 4)) -eq 0 ] && wait
done; wait
ls "$t"/*.jpg >/dev/null 2>&1 || { echo "No frame could be read from $f" >&2; exit 1; }
ffmpeg -nostdin -v error -i "$t/%d.jpg" -frames:v 1 -vf "tile=${COLUMNS}x${Math.ceil(FRAMES / COLUMNS)}:padding=${GAP}:color=gray" -q:v 4 -f mjpeg -`;
