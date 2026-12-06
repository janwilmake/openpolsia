// The company AI's switch (research/mcp-only.md, step 8: OpenPolsia moved
// to Claude). Off: no AI runs at all. The company DO's alarm runs no tasks,
// routines, setup tasks or founder emails (app crons, the trash, usage and
// everything else without AI still run); the chat, the admin API's chat
// turns and support tasks answer 410; a founder's email stays in the inbox;
// a new company gets no setup tasks or routines; the owner gets no alerts
// about AI failures (monitor.ts). The founder's own Claude does that work,
// through the MCP. Step 9 deletes the AI code and this file.
//
// Every place that runs the AI asks companyAiEnabled(), so the checks of
// the AI's own code (scripts/*-test.ts) can still turn it on until step 9.

export const COMPANY_AI_ENABLED = false;

let forTests: boolean | null = null;

export function companyAiEnabled(): boolean {
  return forTests ?? COMPANY_AI_ENABLED;
}

/** Tests only: run the AI's code anyway (null: back to COMPANY_AI_ENABLED). */
export function setCompanyAiForTests(on: boolean | null): void {
  forTests = on;
}

export const MOVED_TO_CLAUDE = "OpenPolsia moved to Claude: the company AI is gone. Add OpenPolsia to your own Claude at https://openpolsia.com.";

/** The answer of every endpoint that ran the company AI. */
export function companyAiGone(): Response {
  return Response.json({ error: MOVED_TO_CLAUDE }, { status: 410 });
}
