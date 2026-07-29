import { useState } from 'react'
import CameraCapture from './CameraCapture'
import { deletePhoto } from './deletePhoto'
import { checkCaptureRecency } from './captureDate'
import { tagLabel, MAX_INSPECTION_PHOTOS_PER_READING, type InspectionPhoto } from './inspectionTags'

// Tagged photo evidence for grain inspections. Each reading gets its own compact capture control
// (ReadingPhotoButton) so the picture is bound to the number it backs; everything captured is then
// shown grouped by reading in InspectionPhotoGallery.
//
// Uploads happen as each photo is taken — a floor worker fills the rest of the form while the bytes
// go up — so the parent only ever holds settled Storage URLs and submit stays instant.

interface CaptureProps {
  tag: string
  photos: InspectionPhoto[]
  onChange: (next: InspectionPhoto[]) => void
  upload: (file: File) => Promise<string>
  disabled?: boolean
}

/** Compact camera + file-upload control for one reading. Shows a count once photos exist. File
 *  uploads (taken elsewhere, entered later) are date-checked; live-camera shots are fresh by design. */
export function ReadingPhotoButton({ tag, photos, onChange, upload, disabled }: CaptureProps) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const mine = photos.filter(p => p.tag === tag)
  // The cap is per reading, so this control only fills when THIS tag hits the limit — other readings
  // keep their own quota (a whole inspection can hold far more than one reading's worth of photos).
  const full = mine.length >= MAX_INSPECTION_PHOTOS_PER_READING

  // `checkDate` is set for file-picked photos (taken elsewhere, could be old) and skipped for live
  // camera shots (fresh by definition). A file older than the 24h window is rejected; one with no
  // readable capture date is accepted but flagged (dateUnverified) so review can see it wasn't proven.
  const add = async (files: File[], checkDate = false) => {
    if (full) return
    setBusy(true)
    setErr(null)
    try {
      const added: InspectionPhoto[] = []
      let rejected: string | null = null
      // Serial, not Promise.all: floor uploads run on flaky mobile data and one failure shouldn't
      // discard the photos that already landed.
      for (const f of files.slice(0, MAX_INSPECTION_PHOTOS_PER_READING - mine.length)) {
        let dateUnverified = false
        if (checkDate) {
          const chk = await checkCaptureRecency(f)
          if (!chk.ok) { rejected = chk.reason; continue }
          dateUnverified = !chk.verified
        }
        added.push({ url: await upload(f), tag, ...(dateUnverified ? { dateUnverified: true } : {}) })
      }
      if (added.length) onChange([...photos, ...added])
      if (rejected) setErr(`Photo not accepted — ${rejected}. Use one from the last 24 hours.`)
    } catch {
      setErr('Upload failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-1">
      <CameraCapture onCapture={f => void add([f])} disabled={disabled || busy || full}
        namePrefix={`insp-${tag}`} label={busy ? '⏳' : '📷'} />
      <label className={`rounded-lg border border-gray-200 bg-gray-50 px-2 py-1.5 text-[11px] text-gray-600 ${disabled || busy || full ? 'opacity-40' : 'cursor-pointer'}`}>
        File
        <input type="file" accept="image/*" multiple hidden disabled={disabled || busy || full}
          onChange={ev => { void add(Array.from(ev.target.files ?? []), true); ev.target.value = '' }} />
      </label>
      {mine.length > 0 && <span className="text-[11px] font-medium text-green-700">{mine.length} ✓</span>}
      {err && <span className="text-[11px] text-red-600">{err}</span>}
    </span>
  )
}

/** All captured photos, grouped by the reading they evidence. */
export function InspectionPhotoGallery(
  { photos, onChange, disabled }:
  { photos: InspectionPhoto[]; onChange?: (next: InspectionPhoto[]) => void; disabled?: boolean },
) {
  if (!photos.length) return null
  const groups = photos.reduce<Record<string, InspectionPhoto[]>>((acc, p) => {
    ;(acc[p.tag] ??= []).push(p)
    return acc
  }, {})
  return (
    <div className="space-y-1.5">
      {Object.entries(groups).map(([tag, list]) => (
        <div key={tag} className="flex items-center gap-2">
          <span className="w-24 shrink-0 text-[11px] text-gray-500">{tagLabel(tag)}</span>
          <div className="flex flex-wrap gap-1.5">
            {list.map(p => (
              <span key={p.url} className="relative">
                <a href={p.url} target="_blank" rel="noreferrer">
                  <img src={p.url} alt={tagLabel(tag)} loading="lazy"
                    className={`size-22 rounded-lg border object-cover ${p.dateUnverified ? 'border-amber-400' : 'border-gray-200'}`}
                    onError={ev => { (ev.currentTarget as HTMLImageElement).style.display = 'none' }} />
                </a>
                {p.dateUnverified && (
                  <span title="Capture date could not be verified from the file"
                    className="absolute bottom-0.5 left-0.5 rounded bg-amber-500 px-1 text-[9px] font-medium leading-tight text-white">⚠ date?</span>
                )}
                {onChange && !disabled && (
                  <button type="button" aria-label={`Remove ${tagLabel(tag)} photo`}
                    // These photos upload as they're captured, so a removal must also drop the bytes
                    // from Storage — not just the URL from the form. Fire-and-forget: the form updates
                    // immediately; a failed delete leaves an orphan, never a stuck reference.
                    onClick={() => { void deletePhoto(p.url); onChange(photos.filter(x => x.url !== p.url)) }}
                    className="absolute -right-1.5 -top-1.5 size-5 rounded-full bg-gray-700 text-[11px] leading-none text-white">×</button>
                )}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
