import { useEffect, useState } from 'react'
import type { TaskFormProps } from '../types'
import SpecField from '../fields/SpecField'
import { useQualitySpecs } from '../fields/useQualitySpecs'
import PassFailToggle from '../fields/PassFailToggle'
import PSDTable from '../fields/PSDTable'
import { evaluatePSD } from '../fields/psdFields'
import type { PsdSpec, PsdValues } from '../fields/psdFields'
import { apiGet } from '../../api/client'
import { priorBag, priorNum, priorEnum, priorStr, priorPsdValues } from './prior'
import { useAuth } from '../../auth/AuthContext'
import { ReadingPhotoButton, InspectionPhotoGallery } from '../../photos/InspectionPhotos'
import { uploadInspectionPhoto, type InspectionPhoto } from '../../photos/inspectionTags'

export const SENSORY_FIELD_MAX = 200
// The five sensory attributes recorded on every intermediate-goods QC — each a required text note,
// each printed on the traceability report. completionData keys are these tuple keys, verbatim.
export const SENSORY_FIELDS: [string, string][] = [
  ['appearance', 'Appearance'], ['aroma', 'Aroma'], ['tearability', 'Tearability'],
  ['mouthfeel', 'Mouthfeel'], ['taste', 'Taste'],
]

// Intermediate Goods Quality Check (post-sieving): moisture, ash, gluten, detailed PSD, sensory
// (immediate + 3 hrs), notes. Overall Fail is a HARD stop (qc_hold). An overall Pass while
// individual checks are failing requires a note (override justification).
export default function MoistureForm({ task, onSubmit, loading }: TaskFormProps) {
  const prior = priorBag(task)
  const { user } = useAuth()
  const orgId = user?.orgId ?? ''
  const productKey = task.jobId?.grainVariety ?? ''
  const [moisture, setMoisture] = useState<number | ''>(priorNum(prior, 'moisture'))
  const [ash, setAsh] = useState<number | ''>(priorNum(prior, 'ash'))
  const [gluten, setGluten] = useState<number | ''>(priorNum(prior, 'gluten'))
  const [spec, setSpec] = useState<PsdSpec | null>(null)
  const [psdValues, setPsdValues] = useState<PsdValues>(priorPsdValues(prior))
  // Sensory defaults to OK (clean case) so the QM taps only if it's off; the overall result gate
  // below stays explicit. Marking it Off makes a "pass" require an override note (see needsOverrideNote).
  const [sensory, setSensory] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'sensory', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  const [result, setResult] = useState<'pass' | 'fail' | 'not_tested'>(priorEnum(prior, 'result', ['pass', 'fail', 'not_tested'] as const) ?? 'not_tested')
  // The five sensory attributes are MANDATORY on every submission — the toggle alone ("OK"/"Off")
  // carries no evidence, and this record is what the traceability report shows an auditor. Each is
  // capped at SENSORY_FIELD_MAX, re-checked server-side.
  const [sensoryFields, setSensoryFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(SENSORY_FIELDS.map(([k]) => [k, priorStr(prior, k)])))
  const setSensoryField = (k: string) => (val: string) =>
    setSensoryFields(prev => ({ ...prev, [k]: val.slice(0, SENSORY_FIELD_MAX) }))
  // Photos of the roti (or other prepared sample) used for the sensory test — optional evidence,
  // tagged 'sensory', stored alongside any reading photos under completionData.inspectionPhotos.
  const [photos, setPhotos] = useState<InspectionPhoto[]>(() => {
    const raw = prior.inspectionPhotos
    return Array.isArray(raw)
      ? (raw as any[]).map(p => ({ url: String(p?.url ?? ''), tag: String(p?.tag ?? 'other') })).filter(p => p.url)
      : []
  })
  const [notes, setNotes] = useState<string>(priorStr(prior, 'notes'))

  useEffect(() => {
    if (!productKey) return
    apiGet<{ psdSpec?: PsdSpec }>(`/product-config/${productKey}`)
      .then(c => { if (c.psdSpec) setSpec(c.psdSpec) }).catch(() => {})
  }, [productKey])

  const e = spec ? evaluatePSD(spec, psdValues) : null
  const psdResult = e && e.complete ? e.psdResult : null
  // Acceptance limits for this product's intermediate-goods check.
  const qspec = useQualitySpecs('intermediate_goods', productKey || null)
  const outOfSpec = qspec.outOfSpec({ moisture, ash, gluten })
  const anyCheckFailing = sensory === 'fail' || psdResult === 'fail' || outOfSpec.length > 0
  const needsOverrideNote = result === 'pass' && anyCheckFailing
  const num = (x: number | '') => x === '' ? null : Number(x)
  const sensoryTrimmed = Object.fromEntries(SENSORY_FIELDS.map(([k]) => [k, (sensoryFields[k] ?? '').trim()]))
  const sensoryOk = SENSORY_FIELDS.every(([k]) => sensoryTrimmed[k].length > 0 && sensoryTrimmed[k].length <= SENSORY_FIELD_MAX)
  const canSubmit = result !== null && sensoryOk && (!needsOverrideNote || notes.trim().length > 0)

  const submit = () => {
    if (!canSubmit) return
    onSubmit({
      moisture: num(moisture), ash: num(ash), gluten: num(gluten),
      psd: e ? { fractions: e.fractions, totalRecovery: e.totalRecovery, psdResult: e.psdResult, complete: e.complete } : null,
      sensory, ...sensoryTrimmed, inspectionPhotos: photos, result, notes: notes.trim(),
      overrodeFailingChecks: needsOverrideNote, method: 'moisture_form',
      // The server re-checks conformance and rejects a pass-with-out-of-spec that carries no
      // justification, so send the same note under the field it expects.
      outOfSpec, overrideNote: needsOverrideNote ? notes.trim() : '',
    })
  }

  return (
    <div className="space-y-3 mt-2">
      <div className="grid grid-cols-3 gap-2">
        <SpecField param="moisture" label="Moisture %" value={moisture} onChange={setMoisture} placeholder="12.0" step="0.1" spec={qspec} />
        <SpecField param="ash" label="Ash %" value={ash} onChange={setAsh} placeholder="0.6" step="0.01" spec={qspec} />
        <SpecField param="gluten" label="Gluten %" value={gluten} onChange={setGluten} placeholder="9.0" step="0.1" spec={qspec} />
      </div>

      <div>
        <p className="text-xs font-medium text-gray-600 mb-1">PSD (detailed)</p>
        {spec
          ? <PSDTable spec={spec} values={psdValues} onChange={setPsdValues} />
          : <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-lg p-2">PSD spec not configured for this product — set it in Product Config to record detailed PSD.</p>}
        {psdResult && <p className={`text-xs mt-1 ${psdResult === 'fail' ? 'text-red-600' : 'text-green-700'}`}>PSD result: {psdResult.toUpperCase()}{e && e.recoveryWarning ? ` · ${e.recoveryWarning}` : ''}</p>}
      </div>

      <div><p className="text-xs text-gray-600 mb-1">Sensory</p><PassFailToggle value={sensory} onChange={setSensory} passLabel="✓ OK" failLabel="✕ Off" /></div>

      <div className="space-y-2">
        {SENSORY_FIELDS.map(([k, label]) => (
          <label key={k} className="block text-xs text-gray-600">{label} (required)
            <input type="text" value={sensoryFields[k] ?? ''} onChange={ev => setSensoryField(k)(ev.target.value)}
              maxLength={SENSORY_FIELD_MAX} placeholder={`${label} — appears on the traceability report.`}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
          </label>
        ))}
      </div>

      <div className="rounded-lg border border-gray-200 bg-gray-50 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-gray-600">Roti / sample photos (optional)</p>
          <ReadingPhotoButton tag="sensory" photos={photos} onChange={setPhotos} disabled={loading}
            upload={f => uploadInspectionPhoto(f, orgId)} />
        </div>
        <p className="mt-0.5 text-[11px] text-gray-500">Photo of the roti (or prepared sample) used for the sensory test.</p>
        {photos.length > 0 && (
          <div className="mt-2"><InspectionPhotoGallery photos={photos} onChange={setPhotos} disabled={loading} /></div>
        )}
      </div>

      {outOfSpec.length > 0 && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-2 text-xs text-red-700">
          <b>{outOfSpec.length === 1 ? '1 reading is' : `${outOfSpec.length} readings are`} out of spec.</b>{' '}
          Recording a fail is the normal outcome. If you are passing this batch anyway, say why below —
          it is kept with the batch and shown on the Quality dashboard.
        </div>
      )}

      <label className="block text-xs text-gray-600">{needsOverrideNote ? 'Reason for passing despite failing checks (required)' : 'Notes (optional)'}
        <textarea value={notes} onChange={ev => setNotes(ev.target.value)} rows={2}
          className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2 text-sm" />
      </label>

      <div className="border-t pt-2">
        <p className="text-xs font-medium text-gray-600 mb-1">Overall result</p>
        <PassFailToggle value={result} onChange={setResult} />
      </div>
      {result === 'fail' && <p className="text-xs text-red-600">Submitting a fail will quarantine the lot (qc_hold) and halt the chain.</p>}
      {needsOverrideNote && <p className="text-xs text-amber-700">Some checks are failing but you're passing — a note explaining why is required.</p>}
      {!sensoryOk && <p className="text-xs text-amber-700">All five sensory fields (appearance, aroma, tearability, mouthfeel, taste) are required — they're printed on the traceability report.</p>}

      <button onClick={submit} disabled={loading || !canSubmit}
        className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50">
        {loading ? 'Saving…' : 'Submit'}
      </button>
    </div>
  )
}
