import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatMoney, formatMoneyCompact } from "@/lib/money";
import type { PeriodRow } from "@/lib/financialIntelligence";

const axis = { fontSize: 12, fill: "hsl(var(--muted-foreground))" };
const tip = {
  contentStyle: { background: "hsl(var(--popover))", border: "1px solid hsl(var(--border))", borderRadius: 8, fontSize: 13 },
  labelStyle: { color: "hsl(var(--popover-foreground))", fontWeight: 600 },
  itemStyle: { color: "hsl(var(--popover-foreground))" },
  formatter: (v: number | string) => formatMoney(Math.round(Number(v) * 100)),
};
const tick = (v: number) => formatMoneyCompact(Math.round(v * 100));
const legendText = (v: string) => <span style={{ color: "hsl(var(--foreground))", fontSize: 13 }}>{v}</span>;

/** Two amounts side by side per period: money in (green) and money out (blue). */
export function InOutChart({ rows, inKey, outKey, inLabel, outLabel }: {
  rows: PeriodRow[]; inKey: "revenue" | "cashIn"; outKey: "expenses" | "cashOut"; inLabel: string; outLabel: string;
}) {
  const data = rows.map((r) => ({ name: r.label, [inLabel]: r[inKey] / 100, [outLabel]: r[outKey] / 100 }));
  return (
    <div className="h-64" role="img" aria-label={`${inLabel} and ${outLabel} per period. The table below has every figure.`}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barGap={2} maxBarSize={24} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
          <XAxis dataKey="name" tick={axis} tickLine={false} axisLine={false} minTickGap={16} />
          <YAxis tick={axis} tickLine={false} axisLine={false} width={56} tickFormatter={tick} />
          <Tooltip {...tip} cursor={{ fill: "hsl(var(--muted) / 0.6)" }} />
          <Legend formatter={legendText} iconType="circle" iconSize={9} />
          <Bar dataKey={inLabel} fill="hsl(var(--chart-money-in))" radius={[4, 4, 0, 0]} isAnimationActive={false} />
          <Bar dataKey={outLabel} fill="hsl(var(--chart-money-out))" radius={[4, 4, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** One line over time (cash balance or net profit). */
export function TrendChart({ rows, field, label }: { rows: PeriodRow[]; field: "cashEnd" | "netProfit"; label: string }) {
  const data = rows.map((r) => ({ name: r.label, [label]: r[field] / 100 }));
  return (
    <div className="h-64" role="img" aria-label={`${label} per period. The table below has every figure.`}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
          <XAxis dataKey="name" tick={axis} tickLine={false} axisLine={false} minTickGap={16} />
          <YAxis tick={axis} tickLine={false} axisLine={false} width={56} tickFormatter={tick} />
          <Tooltip {...tip} cursor={{ stroke: "hsl(var(--muted-foreground))" }} />
          {rows.some((r) => r[field] < 0) && <ReferenceLine y={0} stroke="hsl(var(--muted-foreground))" />}
          <Line dataKey={label} stroke="hsl(var(--chart-money-out))" strokeWidth={2} strokeLinecap="round"
            dot={rows.length < 3 ? { r: 4, fill: "hsl(var(--chart-money-out))" } : false}
            activeDot={{ r: 5, stroke: "hsl(var(--card))", strokeWidth: 2 }} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
