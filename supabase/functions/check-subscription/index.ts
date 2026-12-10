import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[CHECK-SUBSCRIPTION] ${step}${detailsStr}`);
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } }
  );

  try {
    logStep("Function started");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) throw new Error("No authorization header provided");

    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabaseClient.auth.getUser(token);
    if (userError) throw new Error(`Authentication error: ${userError.message}`);
    const user = userData.user;
    if (!user?.email) throw new Error("User not authenticated or email not available");
    logStep("User authenticated", { userId: user.id, email: user.email });

    // Check if user is an admin - admins bypass subscription checks
    const { data: roleData, error: roleError } = await supabaseClient
      .from('app_user_roles')
      .select('role')
      .eq('user_id', user.id)
      .eq('role', 'admin')
      .maybeSingle();

    if (!roleError && roleData) {
      logStep("Admin user detected - bypassing subscription check", { userId: user.id });
      return new Response(JSON.stringify({
        subscribed: true,
        product_id: "admin_access",
        subscription_end: null,
        is_trial: false,
        tier: "enterprise",
        trial_ends_at: null,
        is_admin: true,
        can_cancel: false
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    const json = (body: Record<string, unknown>) =>
      new Response(JSON.stringify(body), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });

    // Paid plan, recorded by an admin once the CPACharge payment is matched
    // (see migration 20261210120000_cpacharge_subscriptions.sql). A canceled
    // plan keeps access until the end of the period already paid for.
    const { data: sub } = await supabaseClient
      .from("subscriptions")
      .select("tier, billing_cycle, status, current_period_end")
      .eq("user_id", user.id)
      .maybeSingle();

    if (sub && new Date(sub.current_period_end) > new Date()) {
      logStep("Paid subscription found", { tier: sub.tier, status: sub.status });
      return json({
        subscribed: true,
        product_id: sub.tier,
        tier: sub.tier,
        billing_cycle: sub.billing_cycle,
        subscription_end: sub.current_period_end,
        is_canceled: sub.status === "canceled",
        is_trial: false,
        trial_ends_at: null,
        is_admin: false,
        can_cancel: sub.status === "active",
      });
    }

    // App-managed 14-day trial (profiles.trial_ends_at), used when there is
    // no paid period running.
    const { data: profile } = await supabaseClient
      .from("profiles")
      .select("trial_ends_at")
      .eq("id", user.id)
      .maybeSingle();
    const appTrialActive = !!profile?.trial_ends_at && new Date(profile.trial_ends_at) > new Date();

    if (appTrialActive) {
      return json({
        subscribed: true,
        product_id: "trial",
        tier: "trial",
        subscription_end: profile!.trial_ends_at,
        is_trial: true,
        trial_ends_at: profile!.trial_ends_at,
        is_admin: false,
        can_cancel: false,
      });
    }

    logStep("No active plan or trial", { expiredPlan: sub?.tier ?? null });
    return json({
      subscribed: false,
      product_id: null,
      tier: null,
      // The plan that lapsed, so the app can offer a one-click renewal.
      expired_tier: sub?.tier ?? null,
      expired_billing_cycle: sub?.billing_cycle ?? null,
      subscription_end: sub?.current_period_end ?? null,
      is_trial: false,
      trial_ends_at: null,
      is_admin: false,
      can_cancel: false,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR", { message: errorMessage });
    const status = /auth|token|authorization/i.test(errorMessage) ? 401 : 500;
    return new Response(JSON.stringify({ error: status === 401 ? "Authentication required" : "Subscription check failed" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status,
    });
  }
});
