import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { CheckCircle2, ExternalLink, Loader2, XCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BillingCycle, isPaidTier, SUBSCRIPTION_TIERS } from "@/lib/subscriptionTiers";

// The generated Supabase types predate the billing tables.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

const CPACHARGE_LOGIN_URL = "https://secure.cpacharge.com/login";

interface PaymentRequest {
  id: string;
  user_id: string;
  request_type: "payment" | "cancel";
  tier: string | null;
  billing_cycle: BillingCycle | null;
  amount: number | null;
  reference: string;
  status: "pending" | "completed" | "dismissed";
  created_at: string;
  customer_confirmed_at: string | null;
  receipt_number: string | null;
}

interface SubscriptionRow {
  user_id: string;
  tier: string;
  billing_cycle: BillingCycle;
  status: "active" | "canceled";
  current_period_end: string;
  payment_reference: string | null;
}

interface ProfileRow {
  id: string;
  email: string | null;
  full_name: string | null;
  business_name: string | null;
}

const tierName = (tier: string | null) => (isPaidTier(tier) ? SUBSCRIPTION_TIERS[tier].name : tier ?? "—");

const fetchProfiles = async (ids: string[]): Promise<Record<string, ProfileRow>> => {
  if (ids.length === 0) return {};
  const { data } = await supabase
    .from("profiles")
    .select("id, email, full_name, business_name")
    .in("id", ids);
  return Object.fromEntries(((data ?? []) as ProfileRow[]).map((p) => [p.id, p]));
};

