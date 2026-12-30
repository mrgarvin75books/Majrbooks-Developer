import { useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { ChatWidget } from "@/components/ChatWidget";
import { useMyBanks } from "@/hooks/useBankConnections";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  LayoutDashboard,
  FileText,
  FolderOpen,
  HelpCircle,
  Settings,
  LogOut,
  ChevronDown,
  Menu,
  X,
  Building2,
  Landmark,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const NAV_ITEMS = [
  { path: "/client-portal", label: "Home", icon: LayoutDashboard },
  { path: "/client-invoices", label: "My Invoices", icon: FileText },
  { path: "/client-documents", label: "Documents", icon: FolderOpen },
  { path: "/client-banks", label: "Bank connections", icon: Landmark },
  { path: "/client-support", label: "Support", icon: HelpCircle },
  { path: "/client-settings", label: "Settings", icon: Settings },
];

interface Props {
  children: React.ReactNode;
  /** Staff-only preview: shows sample client identity and disables navigation. */
  preview?: { clientName: string; clientEmail: string; onExit: () => void };
}

const ClientLayout = ({ children, preview }: Props) => {
  const { user, signOut } = useAuth();
  const realNavigate = useNavigate();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  // Appears once the firm has asked for a bank connection.
  const { data: banks } = useMyBanks(!preview);
  const navItems = NAV_ITEMS.filter((i) => i.path !== "/client-banks" || !!banks?.length);

  // In preview mode, client-only pages would redirect staff away, so links are inert.
  const navigate = (path: string) => {
    if (preview) {
      toast.info("Preview only — clients will be able to open this page.");
      return;
    }
    realNavigate(path);
  };
  const activePath = preview ? "/client-portal" : location.pathname;

  const displayName =
    preview?.clientName ||
    user?.user_metadata?.full_name ||
    user?.email?.split("@")[0] ||
    "Client";

  const initials = displayName
    .split(" ")
    .map((n: string) => n[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 flex flex-col">
      {preview && (
        <div className="bg-amber-100 dark:bg-amber-900/40 border-b border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-100">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>
              <strong>Preview:</strong> this is the homepage your clients see after accepting an invite. Sample data shown.
            </span>
            <Button size="sm" variant="outline" className="h-7 bg-white/70 dark:bg-transparent" onClick={preview.onExit}>
              Exit Preview
            </Button>
          </div>
        </div>
      )}
      {/* ── Top Navigation Bar ── */}
      <header className="sticky top-0 z-40 bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 shadow-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            {/* Logo */}
            <div
              className="flex items-center gap-2 cursor-pointer"
              onClick={() => navigate("/client-portal")}
            >
              <div className="bg-primary rounded-lg p-1.5">
                <Building2 className="h-5 w-5 text-white" />
              </div>
              <span className="font-bold text-lg text-gray-900 dark:text-white">
                Majr Books
              </span>
              <span className="hidden sm:inline-block text-xs font-medium px-2 py-0.5 bg-primary/10 text-primary rounded-full">
                Client Portal
              </span>
            </div>

            {/* Desktop Nav */}
            <nav className="hidden md:flex items-center gap-1">
              {navItems.map((item) => {
                const active = activePath === item.path;
                return (
                  <button
                    key={item.path}
                    onClick={() => navigate(item.path)}
                    className={cn(
                      "flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium transition-colors",
                      active
                        ? "bg-primary/10 text-primary"
                        : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 hover:text-gray-900 dark:hover:text-white"
                    )}
                  >
                    <item.icon className="h-4 w-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>

            {/* Right side */}
            <div className="flex items-center gap-2">
              {/* User menu */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="flex items-center gap-2 pl-2 pr-3 py-1.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
                    <div className="h-8 w-8 rounded-full bg-primary flex items-center justify-center text-white text-sm font-semibold">
                      {initials}
                    </div>
                    <span className="hidden sm:block text-sm font-medium text-gray-700 dark:text-gray-300 max-w-[120px] truncate">
                      {displayName}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 text-gray-400" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <div className="px-3 py-2 border-b border-border">
                    <p className="text-xs font-medium text-foreground truncate">{displayName}</p>
                    <p className="text-xs text-muted-foreground truncate">{preview?.clientEmail || user?.email}</p>
                  </div>
                  <DropdownMenuItem onClick={() => navigate("/client-settings")}>
                    <Settings className="h-4 w-4 mr-2" />
                    Settings
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={preview ? preview.onExit : signOut}
                    className="text-red-600 dark:text-red-400 focus:text-red-600"
                  >
                    <LogOut className="h-4 w-4 mr-2" />
                    {preview ? "Exit Preview" : "Sign Out"}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* Mobile menu toggle */}
              <button
                className="md:hidden p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800"
                onClick={() => setMobileOpen(!mobileOpen)}
              >
                {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
              </button>
            </div>
          </div>
        </div>

        {/* Mobile Nav */}
        {mobileOpen && (
          <div className="md:hidden border-t border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3 space-y-1">
            {navItems.map((item) => {
              const active = activePath === item.path;
              return (
                <button
                  key={item.path}
                  onClick={() => { navigate(item.path); setMobileOpen(false); }}
                  className={cn(
                    "w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors",
                    active
                      ? "bg-primary/10 text-primary"
                      : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
                  )}
                >
                  <item.icon className="h-4 w-4" />
                  {item.label}
                </button>
              );
            })}
          </div>
        )}
      </header>

      {/* ── Page Content ── */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {children}
      </main>

      {/* ── Footer ── */}
      <footer className="border-t border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 flex flex-col sm:flex-row items-center justify-between gap-2">
          <p className="text-xs text-gray-500 dark:text-gray-400">
            © 2026 Majr Books · Client Portal
          </p>
          <div className="flex items-center gap-4 text-xs text-gray-500 dark:text-gray-400">
            <a href="mailto:support@prm3tax.com" className="hover:text-primary transition-colors">
              support@prm3tax.com
            </a>
            <a href="tel:888-575-4776" className="hover:text-primary transition-colors">
              888-575-4776
            </a>
          </div>
        </div>
      </footer>
      {!preview && <ChatWidget />}
    </div>
  );
};

export default ClientLayout;
