import ClientRouteGuard from "@/components/ClientRouteGuard";
import { useAuth } from "@/contexts/AuthContext";
import PublicQuickstart from "@/pages/quickstart/PublicQuickstart";

/** /quickstart: the preview for visitors, the user's own Quickstart once signed in. */
export const QuickstartGate = () => {
  const { user, loading } = useAuth();
  return !loading && !user ? <PublicQuickstart /> : <ClientRouteGuard requireStaff />;
};
