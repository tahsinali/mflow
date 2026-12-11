import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '../api/client'
import PlanGrid, { OrderMark } from './PlanGrid'
import CellEditor from './CellEditor'
import SelectionBar from './SelectionBar'
import DaySheet from './DaySheet'
import WeekBoard, { type DoneEntry, type Line } from './WeekBoard'
import type { TaskAdd, WorkAdd } from './AddForPerson'
import ProgressView from './ProgressView'
import OverflowPanel from './OverflowPanel'
import TaskEditor from './TaskEditor'
import DispatchSheet from './DispatchSheet'
import WorkSheet from './WorkSheet'
import PlanWeek from './PlanWeek'
import WeekCompare from './WeekCompare'
import DemandPos from './DemandPos'
import PoAggregator from './PoAggregator'
import { DEMAND_RANGES, demandWindow, type DemandRange } from './demandRange'
import { clearProgressCache, defaultWeekStart, getProgress } from './progressFetch'
import { STEPS, STEP_LABEL, WEEKDAY, type Cell, type PlannerResponse, type PlanTask, type Share, type Step } from './types'
import { addDays, fmtDateMonth, fmtDay, fmtDayMonth } from './dates'
import { assignPatches, clearPatches, copyBlock, parseTsv, pastePatches, dispatchForFill, offRhythm, prepForDispatch, rectKeys, type OffRhythm, stepKey, undoPatches, type BatchPatch, type Block } from './bulk'
import { byFamily, cellKey, cellOf, channelsOf, errorText, gridRows, hasWork, narrowToStep, parseCellKey, personName, stepTotals, visibleProducts, withPatches, type Filter, type LocalPatch, type StepFilter } from './view'
import { btn, btnPrimary, eyebrow, field, popover } from './ui'
import { readPersisted, usePersisted, usePersistedSet, writePersisted } from './persist'
import './planner.css'

// The views, grouped by what each is for. By product (grid) and By person (board) are hidden (Tahsin 2026-11-20:
// not used any more); their code stays, and an old link or remembered tab to either opens Dispatch instead.
const HIDDEN_TABS: Tab[] = ['grid', 'board']
const TAB_GROUPS: { label: string; tabs: { value: Tab; label: string }[] }[] = [
  { label: '', tabs: [{ value: 'demand', label: 'Incoming demand' }] },
  { label: 'Plan', tabs: [{ value: 'dispatch', label: 'Dispatch' }, { value: 'work', label: 'Work' }] },
  { label: 'Act', tabs: [{ value: 'sheet', label: 'Task sheet' }] },
  { label: 'Track', tabs: [{ value: 'progress', label: 'Progress' }] },
]
const TAB_SAYS: Record<Tab, string> = {
  demand: 'Incoming demand: units ordered by category this week against last — where the load went up, and where it eased',
  dispatch: 'Dispatch: what ships when, what is still to plan, and what has gone',
  work: 'Work: stickering, batch-coding, mixing, filling and the rest, with a count per day',
  grid: 'Plan by product: what each product needs, day by day, and what is still short for its orders · milling is planned in the Milling Planner',
  board: 'Plan by person: give people work, move it between days, see their hours and overtime, tick off what was done',
  progress: 'Track: what was packed and shipped against the plan and the orders',
  sheet: "Act: each person's tasks for one day, to print and hand out on the floor",
}
const FILTERS: [Filter, string][] = [['all', 'All products'], ['short', 'Still short'], ['soon', 'Due in next 3 days'], ['behind', 'Behind or missing actuals'], ['today', 'Dispatch today']]
// The tab is in the address (?view=roster, ?view=sheet&date=…) so a view can be bookmarked or shared and
// back / forward step between tabs (Tahsin 2026-10-17). No view in the address = the tab you were last on.
type Tab = 'demand' | 'dispatch' | 'work' | 'grid' | 'sheet' | 'board' | 'progress'
const VIEW: Record<Tab, string> = { demand: 'demand', dispatch: 'dispatch', work: 'work', grid: 'grid', board: 'roster', sheet: 'sheet', progress: 'progress' }
const tabOfView = (v: string | null): Tab | null => (Object.keys(VIEW) as Tab[]).find(t => VIEW[t] === v && !HIDDEN_TABS.includes(t)) ?? null
const isDay = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s)
const ARROWS: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }

type CellBody = { ourSku: string; step: Step; date: string; plannedUnits: number; doneUnits: number | null; assignees: string[]; shares?: Share[] }
// What a change overwrote (Decision 9). A bulk change keeps the plan + people of the cells it changed;
// a cell edit keeps the whole cell, actual included.
// A new dispatch with its prep keeps both: the dispatch cell whole (its actual too) and the prep cells' plan.
type UndoEntry = { label: string; patches?: BatchPatch[]; cell?: CellBody }

const typing = () => {
  const t = document.activeElement as HTMLElement | null
  return !!t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)
}

const WEEK_DAYS = 7
// Dispatch loads 4 weeks, starting a week before yesterday (so there is room to scroll back), and slides from there.
const DISPATCH_DAYS = 28, DISPATCH_LEAD = 8
// Today on this device, as a date key. Only a first guess: the server's own today (data.today) wins once loaded.
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

