import type { JobAssessment, ConstraintInfo, RiskLevel, StaleTask } from './api'

export const riskColor = (l: RiskLevel) =>
  l === 'behind' ? 'bg-red-100 text-red-800 border-red-300'
  : l === 'at_risk' ? 'bg-amber-100 text-amber-800 border-amber-300'
  : 'bg-green-50 text-green-700 border-green-200'

export const fmtBuffer = (h: number) =>
  h < 0 ? `${Math.abs(h).toFixed(1)}h over` : `${h.toFixed(1)}h left`

export function ConstraintCallout({ c }: { c: ConstraintInfo | null }) {
  if (!c || c.waiting === 0) return null
  const age = c.oldestReadyMinutes >= 60 ? `${Math.floor(c.oldestReadyMinutes / 60)}h ${c.oldestReadyMinutes % 60}m` : `${c.oldestReadyMinutes}m`
  return (
    <div className="rounded-lg bg-orange-600 text-white px-4 py-3">
      <div className="font-semibold">
        Busiest stage (all open jobs): {c.stage.toUpperCase()} — {c.waiting} {c.waiting === 1 ? 'task' : 'tasks'} queued, oldest waiting {age}
      </div>
      <div className="text-xs opacity-90 mt-0.5">
        Where work is piling up across the whole floor — counts tasks in every open PO, not just the at-risk ones below.
      </div>
    </div>
  )
}

export function HorizonStrip({ threats }: { threats: JobAssessment[] }) {
  const buckets: Record<string, JobAssessment[]> = { Overdue: [], Today: [], Tomorrow: [], Later: [] }
  const now = Date.now(), day = 86_400_000
  for (const t of threats) {
    const due = new Date(t.deliveryDeadline).getTime()
    if (due < now) buckets.Overdue.push(t)
    else if (due < now + day) buckets.Today.push(t)
    else if (due < now + 2 * day) buckets.Tomorrow.push(t)
    else buckets.Later.push(t)
  }
  return (
    <section>
      <h2 className="text-sm font-semibold text-gray-600 mb-1">Deliveries due — all open POs, by deadline</h2>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {Object.entries(buckets).map(([label, items]) => (
          <div key={label} className="rounded-lg border border-gray-200 p-3">
            <div className="text-xs uppercase text-gray-500">{label}</div>
            <div className="text-2xl font-bold text-gray-800">{items.length}</div>
            <div className="text-[11px] text-gray-400">{items.length === 1 ? 'PO' : 'POs'}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function ThreatBoard({ threats, onPick }: { threats: JobAssessment[]; onPick: (jobId: string) => void }) {
  const atRisk = threats.filter(t => t.riskLevel !== 'on_track')
  if (atRisk.length === 0) return null
  return (
    <section className="space-y-1">
      <h2 className="text-sm font-semibold text-gray-600">
        At-risk deliveries — {atRisk.length} of {threats.length} open POs (deadline vs. work remaining) · tap a row for its timeline
      </h2>
      <div className="rounded-lg border border-gray-200 divide-y">
      {atRisk.map(t => (
        <button key={t.jobId} onClick={() => onPick(t.jobId)}
          className={`w-full text-left px-4 py-3 flex items-center justify-between border-l-4 ${riskColor(t.riskLevel)}`}>
          <div>
            <div className="font-semibold">{t.poNumber ?? 'Ad-hoc'} · {t.clientName ?? '—'} · {t.variety ?? ''}</div>
            <div className="text-sm opacity-80">
              {t.currentStage ?? 'not started'}
              {t.bleeding && <> — {t.bleeding.taskType} ({t.bleeding.reason}{t.bleeding.owner ? `, ${t.bleeding.owner}` : ''})</>}
            </div>
          </div>
          <div className="text-sm font-bold whitespace-nowrap">{fmtBuffer(t.bufferHours)}</div>
        </button>
      ))}
      </div>
    </section>
  )
}

const STAGES = ['milling', 'sieving', 'packing', 'dispatch'] as const

export function PulsePane({ threats }: { threats: JobAssessment[] }) {
  const wip: Record<string, number> = { milling: 0, sieving: 0, packing: 0, dispatch: 0 }
  for (const t of threats) if (t.currentStage && t.currentStage in wip) wip[t.currentStage]++
  return (
    <div className="grid grid-cols-4 gap-2">
      {STAGES.map(s => (
        <div key={s} className="rounded-lg border border-gray-200 p-3 text-center">
          <div className="text-xs uppercase text-gray-500">{s}</div>
          <div className={`text-2xl font-bold ${wip[s] >= 3 ? 'text-orange-600' : 'text-gray-800'}`}>{wip[s]}</div>
          <div className="text-[11px] text-gray-400">{wip[s] === 1 ? 'job' : 'jobs'}</div>
        </div>
      ))}
    </div>
  )
}

export function FreshnessPane({ stale }: { stale: StaleTask[] }) {
  if (stale.length === 0) return <div className="text-sm text-green-700">All tasks reporting.</div>
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 divide-y divide-amber-200">
      <div className="px-4 py-2 text-xs uppercase text-amber-700 font-semibold">Gone quiet — go check</div>
      {stale.map(s => (
        <div key={`${s.jobId}:${s.taskType}`} className="px-4 py-2 text-sm text-amber-900">
          {s.poNumber ?? 'Job'} · {s.taskType} — no update {s.quietMinutes}m ({s.owner ?? 'unassigned'})
        </div>
      ))}
    </div>
  )
}
