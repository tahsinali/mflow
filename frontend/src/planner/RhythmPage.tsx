import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiDelete, apiGet, apiPost, apiPut } from '../api/client'
import SegmentedControl from '../ui/SegmentedControl'
import { STEP_LABEL, WEEKDAY, FILLING_LABEL, type RhythmSlot, type SetupResponse, type SlotHow, type Step } from './types'
import { errorText, fmtHours, personName } from './view'
import PersonPicker from './PersonPicker'
import SetupFamilies from './SetupFamilies'
import SetupTeams from './SetupTeams'
import SetupMachines from './SetupMachines'
import NumberField from './NumberField'
import { btn, btnPrimary, eyebrow, field } from './ui'

// The weekly rhythm and the planner's set-up (rhythm plan, decisions 4, 9, 10). The rhythm is built here and
// only here; "Fill from rhythm" on the plan turns it into a week's plan.
type Tab = 'rhythm' | 'families' | 'teams' | 'machines'
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]   // Mon … Sun

export default function RhythmPage() {
  const [data, setData] = useState<SetupResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('rhythm')
  const load = useCallback(async () => {
    try { setData(await apiGet<SetupResponse>('/planner/setup')); setErr(null) }
    catch { setErr('Could not load the rhythm. Check the connection and reload.') }
  }, [])
  useEffect(() => { void load() }, [load])
  // Every save reloads the whole set-up: it is small, and one source of truth beats patching local copies.
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); return true } catch (e) { setErr(errorText(e)); return false }
  }, [load])

  if (!data) return <div className="p-4 text-sm text-ink-soft">{err ?? 'Loading the rhythm…'}</div>
  return (
    <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-4 p-4 text-ink">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight">Weekly rhythm</h1>
          <p className="text-xs text-ink-faint">The standing pattern for each weekday. Fill from rhythm on the plan uses it for any dates you open; edits on the plan stay on their date and never change the rhythm.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/task-planner" className={btn}>← Back to the plan</Link>
          <SegmentedControl options={[{ value: 'rhythm', label: 'Rhythm' }, { value: 'families', label: 'Families' }, { value: 'teams', label: 'Teams' }, { value: 'machines', label: 'Machines' }]}
            value={tab} onChange={setTab} />
        </div>
      </header>
      {err && <p role="alert" className="text-xs text-bad">{err}</p>}
      {(!data.teams.length || !data.families.length) && tab === 'rhythm' && (
        <p className="rounded-xl border border-dashed border-line p-3 text-sm text-ink-soft">
          Start with {!data.teams.length ? <button type="button" className="font-bold text-accent-ink underline" onClick={() => setTab('teams')}>Teams</button> : null}
          {!data.teams.length && !data.families.length ? ' and ' : ''}
          {!data.families.length ? <button type="button" className="font-bold text-accent-ink underline" onClick={() => setTab('families')}>Families</button> : null}, then add slots here.
        </p>
      )}
      {tab === 'rhythm' && <RhythmTab data={data} run={run} />}
      {tab === 'families' && <SetupFamilies data={data} run={run} onMachines={() => setTab('machines')} />}
      {tab === 'teams' && <SetupTeams data={data} run={run} />}
      {tab === 'machines' && <SetupMachines data={data} run={run} />}
    </div>
  )
}

type Run = (fn: () => Promise<unknown>) => Promise<boolean>
type Draft = Omit<RhythmSlot, 'id'> & { id?: string; team: string | null }

