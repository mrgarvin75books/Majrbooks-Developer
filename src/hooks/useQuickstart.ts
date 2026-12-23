import { useEffect, useMemo, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { isMissingFunctionError } from "@/hooks/useFirm";
import {
  parseChecklist, parseInstructions, summarizeProgress,
  type OnboardingStep, type QuickstartSettings, type StepProgress, type Tutorial,
} from "@/lib/quickstart";
import type { Tables } from "@/integrations/supabase/types";

/** PostgREST error for tables or functions the database doesn't have yet (migration not applied). */
export const isQuickstartMissing = (error: unknown) =>
  isMissingFunctionError(error) || ["PGRST205", "42P01"].includes((error as { code?: string } | null)?.code ?? "");
const retry = (count: number, error: unknown) => !isQuickstartMissing(error) && count < 2;

export const toStep = (r: Tables<"onboarding_steps">): OnboardingStep => ({
  ...r,
  completion_rule: r.completion_rule as OnboardingStep["completion_rule"],
  instructions: parseInstructions(r.instructions),
  checklist: parseChecklist(r.checklist),
});

export function useQuickstartSettings() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["quickstart", "settings"],
    enabled: !!user,
    staleTime: 60_000,
    retry,
    queryFn: async (): Promise<QuickstartSettings | null> => {
      const { data, error } = await supabase.from("quickstart_settings").select("*").maybeSingle();
      if (error) throw error;
      return data;
    },
  });
}

/** The published steps with the signed-in user's progress in their firm. */
export function useQuickstart() {
  const { user, firmId, isClient } = useAuth();
  const enabled = !!user && !!firmId && !isClient;
  const steps = useQuery({
    queryKey: ["quickstart", "steps"],
    enabled,
    staleTime: 60_000,
    retry,
    queryFn: async () => {
      // Admins may also read drafts; the guide shows published steps to everyone.
      const { data, error } = await supabase.from("onboarding_steps").select("*").eq("is_published", true)
        .order("display_order").order("created_at");
      if (error) throw error;
      return (data ?? []).map(toStep);
    },
  });
  // Checks the firm's records each time a Quickstart page opens, so work done
  // elsewhere in the app counts straight away.
  const progress = useQuery({
    queryKey: ["quickstart", "progress", user?.id, firmId],
    enabled,
    retry,
    queryFn: async (): Promise<StepProgress[]> => {
      const { data, error } = await supabase.rpc("quickstart_progress");
      if (error) throw error;
      return data ?? [];
    },
  });
  const byStep = useMemo(() => new Map((progress.data ?? []).map((p) => [p.step_id, p])), [progress.data]);
  const list = useMemo(() => steps.data ?? [], [steps.data]);
  const summary = useMemo(() => summarizeProgress(list, progress.data ?? []), [list, progress.data]);
  return {
    steps: list,
    progressOf: (stepId: string) => byStep.get(stepId) ?? null,
    isDone: (stepId: string) => !!byStep.get(stepId)?.completed_at,
    summary,
    loading: steps.isPending || progress.isPending,
    error: steps.error ?? progress.error,
    refetch: () => Promise.all([steps.refetch(), progress.refetch()]),
  };
}

export function useRefreshProgress() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["quickstart", "progress"] });
}

export function useCheckItem() {
  const refresh = useRefreshProgress();
  return useMutation({
    mutationFn: async (v: { stepId: string; itemId: string; checked: boolean }) => {
      const { data, error } = await supabase.rpc("quickstart_check_item", {
        p_step_id: v.stepId, p_item_id: v.itemId, p_checked: v.checked,
      });
      if (error) throw error;
      return data;
    },
    onSettled: refresh,
  });
}

export function useRecordVideo() {
  const refresh = useRefreshProgress();
  return useMutation({
    retry: 2,
    mutationFn: async (percent: number) => {
      const { data, error } = await supabase.rpc("quickstart_record_video", { p_percent: percent });
      if (error) throw error;
      return data;
    },
    onSuccess: refresh,
  });
}

export function useTutorials(includeDrafts = false) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["quickstart", "tutorials", includeDrafts],
    enabled: !!user,
    staleTime: 60_000,
    retry,
    queryFn: async (): Promise<Tutorial[]> => {
      let q = supabase.from("quickstart_tutorials").select("*").order("display_order").order("created_at");
      if (!includeDrafts) q = q.eq("is_published", true);
      const { data, error } = await q;
      if (error) throw error;
      return data ?? [];
    },
  });
}

/**
 * Tells the Quickstart that a financial statement has loaded for these books.
 * The database decides whether it counts (the books need posted entries).
 * Never gets in the way of the report: failures are ignored.
 */
export function useRecordReportView(
  report: "profit_and_loss" | "balance_sheet" | "cash_flow" | "general_ledger", businessId: string | null, loaded: boolean,
) {
  const refresh = useRefreshProgress();
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (!businessId || !loaded || sent.current === businessId) return;
    sent.current = businessId;
    void supabase.rpc("quickstart_record_report", { p_report: report, p_business_id: businessId })
      .then(({ data }) => { if (data) void refresh(); }, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, businessId, loaded]);
}
