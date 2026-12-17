import { Fragment, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import Layout from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ExportMenu } from "@/components/reports/ReportShell";
import { formatMoney, toCents } from "@/lib/money";
import { AGING_BUCKETS, AGING_LABEL, formatInvoiceDate, todayISO } from "@/lib/invoices";
import { agingDoc, summarizeAging, type AgingRow } from "@/lib/billing";
import { formatIsoDate } from "@/lib/reportPeriods";
import type { ReportMeta } from "@/lib/reports";

/**
 * Accounts receivable aging: what each client owes as of a date, by days past
 * due, with the invoices behind it, checked against Accounts Receivable in
 * the ledger. Figures come from ar_aging() and ar_summary().
 */
const ArAging = () => {
  const { firmId, firm } = useAuth();
  const navigate = useNavigate();
  const [asOf, setAsOf] = useState(todayISO());
  const [view, setView] = useState<"summary" | "detail">("summary");
  const [open, setOpen] = useState<Set<string>>(new Set());

  const aging = useQuery({
    queryKey: ["ar-aging", firmId, asOf],
    enabled: !!firmId && !!asOf,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("ar_aging", { p_as_of: asOf });
      if (error) throw error;
      return (data ?? []) as unknown as AgingRow[];
    },
  });
  const summary = useQuery({
    queryKey: ["ar-summary", firmId, asOf],
    enabled: !!firmId && !!asOf,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("ar_summary", { p_as_of: asOf });
      if (error) throw error;
      return (data ?? [])[0] ?? null;
    },
  });

  const s = useMemo(() => summarizeAging(aging.data ?? []), [aging.data]);
  const overdue = s.total - s.totals.current;
  const legacy = summary.data ? toCents(summary.data.legacy_paid) : 0;
  const other = summary.data ? toCents(summary.data.other_difference) : 0;
  const ledger = summary.data ? toCents(summary.data.ledger_ar) : 0;

  const notes: string[] = [];
  if (summary.data) {
    notes.push(`Accounts Receivable in the ledger: ${formatMoney(ledger)}.`);
    if (legacy) notes.push(`Includes ${formatMoney(legacy)} on ${summary.data.legacy_paid_count} invoice(s) marked paid before payments were recorded (not in this aging).`);
    if (other) notes.push(`Includes ${formatMoney(other, { parentheses: true })} posted to Accounts Receivable other than by invoices and payments.`);
  }
  const doc = aging.data ? agingDoc(s, view === "detail", notes) : null;
  const meta: ReportMeta | null = firm ? {
    firmName: firm.name, clientName: null, booksName: firm.name, period: `As of ${formatIsoDate(asOf)}`,
    basis: "accrual", basisText: "Open invoices by days past due", generatedAt: new Date(),
  } : null;

  const toggle = (key: string) => setOpen((o) => { const n = new Set(o); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const expanded = (key: string) => view === "detail" || open.has(key);

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-4xl font-bold mb-2">Accounts receivable aging</h1>
            <p className="text-muted-foreground">What clients owe, by how long it has been past due</p>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="aging-as-of" className="text-xs">As of</Label>
              <Input id="aging-as-of" type="date" className="w-[160px]" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} />
            </div>
            <ToggleGroup type="single" value={view} onValueChange={(v) => v && setView(v as "summary" | "detail")} variant="outline">
              <ToggleGroupItem value="summary">Summary</ToggleGroupItem>
              <ToggleGroupItem value="detail">Detail</ToggleGroupItem>
            </ToggleGroup>
            <ExportMenu doc={doc} meta={meta} />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: "Total receivable", value: s.total, id: "total" },
            { label: "Overdue", value: overdue, id: "overdue" },
            { label: "Over 90 days", value: s.totals.over_90, id: "over90" },
            { label: "Clients with a balance", value: null, count: s.clients.length, id: "clients" },
          ].map((t) => (
            <Card key={t.id}><CardContent className="p-4">
              <p className="text-sm text-muted-foreground">{t.label}</p>
              {aging.isLoading ? <Skeleton className="h-8 w-28 mt-1" /> : (
                <p className={`text-2xl font-semibold tabular-nums ${t.id === "overdue" && overdue > 0 ? "text-destructive" : ""}`} data-testid={`aging-${t.id}`}>
                  {t.value === null ? t.count : formatMoney(t.value)}
                </p>
              )}
            </CardContent></Card>
          ))}
        </div>

        {summary.data && (
          legacy === 0 && other === 0 ? (
            <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400" data-testid="aging-check">
              <CheckCircle2 className="h-4 w-4" />Agrees with Accounts Receivable in the ledger ({formatMoney(ledger)}).
            </p>
          ) : (
            <Card className="border-amber-300" data-testid="aging-check">
              <CardContent className="p-4 text-sm space-y-1">
                <p className="flex items-center gap-2 font-medium"><AlertTriangle className="h-4 w-4 text-amber-600" />
                  Accounts Receivable in the ledger is {formatMoney(ledger)}; this aging is {formatMoney(s.total)}.</p>
                {legacy !== 0 && <p className="text-muted-foreground">{formatMoney(legacy)} is on {summary.data.legacy_paid_count} invoice(s) marked paid before payments were recorded. Record the payment that was received (or void the invoice) to clear it.</p>}
                {other !== 0 && <p className="text-muted-foreground">{formatMoney(other, { parentheses: true })} was posted to Accounts Receivable some other way, such as a journal entry. Review it in the <Link className="underline" to="/general-ledger">general ledger</Link>.</p>}
              </CardContent>
            </Card>
          )
        )}

        <Card>
          <CardHeader><CardTitle>{view === "detail" ? "Aging detail" : "Aging summary"} · {formatIsoDate(asOf)}</CardTitle></CardHeader>
          <CardContent>
            {aging.isLoading ? <div className="py-12 text-center text-muted-foreground">Loading…</div>
              : aging.isError ? <div className="py-12 text-center text-destructive">The aging could not be loaded: {ledgerErrorMessage(aging.error)}</div>
              : s.clients.length === 0 ? <div className="py-12 text-center text-muted-foreground">No open invoices on this date.</div>
              : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="min-w-[220px]">Client</TableHead>
                        {AGING_BUCKETS.map((b) => <TableHead key={b} className="text-right whitespace-nowrap">{AGING_LABEL[b]}</TableHead>)}
                        <TableHead className="text-right">Total</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {s.clients.map((c) => (
                        <Fragment key={c.key}>
                          <TableRow className="cursor-pointer font-medium" onClick={() => toggle(c.key)}>
                            <TableCell>
                              <span className="inline-flex items-center gap-1">
                                {expanded(c.key) ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                                {c.clientName}
                              </span>
                              {c.clientId && (
                                <Link to={`/statements?client=${c.clientId}`} onClick={(e) => e.stopPropagation()} className="ml-2 text-xs text-primary hover:underline">Statement</Link>
                              )}
                            </TableCell>
                            {AGING_BUCKETS.map((b) => <TableCell key={b} className="text-right tabular-nums">{c.buckets[b] ? formatMoney(c.buckets[b]) : "—"}</TableCell>)}
                            <TableCell className="text-right tabular-nums font-semibold">{formatMoney(c.total)}</TableCell>
                          </TableRow>
                          {expanded(c.key) && c.invoices.map((inv) => (
                            <TableRow key={inv.invoice_id} className="cursor-pointer text-sm text-muted-foreground" onClick={() => navigate(`/invoice/${inv.invoice_id}`)}>
                              <TableCell className="pl-10">
                                {inv.invoice_number} · due {formatInvoiceDate(inv.due_date)}
                                {inv.days_past_due > 0 && <span className="ml-1">({inv.days_past_due} days late)</span>}
                              </TableCell>
                              {AGING_BUCKETS.map((b) => <TableCell key={b} className="text-right tabular-nums">{b === inv.bucket ? formatMoney(toCents(inv.balance)) : ""}</TableCell>)}
                              <TableCell className="text-right tabular-nums">{formatMoney(toCents(inv.balance))}</TableCell>
                            </TableRow>
                          ))}
                        </Fragment>
                      ))}
                    </TableBody>
                    <TableFooter>
                      <TableRow>
                        <TableCell className="font-bold">Total</TableCell>
                        {AGING_BUCKETS.map((b) => <TableCell key={b} className="text-right tabular-nums font-bold">{formatMoney(s.totals[b])}</TableCell>)}
                        <TableCell className="text-right tabular-nums font-bold">{formatMoney(s.total)}</TableCell>
                      </TableRow>
                    </TableFooter>
                  </Table>
                </div>
              )}
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
};

export default ArAging;
