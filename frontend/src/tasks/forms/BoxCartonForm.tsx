import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet, apiPost, apiDelete } from '../../api/client'
import { confirmOnTargetMismatch } from './targetWarn'
import { useAuth } from '../../auth/AuthContext'

interface Tally { _id: string; count: number; cartons?: number; unitsPerCarton?: number; loggedByName?: string; createdAt: string }
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

// Carton variant of the count logger: add cartons × units/carton (self-stamped by name);
// progress tracked by unit count, total weight kept for dispatch. Rolls up to the job on
// completion (packedUnits/cartonCount/packedTotalKg).
export default function BoxCartonForm({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const packG = task.jobId?.packSizeGrams ?? 0
  const { user } = useAuth()
  const [tallies, setTallies] = useState<Tally[]>([])
  const [sealedUnits, setSealedUnits] = useState<number | null>(null)
  const [cartons, setCartons] = useState<number | ''>('')
  const [upc, setUpc] = useState<number | ''>('')
  const [busy, setBusy] = useState(false)
  const [logMore, setLogMore] = useState(false) // reveal the add form again after the target is met
  const [err, setErr] = useState('')
  // Confirm-before-switch: milled short, same-variety bought-in flour can cover — packer confirms first.
  const [boughtInPrompt, setBoughtInPrompt] = useState<
    { name: string; c: number; u: number; variety?: string; shortfallKg: number; boughtInOnHandKg: number } | null
  >(null)

  const load = () => apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=packer_box_and_carton`).then(setTallies).catch(() => {})
  useEffect(() => {
    load()
    apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=packer_seal_pouches`)
      .then(rows => setSealedUnits(rows.reduce((s, t) => s + t.count, 0)))
      .catch(() => setSealedUnits(null))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])

  const totalUnits = tallies.reduce((s, t) => s + t.count, 0)
  const totalCartons = tallies.reduce((s, t) => s + (t.cartons || 0), 0)
  const totalKg = packG ? (totalUnits * packG) / 1000 : 0
  // Effective target = the smaller of the job target and what was actually SEALED upstream — can't
  // carton more than was sealed (backend enforces this too).
  const effTarget = sealedUnits != null ? Math.min(target ?? sealedUnits, sealedUnits) : target
  const over = effTarget != null && totalUnits > effTarget
  const targetMet = effTarget != null && totalUnits >= effTarget
  const barPct = effTarget && effTarget > 0 ? Math.min(100, (totalUnits / effTarget) * 100) : 0
  // One-tap fast path: once units/carton is entered, if the remaining units divide evenly into
  // whole cartons, offer to log them all at once (the common "carton the rest of the order" case).
  const upcNum = upc === '' ? 0 : Number(upc)
  const remaining = effTarget != null ? Math.max(0, effTarget - totalUnits) : 0
  const cleanCartons = upcNum > 0 && remaining > 0 && remaining % upcNum === 0 ? remaining / upcNum : 0

  // c/u let the one-tap "Carton all remaining" path supply the figures directly. Units/carton stays
  // sticky across rounds (only `cartons` is cleared) so the packer types it once per job, not per round.
  const add = async (name: string, c?: number, u?: number, useBoughtIn = false) => {
    const cn = c ?? (cartons === '' ? 0 : Number(cartons))
    const un = u ?? (upc === '' ? 0 : Number(upc))
    if (cn <= 0 || un <= 0) return
    setBusy(true)
    try {
      setErr('')
      await apiPost('/pack-tally', {
        jobId, taskType: 'packer_box_and_carton',
        count: cn * un, cartons: cn, unitsPerCarton: un, loggedByName: name,
        ...(useBoughtIn ? { useBoughtIn: true } : {}),
      })
      setCartons(''); setBoughtInPrompt(null); await load()
    } catch (e) {
      let msg = 'Could not log — try again.'
      try {
        const j = JSON.parse((e as Error).message)
        // Confirm-before-switch: milled short but bought-in flour can cover — ask, don't just fail.
        if (j.error === 'bought_in_confirm_required') {
          setBoughtInPrompt({ name, c: cn, u: un, variety: j.variety, shortfallKg: j.shortfallKg ?? 0, boughtInOnHandKg: j.boughtInOnHandKg ?? 0 })
          return
        }
        if (j.error === 'exceeds_upstream') msg = `Can't carton ${cn * un} — only ${j.cap} ${({ packer_code_all_pouches: 'batch-coded', packer_apply_labels: 'labelled', packer_fill_pouches: 'filled', packer_seal_pouches: 'sealed' } as Record<string, string>)[j.upstreamTask] ?? 'available upstream'} and ${j.done} already cartoned (${Math.max(0, j.cap - j.done)} left).`
        else if (j.error === 'insufficient_flour') msg = `Not enough flour on hand — only ${j.maxUnits} unit${j.maxUnits === 1 ? '' : 's'} (${(j.availableKg ?? 0).toFixed(1)} kg) available right now. Carton up to ${j.maxUnits}, or wait for more sieved flour.`
        else if (j.error === 'insufficient_finished_goods') msg = `Only ${j.availableUnits} unit${j.availableUnits === 1 ? '' : 's'} of received stock on hand${j.done ? ` and ${j.done} already cartoned` : ''} — carton up to ${j.maxUnits} more, or receive more stock first.`
        else if (j.error === 'insufficient_material') msg = `Not enough ${j.name} — need ${j.requiredQty} but only ${j.availableQty} on hand (enough for ${j.maxUnits} unit${j.maxUnits === 1 ? '' : 's'}). Carton up to ${j.maxUnits}, or restock first.`
      } catch { /* non-JSON */ }
      setErr(msg)
    } finally { setBusy(false) }
  }
  const del = async (id: string) => {
    setBusy(true)
    try { await apiDelete(`/pack-tally/${id}`); await load() } catch (e) { console.error(e) } finally { setBusy(false) }
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="bg-white rounded-lg p-3 shadow-sm">
        {effTarget != null && (
          <>
            <div className="flex justify-between text-xs text-gray-600 mb-1">
              <span>Cartoned <b className="text-gray-900">{totalUnits.toLocaleString()}</b> of {effTarget.toLocaleString()} units</span>
              <span className={over ? 'text-amber-700 font-medium' : 'text-gray-500'}>{over ? `over by ${totalUnits - effTarget}` : `${effTarget - totalUnits} to go`}</span>
            </div>
            <div className="h-2 bg-gray-100 rounded-full overflow-hidden"><div className={`h-full ${over ? 'bg-amber-500' : 'bg-green-500'}`} style={{ width: `${barPct}%` }} /></div>
          </>
        )}
        {sealedUnits != null && (
          <p className="text-[11px] text-gray-500 mt-1.5">Packed &amp; sealed: <b className="text-gray-800">{sealedUnits.toLocaleString()}</b> units available to carton</p>
        )}
        <div className="grid grid-cols-2 gap-2 mt-3 text-center">
          <div><p className="text-[10px] text-gray-400 uppercase">Cartons</p><p className="text-base font-semibold text-gray-900">{totalCartons}</p></div>
          <div><p className="text-[10px] text-gray-400 uppercase">Total weight</p><p className="text-base font-semibold text-gray-900">{totalKg.toFixed(0)} kg</p></div>
        </div>
      </div>

      {tallies.length > 0 && (
        <div className="space-y-1">
          {tallies.map(t => (
            <div key={t._id} className="flex items-center justify-between text-xs bg-white/70 rounded-md px-3 py-1.5">
              <span className="text-gray-600">+{t.cartons ?? '?'} cartons × {t.unitsPerCarton ?? '?'} · {fmtTime(t.createdAt)}{t.loggedByName ? ' · ' : ''}<b className="text-gray-700">{t.loggedByName ?? ''}</b></span>
              <button onClick={() => del(t._id)} disabled={busy} className="text-red-500">×</button>
            </div>
          ))}
        </div>
      )}

      {targetMet && !logMore ? (
        <div className="bg-white rounded-lg p-3 shadow-sm flex items-center justify-between">
          <span className="text-sm font-medium text-green-700">✓ All {effTarget!.toLocaleString()} units cartoned</span>
          <button type="button" onClick={() => setLogMore(true)} className="text-xs text-blue-600 underline">Log more</button>
        </div>
      ) : (
      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs font-medium text-gray-600">Units / carton<input type="number" min="1" value={upc} onChange={e => setUpc(e.target.value === '' ? '' : Number(e.target.value))} className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
          <label className="block text-xs font-medium text-gray-600">Cartons<input type="number" min="1" value={cartons} onChange={e => setCartons(e.target.value === '' ? '' : Number(e.target.value))} className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" /></label>
        </div>
        {cleanCartons > 0 && (
          <button type="button" onClick={() => add(user?.displayName || 'Unknown', cleanCartons, upcNum)}
            disabled={busy}
            className="w-full bg-green-600 text-white rounded-lg py-2.5 text-sm font-semibold disabled:opacity-40">
            Carton all remaining ({cleanCartons} × {upcNum})
          </button>
        )}
        <button type="button" onClick={() => add(user?.displayName || 'Unknown')}
          disabled={busy || cartons === '' || upc === ''}
          className="w-full bg-gray-800 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
          Add cartons
        </button>
      </div>
      )}

      {err && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{err}</p>}

      {boughtInPrompt && (
        <div className="text-xs bg-amber-50 border border-amber-300 rounded-lg px-3 py-2.5 space-y-2">
          <p className="text-amber-900">
            Freshly-milled {boughtInPrompt.variety ?? 'flour'} is short by{' '}
            <b>{boughtInPrompt.shortfallKg.toFixed(1)} kg</b> for this entry. Use{' '}
            <b>bought-in {boughtInPrompt.variety ?? ''} flour</b> for the remainder?{' '}
            ({boughtInPrompt.boughtInOnHandKg.toFixed(1)} kg on hand). This is recorded.
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => add(boughtInPrompt.name, boughtInPrompt.c, boughtInPrompt.u, true)}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg bg-amber-600 text-white disabled:opacity-40"
            >Use bought-in flour</button>
            <button
              onClick={() => setBoughtInPrompt(null)}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600 disabled:opacity-40"
            >Cancel</button>
          </div>
        </div>
      )}
      <button onClick={() => { if (!confirmOnTargetMismatch(totalUnits, effTarget)) return; onSubmit({ packedUnits: totalUnits, cartonCount: totalCartons, packedTotalKg: totalKg, method: 'box_carton' }) }} disabled={loading}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Cartoning'}
      </button>
    </div>
  )
}
