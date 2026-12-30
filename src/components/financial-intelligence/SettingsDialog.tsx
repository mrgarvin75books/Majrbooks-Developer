import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { supabase } from "@/integrations/supabase/client";
import { useFiAction } from "@/hooks/useFinancialIntelligence";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";

const GROUPS: { title: string; fields: [key: string, label: string][] }[] = [
  { title: "Cash", fields: [
    ["cash_days_moderate", "Moderate when cash covers fewer days than"], ["cash_days_high", "High when fewer than"],
    ["cash_days_critical", "Critical when fewer than"], ["outflow_spike_ratio", "Cash out in a month, times the usual"]] },
  { title: "Revenue and expenses", fields: [
    ["revenue_drop_pct", "Revenue drop (%)"], ["expense_rise_pct", "Expense increase (%)"], ["margin_drop_points", "Profit margin drop (points)"],
    ["category_spike_ratio", "Expense category, times the usual"], ["payee_rise_pct", "Regular payment increase (%)"], ["min_amount", "Ignore differences under ($)"]] },
  { title: "Receivables and payables", fields: [
    ["late_payer_days", "Customer pays late, on average (days)"], ["customer_share_pct", "One customer owes at least (%)"], ["bills_ahead_days", "Compare cash with bills due in (days)"]] },
  { title: "Fraud and risk", fields: [
    ["risk_days", "Look at the last (days)"], ["risk_min_amount", "Ignore transactions under ($)"], ["duplicate_days", "Possible duplicate within (days)"],
    ["unusual_times", "Unusual payment, times the usual"], ["new_payee_amount", "Large payment to a new payee ($)"], ["cash_amount", "Cash taken out, at least ($)"]] },
  { title: "Books quality", fields: [
    ["books_behind_days", "Books are behind after (days)"], ["review_days", "Bank lines unreviewed for (days)"],
    ["undeposited_days", "Undeposited funds older than (days)"], ["reconcile_days", "Not reconciled for (days)"]] },
];

type Values = Record<string, number>;
interface Settings { defaults: Values; limits: Record<string, [number, number]>; firm: Values; books: Values }

/** When an alert is raised: for the whole firm, or for these books only. Owner and admins. */
export function SettingsDialog({ businessId }: { businessId: string }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"firm" | "books">("firm");
  const [form, setForm] = useState<Record<string, string>>({});
  const action = useFiAction();
  const settings = useQuery({
    queryKey: ["fi", "settings", businessId], enabled: open,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("fi_get_settings", { p_business_id: businessId });
      if (error) throw error;
      return data as unknown as Settings;
    },
  });
  const s = settings.data;
  useEffect(() => {
    if (s) setForm(Object.fromEntries(Object.entries(s[scope]).map(([k, v]) => [k, String(v)])));
  }, [s, scope]);

  const above = (k: string) => (scope === "books" ? s?.firm[k] ?? s?.defaults[k] : s?.defaults[k]);
  const invalid = (k: string) => {
    const raw = (form[k] ?? "").trim();
    if (!raw || !s) return false;
    const v = Number(raw);
    return !Number.isFinite(v) || v < s.limits[k][0] || v > s.limits[k][1];
  };
  const anyInvalid = Object.keys(form).some(invalid);

  const save = () => {
    const values = Object.fromEntries(Object.entries(form).filter(([, v]) => v.trim() !== "").map(([k, v]) => [k, Number(v)]));
    action.mutate({
      run: () => supabase.rpc("fi_save_settings", { p_business_id: businessId, p_scope: scope, p_settings: values }),
      success: "Saved. The next analysis uses these settings.",
    }, { onSuccess: () => setOpen(false) });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm" variant="outline"><SlidersHorizontal className="mr-2 h-4 w-4" />Alert settings</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Alert settings</DialogTitle>
          <DialogDescription>Choose when an alert is raised. Leave a box empty to use the value shown in it.</DialogDescription>
        </DialogHeader>
        <ToggleGroup type="single" value={scope} onValueChange={(v) => v && setScope(v as "firm" | "books")} variant="outline" className="justify-start">
          <ToggleGroupItem value="firm">All clients</ToggleGroupItem>
          <ToggleGroupItem value="books">These books only</ToggleGroupItem>
        </ToggleGroup>
        {settings.isError ? <p className="text-sm text-destructive">{ledgerErrorMessage(settings.error)}</p>
          : !s ? <Skeleton className="h-64" /> : GROUPS.map((g) => (
            <fieldset key={g.title} className="space-y-3">
              <legend className="text-sm font-semibold">{g.title}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {g.fields.filter(([k]) => k in s.defaults).map(([k, label]) => (
                  <div key={k} className="space-y-1">
                    <Label htmlFor={`fi-${k}`} className="text-xs">{label}</Label>
                    <Input id={`fi-${k}`} inputMode="decimal" value={form[k] ?? ""} placeholder={String(above(k) ?? "")}
                      aria-invalid={invalid(k)} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
                    {invalid(k) && <p className="text-xs text-destructive">Enter a number from {s.limits[k][0]} to {s.limits[k][1].toLocaleString("en-US")}.</p>}
                  </div>
                ))}
              </div>
            </fieldset>
          ))}
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
          <Button onClick={save} disabled={!s || anyInvalid || action.isPending}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
