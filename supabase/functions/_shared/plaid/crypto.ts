// Encrypts Plaid access tokens with AES-256-GCM. The key lives in the function
// secrets, never in the database. The connection id is part of the check, so a
// token copied to another connection can't be opened.

const enc = new TextEncoder();
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function importKey(key: string): Promise<CryptoKey> {
  let raw: Uint8Array;
  try { raw = fromB64(key.trim()); } catch { raw = new Uint8Array(); }
  if (raw.length !== 32) throw new Error("BANK_TOKEN_KEY must be 32 bytes in base64");
  return await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealToken(token: string, connectionId: string, key: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(connectionId) }, await importKey(key), enc.encode(token));
  return `v1.${toB64(iv)}.${toB64(new Uint8Array(data))}`;
}

export async function openToken(sealed: string, connectionId: string, key: string): Promise<string> {
  const [version, iv, data] = sealed.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("Unknown token format");
  const cryptoKey = await importKey(key);
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) as BufferSource, additionalData: enc.encode(connectionId) }, cryptoKey, fromB64(data) as BufferSource);
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error("The bank token could not be opened. Was BANK_TOKEN_KEY changed?");
  }
}
