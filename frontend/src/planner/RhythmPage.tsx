import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePersisted } from './persist'
import { Link } from 'react-router-dom'
import { apiDelete, apiGet, apiPost, apiPut } from '../api/client'
import SegmentedControl from '../ui/SegmentedControl'
import { STEPS, STEP_LABEL, WEEKDAY, FILLING_LABEL, type RhythmSlot, type SetupResponse, type SlotHow, type Step } from './types'
import { errorText, fmtHours, personName } from './view'
import { STEP_STRIPE } from './cellTone'
import PersonPicker from './PersonPicker'
import SetupFamilies from './SetupFamilies'
import SetupTeams from './SetupTeams'
import SetupMachines from './SetupMachines'
import SetupNames from './SetupNames'
import NumberField from './NumberField'
import { btn, btnPrimary, eyebrow, field } from './ui'

// The weekly rhythm and the planner's set-up (rhythm plan, decisions 4, 9, 10). The rhythm is built here and
// only here; "Fill from rhythm" on the plan turns it into a week's plan.
type Tab = 'rhythm' | 'families' | 'teams' | 'names' | 'machines'
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]   // Mon … Sun

export default function RhythmPage() {
  const [data, setData] = useState<SetupResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [tab, setTab] = usePersisted<Tab>('setupTab', 'rhythm')
  const load = useCallback(async () => {
    try { setData(await apiGet<SetupResponse>('/planner/setup')); setErr(null) }
    catch { setErr('Could not load the rhythm. Check the connection and reload.') }
  }, [])
  useEffect(() => { void load() }, [load])
  // Every save reloads the whole set-up: it is small, and one source of truth beats patching local copies.
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); return true } catch (e) { setErr(errorText(e)); void load(); return false }
  }, [load])
  // Rhythm edits show at once (cut / delete / drag / paste), then save and reload behind — a slow database made
  // each one wait 15–40 s for the save and the reload (Tahsin 2026-10-18). A refused save reloads the truth.
  const showNow = useCallback((f: (rhythm: RhythmSlot[]) => RhythmSlot[]) => setData(d => d && { ...d, rhythm: f(d.rhythm) }), [])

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
          <SegmentedControl options={[{ value: 'rhythm', label: 'Rhythm' }, { value: 'families', label: 'Families' }, { value: 'teams', label: 'Teams' }, { value: 'names', label: 'Names' }, { value: 'machines', label: 'Machines' }]}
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
      {tab === 'rhythm' && <RhythmTab data={data} run={run} showNow={showNow} />}
      {tab === 'families' && <SetupFamilies data={data} run={run} onMachines={() => setTab('machines')} />}
      {tab === 'teams' && <SetupTeams data={data} run={run} />}
      {tab === 'names' && <SetupNames people={data.people} onChanged={() => void load()} />}
      {tab === 'machines' && <SetupMachines data={data} run={run} />}
    </div>
  )
}

type Run = (fn: () => Promise<unknown>) => Promise<boolean>
type Draft = Omit<RhythmSlot, 'id'> & { id?: string; team: string | null }

// Spreadsheet-style, like the plan grid: click a slot to select it (Shift / Cmd / Ctrl+click for more), double-click
// to edit; Ctrl/Cmd+C copies, click a day (a slot in it or its empty space) and Ctrl/Cmd+V pastes there; Delete
// removes the selected slots; Ctrl/Cmd+Z undoes the last paste or delete.
// One colour per family (in the families' order), so a family reads as one band across the week. Distinct hues
// that hold up as a stripe on both themes; the card tint mixes it into the surface token.
const FAMILY_COLORS = ['#3d6fe0', '#e0742f', '#169c6f', '#c9449c', '#8358d1', '#b8901a', '#1f9fae', '#d93d54', '#5f8a26', '#9a5a2e']
// One stickering / batch-coding slot for every family's products at once (backend ALL_FAMILIES).
const ALL = 'all'
type SlotBody = Omit<RhythmSlot, 'id'>
const bodyOf = (s: RhythmSlot | SlotBody): SlotBody => ({ weekday: s.weekday, kind: s.kind, familyId: s.familyId, step: s.step, how: s.how, task: s.task, assignees: [...s.assignees], hours: s.hours, packSizes: [...(s.packSizes ?? [])] })
// 400 → '400 g', 5000 → '5 kg'.
const fmtSize = (g: number) => (g >= 1000 && g % 100 === 0 ? `${g / 1000} kg` : `${g} g`)
const typingNow = () => { const t = document.activeElement as HTMLElement | null; return !!t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) }

