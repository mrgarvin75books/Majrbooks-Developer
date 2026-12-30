import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { isNotInstalled } from "@/hooks/useFinancialIntelligence";
import type { FiRole } from "@/lib/financialIntelligence";

/** AI insights of Financial Intelligence. Permissions and limits are enforced by the database. */

const retry = (count: number, err: unknown) => !isNotInstalled(err) && count < 2;

export interface AiStatus { role: FiRole; available: boolean; enabled: boolean; used: number; limit: number; max_limit: number; running: boolean }
export interface InsightFigure { label: string; value: string; finding_id: string | null }
export interface Insight {
  id: string; title: string; explanation: string; next_step: string; client_text: string | null; figures: InsightFigure[]; finding_ids: string[];
  status: "draft" | "approved"; edited: boolean; decided_at: string | null; created_at: string;
}

/** Whether AI insights are switched on for the platform. */
export function useAiOn(): boolean {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["fi-ai-on", user?.id], enabled: !!user, retry, staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_ai_on");
      if (error) throw error;
      return data === true;
    },
  }).data ?? false;
}

export function useAiStatus(businessId: string | null) {
  return useQuery({
    queryKey: ["fi", "ai-status", businessId], enabled: !!businessId, retry,
    refetchInterval: (q) => (q.state.data as AiStatus | undefined)?.running ? 5000 : false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_ai_status", { p_business_id: businessId as string });
      if (error) throw error;
      return data as unknown as AiStatus;
    },
  });
}

/** Drafts and approved insights, newest first. */
export function useInsights(businessId: string | null) {
  return useQuery({
    queryKey: ["fi", "insights", businessId], enabled: !!businessId, retry,
    queryFn: async () => {
      const { data, error } = await supabase.from("fi_insights").select("id, title, explanation, next_step, client_text, figures, finding_ids, status, edited, decided_at, created_at, position")
        .eq("business_id", businessId as string).in("status", ["draft", "approved"]).order("created_at", { ascending: false }).order("position").limit(100);
      if (error) throw error;
      return (data ?? []) as unknown as Insight[];
    },
  });
}

export function useWriteInsights(businessId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke("financial-insights", { body: { business_id: businessId } });
      if (!error) return (data as { insights: number }).insights;
      const body = await (error as { context?: Response }).context?.json?.().catch(() => null) as { error?: unknown } | null | undefined;
      throw new Error(typeof body?.error === "string" ? body.error : "The AI service can't be reached right now. Please try again in a few minutes.");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["fi"] }),
  });
}
