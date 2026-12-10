#!/usr/bin/env node
/**
 * Mints a MAJR Pro partner token, exactly as MAJR Pro's SERVER must.
 * Use it to test the integration before MAJR Pro's side is built, and as
 * reference code for the MAJR Pro developers. Never run this in a browser.
 *
 *   PARTNER_SHARED_SECRET=... node scripts/partner-sign-token.mjs sso <firm_id> <staff_email>
 *     -> prints https://majrbooks.com/sso#t=<token>   (works once, for 60 seconds)
 *
 *   PARTNER_SHARED_SECRET=... node scripts/partner-sign-token.mjs api <firm_id>
 *     -> prints a bearer token for partner-client-match / partner-upload-link
 *
 * Optional: APP_URL (default https://majrbooks.com), PARTNER_KID (current|previous).
 * The secret is read from the environment so it never lands in shell history
 * as an argument. Don't paste it into chat, tickets or code.
 */
import { createHmac, randomBytes } from "node:crypto";

const [kind, firm, email] = process.argv.slice(2);
const secret = process.env.PARTNER_SHARED_SECRET ?? "";
if (!["sso", "api"].includes(kind) || !firm || (kind === "sso" && !email)) {
  console.error("usage: node scripts/partner-sign-token.mjs sso <firm_id> <staff_email>\n       node scripts/partner-sign-token.mjs api <firm_id>");
  process.exit(2);
}
if (secret.length < 32) {
  console.error("Set PARTNER_SHARED_SECRET (at least 32 characters) in the environment first.");
  process.exit(2);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const header = { alg: "HS256", typ: "JWT", kid: process.env.PARTNER_KID || "current" };
const claims = {
  iss: "majr-pro",
  aud: kind === "sso" ? "majr-books-sso" : "majr-books-api",
  firm,
  ...(email ? { sub: email } : {}),
  iat: now,
  exp: now + 60, // MAJR Books accepts at most 120 s
  jti: b64url(randomBytes(18)), // unique per token: every token works once
};
const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
const token = `${input}.${b64url(createHmac("sha256", secret).update(input).digest())}`;

if (kind === "sso") {
  const appUrl = (process.env.APP_URL || "https://majrbooks.com").replace(/\/$/, "");
  console.log(`${appUrl}/sso#t=${token}`);
} else {
  console.log(token);
}
