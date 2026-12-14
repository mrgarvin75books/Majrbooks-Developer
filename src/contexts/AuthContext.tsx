import { createContext, useContext, useEffect, useRef, useState } from "react";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { useNavigate } from "react-router-dom";
import { BillingCycle, isPaidTier, PaidTier, SubscriptionTier } from "@/lib/subscriptionTiers";
import { requestCancellation } from "@/lib/cpacharge";

type AppRole = 'admin' | 'user' | 'client';

/** The firm a signed-in user works in (see my_firm() in the database). */
export interface FirmInfo {
  /** The firm's main account user id. Every firm-owned row has user_id = this. */
  id: string;
  name: string;
  /** Email of the firm's main account (e.g. support@prm3tax.com). */
  ownerEmail: string | null;
  /** owner = the main account itself; otherwise the staff member's firm role. */
  role: 'owner' | 'admin' | 'accountant' | 'employee';
  isOwner: boolean;
}

interface AuthContextType {
  user: User | null;
  session: Session | null;
  role: AppRole | null;
  subscriptionTier: SubscriptionTier | null;
  subscribed: boolean;
  subscriptionEnd: string | null;
  isTrial: boolean;
  /** monthly or yearly, for a paid plan. */
  billingCycle: BillingCycle | null;
  /** Cancellation was processed; access continues until subscriptionEnd. */
  isCanceled: boolean;
  /** The paid plan that lapsed, if any, so it can be renewed in one click. */
  expiredTier: PaidTier | null;
  expiredBillingCycle: BillingCycle | null;
  trialDaysRemaining: number | null;
  canCancel: boolean;
  signIn: (email: string, password: string) => Promise<{ error: any }>;
  signUp: (email: string, password: string, fullName: string, businessName: string) => Promise<{ error: any; needsEmailConfirmation: boolean; alreadyRegistered: boolean }>;
  signOut: () => Promise<void>;
  isPasswordRecovery: boolean;
  updatePassword: (newPassword: string) => Promise<{ error: any }>;
  checkSubscription: () => Promise<void>;
  /** Asks the firm to cancel the plan at the end of the paid period. */
  cancelSubscription: () => Promise<void>;
  loading: boolean;
  /** Platform administrator (MAJR Books staff). */
  isAdmin: boolean;
  /** Invited client portal user. */
  isClient: boolean;
  /**
   * Invited team member (accountant/employee) working inside another
   * account owner's books. Covered by that owner's subscription.
   */
  isStaff: boolean;
  /** Account owner: a self-signed-up firm/business that pays for its own plan. */
  isOwner: boolean;
  /** The firm this user works in. Null while signed out or loading. */
  firm: FirmInfo | null;
  /**
   * The id that owns the firm's data (clients, transactions, invoices, ...):
   * the firm's main account for staff, the user's own id for everyone else.
   * Use this instead of user.id for every query on firm-owned tables.
   */
  firmId: string | null;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [isTeamMember, setIsTeamMember] = useState(false);
  const [firm, setFirm] = useState<FirmInfo | null>(null);
  const [roleLoading, setRoleLoading] = useState(true);
  const roleUserIdRef = useRef<string | null>(null);
  const [subscriptionTier, setSubscriptionTier] = useState<SubscriptionTier | null>(null);
  const [subscribed, setSubscribed] = useState(false);
  const [subscriptionEnd, setSubscriptionEnd] = useState<string | null>(null);
  const [isTrial, setIsTrial] = useState(false);
  const [billingCycle, setBillingCycle] = useState<BillingCycle | null>(null);
  const [isCanceled, setIsCanceled] = useState(false);
  const [expiredTier, setExpiredTier] = useState<PaidTier | null>(null);
  const [expiredBillingCycle, setExpiredBillingCycle] = useState<BillingCycle | null>(null);
  const [trialDaysRemaining, setTrialDaysRemaining] = useState<number | null>(null);
  const [canCancel, setCanCancel] = useState(false);
  const [loading, setLoading] = useState(true);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);
  const navigate = useNavigate();

  const fetchUserRole = async (userId: string) => {
    // Only block the UI on the first load for this user. Later refreshes
    // (e.g. TOKEN_REFRESHED events) update in the background so pages are
    // never unmounted by the route guard's loading spinner.
    const firstLoad = roleUserIdRef.current !== userId;
    if (firstLoad) setRoleLoading(true);
    try {
      // A staff member whose firm added their (verified) email is linked to
      // that firm here, so signing in never starts an empty workspace.
      if (firstLoad) {
        const { error: claimError } = await supabase.rpc('claim_team_membership');
        if (claimError && !isMissingFunction(claimError)) {
          console.error('Could not link team membership:', claimError);
        }
      }

      const [{ data: roleRows, error }, { data: membership }, resolvedFirm] = await Promise.all([
        supabase.from('app_user_roles').select('role').eq('user_id', userId),
        supabase
          .from('team_members')
          .select('id')
          .eq('user_id', userId)
          .eq('is_active', true)
          .neq('owner_id', userId)
          .limit(1),
        resolveFirm(userId),
      ]);

      // A user can hold more than one row; the most privileged wins.
      const roles = new Set((!error && roleRows ? roleRows : []).map((r) => r.role as AppRole));
      const userRole: AppRole = roles.has('admin') ? 'admin' : roles.has('client') ? 'client' : 'user';
      setRole(userRole);
      setIsTeamMember(!!membership && membership.length > 0);
      setFirm(userRole === 'client' ? null : resolvedFirm);
      roleUserIdRef.current = userId;
    } finally {
      setRoleLoading(false);
    }
  };

  const checkSubscription = async () => {
    if (!session) return;
    
    try {
      const { data, error } = await supabase.functions.invoke('check-subscription');
      
      if (error) {
        console.error('Error checking subscription:', error);
        return;
      }
      
      // Admin users get full access from the backend
      if (data.is_admin) {
        setSubscribed(true);
        setSubscriptionTier('enterprise');
        setIsTrial(false);
        setBillingCycle(null);
        setIsCanceled(false);
        setExpiredTier(null);
        setExpiredBillingCycle(null);
        setTrialDaysRemaining(null);
        setSubscriptionEnd(null);
        setCanCancel(false);
        return;
      }
      
      setSubscribed(data.subscribed || false);
      setIsTrial(data.is_trial || false);
      setCanCancel(data.can_cancel || false);
      setBillingCycle(data.billing_cycle ?? null);
      setIsCanceled(data.is_canceled || false);
      setExpiredTier(isPaidTier(data.expired_tier) ? data.expired_tier : null);
      setExpiredBillingCycle(data.expired_billing_cycle ?? null);
      
      if (data.is_trial) {
        // During free trial, give full access (trial tier has all features)
        setSubscriptionTier('trial');
        
        const trialEndDate = data.trial_ends_at || data.subscription_end;
        setSubscriptionEnd(trialEndDate || null);
        
        // Calculate days remaining
        if (trialEndDate) {
          const endDate = new Date(trialEndDate);
          const now = new Date();
          const daysRemaining = Math.ceil((endDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
          setTrialDaysRemaining(Math.max(0, daysRemaining));
        }
      } else if (data.subscribed && isPaidTier(data.tier)) {
        // Active paid subscription - features based on their chosen plan
        setSubscriptionTier(data.tier);
        setSubscriptionEnd(data.subscription_end || null);
        setTrialDaysRemaining(null);
      } else {
        // No active subscription and trial expired - no tier access
        setSubscriptionTier(null);
        setSubscriptionEnd(null);
        setTrialDaysRemaining(null);
      }
    } catch (err) {
      console.error('Failed to check subscription:', err);
    }
  };

  const cancelSubscription = async () => {
    await requestCancellation();
  };

  // The server derives the recipient from the account itself; for signups
  // without a session yet, it verifies the new account by id.
  const sendLoginNotification = async (eventType: 'login' | 'signup', userId?: string) => {
    try {
      await supabase.functions.invoke('send-login-notification', {
        body: {
          eventType,
          userId,
          userAgent: navigator.userAgent,
        }
      });
    } catch (err) {
      console.error('Failed to send login notification:', err);
    }
  };

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, session) => {
        if (event === 'PASSWORD_RECOVERY') {
          setIsPasswordRecovery(true);
        }

        setSession(session);
        setUser(session?.user ?? null);
        setLoading(false);

        if (session?.user) {
          setTimeout(() => {
            fetchUserRole(session.user.id);
          }, 0);
        } else {
          setRole(null);
          setIsTeamMember(false);
          setFirm(null);
          setRoleLoading(false);
          roleUserIdRef.current = null;
          setSubscribed(false);
          setSubscriptionTier(null);
          setSubscriptionEnd(null);
          setIsTrial(false);
          setTrialDaysRemaining(null);
        }
      }
    );

    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      setLoading(false);
      
      if (session?.user) {
        fetchUserRole(session.user.id);
      } else {
        setRoleLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  // Check subscription when session changes
  useEffect(() => {
    if (session) {
      checkSubscription();
    }
  }, [session]);

  // Periodic subscription check every 60 seconds
  useEffect(() => {
    if (!session) return;
    
    const interval = setInterval(() => {
      checkSubscription();
    }, 60000);
    
    return () => clearInterval(interval);
  }, [session]);

  const signIn = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    
    if (!error && data.user) {
      // Send login notification
      sendLoginNotification('login');
    }
    
    return { error };
  };

  const signUp = async (email: string, password: string, fullName: string, businessName: string) => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: `${window.location.origin}/dashboard`,
        data: {
          full_name: fullName,
          business_name: businessName,
        },
      },
    });

    if (error) {
      return { error, needsEmailConfirmation: false, alreadyRegistered: false };
    }

    // Supabase returns a 200 with an obfuscated user (empty identities) instead of an
    // error when the email is already registered, to avoid leaking which emails exist.
    const alreadyRegistered = !!data.user && (data.user.identities?.length ?? 0) === 0;
    if (alreadyRegistered) {
      return { error: null, needsEmailConfirmation: false, alreadyRegistered: true };
    }

    if (data.user) {
      // The 14-day trial is granted by the database signup trigger.
      sendLoginNotification('signup', data.user.id);
    }

    // If email confirmation is required, signUp succeeds but returns no session —
    // the caller needs to know so it doesn't treat this as an authenticated signup.
    return { error: null, needsEmailConfirmation: !data.session, alreadyRegistered: false };
  };

  const updatePassword = async (newPassword: string) => {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (!error) {
      setIsPasswordRecovery(false);
      // "Password changed" security email. The server sends it to the account's
      // own address only; failures must never block the password change.
      supabase.functions.invoke('send-password-changed').catch((err) => {
        console.error('Failed to send password changed email:', err);
      });
    }
    return { error };
  };

  const signOut = async () => {
    await supabase.auth.signOut();
    setRole(null);
    setIsTeamMember(false);
    setFirm(null);
    roleUserIdRef.current = null;
    setSubscribed(false);
    setSubscriptionTier(null);
    setSubscriptionEnd(null);
    setIsTrial(false);
    setBillingCycle(null);
    setIsCanceled(false);
    setExpiredTier(null);
    setExpiredBillingCycle(null);
    setTrialDaysRemaining(null);
    setCanCancel(false);
    navigate("/");
  };

  return (
    <AuthContext.Provider value={{ 
      user, 
      session, 
      role,
      subscriptionTier,
      subscribed,
      subscriptionEnd,
      isTrial,
      billingCycle,
      isCanceled,
      expiredTier,
      expiredBillingCycle,
      trialDaysRemaining,
      canCancel,
      signIn,
      signUp,
      signOut,
      isPasswordRecovery,
      updatePassword,
      checkSubscription,
      cancelSubscription,
      // Not "loaded" until the role is known, so route guards never act on a null role.
      loading: loading || (!!user && roleLoading),
      isAdmin: role === 'admin',
      isClient: role === 'client',
      isStaff: role === 'user' && isTeamMember,
      isOwner: role === 'user' && !isTeamMember,
      firm,
      firmId: user ? (firm?.id ?? user.id) : null,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

/** PostgREST error for an RPC the database doesn't have yet (migration not applied). */
const isMissingFunction = (error: { code?: string; message?: string } | null) =>
  !!error && (error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(error.message ?? ''));

/**
 * Which firm the user works in. Uses my_firm() from the firm-workspace
 * migration; falls back to the team_members row if that isn't installed yet.
 */
async function resolveFirm(userId: string): Promise<FirmInfo> {
  const { data, error } = await supabase.rpc('my_firm');
  const row = (Array.isArray(data) ? data[0] : null) as
    | { firm_owner_id: string; firm_name: string | null; owner_email: string | null; my_role: string | null; is_owner: boolean }
    | null;
  if (!error && row?.firm_owner_id) {
    const role = (['owner', 'admin', 'accountant', 'employee'].includes(row.my_role ?? '') ? row.my_role : 'employee') as FirmInfo['role'];
    return {
      id: row.firm_owner_id,
      name: row.firm_name || 'MAJR Books',
      ownerEmail: row.owner_email,
      role: row.is_owner ? 'owner' : role,
      isOwner: !!row.is_owner,
    };
  }
  if (error && !isMissingFunction(error)) console.error('Could not load firm:', error);

  const { data: member } = await supabase
    .from('team_members')
    .select('owner_id, role')
    .eq('user_id', userId)
    .eq('is_active', true)
    .neq('owner_id', userId)
    .order('created_at', { ascending: true })
    .limit(1);
  const m = member?.[0];
  if (m) {
    return { id: m.owner_id, name: 'Your firm', ownerEmail: null, role: m.role as FirmInfo['role'], isOwner: false };
  }
  return { id: userId, name: 'Your firm', ownerEmail: null, role: 'owner', isOwner: true };
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
};
