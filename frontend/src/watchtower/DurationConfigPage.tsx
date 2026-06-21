import { useEffect, useState } from 'react'
import { apiGet, apiPut } from '../api/client'

interface Cfg { defaults: Record<string, number>; overrides: Record<string, number> }

export default function DurationConfigPage() {
  const [cfg, setCfg] = useState<Cfg | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  useEffect(() => { apiGet<Cfg>('/watchtower/config/durations').then(setCfg) }, [])
  if (!cfg) return <div className="p-6 text-gray-500">Loading…</div>
  const types = Object.keys(cfg.defaults)
  const save = async (taskType: string, v: number) => {
    setSaving(taskType)
    await apiPut('/watchtower/config/durations', { taskType, expectedMinutes: v })
    setCfg(c => c && ({ ...c, overrides: { ...c.overrides, [taskType]: v } }))
    setSaving(null)
  }
  return (
    <div className="p-4 md:p-6">
      <h1 className="text-xl font-semibold mb-3">Expected Task Durations</h1>
      <p className="text-sm text-gray-500 mb-4">Drives watch-tower buffer, overrun and staleness detection. Blank = use default.</p>
      <table className="text-sm w-full max-w-xl">
        <thead><tr className="text-left text-gray-500"><th className="py-1">Task</th><th>Default (m)</th><th>Override (m)</th></tr></thead>
        <tbody>
          {types.map(tt => (
            <tr key={tt} className="border-t">
              <td className="py-1 pr-2">{tt}</td>
              <td className="text-gray-400">{cfg.defaults[tt]}</td>
              <td>
                <input type="number" min={1} defaultValue={cfg.overrides[tt] ?? ''}
                  onBlur={e => e.target.value && save(tt, Number(e.target.value))}
                  className="w-24 border rounded px-2 py-0.5" />
                {saving === tt && <span className="ml-2 text-gray-400">saving…</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
