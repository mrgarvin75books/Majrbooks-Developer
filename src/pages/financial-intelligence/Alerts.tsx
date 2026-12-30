import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/contexts/AuthContext";
import { FINDING_LIMIT, useAssignees, useFindings } from "@/hooks/useFinancialIntelligence";
import { FiShell } from "@/components/financial-intelligence/FiShell";
import { FindingsList } from "@/components/financial-intelligence/FindingsList";
import { useAlertSheet } from "@/components/financial-intelligence/useAlertSheet";
import { CATEGORIES, CATEGORY_LABEL, SEVERITIES, SEVERITY_LABEL, STATUSES, STATUS_LABEL } from "@/lib/financialIntelligence";

const ALL = "all";

function Filter({ label, value, onChange, options, width = "w-[170px]" }: {
  label: string; value: string; onChange: (v: string) => void; options: [string, string][]; width?: string;
}) {
  return (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className={`${width} bg-card`} aria-label={label}><SelectValue /></SelectTrigger>
        <SelectContent>{options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  );
}

/** Alerts and recommendations across every client the person can open. */
const Alerts = () => {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const alerts = useAlertSheet();
  const get = (k: string, d: string) => params.get(k) ?? d;
  const set = (k: string, d: string) => (v: string) => setParams((p) => {
    const n = new URLSearchParams(p);
    if (v === d || v === "") n.delete(k); else n.set(k, v);
    return n;
  }, { replace: true });
  const [sort, setSort] = useState("risk");
  const client = get("client", ALL), status = get("status", "open"), category = get("category", ALL), severity = get("risk", ALL), mine = get("assigned", ALL);
  const from = get("from", ""), to = get("to", "");
  const value = (v: string) => (v === ALL ? null : v);
  const q = useFindings({
    businessId: value(client), status: value(status), category: value(category), severity: value(severity),
    from: from || null, to: to || null, assignedTo: mine === "me" ? user?.id ?? null : null,
  });
  const rows = useMemo(() => {
    const list = [...(q.data ?? [])];
    return sort === "risk" ? list.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.first_detected_at.localeCompare(a.first_detected_at))
      : list.sort((a, b) => b.first_detected_at.localeCompare(a.first_detected_at));
  }, [q.data, sort]);
  // Any books of the firm list the same owner, admins and accountants.
  const people = useAssignees(value(client) ?? alerts.portfolio.data?.[0]?.business_id ?? null);
  const filtered = client !== ALL || status !== "open" || category !== ALL || severity !== ALL || mine !== ALL || !!from || !!to;

  return (
    <FiShell title="Alerts and recommendations" showPicker={false}
      description="Issues found in the books, for your team to review. They are indicators to look into, not conclusions, and clients can't see them."
      error={q.error ?? alerts.portfolio.error}
      filters={<>
        <Filter label="Client" width="w-[220px]" value={client} onChange={set("client", ALL)}
          options={[[ALL, "All clients"], ...(alerts.portfolio.data ?? []).map((p): [string, string] => [p.business_id, p.kind === "firm" ? `${p.name} (firm)` : p.name])]} />
        <Filter label="Status" value={status} onChange={set("status", "open")} options={[["open", "All open"], ...STATUSES.map((s): [string, string] => [s, STATUS_LABEL[s]]), [ALL, "Open and closed"]]} />
        <Filter label="Risk level" width="w-[140px]" value={severity} onChange={set("risk", ALL)} options={[[ALL, "Any"], ...SEVERITIES.map((s): [string, string] => [s, SEVERITY_LABEL[s]])]} />
        <Filter label="Category" value={category} onChange={set("category", ALL)} options={[[ALL, "Any"], ...CATEGORIES.map((c): [string, string] => [c, CATEGORY_LABEL[c]])]} />
        <Filter label="Assigned" width="w-[140px]" value={mine} onChange={set("assigned", ALL)} options={[[ALL, "Anyone"], ["me", "Me"]]} />
        <div className="space-y-1"><Label htmlFor="fi-det-from" className="text-xs">Detected from</Label>
          <Input id="fi-det-from" type="date" className="w-[150px] bg-card" value={from} max={to || undefined} onChange={(e) => set("from", "")(e.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="fi-det-to" className="text-xs">To</Label>
          <Input id="fi-det-to" type="date" className="w-[150px] bg-card" value={to} min={from || undefined} onChange={(e) => set("to", "")(e.target.value)} /></div>
        <Filter label="Sort by" width="w-[150px]" value={sort} onChange={setSort} options={[["risk", "Highest risk"], ["date", "Newest"]]} />
        {filtered && <Button variant="ghost" onClick={() => setParams({}, { replace: true })}>Clear filters</Button>}
      </>}>
      <Card>
        <FindingsList findings={rows} loading={q.isLoading} onOpen={alerts.open} clientName={alerts.clientName}
          assigneeName={(id) => people.data?.find((p) => p.user_id === id)?.name}
          empty={filtered ? "No alerts match these filters." : "No open alerts. Run the analysis from the Overview to look for new ones."} />
      </Card>
      {rows.length > 0 && <p className="text-sm text-muted-foreground">{rows.length === FINDING_LIMIT ? `Showing the ${FINDING_LIMIT} most recent. Use the filters to narrow the list.` : `${rows.length} alert${rows.length === 1 ? "" : "s"}`}</p>}
      {alerts.sheet}
    </FiShell>
  );
};

export default Alerts;
