import { useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import Layout from "@/components/Layout";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ExportMenu } from "@/components/reports/ReportShell";
import { billingClientLabel, useBillingClients } from "@/components/invoices/useBillingLookups";
import { formatMoney, toCents, type Cents } from "@/lib/money";
import { AGING_BUCKETS, AGING_LABEL, formatInvoiceDate, todayISO, type AgingBucket } from "@/lib/invoices";
import { statementDoc, statementTotals, summarizeAging, type AgingRow, type StatementRow } from "@/lib/billing";
import { isValidIso, periodLabel, presetRange } from "@/lib/reportPeriods";
import type { ReportMeta } from "@/lib/reports";

/**
 * A balance-forward statement for one client: the balance owed at the start
 * of the period, every invoice, payment and refund in it, and the amount due
 * at the end with its aging. The closing balance is the client's total in the
 * AR aging on the same date.
 */
const ClientStatements = () => {
  const { firmId, firm } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const today = todayISO();
  const clientId = params.get("client") ?? "";
  const from = isValidIso(params.get("from") ?? "") ? (params.get("from") as string) : presetRange("this_year", today).from;
  const to = isValidIso(params.get("to") ?? "") ? (params.get("to") as string) : today;
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); setParams(p, { replace: true }); };

  const clients = useBillingClients();
  const client = clients.data?.find((c) => c.id === clientId);
  const valid = !!clientId && from <= to;

  const statement = useQuery({
    queryKey: ["client-statement", clientId, from, to],
    enabled: valid,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("client_statement", { p_client_id: clientId, p_from: from, p_to: to });
      if (error) throw error;
      return (data ?? []) as unknown as StatementRow[];
    },
  });
  const aging = useQuery({
    queryKey: ["ar-aging", firmId, to],
    enabled: valid && !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("ar_aging", { p_as_of: to });
      if (error) throw error;
      return (data ?? []) as unknown as AgingRow[];
    },
  });

  const rows = statement.data ?? [];
  const totals = statementTotals(rows);
  const buckets: Record<AgingBucket, Cents> | null = useMemo(() => {
    if (!aging.data) return null;
    const mine = summarizeAging(aging.data.filter((r) => r.client_id === clientId));
    return mine.totals;
  }, [aging.data, clientId]);
  const doc = statement.data ? statementDoc(rows, buckets) : null;
  const meta: ReportMeta | null = firm && client ? {
    firmName: firm.name, clientName: billingClientLabel(client), booksName: firm.name, period: periodLabel(from, to),
    basis: "accrual", basisText: `Amount due ${formatMoney(totals.closing)} as of ${formatInvoiceDate(to)}`, generatedAt: new Date(),
  } : null;

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-4xl font-bold mb-2">Client statements</h1>
            <p className="text-muted-foreground">Everything billed and paid in a period, and what is owed now</p>
          </div>
          <ExportMenu doc={doc} meta={meta} disabled={!valid} />
        </div>

        <Card>
          <CardContent className="pt-6 flex flex-wrap items-end gap-3">
            <div className="space-y-1 min-w-[260px]">
              <Label className="text-xs">Client</Label>
              <Select value={clientId || undefined} onValueChange={(v) => set("client", v)}>
                <SelectTrigger aria-label="Client"><SelectValue placeholder="Choose a client" /></SelectTrigger>
                <SelectContent>
                  {(clients.data ?? []).map((c) => <SelectItem key={c.id} value={c.id}>{billingClientLabel(c)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="st-from" className="text-xs">From</Label>
              <Input id="st-from" type="date" className="w-[160px]" value={from} onChange={(e) => set("from", e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="st-to" className="text-xs">To</Label>
              <Input id="st-to" type="date" className="w-[160px]" value={to} onChange={(e) => set("to", e.target.value)} />
            </div>
            {from > to && <p className="text-sm text-destructive">The start date is after the end date.</p>}
          </CardContent>
        </Card>

        {!clientId ? (
          <div className="py-16 text-center text-muted-foreground">
            <FileText className="h-12 w-12 mx-auto mb-4 opacity-50" />
            <p>Choose a client to see their statement.</p>
          </div>
        ) : statement.isError ? (
          <p className="text-destructive">The statement could not be produced: {ledgerErrorMessage(statement.error)}</p>
        ) : (
          <Card>
            <CardContent className="pt-6 space-y-6">
              <div className="flex flex-wrap justify-between gap-4">
                <div>
                  <p className="text-sm text-muted-foreground">{firm?.name}</p>
                  <h2 className="text-2xl font-semibold">Statement of account</h2>
                  <p className="text-sm text-muted-foreground">{periodLabel(from, to)}</p>
                </div>
                <div className="text-right">
                  <p className="font-medium">{client ? billingClientLabel(client) : ""}</p>
                  {client?.email && <p className="text-sm text-muted-foreground">{client.email}</p>}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-4">
                {[
                  ["Balance forward", totals.opening, "st-opening"],
                  ["Charges", totals.charges, "st-charges"],
                  ["Payments", totals.credits, "st-payments"],
                  ["Amount due", totals.closing, "st-due"],
                ].map(([label, value, id]) => (
                  <div key={id as string} className={`rounded-md border p-3 ${id === "st-due" ? "bg-primary/5 border-primary/30" : ""}`}>
                    <p className="text-xs text-muted-foreground">{label}</p>
                    <p className="text-xl font-semibold tabular-nums" data-testid={id as string}>{statement.isLoading ? "…" : formatMoney(value as Cents)}</p>
                  </div>
                ))}
              </div>

              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Date</TableHead>
                      <TableHead>Reference</TableHead>
                      <TableHead>Description</TableHead>
                      <TableHead className="text-right">Charges</TableHead>
                      <TableHead className="text-right">Payments</TableHead>
                      <TableHead className="text-right">Balance</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {statement.isLoading ? (
                      <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-8">Loading…</TableCell></TableRow>
                    ) : rows.map((r) => (
                      <TableRow key={`${r.kind}-${r.line_no}`}
                        className={r.invoice_id ? "cursor-pointer" : "font-medium bg-muted/30"}
                        onClick={() => r.invoice_id && navigate(`/invoice/${r.invoice_id}`)}>
                        <TableCell className="whitespace-nowrap">{formatInvoiceDate(r.line_date)}</TableCell>
                        <TableCell>{r.reference ?? ""}</TableCell>
                        <TableCell>{r.description}</TableCell>
                        <TableCell className="text-right tabular-nums">{toCents(r.charge ?? 0) ? formatMoney(toCents(r.charge)) : ""}</TableCell>
                        <TableCell className="text-right tabular-nums">{toCents(r.credit ?? 0) ? formatMoney(toCents(r.credit)) : ""}</TableCell>
                        <TableCell className="text-right tabular-nums">{formatMoney(toCents(r.balance), { parentheses: true })}</TableCell>
                      </TableRow>
                    ))}
                    {!statement.isLoading && rows.length === 1 && (
                      <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground py-6">No invoices, payments or refunds in this period.</TableCell></TableRow>
                    )}
                  </TableBody>
                  <TableFooter>
                    <TableRow>
                      <TableCell colSpan={3} className="font-bold">Amount due</TableCell>
                      <TableCell className="text-right tabular-nums font-bold">{formatMoney(totals.charges)}</TableCell>
                      <TableCell className="text-right tabular-nums font-bold">{formatMoney(totals.credits)}</TableCell>
                      <TableCell className="text-right tabular-nums font-bold">{formatMoney(totals.closing, { parentheses: true })}</TableCell>
                    </TableRow>
                  </TableFooter>
                </Table>
              </div>

              {buckets && (
                <div>
                  <p className="text-sm font-medium mb-2">Aging of the amount due</p>
                  <div className="grid gap-2 grid-cols-2 sm:grid-cols-5">
                    {AGING_BUCKETS.map((b) => (
                      <div key={b} className="rounded-md border p-2 text-center">
                        <p className="text-xs text-muted-foreground">{AGING_LABEL[b]}</p>
                        <p className="tabular-nums font-medium" data-testid={`st-aging-${b}`}>{formatMoney(buckets[b])}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Shows invoices linked to this client. Draft and void invoices, and voided payments and refunds, are not included.
              </p>
            </CardContent>
          </Card>
        )}
      </div>
    </Layout>
  );
};

export default ClientStatements;
