import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2, Pencil, Plus, Trash2, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { QuickstartError } from "@/components/quickstart/QuickstartShell";
import { useToast } from "@/hooks/use-toast";
import { useTutorials } from "@/hooks/useQuickstart";
import { supabase } from "@/integrations/supabase/client";
import { formatDuration, isSafeUrl, parseDuration, parseVideoUrl, TUTORIAL_CATEGORIES, type Tutorial } from "@/lib/quickstart";
import { ConfirmDelete, MediaField, MoveButtons, moved, useQuickstartChanged, useReorder, useSaveError } from "./shared";

/** The video library: add, edit, order by category, publish and delete. */
export function TutorialsManager() {
  const { data, isPending, error, refetch } = useTutorials(true);
  const [editing, setEditing] = useState<Tutorial | "new" | null>(null);
  const [deleting, setDeleting] = useState<Tutorial | null>(null);
  const reorder = useReorder("tutorials");
  const changed = useQuickstartChanged();
  const onError = useSaveError();
  const publish = useMutation({
    mutationFn: async (t: Tutorial) => {
      const { error: failed } = await supabase.from("quickstart_tutorials").update({ is_published: !t.is_published }).eq("id", t.id);
      if (failed) throw failed;
    },
    onSuccess: changed, onError: onError("The tutorial wasn't changed"),
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error: failed } = await supabase.from("quickstart_tutorials").delete().eq("id", id);
      if (failed) throw failed;
    },
    onSuccess: () => { setDeleting(null); return changed(); }, onError: onError("The tutorial wasn't deleted"),
  });

  if (error) return <QuickstartError error={error} onRetry={() => void refetch()} />;
  if (isPending) return <Skeleton className="h-72 w-full" />;
  const tutorials = data ?? [];
  const groups = TUTORIAL_CATEGORIES.map((c) => ({ ...c, items: tutorials.filter((t) => t.category === c.id) })).filter((g) => g.items.length);
  const move = (group: Tutorial[], i: number, by: 1 | -1) =>
    reorder.mutate(groups.flatMap((g) => (g.items === group ? moved(group.map((t) => t.id), i, by) : g.items.map((t) => t.id))));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Drafts are visible only here. Published videos appear in Video Tutorials.</p>
        <Button size="sm" onClick={() => setEditing("new")}><Plus className="mr-2 h-4 w-4" />Add tutorial</Button>
      </div>
      {!groups.length && (
        <div className="flex items-start gap-3 rounded-lg border border-dashed p-6 text-sm">
          <Video className="h-5 w-5 shrink-0 text-muted-foreground" />
          <p><span className="font-medium">No tutorials yet.</span> <span className="text-muted-foreground">Add one with a YouTube or Vimeo link, or upload a video file.</span></p>
        </div>
      )}
      {groups.map((g) => (
        <section key={g.id} aria-label={g.label}>
          <h3 className="mb-2 text-sm font-semibold">{g.label}</h3>
          <ul className="divide-y rounded-lg border">
            {g.items.map((t, i) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 sm:px-4">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="font-medium">{t.title}{t.duration_seconds && <span className="ml-2 text-sm font-normal tabular-nums text-muted-foreground">{formatDuration(t.duration_seconds)}</span>}</p>
                  <p className="truncate text-sm text-muted-foreground">{t.description || t.video_url}</p>
                </div>
                <div className="flex items-center gap-1">
                  <label className="mr-2 flex items-center gap-2 text-sm text-muted-foreground">
                    <Switch checked={t.is_published} disabled={publish.isPending} onCheckedChange={() => publish.mutate(t)} aria-label={`Publish ${t.title}`} />
                    {t.is_published ? "Published" : "Draft"}
                  </label>
                  <MoveButtons name={t.title} first={i === 0} last={i === g.items.length - 1} disabled={reorder.isPending} onMove={(by) => move(g.items, i, by)} />
                  <Button size="icon" variant="ghost" aria-label={`Edit ${t.title}`} onClick={() => setEditing(t)}><Pencil className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" aria-label={`Delete ${t.title}`} onClick={() => setDeleting(t)}><Trash2 className="h-4 w-4" /></Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {editing && (
        <TutorialDialog key={editing === "new" ? "new" : editing.id} tutorial={editing === "new" ? null : editing}
          nextOrder={Math.max(0, ...tutorials.map((t) => t.display_order)) + 1} onClose={() => setEditing(null)} />
      )}
      <ConfirmDelete open={!!deleting} title={`Delete "${deleting?.title}"?`} busy={remove.isPending}
        onCancel={() => setDeleting(null)} onConfirm={() => deleting && remove.mutate(deleting.id)}>
        It is removed from the video library. This can't be undone. The video file itself is not deleted.
      </ConfirmDelete>
    </div>
  );
}

function TutorialDialog({ tutorial, nextOrder, onClose }: { tutorial: Tutorial | null; nextOrder: number; onClose: () => void }) {
  const [f, setF] = useState({
    title: tutorial?.title ?? "", description: tutorial?.description ?? "", category: tutorial?.category ?? "",
    video_url: tutorial?.video_url ?? "", thumbnail_url: tutorial?.thumbnail_url ?? "",
    duration: formatDuration(tutorial?.duration_seconds), is_published: tutorial?.is_published ?? false,
  });
  const [checked, setChecked] = useState(false);
  const { toast } = useToast();
  const changed = useQuickstartChanged();
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const duration = parseDuration(f.duration);
  const thumb = f.thumbnail_url.trim();
  const errors = {
    title: f.title.trim() ? undefined : "Enter a title.",
    category: f.category ? undefined : "Choose a category.",
    video: parseVideoUrl(f.video_url) ? undefined : "Enter a YouTube or Vimeo video link, or an https address of a video file.",
    thumbnail: !thumb || isSafeUrl(thumb) ? undefined : "Enter an https address.",
    duration: duration === undefined ? "Use minutes and seconds, like 2:30." : undefined,
  };
  const show = checked ? errors : ({} as Partial<typeof errors>);

  const save = useMutation({
    mutationFn: async () => {
      const row = {
        title: f.title.trim(), description: f.description.trim(), category: f.category, video_url: f.video_url.trim(),
        thumbnail_url: thumb || null, duration_seconds: duration ?? null, is_published: f.is_published,
      };
      const { error } = tutorial
        ? await supabase.from("quickstart_tutorials").update(row).eq("id", tutorial.id)
        : await supabase.from("quickstart_tutorials").insert({ ...row, display_order: nextOrder });
      if (error) throw error;
    },
    onSuccess: () => { toast({ title: "Tutorial saved" }); void changed(); onClose(); },
    onError: useSaveError()("The tutorial wasn't saved"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setChecked(true);
    if (!Object.values(errors).some(Boolean)) save.mutate();
  };

  return (
    <Dialog open onOpenChange={(v) => { if (!v && !save.isPending) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{tutorial ? "Edit tutorial" : "Add tutorial"}</DialogTitle>
          <DialogDescription>Use only videos you have the right to show.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="tu-title">Title</Label>
            <Input id="tu-title" value={f.title} maxLength={160} aria-invalid={!!show.title} onChange={(e) => set({ title: e.target.value })} />
            {show.title && <p className="text-xs text-destructive">{show.title}</p>}
          </div>
          <div className="space-y-1.5"><Label htmlFor="tu-desc">Description</Label><Textarea id="tu-desc" rows={3} value={f.description} maxLength={1000} onChange={(e) => set({ description: e.target.value })} /></div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="tu-cat">Category</Label>
              <Select value={f.category} onValueChange={(category) => set({ category })}>
                <SelectTrigger id="tu-cat" aria-invalid={!!show.category}><SelectValue placeholder="Choose…" /></SelectTrigger>
                <SelectContent>{TUTORIAL_CATEGORIES.map((c) => <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>)}</SelectContent>
              </Select>
              {show.category && <p className="text-xs text-destructive">{show.category}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="tu-dur">Length (optional)</Label>
              <Input id="tu-dur" value={f.duration} placeholder="2:30" aria-invalid={!!show.duration} onChange={(e) => set({ duration: e.target.value })} />
              {show.duration && <p className="text-xs text-destructive">{show.duration}</p>}
            </div>
          </div>
          <MediaField kind="video" label="Video" value={f.video_url} onChange={(video_url) => set({ video_url })} hint="A YouTube or Vimeo link, or a video file." error={show.video} />
          <MediaField kind="image" label="Thumbnail (optional)" value={f.thumbnail_url} onChange={(thumbnail_url) => set({ thumbnail_url })} hint="YouTube videos use their own when this is empty." error={show.thumbnail} />
          <label className="flex items-center gap-3 text-sm"><Switch checked={f.is_published} onCheckedChange={(is_published) => set({ is_published })} />Published</label>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={save.isPending}>{save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save tutorial</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
