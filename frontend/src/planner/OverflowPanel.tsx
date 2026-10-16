import { useMemo } from 'react'
import { AlertTriangle } from 'lucide-react'
import { STEP_LABEL, type PlannerResponse } from './types'
import { fmtDayMonth } from './dates'
import { fmtHours, personName } from './view'
import { eyebrow } from './ui'

// Orders the plan does not fill by their date, grouped by family, with the PO numbers behind each — and who on
// that family's team still has free hours before the date (rhythm plan, decision 7). Acting on it is a normal
// grid edit: put the units in someone's free day, add a temporary worker, or accept the short shipment.
export default function OverflowPanel({ data }: { data: PlannerResponse }) {
  const names = useMemo(() => new Map(data.people.map(p => [p.userId, p.name])), [data.people])
  const groups = useMemo(() => {
    const out = new Map<string, typeof data.short>()
    for (const s of data.short) out.set(s.familyId ?? '', [...(out.get(s.familyId ?? '') ?? []), s])
    return [...out]
  }, [data.short])
  if (!data.short.length && !data.prepShort.length) return null
  const free = (familyId: string | null, by: string) => {
    const fam = data.families.find(f => f.id === familyId)
    const team = fam?.teamId ? data.teams.find(t => t.id === fam.teamId) : null
    if (!team) return []
    return data.hours.people.filter(p => team.members.includes(p.id)).map(p => ({
      id: p.id,
      hours: data.dates.reduce((a, d, i) => a + (d >= data.today && d <= by ? Math.max(0, p.cap[i] - p.hours[i]) : 0), 0),
    })).filter(x => x.hours >= 0.5).sort((a, b) => b.hours - a.hours)
  }
  return (
    <section className="rounded-2xl border border-line border-l-4 border-l-bad bg-surface p-3.5 backdrop-blur-lg print:hidden" aria-label="Not filled in time">
      <h2 className="flex items-center gap-2 font-display text-base font-bold"><AlertTriangle className="h-4 w-4 text-bad" /> {data.short.length ? 'Not filled in time' : 'Prep falling behind'}</h2>
      {data.short.length > 0 && <p className="text-xs text-ink-faint">These order lines have less filling planned before their dispatch date than they need. Put the units in someone's free hours, add a temporary worker, or ship short.</p>}
      <div className="mt-2 flex flex-col gap-3">
        {groups.map(([fid, list]) => {
          const fam = data.families.find(f => f.id === fid)
          return (
            <div key={fid} className="flex flex-col gap-1.5">
              <span className={eyebrow}>{fam?.name ?? 'Not in a family'}</span>
              {list.map(s => {
                const f = free(s.familyId, s.target)
                return (
                  <div key={`${s.ourSku}-${s.target}-${s.brand}`} className="text-[13px]">
                    <b>{s.units.toLocaleString('en-IN')} × {s.displayName}</b> short for <b>{s.brand}</b> by {fmtDayMonth(s.target)}
                    <span className="text-ink-faint"> · {s.poNumbers.length ? `PO ${s.poNumbers.join(', ')}` : 'no PO number'}</span>
                    {f.length > 0 && (
                      <span className="block text-xs text-ink-soft">Free before then: {f.map(x => `${personName(x.id, names)} ${fmtHours(x.hours)} h`).join(' · ')}</span>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
        {data.prepShort.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className={eyebrow}>Prep behind filling</span>
            {data.prepShort.map(p => (
              <div key={`${p.ourSku}-${p.step}`} className="text-[13px]">
                <b>{STEP_LABEL[p.step]}</b> · {p.displayName}: {p.units.toLocaleString('en-IN')} short for the filling on {fmtDayMonth(p.by)}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
