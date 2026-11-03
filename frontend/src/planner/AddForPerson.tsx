import { useMemo, useState } from 'react'
import { STEP_LABEL, type PlannerResponse, type Step } from './types'
import { fmtDayMonth } from './dates'
import NumberField from './NumberField'
import PersonPicker from './PersonPicker'
import { personName, poTarget, poTargetNote } from './view'
import { btn, btnPrimary, eyebrow, field, popover, withPack } from './ui'

// From the week board: give one person's day a target, add what they tell you at the end of it — packs of a
// product they did (planned or not) — or add a task. Packs ADD to the cell's count: a cell is one count shared
// by its people, so asking each person in turn and adding what each says gives the total. The person joins the cell.
// target: the cell's planned units, when typed (left blank = the plan stays as it is).
// units: packs done, or null when only a target is being set (any day, future too — Tahsin 2026-10-18).
// with: others who share it — an FFS crew (Mithun + Navratan): one target, one count, on every card.
export interface WorkAdd { ourSku: string; step: Step; date: string; units: number | null; person: string; with: string[]; target: number | null }
export interface TaskAdd { date: string; task: string; hours: number; person: string; with: string[]; done: boolean }

export default function AddForPerson({ data, person, name, date, onWork, onTask, onClose }: {
  data: PlannerResponse; person: string; name: string; date: string
  onWork: (w: WorkAdd) => void; onTask: (t: TaskAdd) => void; onClose: () => void
}) {
  const canCount = date <= data.today
  const [mode, setMode] = useState<'work' | 'task'>('work')
  const [find, setFind] = useState('')
  // Any catalog product, ordered or not: work can start before the PO comes (Tahsin 2026-11-03).
  const products = useMemo(() => [...data.products, ...(data.others ?? [])]
    .filter(r => r.inCatalog && r.steps.some(s => s.on))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || (a.packSizeGrams ?? 0) - (b.packSizeGrams ?? 0)), [data.products, data.others])
  // The person's own lines that day first: what they were planned on is the likeliest answer.
  const mine = new Set(data.products.filter(r => r.steps.some(s => s.cells.some(c => c.date === date && c.assignees.includes(person)))).map(r => r.ourSku))
  const shown = products
    .filter(r => !find.trim() || withPack(r.displayName, r.packSizeGrams).toLowerCase().includes(find.trim().toLowerCase()) || r.ourSku.toLowerCase().includes(find.trim().toLowerCase()))
    .sort((a, b) => Number(mine.has(b.ourSku)) - Number(mine.has(a.ourSku)))
  const [sku, setSku] = useState<string>('')
  const row = products.find(r => r.ourSku === sku) ?? null
  const steps = row ? row.steps.filter(s => s.on).map(s => s.step) : []
  const [step, setStep] = useState<Step | ''>('')
  const st: Step | '' = step && steps.includes(step) ? step : (steps.find(s => row?.steps.find(x => x.step === s)?.cells.some(c => c.date === date && c.assignees.includes(person))) ?? steps.find(s => s === 'filling_casing') ?? steps[0] ?? '')
  const cell = row && st ? row.steps.find(s => s.step === st)?.cells.find(c => c.date === date) : undefined
  const [units, setUnits] = useState<number | null>(null)
  const [target, setTarget] = useState<{ key: string; n: number | null } | null>(null)
  const cellKey = `${sku}|${st}`
  const [task, setTask] = useState('')
  const [hours, setHours] = useState(1)
  const [done, setDone] = useState(canCount)
  const [withs, setWiths] = useState<string[]>([])
  // Solo (no With): the target is this person's own — their share of a split line, the line if it is theirs alone; a
  // line someone else is on splits so each has their own (Tahsin 2026-10-18). With a crew: the line's one shared target.
  const crew = withs.length > 0
  const myShare = cell?.shares?.find(x => x.person === person)
  const myLine = myShare ? { planned: myShare.plannedUnits, done: myShare.doneUnits } : cell?.assignees.includes(person) ? { planned: cell.plannedUnits, done: cell.doneUnits } : null
  const base = crew ? (cell?.plannedUnits ?? 0) : (myLine?.planned ?? 0)
  // A line with no plan yet starts from what the POs need (Tahsin 2026-11-03); still editable.
  const po = row && st && !cell?.plannedUnits ? poTarget(row, st, date, data.today) : null
  const tgt = target?.key === cellKey ? target.n : (base || (po?.units ?? null))
  const names = new Map(data.people.map(p => [p.userId, p.name]))

  // 0 is a real answer: planned but did none (Tahsin 2026-10-17) — it counts the line as not done.
  const newTarget = tgt != null && tgt !== base
  // Putting someone on a line that already has the target you want is a goal too: the target box starts at the
  // line's plan, so 350 on a line planned 350 changes nothing but still puts this person on it (Tahsin 2026-10-18).
  const onLine = cell?.assignees ?? []
  const joins = !!row && !!st && [person, ...withs].some(u => !onLine.includes(u))
  const okWork = !!row && !!st && ((canCount && units != null && units >= 0) || newTarget || (joins && tgt != null && tgt > 0))
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20 p-4 print:hidden" onClick={onClose}>
      <form className={`${popover} flex w-full max-w-md flex-col gap-3 p-4`} onClick={e => e.stopPropagation()}
        onSubmit={e => {
          e.preventDefault()
          if (mode === 'work' && okWork) onWork({ ourSku: row!.ourSku, step: st as Step, date, units: canCount ? units : null, person, with: withs, target: newTarget ? tgt : null })
          if (mode === 'task' && task.trim()) onTask({ date, task: task.trim(), hours, person, with: withs, done })
        }}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-base font-bold">Add for {name}</h2>
          <span className="text-xs text-ink-faint">{fmtDayMonth(date)}</span>
        </div>
        <div className="flex gap-1">
          <button type="button" className={mode === 'work' ? btnPrimary : btn} title={canCount ? 'Packs of a product: set a target, or record how many they did' : 'Packs of a product: set a target for the day'} onClick={() => setMode('work')}>{canCount ? 'Packs (target / done)' : 'Packs target'}</button>
          <button type="button" className={mode === 'task' ? btnPrimary : btn} title="A task with no product, e.g. cleaning the grinder" onClick={() => setMode('task')}>A task</button>
        </div>

        {mode === 'work' ? (<>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Product
            <input autoFocus className={field} placeholder="Type to find a product" value={find} onChange={e => setFind(e.target.value)} />
          </label>
          {/* Plain rows, not a <select size>: React shows a listbox's first option as picked while nothing is, and
              clicking that row then changes nothing — the form looked stuck (Tahsin 2026-10-17). */}
          <div role="listbox" aria-label="Product" className="-mt-2 flex max-h-40 flex-col overflow-y-auto rounded-lg border border-line bg-surface-solid p-1">
            {shown.map(r => (
              <button key={r.ourSku} type="button" role="option" aria-selected={r.ourSku === sku}
                className={`flex items-baseline justify-between gap-2 rounded-md px-2 py-1 text-left text-sm ${r.ourSku === sku ? 'bg-accent text-white' : 'text-ink hover:bg-surface-alt'}`}
                onClick={() => { setSku(r.ourSku); setStep('') }}>
                <span>{mine.has(r.ourSku) ? '★ ' : ''}{withPack(r.displayName, r.packSizeGrams)}</span>
                {/* What the open orders still need: the same number as the grid's row header. */}
                <span className={`flex-none text-xs ${r.ourSku === sku ? 'text-white/80' : 'text-ink-faint'}`}>{r.requiredUnits ? `${r.requiredUnits.toLocaleString('en-IN')} on order` : 'no open orders'}</span>
              </button>
            ))}
            {!shown.length && <span className="px-2 py-1 text-xs text-ink-faint">No product matches.</span>}
          </div>
          {row && (
            <div className="flex flex-wrap items-end gap-3">
              <label className={`flex flex-col gap-1 ${eyebrow}`}>Step
                <select className={`${field} normal-case`} value={st} onChange={e => setStep(e.target.value as Step)}>
                  {steps.map(s => <option key={s} value={s}>{STEP_LABEL[s]}</option>)}
                </select>
              </label>
              <label className={`flex w-28 flex-col gap-1 ${eyebrow}`}>Target
                <NumberField integer min={0} className={field} value={tgt} onValue={n => setTarget({ key: cellKey, n })} aria-label="Target packs" />
              </label>
              {po && tgt === po.units && <span className="basis-full text-xs text-ink-soft">{poTargetNote(po, fmtDayMonth)}</span>}
              {canCount && (
                <label className={`flex w-28 flex-col gap-1 ${eyebrow}`}>Packs done
                  <NumberField integer min={0} className={field} value={units} onValue={setUnits} aria-label="Packs done" />
                </label>
              )}
            </div>
          )}
          {row && st && (
            <span className="-mt-1 text-xs text-ink-soft">
              {!crew ? (
                myLine ? <>{name}'s target {myLine.planned.toLocaleString('en-IN')}{myLine.done != null ? <>, {myLine.done.toLocaleString('en-IN')} counted</> : ''}{cell?.shares?.length ? ' (their own share)' : ''}. </>
                : !cell || !cell.assignees.length ? 'Not planned that day. '
                : cell.assignees.length > 1 && !cell.shares?.length ? <>A crew's line (one shared count): {name} joins the crew. </>
                : <>{onLine.map(u => personName(u, names)).join(', ')} {onLine.length > 1 ? 'have' : 'has'} it — {name} gets <b>their own</b> target and count. </>
              ) : cell ? <>Planned {cell.plannedUnits.toLocaleString('en-IN')}{cell.doneUnits != null ? <>, {cell.doneUnits.toLocaleString('en-IN')} counted so far</> : ''}. </> : 'Not planned that day. '}
              {newTarget ? <>{crew ? 'Target' : `${name}'s target`} becomes <b>{tgt!.toLocaleString('en-IN')}</b>. </> : ''}
              {units == null && joins && tgt != null && tgt > 0 ? <>{[person, ...withs].filter(u => !onLine.includes(u)).map(u => u === person ? name : personName(u, names)).join(', ')} {withs.length ? 'join' : 'joins'} it{withs.length || onLine.length ? <> — the {tgt.toLocaleString('en-IN')} is <b>one</b> target for all of them, counted once</> : ''}. </> : ''}
              {units != null ? <>{crew ? 'Count' : `${name}'s count`} becomes <b>{((crew ? cell?.doneUnits : myLine?.done) ?? 0) + units}</b>{!(cell?.doneUnits) && units === 0 ? ' (not done)' : ''}{joins ? `, and ${[person, ...withs].filter(u => !onLine.includes(u)).map(u => u === person ? name : personName(u, names)).join(', ')} ${withs.length ? 'join' : 'joins'} it` : ''}.</> : joins && tgt != null && tgt > 0 ? '' : canCount ? 'Set a target, or add what they did — what you type in Packs done is added to the count.' : `Set ${name}'s target for the day.`}
            </span>
          )}
        </>) : (<>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Task
            <input autoFocus className={field} maxLength={120} value={task} placeholder="e.g. Cleaned the grinder" onChange={e => setTask(e.target.value)} />
          </label>
          <label className={`flex w-28 flex-col gap-1 ${eyebrow}`}>Hours
            <NumberField min={0} max={24} step={0.25} className={field} value={hours} onValue={setHours} />
          </label>
          {canCount && <label className="inline-flex items-center gap-2 text-sm"><input type="checkbox" className="accent-accent" checked={done} onChange={e => setDone(e.target.checked)} /> Done</label>}
        </>)}

        {/* An FFS crew shares one line: one target, one count, shown on each of their cards (Tahsin 2026-10-18). */}
        <div className="flex flex-col gap-1.5">
          <span className={eyebrow}>With (shared — one {mode === 'work' ? 'target and count' : 'task'})</span>
          {mode === 'work' && onLine.filter(u => u !== person).length > 0 && (
            <span className="text-xs text-ink-soft">Already on it: {onLine.filter(u => u !== person).map(u => personName(u, names)).join(', ')}</span>
          )}
          <PersonPicker people={data.people.filter(p => p.userId !== person && !(mode === 'work' && onLine.includes(p.userId)))}
            guests={data.guests.filter(g => g !== person && !(mode === 'work' && onLine.includes(g)))} value={withs} onChange={setWiths} />
        </div>

        <div className="flex gap-2">
          <button type="submit" className={btnPrimary} disabled={mode === 'work' ? !okWork : !task.trim()}
            title={mode === 'task' ? (task.trim() ? 'Add the task' : 'Type the task first')
              : okWork ? 'Save it' : !row ? 'Pick a product first' : canCount ? 'Type a target, or the packs done' : 'Type a target'}>Add</button>
          <button type="button" className={btn} title="Close without saving" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  )
}
