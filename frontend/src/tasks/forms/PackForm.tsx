import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import IncrementalCountLogger from './IncrementalCountLogger'
import ChecklistField from '../fields/ChecklistField'
import BatchCodeInfo from './BatchCodeInfo'
import BoxCartonForm from './BoxCartonForm'
import { confirmOnTargetMismatch } from './targetWarn'
import { priorBag, priorChecks } from './prior'

// W4: the merged Fill + Seal + Carton card. The packer logs SEALED POUCHES (fill+seal in one count,
// with pouch material tracking) and enters the TOTAL CARTONS; the two reconcile via packs-per-carton
// (warn live, alarm server-side if submitted un-reconciled). Best-by/shelf-life/code shown up top.
const SEAL_CHECKS = ['Seal intact across pouches', 'No leaks / open seams', 'Seal strength OK (peel test)']
const inp = 'mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'

interface Tally { count: number }
interface CartonCfg { items: { packSizeGrams: number; packsPerCarton: number }[] }

export default function PackForm(props: TaskFormProps) {
  const jobId = props.task.jobId?._id ?? ''
  const [mode, setMode] = useState<'loading' | 'merged' | 'legacy'>('loading')

  // In-flight jobs (created before the merge) reached this card THROUGH a seal step, so they have seal
  // tallies — render the legacy carton-only form for them (their pouches were consumed at fill). New
  // jobs have no seal tally → the merged Fill/Seal/Carton card.
  useEffect(() => {
    if (!jobId) return
    let alive = true
    apiGet<Tally[]>(`/pack-tally?jobId=${jobId}&taskType=packer_seal_pouches`)
      .then(rows => { if (alive) setMode(rows.reduce((s, t) => s + t.count, 0) > 0 ? 'legacy' : 'merged') })
      .catch(() => { if (alive) setMode('merged') })
    return () => { alive = false }
  }, [jobId])

  if (mode === 'loading') return <div className="mt-2 text-xs text-gray-400">Loading…</div>
  if (mode === 'legacy') return <BoxCartonForm {...props} />
  return <MergedPack {...props} />
}

function MergedPack({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const packG = task.jobId?.packSizeGrams ?? 0
  const productSku = task.jobId?.clientSku ?? undefined
  const [checks, setChecks] = useState<Record<string, boolean>>(priorChecks(priorBag(task)))
  const [sealed, setSealed] = useState(0)          // sealed pouches, from the count logger
  const [cartons, setCartons] = useState<number | ''>('')
  const [upc, setUpc] = useState<number | ''>('')  // units per carton
  const [perCartonCfg, setPerCartonCfg] = useState<number | null>(null)

  // Pre-fill units/carton from the carton config for this pack size (packer can override).
  useEffect(() => {
    if (!packG) return
    apiGet<CartonCfg>('/carton-config').then(({ items }) => {
      const hit = items.find(i => i.packSizeGrams === packG)
      if (hit) { setPerCartonCfg(hit.packsPerCarton); setUpc(prev => (prev === '' ? hit.packsPerCarton : prev)) }
    }).catch(() => {})
  }, [packG])

  const cartonsN = cartons === '' ? 0 : Number(cartons)
  const upcN = upc === '' ? 0 : Number(upc)
  // Reconcile: sealed vs cartons via per-carton (config, else the entered units/carton). Partial last
  // carton allowed (cartons should land floor..ceil of sealed/perCarton).
  const per = perCartonCfg ?? (upcN > 0 ? upcN : null)
  const expected = per && per > 0 ? sealed / per : null
  const reconOk = expected == null || (cartonsN >= Math.floor(expected) && cartonsN <= Math.ceil(expected))
  const totalKg = packG ? (sealed * packG) / 1000 : 0

  const allChecked = SEAL_CHECKS.every(c => checks[c])
  const canComplete = sealed > 0 && cartonsN > 0 && allChecked

  const complete = () => {
    if (!confirmOnTargetMismatch(sealed, target)) return
    if (!reconOk && expected != null &&
      !window.confirm(`${sealed} sealed vs ${cartonsN} cartons doesn't reconcile (expected ~${Math.ceil(expected)} at ${per}/carton). Log anyway? It will be flagged for a supervisor.`)) return
    onSubmit({ cartonCount: cartonsN, unitsPerCarton: upcN || undefined, sealedUnits: sealed, checks, method: 'pack' })
  }

  return (
    <div className="space-y-3 mt-2">
      <BatchCodeInfo job={task.jobId} />

      <p className="text-xs font-medium text-gray-500">Fill &amp; seal — log sealed pouches</p>
      <IncrementalCountLogger jobId={jobId} taskType="packer_box_and_carton" target={target}
        onTotalChange={setSealed} productSku={productSku} categories={['blank_pouch', 'jar']} />

      <div className="bg-white rounded-lg p-3 shadow-sm">
        <p className="text-xs font-medium text-gray-500 mb-1">Seal integrity check</p>
        <ChecklistField items={SEAL_CHECKS} checked={checks} onChange={setChecks} />
      </div>

      <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
        <p className="text-xs font-medium text-gray-500">Cartoning</p>
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs font-medium text-gray-600">Units / carton
            <input type="number" min="1" value={upc} onChange={e => setUpc(e.target.value === '' ? '' : Number(e.target.value))} className={inp} />
          </label>
          <label className="block text-xs font-medium text-gray-600">Cartons
            <input type="number" min="1" value={cartons} onChange={e => setCartons(e.target.value === '' ? '' : Number(e.target.value))} className={inp} />
          </label>
        </div>
        {sealed > 0 && cartonsN > 0 && expected != null && (
          <p className={`text-[11px] ${reconOk ? 'text-gray-500' : 'text-amber-700 font-medium'}`}>
            {reconOk
              ? `Reconciles: ${sealed} sealed ≈ ${cartonsN} carton(s) at ${per}/carton.`
              : `⚠ ${sealed} sealed vs ${cartonsN} cartons — expected ~${Math.ceil(expected)} at ${per}/carton. Fix, or it's flagged for a supervisor.`}
          </p>
        )}
        <div className="grid grid-cols-2 gap-2 text-center pt-1">
          <div><p className="text-[10px] text-gray-400 uppercase">Sealed</p><p className="text-base font-semibold text-gray-900">{sealed.toLocaleString()}</p></div>
          <div><p className="text-[10px] text-gray-400 uppercase">Total weight</p><p className="text-base font-semibold text-gray-900">{totalKg.toFixed(0)} kg</p></div>
        </div>
      </div>

      <button onClick={complete} disabled={loading || !canComplete}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Complete Pack — Fill, Seal & Carton'}
      </button>
      {!allChecked && <p className="text-[11px] text-amber-600">Confirm the seal integrity checks to complete.</p>}
    </div>
  )
}
