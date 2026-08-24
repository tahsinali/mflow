import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'

interface TaskRow { taskType: string; dueDate: string | null; status: string; flag: string }
interface JobRow { jobId: string; variety: string | null; status: string; tasks: TaskRow[] }
interface Rec { generatedAt?: string; riskLevel?: string; summary?: string; actions?: { text: string; urgency: string }[] }
interface MonitorRow {
  _id: string; poNumber?: string; clientName?: string; dispatchTargetDate?: string; riskLevel: string
  jobs: JobRow[]; recommendation: Rec | null; recommendationStale: boolean
}

const RISK: Record<string, { label: string; cls: string }> = {
  behind: { label: 'BEHIND', cls: 'bg-bad-soft text-bad' },
  at_risk: { label: 'AT RISK', cls: 'bg-warn-soft text-warn' },
  on_track: { label: 'ON TRACK', cls: 'bg-good-soft text-good' },
}
const FLAG: Record<string, string> = { overdue: 'text-bad', at_risk: 'text-warn', on_track: 'text-ink-faint' }
const dateVal = (d?: string | null) => (d ? d.slice(0, 10) : '—')

export default function PoMonitorPage() {
  const nav = useNavigate()
  const [rows, setRows] = useState<MonitorRow[]>([])
  const [open, setOpen] = useState<string | null>(null)

  const load = async () => setRows(await apiGet<MonitorRow[]>('/po/monitor'))
  useEffect(() => { load() }, [])

  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const recommend = async (id: string) => {
    setBusy(id); setErr(null)
    try { await apiPost(`/po/${id}/recommend`); await load() }
    catch { setErr("Couldn't get recommendations — check the backend connection.") }
    finally { setBusy(null) }
  }

  return (
    <div className="min-h-screen bg-surface-alt p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-ink">Sales Order Monitor</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-ink-soft">← Admin</button>
      </div>
      {err && <p className="text-xs text-bad">{err}</p>}
      {rows.length === 0 && <p className="text-sm text-ink-faint">No active Sales Orders.</p>}
      {rows.map(po => {
        const risk = RISK[po.riskLevel] ?? RISK.on_track
        return (
          <div key={po._id} className="bg-surface rounded-lg p-3 shadow-sm space-y-1">
            <div className="flex justify-between items-baseline">
              <button onClick={() => setOpen(open === po._id ? null : po._id)} className="text-sm font-medium text-ink text-left">
                {po.poNumber || '(no PO#)'} <span className="text-ink-faint">▾</span>
              </button>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.cls}`}>{risk.label}</span>
            </div>
            <p className="text-xs text-ink-faint">{po.clientName} · dispatch by {dateVal(po.dispatchTargetDate)}</p>
            {open === po._id && (
              <div className="pt-1 space-y-2">
                {po.jobs.map(j => (
                  <div key={j.jobId} className="border-t pt-1">
                    <p className="text-xs text-ink-soft">{j.variety ?? '—'} · {j.status}</p>
                    <ul className="text-[11px]">
                      {j.tasks.map((t, i) => (
                        <li key={i} className={FLAG[t.flag] ?? 'text-ink-faint'}>
                          {t.taskType} · {t.status} · due {dateVal(t.dueDate)}{t.flag !== 'on_track' ? ` · ${t.flag}` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                <div className="border-t pt-2">
                  {po.recommendation ? (
                    <div className="space-y-1">
                      <p className="text-[11px] text-ink-soft">{po.recommendation.summary}
                        {po.recommendationStale && <span className="ml-1 text-warn">(stale — refresh)</span>}</p>
                      <ul className="text-[11px] text-ink-soft list-disc ml-4">
                        {(po.recommendation.actions ?? []).map((a, i) => (
                          <li key={i}>
                            <b className={a.urgency === 'high' ? 'text-bad' : a.urgency === 'medium' ? 'text-warn' : 'text-ink-soft'}>[{a.urgency}]</b> {a.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : <p className="text-[11px] text-ink-faint">No recommendations yet.</p>}
                  <button onClick={() => recommend(po._id)} disabled={busy === po._id}
                    className="text-xs text-accent mt-1 disabled:opacity-50">
                    {busy === po._id ? 'Thinking…' : po.recommendation ? 'Refresh recommendations' : 'Get recommendations'}</button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
