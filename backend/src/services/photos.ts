// Shared photo handling. Every photo in MFlow is uploaded client-side to Firebase Storage and only
// the resulting download URL reaches us, so the server's job is to refuse anything that isn't a
// plausible https URL (no data:, no javascript:, no unbounded strings) and to cap the count.
//
// Storage-side access control is enforced by storage.rules (per-prefix, gated on the orgId claim) —
// this is the second line of defence on what we persist and later render into trace reports.
const MAX_URL_LEN = 1000

// Photo URLs must point at OUR Firebase Storage bucket. This is not cosmetic: the trace PDF renderer
// fetches these URLs server-side (see tracePhotos.ts), so an unconstrained https URL would let any
// authenticated user turn the API into a request proxy — SSRF against anything Cloud Run can reach.
// The allowlist is enforced on WRITE (here) so a hostile URL never reaches Mongo, and again on read
// before fetching, so rows persisted before this rule existed can't be used either.
const ALLOWED_PHOTO_HOSTS = new Set([
  'firebasestorage.googleapis.com',   // getDownloadURL()'s host
  'storage.googleapis.com',           // bucket-direct form
])
const isAllowedHost = (h: string) => ALLOWED_PHOTO_HOSTS.has(h) || h.endsWith('.firebasestorage.app')

/** True only for an https URL on our storage hosts, with no embedded credentials or explicit port. */
export function isSafePhotoUrl(raw: unknown): boolean {
  const s = String(raw ?? '').trim()
  if (!s || s.length > MAX_URL_LEN) return false
  let u: URL
  try { u = new URL(s) } catch { return false }
  if (u.protocol !== 'https:') return false
  if (u.username || u.password) return false   // https://evil@internal-host/ style confusion
  if (u.port) return false                     // 443 only, no host:port pivoting
  return isAllowedHost(u.hostname.toLowerCase())
}

// ── Lab-report attachments ──────────────────────────────────────────────────────────────────────
// A released/rejected lot can carry external lab-report PDFs (uploaded client-side to Firebase Storage,
// same host allowlist as photos — isSafePhotoUrl is content-agnostic). Kept deliberately lightweight:
// just the file URL + a display name. The full lab-report registry (lab, validity, product coverage)
// is the separate ExternalLabTest flow; this is the quick "attach the report to this lot" case.
export const MAX_LAB_REPORTS = 5
export interface LabReport { url: string; name?: string }

export function parseLabReports(raw: unknown): LabReport[] {
  const arr = Array.isArray(raw) ? raw : raw != null ? [raw] : []
  const out: LabReport[] = []
  for (const item of arr) {
    const url = String((typeof item === 'object' && item !== null ? (item as any).url : item) ?? '').trim()
    if (!isSafePhotoUrl(url)) continue
    const name = typeof item === 'object' && item !== null ? String((item as any).name ?? '').trim().slice(0, 200) : ''
    out.push(name ? { url, name } : { url })
    if (out.length >= MAX_LAB_REPORTS) break
  }
  return out
}

export function parsePhotoUrls(raw: unknown, max: number): string[] {
  const arr = Array.isArray(raw) ? raw : raw != null ? [raw] : []
  return arr
    .map((u: unknown) => String(u ?? '').trim())
    .filter(isSafePhotoUrl)
    .slice(0, max)
}

// ── Grain-inspection evidence photos ──────────────────────────────────────────────────────────────
// Each photo is TAGGED with the reading it evidences, so an auditor can see which picture backs which
// number rather than a loose pile of images. Tags are a closed vocabulary — an unknown tag falls back
// to 'other' rather than being rejected, so a client that adds a reading can't 400 the whole submit.

export const INSPECTION_PHOTO_TAGS = [
  'moisture', 'foreignMatter', 'broken', 'damaged', 'liveInsects', 'deadInsects', 'weevilled',
  'admixture', 'discoloured', 'chalky', 'immature', 'sizeUniformity', 'bulkDensity', 'gluten',
  'odour', 'visual', 'fumigation', 'sensory', 'sample', 'other',
] as const
export type InspectionPhotoTag = typeof INSPECTION_PHOTO_TAGS[number]

export const INSPECTION_PHOTO_TAG_LABELS: Record<string, string> = {
  moisture: 'Moisture', foreignMatter: 'Foreign matter', broken: 'Broken grains',
  damaged: 'Damaged grains', liveInsects: 'Live insects', deadInsects: 'Dead insects',
  weevilled: 'Weevilled', admixture: 'Foreign edible grains', discoloured: 'Mouldy/discoloured',
  chalky: 'Chalky/black tip', immature: 'Immature/shrivelled', sizeUniformity: 'Size uniformity',
  bulkDensity: 'Bulk density', gluten: 'Gluten/protein', odour: 'Odour', visual: 'Visual',
  fumigation: 'Fumigation/COA', sensory: 'Sensory', sample: 'Sample', other: 'Other',
}

// One cap for every photo/document upload surface (inspection, QC, compliance, incidents, PO
// receipts, lab reports). Kept in step with the frontend's MAX_PHOTOS in photos/inspectionTags.ts.
export const MAX_PHOTOS = 5
export const MAX_INSPECTION_PHOTOS = MAX_PHOTOS
// dateUnverified: set by the client on a file-picked photo whose EXIF carried no readable capture
// date (see frontend photos/captureDate.ts). Advisory only — persisted so the trace can surface that
// the "taken today" claim couldn't be confirmed. The 24h recency check itself is client-side (the
// bytes never reach us — they go straight to Firebase Storage).
export interface InspectionPhoto { url: string; tag: InspectionPhotoTag; dateUnverified?: boolean }

const TAGS = new Set<string>(INSPECTION_PHOTO_TAGS)

/**
 * Parse tagged inspection photos. Accepts the tagged shape `[{url, tag}]` and also a bare
 * `['https://…']` list (older clients / the generic uploader), which lands under 'other'.
 */
export function parseInspectionPhotos(raw: unknown): InspectionPhoto[] {
  const arr = Array.isArray(raw) ? raw : raw != null ? [raw] : []
  const out: InspectionPhoto[] = []
  for (const item of arr) {
    const url = String((typeof item === 'object' && item !== null ? (item as any).url : item) ?? '').trim()
    if (!isSafePhotoUrl(url)) continue
    const rawTag = typeof item === 'object' && item !== null ? String((item as any).tag ?? '') : ''
    const dateUnverified = typeof item === 'object' && item !== null && (item as any).dateUnverified === true
    out.push({ url, tag: (TAGS.has(rawTag) ? rawTag : 'other') as InspectionPhotoTag, ...(dateUnverified ? { dateUnverified: true } : {}) })
    if (out.length >= MAX_INSPECTION_PHOTOS) break
  }
  return out
}