function RhythmTab({ data, run }: { data: SetupResponse; run: Run }) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [alsoOn, setAlsoOn] = useState<number[]>([])        // copy the slot being saved to these weekdays too
  const [copyFrom, setCopyFrom] = useState<number | null>(null)  // the day whose 'Copy day to…' panel is open
  useEffect(() => { setAlsoOn([]) }, [draft?.id, draft?.kind])
  const fam = (id: string | null) => data.families.find(f => f.id === id)
  const lanes = [...data.teams.map(t => ({ id: t.id as string | null, name: t.name })), ...(data.families.some(f => !f.teamId) ? [{ id: null, name: 'No team' }] : [])]
  const famsOf = (teamId: string | null) => data.families.filter(f => (f.teamId ?? null) === teamId)
  const slotText = (s: RhythmSlot) => {
    if (s.kind === 'routine') return s.task ?? ''
    const f = fam(s.familyId)
    const where = s.step === 'filling_casing' ? (s.how === 'hand' ? ' by hand' : ` on ${FILLING_LABEL[s.how].replace(' machine', '')}`) : ''
    return `${STEP_LABEL[s.step as Step]} · ${f?.name ?? 'removed family'}${where}`
  }
  const startWork = (weekday: number, team: string | null) => {
    const f = famsOf(team)[0]
    if (!f) return
    setDraft({ weekday, kind: 'work', team, familyId: f.id, step: 'filling_casing', how: f.filling === 'hand' ? 'hand' : f.filling, task: null, assignees: [], hours: 4 })
  }
  const save = async () => {
    if (!draft) return
    const body = { weekday: draft.weekday, kind: draft.kind, familyId: draft.kind === 'work' ? draft.familyId : null, step: draft.kind === 'work' ? draft.step : null,
      how: draft.kind === 'work' ? draft.how : 'hand', task: draft.kind === 'routine' ? draft.task : null, assignees: draft.assignees, hours: draft.hours }
    const copies = alsoOn.filter(d => d !== draft.weekday)
    if (await run(async () => {
      await (draft.id ? apiPut(`/planner/rhythm/${draft.id}`, body) : apiPost('/planner/rhythm', body))
      for (const weekday of copies) await apiPost('/planner/rhythm', { ...body, weekday })
    })) setDraft(null)
  }
  const remove = async () => { if (draft?.id && await run(() => apiDelete(`/planner/rhythm/${draft.id}`))) setDraft(null) }

  // An employee's own shift length and weekly off day from HR; people not in MFlow use their team's hours.
  const cap = (person: string, weekday: number) => {
    const h = data.hr[person]
    if (h) return h.weeklyOffDay === weekday ? 0 : h.dailyHours
    return data.teams.find(t => t.members.includes(person))?.hours[weekday] ?? 8
  }
  const loadOn = (weekday: number) => {
    const by = new Map<string, number>()
    // Hand slots: the hours are each person's. Machine slots: machine hours, shared by the people on it.
    for (const s of data.rhythm) if (s.weekday === weekday) for (const a of s.assignees) by.set(a, (by.get(a) ?? 0) + (s.how === 'hand' ? s.hours : s.hours / s.assignees.length))
    return [...by].sort((a, b) => personName(a[0], names).localeCompare(personName(b[0], names)))
  }
  const SlotButton = ({ s }: { s: RhythmSlot }) => (
    <button type="button" onClick={() => setDraft({ ...s, team: fam(s.familyId)?.teamId ?? null })}
      className={`flex w-full flex-col items-start gap-0.5 rounded-xl border px-2 py-1.5 text-left text-xs hover:border-accent ${s.kind === 'routine' ? 'border-dashed' : ''} ${draft?.id === s.id ? 'border-accent outline-2 outline-accent' : 'border-line'} bg-surface-solid`}>
      <span className="font-bold">{slotText(s)}</span>
      <span className="text-[11px] text-ink-soft">{s.assignees.length ? s.assignees.map(a => personName(a, names)).join(', ') : 'nobody yet'} · {fmtHours(s.hours)} h</span>
    </button>
  )
  return (
    <div className="flex flex-col gap-3">
      {draft && <SlotEditor data={data} draft={draft} setDraft={setDraft} alsoOn={alsoOn} setAlsoOn={setAlsoOn} onSave={() => void save()} onRemove={draft.id ? () => void remove() : undefined} onCancel={() => setDraft(null)} />}
      <div className="overflow-x-auto rounded-2xl border border-line bg-surface p-3 backdrop-blur-lg">
        <div className="grid min-w-[1050px] grid-cols-7 gap-2">
          {DAY_ORDER.map(wd => (
            <div key={wd} className="flex min-w-0 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-1 border-b border-line pb-1">
                <h3 className="font-display text-sm font-bold">{WEEKDAY[wd]}</h3>
                {data.rhythm.some(s => s.weekday === wd) && (
                  <button type="button" className="text-[11px] font-bold text-accent-ink underline decoration-line underline-offset-2" onClick={() => setCopyFrom(copyFrom === wd ? null : wd)}>Copy day to…</button>
                )}
              </div>
              {copyFrom === wd && <CopyDay from={wd} onDone={() => setCopyFrom(null)} run={run} />}
              {lanes.map(l => {
                const off = l.id !== null && (data.teams.find(t => t.id === l.id)?.hours[wd] ?? 0) === 0
                const slots = data.rhythm.filter(s => s.kind === 'work' && s.weekday === wd && (fam(s.familyId)?.teamId ?? null) === l.id)
                return (
                  <div key={String(l.id)} className="flex flex-col gap-1">
                    <span className={eyebrow}>{l.name}</span>
                    {off && !slots.length ? <span className="text-center text-[11px] text-ink-faint">Off</span> : (
                      <>
                        {slots.map(s => <SlotButton key={s.id} s={s} />)}
                        {famsOf(l.id).length > 0 && <button type="button" className="rounded-xl border border-dashed border-line py-1 text-[11px] text-ink-faint hover:text-ink" onClick={() => startWork(wd, l.id)}>+ slot</button>}
                      </>
                    )}
                  </div>
                )
              })}
              <span className={eyebrow}>Routine</span>
              {data.rhythm.filter(s => s.kind === 'routine' && s.weekday === wd).map(s => <SlotButton key={s.id} s={s} />)}
              <button type="button" className="rounded-xl border border-dashed border-line py-1 text-[11px] text-ink-faint hover:text-ink"
                onClick={() => setDraft({ weekday: wd, kind: 'routine', team: null, familyId: null, step: null, how: 'hand', task: '', assignees: [], hours: 1 })}>+ routine task</button>
              <div className="mt-1 flex flex-col gap-0.5 border-t border-line pt-1.5 text-[11px]">
                {loadOn(wd).map(([p, h]) => (
                  <span key={p} className={`flex justify-between gap-1 ${h > cap(p, wd) ? 'font-bold text-bad' : 'text-ink-soft'}`}>
                    <span className="truncate">{personName(p, names)}</span><span className="font-mono">{fmtHours(h)} / {fmtHours(cap(p, wd))} h</span>
                  </span>
                ))}
                {!loadOn(wd).length && <span className="text-ink-faint">Nobody planned</span>}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function SlotEditor({ data, draft, setDraft, alsoOn, setAlsoOn, onSave, onRemove, onCancel }: {
  data: SetupResponse; draft: Draft; setDraft: (d: Draft) => void; alsoOn: number[]; setAlsoOn: (d: number[]) => void
  onSave: () => void; onRemove?: () => void; onCancel: () => void
}) {
  const f = data.families.find(x => x.id === draft.familyId)
  const steps: Step[] = f ? [...f.steps, 'filling_casing'] : ['filling_casing']
  const hows: SlotHow[] = draft.step === 'filling_casing' && f ? (f.filling === 'hand' ? ['hand'] : [f.filling, 'hand']) : ['hand']
  const set = (p: Partial<Draft>) => setDraft({ ...draft, ...p })
  const team = data.teams.find(t => t.id === (f?.teamId ?? draft.team))
  const people = team ? [...data.people.filter(p => team.members.includes(p.userId)), ...data.people.filter(p => !team.members.includes(p.userId))] : data.people
  // Opened from a slot far down the week: bring the form into view.
  const ref = useRef<HTMLFormElement>(null)
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [draft.id, draft.weekday, draft.kind])
  return (
    <form ref={ref} className="rounded-2xl border border-accent bg-surface-solid p-3.5 shadow-lg" onSubmit={e => { e.preventDefault(); onSave() }}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-base font-bold">{draft.id ? 'Edit' : 'New'} {draft.kind === 'routine' ? 'routine task' : 'slot'}</h2>
        <span className="text-xs text-ink-faint">Every {WEEKDAY[draft.weekday]} from now on</span>
      </div>
      <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Day
          <select className={field} value={draft.weekday} onChange={e => set({ weekday: Number(e.target.value) })}>
            {DAY_ORDER.map(d => <option key={d} value={d}>{WEEKDAY[d]}</option>)}
          </select>
        </label>
        {draft.kind === 'routine' ? (
          <label className={`col-span-2 flex flex-col gap-1 ${eyebrow}`}>Task
            <input className={field} value={draft.task ?? ''} maxLength={80} placeholder="e.g. Stock count, small items" onChange={e => set({ task: e.target.value })} />
          </label>
        ) : (
          <>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Family
              <select className={field} value={draft.familyId ?? ''} onChange={e => {
                const nf = data.families.find(x => x.id === e.target.value)
                set({ familyId: e.target.value, step: 'filling_casing', how: nf && nf.filling !== 'hand' ? nf.filling : 'hand' })
              }}>
                {data.families.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Step
              <select className={field} value={draft.step ?? 'filling_casing'} onChange={e => {
                const step = e.target.value as Step
                set({ step, how: step === 'filling_casing' && f && f.filling !== 'hand' ? f.filling : 'hand' })
              }}>
                {steps.map(s => <option key={s} value={s}>{STEP_LABEL[s]}</option>)}
              </select>
            </label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Done on
              <select className={field} value={draft.how} onChange={e => set({ how: e.target.value as SlotHow })}>
                {hows.map(h => <option key={h} value={h}>{FILLING_LABEL[h]}</option>)}
              </select>
            </label>
          </>
        )}
        <label className={`flex flex-col gap-1 ${eyebrow}`}>Hours
          <NumberField min={0.25} max={24} step={0.25} className={field} value={draft.hours} onValue={n => set({ hours: n })} />
        </label>
      </div>
      <div className="mt-3 flex max-w-xl flex-col gap-1.5">
        <span className={eyebrow}>People</span>
        <PersonPicker people={people} guests={data.guests} value={draft.assignees} onChange={a => set({ assignees: a })} />
      </div>
      <p className="mt-2 text-xs text-ink-faint">
        {draft.kind === 'routine' ? 'Prints on these people’s day sheets every week.'
          : draft.how === 'hand' ? 'Hours are each person’s. Fill from rhythm puts in as many packs as fit these hours, earliest due first; the rest shows as not filled in time.'
          : draft.how === 'small' ? 'Machine hours, shared by the people on it (two people on 6 h = 3 h each). At most the daily maximum goes on the machine; the rest needs a by-hand filling slot the same day.'
          : 'Machine hours, shared by the people on it (two people on 6 h = 3 h each). Products packed from film fill at the automatic speed, pre-made pouches at the semi-automatic speed, and each product switch costs the changeover time.'}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
        <span className={eyebrow}>{draft.id ? 'Also copy to' : 'Also add on'}</span>
        {DAY_ORDER.filter(d => d !== draft.weekday).map(d => (
          <label key={d} className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold ${alsoOn.includes(d) ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line text-ink-soft'}`}>
            <input type="checkbox" className="accent-accent" checked={alsoOn.includes(d)} onChange={e => setAlsoOn(e.target.checked ? [...alsoOn, d] : alsoOn.filter(x => x !== d))} /> {WEEKDAY[d]}
          </label>
        ))}
        <button type="button" className="ml-1 text-accent-ink underline" onClick={() => setAlsoOn(DAY_ORDER.filter(d => d !== draft.weekday && d !== 0))}>Mon–Sat</button>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="submit" className={btnPrimary} disabled={draft.kind === 'routine' ? !draft.task?.trim() : !draft.familyId}>{draft.id ? 'Save' : 'Add'}{alsoOn.filter(d => d !== draft.weekday).length ? ` + ${alsoOn.filter(d => d !== draft.weekday).length} cop${alsoOn.filter(d => d !== draft.weekday).length > 1 ? 'ies' : 'y'}` : ''}</button>
        <button type="button" className={btn} onClick={onCancel}>Cancel</button>
        {onRemove && <button type="button" className={`${btn} ml-auto text-bad`} onClick={onRemove}>Remove</button>}
      </div>
    </form>
  )
}

// Copy one weekday's whole rhythm to other weekdays. Adds to what is there unless "replace" is ticked.
function CopyDay({ from, onDone, run }: { from: number; onDone: () => void; run: (fn: () => Promise<unknown>) => Promise<boolean> }) {
  const [to, setTo] = useState<number[]>([])
  const [replace, setReplace] = useState(false)
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-accent bg-surface-solid p-2 text-[11px] shadow-lg">
      <span className="font-bold">Copy {WEEKDAY[from]} to:</span>
      <div className="flex flex-wrap gap-1">
        {DAY_ORDER.filter(d => d !== from).map(d => (
          <label key={d} className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-1.5 py-0.5 font-bold ${to.includes(d) ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line text-ink-soft'}`}>
            <input type="checkbox" className="accent-accent" checked={to.includes(d)} onChange={e => setTo(e.target.checked ? [...to, d] : to.filter(x => x !== d))} /> {WEEKDAY[d]}
          </label>
        ))}
      </div>
      <label className="inline-flex items-center gap-1 text-ink-soft"><input type="checkbox" className="accent-accent" checked={replace} onChange={e => setReplace(e.target.checked)} /> Replace what those days have</label>
      <div className="flex gap-1.5">
        <button type="button" className={`${btnPrimary} px-3 py-1 text-[11px]`} disabled={!to.length}
          onClick={() => void run(() => apiPost('/planner/rhythm/copy-day', { from, to, replace })).then(ok => { if (ok) onDone() })}>Copy</button>
        <button type="button" className={`${btn} px-3 py-1 text-[11px]`} onClick={onDone}>Cancel</button>
      </div>
    </div>
  )
}
