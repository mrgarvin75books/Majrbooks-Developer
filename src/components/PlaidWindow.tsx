import { useEffect, useRef } from "react";
import { usePlaidLink } from "react-plaid-link";

/** Opens Plaid's own window as soon as it is ready. The bank password is typed there and never reaches this app. */
export function PlaidWindow({ token, returning, onDone, onClose }: {
  token: string; returning: boolean; onDone: (publicToken: string | null) => void; onClose: (problem: string | null) => void;
}) {
  const opened = useRef(false);
  const { open, ready, error } = usePlaidLink({
    token,
    ...(returning ? { receivedRedirectUri: window.location.href } : {}),
    onSuccess: (publicToken) => onDone(publicToken || null),
    onExit: (err) => onClose(err ? err.display_message || "The connection wasn't finished. You can try again." : null),
  });
  useEffect(() => {
    if (ready && !opened.current) { opened.current = true; open(); }
  }, [ready, open]);
  const failed = useRef(onClose);
  failed.current = onClose;
  useEffect(() => {
    if (error) failed.current("The secure bank window couldn't be loaded. Turn off any ad blocker for this page and try again.");
  }, [error]);
  return null;
}
