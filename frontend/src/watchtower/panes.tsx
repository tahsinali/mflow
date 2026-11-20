import type { JobAssessment, ConstraintInfo, StaleTask } from './api'
import { TASK_DISPLAY } from '../tasks/TaskCard'

// Internal task-type key → user-facing title (e.g. "packer_fill_pouches" → "Fill Pouches/Jars").
const taskTitle = (tt: string) => TASK_DISPLAY[tt] ?? tt.replace(/_/g, ' ')

const attnColor = (s: JobAssessment['attentionState']) =>
  s === 'slow' ? 'bg-bad-soft text-bad border-bad'
  : s === 'idle' ? 'bg-warn-soft text-warn border-warn'
  : 'bg-good-soft text-good border-good'

// "90m" → "1h 30m"
const fmtMins = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`)
// 1000 → "1kg", 500 → "500g"
const fmtPack = (g?: number | null) => (g ? (g >= 1000 ? `${g / 1000}kg` : `${g}g`) : '')
const dueCtx = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

export function ConstraintCallout({ c }: { c: ConstraintInfo | null }) {
  if (!c || c.waiting === 0) return null
  const age = c.oldestReadyMinutes >= 60 ? `${Math.floor(c.oldestReadyMinutes / 60)}h ${c.oldestReadyMinutes % 60}m` : `${c.oldestReadyMinutes}m`
  return (
    <div className="rounded-lg bg-warn text-white px-4 py-3">
      <div className="font-semibold">
        Busiest stage (all open jobs): {c.stage.toUpperCase()} — {c.waiting} {c.waiting === 1 ? 'task' : 'tasks'} queued, oldest waiting {age}
      </div>
      <div className="text-xs opacity-90 mt-0.5">
        Where work is piling up across the whole floor — counts tasks in every open job, not just the at-risk ones below.
      </div>
    </div>
  )
}

export function HorizonStrip({ threats }: { threats: JobAssessment[] }) {
  // A delivery is a PO, and one PO spawns several jobs — so count DISTINCT POs per bucket, not jobs.
  // (Ad-hoc jobs with no PO number are counted individually via their jobId.)
  const buckets: Record<string, Set<string>> = { Overdue: new Set(), Today: new Set(), Tomorrow: new Set(), Later: new Set() }
  const now = Date.now(), day = 86_400_000
  for (const t of threats) {
    const due = new Date(t.deliveryDeadline).getTime()
    const key = t.poNumber ?? t.jobId
    if (due < now) buckets.Overdue.add(key)
    else if (due < now + day) buckets.Today.add(key)
    else if (due < now + 2 * day) buckets.Tomorrow.add(key)
    else buckets.Later.add(key)
  }
  return (
    <section>
      <h2 className="text-sm font-semibold text-ink-soft mb-1">Deliveries due — open Sales Orders, by deadline</h2>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        {Object.entries(buckets).map(([label, set]) => (
          <div key={label} className="rounded-lg border border-line p-3">
            <div className="text-xs uppercase text-ink-soft">{label}</div>
            <div className="text-2xl font-bold text-ink">{set.size}</div>
            <div className="text-[11px] text-ink-faint">{set.size === 1 ? 'Sales Order' : 'Sales Orders'}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function AttentionBoard({ jobs, onPick }: { jobs: JobAssessment[]; onPick: (jobId: string) => void }) {
  const needing = jobs.filter(t => t.attentionState !== 'ok')
  if (needing.length === 0) return null
  return (
    <section className="space-y-1">
      <h2 className="text-sm font-semibold text-ink-soft">
        Needs attention — {needing.length} of {jobs.length} open jobs are sitting · tap a row for its timeline
      </h2>
      <div className="rounded-lg border border-line divide-y">
        {needing.map(t => (
          <button key={t.jobId} onClick={() => onPick(t.jobId)}
            className={`w-full text-left px-4 py-3 flex items-center justify-between border-l-4 ${attnColor(t.attentionState)}`}>
            <div>
              <div className="font-semibold">{t.poNumber ?? 'Ad-hoc'} · {t.clientName ?? '—'} · {t.variety ?? ''}{fmtPack(t.packSizeGrams) && ` ${fmtPack(t.packSizeGrams)}`}</div>
              <div className="text-sm opacity-80">
                {t.sitting
                  ? t.sitting.kind === 'idle'
                    ? `${taskTitle(t.sitting.taskType)} — nobody's started it for ${fmtMins(t.sitting.minutes)}`
                    : `${taskTitle(t.sitting.taskType)} — running ${fmtMins(t.sitting.minutes)}${t.sitting.owner ? ` (${t.sitting.owner})` : ''}`
                  : (t.currentStage ?? 'not started')}
              </div>
            </div>
            <div className="text-xs text-right whitespace-nowrap opacity-70">
              <div className="uppercase font-bold">{t.attentionState === 'slow' ? 'slow' : 'idle'}</div>
              <div>dispatch {dueCtx(t.deliveryDeadline)}</div>
            </div>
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
        <div key={s} className="rounded-lg border border-line p-3 text-center">
          <div className="text-xs uppercase text-ink-soft">{s}</div>
          <div className={`text-2xl font-bold ${wip[s] >= 3 ? 'text-warn' : 'text-ink'}`}>{wip[s]}</div>
          <div className="text-[11px] text-ink-faint">{wip[s] === 1 ? 'job' : 'jobs'}</div>
        </div>
      ))}
    </div>
  )
}

export function FreshnessPane({ stale }: { stale: StaleTask[] }) {
  if (stale.length === 0) return <div className="text-sm text-good">All tasks reporting.</div>
  return (
    <div className="rounded-lg border border-warn bg-warn-soft divide-y divide-warn">
      <div className="px-4 py-2 text-xs uppercase text-warn font-semibold">Gone quiet — go check</div>
      {stale.map(s => (
        <div key={`${s.jobId}:${s.taskType}`} className="px-4 py-2 text-sm text-warn">
          {s.poNumber ?? 'Job'} · {taskTitle(s.taskType)} — no update {s.quietMinutes}m ({s.owner ?? 'unassigned'})
        </div>
      ))}
    </div>
  )
}
