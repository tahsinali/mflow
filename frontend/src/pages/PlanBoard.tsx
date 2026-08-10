import { useEffect, useState } from 'react'
import { apiGet, apiPut, apiErrorMessage } from '../api/client'

// Manager's daily [variety, target kg] intent for plan-driven milling (Task 4/5). Progress is
// derived server-side from SubLot — never edited here, only refreshed after a save. v1 is plain
// data only: no warnings, nudges or proposals. Rows are keyed by variety and never reordered —
// per the floor-UI rule, cards/rows must not jump; urgency (if any is ever added) is colour, not
// position.

interface Line { variety: string; targetKg: number }
interface ProgressEntry { producedKg: number; toGoKg: number }
type Progress = Record<string, ProgressEntry>
interface Variety { key: string; name: string }
interface PlanResponse { day: string; lines: Line[]; progress: Progress; varieties: Variety[] }
interface SaveResponse { day: string; lines: Line[]; progress: Progress }

// IST day key, matching the convention used elsewhere on the frontend (AllTasksPage, TaskQueue).
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)

export default function PlanBoard() {
  const [day] = useState(todayIST)
  const [lines, setLines] = useState<Line[]>([])
  const [progress, setProgress] = useState<Progress>({})
  const [varieties, setVarieties] = useState<Variety[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [addKey, setAddKey] = useState('')

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await apiGet<PlanResponse>(`/plan?day=${encodeURIComponent(day)}`)
      setLines(res.lines)
      setProgress(res.progress)
      setVarieties(res.varieties)
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const setTarget = (variety: string, targetKg: number) => {
    setLines(prev => prev.map(l => l.variety === variety ? { ...l, targetKg } : l))
  }

  // Drop a line from today's plan. The list is replaced wholesale on Save, so removing it here and
  // saving persists the removal (no separate delete endpoint needed). Setting target to 0 keeps a
  // deliberate "planned nothing" row; this is the explicit remove.
  const removeLine = (variety: string) => {
    setLines(prev => prev.filter(l => l.variety !== variety))
  }

  const addVariety = () => {
    if (!addKey) return
    setLines(prev => prev.some(l => l.variety === addKey) ? prev : [...prev, { variety: addKey, targetKg: 0 }])
    setAddKey('')
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const res = await apiPut<SaveResponse>('/plan', { day, lines })
      setLines(res.lines)
      setProgress(res.progress)
    } catch (e) {
      setError(apiErrorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const usedVarieties = new Set(lines.map(l => l.variety))
  const options = varieties.filter(v => !usedVarieties.has(v.key))
  const nameFor = (key: string) => varieties.find(v => v.key === key)?.name ?? key

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-2xl mx-auto">
      <div>
        <h1 className="font-semibold text-gray-900 text-lg">Milling Planner</h1>
        <p className="text-xs text-gray-400 mt-0.5">{day} — today's milling target per variety. Progress reflects sub-lots recorded against this plan.</p>
      </div>

      {error && <div className="bg-red-50 text-red-700 text-sm rounded-lg px-3 py-2">{error}</div>}

      <div className="bg-white rounded-lg p-4 shadow-sm">
        {lines.length === 0 && <p className="text-sm text-gray-400">No plan lines yet — add a variety below.</p>}
        <div className="space-y-2">
          {lines.map(line => {
            const p = progress[line.variety] ?? { producedKg: 0, toGoKg: line.targetKg }
            return (
              <div key={line.variety} className="border-t first:border-t-0 pt-2 first:pt-0 flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-gray-800 flex-1 min-w-[8rem]">{nameFor(line.variety)}</span>
                <label className="text-[11px] text-gray-500 flex items-center gap-1">
                  Target
                  <input type="number" min={0} step={1} value={line.targetKg}
                    onChange={e => setTarget(line.variety, Number(e.target.value))}
                    className="w-20 border border-gray-200 rounded px-2 py-1 text-sm text-right tabular-nums" /> kg
                </label>
                <span className="text-xs text-gray-500 whitespace-nowrap">
                  {p.producedKg} kg done · {p.toGoKg} kg to go
                </span>
                <button onClick={() => removeLine(line.variety)} aria-label={`Remove ${nameFor(line.variety)}`}
                  className="text-gray-300 hover:text-red-500 text-lg leading-none px-1">
                  ×
                </button>
              </div>
            )
          })}
        </div>
      </div>

      <div className="bg-white rounded-lg p-4 shadow-sm flex flex-wrap items-center gap-2">
        <select value={addKey} onChange={e => setAddKey(e.target.value)}
          className="border border-gray-200 rounded px-2 py-1 text-sm flex-1 min-w-[10rem]">
          <option value="">Add variety…</option>
          {options.map(v => <option key={v.key} value={v.key}>{v.name}</option>)}
        </select>
        <button onClick={addVariety} disabled={!addKey}
          className="bg-white border border-gray-300 text-gray-700 rounded px-3 py-1 text-xs font-semibold disabled:opacity-40">
          Add variety
        </button>
      </div>

      <button onClick={save} disabled={saving}
        className="bg-gray-900 text-white rounded px-4 py-2 text-sm font-semibold disabled:opacity-40">
        {saving ? 'Saving…' : 'Save plan'}
      </button>
    </div>
  )
}