export default function TaskPlannerPage() {
  const [data, setData] = useState<PlannerResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = usePersistedSet('open')        // products start collapsed
  const [query, setQuery] = usePersisted('query', '')
  const [filter, setFilter] = usePersisted<Filter>('filter', 'all')
  const [demandRange, setDemandRange] = usePersisted<DemandRange>('demandRange', '7')   // Incoming demand's date range
  const [channels, setChannels] = usePersistedSet('channels')   // ticked channels; none = all (Tahsin 2026-11-03)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [toast, setToast] = useState<string | null>(null)
  const [toastUndo, setToastUndo] = useState(false)
  const [editing, setEditing] = useState<{ key: string; rect: DOMRect; seed?: string } | null>(null)
  const [params, setParams] = useSearchParams()
  const remembered = readPersisted<Tab>('tab', 'dispatch')
  const tab: Tab = tabOfView(params.get('view')) ?? (HIDDEN_TABS.includes(remembered) ? 'dispatch' : remembered)
  const [likeOpen, setLikeOpen] = useState(false)
  const [taskEdit, setTaskEdit] = useState<{ date: string; task: PlanTask | null } | null>(null)
  const [savedDate, setSavedDate] = usePersisted<string | null>('sheetDate', null)
  const sheetDate = tab === 'sheet' && isDay(params.get('date')) ? params.get('date') : savedDate
  // A tab change is a new history entry; picking another day on the Day sheet replaces it.
  const goRef = useRef<(t: Tab, date?: string | null, replace?: boolean) => void>(() => {})
  goRef.current = (t, date, replace = false) => {
    writePersisted('tab', t)
    if (date !== undefined) setSavedDate(date)
    const d = date !== undefined ? date : sheetDate
    const next = new URLSearchParams(params)
    next.set('view', VIEW[t])
    if (t === 'sheet' && d) next.set('date', d); else next.delete('date')
    setParams(next, { replace })
  }
  const setTab = useCallback((t: Tab) => goRef.current(t), [])
  const setSheetDate = useCallback((d: string | null) => goRef.current('sheet', d, true), [])
  // Opened with no view in the address: write the one being shown, without adding a history entry.
  useEffect(() => { if (!tabOfView(params.get('view'))) goRef.current(tab, undefined, true) }, [params, tab])
  const [condensed, setCondensed] = useState(false)   // print view of the grid
  const [offWarn, setOffWarn] = useState<{ product: string; items: OffRhythm[] } | null>(null)
  const anchor = useRef<string | null>(null)   // fixed corner of a Shift selection
  const cursor = useRef<string | null>(null)   // the cell the arrow keys move from
  const clip = useRef<{ block: Block; tsv: string } | null>(null)
  const undoStack = useRef<UndoEntry[]>([])
  // Edits show at once and save behind the scenes. Saves go out one at a time, in order, and a reload
  // only lands if nothing changed on screen since it was asked for — otherwise a slow reload would
  // briefly wipe out a newer edit. The latest change's own reload brings the server's numbers.
  const saves = useRef<Promise<unknown>>(Promise.resolve())
  const version = useRef(0)
  const shownStart = useRef<string | undefined>(undefined)
  const shownDays = useRef(WEEK_DAYS)
  const guessed = useRef<string | null>(null)

  // Returns what it loaded (or null), so a change can compare the grid before and after itself (undo).
  // days: 7 for every tab but Dispatch, which shows yesterday + 14 and never moves the other tabs' remembered week.
  const load = useCallback(async (start?: string, days: number = WEEK_DAYS): Promise<PlannerResponse | null> => {
    try {
      const v = ++version.current
      const q = [start ? `start=${start}` : '', days !== WEEK_DAYS ? `days=${days}` : ''].filter(Boolean).join('&')
      const r = await apiGet<PlannerResponse>(`/planner${q ? `?${q}` : ''}`)
      if (v === version.current) {
        setData(r); shownStart.current = r.start; shownDays.current = days
        if (days === WEEK_DAYS) writePersisted('windowStart', r.start)
        setErr(null)
      }
      return r
    } catch { setErr('Could not load the plan. Check the connection and reload.'); return null }
  }, [])
  // The Dispatch tab always opens on yesterday, 15 days wide (Tahsin 2026-11-18); every other tab comes back to the
  // week you left (this tab only; the server clamps a start it will not show). Switching between them reloads only
  // when the window has to change. Opening on Incoming demand or Progress, their week (and the one before) is asked
  // for at the same time as the plan, not after it.
  useEffect(() => {
    if (tab === 'dispatch' || tab === 'work') {   // Work scrolls endlessly too (Tahsin 2026-11-20)
      // Coming to the tab opens a fresh window. Once there, scrolling slides it (onShift), so only the width is checked.
      // The first load guesses today from this device's clock; if the server's today differs, it opens again on that.
      if (!data || data.dates.length !== DISPATCH_DAYS) { guessed.current = addDays(localToday(), -DISPATCH_LEAD); void load(guessed.current, DISPATCH_DAYS); return }
      if (guessed.current === data.start && data.start !== addDays(data.today, -DISPATCH_LEAD)) { guessed.current = null; void load(addDays(data.today, -DISPATCH_LEAD), DISPATCH_DAYS) }
      return
    }
    if (data && data.dates.length === WEEK_DAYS) return
    const start = readPersisted<string | undefined>('windowStart', undefined)
    if (!data && tab === 'progress') void getProgress(start ?? defaultWeekStart()).catch(() => {})
    // Incoming demand: the last 7 days and the 7 before, asked for with the plan.
    if (!data && tab === 'demand') { const s = addDays(localToday(), -6); void getProgress(s).catch(() => {}); void getProgress(addDays(s, -7)).catch(() => {}) }
    void load(start)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, tab, data?.today])
  const reload = useCallback(() => load(shownStart.current, shownDays.current), [load])
  // Show a change before the server has it.
  const showNow = (patches: LocalPatch[]) => { version.current++; setData(d => d && withPatches(d, patches)) }
  const queueSave = <T,>(send: () => Promise<T>): Promise<T> => {
    const p = saves.current.catch(() => undefined).then(send)
    saves.current = p
    return p
  }

  // A background refresh (Dispatch tab's auto-refresh): waits for saves in flight, and is skipped if anything changed on
  // screen meanwhile — that change's own reload brings the server's numbers.
  const refresh = useCallback(() => {
    const v = version.current
    return saves.current.catch(() => undefined).then(() => (v === version.current ? reload() : null))
  }, [reload])

  const [demandVer, setDemandVer] = useState(0)   // bumped when the PO aggregator moves dates: demand views re-read
  const say = (text: string, undoable = false) => { setToast(text); setToastUndo(undoable) }
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toastUndo ? 6000 : 2600)
    return () => clearTimeout(t)
  }, [toast, toastUndo])

  // Moving the window drops the selection and the undo history: undo only ever touches what is on screen.
  useEffect(() => { setSelected(new Set()); undoStack.current = [] }, [data?.start])

  // Print = the condensed grid: drops days, steps and products with no assignment. Render it, then print.
  useEffect(() => {
    const after = () => setCondensed(false)
    window.addEventListener('afterprint', after)
    return () => window.removeEventListener('afterprint', after)
  }, [])
  // The browser names the saved PDF after the page title, so the title carries the dates while printing.
  const printPlan = () => {
    if (!data) return
    const title = document.title
    document.title = `MFlow Task Plan ${fmtDateMonth(data.dates[0])} - ${fmtDateMonth(data.dates[6])} ${data.dates[6].slice(0, 4)}`
    window.addEventListener('afterprint', () => { document.title = title }, { once: true })
    setEditing(null); setSelected(new Set()); setCondensed(true); requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }

  // Step filter: in the address (&step=stickering) like the tab, else the last one used. Picking one shows only that
  // step's row under every product that does it, already open, and the summary row follows it.
  const stepParam = params.get('step')
  const step: StepFilter = (STEPS as readonly string[]).includes(stepParam ?? '') ? stepParam as Step : stepParam === 'all' ? 'all' : readPersisted<StepFilter>('step', 'all')
  const setStep = (s: StepFilter) => {
    writePersisted('step', s)
    const next = new URLSearchParams(params)
    if (s === 'all') next.delete('step'); else next.set('step', s)
    setParams(next, { replace: true })
  }
  const shownProducts = useMemo(() => (data ? visibleProducts(data, { query, filter, only: null, condensed, channels }) : []), [data, query, filter, condensed, channels])
  const rows = useMemo(() => (data ? byFamily(narrowToStep(shownProducts, step), data.families.map(f => f.id)) : []), [data, shownProducts, step])
  const totalsStep: Step = step === 'all' ? 'dispatch' : step
  // The summary row adds up only the products on screen, so a channel / search / Show filter narrows it too. A product
  // shared with another channel still counts in full: plans are per product, not per client (Tahsin 2026-11-09).
  const totals = useMemo(() => (data ? stepTotals(shownProducts, data.dates, totalsStep) : undefined), [data, shownProducts, totalsStep])
  const isOpen = useCallback((s: string) => condensed || step !== 'all' || open.has(s), [open, condensed, step])
  // The visible sub-task rows: every bulk action and arrow move addresses (vRows × visible days) only.
  const vRows = useMemo(() => gridRows(rows, isOpen, false, data?.dates ?? []), [rows, isOpen, data?.dates])

  // ---- cell editor -------------------------------------------------------------------------------
  const openEditor = useCallback((key: string, rect?: DOMRect, seed?: string) => {
    const r = rect ?? document.querySelector(`[data-cell="${CSS.escape(key)}"]`)?.getBoundingClientRect()
    if (r) setEditing({ key, rect: r, seed })
  }, [])
  // Hand the keyboard back to the grid: focus the cell again, so arrows / digits / Ctrl+C carry on.
  const closeEditor = useCallback(() => {
    const k = editing?.key
    setEditing(null)
    if (k) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-cell="${CSS.escape(k)}"]`)?.focus({ preventScroll: true }))
  }, [editing?.key])

  // ---- undo --------------------------------------------------------------------------------------
  const remember = (e: UndoEntry) => { undoStack.current = [...undoStack.current.slice(-19), e] }
  const rememberDiff = (label: string, before: PlannerResponse, after: PlannerResponse | null) => {
    const patches = after ? undoPatches(before.products, after.products) : []
    if (patches.length) remember({ label, patches })
    return patches.length > 0
  }
  const undo = async () => {
    const e = undoStack.current.pop()
    if (!e) { say('Nothing to undo'); return }
    try {
      await saves.current.catch(() => undefined)
      if (e.cell) await apiPut('/planner/cells', e.cell)
      const ps = e.patches ?? []
      for (let i = 0; i < ps.length; i += 500) await apiPost('/planner/cells/batch', { cells: ps.slice(i, i + 500) })
      await reload()
      say(`Undid ${e.label}${undoStack.current.length ? ` · ${undoStack.current.length} more to undo` : ''}`)
    } catch (err) { setErr(errorText(err)) }
  }

  // The editor closes at once and the cell shows the new value; the save runs behind. A refused save
  // puts the server's plan back and says why. key: a cell other than the open editor's (the duty roster's
  // "Give to…" saves through here too, so it gets the same undo and dispatch rules).
  // shares: a split line saved from the editor, each person's target and count (the server sums them).
  const saveCell = (v: { plannedUnits: number; doneUnits: number | null; assignees: string[]; shares?: Share[] }, key = editing?.key, plainDispatch = false) => {
    if (!key || !data) return
    const at = parseCellKey(key)
    const row = data.products.find(r => r.ourSku === at.ourSku)
    const c = row && cellOf(row, at.step, at.date)
    // A dispatch planned where there was none brings its prep the day before (prepForDispatch); a filling planned
    // where there was none is dispatched the same day (dispatchForFill) — what is filled goes out that day.
    // Editing a dispatch that went on another day makes the move real: the plan days it came from give up what
    // moved (they are saved as shown now), so the plan is not counted on both days (Tahsin 2026-10-17, option 2).
    // Its actual comes from the recorded dispatches, so no typed count is saved over it.
    const moves = at.step === 'dispatch' && row ? (c?.movedFrom ?? []) : []
    const moveOff: BatchPatch[] = moves.map(m => { const f = cellOf(row!, 'dispatch', m.date); return { ourSku: at.ourSku, step: 'dispatch', date: m.date, plannedUnits: f?.plannedUnits ?? 0, assignees: f?.assignees ?? [] } })
    const moveBack: BatchPatch[] = moves.map(m => { const f = cellOf(row!, 'dispatch', m.date); return { ourSku: at.ourSku, step: 'dispatch', date: m.date, plannedUnits: (f?.plannedUnits ?? 0) + m.units, assignees: f?.assignees ?? [] } })
    if (c?.shipped) v = { ...v, doneUnits: null }
    // plainDispatch: the Dispatch tab places no steps by itself (Tahsin 2026-11-06), so a dispatch brings no prep.
    const prep = plainDispatch || !row || c?.plannedUnits || c?.shipped ? []
      : at.step === 'dispatch' ? prepForDispatch(row, at.date, v.plannedUnits, data.today)
      : at.step === 'filling_casing' ? dispatchForFill(row, at.date, v.plannedUnits) : []
    const entry: UndoEntry = {
      label: prep.length ? (at.step === 'dispatch' ? 'the dispatch and its prep' : 'the filling and its dispatch') : 'the cell edit',
      // Undo of a made-real move: the ship day back to what it held before (the moved units leave it), the plan days back.
      cell: { ...at, plannedUnits: (c?.plannedUnits ?? 0) - moves.reduce((a, m) => a + m.units, 0), doneUnits: c?.shipped ? null : c?.doneUnits ?? null, assignees: c?.assignees ?? [], ...(c?.shares?.length ? { shares: c.shares } : v.shares ? { shares: [] } : {}) },
      patches: [...prep.map(p => ({ ...p, plannedUnits: 0 })), ...moveBack],
    }
    remember(entry)
    showNow([{ ...at, ...v }, ...prep])
    closeEditor()
    const off = row && at.step === 'dispatch' ? offRhythm(row, prep, data.rhythmWork ?? []) : []
    if (off.length) setOffWarn({ product: row!.displayName, items: off })
    if (prep.length) say(`Also planned ${prep.map(p => STEP_LABEL[p.step]).join(', ')} on ${fmtDay(prep[0].date)} — cut and paste (Ctrl/Cmd+X, V) to move ${prep.length > 1 ? 'them' : 'it'}`, true)
    queueSave(async () => {
      if (moveOff.length) await apiPost('/planner/cells/batch', { cells: moveOff })
      await apiPut('/planner/cells', { ...at, ...v })
      if (prep.length) await apiPost('/planner/cells/batch', { cells: prep })
    }).then(
      () => reload(),
      e => { undoStack.current = undoStack.current.filter(x => x !== entry); setErr(errorText(e)); void reload() },
    )
  }

  // ---- selection + bulk entry --------------------------------------------------------------------
  const clickCell = (key: string, e: MouseEvent<HTMLButtonElement>) => {
    // A second plain click on the one selected cell opens it (also a phone's second tap).
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && selected.size === 1 && selected.has(key)) { openEditor(key, e.currentTarget.getBoundingClientRect()); return }
    cursor.current = key
    if (e.shiftKey && anchor.current && data) { setSelected(rectKeys(vRows, data.dates, anchor.current, key)); return }
    anchor.current = key
    if (e.ctrlKey || e.metaKey) setSelected(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n })
    else setSelected(new Set([key]))
  }

  // One request per ≤500 cells; the server reports any cell it refused (unticked step, off-roster person…).
  const runBatch = async (patches: BatchPatch[], done: string, label: string) => {
    if (!patches.length || !data) { say(done); return }
    const before = data
    showNow(patches)
    try {
      let rejected = 0
      await queueSave(async () => {
        for (let i = 0; i < patches.length; i += 500) {
          const r = await apiPost<{ applied: number; skipped: unknown[] }>('/planner/cells/batch', { cells: patches.slice(i, i + 500) })
          rejected += r.skipped.length
        }
      })
      const undoable = rememberDiff(label, before, await reload())
      say(`${done}${rejected ? ` · ${rejected} refused` : ''}`, undoable)
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  const plural = (n: number) => `${n} cell${n === 1 ? '' : 's'}`
  const copySel = () => {
    const r = data && copyBlock(data.products, vRows, data.dates, selected)
    if (!r) return
    clip.current = { block: r.block, tsv: r.tsv }
    navigator.clipboard?.writeText(r.tsv).catch(() => { /* blocked: the in-page copy still works */ })
    say(`Copied ${plural(r.count)} — counts and people`)
  }
  const paste = (block: Block, withPeople: boolean) => {
    if (!data || !selected.size) { say('Select where to paste first'); return }
    const { patches, skipped } = pastePatches(vRows, data.dates, selected, block, withPeople)
    void runBatch(patches, `Pasted ${plural(patches.length)}${withPeople ? ' with people' : ' (counts only)'}${skipped ? ` · ${skipped} didn't fit the visible grid` : ''}`, 'the paste')
  }
  const clearSel = () => {
    if (!data) return
    const { patches, kept } = clearPatches(data.products, selected)
    void runBatch(patches, `Cleared ${plural(patches.length)}${kept ? ` · kept the actual count on ${kept}` : ''}`, 'the clear')
  }
  // Cut = copy, then clear straight away (actuals stay, as with Clear). Ctrl/Cmd+V puts it wherever it
  // goes; Undo brings it back. Cut and paste are separate changes, so each undoes on its own.
  const cutSel = () => {
    if (!data || !copyBlock(data.products, vRows, data.dates, selected)) return
    copySel()
    const { patches, kept } = clearPatches(data.products, selected)
    void runBatch(patches, `Cut ${plural(patches.length)} — select where they go and press Ctrl/Cmd+V${kept ? ` · kept the actual count on ${kept}` : ''}`, 'the cut')
  }
  // Keyboard + clipboard. The page cannot read the clipboard on its own, so paste arrives as an event:
  // text that is exactly what MFlow copied pastes with people; anything else is a spreadsheet block,
  // counts only. Re-binds each render so the handlers see current state.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (offWarn) { if (e.key === 'Escape') setOffWarn(null); return }   // the rhythm warning is open: no grid keys behind it
      if ((tab !== 'grid' && tab !== 'dispatch' && tab !== 'work') || editing || typing()) return   // the editor and inputs keep their own keys (incl. undo)
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); void undo() }
      else if (mod && e.key.toLowerCase() === 'c' && selected.size) { e.preventDefault(); copySel() }
      else if (mod && e.key.toLowerCase() === 'x' && selected.size) { e.preventDefault(); cutSel() }
      else if (e.key === 'Escape') setSelected(new Set())
      else if (ARROWS[e.key] && !mod && selected.size && data) {
        // Spreadsheet movement: arrows move the selection, Shift+arrows grow a block from the anchor.
        // Only while something is selected, so arrows still scroll the page otherwise.
        e.preventDefault()
        const next = stepKey(vRows, data.dates, cursor.current ?? anchor.current, ...ARROWS[e.key])
        if (!next) return
        cursor.current = next
        if (e.shiftKey && anchor.current) setSelected(rectKeys(vRows, data.dates, anchor.current, next))
        else { anchor.current = next; setSelected(new Set([next])) }
        const el = document.querySelector<HTMLElement>(`[data-cell="${CSS.escape(next)}"]`)
        el?.focus({ preventScroll: true })
        el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) { e.preventDefault(); clearSel() }
      else if (e.key === 'Enter' && selected.size === 1) { e.preventDefault(); openEditor([...selected][0]) }
      else if (/^[0-9]$/.test(e.key) && !mod && !e.altKey && selected.size === 1) { e.preventDefault(); openEditor([...selected][0], undefined, e.key) }
    }
    const onPaste = (e: ClipboardEvent) => {
      if (tab !== 'grid' || editing || offWarn || typing() || !selected.size) return
      const text = e.clipboardData?.getData('text/plain') ?? ''
      e.preventDefault()
      if (clip.current && text.trim() === clip.current.tsv.trim()) paste(clip.current.block, true)
      else if (text.trim()) paste(parseTsv(text), false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('paste', onPaste)
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('paste', onPaste) }
  })

  // One function for the grid's whole life, so a click re-renders only the cells whose selection changed.
  const clickRef = useRef(clickCell)
  clickRef.current = clickCell
  const onCellClick = useCallback((key: string, e: MouseEvent<HTMLButtonElement>) => clickRef.current(key, e), [])
  const onToggleOpen = useCallback((s: string) => setOpen(o => { const n = new Set(o); if (n.has(s)) n.delete(s); else n.add(s); return n }), [])
  const onDaySheet = useCallback((d: string) => { goRef.current('sheet', d); setSelected(new Set()) }, [])

  const toggleStep = async (ourSku: string, step: Step, on: boolean) => {
    const planned = data?.products.find(r => r.ourSku === ourSku)?.steps.find(s => s.step === step)?.cells
      .some(c => c.date >= data.today && hasWork(c))
    if (!on && planned && !window.confirm(`Untick ${STEP_LABEL[step]}? Its plan for today and later is removed. Past days keep their counts.`)) return
    // The tick (and its row) shows at once; unticking also empties today-and-later, as the server does.
    if (!data) return
    const today = data.today
    version.current++
    setData(d => d && { ...d, products: d.products.map(r => r.ourSku !== ourSku ? r : {
      ...r, steps: r.steps.map(s => s.step !== step ? s : { ...s, on, cells: on ? s.cells : s.cells.filter(c => c.date < today) }),
    }) })
    try {
      await queueSave(() => apiPatch(`/planner/products/${encodeURIComponent(ourSku)}/steps`, { step, on }))
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }

  // The box ticks at once (a stand-in order task), the save and reload follow behind; a refused save reloads,
  // which puts the box back as the server has it.
  const material = async (familyId: string, m: 'raw' | 'pack', on: boolean) => {
    if (!data) return
    const start = data.start
    version.current++
    setData(d => d && {
      ...d,
      tasks: on
        ? [...d.tasks, { id: `pending-${familyId}-${m}`, date: d.today, kind: 'order', task: `ORDER ${m === 'raw' ? 'raw material' : 'packing material'}`, assignees: [], hours: 0.5, familyId, material: m, neededBy: null, forStart: start, fromRhythm: false, bySystem: true, done: false }]
        : d.tasks.filter(t => !(t.kind === 'order' && t.familyId === familyId && t.material === m && t.forStart === start)),
    })
    say(on ? 'Order task added to the buyer’s day sheet' : 'Order task removed')
    try { await queueSave(() => apiPost(`/planner/families/${familyId}/material`, { material: m, start, on })); await reload() }
    catch (e) { setErr(errorText(e)); void reload() }
  }
  const materialRef = useRef(material)
  materialRef.current = material
  const onMaterial = useCallback((f: string, m: 'raw' | 'pack', on: boolean) => void materialRef.current(f, m, on), [])
  const saveTask = async (v: { task: string; assignees: string[]; hours: number; done: boolean; date: string; units?: number | null; doneUnits?: number | null }) => {
    if (!taskEdit) return
    const { date, task } = taskEdit
    setTaskEdit(null)
    try {
      if (task) await apiPut(`/planner/tasks/${task.id}`, v)
      else await apiPost('/planner/tasks', { date, task: v.task, assignees: v.assignees, hours: v.hours })
      if (task && v.date !== date) say(`Moved to ${fmtDayMonth(v.date)}`)
      await reload()
    } catch (e) { setErr(errorText(e)) }
  }
  // Move a line to another day: the server moves what is left and adds it to that day (any day, not only this
  // week). Undo puts both days back as they were.
  const moveCellTo = async (key: string, to: string) => {
    const at = parseCellKey(key)
    closeEditor()
    // On screen at once, as an edit is (the reload after a save is the slow part): the from-day keeps what was
    // done, the to-day (if on screen) gains what is left and the people. The server's answer then lands.
    const row = data?.products.find(r => r.ourSku === at.ourSku)
    const c = row && cellOf(row, at.step, at.date)
    if (row && c) {
      const left = c.doneUnits != null ? Math.max(0, c.plannedUnits - c.doneUnits) : c.plannedUnits
      const d = cellOf(row, at.step, to)
      showNow([
        { ...at, plannedUnits: c.doneUnits ?? 0, assignees: c.doneUnits != null ? c.assignees : [] },
        ...(data!.dates.includes(to) ? [{ ...at, date: to, plannedUnits: (d?.plannedUnits ?? 0) + left, assignees: [...new Set([...(d?.assignees ?? []), ...c.assignees])] }] : []),
      ])
    }
    try {
      const r = await queueSave(() => apiPost<{ moved: number; to: string; before: { date: string; plannedUnits: number; assignees: string[] }[] }>('/planner/cells/move', { ourSku: at.ourSku, step: at.step, from: at.date, to }))
      remember({ label: 'the move', patches: r.before.map(b => ({ ourSku: at.ourSku, step: at.step, ...b })) })
      say(`Moved ${r.moved.toLocaleString('en-IN')} to ${fmtDayMonth(to)}`, true)
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  // Duty roster Paste: the copied line or task on another person's day. The crew comes along when pasted on
  // one of its own people (Mithun's FFS line onto Mithun's Tuesday brings Navratan); anyone else gets it alone.
  // A product line that day already planned keeps its target — the people join it; never a silent overwrite.
  const pasteLine = async (l: Line, person: string, date: string, cut = false) => {
    if (!data) return
    const people = l.people.includes(person) ? l.people : [person]
    // Cut + paste moves it: a task to that day and person; a line's plan (what is left of it) to that day, given to
    // that person (or its crew, pasted on one of them) — Tahsin 2026-10-18.
    if (cut && l.kind !== 'work') {
      const t = data.tasks.find(x => x.id === l.id)
      if (!t) return
      try {
        await queueSave(() => apiPut(`/planner/tasks/${t.id}`, { task: t.task, assignees: people, hours: t.hours, done: t.done, date }))
        say(`Moved to ${personName(person, new Map(data.people.map(p => [p.userId, p.name])))} · ${fmtDayMonth(date)}`)
        await reload()
      } catch (e) { setErr(errorText(e)) }
      return
    }
    if (cut && l.kind === 'work' && l.person) {
      // One person's share of a split line: what is left of it becomes the target's own (added to theirs that day).
      const row = data.products.find(r => r.ourSku === l.ourSku)
      const left = l.done != null ? Math.max(0, l.planned - l.done) : l.planned
      const there = mineOn(row ? cellOf(row, l.step, date) : undefined, person)
      try {
        await shareTo(l.ourSku, l.step, date, person, (there?.planned ?? 0) + left)
        await shareTo(l.ourSku, l.step, l.date, l.person, l.done ?? 0)
        say(`Moved ${left.toLocaleString('en-IN')} to ${personName(person, new Map(data.people.map(p => [p.userId, p.name])))} · ${fmtDayMonth(date)}`)
        await reload()
      } catch (e) { setErr(errorText(e)); void reload() }
      return
    }
    if (cut && l.kind === 'work') {
      const row = data.products.find(r => r.ourSku === l.ourSku)
      const dst = row && cellOf(row, l.step, date)
      if (date === l.date) {   // same day, another person: the line changes hands
        const c = row && cellOf(row, l.step, date)
        if (c) saveCell({ plannedUnits: c.plannedUnits, doneUnits: c.doneUnits, assignees: people }, cellKey(l.ourSku, l.step, date))
        return
      }
      await moveCellTo(cellKey(l.ourSku, l.step, l.date), date)
      // The move takes the line's people along; pasted on someone outside the crew, it is theirs instead (with
      // whoever was already on that day's line). Worked out from before the move — `data` here is that plan.
      if (!l.people.includes(person)) {
        const left = l.done != null ? Math.max(0, l.planned - l.done) : l.planned
        saveCell({ plannedUnits: (dst?.plannedUnits ?? 0) + left, doneUnits: dst?.doneUnits ?? null, assignees: [...new Set([...(dst?.assignees ?? []), ...people])] }, cellKey(l.ourSku, l.step, date))
      }
      return
    }
    if (l.kind !== 'work') {
      try {
        await queueSave(() => apiPost('/planner/tasks', { date, task: l.label, assignees: people, hours: l.hours }))
        say(`Pasted on ${fmtDayMonth(date)}`)
        await reload()
      } catch (e) { setErr(errorText(e)) }
      return
    }
    const row = data.products.find(r => r.ourSku === l.ourSku)
    const c = row && cellOf(row, l.step, date)
    // An empty day, or a crew pasted onto one of its own: the line as it was (people, its target) — and a new filling
    // brings its dispatch, as on the grid. Anyone else gets their own card: their own target, the copied card's.
    if (!c || (!c.plannedUnits && !c.assignees.length) || (l.people.length > 1 && l.people.includes(person))) {
      const assignees = [...new Set([...(c?.assignees ?? []), ...people])]
      saveCell({ plannedUnits: c?.plannedUnits || l.planned, doneUnits: c?.doneUnits ?? null, assignees }, cellKey(l.ourSku, l.step, date))
      if (c?.plannedUnits) say(`Already planned ${c.plannedUnits.toLocaleString('en-IN')} on ${fmtDayMonth(date)} — kept; ${people.length > 1 ? 'they join' : 'joined'}`, true)
      return
    }
    if (mineOn(c, person)) { say(`${personName(person, new Map(data.people.map(p => [p.userId, p.name])))} is already on it that day`); return }
    try {
      await shareTo(l.ourSku, l.step, date, person, l.planned)
      say(c.assignees.length > 1 && !c.shares?.length ? 'Joined the crew on that line (one shared count)' : `Pasted — their own target ${l.planned.toLocaleString('en-IN')}`)
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  // Duty roster "Needs someone": give an unassigned line or task to one person.
  const giveTo = async (line: { key: string } | { taskId: string }, person: string) => {
    if (!data) return
    if ('taskId' in line) {
      const t = data.tasks.find(x => x.id === line.taskId)
      if (!t) return
      try { await queueSave(() => apiPut(`/planner/tasks/${t.id}`, { task: t.task, assignees: [person], hours: t.hours, done: t.done })); await reload() } catch (e) { setErr(errorText(e)) }
      return
    }
    const at = parseCellKey(line.key)
    const row = data.products.find(r => r.ourSku === at.ourSku)
    const c = row && cellOf(row, at.step, at.date)
    if (!c) return
    saveCell({ plannedUnits: c.plannedUnits, doneUnits: c.doneUnits, assignees: [...new Set([...c.assignees, person])] }, line.key)
  }
  const deleteTask = async (id: string) => {
    setTaskEdit(null)
    try { await apiDelete(`/planner/tasks/${id}`); await reload() } catch (e) { setErr(errorText(e)) }
  }
  // Counts from the week board: actuals only, same cells as the grid. A refused one (e.g. a step no longer
  // done) reloads to show what the server kept.
  const saveDone = async (entries: DoneEntry[]) => {
    try {
      showNow(entries.map(e => ({ ...e })))
      const r = await queueSave(() => apiPost<{ applied: number; skipped: unknown[] }>('/planner/cells/done', { cells: entries }))
      if (r.skipped.length) say(`${r.skipped.length} count${r.skipped.length > 1 ? 's' : ''} refused`)
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  // Week board + Add: packs a person says they did ADD to the cell's count, and they join the cell. If they are
  // already on it only the count changes (the cell keeps who made it, rhythm or hand).
  // One person's own target on a line: the server splits a one-person line, adds to a split one, starts an empty one,
  // or takes them into a crew line (Tahsin 2026-10-18).
  const shareTo = (ourSku: string, step: Step, date: string, person: string, plannedUnits: number) =>
    queueSave(() => apiPost('/planner/cells/share', { ourSku, step, date, person, plannedUnits }))
  // What a person has on a line: their share of a split line, the whole line if they are on a plain one.
  const mineOn = (c: Cell | undefined, person: string) => {
    const x = c?.shares?.find(y => y.person === person)
    return x ? { planned: x.plannedUnits, done: x.doneUnits } : c?.assignees.includes(person) ? { planned: c.plannedUnits, done: c.doneUnits } : null
  }
  const addWork = async (w: WorkAdd) => {
    if (!data) return
    const cell = data.products.find(r => r.ourSku === w.ourSku)?.steps.find(s => s.step === w.step)?.cells.find(c => c.date === w.date)
    try {
      if (w.with.length) {
        // A crew ("With"): one shared line, one target and one count for all of them.
        const everyone = [w.person, ...w.with]
        const doneUnits = w.units == null ? (cell?.doneUnits ?? null) : (cell?.doneUnits ?? 0) + w.units
        await queueSave(() => apiPut('/planner/cells', { ourSku: w.ourSku, step: w.step, date: w.date, plannedUnits: w.target ?? cell?.plannedUnits ?? 0, doneUnits, assignees: [...new Set([...(cell?.assignees ?? []), ...everyone])] }))
      } else {
        const before = mineOn(cell, w.person)
        // Not on the line yet: their own target (unplanned work they did: the target is what they did).
        if (w.target != null || !before) await shareTo(w.ourSku, w.step, w.date, w.person, w.target ?? w.units ?? 0)
        if (w.units != null) {
          // Their count: their own share's, or the whole line's when it is theirs alone (or a crew's).
          const mine = before ?? (cell && !cell.assignees.length ? { planned: 0, done: cell.doneUnits } : null)
          await queueSave(() => apiPost('/planner/cells/done', { cells: [{ ourSku: w.ourSku, step: w.step, date: w.date, doneUnits: (mine?.done ?? 0) + w.units!, person: w.person }] }))
        }
      }
      say(w.units == null ? `${STEP_LABEL[w.step]} target set: ${(w.target ?? 0).toLocaleString('en-IN')}`
        : w.units ? `${w.units.toLocaleString('en-IN')} ${STEP_LABEL[w.step].toLowerCase()} added` : `${STEP_LABEL[w.step]} counted`)
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  const addTask = async (t: TaskAdd) => {
    try {
      const made = await queueSave(() => apiPost<PlanTask>('/planner/tasks', { date: t.date, task: t.task, assignees: [...new Set([t.person, ...t.with])], hours: t.hours }))
      if (t.done) await queueSave(() => apiPatch(`/planner/tasks/${made.id}/done`, { done: true }))
      say('Task added')
      await reload()
    } catch (e) { setErr(errorText(e)); void reload() }
  }
  const taskDone = async (id: string, done: boolean) => {
    try { await queueSave(() => apiPatch(`/planner/tasks/${id}/done`, { done })); await reload() } catch (e) { setErr(errorText(e)) }
  }
  // A counted task's actual (Stickering / Batch-coding).
  const taskCount = async (id: string, doneUnits: number) => {
    try { await queueSave(() => apiPatch(`/planner/tasks/${id}/count`, { doneUnits })); await reload() } catch (e) { setErr(errorText(e)) }
  }
  const onTaskOpen = useCallback((date: string, task: PlanTask | null) => setTaskEdit({ date, task }), [])

  const stepRef = useRef(toggleStep)
  stepRef.current = toggleStep
  const onToggleStep = useCallback((ourSku: string, step: Step, on: boolean) => void stepRef.current(ourSku, step, on), [])

  if (!data) return <div className="p-4 text-sm text-ink-soft">{err ?? 'Loading the plan…'}</div>
  const shortCount = data.products.filter(r => r.shortSteps.length).length

  return (
    <div className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-4 p-4 text-ink">
      <header className="flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight">Task Planner</h1>
          {/* What the open view is for — the pills say which group it is in (Tahsin 2026-10-18). */}
          <p className="text-xs leading-relaxed text-ink-faint">{TAB_SAYS[tab]}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* In the order the week runs (Tahsin 2026-10-18): incoming demand, plan (two views of one plan), act, track —
              each its own pill, like Rhythm & setup. */}
          <nav aria-label="Views" className="inline-flex flex-wrap items-center gap-2">
            {TAB_GROUPS.map(g => (
              <span key={g.label || 'demand'} className={`inline-flex items-center gap-0.5 rounded-full bg-surface-alt p-1 backdrop-blur-lg ${g.tabs.some(t => t.value === tab) ? 'ring-2 ring-accent/40' : ''}`}>
                {g.label && <span className="px-1.5 text-[10px] font-bold uppercase tracking-wide text-ink-faint">{g.label}</span>}
                {g.tabs.map(t => (
                  <button key={t.value} type="button" title={TAB_SAYS[t.value]} aria-current={tab === t.value ? 'page' : undefined}
                    onClick={() => { setTab(t.value); setEditing(null); setSelected(new Set()) }}
                    className={`rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${tab === t.value ? 'bg-accent text-white shadow-md' : 'text-ink-soft hover:bg-surface hover:text-ink'}`}>
                    {t.label}
                  </button>
                ))}
              </span>
            ))}
          </nav>
          {/* Set-up last: the standing pattern behind the plan, not a step of the week (Tahsin 2026-10-18). */}
          <Link to="/task-planner/rhythm" className={btn}>Rhythm &amp; setup</Link>
        </div>
      </header>
      {err && <p role="alert" className="text-xs text-bad">{err}</p>}

      {tab === 'grid' && (
        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 print:hidden">
              <input type="search" className={`${field} w-44`} placeholder="Find a product" aria-label="Find a product" value={query} onChange={e => setQuery(e.target.value)} />
              <select className={field} aria-label="Show" value={filter} onChange={e => setFilter(e.target.value as Filter)}>
                {FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              {/* Channels (Tahsin 2026-11-03): tick clients to see only the products they have orders for in these days.
                  A ticked channel with no orders this week stays listed, so it can be unticked. */}
              <details className="relative">
                <summary className={`${field} cursor-pointer list-none ${channels.size ? 'border-accent font-bold text-accent-ink' : ''}`} aria-label="Channels" title={channels.size ? `Showing products with orders from: ${[...channels].sort().join(', ')}` : 'Show only the products a channel has orders for'}>
                  {channels.size === 1 ? [...channels][0] : channels.size ? `${channels.size} channels` : 'All channels'} ▾
                </summary>
                <div className={`${popover} absolute left-0 top-[calc(100%+6px)] z-50 flex max-h-80 w-60 flex-col gap-1 overflow-y-auto p-2 text-sm`}>
                  {[...new Set([...channelsOf(data), ...channels])].sort((a, b) => a.localeCompare(b)).map(c => (
                    <label key={c} className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-surface-alt">
                      <input type="checkbox" className="accent-accent" checked={channels.has(c)}
                        onChange={e => setChannels(s => { const x = new Set(s); if (e.target.checked) x.add(c); else x.delete(c); return x })} />
                      <span>{c}</span>
                    </label>
                  ))}
                  {!channelsOf(data).length && !channels.size && <span className="px-1 text-xs text-ink-faint">No orders in these days.</span>}
                  {channels.size > 0 && <button type="button" className="mt-1 self-start text-xs font-bold text-accent-ink underline" onClick={() => setChannels(new Set())}>Show all channels</button>}
                </div>
              </details>
              <select className={`${field} ${step !== 'all' ? 'border-accent font-bold text-accent-ink' : ''}`} aria-label="Step" value={step} onChange={e => setStep(e.target.value as StepFilter)}>
                <option value="all">All steps</option>
                {STEPS.map(s => <option key={s} value={s}>{STEP_LABEL[s]} only</option>)}
              </select>
              <button type="button" className={btn} onClick={() => setOpen(new Set(data.products.map(r => r.ourSku)))}>Expand all</button>
              <button type="button" className={btn} onClick={() => setOpen(new Set())}>Collapse all</button>
              <span className="text-xs text-ink-faint">{data.products.length} products · {shortCount} still short · showing {rows.length}</span>
              <details className="relative">
                <summary className="cursor-pointer list-none text-xs font-bold text-accent-ink underline decoration-line underline-offset-2">ⓘ Colours</summary>
                <div className={`${popover} absolute right-0 top-[calc(100%+6px)] z-50 flex w-64 flex-col gap-2 p-3 text-xs`}>
                  {[['bg-accent-soft', 'Planned'], ['bg-good-soft', 'Done in full'], ['bg-warn-soft', 'Partly done'], ['bg-bad-soft', 'Nothing done'],
                    ['border border-dashed border-ink-faint', 'Past day, actual not entered'], ['shadow-[inset_0_0_0_2px_var(--color-bad)]', 'After the last dispatch target']]
                    .map(([cls, label]) => <span key={label} className="inline-flex items-center gap-1.5"><i className={`inline-block h-3.5 w-3.5 rounded ${cls}`} />{label}</span>)}
                  <span className="mt-1 font-bold">Orders on their day (hover one for client, units and POs)</span>
                  {([['due', false, 'Due, still to ship'], ['missed', false, 'Due date missed'], ['due', true, 'At risk: not planned to be filled by its date'],
                    ['good', false, 'Past: 90%+ shipped'], ['part', false, 'Past: 50–89% shipped'], ['low', false, 'Past: under 50% shipped'], ['none', false, 'Past: nothing shipped'], ['expired', false, 'Expired: the PO lapsed'], ['closed', false, 'Closed before it all shipped (cancelled, will not fulfill…)']] as const)
                    .map(([tone, risk, label]) => <span key={label} className="inline-flex items-center gap-1.5"><OrderMark tone={tone} risk={risk} title={label} />{label}</span>)}
                </div>
              </details>
            </div>
            <button type="button" className={`${btnPrimary} print:hidden`} onClick={printPlan}>Print plan</button>
          </div>
          <h2 className="mb-2 hidden font-display text-lg font-bold print:block">Task plan · {fmtDayMonth(data.dates[0])} – {fmtDayMonth(data.dates[6])} {data.dates[6].slice(0, 4)}</h2>

  
          {/* relative z-40: the bar's backdrop blur makes its own layer, and the grid (also blurred) comes later
            on the page — without this the Copy last week options open BEHIND the grid and the button looks dead. */}
        <div className="relative z-40 flex flex-wrap items-center gap-2 rounded-t-2xl border border-b-0 border-line bg-surface px-3 py-2 backdrop-blur-lg print:hidden" aria-label="Dates shown">
            <span className={`mr-auto ${eyebrow}`}>Showing 7 days</span>
            {/* One way to plan a week (Tahsin 2026-10-18): open orders' quantities, people from last week or the rhythm. */}
            <button type="button" className={btnPrimary} title="Plan these 7 days from the open orders, with the people of last week or of the weekly rhythm — preview first (overtime, days off, what does not fit)" onClick={() => setLikeOpen(true)}>Plan the week</button>
            <button type="button" className={btn} aria-label="Previous 7 days" onClick={() => load(addDays(data.start, -7))}>‹</button>
            <label className={`inline-flex items-center gap-1.5 ${eyebrow}`}>
              Start <input type="date" className={field} aria-label="Plan start date" value={data.start} onChange={e => e.target.value && load(e.target.value)} />
            </label>
            <span className="px-1.5 font-display text-sm font-bold">→ {fmtDayMonth(data.dates[6])}</span>
            <button type="button" className={btn} aria-label="Next 7 days" onClick={() => load(addDays(data.start, 7))}>›</button>
          </div>

          <PlanGrid
            rows={rows} dates={data.dates} today={data.today} people={data.people}
            families={data.families} start={data.start} tasks={data.tasks} hours={data.hours} teams={data.teams} buffers={data.buffers} onMaterial={onMaterial} onTaskOpen={onTaskOpen}
            isOpen={isOpen} condensed={condensed} pulse={null} selected={selected} dispatchTotals={totals} totalsStep={totalsStep}
            onToggleOpen={onToggleOpen}
            onToggleStep={onToggleStep}
            onCellClick={onCellClick}
            onCellOpen={openEditor}
            onDaySheet={onDaySheet}
          />
          <div className="mt-4"><OverflowPanel data={data} /></div>
        </section>
      )}

      {(tab === 'dispatch' || tab === 'work') && (() => {
        // These saves bring no prep or dispatch from the page; the server places filling behind a dispatch (plannerAutoFill).
        const assigneesOf = (sku: string, step: Step, date: string) => { const r = data.products.find(x => x.ourSku === sku); return (r && cellOf(r, step, date)?.assignees) ?? [] }
        return tab === 'dispatch' ? (
          <DispatchSheet data={data} onRefresh={refresh} onShift={n => load(addDays(data.start, n), DISPATCH_DAYS)}
            onOpenWork={product => { writePersisted('wrk-search', product); setTab('work') }}
            onSave={(sku, date, units) => {
              const row = data.products.find(r => r.ourSku === sku)
              const c = row && cellOf(row, 'dispatch', date)
              saveCell({ plannedUnits: units, doneUnits: c?.doneUnits ?? null, assignees: c?.assignees ?? [] }, cellKey(sku, 'dispatch', date), true)
            }} />
        ) : (
          <WorkSheet data={data} onShift={n => load(addDays(data.start, n), DISPATCH_DAYS)}
            onSave={v => saveCell({ plannedUnits: v.plannedUnits, doneUnits: v.doneUnits, assignees: assigneesOf(v.ourSku, v.step, v.date) }, cellKey(v.ourSku, v.step, v.date), true)}
            onBatch={(patches, done, label) => void runBatch(patches, done, label)} onCrewSaved={() => void reload()} />
        )
      })()}

      {tab === 'board' && <WeekBoard data={data} onDone={saveDone} onTaskDone={taskDone} onTaskCount={taskCount} onAddWork={addWork} onAddTask={addTask}
        onOpenCell={(key, rect) => openEditor(key, rect)} onOpenTask={onTaskOpen} onGiveTo={(l, p) => void giveTo(l, p)} onPaste={(l, p, d, cut) => void pasteLine(l, p, d, cut)} onStart={s => void load(s)} onLikeLastWeek={() => setLikeOpen(true)} />}
      {/* Same window as the grid: moving it here moves the grid too. */}
      {/* Incoming demand (Tahsin 2026-10-18): only what was ordered, by category, against last week — no progress around it. */}
      {/* No date range (Tahsin 2026-11-20): the aggregator scrolls endlessly, like Dispatch and Work; the PO list and the
          category comparison are the last 7 days (to today, by due date) against the 7 before. A calendar week still
          running compared a part week with a whole one; any 7 days in a row hold one of each weekday, so weekends cancel. */}
      {/* Date range (Tahsin 2026-12-11): Last 7 / 15 / 30 days or MTD — the PO list, the charts and the tables all follow it;
          the tables compare it with the window before (MTD against LMTD). The aggregator above keeps its own endless dates. */}
      {tab === 'demand' && (() => {
        const cur = demandWindow(demandRange, data.today), prev = demandWindow(demandRange, data.today, 1)
        const k = `${demandRange}|${cur.from}|${demandVer}`
        return (
        <section className="flex flex-col gap-3">
          <PoAggregator today={data.today} onChanged={() => { clearProgressCache(); setDemandVer(v => v + 1); void reload() }} />
          <div className="flex flex-wrap items-center gap-2">
            <span className={eyebrow}>Date range</span>
            <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Date range">
              {DEMAND_RANGES.map(([r, label]) => (
                <button key={r} type="button" role="radio" aria-checked={demandRange === r} onClick={() => setDemandRange(r)}
                  title={r === 'mtd' ? 'This month to today, against the same days last month (LMTD)' : `The last ${r} days to today, against the ${r} days before`}
                  className={`rounded-full px-3 py-1 text-xs font-bold ${demandRange === r ? 'bg-accent text-white' : 'bg-surface-alt text-ink-soft hover:text-ink'}`}>{label}</button>
              ))}
            </div>
            <span className="text-xs text-ink-faint">{fmtDayMonth(cur.from)} – {fmtDayMonth(cur.to)} against {fmtDayMonth(prev.from)} – {fmtDayMonth(prev.to)}</span>
          </div>
          <DemandPos key={`pos|${k}`} range={demandRange} win={cur} sizeOf={sku => data.products.find(r => r.ourSku === sku)?.packSizeGrams ?? null} />
          <WeekCompare key={k} start={cur.from} win={cur} prevWin={prev} range={demandRange} measures={['ordered']} trend families={data.families}
            sizeOf={sku => data.products.find(r => r.ourSku === sku)?.packSizeGrams ?? null} familyOf={sku => data.products.find(r => r.ourSku === sku)?.familyId ?? null} />
        </section>
      ) })()}
      {tab === 'progress' && <ProgressView today={data.today} onChanged={() => { setDemandVer(v => v + 1); void reload() }} families={data.families}
        sizeOf={sku => data.products.find(r => r.ourSku === sku)?.packSizeGrams ?? null} />}

      {likeOpen && (
        <PlanWeek data={data} onClose={() => setLikeOpen(false)}
          onDone={r => {
            setLikeOpen(false)
            const before = data
            // Undo puts the plan's lines back as they were (tasks are not part of undo).
            void reload().then(after => say(`Planned ${r.cells} lines${r.tasks ? `, ${r.tasks} tasks` : ''}${r.prepCrews ? `, and ${r.prepCrews} stickering / batch-coding crew${r.prepCrews === 1 ? '' : 's'} (their counts go on the Work tab)` : ''} for the week`, rememberDiff('planning the week', before, after)))
          }} />
      )}
      {taskEdit && (
        <TaskEditor key={taskEdit.task?.id ?? `new-${taskEdit.date}`} date={taskEdit.date} today={data.today} task={taskEdit.task} people={data.people} guests={data.guests}
          onSave={v => void saveTask(v)} onDelete={taskEdit.task ? () => void deleteTask(taskEdit.task!.id) : undefined} onClose={() => setTaskEdit(null)} />
      )}

      {tab === 'sheet' && (
        <DaySheet dates={data.dates} today={data.today} date={sheetDate ?? (data.dates.includes(data.today) ? data.today : data.dates[0])} onDate={setSheetDate} />
      )}

      {editing && (() => {
        const { ourSku, step, date } = parseCellKey(editing.key)
        const row = data.products.find(r => r.ourSku === ourSku)
        return row ? (
          <CellEditor key={editing.key} row={row} step={step} date={date} today={data.today} people={data.people} guests={data.guests}
            anchor={editing.rect} seed={editing.seed} onSave={saveCell} onMove={to => void moveCellTo(editing.key, to)} onClose={closeEditor} />
        ) : null
      })()}

      {tab === 'grid' && selected.size > 0 && !editing && (
        <SelectionBar count={selected.size} people={data.people} guests={data.guests}
          onEdit={() => openEditor([...selected][0])} onCopy={copySel} onCut={cutSel}
          onPaste={() => clip.current ? paste(clip.current.block, true) : say('Copy some cells first, or press Ctrl+V to paste from Excel')}
          onClear={clearSel} onDone={() => setSelected(new Set())}
          onAssign={(who, replace) => void runBatch(assignPatches(selected, who, replace), `${replace ? 'Set' : 'Added'} ${who.length ? `${who.length} ${who.length === 1 ? 'person' : 'people'}` : 'nobody'} on ${plural(selected.size)}`, 'the assignment')} />
      )}

      {offWarn && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/30 p-4 print:hidden" onMouseDown={() => setOffWarn(null)}>
          <div role="alertdialog" aria-label="Not on the rhythm" className={`${popover} flex w-full max-w-sm flex-col gap-3 p-4`} onMouseDown={e => e.stopPropagation()}>
            <div className="font-display text-sm font-bold">⚠ This dispatch doesn't fit the weekly rhythm</div>
            <div className="text-xs text-ink-faint">{offWarn.product} — the prep was planned the day before, on a day the rhythm doesn't run it:</div>
            <ul className="flex flex-col gap-1 text-xs">
              {offWarn.items.map(i => (
                <li key={i.step}><b>{STEP_LABEL[i.step]}</b> on {fmtDay(i.date)} · rhythm runs it {i.runsOn.length ? i.runsOn.map(d => WEEKDAY[d]).join(', ') : 'on no day'}</li>
              ))}
            </ul>
            <div className="text-xs text-ink-faint">It is saved as planned. Move the cells (Ctrl/Cmd+X, V), or undo it.</div>
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} onClick={() => { setOffWarn(null); setToast(null); void undo() }}>Undo the dispatch</button>
              <button type="button" className={btnPrimary} autoFocus onClick={() => setOffWarn(null)}>OK, keep it</button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div role="status" aria-live="polite" className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] left-1/2 z-50 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2.5 rounded-full bg-ink py-2 pl-4 pr-2 text-xs font-bold text-canvas shadow-xl print:hidden">
          <span>{toast}</span>
          {toastUndo && <button type="button" className="rounded-full px-2.5 py-1 text-accent-soft hover:bg-canvas/15" onClick={() => { setToast(null); void undo() }}>Undo</button>}
        </div>
      )}
    </div>
  )
}
