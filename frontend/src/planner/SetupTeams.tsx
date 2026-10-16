import { useState } from 'react'
import { apiDelete, apiPost, apiPut } from '../api/client'
import { WEEKDAY, type SetupResponse, type Team } from './types'
import { isGuest, personName } from './view'
import PersonPicker from './PersonPicker'
import NumberField from './NumberField'
import { btn, btnPrimary, eyebrow, field } from './ui'

type Run = (fn: () => Promise<unknown>) => Promise<boolean>
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]
const blank = (): Omit<Team, 'id'> & { id?: string } => ({ name: '', members: [], hours: [8, 8, 8, 8, 8, 8, 8], buffer: null, sort: 0 })

// Crews: who is in each, and the hours used for people NOT in MFlow (employees' hours come from HR: their
// own shift length and weekly off day).
export default function SetupTeams({ data, run }: { data: SetupResponse; run: Run }) {
  const names = new Map(data.people.map(p => [p.userId, p.name]))
  const [draft, setDraft] = useState<(Omit<Team, 'id'> & { id?: string }) | null>(null)
  const save = async () => {
    if (!draft) return
    const body = { name: draft.name, members: draft.members, hours: draft.hours, buffer: draft.buffer, sort: draft.sort }
    if (await run(() => (draft.id ? apiPut(`/planner/teams/${draft.id}`, body) : apiPost('/planner/teams', body)))) setDraft(null)
  }
  // An employee's own hours from HR (shift length + weekly off day); others use the team's hours below.
  const hoursText = (m: string) => {
    if (isGuest(m)) return 'not in MFlow · team hours'
    const h = data.hr[m]
    if (!h) return 'no hours in HR yet · team hours'
    return `${h.dailyHours} h a day${h.weeklyOffDay != null ? `, off ${WEEKDAY[h.weeklyOffDay]}` : ', no weekly off day set in HR'} (from HR)`
  }
  const move = async (i: number, by: -1 | 1) => {
    const ids = data.teams.map(t => t.id)
    ;[ids[i], ids[i + by]] = [ids[i + by], ids[i]]
    await run(() => apiPost('/planner/teams/order', { ids }))
  }
  const remove = async (id: string) => { if (window.confirm('Remove this team? Its families stay, with no team.')) await run(() => apiDelete(`/planner/teams/${id}`)) }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-ink-faint">Each employee’s working hours come from HR (their shift length and weekly off day). The hours here are for people not in MFlow on that team.</p>
      {data.teams.length > 1 && <p className="text-xs text-ink-faint">The order here is the order of the team lanes on each day of the rhythm. Use ↑ ↓ to move a team.</p>}
      {data.teams.map((t, i) => (
        <div key={t.id} className="flex flex-wrap items-start justify-between gap-2 rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg">
          <div className="min-w-0">
            <h3 className="font-display text-base font-bold">{t.name}</h3>
            {t.members.length ? (
              <ul className="mt-1 flex flex-col gap-0.5 text-sm">
                {t.members.map(m => <li key={m}><b>{personName(m, names)}</b> <span className="text-xs text-ink-soft">· {hoursText(m)}</span></li>)}
              </ul>
            ) : <p className="text-sm text-ink-faint">Nobody yet</p>}
            <p className="mt-1.5 text-xs text-ink-soft"><span className="font-bold">Buffer:</span> {t.buffer ? `${WEEKDAY[t.buffer.weekday]}, ${t.buffer.hours} h kept free` : 'none'}</p>
            {t.members.some(m => isGuest(m) || !data.hr[m]) && (
              <p className="mt-1.5 text-xs text-ink-soft"><span className="font-bold">People not in MFlow / without HR hours:</span> {DAY_ORDER.map(d => `${WEEKDAY[d]} ${t.hours[d] ? `${t.hours[d]} h` : 'off'}`).join(' · ')}</p>
            )}
          </div>
          <div className="flex gap-2">
            <button type="button" className={`${btn} px-2.5`} aria-label={`Move ${t.name} up`} disabled={i === 0} onClick={() => void move(i, -1)}>↑</button>
            <button type="button" className={`${btn} px-2.5`} aria-label={`Move ${t.name} down`} disabled={i === data.teams.length - 1} onClick={() => void move(i, 1)}>↓</button>
            <button type="button" className={btn} onClick={() => setDraft({ ...t })}>Edit</button>
            <button type="button" className={`${btn} text-bad`} onClick={() => void remove(t.id)}>Remove</button>
          </div>
        </div>
      ))}
      {!draft && <button type="button" className={`${btn} self-start`} onClick={() => setDraft(blank())}>+ Add a team</button>}
      {draft && (
        <form className="flex flex-col gap-3 rounded-2xl border border-accent bg-surface-solid p-3.5" onSubmit={e => { e.preventDefault(); void save() }}>
          <h3 className="font-display text-base font-bold">{draft.id ? 'Edit team' : 'New team'}</h3>
          <label className={`flex max-w-xs flex-col gap-1 ${eyebrow}`}>Name
            <input className={field} value={draft.name} maxLength={40} placeholder="e.g. Small items" onChange={e => setDraft({ ...draft, name: e.target.value })} />
          </label>
          <div className="flex max-w-xl flex-col gap-1.5"><span className={eyebrow}>Members</span>
            <PersonPicker people={data.people} guests={data.guests} value={draft.members} onChange={m => setDraft({ ...draft, members: m })} />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Buffer day
              <select className={field} value={draft.buffer ? draft.buffer.weekday : ''}
                onChange={e => setDraft({ ...draft, buffer: e.target.value === '' ? null : { weekday: Number(e.target.value), hours: draft.buffer?.hours || 4 } })}>
                <option value="">No buffer</option>
                {DAY_ORDER.map(d => <option key={d} value={d}>{WEEKDAY[d]}</option>)}
              </select>
            </label>
            {draft.buffer && (
              <label className={`flex flex-col gap-1 ${eyebrow}`}>Hours kept free
                <NumberField min={0.5} max={24} step={0.5} className={`${field} w-20`} value={draft.buffer.hours}
                  onValue={n => setDraft(d => d && d.buffer ? { ...d, buffer: { ...d.buffer, hours: n } } : d)} />
              </label>
            )}
            <span className="pb-1 text-xs text-ink-faint">Hours of the team’s day left empty for overflow and catch-up.</span>
          </div>
          <div className="flex flex-col gap-1.5"><span className={eyebrow}>Hours for people not in MFlow (0 = off)</span>
            <div className="flex flex-wrap gap-2">
              {DAY_ORDER.map(d => (
                <label key={d} className="flex flex-col items-center gap-1 text-xs font-bold text-ink-soft">{WEEKDAY[d]}
                  <NumberField min={0} max={24} step={0.5} className={`${field} w-16 text-center`} value={draft.hours[d]}
                    onValue={n => setDraft(x => { if (!x) return x; const h = [...x.hours]; h[d] = n; return { ...x, hours: h } })} />
                </label>
              ))}
            </div>
          </div>
          <div className="flex gap-2">
            <button type="submit" className={btnPrimary} disabled={!draft.name.trim()}>{draft.id ? 'Save' : 'Add team'}</button>
            <button type="button" className={btn} onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </form>
      )}
    </div>
  )
}
