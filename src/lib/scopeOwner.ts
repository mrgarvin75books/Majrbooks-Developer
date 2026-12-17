import { supabase } from "@/integrations/supabase/client";

/**
 * Resolves which account's data a signed-in user should see: their own,
 * or — if they're an accepted team member — the firm's main account. Never
 * the whole platform, regardless of app_user_roles.role.
 *
 * Inside React components prefer `useAuth().firmId`, which is resolved once
 * at sign-in. This helper is for code outside the component tree.
 */
export const getScopeOwnerId = async (userId: string) => {
  const { data } = await supabase
    .from("team_members")
    .select("owner_id")
    .eq("user_id", userId)
    .eq("is_active", true)
    .neq("owner_id", userId)
    // A login can only work in one firm; the earliest membership wins
    // (maybeSingle() would error, and fall back to the user, if there were two).
    .order("created_at", { ascending: true })
    .limit(1);
  return data?.[0]?.owner_id || userId;
};

const firmBooksCache = new Map<string, Promise<string | null>>();

/**
 * The firm's own books (its default business). Ledger tables also hold every
 * bookkeeping client's books under the firm's user_id, so screens that show
 * the firm's own accounts or entries must filter by this business id, never
 * by user_id alone.
 */
export const getFirmBooksId = (userId: string): Promise<string | null> => {
  let pending = firmBooksCache.get(userId);
  if (!pending) {
    pending = Promise.resolve(supabase.rpc("current_business")).then(({ data, error }) => {
      if (error) {
        firmBooksCache.delete(userId);
        throw error;
      }
      return data?.[0]?.business_id ?? null;
    });
    firmBooksCache.set(userId, pending);
  }
  return pending;
};

/** Matches no row: used when the firm has no books yet. */
export const NO_BOOKS = "00000000-0000-0000-0000-000000000000";
