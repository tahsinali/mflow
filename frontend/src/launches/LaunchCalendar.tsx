import { useMemo, useState } from 'react'
import { CHIP, TONE_LABEL, TONE_ORDER, itemTone, istDayKey, type ItemTone } from './itemState'
import { monthAnchor, addMonths, monthCells } from './calendarGrid'
import type { Launch, LaunchItem } from './types'

// The board answers "where does this launch stand?". The calendar answers a question it cannot:
// "what is coming up across everything?" — cross-launch and time-ordered.
//
// It shows DATED work only. Most tasks carry no due date, so they simply are not here; the undated
// count is printed rather than left silent, because a calendar read as "everything" would mislead.
// Colour comes from the same classifier the board uses (itemState.ts) so the two views can never
// disagree about what a task's state is.

interface Dated { item: LaunchItem; launch: Launch; day: string; tone: ItemTone }

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December']
// Monday-first: this is a work calendar, so the working week should read as a block.
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function Chip({ d, onClick }: { d: Dated; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}
      title={`${d.item.title} — ${d.launch.name} · ${TONE_LABEL[d.tone]}`}
      className={`block w-full truncate rounded border px-1 py-0.5 text-left text-[10px] font-semibold leading-tight ${CHIP[d.tone]}`}>
      {d.item.status === 'done' ? '✓ ' : d.item.status === 'blocked' ? '⛔ ' : ''}{d.item.title}
    </button>
  )
}

