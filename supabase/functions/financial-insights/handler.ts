// POST /functions/v1/financial-insights { business_id }   (signed-in staff; index.ts only serves it)
//
// Writes draft insights about a client's open alerts. The database decides who
// may ask, whether AI is switched on and whether the monthly limit allows it
// (fi_ai_start, called with the caller's own sign-in). What the AI gets and
// what is accepted back: ../_shared/insights/figures.ts
//
// Function secret: ANTHROPIC_API_KEY (the one the app's other AI features use).

import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { assertUuid, corsHeaders, errorResponse, HttpError, jsonResponse, requireUser, serviceClient } from "../_shared/security.ts";
import { acceptInsights, buildBrief, type Insight, OUTPUT_SCHEMA, type StartResult, SYSTEM_PROMPT } from "../_shared/insights/figures.ts";

const MODEL = "claude-opus-5-6";
/** Caps what one run can cost; a normal answer is well under half of this. */
const MAX_TOKENS = 8000;

export interface Deps {
  admin: () => SupabaseClient;
  asCaller: (req: Request) => SupabaseClient;
  userId: (req: Request) => Promise<string>;
  ai: () => Anthropic;
}
const live: Deps = {
  admin: serviceClient,
  asCaller: (req) => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  }),
  userId: async (req) => (await requireUser(req)).id,
  ai: () => {
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) throw new HttpError(503, "The AI service isn't set up yet.");
    // No automatic retry: a second try could be charged and outlast the function.
    return new Anthropic({ apiKey, maxRetries: 0, timeout: 120_000 });
  },
};

const STATUS: Record<string, number> = { NOT_FOUND: 404, FORBIDDEN: 403, AI_OFF: 409, BUSY: 409, LIMIT: 429, NO_ANALYSIS: 409, NOTHING_OPEN: 409 };

interface Outcome { insights: Insight[]; error: string | null; model: string | null; input: number | null; output: number | null; tell?: HttpError }

/** Asks once. Never throws, so the run is always closed; logs no client data. */
async function ask(ai: Anthropic, start: StartResult): Promise<Outcome> {
  const brief = buildBrief(start);
  const none = { insights: [], model: null, input: null, output: null };
  if (!brief.alerts.size) return { ...none, error: "Nothing to explain", tell: new HttpError(409, "None of the open alerts can be explained by the AI yet.") };
  try {
    const r = await ai.beta.messages.create({
      model: MODEL, max_tokens: MAX_TOKENS,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
      system: SYSTEM_PROMPT, messages: [{ role: "user", content: brief.text }],
    });
    const cost = { model: r.model, input: r.usage.input_tokens + (r.usage.cache_creation_input_tokens ?? 0) + (r.usage.cache_read_input_tokens ?? 0), output: r.usage.output_tokens };
    const again = new HttpError(502, "The AI's answer couldn't be used, so nothing was saved. Please try again.");
    if (r.stop_reason !== "end_turn") return { ...cost, insights: [], error: `Stopped: ${r.stop_reason}`, tell: again };
    const last = r.content.filter((b) => b.type === "text").at(-1);
    let answer: unknown = null;
    try { answer = JSON.parse(last?.type === "text" ? last.text : ""); } catch { /* handled as no usable insight */ }
    const insights = acceptInsights(answer, brief);
    return insights.length ? { ...cost, insights, error: null } : { ...cost, insights, error: "Nothing usable", tell: again };
  } catch (e) {
    if (e instanceof Anthropic.APIConnectionTimeoutError) return { ...none, input: 0, error: "Timed out", tell: new HttpError(504, "The AI took too long. Please try again.") };
    const status = e instanceof Anthropic.APIError ? e.status : undefined;
    console.error("financial-insights: AI request failed", status ?? (e instanceof Error ? e.name : "unknown"));
    const refused = status === 400 || status === 401 || status === 402 || status === 403;
    return { ...none, error: `AI request failed (${status ?? "no answer"})`, tell: new HttpError(502, refused
      ? "The AI service refused the request. Ask your administrator to check that the Anthropic account is active and has credit."
      : "The AI service is busy or can't be reached. Please try again in a few minutes.") };
  }
}

export async function handle(req: Request, deps: Deps = live): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") throw new HttpError(405, "Use POST");
    await deps.userId(req);
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    const businessId = assertUuid(body?.business_id, "business_id");
    const ai = deps.ai();
    const { data, error } = await deps.asCaller(req).rpc("fi_ai_start", { p_business_id: businessId });
    if (error) {
      const [, code, message] = /^([A-Z_]+): (.+)$/.exec(error.message) ?? [];
      if (!code || !STATUS[code]) throw new Error(`fi_ai_start failed (${error.code})`);
      throw new HttpError(STATUS[code], message[0].toUpperCase() + message.slice(1) + (/[.!?]$/.test(message) ? "" : "."));
    }
    const start = data as StartResult;
    const o = await ask(ai, start);
    const done = await deps.admin().rpc("_fi_ai_finish", { p_run_id: start.run_id, p_model: o.model, p_input_tokens: o.input, p_output_tokens: o.output, p_error: o.error, p_insights: o.insights });
    if (done.error) throw new Error(`_fi_ai_finish failed (${done.error.code})`);
    if (o.tell) throw o.tell;
    return jsonResponse({ insights: done.data });
  } catch (e) {
    return errorResponse(e);
  }
}
