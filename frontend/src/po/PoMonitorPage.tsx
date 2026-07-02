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
  behind: { label: 'BEHIND', cls: 'bg-red-100 text-red-700' },
  at_risk: { label: 'AT RISK', cls: 'bg-amber-100 text-amber-700' },
  on_track: { label: 'ON TRACK', cls: 'bg-green-100 text-green-700' },
}
const FLAG: Record<string, string> = { overdue: 'text-red-600', at_risk: 'text-amber-600', on_track: 'text-gray-400' }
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
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Sales Order Monitor</h1>
        <button onClick={() => nav('/admin')} className="text-sm text-gray-500">← Admin</button>
      </div>
      {err && <p className="text-xs text-red-600">{err}</p>}
      {rows.length === 0 && <p className="text-sm text-gray-400">No active Sales Orders.</p>}
      {rows.map(po => {
        const risk = RISK[po.riskLevel] ?? RISK.on_track
        return (
          <div key={po._id} className="bg-white rounded-lg p-3 shadow-sm space-y-1">
            <div className="flex justify-between items-baseline">
              <button onClick={() => setOpen(open === po._id ? null : po._id)} className="text-sm font-medium text-gray-900 text-left">
                {po.poNumber || '(no PO#)'} <span className="text-gray-400">▾</span>
              </button>
              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${risk.cls}`}>{risk.label}</span>
            </div>
            <p className="text-xs text-gray-400">{po.clientName} · dispatch by {dateVal(po.dispatchTargetDate)}</p>
            {open === po._id && (
              <div className="pt-1 space-y-2">
                {po.jobs.map(j => (
                  <div key={j.jobId} className="border-t pt-1">
                    <p className="text-xs text-gray-700">{j.variety ?? '—'} · {j.status}</p>
                    <ul className="text-[11px]">
                      {j.tasks.map((t, i) => (
                        <li key={i} className={FLAG[t.flag] ?? 'text-gray-400'}>
                          {t.taskType} · {t.status} · due {dateVal(t.dueDate)}{t.flag !== 'on_track' ? ` · ${t.flag}` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                <div className="border-t pt-2">
                  {po.recommendation ? (
                    <div className="space-y-1">
                      <p className="text-[11px] text-gray-700">{po.recommendation.summary}
                        {po.recommendationStale && <span className="ml-1 text-amber-600">(stale — refresh)</span>}</p>
                      <ul className="text-[11px] text-gray-600 list-disc ml-4">
                        {(po.recommendation.actions ?? []).map((a, i) => (
                          <li key={i}>
                            <b className={a.urgency === 'high' ? 'text-red-600' : a.urgency === 'medium' ? 'text-amber-600' : 'text-gray-500'}>[{a.urgency}]</b> {a.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : <p className="text-[11px] text-gray-400">No recommendations yet.</p>}
                  <button onClick={() => recommend(po._id)} disabled={busy === po._id}
                    className="text-xs text-blue-600 mt-1 disabled:opacity-50">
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
