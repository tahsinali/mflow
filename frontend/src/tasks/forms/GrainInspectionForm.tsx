import { useState, useEffect, useRef } from 'react'
import type { TaskFormProps } from '../types'
import NumberField from '../fields/NumberField'
import { priorBag, priorNum, priorEnum } from './prior'
import { getLots } from '../../rawmaterials/api'
import type { GrainLot } from '../../rawmaterials/api'

type Num = number | ''
const NUM_KEYS = ['moisture', 'foreignMatter', 'broken', 'liveInsects', 'weevilled', 'admixture', 'discoloured', 'bulkDensity'] as const

// Qualitative sensory / visual checks (present vs none).
const SENSORY: [string, string][] = [
  ['mold', 'Visible mold'], ['weevils', 'Weevils'], ['infestation', 'Infestation'],
  ['chalkage', 'Chalkage'], ['brokenKernels', 'Broken kernels'], ['tunneling', 'Excessive tunneling'],
]

interface LotRow { id: string; lotId: string }

function restoreLotRows(prior: Record<string, unknown>): LotRow[] {
  const raw = prior.declaredLots
  if (!Array.isArray(raw) || raw.length === 0) return [{ id: crypto.randomUUID(), lotId: '' }]
  const rows = (raw as { lotId?: unknown }[])
    .map(d => ({ id: crypto.randomUUID(), lotId: String(d.lotId ?? '') }))
    .filter(r => r.lotId)
  return rows.length > 0 ? rows : [{ id: crypto.randomUUID(), lotId: '' }]
}

