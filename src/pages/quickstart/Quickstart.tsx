import { Link } from "react-router-dom";
import { ArrowRight, BookOpen, LifeBuoy, PlayCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CompletionMessage, ProgressBar, StepMarker, stepState } from "@/components/quickstart/ProgressPanel";
import { QuickstartError, QuickstartLoading, QuickstartShell } from "@/components/quickstart/QuickstartShell";
import { WelcomeVideo } from "@/components/quickstart/WelcomeVideo";
import { useQuickstart, useQuickstartSettings } from "@/hooks/useQuickstart";
import { cn } from "@/lib/utils";

const LINKS = [
  { to: "/quickstart/tutorials", label: "Video Tutorials", icon: PlayCircle },
  { to: "/quickstart/help", label: "Help Center", icon: LifeBuoy },
  { to: "/training", label: "Training guide", icon: BookOpen },
];

/** Quickstart home: the welcome video, the user's progress and the steps. */
const Quickstart = () => {
  const settings = useQuickstartSettings();
  const qs = useQuickstart();
  const error = settings.error ?? qs.error;
  const videoStep = qs.steps.find((s) => s.completion_rule === "video_watched");
  const videoProgress = videoStep ? qs.progressOf(videoStep.id) : null;
  const next = qs.summary.current;

  return (
    <QuickstartShell>
      {error ? <QuickstartError error={error} onRetry={() => { void settings.refetch(); void qs.refetch(); }} />
        : settings.isPending || qs.loading ? <QuickstartLoading /> : (
          <div className="space-y-10">
            <header className="max-w-2xl">
              <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">{settings.data?.welcome_heading ?? "Welcome to MAJR Books"}</h1>
              {settings.data?.welcome_intro && <p className="mt-3 text-lg text-muted-foreground">{settings.data.welcome_intro}</p>}
            </header>

            {qs.summary.finished && <CompletionMessage />}

            <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_280px]">
              {settings.data && <WelcomeVideo settings={settings.data} watched={!!videoProgress?.completed_at} percent={videoProgress?.video_percent ?? 0} />}
              <aside className="space-y-5 rounded-xl border bg-card p-5">
                <ProgressBar summary={qs.summary} />
                {next && (
                  <div className="space-y-3">
                    <p className="text-sm text-muted-foreground">Up next<span className="mt-0.5 block font-medium text-foreground">{next.title}</span></p>
                    <Button asChild className="w-full">
                      <Link to={`/quickstart/guide/${next.step_key}`}>{qs.summary.completed ? "Continue" : "Start the guide"}<ArrowRight className="ml-2 h-4 w-4" /></Link>
                    </Button>
                  </div>
                )}
                <ul className="space-y-1 border-t pt-4">
                  {LINKS.map((l) => (
                    <li key={l.to}>
                      <Link to={l.to} className="flex items-center gap-2.5 rounded-md py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground">
                        <l.icon className="h-4 w-4" />{l.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </aside>
            </div>

            <section aria-labelledby="steps-heading">
              <h2 id="steps-heading" className="text-xl font-semibold">Set up your workspace</h2>
              <p className="mt-1 text-sm text-muted-foreground">Take the steps in any order. Each one completes when the work itself is done.</p>
              <ol className="mt-5 divide-y rounded-xl border bg-card">
                {qs.steps.map((s, i) => {
                  const done = qs.isDone(s.id), current = next?.id === s.id;
                  return (
                    <li key={s.id}>
                      <Link to={`/quickstart/guide/${s.step_key}`}
                        className="group flex items-center gap-4 p-4 transition-colors hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5">
                        <StepMarker index={i + 1} done={done} current={current} />
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium">{s.title}</span>
                          <span className="block text-sm text-muted-foreground">{s.summary}</span>
                        </span>
                        <span className={cn("hidden text-sm sm:block", done || current ? "font-medium text-primary" : "text-muted-foreground")}>{stepState(done, current)}</span>
                        <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
                      </Link>
                    </li>
                  );
                })}
              </ol>
            </section>
          </div>
        )}
    </QuickstartShell>
  );
};

export default Quickstart;
