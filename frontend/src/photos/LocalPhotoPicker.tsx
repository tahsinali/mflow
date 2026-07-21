import { useEffect, useState } from 'react'
import { Camera } from 'lucide-react'
import CameraCapture from './CameraCapture'
import { MAX_PHOTOS } from './inspectionTags'

interface Props {
  files: File[]
  onChange: (next: File[]) => void
  max?: number
  disabled?: boolean
  camera?: boolean          // show the live-camera button (floor capture); defaults on
  label?: string
}

// A pre-upload photo picker: holds File objects locally, previews them as thumbnails, and lets the
// user attach several and remove any BEFORE the parent uploads them on save. This is the shape used by
// every surface that defers upload to submit — compliance logs, incident reports, PO goods receipts —
// so "add multiple + delete" behaves identically across them.
//
// Nothing is in Storage yet at this stage, so a removal is just dropping the File from the list; the
// bytes are only uploaded when the parent posts the record.
export default function LocalPhotoPicker(
  { files, onChange, max = MAX_PHOTOS, disabled, camera = true, label = 'Take / attach photo' }: Props,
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
        <label className={`flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg px-3 py-2 text-sm text-gray-600 ${disabled || full ? 'opacity-40' : 'cursor-pointer hover:bg-gray-50'}`}>
          <Camera className="w-4 h-4" /> {label}
          {/* No `capture` attribute: it forces a single fresh camera shot and suppresses multi-select.
              Without it the OS picker still offers the camera, AND lets you pick several from the roll. */}
          <input type="file" accept="image/*" multiple hidden disabled={disabled || full}
            onChange={e => { add(Array.from(e.target.files ?? [])); e.target.value = '' }} />
        </label>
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
