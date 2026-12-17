import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import {
  ACCOUNT_CLASSES,
  CASH_FLOW_ACTIVITIES,
  accountTypeForClass,
  suggestAccountNumber,
  type AccountClass,
  type ReportGroup,
} from "@/lib/books";

export interface ChartAccountRow {
  id: string;
  name: string;
  account_number: string | null;
  account_class: string | null;
  account_type: string;
  detail_type: string;
  report_group: string | null;
  cash_flow_activity: string | null;
  tax_line: string | null;
  is_bank_account: boolean;
  is_system: boolean;
  is_active: boolean;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: ChartAccountRow | null;
  businessId: string;
  accounts: ChartAccountRow[];
  reportGroups: ReportGroup[];
  onSuccess: () => void;
}

const AUTO = "__auto__";
const NONE = "__none__";

const AddEditAccountDialog = ({ open, onOpenChange, account, businessId, accounts, reportGroups, onSuccess }: Props) => {
  const { toast } = useToast();
  const { firmId } = useAuth();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [number, setNumber] = useState("");
  const [cls, setCls] = useState<AccountClass>("expense");
  const [reportGroup, setReportGroup] = useState<string>(NONE);
  const [detailType, setDetailType] = useState("");
  const [taxLine, setTaxLine] = useState("");
  const [cashFlow, setCashFlow] = useState<string>(AUTO);
  const [active, setActive] = useState(true);

  useEffect(() => {
    if (!open) return;
    if (account) {
      setName(account.name);
      setNumber(account.account_number ?? "");
      setCls((account.account_class as AccountClass) ?? "expense");
      setReportGroup(account.report_group ?? NONE);
      setDetailType(account.detail_type ?? "");
      setTaxLine(account.tax_line ?? "");
      setCashFlow(account.cash_flow_activity ?? AUTO);
      setActive(account.is_active);
    } else {
      setName("");
      setCls("expense");
      setNumber(suggestAccountNumber("expense", accounts.map((a) => a.account_number)) ?? "");
      setReportGroup(NONE);
      setDetailType("");
      setTaxLine("");
      setCashFlow(AUTO);
      setActive(true);
    }
  }, [open, account, accounts]);

  const groupsForClass = useMemo(
    () => reportGroups.filter((g) => g.account_class === cls).sort((a, b) => a.sort - b.sort),
    [reportGroups, cls],
  );

  const changeClass = (value: AccountClass) => {
    setCls(value);
    setReportGroup(NONE);
    if (!account) setNumber(suggestAccountNumber(value, accounts.map((a) => a.account_number)) ?? "");
  };

  const locked = !!account?.is_system;
  const trimmedName = name.trim();
  const duplicateName = accounts.some((a) => a.id !== account?.id && a.name.trim().toLowerCase() === trimmedName.toLowerCase());
  const duplicateNumber = !!number.trim() && accounts.some((a) => a.id !== account?.id && a.account_number === number.trim());
  const invalid = !trimmedName || trimmedName.length > 100 || duplicateName || duplicateNumber || taxLine.length > 10;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    setSaving(true);
    const group = reportGroup === NONE ? null : reportGroup;
    const payload = {
      name: trimmedName,
      account_number: number.trim() || null,
      account_class: cls,
      account_type: accountTypeForClass(cls),
      detail_type: detailType.trim() || reportGroups.find((g) => g.key === group)?.label || accountTypeForClass(cls),
      report_group: group,
      tax_line: taxLine.trim() || null,
      cash_flow_activity: cashFlow === AUTO ? null : cashFlow,
      is_active: active,
    };
    try {
      if (account) {
        const { error } = await supabase.from("chart_of_accounts").update(payload).eq("id", account.id).eq("business_id", businessId);
        if (error) throw error;
      } else {
        // The firm owns its own and its clients' books; the database also
        // enforces user_id = the books' owner.
        const { error } = await supabase.from("chart_of_accounts").insert({
          ...payload,
          business_id: businessId,
          user_id: firmId!,
          action_type: ["asset", "liability", "equity"].includes(cls) ? "register" : "report",
        });
        if (error) throw error;
      }
      toast({ title: account ? "Account updated" : "Account added", description: trimmedName });
      onSuccess();
    } catch (err) {
      toast({ title: "Couldn't save the account", description: ledgerErrorMessage(err), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{account ? "Edit account" : "Add account"}</DialogTitle>
          <DialogDescription>
            Accounts are the categories transactions are posted to. Balances come from posted entries only.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={save} className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2 space-y-1.5">
              <Label htmlFor="acct-name">Name</Label>
              <Input id="acct-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoFocus />
              {duplicateName && <p className="text-xs text-destructive">An account with this name already exists.</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="acct-number">Number</Label>
              <Input id="acct-number" value={number} onChange={(e) => setNumber(e.target.value.replace(/[^0-9.-]/g, ""))} maxLength={10} />
              {duplicateNumber && <p className="text-xs text-destructive">Number already used.</p>}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Type</Label>
              <Select value={cls} onValueChange={(v) => changeClass(v as AccountClass)} disabled={locked || account?.is_bank_account}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {ACCOUNT_CLASSES.map((c) => <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Report line</Label>
              <Select value={reportGroup} onValueChange={setReportGroup}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Not set</SelectItem>
                  {groupsForClass.map((g) => <SelectItem key={g.key} value={g.key}>{g.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="acct-detail">Detail</Label>
              <Input id="acct-detail" value={detailType} onChange={(e) => setDetailType(e.target.value)} maxLength={60} placeholder="Optional" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="acct-tax">Schedule C line</Label>
              <Input id="acct-tax" value={taxLine} onChange={(e) => setTaxLine(e.target.value)} maxLength={10} placeholder="e.g. 18 or 24b" />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Cash flow statement</Label>
            <Select value={cashFlow} onValueChange={setCashFlow}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTO}>Automatic (from the type)</SelectItem>
                {CASH_FLOW_ACTIVITIES.map((a) => <SelectItem key={a.value} value={a.value}>{a.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          {account && (
            <div className="flex items-center justify-between rounded-md border p-3">
              <div>
                <Label htmlFor="acct-active">Active</Label>
                <p className="text-xs text-muted-foreground">
                  {locked ? "System accounts are always active." : "Inactive accounts keep their history but can't be posted to."}
                </p>
              </div>
              <Switch id="acct-active" checked={active} onCheckedChange={setActive} disabled={locked} />
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving || invalid}>{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default AddEditAccountDialog;
