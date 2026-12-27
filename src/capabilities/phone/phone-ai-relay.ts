// One AI phone call: the caller's sound (Twilio's media stream) to OpenAI's
// live voice and back. phone-ai.ts opens it and books what it cost; here only
// the talking. Both sides speak μ-law at 8 kHz, so no sound is converted.
//
// - Nobody is left in silence: a voice that isn't ready in READY_MS, says
//   nothing, or breaks off twice ends the stream, and Twilio goes on with what
//   the app wants then (forwarding, voicemail).
// - The voice can do nothing itself: each tool is a question to the app
//   (o.app), which decides. It never gets a number to call.
// - Near its longest time the voice is told to round off; the stream then
//   ends and the app says what comes next, so it is never cut.
// - Timed: from the caller's last sound to the voice's first (delays), as
//   seen here; the phone network adds its own part.
// Not here: any sound or word kept or logged. The text goes to the app only.
// The app knows nothing of streams, so another route (SIP) can replace this.

export interface Socket {
  send(s: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message" | "close" | "error", fn: (e: any) => void): void;
}

export interface AiTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** What the app asked for (phone-ai.ts parseAnswer checks it) */
export interface AiSettings {
  instructions: string;
  /** Said first, word for word; empty: the voice waits for the other side */
  greeting: string;
  /** The other side speaks first (a call we made): the greeting follows their hello */
  listenFirst: boolean;
  voice: string;
  eagerness: "low" | "medium" | "high";
  backend: string;
  tools: AiTool[];
  /** A call we made: a mailbox's greeting ends it */
  voicemail: boolean;
  /** Told to the voice a minute before the end */
  wrapUp: string;
}

export type Outcome =
  | "app" // the app ended it (a tool's answer)
  | "goodbye" // both done
  | "caller" // the other side hung up
  | "limit" // the longest time
  | "silence"
  | "voicemail"
  | "failed" // the voice didn't start, or broke off
  | "off"; // never opened (phone-ai.ts)

export interface Line {
  at: number; // ms from the start
  who: "caller" | "ai";
  text: string;
}

/** What OpenAI bills */
export interface Used {
  /** Voice, in seconds */
  seconds: number;
  input: number;
  cached: number;
  output: number;
}

export interface Result {
  outcome: Outcome;
  reason: string;
  used: Used;
  lines: Line[];
  /** From the phone's start to the voice being ready (null: never) */
  readyMs: number | null;
  /** Per reply: caller silent to the voice's first sound */
  delays: number[];
}

export interface RelayOptions {
  phone: Socket;
  dial: () => Promise<Socket>;
  model: string;
  backendModel: string;
  settings: AiSettings;
  /** The one call this is for: another one is refused */
  pin: { callSid: string; accountSid: string };
  maxSeconds: number;
  /** A tool's question to the app. close: end the stream once the voice is done speaking */
  app: (name: string, args: unknown) => Promise<{ result: unknown; close?: boolean }>;
  /** Every BEAT_MS: what was used so far */
  beat: (used: Used) => void;
  /** At once when it ends, before OpenAI's last number: the caller goes on */
  ending: (outcome: Outcome, reason: string) => void;
  now?: () => number;
  every?: (ms: number, fn: () => void) => () => void;
}

export const READY_MS = 4_000;
const BEAT_MS = 20_000;
const TICK_MS = 100;
const START_MS = 10_000; // Twilio's "start" after the connection
const GREET_MS = 4_000; // no sound after it could: asked once more, then given up
const ANSWER_MS = 9_000; // the caller spoke and hears nothing: same
const STILL_THERE_MS = 40_000;
const SILENCE_MS = 70_000;
const WRAP_MS = 60_000;
const LINGER_MS = 8_000; // at most this long for a last sentence
const BYE_MS = 5_000;
const VOICEMAIL_WINDOW_MS = 45_000;
const CLOSE_MS = 3_000;
const REDIALS = 2;
const BACKEND_ROUNDS = 40;
const BUFFER_FRAMES = 250; // 5 seconds
const LOUD_FRAMES = 6;
/** OpenAI bills at least this much per started session */
export const MIN_BILLED_SECONDS = 15;

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim();
/** What a mailbox says and a person who picks up doesn't (Screenless,
 *  27 Nov 2026: Twilio-style machine detection hung up on real people) */
const VOICEMAIL = [
  /\bafter the (tone|beep)\b|\bleave (a|your|me a) message\b|\bpress (1|one|2|two|pound|hash|star)\b|\bto (send|replay|re-?record) (your|the) message\b/,
  /\b(i'?m|i am|we'?re|we are) (currently )?(not available|unavailable)\b|\b(can'?t|cannot) (take|come to|answer) (your call|the phone)\b/,
  /\bthe (person|number|subscriber|customer) you (are calling|have (called|dialed|dialled))\b/,
  /\bniet bereikbaar\b|\bspreek (dan |gerust )?(een |uw |je )?(bericht|boodschap) in\b|\bna de (piep|toon)\b/,
  /\bnach dem (signalton|ton|piepton)\b|\bnicht erreichbar\b|\bapr[eè]s le (bip|signal)\b|\bdespu[eé]s de la señal\b|\bbuz[oó]n de voz\b/
];
export const soundsLikeVoicemail = (text: string): boolean => VOICEMAIL.some((r) => r.test(norm(text)));
const BYES = "good ?bye|bye|doei|tot (?:ziens|horens)|auf wiederh[oö]ren|tsch[uü]ss?|au revoir|adi[oó]s|hasta luego";
const BYE = new RegExp(`^(?:${BYES})(?:\\s|$)|\\s(?:${BYES})$`);
/** "Fijne dag", "nog een fijne avond verder", "fijne dag, dag": only as the end of the sentence, since "dag" also begins calls, and not what someone is looking for ("iets voor een fijn weekend") */
const FIJN = /(?:^|\s)(?<!(?:^|\s)(?:voor (?:een|'n)|geen) )fijne? (?:dag|middag|avond|weekend)(?: nog| verder| gewenst| dag| hoor)*$/;
/** Is the last sentence a goodbye? Only a short one that begins or ends with
 *  it and asks nothing. The list is short on purpose: a goodbye it doesn't know
 *  (any other language) only means that the AI ends the call with its tool, or
 *  the silence does. Hanging up on someone who thinks is the mistake to avoid */
export const saysBye = (text: string): boolean => {
  if (/[?？؟;]\s*$/.test(text)) return false;
  const last = norm(text.split(/[.!?…]+\s*(?=\p{L}|$)/u).filter((s) => norm(s)).pop() ?? "");
  const words = last.split(" ").length;
  return /^(?:dag|ciao)(?: dag| hoor| ciao)*$/.test(last) || (words <= 10 && BYE.test(last)) || (words <= 8 && FIJN.test(last));
};

/** Loudness of μ-law sound: the mean of its samples' sizes (0 to 32124) */
export function level(bytes: string): number {
  if (!bytes.length) return 0;
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    const u = ~bytes.charCodeAt(i) & 0x7f;
    sum += (((u & 0x0f) << 3) + 0x84 << (u >> 4)) - 0x84;
  }
  return sum / bytes.length;
}

/** Talk until it ends. Resolves once, after the voice said what it used. */
export function runCall(o: RelayOptions): Promise<Result> {
  return new Call(o).done;
}

class Call {
  done: Promise<Result>;
  private resolve!: (r: Result) => void;
  private now: () => number;
  private stop: () => void;
  private began: number;
  private stream = "";
  private streamAt = 0;
  // The voice now
  private voice: Socket | null = null;
  private live = false;
  private dialAt = 0;
  private liveAt = 0;
  private dials = 0;
  private nowSeconds = 0; // as OpenAI says
  private buffer: string[] = [];
  private readyMs: number | null = null;
  // What was used in sessions before this one
  private used: Used = { seconds: 0, input: 0, cached: 0, output: 0 };
  // Who speaks
  private playsUntil = 0;
  private spokeAt = 0; // the voice's last sound came in
  private loud = 0;
  private floor = 100;
  private loudAt = 0; // the caller's last sound
  private callerNew = false; // the caller was heard since the voice's last reply began
  private heardAt = 0; // the caller's last words
  private eventAt = 0; // anything came from the voice
  private nudgedAt = 0;
  private asked = false; // "are you still there?"
  private askedAt = 0;
  private activeAt = 0; // the last thing said, but for that question
  private wrapped = false;
  private lines: (Line & { last: number })[] = [];
  private delays: number[] = [];
  // Tools
  private rounds = 0;
  private pending = 0;
  private seen = new Set<string>();
  private closeAt = 0;
  private beatAt = 0;
  private over = false;

  constructor(private o: RelayOptions) {
    this.done = new Promise((r) => (this.resolve = r));
    this.now = o.now ?? Date.now;
    this.began = this.beatAt = this.now();
    this.stop = (o.every ?? ((ms, fn) => {
      const t = setInterval(fn, ms);
      return () => clearInterval(t);
    }))(TICK_MS, () => this.tick());
    o.phone.addEventListener("message", (e) => this.fromPhone(e.data));
    o.phone.addEventListener("close", () => this.end("caller", "hung up"));
    o.phone.addEventListener("error", () => this.end("caller", "the phone's connection broke"));
  }

  // ---------- The phone ----------

  private fromPhone(data: unknown): void {
    if (this.over || typeof data !== "string") return;
    let m: any;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m?.event === "start") {
      if (this.stream) return;
      const s = m.start || {};
      if (s.callSid !== this.o.pin.callSid || s.accountSid !== this.o.pin.accountSid) return this.end("failed", "another call");
      if (s.mediaFormat?.encoding !== "audio/x-mulaw" || Number(s.mediaFormat?.sampleRate) !== 8000) return this.end("failed", "another sound format");
      this.stream = String(s.streamSid || m.streamSid || "");
      this.streamAt = this.now();
      this.connect();
    } else if (!this.stream) return;
    else if (m?.event === "media" && typeof m.media?.payload === "string") this.sound(m.media.payload);
    else if (m?.event === "dtmf" && /^[0-9*#]$/.test(m.dtmf?.digit)) this.tell(`The caller pressed the key ${m.dtmf.digit} on their phone.`);
    else if (m?.event === "stop") this.end("caller", "hung up");
  }

  private toPhone(m: Record<string, unknown>): void {
    try {
      this.o.phone.send(JSON.stringify({ ...m, streamSid: this.stream }));
    } catch {
      this.end("caller", "the phone's connection broke");
    }
  }

  private sound(payload: string): void {
    const now = this.now();
    let l = 0;
    try {
      l = level(atob(payload));
    } catch {
      return;
    }
    if (l > Math.max(500, this.floor * 3)) {
      this.loud++;
      if (this.loud >= LOUD_FRAMES) {
        this.loudAt = now;
        this.callerNew = true;
        // They speak through the voice: what still waits at Twilio goes
        if (this.playsUntil > now) {
          this.toPhone({ event: "clear" });
          this.playsUntil = now;
        }
      }
    } else {
      this.loud = 0;
      this.floor = this.floor * 0.98 + l * 0.02;
    }
    if (this.live) this.toVoice({ type: "session.input_audio.append", audio: payload });
    else {
      this.buffer.push(payload);
      if (this.buffer.length > BUFFER_FRAMES) this.buffer.shift();
    }
  }

  // ---------- The voice ----------

  private connect(): void {
    this.dialAt = this.now();
    const mine = ++this.dials;
    this.o.dial().then(
      (ws) => {
        const old = () => this.over || mine !== this.dials;
        if (old()) return shut(ws);
        this.voice = ws;
        ws.addEventListener("message", (e) => !old() && this.fromVoice(e.data));
        ws.addEventListener("close", () => !old() && this.dropped("the voice's connection closed"));
        ws.addEventListener("error", () => !old() && this.dropped("the voice's connection broke"));
        this.toVoice({ type: "session.start", session: this.session() });
      },
      (e) => {
        if (this.over || mine !== this.dials) return;
        // The reason goes to the app and the founder: never the error's own text
        console.log("phone ai: no voice", String((e as Error)?.message || e).slice(0, 200));
        this.dropped("the voice couldn't be reached");
      }
    );
  }

  private session(): Record<string, unknown> {
    const s = this.o.settings;
    const input: unknown[] = [];
    const say = (role: string, text: string) => input.push({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
    if (this.lines.length) {
      // The voice broke off: the next one goes on where it was
      for (const l of this.texts().slice(-60)) say(l.who === "ai" ? "assistant" : "user", l.text.slice(0, 400));
      say("developer", "The connection broke off for a moment. Go on with the call where it was, in the same language, without greeting again.");
    } else if (s.greeting) {
      const words = `exactly these words, without anything before or after them: <say>${s.greeting}</say> Then stop and listen.`;
      say("developer", s.listenFirst ? `You called this person. Wait until they have said something, then say ${words}` : `The caller is on the line. Say now ${words}`);
    }
    return {
      model: this.o.model,
      instructions: s.instructions,
      ...(input.length ? { input } : {}),
      audio: { format: { type: "audio/pcmu", rate: 8000 }, output: { voice: s.voice } },
      speech_eagerness: s.eagerness,
      store: false,
      delegation: s.tools.length
        ? {
            type: "responses",
            responses: {
              model: this.o.backendModel,
              instructions: s.backend,
              // Only the app's own functions: no web search or other tool that runs on our account
              tools: s.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })),
              tool_choice: "auto",
              parallel_tool_calls: false,
              max_output_tokens: 1000,
              reasoning: { effort: "low" }
            }
          }
        : { type: "client" }
    };
  }

  private toVoice(m: Record<string, unknown>): void {
    try {
      this.voice?.send(JSON.stringify(m));
    } catch {
      // (its close event follows)
    }
  }

  /** Something the voice must know or do now */
  private tell(content: string): void {
    if (this.live) this.toVoice({ type: "session.instructions.append", delegation_id: null, content });
  }

  private fromVoice(data: unknown): void {
    let m: any;
    try {
      m = JSON.parse(String(data));
    } catch {
      return;
    }
    const now = (this.eventAt = this.now());
    switch (m?.type) {
      case "session.started":
        if (this.live) return;
        this.live = true;
        this.liveAt = this.spokeAt = this.activeAt = now;
        this.nudgedAt = 0;
        this.nowSeconds = 0;
        this.readyMs ??= now - this.streamAt;
        for (const audio of this.buffer.splice(0)) this.toVoice({ type: "session.input_audio.append", audio });
        return;
      case "session.output_audio.delta": {
        if (typeof m.delta !== "string" || !m.delta || !this.live) return;
        if (this.callerNew) {
          this.callerNew = false;
          if (this.delays.length < 500) this.delays.push(now - this.loudAt);
        }
        this.spokeAt = now;
        this.nudgedAt = 0;
        this.toPhone({ event: "media", media: { payload: m.delta } });
        this.playsUntil = Math.max(now, this.playsUntil) + (m.delta.length * 3) / 4 / 8;
        if (!this.asked) this.activeAt = this.playsUntil;
        return;
      }
      case "session.input_transcript.delta":
        this.heardAt = this.activeAt = now;
        this.asked = false;
        this.write("caller", m.delta, now);
        if (this.o.settings.voicemail && now - this.streamAt < VOICEMAIL_WINDOW_MS && soundsLikeVoicemail(this.lines.filter((l) => l.who === "caller").map((l) => l.text).join(" "))) this.end("voicemail", "a mailbox answered");
        return;
      case "session.output_transcript.delta":
        return this.write("ai", m.delta, now);
      case "session.usage.updated":
        this.nowSeconds = Math.max(this.nowSeconds, Number(m.usage?.seconds) || 0);
        return;
      case "response.event":
        return this.backend(m.event);
      case "error": {
        // Never the text itself: it may repeat what was sent
        const code = String(m.error?.code || "unknown").replace(/[^\w.-]/g, "").slice(0, 60);
        console.log("phone ai: the voice says", code);
        if (!this.live) this.dropped(`the voice refused: ${code}`);
        return;
      }
      case "session.closed":
        this.nowSeconds = Math.max(this.nowSeconds, Number(m.usage?.seconds) || 0);
        return this.dropped(m.reason === "content" ? "the voice's safety filter ended it" : "the voice ended it", m.reason === "content");
    }
  }

  /** This session is over: its seconds counted. OpenAI's own number, or the clock's when it is higher (it wasn't said yet) */
  private bank(final = false): void {
    if (this.live) this.used.seconds += Math.max(MIN_BILLED_SECONDS, this.nowSeconds, final ? 0 : (this.now() - this.liveAt) / 1000);
    this.live = false;
    this.nowSeconds = 0;
  }

  private dropped(why: string, giveUp = false): void {
    const was = this.live;
    this.bank();
    shut(this.voice);
    this.voice = null;
    this.pending = 0;
    // One that never started isn't tried again: the caller waited long enough
    if (giveUp || !was || this.dials > REDIALS || this.closeAt) return this.end(this.closeAt ? "app" : "failed", why);
    console.log("phone ai: the voice broke off, once more");
    this.connect();
  }

  private write(who: Line["who"], delta: unknown, now: number): void {
    if (typeof delta !== "string" || !delta) return;
    const last = this.lastOf(who);
    if (last && now - last.last < 1200 && last.text.length < 2000) {
      last.text += delta;
      last.last = now;
    } else if (this.lines.length < 3000) this.lines.push({ at: now - this.streamAt, who, text: delta, last: now });
  }

  private lastOf(who: Line["who"]) {
    for (let i = this.lines.length - 1; i >= 0; i--) if (this.lines[i].who === who) return this.lines[i];
  }

  private texts(): Line[] {
    return this.lines.map((l) => ({ at: l.at, who: l.who, text: l.text.replace(/\s+/g, " ").trim() })).filter((l) => l.text);
  }

  // ---------- What it may do ----------

  private backend(e: any): void {
    if (e?.type === "response.completed" || e?.type === "response.incomplete" || e?.type === "response.failed") {
      const u = e.response?.usage;
      const id = String(e.response?.id || "");
      if (!u || this.seen.has(id)) return;
      if (id) this.seen.add(id);
      this.used.input += Number(u.input_tokens) || 0;
      this.used.cached += Number(u.input_tokens_details?.cached_tokens) || 0;
      this.used.output += Number(u.output_tokens) || 0;
    } else if (e?.type === "response.output_item.done" && e.item?.type === "function_call" && typeof e.item.call_id === "string") void this.tool(e.item);
  }

  private async tool(item: { call_id: string; name?: string; arguments?: string }): Promise<void> {
    const voice = this.voice;
    this.pending++;
    let answer: { result: unknown; close?: boolean };
    try {
      if (++this.rounds > BACKEND_ROUNDS) answer = { result: { error: "Not possible any more in this call." } };
      else if (!this.o.settings.tools.some((t) => t.name === item.name)) answer = { result: { error: "No such tool." } };
      else answer = await this.o.app(item.name!, JSON.parse(item.arguments || "{}"));
    } catch {
      answer = { result: { error: "That didn't work just now. Say so, and offer something else." } };
    }
    if (this.over || voice !== this.voice) return;
    this.pending = Math.max(0, this.pending - 1);
    this.toVoice({ type: "response.item.create", item: { type: "function_call_output", call_id: item.call_id, output: JSON.stringify(answer.result ?? null).slice(0, 8000) } });
    // (past the most rounds the tools' model isn't asked again: it would go on and on)
    if (!this.pending && this.rounds <= BACKEND_ROUNDS) this.toVoice({ type: "response.create" });
    if (answer.close && !this.closeAt) this.closeAt = this.now();
  }

  // ---------- The clock ----------

  private tick(): void {
    if (this.over) return;
    const now = this.now();
    if (!this.stream) {
      if (now - this.began > START_MS) this.end("failed", "Twilio didn't start the sound");
      return;
    }
    if (!this.live) {
      if (now - this.dialAt > READY_MS) this.end("failed", "the voice wasn't ready in time");
      return;
    }
    if (now - this.beatAt >= BEAT_MS) {
      this.beatAt = now;
      this.o.beat(this.soFar());
    }
    const speaking = this.playsUntil > now;
    const quiet = Math.min(now - this.playsUntil, now - this.spokeAt);
    // The app ends it: after the voice's last words, which come after its answer
    if (this.closeAt) {
      const since = now - this.closeAt;
      if (since > LINGER_MS * 2 || (!speaking && since > 2500 && this.spokeAt > this.closeAt && quiet > 700) || (!speaking && since > LINGER_MS)) this.end("app", "done");
      return;
    }
    const left = this.o.maxSeconds * 1000 - (now - this.streamAt);
    if (left <= 0 && (!speaking || left < -LINGER_MS)) return this.end("limit", "the longest time");
    if (left < WRAP_MS && !this.wrapped && this.o.maxSeconds * 1000 > WRAP_MS * 1.5) {
      this.wrapped = true;
      this.tell(this.o.settings.wrapUp);
    }
    if (speaking || this.pending) return;
    const lastAi = this.lastOf("ai");
    // Both said it, and the caller made no sound since the AI's last words came in
    const lastCaller = this.lastOf("caller");
    if (lastAi && lastCaller && this.heardAt <= this.spokeAt && this.loudAt <= this.spokeAt && quiet > BYE_MS && saysBye(lastAi.text) && saysBye(lastCaller.text)) return this.end("goodbye", "both done");
    if (!lastAi && this.spokeAt === this.liveAt && this.o.settings.greeting) {
      // Not a word yet: asked once more, then given up
      const patience = this.o.settings.listenFirst ? GREET_MS * 1.5 : GREET_MS;
      if (now - (this.nudgedAt || this.liveAt) <= patience) return;
      if (this.nudgedAt) return this.end("failed", "the voice said nothing");
      this.nudgedAt = now;
      return this.tell(`Read the following exactly, without an introduction or explanation: <say>${this.o.settings.greeting}</say>`);
    }
    const spoke = Math.max(this.heardAt, this.loudAt);
    if (spoke > this.spokeAt && now - spoke > ANSWER_MS && !this.nudgedAt) {
      this.nudgedAt = now;
      this.tell("If the caller waits for an answer, give it now; if you didn't understand them, say so and ask again. If they asked you to wait, stay silent.");
    } else if (this.nudgedAt && this.loudAt > this.nudgedAt && this.eventAt < this.nudgedAt && now - this.nudgedAt > ANSWER_MS) return this.end("failed", "the voice stopped answering");
    if (this.asked && this.spokeAt < this.askedAt && now - this.askedAt > ANSWER_MS) return this.end("failed", "the voice stopped answering");
    if (now - this.activeAt > SILENCE_MS) return this.end("silence", "nobody spoke");
    if (now - this.activeAt > STILL_THERE_MS && !this.asked) {
      this.asked = true;
      this.askedAt = now;
      this.tell("It has been quiet for a while. Ask in a few words whether they are still there.");
    }
  }

  private soFar(): Used {
    return { ...this.used, seconds: this.used.seconds + (this.live ? Math.max(MIN_BILLED_SECONDS, this.nowSeconds, (this.now() - this.liveAt) / 1000) : 0) };
  }

  private end(outcome: Outcome, reason: string): void {
    if (this.over) return;
    this.over = true;
    this.stop();
    this.o.ending(outcome, reason);
    const finish = (final: boolean) => {
      this.bank(final);
      shut(this.voice);
      this.voice = null;
      this.resolve({ outcome, reason, used: this.used, lines: this.texts(), readyMs: this.readyMs, delays: this.delays });
    };
    const voice = this.voice;
    if (!voice || !this.live) return finish(false);
    // OpenAI's last word on what it bills; the caller doesn't wait for it (phone-ai.ts closes the phone first)
    let done = false;
    const once = (final: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      finish(final);
    };
    const timer = setTimeout(() => once(false), CLOSE_MS);
    voice.addEventListener("message", (e) => {
      try {
        const m = JSON.parse(String(e.data));
        if (m?.type === "response.event") this.backend(m.event);
        if (m?.type !== "session.closed") return;
        this.nowSeconds = Math.max(this.nowSeconds, Number(m.usage?.seconds) || 0);
        once(this.nowSeconds > 0);
      } catch {
        // not for us
      }
    });
    voice.addEventListener("close", () => once(false));
    this.toVoice({ type: "session.close" });
  }
}

function shut(ws: Socket | null): void {
  try {
    ws?.close(1000, "done");
  } catch {
    // closed already
  }
}
