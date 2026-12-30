import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Landmark, Loader2, ShieldCheck } from "lucide-react";
import ClientLayout from "@/components/ClientLayout";
import { BankStatusBadge } from "@/components/BankStatusBadge";
import { PlaidWindow } from "@/components/PlaidWindow";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { bankAction, useMyBanks } from "@/hooks/useBankConnections";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { supabase } from "@/integrations/supabase/client";
import { accountLabel, clearPending, isLive, readPending, savePending, type MyBankConnection, type PendingLink } from "@/lib/bankConnections";

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { dateStyle: "medium" }) : "");

/** The client's bank connections: agree, connect, sign in again, disconnect. */
const ClientBanks = () => {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const banks = useMyBanks();
  // Some banks send the client to their own site and back here.
  const [link, setLink] = useState<(PendingLink & { returning: boolean }) | null>(() => {
    const p = params.has("oauth_state_id") ? readPending() : null;
    return p ? { ...p, returning: true } : null;
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [agreed, setAgreed] = useState<Record<string, boolean>>({});
  const [ending, setEnding] = useState<MyBankConnection | null>(null);

  const problem = (error: unknown) => toast({ title: "That didn't work", description: ledgerErrorMessage(error), variant: "destructive" });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["my-banks"] });
  const closeLink = () => { setLink(null); clearPending(); if (params.has("oauth_state_id")) setParams({}, { replace: true }); };

  const open = async (c: MyBankConnection, extra: { accounts?: true } = {}) => {
    setBusy(c.id);
    const again = isLive(c.status);
    if (!again && !c.consent.accepted_at) {
      const { error } = await supabase.rpc("bank_give_consent", { p_connection_id: c.id, p_version: c.consent.version });
      if (error) { setBusy(null); await refresh(); return problem(error); }
    }
    const { data, error } = await bankAction<{ link_token: string }>(again ? "relink" : "link", c.id, extra);
    if (error || !data) { setBusy(null); return problem(error); }
    const pending = { connectionId: c.id, token: data.link_token, again };
    savePending(pending);
    setLink({ ...pending, returning: false });
  };

  const finish = async (publicToken: string | null) => {
    if (!link) return;
    const { connectionId, again } = link;
    closeLink(); setBusy(connectionId);
    const { error } = again ? await bankAction("relinked", connectionId) : await bankAction("connected", connectionId, { public_token: publicToken });
    await refresh(); setBusy(null);
    if (error) return problem(error);
    toast({ title: again ? "Your bank is connected again" : "Your bank is connected", description: "Transactions usually arrive within a few minutes." });
  };

  const act = async (id: string, run: () => PromiseLike<{ error: unknown }>, done: string) => {
    setBusy(id);
    const { error } = await run();
    await refresh(); setBusy(null);
    if (error) problem(error); else toast({ title: done });
  };

  const list = banks.data ?? [];
  return (
    <ClientLayout>
      <div className="mx-auto max-w-3xl space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Bank connections</h1>
          <p className="mt-1 text-sm text-muted-foreground">Share transactions with your accounting firm without sending statements. You choose the accounts and can stop at any time.</p>
        </div>
        {banks.isLoading ? <Skeleton className="h-64" /> : banks.isError ? <Card><CardContent className="p-6 text-sm">This page isn't available yet.</CardContent></Card>
          : list.length === 0 ? <Card><CardContent className="p-6 text-sm">There is nothing to connect right now. Your accounting firm will send a request here when they need one.</CardContent></Card>
          : list.map((c) => {
            const working = busy === c.id;
            const live = isLive(c.status);
            return (
              <Card key={c.id} data-testid={`bank-${c.status}`}>
                <CardHeader>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <CardTitle className="flex items-center gap-2 text-lg"><Landmark aria-hidden className="h-5 w-5 text-muted-foreground" />{c.status === "requested" ? `${c.firm} asks to connect your bank` : c.institution ?? "Bank"}</CardTitle>
                    {c.status !== "requested" && <BankStatusBadge connection={c} />}
                  </div>
                  <CardDescription>For {c.client}{live && c.connected_at && <> · Connected {day(c.connected_at)}</>}{live && c.last_synced_at && <> · Last update {day(c.last_synced_at)}</>}{c.status === "disconnected" && <> · Ended {day(c.ended_at)}</>}{c.sandbox && <> · Test bank</>}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  {c.status === "requested" && (
                    <>
                      {c.message && <blockquote className="border-l-2 pl-3">{c.message}</blockquote>}
                      <div className="rounded-lg border bg-muted/40 p-4">
                        <p className="flex items-center gap-2 font-medium"><ShieldCheck aria-hidden className="h-4 w-4 text-primary" />What you agree to</p>
                        <ul className="mt-2 list-disc space-y-2 pl-5">{c.consent.wording.split("\n").map((t) => <li key={t}>{t}</li>)}</ul>
                      </div>
                      <div className="flex items-start gap-2">
                        <Checkbox id={`agree-${c.id}`} checked={!!c.consent.accepted_at || !!agreed[c.id]} disabled={!!c.consent.accepted_at || working} onCheckedChange={(v) => setAgreed((a) => ({ ...a, [c.id]: v === true }))} />
                        <Label htmlFor={`agree-${c.id}`} className="leading-5">I have read this and I agree{c.consent.accepted_at && ` (${day(c.consent.accepted_at)})`}</Label>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button disabled={working || !!link || !(c.consent.accepted_at || agreed[c.id])} onClick={() => void open(c)}>{working && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Continue to my bank</Button>
                        <Button variant="outline" disabled={working || !!link} onClick={() => void act(c.id, () => supabase.rpc("bank_decline", { p_connection_id: c.id }), "Request declined")}>No, thanks</Button>
                      </div>
                    </>
                  )}
                  {c.accounts.length > 0 && c.status !== "requested" && <p>{live ? "Shared accounts" : "Were shared"}: {c.accounts.map(accountLabel).join(", ")}</p>}
                  {c.attention === "login_required" && <p>Your bank needs you to sign in again before new transactions can arrive.</p>}
                  {c.attention === "expiring" && <p>Your permission at the bank ends soon. Sign in again to keep it working.</p>}
                  {live && c.new_accounts && <p>Your bank has new accounts you can share.</p>}
                  {live && (
                    <>
                      <div className="flex flex-wrap gap-2">
                        {c.status === "attention" && <Button disabled={working || !!link} onClick={() => void open(c)}>{working && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Sign in again</Button>}
                        <Button variant="outline" disabled={working || !!link} onClick={() => void open(c, { accounts: true })}>Change shared accounts</Button>
                        <Button variant="outline" disabled={working || !!link} onClick={() => setEnding(c)}>Disconnect</Button>
                      </div>
                      <details className="text-muted-foreground"><summary className="cursor-pointer">What you agreed to on {day(c.consent.accepted_at)}</summary>
                        <ul className="mt-2 list-disc space-y-1 pl-5">{c.consent.wording.split("\n").map((t) => <li key={t}>{t}</li>)}</ul></details>
                    </>
                  )}
                </CardContent>
              </Card>
            );
          })}
      </div>
      {link && <PlaidWindow key={link.token} token={link.token} returning={link.returning} onDone={(t) => void finish(t)} onClose={(m) => { closeLink(); setBusy(null); if (m) problem(new Error(m)); }} />}
      <AlertDialog open={!!ending} onOpenChange={(o) => !o && setEnding(null)}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Disconnect {ending?.institution ?? "this bank"}?</AlertDialogTitle>
            <AlertDialogDescription>{ending?.firm} stops receiving new transactions right away. Transactions already in your books stay there. To share again, ask them for a new request.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Keep it connected</AlertDialogCancel>
            <AlertDialogAction onClick={() => ending && void act(ending.id, () => bankAction("disconnect", ending.id), "Disconnected")}>Disconnect</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ClientLayout>
  );
};

export default ClientBanks;
