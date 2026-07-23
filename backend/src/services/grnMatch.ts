import GrnReceipt from '../models/GrnReceipt'
import { buildDispatchHistory } from './dispatchHistory'
import type { ParsedGrn } from './grnParse'

export interface GrnCandidate { poNumber: string; clientGstin: string; clientName: string | null }
export interface GrnResolution {
  fileHash: string
  fileUrl?: string
  parsedPoNumber: string | null
  parsedClient: { name: string | null; gstin: string | null }
  resolution: 'matched' | 'no_po' | 'ambiguous' | 'duplicate'
  matchedPo?: GrnCandidate
  candidatePos?: GrnCandidate[]
}

// Resolve a parsed GRN to exactly one PO, or say why it can't. Candidate POs are the org's dispatch-history
// rows (open AND closed — a GRN routinely arrives after a PO closes). A repeated PO number across clients is
// narrowed by the parsed client (GSTIN first, then a name substring); still >1 → ambiguous (operator picks).
export async function resolveGrnToPo(
  orgId: string, parsed: ParsedGrn, fileHash: string, fileUrl?: string,
): Promise<GrnResolution> {
  const po = (parsed.poNumber ?? '').trim()
  const base = {
    fileHash, fileUrl, parsedPoNumber: po || null,
    parsedClient: { name: parsed.client?.name ?? null, gstin: parsed.client?.gstin ?? null },
  }

  // Org-wide dedup FIRST: a GRN document is ingested at most once. If this exact file was already committed
  // to ANY PO, it's a duplicate regardless of what it matches now — this catches the ambiguous / mis-picked-PO
  // re-uploads that a per-PO check can't see (the operator could point the 2nd upload at a different PO).
  const prior = await GrnReceipt.findOne({ orgId, 'grns.fileHash': fileHash }).select('poNumber clientGstin clientName').lean() as any
  if (prior) return { ...base, resolution: 'duplicate', matchedPo: { poNumber: prior.poNumber, clientGstin: prior.clientGstin, clientName: prior.clientName ?? null } }

  if (!po) return { ...base, resolution: 'no_po' }

  const rows = await buildDispatchHistory(orgId)
  let matches: GrnCandidate[] = rows
    .filter(r => r.poNumber.toUpperCase() === po.toUpperCase())
    .map(r => ({ poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName }))
  if (!matches.length) return { ...base, resolution: 'no_po' }

  if (matches.length > 1 && base.parsedClient.gstin) {
    const g = matches.filter(m => m.clientGstin.toUpperCase() === base.parsedClient.gstin!.toUpperCase())
    if (g.length) matches = g
  }
  if (matches.length > 1 && base.parsedClient.name) {
    const nm = matches.filter(m => (m.clientName ?? '').toLowerCase().includes(base.parsedClient.name!.toLowerCase()))
    if (nm.length) matches = nm
  }
  if (matches.length > 1) return { ...base, resolution: 'ambiguous', candidatePos: matches }

  const only = matches[0]
  return { ...base, resolution: 'matched', matchedPo: only }
}
