#!/usr/bin/env node
/**
 * End-to-end pilot test of the MAJR Pro document endpoints, against the live
 * functions, acting as MAJR Pro's server would. Needs Node 18+.
 *
 *   PARTNER_SHARED_SECRET=... node scripts/partner-pilot-test.mjs <firm_id>
 *
 * What it does, for the MAJR Books account linked to <firm_id>:
 *   1. asks for client PILOT-TEST-1 (expects "needs confirmation" the first time)
 *   2. creates "MAJR Pro Pilot Test Client" (or finds it on later runs)
 *   3. gets an upload link for a small text file
 *   4. confirms before uploading (expects "file not received yet")
 *   5. uploads the file
 *   6. confirms again (expects "transferred")
 *   7. re-sends a used token (expects it to be refused)
 *
 * It creates one test client and one small file. Delete them in MAJR Books
 * afterwards if you like. Optional: SUPABASE_FUNCTIONS_URL.
 * The secret is read from the environment. Don't paste it into chat.
 */
import { createHmac, randomBytes } from "node:crypto";

const firm = process.argv[2];
const secret = process.env.PARTNER_SHARED_SECRET ?? "";
const base = (process.env.SUPABASE_FUNCTIONS_URL ||
  "https://wtroounrwpbanemprwwp.supabase.co/functions/v1").replace(/\/$/, "");
if (!firm) {
  console.error("usage: node scripts/partner-pilot-test.mjs <firm_id>");
  process.exit(2);
}
if (secret.length < 32) {
  console.error("Set PARTNER_SHARED_SECRET (at least 32 characters) in the environment first.");
  process.exit(2);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
function apiToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", kid: "current" };
  const claims = { iss: "majr-pro", aud: "majr-books-api", firm, iat: now, exp: now + 60, jti: b64url(randomBytes(18)) };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;
}

async function call(name, body, token = apiToken()) {
  const res = await fetch(`${base}/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body: json, token };
}

let failures = 0;
function step(n, label, ok, detail) {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}. ${label}${detail ? `  (${detail})` : ""}`);
  return ok;
}
function stop() {
  console.log(`\nStopped: ${failures} step(s) failed. Send a screenshot of these lines (they contain no secrets).`);
  process.exit(1);
}

const REF = "PILOT-TEST-1";
const NAME = "MAJR Pro Pilot Test Client";

// 1-2. client
const m = await call("partner-client-match", { external_ref: REF, client_name: NAME });
let clientId;
if (m.status === 200 && m.body?.status === "matched") {
  step(1, "client lookup", true, "already linked from an earlier run");
  clientId = m.body.client_id;
  step(2, "client ready", true);
} else {
  if (!step(1, "client lookup", m.status === 200 && m.body?.status === "needs_confirmation",
    `${m.status} ${m.body?.status ?? m.body?.error ?? ""}`)) stop();
  const c = await call("partner-client-match", { external_ref: REF, client_name: NAME, create_if_missing: true });
  if (!step(2, "test client created", c.status === 200 && c.body?.status === "created",
    `${c.status} ${c.body?.status ?? c.body?.error ?? ""}`)) stop();
  clientId = c.body.client_id;
}

// 3. upload link
const content = Buffer.from(`MAJR Pro pilot test file, sent ${new Date().toISOString()}\n`);
const link = await call("partner-upload-link", {
  client_id: clientId,
  external_ref: REF,
  idempotency_key: `pilot-test-${Date.now()}`,
  file_name: "pilot-test.txt",
  content_type: "text/plain",
  size_bytes: content.length,
});
if (!step(3, "upload link issued", link.status === 200 && link.body?.status === "uploading" && !!link.body?.upload_url,
  `${link.status} ${link.body?.status ?? link.body?.error ?? ""}`)) stop();
const transferId = link.body.transfer_id;

// 4. confirm too early
const early = await call("partner-upload-complete", { transfer_id: transferId });
step(4, "confirm before upload says not received", early.status === 200 && early.body?.status === "uploading",
  `${early.status} ${early.body?.message ?? early.body?.error ?? ""}`);

// 5. upload
const put = await fetch(link.body.upload_url, { method: link.body.method || "PUT", headers: link.body.headers, body: content });
if (!step(5, "file uploaded to storage", put.ok, `${put.status}${put.ok ? "" : " " + (await put.text()).slice(0, 200)}`)) stop();

// 6. confirm
const done = await call("partner-upload-complete", { transfer_id: transferId });
step(6, "transfer confirmed", done.status === 200 && done.body?.status === "transferred",
  `${done.status} ${done.body?.status ?? done.body?.error ?? ""}`);

// 7. replay
const replay = await call("partner-upload-complete", { transfer_id: transferId }, done.token);
step(7, "used token refused", replay.status === 401 && replay.body?.error === "token_already_used",
  `${replay.status} ${replay.body?.error ?? ""}`);

if (failures) stop();
console.log(`\nAll steps passed.`);
console.log(`In MAJR Books, sign in as the pilot account and open client "${NAME}".`);
console.log(`Documents -> "From MAJR Pro" should contain pilot-test.txt.`);
