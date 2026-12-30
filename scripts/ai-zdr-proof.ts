// Not a check: does Cloudflare read the ZDR gateway's "zdr" setting for the
// models we call (research/ai-zdr.md)? Real calls, on that gateway alone, before the
// secret AI_GATEWAY_ZDR_ID is set: a model that offers zero data retention and
// one that doesn't, with zdr on, off and on again, on our three endpoints.
//   AI_GATEWAY_ZDR_ID=... AI_GATEWAY_ACCOUNT_ID=... AI_GATEWAY_TOKEN=... node scripts/check.mjs ai-zdr-proof
// says what it would do and cost; with OP_ZDR_PROOF=go it does it. Takes a
// person at the gateway's settings, who turns zdr off and on when asked: our
// token can't (AI Gateway Run and Read). It changes no setting itself.
// It shows that the setting is read, not that a maker keeps nothing: only
// Cloudflare's written answer says that. No token or account id is printed.
import type { GatewayConfig } from "../src/capabilities/hosting/app-ai-gateway";
import { keptBy, zdrGatewayConfig } from "../src/capabilities/hosting/app-ai-zdr";

type Path = "run" | "v1/messages" | "v1/chat/completions";
interface Pair {
  path: Path;
  /** Offers ZDR, and doesn't */
  models: [string, string];
  stream: boolean;
  body: object;
  /** At most, in USD, for the two together (the image: assumed, $0.05 each) */
  usd: number;
}
const say = [{ role: "user", content: "Say hello in one word." }];
const claude = { max_tokens: 200, messages: say };
const CLAUDE: Pair["models"] = ["anthropic/claude-haiku-5.5", "anthropic/claude-opus-5.6"];
const both = (p: Omit<Pair, "stream">): Pair[] => [false, true].map((stream) => ({ ...p, stream }));
/** Chat completions with Gemini: Claude's pages name only the Messages format */
export const PAIRS: Pair[] = [
  ...both({ path: "v1/messages", models: CLAUDE, body: claude, usd: 0.0042 }),
  ...both({ path: "v1/chat/completions", models: ["google/gemini-3.5-flash-lite", "google/gemini-helium"], body: { max_tokens: 1000, messages: say }, usd: 0.0101 }),
  ...both({ path: "run", models: CLAUDE, body: claude, usd: 0.0042 }),
  { path: "run", models: ["openai/gpt-image-2", "openai/gpt-image-2.6-flare"], stream: false, body: { prompt: "A plain red circle on white", quality: "low" }, usd: 0.1 }
];
const ROUNDS = [true, false, true];
/** No run sends more than this: there is one place that sends, and it counts */
export const MOST_CALLS = PAIRS.length * 2 * ROUNDS.length;
/** With the 5% on credits */
export const MOST_USD = PAIRS.reduce((n, p) => n + p.usd, 0) * ROUNDS.length * 1.05;

/** answered; refused: a no to this call; unclear: a no that says nothing about ZDR (token, credits, limits, outage) */
type Got = { kind: "answered" | "refused" | "unclear"; note: string };

