import { Link } from "react-router-dom";
import { ArrowRight, RotateCcw } from "lucide-react";
import logoImage from "@/assets/logo-majr-books-themed.png";
import { Button } from "@/components/ui/button";
import { VideoPlayer } from "@/components/quickstart/VideoPlayer";
import { QuickstartLoading } from "@/components/quickstart/QuickstartShell";
import { useQuickstartPreview } from "@/hooks/useQuickstartPreview";
import { parseVideoUrl } from "@/lib/quickstart";

const SignUp = () => (
  <Button asChild size="lg"><Link to="/auth?tab=signup">Create your account<ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
);

/** /quickstart for visitors: the video and what is inside, before signing up. */
const PublicQuickstart = () => {
  const { data, isPending, refetch } = useQuickstartPreview();
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-3">
          <Link to="/"><img src={logoImage} alt="MAJR Books home" className="h-14 w-auto rounded-lg object-contain" /></Link>
          <div className="flex items-center gap-2">
            <Button asChild variant="ghost"><Link to="/auth">Log in</Link></Button>
            <Button asChild><Link to="/auth?tab=signup">Sign up</Link></Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-12">
        {isPending ? <QuickstartLoading /> : !data ? (
          <div role="alert" className="max-w-xl space-y-4">
            <h1 className="text-3xl font-bold tracking-tight">The preview couldn't be loaded</h1>
            <p className="text-muted-foreground">Try again in a moment. You can still create an account.</p>
            <div className="flex flex-wrap gap-3">
              <Button size="lg" variant="outline" onClick={() => void refetch()}><RotateCcw className="mr-2 h-4 w-4" />Try again</Button>
              <SignUp />
            </div>
          </div>
        ) : (
          <div className="space-y-14">
            <div className="space-y-8">
              <div className="max-w-2xl">
                <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{data.welcome_heading}</h1>
                {data.welcome_intro && <p className="mt-4 text-lg text-muted-foreground">{data.welcome_intro}</p>}
              </div>
              {parseVideoUrl(data.video_url) && (
                <div className="space-y-3">
                  <VideoPlayer url={data.video_url} title={data.video_title} thumbnailUrl={data.video_thumbnail_url} />
                  {data.video_description && <p className="max-w-prose text-sm text-muted-foreground">{data.video_description}</p>}
                </div>
              )}
              <SignUp />
            </div>

            {data.features.length > 0 && (
              <section aria-labelledby="inside-heading">
                <h2 id="inside-heading" className="text-2xl font-semibold">What's inside</h2>
                <dl className="mt-5 divide-y border-y">
                  {data.features.map((f) => (
                    <div key={f.title} className="grid gap-1 py-4 sm:grid-cols-[220px_minmax(0,1fr)] sm:gap-6">
                      <dt className="font-medium">{f.title}</dt>
                      <dd className="text-muted-foreground">{f.detail}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}

            {data.steps.length > 0 && (
              <section aria-labelledby="setup-heading">
                <h2 id="setup-heading" className="text-2xl font-semibold">How you get set up</h2>
                <p className="mt-1 text-muted-foreground">After you sign up, a guide walks you through each step and keeps track of your progress.</p>
                <ol className="mt-5 divide-y rounded-xl border bg-card">
                  {data.steps.map((s, i) => (
                    <li key={s.title} className="flex gap-4 p-4 sm:px-5">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums text-muted-foreground">{i + 1}</span>
                      <span><span className="block font-medium">{s.title}</span><span className="block text-sm text-muted-foreground">{s.summary}</span></span>
                    </li>
                  ))}
                </ol>
                <div className="mt-8"><SignUp /></div>
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  );
};

export default PublicQuickstart;
