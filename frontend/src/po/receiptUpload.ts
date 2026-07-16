import { ref, uploadBytes, getDownloadURL } from 'firebase/storage'
import { storage, auth } from '../firebase'

// Upload a goods-receipt photo (challan / delivery note captured on the floor) to Firebase Storage
// under receipts/{orgId}/{uid}/{ts}-{name} and return the download URL. The backend stores only the
// URL string on the PO's receipts[]. Mirrors compliance/photoUpload.ts (same storage-rule shape).
export async function uploadReceiptPhoto(file: File, orgId: string): Promise<string> {
  const uid = auth.currentUser?.uid ?? 'anon'
  const safeName = file.name.replace(/[^\w.\-]/g, '_').slice(-60)
  const key = `receipts/${orgId}/${uid}/${Date.now()}-${safeName}`
  const snap = await uploadBytes(ref(storage, key), file, { contentType: file.type || 'image/jpeg' })
  return getDownloadURL(snap.ref)
}
