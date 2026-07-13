import type { VarietyRun } from './consolidation'
import { varietyStyle } from './varietyStyle'

// Title-case a variety string ("sharbati atta" → "Sharbati Atta").
function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}
const fmtDateTime = (d?: string) => d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null

// Completed consolidated run, styled to match a normal completed (reopenable) TaskCard so the queue
// reads consistently everywhere: blue tint, variety-colored left border, code chip, a "Completed"
// pill + a single Reopen that fans the reopen back across the run's sibling jobs. The contributing
// sub-orders live in the expandable detail.
export default function CompletedRunCard({ run, role, onReopen, canReopen = true }: { run: VarietyRun; role: string; onReopen: () => void; canReopen?: boolean }) {
  const isSiever = role === 'siever'
  const runLabel = isSiever ? 'Sieve run' : 'Mill run'
  const vs = varietyStyle(run.variety)
  const code = run.leadTask.jobId?.shortId?.split('-')[0] ?? run.variety.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase()
  // Run's completion time = the latest contributing task (matches the sort key in the queue).
  const completedAt = run.tasks.map(t => t.completedAt).filter(Boolean).sort().pop()

  // Amount actually produced this run. Milling → grain put through the mill (job.milledTotalKg, summed
  // across the run's jobs; for a consolidated run the apportioned shares re-sum to the real total).
  // Sieving → sieved kg from the run's completion data (the lead carries the pooled figure; merged
  // siblings hold none, so the sum is the run total). Legacy sieve runs stored it as `flourKg`.
  const producedKg = isSiever
    ? run.tasks.reduce((s, t) => s + (Number(t.completionData?.sievedKg ?? t.completionData?.flourKg) || 0), 0)
    : run.tasks.reduce((s, t) => s + (Number(t.jobId?.milledTotalKg) || 0), 0)
  const producedLabel = isSiever ? 'Sieved' : 'Milled'

  return (
    <div className="border-l-4 rounded-lg p-4 shadow-sm" style={{ borderLeftColor: vs.bar, backgroundColor: '#eff6ff' }}>
      <div className="flex items-center gap-2 mb-0.5">
        <span className="font-mono text-sm font-extrabold px-2 py-0.5 rounded-md" style={{ background: vs.idBg, color: vs.idText }}>{code}</span>
        <span className="text-xs text-gray-400">{titleCase(run.variety)}</span>
      </div>
      <p className="font-semibold text-gray-900">{runLabel}</p>
      {producedKg > 0 && (
        <p className="text-sm mt-1"><span className="text-gray-500">{producedLabel}</span> <b className="text-gray-900">{Math.round(producedKg)} kg</b></p>
      )}
      <span className="inline-flex items-center gap-2 mt-1">
        <span className="text-xs px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">Completed</span>
        <button onClick={canReopen ? onReopen : undefined} disabled={!canReopen}
          title={canReopen ? undefined : 'Can’t reopen — a later step has already started'}
          className={`text-xs font-medium ${canReopen ? 'text-blue-600' : 'text-gray-300 cursor-not-allowed'}`}>
          Reopen
        </button>
      </span>
      {completedAt && <p className="text-[11px] text-gray-500 mt-0.5">Completed {fmtDateTime(completedAt)}</p>}

      <details className="mt-3">
        <summary className="text-xs text-blue-600 cursor-pointer list-none">
          {run.orders.length} {run.orders.length === 1 ? 'order' : 'orders'} ▾
        </summary>
        <div className="mt-2 text-xs">
          {run.orders.map((o, i) => (
            <div key={i} className="flex justify-between py-1 border-b border-gray-100 last:border-0">
              <span className="text-gray-700">
                {o.shortId && <span className="font-mono font-bold mr-1" style={{ color: vs.idText }}>{o.shortId}</span>}
                {o.skuShortLabel || o.product}{o.clientName ? ` ${o.clientName}` : ''}
              </span>
              <span className="text-gray-400">{Math.round(o.qty * 10) / 10} kg</span>
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
