import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { isNotInstalled } from "@/hooks/useFinancialIntelligence";
import type { BankConnectionList, MyBankConnection } from "@/lib/bankConnections";

const retry = (count: number, err: unknown) => !isNotInstalled(err) && count < 2;

/** Whether bank connections are switched on. Off, or not installed, hides every link to them. */
export function useBankFeedOn(): boolean {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["bank-feed-on", user?.id], enabled: !!user, retry, staleTime: Infinity,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("bank_feed_on");
      if (error) throw error;
      return data === true;
    },
  }).data ?? false;
}

export function useBankConnections(businessId: string | null) {
  return useQuery({
    queryKey: ["fi", "banks", businessId], enabled: !!businessId, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("bank_connections_list", { p_business_id: businessId as string });
      if (error) throw error;
      return data as unknown as BankConnectionList;
    },
  });
}

/** The signed-in client's own requests and connections. */
export function useMyBanks(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["my-banks", user?.id], enabled: enabled && !!user, retry,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("my_bank_connections");
      if (error) throw error;
      return (data as unknown as { connections: MyBankConnection[] }).connections;
    },
  });
}

/** Calls the bank server function; a problem comes back as a message for the user. */
export async function bankAction<T = { ok: true }>(action: string, connectionId: string, extra: Record<string, unknown> = {}): Promise<{ data: T | null; error: Error | null }> {
  const { data, error } = await supabase.functions.invoke("bank-connections", { body: { action, connection_id: connectionId, ...extra } });
  if (!error) return { data: data as T, error: null };
  const body = await (error as { context?: Response }).context?.json?.().catch(() => null) as { error?: unknown } | null | undefined;
  return { data: null, error: new Error(typeof body?.error === "string" ? body.error : "The bank service can't be reached right now. Please try again in a few minutes.") };
}
