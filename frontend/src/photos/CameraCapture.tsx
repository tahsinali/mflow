import { useEffect, useRef, useState } from 'react'

// Live camera capture for floor photos. Uses getUserMedia so it works on a desktop webcam AND a
// mobile rear camera (facingMode 'environment'), over HTTPS. Produces a JPEG File on the spot.
// This is the ONLY way to add a photo in MFlow — there is no file-picker fallback, so every picture
// must be taken as the work happens and an old shot from the camera roll can't be submitted. If the
// camera can't be opened (no device / permission denied / insecure context), it surfaces a message
// and no photo can be added until the camera works.
export default function CameraCapture(
  { onCapture, disabled, namePrefix = 'photo', label = '📷 Take photo' }:
  { onCapture: (f: File) => void; disabled?: boolean; namePrefix?: string; label?: string },
) {
  const [open, setOpen] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  const stop = () => {
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
  }
  useEffect(() => () => stop(), [])
  // Attach the stream once the modal (and its <video>) has mounted.
  useEffect(() => {
    if (open && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current
      videoRef.current.play().catch(() => {})
    }
  }, [open])

  const start = async () => {
    setErr(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setErr('Camera not available on this device.')
      return
    }
    try {
      streamRef.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      setOpen(true)
    } catch {
      setErr('Could not open the camera — check camera permission and try again.')
    }
  }

  const close = () => { stop(); setOpen(false) }

  const capture = () => {
    const v = videoRef.current
    if (!v || !v.videoWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    canvas.getContext('2d')?.drawImage(v, 0, 0)
    canvas.toBlob(blob => {
      if (blob) onCapture(new File([blob], `${namePrefix}-${Date.now()}.jpg`, { type: 'image/jpeg' }))
      close()
    }, 'image/jpeg', 0.9)
  }

  return (
    <>
      <button type="button" onClick={start} disabled={disabled}
        className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-1.5 text-xs font-medium text-gray-700 disabled:opacity-40">
        {label}
      </button>
      {err && <p className="text-[11px] text-red-600">{err}</p>}
      {open && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-4">
          <video ref={videoRef} playsInline muted className="max-h-[70vh] w-auto rounded-lg bg-black" />
          <div className="mt-4 flex gap-3">
            <button type="button" onClick={capture}
              className="rounded-lg bg-teal-600 px-6 py-2.5 text-sm font-semibold text-white">Capture</button>
            <button type="button" onClick={close}
              className="rounded-lg bg-white px-6 py-2.5 text-sm font-medium text-gray-700">Cancel</button>
          </div>
        </div>
      )}
    </>
  )
}
