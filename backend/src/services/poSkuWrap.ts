import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import type { ParsedPoLine } from './poParse'

// A long SKU code wraps onto a second printed line in a narrow PO column (FirstClub: "SKU26401121" / "13"), and the
// PDF reader dropped the tail — SKU2640112113 became a "new" SKU26401121, with its own mapping, no BOM, and a GRN that
// matched nothing (4 POs, Dec 2026). Two guards: the reader returns the cell's printed lines and we join them here;
// and a code that still looks cut short is compared with the codes this client already orders.

/** Pure: the SKU cell's printed lines joined into one code. Falls back to the reader's own clientSku. */
export function joinSkuCell(clientSku: unknown, cellLines: unknown): string {
  const own = String(clientSku ?? '').replace(/\s+/g, '')
  if (!Array.isArray(cellLines)) return own
  const joined = cellLines.map(s => String(s ?? '')).join('').replace(/\s+/g, '')
  // Only trusted when it is the reader's code with characters added: a cell that caught a neighbouring column's text
  // on its own never replaces a good code.
  return joined.length > own.length && joined.length - own.length <= MAX_MISSING && isCutShort(own, joined) ? joined : own
}

const MAX_MISSING = 4      // a wrapped tail is a few characters
const MIN_LENGTH = 8       // short codes (NOICE 783207, Hyperpure 10268013) are too easy to "contain" by accident
const HISTORY_DRAFTS = 200

/** Pure: is `code` the longer `full` with 1..MAX_MISSING characters dropped, order kept? */
export function isCutShort(code: string, full: string): boolean {
  const missing = full.length - code.length
  if (code.length < MIN_LENGTH || missing < 1 || missing > MAX_MISSING) return false
  let i = 0
  for (const ch of full.toUpperCase()) if (i < code.length && ch === code[i].toUpperCase()) i++
  return i === code.length
}

const normDesc = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

export interface SkuWrapFix { line: number; from: string; to: string }   // line = index: one cut-short code can be two products

/** Pure: cut-short codes with exactly ONE known code they could be, ordered before under the same description. */
export function findCutShortSkus(lines: ParsedPoLine[], known: Map<string, Set<string>>): SkuWrapFix[] {
  const upper = new Set([...known.keys()].map(k => k.toUpperCase()))
  const out: SkuWrapFix[] = []
  for (const [line, l] of lines.entries()) {
    if (!l.clientSku || upper.has(l.clientSku.toUpperCase())) continue
    const d = normDesc(l.description)
    const hits = [...known].filter(([full, descs]) => isCutShort(l.clientSku, full) && !!d && descs.has(d))
    if (hits.length === 1) out.push({ line, from: l.clientSku, to: hits[0][0] })
  }
  return out
}

/** Rewrites cut-short SKU codes on `lines` in place; returns what it changed. Unsure → left as read, so it still stops
 *  at the "confirm new SKU" step. Known = the client's CONFIRMED codes under any of its GSTINs (same PAN). */
export async function repairCutShortSkus(orgId: string, clientGstin: string | null | undefined, lines: ParsedPoLine[]): Promise<SkuWrapFix[]> {
  const pan = /^\d{2}[A-Z0-9]{10}/i.test(clientGstin ?? '') ? clientGstin!.slice(2, 12).toUpperCase() : null
  if (!pan || !lines?.length) return []
  const sameClient = { $regex: `^\\d{2}${pan}`, $options: 'i' }
  const maps = await ClientSkuMapping.find({ orgId, clientGstin: sameClient, status: 'confirmed' }).select('clientSku').lean() as any[]
  const known = new Map<string, Set<string>>(maps.map(m => [String(m.clientSku), new Set<string>()]))
  // The usual PO has only known codes: skip the history read.
  if (!lines.some(l => l.clientSku && !known.has(l.clientSku) && [...known.keys()].some(k => isCutShort(l.clientSku, k)))) return []
  const drafts = await PoDraft.find({ orgId, 'sourcePos.clientGstin': sameClient })
    .sort({ createdAt: -1 }).limit(HISTORY_DRAFTS).select('sourcePos.lines.clientSku sourcePos.lines.description').lean() as any[]
  for (const p of drafts) for (const s of p.sourcePos ?? []) for (const l of s.lines ?? []) known.get(String(l.clientSku))?.add(normDesc(l.description))
  const fixes = findCutShortSkus(lines, known)
  for (const f of fixes) lines[f.line].clientSku = f.to
  if (fixes.length) console.info('[po-sku-wrap] cut-short SKU codes completed', { orgId, clientGstin, fixes })
  return fixes
}
