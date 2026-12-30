import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { formatMoney, parseMoney, toCents } from "@/lib/money";
import { splitProblem, splitTotalCents, type BankLine, type SplitPart } from "@/lib/bankLines";
import { AccountPicker, accountLabel, type PickerAccount } from "./AccountPicker";

const lineTitle = (l: BankLine) => `${l.txn_date} · ${l.payee || l.description} · ${l.direction === "in" ? "+" : "−"}${formatMoney(toCents(l.amount))}`;

// -----------------------------------------------------------------------------
// Reason prompt (recategorize needs an account too)
// -----------------------------------------------------------------------------
interface ReasonProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  /** Recategorize: also choose the new account. */
  accounts?: PickerAccount[];
  excludeAccountId?: string | null;
  reasonOptional?: boolean;
  onConfirm: (reason: string, accountId: string | null) => Promise<void>;
}

export function ReasonDialog({ open, onOpenChange, title, description, confirmLabel, accounts, excludeAccountId, reasonOptional, onConfirm }: ReasonProps) {
  const [reason, setReason] = useState("");
  const [account, setAccount] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setReason(""); setAccount(null); } }, [open]);
  const ready = (reasonOptional || reason.trim().length > 0) && (!accounts || !!account);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {accounts && (
            <div className="space-y-1">
              <Label>New category</Label>
              <AccountPicker accounts={accounts} value={account} onChange={setAccount} excludeId={excludeAccountId} aria-label="New category" />
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="reason">Reason{reasonOptional ? " (optional)" : ""}</Label>
            <Textarea id="reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} rows={3} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!ready || busy} onClick={async () => {
            setBusy(true);
            try { await onConfirm(reason.trim(), account); onOpenChange(false); } finally { setBusy(false); }
          }}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// -----------------------------------------------------------------------------
// Split
// -----------------------------------------------------------------------------
interface SplitProps {
  line: BankLine | null;
  accounts: PickerAccount[];
  onOpenChange: (o: boolean) => void;
  /** Saves the split on a line under review (approved lines are recategorized with it). */
  onSave: (line: BankLine, split: SplitPart[] | null) => Promise<void>;
}

