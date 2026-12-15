import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { EmailOtpType } from "@supabase/supabase-js";
import { FunctionsHttpError } from "@supabase/supabase-js";
import { Loader2, AlertTriangle, ExternalLink } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { isEmbedded } from "@/lib/safeStorage";
import { safeDeepLink } from "@/lib/partnerDeepLink";
import logoImage from "@/assets/logo-majr-books-new.jpg";

/**
 * /sso: automatic sign-in for staff arriving from MAJR Pro.
 *
 * Two ways in, both handled by the partner-sso edge function:
 *  A. MAJR Pro opens https://majrbooks.com/sso#t=<short-lived, single-use pass>
 *     (or, embedded, sends the pass by postMessage as "majr-pro:sso-token").
 *  B. Embedded at https://majrbooks.com/sso with nothing in the URL, MAJR Pro's
 *     page answers our "majr-books:sso-ready" with the user's current MAJR Pro
 *     login ("majr-pro:session", access_token). It travels by postMessage
 *     only, from an allowed MAJR Pro origin, and is never stored here.
 * The function answers with a one-time sign-in token; this page completes a
 * normal Supabase sign-in with verifyOtp and goes to the dashboard, or to the
 * page named by `to` (e.g. #to=/client/<id> for "View in MAJR Books").
 * Email/password sign-in is unaffected.
 */

// MAJR Pro web origins allowed to talk to this page by postMessage
// (comma-separated). Public configuration, not a secret.
// majrpro.com redirects to www (308), so the embedding page is always www.
// http://localhost:3002 is MAJR Pro's local dev server, allowed TEMPORARILY for
// their pre-production check (2026-12-11). Remove it at go-live, together with
// the same entry in vercel.json.
const DEFAULT_PARTNER_ORIGINS = "https://www.majrpro.com,http://localhost:3002";
const PARTNER_ORIGINS = String(import.meta.env.VITE_PARTNER_ORIGINS || DEFAULT_PARTNER_ORIGINS)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const TOKEN_WAIT_MS = 15_000;

type ErrorCode =
  | "expired_token"
  | "token_already_used"
  | "invalid_token"
  | "integration_disabled"
  | "not_authorized"
  | "integration_not_configured"
  | "missing_token"
  | "unknown";

const MESSAGES: Record<ErrorCode, { title: string; body: string }> = {
  expired_token: {
    title: "This sign-in link has expired",
    body: "For security, sign-ins from MAJR Pro only work for a short time. Close Bookkeeping and open it again from MAJR Pro. If it keeps happening, sign out of MAJR Pro and back in.",
  },
  token_already_used: {
    title: "This sign-in link was already used",
    body: "Each link from MAJR Pro works once. Close Bookkeeping and open it again from MAJR Pro.",
  },
  invalid_token: {
    title: "We couldn't verify this sign-in link",
    body: "Close Bookkeeping and open it again from MAJR Pro. If it keeps happening, contact support.",
  },
  integration_disabled: {
    title: "Your firm's MAJR Books connection is turned off",
    body: "Automatic sign-in from MAJR Pro isn't available for your firm right now. Contact your MAJR Books administrator.",
  },
  not_authorized: {
    title: "Your MAJR Pro login isn't linked to a MAJR Books user",
    body: "Ask your firm owner to invite you to MAJR Books using the same email address you use in MAJR Pro.",
  },
  integration_not_configured: {
    title: "The MAJR Pro connection isn't set up yet",
    body: "Please sign in with your email and password for now.",
  },
  missing_token: {
    title: "No sign-in information was received",
    body: "Open Bookkeeping from MAJR Pro to sign in automatically, or sign in with your email and password.",
  },
  unknown: {
    title: "We couldn't sign you in automatically",
    body: "Please try again from MAJR Pro, or sign in with your email and password.",
  },
};

function knownCode(code: unknown): ErrorCode {
  return typeof code === "string" && code in MESSAGES ? (code as ErrorCode) : "unknown";
}

/**
 * Token (and optional `to` page) from the URL, removed from the address bar
 * and history at once.
 * Preferred: the fragment (#t=...&to=...), which browsers never send to a
 * server or put in Referer. Also accepted: the query (?t=...), as MAJR Pro's
 * first draft proposed; it is single-use and expires in seconds, so a copy
 * left in an access log can't be replayed.
 */
function takeParamsFromUrl(): { token: string | null; to: string | null } {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(window.location.search);
  const token = hash.get("t") ?? query.get("t");
  const to = safeDeepLink(hash.get("to") ?? query.get("to"));
  if (window.location.hash || window.location.search) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  return { token, to };
}

function postToParent(message: Record<string, unknown>) {
  for (const origin of PARTNER_ORIGINS) {
    try {
      window.parent.postMessage(message, origin); // delivered only if the parent has this origin
    } catch {
      /* ignore */
    }
  }
}

type Credential = { token: string } | { pro_access_token: string };

