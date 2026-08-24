import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet } from '../api/client'
import { TASK_DISPLAY } from '../tasks/TaskCard'

// Tracer (formerly "Sales Order Progress"). Drill down Sales Order → PO → Job → Task via cascading
// dropdowns — each downstream dropdown scopes to the upstream selection — and read the task board for a
// job: what's done, what's in progress (with live "241 / 510 units batch-coded"-style progress), what's
// remaining, and anything held/failed. Fed by GET /po/tracer (services/poTracer.ts). Sales Orders use
// the same MEG21/FTG21 soCode + dispatch-date label as the Daily Review.

interface TracerTask {
  taskType: string; sequence: number; status: string
  dueDate: string | null; assignedToName: string | null
  flag: 'overdue' | 'at_risk' | 'on_track'; detail: string | null
}
interface TracerJob {
  jobId: string; shortId: string | null; skuLabel: string | null; variety: string | null
  product: string | null; packSizeGrams: number | null; status: string; holdReason: string | null
  targetUnits: number | null; packedUnits: number | null; shortfallUnits: number | null
  hasRemainder: boolean; isMakeup: boolean; poNumbers: string[]; tasks: TracerTask[]
}
interface TracerSO {
  _id: string; soCode: string; clientName: string; dispatchTargetDate: string | null
  status: string; poNumbers: string[]; riskLevel: 'behind' | 'at_risk' | 'on_track'; jobs: TracerJob[]
}

const RISK: Record<string, { label: string; tag: string; bar: string }> = {
  behind: { label: 'BEHIND', tag: 'bg-bad-soft text-bad', bar: 'bg-bad' },
  at_risk: { label: 'AT RISK', tag: 'bg-warn-soft text-warn', bar: 'bg-warn' },
  on_track: { label: 'ON TRACK', tag: 'bg-good-soft text-good', bar: 'bg-good' },
}
// Task status → chip (all six states: locked | ready | in_progress | done | blocked | expired).
const STATUS: Record<string, { text: string; cls: string }> = {
  done: { text: 'Done', cls: 'bg-good-soft text-good' },
  in_progress: { text: 'In progress', cls: 'bg-accent-soft text-accent' },
  ready: { text: 'Waiting', cls: 'bg-warn-soft text-warn' },
  locked: { text: 'Not started', cls: 'bg-surface-alt text-ink-soft' },
  blocked: { text: 'Blocked', cls: 'bg-bad-soft text-bad' },
  expired: { text: 'Expired', cls: 'bg-bad-soft text-bad' },
}
const statusOf = (s: string) => STATUS[s] ?? { text: s, cls: 'bg-surface-alt text-ink-soft' }
const taskName = (t: string) => TASK_DISPLAY[t] ?? t
const fmtPack = (g?: number | null) => (g == null ? '' : g >= 1000 ? `${g / 1000} kg` : `${g} g`)
const fmtDay = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : 'no date'
const fmtFullDay = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'

const jobLabel = (j: TracerJob) =>
  `${j.shortId ? `${j.shortId} · ` : ''}${j.skuLabel ?? j.variety ?? j.product ?? '—'}${j.packSizeGrams ? ` · ${fmtPack(j.packSizeGrams)}` : ''}`
const pct = (tasks: TracerTask[]) =>
  tasks.length ? Math.round((tasks.filter(t => t.status === 'done').length / tasks.length) * 100) : 0

function Bar({ v, cls }: { v: number; cls: string }) {
  return (
    <div className="h-2 w-full rounded-full bg-line overflow-hidden">
      <div className={`h-full rounded-full ${cls}`} style={{ width: `${v}%` }} />
    </div>
  )
}

