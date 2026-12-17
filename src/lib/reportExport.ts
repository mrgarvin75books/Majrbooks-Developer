/**
 * One exporter for every financial report: PDF (with firm, client, title,
 * period, basis, generation date and "Page X of Y"), Excel, CSV and print.
 *
 * Money cells are integer cents in the ReportDoc; files get plain numbers
 * (dollars, 2 decimals) so spreadsheets can add them up. CSV text cells are
 * protected against formula injection by lib/csv; Excel cells are written as
 * typed values (strings are never formulas).
 */
import jsPDF from "jspdf";
import autoTable, { type RowInput } from "jspdf-autotable";
import * as XLSX from "xlsx";
import { downloadCsv, type CsvCell } from "@/lib/csv";
import { formatMoney, type Cents } from "@/lib/money";
import { metaBasisText, reportFileName, type ReportDoc, type ReportMeta, type ReportRow } from "@/lib/reports";

const INDENT = "    ";

export function generatedLabel(d: Date): string {
  return d.toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Header lines every export starts with. */
export function headerLines(doc: Pick<ReportDoc, "title">, meta: ReportMeta): string[] {
  return [
    meta.firmName,
    meta.clientName ? `Client: ${meta.clientName}` : meta.booksName === meta.firmName ? "Firm books" : `Books: ${meta.booksName}`,
    doc.title,
    meta.period,
    metaBasisText(meta),
    `Generated ${generatedLabel(meta.generatedAt)}`,
  ];
}

const dollars = (c: Cents) => Math.round(c) / 100;

/** Text that a spreadsheet would run as a formula gets an apostrophe, even when indented. */
const safeText = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);

function rowValues(doc: ReportDoc, row: ReportRow): CsvCell[] {
  return row.cells.map((cell, i) => {
    if (i === 0) return `${INDENT.repeat(row.depth)}${safeText(String(cell ?? ""))}`;
    if (cell === null || cell === undefined) return null;
    return doc.columns[i]?.type === "money" ? dollars(cell as Cents) : safeText(String(cell));
  });
}

function footerRows(doc: ReportDoc): CsvCell[][] {
  const rows: CsvCell[][] = [];
  if (doc.check) {
    rows.push([]);
    rows.push([doc.check.label, ...doc.columns.slice(1).map((c, i) => (c.type === "money" ? dollars(doc.check!.values[i] ?? 0) : null))]);
  }
  for (const n of doc.notes) rows.push([n]);
  return rows;
}

/** The rows a CSV or spreadsheet export contains (header block included). */
export function reportTableRows(doc: ReportDoc, meta: ReportMeta): CsvCell[][] {
  return [
    ...headerLines(doc, meta).map((l) => [l]),
    [],
    doc.columns.map((c) => c.label),
    ...doc.rows.map((r) => rowValues(doc, r)),
    ...footerRows(doc),
  ];
}

const fileBase = (doc: ReportDoc, meta: ReportMeta) => reportFileName(doc.title, meta.clientName ?? meta.booksName, meta.period);

export function exportReportCsv(doc: ReportDoc, meta: ReportMeta): void {
  downloadCsv(`${fileBase(doc, meta)}.csv`, reportTableRows(doc, meta));
}

/** Builds the workbook (separate from the download so it can be tested). */
export function reportWorkbook(doc: ReportDoc, meta: ReportMeta): XLSX.WorkBook {
  const rows = reportTableRows(doc, meta);
  const sheet = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((c) => (c === undefined ? null : c))));
  // Money columns get an accounting number format.
  const headerCount = headerLines(doc, meta).length + 2;
  const range = XLSX.utils.decode_range(sheet["!ref"] ?? "A1");
  for (let r = headerCount; r <= range.e.r; r++) {
    for (let c = 1; c <= range.e.c; c++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === "n") cell.z = "#,##0.00;(#,##0.00)";
    }
  }
  sheet["!cols"] = [{ wch: 48 }, ...doc.columns.slice(1).map((c) => ({ wch: c.type === "money" ? 16 : 24 }))];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, doc.title.replace(/[\\/?*[\]:]/g, " ").slice(0, 31));
  return book;
}

export function exportReportXlsx(doc: ReportDoc, meta: ReportMeta): void {
  XLSX.writeFile(reportWorkbook(doc, meta), `${fileBase(doc, meta)}.xlsx`);
}

const STYLE: Partial<Record<ReportRow["kind"], { fontStyle?: "bold" | "normal"; fillColor?: [number, number, number] }>> = {
  section: { fontStyle: "bold" },
  group: { fontStyle: "normal" },
  subtotal: { fontStyle: "bold" },
  total: { fontStyle: "bold" },
  grand: { fontStyle: "bold", fillColor: [236, 248, 244] },
};

