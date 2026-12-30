import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { isNotInstalled } from "@/hooks/useFinancialIntelligence";
import type { ArapDetail, ArapKind, ArapList } from "@/lib/arap";

const retry = (count: number, err: unknown) => !isNotInstalled(err) && count < 2 && !/NOT_FOUND/.test((err as Error)?.message ?? "");

export function useArapList(businessId: string | null, kind: ArapKind, closed: boolean) {
  return useQuery({
    queryKey: ["fi", "arap", businessId, kind, closed], enabled: !!businessId, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("arap_list", { p_business_id: businessId as string, p_kind: kind, p_closed: closed });
      if (error) throw error;
      return data as unknown as ArapList;
    },
  });
}

export function useArapDocument(id: string | null) {
  return useQuery({
    queryKey: ["fi", "arap-doc", id], enabled: !!id, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("arap_document", { p_document_id: id as string });
      if (error) throw error;
      return data as unknown as ArapDetail;
    },
  });
}
