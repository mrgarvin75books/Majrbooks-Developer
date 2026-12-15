/**
 * Pages MAJR Pro may open through /sso after sign-in ("View in MAJR Books"):
 * a client's profile, the dashboard or the firm dashboard. Anything else is
 * ignored and the person lands on the dashboard. Row-level security still
 * decides what they may see.
 */
const DEEP_LINK = /^\/(client\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|dashboard|bookkeeping)$/i;

export function safeDeepLink(value: string | null | undefined): string | null {
  return typeof value === "string" && DEEP_LINK.test(value) ? value : null;
}
