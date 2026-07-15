import { ref, uploadBytes, getDownloadURL } from 'firebase/storage'
import { storage, auth } from '../firebase'

// Upload a captured photo to Firebase Storage under compliance/{orgId}/{uid}/{ts}-{name} and return
// the public download URL. The backend stores only the URL string on the ComplianceLog. Kept small
// and dependency-free so the record forms can call it for each selected file.
export async function uploadCompliancePhoto(file: File, orgId: string): Promise<string> {
  const uid = auth.currentUser?.uid ?? 'anon'
  const safeName = file.name.replace(/[^\w.\-]/g, '_').slice(-60)
  // Date.now for a unique key is fine here (client-side, not a workflow script).
  const key = `compliance/${orgId}/${uid}/${Date.now()}-${safeName}`
  const snap = await uploadBytes(ref(storage, key), file, { contentType: file.type || 'image/jpeg' })
  return getDownloadURL(snap.ref)
}
