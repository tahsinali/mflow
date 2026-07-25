import { useState } from 'react'
import { disposeQuarantine, type GrainLot, type LabReport } from './api'
import { ReadingPhotoButton, InspectionPhotoGallery } from '../photos/InspectionPhotos'
import { uploadInspectionPhoto, type InspectionPhoto } from '../photos/inspectionTags'
import { uploadPhoto } from '../photos/uploadPhoto'
import SpecField from '../tasks/fields/SpecField'
import { useQualitySpecs } from '../tasks/fields/useQualitySpecs'

// The detailed grain INWARD inspection, done once per received lot at receipt (quarantine → release).
// This is the heavy check: the lighter odour/visual/moisture check at job start lives in
// tasks/forms/GrainInspectionForm.tsx. Keys match the grain_inspection quality parameters, so the
// acceptance limits the QM sets per grain judge each reading live.
const NUM_FIELDS: [string, string][] = [
  ['moisture', 'Moisture %'], ['bulkDensity', 'Bulk density (kg/L)'],
  ['broken', 'Broken grains %'], ['damaged', 'Damaged grains %'],
  ['weevilled', 'Weevilled %'], ['foreignMatter', 'Foreign matter %'],
  ['admixture', 'Foreign edible grains %'], ['immature', 'Immature / shrivelled %'],
  ['liveInsects', 'Live insects (count)'], ['deadInsects', 'Dead insects / fragments (count)'],
  ['discoloured', 'Mouldy / discoloured (count)'], ['chalky', 'Chalky / black tip %'],
  ['gluten', 'Gluten / protein %'],
]
const NUM_KEYS = NUM_FIELDS.map(([k]) => k)

// Qualitative visual checks (present vs none). Live insects and mould are NOT here — they're counted
// on the 100 g sample as the numeric liveInsects / discoloured readings above, not a yes/no flag.
const VISUAL: [string, string][] = [
  ['colour', 'Colour off'], ['appearance', 'Abnormal appearance'], ['webbing', 'Webbing'],
]

