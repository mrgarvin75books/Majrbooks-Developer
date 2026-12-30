// Checks that a webhook really comes from Plaid: signature (ES256), age (at
// most 5 minutes) and that the body is the one that was signed.
// https://plaid.com/docs/api/webhooks/webhook-verification/

export type KeyLookup = (kid: string) => Promise<JsonWebKey & { expired_at?: number | null }>;

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const json = (s: string) => JSON.parse(new TextDecoder().decode(b64url(s)));
export async function sha256Hex(text: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyPlaidWebhook(token: string | null, body: string, lookup: KeyLookup, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const parts = (token ?? "").split(".");
  if (parts.length !== 3) return false;
  let header: { alg?: string; kid?: string }, claims: { iat?: number; request_body_sha256?: string }, signature: Uint8Array;
  try { header = json(parts[0]); claims = json(parts[1]); signature = b64url(parts[2]); } catch { return false; }
  if (header.alg !== "ES256" || typeof header.kid !== "string" || !/^[\w-]{1,100}$/.test(header.kid)) return false;
  // Cheap checks first, so junk never reaches Plaid's key service.
  if (typeof claims.iat !== "number" || Math.abs(nowSeconds - claims.iat) > 300) return false;
  if (claims.request_body_sha256 !== await sha256Hex(body)) return false;
  const jwk = await lookup(header.kid);
  if (jwk.expired_at) return false;
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature as BufferSource, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
}
