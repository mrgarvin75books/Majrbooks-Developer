import { useState } from "react";
import { Link } from "react-router-dom";
import { Play, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { QuickstartError, QuickstartShell } from "@/components/quickstart/QuickstartShell";
import { VideoPlayer } from "@/components/quickstart/VideoPlayer";
import { useAuth } from "@/contexts/AuthContext";
import { useTutorials } from "@/hooks/useQuickstart";
import { formatDuration, parseVideoUrl, TUTORIAL_CATEGORIES, type Tutorial } from "@/lib/quickstart";
import { cn } from "@/lib/utils";

/** The video library: published tutorials by category. */
const QuickstartTutorials = () => {
  const { isAdmin } = useAuth();
  const { data, isPending, error, refetch } = useTutorials();
  const [category, setCategory] = useState("all");
  const [open, setOpen] = useState<Tutorial | null>(null);

  const tutorials = data ?? [];
  const groups = TUTORIAL_CATEGORIES.map((c) => ({ ...c, items: tutorials.filter((t) => t.category === c.id) }));
  const shown = category === "all" ? groups.filter((g) => g.items.length > 0) : groups.filter((g) => g.id === category);

  return (
    <QuickstartShell>
      <header className="max-w-2xl">
        <h1 className="text-3xl font-bold tracking-tight">Video Tutorials</h1>
        <p className="mt-2 text-lg text-muted-foreground">Short videos on each part of MAJR Books, for whenever you need a reminder.</p>
      </header>

      <div className="mt-8">
        {error ? <QuickstartError error={error} onRetry={() => void refetch()} />
          : isPending ? (
            <div role="status" aria-label="Loading tutorials" className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="aspect-video rounded-xl" />)}</div>
          ) : tutorials.length === 0 ? (
            <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed p-8">
              <Video className="h-7 w-7 text-muted-foreground" />
              <div>
                <p className="font-semibold">No tutorials have been published yet</p>
                <p className="mt-1 text-sm text-muted-foreground">Until then, the guide covers the same ground step by step.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild size="sm"><Link to="/quickstart/guide">Open the guide</Link></Button>
                {isAdmin && <Button asChild size="sm" variant="outline"><Link to="/admin?tab=quickstart&section=tutorials">Add a tutorial</Link></Button>}
              </div>
            </div>
          ) : (
            <>
              <div role="group" aria-label="Filter by category" className="flex flex-wrap gap-2">
                {[{ id: "all", label: "All" }, ...TUTORIAL_CATEGORIES].map((c) => (
                  <button key={c.id} type="button" aria-pressed={category === c.id} onClick={() => setCategory(c.id)}
                    className={cn("rounded-full border px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      category === c.id ? "border-brand-navy bg-brand-navy text-white" : "bg-card text-muted-foreground hover:text-foreground")}>
                    {c.label}
                  </button>
                ))}
              </div>
              <div className="mt-8 space-y-10">
                {shown.map((g) => (
                  <section key={g.id} aria-labelledby={`cat-${g.id}`}>
                    <h2 id={`cat-${g.id}`} className="text-xl font-semibold">{g.label}</h2>
                    {g.items.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">No videos in this category yet.</p> : (
                      <ul className="mt-4 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                        {g.items.map((t) => <li key={t.id}><TutorialCard tutorial={t} onOpen={() => setOpen(t)} /></li>)}
                      </ul>
                    )}
                  </section>
                ))}
              </div>
            </>
          )}
      </div>

      <Dialog open={!!open} onOpenChange={(v) => { if (!v) setOpen(null); }}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>{open?.title}</DialogTitle>
            <DialogDescription>{open?.description || "Video tutorial"}</DialogDescription>
          </DialogHeader>
          {open && <VideoPlayer url={open.video_url} title={open.title} thumbnailUrl={open.thumbnail_url} durationSeconds={open.duration_seconds} />}
        </DialogContent>
      </Dialog>
    </QuickstartShell>
  );
};

function TutorialCard({ tutorial: t, onOpen }: { tutorial: Tutorial; onOpen: () => void }) {
  const source = parseVideoUrl(t.video_url);
  const cover = t.thumbnail_url || (source?.kind === "youtube" ? source.thumbnail : null);
  return (
    <button type="button" onClick={onOpen} className="group block w-full rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4">
      <span className="relative block aspect-video overflow-hidden rounded-xl bg-brand-navy">
        {cover && <img src={cover} alt="" loading="lazy" className="h-full w-full object-cover" />}
        <span className="absolute inset-0 flex items-center justify-center bg-black/20 transition-colors group-hover:bg-black/40 motion-reduce:transition-none">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground"><Play className="ml-0.5 h-5 w-5 fill-current" /></span>
        </span>
        {t.duration_seconds && <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-xs tabular-nums text-white">{formatDuration(t.duration_seconds)}</span>}
      </span>
      <span className="mt-3 block font-medium">{t.title}</span>
      {t.description && <span className="mt-1 line-clamp-2 block text-sm text-muted-foreground">{t.description}</span>}
    </button>
  );
}

export default QuickstartTutorials;
