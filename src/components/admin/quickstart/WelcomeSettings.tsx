import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { QuickstartError } from "@/components/quickstart/QuickstartShell";
import { VideoPlayer } from "@/components/quickstart/VideoPlayer";
import { useToast } from "@/hooks/use-toast";
import { useQuickstartSettings } from "@/hooks/useQuickstart";
import { supabase } from "@/integrations/supabase/client";
import { isSafeUrl, parseVideoUrl, type QuickstartSettings } from "@/lib/quickstart";
import { MediaField, useQuickstartChanged, useSaveError } from "./shared";

/** Welcome text and the introduction video. */
export function WelcomeSettings() {
  const { data, isPending, error, refetch } = useQuickstartSettings();
  const [form, setForm] = useState<QuickstartSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const { toast } = useToast();
  const changed = useQuickstartChanged();
  const onError = useSaveError();
  // Fill the form once; a background refresh must not overwrite edits.
  useEffect(() => { if (data) setForm((f) => f ?? data); }, [data]);

  if (error) return <QuickstartError error={error} onRetry={() => void refetch()} />;
  if (isPending || !form) return <Skeleton className="h-96 w-full" />;

  const set = (patch: Partial<QuickstartSettings>) => setForm({ ...form, ...patch });
  const url = form.video_url?.trim() ?? "", thumb = form.video_thumbnail_url?.trim() ?? "";
  const urlError = url && !parseVideoUrl(url) ? "Enter a YouTube or Vimeo video link, or an https address of a video file." : undefined;
  const thumbError = thumb && !isSafeUrl(thumb) ? "Enter an https address." : undefined;
  const invalid = !!urlError || !!thumbError || !form.welcome_heading.trim() || !form.video_title.trim();

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data: rows, error: failed } = await supabase.from("quickstart_settings").update({
        welcome_heading: form.welcome_heading.trim(), welcome_intro: form.welcome_intro.trim(),
        video_url: url || null, video_title: form.video_title.trim(),
        video_description: form.video_description.trim(), video_thumbnail_url: thumb || null,
      }).eq("id", true).select("id");
      if (failed) throw failed;
      if (!rows?.length) throw new Error("Only administrators can change the Quickstart.");
      toast({ title: "Quickstart updated" });
      void changed();
    } catch (err) {
      onError("The changes weren't saved")(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="grid gap-8 lg:grid-cols-2">
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="qs-heading">Welcome heading</Label>
          <Input id="qs-heading" value={form.welcome_heading} maxLength={120} required onChange={(e) => set({ welcome_heading: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="qs-intro">Welcome text</Label>
          <Textarea id="qs-intro" rows={3} value={form.welcome_intro} maxLength={600} onChange={(e) => set({ welcome_intro: e.target.value })} />
        </div>
        <MediaField kind="video" label="Introduction video" value={form.video_url ?? ""} onChange={(v) => set({ video_url: v })}
          hint="A YouTube or Vimeo link, or a video file." error={urlError} />
        <div className="space-y-1.5">
          <Label htmlFor="qs-video-title">Video title</Label>
          <Input id="qs-video-title" value={form.video_title} maxLength={120} required onChange={(e) => set({ video_title: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="qs-video-desc">Video description</Label>
          <Textarea id="qs-video-desc" rows={3} value={form.video_description} maxLength={1000} onChange={(e) => set({ video_description: e.target.value })} />
        </div>
        <MediaField kind="image" label="Video thumbnail" value={form.video_thumbnail_url ?? ""} onChange={(v) => set({ video_thumbnail_url: v })}
          hint="Shown before the video plays." error={thumbError} />
        <Button type="submit" disabled={saving || invalid}>{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save changes</Button>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">Preview</p>
        {url && !urlError
          ? <VideoPlayer url={url} title={form.video_title} thumbnailUrl={thumbError ? null : thumb || null} />
          : <div className="flex aspect-video items-center justify-center rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">Add a video to see it here. Without one, people are told the video hasn't been added yet.</div>}
      </div>
    </form>
  );
}
