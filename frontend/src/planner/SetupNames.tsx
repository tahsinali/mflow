import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost } from '../api/client'
import { errorText, GUEST_PREFIX } from './view'
import type { Person } from './types'
import { btn, btnPrimary, field } from './ui'

// Names of people not in MFlow (contract labour and the like), as typed into the Who row (Tahsin 2026-11-06). Managers
// rename one (every day that names them follows, past days too) or remove one (off the suggestions; days keep it).
// Employees' names come from HR and are changed there.
interface Names { guests: string[]; removed: string[]; canManage: boolean }
const shown = (id: string) => id.slice(GUEST_PREFIX.length)

export default function SetupNames({ people, onChanged }: { people: Person[]; onChanged: () => void }) {
  const [names, setNames] = useState<Names | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try { setNames(await apiGet<Names>('/planner/names')) } catch { setErr('Could not load the names.') }
  }, [])
  useEffect(() => { void load() }, [load])
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null)
    try { await fn(); setEditing(null); await load(); onChanged() } catch (e) { setErr(errorText(e)) } finally { setBusy(false) }
  }
  if (!names) return <p className="text-sm text-ink-soft">{err ?? 'Loading names…'}</p>
  const card = 'flex flex-col gap-2 rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg'
  const taken = (text: string) => {
    const t = text.replace(/\s+/g, ' ').trim().toLowerCase()
    return people.some(p => p.name.trim().toLowerCase() === t) ? 'That is an employee’s name.' : names.guests.some(g => shown(g).toLowerCase() === t && g !== editing?.id) ? 'That name is already on the list: the two will be merged into one.' : null
  }
  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <p className="text-xs text-ink-faint">People not in MFlow, as they were typed into the Who row. Employees come from HR and are renamed there.{!names.canManage && ' Only the plant manager and the ops manager can rename or remove a name.'}</p>
      {err && <p role="alert" className="text-xs text-bad">{err}</p>}
      <section className={card}>
        <h3 className="font-display text-base font-bold">On the suggestions</h3>
        {!names.guests.length && <p className="text-sm text-ink-faint">No names yet.</p>}
        <ul className="flex flex-col divide-y divide-line-soft">
          {names.guests.map(g => (
            <li key={g} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
              {editing?.id === g ? (
                <form className="flex flex-1 flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); if (editing.text.trim()) void act(() => apiPost('/planner/names/rename', { from: g, to: editing.text })) }}>
                  <input autoFocus className={`${field} min-w-0 flex-1`} maxLength={40} aria-label={`New name for ${shown(g)}`} value={editing.text} onChange={e => setEditing({ id: g, text: e.target.value })} />
                  <button type="submit" className={btnPrimary} disabled={busy || !editing.text.trim()}>Rename</button>
                  <button type="button" className={btn} onClick={() => setEditing(null)}>Cancel</button>
                  {taken(editing.text) && <span className="w-full text-xs text-warn">{taken(editing.text)}</span>}
                  <span className="w-full text-xs text-ink-soft">Every day that names {shown(g)} changes, past days too.</span>
                </form>
              ) : (<>
                <b className="text-sm">{shown(g)}</b>
                {names.canManage && (
                  <span className="flex gap-2">
                    <button type="button" className={btn} onClick={() => setEditing({ id: g, text: shown(g) })}>Rename</button>
                    <button type="button" className={`${btn} text-bad`} disabled={busy} title="Take it off the suggestions. Days that name them keep the name."
                      onClick={() => void act(() => apiPost('/planner/names/remove', { name: g, removed: true }))}>Remove</button>
                  </span>
                )}
              </>)}
            </li>
          ))}
        </ul>
      </section>
      {names.removed.length > 0 && (
        <section className={card}>
          <h3 className="font-display text-base font-bold">Removed</h3>
          <p className="text-xs text-ink-faint">Not suggested any more. Days that name them still show the name. Typing one into the Who row again brings it back.</p>
          <ul className="flex flex-col divide-y divide-line-soft">
            {names.removed.map(g => (
              <li key={g} className="flex items-center justify-between gap-2 py-1.5">
                <span className="text-sm text-ink-soft">{shown(g)}</span>
                {names.canManage && <button type="button" className={btn} disabled={busy} onClick={() => void act(() => apiPost('/planner/names/remove', { name: g, removed: false }))}>Put back</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
