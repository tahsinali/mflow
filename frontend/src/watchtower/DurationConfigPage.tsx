import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

interface Model { setupMinutes: number; perUnitMinutes: number }
interface Cfg {
  defaults: Record<string, Model>
  basis: Record<string, 'kg' | 'units' | 'none'>
  overrides: Record<string, Model>
}

const BASIS_LABEL: Record<string, string> = { kg: 'per kg', units: 'per unit', none: 'fixed' }

export default function DurationConfigPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  useEffect(() => { apiGet<Cfg>('/watchtower/config/durations').then(setCfg) }, [])
  if (!cfg) return <div className="p-6 text-ink-soft">Loading…</div>
  const types = Object.keys(cfg.defaults)

  // effective model = override if set, else default
  const eff = (tt: string): Model => cfg.overrides[tt] ?? cfg.defaults[tt]

  const save = async (tt: string, patch: Partial<Model>) => {
    const next = { ...eff(tt), ...patch }
    setSaving(tt)
    await apiPut('/watchtower/config/durations', { taskType: tt, setupMinutes: next.setupMinutes, perUnitMinutes: next.perUnitMinutes })
    setCfg(c => c && ({ ...c, overrides: { ...c.overrides, [tt]: next } }))
    setSaving(null)
  }

  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-1">Expected Task Durations</h1>
      <p className="text-sm text-ink-soft mb-4">
        Estimate = <span className="font-mono">setup + per-unit × volume</span>. Volume tasks scale with kg milled or pouches packed;
        fixed tasks (inspection, approval) ignore volume. Drives watch-tower buffer, overrun and staleness. Blank = seeded default.
      </p>
      <table className="text-sm w-full max-w-2xl">
        <thead><tr className="text-left text-ink-soft">
          <th className="py-1">Task</th><th>Basis</th><th>Setup (m)</th><th>Per-unit (m)</th><th>Default</th>
        </tr></thead>
        <tbody>
          {types.map(tt => {
            const b = cfg.basis[tt] ?? 'none'
            const e = eff(tt)
            const d = cfg.defaults[tt]
            return (
              <tr key={tt} className="border-t align-top">
                <td className="py-1 pr-2 font-mono text-xs">{tt}</td>
                <td className="text-ink-soft">{BASIS_LABEL[b]}</td>
                <td>
                  <input type="number" min={0} step={1} defaultValue={e.setupMinutes}
                    onBlur={ev => save(tt, { setupMinutes: Number(ev.target.value) })}
                    className="w-20 border rounded px-2 py-0.5" />
                </td>
                <td>
                  <input type="number" min={0} step={0.01} defaultValue={e.perUnitMinutes}
                    disabled={b === 'none'}
                    onBlur={ev => save(tt, { perUnitMinutes: Number(ev.target.value) })}
                    className="w-20 border rounded px-2 py-0.5 disabled:bg-surface-alt disabled:text-ink-faint" />
                </td>
                <td className="text-ink-faint text-xs whitespace-nowrap">{d.setupMinutes} + {d.perUnitMinutes}/u</td>
                {saving === tt && <td className="text-ink-faint pl-2">saving…</td>}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
