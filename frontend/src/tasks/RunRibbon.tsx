import { Zap } from 'lucide-react'
import type { VarietyRun } from './consolidation'
import { varietyStyle } from './varietyStyle'

function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}
const fmtDate = (ms: number) => (ms === Infinity ? '' : new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }))

// Collapsed (ribbon) form of a consolidated miller/siever run, so the Available pool reads uniformly —
// every unclaimed item is a compact tappable strip. Tapping claims the whole run (merged-start); it
// then expands into the full VarietyRunCard under "Your Tasks".
export default function RunRibbon({ run, role, onClaim }: { run: VarietyRun; role: string; onClaim: () => void }) {
  const vs = varietyStyle(run.variety)
  const runLabel = role === 'siever' ? 'Sieve run' : 'Mill run'
  const code = run.leadTask.jobId?.shortId?.split('-')[0] ?? run.variety.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase()
  const n = run.orders.length
  const ship = run.soonestDeadline

  return (
    <div role="button" tabIndex={0} onClick={onClaim}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClaim() } }}
      className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 cursor-pointer active:bg-amber-100">
      <Zap className="w-5 h-5 animate-pulse shrink-0" strokeWidth={2}
        style={{ color: '#1e90ff', filter: 'drop-shadow(0 0 4px rgba(30,144,255,0.9))' }} />
      <span className="flex-1 min-w-0 truncate text-xs text-gray-700">
        <b className="font-mono" style={{ color: vs.idText }}>{code}</b>
        {ship !== Infinity && <span className="text-gray-400"> · 🚚 {fmtDate(ship)}</span>}
        {' · '}{runLabel} · {titleCase(run.variety)} · {n} {n === 1 ? 'order' : 'orders'}
      </span>
    </div>
  )
}
