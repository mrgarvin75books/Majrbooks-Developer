import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import type { BankLineStatus } from "@/lib/bankLines";
import type { FileApproval } from "@/lib/fileApproval";

/** Client types offered when classifying a client. Stored as plain text. */
export const CLIENT_TYPES = [
  "Individual",
  "Sole proprietor (Schedule C)",
  "Single-member LLC",
  "Multi-member LLC / Partnership",
  "S corporation",
  "C corporation",
  "Nonprofit",
  "Trust / Estate",
  "Other",
] as const;

export const FIRM_ROLE_LABEL: Record<string, string> = {
  owner: "Main account",
  admin: "Firm admin",
  accountant: "Accountant",
  employee: "Staff",
};

export interface FirmStaffMember {
  user_id: string;
  name: string;
  email: string;
  role: string;
}

export interface FirmDashboardClient {
  id: string;
  client_name: string;
  client_number: string | null;
  business_name: string | null;
  email: string | null;
  status: string;
  client_type: string | null;
  tax_prep_status: string | null;
  assigned_staff_id: string | null;
  assigned_staff_name: string | null;
  transactions: number;
  needs_review: number;
  income: number;
  expenses: number;
  net_profit: number;
  last_import_at: string | null;
  last_activity_at: string | null;
}

export interface FirmDashboardData {
  tax_year: number;
  only_mine: boolean;
  can_view_bookkeeping: boolean;
  available_years: number[];
  totals: {
    clients: number;
    active_clients: number;
    assigned_to_me: number;
    unassigned: number;
    clients_with_activity: number;
    transactions: number;
    income: number;
    expenses: number;
    net_profit: number;
    needs_review: number;
    /** Missing until the consolidated-import update is installed. */
    categorised?: number;
    consolidated?: number;
    transfers: number;
    personal: number;
  };
  expense_breakdown: { category: string; amount: number }[];
  other_expenses: number;
  recent: {
    id: string;
    client_id: string;
    client_name: string;
    date: string;
    description: string;
    amount: number;
    direction: "in" | "out";
    type: "income" | "expense" | "transfer" | "personal" | "needs_review";
    category: string;
    status?: BankLineStatus;
    file_approval?: FileApproval;
  }[];
  review_queue: {
    client_id: string;
    client_name: string;
    needs_review: number;
    assigned_staff_id: string | null;
    assigned_staff_name: string | null;
  }[];
  clients: FirmDashboardClient[];
  own_books: { transactions: number; income: number; expenses: number; net_profit: number };
}

/** PostgREST error for an RPC the database doesn't have yet (migration not applied). */
export const isMissingFunctionError = (error: unknown) => {
  const e = error as { code?: string; message?: string } | null;
  return !!e && (e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(e.message ?? ""));
};

/**
 * The signed-in user's firm, as resolved at sign-in, plus what their firm
 * role lets them do in the UI. The database enforces the same rules.
 */
export function useFirm() {
  const { firm, firmId, user } = useAuth();
  const role = firm?.role ?? "owner";
  return {
    firm,
    firmId,
    isStaff: !!firm && !firm.isOwner,
    role,
    roleLabel: FIRM_ROLE_LABEL[role] ?? "Staff",
    /** Owners, firm admins and accountants can assign clients to staff. */
    canAssignClients: ["owner", "admin", "accountant"].includes(role),
    userId: user?.id ?? null,
  };
}

/** The main account and every linked staff member (for "Assigned staff"). */
export function useFirmStaff() {
  const { firmId } = useAuth();
  return useQuery({
    queryKey: ["firm-staff", firmId],
    enabled: !!firmId,
    staleTime: 60_000,
    queryFn: async (): Promise<FirmStaffMember[]> => {
      const { data, error } = await supabase.rpc("firm_staff");
      if (error) {
        if (isMissingFunctionError(error)) return [];
        throw error;
      }
      return (data ?? []) as FirmStaffMember[];
    },
  });
}

/** The shared firm dashboard for one tax year, from firm_dashboard(). */
export function useFirmDashboard(taxYear: number | null, onlyMine: boolean) {
  const { firmId } = useAuth();
  return useQuery({
    queryKey: ["firm-dashboard", firmId, taxYear, onlyMine],
    enabled: !!firmId,
    staleTime: 30_000,
    retry: (count, error) => !isMissingFunctionError(error) && count < 2,
    queryFn: async (): Promise<FirmDashboardData> => {
      const { data, error } = await supabase.rpc("firm_dashboard", {
        p_tax_year: taxYear,
        p_only_mine: onlyMine,
      });
      if (error) throw error;
      return data as unknown as FirmDashboardData;
    },
  });
}
