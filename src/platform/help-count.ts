// "Still stuck?" on /help (pages/help.ts): which stop, which AI. Signed out
// only a count per day (start_count, step "stuck": no visitor, no address);
// signed in also on the founder (funnel_event, kind "stuck"), so we can help.
import { brandOfHost } from "./brand";
import { reserveDailyLimit } from "./caps";
import type { Auth } from "./auth";
import { HELP_AIS, HELP_STOPS, HELP_STUCK_PATH } from "./pages/help";
import { recordFunnel } from "./paywall";
import { countStart } from "./start-flow";
import type { Env } from "./types";

/** At most this many a day are counted */
const PER_DAY = 2000;

/** POST /api/help/stuck (same origin only, worker.ts isCrossSiteWrite), or
 *  null for another path. Only our own stops and AIs are kept. */
export async function handleHelpStuck(request: Request, env: Pick<Env, "DB">, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  if (url.pathname !== HELP_STUCK_PATH) return null;
  const answer = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return answer(405);
  const form = new URLSearchParams((await request.text().catch(() => "")).slice(0, 200));
  const stop = HELP_STOPS.find((s) => s.id === form.get("stop"))?.id;
  const ai = form.get("ai") || "";
  if (!stop || !Object.hasOwn(HELP_AIS, ai)) return answer(400);
  const detail = `${stop}:${ai}`;
  ctx.waitUntil(
    (async () => {
      if (!(await reserveDailyLimit(env.DB, "help_stuck", PER_DAY))) return;
      await countStart(env.DB, "stuck", { detail, brand: brandOfHost(url.hostname) });
      const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
      if (session) await recordFunnel(env.DB, session.user.id, "stuck", { feature: detail });
    })().catch((e) => console.error("help stop not counted", String(e).slice(0, 120)))
  );
  return answer(204);
}
