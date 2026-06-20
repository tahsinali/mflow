import type { VarietyRun } from './consolidation'
import { varietyStyle } from './varietyStyle'

// Title-case a variety string ("sharbati atta" → "Sharbati Atta").
function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}

// Compact, muted card for one completed variety run. Reads clearly as DONE;
// a single Reopen button fans the reopen across the run's sibling jobs.
export default function CompletedRunCard({ run, role, onReopen }: { run: VarietyRun; role: string; onReopen: () => void }) {
  const doneLabel = role === 'siever' ? 'sieved' : 'milled'
  const vs = varietyStyle(run.variety)
  const code = run.leadTask.jobId?.shortId?.split('-')[0] ?? run.variety.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase()

  return (
    <div className="bg-gray-50 border border-gray-200 rounded-lg px-4 py-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-gray-600 flex items-center gap-2">
          <span className="text-green-600">✓</span>
          <span className="font-mono text-xs font-extrabold px-1.5 py-0.5 rounded" style={{ background: vs.idBg, color: vs.idText }}>{code}</span>
          {titleCase(run.variety)}
          <span className="text-xs font-normal text-gray-400">· {doneLabel}</span>
        </p>
        <button onClick={onReopen} className="text-sm text-blue-600">Reopen</button>
      </div>

      <details className="mt-1">
        <summary className="text-xs text-gray-400 cursor-pointer list-none">
          {run.orders.length} {run.orders.length === 1 ? 'order' : 'orders'} ▾
        </summary>
        <div className="mt-1 text-xs">
          {run.orders.map((o, i) => (
            <div key={i} className="flex justify-between py-1 border-b border-gray-100 last:border-0">
              <span className="text-gray-500">
                {o.shortId && <span className="font-mono font-bold mr-1" style={{ color: vs.idText }}>{o.shortId}</span>}
                {o.skuShortLabel || o.product}{o.clientName ? ` ${o.clientName}` : ''}
              </span>
              <span className="text-gray-400">{o.qty} kg</span>
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
