import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { isQuickstartMissing } from "@/hooks/useQuickstart";
import type { QuickstartSettings } from "@/lib/quickstart";

export interface QuickstartPreview extends QuickstartSettings {
  features: { title: string; detail: string }[];
  steps: { title: string; summary: string }[];
}

/** What visitors may see before signing up. Works signed out; holds no account data. */
export function useQuickstartPreview() {
  return useQuery({
    queryKey: ["quickstart", "preview"],
    staleTime: 60_000,
    retry: (count, error) => !isQuickstartMissing(error) && count < 2,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("public_quickstart_preview");
      if (error) throw error;
      return data as unknown as QuickstartPreview | null;
    },
  });
}
