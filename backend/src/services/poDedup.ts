import crypto from 'crypto'

// Stable hash of an uploaded PO file (base64) — catches identical re-uploads before any parsing.
export function pdfHash(base64: string): string {
  return crypto.createHash('sha256').update(base64).digest('hex')
}

export type DedupAction = 'create' | 'use_existing' | 'block'

// Decide what to do when a matching draft already exists (by file hash or PO number). Only consulted
// on NON-forced uploads — a forced re-ingest is handled in the route as an overwrite (erase the old
// PO's jobs + replace the draft), so it never relies on this 'create' branch.
//  - none, or force override          → create (the forced path overwrites in the route instead)
//  - existing still in review          → reuse it (don't make a second)
//  - existing already created jobs     → block (so the UI can warn before an overwrite)
export function dedupAction(existingStatus: string | null, force: boolean): DedupAction {
  if (!existingStatus || force) return 'create'
  if (existingStatus === 'created') return 'block'
  return 'use_existing'
}
