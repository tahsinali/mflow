import { ref, uploadBytes, getDownloadURL } from 'firebase/storage'
import { storage, auth } from '../firebase'

// Generic Firebase Storage photo upload: {prefix}/{orgId}/{uid}/{ts}-{name} → download URL. The
// backend only ever stores the URL string. Every prefix used here must have a matching rule block in
// storage.rules (they're per-prefix and default-deny), and each is gated on the caller's orgId claim.
//
// Supersedes the near-identical po/receiptUpload.ts and compliance/photoUpload.ts, which now delegate
// here so there's one place where the storage-key convention lives.
export async function uploadPhoto(file: File, orgId: string, prefix: string): Promise<string> {
  const uid = auth.currentUser?.uid ?? 'anon'
  const safeName = file.name.replace(/[^\w.\-]/g, '_').slice(-60)
  const key = `${prefix}/${orgId}/${uid}/${Date.now()}-${safeName}`
  const snap = await uploadBytes(ref(storage, key), file, { contentType: file.type || 'image/jpeg' })
  return getDownloadURL(snap.ref)
}

/** Grain-inspection evidence photos (moisture meter reading, foreign matter, infestation, sample). */
export const uploadInspectionPhoto = (file: File, orgId: string) => uploadPhoto(file, orgId, 'inspections')

/** Client GRN PDF archived under grn/{orgId}/… — returns the download URL stored on the GrnReceipt. */
export const uploadGrnPdf = (file: File, orgId: string) => uploadPhoto(file, orgId, 'grn')

/** Bank statement file (PDF/CSV) archived under bank-statements/{orgId}/… — returns the download URL. */
export const uploadBankStatementFile = (file: File, orgId: string) => uploadPhoto(file, orgId, 'bank-statements')
