// How a picture or a video on the computer looks, as one JPEG (tools/look.txt),
// within one short call (computer-work.ts peek).
import { shq } from "./computer-rules";
import script from "./tools/look.txt";

/** Moments of a video, or a piece of it as a film strip; {}: nine frames over all of it */
export type LookAt = { at?: number[] } | { from: number; to: number };
export const LOOK_FRAMES = 24;
/** The most seconds of a piece: its sound is read whole, within one short call */
export const LOOK_PIECE = 300;

/** Seconds from "12.5", "1:02" or "0:01:02.5" */
function seconds(t: string): number | null {
  const m = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(t.trim());
  return m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3]) : null;
}
/** "1.5, 0:12" or "0:10-0:20"; null: neither */
export function lookAt(raw: string): LookAt | null {
  const range = raw.split("-").map(seconds);
  if (range.length === 2) {
    const [from, to] = range;
    return from !== null && to !== null && to > from && to - from <= LOOK_PIECE ? { from, to } : null;
  }
  const at = raw.split(",").map(seconds);
  return at.length <= LOOK_FRAMES && at.every((t) => t !== null) ? { at: at as number[] } : null;
}

export const lookCommand = (path: string, what: LookAt = {}): string => `python3 -c ${shq(script)} ${shq(path)} ${shq(JSON.stringify(what))}`;
