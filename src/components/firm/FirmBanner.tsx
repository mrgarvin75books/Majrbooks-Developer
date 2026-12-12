import { Link } from "react-router-dom";
import { Building2, ArrowRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { useFirm } from "@/hooks/useFirm";

/**
 * Tells a staff member which firm workspace they're in and who the main
 * account is. Hidden for the main account itself and single-user accounts.
 */
export function FirmBanner({ showDashboardLink = true }: { showDashboardLink?: boolean }) {
  const { user } = useAuth();
  const { firm, isStaff, roleLabel } = useFirm();
  if (!firm || !isStaff) return null;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-primary/20 bg-primary/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10">
          <Building2 className="h-4 w-4 text-primary" />
        </div>
        <div className="text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{firm.name}</span>
            <Badge variant="secondary">{roleLabel}</Badge>
          </div>
          <p className="text-muted-foreground">
            You're working in the firm's shared books as {user?.email}
            {firm.ownerEmail ? <> · Main account: {firm.ownerEmail}</> : null}
          </p>
        </div>
      </div>
      {showDashboardLink && (
        <Button asChild size="sm" variant="outline">
          <Link to="/bookkeeping">
            Firm dashboard <ArrowRight className="ml-1 h-4 w-4" />
          </Link>
        </Button>
      )}
    </div>
  );
}