const AdminBilling = () => {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["admin-billing"],
    queryFn: async () => {
      const [{ data: requests, error: reqError }, { data: subs, error: subError }] = await Promise.all([
        db.from("subscription_payment_requests")
          .select("*")
          .eq("status", "pending")
          .order("created_at", { ascending: false }),
        db.from("subscriptions")
          .select("user_id, tier, billing_cycle, status, current_period_end, payment_reference")
          .order("current_period_end", { ascending: true }),
      ]);
      if (reqError) throw reqError;
      if (subError) throw subError;
      // Customers who say they've paid first, then cancellations, then the rest.
      const rank = (r: PaymentRequest) => (r.customer_confirmed_at ? 0 : r.request_type === "cancel" ? 1 : 2);
      const pending = ((requests ?? []) as PaymentRequest[]).sort((a, b) => rank(a) - rank(b));
      const subscriptions = (subs ?? []) as SubscriptionRow[];
      const profiles = await fetchProfiles([
        ...new Set([...pending.map((r) => r.user_id), ...subscriptions.map((s) => s.user_id)]),
      ]);
      return { pending, subscriptions, profiles };
    },
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin-billing"] });

  const run = async (id: string, action: () => Promise<void>, success: string) => {
    setBusyId(id);
    try {
      await action();
      toast.success(success);
      refresh();
    } catch (error) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : "Something went wrong");
    } finally {
      setBusyId(null);
    }
  };

  const activate = (req: PaymentRequest) =>
    run(req.id, async () => {
      const { error } = await db.rpc("activate_subscription_from_request", { p_request_id: req.id });
      if (error) throw error;
      // Let the customer know. Best-effort: the plan is already active.
      await supabase.functions
        .invoke("subscription-billing", { body: { action: "activated", requestId: req.id } })
        .catch((err) => console.error("Activation email failed:", err));
    }, `${tierName(req.tier)} plan activated. We've emailed the customer.`);

  const processCancel = (req: PaymentRequest) =>
    run(req.id, async () => {
      const { error } = await db.from("subscriptions").update({ status: "canceled", updated_at: new Date().toISOString() }).eq("user_id", req.user_id);
      if (error) throw error;
      await markHandled(req, "completed");
    }, "Subscription canceled. Access continues until the paid period ends.");

  const dismiss = (req: PaymentRequest) =>
    run(req.id, () => markHandled(req, "dismissed"), "Request dismissed");

  const markHandled = async (req: PaymentRequest, status: "completed" | "dismissed") => {
    const { data: { user } } = await supabase.auth.getUser();
    const { error } = await db.from("subscription_payment_requests")
      .update({ status, handled_by: user?.id, handled_at: new Date().toISOString() })
      .eq("id", req.id);
    if (error) throw error;
  };

  const who = (userId: string) => {
    const p = data?.profiles[userId];
    return (
      <div>
        <div className="font-medium">{p?.business_name || p?.full_name || "Unknown user"}</div>
        <div className="text-xs text-muted-foreground">{p?.email}</div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle>Pending Payments &amp; Requests</CardTitle>
            <CardDescription>
              Customers who say they've paid are listed first, and you get an email for each one.
              Find the payment in CPACharge by its reference or receipt number, then click Payment received.
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" asChild>
            <a href={CPACHARGE_LOGIN_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="mr-2 h-4 w-4" />
              Open CPACharge
            </a>
          </Button>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin" /></div>
          ) : !data?.pending.length ? (
            <p className="py-6 text-center text-sm text-muted-foreground">Nothing waiting.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Requested</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Request</TableHead>
                  <TableHead>Reference</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.pending.map((req) => (
                  <TableRow key={req.id}>
                    <TableCell className="whitespace-nowrap">{format(new Date(req.created_at), "MMM d, yyyy h:mm a")}</TableCell>
                    <TableCell>{who(req.user_id)}</TableCell>
                    <TableCell>
                      {req.request_type === "cancel" ? (
                        <Badge variant="secondary" className="bg-red-100 text-red-700">Cancel plan</Badge>
                      ) : (
                        <div className="space-y-1">
                          <div>{tierName(req.tier)} · {req.billing_cycle}</div>
                          {req.customer_confirmed_at ? (
                            <Badge variant="secondary" className="bg-green-100 text-green-700">
                              Says paid {format(new Date(req.customer_confirmed_at), "MMM d, h:mm a")}
                            </Badge>
                          ) : (
                            <Badge variant="secondary" className="bg-gray-100 text-gray-600">Payment page opened</Badge>
                          )}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {req.reference}
                      {req.receipt_number && (
                        <div className="mt-1 font-sans text-muted-foreground">Receipt #: {req.receipt_number}</div>
                      )}
                    </TableCell>
                    <TableCell className="text-right">{req.amount != null ? `$${Number(req.amount).toFixed(2)}` : "—"}</TableCell>
                    <TableCell className="text-right whitespace-nowrap space-x-2">
                      {req.request_type === "payment" ? (
                        <Button size="sm" onClick={() => activate(req)} disabled={busyId !== null}>
                          {busyId === req.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <><CheckCircle2 className="mr-1 h-4 w-4" />Payment received</>}
                        </Button>
                      ) : (
                        <Button size="sm" variant="destructive" onClick={() => processCancel(req)} disabled={busyId !== null}>
                          {busyId === req.id ? <Loader2 className="h-4 w-4 animate-spin" /> : "Cancel plan"}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => dismiss(req)} disabled={busyId !== null} title="Dismiss (no payment was made)">
                        <XCircle className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Subscriptions</CardTitle>
          <CardDescription>Soonest to expire first. Customers renew from Settings, which adds a new request above.</CardDescription>
        </CardHeader>
        <CardContent>
          {!data?.subscriptions.length ? (
            <p className="py-6 text-center text-sm text-muted-foreground">No paid subscriptions yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Paid through</TableHead>
                  <TableHead>Last reference</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.subscriptions.map((sub) => {
                  const expired = new Date(sub.current_period_end) <= new Date();
                  return (
                    <TableRow key={sub.user_id}>
                      <TableCell>{who(sub.user_id)}</TableCell>
                      <TableCell>{tierName(sub.tier)} · {sub.billing_cycle}</TableCell>
                      <TableCell>
                        <Badge variant="secondary" className={expired ? "bg-red-100 text-red-700" : sub.status === "canceled" ? "bg-gray-100 text-gray-700" : "bg-green-100 text-green-700"}>
                          {expired ? "Expired" : sub.status === "canceled" ? "Canceled" : "Active"}
                        </Badge>
                      </TableCell>
                      <TableCell>{format(new Date(sub.current_period_end), "MMM d, yyyy")}</TableCell>
                      <TableCell className="font-mono text-xs">{sub.payment_reference ?? "—"}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default AdminBilling;