/** What came back, with the error's code: a stream can fail after its 200 */
function read(status: number, text: string, stream: boolean, hide: (s: string) => string): Got {
  const events = stream && /^(event|data):/m.test(text);
  const parts = events ? [...text.matchAll(/^data: ?(\{.*)$/gm)].map((m) => m[1]) : [text];
  let error: any;
  let read = 0;
  for (const p of parts) {
    try {
      const o = JSON.parse(p);
      read++;
      const e = o?.error ?? o?.errors?.[0];
      if (e && !error) error = e;
    } catch {}
  }
  const code = error?.code ?? error?.type ?? "none";
  const note = `${status}, code ${code}${error ? `: ${hide(String(error?.message ?? error)).replace(/\s+/g, " ").slice(0, 200)}` : ""}`;
  if (status < 300 && !error) return read ? { kind: "answered", note: String(status) } : { kind: "unclear", note: `${status}, unreadable` };
  return { kind: [401, 402, 408, 429].includes(status) || status >= 500 ? "unclear" : "refused", note };
}

export interface Tools {
  fetch: typeof fetch;
  say: (line: string) => void;
  wait: (ms: number) => Promise<void>;
}

/** Whatever happened before: is zdr on at the gateway now? Said loudly if not. */
export async function ending(cfg: GatewayConfig, t: Pick<Tools, "fetch" | "say">): Promise<boolean> {
  let zdr: unknown = "unread";
  try {
    // Short: after Ctrl-C check.mjs gives us 5 seconds
    const res = await t.fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}`, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(3000) });
    if (res.ok) zdr = ((await res.json()) as { result?: { zdr?: unknown } }).result?.zdr;
  } catch {}
  if (zdr === true) {
    t.say("\nzdr is on at the gateway.");
    return true;
  }
  const line = "!".repeat(60);
  t.say(`\n${line}\n${zdr === "unread" ? "ZDR MAY BE OFF: the setting couldn't be read" : "ZDR IS OFF"} at the gateway ${cfg.gatewayId}.\nTurn it on: Cloudflare dashboard > AI > AI Gateway > ${cfg.gatewayId} > Settings > zero data retention.\nDon't set the secret AI_GATEWAY_ZDR_ID before that.\n${line}`);
  return false;
}

/** The three rounds; true: the setting is read on every endpoint. */
export async function proof(cfg: GatewayConfig, t: Tools, mostCalls = MOST_CALLS): Promise<boolean> {
  let calls = 0;
  const api = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}`;
  const hide = (s: string) => s.replaceAll(cfg.token, "<token>").replaceAll(cfg.accountId, "<account>");
  const authorization = `Bearer ${cfg.token}`;
  const settings = async (): Promise<Record<string, unknown>> => {
    const res = await t.fetch(`${api}/ai-gateway/gateways/${encodeURIComponent(cfg.gatewayId)}`, { headers: { authorization } });
    if (!res.ok) throw new Error(`the gateway's settings couldn't be read (${res.status})`);
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
  const rest = (s: Record<string, unknown>) => JSON.stringify(Object.entries(s).filter(([k]) => k !== "zdr" && k !== "modified_at").sort(([a], [b]) => (a < b ? -1 : 1)));

  const before = await settings();
  const wrong = keptBy(before);
  if (wrong) throw new Error(`put the gateway right first: ${wrong}`);
  const results: Got[][][] = [];
  for (const [round, on] of ROUNDS.entries()) {
    if (round) {
      t.say(`\nNow turn zero data retention ${on ? "ON again" : "OFF"} at the gateway ${cfg.gatewayId}, and nothing else. Waiting for it.`);
      for (let i = 0; ((await settings()).zdr === true) !== on; i++) {
        if (i >= 120) throw new Error("no change in 10 minutes");
        await t.wait(5000);
      }
      if (rest(await settings()) !== rest(before)) throw new Error("another setting changed too: put it back and start again");
      // The settings can say it before every server of Cloudflare knows it
      await t.wait(60_000);
    }
    t.say(`\nRound ${round + 1}, zdr ${on ? "on" : "off"}`);
    const got: Got[][] = [];
    for (const p of PAIRS) {
      const two: Got[] = [];
      for (const model of p.models) {
        const input = { ...p.body, ...(p.stream ? { stream: true } : {}) };
        let g: Got;
        if (calls >= mostCalls) throw new Error(`the cap of ${mostCalls} calls is reached`);
        calls++;
        try {
          const res = await t.fetch(`${api}/ai/${p.path}`, {
            method: "POST",
            // Without cf-aig-zdr: only the gateway's setting may decide
            headers: {
              authorization,
              "content-type": "application/json",
              ...(p.path === "v1/messages" ? { "anthropic-version": "2023-06-01" } : {}),
              "cf-aig-gateway-id": cfg.gatewayId,
              "cf-aig-skip-cache": "true",
              // One try: a retry by the gateway would be a call we don't count
              "cf-aig-max-attempts": "1",
              "cf-aig-collect-log-payload": "false",
              "cf-aig-metadata": JSON.stringify({ zdr: "proof" })
            },
            body: JSON.stringify(p.path === "run" ? { model, input } : { model, ...input }),
            signal: AbortSignal.timeout(180_000)
          });
          g = read(res.status, await res.text(), p.stream, hide);
        } catch (e) {
          g = { kind: "unclear", note: hide(String((e as Error)?.message || e)).slice(0, 200) };
        }
        two.push(g);
        t.say(`  /ai/${p.path}${p.stream ? ", stream" : ""}, ${model}: ${g.kind} (${g.note})`);
      }
      got.push(two);
    }
    results.push(got);
  }

  t.say("\nIs the setting read?");
  let all = true;
  for (const [i, p] of PAIRS.entries()) {
    const kinds = results.map((r) => r[i].map((g) => g.kind).join("+")).join(", ");
    const yes = kinds === "answered+refused, answered+answered, answered+refused";
    // A model without ZDR that answers while it is on: sent without it, or the setting isn't read
    const no = [0, 2].some((r) => results[r][i][1].kind === "answered");
    all &&= yes;
    t.say(`  /ai/${p.path}${p.stream ? ", stream" : ""}, ${p.models.join(" and ")}: ${yes ? "yes" : no ? "not shown: the model without ZDR answered while it was on" : "can't tell from this"}`);
  }
  t.say(all ? "\nYes, on all three. That a maker keeps nothing still needs Cloudflare's written answer." : "\nNot shown everywhere: don't set the secret on this alone; ask Cloudflare.");
  return all;
}

// Run by check.mjs (its bundle has this file's name), not when a test loads it
if (/ai-zdr-proof\.mjs$/.test(process.argv[1] || "")) {
  const cfg = zdrGatewayConfig(process.env);
  console.log(`At most ${MOST_CALLS} calls (it stops there) on the ZDR gateway: ${PAIRS.length} pairs of models, with zdr on, off and on again. At most about $${MOST_USD.toFixed(2)}, likely less: a refused call should cost nothing. Text by its price and longest answer; $0.05 per small image is assumed.`);
  if (process.env.OP_ZDR_PROOF !== "go") console.log("Nothing was sent. To do it: OP_ZDR_PROOF=go, with somebody at the gateway's settings.");
  else if (!cfg?.gatewayId) {
    console.error("Set AI_GATEWAY_ZDR_ID, AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_TOKEN.");
    process.exitCode = 1;
  } else {
    const end = () => ending(cfg, { fetch, say: console.log });
    let stopping = false;
    // A terminal's Ctrl-C comes twice: itself, and by check.mjs
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.on(s, () => {
        if (stopping) return;
        stopping = true;
        console.log("\nStopped.");
        void end().finally(() => process.exit(130));
      });
    const ok = await proof(cfg, { fetch, say: console.log, wait: (ms) => new Promise((r) => setTimeout(r, ms)) }).catch((e) => {
      console.error(`Stopped: ${String((e as Error)?.message || e).replaceAll(cfg.token, "<token>").replaceAll(cfg.accountId, "<account>")}`);
      return false;
    });
    const on = await end();
    if (!ok || !on) process.exitCode = 1;
  }
}
