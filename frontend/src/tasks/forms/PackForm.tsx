import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import IncrementalCountLogger from './IncrementalCountLogger'
import BatchCodeInfo from './BatchCodeInfo'
import BoxCartonForm from './BoxCartonForm'

// The Pack card is a 3-step process (one task): Verify batch code → Fill Pouches/Jars (with a Machine
// option) → Cartoning (number of cartons). The fill step is capped to what was actually coded (#3),
// and the cartons are checked against the pack size's carton config on completion.
const inp = 'mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm'

interface Tally { count: number }
interface CartonCfg { items: { packSizeGrams: number; packsPerCarton: number }[] }

export default function PackForm(props: TaskFormProps) {
  const jobId = props.task.jobId?._id ?? ''
  const [mode, setMode] = useState<'loading' | 'merged' | 'legacy'>('loading')

  // In-flight jobs (created before the fill/seal/carton merge) reached this card THROUGH a seal step,
  // so they have seal tallies — render the legacy carton-only form for them. New jobs → the 3-step card.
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
  return <PackWizard {...props} />
}

function PackWizard({ task, onSubmit, loading }: TaskFormProps) {
  const jobId = task.jobId?._id ?? ''
  const target = task.jobId?.targetUnits ?? null
  const packG = task.jobId?.packSizeGrams ?? 0
  const productSku = task.jobId?.clientSku ?? undefined

  const [step, setStep] = useState(1)           // 1 Verify · 2 Fill · 3 Carton
  const [machine, setMachine] = useState(false)
  const [sealOk, setSealOk] = useState(false)
  const [filled, setFilled] = useState(0)
  const [cartons, setCartons] = useState<number | ''>('')
  const [perCarton, setPerCarton] = useState<number | null>(null)
  const [hasMachineSkill, setHasMachineSkill] = useState(true)

  // The packer's own skills gate the Machine option (also re-checked server-side on completion).
  useEffect(() => {
    apiGet<{ skills: string[] }>('/users/me/skills')
      .then(r => setHasMachineSkill(r.skills.includes('machine_fill'))).catch(() => {})
  }, [])

  // Packs-per-carton for this pack size drives the accommodation check (null = no config).
  useEffect(() => {
    if (!packG) return
    apiGet<CartonCfg>('/carton-config')
      .then(({ items }) => setPerCarton(items.find(i => i.packSizeGrams === packG)?.packsPerCarton ?? null))
      .catch(() => {})
  }, [packG])

  const cartonsN = cartons === '' ? 0 : Number(cartons)
  const needed = perCarton && perCarton > 0 ? Math.ceil(filled / perCarton) : null
  const totalKg = packG ? (filled * packG) / 1000 : 0

  // The packer enters units and cartons independently; the configured units/carton is only a background
  // sanity check that WARNS (never blocks). Too few cartons to hold the packets, or clearly more cartons
  // than the packets need, each raise an advisory — the packer can still complete.
  const cartonsShort = needed != null && cartonsN > 0 && cartonsN < needed
  const cartonsExcess = needed != null && cartonsN > needed
  const complete = () => {
    if (cartonsN <= 0) return
    onSubmit({ cartonCount: cartonsN, fillMethod: machine ? 'machine' : 'manual', filledUnits: filled, sealOk, method: 'pack' })
  }

  const chip = (n: number, label: string) =>
    <span className={`px-2 py-0.5 rounded-full ${step === n ? 'bg-green-600 text-white' : step > n ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-400'}`}>
      {step > n ? '✓ ' : ''}{label}
    </span>

  return (
    <div className="space-y-3 mt-2">
      <BatchCodeInfo job={task.jobId} />
      <div className="flex gap-1.5 text-[11px] font-medium">{chip(1, '1 Verify')}{chip(2, '2 Fill')}{chip(3, '3 Carton')}</div>

      {step === 1 && (
        <div className="bg-white rounded-lg p-3 shadow-sm space-y-3">
          <p className="text-sm text-gray-700">Check the batch code printed on the pouches matches the code shown above.</p>
          <button onClick={() => setStep(2)}
            className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium">Verified — code is correct</button>
        </div>
      )}

      {step === 2 && (
        <div className="space-y-3">
          {/* Machine option first — tick it BEFORE filling, since it changes how the fill is measured. */}
          <label className={`flex items-center gap-2 text-sm rounded-lg border px-3 py-2 ${hasMachineSkill ? 'text-gray-700 border-gray-200' : 'text-gray-400 border-gray-100 cursor-not-allowed'}`}>
            <input type="checkbox" checked={machine} disabled={!hasMachineSkill} onChange={e => setMachine(e.target.checked)} />
            <span>Machine fill — tick before you start filling</span>
            {!hasMachineSkill && <span className="text-[11px] text-amber-600 ml-auto">needs machine-fill skill</span>}
          </label>
          <p className="text-xs font-medium text-gray-500">Fill &amp; seal — log filled pouches (can't exceed what's been coded &amp; labelled)</p>
          <IncrementalCountLogger jobId={jobId} taskType="packer_box_and_carton" target={target}
            upstreamTaskType="packer_code_all_pouches" onTotalChange={setFilled}
            productSku={productSku} categories={['blank_pouch', 'jar']} />
          <label className="flex items-center gap-2 text-sm text-gray-700 rounded-lg border border-gray-200 px-3 py-2">
            <input type="checkbox" checked={sealOk} onChange={e => setSealOk(e.target.checked)} />
            <span>Seal integrity OK — intact, no leaks</span>
          </label>
          <button onClick={() => setStep(3)} disabled={filled <= 0 || !sealOk}
            className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
            Continue to cartoning
          </button>
          {filled > 0 && !sealOk && <p className="text-[11px] text-amber-600">Confirm the seal integrity check to continue.</p>}
          <button onClick={() => setStep(1)} className="w-full text-xs text-gray-500 py-1">← Back to verify</button>
        </div>
      )}

      {step === 3 && (
        <div className="bg-white rounded-lg p-3 shadow-sm space-y-2">
          <p className="text-xs font-medium text-gray-500">Cartoning — {filled.toLocaleString()} packets · {totalKg.toFixed(0)} kg</p>
          <label className="block text-xs font-medium text-gray-600">Number of cartons
            <input type="number" min="1" value={cartons} onChange={e => setCartons(e.target.value === '' ? '' : Number(e.target.value))} className={inp} />
          </label>
          {perCarton == null
            ? <p className="text-[11px] text-gray-400">No carton config for {packG} g — the count isn’t sanity-checked.</p>
            : cartonsN > 0 && (
              cartonsShort
                ? <p className="text-[11px] font-medium text-amber-600">⚠ {cartonsN} carton(s) may not hold {filled} packet(s) — about {needed} needed at {perCarton}/carton. Double-check, or continue.</p>
                : cartonsExcess
                  ? <p className="text-[11px] font-medium text-amber-600">⚠ {cartonsN} cartons looks high for {filled} packet(s) — about {needed} would hold them at {perCarton}/carton. Double-check, or continue.</p>
                  : <p className="text-[11px] text-gray-500">Fits — {cartonsN} carton(s) hold {filled} at {perCarton}/carton.</p>
            )}
          <button onClick={complete} disabled={loading || cartonsN <= 0}
            className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
            {loading ? 'Saving…' : 'Complete Pack & Carton'}
          </button>
          <button onClick={() => setStep(2)} className="w-full text-xs text-gray-500 py-1">← Back to fill</button>
        </div>
      )}
    </div>
  )
}
