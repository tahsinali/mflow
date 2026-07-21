import { ref, deleteObject } from 'firebase/storage'
import { storage } from '../firebase'

// Best-effort removal of a previously-uploaded photo/document from Firebase Storage.
// `ref(storage, downloadUrl)` resolves the stored object straight from its https download URL, and
// deleteObject removes the bytes. storage.rules gate delete (folded into `allow write`) on a matching
// orgId claim, so any user in the org — not just the uploader — can drop it (e.g. a verifier).
//
// Deliberately tolerant: if the object is already gone, the caller lacks permission, or the network
// blips, we swallow it. A record that no longer references the photo is the source of truth; a leaked
// storage object is a lesser evil than a delete that throws and leaves the URL stuck on the record.
export async function deletePhoto(url: string): Promise<void> {
  if (!url) return
  try {
    await deleteObject(ref(storage, url))
  } catch {
    /* best effort — see note above */
  }
}
