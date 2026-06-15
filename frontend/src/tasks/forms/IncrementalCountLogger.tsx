import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiDelete } from '../../api/client'

interface Tally { _id: string; count: number; loggedByName?: string; createdAt: string }

interface Props {
  jobId: string
  taskType: string
  target: number | null
  onTotalChange?: (total: number) => void
}

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

// Poolable count logger: many workers add increments toward one shared target, each
// entry self-stamped by tapping their name (per-entry attribution). Entries persist to
// PackTally so progress survives reloads and the intermittent (hourly) logging cadence.
export default function IncrementalCountLogger({ jobId, taskType, target, onTotalChange }: Props) {
  const [tallies, setTallies] = useState<Tally[]>([])
  const [roster, setRoster] = useState<string[]>([])
  const [count, setCount] = useState<number | ''>('')
  const [busy, setBusy] = useState(false)

  const load = () => apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=${taskType}`).then(setTallies).catch(() => {})
  useEffect(() => {
    load()
    apiGet<string[]>('/users/roster').then(setRoster).catch(() => setRoster([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, taskType])

  const total = tallies.reduce((s, t) => s + t.count, 0)
  useEffect(() => { onTotalChange?.(total) }, [total]) // eslint-disable-line react-hooks/exhaustive-deps

  const add = async (name: string) => {
    if (count === '' || Number(count) <= 0) return
    setBusy(true)
    try { await apiPost('/pack-tally', { jobId, taskType, count: Number(count), loggedByName: name }); setCount(''); await load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const del = async (id: string) => {
    setBusy(true)
    try { await apiDelete(`/pack-tally/${id}`); await load() } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  const over = target != null && total > target
  const barPct = target && target > 0 ? Math.min(100, (total / target) * 100) : 0

  return (
    <div className="space-y-3">
      {target != null ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Logged <b className="text-gray-900">{total.toLocaleString()}</b> of {target.toLocaleString()} units</span>
            <span className={over ? 'text-amber-700 font-medium' : 'text-gray-500'}>
              {over ? `over by ${total - target}` : `${target - total} to go`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${over ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
        </div>
      ) : (
        <p className="text-xs text-gray-400">No unit target set for this job.</p>
      )}

      {tallies.length > 0 && (
        <div className="space-y-1">
          {tallies.map(t => (
            <div key={t._id} className="flex items-center justify-between text-xs bg-white/70 rounded-md px-3 py-1.5">
              <span className="text-gray-600">+{t.count} · {fmtTime(t.createdAt)}{t.loggedByName ? ' · ' : ''}<b className="text-gray-700">{t.loggedByName ?? ''}</b></span>
              <button onClick={() => del(t._id)} disabled={busy} className="text-red-500">×</button>
            </div>
          ))}
        </div>
      )}

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <label className="block text-xs font-medium text-gray-600">Add count
          <input type="number" min="1" value={count} placeholder="new this round"
            onChange={e => setCount(e.target.value === '' ? '' : Number(e.target.value))}
            className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
        </label>
        <p className="text-[11px] text-gray-500">Who logged this? Tap your name:</p>
        <div className="flex flex-wrap gap-2">
          {(roster.length ? roster : ['Me']).map(n => (
            <button key={n} type="button" onClick={() => add(n)} disabled={busy || count === ''}
              className="text-xs border border-gray-200 bg-white rounded-full px-3 py-1 text-gray-700 disabled:opacity-40">{n}</button>
          ))}
        </div>
      </div>
    </div>
  )
}
