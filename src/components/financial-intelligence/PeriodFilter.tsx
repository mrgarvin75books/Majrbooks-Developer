import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { todayIso } from "@/lib/dateRanges";
import { GROUPING_LABEL, addMonths, endOfMonth, firstOfMonth, monthLabel, lastMonths, withinBooks, type Grouping, type Overview } from "@/lib/financialIntelligence";

/**
 * Whole-month periods ending with the last month that is complete in the
 * books, so an unfinished month never looks like a drop.
 */
export function useFiPeriod(overview: Overview | null | undefined, initial = "12") {
  const [preset, setPreset] = useState(initial);
  const [custom, setCustom] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const last = overview ? overview.window.eval_month ?? addMonths(firstOfMonth(todayIso()), -1) : null;
  const first = overview?.window.first_month ?? null;
  const asked = useMemo(() => {
    if (!last) return null;
    if (preset !== "custom") return lastMonths(last, Number(preset));
    if (!/^\d{4}-\d{2}$/.test(custom.from) || !/^\d{4}-\d{2}$/.test(custom.to) || custom.from > custom.to) return null;
    return { from: `${custom.from}-01`, to: endOfMonth(`${custom.to}-01`) };
  }, [last, preset, custom]);
  const range = useMemo(() => (asked ? withinBooks(asked, first) : null), [asked, first]);
  const months = range ? (Number(range.to.slice(0, 4)) - Number(range.from.slice(0, 4))) * 12 + Number(range.to.slice(5, 7)) - Number(range.from.slice(5, 7)) + 1 : 0;
  const choose = (v: string) => {
    if (v === "custom" && last && !custom.from) setCustom({ from: addMonths(last, -11).slice(0, 7), to: last.slice(0, 7) });
    setPreset(v);
  };
  return { preset, choose, custom, setCustom, range: months <= 60 ? range : null, months, tooLong: months > 60, beforeBooks: !!asked && !range, startsLate: !!asked && !!range && range.from !== asked.from ? range.from : null };
}

export function PeriodFilter({ period, grouping, setGrouping }: {
  period: ReturnType<typeof useFiPeriod>; grouping?: Grouping; setGrouping?: (g: Grouping) => void;
}) {
  return (
    <>
      <div className="space-y-1">
        <Label className="text-xs">Period</Label>
        <Select value={period.preset} onValueChange={period.choose}>
          <SelectTrigger className="w-[190px] bg-card" aria-label="Period"><SelectValue /></SelectTrigger>
          <SelectContent>
            {["3", "6", "12", "24"].map((n) => <SelectItem key={n} value={n}>Last {n} full months</SelectItem>)}
            <SelectItem value="custom">Custom months</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {period.preset === "custom" && (["from", "to"] as const).map((k) => (
        <div key={k} className="space-y-1">
          <Label htmlFor={`fi-${k}`} className="text-xs">{k === "from" ? "From" : "To"}</Label>
          <Input id={`fi-${k}`} type="month" className="w-[170px] bg-card" value={period.custom[k]}
            onChange={(e) => period.setCustom({ ...period.custom, [k]: e.target.value })} />
        </div>
      ))}
      {grouping && setGrouping && (
        <div className="space-y-1">
          <Label className="text-xs">Show by</Label>
          <Select value={grouping} onValueChange={(v) => setGrouping(v as Grouping)}>
            <SelectTrigger className="w-[130px] bg-card" aria-label="Show by"><SelectValue /></SelectTrigger>
            <SelectContent>{(Object.keys(GROUPING_LABEL) as Grouping[]).map((g) => <SelectItem key={g} value={g}>{GROUPING_LABEL[g]}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      )}
      {period.startsLate && <p className="pb-2 text-sm text-muted-foreground">The books begin in {monthLabel(period.startsLate, true)}.</p>}
      {period.preset === "custom" && !period.range && (
        <p className="pb-2 text-sm text-destructive">{period.beforeBooks ? "The books don't have anything for these months." : period.tooLong ? "Choose five years or less." : "Choose a start month before the end month."}</p>
      )}
    </>
  );
}
