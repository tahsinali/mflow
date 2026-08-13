import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import { apiGet } from '../../api/client'
import IncrementalCountLogger from './IncrementalCountLogger'
import BatchCodeInfo from './BatchCodeInfo'
import BoxCartonForm from './BoxCartonForm'
import ChecklistField from '../fields/ChecklistField'
import PassFailToggle from '../fields/PassFailToggle'

// The Pack card is a 3-step process (one task): Verify batch code → Fill & Seal → Final QC.
// Phase 2B: the old separate QM QC Gate is FOLDED IN as step 3 — the packer runs the release checks +
// Metal-Detection CCP inline, so no QM floor visit. Units only (cartons dropped) — the fill step is
// capped to what was actually coded/labelled (#3). A metal-detection/QC fail quarantines the job
// (result:'fail' → qc_hold, no finished goods booked); a pass books FG and completes the job.

interface Tally { count: number }

// Release checks the packer confirms at the gate. Seal integrity is captured in step 2 (sealOk) and
// merged into the recorded `checks` on submit, so the QC record stays parallel to the old QM gate's.
const RELEASE_CHECKS = ['Correct label & batch code', 'Fill weight in spec', 'No foreign matter']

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

  const [step, setStep] = useState(1)           // 1 Verify · 2 Fill · 3 QC
  const [machine, setMachine] = useState(false)
  const [sealOk, setSealOk] = useState(false)
  const [filled, setFilled] = useState(0)
  const [hasMachineSkill, setHasMachineSkill] = useState(true)

  // Folded QC gate (step 3): release checks + the Metal-Detection CCP + a hold reason.
  const [checks, setChecks] = useState<Record<string, boolean>>({})
  const [metalDetection, setMetalDetection] = useState<'pass' | 'fail' | 'not_tested' | null>(null)
  const [note, setNote] = useState('')

  // The packer's own skills gate the Machine option (also re-checked server-side on completion).
  useEffect(() => {
    apiGet<{ skills: string[] }>('/users/me/skills')
      .then(r => setHasMachineSkill(r.skills.includes('machine_fill'))).catch(() => {})
  }, [])

  const totalKg = packG ? (filled * packG) / 1000 : 0

  // A metal-detection fail can never release: the effective gate result is a hold (qc_hold on the
  // backend). Anything else (pass or proceed-without-test) releases and books finished goods.
  const willHold = metalDetection === 'fail'
  const effectiveResult: 'pass' | 'fail' = willHold ? 'fail' : 'pass'
  const mdChosen = metalDetection !== null
  const releaseAllChecked = RELEASE_CHECKS.every(c => checks[c])
  const canComplete = willHold
    ? note.trim().length > 0                       // a quarantine needs a reason for the QM who releases it
    : mdChosen && releaseAllChecked               // a release needs an explicit MD verdict + all checks

  const complete = () => {
    if (!canComplete) return
    onSubmit({
      fillMethod: machine ? 'machine' : 'manual',
      filledUnits: filled,
      sealOk,
      checks: { ...checks, 'Seal integrity': sealOk },
      metalDetection,
      result: effectiveResult,
      note: note.trim(),
      method: 'pack',
    })
  }

  const chip = (n: number, label: string) =>
    <span className={`px-2 py-0.5 rounded-full ${step === n ? 'bg-green-600 text-white' : step > n ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-400'}`}>
      {step > n ? '✓ ' : ''}{label}
    </span>

  return (
    <div className="space-y-3 mt-2">
      <BatchCodeInfo job={task.jobId} />
      <div className="flex gap-1.5 text-[11px] font-medium">{chip(1, '1 Verify')}{chip(2, '2 Fill')}{chip(3, '3 QC')}</div>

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
            Continue to QC
          </button>
          {filled > 0 && !sealOk && <p className="text-[11px] text-amber-600">Confirm the seal integrity check to continue.</p>}
          <button onClick={() => setStep(1)} className="w-full text-xs text-gray-500 py-1">← Back to verify</button>
        </div>
      )}

      {step === 3 && (
        <div className="bg-white rounded-lg p-3 shadow-sm space-y-3">
          <p className="text-xs font-medium text-gray-500">Final QC — {filled.toLocaleString()} packets · {totalKg.toFixed(0)} kg</p>
          <p className="text-sm text-gray-700">Confirm the release checks, then run metal detection.</p>
          <ChecklistField items={RELEASE_CHECKS} checked={checks} onChange={setChecks} />
          {/* Metal detection — discrete HACCP CCP. A fail quarantines the job. */}
          <div className="border-t border-gray-100 pt-2">
            <p className="text-xs font-medium text-gray-600 mb-1">Metal detection <span className="text-[10px] font-bold text-purple-700 bg-purple-100 px-1.5 py-0.5 rounded-full">CCP</span></p>
            <PassFailToggle value={metalDetection} onChange={setMetalDetection} passLabel="✓ Pass" failLabel="✕ Fail" />
            {willHold && <p className="text-xs text-red-600 mt-1">A metal-detection fail will quarantine the job (qc_hold) — no finished goods are booked.</p>}
          </div>
          {willHold && (
            <label className="block text-xs text-amber-700">Reason (required)
              <input value={note} onChange={e => setNote(e.target.value)}
                className="mt-1 w-full border border-amber-300 rounded-lg px-3 py-2 text-sm" />
            </label>
          )}
          {mdChosen && !willHold && !releaseAllChecked && <p className="text-[11px] text-amber-600">Tick all release checks to complete.</p>}
          {!mdChosen && <p className="text-[11px] text-gray-400">Record the metal-detection result to finish.</p>}
          <button onClick={complete} disabled={loading || !canComplete}
            className={`w-full text-white rounded-lg py-2.5 font-medium disabled:opacity-50 ${willHold ? 'bg-red-600' : 'bg-green-600'}`}>
            {loading ? 'Saving…' : willHold ? 'Hold — quarantine job' : 'Complete Pack'}
          </button>
          <button onClick={() => setStep(2)} className="w-full text-xs text-gray-500 py-1">← Back to fill</button>
        </div>
      )}
    </div>
  )
}
