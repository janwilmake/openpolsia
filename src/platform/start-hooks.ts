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

export interface StartDraftHooks {
  /** Once, after sign-in, when the visitor's answer is stored. Returns at
   *  once: the draft is made in the background. */
  start(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: StartUser, answer: Onboarding, o: { lang: Lang; brand: Brand }): Promise<void>;
  /** The draft on a step's page. Its scripts carry the nonce; its frames
   *  load from frameSrc only. */
  panel(env: Env, userId: string, o: { lang: Lang; brand: Brand; nonce: string; step: StartStep }): Promise<{ html: string; frameSrc?: string[] } | null>;
  /** The first message to send, instead of the flow's own */
  firstMessage(env: Env, userId: string, o: { lang: Lang; brand: Brand }): Promise<string | null>;
  /** A line (HTML) under the button that gives the answer */
  agree(o: { lang: Lang; brand: Brand }): string;
}

export const START_DRAFT: StartDraftHooks | null = startDraftHooks;
