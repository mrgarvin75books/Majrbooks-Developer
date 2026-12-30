import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBooks } from "@/contexts/BooksContext";
import { useArapList } from "@/hooks/useArap";
import { useFindings, useOverview } from "@/hooks/useFinancialIntelligence";
import { todayIso } from "@/lib/dateRanges";
import { formatMoney, toCents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";
import { ARAP_WORDS, aging, daysLate, docStatus, type ArapDoc, type ArapKind } from "@/lib/arap";
import { FiShell } from "./FiShell";
import { FindingsList } from "./FindingsList";
import { Tile } from "./Tile";
import { useAlertSheet } from "./useAlertSheet";
import { DocumentForm } from "./DocumentForm";
import { DocumentSheet } from "./DocumentSheet";
import { ArapImportDialog } from "./ArapImportDialog";

const PAGE = 100;
type View = "open" | "overdue" | "soon" | "closed" | "all";

/** Accounts Receivable (invoices) or Accounts Payable (bills) of the chosen books. */
export function ArapPage({ kind }: { kind: ArapKind }) {
  const w = ARAP_WORDS[kind];
  const isAr = kind === "invoice";
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<View>("open");
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const overview = useOverview(businessId);
  const q = useArapList(businessId, kind, view === "closed" || view === "all");
  const findings = useFindings({ businessId, status: "open", category: isAr ? "receivables" : "payables" }, !!businessId);
  const alerts = useAlertSheet();
  const today = todayIso();
  const list = q.data;
  const docs = useMemo(() => list?.documents ?? [], [list]);

  const open = docs.filter((d) => !d.void && toCents(d.open) > 0);
  const sum = (x: ArapDoc[]) => x.reduce((s, d) => s + toCents(d.open), 0);
  const late = open.filter((d) => d.due_date && daysLate(d.due_date, today) > 0);
  const soon = open.filter((d) => d.due_date && daysLate(d.due_date, today) <= 0 && daysLate(d.due_date, today) >= -14);
  const maybe = open.filter((d) => d.maybe_paid).length;
  const buckets = aging(docs, today);
  const most = Math.max(1, ...buckets.map((b) => b.total));
  const rows = useMemo(() => {
    const t = search.trim().toLowerCase();
    return docs.filter((d) => {
      const isOpen = !d.void && toCents(d.open) > 0;
      const n = d.due_date ? daysLate(d.due_date, today) : null;
      const inView = view === "all" || (view === "open" ? isOpen : view === "closed" ? !isOpen : view === "overdue" ? isOpen && n !== null && n > 0 : isOpen && n !== null && n <= 0 && n >= -14);
      return inView && (!t || d.party.toLowerCase().includes(t) || (d.number ?? "").toLowerCase().includes(t));
    });
  }, [docs, view, search, today]);
  const names = (list?.parties ?? []).map((p) => p.party);
  const ledger = list?.ledger_balance === null || list?.ledger_balance === undefined ? 0 : toCents(list.ledger_balance);
  const nothing = !!list && !list.updated_at && docs.length === 0 && view === "open";

  const show = (id: string | null) => setParams((p) => { const n = new URLSearchParams(p); if (id) n.set("doc", id); else n.delete("doc"); return n; }, { replace: !id });
  const openDoc = (d: ArapDoc) => (d.source === "firm" ? navigate(isAr ? `/invoice/${d.id}` : "/expenses") : show(d.id));

  return (
    <FiShell title={isAr ? "Accounts receivable" : "Accounts payable"} businessId={businessId} overview={overview.data} error={overview.error ?? q.error}
      description={isAr ? "What customers owe this business, what is late and who pays slowly." : "What this business owes vendors, what is late and what is due next."}
      filters={list && !nothing ? <>
        <div className="space-y-1"><Label className="text-xs">Show</Label>
          <Select value={view} onValueChange={(v) => { setView(v as View); setShown(PAGE); }}><SelectTrigger className="w-[180px] bg-card" aria-label="Show"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="open">All open</SelectItem><SelectItem value="overdue">Past due</SelectItem><SelectItem value="soon">Due in 14 days</SelectItem><SelectItem value="closed">Paid, closed or void</SelectItem><SelectItem value="all">Everything</SelectItem></SelectContent></Select></div>
        <div className="space-y-1"><Label htmlFor="arap-search" className="text-xs">Search</Label><Input id="arap-search" className="w-[220px] bg-card" placeholder={`Name or number`} value={search} onChange={(e) => { setSearch(e.target.value); setShown(PAGE); }} /></div>
        {list.can_edit && <div className="flex gap-2 sm:ml-auto"><Button variant="outline" onClick={() => setImporting(true)}><Upload className="mr-2 h-4 w-4" />Import</Button><Button onClick={() => setAdding(true)}><Plus className="mr-2 h-4 w-4" />Add {w.doc}</Button></div>}
      </> : undefined}>
      {!list ? <Skeleton className="h-96" /> : nothing ? (
        <Card><CardContent className="space-y-4 p-6">
          <p className="text-sm">{list.firm ? `Your firm has no open ${w.docs}.` : `No ${w.docs} have been entered for ${books?.name ?? "these books"} yet.`}</p>
          {!list.firm && <p className="max-w-2xl text-sm text-muted-foreground">Import the client's {isAr ? "open invoices" : "unpaid bills"} report, or add {w.docs} one by one. They are tracked next to the books and never posted, so {isAr ? "income" : "expenses"} from the bank is not counted twice.</p>}
          {list.can_edit && <div className="flex gap-2"><Button onClick={() => setImporting(true)}><Upload className="mr-2 h-4 w-4" />Import a file</Button><Button variant="outline" onClick={() => setAdding(true)}><Plus className="mr-2 h-4 w-4" />Add {w.doc}</Button></div>}
        </CardContent></Card>
      ) : (
        <>
          <Card className="overflow-hidden"><CardContent className="grid grid-cols-2 gap-px bg-border p-0 lg:grid-cols-4">
            <Tile label={isAr ? "Owed by customers" : "Owed to vendors"} value={formatMoney(sum(open))} note={`${open.length} open`} />
            <Tile label="Past due" value={formatMoney(sum(late))} note={`${late.length} ${late.length === 1 ? w.doc : w.docs}`} />
            <Tile label="Due in 14 days" value={formatMoney(sum(soon))} note={`${soon.length} ${soon.length === 1 ? w.doc : w.docs}`} />
            <Tile label="May already be paid" value={String(maybe)} note={list.firm ? "Not checked for your firm" : !maybe ? "No matches in the bank transactions" : isAr ? "A matching deposit was found" : "A matching bank payment was found"} />
          </CardContent></Card>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle className="text-base">How late</CardTitle></CardHeader>
              <CardContent><Table><TableHeader className="sr-only"><TableRow><TableHead>Age</TableHead><TableHead>Compared</TableHead><TableHead>Count</TableHead><TableHead>Open</TableHead></TableRow></TableHeader><TableBody>
                {buckets.map((b) => (
                  <TableRow key={b.key}><TableCell className="whitespace-nowrap py-2.5">{b.label}</TableCell>
                    <TableCell className="hidden w-[35%] py-2.5 sm:table-cell"><div aria-hidden className="h-3 rounded-r" style={{ width: `${(100 * b.total) / most}%`, backgroundColor: "hsl(var(--chart-money-out))" }} /></TableCell>
                    <TableCell className="py-2.5 text-right tabular-nums text-muted-foreground">{b.count}</TableCell><TableCell className="py-2.5 text-right tabular-nums">{formatMoney(b.total)}</TableCell></TableRow>
                ))}
              </TableBody></Table></CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle className="text-base">Alerts</CardTitle></CardHeader>
              <CardContent className="p-0"><FindingsList findings={findings.data} loading={findings.isLoading} onOpen={alerts.open} empty="No open alerts here. Run the analysis after adding or changing entries." /></CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader><CardTitle className="text-base">{isAr ? "Invoices" : "Bills"}</CardTitle>
              <CardDescription>{list.firm ? `These come from your firm's own ${isAr ? "Invoices" : "Expenses"} page.` : "Tracked next to the books, not posted to them."}
                {!list.firm && ledger !== 0 && <> The general ledger shows {formatMoney(ledger)} in {isAr ? "Accounts Receivable" : "Accounts Payable"}, which is kept separately.</>}</CardDescription></CardHeader>
            <CardContent className="overflow-x-auto px-3 sm:px-6 max-sm:[&_td]:px-2 max-sm:[&_th]:px-2">
              {rows.length === 0 ? <p className="py-4 text-sm text-muted-foreground">{q.isFetching ? "Loading…" : "Nothing matches."}</p> : (
                <Table>
                  <TableHeader><TableRow><TableHead>{isAr ? "Customer" : "Vendor"}</TableHead><TableHead className="hidden sm:table-cell">Number</TableHead><TableHead className="hidden sm:table-cell">Due</TableHead><TableHead>Status</TableHead><TableHead className="hidden text-right sm:table-cell">Amount</TableHead><TableHead className="text-right">Open</TableHead></TableRow></TableHeader>
                  <TableBody>{rows.slice(0, shown).map((d) => {
                    const s = docStatus(d, today);
                    return (
                      <TableRow key={d.id} className="cursor-pointer" onClick={() => openDoc(d)}>
                        <TableCell className="font-medium sm:min-w-[140px]"><button type="button" className="text-left hover:underline" onClick={(e) => { e.stopPropagation(); openDoc(d); }}>{d.party}</button>{d.number && <span className="block text-xs font-normal text-muted-foreground sm:hidden">{d.number}</span>}</TableCell>
                        <TableCell className="hidden sm:table-cell">{d.number ?? "—"}</TableCell><TableCell className="hidden whitespace-nowrap sm:table-cell">{d.due_date ? formatIsoDate(d.due_date) : "—"}</TableCell>
                        <TableCell className="whitespace-nowrap"><span className={s.tone === "late" ? "font-semibold" : s.tone === "soon" ? "" : "text-muted-foreground"}>{s.text}</span>{d.maybe_paid && <span className="block text-xs text-muted-foreground">May be paid</span>}</TableCell>
                        <TableCell className="hidden text-right tabular-nums sm:table-cell">{formatMoney(toCents(d.amount))}</TableCell><TableCell className="text-right font-medium tabular-nums">{formatMoney(toCents(d.open))}</TableCell>
                      </TableRow>
                    );
                  })}</TableBody>
                </Table>
              )}
              {rows.length > shown && <Button variant="ghost" className="mt-2" onClick={() => setShown((n) => n + PAGE)}>Show more ({rows.length - shown} left)</Button>}
            </CardContent>
          </Card>
          {list.parties.length > 0 && (
            <Card>
              <CardHeader><CardTitle className="text-base">{isAr ? "By customer" : "By vendor"}</CardTitle><CardDescription>Days late is the average for {w.docs} paid in the last 12 months, when the payment day is known.</CardDescription></CardHeader>
              <CardContent className="overflow-x-auto px-3 sm:px-6 max-sm:[&_td]:px-2 max-sm:[&_th]:px-2"><Table>
                <TableHeader><TableRow><TableHead>{isAr ? "Customer" : "Vendor"}</TableHead><TableHead className="text-right">Open</TableHead><TableHead className="text-right">Past due</TableHead><TableHead className="text-right">Days late</TableHead></TableRow></TableHeader>
                <TableBody>{list.parties.slice(0, 25).map((p) => (
                  <TableRow key={p.party}><TableCell>{p.party}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(toCents(p.open))}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(toCents(p.overdue))}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.days_late === null ? "—" : `${p.days_late} (${p.paid_count} paid)`}</TableCell></TableRow>
                ))}</TableBody>
              </Table>{list.parties.length > 25 && <p className="mt-2 text-sm text-muted-foreground">The 25 with the most open, of {list.parties.length}.</p>}</CardContent>
            </Card>
          )}
          {list.firm && isAr && <p className="text-sm text-muted-foreground">For statements and reminders, use <Link className="text-primary hover:underline" to="/ar-aging">AR Aging</Link>.</p>}
        </>
      )}
      {businessId && <DocumentForm open={adding} onClose={() => setAdding(false)} businessId={businessId} kind={kind} names={names} />}
      {businessId && <ArapImportDialog open={importing} onClose={() => setImporting(false)} businessId={businessId} booksName={books?.name ?? "these books"} kind={kind} />}
      <DocumentSheet id={params.get("doc")} onClose={() => show(null)} names={names} />
      {alerts.sheet}
    </FiShell>
  );
}
