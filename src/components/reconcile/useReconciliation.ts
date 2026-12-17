import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { ReconAccount, ReconLine, ReconSummary } from "@/lib/reconciliation";

/** Data hooks for the reconciliation screens. Every figure comes from the database. */

export const reconKeys = {
  accounts: (businessId: string | null) => ["recon-accounts", businessId] as const,
  history: (accountId: string | null) => ["recon-history", accountId] as const,
  summary: (id: string | null) => ["recon-summary", id] as const,
  lines: (id: string | null) => ["recon-lines", id] as const,
};

export function useReconAccounts(businessId: string | null) {
  return useQuery({
    queryKey: reconKeys.accounts(businessId),
    enabled: !!businessId,
    queryFn: async (): Promise<ReconAccount[]> => {
      const { data, error } = await supabase.rpc("reconciliation_accounts", { p_business_id: businessId as string });
      if (error) throw error;
      return (data ?? []) as ReconAccount[];
    },
  });
}

export interface ReconHistoryRow {
  id: string;
  period_start: string | null;
  period_end: string;
  statement_beginning_balance: number;
  statement_ending_balance: number;
  status: string;
  adjustment_entry_id: string | null;
  completed_at: string | null;
}

export function useReconHistory(accountId: string | null) {
  return useQuery({
    queryKey: reconKeys.history(accountId),
    enabled: !!accountId,
    queryFn: async (): Promise<ReconHistoryRow[]> => {
      const { data, error } = await supabase.from("bank_reconciliations")
        .select("id, period_start, period_end, statement_beginning_balance, statement_ending_balance, status, adjustment_entry_id, completed_at")
        .eq("account_id", accountId as string)
        .order("period_end", { ascending: false });
      if (error) throw error;
      return (data ?? []) as ReconHistoryRow[];
    },
  });
}

export function useReconSummary(id: string | null) {
  return useQuery({
    queryKey: reconKeys.summary(id),
    enabled: !!id,
    queryFn: async (): Promise<ReconSummary | null> => {
      const { data, error } = await supabase.rpc("reconciliation_summary", { p_reconciliation_id: id as string });
      if (error) throw error;
      return ((data ?? [])[0] as ReconSummary | undefined) ?? null;
    },
  });
}

export function useReconLines(id: string | null) {
  return useQuery({
    queryKey: reconKeys.lines(id),
    enabled: !!id,
    queryFn: async (): Promise<ReconLine[]> => {
      const { data, error } = await supabase.rpc("reconciliation_lines", { p_reconciliation_id: id as string });
      if (error) throw error;
      return (data ?? []) as ReconLine[];
    },
  });
}

/** True when the error says the step D database update isn't installed. */
export function isMissingReconciliation(error: unknown): boolean {
  const e = error as { message?: string; code?: string } | null;
  return /could not find the function|PGRST202|42883|bank_reconciliations/i.test(`${e?.message ?? ""} ${e?.code ?? ""}`)
    && !/^[A-Z_]+:/.test(e?.message ?? "");
}
