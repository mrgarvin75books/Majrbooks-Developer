import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

export interface BillingClient { id: string; client_name: string; business_name: string | null; email: string | null }
export interface TaxRateOption { id: string; name: string; rate: number }

export const billingClientLabel = (c: BillingClient) => c.business_name?.trim() || c.client_name;

/** The firm's clients, for client pickers on billing screens. */
export function useBillingClients() {
  const { firmId } = useAuth();
  return useQuery({
    queryKey: ["invoice-clients", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("clients")
        .select("id, client_name, business_name, email").eq("user_id", firmId as string).order("client_name");
      if (error) throw error;
      return (data ?? []) as BillingClient[];
    },
  });
}

/** The firm's active sales tax rates. */
export function useTaxRates() {
  const { firmId } = useAuth();
  return useQuery({
    queryKey: ["tax-rates", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.from("tax_rates")
        .select("id, name, rate").eq("user_id", firmId as string).eq("is_active", true).order("name");
      if (error) throw error;
      return (data ?? []) as TaxRateOption[];
    },
  });
}
