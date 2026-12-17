import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { formatMoney, toCents } from "@/lib/money";
import { INVOICE_STATUS_LABEL, type InvoiceStatus } from "@/lib/invoices";

type Details = Record<string, unknown>;

const statusWord = (s: unknown) => INVOICE_STATUS_LABEL[(s as InvoiceStatus)] ?? String(s ?? "");
const money = (v: unknown) => formatMoney(toCents(v as number));

/** One line of plain English per audit entry. */
export function describeInvoiceEvent(action: string, d: Details): string {
  switch (action) {
    case "invoice_created": return `Created as ${statusWord(d.status).toLowerCase()} for ${money(d.amount)}`;
    case "invoice_status_changed":
      return `${statusWord(d.from)} → ${statusWord(d.to)}${d.reason ? ` (${d.reason})` : ""}`;
    case "invoice_updated": {
      const from = (d.from ?? {}) as Details, to = (d.to ?? {}) as Details;
      const parts: string[] = [];
      if (from.amount !== to.amount) parts.push(`total ${money(from.amount)} → ${money(to.amount)}`);
      if (from.issue_date !== to.issue_date) parts.push(`date ${from.issue_date} → ${to.issue_date}`);
      if (from.due_date !== to.due_date) parts.push(`due ${from.due_date} → ${to.due_date}`);
      if (from.discount !== to.discount) parts.push(`discount ${money(from.discount)} → ${money(to.discount)}`);
      return parts.length ? `Edited: ${parts.join(", ")}` : "Edited";
    }
    case "payment_recorded": return `Payment of ${money(d.amount)} recorded${d.reference ? ` (${d.reference})` : ""}`;
    case "payment_voided": return `Payment of ${money(d.amount)} voided: ${d.reason ?? ""}`;
    case "refund_recorded": return `Refund of ${money(d.amount)} recorded`;
    case "refund_voided": return `Refund of ${money(d.amount)} voided: ${d.reason ?? ""}`;
    default: return action.replace(/_/g, " ");
  }
}

export function InvoiceHistory({ invoiceId }: { invoiceId: string }) {
  const history = useQuery({
    queryKey: ["invoice-history", invoiceId],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("invoice_history", { p_invoice_id: invoiceId });
      if (error) throw error;
      return data ?? [];
    },
  });
  return (
    <div className="space-y-3">
      <h3 className="font-semibold">History</h3>
      {history.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (history.data ?? []).length === 0 ? (
        <p className="text-sm text-muted-foreground">No history recorded.</p>
      ) : (
        <ol className="space-y-2 text-sm">
          {(history.data ?? []).map((h, i) => (
            <li key={i} className="border-l-2 pl-3">
              <div>{describeInvoiceEvent(h.action, (h.details ?? {}) as Details)}</div>
              <div className="text-xs text-muted-foreground">
                {new Date(h.at).toLocaleString()}{h.user_name ? ` · ${h.user_name}` : ""}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
