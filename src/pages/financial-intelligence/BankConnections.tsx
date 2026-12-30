import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Landmark, RefreshCw } from "lucide-react";
import { BankStatusBadge } from "@/components/BankStatusBadge";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useBooks } from "@/contexts/BooksContext";
import { bankAction, useBankConnections } from "@/hooks/useBankConnections";
import { useFiAction, useOverview } from "@/hooks/useFinancialIntelligence";
import { supabase } from "@/integrations/supabase/client";
import { accountLabel, isLive, suggestedStart, type BankAccountRow, type BankConnection, type BankReviewRow, type LedgerChoice } from "@/lib/bankConnections";
import { todayIso } from "@/lib/dateRanges";
import { formatMoney, toCents } from "@/lib/money";
import { formatIsoDate } from "@/lib/reportPeriods";

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const money = (d: "in" | "out", n: number) => `${d === "out" ? "-" : ""}${formatMoney(toCents(n))}`;

function RequestDialog({ open, onClose, businessId, name }: { open: boolean; onClose: () => void; businessId: string; name: string }) {
  const action = useFiAction();
  const [days, setDays] = useState("365");
  const [message, setMessage] = useState("");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Ask {name} to connect a bank</DialogTitle>
          <DialogDescription>The request appears in their client portal. They read what they agree to, sign in at their bank and choose the accounts. No email is sent, so let them know.</DialogDescription></DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1"><Label>Past transactions to ask for</Label>
            <Select value={days} onValueChange={setDays}><SelectTrigger aria-label="Past transactions to ask for"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="90">3 months</SelectItem><SelectItem value="365">12 months</SelectItem><SelectItem value="730">24 months</SelectItem></SelectContent></Select>
            <p className="text-xs text-muted-foreground">Ask only for what you need. Some banks share less.</p></div>
          <div className="space-y-1"><Label htmlFor="bank-message">Message (optional)</Label><Textarea id="bank-message" rows={3} maxLength={500} value={message} onChange={(e) => setMessage(e.target.value)} /></div>
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={action.isPending} onClick={() => action.mutate({ run: () => supabase.rpc("bank_request", { p_business_id: businessId, p_days: Number(days), p_message: message }), success: "Request added to the client portal" }, { onSuccess: () => { setMessage(""); onClose(); } })}>Send request</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MatchDialog({ account, ledger, onClose }: { account: BankAccountRow | null; ledger: LedgerChoice[]; onClose: () => void }) {
  const action = useFiAction();
  const today = todayIso();
  const [target, setTarget] = useState("");
  const [from, setFrom] = useState("");
  const choices = ledger.filter((l) => l.class === (account?.type === "credit" ? "liability" : "asset"));
  useEffect(() => { setTarget(account?.ledger_account_id ?? ""); setFrom(account?.import_from ?? ""); }, [account]);
  const pick = (id: string) => { setTarget(id); setFrom(suggestedStart(ledger.find((l) => l.id === id), account?.first_date ?? null, today)); };
  const next = ledger.find((l) => l.id === target)?.next_date;
  const save = (id: string | null) => action.mutate({
    run: () => supabase.rpc("bank_match_account", { p_account_id: account!.id, p_ledger_account_id: id, ...(id ? { p_from: from } : {}) }),
    success: id ? "Matched. New transactions are in Bank transactions for review" : "Stopped",
  }, { onSuccess: onClose });
  return (
    <Dialog open={!!account} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{account && accountLabel(account)}</DialogTitle>
          <DialogDescription>Choose where these transactions belong. They go to the review list; nothing is posted until someone approves it.</DialogDescription></DialogHeader>
        {choices.length === 0 ? <p className="text-sm">These books have no {account?.type === "credit" ? "credit card" : "bank"} account yet. <Link className="text-primary hover:underline" to="/bank-accounts">Add one</Link>, then come back.</p> : (
          <div className="space-y-4">
            <div className="space-y-1"><Label>Account in the books</Label>
              <Select value={target} onValueChange={pick}><SelectTrigger aria-label="Account in the books"><SelectValue placeholder="Choose an account" /></SelectTrigger>
                <SelectContent>{choices.map((l) => <SelectItem key={l.id} value={l.id}>{l.name}</SelectItem>)}</SelectContent></Select></div>
            <div className="space-y-1"><Label htmlFor="bank-from">Bring in transactions from</Label><Input id="bank-from" type="date" max={today} value={from} onChange={(e) => setFrom(e.target.value)} />
              {next && <p className="text-xs text-muted-foreground">The books already have transactions for this account from before {formatIsoDate(next)}. An earlier date is fine: ones that look the same wait for you to check.</p>}</div>
          </div>
        )}
        <DialogFooter>
          {account?.ledger_account_id && <Button variant="outline" className="sm:mr-auto" disabled={action.isPending} onClick={() => save(null)}>Stop bringing in</Button>}
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!target || !from || action.isPending} onClick={() => save(target)}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Review({ rows, canEdit }: { rows: BankReviewRow[]; canEdit: boolean }) {
  const action = useFiAction();
  const send = (ids: string[], what: "same" | "add" | "seen", success: string) => action.mutate({ run: () => supabase.rpc("bank_review", { p_ids: ids, p_action: what }), success });
  const dup = rows.filter((r) => r.kind === "duplicate"), changed = rows.filter((r) => r.kind !== "duplicate");
  return (
    <>
      {changed.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">Changed by the bank after posting</CardTitle><CardDescription>The books were not changed. Compare each one with the statement and correct the books if needed.</CardDescription></CardHeader>
          <CardContent><ul className="divide-y">{changed.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <div className="min-w-0"><p className="font-medium">{r.description}</p><p className="text-muted-foreground">{formatIsoDate(r.date)} · {accountLabel({ name: r.account, mask: r.mask })} · {r.kind === "removed" ? `The bank removed this ${money(r.direction, r.amount)} transaction` : `Now ${money(r.direction, r.amount)}${r.before ? `, was ${money(r.before.direction, r.before.amount)}` : ""}`}</p></div>
              {canEdit && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => send([r.id], "seen", "Marked as checked")}>I checked this</Button>}
            </li>))}</ul></CardContent>
        </Card>
      )}
      {dup.length > 0 && (
        <Card>
          <CardHeader><div className="flex flex-wrap items-start justify-between gap-3"><div className="space-y-1.5"><CardTitle className="text-base">Possible duplicates</CardTitle><CardDescription>These look like transactions already in the books, often from an imported statement. They are not added until you decide.</CardDescription></div>
            {canEdit && dup.length > 1 && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => send(dup.map((r) => r.id), "same", `${dup.length} marked as the same`)}>All {dup.length} are the same</Button>}</div></CardHeader>
          <CardContent><ul className="divide-y">{dup.slice(0, 100).map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <div className="min-w-0"><p><span className="font-medium">{r.description}</span> · {formatIsoDate(r.date)} · <span className="tabular-nums">{money(r.direction, r.amount)}</span></p>
                <p className="text-muted-foreground">{r.line ? <>Already in the books: {r.line.description} · {formatIsoDate(r.line.date)}</> : "The matching transaction is gone; it will be added at the next update"}</p></div>
              {canEdit && r.line && <div className="flex gap-2"><Button size="sm" variant="outline" disabled={action.isPending} onClick={() => send([r.id], "same", "Marked as the same")}>Same one</Button><Button size="sm" variant="outline" disabled={action.isPending} onClick={() => send([r.id], "add", "Added for review")}>Add it</Button></div>}
            </li>))}</ul>{dup.length > 100 && <p className="pt-3 text-sm text-muted-foreground">Showing 100 of {dup.length}.</p>}</CardContent>
        </Card>
      )}
    </>
  );
}

