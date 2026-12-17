import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Layout from "@/components/Layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { useBooks } from "@/contexts/BooksContext";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import { centsToDecimalString, formatMoney, parseMoney, toCents } from "@/lib/money";
import { CreditCard, FileText, Landmark, Plus } from "lucide-react";

type Kind = "checking" | "savings" | "cash" | "credit_card";
const KINDS: { value: Kind; label: string }[] = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "cash", label: "Cash" },
  { value: "credit_card", label: "Credit card" },
];

interface BankRow {
  id: string;
  name: string;
  account_number: string | null;
  account_class: string | null;
  detail_type: string;
  is_active: boolean;
  balance: number;
  institution: string | null;
  last4: string | null;
}

interface UnlinkedRecord {
  id: string;
  account_name: string;
  institution_name: string;
  account_number_last4: string | null;
  account_type: string | null;
}

const today = () => new Date().toISOString().slice(0, 10);

const BankAccounts = () => {
  const navigate = useNavigate();
  const { books, canKeepBooks, loading: booksLoading } = useBooks();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const businessId = books?.business_id ?? null;
  const clientId = books?.kind === "client" ? books.client_id : null;

  const [open, setOpen] = useState(false);
  const [linkId, setLinkId] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", kind: "checking" as Kind, institution: "", last4: "", opening: "", openingDate: today() });
  const [saving, setSaving] = useState(false);

  const query = useQuery({
    queryKey: ["bank-accounts", businessId, clientId],
    enabled: !!businessId,
    queryFn: async () => {
      const [accounts, balances, records] = await Promise.all([
        supabase.from("chart_of_accounts")
          .select("id, name, account_number, account_class, detail_type, is_active")
          .eq("business_id", businessId!).eq("is_bank_account", true).order("account_number"),
        supabase.rpc("account_balances", { p_business_id: businessId!, p_to: today() }),
        clientId
          ? supabase.from("client_bank_accounts")
              .select("id, account_name, institution_name, account_number_last4, account_type, ledger_account_id")
              .eq("client_id", clientId)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (accounts.error) throw accounts.error;
      if (balances.error) throw balances.error;
      if (records.error) throw records.error;
      const bal = new Map((balances.data ?? []).map((b) => [b.account_id, toCents(b.balance)]));
      const recs = (records.data ?? []) as (UnlinkedRecord & { ledger_account_id: string | null })[];
      const byLedger = new Map(recs.filter((r) => r.ledger_account_id).map((r) => [r.ledger_account_id!, r]));
      const rows: BankRow[] = (accounts.data ?? []).map((a) => ({
        ...a,
        balance: bal.get(a.id) ?? 0,
        institution: byLedger.get(a.id)?.institution_name ?? null,
        last4: byLedger.get(a.id)?.account_number_last4 ?? null,
      }));
      return { rows, unlinked: recs.filter((r) => !r.ledger_account_id) };
    },
  });
  const rows = useMemo(() => query.data?.rows ?? [], [query.data]);
  const unlinked = query.data?.unlinked ?? [];
  const cashTotal = rows.filter((r) => r.account_class === "asset").reduce((s, r) => s + r.balance, 0);
  const cardTotal = rows.filter((r) => r.account_class === "liability").reduce((s, r) => s + r.balance, 0);

  const startAdd = (record?: UnlinkedRecord) => {
    setLinkId(record?.id ?? null);
    const kind = (KINDS.find((k) => k.value === record?.account_type)?.value ?? "checking") as Kind;
    setForm({
      name: record?.account_name ?? "",
      kind,
      institution: record?.institution_name && record.institution_name !== "Not specified" ? record.institution_name : "",
      last4: record?.account_number_last4 ?? "",
      opening: "",
      openingDate: today(),
    });
    setOpen(true);
  };

  const opening = parseMoney(form.opening || "0");
  const last4Bad = !!form.last4 && !/^\d{4}$/.test(form.last4);
  const nameTaken = rows.some((r) => r.name.trim().toLowerCase() === form.name.trim().toLowerCase());
  const invalid = !form.name.trim() || opening === null || last4Bad || nameTaken || (opening !== 0 && !form.openingDate);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!businessId || invalid || opening === null) return;
    setSaving(true);
    const { error } = await supabase.rpc("add_bank_account", {
      p_business_id: businessId,
      p_name: form.name.trim(),
      p_kind: form.kind,
      p_institution: form.institution.trim() || null,
      p_last4: form.last4 || null,
      p_opening_balance: Number(centsToDecimalString(opening)),
      p_opening_date: opening !== 0 ? form.openingDate : null,
      p_client_bank_account_id: linkId,
    });
    setSaving(false);
    if (error) {
      toast({ title: "Couldn't add the account", description: ledgerErrorMessage(error), variant: "destructive" });
      return;
    }
    toast({ title: "Bank account added", description: opening ? `Opening balance of ${formatMoney(opening)} posted.` : form.name.trim() });
    setOpen(false);
    await queryClient.invalidateQueries({ queryKey: ["bank-accounts", businessId] });
    await queryClient.invalidateQueries({ queryKey: ["coa", businessId] });
  };

  return (
    <Layout>
      <div className="p-6 space-y-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <h1 className="text-3xl font-bold">Bank Accounts</h1>
            <p className="text-muted-foreground mt-1">
              Bank, cash and credit-card accounts in the books. Balances come from posted entries.
            </p>
          </div>
          <BooksPicker />
        </div>

        <BooksUnavailable />

        <div className="grid gap-4 md:grid-cols-3">
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Cash and bank</CardTitle></CardHeader>
            <CardContent>{query.isLoading ? <Skeleton className="h-7 w-24" /> : <div className="text-2xl font-bold tabular-nums">{formatMoney(cashTotal, { parentheses: true })}</div>}</CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Credit cards owed</CardTitle></CardHeader>
            <CardContent>{query.isLoading ? <Skeleton className="h-7 w-24" /> : <div className="text-2xl font-bold tabular-nums">{formatMoney(cardTotal, { parentheses: true })}</div>}</CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">Accounts</CardTitle></CardHeader>
            <CardContent>{query.isLoading ? <Skeleton className="h-7 w-12" /> : <div className="text-2xl font-bold">{rows.length}</div>}</CardContent>
          </Card>
        </div>

        {unlinked.length > 0 && (
          <Card className="border-warning">
            <CardHeader>
              <CardTitle className="text-base">Bank accounts on the client's record that aren't in the books yet</CardTitle>
              <CardDescription>Add them so their transactions can be posted and reconciled.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {unlinked.map((r) => (
                <div key={r.id} className="flex items-center justify-between rounded-md border p-3">
                  <div>
                    <div className="font-medium">{r.account_name}</div>
                    <div className="text-xs text-muted-foreground">
                      {r.institution_name}{r.account_number_last4 ? ` ····${r.account_number_last4}` : ""}
                    </div>
                  </div>
                  {canKeepBooks && <Button size="sm" variant="outline" onClick={() => startAdd(r)}>Add to books</Button>}
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base">Accounts</CardTitle>
            {canKeepBooks && businessId && (
              <Button onClick={() => startAdd()}><Plus className="h-4 w-4 mr-2" />Add bank account</Button>
            )}
          </CardHeader>
          <CardContent>
            {booksLoading || query.isLoading ? (
              <div className="space-y-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
            ) : query.error ? (
              <div className="text-center py-8 text-destructive">{ledgerErrorMessage(query.error)}</div>
            ) : rows.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground">
                <Landmark className="h-8 w-8 mx-auto mb-2" />
                No bank accounts in these books yet.{canKeepBooks ? " Add one to start importing and posting transactions." : ""}
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-20">Number</TableHead>
                    <TableHead>Account</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Institution</TableHead>
                    <TableHead className="text-right">Balance in books</TableHead>
                    <TableHead className="w-12" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id} className={r.is_active ? "" : "opacity-60"}>
                      <TableCell className="font-mono text-sm">{r.account_number ?? "—"}</TableCell>
                      <TableCell className="font-medium">
                        <span className="flex items-center gap-2">
                          {r.account_class === "liability" ? <CreditCard className="h-4 w-4 text-muted-foreground" /> : <Landmark className="h-4 w-4 text-muted-foreground" />}
                          {r.name}
                          {!r.is_active && <Badge variant="secondary">Inactive</Badge>}
                        </span>
                      </TableCell>
                      <TableCell>{r.detail_type}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {r.institution ?? "—"}{r.last4 ? ` ····${r.last4}` : ""}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatMoney(r.balance, { parentheses: true })}</TableCell>
                      <TableCell>
                        <Button variant="ghost" size="icon" aria-label={`Register for ${r.name}`} onClick={() => navigate(`/accounts/${r.id}/register`)}>
                          <FileText className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add bank account</DialogTitle>
            <DialogDescription>
              Creates the account in the books. An opening balance is posted against Opening Balance Equity.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={save} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ba-name">Account name</Label>
              <Input id="ba-name" value={form.name} maxLength={100} required autoFocus
                onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Chase Business Checking" />
              {nameTaken && <p className="text-xs text-destructive">There's already an account with this name.</p>}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Kind</Label>
                <Select value={form.kind} onValueChange={(v) => setForm({ ...form, kind: v as Kind })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{KINDS.map((k) => <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ba-last4">Last 4 digits</Label>
                <Input id="ba-last4" value={form.last4} inputMode="numeric" maxLength={4}
                  onChange={(e) => setForm({ ...form, last4: e.target.value.replace(/\D/g, "") })} />
                {last4Bad && <p className="text-xs text-destructive">Enter exactly 4 digits.</p>}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ba-inst">Bank or card issuer</Label>
              <Input id="ba-inst" value={form.institution} maxLength={100} onChange={(e) => setForm({ ...form, institution: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ba-open">{form.kind === "credit_card" ? "Amount owed at start" : "Opening balance"}</Label>
                <Input id="ba-open" value={form.opening} inputMode="decimal" placeholder="0.00"
                  onChange={(e) => setForm({ ...form, opening: e.target.value })} />
                {opening === null && <p className="text-xs text-destructive">Enter an amount in dollars and cents.</p>}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ba-date">As of</Label>
                <Input id="ba-date" type="date" value={form.openingDate} disabled={!opening}
                  onChange={(e) => setForm({ ...form, openingDate: e.target.value })} />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={saving || invalid}>{saving ? "Adding…" : "Add account"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Layout>
  );
};

export default BankAccounts;
