import { useEffect } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, CheckCircle2, Circle, LifeBuoy } from "lucide-react";
import { AddClientDialog } from "@/components/AddClientDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { CompanyProfileForm } from "@/components/quickstart/CompanyProfileForm";
import { CompletionMessage, ProgressBar, StepList } from "@/components/quickstart/ProgressPanel";
import { QuickstartError, QuickstartLoading, QuickstartShell } from "@/components/quickstart/QuickstartShell";
import { WelcomeVideo } from "@/components/quickstart/WelcomeVideo";
import { useToast } from "@/hooks/use-toast";
import { useCheckItem, useQuickstart, useQuickstartSettings, useRefreshProgress } from "@/hooks/useQuickstart";
import type { OnboardingStep, StepProgress } from "@/lib/quickstart";

const isExternal = (path: string) => path.startsWith("https://");

function StepLink({ to, children, className }: { to: string; children: React.ReactNode; className?: string }) {
  return isExternal(to)
    ? <a href={to} target="_blank" rel="noopener noreferrer" className={className}>{children}</a>
    : <Link to={to} className={className}>{children}</Link>;
}

/** Getting Started: one page per step, with the step list beside it. */
const QuickstartGuide = () => {
  const { stepKey } = useParams();
  const settings = useQuickstartSettings();
  const qs = useQuickstart();
  const error = settings.error ?? qs.error;
  const index = qs.steps.findIndex((s) => s.step_key === stepKey);
  const step = qs.steps[index];

  useEffect(() => { window.scrollTo({ top: 0 }); }, [stepKey]);

  if (error) return <QuickstartShell><QuickstartError error={error} onRetry={() => { void settings.refetch(); void qs.refetch(); }} /></QuickstartShell>;
  if (settings.isPending || qs.loading) return <QuickstartShell><QuickstartLoading /></QuickstartShell>;
  if (qs.steps.length === 0) {
    return <QuickstartShell><p className="rounded-xl border bg-card p-6 text-muted-foreground">There are no steps in the guide right now.</p></QuickstartShell>;
  }
  // No step, or one that was unpublished: open the current one.
  if (!step) return <Navigate to={`/quickstart/guide/${(qs.summary.current ?? qs.steps[0]).step_key}`} replace />;

  const progress = qs.progressOf(step.id);
  const prev = qs.steps[index - 1], next = qs.steps[index + 1];

  return (
    <QuickstartShell>
      <div className="grid items-start gap-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12">
        <aside className="space-y-5 lg:sticky lg:top-28">
          <ProgressBar summary={qs.summary} />
          <nav aria-label="Quickstart steps" className="hidden lg:block">
            <StepList steps={qs.steps} isDone={qs.isDone} summary={qs.summary} activeKey={step.step_key} />
          </nav>
          <details className="rounded-lg border bg-card lg:hidden">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium">All steps</summary>
            <div className="px-2 pb-2"><StepList steps={qs.steps} isDone={qs.isDone} summary={qs.summary} activeKey={step.step_key} /></div>
          </details>
        </aside>

        <article className="min-w-0 max-w-3xl space-y-8">
          {qs.summary.finished && <CompletionMessage />}
          <header>
            <p className="text-sm font-medium text-muted-foreground">Step {index + 1} of {qs.steps.length}</p>
            <h1 className="mt-1 text-3xl font-bold tracking-tight">{step.title}</h1>
            {step.summary && <p className="mt-2 text-lg text-muted-foreground">{step.summary}</p>}
          </header>

          {step.completion_rule === "video_watched" && settings.data && (
            <WelcomeVideo settings={settings.data} watched={!!progress?.completed_at} percent={progress?.video_percent ?? 0} />
          )}
          <Requirement step={step} progress={progress} />
          {step.body && (
            <div className="max-w-prose space-y-4 leading-relaxed">
              {step.body.split(/\n{2,}/).map((p, i) => <p key={i} className="whitespace-pre-line">{p}</p>)}
            </div>
          )}
          <StepAction step={step} />

          {step.instructions.length > 0 && (
            <section aria-label="Instructions">
              <dl className="divide-y border-y">
                {step.instructions.map((item, i) => (
                  <div key={i} className="grid gap-1 py-4 sm:grid-cols-[180px_minmax(0,1fr)] sm:gap-6">
                    <dt className="font-medium">{item.title}</dt>
                    <dd className="text-muted-foreground">
                      {item.detail}
                      {item.link && (
                        <StepLink to={item.link} className="mt-1 flex w-fit items-center gap-1 text-sm font-medium text-primary hover:underline">
                          {item.link_label}<ArrowRight className="h-3.5 w-3.5" />
                        </StepLink>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {step.checklist.length > 0 && <StepChecklist step={step} progress={progress} />}

          <nav aria-label="Previous and next step" className="flex flex-col-reverse gap-3 border-t pt-6 sm:flex-row sm:justify-between">
            {prev ? (
              <Button asChild variant="outline" className="h-auto justify-start whitespace-normal py-3 text-left">
                <Link to={`/quickstart/guide/${prev.step_key}`}><ArrowLeft className="mr-3 h-4 w-4 shrink-0" /><span><span className="block text-xs font-normal text-muted-foreground">Previous</span>{prev.title}</span></Link>
              </Button>
            ) : <span />}
            {next ? (
              <Button asChild variant="outline" className="h-auto justify-end whitespace-normal py-3 text-right">
                <Link to={`/quickstart/guide/${next.step_key}`}><span><span className="block text-xs font-normal text-muted-foreground">Next</span>{next.title}</span><ArrowRight className="ml-3 h-4 w-4 shrink-0" /></Link>
              </Button>
            ) : (
              <Button asChild variant="outline" className="h-auto py-3"><Link to="/quickstart">Back to Quickstart</Link></Button>
            )}
          </nav>
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LifeBuoy className="h-4 w-4 shrink-0" />
            <span>Stuck on this step? <Link to="/quickstart/help" className="font-medium text-primary hover:underline">Open the Help Center</Link> or <Link to="/resources/contact-support" className="font-medium text-primary hover:underline">contact support</Link>.</span>
          </p>
        </article>
      </div>
    </QuickstartShell>
  );
};

/** What finishes the step, or when it was finished. */
function Requirement({ step, progress }: { step: OnboardingStep; progress: StepProgress | null }) {
  const done = progress?.completed_at;
  return (
    <div aria-live="polite" className="flex items-start gap-3 rounded-lg border bg-card p-4 text-sm">
      {done ? <CheckCircle2 className="h-5 w-5 shrink-0 text-primary" /> : <Circle className="h-5 w-5 shrink-0 text-muted-foreground" />}
      <p>
        <span className="font-semibold">{done ? "Completed" : "To complete this step"}</span>
        <span className="block text-muted-foreground">
          {done ? `Finished on ${new Date(done).toLocaleDateString(undefined, { dateStyle: "long" })}. You can come back to it any time.`
            : step.completion_hint || "Tick every item in the checklist."}
        </span>
      </p>
    </div>
  );
}

/** Work that can be done right here, otherwise the link to the screen where it is done. */
function StepAction({ step }: { step: OnboardingStep }) {
  const refresh = useRefreshProgress();
  const { action_label: label, action_path: path } = step;
  const button = label && path && (
    <Button asChild variant={step.completion_rule === "client_created" ? "outline" : "default"}>
      <StepLink to={path}>{label}</StepLink>
    </Button>
  );
  if (step.completion_rule === "company_profile") {
    return <section aria-label="Company profile" className="rounded-xl border bg-card p-5 sm:p-6"><CompanyProfileForm onSaved={refresh} /></section>;
  }
  if (step.completion_rule === "client_created") {
    return <div className="flex flex-wrap gap-3"><AddClientDialog onClientAdded={refresh} />{button}</div>;
  }
  return button ? <div>{button}</div> : null;
}

function StepChecklist({ step, progress }: { step: OnboardingStep; progress: StepProgress | null }) {
  const check = useCheckItem();
  const { toast } = useToast();
  const counts = step.completion_rule === "checklist" || step.completion_rule === "transactions_learned";
  const saved = new Set(progress?.checked_items ?? []);
  // Show the click at once; the saved state takes over when it arrives.
  if (check.isPending && check.variables.stepId === step.id) {
    if (check.variables.checked) saved.add(check.variables.itemId); else saved.delete(check.variables.itemId);
  }
  const ticked = step.checklist.filter((i) => saved.has(i.id)).length;

  return (
    <section aria-labelledby="checklist-heading" className="rounded-xl border bg-card p-5 sm:p-6">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="checklist-heading" className="font-semibold">Checklist</h2>
        <span className="text-sm tabular-nums text-muted-foreground">{ticked} of {step.checklist.length}</span>
      </div>
      {!counts && <p className="mt-1 text-sm text-muted-foreground">For your own notes. Ticking these doesn't complete the step.</p>}
      <ul className="mt-4 space-y-3">
        {step.checklist.map((item) => {
          const id = `check-${step.id}-${item.id}`;
          return (
            <li key={item.id} className="flex items-start gap-3">
              <Checkbox id={id} checked={saved.has(item.id)} disabled={check.isPending} className="mt-0.5 disabled:opacity-100"
                onCheckedChange={(v) => check.mutate({ stepId: step.id, itemId: item.id, checked: v === true }, {
                  onError: () => toast({ title: "That tick wasn't saved", description: "Check your connection and try again.", variant: "destructive" }),
                })} />
              <label htmlFor={id} className="cursor-pointer text-sm">{item.label}</label>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default QuickstartGuide;
