import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, FileText, Printer } from "lucide-react";
import Layout from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BooksPicker, BooksUnavailable } from "@/components/books/BooksPicker";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatMoney, type Cents } from "@/lib/money";
import { cn } from "@/lib/utils";
import { COMPARISON_LABELS, PRESET_LABELS, type Comparison, type PeriodPreset } from "@/lib/reportPeriods";
import type { ReportFilters } from "@/components/reports/useReport";
import { basisLabel, checksOut, type Basis, type ReportDoc, type ReportMeta } from "@/lib/reports";
import { exportReportCsv, exportReportPdf, exportReportXlsx, printReport } from "@/lib/reportExport";

interface ControlsProps {
  mode: "period" | "asOf";
  filters: ReportFilters;
  setFilters: (f: ReportFilters) => void;
  setPreset: (p: PeriodPreset) => void;
  defaultBasis: Basis;
  comparisons?: Comparison[];
  showBasis?: boolean;
}

export function ReportControls({ mode, filters, setFilters, setPreset, defaultBasis, comparisons, showBasis = true }: ControlsProps) {
  const options = comparisons ?? (["none", "previous_period", "previous_year", "monthly", "quarterly"] as Comparison[]);
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="space-y-1">
        <Label className="text-xs">{mode === "asOf" ? "As of" : "Period"}</Label>
        <Select value={filters.preset} onValueChange={(v) => setPreset(v as PeriodPreset)}>
          <SelectTrigger className="w-[180px]" aria-label="Report period"><SelectValue /></SelectTrigger>
          <SelectContent>
            {(Object.keys(PRESET_LABELS) as PeriodPreset[]).map((p) => (
              <SelectItem key={p} value={p}>{mode === "asOf" && p !== "custom" ? `End of ${PRESET_LABELS[p].toLowerCase()}` : PRESET_LABELS[p]}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {mode === "period" && (
        <div className="space-y-1">
          <Label htmlFor="report-from" className="text-xs">From</Label>
          <Input id="report-from" type="date" className="w-[150px]" value={filters.from}
            onChange={(e) => setFilters({ ...filters, preset: "custom", from: e.target.value })} />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="report-to" className="text-xs">{mode === "asOf" ? "Date" : "To"}</Label>
        <Input id="report-to" type="date" className="w-[150px]" value={filters.to}
          onChange={(e) => setFilters({ ...filters, preset: "custom", to: e.target.value, from: mode === "asOf" ? e.target.value : filters.from })} />
      </div>
      {options.length > 1 && (
        <div className="space-y-1">
          <Label className="text-xs">Compare</Label>
          <Select value={filters.comparison} onValueChange={(v) => setFilters({ ...filters, comparison: v as Comparison })}>
            <SelectTrigger className="w-[190px]" aria-label="Comparison"><SelectValue /></SelectTrigger>
            <SelectContent>
              {options.map((c) => <SelectItem key={c} value={c}>{mode === "asOf" && c === "previous_period" ? "Previous month end" : COMPARISON_LABELS[c]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      {showBasis && (
        <div className="space-y-1">
          <Label className="text-xs">Basis</Label>
          <Select value={filters.basis ?? defaultBasis} onValueChange={(v) => setFilters({ ...filters, basis: v as Basis })}>
            <SelectTrigger className="w-[150px]" aria-label="Accounting basis"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="accrual">Accrual basis</SelectItem>
              <SelectItem value="cash">Cash basis</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  );
}

export function ExportMenu({ doc, meta, disabled }: { doc: ReportDoc | null; meta: ReportMeta | null; disabled?: boolean }) {
  const { toast } = useToast();
  const run = (fn: (d: ReportDoc, m: ReportMeta) => void) => () => {
    if (!doc || !meta) return;
    try { fn(doc, meta); } catch (err) {
      toast({ title: "Export failed", description: err instanceof Error ? err.message : String(err), variant: "destructive" });
    }
  };
  const off = disabled || !doc || !meta;
  return (
    <div className="flex gap-2">
      <Button variant="outline" size="sm" onClick={run(printReport)} disabled={off}>
        <Printer className="h-4 w-4 mr-2" />Print
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={off}><Download className="h-4 w-4 mr-2" />Export</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={run(exportReportPdf)}><FileText className="h-4 w-4 mr-2" />PDF</DropdownMenuItem>
          <DropdownMenuItem onClick={run(exportReportXlsx)}><FileSpreadsheet className="h-4 w-4 mr-2" />Excel (.xlsx)</DropdownMenuItem>
          <DropdownMenuItem onClick={run(exportReportCsv)}><FileText className="h-4 w-4 mr-2" />CSV</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Page frame: title, books picker, filters, export buttons, then the report. */
export function ReportPage({ title, description, controls, actions, children }: {
  title: string; description: string; controls?: ReactNode; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <Layout>
      <div className="p-6 space-y-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <h1 className="text-3xl font-bold">{title}</h1>
            <p className="text-muted-foreground mt-1">{description}</p>
          </div>
          <BooksPicker />
        </div>
        <BooksUnavailable />
        {(controls || actions) && (
          <Card>
            <CardContent className="pt-6 flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
              {controls}
              {actions}
            </CardContent>
          </Card>
        )}
        {children}
      </div>
    </Layout>
  );
}

/** The report header as it appears on screen (and on exports). */
export function ReportHeading({ doc, meta }: { doc: ReportDoc; meta: ReportMeta }) {
  return (
    <div className="text-center space-y-0.5 pb-4">
      <p className="text-sm text-muted-foreground">{meta.firmName}</p>
      <p className="text-sm text-muted-foreground">
        {meta.clientName ? `Client: ${meta.clientName}` : meta.booksName === meta.firmName ? "Firm books" : meta.booksName}
      </p>
      <h2 className="text-xl font-semibold">{doc.title}</h2>
      <p className="text-sm text-muted-foreground">{meta.period} · {basisLabel(meta.basis)}</p>
    </div>
  );
}

export function CheckBanner({ doc, okText }: { doc: ReportDoc; okText: string }) {
  if (!doc.check) return null;
  if (checksOut(doc)) {
    return (
      <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
        <CheckCircle2 className="h-4 w-4" />{okText}
      </p>
    );
  }
  const money = doc.columns.map((c, i) => ({ c, v: doc.check!.values[i - 1] })).filter((x, i) => i > 0 && x.c.type === "money" && x.v !== 0);
  return (
    <Alert variant="destructive">
      <AlertTriangle className="h-4 w-4" />
      <AlertTitle>Accounting validation error</AlertTitle>
      <AlertDescription>
        {doc.check.label}: {money.map((x) => `${x.c.label ? `${x.c.label} ` : ""}${formatMoney(x.v, { parentheses: true })}`).join(", ")}.
        {" "}The figures below are shown as calculated so the problem can be found; don't rely on them until this is fixed.
      </AlertDescription>
    </Alert>
  );
}

const ROW_STYLE: Record<string, string> = {
  section: "font-semibold bg-muted/40",
  group: "font-medium",
  account: "",
  subtotal: "font-medium border-t",
  total: "font-semibold border-t",
  grand: "font-bold border-t-2 border-b bg-primary/5",
  note: "text-muted-foreground",
};

/** A statement as a table. Account rows can link to their general ledger. */
export function ReportTable({ doc, accountLink }: { doc: ReportDoc; accountLink?: (accountId: string) => string }) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            {doc.columns.map((c, i) => (
              <TableHead key={i} className={cn(c.type === "money" && "text-right whitespace-nowrap", i === 0 && "min-w-[260px]")}>{c.label}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {doc.rows.map((row, ri) => (
            <TableRow key={ri} className={ROW_STYLE[row.kind]}>
              {row.cells.map((cell, ci) => {
                if (ci === 0) {
                  const label = String(cell ?? "");
                  return (
                    <TableCell key={ci} style={{ paddingLeft: `${1 + row.depth * 1.25}rem` }}>
                      {row.accountId && accountLink
                        ? <Link to={accountLink(row.accountId)} className="hover:underline">{label}</Link>
                        : label}
                    </TableCell>
                  );
                }
                const money = doc.columns[ci]?.type === "money";
                return (
                  <TableCell key={ci} className={cn(money && "text-right tabular-nums whitespace-nowrap", money && typeof cell === "number" && cell < 0 && "text-destructive")}>
                    {cell === null || cell === undefined ? "" : money ? formatMoney(cell as Cents, { parentheses: true }) : String(cell)}
                  </TableCell>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function ReportSkeleton() {
  return (
    <Card><CardContent className="pt-6 space-y-3">
      {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-6 w-full" />)}
    </CardContent></Card>
  );
}

export function ReportError({ error }: { error: unknown }) {
  const missing = /could not find the function|PGRST202|42883/i.test(String((error as { message?: string })?.message ?? error) + String((error as { code?: string })?.code ?? ""));
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {missing
          ? "Reports need the database update 20261219100000_ledger_reports.sql. Ask your administrator to install it."
          : `The report couldn't be produced: ${ledgerErrorMessage(error)}`}
      </AlertDescription>
    </Alert>
  );
}

export function EmptyBooks() {
  return (
    <Card><CardContent className="py-12 text-center text-muted-foreground">
      Choose the books to report on.
    </CardContent></Card>
  );
}

export function SummaryTile({ title, value, strong }: { title: string; value: Cents; strong?: boolean }) {
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-sm font-medium">{title}</CardTitle></CardHeader>
      <CardContent>
        <div className={cn("text-2xl font-bold tabular-nums", strong && value < 0 && "text-destructive")}>
          {formatMoney(value, { parentheses: true })}
        </div>
      </CardContent>
    </Card>
  );
}