const BankConnections = () => {
  const { books } = useBooks();
  const businessId = books?.business_id ?? null;
  const overview = useOverview(businessId);
  const q = useBankConnections(businessId);
  const action = useFiAction();
  const [asking, setAsking] = useState(false);
  const [matching, setMatching] = useState<BankAccountRow | null>(null);
  const [ending, setEnding] = useState<BankConnection | null>(null);
  const d = q.data;
  const canEdit = !!d?.can_edit && d.enabled;
  const waiting = d?.connections.some((c) => c.status === "requested");
  const firm = books?.name ?? "this client";

  return (
    <FiShell title="Bank connections" description="Banks a client has agreed to share. Transactions go to the review list; nothing posts on its own." businessId={businessId} overview={overview.data} error={overview.error ?? q.error}>
      {!d ? <Skeleton className="h-64" /> : !d.enabled ? (
        <Card><CardContent className="p-6 text-sm">Bank connections aren't turned on yet.</CardContent></Card>
      ) : !d.client ? (
        <Card><CardContent className="p-6 text-sm">Bank connections are for client books. Choose a client at the top of the page.</CardContent></Card>
      ) : (
        <>
          {canEdit && !waiting && d.connections.length > 0 && <div className="flex justify-end"><Button onClick={() => setAsking(true)} disabled={!d.has_portal}><Landmark className="mr-2 h-4 w-4" />Request a bank</Button></div>}
          {d.connections.length === 0 && (
            <Card><CardContent className="space-y-4 p-6 text-sm">
              <p>{firm} has no connected bank.</p>
              {d.has_portal ? canEdit && <Button onClick={() => setAsking(true)}><Landmark className="mr-2 h-4 w-4" />Request a bank connection</Button>
                : <p className="text-muted-foreground">Only the client can connect their bank, and they don't have a portal account yet. <Link className="text-primary hover:underline" to="/client-invitations">Invite them to the portal</Link> first.</p>}
            </CardContent></Card>
          )}
          <Review rows={d.review} canEdit={canEdit} />
          {d.connections.map((c) => (
            <Card key={c.id}>
              <CardHeader>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1.5"><CardTitle className="flex flex-wrap items-center gap-2 text-base">{c.institution ?? "Bank request"}<BankStatusBadge connection={c} />{c.sandbox && <span className="text-xs font-normal text-muted-foreground">Test bank</span>}</CardTitle>
                    <CardDescription>{c.status === "requested" ? `Asked ${when(c.requested_at)}` : c.connected_at ? `Connected ${when(c.connected_at)}` : `Asked ${when(c.requested_at)}`}
                      {isLive(c.status) && <> · {c.last_synced_at ? `Last update ${when(c.last_synced_at)}` : "First update is on its way"}</>}{c.ended_at && <> · Ended {when(c.ended_at)}</>}</CardDescription></div>
                  {canEdit && <div className="flex gap-2">
                    {isLive(c.status) && <Button size="sm" variant="outline" disabled={action.isPending || c.attention === "login_required"} onClick={() => action.mutate({ run: () => bankAction("sync", c.id), success: "Up to date" })}><RefreshCw className="mr-2 h-4 w-4" />Update now</Button>}
                    {isLive(c.status) && <Button size="sm" variant="outline" onClick={() => setEnding(c)}>Disconnect</Button>}
                    {c.status === "requested" && <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate({ run: () => supabase.rpc("bank_decline", { p_connection_id: c.id }), success: "Request withdrawn" })}>Withdraw</Button>}
                  </div>}
                </div>
                {c.attention === "login_required" && <p className="pt-2 text-sm">Ask the client to open Bank connections in their portal and sign in again.</p>}
              </CardHeader>
              {c.accounts.length > 0 && isLive(c.status) && (
                <CardContent className="overflow-x-auto"><Table>
                  <TableHeader><TableRow><TableHead>Bank account</TableHead><TableHead className="text-right">Bank balance</TableHead><TableHead>In the books</TableHead><TableHead className="text-right">Transactions</TableHead><TableHead className="sr-only">Action</TableHead></TableRow></TableHeader>
                  <TableBody>{c.accounts.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="font-medium">{accountLabel(a)}{!a.shared && <span className="block text-xs font-normal text-muted-foreground">No longer shared</span>}</TableCell>
                      <TableCell className="text-right tabular-nums">{a.balance === null ? "—" : a.currency === "USD" ? formatMoney(toCents(a.balance)) : `${a.balance} ${a.currency ?? ""}`}</TableCell>
                      <TableCell>{!a.usable ? <span className="text-muted-foreground">Not supported</span> : a.ledger_account ? <>{a.ledger_account}<span className="block text-xs text-muted-foreground">From {formatIsoDate(a.import_from!)}</span></> : <span className="font-medium">Not matched yet</span>}</TableCell>
                      <TableCell className="text-right tabular-nums">{a.added}{a.waiting > 0 && <span className="block text-xs text-muted-foreground">{a.waiting} {a.ledger_account ? "older, not used" : "waiting"}</span>}</TableCell>
                      <TableCell className="text-right">{canEdit && a.usable && <Button size="sm" variant={a.ledger_account ? "ghost" : "default"} onClick={() => setMatching(a)}>{a.ledger_account ? "Change" : "Match"}</Button>}</TableCell>
                    </TableRow>))}</TableBody>
                </Table>
                  {c.accounts.some((a) => a.added > 0) && <p className="pt-3 text-sm"><Link className="text-primary hover:underline" to="/books/transactions">Review the transactions</Link></p>}</CardContent>
              )}
            </Card>
          ))}
        </>
      )}
      {businessId && <RequestDialog open={asking} onClose={() => setAsking(false)} businessId={businessId} name={firm} />}
      <MatchDialog account={matching} ledger={d?.ledger_accounts ?? []} onClose={() => setMatching(null)} />
      <AlertDialog open={!!ending} onOpenChange={(o) => !o && setEnding(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Disconnect {ending?.institution ?? "this bank"}?</AlertDialogTitle><AlertDialogDescription>New transactions stop arriving. Transactions already in the review list or the books stay. Reconnecting needs a new request and the client's agreement.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Keep it connected</AlertDialogCancel><AlertDialogAction onClick={() => ending && action.mutate({ run: () => bankAction("disconnect", ending.id), success: "Disconnected" })}>Disconnect</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </FiShell>
  );
};

export default BankConnections;
