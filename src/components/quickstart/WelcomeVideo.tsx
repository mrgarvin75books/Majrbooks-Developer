import { Link } from "react-router-dom";
import { CheckCircle2, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { VideoPlayer } from "@/components/quickstart/VideoPlayer";
import { useAuth } from "@/contexts/AuthContext";
import { useRecordVideo } from "@/hooks/useQuickstart";
import { parseVideoUrl, type QuickstartSettings } from "@/lib/quickstart";

interface Props { settings: QuickstartSettings; watched: boolean; percent: number }

/** The introduction video with its watched state. The address comes from the Quickstart settings. */
export function WelcomeVideo({ settings, watched, percent }: Props) {
  const { isAdmin } = useAuth();
  const record = useRecordVideo();

  if (!parseVideoUrl(settings.video_url)) {
    return (
      <div className="flex aspect-video flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-muted/40 p-6 text-center">
        <Video className="h-8 w-8 text-muted-foreground" />
        <p className="font-medium">The introduction video hasn't been added yet</p>
        <p className="max-w-sm text-sm text-muted-foreground">You can start with the other steps and come back to this one.</p>
        {isAdmin && <Button asChild size="sm" variant="outline"><Link to="/admin?tab=quickstart">Add the video</Link></Button>}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <VideoPlayer url={settings.video_url} title={settings.video_title} thumbnailUrl={settings.video_thumbnail_url}
        onWatched={(p) => record.mutate(p)} />
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
        <p className="max-w-prose text-sm text-muted-foreground">{settings.video_description}</p>
        <p className="shrink-0 text-sm" aria-live="polite">
          {watched ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-primary"><CheckCircle2 className="h-4 w-4" />Watched</span>
          ) : record.isError ? (
            <span className="text-destructive">Couldn't save. Play it again to retry.</span>
          ) : percent > 0 ? (
            <span className="tabular-nums text-muted-foreground">{percent}% watched</span>
          ) : null}
        </p>
      </div>
    </div>
  );
}
