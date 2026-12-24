// What the platform's own log (Workers Logs) says of an error that came from
// a company's app: its kind ("TypeError"), never its text, which may hold
// visitors' data or the company's (research/eu-region.md, "Logs"). The text
// itself is kept with the company (its object: last_error, the app's logs).

export function errorKind(text: unknown): string {
  return /^\s*(?:Uncaught\s+)?((?=[A-Z])[A-Za-z]{0,40}(?:Error|Exception))\b/.exec(String(text ?? ""))?.[1] || "error";
}
