import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { VideoPlayer } from "@/components/quickstart/VideoPlayer";
import { useQuickstartPreview } from "@/hooks/useQuickstartPreview";
import { parseVideoUrl } from "@/lib/quickstart";

/** The introduction video on the public home page. Left out when there is no video to show. */
export function LandingVideo() {
  const { data } = useQuickstartPreview();
  if (!data || !parseVideoUrl(data.video_url)) return null;
  return (
    <section className="py-20" id="video" aria-labelledby="video-heading">
      <div className="container mx-auto max-w-5xl px-6">
        <div className="mb-10 text-center">
          <h2 id="video-heading" className="mb-4 text-4xl font-bold lg:text-5xl">See inside MAJR Books</h2>
          <p className="text-xl text-muted-foreground">Take a look around before you sign up.</p>
        </div>
        <VideoPlayer url={data.video_url} title={data.video_title} thumbnailUrl={data.video_thumbnail_url} className="shadow-2xl" />
        <div className="mt-8 text-center">
          <Button asChild size="lg" variant="outline"><Link to="/quickstart">See what's included<ArrowRight className="ml-2 h-4 w-4" /></Link></Button>
        </div>
      </div>
    </section>
  );
}
