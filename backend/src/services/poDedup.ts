import crypto from 'crypto'

// Stable hash of an uploaded PO file (base64) — catches identical re-uploads before any parsing.
export function pdfHash(base64: string): string {
  return crypto.createHash('sha256').update(base64).digest('hex')
}

export type DedupAction = 'create' | 'use_existing' | 'block'

// Decide what to do when a matching draft already exists (by file hash or PO number):
//  - none, or force override          → create a fresh draft
//  - existing still in review          → reuse it (don't make a second)
//  - existing already created jobs     → block (would duplicate production)
export function dedupAction(existingStatus: string | null, force: boolean): DedupAction {
  if (!existingStatus || force) return 'create'
  if (existingStatus === 'created') return 'block'
  return 'use_existing'
}
