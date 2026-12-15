/**
 * PDF downloads for the Profit and Loss statement and the Schedule C
 * (Form 1040) preparation worksheet built from imported bank transactions.
 *
 * Every figure comes from `computeSummary` (integer cents); this module only
 * lays the numbers out. Nothing is recomputed here except the form's own
 * subtotals (line 3, line 29) that are plain differences of computed lines.
 */
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { formatMoney, type Cents } from "./money";
import { categoryFor, type ScheduleCSummary, type ScheduleCTransaction } from "./scheduleC";

export interface ReportMeta {
  clientName?: string;
  taxYear: number;
  period?: { start: string; end: string } | null;
  /** Marks the report as confirmed by the client. */
  confirmed?: boolean;
  /** Defaults to today; injectable for tests. */
  preparedOn?: Date;
  /** Business transactions to list as supporting detail (optional appendix). */
  transactions?: ScheduleCTransaction[];
}

/** Every Part II line as printed on the form, so blank lines still show. */
export const SCHEDULE_C_PART_II: { line: string; label: string }[] = [
  { line: "8", label: "Advertising" },
  { line: "9", label: "Car and truck expenses" },
  { line: "10", label: "Commissions and fees" },
  { line: "11", label: "Contract labor" },
  { line: "12", label: "Depletion" },
  { line: "13", label: "Depreciation and section 179 expense deduction" },
  { line: "14", label: "Employee benefit programs" },
  { line: "15", label: "Insurance (other than health)" },
  { line: "16a", label: "Interest: Mortgage (paid to banks, etc.)" },
  { line: "16b", label: "Interest: Other" },
  { line: "17", label: "Legal and professional services" },
  { line: "18", label: "Office expense" },
  { line: "19", label: "Pension and profit-sharing plans" },
  { line: "20a", label: "Rent or lease: Vehicles, machinery, and equipment" },
  { line: "20b", label: "Rent or lease: Other business property" },
  { line: "21", label: "Repairs and maintenance" },
  { line: "22", label: "Supplies (not included in Part III)" },
  { line: "23", label: "Taxes and licenses" },
  { line: "24a", label: "Travel" },
  { line: "24b", label: "Deductible meals (50%)" },
  { line: "25", label: "Utilities" },
  { line: "26", label: "Wages (less employment credits)" },
  { line: "27a", label: "Other expenses (from Part V)" },
];

const MARGIN = 48;
const INK: [number, number, number] = [17, 17, 17];
const MUTED: [number, number, number] = [110, 110, 110];
const SHADE: [number, number, number] = [240, 240, 240];

/** The built-in PDF fonts only cover Latin-1; keep text printable. */
export function pdfSafe(text: string): string {
  return (text ?? "")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
}

const money = (c: Cents) => formatMoney(c, { parentheses: true });
const blankIfZero = (c: Cents) => (c ? money(c) : "");

export function pdfFileName(kind: "profit-and-loss" | "schedule-c", clientName: string | undefined, taxYear: number): string {
  const safe = (clientName || "client").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "client";
  return `${kind}-${safe}-${taxYear}.pdf`;
}

function periodText(meta: ReportMeta): string {
  return meta.period?.start ? `${meta.period.start} to ${meta.period.end}` : `Tax year ${meta.taxYear}`;
}

