import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts'
import { useChartTheme, foldToOther, SERIES_CAP } from '../ui/chartTheme'

// Shared PO donut so the detailed PO view (/po/review/:id) and the PO list (/po/list) render the
// SAME chart — slice labels on the pie (not a legend), grouped by SKU. Used for the units / selling
// value / weight mixes on both pages.

// Slice labels (product name + share) on the pie itself — replaces the cluttered legend.
// Tiny slices are skipped so labels don't collide. These labels are also the secondary encoding the
// palette's CVD check depends on (see ui/chartTheme.ts) — don't drop them for a legend-only design.
const RAD = Math.PI / 180
function makeSliceLabel(fill: string) {
  return function sliceLabel({ cx, cy, midAngle, outerRadius, name, percent }: any) {
    if (percent < 0.04) return null
    const r = outerRadius + 12
    const x = cx + r * Math.cos(-midAngle * RAD)
    const y = cy + r * Math.sin(-midAngle * RAD)
    return (
      // Text wears an ink token, never the series colour — the slice beside it carries identity.
      <text x={x} y={y} fill={fill} fontSize={10} textAnchor={x > cx ? 'start' : 'end'} dominantBaseline="central">
        {name} {(percent * 100).toFixed(0)}%
      </text>
    )
  }
}

export function ChartCard({ title, data, fmt, footer }: {
  title: string; data: { name: string; value: number }[]; fmt: (v: number) => string; footer?: string
}) {
  const t = useChartTheme()
  // Never cycle the palette: a 7th SKU would reuse slice 1's colour and read as the same entity.
  const shown = foldToOther(data, d => d.value, d => d.name)
  return (
    <div className="bg-surface rounded-lg p-3 shadow-sm">
      <p className="text-xs font-medium text-ink-soft mb-1">{title}</p>
      {data.length === 0 ? (
        <p className="text-xs text-ink-faint py-8 text-center">No data.</p>
      ) : (
        <div>
          <ResponsiveContainer width="100%" height={300} minHeight={300}>
            <PieChart>
              <Pie data={shown} dataKey="value" nameKey="name" innerRadius={55} outerRadius={90}
                paddingAngle={1} label={makeSliceLabel(t.ink)} labelLine={{ stroke: t.grid }} isAnimationActive={false}>
                {shown.map((d, i) => (
                  // "Other" is the aggregate bucket, so it takes a neutral rather than a series hue.
                  <Cell key={i} fill={d.name === 'Other' ? t.axis : t.series[i % SERIES_CAP]}
                    stroke={t.surface} strokeWidth={2} />
                ))}
              </Pie>
              <Tooltip formatter={(v) => fmt(Number(v))}
                contentStyle={{ background: t.surface, border: `1px solid ${t.grid}`, borderRadius: 12, color: t.ink, fontSize: 12 }} />
            </PieChart>
          </ResponsiveContainer>
        </div>
      )}
      {footer && <p className="text-[10px] text-warn mt-1">{footer}</p>}
    </div>
  )
}
