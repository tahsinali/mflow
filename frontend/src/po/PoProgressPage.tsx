import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { TASK_DISPLAY } from '../tasks/TaskCard'

// Read-only per-active-PO completion view (#16). Reuses the /po/monitor payload (buildMonitorRows)
// — same per-PO job/task state the monitor uses — and derives a completion % from task statuses.
interface TaskRow { taskType: string; status: string }
interface JobRow {
  jobId: string; shortId: string | null; variety: string | null; status: string
  skuLabel: string | null; packSizeGrams: number | null
  targetUnits: number | null; packedUnits: number | null; shortfallUnits: number | null; hasRemainder: boolean
  stageTallies?: { taskType: string; label: string; count: number }[]
  currentTask: { taskType: string; status: string; since: string | null } | null
  tasks: TaskRow[]
}
const fmtPack = (g?: number | null) => g == null ? '' : g >= 1000 ? `${g / 1000} kg` : `${g} g`
interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; dispatchTargetDate?: string; riskLevel: string
  jobs: JobRow[]
}

const RISK: Record<string, { label: string; tag: string; bar: string }> = {
  behind: { label: 'BEHIND', tag: 'bg-red-100 text-red-700', bar: 'bg-red-500' },
  at_risk: { label: 'AT RISK', tag: 'bg-amber-100 text-amber-700', bar: 'bg-amber-500' },
  on_track: { label: 'ON TRACK', tag: 'bg-green-100 text-green-700', bar: 'bg-green-500' },
}
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')
// #9: how long the current open task has been sitting, e.g. "open 2h 15m".
const ageOf = (since?: string | null) => {
  if (!since) return 'just opened'
  const mins = Math.floor((Date.now() - new Date(since).getTime()) / 60000)
  if (mins < 1) return 'just opened'
  if (mins < 60) return `open ${mins}m`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `open ${hrs}h ${mins % 60}m`
  return `open ${Math.floor(hrs / 24)}d ${hrs % 24}h`
}
const pctOf = (tasks: TaskRow[]) => {
  if (!tasks.length) return 0
  return Math.round((tasks.filter(t => t.status === 'done').length / tasks.length) * 100)
}

function Bar({ pct, cls }: { pct: number; cls: string }) {
  return (
    <div className="h-2 w-full rounded-full bg-gray-200 overflow-hidden">
      <div className={`h-full rounded-full ${cls}`} style={{ width: `${pct}%` }} />
    </div>
  )
}

export default function PoProgressPage() {
  const nav = useNavigate()
  const { user } = useAuth()
  const isManager = !!user?.roles.some(r => r === 'plant_manager' || r === 'ops_manager')
  const [rows, setRows] = useState<MonitorRow[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [remErr, setRemErr] = useState<string | null>(null)

  const load = () => apiGet<MonitorRow[]>('/po/monitor').then(r => { setRows(r); setLoaded(true) })
  useEffect(() => { load() }, [])

  const produceRemainder = async (jobId: string) => {
    setBusy(jobId); setRemErr(null)
    try { await apiPost(`/jobs/${jobId}/produce-remainder`); await load() }
    catch (e) { setRemErr(apiErrorMessage(e)) }
    finally { setBusy(null) }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Sales Order Progress</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {remErr && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{remErr}</p>
      )}
      {loaded && rows.length === 0 && <p className="text-sm text-gray-400">No active Sales Orders.</p>}
      {rows.map(po => {
        const risk = RISK[po.riskLevel] ?? RISK.on_track
        const allTasks = po.jobs.flatMap(j => j.tasks)
        const total = allTasks.length
        const done = allTasks.filter(t => t.status === 'done').length
        const pct = pctOf(allTasks)
        // PO-level partial-fulfilment flag: any job short of target. Orange = still needs a makeup
        // (click in to produce remainder); muted once a makeup child has been spawned.
        const anyPartial = po.jobs.some(j => (j.shortfallUnits ?? 0) > 0)
        const needsMakeup = po.jobs.some(j => (j.shortfallUnits ?? 0) > 0 && !j.hasRemainder)
        return (
          <div key={po._id} className="bg-white rounded-lg p-3 shadow-sm space-y-2">
            <div className="flex justify-between items-baseline gap-2">
              <button onClick={() => setOpen(open === po._id ? null : po._id)} className="text-sm font-medium text-gray-900 text-left">
                {po.poNumber || '(no PO#)'} <span className="text-gray-400">▾</span>
              </button>
              <div className="flex items-center gap-1.5 shrink-0">
                {anyPartial && (
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${needsMakeup ? 'bg-orange-100 text-orange-700' : 'bg-gray-100 text-gray-500'}`}>
                    {needsMakeup ? 'PARTIAL ⚠' : 'PARTIAL · More jobs created'}
                  </span>
                )}
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.tag}`}>{risk.label}</span>
              </div>
            </div>
            <p className="text-xs text-gray-400">{po.clientName} · dispatch by {dateVal(po.dispatchTargetDate)}</p>
            <div className="flex items-center gap-2">
              <div className="flex-1"><Bar pct={pct} cls={risk.bar} /></div>
              <span className="text-xs font-semibold text-gray-700 tabular-nums w-9 text-right">{pct}%</span>
            </div>
            <p className="text-[11px] text-gray-400">{done}/{total} tasks done · {po.jobs.length} job{po.jobs.length === 1 ? '' : 's'}</p>
            {open === po._id && (
              <div className="pt-1 space-y-2 border-t">
                {po.jobs.map(j => {
                  const jp = pctOf(j.tasks)
                  const short = j.shortfallUnits ?? 0
                  return (
                    <div key={j.jobId} className="pt-2 space-y-1">
                      <div className="flex justify-between items-baseline">
                        <p className="text-xs text-gray-700">{j.shortId ? `${j.shortId} · ` : ''}{j.skuLabel ?? j.variety ?? '—'}{j.packSizeGrams ? ` · ${fmtPack(j.packSizeGrams)}` : ''}</p>
                        <span className="text-[11px] text-gray-500 tabular-nums">{jp}%</span>
                      </div>
                      <Bar pct={jp} cls={risk.bar} />
                      {j.currentTask ? (
                        <p className="text-[11px] text-gray-500">
                          ▸ {TASK_DISPLAY[j.currentTask.taskType] ?? j.currentTask.taskType}
                          <span className="text-gray-400"> · {ageOf(j.currentTask.since)}</span>
                        </p>
                      ) : (
                        <p className="text-[11px] text-gray-400">{j.status}</p>
                      )}
                      {j.stageTallies && j.stageTallies.length > 0 && (
                        <div className="text-[11px] text-gray-600 tabular-nums space-y-0.5 pt-0.5">
                          {j.stageTallies.map(s => (
                            <div key={s.taskType} className="flex justify-between gap-2">
                              <span>{s.label}</span>
                              <span>{s.count}/{j.targetUnits ?? 0}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {short > 0 && (
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-100 text-red-700">
                            SHORT {short} ({j.packedUnits ?? 0}/{j.targetUnits ?? 0})
                          </span>
                          {j.hasRemainder ? (
                            <span className="text-[10px] text-gray-400">remainder job created</span>
                          ) : isManager ? (
                            <button
                              onClick={() => produceRemainder(j.jobId)}
                              disabled={busy === j.jobId}
                              className="text-[11px] font-medium text-blue-600 disabled:text-gray-300"
                            >
                              {busy === j.jobId ? 'Creating…' : 'Produce remainder →'}
                            </button>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
