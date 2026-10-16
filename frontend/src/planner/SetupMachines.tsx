import { useState } from 'react'
import { apiPut } from '../api/client'
import { WEEKDAY, type PlannerSettings, type SetupResponse } from './types'
import { btn, btnPrimary, eyebrow, field } from './ui'

type Run = (fn: () => Promise<unknown>) => Promise<boolean>
const num = (v: string) => Math.max(0, Number(v) || 0)

// The two packing machines and the weekly buffer. Rates are packs per machine hour, by pack size.
export default function SetupMachines({ data, run }: { data: SetupResponse; run: Run }) {
  const [s, setS] = useState<PlannerSettings>(data.settings)
  const [saved, setSaved] = useState(false)
  const save = async () => { if (await run(() => apiPut('/planner/settings', s))) { setSaved(true); setTimeout(() => setSaved(false), 2000) } }
  const card = 'flex flex-col gap-2 rounded-2xl border border-line bg-surface p-3.5 backdrop-blur-lg'
  return (
    <form className="flex flex-col gap-3" onSubmit={e => { e.preventDefault(); void save() }}>
      <section className={card}>
        <h3 className="font-display text-base font-bold">FFS</h3>
        <p className="text-xs text-ink-faint">Filled pouches per hour, by pack size. The FFS is faster when it forms the pouch from film (fully automatic) than when it fills pre-made pouches (semi-automatic). Which products are packed from film is set in SKU Catalog.</p>
        <table className="w-full max-w-lg text-sm">
          <thead><tr className={eyebrow}><th className="text-left">Pack size (g)</th><th className="text-left">Pouches / h · from film (auto)</th><th className="text-left">Pouches / h · pre-made (semi)</th><th /></tr></thead>
          <tbody>
            {s.ffs.rates.map((r, i) => (
              <tr key={i}>
                {(['packSizeGrams', 'roll', 'pouch'] as const).map(k => (
                  <td key={k} className="py-1 pr-2"><input type="number" min={1} className={`${field} w-24`} aria-label={k} value={r[k] ?? ''}
                    onChange={e => setS({ ...s, ffs: { ...s.ffs, rates: s.ffs.rates.map((x, j) => (j === i ? { ...x, [k]: num(e.target.value) } : x)) } })} /></td>
                ))}
                <td><button type="button" className="text-xs text-bad" onClick={() => setS({ ...s, ffs: { ...s.ffs, rates: s.ffs.rates.filter((_, j) => j !== i) } })}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className={`${btn} self-start`} onClick={() => setS({ ...s, ffs: { ...s.ffs, rates: [...s.ffs.rates, { packSizeGrams: 1000, roll: 600, pouch: 250 }] } })}>+ Pack size</button>
        <label className={`flex items-center gap-2 ${eyebrow}`}>Changeover (hours per switch of product, or film ↔ pre-made pouches)
          <input type="number" min={0} max={8} step={0.25} className={`${field} w-20`} value={s.ffs.changeoverHours} onChange={e => setS({ ...s, ffs: { ...s.ffs, changeoverHours: num(e.target.value) } })} />
        </label>
      </section>
      <section className={card}>
        <h3 className="font-display text-base font-bold">Small machine</h3>
        <table className="w-full max-w-sm text-sm">
          <thead><tr className={eyebrow}><th className="text-left">Pack size (g)</th><th className="text-left">Pouches / h</th><th /></tr></thead>
          <tbody>
            {s.small.rates.map((r, i) => (
              <tr key={i}>
                {(['packSizeGrams', 'rate'] as const).map(k => (
                  <td key={k} className="py-1 pr-2"><input type="number" min={1} className={`${field} w-24`} aria-label={k} value={r[k] ?? ''}
                    onChange={e => setS({ ...s, small: { ...s.small, rates: s.small.rates.map((x, j) => (j === i ? { ...x, [k]: num(e.target.value) } : x)) } })} /></td>
                ))}
                <td><button type="button" className="text-xs text-bad" onClick={() => setS({ ...s, small: { ...s.small, rates: s.small.rates.filter((_, j) => j !== i) } })}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className={`${btn} self-start`} onClick={() => setS({ ...s, small: { ...s.small, rates: [...s.small.rates, { packSizeGrams: 100, rate: 200 }] } })}>+ Pack size</button>
        <label className={`flex items-center gap-2 ${eyebrow}`}>Most packs a day (the rest is filled by hand)
          <input type="number" min={0} step={100} className={`${field} w-24`} value={s.small.dailyMax} onChange={e => setS({ ...s, small: { ...s.small, dailyMax: Math.round(num(e.target.value)) } })} />
        </label>
      </section>
      <section className={card}>
        <h3 className="font-display text-base font-bold">Buffer</h3>
        <p className="text-xs text-ink-faint">Hours of one team’s week kept empty for overflow and catch-up. Shown on the plan and the wall chart.</p>
        <div className="flex flex-wrap gap-3">
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Team
            <select className={field} value={s.buffer.teamId ?? ''} onChange={e => setS({ ...s, buffer: { ...s.buffer, teamId: e.target.value || null } })}>
              <option value="">No buffer</option>
              {data.teams.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Day
            <select className={field} value={s.buffer.weekday} onChange={e => setS({ ...s, buffer: { ...s.buffer, weekday: Number(e.target.value) } })}>
              {[1, 2, 3, 4, 5, 6, 0].map(d => <option key={d} value={d}>{WEEKDAY[d]}</option>)}
            </select>
          </label>
          <label className={`flex flex-col gap-1 ${eyebrow}`}>Hours
            <input type="number" min={0} max={24} step={0.5} className={`${field} w-20`} value={s.buffer.hours} onChange={e => setS({ ...s, buffer: { ...s.buffer, hours: num(e.target.value) } })} />
          </label>
        </div>
      </section>
      <div className="flex items-center gap-2"><button type="submit" className={btnPrimary}>Save</button>{saved && <span className="text-xs text-good-ink">Saved</span>}</div>
    </form>
  )
}
