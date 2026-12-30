import { type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuth } from "@/contexts/AuthContext";
import { useFiAction, isNotInstalled } from "@/hooks/useFinancialIntelligence";
import { useBankFeedOn } from "@/hooks/useBankConnections";
import { useAiOn } from "@/hooks/useAiInsights";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { supabase } from "@/integrations/supabase/client";
import { formatIsoDate } from "@/lib/reportPeriods";
import type { Overview } from "@/lib/financialIntelligence";
import { cn } from "@/lib/utils";
import { SettingsDialog } from "./SettingsDialog";

const TABS = [
  ["/financial-intelligence", "Overview"],
  ["/financial-intelligence/alerts", "Alerts"],
  ["/financial-intelligence/risk", "Fraud and risk"],
  ["/financial-intelligence/cash-flow", "Cash flow"],
  ["/financial-intelligence/expenses", "Expense analysis"],
  ["/financial-intelligence/receivables", "Receivables"],
  ["/financial-intelligence/payables", "Payables"],
  ["/financial-intelligence/health", "Financial health"],
] as const;
/** Shown only where bank connections are switched on. */
const BANK_TAB = ["/financial-intelligence/banks", "Bank connections"] as const;

/** Shown only where AI insights are switched on. */
const AI_TAB = ["/financial-intelligence/insights", "AI insights"] as const;

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

interface Props {
  title: string;
  description: string;
  children: ReactNode;
  /** Page filters, shown in one row under the tabs. */
  filters?: ReactNode;
  /** The chosen books' overview; leave out on pages about every client. */
  businessId?: string | null;
  overview?: Overview | null;
  error?: unknown;
  showPicker?: boolean;
}

/** Title, books picker, tabs and analysis status shared by the module's pages. */
export function FiShell({ title, description, children, filters, businessId, overview, error, showPicker = true }: Props) {
  const { pathname } = useLocation();
  const { isStaff } = useAuth();
  const { hasModuleAccess, isLoading } = usePermissions();
  const action = useFiAction();
  const allowed = !isStaff || hasModuleAccess("financial_intelligence");
  const run = overview?.run;
  const banksOn = useBankFeedOn();
  const aiOn = useAiOn();

  return (
    <Layout>
      <div className="mx-auto max-w-[1400px] space-y-6">
        <header className="rounded-xl text-white overflow-hidden" style={{ backgroundColor: "hsl(var(--brand-navy))" }}>
          <div className="flex flex-wrap items-start justify-between gap-4 p-5 sm:p-6">
            <div>
              <p className="text-xs font-semibold" style={{ color: "hsl(var(--brand-lime))" }}>Financial Intelligence</p>
              <h1 className="mt-1 text-2xl sm:text-3xl font-bold">{title}</h1>
              <p className="mt-1 max-w-2xl text-sm text-white/75">{description}</p>
            </div>
            {showPicker && allowed && <BooksPicker className="[&>span]:text-white/75 [&_button]:bg-white [&_button]:text-slate-900 max-w-full [&_button]:max-w-[70vw]" />}
          </div>
          <nav aria-label="Financial Intelligence pages" className="flex overflow-x-auto border-t border-white/15 px-3 sm:px-4">
            {[...TABS, ...(aiOn ? [AI_TAB] : []), ...(banksOn ? [BANK_TAB] : [])].map(([path, label]) => (
              <Link key={path} to={path} aria-current={pathname === path ? "page" : undefined}
                className={cn("whitespace-nowrap border-b-2 px-3 py-3 text-sm transition-colors",
                  pathname === path ? "font-semibold text-white" : "border-transparent text-white/70 hover:text-white")}
                style={pathname === path ? { borderColor: "hsl(var(--brand-lime))" } : undefined}>
                {label}
              </Link>
            ))}
          </nav>
        </header>

        {!allowed ? (
          !isLoading && <Alert><AlertCircle className="h-4 w-4" /><AlertDescription>You don't have access to Financial Intelligence. Ask your firm's owner to turn it on in User permissions.</AlertDescription></Alert>
        ) : (
          <>
            <BooksUnavailable />
            {overview && businessId && (
              <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <p className="text-muted-foreground" data-testid="fi-status">
                  {run ? <>Last analysis: <span className="text-foreground">{when(run.at)}</span></> : "These books have not been analyzed yet."}
                  {overview.window.books_through && <> · Books recorded through <span className="text-foreground">{formatIsoDate(overview.window.books_through)}</span></>}
                  {run && overview.books_changed && <> · <span className="text-foreground">The books have changed since then</span></>}
                </p>
                <div className="flex gap-2">
                  {overview.role === "manage" && <SettingsDialog businessId={businessId} />}
                  {overview.role !== "view" && (
                    <Button size="sm" disabled={action.isPending}
                      onClick={() => action.mutate({ run: () => supabase.rpc("fi_run_analysis", { p_business_id: businessId }), success: "Analysis finished" })}>
                      {action.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                      {run ? "Run again" : "Run analysis"}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {overview?.last_failed_at && (
              <Alert variant="destructive"><AlertCircle className="h-4 w-4" /><AlertDescription>
                The analysis on {when(overview.last_failed_at)} did not finish. The results below are from the one before.
              </AlertDescription></Alert>
            )}
            {filters && <div className="flex flex-wrap items-end gap-3">{filters}</div>}
            {error ? (
              <Alert variant="destructive"><AlertCircle className="h-4 w-4" /><AlertDescription>
                {isNotInstalled(error)
                  ? "This page needs a database update that isn't installed yet. Ask your administrator to run the newest files in supabase/install."
                  : ledgerErrorMessage(error)}
              </AlertDescription></Alert>
            ) : children}
          </>
        )}
      </div>
    </Layout>
  );
}
