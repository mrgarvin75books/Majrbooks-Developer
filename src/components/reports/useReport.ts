import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useBooks } from "@/contexts/BooksContext";
import { supabase } from "@/integrations/supabase/client";
import { formatIsoDate, isValidIso, periodLabel, presetRange, todayIso, type Comparison, type PeriodPreset } from "@/lib/reportPeriods";
import type { Basis, ReportMeta } from "@/lib/reports";

/** Data and filter state shared by the report pages. */

export interface ReportContext {
  business_id: string;
  books_name: string;
  firm_name: string;
  client_id: string | null;
  client_name: string | null;
  accounting_method: Basis;
  fiscal_year_start_month: number;
  lock_date: string | null;
}

/** Firm, client and books names plus the books' basis and fiscal year. */
export function useReportContext(businessId: string | null) {
  return useQuery({
    queryKey: ["report-context", businessId],
    enabled: !!businessId,
    staleTime: 60_000,
    queryFn: async (): Promise<ReportContext | null> => {
      const { data, error } = await supabase.rpc("report_context", { p_business_id: businessId as string });
      if (error) throw error;
      return ((data ?? [])[0] as ReportContext | undefined) ?? null;
    },
  });
}

export interface ReportFilters {
  preset: PeriodPreset;
  from: string;
  to: string;
  comparison: Comparison;
  /** null = the books' own method. */
  basis: Basis | null;
}

export function useReportFilters(initial: Partial<ReportFilters> = {}, fyStartMonth = 1) {
  const today = todayIso();
  const [filters, setFilters] = useState<ReportFilters>(() => {
    const preset = initial.preset ?? "this_year";
    const range = preset === "custom" ? { from: initial.from ?? today, to: initial.to ?? today } : presetRange(preset, today, fyStartMonth);
    return { preset, comparison: "none", basis: null, ...range, ...initial };
  });
  const valid = isValidIso(filters.from) && isValidIso(filters.to) && filters.from <= filters.to;
  const setPreset = (preset: PeriodPreset, fy = fyStartMonth) => setFilters((f) =>
    preset === "custom" ? { ...f, preset } : { ...f, preset, ...presetRange(preset, today, fy) });
  return { filters, setFilters, setPreset, valid };
}

/** The books in use, with the names the report header needs. */
export function useReportBooks() {
  const { books, loading } = useBooks();
  const businessId = books?.business_id ?? null;
  const ctx = useReportContext(businessId);
  return { businessId, books, ctx: ctx.data ?? null, ctxLoading: ctx.isLoading || loading };
}

export function reportMeta(ctx: ReportContext | null, period: string, basis: Basis): ReportMeta | null {
  if (!ctx) return null;
  return { firmName: ctx.firm_name, clientName: ctx.client_name, booksName: ctx.books_name, period, basis, generatedAt: new Date() };
}

export function periodText(mode: "period" | "asOf", from: string, to: string): string {
  if (!isValidIso(to) || (mode === "period" && !isValidIso(from))) return "";
  return mode === "asOf" ? `As of ${formatIsoDate(to)}` : `${formatIsoDate(from)} to ${formatIsoDate(to)} (${periodLabel(from, to)})`;
}

/** Columns query string for linking to the general ledger. */
export function glLink(accountId: string, from: string, to: string, basis: Basis): string {
  const q = new URLSearchParams({ account: accountId, from, to, basis });
  return `/general-ledger?${q.toString()}`;
}

export function useStableMeta(ctx: ReportContext | null, period: string, basis: Basis, dataKey: unknown): ReportMeta | null {
  // generatedAt follows the data, not every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => reportMeta(ctx, period, basis), [ctx, period, basis, dataKey]);
}

/** Books, header context, filters and the basis in effect, for a report page. */
export function useReportSetup(initial: Partial<ReportFilters>) {
  const { businessId, ctx, ctxLoading } = useReportBooks();
  const fy = ctx?.fiscal_year_start_month ?? 1;
  const f = useReportFilters(initial, fy);
  const { filters, setPreset } = f;
  // Presets follow the books' fiscal year once it is known.
  useEffect(() => {
    if (filters.preset !== "custom") setPreset(filters.preset, fy);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fy, businessId]);
  const basis: Basis = filters.basis ?? ctx?.accounting_method ?? "accrual";
  return { businessId, ctx, ctxLoading, ...f, basis, setPreset: (p: PeriodPreset) => setPreset(p, fy) };
}

/** Footnotes a cash-basis report needs (entries kept as posted). */
export function useBasisNotes(businessId: string | null, basis: string, from: string | null, to: string, valid: boolean): string[] | null {
  const q = useQuery({
    queryKey: ["report", "basis-notes", businessId, from, to],
    enabled: !!businessId && basis === "cash" && valid,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_basis_notes", { p_business_id: businessId as string, p_from: from, p_to: to });
      if (error) throw error;
      return (data ?? [])[0] ?? null;
    },
  });
  if (basis !== "cash") return [];
  if (!q.data) return q.isLoading ? null : [];
  const out = ["Cash basis: invoice income and sales tax are counted when payments are received, in proportion to the amount paid; accounts receivable is left out."];
  if (q.data.arap_entries_as_posted > 0) {
    out.push(`${q.data.arap_entries_as_posted} journal ${q.data.arap_entries_as_posted === 1 ? "entry touches" : "entries touch"} accounts receivable or payable directly and ${q.data.arap_entries_as_posted === 1 ? "is" : "are"} reported as posted.`);
  }
  if (q.data.payments_without_invoice > 0) {
    out.push(`${q.data.payments_without_invoice} payment${q.data.payments_without_invoice === 1 ? "" : "s"} could not be traced to an invoice and ${q.data.payments_without_invoice === 1 ? "is" : "are"} counted in full as sales.`);
  }
  return out;
}
