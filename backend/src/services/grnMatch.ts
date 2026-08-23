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

// Does a parsed PO reference identify a candidate PO number? True on a case-insensitive exact match, or
// when the bare reference is a whole DELIMITED token of the wrapped PO (or vice versa) — so the GRN's bare
// "139015" matches the stored "PO-139015-FRHBLRKKH01". Only "significant" tokens (>=5 chars AND containing a
// digit) qualify for token matching, so generic tokens like "PO" never match and we never loose-substring
// match ("131711" does NOT match "BLRPO131711" — no delimiter, so it isn't a distinct token).
export function poNumbersMatch(a: string, b: string): boolean {
  const x = a.trim().toUpperCase(), y = b.trim().toUpperCase()
  if (!x || !y) return false
  if (x === y) return true
  const significant = (s: string) => s.length >= 5 && /\d/.test(s)
  const tokens = (s: string) => s.split(/[^A-Z0-9]+/).filter(Boolean)
  if (significant(x) && tokens(y).includes(x)) return true
  if (significant(y) && tokens(x).includes(y)) return true
  return false
}

// Mine a higher-priority PO reference from free email text (subject + body). A client whose GRN cites its
// OWN PO number up top often names the order after OUR PO in parentheses — "…Revised Po(139015)…". We trust
// ONLY a parenthesised 5+-digit group (a deliberately-delimited reference); loose numbers scattered in a
// body are too noisy to key on (barcodes, invoice/GRN ids, dates). Returns the first such group, or null.
export function parenPoRef(text: string | null | undefined): string | null {
  const m = String(text ?? '').match(/\((\d{5,})\)/)
  return m ? m[1] : null
}

// The ordered PO references to try, most-authoritative first. A `priorityPoRef` mined from the covering
// email (our own PO, named in the order) is tried BEFORE the document's own `poNumber` — so a client that
// prints its internal PO up top never shadows the match to our PO. Deduped case-insensitively; blanks dropped.
export function poCandidates(parsed: ParsedGrn): string[] {
  const out: string[] = []
  for (const c of [parsed.priorityPoRef, parsed.poNumber]) {
    const v = (c ?? '').trim()
    if (v && !out.some(o => o.toUpperCase() === v.toUpperCase())) out.push(v)
  }
  return out
}

// Resolve a parsed GRN to exactly one PO, or say why it can't. Candidate POs are the org's dispatch-history
// rows (open AND closed — a GRN routinely arrives after a PO closes). A repeated PO number across clients is
// narrowed by the parsed client (GSTIN first, then a name substring); still >1 → ambiguous (operator picks).
export async function resolveGrnToPo(
  orgId: string, parsed: ParsedGrn, fileHash: string, fileUrl?: string,
): Promise<GrnResolution> {
  const candidates = poCandidates(parsed)
  const base = {
    fileHash, fileUrl, parsedPoNumber: candidates[0] ?? null,
    parsedClient: { name: parsed.client?.name ?? null, gstin: parsed.client?.gstin ?? null },
  }

  // Org-wide dedup FIRST: a GRN document is ingested at most once. If this exact file was already committed
  // to ANY PO, it's a duplicate regardless of what it matches now — this catches the ambiguous / mis-picked-PO
  // re-uploads that a per-PO check can't see (the operator could point the 2nd upload at a different PO).
  const prior = await GrnReceipt.findOne({ orgId, 'grns.fileHash': fileHash }).select('poNumber clientGstin clientName').lean() as any
  if (prior) return { ...base, resolution: 'duplicate', matchedPo: { poNumber: prior.poNumber, clientGstin: prior.clientGstin, clientName: prior.clientName ?? null } }

  if (!candidates.length) return { ...base, resolution: 'no_po' }

  const rows = await buildDispatchHistory(orgId)
  // Try each parsed reference in priority order; the first one that hits any PO wins (so the PO-name ref is
  // preferred over the client's own PO number). Later candidates are only a fallback when earlier miss.
  let matches: GrnCandidate[] = []
  for (const cand of candidates) {
    matches = rows
      .filter(r => poNumbersMatch(r.poNumber, cand))
      .map(r => ({ poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName }))
    if (matches.length) break
  }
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

// Canonicalize an operator-typed (poNumber, clientGstin) pair against the org's real POs — the same
// dispatch-history universe resolveGrnToPo matches against. Guards the manual commit/move endpoints:
// without this, a typed PO number missing its "PO-...-FRHBLRKKH01" wrapper (or just wrong) silently
// creates an orphan GrnReceipt that no screen can find again (the overview only lists real dispatch-
// history POs) — instead of erroring, it looks like the GRN vanished. Scoped by clientGstin so a PO
// number that only matches a DIFFERENT client's order still counts as not found. Returns the exact
// stored poNumber to commit under, or null if nothing in the org matches.
export async function resolvePoForClient(orgId: string, clientGstin: string, typedPoNumber: string): Promise<string | null> {
  const typed = typedPoNumber.trim()
  const gstin = clientGstin.trim().toUpperCase()
  if (!typed || !gstin) return null
  const rows = await buildDispatchHistory(orgId)
  const scoped = rows.filter(r => r.clientGstin.toUpperCase() === gstin)
  const exact = scoped.find(r => r.poNumber.toUpperCase() === typed.toUpperCase())
  if (exact) return exact.poNumber
  const tokenMatch = scoped.find(r => poNumbersMatch(r.poNumber, typed))
  return tokenMatch ? tokenMatch.poNumber : null
}
