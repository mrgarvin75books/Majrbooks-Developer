import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Rocket, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useAuth } from "@/contexts/AuthContext";
import { useQuickstart } from "@/hooks/useQuickstart";
import { safeStorage } from "@/lib/safeStorage";

/**
 * Dashboard reminder while the Quickstart is unfinished. Hidden once it is
 * finished or dismissed (per person, on this device), and whenever progress
 * can't be read: the dashboard never waits for it.
 */
export function QuickstartCard() {
  const { user } = useAuth();
  const key = `majr.quickstart.hidden.${user?.id}`;
  const [hidden, setHidden] = useState(() => safeStorage.getItem(key) === "true");
  const { summary, loading, error } = useQuickstart();
  if (hidden || loading || error || summary.finished || !summary.current) return null;

  return (
    <section aria-label="Quickstart" className="flex flex-col gap-4 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:gap-6 sm:p-5">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10"><Rocket className="h-5 w-5 text-primary" /></div>
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{summary.completed ? "Continue your Quickstart" : "New here? Start with the Quickstart"}</p>
        <p className="truncate text-sm text-muted-foreground">Next: {summary.current.title}</p>
        <div className="mt-2 flex items-center gap-3">
          <Progress value={summary.percent} className="h-1.5 max-w-xs" aria-label={`Quickstart ${summary.percent}% complete`} />
          <span className="text-xs tabular-nums text-muted-foreground">{summary.percent}%</span>
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Button asChild size="sm">
          <Link to={summary.completed ? `/quickstart/guide/${summary.current.step_key}` : "/quickstart"}>
            {summary.completed ? "Continue" : "Open Quickstart"}<ArrowRight className="ml-2 h-4 w-4" />
          </Link>
        </Button>
        <Button size="icon" variant="ghost" aria-label="Hide the Quickstart reminder"
          onClick={() => { safeStorage.setItem(key, "true"); setHidden(true); }}><X className="h-4 w-4" /></Button>
      </div>
    </section>
  );
}
