import { useState } from 'react'
import { disposeQuarantine, type GrainLot, type LabReport } from './api'
import { ReadingPhotoButton, InspectionPhotoGallery } from '../photos/InspectionPhotos'
import { uploadInspectionPhoto, type InspectionPhoto } from '../photos/inspectionTags'
import { uploadPhoto } from '../photos/uploadPhoto'

// Per-lot incoming-goods inspection, shared by the Raw Materials Stock page and the Quality
// inspection queue so the two never drift. Renders the amber inspection form for a quarantined lot,
// or a read-only evidence view once the lot has been disposed. Self-contained: it owns its own draft
// state and calls back to reload on success.
export function LotInspection({ lot, orgId, onDone }: { lot: GrainLot; orgId: string; onDone: () => void }) {
  const [moisture, setMoisture] = useState('')
  const [foreignMatter, setForeignMatter] = useState('')
  const [photos, setPhotos] = useState<InspectionPhoto[]>([])
  const [labReports, setLabReports] = useState<LabReport[]>([])
  const [saving, setSaving] = useState(false)
  const [uploadingPdf, setUploadingPdf] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const onDispose = async (d: 'release' | 'reject') => {
    setErr(null)
    // A release (pass) must record the moisture reading — HACCP evidence before stock goes available.
    if (d === 'release' && moisture === '') { setErr('Record the moisture reading before releasing this lot.'); return }
    // Photo evidence is mandatory on both outcomes (matches the route guard) — say so before the round-trip.
    if (!photos.length) { setErr('Take at least one photo of the lot before recording this inspection.'); return }
    setSaving(true)
    try {
      await disposeQuarantine(lot._id, d, {
        moisture: moisture === '' ? undefined : Number(moisture),
        foreignMatter: foreignMatter === '' ? undefined : Number(foreignMatter),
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
            <InspectionPhotoGallery photos={lot.qc!.photos!.map(p => ({ url: p.url, tag: p.tag ?? 'other' }))} disabled />
          </div>
        )}
        {hasReports && <LabReportLinks reports={lot.labReports!} />}
      </div>
    )
  }

  // ── Active inspection form for a quarantined lot ────────────────────────────────────────────────
  return (
    <div className="mt-2 bg-amber-50 border border-amber-200 rounded-lg p-2.5 space-y-2">
      <p className="text-[11px] font-medium text-amber-800">Incoming-goods inspection — record the reading before releasing into stock.</p>
      <div className="flex flex-wrap items-center gap-2">
        <input type="number" min={0} step="0.1" value={moisture} onChange={e => setMoisture(e.target.value)}
          placeholder="Moisture %" className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white" />
        <ReadingPhotoButton tag="moisture" photos={photos} disabled={saving}
          onChange={setPhotos} upload={f => uploadInspectionPhoto(f, orgId)} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input type="number" min={0} step="0.1" value={foreignMatter} onChange={e => setForeignMatter(e.target.value)}
          placeholder="Foreign %" className="w-28 border border-gray-200 rounded-lg px-2 py-1.5 text-sm bg-white" />
        <ReadingPhotoButton tag="foreignMatter" photos={photos} disabled={saving}
          onChange={setPhotos} upload={f => uploadInspectionPhoto(f, orgId)} />
      </div>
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
