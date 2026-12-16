// What plugs into the start flow (start-flow.ts): "Jan builds your first
// version" (start-build.ts). null: the flow runs without one. What a hook
// returns is optional everywhere: nothing back, or an error, is the same as
// no hook.
//
// offer, gone, agree and start belonged to the questions' pages (/start/new
// and /start/grow), gone since 16 December 2026: no page calls them now, so
// nobody can choose Jan any more (it was off: JAN_BUILDS_PER_DAY 0). The
// steps' hooks (panel, firstMessage, plan) still show a build that waits.
import type { Brand } from "./brand";
import type { Onboarding } from "./onboarding";
import { START_BUILD } from "./start-build";
import type { Lang } from "./strings";
import type { Env } from "./types";

export interface StartUser {
  id: string;
  email: string;
  name: string;
}
export type StartStep = "ai" | "connect" | "done";
export interface StartPlan {
  title: string;
  steps: { title: string; message: string }[];
}
export const PLAN_STEPS = 5;
/** Who builds the first version, under the line about their business: two
 *  buttons instead of one, none chosen for them. Plain texts. start() gets
 *  the choice as `build`. */
export interface StartOffer {
  /** The first button, and what it means, always shown with it */
  yes: string;
  note: string;
  /** The second: their own AI */
  no: string;
}

export interface StartDraftHooks {
  /** Once, after sign-in, when the visitor's answer is stored. Returns at
   *  once: the draft is made in the background. The company's id, if it
   *  made one. */
  start(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: StartUser, answer: Onboarding, o: { lang: Lang; brand: Brand; build?: boolean }): Promise<string | undefined>;
  /** The two buttons the questions' pages had, or null. userId: signed in
   *  already */
  offer?(env: Env, o: { lang: Lang; brand: Brand; userId?: string }): Promise<StartOffer | null>;
  /** Chosen, but not offered (any more): what the page says, or null when
   *  this user's company is being made or built already (a second click) */
  gone(env: Env, o: { lang: Lang; brand: Brand; userId?: string }): Promise<string | null>;
  /** The draft, or how far it is, on a step's page (on /start/ai above
   *  "Which AI do you use?"). Its scripts carry the nonce; its frames
   *  load from frameSrc only. */
  panel(env: Env, userId: string, o: { lang: Lang; brand: Brand; nonce: string; step: StartStep }): Promise<{ html: string; frameSrc?: string[] } | null>;
  /** The first message to send, instead of the flow's own */
  firstMessage(env: Env, userId: string, o: { lang: Lang; brand: Brand }): Promise<string | null>;
  /** The first week's plan on /start/done, next to the draft: plain texts,
   *  each step with a message to copy. At most PLAN_STEPS are shown. */
  plan?(env: Env, userId: string, o: { lang: Lang; brand: Brand }): Promise<StartPlan | null>;
  /** A line (HTML) on the sign-in page of this flow: the emails we send */
  signInNote?(o: { lang: Lang; brand: Brand }): string;
  /** A line (HTML) under the button that gives the answer, with the offer */
  agree(o: { lang: Lang; brand: Brand }): string;
}

export const START_DRAFT: StartDraftHooks | null = START_BUILD;
