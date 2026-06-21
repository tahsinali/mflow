import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { apiGet, apiPost } from '../api/client'

interface EligibleJob {
  _id: string; shortId?: string; clientName?: string; clientGstin?: string; clientSku?: string
  product?: string; batchCode?: string; packedUnits?: number; targetUnits?: number; cartonCount?: number
}

export default function CreateChallanPage() {
  const nav = useNavigate()
  const [jobs, setJobs] = useState<EligibleJob[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => { apiGet<EligibleJob[]>('/challans/eligible').then(setJobs).catch(e => setErr(String(e.message ?? e))) }, [])

  // First selection locks the client; only same-client jobs stay pickable.
  const lockedClient = (() => {
    for (const j of jobs) if (selected.has(j._id)) return j.clientGstin ?? null
    return null
  })()

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const create = async () => {
    setErr(''); setCreating(true)
    try {
      const c = await apiPost<{ _id: string }>('/challans', { jobIds: [...selected] })
      nav(`/challans/${c._id}`)
    } catch (e: any) { setErr(String(e.message ?? e)) } finally { setCreating(false) }
  }

  const inp = 'border border-gray-200 rounded px-2 py-1 text-sm'

  return (
    <div className="min-h-screen bg-gray-50 p-4 max-w-md mx-auto space-y-3">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900">Create Challan</h1>
      </div>
      <p className="text-xs text-gray-400">Pick packed jobs for one client to ship together.</p>
      {err && <p className="text-xs text-red-600 break-words">{err}</p>}

      <div className="space-y-2">
        {jobs.map(j => {
          const otherClient = lockedClient !== null && j.clientGstin !== lockedClient && !selected.has(j._id)
          const partial = (j.packedUnits ?? 0) < (j.targetUnits ?? 0)
          return (
            <label key={j._id}
              className={`flex items-start gap-2 bg-white rounded border p-2 ${otherClient ? 'opacity-40' : ''}`}>
              <input type="checkbox" className="mt-1" checked={selected.has(j._id)} disabled={otherClient}
                onChange={() => toggle(j._id)} />
              <div className="min-w-0">
                <p className="text-sm text-gray-900">{j.shortId ? `${j.shortId} · ` : ''}{j.product}</p>
                <p className="text-[11px] text-gray-400 font-mono">{j.clientName} · {j.clientSku} · {j.packedUnits ?? 0} units{j.batchCode ? ` · ${j.batchCode}` : ''}</p>
                {partial && <p className="text-[11px] text-amber-600">⚠ not all units packed ({j.packedUnits ?? 0}/{j.targetUnits ?? 0}) — ship anyway?</p>}
              </div>
            </label>
          )
        })}
        {jobs.length === 0 && !err && <p className="text-xs text-gray-400">No packed jobs awaiting dispatch.</p>}
      </div>

      <button onClick={create} disabled={creating || selected.size === 0}
        className={`${inp} w-full bg-blue-600 text-white disabled:opacity-50`}>
        {creating ? 'Creating…' : `Create draft challan (${selected.size})`}
      </button>
    </div>
  )
}
