import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiErrorMessage } from '../api/client'

// Plan-driven milling (Task 10/11): the QM's held-flour disposition queue. Every group a QM held
// on FlourQcQueue must eventually be dispositioned — released back into the drawable pool with a
// correction note, or discarded as waste (the grain was genuinely consumed, so it is NOT returned
// to stock). Both actions require a note the backend rejects empty — the same food-safety-decision-
// must-be-justified idiom as the hold reason itself. Mirrors HeldJobsPage's required-reason-before-
// action pattern.

interface HeldGroup { variety: string; day: string; lotCount: number; totalKg: number; holdReason?: string }

const keyOf = (g: { variety: string; day: string }) => `${g.variety}::${g.day}`

export default function FlourHeld() {
  const [groups, setGroups] = useState<HeldGroup[]>([])
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = async () => {
    setError(null)
    try {
      setGroups(await apiGet<HeldGroup[]>('/production/held'))
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const setNote = (key: string, note: string) => setNotes(prev => ({ ...prev, [key]: note }))

  const act = async (g: HeldGroup, action: 'release' | 'discard') => {
    const key = keyOf(g)
    const note = (notes[key] ?? '').trim()
    if (!note) return
    setBusyKey(key)
    setError(null)
    try {
      await apiPost(`/production/held/${action}`, { variety: g.variety, day: g.day, note })
      setNotes(prev => { const next = { ...prev }; delete next[key]; return next })
      await load()
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setBusyKey(null)
    }
  }

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div className="flex justify-between items-baseline">
        <h1 className="font-semibold text-gray-900 text-lg">Held Flour</h1>
        {groups.length > 0 && <span className="text-sm text-red-600 font-medium">{groups.length} held</span>}
      </div>
      <p className="text-xs text-gray-400 -mt-2">
        Groups pulled aside by a QC hold. Release with a correction note to put them back in the
        drawable pool, or discard as waste — grain already consumed is not returned to stock.
      </p>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}

      {groups.length === 0 ? (
        <div className="bg-white rounded-lg p-6 shadow-sm text-center">
          <p className="text-sm text-gray-500">Nothing held. 🎉</p>
        </div>
      ) : (
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
          {groups.map(g => {
            const key = keyOf(g)
            const note = notes[key] ?? ''
            const busy = busyKey === key
            return (
              <div key={key} className="border-t first:border-t-0 pt-3 first:pt-0 space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium text-gray-900">{g.variety} <span className="text-xs text-gray-400 font-normal">{g.day}</span></span>
                  <span className="text-xs text-gray-500">{g.lotCount} lot{g.lotCount === 1 ? '' : 's'} · {g.totalKg} kg</span>
                </div>
                {g.holdReason && <p className="text-xs text-red-700">Held: {g.holdReason}</p>}

                <div className="flex flex-wrap items-center gap-2">
                  <input type="text" placeholder="Disposition note (required)" value={note}
                    onChange={e => setNote(key, e.target.value)}
                    className="flex-1 min-w-[10rem] border border-gray-200 rounded px-2 py-1.5 text-sm" />
                  <button onClick={() => act(g, 'release')} disabled={busy || !note.trim()}
                    className="bg-green-700 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                    {busy ? 'Saving…' : 'Release with correction'}
                  </button>
                  <button onClick={() => act(g, 'discard')} disabled={busy || !note.trim()}
                    className="bg-red-600 text-white rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-40">
                    {busy ? 'Saving…' : 'Discard as waste'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
