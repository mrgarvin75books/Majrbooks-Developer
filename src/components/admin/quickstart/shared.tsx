import { useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Loader2, Upload } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { ledgerErrorMessage } from "@/hooks/useCurrentBusiness";
import { supabase } from "@/integrations/supabase/client";

/** Refresh everything the Quickstart pages and these screens show. */
export function useQuickstartChanged() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["quickstart"] });
}

export function useSaveError() {
  const { toast } = useToast();
  return (title: string) => (error: unknown) =>
    toast({ title, description: ledgerErrorMessage(error), variant: "destructive" });
}

const TYPES = {
  video: { accept: { "video/mp4": "mp4", "video/webm": "webm" } as Record<string, string>, maxMb: 50, hint: "MP4 or WebM, up to 50 MB" },
  image: { accept: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>, maxMb: 5, hint: "JPG, PNG or WebP, up to 5 MB" },
};

interface MediaFieldProps {
  kind: keyof typeof TYPES; label: string; value: string; onChange: (url: string) => void; hint: string; error?: string;
}

/** An address, typed in or filled by uploading a file to the site's public assets. */
export function MediaField({ kind, label, value, onChange, hint, error }: MediaFieldProps) {
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  const [uploading, setUploading] = useState(false);
  const type = TYPES[kind];

  const upload = async (f: File) => {
    const ext = type.accept[f.type];
    if (!ext || f.size > type.maxMb * 1024 * 1024) {
      toast({ title: "That file can't be used", description: `Choose a file in one of these formats: ${type.hint}.`, variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const path = `quickstart/${crypto.randomUUID()}.${ext}`;
      const { error: failed } = await supabase.storage.from("assets").upload(path, f, { contentType: f.type });
      if (failed) throw failed;
      onChange(supabase.storage.from("assets").getPublicUrl(path).data.publicUrl);
      toast({ title: "File uploaded", description: "Save to start using it." });
    } catch (err) {
      toast({ title: "The upload failed", description: ledgerErrorMessage(err), variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder="https://" aria-invalid={!!error} aria-describedby={`${id}-hint`} />
        <Button type="button" variant="outline" disabled={uploading} onClick={() => file.current?.click()}>
          {uploading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}{uploading ? "Uploading" : "Upload"}
        </Button>
        <input ref={file} type="file" hidden accept={Object.keys(type.accept).join(",")} aria-label={`${label}: choose a file`}
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
      </div>
      <p id={`${id}-hint`} className={error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{error ?? `${hint} Uploads: ${type.hint}.`}</p>
    </div>
  );
}

/** Saves a new order for steps or tutorials. */
export function useReorder(kind: "steps" | "tutorials") {
  const changed = useQuickstartChanged();
  const onError = useSaveError();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const { error } = await supabase.rpc("quickstart_reorder", { p_kind: kind, p_ids: ids });
      if (error) throw error;
    },
    onSuccess: changed,
    onError: onError("The new order wasn't saved"),
  });
}

/** `ids` with the item at `index` swapped with its neighbour. */
export const moved = (ids: string[], index: number, by: 1 | -1) => {
  const next = [...ids];
  [next[index], next[index + by]] = [next[index + by], next[index]];
  return next;
};

export function MoveButtons({ name, first, last, disabled, onMove }: {
  name: string; first: boolean; last: boolean; disabled: boolean; onMove: (by: 1 | -1) => void;
}) {
  return (
    <>
      <Button type="button" size="icon" variant="ghost" aria-label={`Move ${name} up`} disabled={first || disabled} onClick={() => onMove(-1)}><ArrowUp className="h-4 w-4" /></Button>
      <Button type="button" size="icon" variant="ghost" aria-label={`Move ${name} down`} disabled={last || disabled} onClick={() => onMove(1)}><ArrowDown className="h-4 w-4" /></Button>
    </>
  );
}

export function ConfirmDelete({ open, title, children, busy, onCancel, onConfirm }: {
  open: boolean; title: string; children: ReactNode; busy: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(v) => { if (!v && !busy) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{children}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={busy} className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={(e) => { e.preventDefault(); onConfirm(); }}>{busy ? "Deleting" : "Delete"}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
