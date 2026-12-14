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