// Per-lot grain inward inspection, shared by the Raw Materials Stock page and the Quality inspection
// queue so the two never drift. Renders the amber inspection form for a quarantined lot, or a read-only
// evidence view once the lot has been disposed. Self-contained: owns its draft state, calls back on success.
export function LotInspection({ lot, orgId, onDone }: { lot: GrainLot; orgId: string; onDone: () => void }) {
  const priorReadings = (lot.qc?.readings ?? {}) as Record<string, unknown>
  const priorVisual = (lot.qc?.visual ?? {}) as Record<string, unknown>
  const [v, setV] = useState<Record<string, number | ''>>(() =>
    Object.fromEntries(NUM_KEYS.map(k => [k, typeof priorReadings[k] === 'number' ? priorReadings[k] as number : ''])))
  const [visual, setVisual] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(VISUAL.map(([k]) => [k, priorVisual[k] === true])))
  // Grain size uniformity is a yes/no judgement (uniform vs mixed sizes), not a percent. null = not yet
  // answered so neither button is pre-selected; true = uniform (good), false = mixed.
  const [sizeUniform, setSizeUniform] = useState<boolean | null>(
    typeof priorVisual.sizeUniformity === 'boolean' ? priorVisual.sizeUniformity as boolean : null)
  const [odour, setOdour] = useState<'normal' | 'musty'>(lot.qc?.odour === 'musty' ? 'musty' : 'normal')
  const [fumDate, setFumDate] = useState('')
  const [coa, setCoa] = useState<LabReport | null>(null)
  const [photos, setPhotos] = useState<InspectionPhoto[]>([])
  const [labReports, setLabReports] = useState<LabReport[]>([])
  const [overrideNote, setOverrideNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [uploadingPdf, setUploadingPdf] = useState(false)
  const [uploadingCoa, setUploadingCoa] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Acceptance limits are keyed by this lot's raw material — a receipt inspection is always a single
  // grain, so (unlike a blend at the mill) one material's limits honestly govern every reading.
  const qspec = useQualitySpecs('grain_inspection', lot.rawMaterialId)
  const outOfSpec = qspec.outOfSpec(v)
  const set = (k: string) => (val: number | '') => setV(prev => ({ ...prev, [k]: val }))
  const setVis = (k: string, val: boolean) => setVisual(prev => ({ ...prev, [k]: val }))

  const onDispose = async (d: 'release' | 'reject') => {
    setErr(null)
    // A release (pass) must record the moisture reading — HACCP evidence before stock goes available.
    if (d === 'release' && v.moisture === '') { setErr('Record the moisture reading before releasing this lot.'); return }
    // Photo evidence is mandatory on both outcomes (matches the route guard) — say so before the round-trip.
    if (!photos.length) { setErr('Take at least one photo of the lot before recording this inspection.'); return }
    // Releasing with a reading out of spec is allowed but never silent — it needs a written reason.
    if (d === 'release' && outOfSpec.length > 0 && !overrideNote.trim()) {
      setErr('Some readings are out of spec — add a reason to release this lot anyway, or reject it.'); return
    }
    setSaving(true)
    try {
      const readings = Object.fromEntries(
        Object.entries(v).filter(([, val]) => val !== '').map(([k, val]) => [k, Number(val)]))
      await disposeQuarantine(lot._id, d, {
        moisture: v.moisture === '' ? undefined : Number(v.moisture),
        foreignMatter: v.foreignMatter === '' ? undefined : Number(v.foreignMatter),
        readings, odour,
        visual: sizeUniform === null ? visual : { ...visual, sizeUniformity: sizeUniform },
        fumigationDate: fumDate || undefined,
        coa: coa ?? undefined,
        outOfSpec: d === 'release' ? outOfSpec : undefined,
        overrideNote: d === 'release' && outOfSpec.length > 0 ? overrideNote.trim() : undefined,
        photos,
      }, labReports)
      onDone()
    } catch { setErr("Couldn't update lot.") } finally { setSaving(false) }
  }

  const addLabReport = async (file: File | null | undefined) => {
    if (!file) return
    setErr(null); setUploadingPdf(true)
    try {
      const url = await uploadPhoto(file, orgId, 'lab-reports')
      setLabReports(prev => [...prev, { url, name: file.name }])
    } catch { setErr("Couldn't upload the lab report — try again.") } finally { setUploadingPdf(false) }
  }

  const setCoaFile = async (file: File | null | undefined) => {
    if (!file) return
    setErr(null); setUploadingCoa(true)
    try {
      const url = await uploadPhoto(file, orgId, 'coa')
      setCoa({ url, name: file.name })
    } catch { setErr("Couldn't upload the COA — try again.") } finally { setUploadingCoa(false) }
  }

  // ── Read-only evidence for an already-disposed lot ──────────────────────────────────────────────
  if (lot.status !== 'quarantined') {
    const hasPhotos = !!lot.qc?.photos?.length
    const hasReports = !!lot.labReports?.length
    if (!hasPhotos && !hasReports) return null
    return (
      <div className="mt-2 border-t border-gray-100 pt-2 space-y-2">
        {hasPhotos && (
          <div>
            <p className="mb-1 text-[11px] text-gray-500">Inspection photos{lot.inspectedByName ? ` · ${lot.inspectedByName}` : ''}</p>
            <InspectionPhotoGallery photos={lot.qc!.photos!.map(p => ({ url: p.url, tag: p.tag ?? 'other', ...((p as { dateUnverified?: boolean }).dateUnverified ? { dateUnverified: true } : {}) }))} disabled />
          </div>
        )}
        {hasReports && <LabReportLinks reports={lot.labReports!} />}
      </div>
    )
  }

  // ── Active inspection form for a quarantined lot ────────────────────────────────────────────────
  const seg = (active: boolean, red?: boolean) =>
    `border rounded-lg py-2 text-sm ${active ? (red ? 'bg-red-600 text-white border-red-600' : 'bg-green-600 text-white border-green-600') : 'border-gray-200 bg-white'}`
  return (
    <div className="mt-2 bg-amber-50 border border-amber-200 rounded-lg p-2.5 space-y-3">
      <p className="text-[11px] font-medium text-amber-800">Grain inward inspection — record the readings before releasing into stock.</p>

      {/* Sensory + visual */}
      <div>
        <p className="text-xs text-gray-600 mb-1">Odour</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setOdour('normal')} className={seg(odour === 'normal')}>Normal</button>
          <button type="button" onClick={() => setOdour('musty')} className={seg(odour === 'musty', true)}>Musty</button>
        </div>
      </div>
      <div>
        <p className="text-xs text-gray-600 mb-1">Visual inspection</p>
        <div className="space-y-1.5">
          {VISUAL.map(([k, label]) => (
            <div key={k} className="flex items-center justify-between gap-2">
              <span className="text-sm text-gray-700">{label}</span>
              <div className="grid grid-cols-2 gap-1 w-36 shrink-0">
                <button type="button" onClick={() => setVis(k, false)}
                  className={`border rounded-lg py-1 text-xs ${visual[k] === false ? 'bg-green-600 text-white border-green-600' : 'border-gray-200 bg-white'}`}>None</button>
                <button type="button" onClick={() => setVis(k, true)}
                  className={`border rounded-lg py-1 text-xs ${visual[k] === true ? 'bg-red-600 text-white border-red-600' : 'border-gray-200 bg-white'}`}>Present</button>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <span className="text-[11px] text-gray-500">Photo of what you observed</span>
          <ReadingPhotoButton tag="visual" photos={photos} onChange={setPhotos} disabled={saving}
            upload={f => uploadInspectionPhoto(f, orgId)} />
        </div>
      </div>

      {/* Grain size uniformity — yes/no judgement with its own photo, not a measured percent */}
      <div>
        <p className="text-xs text-gray-600 mb-1">Grain size uniform?</p>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setSizeUniform(true)}
            className={seg(sizeUniform === true)}>Uniform</button>
          <button type="button" onClick={() => setSizeUniform(false)}
            className={seg(sizeUniform === false, true)}>Mixed sizes</button>
        </div>
        <div className="mt-1.5 flex items-center gap-2">
          <span className="text-[11px] text-gray-500">Photo (optional)</span>
          <ReadingPhotoButton tag="sizeUniformity" photos={photos} onChange={setPhotos} disabled={saving}
            upload={f => uploadInspectionPhoto(f, orgId)} />
        </div>
      </div>

      {/* Measured readings */}
      <div>
        <p className="text-xs font-medium text-gray-500 mb-1">Measured readings</p>
        {outOfSpec.length > 0 && (
          <div className="mb-2 rounded-lg bg-red-50 border border-red-200 px-2.5 py-2 text-xs text-red-700">
            <b>{outOfSpec.length === 1 ? '1 reading is' : `${outOfSpec.length} readings are`} out of spec</b> for
            this grain. Rejecting is the normal outcome; releasing anyway needs a reason below.
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          {NUM_FIELDS.map(([k, label]) => (
            <div key={k}>
              <SpecField param={k} label={label} value={v[k]} onChange={set(k)} spec={qspec} />
              <div className="mt-1">
                <ReadingPhotoButton tag={k} photos={photos} onChange={setPhotos} disabled={saving}
                  upload={f => uploadInspectionPhoto(f, orgId)} />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* CO₂ fumigation date (its own field) */}
      <div>
        <label className="text-xs text-gray-600">CO₂ fumigation date (if applicable)
          <input type="date" value={fumDate} onChange={e => setFumDate(e.target.value)}
            className="mt-1 block border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white" />
        </label>
      </div>

      {/* Certificate of Analysis — attach when available */}
      <div className="flex flex-wrap items-center gap-2">
        <label className={`text-xs rounded-lg border border-amber-300 bg-white px-2 py-1.5 cursor-pointer ${uploadingCoa || saving ? 'opacity-40 pointer-events-none' : ''}`}>
          {uploadingCoa ? 'Uploading…' : coa ? 'Replace COA' : '+ Attach COA (if available)'}
          <input type="file" accept="application/pdf,image/*" className="hidden" disabled={uploadingCoa || saving}
            onChange={e => { setCoaFile(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        {coa && (
          <span className="text-[11px] bg-white border border-amber-200 rounded px-2 py-1 flex items-center gap-1">
            📄 {coa.name || 'COA'}
            <button onClick={() => setCoa(null)} className="text-red-500" disabled={saving}>✕</button>
          </span>
        )}
      </div>

      {/* Photo evidence */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] text-gray-600">Sample / bags</span>
        <ReadingPhotoButton tag="sample" photos={photos} disabled={saving}
          onChange={setPhotos} upload={f => uploadInspectionPhoto(f, orgId)} />
      </div>
      <InspectionPhotoGallery photos={photos} disabled={saving} onChange={setPhotos} />
      {!photos.length && <p className="text-[11px] text-amber-800">At least one photo is required to record this inspection.</p>}

      {/* Optional external lab-report PDF(s) — additive evidence, stored on the lot. */}
      <div className="flex flex-wrap items-center gap-2 border-t border-amber-200 pt-2">
        <label className={`text-xs rounded-lg border border-amber-300 bg-white px-2 py-1.5 cursor-pointer ${uploadingPdf || saving ? 'opacity-40 pointer-events-none' : ''}`}>
          {uploadingPdf ? 'Uploading…' : '+ Lab report (PDF)'}
          <input type="file" accept="application/pdf" className="hidden" disabled={uploadingPdf || saving}
            onChange={e => { addLabReport(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        {labReports.map((r, i) => (
          <span key={i} className="text-[11px] bg-white border border-amber-200 rounded px-2 py-1 flex items-center gap-1">
            📄 {r.name || `report ${i + 1}`}
            <button onClick={() => setLabReports(prev => prev.filter((_, j) => j !== i))} className="text-red-500" disabled={saving}>✕</button>
          </span>
        ))}
      </div>

      {outOfSpec.length > 0 && (
        <label className="block text-xs text-amber-800">
          Reason for releasing this grain despite readings out of spec (required to release)
          <textarea value={overrideNote} onChange={ev => setOverrideNote(ev.target.value)} rows={2}
            className="mt-1 w-full border border-amber-300 rounded-lg px-3 py-2 text-sm bg-white" />
        </label>
      )}

      {err && <p className="text-[11px] text-red-600">{err}</p>}
      <div className="flex gap-2">
        <button onClick={() => onDispose('release')} disabled={saving || uploadingPdf}
          className="flex-1 bg-green-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">✓ Pass &amp; release</button>
        <button onClick={() => onDispose('reject')} disabled={saving || uploadingPdf}
          className="flex-1 bg-red-600 text-white rounded-lg py-2 text-sm font-semibold disabled:opacity-40">✕ Fail &amp; reject</button>
      </div>
    </div>
  )
}

function LabReportLinks({ reports }: { reports: LabReport[] }) {
  return (
    <div>
      <p className="mb-1 text-[11px] text-gray-500">Lab reports</p>
      <div className="flex flex-wrap gap-1">
        {reports.map((r, i) => (
          <a key={i} href={r.url} target="_blank" rel="noreferrer"
            className="text-[11px] text-blue-600 bg-blue-50 border border-blue-100 rounded px-2 py-1">📄 {r.name || `report ${i + 1}`}</a>
        ))}
      </div>
    </div>
  )
}
