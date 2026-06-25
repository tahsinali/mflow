import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts'

// Shared PO donut so the detailed PO view (/po/review/:id) and the PO list (/po/list) render the
// SAME chart — slice labels on the pie (not a legend), grouped by SKU. Used for the units / selling
// value / weight mixes on both pages.

// Distinct, readable palette cycled across SKU slices.
export const CHART_COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#0d9488', '#9333ea', '#ca8a04']

// Slice labels (product name + share) on the pie itself — replaces the cluttered legend.
// Tiny slices are skipped so labels don't collide.
const RAD = Math.PI / 180
function sliceLabel({ cx, cy, midAngle, outerRadius, name, percent }: any) {
  if (percent < 0.04) return null
  const r = outerRadius + 12
  const x = cx + r * Math.cos(-midAngle * RAD)
  const y = cy + r * Math.sin(-midAngle * RAD)
  return (
    <text x={x} y={y} fill="#374151" fontSize={10} textAnchor={x > cx ? 'start' : 'end'} dominantBaseline="central">
      {name} {(percent * 100).toFixed(0)}%
    </text>
  )
}

export function ChartCard({ title, data, fmt, footer }: {
  title: string; data: { name: string; value: number }[]; fmt: (v: number) => string; footer?: string
}) {
  return (
    <div className="bg-white rounded-lg p-3 shadow-sm">
      <p className="text-xs font-medium text-gray-500 mb-1">{title}</p>
      {data.length === 0 ? (
        <p className="text-xs text-gray-400 py-8 text-center">No data.</p>
      ) : (
        <div>
          <ResponsiveContainer width="100%" height={300} minHeight={300}>
            <PieChart>
              <Pie data={data} dataKey="value" nameKey="name" innerRadius={55} outerRadius={90}
                paddingAngle={1} label={sliceLabel} labelLine={{ stroke: '#d1d5db' }} isAnimationActive={false}>
                {data.map((_, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />)}
              </Pie>
              <Tooltip formatter={(v) => fmt(Number(v))} />
            </PieChart>
          </ResponsiveContainer>
        </div>
      )}
      {footer && <p className="text-[10px] text-amber-600 mt-1">{footer}</p>}
    </div>
  )
}
