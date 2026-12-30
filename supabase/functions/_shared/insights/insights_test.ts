// deno test --allow-env supabase/functions/_shared/insights/
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { acceptInsights, buildBrief, type StartResult } from "./figures.ts";
import { type Deps, handle } from "../../financial-insights/handler.ts";

const BIZ = "00000000-0000-4000-8000-0000000000b1";
const start = (): StartResult => ({
  run_id: "r1", books_through: "2026-12-28", metrics: { cash: 5400, cash_days: 41, mystery: 7, receivable: 0 },
  alerts: [
    { id: "id-1", check: "unusual_payment", level: "critical", period: "2026-12-01", title: "Unusual amount paid: JANE DOE 1020", facts: { amount: 2900, usual: 200, highest_before: 300, score: 9 } },
    { id: "id-2", check: "revenue_decline", level: "moderate", period: null, title: "Revenue is falling", facts: { change_pct: -40, recent_average: 6000, earlier_average: 10000 } },
    { id: "id-3", check: "made_up_check", level: "low", period: null, title: "Secret Vendor", facts: { amount: 1 } },
  ],
});
const brief = buildBrief(start());
const key = (value: string) => [...brief.figures].find(([, f]) => f.value === value)![0];
const good = { title: "Cash is getting tight", explanation: `Revenue fell by {${key("40%")}} and {A1} took {${key("$2,900.00")}}.`, next_step: "Ask for the invoice.", client_text: `Can you send the invoice for {${key("$2,900.00")}}?`, alerts: ["A2"] };
const accept = (over: Record<string, unknown>) => acceptInsights({ insights: [{ ...good, ...over }] }, brief);

Deno.test("the AI gets kinds, levels and figures, never names or unlisted data", () => {
  for (const s of ["JANE", "Secret", "made_up", "id-1", "Unusual amount paid", "score", "mystery", "owed by customers"]) assert(!brief.text.includes(s), s);
  for (const s of ["$2,900.00", "December 2026", "level critical", "41 days", "40%"]) assert(brief.text.includes(s), s);
  assertEquals(brief.alerts.size, 2);
});

Deno.test("placeholders are filled from the books and every figure is traceable", () => {
  const [i] = accept({});
  assertEquals(i.explanation, "Revenue fell by 40% and “Unusual amount paid: JANE DOE 1020” took $2,900.00.");
  assertEquals(i.client_text, "Can you send the invoice for $2,900.00?");
  assertEquals(i.finding_ids.sort(), ["id-1", "id-2"]);
  assertEquals(i.figures.map((f) => f.value).sort(), ["$2,900.00", "40%"]);
});

Deno.test("numbers the AI wrote itself, unknown placeholders and accusations are thrown away", () => {
  for (const bad of ["Cash is $500.", "It rose 5 times.", "Costs doubled.", "About twenty percent more.", "Half of it is gone.", "See {F99}.", "See {A9}.", "See {A3}.", "See {name}.", "This looks like fraud.", "A loan is guaranteed.", "", null, 4])
    assertEquals(accept({ explanation: bad }), [], String(bad));
  assertEquals(accept({ explanation: "Sales fell over the last three months." }).length, 1);
  assertEquals(accept({ client_text: "You owe $5." })[0].client_text, null);
  assertEquals(accept({ client_text: "About {A1}." })[0].client_text, null);
  assertEquals(accept({ explanation: "Things look odd.", client_text: null, alerts: [] }), []);
  for (const junk of [null, {}, { insights: "x" }, { insights: [null] }]) assertEquals(acceptInsights(junk, brief), []);
  assertEquals(acceptInsights({ insights: Array(9).fill(good) }, brief).length, 6);
});

const message = (over: Record<string, unknown> = {}) => ({ id: "m", type: "message", role: "assistant", model: "test-model", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: JSON.stringify({ insights: [good] }) }], usage: { input_tokens: 1000, output_tokens: 500 }, ...over });
function setup(reply: () => Response | Promise<Response>, startError?: string) {
  const sent: Record<string, unknown>[] = [], finished: Record<string, unknown>[] = [];
  const client = (f: (n: string, a: Record<string, unknown>) => unknown) => ({ rpc: (n: string, a: Record<string, unknown>) => Promise.resolve(f(n, a)) }) as never;
  const deps: Deps = {
    userId: () => Promise.resolve("u"),
    asCaller: () => client(() => startError ? { data: null, error: { message: startError, code: "P0001" } } : { data: start(), error: null }),
    admin: () => client((_, a) => { finished.push(a); return { data: (a.p_insights as unknown[]).length, error: null }; }),
    ai: () => new Anthropic({ apiKey: "test", maxRetries: 0, timeout: 300, fetch: async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return await Promise.race([reply(), new Promise<Response>((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("x", "AbortError"))))]); } }),
  };
  const call = async (body: unknown = { business_id: BIZ }) => { const r = await handle(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), deps); return { status: r.status, body: await r.json() }; };
  return { call, sent, finished };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

Deno.test("a run asks once and saves the drafts with what it cost", async () => {
  const t = setup(() => json(message()));
  assertEquals(await t.call(), { status: 200, body: { insights: 1 } });
  assertEquals(t.sent.length, 1);
  assert(!JSON.stringify(t.sent).includes("JANE"));
  assertEquals([t.finished[0].p_input_tokens, t.finished[0].p_output_tokens, t.finished[0].p_error], [1000, 500, null]);
});

Deno.test("an answer that can't be used saves nothing but still counts", async () => {
  for (const m of [message({ stop_reason: "refusal", content: [] }), message({ stop_reason: "schema_enforcement_failed" }), message({ stop_reason: "max_tokens" }), message({ content: [{ type: "text", text: "{" }] }), message({ content: [] })]) {
    const t = setup(() => json(m)); const r = await t.call();
    assertEquals([r.status, (t.finished[0].p_insights as unknown[]).length, t.finished[0].p_input_tokens], [502, 0, 1000]);
    assert(t.finished[0].p_error);
  }
});

Deno.test("AI service problems close the run with a clear message and no details", async () => {
  const t = setup(() => json({ type: "error", error: { type: "authentication_error", message: "secret detail" } }, 401)); const r = await t.call();
  assert(r.status === 502 && r.body.error.includes("active and has credit") && !JSON.stringify([r, t.finished]).includes("secret detail"));
  assertEquals(t.finished[0].p_input_tokens, null);
  const busy = setup(() => json({ type: "error", error: { type: "overloaded_error", message: "x" } }, 529));
  assert((await busy.call()).body.error.includes("busy"));
  const slow = setup(() => new Promise<Response>(() => {})); const s = await slow.call();
  assertEquals([s.status, slow.finished[0].p_input_tokens], [504, 0]);
});

Deno.test("the database's refusals reach the user, and nothing is sent", async () => {
  const t = setup(() => json(message()), "LIMIT: your firm has used its 50 AI runs for this month");
  assertEquals(await t.call(), { status: 429, body: { error: "Your firm has used its 50 AI runs for this month." } });
  assertEquals((await t.call({ business_id: "x" })).status, 400);
  const odd = setup(() => json(message()), "relation secret_table does not exist");
  assertEquals(await odd.call(), { status: 500, body: { error: "Internal server error" } });
  assertEquals([t.sent.length, odd.sent.length], [0, 0]);
});
