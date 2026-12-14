import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { FIRM_ROLE_LABEL, useFirm, useFirmStaff } from "@/hooks/useFirm";

const UNASSIGNED = "__unassigned__";

interface Props {
  clientId: string;
  assignedStaffId: string | null;
  /** Shown when the viewer can't change the assignment. */
  assignedStaffName?: string | null;
  onChanged?: (staffId: string | null) => void;
  className?: string;
}

/**
 * Who in the firm looks after a client. Owners, firm admins and accountants
 * can change it; everyone else sees the name.
 */
export function AssignStaffSelect({ clientId, assignedStaffId, assignedStaffName, onChanged, className }: Props) {
  const { canAssignClients, userId } = useFirm();
  const { data: staff = [] } = useFirmStaff();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);

  const current = staff.find((s) => s.user_id === assignedStaffId);
  const label = current
    ? current.user_id === userId ? `${current.name} (you)` : current.name
    : assignedStaffName || "Unassigned";

  if (!canAssignClients || staff.length === 0) {
    return <span className={className ?? "text-sm"}>{assignedStaffId ? label : <span className="text-muted-foreground">Unassigned</span>}</span>;
  }

  const change = async (value: string) => {
    const next = value === UNASSIGNED ? null : value;
    if (next === assignedStaffId) return;
    setSaving(true);
    const { error } = await supabase.from("clients").update({ assigned_staff_id: next }).eq("id", clientId);
    setSaving(false);
    if (error) {
      toast({ title: "Couldn't assign the client", description: error.message, variant: "destructive" });
      return;
    }
    const who = staff.find((s) => s.user_id === next)?.name;
    toast({ title: next ? `Assigned to ${who}` : "Client unassigned" });
    queryClient.invalidateQueries({ queryKey: ["firm-dashboard"] });
    onChanged?.(next);
  };

  return (
    <Select value={assignedStaffId ?? UNASSIGNED} onValueChange={change} disabled={saving}>
      <SelectTrigger className={className ?? "h-8 w-[180px] text-sm"} aria-label="Assigned staff">
        <SelectValue placeholder="Unassigned">{label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
        {staff.map((s) => (
          <SelectItem key={s.user_id} value={s.user_id}>
            {s.name}{s.user_id === userId ? " (you)" : ""} · {FIRM_ROLE_LABEL[s.role] ?? s.role}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
