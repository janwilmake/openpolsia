// What plugs into the start flow (start-flow.ts): "Jan builds your first
// version" (start-build.ts). null: the flow runs without one. What a hook
// returns is optional everywhere: nothing back, or an error, is the same as
// no hook.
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
/** A box under the line about their business: plain texts. The visitor's
 *  tick goes to start() as `build`, only when the box was on their page. */
export interface StartBox {
  label: string;
  /** What ticking it means, always shown with it */
  note: string;
  ticked: boolean;
}

export interface StartDraftHooks {
  /** Once, after sign-in, when the visitor's answer is stored. Returns at
   *  once: the draft is made in the background. */
  start(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: StartUser, answer: Onboarding, o: { lang: Lang; brand: Brand; build?: boolean }): Promise<void>;
  /** The box on /start/new and /start/grow, or null. userId: signed in already */
  box?(env: Env, o: { lang: Lang; brand: Brand; userId?: string }): Promise<StartBox | null>;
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
  /** A line (HTML) under the button that gives the answer, next to the box */
  agree(o: { lang: Lang; brand: Brand }): string;
}

export const START_DRAFT: StartDraftHooks | null = START_BUILD;
