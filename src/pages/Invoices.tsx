import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { usePermissions } from "@/hooks/usePermissions";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { DollarSign, FileText, Plus } from "lucide-react";
import RecordPaymentDialog from "@/components/RecordPaymentDialog";
import { InvoiceDashboardTiles } from "@/components/invoices/InvoiceDashboardTiles";
import { formatMoney, toCents } from "@/lib/money";
import {
  INVOICE_STATUS_CLASS,
  INVOICE_STATUS_LABEL,
  formatInvoiceDate,
  invoiceBalanceCents,
  invoiceDisplayStatus,
  type InvoiceStatus,
} from "@/lib/invoices";

interface InvoiceRow {
  id: string;
  invoice_number: string;
  client_name: string;
  client_email: string | null;
  amount: number;
  amount_paid: number | null;
  status: string;
  issue_date: string;
  due_date: string;
  invoice_line_items: { description: string; position: number | null }[];
}

const FILTERS: { label: string; value: string; match: (s: InvoiceStatus) => boolean }[] = [
  { label: "All", value: "all", match: () => true },
  { label: "Outstanding", value: "outstanding", match: (s) => s === "sent" || s === "partially_paid" || s === "overdue" },
  { label: "Overdue", value: "overdue", match: (s) => s === "overdue" },
  { label: "Paid", value: "paid", match: (s) => s === "paid" },
  { label: "Draft", value: "draft", match: (s) => s === "draft" },
  { label: "Void", value: "void", match: (s) => s === "void" },
];

/** The firm's invoices with their worked-out status and balance. */
const Invoices = () => {
  const { firmId } = useAuth();
  const { hasModuleAccess } = usePermissions();
  const canEdit = hasModuleAccess("invoices", "edit");
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [paying, setPaying] = useState<InvoiceRow | null>(null);
  const filter = FILTERS.find((f) => f.value === new URLSearchParams(location.search).get("status")) ?? FILTERS[0];

  const invoices = useQuery({
    queryKey: ["invoices", firmId],
    enabled: !!firmId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("invoices")
        .select("id, invoice_number, client_name, client_email, amount, amount_paid, status, issue_date, due_date, invoice_line_items(description, position)")
        .eq("user_id", firmId as string)
        .order("issue_date", { ascending: false })
        .order("invoice_number", { ascending: false });
      if (error) throw error;
      return (data ?? []) as unknown as InvoiceRow[];
    },
  });

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (invoices.data ?? [])
      .map((inv) => ({ inv, status: invoiceDisplayStatus(inv) }))
      .filter(({ inv, status }) => filter.match(status)
        && (!term || inv.invoice_number.toLowerCase().includes(term) || inv.client_name.toLowerCase().includes(term)));
  }, [invoices.data, filter, search]);

  const describe = (inv: InvoiceRow) => {
    const items = [...(inv.invoice_line_items ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    if (!items.length) return "—";
    return items.length > 1 ? `${items[0].description} +${items.length - 1} more` : items[0].description;
  };

  return (
    <Layout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-4xl font-bold mb-2">Invoices</h1>
            <p className="text-muted-foreground">Bill clients and track what they owe</p>
          </div>
          {canEdit && (
            <Button className="gap-2" onClick={() => navigate("/invoice/new")}>
              <Plus className="h-4 w-4" />New invoice
            </Button>
          )}
        </div>

        <InvoiceDashboardTiles />

        <div className="flex flex-wrap items-center gap-2">
          {FILTERS.map((tab) => (
            <button
              key={tab.value}
              onClick={() => navigate(tab.value === "all" ? "/invoices" : `/invoices?status=${tab.value}`)}
              className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
                filter.value === tab.value ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:bg-muted/80"
              }`}
            >
              {tab.label}
            </button>
          ))}
          <Input className="ml-auto max-w-xs" placeholder="Search number or client" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>

        <Card>
          <CardHeader>
            <CardTitle>{filter.value === "all" ? "All invoices" : `${filter.label} invoices`}</CardTitle>
          </CardHeader>
          <CardContent>
            {invoices.isLoading ? (
              <div className="py-12 text-center text-muted-foreground">Loading…</div>
            ) : invoices.isError ? (
              <div className="py-12 text-center text-destructive">Invoices could not be loaded.</div>
            ) : rows.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground">
                <FileText className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <p>{(invoices.data ?? []).length === 0 ? "No invoices yet." : "No invoices match."}</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Number</TableHead>
                      <TableHead>Client</TableHead>
                      <TableHead>Invoice date</TableHead>
                      <TableHead>Due date</TableHead>
                      <TableHead>Service</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead className="text-right">Paid</TableHead>
                      <TableHead className="text-right">Balance</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map(({ inv, status }) => {
                      const balance = status === "void" ? 0 : invoiceBalanceCents(inv);
                      return (
                        <TableRow key={inv.id} className="cursor-pointer" onClick={() => navigate(`/invoice/${inv.id}`)}>
                          <TableCell className="font-medium">{inv.invoice_number}</TableCell>
                          <TableCell>
                            <div className="font-medium">{inv.client_name}</div>
                            {inv.client_email && <div className="text-sm text-muted-foreground">{inv.client_email}</div>}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">{formatInvoiceDate(inv.issue_date)}</TableCell>
                          <TableCell className="whitespace-nowrap">{formatInvoiceDate(inv.due_date)}</TableCell>
                          <TableCell className="max-w-[220px] truncate" title={describe(inv)}>{describe(inv)}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatMoney(toCents(inv.amount))}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatMoney(toCents(inv.amount_paid ?? 0))}</TableCell>
                          <TableCell className={`text-right tabular-nums ${balance > 0 ? "font-semibold" : "text-muted-foreground"}`}>{formatMoney(balance)}</TableCell>
                          <TableCell><Badge className={INVOICE_STATUS_CLASS[status]}>{INVOICE_STATUS_LABEL[status]}</Badge></TableCell>
                          <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                            {canEdit && status !== "draft" && status !== "void" && balance > 0 && (
                              <Button variant="outline" size="sm" onClick={() => setPaying(inv)}>
                                <DollarSign className="h-4 w-4 mr-1" />Record payment
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>

        <RecordPaymentDialog
          invoice={paying ? { ...paying, amount: Number(paying.amount), amount_paid: Number(paying.amount_paid ?? 0) } : null}
          open={!!paying}
          onOpenChange={(o) => !o && setPaying(null)}
          onSuccess={() => { invoices.refetch(); queryClient.invalidateQueries({ queryKey: ["invoice-dashboard"] }); }}
        />
      </div>
    </Layout>
  );
};

export default Invoices;
