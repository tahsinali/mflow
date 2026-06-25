import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { useAuth } from '../../auth/AuthContext'
import { apiGet, apiPost, apiPatch, apiDelete } from '../../api/client'
import { startMillTimerNode, stopMillTimerNode } from '../../miller/useMillTimer'

interface HopperLoad { sacks: number; kgPerSack: number; kg: number }
interface MillRun {
  _id: string
  millNumber: number
  status: 'pre_clean' | 'setup' | 'trial' | 'running' | 'cooling' | 'stopped' | 'post_clean' | 'done'
  hopperLoads: HopperLoad[]
}
interface Equip { _id: string; machineNumber: number; name: string }

const PRECLEAN_ITEMS = ['Hopper emptied', 'Stones brushed', 'Residue cleared']
const POSTCLEAN_ITEMS = ['Flour swept', 'Hopper emptied', 'Surfaces wiped']

export default function MillingHostForm({ task, onSubmit, loading, targetOverride }: TaskFormProps) {
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const jobId = task.jobId?._id ?? ''
  const grain = task.jobId?.grainVariety ?? 'grain'

  const [runs, setRuns] = useState<MillRun[]>([])
  const [avail, setAvail] = useState<Equip[]>([])
  const [busy, setBusy] = useState(false)
  const [coarseness, setCoarseness] = useState<Record<string, string>>({})
  const [rpm, setRpm] = useState<Record<string, number | ''>>({})
  const [sacks, setSacks] = useState<Record<string, number | ''>>({})
  const [kgPerSack, setKgPerSack] = useState<Record<string, number | ''>>({})
  const [yieldPct, setYieldPct] = useState(0.92)   // configured extraction yield for this variety

  const load = () => {
    if (!jobId) return
    apiGet<MillRun[]>(`/mill-runs?jobId=${jobId}`).then(setRuns).catch(() => {})
    apiGet<Equip[]>(`/mill-runs/equipment/available?jobId=${jobId}`).then(setAvail).catch(() => {})
  }
  useEffect(() => {
    apiGet<{ productKey: string; yieldPct?: number }[]>('/product-config')
      .then(cfgs => { const c = cfgs.find(c => c.productKey === grain); if (c?.yieldPct) setYieldPct(c.yieldPct) })
      .catch(() => {})
  }, [grain])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [jobId])

  const loadKg = (r: MillRun) => r.hopperLoads.reduce((a, l) => a + l.kg, 0)
  const totalLoadedKg = runs.reduce((s, r) => s + loadKg(r), 0)
  // Flour is milled once a mill finishes milling ("Done milling" → stopped); post-clean
  // is just housekeeping, so count from 'stopped' onward (not only 'done').
  const MILLED_STATUSES = ['stopped', 'post_clean', 'done']
  const milledFlourKg = runs.filter(r => MILLED_STATUSES.includes(r.status)).reduce((s, r) => s + loadKg(r), 0)
  const allDone = runs.length > 0 && runs.every(r => r.status === 'done')
  // Grain to load ≈ finished-flour target marked up by the milling loss (1 − yield); at 92% yield a
  // 1000 kg flour target needs ~1080 kg grain. For a consolidated run, measure against the pooled
  // "to mill now" total (targetOverride), not just the lead job's qty.
  const targetKg = targetOverride ?? task.jobId?.qty
  const grainTarget = typeof targetKg === 'number' && targetKg > 0 ? Math.ceil(targetKg * (2 - yieldPct)) : null
  const overTarget = grainTarget !== null && totalLoadedKg > grainTarget
  const barPct = grainTarget ? Math.min(100, (totalLoadedKg / grainTarget) * 100) : 0

  const pull = async (equipmentId: string) => {
    setBusy(true)
    try { await apiPost('/mill-runs', { jobId, equipmentId }); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const patch = async (id: string, to: string, data?: Record<string, unknown>) => {
    setBusy(true)
    try { await apiPatch(`/mill-runs/${id}`, { to, data }); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const startRunning = async (r: MillRun) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'running' })
      await startMillTimerNode(orgId, { millRunId: r._id, jobId, millNumber: r.millNumber, millerUid: user?.uid ?? '', millerName: user?.displayName ?? '' })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const resume = async (r: MillRun) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'running' })
      await startMillTimerNode(orgId, { millRunId: r._id, jobId, millNumber: r.millNumber, millerUid: user?.uid ?? '', millerName: user?.displayName ?? '' })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const stop = async (r: MillRun) => {
    setBusy(true)
    try { await apiPatch(`/mill-runs/${r._id}`, { to: 'stopped' }); await stopMillTimerNode(orgId, r._id); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  // Finish a stopped mill. cleaned=false records honestly that no post-clean was done
  // (e.g. same material continues) — safe because the next run's pre-clean is the allergen gate.
  const finishMill = async (r: MillRun, cleaned: boolean) => {
    setBusy(true)
    try {
      await apiPatch(`/mill-runs/${r._id}`, { to: 'post_clean' })
      await apiPatch(`/mill-runs/${r._id}`, { to: 'done', data: cleaned
        ? { cleaned: true, items: POSTCLEAN_ITEMS }
        : { cleaned: false, note: 'Same material continuing — no clean needed' } })
      load()
    } catch (e) { console.error(e) } finally { setBusy(false) }
  }
  // Recovery if a mill is left in post_clean (e.g. the second PATCH failed); assumes the clean was done.
  const finishPostClean = async (r: MillRun) => {
    setBusy(true)
    try { await apiPatch(`/mill-runs/${r._id}`, { to: 'done', data: { cleaned: true, items: POSTCLEAN_ITEMS } }); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const addLoad = async (r: MillRun) => {
    const s = sacks[r._id], k = kgPerSack[r._id] ?? 30
    if (!s || !k) return
    setBusy(true)
    try { await apiPost(`/mill-runs/${r._id}/loads`, { sacks: Number(s), kgPerSack: Number(k) }); setSacks(p => ({ ...p, [r._id]: '' })); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }
  const remove = async (id: string) => {
    if (!window.confirm('Remove this machine?')) return
    setBusy(true)
    try { await apiDelete(`/mill-runs/${id}`); load() }
    catch (e) { console.error(e) } finally { setBusy(false) }
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>Mills ({runs.length})</span>
        {grainTarget && <span>{barPct.toFixed(0)}% of grain target</span>}
      </div>
      {grainTarget ? (
        <div className="bg-white rounded-lg p-3 shadow-sm">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>Loaded <b className="text-gray-900">{totalLoadedKg} kg</b> of ~{grainTarget} kg grain <span className="text-gray-400">({Math.round(yieldPct * 100)}% yield)</span></span>
            <span className={overTarget ? 'text-amber-700 font-medium' : 'text-gray-500'}>
              {overTarget ? `over by ${totalLoadedKg - grainTarget} kg` : `${grainTarget - totalLoadedKg} kg to go`}
            </span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className={`h-full ${overTarget ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} />
          </div>
          <p className="text-[11px] text-green-700 mt-1">Milled Flour (milling done): {milledFlourKg} kg</p>
        </div>
      ) : (
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span>Hopper loaded (all): <b>{totalLoadedKg} kg</b></span>
          <span className="text-green-700">Milled Flour: <b>{milledFlourKg} kg</b></span>
        </div>
      )}

      {avail.length > 0 && (
        <div>
          <p className="text-xs text-gray-600 mb-1">Pull a machine in</p>
          <div className="flex flex-wrap gap-2">
            {avail.map(e => (
              <button key={e._id} type="button" disabled={busy} onClick={() => pull(e._id)}
                className="text-xs border border-blue-200 text-blue-700 rounded-lg px-3 py-1.5 disabled:opacity-50">+ Mill {e.machineNumber}</button>
            ))}
          </div>
        </div>
      )}

      {runs.map(r => (
        <div key={r._id} className="border border-gray-200 rounded-lg p-3 space-y-2">
          <div className="flex items-center justify-between">
            <p className="font-medium text-sm">Mill {r.millNumber}</p>
            <span className="text-xs text-gray-500 capitalize">{r.status.replace('_', ' ')}</span>
          </div>

          {r.status === 'pre_clean' && (
            <div className="space-y-2">
              <p className="text-xs text-gray-500">Clean & verify for {grain}. (Photo capture added later.)</p>
              <button disabled={busy} onClick={() => patch(r._id, 'setup', { items: PRECLEAN_ITEMS, grainVerified: true })}
                className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Pre-clean done → Setup</button>
              <button disabled={busy} onClick={() => remove(r._id)} className="w-full border rounded-lg py-2 text-xs text-red-600">Remove machine</button>
            </div>
          )}

          {r.status === 'setup' && (
            <div className="space-y-2">
              <label className="block text-xs text-gray-600">Coarseness
                <select value={coarseness[r._id] ?? 'fine'}
                  onChange={e => setCoarseness(p => ({ ...p, [r._id]: e.target.value }))}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm">
                  <option value="fine">Fine</option>
                  <option value="medium_fine">Medium-Fine</option>
                  <option value="medium">Medium</option>
                  <option value="coarse">Coarse</option>
                </select>
              </label>
              <label className="block text-xs text-gray-600">RPM
                <input type="number" value={rpm[r._id] ?? 140}
                  onChange={e => setRpm(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                  className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              </label>
              <button disabled={busy || rpm[r._id] === ''}
                onClick={() => patch(r._id, 'trial', { coarseness: coarseness[r._id] ?? 'fine', rpm: Number(rpm[r._id] ?? 140) })}
                className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Setup done → Trial</button>
              <button disabled={busy} onClick={() => remove(r._id)} className="w-full border rounded-lg py-2 text-xs text-red-600">Remove machine</button>
            </div>
          )}

          {r.status === 'trial' && (
            <button disabled={busy} onClick={() => startRunning(r)}
              className="w-full bg-green-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Start running</button>
          )}

          {r.status === 'running' && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-gray-600">Load grain into the hopper</p>
              <div className="flex gap-2">
                <input type="number" placeholder="sacks" value={sacks[r._id] ?? ''}
                  onChange={e => setSacks(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                  className="w-1/2 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
                <input type="number" placeholder="kg/sack" value={kgPerSack[r._id] ?? 30}
                  onChange={e => setKgPerSack(p => ({ ...p, [r._id]: e.target.value === '' ? '' : Number(e.target.value) }))}
                  className="w-1/2 border border-gray-200 rounded-lg px-3 py-2 text-sm" />
              </div>
              <button disabled={busy} onClick={() => addLoad(r)} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Add to hopper</button>
              {r.hopperLoads.length > 0 ? (
                <div className="rounded-lg bg-gray-50 border border-gray-100 p-2 space-y-0.5">
                  {r.hopperLoads.map((l, i) => (
                    <p key={i} className="text-xs text-gray-600 flex justify-between">
                      <span>✓ Load {i + 1}: {l.sacks} × {l.kgPerSack} kg</span><span>{l.kg} kg</span>
                    </p>
                  ))}
                  <p className="text-xs font-medium text-gray-800 flex justify-between border-t border-gray-200 pt-1">
                    <span>Total loaded</span><span>{r.hopperLoads.reduce((a, l) => a + l.kg, 0)} kg</span>
                  </p>
                </div>
              ) : (
                <p className="text-xs text-gray-400">No loads yet — enter sacks and tap “+ Add hopper load”.</p>
              )}
              <button disabled={busy} onClick={() => stop(r)} className="w-full bg-gray-700 text-white rounded-lg py-2 text-sm disabled:opacity-50">Done milling</button>
            </div>
          )}

          {r.status === 'cooling' && (
            <div className="space-y-2">
              <p className="text-xs text-orange-700">Cooling — timer paused.</p>
              <button disabled={busy} onClick={() => resume(r)} className="w-full bg-green-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Resume</button>
              <button disabled={busy} onClick={() => stop(r)} className="w-full bg-gray-700 text-white rounded-lg py-2 text-sm disabled:opacity-50">Done milling</button>
            </div>
          )}

          {r.status === 'stopped' && (
            <div className="space-y-2">
              <button disabled={busy} onClick={() => finishMill(r, true)} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Cleaned → Done</button>
              <button disabled={busy} onClick={() => finishMill(r, false)} className="w-full border border-gray-300 text-gray-700 rounded-lg py-2 text-sm disabled:opacity-50">No clean needed (same material) → Done</button>
            </div>
          )}

          {r.status === 'post_clean' && (
            <button disabled={busy} onClick={() => finishPostClean(r)} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm disabled:opacity-50">Finish post-clean → Done</button>
          )}

          {r.status === 'done' && <p className="text-xs text-green-700">✓ Done</p>}
        </div>
      ))}

      <button onClick={() => onSubmit({ millRunCount: runs.length, milledTotalKg: milledFlourKg, method: 'milling_host' })}
        disabled={loading || !allDone}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : allDone ? 'Complete Milling' : 'Complete Milling (all mills must be done)'}
      </button>
    </div>
  )
}
