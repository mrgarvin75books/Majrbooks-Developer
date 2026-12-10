import { supabase } from "@/integrations/supabase/client";

/**
 * Keeps MAJR Books in step with the account of the app that embeds it
 * (for example MAJR Pro showing MAJR Books in an iframe).
 *
 * Browsers give an embedded site its own, separate storage, so the login
 * MAJR Books remembers inside the iframe is not the one used on
 * majrbooks.com and can be an old or different account. Two ways to fix that:
 *
 * 1. Login hint (works with any parent):
 *      <iframe src="https://majrbooks.com/dashboard?login_hint=user@example.com">
 *    If the remembered session belongs to someone else, it is signed out and
 *    the login form opens with that email filled in.
 *
 * 2. Session handoff (parent uses the same Supabase project as MAJR Books):
 *    MAJR Books posts { type: "majrbooks:ready" } to the parent; the parent
 *    answers with
 *      { type: "majrbooks:session", access_token, refresh_token }
 *    and MAJR Books signs in as that user. Only accepted from origins listed
 *    in VITE_EMBED_PARENT_ORIGINS (comma-separated).
 *
 * After any sign-in change, MAJR Books posts
 *   { type: "majrbooks:signed-in", email } (email is null when signed out).
 */

const HINT_KEY = "majrbooks.embed.loginHint";

export const isEmbedded = (): boolean => {
  try {
    return window.self !== window.top;
  } catch {
    // Cross-origin access to window.top throws: that also means embedded.
    return true;
  }
};

const allowedParentOrigins = (): string[] =>
  (import.meta.env.VITE_EMBED_PARENT_ORIGINS ?? "")
    .split(",")
    .map((o: string) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

const normalizeEmail = (email: string | null | undefined) =>
  (email ?? "").trim().toLowerCase();

/** The email the embedding app says should be signed in, if it gave one. */
export const getLoginHint = (): string | null => {
  const fromUrl = new URLSearchParams(window.location.search).get("login_hint");
  if (fromUrl) {
    try {
      sessionStorage.setItem(HINT_KEY, fromUrl);
    } catch {
      /* storage may be blocked in iframes; the URL value still works */
    }
    return fromUrl;
  }
  try {
    return sessionStorage.getItem(HINT_KEY);
  } catch {
    return null;
  }
};

const postToParent = (message: Record<string, unknown>) => {
  if (!isEmbedded()) return;
  const origins = allowedParentOrigins();
  // Messages can carry an email, so send them only to known parents.
  for (const origin of origins) {
    try {
      window.parent.postMessage(message, origin);
    } catch {
      /* wrong origin: the browser drops it */
    }
  }
};

export const notifyParentSignedIn = (email: string | null) =>
  postToParent({ type: "majrbooks:signed-in", email });

/**
 * If the embedding app named a different account than the one remembered
 * here, sign out so the right person can log in. Returns true when it
 * signed out.
 */
export const enforceLoginHint = async (currentEmail: string | null | undefined): Promise<boolean> => {
  if (!isEmbedded()) return false;
  const hint = getLoginHint();
  if (!hint || !currentEmail) return false;
  if (normalizeEmail(hint) === normalizeEmail(currentEmail)) return false;
  await supabase.auth.signOut();
  return true;
};

/** Listen for a session handed over by the embedding app. Returns a cleanup. */
export const listenForParentSession = (): (() => void) => {
  if (!isEmbedded()) return () => {};
  const origins = allowedParentOrigins();
  if (origins.length === 0) return () => {};

  const onMessage = async (event: MessageEvent) => {
    if (!origins.includes(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.type !== "majrbooks:session") return;
    const { access_token, refresh_token } = data as { access_token?: unknown; refresh_token?: unknown };
    if (typeof access_token !== "string" || typeof refresh_token !== "string") return;

    const { data: current } = await supabase.auth.getSession();
    if (current.session?.access_token === access_token) return;

    const { error } = await supabase.auth.setSession({ access_token, refresh_token });
    if (error) {
      console.error("MAJR Books: the session sent by the embedding app was rejected:", error.message);
      postToParent({ type: "majrbooks:session-error", message: error.message });
    }
  };

  window.addEventListener("message", onMessage);
  postToParent({ type: "majrbooks:ready" });
  return () => window.removeEventListener("message", onMessage);
};
