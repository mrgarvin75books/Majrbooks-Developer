import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import {
  assertUuid,
  corsHeaders,
  errorResponse,
  HttpError,
  isInternalRequest,
  jsonResponse,
  requireUser,
  serviceClient,
} from "../_shared/security.ts";
import { firstNameFrom, formatDate, getEmailConfig } from "../_shared/email/config.ts";
import { sendTemplatedEmail } from "../_shared/email/send.ts";

// Subscription billing emails for CPACharge payments, which cannot redirect
// back to the app or notify it.
//
// actions:
//   payment_submitted {requestId}  subscriber: "I've paid". Emails the billing admin.
//   activated         {requestId}  admin: after Payment received. Emails the subscriber.
//   reminders                      scheduler (x-cron-secret): renewal reminders
//                                  7 days before, 1 day before, and when a plan runs out.
//
// Billing alerts go to BILLING_NOTIFY_EMAILS (comma-separated), else SUPPORT_EMAIL.

type Admin = ReturnType<typeof serviceClient>;

const PLANS: Record<string, { name: string; monthly: number; yearly: number }> = {
  starter: { name: "Starter", monthly: 29, yearly: 290 },
  pro: { name: "Professional", monthly: 37, yearly: 370 },
  enterprise: { name: "Enterprise", monthly: 97, yearly: 970 },
};

const planLabel = (tier: string | null, cycle: string | null) =>
  `${PLANS[tier ?? ""]?.name ?? tier ?? "Plan"} (${cycle === "yearly" ? "yearly" : "monthly"})`;
const money = (n: number | string | null) => `$${Number(n ?? 0).toFixed(2)}`;

async function isAdmin(admin: Admin, userId: string): Promise<boolean> {
  const { data } = await admin
    .from("app_user_roles")
    .select("role")
    .eq("user_id", userId)
    .eq("role", "admin")
    .maybeSingle();
  return !!data;
}

async function loadRequest(admin: Admin, id: string) {
  const { data, error } = await admin
    .from("subscription_payment_requests")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) throw new HttpError(404, "Payment request not found");
  return data;
}

async function loadCustomer(admin: Admin, userId: string) {
  const [{ data: profile }, { data: authUser }] = await Promise.all([
    admin.from("profiles").select("full_name, business_name, email").eq("id", userId).maybeSingle(),
    admin.auth.admin.getUserById(userId),
  ]);
  const email = authUser?.user?.email ?? profile?.email ?? null;
  return {
    email,
    name: profile?.business_name || profile?.full_name || email || "A customer",
    firstName: firstNameFrom(profile?.full_name, email),
  };
}

