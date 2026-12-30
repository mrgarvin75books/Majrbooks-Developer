#!/usr/bin/env node
/**
 * Clients linked to their portal account (Financial Intelligence phase 0),
 * run against an in-memory Postgres (PGlite). Nothing leaves your machine.
 *
 *   node scripts/db-sim/client-portal-link.test.mjs
 *
 * client_invitations has the column types production has (firm_id is TEXT).
 * DB_SIM_INSTALLER=1 tests the production installer file instead.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const repo = process.argv[2] ?? new URL("../..", import.meta.url).pathname;
const mig = (f) => readFileSync(`${repo}/supabase/migrations/${f}`, "utf8");
const linkSql = process.env.DB_SIM_INSTALLER === "1"
  ? readFileSync(`${repo}/supabase/install/2026-12-29_client_portal_link.sql`, "utf8")
  : mig("20261229100000_client_portal_link.sql");
const db = new PGlite();
const U = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const O = U("0a"), X = U("0b"), AC = U("02"), K1 = U("e1"), K2 = U("e2"), K3 = U("e3"), K4 = U("e4"), K5 = U("e5");

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`ok - ${name}`); } else { fail++; console.log(`NOT OK - ${name} ${extra}`); }
};
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => (await q(sql, p))[0];
async function fails(fn) { try { await fn(); return null; } catch (e) { return e.message; } }
async function as(uid, fn) {
  await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid}', false);`);
  try { return await fn(); } finally { await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`); }
}

await db.exec(readFileSync(new URL("./supabase-stub.sql", import.meta.url), "utf8"));
await db.exec(`
DROP TABLE public.client_invitations;
CREATE TABLE public.client_invitations (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY, user_id UUID NOT NULL, client_email TEXT NOT NULL, client_name TEXT NOT NULL,
  firm_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', message TEXT, sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ DEFAULT (now() + interval '7 days'), used_at TIMESTAMPTZ,
  client_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL, invite_token TEXT UNIQUE, inviter_business_name TEXT);
ALTER TABLE public.client_invitations ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.client_invitations TO authenticated;
INSERT INTO auth.users (id, email) VALUES ('${O}','o@a.test'),('${X}','o@b.test'),('${AC}','ac@a.test'),
 ('${K1}','k1@c.test'),('${K2}','k2@c.test'),('${K3}','K3@c.test'),('${K4}','k4@c.test'),('${K5}','k5@c.test');
`);
await db.exec(mig("20261212100000_firm_workspace.sql"));
await db.exec(`
INSERT INTO public.team_members (owner_id, user_id, email, first_name, last_name, role) VALUES ('${O}','${AC}','ac@a.test','Cal','A','accountant');
INSERT INTO public.clients (id, user_id, client_name, email) VALUES
 ('${U("c1")}','${O}','One','K1@c.test'), ('${U("c2")}','${O}','Two','k2@c.test'), ('${U("c3")}','${O}','Two again','k2@c.test'),
 ('${U("c5")}','${O}','Five','k5@c.test'), ('${U("c9")}','${X}','Other firm','k1@c.test');
INSERT INTO public.client_invitations (user_id, client_email, client_name, firm_id, status, used_at, client_user_id, invite_token) VALUES
 ('${O}','k1@c.test','One','${O}','accepted',now(),'${K1}','t1'), ('${O}','k2@c.test','Two','${O}','accepted',now(),'${K2}','t2'),
 ('${AC}','k3@c.test','Three','${AC}','pending',NULL,NULL,'t3'), ('${X}','k4@c.test','Four','${O}','pending',NULL,NULL,'t4'),
 ('${O}','k5@c.test','Five','anything typed','pending',NULL,NULL,'t5');`);

// The version production has now, to show what this fixes.
const old = mig("20261104130000_phase0_security_hardening.sql");
const a = old.indexOf("CREATE OR REPLACE FUNCTION public.mark_invitation_used");
await db.exec(old.slice(a, old.indexOf("$$;", old.indexOf("AS $$", a)) + 3));
const before = await fails(() => as(K5, () => q(`SELECT public.mark_invitation_used('t5','${K5}')`)));
ok(/uuid = text/.test(before ?? ""), "before: accepting an invitation fails on the firm_id text column", before ?? "it worked");

await db.exec(linkSql);
await db.exec(linkSql);
ok(true, "installs twice");
const link = async (id) => (await one(`SELECT portal_user_id FROM public.clients WHERE id = $1`, [id])).portal_user_id;
ok(await link(U("c1")) === K1, "existing client linked on a certain match (email case ignored)");
ok(await link(U("c2")) === null && await link(U("c3")) === null, "two clients with one email stay unlinked");
ok(await link(U("c9")) === null, "another firm's client with the same email is not linked");

ok((await as(K5, () => one(`SELECT public.mark_invitation_used('t5','${K5}') AS r`))).r === true, "after: the invitation is accepted");
ok(await link(U("c5")) === K5, "and the existing client is linked");
ok((await as(K3, () => one(`SELECT public.mark_invitation_used('t3','${K3}') AS r`))).r === true, "invitation sent by staff is accepted");
const three = await one(`SELECT user_id, portal_user_id FROM public.clients WHERE client_name = 'Three'`);
ok(three?.user_id === O && three?.portal_user_id === K3, "the client belongs to the firm, not to the staff member", JSON.stringify(three));
await as(K4, () => q(`SELECT public.mark_invitation_used('t4','${K4}')`));
const four = await one(`SELECT user_id FROM public.clients WHERE client_name = 'Four'`);
ok(four?.user_id === X, "an invitation naming another firm creates the client in the sender's own firm", JSON.stringify(four));
ok((await as(K1, () => one(`SELECT public.mark_invitation_used('t3','${K1}') AS r`))).r === false, "a used invitation can't be used again");

const err = await fails(() => as(O, () => q(`UPDATE public.clients SET portal_user_id = '${K4}' WHERE id = '${U("c2")}'`)));
ok(/INVALID_PORTAL_USER/.test(err ?? ""), "a firm can't link a client to someone it never invited", err ?? "");
ok(await fails(() => as(O, () => q(`UPDATE public.clients SET portal_user_id = '${K2}' WHERE id = '${U("c2")}'`))) === null, "a firm can link a client to someone who accepted its invitation");
ok(await fails(() => as(O, () => q(`UPDATE public.clients SET portal_user_id = NULL WHERE id = '${U("c2")}'`))) === null, "and unlink them");
ok(await fails(() => q(`DELETE FROM auth.users WHERE id = '${K1}'`)) === null && await link(U("c1")) === null, "deleting the sign-in only clears the link");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
