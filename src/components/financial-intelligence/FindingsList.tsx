import { CheckCircle2, ChevronRight } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { CATEGORY_LABEL, type Finding } from "@/lib/financialIntelligence";
import { SeverityBadge, StatusText } from "./badges";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Alerts as rows; the whole row opens the alert. */
export function FindingsList({ findings, loading, onOpen, clientName, assigneeName, empty }: {
  findings: Finding[] | undefined; loading: boolean; onOpen: (id: string) => void;
  clientName?: (businessId: string) => string | undefined; assigneeName?: (userId: string) => string | undefined; empty: string;
}) {
  if (loading) return <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16" />)}</div>;
  if (!findings?.length) return <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><CheckCircle2 className="h-4 w-4 shrink-0" />{empty}</p>;
  return (
    <ul className="divide-y">
      {findings.map((f) => (
        <li key={f.id}>
          <button type="button" onClick={() => onOpen(f.id)} className="grid w-full grid-cols-[1fr_auto] items-center gap-3 px-4 py-3 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:grid-cols-[6.5rem_1fr_auto_auto]">
            <span className="order-2 sm:order-1"><SeverityBadge value={f.severity} /></span>
            <span className="order-1 col-span-1 min-w-0 sm:order-2">
              <span className="block font-medium">{f.title}</span>
              <span className="mt-0.5 block text-sm text-muted-foreground">
                {[clientName?.(f.business_id), CATEGORY_LABEL[f.category], `Detected ${day(f.first_detected_at)}`,
                  f.assigned_to && assigneeName && (assigneeName(f.assigned_to) ? `Assigned to ${assigneeName(f.assigned_to)}` : "Assigned"),
                  f.cleared_at && "No longer detected"].filter(Boolean).join(" · ")}
              </span>
            </span>
            <span className="order-3"><StatusText value={f.status} /></span>
            <ChevronRight className="order-4 hidden h-4 w-4 text-muted-foreground sm:block" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}
