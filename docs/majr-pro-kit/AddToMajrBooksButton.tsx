/**
 * MAJR Pro: "+ Add to MAJR Books" button for the client profile and the client
 * list's Actions column. Copy into MAJR Pro (e.g. src/components/clients/).
 *
 * Assumes MAJR Pro uses shadcn/ui + sonner (adjust the four imports if not).
 * It never talks to MAJR Books directly: `api` calls MAJR Pro's OWN server
 * routes, which use majrBooksServer.ts (the shared secret stays on the server).
 *
 *   <AddToMajrBooksButton
 *     serviceType={client.service_type}
 *     books={booksStatus[client.id]}
 *     api={{
 *       enroll: (choice) => fetch(`/api/clients/${client.id}/majr-books`, {
 *         method: "POST", headers: { "Content-Type": "application/json" },
 *         body: JSON.stringify(choice ?? {}) }).then(asJson),
 *       viewUrl: () => fetch(`/api/clients/${client.id}/majr-books-link`, { method: "POST" })
 *         .then(asJson).then((r) => r.url),
 *     }}
 *     onStatusChange={(s) => setBooksStatus((m) => ({ ...m, [client.id]: s }))}
 *   />
 */
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  BUTTON_LABELS,
  type BooksStatus,
  buttonState,
  errorMessage,
  WARNING_MESSAGES,
} from "@/lib/majrBooksStatus";

type Candidate = { client_id: string; client_name: string; business_name: string | null; email: string | null };

/** What MAJR Pro's server route returns: the partner-client-enroll answer, or { error, message }. */
export type EnrollResponse =
  | { status: "created" | "linked" | "already_linked"; message: string; client_id: string; profile_url: string; synced_at: string; warnings: string[] }
  | { status: "needs_confirmation"; message: string; candidates: Candidate[]; warnings: string[] }
  | { error: string; message?: string };

export interface AddToMajrBooksButtonProps {
  serviceType: string | null | undefined;
  books: BooksStatus | null | undefined;
  api: {
    enroll: (choice?: { link_to_client_id: string } | { create_new: true }) => Promise<EnrollResponse>;
    /** A fresh one-time "View in MAJR Books" URL (majrBooksViewUrl on the server). */
    viewUrl: () => Promise<string>;
  };
  onStatusChange?: (status: BooksStatus) => void;
  size?: "default" | "sm";
}

export function AddToMajrBooksButton({ serviceType, books, api, onStatusChange, size = "default" }: AddToMajrBooksButtonProps) {
  const [inFlight, setInFlight] = useState(false);
  const [justAdded, setJustAdded] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [current, setCurrent] = useState<BooksStatus | null>(null); // result of a click in this session
  const status = current ?? books;
  const state = buttonState({ service: serviceType, books: status, inFlight, justAdded });
  if (state === "hidden") return null;

  const open = async () => {
    // Open the window synchronously (popup blockers), then point it at the one-time link.
    const win = window.open("about:blank", "_blank");
    try {
      const url = await api.viewUrl();
      if (win) win.location.href = url;
      else window.location.href = url;
    } catch {
      win?.close();
      toast.error("Couldn't open MAJR Books. Please try again.");
    }
  };

  const run = async (choice?: { link_to_client_id: string } | { create_new: true }) => {
    setCandidates(null);
    setInFlight(true);
    try {
      const r = await api.enroll(choice);
      if ("error" in r) {
        const next: BooksStatus = { status: "failed", last_error: r.error, last_attempt_at: new Date().toISOString() };
        setCurrent(next);
        onStatusChange?.(next);
        toast.error(errorMessage(r.error), { action: { label: "Retry", onClick: () => run(choice) } });
        return;
      }
      if (r.status === "needs_confirmation") {
        setCandidates(r.candidates);
        return;
      }
      const next: BooksStatus = { status: "added", client_id: r.client_id, profile_url: r.profile_url, last_synced_at: r.synced_at };
      setCurrent(next);
      setJustAdded(true);
      onStatusChange?.(next);
      toast.success(r.message, { action: { label: "View in MAJR Books", onClick: open } });
      for (const w of r.warnings) if (WARNING_MESSAGES[w]) toast.warning(WARNING_MESSAGES[w]);
      window.setTimeout(() => setJustAdded(false), 4000); // "Added ✓" then "View in MAJR Books"
    } catch {
      const next: BooksStatus = { status: "failed", last_error: "network", last_attempt_at: new Date().toISOString() };
      setCurrent(next);
      onStatusChange?.(next);
      toast.error(errorMessage(null), { action: { label: "Retry", onClick: () => run(choice) } });
    } finally {
      setInFlight(false);
    }
  };

  return (
    <>
      <Button
        size={size}
        variant={state === "view" || state === "added" ? "outline" : "default"}
        disabled={state === "adding"}
        onClick={state === "view" || state === "added" ? open : () => run()}
        aria-live="polite"
      >
        {BUTTON_LABELS[state]}
      </Button>

      <AlertDialog open={!!candidates} onOpenChange={(o) => !o && setCandidates(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Client already in MAJR Books?</AlertDialogTitle>
            <AlertDialogDescription>
              This client is already registered in MAJR Books. Would you like to link the existing client profile?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            {candidates?.map((c) => (
              <div key={c.client_id} className="flex items-center justify-between rounded-md border p-3">
                <div className="text-sm">
                  <div className="font-medium">{c.client_name}</div>
                  <div className="text-muted-foreground">{[c.business_name, c.email].filter(Boolean).join(" · ")}</div>
                </div>
                <Button size="sm" onClick={() => run({ link_to_client_id: c.client_id })}>
                  Link this profile
                </Button>
              </div>
            ))}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => run({ create_new: true })}>No, create a new client</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