/** Builds the PDF document (separate from saving so print can reuse it). */
export function reportPdf(doc: ReportDoc, meta: ReportMeta): jsPDF {
  const moneyCols = doc.columns.filter((c) => c.type === "money").length;
  const landscape = doc.columns.length > 5 || moneyCols > 3;
  const pdf = new jsPDF({ orientation: landscape ? "landscape" : "portrait", unit: "pt", format: "letter" });
  const width = pdf.internal.pageSize.getWidth();
  const height = pdf.internal.pageSize.getHeight();
  const totalPagesExp = "{total_pages_count_string}";
  const [firm, who, title, period, basis, generated] = headerLines(doc, meta);

  const body: RowInput[] = doc.rows.map((row) => row.cells.map((cell, i) => {
    const style = STYLE[row.kind] ?? {};
    if (i === 0) return { content: `${INDENT.repeat(row.depth)}${cell ?? ""}`, styles: style };
    const text = cell === null || cell === undefined ? ""
      : doc.columns[i]?.type === "money" ? formatMoney(cell as Cents, { parentheses: true }) : String(cell);
    return { content: text, styles: { ...style, halign: doc.columns[i]?.type === "money" ? "right" : "left" } };
  }));
  if (doc.check) {
    body.push([{ content: doc.check.label, styles: { fontStyle: "bold" } },
      ...doc.columns.slice(1).map((c, i) => ({
        content: c.type === "money" ? formatMoney(doc.check!.values[i] ?? 0, { parentheses: true }) : "",
        styles: { halign: "right" as const, fontStyle: "bold" as const,
          textColor: (doc.check!.values[i] ?? 0) !== 0 ? [200, 30, 30] as [number, number, number] : [90, 90, 90] as [number, number, number] },
      }))]);
  }

  const drawChrome = () => {
    pdf.setFontSize(9); pdf.setTextColor(90);
    pdf.text(firm, width / 2, 30, { align: "center" });
    pdf.text(who, width / 2, 43, { align: "center" });
    pdf.setFontSize(15); pdf.setTextColor(20);
    pdf.text(title, width / 2, 64, { align: "center" });
    pdf.setFontSize(9); pdf.setTextColor(90);
    pdf.text(`${period}  ·  ${basis}`, width / 2, 80, { align: "center" });
    pdf.setFontSize(8);
    pdf.text(generated, 36, height - 20);
    // Left-aligned at a fixed spot: the page-count placeholder is replaced after layout.
    pdf.text(`Page ${pdf.getNumberOfPages()} of ${totalPagesExp}`, width - 36 - pdf.getTextWidth("Page 999 of 999"), height - 20);
  };

  autoTable(pdf, {
    head: [doc.columns.map((c, i) => ({ content: c.label, styles: { halign: i === 0 || c.type === "text" ? "left" : "right" } }))],
    body,
    startY: 112,
    margin: { top: 112, bottom: 40, left: 36, right: 36 },
    theme: "plain",
    styles: { fontSize: doc.columns.length > 8 ? 6.5 : 8.5, cellPadding: 3, overflow: "linebreak" },
    headStyles: { fillColor: [0, 160, 120], textColor: 255, fontStyle: "bold" },
    columnStyles: { 0: { cellWidth: doc.columns.length > 8 ? 120 : "auto" } },
    didDrawPage: drawChrome,
  });
  let y = (pdf as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 112;
  if (doc.notes.length) {
    pdf.setFontSize(8); pdf.setTextColor(90);
    for (const note of doc.notes) {
      const lines = pdf.splitTextToSize(note, width - 72) as string[];
      if (y + 14 + lines.length * 10 > height - 40) { pdf.addPage(); drawChrome(); y = 112; }
      pdf.text(lines, 36, y + 14);
      y += 6 + lines.length * 10;
    }
  }
  pdf.putTotalPages(totalPagesExp);
  return pdf;
}

export function exportReportPdf(doc: ReportDoc, meta: ReportMeta): void {
  reportPdf(doc, meta).save(`${fileBase(doc, meta)}.pdf`);
}

/** Opens the report as a print-ready PDF (same header and page numbers) and starts printing. */
export function printReport(doc: ReportDoc, meta: ReportMeta): void {
  const pdf = reportPdf(doc, meta);
  pdf.autoPrint();
  const url = pdf.output("bloburl");
  const win = window.open(String(url), "_blank");
  if (!win) pdf.save(`${fileBase(doc, meta)}.pdf`);
}
