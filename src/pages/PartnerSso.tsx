import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2, XCircle } from "lucide-react";
import logoImage from "@/assets/logo-majr-books-new.jpg";
import { isEmbedded } from "@/lib/embedSession";

/** Reads `{ error }` from an edge-function error response. */
async function functionError(error: unknown, fallback: string): Promise<string> {
  try {
    const body = await (error as { context?: Response }).context?.json();
    if (body?.error) return String(body.error);
  } catch {
    /* fall through */
  }
  return fallback;
}

/** True when this frame can keep a login (Safari can block storage in iframes). */
function storageWorks(): boolean {
  try {
    const k = "majrbooks.storage-check";
    localStorage.setItem(k, "1");
    localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

/**
 * Single sign-on landing page for MAJR Pro: `/sso?t=<signed token>`.
 * Exchanges the one-time token for an ordinary session of the person's own
 * MAJR Books login, replacing any older login remembered in this frame.
 */
const PartnerSso = () => {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React strict mode runs effects twice; the token is single use.
    started.current = true;

    const token = new URLSearchParams(window.location.search).get("t");
    // Keep the token out of history and referrers.
    window.history.replaceState(null, "", "/sso");

    (async () => {
      if (!token) {
        setError("This sign-in link is missing its token. Open MAJR Books again from MAJR Pro.");
        return;
      }
      if (!storageWorks()) {
        setError(
          "Your browser is blocking MAJR Books from keeping you signed in inside MAJR Pro. Open it in a new tab instead.",
        );
        return;
      }

      const { data, error: fnError } = await supabase.functions.invoke("partner-sso", { body: { token } });
      if (fnError || !data?.token_hash) {
        setError(await functionError(fnError, "We couldn't sign you in. Open MAJR Books again from MAJR Pro."));
        return;
      }

      // Drop whatever login this frame remembered before, then sign in as the right person.
      await supabase.auth.signOut({ scope: "local" });
      const { error: otpError } = await supabase.auth.verifyOtp({
        token_hash: data.token_hash,
        type: data.type ?? "magiclink",
      });
      if (otpError) {
        setError("We couldn't sign you in. Open MAJR Books again from MAJR Pro.");
        return;
      }
      navigate(data.redirect || "/dashboard", { replace: true });
    })();
  }, [navigate]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <img src={logoImage} alt="MAJR Books" className="h-12 mx-auto mb-2 object-contain" />
          <CardTitle>{error ? "Sign-in didn't work" : "Signing you in…"}</CardTitle>
          {error && <CardDescription>{error}</CardDescription>}
        </CardHeader>
        <CardContent className="flex flex-col items-center gap-3">
          {error ? (
            <>
              <XCircle className="h-8 w-8 text-destructive" />
              {isEmbedded() ? (
                <Button onClick={() => window.open(`${window.location.origin}/auth`, "_blank", "noopener")}>
                  Open MAJR Books in a new tab
                </Button>
              ) : (
                <Button onClick={() => navigate("/auth")}>Go to sign in</Button>
              )}
            </>
          ) : (
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default PartnerSso;
