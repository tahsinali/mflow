import { useCallback, useEffect, useMemo, useState } from 'react'
import { CalendarDays, Plus, Trash2 } from 'lucide-react'
import { apiErrorMessage } from '../api/client'
import { fetchHolidays, saveHolidays, type Holiday } from './api'

// The mill's holiday calendar — HR's tab, and the only place holidays are edited.
//
// This is not a list of days off. Every date here is subtracted from every worker's working days
// for the month, and that count is the denominator of their day rate — so it prices their absence
// deduction, their overtime hour, and a daily wager's whole payslip. It also auto-marks the day as
// a holiday on the attendance grid for anyone a supervisor hasn't already decided.
//
// Which is why the page says so out loud, and why the server refuses an edit that would move a date
// inside an already-closed payroll month.

const YEAR_OF = (d: string) => d.slice(0, 4)

const fmtDate = (d: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(d)
    ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', {
        weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
      })
    : ''

const sameRows = (a: Holiday[], b: Holiday[]) =>
  a.length === b.length && a.every((r, i) => r.date === b[i].date && r.label === b[i].label)

export default function HolidaysPage() {
  const [rows, setRows] = useState<Holiday[]>([])
  const [saved, setSaved] = useState<Holiday[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [ok, setOk] = useState('')

  const load = useCallback(async () => {
    setErr('')
    try {
      const { holidays } = await fetchHolidays()
      setRows(holidays)
      setSaved(holidays)
    } catch (e) { setErr(apiErrorMessage(e)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])

  const dirty = !sameRows(rows, saved)

  // Two dates the same would price nothing differently (the backend collapses them), but it is
  // always a mistake on screen — so it is called out before the save rather than silently merged.
  const duplicates = useMemo(() => {
    const seen = new Set<string>()
    const dupes = new Set<string>()
    for (const r of rows) {
      if (r.date && seen.has(r.date)) dupes.add(r.date)
      seen.add(r.date)
    }
    return dupes
  }, [rows])

  const incomplete = rows.some(r => !/^\d{4}-\d{2}-\d{2}$/.test(r.date))

  const byYear = useMemo(() => {
    const m = new Map<string, { row: Holiday; index: number }[]>()
    rows.forEach((row, index) => {
      const y = YEAR_OF(row.date) || '—'
      m.set(y, [...(m.get(y) ?? []), { row, index }])
    })
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [rows])

  const update = (index: number, patch: Partial<Holiday>) =>
    setRows(rs => rs.map((r, i) => (i === index ? { ...r, ...patch } : r)))

  const remove = (index: number) => setRows(rs => rs.filter((_, i) => i !== index))

  const add = () => setRows(rs => [...rs, { date: '', label: '' }])

  async function save() {
    setBusy(true); setErr(''); setOk('')
    try {
      const { holidays } = await saveHolidays(
        // Blank rows are dropped rather than rejected — an added-then-abandoned row shouldn't block
        // a save of the rows that ARE filled in.
        rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date)),
      )
      setRows(holidays)
      setSaved(holidays)
      setOk('Calendar saved.')
    } catch (e) {
      // The close guard: the server refuses to move a date inside a month whose payout is frozen.
      const msg = apiErrorMessage(e)
      setErr(msg.includes('month_closed')
        ? 'That change lands in a payroll month that is already closed. Closed months are frozen — reopen the month first, or leave those dates as they are.'
        : msg)
    } finally { setBusy(false) }
  }

  if (loading) return <div className="p-4 text-sm text-ink-soft">Loading…</div>

  return (
    <div className="min-h-screen space-y-4 bg-surface-alt p-4">
      <div className="flex flex-wrap items-center gap-3">
        <CalendarDays className="h-5 w-5 text-ink-soft" />
        <h1 className="font-semibold text-ink">Holiday calendar</h1>
        <span className="text-xs text-ink-faint">{rows.length} day{rows.length === 1 ? '' : 's'}</span>
      </div>

      <p className="max-w-2xl text-xs text-ink-soft">
        A holiday is not counted as a working day, which lowers the working-day count every wage is
        divided by — so it changes each worker's day rate, their overtime rate, and what an absence
        costs them. It also marks the day as a holiday on the attendance grid. Months whose payout
        has already been closed cannot be changed.
      </p>

      {err && <p className="text-sm text-bad">{err}</p>}
      {ok && !dirty && <p className="text-sm text-good">{ok}</p>}

      <div className="space-y-4">
        {byYear.map(([year, entries]) => (
          <div key={year} className="rounded-lg bg-surface p-3 shadow-sm">
            <p className="mb-2 text-xs font-medium text-ink-soft">{year}</p>
            <ul className="space-y-1.5">
              {entries.map(({ row, index }) => (
                <li key={index} className="flex flex-wrap items-center gap-2">
                  <input
                    type="date"
                    value={row.date}
                    onChange={e => update(index, { date: e.target.value })}
                    className={`rounded-lg border px-2 py-1.5 text-sm ${
                      duplicates.has(row.date) ? 'border-warn text-warn' : 'border-line'
                    }`}
                  />
                  <span className="w-24 shrink-0 text-xs text-ink-faint">{fmtDate(row.date)}</span>
                  <input
                    value={row.label}
                    onChange={e => update(index, { label: e.target.value })}
                    placeholder="Name (e.g. Independence Day)"
                    maxLength={80}
                    className="min-w-0 flex-1 rounded-lg border border-line px-2 py-1.5 text-sm"
                  />
                  <button
                    onClick={() => remove(index)}
                    aria-label="Remove holiday"
                    className="rounded-lg p-1.5 text-ink-faint hover:bg-surface-alt hover:text-bad"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}

        {rows.length === 0 && (
          <p className="rounded-lg bg-surface p-4 text-sm text-ink-faint shadow-sm">
            No holidays yet. Every day of the month counts as a working day until one is added.
          </p>
        )}
      </div>

      {duplicates.size > 0 && (
        <p className="text-xs text-warn">
          The same date is listed twice ({[...duplicates].join(', ')}). Only one will be kept.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={add}
          className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-ink-soft hover:bg-surface"
        >
          <Plus className="h-3.5 w-3.5" /> Add holiday
        </button>
        <button
          onClick={save}
          disabled={busy || !dirty || incomplete}
          className="rounded-lg bg-ink px-4 py-1.5 text-xs font-semibold text-canvas disabled:opacity-40"
        >
          {busy ? 'Saving…' : 'Save calendar'}
        </button>
        {dirty && incomplete && <span className="text-xs text-ink-faint">Fill in the empty date first.</span>}
        {dirty && !incomplete && <span className="text-xs text-ink-faint">Unsaved changes.</span>}
      </div>
    </div>
  )
}
