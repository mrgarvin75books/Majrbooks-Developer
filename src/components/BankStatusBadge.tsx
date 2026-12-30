import { AlertTriangle, CheckCircle2, Circle, Clock } from "lucide-react";
import { bankStatus, type BankConnection } from "@/lib/bankConnections";

const LOOK = { good: [CheckCircle2, "--status-good"], attention: [Clock, "--status-attention"], warning: [AlertTriangle, "--status-warning"], none: [Circle, "--muted-foreground"] } as const;

export function BankStatusBadge({ connection }: { connection: Pick<BankConnection, "status" | "attention"> }) {
  const { text, tone } = bankStatus(connection);
  const [Icon, color] = LOOK[tone];
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium text-foreground"
      style={{ borderColor: `hsl(var(${color}) / 0.5)`, backgroundColor: `hsl(var(${color}) / 0.12)` }}>
      <Icon aria-hidden className="h-3.5 w-3.5" style={{ color: `hsl(var(${color}))` }} />{text}
    </span>
  );
}
