import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { AlertCircle, RotateCcw } from "lucide-react";
import Layout from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { isQuickstartMissing } from "@/hooks/useQuickstart";

const TABS = [
  { to: "/quickstart", label: "Quickstart", end: true },
  { to: "/quickstart/guide", label: "Getting Started" },
  { to: "/quickstart/tutorials", label: "Video Tutorials" },
  { to: "/quickstart/help", label: "Help Center" },
];

/** The app layout with the Quickstart Center's own navigation. */
export function QuickstartShell({ children }: { children: ReactNode }) {
  return (
    <Layout>
      <div className="mx-auto max-w-6xl">
        <nav aria-label="Quickstart Center" className="-mx-6 mb-8 overflow-x-auto border-b px-6">
          <ul className="flex gap-6">
            {TABS.map((t) => (
              <li key={t.to}>
                <NavLink to={t.to} end={t.end}
                  className={({ isActive }) => cn(
                    "-mb-px block whitespace-nowrap border-b-2 py-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isActive ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                  )}>
                  {t.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
        {children}
      </div>
    </Layout>
  );
}

export function QuickstartError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const missing = isQuickstartMissing(error);
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border bg-card p-6">
      <AlertCircle className="h-6 w-6 text-destructive" />
      <div>
        <p className="font-semibold">{missing ? "The Quickstart isn't available yet" : "The Quickstart couldn't be loaded"}</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {missing
            ? "Its database update hasn't been installed. Everything else in MAJR Books works as usual."
            : "Your progress is safe. Check your connection and try again."}
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={onRetry}><RotateCcw className="mr-2 h-4 w-4" />Try again</Button>
    </div>
  );
}

export function QuickstartLoading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading the Quickstart">
      <Skeleton className="h-10 w-72 max-w-full" />
      <Skeleton className="h-5 w-full max-w-xl" />
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_280px]">
        <Skeleton className="aspect-video w-full rounded-xl" />
        <Skeleton className="h-56 w-full rounded-xl" />
      </div>
    </div>
  );
}