function preparedText(meta: ReportMeta): string {
  return (meta.preparedOn ?? new Date()).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function newDoc(): jsPDF {
  return new jsPDF({ unit: "pt", format: "letter" });
}

const lastY = (doc: jsPDF) => (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? MARGIN;

function ensureSpace(doc: jsPDF, y: number, needed: number): number {
  if (y + needed > doc.internal.pageSize.getHeight() - MARGIN) {
    doc.addPage();
    return MARGIN;
  }
  return y;
}

function paragraph(doc: jsPDF, text: string, y: number, size = 8): number {
  const width = doc.internal.pageSize.getWidth() - MARGIN * 2;
  doc.setFont("helvetica", "normal").setFontSize(size).setTextColor(...MUTED);
  const lines = doc.splitTextToSize(pdfSafe(text), width) as string[];
  y = ensureSpace(doc, y, lines.length * size * 1.3);
  doc.text(lines, MARGIN, y);
  return y + lines.length * size * 1.3;
}

/** Page numbers and a small footer on every page. */
function stampPages(doc: jsPDF, label: string) {
  const pages = doc.getNumberOfPages();
  const w = doc.internal.pageSize.getWidth();
  const h = doc.internal.pageSize.getHeight();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal").setFontSize(7).setTextColor(...MUTED);
    doc.text(pdfSafe(label), MARGIN, h - 24);
    doc.text(`Page ${i} of ${pages}`, w - MARGIN, h - 24, { align: "right" });
  }
}

function confirmedStamp(doc: jsPDF) {
  const w = doc.internal.pageSize.getWidth();
  doc.setFont("helvetica", "bold").setFontSize(9).setTextColor(22, 128, 61);
  doc.text("CLIENT CONFIRMED", w - MARGIN, MARGIN, { align: "right" });
}

/** Business transactions grouped by category, as supporting detail. */
function transactionAppendix(doc: jsPDF, transactions: ScheduleCTransaction[] | undefined) {
  const business = (transactions ?? []).filter((t) => t.type === "income" || t.type === "expense");
  if (!business.length) return;
  doc.addPage();
  doc.setFont("helvetica", "bold").setFontSize(13).setTextColor(...INK);
  doc.text("Supporting transactions", MARGIN, MARGIN);
  const lineOf = (t: ScheduleCTransaction) => {
    const def = categoryFor(t.category);
    if (t.type === "income") return def?.kind === "income" ? def.line : "1";
    return def?.line ?? "27a";
  };
  const rows = [...business]
    .sort((a, b) => a.category.localeCompare(b.category) || a.date.localeCompare(b.date))
    .map((t) => {
      const signed = Math.round(t.amount * 100) * ((t.type === "income" ? t.direction === "out" : t.direction === "in") ? -1 : 1);
      return [pdfSafe(t.date), pdfSafe(t.description), pdfSafe(t.category), lineOf(t), money(signed)];
    });
  autoTable(doc, {
    startY: MARGIN + 12,
    head: [["Date", "Description", "Category", "Line", "Amount"]],
    body: rows,
    margin: { left: MARGIN, right: MARGIN },
    styles: { fontSize: 7.5, cellPadding: 3, textColor: INK },
    headStyles: { fillColor: SHADE, textColor: INK, fontStyle: "bold" },
    columnStyles: { 0: { cellWidth: 58 }, 2: { cellWidth: 120 }, 3: { cellWidth: 32, halign: "center" }, 4: { cellWidth: 70, halign: "right" } },
    didParseCell: (data) => {
      if (data.section === "head" && data.column.index === 3) data.cell.styles.halign = "center";
      if (data.section === "head" && data.column.index === 4) data.cell.styles.halign = "right";
    },
  });
}

function exclusionNote(summary: ScheduleCSummary): string {
  const e = summary.excluded;
  const parts = [
    `transfers between accounts (${money(e.transfers)})`,
    `owner draws and personal items (${money(e.personal)})`,
  ];
  if (e.needsReviewCount) parts.push(`${e.needsReviewCount} item${e.needsReviewCount === 1 ? "" : "s"} still marked for review (${money(e.needsReview)})`);
  return `Excluded from these totals: ${parts.join(", ")}.`;
}

export function buildProfitLossPdf(summary: ScheduleCSummary, meta: ReportMeta): jsPDF {
  const doc = newDoc();
  const p = summary.pnl;
  if (meta.confirmed) confirmedStamp(doc);

  doc.setFont("helvetica", "bold").setFontSize(18).setTextColor(...INK);
  doc.text("Profit and Loss", MARGIN, MARGIN + 14);
  doc.setFont("helvetica", "normal").setFontSize(10).setTextColor(...MUTED);
  const sub = [meta.clientName, periodText(meta), "Cash basis", `Prepared ${preparedText(meta)}`].filter(Boolean).join("  |  ");
  doc.text(pdfSafe(sub), MARGIN, MARGIN + 32);

  type Row = { label: string; amount?: string; kind: "head" | "item" | "total" | "net" };
  const rows: Row[] = [{ label: "Income", kind: "head" }];
  if (p.income.length) p.income.forEach((r) => rows.push({ label: r.category, amount: money(r.amount), kind: "item" }));
  else rows.push({ label: "No income recorded", amount: money(0), kind: "item" });
  rows.push({ label: "Total income", amount: money(p.totalIncome), kind: "total" });
  if (p.cogs) {
    rows.push({ label: "Cost of goods sold", amount: money(p.cogs), kind: "item" });
    rows.push({ label: "Gross profit", amount: money(p.grossProfit), kind: "total" });
  }
  rows.push({ label: "Expenses", kind: "head" });
  if (p.expenses.length) p.expenses.forEach((r) => rows.push({ label: r.category, amount: money(r.amount), kind: "item" }));
  else rows.push({ label: "No expenses recorded", amount: money(0), kind: "item" });
  rows.push({ label: "Total expenses", amount: money(p.totalExpenses), kind: "total" });
  rows.push({ label: p.netProfit < 0 ? "Net loss" : "Net profit", amount: money(p.netProfit), kind: "net" });

  autoTable(doc, {
    startY: MARGIN + 50,
    body: rows.map((r) => [pdfSafe(r.label), r.amount ?? ""]),
    theme: "plain",
    margin: { left: MARGIN, right: MARGIN },
    styles: { fontSize: 10, cellPadding: { top: 4, bottom: 4, left: 6, right: 6 }, textColor: INK },
    columnStyles: { 1: { halign: "right", cellWidth: 130 } },
    didParseCell: (data) => {
      const r = rows[data.row.index];
      if (!r) return;
      if (r.kind === "head") { data.cell.styles.fontStyle = "bold"; data.cell.styles.fillColor = SHADE; }
      if (r.kind === "item" && data.column.index === 0) data.cell.styles.cellPadding = { top: 4, bottom: 4, left: 22, right: 6 };
      if (r.kind === "total" || r.kind === "net") data.cell.styles.fontStyle = "bold";
      if (r.kind === "net") data.cell.styles.fontSize = 12;
    },
    didDrawCell: (data) => {
      const r = rows[data.row.index];
      if (!r || data.section !== "body") return;
      const { x, y, width } = data.cell;
      if (r.kind === "total") { doc.setDrawColor(...INK).setLineWidth(0.6); doc.line(x, y, x + width, y); }
      if (r.kind === "net") { doc.setDrawColor(...INK).setLineWidth(0.6); doc.line(x, y, x + width, y); doc.line(x, y + 2, x + width, y + 2); }
    },
  });

  let y = lastY(doc) + 24;
  y = paragraph(doc, exclusionNote(summary), y);
  y = paragraph(doc, "Prepared by MAJR Books from bank statement data. Figures are on a cash basis and have not been audited or reviewed. Review before relying on them.", y + 4);

  transactionAppendix(doc, meta.transactions);
  stampPages(doc, `Profit and Loss${meta.clientName ? ` - ${meta.clientName}` : ""} - ${periodText(meta)}`);
  return doc;
}

export function buildScheduleCPdf(summary: ScheduleCSummary, meta: ReportMeta): jsPDF {
  const doc = newDoc();
  const sc = summary.scheduleC;
  const w = doc.internal.pageSize.getWidth();
  if (meta.confirmed) confirmedStamp(doc);

  // Form header
  doc.setFont("helvetica", "bold").setFontSize(14).setTextColor(...INK);
  doc.text("SCHEDULE C (Form 1040)", MARGIN, MARGIN + 14);
  doc.setFont("helvetica", "normal").setFontSize(10);
  doc.text("Profit or Loss From Business (Sole Proprietorship)", MARGIN, MARGIN + 30);
  doc.setFont("helvetica", "bold").setFontSize(16);
  doc.text(String(meta.taxYear), w - MARGIN, MARGIN + 18, { align: "right" });
  doc.setFont("helvetica", "italic").setFontSize(8).setTextColor(...MUTED);
  doc.text("Preparation worksheet - not an official IRS form. Transfer these figures to the IRS form or your tax software.", MARGIN, MARGIN + 44);
  doc.setDrawColor(...INK).setLineWidth(1.2);
  doc.line(MARGIN, MARGIN + 52, w - MARGIN, MARGIN + 52);

  autoTable(doc, {
    startY: MARGIN + 60,
    body: [
      ["Name of proprietor", pdfSafe(meta.clientName ?? ""), "Period", pdfSafe(periodText(meta))],
      ["Principal business or profession", "", "Business code (NAICS)", ""],
      ["Accounting method", "Cash", "Prepared", preparedText(meta)],
    ],
    theme: "grid",
    margin: { left: MARGIN, right: MARGIN },
    styles: { fontSize: 8.5, cellPadding: 4, textColor: INK, lineColor: [190, 190, 190] },
    columnStyles: { 0: { textColor: MUTED, cellWidth: 140 }, 2: { textColor: MUTED, cellWidth: 110 } },
  });

  type FormRow = { line: string; label: string; amount: string; total?: boolean; section?: boolean };
  const sec = (label: string): FormRow => ({ line: "", label, amount: "", section: true });
  const ln = (line: string, label: string, c: Cents, total = false): FormRow => ({ line, label, amount: total ? money(c) : blankIfZero(c), total });

  const byLine = new Map(sc.expenseLines.map((l) => [l.line, l.amount]));
  const tentative = sc.line7GrossIncome - sc.line28TotalExpenses;
  const rows: FormRow[] = [
    sec("Part I  Income"),
    ln("1", "Gross receipts or sales", sc.line1GrossReceipts),
    ln("2", "Returns and allowances", 0),
    ln("3", "Subtract line 2 from line 1", sc.line1GrossReceipts),
    ln("4", "Cost of goods sold", sc.line4Cogs),
    ln("5", "Gross profit. Subtract line 4 from line 3", sc.line5GrossProfit),
    ln("6", "Other income", sc.line6OtherIncome),
    ln("7", "Gross income. Add lines 5 and 6", sc.line7GrossIncome, true),
    sec("Part II  Expenses"),
    ...SCHEDULE_C_PART_II.map((l) => ln(l.line, l.label, byLine.get(l.line) ?? 0)),
    ln("28", "Total expenses before expenses for business use of home", sc.line28TotalExpenses, true),
    ln("29", "Tentative profit or (loss). Subtract line 28 from line 7", tentative),
    ln("30", "Expenses for business use of your home (Form 8829 or simplified method)", 0),
    ln("31", `Net ${sc.line31NetProfit < 0 ? "loss" : "profit"}. Subtract line 30 from line 29`, sc.line31NetProfit, true),
  ];

  autoTable(doc, {
    startY: lastY(doc) + 10,
    body: rows.map((r) => [r.line, pdfSafe(r.label), r.amount]),
    theme: "plain",
    margin: { left: MARGIN, right: MARGIN },
    styles: { fontSize: 8.5, cellPadding: { top: 2.2, bottom: 2.2, left: 5, right: 5 }, textColor: INK },
    columnStyles: { 0: { cellWidth: 34, fontStyle: "bold" }, 2: { cellWidth: 120, halign: "right" } },
    didParseCell: (data) => {
      const r = rows[data.row.index];
      if (!r) return;
      if (r.section) { data.cell.styles.fontStyle = "bold"; data.cell.styles.fillColor = SHADE; }
      if (r.total) data.cell.styles.fontStyle = "bold";
    },
    didDrawCell: (data) => {
      const r = rows[data.row.index];
      if (!r || r.section || data.section !== "body") return;
      const { x, y, width, height } = data.cell;
      if (data.column.index === 2) {
        doc.setDrawColor(...INK).setLineWidth(r.total ? 1 : 0.4);
        doc.line(x + 4, y + height, x + width, y + height);
        if (r.total) doc.line(x + 4, y + height + 2, x + width, y + height + 2);
      } else {
        doc.setDrawColor(225, 225, 225).setLineWidth(0.3);
        doc.line(x, y + height, x + width, y + height);
      }
    },
  });

  let y = lastY(doc) + 16;

  if (sc.otherExpenseDetail.length) {
    y = ensureSpace(doc, y, 60);
    autoTable(doc, {
      startY: y,
      head: [["Part V  Other Expenses (line 27a detail)", ""]],
      body: [
        ...sc.otherExpenseDetail.map((r) => [pdfSafe(r.category), money(r.amount)]),
        ["Total other expenses (line 48 / line 27a)", money(byLine.get("27a") ?? 0)],
      ],
      theme: "grid",
      margin: { left: MARGIN, right: MARGIN },
      styles: { fontSize: 9, cellPadding: 4, textColor: INK, lineColor: [190, 190, 190] },
      headStyles: { fillColor: SHADE, textColor: INK, fontStyle: "bold" },
      columnStyles: { 1: { halign: "right", cellWidth: 120 } },
      didParseCell: (data) => {
        if (data.section === "body" && data.row.index === sc.otherExpenseDetail.length) data.cell.styles.fontStyle = "bold";
      },
    });
    y = lastY(doc) + 16;
  }

  y = paragraph(doc, "Meals are shown at the 50% deductible amount. " + exclusionNote(summary), y);
  y = paragraph(doc, "Prepared by MAJR Books from bank statement data. Line 2, line 30 and Part III (cost of goods sold detail) need the preparer's input. Tax mappings are a starting point and must be reviewed by a qualified professional before filing.", y + 4);

  transactionAppendix(doc, meta.transactions);
  stampPages(doc, `Schedule C worksheet${meta.clientName ? ` - ${meta.clientName}` : ""} - Tax year ${meta.taxYear}`);
  return doc;
}

export function downloadProfitLossPdf(summary: ScheduleCSummary, meta: ReportMeta) {
  buildProfitLossPdf(summary, meta).save(pdfFileName("profit-and-loss", meta.clientName, meta.taxYear));
}

export function downloadScheduleCPdf(summary: ScheduleCSummary, meta: ReportMeta) {
  buildScheduleCPdf(summary, meta).save(pdfFileName("schedule-c", meta.clientName, meta.taxYear));
}
