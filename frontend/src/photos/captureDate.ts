// Quality photos may be taken at a remote site and entered later from a desktop, so file-upload is
// allowed (see InspectionPhotos). To keep an old picture from being passed off as today's work, a
// file-picked photo's EXIF capture time is checked against a rolling 24-hour window before it's
// accepted. Live-camera shots skip this — they're taken on the spot, so they're fresh by definition.
//
// This is a CLIENT-SIDE guardrail: the bytes never reach our server (they go straight to Firebase
// Storage), so a determined technical user could bypass it. It stops the honest-mistake and casual
// cases, not a forger.

const WINDOW_MS = 24 * 60 * 60 * 1000
// Tolerate a little clock skew between the capturing phone and the uploading machine so a photo taken
// minutes ago isn't rejected as "from the future".
const FUTURE_SKEW_MS = 15 * 60 * 1000

export type CaptureCheck =
  | { ok: true; verified: true }              // a capture date was read and it's within the window
  | { ok: true; verified: false }             // no readable capture date — allowed, but flagged
  | { ok: false; reason: string }             // a capture date was read and it's out of the window

/** Read a file's EXIF capture time and judge it against the rolling 24h window. */
export async function checkCaptureRecency(file: File): Promise<CaptureCheck> {
  let captured: Date | null = null
  try {
    // Lazy-loaded: the EXIF parser (~75 KB) is only pulled in the first time a file is picked, so it
    // stays out of the main bundle for everyone using live camera.
    const { default: exifr } = await import('exifr')
    // DateTimeOriginal is when the shutter fired; CreateDate (DateTimeDigitized) is the fallback for
    // files that only carry that. ModifyDate is deliberately ignored — editing rewrites it.
    const meta = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate'])
    const d = meta?.DateTimeOriginal ?? meta?.CreateDate
    if (d instanceof Date && !isNaN(d.getTime())) captured = d
  } catch {
    // Unreadable / unsupported / no EXIF block — treat as "no date", not an error.
  }
  if (!captured) return { ok: true, verified: false }
  const elapsed = Date.now() - captured.getTime()
  if (elapsed > WINDOW_MS) return { ok: false, reason: 'taken more than 24 hours ago' }
  if (elapsed < -FUTURE_SKEW_MS) return { ok: false, reason: 'a future capture date' }
  return { ok: true, verified: true }
}