export function SplitDialog({ line, accounts, onOpenChange, onSave }: SplitProps) {
  const [parts, setParts] = useState<SplitPart[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!line) return;
    setParts(line.split?.length ? line.split.map((p) => ({ ...p, amount: String(p.amount) }))
      : [{ account_id: line.suggested_account_id ?? line.account_id ?? "", amount: String(line.amount), memo: "" }, { account_id: "", amount: "", memo: "" }]);
  }, [line]);
  if (!line) return null;
  const lineCents = toCents(line.amount);
  const problem = splitProblem(parts, lineCents, line.bank_account_id);
  const left = lineCents - splitTotalCents(parts);
  const set = (i: number, patch: Partial<SplitPart>) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  return (
    <Dialog open={!!line} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Split transaction</DialogTitle>
          <DialogDescription>{lineTitle(line)}. Each part posts to its own category; together they must equal the line.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {parts.map((p, i) => (
            <div key={i} className="grid grid-cols-[1fr_120px_1fr_auto] gap-2 items-center">
              <AccountPicker accounts={accounts} value={p.account_id || null} onChange={(id) => set(i, { account_id: id ?? "" })}
                excludeId={line.bank_account_id} aria-label={`Category for part ${i + 1}`} />
              <Input aria-label={`Amount for part ${i + 1}`} inputMode="decimal" value={String(p.amount ?? "")}
                onChange={(e) => set(i, { amount: e.target.value })} />
              <Input aria-label={`Memo for part ${i + 1}`} placeholder="Memo (optional)" maxLength={200} value={p.memo ?? ""}
                onChange={(e) => set(i, { memo: e.target.value })} />
              <Button variant="ghost" size="icon" aria-label={`Remove part ${i + 1}`} disabled={parts.length <= 2}
                onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></Button>
            </div>
          ))}
          <div className="flex items-center justify-between text-sm">
            <Button variant="outline" size="sm" disabled={parts.length >= 50}
              onClick={() => setParts((ps) => [...ps, { account_id: "", amount: left > 0 ? (left / 100).toFixed(2) : "", memo: "" }])}>
              <Plus className="mr-1 h-4 w-4" /> Add part
            </Button>
            <span className={left === 0 ? "text-muted-foreground" : "text-destructive"}>
              {left === 0 ? "Balanced" : `${formatMoney(Math.abs(left))} ${left > 0 ? "left to assign" : "over"}`}
            </span>
          </div>
          {problem && parts.some((p) => p.account_id) && <p className="text-sm text-destructive">{problem}</p>}
        </div>
        <DialogFooter className="gap-2">
          {line.split && line.status === "for_review" && (
            <Button variant="outline" onClick={async () => { setBusy(true); try { await onSave(line, null); onOpenChange(false); } finally { setBusy(false); } }}>
              Remove split
            </Button>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!!problem || busy} onClick={async () => {
            setBusy(true);
            try {
              await onSave(line, parts.map((p) => ({
                account_id: p.account_id, amount: (parseMoney(String(p.amount)) ?? 0) / 100, memo: p.memo?.trim() || null,
              })));
              onOpenChange(false);
            } finally { setBusy(false); }
          }}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save split
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// -----------------------------------------------------------------------------
// Match to an entry already in the books
// -----------------------------------------------------------------------------
export function MatchDialog({ line, onOpenChange, onMatched }: {
  line: BankLine | null; onOpenChange: (o: boolean) => void; onMatched: () => void;
}) {
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const candidates = useQuery({
    queryKey: ["bank-line-candidates", line?.id],
    enabled: !!line,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("bank_line_match_candidates", { p_line_id: line!.id, p_days: 10 });
      if (error) throw error;
      return data ?? [];
    },
  });
  if (!line) return null;
  return (
    <Dialog open={!!line} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Match to an entry in the books</DialogTitle>
          <DialogDescription>
            {lineTitle(line)}. Use this when the transaction is already recorded (for example the other side of a transfer, or an entry made by hand), so it isn't posted twice.
          </DialogDescription>
        </DialogHeader>
        {candidates.isLoading ? <p className="text-sm text-muted-foreground">Looking for matches…</p>
          : candidates.error ? <p className="text-sm text-destructive">{ledgerErrorMessage(candidates.error)}</p>
          : !candidates.data?.length ? (
            <p className="text-sm text-muted-foreground">
              No entry in the books moves {formatMoney(toCents(line.amount))} {line.direction === "in" ? "into" : "out of"} this bank account within 10 days of {line.txn_date}.
            </p>
          ) : (
            <Table>
              <TableHeader><TableRow><TableHead>Entry</TableHead><TableHead>Date</TableHead><TableHead>Memo</TableHead><TableHead /></TableRow></TableHeader>
              <TableBody>
                {candidates.data.map((c) => (
                  <TableRow key={c.journal_entry_id}>
                    <TableCell className="font-mono text-xs">{c.entry_number}</TableCell>
                    <TableCell>{c.entry_date}{c.day_gap > 0 && <span className="text-xs text-muted-foreground"> ({c.day_gap}d)</span>}</TableCell>
                    <TableCell className="max-w-[260px] truncate">{c.memo ?? c.reference ?? "—"}</TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" disabled={!!busy} onClick={async () => {
                        setBusy(c.journal_entry_id);
                        const { error } = await supabase.rpc("match_bank_line", { p_line_id: line.id, p_journal_entry_id: c.journal_entry_id });
                        setBusy(null);
                        if (error) { toast({ title: "Couldn't match", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
                        toast({ title: "Matched", description: `Linked to ${c.entry_number}; nothing new was posted.` });
                        onMatched();
                        onOpenChange(false);
                      }}>
                        {busy === c.journal_entry_id && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}Match
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
      </DialogContent>
    </Dialog>
  );
}

// -----------------------------------------------------------------------------
// History
// -----------------------------------------------------------------------------
const ACTION_LABELS: Record<string, string> = {
  bank_line_approved: "Approved and posted",
  bank_line_consolidated: "Consolidated: approved in the imported file",
  bank_line_recategorized: "Posted with new category",
  bank_line_category_changed: "Category changed",
  bank_line_unapproved: "Unapproved (entry voided)",
  bank_line_unmatched: "Unmatched",
  bank_line_matched: "Matched to an entry",
  bank_line_excluded: "Excluded",
  bank_line_included: "Put back under review",
  bank_line_edited: "Edited",
};

export function HistoryDialog({ line, accounts, onOpenChange }: {
  line: BankLine | null; accounts: PickerAccount[]; onOpenChange: (o: boolean) => void;
}) {
  const history = useQuery({
    queryKey: ["bank-line-history", line?.id],
    enabled: !!line,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("bank_line_history", { p_line_id: line!.id });
      if (error) throw error;
      return data ?? [];
    },
  });
  if (!line) return null;
  const name = (id: unknown) => (typeof id === "string" ? accountLabel(accounts.find((a) => a.id === id)) || "another account" : null);
  const describe = (d: Record<string, unknown> | null): string => {
    if (!d) return "";
    const parts: string[] = [];
    const before = d.before as Record<string, unknown> | undefined, after = d.after as Record<string, unknown> | undefined;
    if (before && after && ("account_id" in after || "split" in after)) {
      parts.push(`${after.split ? "split" : name(before.account_id) ?? (before.split ? "split" : "—")} → ${after.split ? "split" : name(after.account_id) ?? "—"}`);
    } else if (after) {
      parts.push(Object.keys(after).map((k) => k.replace(/_/g, " ")).join(", "));
    }
    const file = d.file as Record<string, string | number | undefined> | undefined;
    if (file) {
      parts.push(`${file.file_name ?? "file"}${file.row ? `, row ${file.row}` : ""}`);
      if (file.approved_by || file.approved_on) parts.push(`approved${file.approved_by ? ` by ${file.approved_by}` : ""}${file.approved_on ? ` on ${file.approved_on}` : ""}`);
      if (file.reference) parts.push(`ref ${file.reference}`);
    }
    if (typeof d.account_id === "string") parts.push(name(d.account_id)!);
    if (d.split) parts.push("split");
    if (typeof d.reason === "string" && d.reason) parts.push(`“${d.reason}”`);
    return parts.join(" · ");
  };
  return (
    <Dialog open={!!line} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>History</DialogTitle>
          <DialogDescription>{lineTitle(line)}</DialogDescription>
        </DialogHeader>
        {history.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
          : history.error ? <p className="text-sm text-destructive">{ledgerErrorMessage(history.error)}</p>
          : !history.data?.length ? <p className="text-sm text-muted-foreground">Nothing has been done to this line yet.</p>
          : (
            <ul className="space-y-3 max-h-[60vh] overflow-y-auto">
              {history.data.map((h, i) => (
                <li key={i} className="text-sm border-l-2 pl-3">
                  <div className="font-medium">{ACTION_LABELS[h.action] ?? h.action}</div>
                  <div className="text-muted-foreground">{new Date(h.created_at).toLocaleString()} · {h.user_name}</div>
                  {describe(h.details as Record<string, unknown>) && <div>{describe(h.details as Record<string, unknown>)}</div>}
                </li>
              ))}
            </ul>
          )}
      </DialogContent>
    </Dialog>
  );
}

// -----------------------------------------------------------------------------
// Vendor rules
// -----------------------------------------------------------------------------
export interface RuleDraft {
  id?: string;
  name: string;
  match_field: "description" | "payee";
  match_type: "contains" | "equals" | "starts_with";
  match_text: string;
  direction: "in" | "out" | "any";
  amount_min: string;
  amount_max: string;
  account_id: string | null;
  set_payee: string;
  priority: number;
  is_active: boolean;
}

export const emptyRule = (patch: Partial<RuleDraft> = {}): RuleDraft => ({
  name: "", match_field: "description", match_type: "contains", match_text: "", direction: "any",
  amount_min: "", amount_max: "", account_id: null, set_payee: "", priority: 0, is_active: true, ...patch,
});

export function RulesDialog({ open, onOpenChange, businessId, accounts, canEdit, draft, onChanged }: {
  open: boolean; onOpenChange: (o: boolean) => void; businessId: string; accounts: PickerAccount[]; canEdit: boolean;
  /** Opens straight into the form, e.g. "create rule from this line". */
  draft: RuleDraft | null; onChanged: () => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<RuleDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setForm(draft); }, [open, draft]);
  const rules = useQuery({
    queryKey: ["bank-rules", businessId],
    enabled: open,
    queryFn: async () => {
      const { data, error } = await supabase.from("bank_rules").select("*").eq("business_id", businessId)
        .order("priority", { ascending: false }).order("created_at");
      if (error) throw error;
      return data ?? [];
    },
  });

  const save = async () => {
    if (!form) return;
    const min = form.amount_min.trim() ? parseMoney(form.amount_min) : null;
    const max = form.amount_max.trim() ? parseMoney(form.amount_max) : null;
    if ((form.amount_min.trim() && min === null) || (form.amount_max.trim() && max === null)) {
      toast({ title: "Check the amounts", description: "Amounts must be numbers like 25 or 25.00.", variant: "destructive" });
      return;
    }
    const row = {
      business_id: businessId, name: form.name.trim() || form.match_text.trim(), match_field: form.match_field, match_type: form.match_type,
      match_text: form.match_text.trim(), direction: form.direction, amount_min: min === null ? null : min / 100,
      amount_max: max === null ? null : max / 100, account_id: form.account_id!, set_payee: form.set_payee.trim() || null,
      priority: form.priority, is_active: form.is_active,
    };
    setBusy(true);
    const { error } = form.id
      ? await supabase.from("bank_rules").update(row).eq("id", form.id)
      : await supabase.from("bank_rules").insert(row);
    setBusy(false);
    if (error) { toast({ title: "Couldn't save the rule", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    await supabase.rpc("suggest_bank_lines", { p_business_id: businessId, p_line_ids: null });
    toast({ title: "Rule saved", description: "Lines under review were checked against it. Rules only suggest; nothing is posted." });
    setForm(null);
    rules.refetch();
    onChanged();
  };

  const remove = async (id: string) => {
    const { error } = await supabase.from("bank_rules").delete().eq("id", id);
    if (error) { toast({ title: "Couldn't delete the rule", description: ledgerErrorMessage(error), variant: "destructive" }); return; }
    rules.refetch();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Vendor rules</DialogTitle>
          <DialogDescription>
            Rules suggest a category when a bank line matches, e.g. “description contains Comcast → Utilities”. They never post: someone still approves each line.
          </DialogDescription>
        </DialogHeader>
        {form ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1 col-span-2">
                <Label>When the</Label>
                <div className="grid grid-cols-[140px_140px_1fr] gap-2">
                  <Select value={form.match_field} onValueChange={(v) => setForm({ ...form, match_field: v as RuleDraft["match_field"] })}>
                    <SelectTrigger aria-label="Field"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="description">description</SelectItem><SelectItem value="payee">payee</SelectItem></SelectContent>
                  </Select>
                  <Select value={form.match_type} onValueChange={(v) => setForm({ ...form, match_type: v as RuleDraft["match_type"] })}>
                    <SelectTrigger aria-label="Match"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="contains">contains</SelectItem><SelectItem value="starts_with">starts with</SelectItem><SelectItem value="equals">is exactly</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input aria-label="Text to match" maxLength={200} value={form.match_text} onChange={(e) => setForm({ ...form, match_text: e.target.value })} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>Money</Label>
                <Select value={form.direction} onValueChange={(v) => setForm({ ...form, direction: v as RuleDraft["direction"] })}>
                  <SelectTrigger aria-label="Direction"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="any">In or out</SelectItem><SelectItem value="out">Out only</SelectItem><SelectItem value="in">In only</SelectItem></SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1"><Label htmlFor="rmin">Amount from</Label><Input id="rmin" inputMode="decimal" value={form.amount_min} onChange={(e) => setForm({ ...form, amount_min: e.target.value })} /></div>
                <div className="space-y-1"><Label htmlFor="rmax">to</Label><Input id="rmax" inputMode="decimal" value={form.amount_max} onChange={(e) => setForm({ ...form, amount_max: e.target.value })} /></div>
              </div>
              <div className="space-y-1">
                <Label>Suggest category</Label>
                <AccountPicker accounts={accounts} value={form.account_id} onChange={(id) => setForm({ ...form, account_id: id })} aria-label="Rule category" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rpayee">Set payee to (optional)</Label>
                <Input id="rpayee" maxLength={200} value={form.set_payee} onChange={(e) => setForm({ ...form, set_payee: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rname">Rule name</Label>
                <Input id="rname" maxLength={100} value={form.name} placeholder={form.match_text} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="grid grid-cols-2 gap-2 items-end">
                <div className="space-y-1">
                  <Label htmlFor="rprio">Priority</Label>
                  <Input id="rprio" type="number" min={-1000} max={1000} value={form.priority}
                    onChange={(e) => setForm({ ...form, priority: Math.max(-1000, Math.min(1000, Number(e.target.value) || 0)) })} />
                </div>
                <label className="flex items-center gap-2 text-sm pb-2"><Switch checked={form.is_active} onCheckedChange={(v) => setForm({ ...form, is_active: v })} /> Active</label>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setForm(null)}>Back to rules</Button>
              <Button disabled={busy || !form.match_text.trim() || !form.account_id} onClick={save}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save rule
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3">
            {canEdit && <Button size="sm" onClick={() => setForm(emptyRule())}><Plus className="mr-1 h-4 w-4" /> New rule</Button>}
            {rules.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
              : rules.error ? <p className="text-sm text-destructive">{ledgerErrorMessage(rules.error)}</p>
              : !rules.data?.length ? <p className="text-sm text-muted-foreground">No rules yet.</p>
              : (
                <Table>
                  <TableHeader><TableRow><TableHead>Rule</TableHead><TableHead>Category</TableHead><TableHead>Priority</TableHead><TableHead /></TableRow></TableHeader>
                  <TableBody>
                    {rules.data.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>
                          <div className="font-medium">{r.name} {!r.is_active && <Badge variant="outline">Off</Badge>}</div>
                          <div className="text-xs text-muted-foreground">
                            {r.match_field} {r.match_type.replace("_", " ")} “{r.match_text}”{r.direction !== "any" && ` · money ${r.direction}`}
                          </div>
                        </TableCell>
                        <TableCell>{accountLabel(accounts.find((a) => a.id === r.account_id))}</TableCell>
                        <TableCell>{r.priority}</TableCell>
                        <TableCell className="text-right space-x-1">
                          {canEdit && <>
                            <Button size="sm" variant="ghost" onClick={() => setForm({
                              id: r.id, name: r.name, match_field: r.match_field as RuleDraft["match_field"], match_type: r.match_type as RuleDraft["match_type"],
                              match_text: r.match_text, direction: r.direction as RuleDraft["direction"],
                              amount_min: r.amount_min === null ? "" : String(r.amount_min), amount_max: r.amount_max === null ? "" : String(r.amount_max),
                              account_id: r.account_id, set_payee: r.set_payee ?? "", priority: r.priority, is_active: r.is_active,
                            })}>Edit</Button>
                            <Button size="sm" variant="ghost" aria-label={`Delete rule ${r.name}`} onClick={() => remove(r.id)}><Trash2 className="h-4 w-4" /></Button>
                          </>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
