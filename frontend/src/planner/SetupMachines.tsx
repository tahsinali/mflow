import { useState } from 'react'
import { apiPut } from '../api/client'
import type { PlannerSettings, SetupResponse } from './types'
import NumberField from './NumberField'
import { btn, btnPrimary, eyebrow, field } from './ui'

type Run = (fn: () => Promise<unknown>) => Promise<boolean>

// The two packing machines. (Buffers are set per team, on Teams.) Rates are packs per machine hour, by pack size.
export default function SetupMachines({ data, run }: { data: SetupResponse; run: Run }) {
  const [s, setS] = useState<PlannerSettings>(data.settings)
  const [saved, setSaved] = useState(false)
  const save = async () => { if (await run(() => apiPut('/planner/settings', { ffs: s.ffs, small: s.small, workdayHours: s.workdayHours ?? 8 }))) { setSaved(true); setTimeout(() => setSaved(false), 2000) } }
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
                  <td key={k} className="py-1 pr-2"><NumberField min={1} integer className={`${field} w-24`} aria-label={k} value={r[k]}
                    onValue={n => setS(p => ({ ...p, ffs: { ...p.ffs, rates: p.ffs.rates.map((x, j) => (j === i ? { ...x, [k]: n } : x)) } }))} /></td>
                ))}
                <td><button type="button" className="text-xs text-bad" onClick={() => setS({ ...s, ffs: { ...s.ffs, rates: s.ffs.rates.filter((_, j) => j !== i) } })}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className={`${btn} self-start`} onClick={() => setS({ ...s, ffs: { ...s.ffs, rates: [...s.ffs.rates, { packSizeGrams: 1000, roll: 600, pouch: 250 }] } })}>+ Pack size</button>
        <label className={`flex items-center gap-2 ${eyebrow}`}>Changeover (hours per switch of product, or film ↔ pre-made pouches)
          <NumberField min={0} max={8} step={0.25} className={`${field} w-20`} value={s.ffs.changeoverHours} onValue={n => setS(p => ({ ...p, ffs: { ...p.ffs, changeoverHours: n } }))} />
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
                  <td key={k} className="py-1 pr-2"><NumberField min={1} integer className={`${field} w-24`} aria-label={k} value={r[k]}
                    onValue={n => setS(p => ({ ...p, small: { ...p.small, rates: p.small.rates.map((x, j) => (j === i ? { ...x, [k]: n } : x)) } }))} /></td>
                ))}
                <td><button type="button" className="text-xs text-bad" onClick={() => setS({ ...s, small: { ...s.small, rates: s.small.rates.filter((_, j) => j !== i) } })}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <button type="button" className={`${btn} self-start`} onClick={() => setS({ ...s, small: { ...s.small, rates: [...s.small.rates, { packSizeGrams: 100, rate: 200 }] } })}>+ Pack size</button>
        <label className={`flex items-center gap-2 ${eyebrow}`}>Most packs a day (the rest is filled by hand)
          <NumberField min={0} step={100} integer className={`${field} w-24`} value={s.small.dailyMax} onValue={n => setS(p => ({ ...p, small: { ...p.small, dailyMax: n } }))} />
        </label>
      </section>
      <section className={card}>
        <h3 className="font-display text-base font-bold">Work tab</h3>
        <label className={`flex items-center gap-2 ${eyebrow}`}>A section's day turns orange above this many hours
          <NumberField min={1} max={24} step={0.5} className={`${field} w-20`} value={s.workdayHours ?? 8} onValue={n => setS(p => ({ ...p, workdayHours: n }))} />
        </label>
      </section>
      <div className="flex items-center gap-2"><button type="submit" className={btnPrimary}>Save</button>{saved && <span className="text-xs text-good-ink">Saved</span>}</div>
    </form>
  )
}
