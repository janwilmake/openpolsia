// Where a draft website plugs into the start flow (start-flow.ts). null: the
// flow runs without one. What a hook returns is optional everywhere: nothing
// back, or an error, is the same as no draft.
import type { Brand } from "./brand";
import type { Onboarding } from "./onboarding";
import type { Lang } from "./strings";
import { startDraftHooks } from "./start-draft-panel";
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

export interface StartDraftHooks {
  /** Once, after sign-in, when the visitor's answer is stored. Returns at
   *  once: the draft is made in the background. */
  start(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: StartUser, answer: Onboarding, o: { lang: Lang; brand: Brand }): Promise<void>;
  /** The draft on a step's page. Its scripts carry the nonce; its frames
   *  load from frameSrc only. */
  panel(env: Env, userId: string, o: { lang: Lang; brand: Brand; nonce: string; step: StartStep }): Promise<{ html: string; frameSrc?: string[] } | null>;
  /** The first message to send, instead of the flow's own: fixed text, never
   *  the visitor's words (it goes into a link) */
  firstMessage(env: Env, userId: string, o: { lang: Lang; brand: Brand }): Promise<string | null>;
  /** The first week's plan on /start/done, next to the draft: plain texts,
   *  each step with a message to copy. At most PLAN_STEPS are shown. */
  plan?(env: Env, userId: string, o: { lang: Lang; brand: Brand }): Promise<StartPlan | null>;
  /** A line (HTML) on the sign-in page of this flow: the emails we send */
  signInNote?(o: { lang: Lang; brand: Brand }): string;
  /** A line (HTML) under the button that gives the answer */
  agree(o: { lang: Lang; brand: Brand }): string;
}

export const START_DRAFT: StartDraftHooks | null = startDraftHooks;
