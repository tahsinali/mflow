import { uploadPhoto } from './uploadPhoto'

// Grain-inspection evidence photos, each tagged with the reading it backs. Mirrors
// backend/src/services/photos.ts — keep the tag vocabulary in step with it.
export const INSPECTION_PHOTO_TAG_LABELS: Record<string, string> = {
  moisture: 'Moisture', foreignMatter: 'Foreign matter', broken: 'Broken/damaged',
  liveInsects: 'Live insects', weevilled: 'Weevilled', admixture: 'Admixture',
  discoloured: 'Discoloured', bulkDensity: 'Bulk density', odour: 'Odour',
  sensory: 'Sensory', sample: 'Sample', other: 'Other',
}
export const MAX_INSPECTION_PHOTOS = 12

export interface InspectionPhoto { url: string; tag: string }

export const tagLabel = (tag: string) => INSPECTION_PHOTO_TAG_LABELS[tag] ?? 'Other'

export const uploadInspectionPhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'inspections')