export default function GrainInspectionForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const [v, setV] = useState<Record<string, Num>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, priorNum(prior, k)])) as Record<string, Num>)
  // Sensory/odour default to the clean/nominal case so the QM taps only the exceptions; the overall
  // Pass/Reject result below stays unset (an explicit gate decision is still required to submit).
  const [odour, setOdour] = useState<'normal' | 'musty' | null>(priorEnum(prior, 'odour', ['normal', 'musty'] as const) ?? 'normal')
  const priorSensory = (prior.sensory ?? {}) as Record<string, unknown>
  const [sensory, setSensory] = useState<Record<string, boolean | null>>(() =>
    Object.fromEntries(SENSORY.map(([k]) => [k, typeof priorSensory[k] === 'boolean' ? priorSensory[k] as boolean : false])))
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const set = (k: string) => (val: Num) => setV(prev => ({ ...prev, [k]: val }))
  const setSens = (k: string, val: boolean) => setSensory(prev => ({ ...prev, [k]: val }))

  // Lot declaration state
  const [openLots, setOpenLots] = useState<GrainLot[]>([])
  const [lotsStatus, setLotsStatus] = useState<'loading' | 'ok' | 'error'>('loading')
  const [lotRows, setLotRows] = useState<LotRow[]>(() => restoreLotRows(prior))
  const fetchedRef = useRef(false)
  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true
    getLots('open')
      .then(r => { setOpenLots(r.items); setLotsStatus('ok') })
      .catch(() => setLotsStatus('error'))
  }, [])

  const fields: [string, string][] = [
    ['moisture', 'Moisture %'], ['foreignMatter', 'Foreign matter %'],
    ['broken', 'Broken / damaged %'], ['liveInsects', 'Live insects (count)'],
    ['weevilled', 'Weevilled %'], ['admixture', 'Admixture %'],
    ['discoloured', 'Discoloured %'], ['bulkDensity', 'Bulk density (kg/L)'],
  ]

  const addLotRow = () => setLotRows(prev => [...prev, { id: crypto.randomUUID(), lotId: '' }])
  const removeLotRow = (id: string) => setLotRows(prev => prev.length > 1 ? prev.filter(r => r.id !== id) : prev)
  const setLotRowValue = (id: string, lotId: string) => setLotRows(prev => prev.map(r => r.id === id ? { ...r, lotId } : r))

  const hasLot = lotRows.some(r => r.lotId)
  // Outsourced (bought-in / white-label) products have NO raw grain lot to declare — their incoming
  // goods check is a receiving QC only; the finished stock comes from the white-label receipt and is
  // drawn at dispatch. So the lot requirement (and selector) applies to in-house milling + repack only.
  const isOutsourced = (task.jobId as any)?.productionMode === 'outsourced'
  const ready = !!result && (isOutsourced || hasLot)

  // Scope the lots to THIS job's grain variety so a Sharbati inspection only offers Sharbati lots
  // (not sugar/leaven/etc.). If the variety has no lots of its own, fall back to all so we never block.
  const jobVariety = (task.jobId as any)?.grainVariety as string | undefined
  const varietyLots = jobVariety ? openLots.filter(l => l.varietyKey === jobVariety) : []
  const scopedLots = varietyLots.length ? varietyLots : openLots
  // FIFO: list open lots oldest-receipt-first, each with its available quantity, so the QM picks the
  // right lot (not just the first one). estGrainKg = this job's kg, used to warn on a near-empty lot.
  // Suppress exhausted lots (remaining <= 0) — an 'open' lot can be drained to zero without being closed.
  const fifoLots = [...scopedLots].filter(l => l.remaining > 0).sort((a, b) => new Date(a.receivedAt ?? 0).getTime() - new Date(b.receivedAt ?? 0).getTime())
  const estGrainKg = Number(task.jobId?.qty) || 0
  const remainingFor = (lotId: string): number | null => fifoLots.find(l => l.lotId === lotId)?.remaining ?? null
  // Aggregate across the selected lots: if their combined available kg can't cover the job, prompt the
  // QM to add another lot (consumption draws them FIFO). Distinct lots only (don't double-count).
  const selectedRemaining = [...new Set(lotRows.map(r => r.lotId).filter(Boolean))]
    .reduce((s, id) => s + (remainingFor(id) ?? 0), 0)
  const shortKg = hasLot && estGrainKg > 0 ? Math.max(0, estGrainKg - selectedRemaining) : 0

  const submit = () => {
    if (!ready) return
    const nums = Object.fromEntries(Object.entries(v).map(([k, val]) => [k, val === '' ? null : val]))
    const lotMap = new Map(openLots.map(l => [l.lotId, l]))
    const declaredLots = lotRows
      .filter(r => r.lotId)
      .map(r => {
        const lot = lotMap.get(r.lotId)
        return lot ? { lotId: lot.lotId, rawMaterialId: String(lot.rawMaterialId) } : null
      })
      .filter((d): d is { lotId: string; rawMaterialId: string } => d !== null)
    const method = task.taskType === 'qm_incoming_goods_check' ? 'incoming_goods_check_form' : 'grain_inspection_form'
    onSubmit({ ...nums, odour, sensory, result, method, declaredLots })
  }

  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white' : 'bg-green-600 text-white') : ''}`

  return (
    <div className="space-y-3 mt-2">
      <div>
        <p className="text-xs text-gray-600 mb-1">Sensory / visual checks</p>
        <div className="space-y-1.5">
          {SENSORY.map(([k, label]) => (
            <div key={k} className="flex items-center justify-between gap-2">
              <span className="text-sm text-gray-700">{label}</span>
              <div className="grid grid-cols-2 gap-1 w-36 shrink-0">
                <button type="button" onClick={() => setSens(k, false)}
                  className={`border rounded-lg py-1 text-xs ${sensory[k] === false ? 'bg-green-600 text-white border-green-600' : 'border-gray-200'}`}>None</button>
                <button type="button" onClick={() => setSens(k, true)}
                  className={`border rounded-lg py-1 text-xs ${sensory[k] === true ? 'bg-red-600 text-white border-red-600' : 'border-gray-200'}`}>Present</button>
              </div>
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs font-medium text-gray-500">Record values — you decide the overall result</p>
      <div className="grid grid-cols-2 gap-2">
        {fields.map(([k, label]) => (
          <NumberField key={k} label={label} value={v[k]} onChange={set(k)} />
        ))}
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Odour</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOdour('normal')} className={seg(odour === 'normal')}>Normal</button>
          <button type="button" onClick={() => setOdour('musty')} className={seg(odour === 'musty', true)}>Musty</button>
        </div>
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Overall result</p>
        <div className="grid grid-cols-3 gap-2">
          <button type="button" onClick={() => setResult('pass')} className={seg(result === 'pass')}>✓ Pass</button>
          <button type="button" onClick={() => setResult('fail')} className={seg(result === 'fail', true)}>✕ Reject</button>
          <button type="button" onClick={() => setResult('not_tested')} className={seg(result === 'not_tested')}>Proceed w/o test</button>
        </div>
      </div>
      {isOutsourced ? (
        <p className="text-[11px] text-gray-500 bg-gray-50 border border-gray-200 rounded-lg px-2 py-1.5">Outsourced product — no grain lot to declare. This is a receiving QC check; finished stock is booked from the white-label receipt and drawn at dispatch.</p>
      ) : (
      <div>
        <p className="text-xs text-gray-600 mb-1">{task.taskType === 'qm_incoming_goods_check' ? 'Lots received' : 'Lots milled'}</p>
        {lotsStatus === 'error' && (
          <p className="text-xs text-red-500 mb-1">Couldn't load open lots — try refreshing.</p>
        )}
        {lotsStatus === 'ok' && fifoLots.length === 0 && (
          <p className="text-xs text-amber-600 mb-1">No open lots with stock available.</p>
        )}
        <div className="space-y-1.5">
          {lotRows.map((row, idx) => (
            <div key={row.id} className="flex items-center gap-2">
              <select
                value={row.lotId}
                onChange={e => setLotRowValue(row.id, e.target.value)}
                className="flex-1 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white"
              >
                <option value="">— select lot (oldest first) —</option>
                {fifoLots.map((l, i) => (
                  <option key={l._id} value={l.lotId}>
                    {i === 0 ? '▶ ' : ''}{l.lotId} · {l.remaining.toLocaleString()} kg{l.materialName && l.materialName !== '—' ? ` · ${l.materialName}` : ''}{l.supplierBatchRef ? ` · ${l.supplierBatchRef}` : ''}
                  </option>
                ))}
              </select>
              {lotRows.length > 1 && (
                <button type="button" onClick={() => removeLotRow(row.id)}
                  className="text-gray-400 hover:text-red-500 text-lg leading-none shrink-0">×</button>
              )}
              {idx === lotRows.length - 1 && (
                <button type="button" onClick={addLotRow}
                  className="text-green-600 hover:text-green-700 text-lg leading-none shrink-0">+</button>
              )}
            </div>
          ))}
        </div>
        {shortKg > 0 && (
          <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5 mt-1">
            ⚠ Selected lots total <b>{selectedRemaining.toLocaleString()} kg</b> — this job needs ~<b>{estGrainKg.toLocaleString()} kg</b> ({shortKg.toLocaleString()} kg short). Add another lot with the <b>+</b>.
          </p>
        )}
        <p className="text-xs text-gray-400 mt-1">Lots are oldest-first (FIFO) with available kg; ▶ marks the FIFO lot. Add more than one lot (+) if the order needs it — consumption draws them oldest-first.</p>
      </div>
      )}
      {result === 'fail' && <p className="text-xs text-red-600">Submitting will quarantine the lot (qc_hold) and halt the chain.</p>}
      {!isOutsourced && !!result && !hasLot && <p className="text-xs text-amber-600">Select at least one lot milled before submitting.</p>}
      <button onClick={submit} disabled={loading || !ready}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit Inspection'}
      </button>
    </div>
  )
}
