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
// One cap for every photo/document upload surface in the app — grain inspection, raw-material QC,
// compliance logs, incidents, PO goods receipts, lab reports. Kept in step with the backend's
// MAX_PHOTOS in services/photos.ts.
export const MAX_PHOTOS = 5
export const MAX_INSPECTION_PHOTOS = MAX_PHOTOS

export interface InspectionPhoto { url: string; tag: string }

export const tagLabel = (tag: string) => INSPECTION_PHOTO_TAG_LABELS[tag] ?? 'Other'

export const uploadInspectionPhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'inspections')
