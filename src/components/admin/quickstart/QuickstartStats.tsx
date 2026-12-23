import { useQuery } from "@tanstack/react-query";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { QuickstartError } from "@/components/quickstart/QuickstartShell";
import { supabase } from "@/integrations/supabase/client";

interface Stats {
  started: number; finished: number; average_percent: number;
  steps: { step_id: string; title: string; completed: number }[];
}

/** How far people get, from their recorded progress. Totals only, no names. */
export function QuickstartStats() {
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["quickstart", "admin-stats"],
    queryFn: async () => {
      const { data: stats, error: failed } = await supabase.rpc("quickstart_admin_stats");
      if (failed) throw failed;
      return stats as unknown as Stats;
    },
  });
  if (error) return <QuickstartError error={error} onRetry={() => void refetch()} />;
  if (isPending) return <Skeleton className="h-72 w-full" />;

  return (
    <div className="space-y-6">
      <dl className="flex flex-wrap gap-x-12 gap-y-4">
        {[["Started", data.started], ["Finished", data.finished], ["Average progress", `${data.average_percent}%`]].map(([label, value]) => (
          <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt><dd className="text-2xl font-semibold tabular-nums">{value}</dd></div>
        ))}
      </dl>
      {data.started === 0 ? (
        <p className="text-sm text-muted-foreground">Nobody has started the Quickstart yet. Numbers appear once people make progress.</p>
      ) : (
        <ul className="space-y-4">
          {data.steps.map((s) => (
            <li key={s.step_id}>
              <div className="mb-1 flex justify-between gap-4 text-sm"><span>{s.title}</span><span className="shrink-0 tabular-nums text-muted-foreground">{s.completed} of {data.started}</span></div>
              <Progress value={(s.completed / data.started) * 100} className="h-2" aria-label={`${s.title}: ${s.completed} of ${data.started}`} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
