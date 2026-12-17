import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useCurrentBusiness } from "@/hooks/useCurrentBusiness";

export interface InvoiceAccount {
  id: string;
  name: string;
  account_number: string | null;
  system_key: string | null;
}

/**
 * Accounts of the firm's own books that invoices use: income accounts (one
 * per line, Sales by default) and the accounts money can be received into
 * (bank accounts and Undeposited Funds). The server checks the same rules.
 */
export function useInvoiceAccounts() {
  const { business } = useCurrentBusiness();
  const businessId = business?.business_id;
  return useQuery({
    queryKey: ["invoice-accounts", businessId],
    enabled: !!businessId,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("chart_of_accounts")
        .select("id, name, account_number, system_key, account_class, is_bank_account")
        .eq("business_id", businessId as string)
        .eq("is_active", true)
        .is("archived_at", null)
        .order("account_number", { nullsFirst: false })
        .order("name");
      if (error) throw error;
      const rows = data ?? [];
      const pick = ({ id, name, account_number, system_key }: (typeof rows)[number]): InvoiceAccount => ({ id, name, account_number, system_key });
      return {
        income: rows.filter((a) => a.account_class === "income").map(pick),
        deposit: rows.filter((a) => a.is_bank_account || a.system_key === "undeposited_funds").map(pick),
      };
    },
  });
}

export const accountLabel = (a: InvoiceAccount) => (a.account_number ? `${a.account_number} · ${a.name}` : a.name);
