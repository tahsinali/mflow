import { randomUUID } from 'crypto'
import { getApps, initializeApp } from 'firebase-admin/app'
import { getStorage } from 'firebase-admin/storage'
import GrnDocument from '../models/GrnDocument'
import GrnReceipt from '../models/GrnReceipt'
import GrnParseCache from '../models/GrnParseCache'

// GRN source files (the client's PDF / Excel) live in Firebase Storage under grn/{orgId}/… and are kept for
// GRN_FILE_DAYS only. The parsed lines on the GRN records are permanent; only the file goes. Uploads are written
// client-side (photos/uploadPhoto.ts); inbound-email GRNs are written here, server-side, by the Admin SDK.
export const GRN_FILE_DAYS = 30

if (!getApps().length) initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID, databaseURL: process.env.FIREBASE_DATABASE_URL })

const bucketName = () => process.env.FIREBASE_STORAGE_BUCKET || `${process.env.FIREBASE_PROJECT_ID}.firebasestorage.app`
const bucket = () => getStorage().bucket(bucketName())

const contentTypeFor = (name: string) => {
  const n = name.toLowerCase()
  if (n.endsWith('.pdf')) return 'application/pdf'
  if (n.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (n.endsWith('.xls')) return 'application/vnd.ms-excel'
  return 'application/octet-stream'
}

// Same URL shape getDownloadURL() gives the client, so the stored fileUrl is indistinguishable from an upload's
// (and passes the grn/{orgId}/ prefix check in routes/grn.ts).
const downloadUrl = (key: string, token: string) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucketName()}/o/${encodeURIComponent(key)}?alt=media&token=${token}`

/** Archive an inbound-email GRN attachment → its download URL, or null on failure (never sinks the GRN).
 *  `receivedAt` is when the GRN came in; the 30-day clock runs from it, not from when the file was written
 *  (a backfilled file must not get a fresh 30 days). */
export async function saveGrnFile(orgId: string, file: { filename: string; base64: string }, receivedAt = new Date()): Promise<string | null> {
  try {
    const safe = (file.filename || 'grn').replace(/[^\w.\-]/g, '_').slice(-60)
    const key = `grn/${orgId}/inbound-email/${Date.now()}-${safe}`
    const token = randomUUID()
    await bucket().file(key).save(Buffer.from(file.base64, 'base64'), {
      contentType: contentTypeFor(safe),
      metadata: { metadata: { firebaseStorageDownloadTokens: token, grnReceivedAt: receivedAt.toISOString() } },
    })
    return downloadUrl(key, token)
  } catch (e) {
    console.error('[grn-file] save failed', { orgId }, e)
    return null
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Pure: is this stored file past the retention window? Age runs from grnReceivedAt when set, else timeCreated. */
export function grnFileExpired(meta: { timeCreated?: string; metadata?: Record<string, unknown> | null }, now: Date): boolean {
  const from = (meta.metadata?.grnReceivedAt as string | undefined) ?? meta.timeCreated
  const t = from ? new Date(from).getTime() : NaN
  return Number.isFinite(t) && now.getTime() - t > GRN_FILE_DAYS * 86_400_000
}

/** Delete GRN files older than GRN_FILE_DAYS (every org) and clear the links to them, marking fileRemovedAt so
 *  screens say "file removed after 30 days" instead of offering to attach one. DB first, then the object: a
 *  failed delete is retried on the next sweep, and no screen is ever left linking to a deleted file. */
type StoredFile = { name: string; metadata: any; delete: (o: { ignoreNotFound: boolean }) => Promise<unknown> }
const listGrnFiles = async (): Promise<StoredFile[]> => (await bucket().getFiles({ prefix: 'grn/' }))[0]

export async function sweepOldGrnFiles(now = new Date(), list: () => Promise<StoredFile[]> = listGrnFiles): Promise<number> {
  const files = await list()
  let removed = 0
  for (const f of files) {
    if (!grnFileExpired(f.metadata, now)) continue
    const ref = new RegExp(`/o/${escapeRe(encodeURIComponent(f.name))}(\\?|$)`)
    await Promise.all([
      GrnDocument.updateMany({ fileUrl: ref }, { $set: { fileUrl: null, fileRemovedAt: now } }),
      GrnReceipt.updateMany({ 'grns.fileUrl': ref },
        { $set: { 'grns.$[g].fileUrl': null, 'grns.$[g].fileRemovedAt': now } }, { arrayFilters: [{ 'g.fileUrl': ref }] }),
      GrnParseCache.updateMany({ fileUrl: ref }, { $set: { fileUrl: null } }),
    ])
    await f.delete({ ignoreNotFound: true })
    removed++
  }
  if (removed) console.log(`[grn-file] removed ${removed} GRN file(s) older than ${GRN_FILE_DAYS} days`)
  return removed
}
