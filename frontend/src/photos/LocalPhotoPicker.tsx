import { useEffect, useState } from 'react'
import CameraCapture from './CameraCapture'
import { MAX_PHOTOS } from './inspectionTags'

interface Props {
  files: File[]
  onChange: (next: File[]) => void
  max?: number
  disabled?: boolean
  camera?: boolean          // show the live-camera button (floor capture); defaults on
  allowFile?: boolean       // show the "choose file" picker; defaults on. OFF for compliance surfaces,
                            // where a photo must be shot on the spot (see the three compliance callers).
}

// A pre-upload photo capture control: holds File objects locally, previews them as thumbnails, and lets
// the user add several and remove any BEFORE the parent uploads them on save. This is the shape used by
// every surface that defers upload to submit — compliance logs, incident reports, PO goods receipts,
// expense/reimbursement receipts — so "add multiple + delete" behaves identically across them.
//
// Capture is live-camera + file-picker by default. COMPLIANCE surfaces pass allowFile={false} to force
// live camera only — that work is logged on the spot, so an old picture from the roll can't be passed
// off as evidence. Receipts/documents (PO, expenses, reimbursements) keep the file picker: they
// legitimately predate data entry (an expense from last week, a challan from days ago).
//
// Nothing is in Storage yet at this stage, so a removal is just dropping the File from the list; the
// bytes are only uploaded when the parent posts the record.
export default function LocalPhotoPicker(
  { files, onChange, max = MAX_PHOTOS, disabled, camera = true, allowFile = true }: Props,
) {
  // Blob preview URLs, rebuilt whenever the list changes and revoked on cleanup so we don't leak a
  // URL per render.
  const [previews, setPreviews] = useState<string[]>([])
  useEffect(() => {
    const urls = files.map(f => URL.createObjectURL(f))
    setPreviews(urls)
    return () => urls.forEach(u => URL.revokeObjectURL(u))
  }, [files])

  const full = files.length >= max
  const add = (incoming: File[]) => {
    if (!incoming.length) return
    onChange([...files, ...incoming].slice(0, max))
  }
  const removeAt = (i: number) => onChange(files.filter((_, idx) => idx !== i))

  return (
    <div>
      <div className="flex items-center gap-2 flex-wrap">
        {camera && <CameraCapture onCapture={f => add([f])} disabled={disabled || full} />}
        {allowFile && (
          <label className={`flex items-center justify-center gap-1.5 border border-dashed border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-600 ${disabled || full ? 'opacity-40' : 'cursor-pointer hover:bg-gray-50'}`}>
            🖼 Choose file
            {/* No `capture` attribute: it would force a single fresh camera shot and suppress multi-select.
                Without it the OS picker still offers the camera AND lets you pick several from the roll. */}
            <input type="file" accept="image/*" multiple hidden disabled={disabled || full}
              onChange={e => { add(Array.from(e.target.files ?? [])); e.target.value = '' }} />
          </label>
        )}
        {full && <span className="text-[11px] text-gray-400">Up to {max} photos</span>}
      </div>
      {files.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {files.map((f, i) => (
            <span key={`${f.name}-${i}`} className="relative">
              <img src={previews[i]} alt={f.name} loading="lazy"
                className="h-16 w-16 rounded-lg object-cover border border-gray-200" />
              {!disabled && (
                <button type="button" aria-label="Remove photo" onClick={() => removeAt(i)}
                  className="absolute -right-1.5 -top-1.5 size-5 rounded-full bg-gray-700 text-[11px] leading-none text-white">×</button>
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
