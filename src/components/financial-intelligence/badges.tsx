import { AlertOctagon, AlertTriangle, CheckCircle2, CircleDashed, Info, TriangleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { AREA_LABEL, SEVERITY_LABEL, STATUS_LABEL, type AreaStatus, type FindingStatus, type Severity } from "@/lib/financialIntelligence";

/** Risk and status chips. The color is never the only signal: each has an icon and its name. */
function Chip({ icon: Icon, tone, children, className }: { icon: LucideIcon; tone: string; children: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium text-foreground", className)}
      style={{ borderColor: `hsl(var(${tone}) / 0.45)`, backgroundColor: `hsl(var(${tone}) / 0.12)` }}>
      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: `hsl(var(${tone}))` }} aria-hidden />
      {children}
    </span>
  );
}

const SEVERITY: Record<Severity, [LucideIcon, string]> = {
  low: [Info, "--muted-foreground"],
  moderate: [AlertTriangle, "--status-attention"],
  high: [TriangleAlert, "--status-warning"],
  critical: [AlertOctagon, "--status-critical"],
};
export function SeverityBadge({ value }: { value: Severity }) {
  const [icon, tone] = SEVERITY[value];
  return <Chip icon={icon} tone={tone}>{SEVERITY_LABEL[value]}</Chip>;
}

const AREA: Record<AreaStatus, [LucideIcon, string]> = {
  healthy: [CheckCircle2, "--status-good"],
  attention: [AlertTriangle, "--status-attention"],
  warning: [TriangleAlert, "--status-warning"],
  critical: [AlertOctagon, "--status-critical"],
  not_enough_data: [CircleDashed, "--muted-foreground"],
};
export function AreaBadge({ value }: { value: AreaStatus }) {
  const [icon, tone] = AREA[value];
  return <Chip icon={icon} tone={tone}>{AREA_LABEL[value]}</Chip>;
}

export function StatusText({ value }: { value: FindingStatus }) {
  return <span className={cn("block text-xs whitespace-nowrap", value === "new" ? "font-semibold" : "text-muted-foreground")}>{STATUS_LABEL[value]}</span>;
}
