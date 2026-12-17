import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Clock, FilePen, FileText, Repeat } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatMoney, toCents } from "@/lib/money";
import { periodLabel, presetRange, todayIso } from "@/lib/reportPeriods";

type TilePeriod = "this_month" | "this_quarter" | "this_year" | "last_year" | "all";
const PERIOD_LABEL: Record<TilePeriod, string> = {
  this_month: "This month",
  this_quarter: "This quarter",
  this_year: "This year",
  last_year: "Last year",
  all: "All time",
};

function range(p: TilePeriod, today: string): { from: string | null; to: string | null } {
  return p === "all" ? { from: null, to: null } : presetRange(p, today);
}

interface Tile {
  label: string;
  value: string;
  sub: string;
  icon: LucideIcon;
  tone: string;
  to?: string;
}

/**
 * The six invoice tiles from invoice_dashboard(): invoiced and paid in the
 * chosen period; outstanding, overdue and drafts as of today; recurring
 * revenue per month from active schedules.
 */
export function InvoiceDashboardTiles() {
  const { firmId } = useAuth();
  const navigate = useNavigate();
  const [period, setPeriod] = useState<TilePeriod>("this_year");
  const today = todayIso();
  const { from, to } = range(period, today);
  const asOf = today;

  const q = useQuery({
    queryKey: ["invoice-dashboard", firmId, from, to, asOf],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("invoice_dashboard", { p_from: from, p_to: to && to > asOf ? asOf : to, p_as_of: asOf });
      if (error) throw error;
      return (data ?? [])[0] ?? null;
    },
  });

  const d = q.data;
  const count = (n: number | undefined, one: string, many: string) => `${n ?? 0} ${(n ?? 0) === 1 ? one : many}`;
  const periodText = period === "all" ? "All time" : periodLabel(from as string, to as string);
  const tiles: Tile[] = d ? [
    { label: "Total invoiced", value: formatMoney(toCents(d.total_invoiced)), sub: `${count(d.invoiced_count, "invoice", "invoices")} · ${periodText}`, icon: FileText, tone: "text-primary" },
    { label: "Total paid", value: formatMoney(toCents(d.total_paid)), sub: `Received, less refunds · ${periodText}`, icon: CheckCircle2, tone: "text-emerald-600", to: "/invoices?status=paid" },
    { label: "Outstanding", value: formatMoney(toCents(d.outstanding)), sub: `${count(d.outstanding_count, "open invoice", "open invoices")} today`, icon: Clock, tone: "text-sky-600", to: "/invoices?status=outstanding" },
    { label: "Overdue", value: formatMoney(toCents(d.overdue)), sub: `${count(d.overdue_count, "invoice", "invoices")} past due`, icon: AlertTriangle, tone: "text-destructive", to: "/ar-aging" },
    { label: "Draft", value: formatMoney(toCents(d.draft_amount)), sub: `${count(d.draft_count, "draft", "drafts")} not yet sent`, icon: FilePen, tone: "text-muted-foreground", to: "/invoices?status=draft" },
    { label: "Recurring revenue", value: `${formatMoney(toCents(d.recurring_monthly))}/mo`, sub: `${count(d.recurring_count, "active schedule", "active schedules")}`, icon: Repeat, tone: "text-violet-600", to: "/recurring-invoices" },
  ] : [];

  return (
    <section aria-label="Invoice summary" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Invoiced and paid for the period; the rest as of today.</p>
        <Select value={period} onValueChange={(v) => setPeriod(v as TilePeriod)}>
          <SelectTrigger className="w-[160px]" aria-label="Summary period"><SelectValue /></SelectTrigger>
          <SelectContent>
            {(Object.keys(PERIOD_LABEL) as TilePeriod[]).map((p) => <SelectItem key={p} value={p}>{PERIOD_LABEL[p]}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {q.isError ? (
        <p className="text-sm text-destructive">The summary could not be loaded: {ledgerErrorMessage(q.error)}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          {q.isLoading || !d
            ? Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[104px]" />)
            : tiles.map((t) => (
              <Card
                key={t.label}
                className={t.to ? "cursor-pointer transition-colors hover:bg-muted/40" : undefined}
                onClick={t.to ? () => navigate(t.to as string) : undefined}
                role={t.to ? "link" : undefined}
                aria-label={t.to ? `${t.label}: ${t.value}` : undefined}
              >
                <CardContent className="p-4 space-y-1">
                  <div className="flex items-center justify-between text-sm text-muted-foreground">
                    <span>{t.label}</span>
                    <t.icon className={`h-4 w-4 ${t.tone}`} />
                  </div>
                  <p className="text-2xl font-semibold tabular-nums" data-testid={`tile-${t.label}`}>{t.value}</p>
                  <p className="text-xs text-muted-foreground truncate" title={t.sub}>{t.sub}</p>
                </CardContent>
              </Card>
            ))}
        </div>
      )}
    </section>
  );
}
