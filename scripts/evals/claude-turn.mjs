// One `claude -p` turn as the founder's Claude, with only one MCP server
// (SERVER, from an --mcp-config file) and no built-in tools, skills or
// settings: its stream read into a run. Used by the skill evals (run.mjs)
// and scripts/next-step-eval.ts.
import { spawn } from "node:child_process";

/** The MCP server's name in the config (its tools: mcp__op__<tool>) */
export const SERVER = "op";

/** A tool result's text as JSON when it is JSON. An image beside it
 *  (screenshotPage) comes as its own block, or in Claude Code's stream as
 *  a line "[Image: source: ...]" after the JSON: the JSON part counts. */
export function resultOf(content) {
  const texts = Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => String(c.text)) : [String(content ?? "")];
  const parse = (t) => {
    try {
      return { ok: true, v: JSON.parse(t) };
    } catch {
      return { ok: false };
    }
  };
  for (const t of texts) {
    const whole = parse(t);
    if (whole.ok) return whole.v;
    const head = parse(t.replace(/(\n\[Image: [^\n]*\]?)+[\s\S]*$/, ""));
    if (head.ok) return head.v;
  }
  return texts.join("\n");
}

/** One `claude -p` turn: its stream read into a run ({text, toolCalls,
 *  costUsd, durationMs, errors}; last: its last text alone). */
export function claudeTurn({ message, sessionId, resume, mcpConfig, model, cwd, minutes }) {
  const argv = [
    "-p",
    message,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfig,
    "--tools",
    "",
    "--allowedTools",
    `mcp__${SERVER}`,
    "--disable-slash-commands",
    "--setting-sources",
    "project",
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId])
  ];
  return new Promise((done) => {
    const child = spawn("claude", argv, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const run = { text: "", toolCalls: [], costUsd: 0, durationMs: 0, errors: [] };
    const byId = new Map();
    const texts = [];
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      run.errors.push(`timed out after ${minutes} minutes`);
      child.kill("SIGTERM");
    }, minutes * 60_000);
    const line = (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      if (m.type === "assistant") {
        for (const c of m.message?.content || []) {
          if (c.type === "text" && c.text) texts.push(c.text);
          if (c.type === "tool_use") {
            const call = { tool: String(c.name).replace(new RegExp(`^mcp__${SERVER}__`), ""), input: c.input };
            byId.set(c.id, call);
            run.toolCalls.push(call);
          }
        }
      } else if (m.type === "user") {
        for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (c.type !== "tool_result" || !byId.has(c.tool_use_id)) continue;
          const call = byId.get(c.tool_use_id);
          call.result = resultOf(c.content);
          if (c.is_error) call.error = typeof call.result === "string" ? call.result : JSON.stringify(call.result);
        }
      } else if (m.type === "result") {
        run.costUsd = Number(m.total_cost_usd) || 0;
        run.durationMs = Number(m.duration_ms) || 0;
        if (m.is_error) run.errors.push(`claude: ${m.subtype || "error"} ${String(m.result || "").slice(0, 200)}`);
      }
    };
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => run.errors.push(`claude didn't start: ${e.message}`));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf.trim()) line(buf);
      run.text = texts.join("\n\n");
      run.last = texts.at(-1) ?? "";
      if (code && !run.errors.length) run.errors.push(`claude exited ${code}: ${stderr.slice(0, 300)}`);
      done(run);
    });
  });
}
