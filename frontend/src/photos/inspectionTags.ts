import { uploadPhoto } from './uploadPhoto'

// Grain-inspection evidence photos, each tagged with the reading it backs. Mirrors
// backend/src/services/photos.ts — keep the tag vocabulary in step with it.
export const INSPECTION_PHOTO_TAG_LABELS: Record<string, string> = {
  moisture: 'Moisture', foreignMatter: 'Foreign matter', broken: 'Broken grains',
  damaged: 'Damaged grains', liveInsects: 'Live insects', deadInsects: 'Dead insects',
  weevilled: 'Weevilled', admixture: 'Foreign edible grains', discoloured: 'Mouldy/discoloured',
  chalky: 'Chalky/black tip', immature: 'Immature/shrivelled', sizeUniformity: 'Size uniformity',
  bulkDensity: 'Bulk density', gluten: 'Gluten/protein', odour: 'Odour', visual: 'Visual',
  fumigation: 'Fumigation/COA', sensory: 'Sensory', sample: 'Sample', other: 'Other',
}
// One cap for every single-list photo/document upload surface in the app — raw-material QC,
// compliance logs, incidents, PO goods receipts, lab reports. Kept in step with the backend's
// MAX_PHOTOS in services/photos.ts.
export const MAX_PHOTOS = 5
// Grain inspection caps photos PER READING (per tag), not across the whole inspection — a reviewer
// can back each number (moisture, foreign matter, size, …) with up to this many shots. Mirrors the
// backend's MAX_INSPECTION_PHOTOS_PER_READING in services/photos.ts.
export const MAX_INSPECTION_PHOTOS_PER_READING = 5

// dateUnverified is set on a file-picked photo whose EXIF carried no readable capture date, so the
// review gallery / trace can show that its "taken today" claim couldn't be confirmed. Absent on
// live-camera shots and on file uploads with a valid in-window date.
export interface InspectionPhoto { url: string; tag: string; dateUnverified?: boolean }

export const tagLabel = (tag: string) => INSPECTION_PHOTO_TAG_LABELS[tag] ?? 'Other'

export const uploadInspectionPhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'inspections')