// One task row on the board — name, live detail, who/when, status.
function TaskRow({ t }: { t: TracerTask }) {
  const st = statusOf(t.status)
  const late = t.flag === 'overdue' && t.status !== 'done'
  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-line-soft last:border-0">
      <div className="min-w-0">
        <p className="text-sm text-ink">{taskName(t.taskType)}</p>
        {t.detail && <p className="text-xs font-medium text-ink-soft mt-0.5 tabular-nums">{t.detail}</p>}
        <p className="text-[11px] text-ink-faint mt-0.5">
          {t.assignedToName ? `${t.assignedToName}` : 'unassigned'}
          {t.dueDate ? ` · due ${fmtDay(t.dueDate)}` : ''}
          {late ? ' · overdue' : t.flag === 'at_risk' && t.status !== 'done' ? ' · due soon' : ''}
        </p>
      </div>
      <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${st.cls}`}>{st.text}</span>
    </div>
  )
}

// A collapsible bucket of tasks (Completed / In progress / Remaining / Held or failed).
function Bucket({ title, tasks, tint }: { title: string; tasks: TracerTask[]; tint: string }) {
  if (!tasks.length) return null
  return (
    <div className="bg-surface rounded-lg shadow-sm p-3">
      <p className={`text-xs font-bold uppercase tracking-wide mb-1 ${tint}`}>
        {title} · {tasks.length}
      </p>
      <div>{tasks.map(t => <TaskRow key={t.taskType + t.sequence} t={t} />)}</div>
    </div>
  )
}

export default function TracerPage() {
  const nav = useNavigate()
  const [sos, setSos] = useState<TracerSO[]>([])
  const [loaded, setLoaded] = useState(false)
  const [soId, setSoId] = useState('')
  const [po, setPo] = useState('')       // '' = all POs
  const [jobId, setJobId] = useState('') // '' = all jobs
  const [q, setQ] = useState('')         // keyword filter for the SO card list

  useEffect(() => {
    apiGet<TracerSO[]>('/po/tracer').then(r => { setSos(r); setLoaded(true) })
  }, [])

  const so = useMemo(() => sos.find(s => s._id === soId) ?? null, [sos, soId])
  // Keyword filter over the SO card list — matches SO code, client, PO#s, and any job's
  // SKU / variety / product / short id. Space-separated terms must all match (AND).
  const filteredSos = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return sos
    const haystack = (s: TracerSO) =>
      [
        s.soCode, s.clientName, s.status, ...s.poNumbers,
        ...s.jobs.flatMap(j => [j.shortId, j.skuLabel, j.variety, j.product, ...j.poNumbers]),
      ].filter(Boolean).join(' ').toLowerCase()
    return sos.filter(s => { const h = haystack(s); return terms.every(t => h.includes(t)) })
  }, [sos, q])
  // Jobs scoped to the chosen PO (a job serves the PO if its poNumbers include it).
  const scopedJobs = useMemo(() => {
    if (!so) return []
    return po ? so.jobs.filter(j => j.poNumbers.includes(po)) : so.jobs
  }, [so, po])
  const job = useMemo(() => scopedJobs.find(j => j.jobId === jobId) ?? null, [scopedJobs, jobId])

  // Cascade resets: changing an upstream selection clears everything downstream.
  const pickSo = (v: string) => { setSoId(v); setPo(''); setJobId('') }
  const pickPo = (v: string) => { setPo(v); setJobId('') }

  const buckets = useMemo(() => {
    const t = job?.tasks ?? []
    return {
      done: t.filter(x => x.status === 'done'),
      inProgress: t.filter(x => x.status === 'in_progress'),
      remaining: t.filter(x => x.status === 'locked' || x.status === 'ready'),
      heldFailed: t.filter(x => x.status === 'blocked' || x.status === 'expired'),
    }
  }, [job])

  const Dropdown = ({ label, value, onChange, disabled, children }: {
    label: string; value: string; onChange: (v: string) => void; disabled?: boolean; children: React.ReactNode
  }) => (
    <label className="flex-1 min-w-0 block">
      <span className="text-[11px] font-medium text-ink-soft uppercase tracking-wide">{label}</span>
      <select
        value={value} onChange={e => onChange(e.target.value)} disabled={disabled}
        className="mt-0.5 w-full rounded-lg border border-line bg-surface px-2 py-2 text-sm text-ink disabled:bg-surface-alt disabled:text-ink-faint"
      >
        {children}
      </select>
    </label>
  )

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-2xl mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Tracer</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-ink-soft">← Admin</button>
      </div>
      <p className="text-xs text-ink-faint">Drill down Sales Order → PO → Job → Task to see progress at every stage.</p>

      {/* Keyword search over the SO card list (SO code, client, PO#, product / variety / SKU).
          Stays mounted at every level; typing while drilled into an SO/job drops back to the
          filtered card list so the search is never lost behind a selection. */}
      <div className="relative">
        <input
          type="search" value={q}
          onChange={e => { setQ(e.target.value); if (soId) pickSo('') }}
          placeholder="Search by SO#, client, PO#, product…"
          className="w-full rounded-lg border border-line bg-surface pl-3 pr-8 py-2 text-sm text-ink placeholder:text-ink-faint"
        />
        {q && (
          <button onClick={() => setQ('')} aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink-soft text-lg leading-none">×</button>
        )}
      </div>

      {/* Cascading dropdowns — each scopes to the one above it. */}
      <div className="flex gap-2 items-end">
        <Dropdown label="Sales Order" value={soId} onChange={pickSo}>
          <option value="">Choose a Sales Order…</option>
          {/* Dropdown lists SOs in reverse of the card order (backend sorts soonest-dispatch first,
              so the dropdown shows latest-dispatch first). The card list below keeps the original order. */}
          {[...sos].reverse().map(s => (
            <option key={s._id} value={s._id}>
              {s.soCode} ({fmtDay(s.dispatchTargetDate)}) · {s.clientName}{s.status === 'completed' ? ' · completed' : ''}
            </option>
          ))}
        </Dropdown>
        <Dropdown label="PO" value={po} onChange={pickPo} disabled={!so}>
          <option value="">All POs</option>
          {so?.poNumbers.map(n => <option key={n} value={n}>{n}</option>)}
        </Dropdown>
        <Dropdown label="Job" value={jobId} onChange={setJobId} disabled={!so}>
          <option value="">All jobs</option>
          {scopedJobs.map(j => <option key={j.jobId} value={j.jobId}>{jobLabel(j)}</option>)}
        </Dropdown>
      </div>

      {!loaded && <p className="text-sm text-ink-faint">Loading…</p>}
      {loaded && !sos.length && <p className="text-sm text-ink-faint">No Sales Orders to trace.</p>}
      {loaded && !so && !!sos.length && !filteredSos.length && (
        <p className="text-sm text-ink-faint">No Sales Orders match “{q}”.</p>
      )}

      {/* Level 0 — no SO chosen: list every SO as a card (click to drill in). */}
      {loaded && !so && filteredSos.map(s => {
        const risk = RISK[s.riskLevel] ?? RISK.on_track
        const all = s.jobs.flatMap(j => j.tasks)
        return (
          <button key={s._id} onClick={() => pickSo(s._id)}
            className="w-full text-left bg-surface rounded-lg p-3 shadow-sm space-y-2 hover:ring-1 hover:ring-accent">
            <div className="flex justify-between items-baseline gap-2">
              <span className="text-sm font-semibold text-ink">
                <span className="font-mono">{s.soCode}</span> <span className="text-ink-faint font-normal">({fmtDay(s.dispatchTargetDate)})</span>
              </span>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.tag}`}>{risk.label}</span>
            </div>
            <p className="text-xs text-ink-faint">{s.clientName} · dispatch by {fmtFullDay(s.dispatchTargetDate)}</p>
            <div className="flex items-center gap-2">
              <div className="flex-1"><Bar v={pct(all)} cls={risk.bar} /></div>
              <span className="text-xs font-semibold text-ink-soft tabular-nums w-9 text-right">{pct(all)}%</span>
            </div>
            <p className="text-[11px] text-ink-faint">{s.jobs.length} job{s.jobs.length === 1 ? '' : 's'} · {s.poNumbers.join(' + ') || 'no PO#'}</p>
          </button>
        )
      })}

      {/* Level 1 — SO chosen, no single job: header + scoped job cards. */}
      {so && !job && (
        <div className="space-y-3">
          <SoHeader so={so} onClear={() => pickSo('')} />
          {!scopedJobs.length && <p className="text-sm text-ink-faint">No jobs for this PO.</p>}
          {scopedJobs.map(j => {
            const risk = RISK[so.riskLevel] ?? RISK.on_track
            const cur = j.tasks.find(t => t.status === 'in_progress') ?? j.tasks.find(t => t.status === 'ready')
            const short = j.shortfallUnits ?? 0
            return (
              <button key={j.jobId} onClick={() => setJobId(j.jobId)}
                className="w-full text-left bg-surface rounded-lg p-3 shadow-sm space-y-1.5 hover:ring-1 hover:ring-accent">
                <div className="flex justify-between items-baseline gap-2">
                  <span className="text-sm text-ink">{jobLabel(j)}</span>
                  <span className="text-[11px] text-ink-soft tabular-nums">{pct(j.tasks)}%</span>
                </div>
                <Bar v={pct(j.tasks)} cls={risk.bar} />
                <div className="flex items-center gap-1.5 flex-wrap">
                  {j.status === 'qc_hold' && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-bad-soft text-bad">ON HOLD</span>}
                  {j.isMakeup && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-warn-soft text-warn">MAKEUP</span>}
                  {short > 0 && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-bad-soft text-bad">SHORT {short}</span>}
                  <span className="text-[11px] text-ink-soft">
                    {cur ? `▸ ${taskName(cur.taskType)}` : j.status === 'completed' || j.status === 'dispatched' ? '✓ complete' : j.status}
                  </span>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* Level 2 — a single job chosen: the task board. */}
      {so && job && (
        <div className="space-y-3">
          <SoHeader so={so} onClear={() => pickSo('')} />
          <div className="bg-surface rounded-lg p-3 shadow-sm space-y-1">
            <div className="flex justify-between items-baseline gap-2">
              <button onClick={() => setJobId('')} className="text-sm font-semibold text-ink text-left">
                {jobLabel(job)}
              </button>
              <span className="text-xs font-semibold text-ink-soft tabular-nums">{pct(job.tasks)}%</span>
            </div>
            <p className="text-[11px] text-ink-faint">
              {job.poNumbers.join(' + ') || 'no PO#'}
              {job.targetUnits != null ? ` · target ${job.targetUnits.toLocaleString('en-IN')} units` : ''}
              {job.packedUnits != null ? ` · packed ${job.packedUnits.toLocaleString('en-IN')}` : ''}
            </p>
            {job.status === 'qc_hold' && (
              <p className="text-xs text-bad bg-bad-soft border border-bad rounded-lg px-3 py-2 mt-1">
                On hold{job.holdReason ? ` — ${job.holdReason}` : ''}
              </p>
            )}
          </div>
          <Bucket title="In progress" tasks={buckets.inProgress} tint="text-accent" />
          <Bucket title="Held / failed" tasks={buckets.heldFailed} tint="text-bad" />
          <Bucket title="Remaining" tasks={buckets.remaining} tint="text-ink-soft" />
          <Bucket title="Completed" tasks={buckets.done} tint="text-good" />
        </div>
      )}
    </div>
  )
}

// Breadcrumb-ish header shown once an SO is selected: soCode + dispatch date, with a way back to the list.
function SoHeader({ so, onClear }: { so: TracerSO; onClear: () => void }) {
  const risk = RISK[so.riskLevel] ?? RISK.on_track
  return (
    <div className="flex justify-between items-center gap-2 px-1">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ink">
          <span className="font-mono">{so.soCode}</span>
          <span className="text-ink-faint font-normal"> ({fmtDay(so.dispatchTargetDate)}) · {so.clientName}</span>
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.tag}`}>{risk.label}</span>
        <button onClick={onClear} className="text-xs text-ink-soft hover:text-ink-soft">← All orders</button>
      </div>
    </div>
  )
}
