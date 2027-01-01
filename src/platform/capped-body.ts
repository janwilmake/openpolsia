// A request's body read up to a cap, never more (admin.ts, first-run.ts), or an answer's (research.ts).

/** A request's body as text, or null past max bytes: by its length when
 *  it says one, else read only up to max */
export async function cappedText(request: Pick<Request, "headers" | "body">, max: number): Promise<string | null> {
  const said = Number(request.headers.get("content-length"));
  if (Number.isFinite(said) && said > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) all.set(p, at), (at += p.byteLength);
  return new TextDecoder().decode(all);
}
