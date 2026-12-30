import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import type { ExpenseRow, Finding, FiRole, MonthRow, Overview, Severity } from "@/lib/financialIntelligence";

/** Reads and actions of Financial Intelligence. Permissions are enforced by the database. */

const KEY = "fi";

/** True when the database update for this module isn't installed yet. */
export function isNotInstalled(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "PGRST202" || e?.code === "PGRST205" || e?.code === "42883" || e?.code === "42P01"
    || /could not find the (function|table)/i.test(e?.message ?? "");
}
const retry = (count: number, err: unknown) => !isNotInstalled(err) && count < 2;

export interface PortfolioRow {
  business_id: string; client_id: string | null; name: string; kind: "firm" | "client"; role: FiRole;
  last_run_at: string | null; run_status: string | null;
  completeness: { books_through?: string } | null;
  metrics: Overview["run"] extends infer R ? (R extends { metrics: infer M } ? M | null : null) : null;
  open_count: number; worst: Severity | null; critical_count: number; high_count: number; drafts: number;
}

export function usePortfolio() {
  const { user } = useAuth();
  return useQuery({
    queryKey: [KEY, "portfolio", user?.id], enabled: !!user, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_portfolio");
      if (error) throw error;
      return (data ?? []) as unknown as PortfolioRow[];
    },
  });
}

export function useOverview(businessId: string | null) {
  return useQuery({
    queryKey: [KEY, "overview", businessId], enabled: !!businessId, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_overview", { p_business_id: businessId as string });
      if (error) throw error;
      return data as unknown as Overview;
    },
  });
}

export function useMonthly(businessId: string | null, range: { from: string; to: string } | null) {
  return useQuery({
    queryKey: [KEY, "monthly", businessId, range?.from, range?.to], enabled: !!businessId && !!range, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_monthly", { p_business_id: businessId as string, p_from: range!.from, p_to: range!.to });
      if (error) throw error;
      return (data ?? []) as MonthRow[];
    },
  });
}

export function useExpenses(businessId: string | null, range: { from: string; to: string } | null) {
  return useQuery({
    queryKey: [KEY, "expenses", businessId, range?.from, range?.to], enabled: !!businessId && !!range, retry,
    queryFn: async () => {
      // The API returns at most 1,000 rows at a time; long periods have more.
      const all: ExpenseRow[] = [];
      for (;;) {
        const { data, error } = await supabase.rpc("fi_expenses", { p_business_id: businessId as string, p_from: range!.from, p_to: range!.to })
          .order("month").order("account_id").range(all.length, all.length + 999);
        if (error) throw error;
        all.push(...((data ?? []) as ExpenseRow[]));
        if ((data?.length ?? 0) < 1000) return all;
      }
    },
  });
}

export function usePayees(businessId: string | null, range: { from: string; to: string } | null) {
  return useQuery({
    queryKey: [KEY, "payees", businessId, range?.from, range?.to], enabled: !!businessId && !!range, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_payees", { p_business_id: businessId as string, p_from: range!.from, p_to: range!.to });
      if (error) throw error;
      return data ?? [];
    },
  });
}

const FINDING_COLUMNS = "id, business_id, client_id, check_key, period, category, severity, title, what_detected, why_it_matters, possible_impact, staff_action, "
  + "status, assigned_to, reviewed_by, reviewed_at, closed_reason, closed_at, first_detected_at, last_detected_at, cleared_at";

export interface FindingFilters {
  /** null = every client the person can see. */
  businessId: string | null;
  category?: string | null;
  severity?: string | null;
  /** A status, "open" (not resolved or dismissed) or null for all. */
  status?: string | null;
  from?: string | null;
  to?: string | null;
  assignedTo?: string | null;
}
export const FINDING_LIMIT = 300;

export function useFindings(f: FindingFilters, enabled = true) {
  return useQuery({
    queryKey: [KEY, "findings", f], enabled, retry,
    queryFn: async () => {
      let q = supabase.from("fi_findings").select(FINDING_COLUMNS).order("last_detected_at", { ascending: false }).limit(FINDING_LIMIT);
      if (f.businessId) q = q.eq("business_id", f.businessId);
      if (f.category) q = q.eq("category", f.category);
      if (f.severity) q = q.eq("severity", f.severity);
      if (f.assignedTo) q = q.eq("assigned_to", f.assignedTo);
      if (f.status === "open") q = q.not("status", "in", "(resolved,dismissed)");
      else if (f.status) q = q.eq("status", f.status);
      // Dates are the person's own calendar days.
      if (f.from) q = q.gte("first_detected_at", new Date(`${f.from}T00:00:00`).toISOString());
      if (f.to) q = q.lte("first_detected_at", new Date(`${f.to}T23:59:59.999`).toISOString());
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []) as unknown as Finding[];
    },
  });
}

export function useFinding(id: string | null) {
  return useQuery({
    queryKey: [KEY, "finding", id], enabled: !!id, retry,
    queryFn: async () => {
      const [f, ev, hist, recs] = await Promise.all([
        supabase.from("fi_findings").select(`${FINDING_COLUMNS}, facts`).eq("id", id as string).maybeSingle(),
        supabase.from("fi_finding_evidence").select("*").eq("finding_id", id as string).order("sort"),
        supabase.from("fi_finding_events").select("*").eq("finding_id", id as string).order("created_at", { ascending: false }),
        supabase.from("fi_recommendations").select("*").eq("finding_id", id as string).order("created_at", { ascending: false }),
      ]);
      const error = f.error ?? ev.error ?? hist.error ?? recs.error;
      if (error) throw error;
      return { finding: f.data as unknown as Finding | null, evidence: ev.data ?? [], events: hist.data ?? [], recommendations: recs.data ?? [] };
    },
  });
}

export function useAssignees(businessId: string | null) {
  return useQuery({
    queryKey: [KEY, "assignees", businessId], enabled: !!businessId, staleTime: 300_000, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_assignees", { p_business_id: businessId as string });
      if (error) throw error;
      return data ?? [];
    },
  });
}

/** Runs an action, then refreshes everything this module shows. */
export function useFiAction() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ run }: { run: () => PromiseLike<{ error: unknown }>; success?: string }) => {
      const { error } = await run();
      if (error) throw error;
    },
    onSuccess: async (_d, v) => {
      await queryClient.invalidateQueries({ queryKey: [KEY] });
      if (v.success) toast({ title: v.success });
    },
    onError: (err) => toast({ title: "That didn't work", description: ledgerErrorMessage(err), variant: "destructive" }),
  });
}