function billingRecipients(): string[] {
  const configured = (Deno.env.get("BILLING_NOTIFY_EMAILS") ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  return configured.length ? configured : [getEmailConfig().supportEmail];
}

async function paymentSubmitted(req: Request, body: Record<string, unknown>) {
  const user = await requireUser(req);
  const admin = serviceClient();
  const request = await loadRequest(admin, assertUuid(body.requestId, "requestId"));
  if (request.user_id !== user.id) throw new HttpError(404, "Payment request not found");
  if (!request.customer_confirmed_at) throw new HttpError(400, "Confirm the payment first");

  const customer = await loadCustomer(admin, user.id);
  const cfg = getEmailConfig();
  const results = [];
  for (const to of billingRecipients()) {
    results.push(await sendTemplatedEmail(admin, {
      templateKey: "subscription_payment_submitted",
      to,
      variables: {
        customer_name: customer.name,
        customer_email: customer.email ?? "",
        plan_name: planLabel(request.tier, request.billing_cycle),
        amount: money(request.amount),
        reference: request.reference,
        receipt_number: request.receipt_number || "Not given",
        billing_url: `${cfg.appUrl}/admin?tab=billing`,
      },
      dedupeKey: `subscription-paid:${request.id}:${to.toLowerCase()}`,
      dedupeWindowSeconds: null,
      context: { request_id: request.id },
      triggeredBy: user.id,
    }));
  }
  return jsonResponse({ ok: true, sent: results.filter((r) => r.status === "sent").length });
}

async function activated(req: Request, body: Record<string, unknown>) {
  const user = await requireUser(req);
  const admin = serviceClient();
  if (!(await isAdmin(admin, user.id))) throw new HttpError(403, "Administrator access required");

  const request = await loadRequest(admin, assertUuid(body.requestId, "requestId"));
  if (request.status !== "completed" || request.request_type !== "payment") {
    throw new HttpError(400, "This payment has not been activated");
  }
  const { data: sub } = await admin
    .from("subscriptions")
    .select("current_period_end")
    .eq("user_id", request.user_id)
    .maybeSingle();
  const customer = await loadCustomer(admin, request.user_id);
  if (!customer.email) return jsonResponse({ ok: true, sent: 0 });

  const cfg = getEmailConfig();
  const result = await sendTemplatedEmail(admin, {
    templateKey: "subscription_activated",
    to: customer.email,
    recipientUserId: request.user_id,
    variables: {
      first_name: customer.firstName,
      plan_name: planLabel(request.tier, request.billing_cycle),
      amount: money(request.amount),
      paid_through: sub?.current_period_end ? formatDate(sub.current_period_end) : "",
      reference: request.reference,
      settings_url: `${cfg.appUrl}/settings`,
    },
    dedupeKey: `subscription-activated:${request.id}`,
    dedupeWindowSeconds: null,
    context: { request_id: request.id },
    triggeredBy: user.id,
  });
  return jsonResponse({ ok: true, status: result.status });
}

async function reminders(req: Request) {
  if (!isInternalRequest(req)) throw new HttpError(401, "Scheduler access required");
  const admin = serviceClient();
  const cfg = getEmailConfig();
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  // Active plans ending within 7 days, or that ran out in the last day.
  const { data: subs, error } = await admin
    .from("subscriptions")
    .select("user_id, tier, billing_cycle, current_period_end")
    .eq("status", "active")
    .gt("current_period_end", new Date(now - DAY).toISOString())
    .lte("current_period_end", new Date(now + 7 * DAY).toISOString());
  if (error) throw error;

  let sent = 0;
  for (const sub of subs ?? []) {
    const end = new Date(sub.current_period_end);
    const msLeft = end.getTime() - now;
    const kind = msLeft <= 0 ? "expired" : msLeft <= DAY ? "1day" : "7day";

    // Already paid and waiting for the admin: don't nag.
    const { data: waiting } = await admin
      .from("subscription_payment_requests")
      .select("id")
      .eq("user_id", sub.user_id)
      .eq("request_type", "payment")
      .eq("status", "pending")
      .not("customer_confirmed_at", "is", null)
      .limit(1);
    if (waiting?.length) continue;

    const customer = await loadCustomer(admin, sub.user_id);
    if (!customer.email) continue;

    const plan = PLANS[sub.tier];
    const date = formatDate(end);
    const result = await sendTemplatedEmail(admin, {
      templateKey: "subscription_renewal_reminder",
      to: customer.email,
      recipientUserId: sub.user_id,
      variables: {
        first_name: customer.firstName,
        plan_name: planLabel(sub.tier, sub.billing_cycle),
        amount: money(plan ? (sub.billing_cycle === "yearly" ? plan.yearly : plan.monthly) : 0),
        paid_through: date,
        when: kind === "expired" ? `ran out on ${date}` : kind === "1day" ? `runs out tomorrow, ${date}` : `runs out on ${date}`,
        renew_url: `${cfg.appUrl}/settings`,
      },
      // One reminder of each kind per paid period.
      dedupeKey: `subscription-renewal:${sub.user_id}:${sub.current_period_end}:${kind}`,
      dedupeWindowSeconds: null,
      context: { kind },
    });
    if (result.status === "sent") sent++;
  }
  return jsonResponse({ ok: true, checked: subs?.length ?? 0, sent });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    switch (body.action) {
      case "payment_submitted":
        return await paymentSubmitted(req, body);
      case "activated":
        return await activated(req, body);
      case "reminders":
        return await reminders(req);
      default:
        throw new HttpError(400, "Unknown action");
    }
  } catch (error) {
    return errorResponse(error);
  }
});