/** Embedded without a fragment token: ask MAJR Pro by postMessage for a pass (A) or its login (B). */
function requestCredentialFromParent(): Promise<Credential | null> {
  if (!isEmbedded() || PARTNER_ORIGINS.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => finish(null), TOKEN_WAIT_MS);
    function onMessage(event: MessageEvent) {
      if (event.source !== window.parent || !PARTNER_ORIGINS.includes(event.origin)) return;
      const data = event.data as { type?: unknown; token?: unknown; access_token?: unknown } | null;
      if (data?.type === "majr-pro:sso-token" && typeof data.token === "string") finish({ token: data.token });
      if (data?.type === "majr-pro:session" && typeof data.access_token === "string") {
        finish({ pro_access_token: data.access_token });
      }
    }
    function finish(credential: Credential | null) {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(credential);
    }
    window.addEventListener("message", onMessage);
    postToParent({ type: "majr-books:sso-ready" });
  });
}

const PartnerSso = () => {
  const navigate = useNavigate();
  const [error, setError] = useState<ErrorCode | null>(null);
  const started = useRef(false); // a token works once: never run twice (React StrictMode)
  const viaSession = useRef(false); // signed in with the MAJR Pro login (Option B)
  const embedded = isEmbedded();

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    (async () => {
      try {
        const { token: urlToken, to: deepLink } = takeParamsFromUrl();
        const credential: Credential | null = urlToken ? { token: urlToken } : await requestCredentialFromParent();
        if (!credential) {
          // "View in MAJR Books" opened where the person is already signed in.
          const { data: current } = await supabase.auth.getSession();
          if (deepLink && current.session) {
            navigate(deepLink, { replace: true });
            return;
          }
          setError("missing_token");
          return;
        }
        viaSession.current = "pro_access_token" in credential;

        const { data, error: fnError } = await supabase.functions.invoke("partner-sso", { body: credential });
        if (fnError) {
          let code: unknown = "unknown";
          if (fnError instanceof FunctionsHttpError) {
            code = await fnError.context.json().then((b: { error?: unknown }) => b?.error).catch(() => "unknown");
          }
          setError(knownCode(code));
          return;
        }
        if (!data?.token_hash) {
          setError("unknown");
          return;
        }

        // Replace any session already open in this browser context with the MAJR Pro user's.
        // scope "local": only this browser, never the user's other devices.
        const { data: current } = await supabase.auth.getSession();
        if (current.session) await supabase.auth.signOut({ scope: "local" });

        const { data: verified, error: otpError } = await supabase.auth.verifyOtp({
          token_hash: data.token_hash,
          type: (data.type ?? "magiclink") as EmailOtpType,
        });
        if (otpError || !verified.session) {
          setError("expired_token");
          return;
        }

        const target =
          deepLink ??
          (typeof data.redirect_to === "string" && data.redirect_to.startsWith("/") && !data.redirect_to.startsWith("//")
            ? data.redirect_to
            : "/dashboard");
        postToParent({ type: "majr-books:signed-in" });
        navigate(target, { replace: true });
      } catch {
        setError("unknown");
      }
    })();
  }, [navigate]);

  const openInNewTab = () => {
    if (embedded && PARTNER_ORIGINS.length > 0 && !viaSession.current) {
      // MAJR Pro mints a NEW single-use token and opens MAJR Books top-level.
      postToParent({ type: "majr-books:open-new-tab" });
    } else {
      window.open("/auth", "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-primary/5 via-background to-secondary/5 p-4">
      <Card className="w-full max-w-md shadow-xl border-primary/10">
        <CardHeader className="space-y-3 text-center">
          <div className="flex items-center justify-center mb-2">
            <img src={logoImage} alt="MAJR Books Logo" className="h-20 w-auto object-contain" />
          </div>
          {error ? (
            <>
              <div className="flex justify-center">
                <AlertTriangle className="h-8 w-8 text-amber-500" />
              </div>
              <CardTitle className="text-xl">{MESSAGES[error].title}</CardTitle>
              <CardDescription className="text-base">{MESSAGES[error].body}</CardDescription>
            </>
          ) : (
            <>
              <CardTitle className="text-xl">Signing you in…</CardTitle>
              <CardDescription className="text-base">Connecting from MAJR Pro</CardDescription>
            </>
          )}
        </CardHeader>
        <CardContent>
          {error ? (
            <div className="flex flex-col gap-3">
              <Button asChild>
                <Link to="/auth">Sign in with email instead</Link>
              </Button>
              {embedded && (
                <Button variant="outline" onClick={openInNewTab}>
                  <ExternalLink className="mr-2 h-4 w-4" />
                  Open MAJR Books in a new tab
                </Button>
              )}
            </div>
          ) : (
            <div className="flex justify-center py-4">
              <Loader2 className="h-8 w-8 animate-spin text-primary" />
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default PartnerSso;
