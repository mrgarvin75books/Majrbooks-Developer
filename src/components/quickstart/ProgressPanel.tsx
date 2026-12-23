import { Link } from "react-router-dom";
import { ArrowRight, Check, PartyPopper } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import type { OnboardingStep, ProgressSummary } from "@/lib/quickstart";

/** Number, or a check mark once the step is completed. */
export function StepMarker({ index, done, current }: { index: number; done: boolean; current: boolean }) {
  return (
    <span className={cn(
      "flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums transition-colors",
      done ? "border-primary bg-primary text-primary-foreground"
        : current ? "border-primary text-primary" : "border-border text-muted-foreground",
    )}>
      {done ? <Check className="h-4 w-4" aria-hidden /> : index}
    </span>
  );
}

export const stepState = (done: boolean, current: boolean) => (done ? "Completed" : current ? "Up next" : "Not started");

export function ProgressBar({ summary }: { summary: ProgressSummary }) {
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between text-sm">
        <span className="font-semibold">Your progress</span>
        <span className="tabular-nums text-muted-foreground">{summary.completed} of {summary.total} · {summary.percent}%</span>
      </div>
      <Progress value={summary.percent} className="h-2" aria-label={`Quickstart ${summary.percent}% complete`} />
    </div>
  );
}

interface StepListProps {
  steps: OnboardingStep[];
  isDone: (id: string) => boolean;
  summary: ProgressSummary;
  activeKey?: string;
}

/** Every step with its state; each one can be opened at any time. */
export function StepList({ steps, isDone, summary, activeKey }: StepListProps) {
  return (
    <ol className="space-y-1">
      {steps.map((s, i) => {
        const done = isDone(s.id), current = summary.current?.id === s.id;
        return (
          <li key={s.id}>
            <Link to={`/quickstart/guide/${s.step_key}`} aria-current={activeKey === s.step_key ? "step" : undefined}
              className={cn(
                "flex items-center gap-3 rounded-lg px-2 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeKey === s.step_key ? "bg-secondary font-medium" : "hover:bg-secondary/60",
              )}>
              <StepMarker index={i + 1} done={done} current={current} />
              <span className="min-w-0 flex-1">{s.title}</span>
              <span className="sr-only">{stepState(done, current)}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

export function CompletionMessage() {
  return (
    <section role="status" className="flex flex-col gap-4 rounded-xl bg-brand-navy p-6 text-white sm:flex-row sm:items-center">
      <PartyPopper className="h-8 w-8 shrink-0" aria-hidden />
      <p className="flex-1 text-lg font-semibold">
        Congratulations! Your MAJR Books Quickstart is complete. You're ready to manage your bookkeeping workspace.
      </p>
      <Button asChild><Link to="/dashboard">Go to My Dashboard<ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
    </section>
  );
}