function RhythmTab({ data, run, showNow }: { data: SetupResponse; run: Run; showNow: (f: (rhythm: RhythmSlot[]) => RhythmSlot[]) => void }) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [alsoOn, setAlsoOn] = useState<number[]>([])        // copy the slot being saved to these weekdays too
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [target, setTarget] = useState<number | null>(null)   // the weekday a paste goes to
  const [toast, setToast] = useState<string | null>(null)
  const [focusFam, setFocusFam] = usePersisted<string | null>('rhythmFamily', null)   // legend click: show only this family
  const clip = useRef<SlotBody[]>([])
  const undoStack = useRef<({ label: string; created: string[] } | { label: string; deleted: SlotBody[] } | { label: string; moved: { id: string; was: SlotBody }[] })[]>([])
  // Drag and drop (desktop): the slots being dragged, and the day the pointer is over.
  const dragging = useRef<string[]>([])
  const [dropDay, setDropDay] = useState<number | null>(null)
  useEffect(() => { setAlsoOn([]) }, [draft?.id, draft?.kind])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 3500); return () => clearTimeout(t) }, [toast])
  const fam = (id: string | null) => data.families.find(f => f.id === id)
  const colorOf = (id: string | null) => { const i = data.families.findIndex(f => f.id === id); return i < 0 ? null : FAMILY_COLORS[i % FAMILY_COLORS.length] }
  const lanes = [...data.teams.map(t => ({ id: t.id as string | null, name: t.name })), ...(data.families.some(f => !f.teamId) ? [{ id: null, name: 'No team' }] : [])]
  const famsOf = (teamId: string | null) => data.families.filter(f => (f.teamId ?? null) === teamId)
  const slotText = (s: RhythmSlot) => {
    if (s.kind === 'routine') return s.task ?? ''
    if (s.familyId === ALL) return `${STEP_LABEL[s.step as Step]} · All families`
    const f = fam(s.familyId)
    const where = s.step === 'filling_casing' ? (s.how === 'hand' ? ' by hand' : ` on ${FILLING_LABEL[s.how].replace(' machine', '')}`) : ''
    const sizes = s.packSizes?.length ? ` · ${s.packSizes.map(fmtSize).join(' → ')}` : ''
    return `${STEP_LABEL[s.step as Step]} · ${f?.name ?? 'removed family'}${where}${sizes}`
  }
  const startWork = (weekday: number, team: string | null) => {
    const f = famsOf(team)[0]
    if (!f) return
    setDraft({ weekday, kind: 'work', team, familyId: f.id, step: 'filling_casing', how: f.filling === 'hand' ? 'hand' : f.filling, task: null, assignees: [], hours: 4, packSizes: [] })
  }
  const save = async () => {
    if (!draft) return
    const body = { weekday: draft.weekday, kind: draft.kind, familyId: draft.kind === 'work' ? draft.familyId : null, step: draft.kind === 'work' ? draft.step : null,
      how: draft.kind === 'work' ? draft.how : 'hand', task: draft.kind === 'routine' ? draft.task : null, assignees: draft.assignees, hours: draft.hours,
      packSizes: draft.kind === 'work' && draft.step === 'filling_casing' ? draft.packSizes ?? [] : [] }
    const copies = alsoOn.filter(d => d !== draft.weekday)
    if (await run(async () => {
      await (draft.id ? apiPut(`/planner/rhythm/${draft.id}`, body) : apiPost('/planner/rhythm', body))
      if (copies.length) await apiPost('/planner/rhythm/batch', { slots: copies.map(weekday => ({ ...body, weekday })) })
    })) setDraft(null)
  }
  const remove = async () => { if (draft?.id && await run(() => apiDelete(`/planner/rhythm/${draft.id}`))) setDraft(null) }

  // ---- copy / paste / delete / undo ------------------------------------------------------------------------
  const plural = (n: number) => `${n} slot${n === 1 ? '' : 's'}`
  const paste = async () => {
    const day = target ?? data.rhythm.find(s => selected.has(s.id))?.weekday
    if (!clip.current.length) { setToast('Copy a slot first: select it and press Ctrl/Cmd+C'); return }
    if (day == null) { setToast('Click the day to paste into first'); return }
    let made: RhythmSlot[] = []
    const bodies = clip.current.map(b => ({ ...b, weekday: day }))
    showNow(r => [...r, ...bodies.map((b, i) => ({ ...b, id: `tmp-${Date.now()}-${i}` }))])
    setToast(`Pasting ${plural(bodies.length)} on ${WEEKDAY[day]}…`)
    if (await run(async () => { made = (await apiPost<{ slots: RhythmSlot[] }>('/planner/rhythm/batch', { slots: bodies })).slots })) {
      undoStack.current = [...undoStack.current.slice(-19), { label: 'the paste', created: made.map(s => s.id) }]
      setSelected(new Set(made.map(s => s.id)))
      setToast(`Pasted ${plural(made.length)} on ${WEEKDAY[day]} · Ctrl/Cmd+Z to undo`)
    }
  }
  // cut: the slots go onto the clipboard first, then come off the rhythm (Ctrl/Cmd+X — Tahsin 2026-10-18).
  const del = async (cut = false) => {
    const ids = [...selected]
    if (!ids.length) return
    if (cut) clip.current = data.rhythm.filter(s => selected.has(s.id)).map(bodyOf)
    showNow(r => r.filter(s => !ids.includes(s.id)))
    setSelected(new Set())
    setToast(cut ? `Cut ${plural(ids.length)} · click a day, then Ctrl/Cmd+V` : `Removing ${plural(ids.length)}…`)
    let gone: RhythmSlot[] = []
    if (await run(async () => { gone = (await apiPost<{ deleted: RhythmSlot[] }>('/planner/rhythm/delete', { ids })).deleted })) {
      undoStack.current = [...undoStack.current.slice(-19), { label: cut ? 'the cut' : 'the delete', deleted: gone.map(bodyOf) }]
      setSelected(new Set())
      setToast(cut ? `Cut ${plural(gone.length)} · click a day, then Ctrl/Cmd+V · Ctrl/Cmd+Z to undo` : `Removed ${plural(gone.length)} · Ctrl/Cmd+Z to undo`)
    }
  }
  const undo = async () => {
    const e = undoStack.current.pop()
    if (!e) { setToast('Nothing to undo'); return }
    const ok = await run(() => ('created' in e ? apiPost('/planner/rhythm/delete', { ids: e.created })
      : 'moved' in e ? Promise.all(e.moved.map(m => apiPut(`/planner/rhythm/${m.id}`, m.was)))
      : apiPost('/planner/rhythm/batch', { slots: e.deleted })))
    if (ok) { setSelected(new Set()); setToast(`Undid ${e.label}`) }
  }
  // A drop: the dragged slots move to that weekday (Option/Alt held = copies stay where they were too).
  const drop = async (weekday: number, copy: boolean) => {
    const slots = data.rhythm.filter(s => dragging.current.includes(s.id))
    dragging.current = []
    setDropDay(null)
    const moving = slots.filter(s => copy || s.weekday !== weekday)
    if (!moving.length) return
    if (copy) {
      showNow(r => [...r, ...moving.map((s, i) => ({ ...bodyOf(s), weekday, id: `tmp-${Date.now()}-${i}` }))])
      let made: RhythmSlot[] = []
      if (await run(async () => { made = (await apiPost<{ slots: RhythmSlot[] }>('/planner/rhythm/batch', { slots: moving.map(s => ({ ...bodyOf(s), weekday })) })).slots })) {
        undoStack.current = [...undoStack.current.slice(-19), { label: 'the copy', created: made.map(s => s.id) }]
        setSelected(new Set(made.map(s => s.id)))
        setToast(`Copied ${plural(made.length)} to ${WEEKDAY[weekday]} · Ctrl/Cmd+Z to undo`)
      }
      return
    }
    const ids = new Set(moving.map(s => s.id))
    showNow(r => r.map(s => (ids.has(s.id) ? { ...s, weekday } : s)))
    if (await run(() => Promise.all(moving.map(s => apiPut(`/planner/rhythm/${s.id}`, { ...bodyOf(s), weekday }))))) {
      undoStack.current = [...undoStack.current.slice(-19), { label: 'the move', moved: moving.map(s => ({ id: s.id, was: bodyOf(s) })) }]
      setToast(`Moved ${plural(moving.length)} to ${WEEKDAY[weekday]} · Ctrl/Cmd+Z to undo`)
    }
  }
  const dropZone = (weekday: number) => ({
    onDragOver: (e: React.DragEvent) => { if (!dragging.current.length) return; e.preventDefault(); e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move'; if (dropDay !== weekday) setDropDay(weekday) },
    onDrop: (e: React.DragEvent) => { if (!dragging.current.length) return; e.preventDefault(); void drop(weekday, e.altKey) },
  })
  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = (e: KeyboardEvent) => {
    if (draft || typingNow()) return
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase()
    if (mod && k === 'c' && selected.size) {
      e.preventDefault()
      clip.current = data.rhythm.filter(s => selected.has(s.id)).map(bodyOf)
      setToast(`Copied ${plural(clip.current.length)} · click a day, then Ctrl/Cmd+V`)
    } else if (mod && k === 'x' && selected.size) { e.preventDefault(); void del(true) }
    else if (mod && k === 'v') { e.preventDefault(); void paste() }
    else if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); void undo() }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) { e.preventDefault(); void del() }
    else if (e.key === 'Enter' && selected.size === 1) { e.preventDefault(); const one = data.rhythm.find(x => selected.has(x.id)); if (one) openEdit(one) }
    else if (e.key === 'Escape') { setSelected(new Set()); setTarget(null) }
  }
  useEffect(() => { const h = (e: KeyboardEvent) => keys.current(e); document.addEventListener('keydown', h); return () => document.removeEventListener('keydown', h) }, [])

  const openEdit = (s: RhythmSlot) => { setSelected(new Set([s.id])); setDraft({ ...s, team: fam(s.familyId)?.teamId ?? null }) }
  const clickSlot = (s: RhythmSlot, e: React.MouseEvent) => {
    setTarget(s.weekday)
    if (e.shiftKey || e.metaKey || e.ctrlKey) setSelected(x => { const n = new Set(x); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n })
    else setSelected(new Set([s.id]))
  }

  // A person's day: HR shift length and weekly off day; people not in MFlow use their team's hours.
  const cap = (person: string, weekday: number) => {
    const h = data.hr[person]
    if (h) return h.weeklyOffDay === weekday ? 0 : h.dailyHours
    return data.teams.find(t => t.members.includes(person))?.hours[weekday] ?? 8
  }
  const loadOn = (weekday: number) => {
    const by = new Map<string, number>()
    // Hand slots: the hours are each person's (two people for 4 h = 4 h each, double the output).
    // Machine slots: each person on the machine is busy for all of its hours (5 h with 4 people = 5 h each).
    for (const s of data.rhythm) if (s.weekday === weekday) for (const a of s.assignees) by.set(a, (by.get(a) ?? 0) + s.hours)
    // Everyone on the roster (and anyone named in the rhythm), the same order every day, so a name lines up across
    // the week and an idle person shows as free time (Tahsin 2026-10-18).
    return everyone.map(p => [p, by.get(p) ?? 0] as [string, number])
  }
  const everyone = [...new Set([...data.people.map(p => p.userId), ...data.rhythm.flatMap(s => s.assignees)])]
    .sort((a, b) => personName(a, names).localeCompare(personName(b, names)))
  // A render function, not a component: a component defined in here would be a new type every render, so the
  // first click (which selects) would replace the element and the second click could never make a double-click.
  const slotButton = (s: RhythmSlot) => {
    const c = s.kind === 'work' ? colorOf(s.familyId) : null
    const on = selected.has(s.id) || draft?.id === s.id
    const faded = focusFam !== null && s.familyId !== focusFam
    return (
    <button key={s.id} type="button" onClick={e => clickSlot(s, e)} onDoubleClick={() => openEdit(s)}
      draggable onDragStart={e => {
        // A selected slot drags the whole selection; any other drags alone.
        dragging.current = selected.has(s.id) ? [...selected] : [s.id]
        e.dataTransfer.effectAllowed = 'copyMove'
        e.dataTransfer.setData('text/plain', dragging.current.join(','))
      }} onDragEnd={() => { dragging.current = []; setDropDay(null) }}
      aria-pressed={selected.has(s.id)} title="Click to select · double-click to edit · drag to another day (hold Option/Alt to copy)"
      style={c && !on ? { borderLeftColor: c, background: `color-mix(in srgb, ${c} 11%, var(--color-surface-solid))` } : c ? { borderLeftColor: c } : undefined}
      className={`flex w-full select-none flex-col items-start gap-0.5 rounded-xl border px-2 py-1.5 text-left text-xs transition-opacity hover:border-accent ${c ? 'border-l-4' : ''} ${s.kind === 'routine' ? 'border-dashed' : ''} ${on ? 'border-accent bg-accent-soft outline-2 outline-accent' : 'border-line bg-surface-solid'} ${faded ? 'opacity-25' : ''}`}>
      <span className="font-bold">{slotText(s)}</span>
      <span className="text-[11px] text-ink-soft">{s.assignees.length ? s.assignees.map(a => personName(a, names)).join(', ') : 'nobody yet'} · {fmtHours(s.hours)} h</span>
    </button>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      {draft && <SlotEditor data={data} draft={draft} setDraft={setDraft} alsoOn={alsoOn} setAlsoOn={setAlsoOn} onSave={() => void save()} onRemove={draft.id ? () => void remove() : undefined} onCancel={() => setDraft(null)} />}
      {data.families.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label="Families">
          {data.families.map(f => {
            const c = colorOf(f.id)!
            const n = data.rhythm.filter(s => s.familyId === f.id).length
            return (
              <button key={f.id} type="button" onClick={() => setFocusFam(focusFam === f.id ? null : f.id)} aria-pressed={focusFam === f.id}
                title={focusFam === f.id ? 'Show all families' : `Show only ${f.name}`}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold ${focusFam === f.id ? 'border-ink text-ink' : 'border-line text-ink-soft'} ${focusFam && focusFam !== f.id ? 'opacity-50' : ''}`}
                style={{ background: `color-mix(in srgb, ${c} 12%, var(--color-surface-solid))` }}>
                <i className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: c }} />{f.name}<span className="font-medium text-ink-faint">{n}</span>
              </button>
            )
          })}
          {focusFam && <button type="button" className="text-xs font-bold text-accent-ink underline" onClick={() => setFocusFam(null)}>Show all</button>}
        </div>
      )}
      {selected.size > 0 && !draft && (
        // Fixed at the bottom of the screen (like the plan grid's), so Edit is in view however far down the week you are.
        <div className="fixed bottom-[calc(16px+env(safe-area-inset-bottom,0px))] left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface-solid px-3 py-2 text-xs shadow-xl">
          <span className="font-bold">{selected.size} selected</span>
          {selected.size === 1 && <button type="button" className={btnPrimary} onClick={() => { const one = data.rhythm.find(x => selected.has(x.id)); if (one) openEdit(one) }}>Edit</button>}
          <button type="button" className={btn} onClick={() => { clip.current = data.rhythm.filter(x => selected.has(x.id)).map(bodyOf); setToast(`Copied ${selected.size} slot${selected.size === 1 ? '' : 's'} · click a day, then Ctrl/Cmd+V`) }}>Copy</button>
          <button type="button" className={`${btn} text-bad`} onClick={() => void del()}>Remove</button>
          <button type="button" className={btn} onClick={() => setSelected(new Set())}>Done</button>
        </div>
      )}
      <p className="text-xs text-ink-faint">Click a slot to select it (Shift / Cmd-click for more) · double-click or Enter to edit · <b>drag</b> a slot to another day (hold <b>Option/Alt</b> to copy) · <b>Ctrl/Cmd+C</b> to copy or <b>Ctrl/Cmd+X</b> to cut, click a day, <b>Ctrl/Cmd+V</b> to paste · <b>Delete</b> removes · <b>Ctrl/Cmd+Z</b> undoes.</p>
      {/* Scrolls inside its own box (fit to the window) so the day names stay pinned at its top (Tahsin 2026-10-18). */}
      <div className="max-h-[calc(100vh-120px)] overflow-auto rounded-2xl border border-line bg-surface-solid px-3 pb-3">
        {/* One band per team, then All families, Routine and each person's hours — a labelled divider across the
            whole week, so a band's slots line up from Monday to Sunday (Tahsin 2026-10-18). Click a day's empty
            space (or its name) to pick it for a paste. */}
        <div className="grid min-w-[1050px] grid-cols-7 gap-x-2">
          {DAY_ORDER.map(wd => (
            <h3 key={wd} data-day="1" onClick={() => { setTarget(wd); setSelected(new Set()) }} {...dropZone(wd)}
              className={`sticky top-0 z-20 cursor-pointer border-b border-line pb-1.5 pt-3 text-center font-display text-sm font-bold shadow-[4px_0_0_0_var(--color-surface-solid),-4px_0_0_0_var(--color-surface-solid)] ${dropDay === wd ? 'bg-accent-soft' : target === wd ? 'bg-accent-soft' : 'bg-surface-solid'}`}>{WEEKDAY[wd]}</h3>
          ))}
          {(() => {
            // Each band splits into one row per step (Stickering … Filling/Casing), so a step sits on one line from Monday
            // to Sunday (Tahsin 2026-10-18); the last row of a band holds its "+ slot".
            type Row = { key: string; label?: string; stripe?: string; cell: (wd: number) => ReactNode }
            const famIdx = (id: string | null) => data.families.findIndex(f => f.id === id)
            const ordered = (xs: RhythmSlot[]) => xs.map((s, i) => ({ s, i })).sort((a, b) => famIdx(a.s.familyId) - famIdx(b.s.familyId) || a.i - b.i).map(x => x.s)
            const stepRows = (key: string, all: RhythmSlot[]): Row[] => [
              ...STEPS.filter(st => all.some(x => x.step === st)).map(st => ({
                key: `${key}-${st}`, label: STEP_LABEL[st], stripe: STEP_STRIPE[st],
                cell: (wd: number) => <>{ordered(all.filter(x => x.step === st && x.weekday === wd)).map(slotButton)}</>,
              })),
              ...(all.some(x => !STEPS.includes(x.step as Step)) ? [{ key: `${key}-other`, label: 'Other', cell: (wd: number) => <>{all.filter(x => !STEPS.includes(x.step as Step) && x.weekday === wd).map(slotButton)}</> }] : []),
            ]
            const teamBand = (l: typeof lanes[number]) => {
                const mine = data.rhythm.filter(s => s.kind === 'work' && s.familyId !== ALL && (fam(s.familyId)?.teamId ?? null) === l.id)
                const members = data.teams.find(t => t.id === l.id)?.members ?? []
                return { key: `team-${l.id}`, name: l.name, rows: [
                  ...stepRows(`team-${l.id}`, mine),
                  { key: `team-${l.id}-add`, cell: (wd: number) => <>
                    {l.id !== null && members.length > 0 && members.every(m => cap(m, wd) === 0) && <span data-day="1" className="text-[11px] text-ink-faint">everyone off</span>}
                    {famsOf(l.id).length > 0 && <button type="button" className="rounded-xl border border-dashed border-line py-1 text-[11px] text-ink-faint hover:text-ink" onClick={() => startWork(wd, l.id)}>+ slot</button>}
                  </> },
                ] }
              }
            // Outsourced work sits last, just above Routine (Tahsin 2026-10-18); the other teams in their order.
            const outsourced = (l: typeof lanes[number]) => /outsourc/i.test(l.name)
            const bands: { key: string; name: string; title?: string; rows: Row[] }[] = [
              ...lanes.filter(l => !outsourced(l)).map(teamBand),
              { key: 'all', name: 'All families · pouch prep', title: 'Stickering or batch-coding for every product that needs it, in one slot. Fill from rhythm lists each product with its count.', rows: [
                ...stepRows('all', data.rhythm.filter(s => s.kind === 'work' && s.familyId === ALL)),
                { key: 'all-add', cell: (wd: number) => <button type="button" className="rounded-xl border border-dashed border-line py-1 text-[11px] text-ink-faint hover:text-ink"
                  onClick={() => setDraft({ weekday: wd, kind: 'work', team: null, familyId: ALL, step: 'stickering', how: 'hand', task: null, assignees: [], hours: 2, packSizes: [] })}>+ prep slot</button> },
              ] },
              ...lanes.filter(outsourced).map(teamBand),
              { key: 'routine', name: 'Routine', rows: [{ key: 'routine-1', cell: (wd: number) => <>
                {data.rhythm.filter(s => s.kind === 'routine' && s.weekday === wd).map(slotButton)}
                <button type="button" className="rounded-xl border border-dashed border-line py-1 text-[11px] text-ink-faint hover:text-ink"
                  onClick={() => setDraft({ weekday: wd, kind: 'routine', team: null, familyId: null, step: null, how: 'hand', task: '', assignees: [], hours: 1, packSizes: [] })}>+ routine task</button>
              </> }] },
              { key: 'hours', name: 'Hours per person', title: "Each person's rhythm hours that weekday against their day (HR hours, or their team's)", rows: [{ key: 'hours-1', cell: (wd: number) => <>
                {loadOn(wd).map(([p, h]) => (
                  <span key={p} data-day="1" className={`flex justify-between gap-1 text-[11px] ${h > cap(p, wd) ? 'font-bold text-bad' : h ? 'text-ink-soft' : 'text-ink-faint'}`}>
                    <span className="truncate">{personName(p, names)}</span>
                    <span className="font-mono">{!cap(p, wd) && !h ? 'off' : `${fmtHours(h)} / ${fmtHours(cap(p, wd))} h`}</span>
                  </span>
                ))}
                {!loadOn(wd).length && <span data-day="1" className="text-[11px] text-ink-faint">Nobody on the roster</span>}
              </> }] },
            ]
            return bands.map(b => [
              <div key={`${b.key}-h`} className="col-span-7 mt-4 flex items-center gap-2 first:mt-1" title={b.title}>
                <span className="whitespace-nowrap font-display text-[12px] font-bold uppercase tracking-wide text-ink-soft">{b.name}</span>
                <span className="h-0.5 flex-1 rounded bg-line" />
              </div>,
              ...b.rows.flatMap(r => [
                ...(r.label ? [
                  <div key={`${r.key}-h`} className="col-span-7 mt-1.5 flex items-center gap-1.5 pl-1">
                    <span className={`h-3 border-l-[3px] ${r.stripe ?? 'border-l-line'}`} />
                    <span className="whitespace-nowrap text-[10px] font-semibold uppercase tracking-wide text-ink-faint">{r.label}</span>
                    <span className="h-px flex-1 bg-line-soft" />
                  </div>,
                ] : []),
                ...DAY_ORDER.map(wd => (
                  <div key={`${r.key}-${wd}`} data-day="1" {...(b.key === 'hours' ? {} : dropZone(wd))}
                    onClick={e => { if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.day) { setTarget(wd); setSelected(new Set()) } }}
                    className={`flex min-w-0 flex-col gap-1.5 rounded-xl p-1 ${dropDay === wd && b.key !== 'hours' ? 'bg-accent-soft outline-2 outline-dashed outline-accent' : target === wd ? 'bg-accent-soft/40' : ''}`}>
                    {r.cell(wd)}
                  </div>
                )),
              ]),
            ])
          })()}
        </div>
      </div>
      {toast && (
        <div role="status" aria-live="polite" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] left-1/2 z-50 max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-xs font-bold text-canvas shadow-xl">{toast}</div>
      )}
    </div>
  )
}

function SlotEditor({ data, draft, setDraft, alsoOn, setAlsoOn, onSave, onRemove, onCancel }: {
  data: SetupResponse; draft: Draft; setDraft: (d: Draft) => void; alsoOn: number[]; setAlsoOn: (d: number[]) => void
  onSave: () => void; onRemove?: () => void; onCancel: () => void
}) {
  const f = data.families.find(x => x.id === draft.familyId)
  const steps: Step[] = draft.familyId === ALL ? ['stickering', 'batch_coding'] : f ? [...f.steps, 'filling_casing'] : ['filling_casing']
  const hows: SlotHow[] = draft.step === 'filling_casing' && f ? (f.filling === 'hand' ? ['hand'] : [f.filling, 'hand']) : ['hand']
  const set = (p: Partial<Draft>) => setDraft({ ...draft, ...p })
  // The family's pack sizes, for a filling slot that runs only some of them (in the order clicked).
  const sizesHere = [...new Set(data.products.filter(p => p.familyId === draft.familyId && p.packSizeGrams).map(p => p.packSizeGrams!))].sort((a, b) => a - b)
  const picked = draft.packSizes ?? []
  const toggleSize = (g: number) => set({ packSizes: picked.includes(g) ? picked.filter(x => x !== g) : [...picked, g] })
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
                set(e.target.value === ALL ? { familyId: ALL, step: 'stickering', how: 'hand', packSizes: [] } : { familyId: e.target.value, step: 'filling_casing', how: nf && nf.filling !== 'hand' ? nf.filling : 'hand', packSizes: [] })
              }}>
                {data.families.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                <option value={ALL}>All families (stickering / batch-coding)</option>
              </select>
            </label>
            <label className={`flex flex-col gap-1 ${eyebrow}`}>Step
              <select className={field} value={draft.step ?? 'filling_casing'} onChange={e => {
                const step = e.target.value as Step
                set({ step, how: step === 'filling_casing' && f && f.filling !== 'hand' ? f.filling : 'hand', packSizes: [] })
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
      {draft.kind === 'work' && draft.step === 'filling_casing' && sizesHere.length > 1 && (
        <div className="mt-3 flex flex-col gap-1.5">
          <span className={eyebrow}>Pack sizes, in running order</span>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {[...picked.filter(g => sizesHere.includes(g)), ...sizesHere.filter(g => !picked.includes(g))].map(g => {
              const i = picked.indexOf(g)
              return (
                <button key={g} type="button" onClick={() => toggleSize(g)} aria-pressed={i >= 0}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-bold ${i >= 0 ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line text-ink-soft'}`}>
                  {i >= 0 && <span className="font-mono">{i + 1}.</span>}{fmtSize(g)}
                </button>
              )
            })}
            {picked.length > 0 && <button type="button" className="ml-1 text-accent-ink underline" onClick={() => set({ packSizes: [] })}>Any size</button>}
          </div>
          <span className="text-xs text-ink-faint">
            {picked.length ? `Runs only ${picked.map(fmtSize).join(', then ')} this day — all their open orders, earliest due first. Click in the order the machine should run them.`
              : 'Any size, earliest due first. Click sizes to limit this day to them (in the order clicked) and cut changeovers.'}
          </span>
        </div>
      )}
      <div className="mt-3 flex max-w-xl flex-col gap-1.5">
        <span className={eyebrow}>People</span>
        <PersonPicker people={people} guests={data.guests} value={draft.assignees} onChange={a => set({ assignees: a })} />
      </div>
      <p className="mt-2 text-xs text-ink-faint">
        {draft.kind === 'routine' ? 'Prints on these people’s day sheets every week.'
          : draft.familyId === ALL ? 'Pouch prep for every family that does this step, in one go. Fill from rhythm gives this slot the stickers / batch codes for all filling planned on or after this day (earliest first, rolls skipped), one line per product with its count, as far as these hours go. Hours are each person’s.'
          : draft.how === 'hand' ? 'Hours are each person’s: two people for 4 h = 4 h each, double the output (speed is per person). Fill from rhythm puts in as many packs as fit, earliest due first; the rest shows as not filled in time.'
          : draft.how === 'small' ? 'Machine hours: each person on it is busy for all of them (two people on 6 h = 6 h each). At most the daily maximum goes on the machine; the rest needs a by-hand filling slot the same day.'
          : 'Machine hours: each person on it is busy for all of them (two people on 6 h = 6 h each). Products packed from film fill at the automatic speed, pre-made pouches at the semi-automatic speed, and each product switch costs the changeover time.'}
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