export default function LaunchCalendar({ launches, onItem }: {
  launches: Launch[]
  onItem: (launch: Launch, item: LaunchItem) => void
}) {
  const todayKey = istDayKey(new Date())
  const [cursor, setCursor] = useState(() => monthAnchor(new Date()))

  const { byDay, dated, undated } = useMemo(() => {
    const byDay = new Map<string, Dated[]>()
    let undated = 0
    const dated: Dated[] = []
    for (const launch of launches) {
      for (const stage of launch.stages) {
        for (const item of stage.items) {
          if (!item.dueDate) { if (item.status !== 'na') undated++; continue }
          const d: Dated = { item, launch, day: istDayKey(item.dueDate), tone: itemTone(item) }
          dated.push(d)
          const list = byDay.get(d.day) ?? []
          list.push(d)
          byDay.set(d.day, list)
        }
      }
    }
    // Worst-first inside a day, so a blocked task is never buried under finished ones.
    const rank = (t: ItemTone) => TONE_ORDER.indexOf(t)
    for (const list of byDay.values()) list.sort((a, b) => rank(a.tone) - rank(b.tone))
    return { byDay, dated, undated }
  }, [launches])

  const cells = useMemo(() => monthCells(cursor), [cursor])

  // Agenda: overdue first, then upcoming by date. This IS the mobile view, and it is also the
  // honest one at low volume — a month grid of a dozen tasks is mostly empty cells.
  const agenda = useMemo(() => {
    const days = [...byDay.keys()].sort()
    const overdue = days.filter(d => d < todayKey).flatMap(d => byDay.get(d)!).filter(x => x.tone !== 'done')
    const upcoming = days.filter(d => d >= todayKey).map(d => ({ day: d, items: byDay.get(d)! }))
    return { overdue, upcoming }
  }, [byDay, todayKey])

  const monthLabel = `${MONTHS[cursor.getUTCMonth()]} ${cursor.getUTCFullYear()}`
  const navBtn = 'rounded-full border border-line bg-surface px-2.5 py-1 text-xs font-bold text-ink-soft backdrop-blur-lg hover:border-accent hover:text-ink'

  if (!dated.length) {
    return (
      <p className="rounded-2xl border border-line bg-surface p-6 text-center text-sm text-ink-soft backdrop-blur-lg">
        No task has a due date yet.{undated ? ` ${undated} undated task${undated === 1 ? '' : 's'}.` : ''}
      </p>
    )
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button className={navBtn} onClick={() => setCursor(c => addMonths(c, -1))} aria-label="Previous month">‹</button>
        <span className="font-display text-sm font-semibold text-ink">{monthLabel}</span>
        <button className={navBtn} onClick={() => setCursor(c => addMonths(c, 1))} aria-label="Next month">›</button>
        <button className={navBtn} onClick={() => setCursor(monthAnchor(new Date()))}>Today</button>
        <span className="ml-auto flex flex-wrap items-center gap-2.5 text-[11px] font-semibold text-ink-soft">
          {TONE_ORDER.map(t => (
            <span key={t} className="flex items-center gap-1.5">
              <i className={`h-2.5 w-4 rounded border ${CHIP[t]}`} />{TONE_LABEL[t]}
            </span>
          ))}
        </span>
      </div>

      {/* Month grid — desktop only. Below lg it is replaced by the agenda, where a grid of chips
          in seven columns is unreadable on a phone. */}
      <div className="hidden lg:block">
        <div className="grid grid-cols-7 gap-1">
          {WEEKDAYS.map(w => (
            <div key={w} className="px-1 pb-1 text-[10px] font-extrabold uppercase tracking-[0.6px] text-ink-faint">{w}</div>
          ))}
          {cells.map(c => {
            const items = byDay.get(c.key) ?? []
            const isToday = c.key === todayKey
            return (
              <div key={c.key}
                className={`min-h-[86px] rounded-xl border p-1.5 ${
                  isToday ? 'border-accent bg-accent-soft' : 'border-line bg-surface'} ${c.inMonth ? '' : 'opacity-40'}`}>
                <div className={`mb-1 text-[10px] font-bold tabular-nums ${isToday ? 'text-accent-ink' : 'text-ink-faint'}`}>
                  {c.dayOfMonth}
                </div>
                <div className="space-y-1">
                  {items.map(d => <Chip key={`${d.launch._id}-${d.item.key}`} d={d} onClick={() => onItem(d.launch, d.item)} />)}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Agenda — the mobile view, and the denser read at this volume. */}
      <div className="space-y-4 lg:hidden">
        {!!agenda.overdue.length && (
          <div>
            <p className="mb-1.5 text-[11px] font-extrabold uppercase tracking-[0.6px] text-bad">
              Past due · {agenda.overdue.length}
            </p>
            <div className="space-y-1.5">
              {agenda.overdue.map(d => (
                <AgendaRow key={`${d.launch._id}-${d.item.key}`} d={d} onClick={() => onItem(d.launch, d.item)} showDate />
              ))}
            </div>
          </div>
        )}
        {agenda.upcoming.map(({ day, items }) => (
          <div key={day}>
            <p className="mb-1.5 text-[11px] font-extrabold uppercase tracking-[0.6px] text-ink-soft">
              {day === todayKey ? 'Today' : new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}
            </p>
            <div className="space-y-1.5">
              {items.map(d => (
                <AgendaRow key={`${d.launch._id}-${d.item.key}`} d={d} onClick={() => onItem(d.launch, d.item)} />
              ))}
            </div>
          </div>
        ))}
      </div>

      {!!undated && (
        <p className="mt-4 border-t border-line pt-3 text-[11px] font-medium text-ink-faint">
          {undated} task{undated === 1 ? '' : 's'} with no due date {undated === 1 ? 'is' : 'are'} not shown here.
        </p>
      )}
    </div>
  )
}

function AgendaRow({ d, onClick, showDate = false }: { d: Dated; onClick: () => void; showDate?: boolean }) {
  return (
    <button type="button" onClick={onClick}
      className={`block w-full rounded-xl border px-2.5 py-2 text-left ${CHIP[d.tone]}`}>
      <span className="text-xs font-bold">{d.item.title}</span>
      <span className="mt-0.5 block text-[11px] font-medium opacity-80">
        {d.launch.name}
        {showDate && ` · ${new Date(`${d.day}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`}
        {d.item.ownerName && ` · ${d.item.ownerName}`}
      </span>
    </button>
  )
}
