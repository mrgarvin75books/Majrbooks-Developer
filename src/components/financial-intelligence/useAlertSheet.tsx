import { useSearchParams } from "react-router-dom";
import { usePortfolio } from "@/hooks/useFinancialIntelligence";
import { FindingSheet } from "./FindingSheet";

/** Opens alerts in a side panel; the address bar keeps which one (?alert=id), so it can be shared or reloaded. */
export function useAlertSheet() {
  const [params, setParams] = useSearchParams();
  const portfolio = usePortfolio();
  const id = params.get("alert");
  const change = (next: string | null) => setParams((p) => {
    const n = new URLSearchParams(p);
    if (next) n.set("alert", next); else n.delete("alert");
    return n;
  }, { replace: !next });
  const row = (b: string) => portfolio.data?.find((p) => p.business_id === b);
  const clientName = (b: string) => row(b)?.name;
  return {
    open: change, clientName, portfolio,
    sheet: <FindingSheet id={id} onClose={() => change(null)} role={(b) => row(b)?.role} clientName={clientName} />,
  };
}
