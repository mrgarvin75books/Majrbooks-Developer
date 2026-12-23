import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { AlertCircle, Play, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatDuration, parseVideoUrl, WatchTracker } from "@/lib/quickstart";

interface Props {
  url: string | null;
  title: string;
  thumbnailUrl?: string | null;
  /** Shown on the cover before the video's own length is known. */
  durationSeconds?: number | null;
  /** Share of the video really played so far (0 to 100), at each quarter, on pause and at the end. */
  onWatched?: (percent: number) => void;
  className?: string;
}

/** The parts of YouTube's and Vimeo's messages that are used here. */
interface PlayerMessage {
  event?: string;
  info?: { duration?: number; currentTime?: number; playerState?: number } | null;
  data?: { seconds?: number; duration?: number } | null;
}

/**
 * Plays a video file, YouTube or Vimeo address. Nothing loads or makes a
 * sound until the viewer presses play. Play, pause, volume and full screen
 * are the browser's (or YouTube's / Vimeo's) own controls.
 */
export function VideoPlayer(props: Props) {
  // A new address starts over: cover, tracker and errors.
  return <Player key={props.url ?? ""} {...props} />;
}

function Player({ url, title, thumbnailUrl, durationSeconds, onWatched, className }: Props) {
  const source = parseVideoUrl(url);
  const [started, setStarted] = useState(false);
  const [ended, setEnded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [fileDuration, setFileDuration] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const tracker = useRef(new WatchTracker());
  const reported = useRef(0);
  const onWatchedRef = useRef(onWatched);
  onWatchedRef.current = onWatched;

  const report = (duration: number, force = false) => {
    const percent = tracker.current.percent(duration);
    const quarter = (p: number) => (p >= 90 ? 4 : Math.floor(p / 25));
    if (percent > reported.current && (force || quarter(percent) > quarter(reported.current))) {
      reported.current = percent;
      onWatchedRef.current?.(percent);
    }
  };
  const reportRef = useRef(report);
  reportRef.current = report;

  // YouTube and Vimeo report their position by message.
  const kind = source?.kind;
  useEffect(() => {
    if (!started || (kind !== "youtube" && kind !== "vimeo")) return;
    const origins = kind === "youtube" ? ["https://www.youtube-nocookie.com", "https://www.youtube.com"] : ["https://player.vimeo.com"];
    let duration = 0;
    let ready = false;
    const send = (message: unknown) => frameRef.current?.contentWindow?.postMessage(JSON.stringify(message), origins[0]);
    const onMessage = (e: MessageEvent) => {
      if (!origins.includes(e.origin) || e.source !== frameRef.current?.contentWindow) return;
      let data: PlayerMessage | null;
      try { data = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch { return; }
      if (kind === "youtube") {
        ready = true;
        if (data?.event === "onError") { setFailed(true); return; }
        const info = data?.info;
        if (typeof info?.duration === "number" && info.duration > 0) duration = info.duration;
        if (typeof info?.currentTime === "number") tracker.current.update(info.currentTime);
        const state = info?.playerState;
        if (duration) reportRef.current(duration, state === 0 || state === 2);
      } else {
        if (data?.event === "ready") {
          for (const value of ["timeupdate", "seeked", "pause", "ended"]) send({ method: "addEventListener", value });
        }
        if (typeof data?.data?.duration === "number") duration = data.data.duration;
        if (data?.event === "seeked") tracker.current.seek();
        if (data?.event === "timeupdate" && typeof data.data?.seconds === "number") tracker.current.update(data.data.seconds);
        if (duration) reportRef.current(duration, data?.event === "pause" || data?.event === "ended");
      }
    };
    window.addEventListener("message", onMessage);
    // YouTube only starts reporting once it hears "listening".
    const hello = kind === "youtube" ? setInterval(() => { if (!ready) send({ event: "listening", id: 1 }); }, 500) : undefined;
    return () => { window.removeEventListener("message", onMessage); clearInterval(hello); };
  }, [started, kind]);

  if (!source) return null;
  const cover = thumbnailUrl || (source.kind === "youtube" ? source.thumbnail : null);
  const length = formatDuration(durationSeconds ?? fileDuration);

  const start = () => {
    setStarted(true);
    setEnded(false);
    if (source.kind === "file") {
      const v = videoRef.current;
      if (!v) return;
      v.currentTime = 0;
      // A source that can't be played also fires the element's error event.
      v.play().catch(() => undefined);
    }
  };
  const retry = () => { setFailed(false); setStarted(false); videoRef.current?.load(); };
  const onTime = (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (!v.seeking) tracker.current.update(v.currentTime);
    report(v.duration);
  };

  return (
    <div className={cn("relative aspect-video w-full overflow-hidden rounded-xl bg-brand-navy", className)}>
      {source.kind === "file" ? (
        <video
          ref={videoRef} src={source.url} poster={cover ?? undefined} preload="metadata" playsInline
          controls={started} title={title} aria-label={title} tabIndex={started ? 0 : -1}
          className="h-full w-full bg-black object-contain"
          onLoadedMetadata={(e) => setFileDuration(e.currentTarget.duration)}
          onTimeUpdate={onTime} onSeeking={() => tracker.current.seek()}
          onPause={(e) => report(e.currentTarget.duration, true)}
          onPlay={() => setEnded(false)}
          onEnded={(e) => { report(e.currentTarget.duration, true); setEnded(true); }}
          onError={() => setFailed(true)}
        />
      ) : started ? (
        <iframe ref={frameRef} src={source.embedUrl} title={title} className="h-full w-full border-0"
          allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin" />
      ) : cover ? <img src={cover} alt="" className="h-full w-full object-cover" /> : null}

      {failed ? (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-brand-navy p-6 text-center text-white">
          <AlertCircle className="h-8 w-8" />
          <p className="text-sm">This video couldn't be played. Check your connection and try again.</p>
          <Button variant="secondary" size="sm" onClick={retry}><RotateCcw className="mr-2 h-4 w-4" />Try again</Button>
        </div>
      ) : !started ? (
        <button type="button" onClick={start} aria-label={`Play video: ${title}`}
          className="group absolute inset-0 flex items-end bg-gradient-to-t from-black/70 via-black/10 to-transparent text-left focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-ring">
          <span className="flex w-full items-center gap-4 p-4 sm:p-6">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-transform duration-200 group-hover:scale-105 motion-reduce:transition-none sm:h-14 sm:w-14">
              <Play className="ml-0.5 h-6 w-6 fill-current" />
            </span>
            <span className="min-w-0 text-white">
              <span className="block truncate text-base font-semibold sm:text-lg">{title}</span>
              {length && <span className="text-sm tabular-nums text-white/80">{length}</span>}
            </span>
          </span>
        </button>
      ) : ended ? (
        <Button size="sm" variant="secondary" onClick={start} className="absolute right-3 top-3 shadow">
          <RotateCcw className="mr-2 h-4 w-4" />Watch again
        </Button>
      ) : null}
    </div>
  );
}
