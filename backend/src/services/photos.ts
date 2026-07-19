// Shared photo handling. Every photo in MFlow is uploaded client-side to Firebase Storage and only
// the resulting download URL reaches us, so the server's job is to refuse anything that isn't a
// plausible https URL (no data:, no javascript:, no unbounded strings) and to cap the count.
//
// Storage-side access control is enforced by storage.rules (per-prefix, gated on the orgId claim) —
// this is the second line of defence on what we persist and later render into trace reports.
const PHOTO_URL_RE = /^https:\/\/.+/i
const MAX_URL_LEN = 1000

export function parsePhotoUrls(raw: unknown, max: number): string[] {
  const arr = Array.isArray(raw) ? raw : raw != null ? [raw] : []
  return arr
    .map((u: unknown) => String(u ?? '').trim())
    .filter(u => u.length > 0 && u.length <= MAX_URL_LEN && PHOTO_URL_RE.test(u))
    .slice(0, max)
}

// ── Grain-inspection evidence photos ──────────────────────────────────────────────────────────────
// Each photo is TAGGED with the reading it evidences, so an auditor can see which picture backs which
// number rather than a loose pile of images. Tags are a closed vocabulary — an unknown tag falls back
// to 'other' rather than being rejected, so a client that adds a reading can't 400 the whole submit.

export const INSPECTION_PHOTO_TAGS = [
  'moisture', 'foreignMatter', 'broken', 'liveInsects', 'weevilled', 'admixture',
  'discoloured', 'bulkDensity', 'odour', 'sensory', 'sample', 'other',
] as const
export type InspectionPhotoTag = typeof INSPECTION_PHOTO_TAGS[number]

export const INSPECTION_PHOTO_TAG_LABELS: Record<string, string> = {
  moisture: 'Moisture', foreignMatter: 'Foreign matter', broken: 'Broken/damaged',
  liveInsects: 'Live insects', weevilled: 'Weevilled', admixture: 'Admixture',
  discoloured: 'Discoloured', bulkDensity: 'Bulk density', odour: 'Odour',
  sensory: 'Sensory', sample: 'Sample', other: 'Other',
}

export const MAX_INSPECTION_PHOTOS = 12
export interface InspectionPhoto { url: string; tag: InspectionPhotoTag }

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
    if (!url || url.length > MAX_URL_LEN || !PHOTO_URL_RE.test(url)) continue
    const rawTag = typeof item === 'object' && item !== null ? String((item as any).tag ?? '') : ''
    out.push({ url, tag: (TAGS.has(rawTag) ? rawTag : 'other') as InspectionPhotoTag })
    if (out.length >= MAX_INSPECTION_PHOTOS) break
  }
  return out
}
