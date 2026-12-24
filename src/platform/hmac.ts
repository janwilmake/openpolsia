// An HMAC with Web Crypto, in one place: links, unsubscribe and stop
// tokens, webhook signatures (Stripe, Meta, Twilio, Resend), hashed ids.
// Keys that are made once and kept, or that verify (crypto.subtle.verify
// compares in constant time), stay with their callers.

const enc = new TextEncoder();
const bytes = (v: string | BufferSource): BufferSource => (typeof v === "string" ? enc.encode(v) : v);

/** The HMAC of `data` under `secret` (text as UTF-8), SHA-256 unless named. */
export async function hmac(secret: string | BufferSource, data: string | BufferSource, hash: string = "SHA-256"): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(data)));
}
