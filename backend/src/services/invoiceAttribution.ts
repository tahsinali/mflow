import mongoose from 'mongoose'
import Challan from '../models/Challan'
import SystemFlag from '../models/SystemFlag'
import { attributedDispatchLines } from './dispatchAttribution'
import { invoiceNoKeys, normInvoiceNo } from './grnParse'
import { redateGrnDispatch } from './grnDispatchDate'
import { emitFlag } from './flags'
import { aliasGrnSku, loadSkuAliasIndex } from './skuAliases'

// Per-invoice GRN attribution — the B2B Billing register's backbone (spec
// docs/superpowers/specs/2026-09-15-b2b-billing-register-design.md §3–4).
//
// GrnReceipt keeps ONE reconciliation per PO, but billing is per invoice (challan). Each GRN upload is pinned
// to the challan(s) it receipts, keyed by the invoice number(s) the client prints on it. Real data has both
// shapes: FirstClub fulfils one PO over many dispatches with a GRN copy per dispatch (possibly several copies),
// while a Noice/Moksh GRN often receipts SEVERAL dispatches of a PO at once. So an upload maps to 1..n
// challans; the register splits its received qty across them (allocateReceived). This never touches the
// PO-level reconciliation.
//
// Invoice-number write-back: a challan dispatched with no invoice number (blank, or the GRNDISP-* marker a
// GRN-recognised dispatch gets) takes the number off its GRN — only when it is unambiguous which placeholder
// that number belongs to. A challan with a REAL, different number is never overwritten: that raises
// `grn_invoice_mismatch` and waits for a human.

export const FLAG_TYPE = 'grn_invoice_mismatch'
const SYSTEM_UID = 'grn-attribution'

// Blank, or the marker grnDispatchRecognition stamps on a dispatch recorded from its GRN.
export function isPlaceholderInvoiceNo(s: string | null | undefined): boolean {
  const t = String(s ?? '').trim()
  return !t || /^GRNDISP-/i.test(t)
}

export interface CandidateChallan {
  challanId: string
  externalInvoiceNo: string | null
  units: Map<string, number>   // clientSku → units dispatched on THIS challan for the PO
}
export interface UploadLite { parsedInvoiceNos: string[]; lines: { clientSku: string; receivedQty: number }[] }

export type Decision =
  | { kind: 'attach'; challanIds: string[]; matchedBy: 'invoice_no' | 'qty_fit'; writeBack?: { challanId: string; from: string | null; to: string } }
  | { kind: 'unallocated'; note: 'invoice_mismatch' | 'ambiguous' | 'no_dispatch' }

// SKUs the GRN actually received. A line received 0 is a PO line that never came (Blinkit's GRN lists the whole PO) —
// it says nothing about which dispatch this is, so it mustn't rule a dispatch out.
const recvBySku = (u: UploadLite) => {
  const m = new Map<string, number>()
  for (const l of u.lines) if ((Number(l.receivedQty) || 0) > 0) m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + Number(l.receivedQty))
  return m
}

// How badly an upload fits ONE challan: Σ|dispatched − received| over every SKU either side names. null when
// the GRN names a SKU the challan never shipped — then it isn't (only) this dispatch.
export function qtyFitScore(upload: UploadLite, c: CandidateChallan): number | null {
  const recv = recvBySku(upload)
  for (const sku of recv.keys()) if (!c.units.has(sku)) return null
  let score = 0
  for (const sku of new Set([...recv.keys(), ...c.units.keys()])) score += Math.abs((c.units.get(sku) ?? 0) - (recv.get(sku) ?? 0))
  return score
}

// 'tie' when the top two single-challan fits score equal; null when no single challan fits.
export function bestFit(upload: UploadLite, cands: CandidateChallan[]): CandidateChallan | 'tie' | null {
  const scored = cands.map(c => ({ c, s: qtyFitScore(upload, c) }))
    .filter((x): x is { c: CandidateChallan; s: number } => x.s != null)
    .sort((a, b) => a.s - b.s)
  if (!scored.length) return null
  if (scored.length > 1 && scored[0].s === scored[1].s) return 'tie'
  return scored[0].c
}

// PURE: which challan(s) does this upload receipt? `attached` = challans already holding another upload.
export function decideAttribution(upload: UploadLite, candidates: CandidateChallan[], attached: Set<string>): Decision {
  if (!candidates.length) return { kind: 'unallocated', note: 'no_dispatch' }

  const nos = [...new Map(upload.parsedInvoiceNos.map(n => [normInvoiceNo(n), n.trim()])).entries()].filter(([k]) => k)
  if (nos.length) {
    // A challan answers to every number in its field (a batch can be typed into one challan). A number shared by
    // several of this PO's challans pins the GRN to all of them; the register splits the value.
    const byNo = new Map<string, CandidateChallan[]>()
    for (const c of candidates) {
      if (isPlaceholderInvoiceNo(c.externalInvoiceNo)) continue
      for (const k of invoiceNoKeys(c.externalInvoiceNo)) byNo.set(k, [...(byNo.get(k) ?? []), c])
    }
    const matched = nos.flatMap(([k]) => byNo.get(k) ?? [])
    const unplaced = nos.filter(([k]) => !byNo.has(k))
    if (!unplaced.length) return { kind: 'attach', challanIds: [...new Set(matched.map(c => c.challanId))], matchedBy: 'invoice_no' }
    // One number not on the PO → it can fill a placeholder, if exactly one placeholder is the plausible home.
    if (unplaced.length === 1) {
      const placeholders = candidates.filter(c => isPlaceholderInvoiceNo(c.externalInvoiceNo))
      const others = { parsedInvoiceNos: [], lines: upload.lines }
      const pick = placeholders.length === 1
        ? placeholders[0]
        : (() => { const b = bestFit(others, placeholders); return b && b !== 'tie' ? b : null })()
      if (pick) {
        return { kind: 'attach', challanIds: [...new Set([...matched.map(c => c.challanId), pick.challanId])], matchedBy: 'invoice_no',
                 writeBack: { challanId: pick.challanId, from: pick.externalInvoiceNo, to: unplaced[0][1] } }
      }
    }
    return { kind: 'unallocated', note: 'invoice_mismatch' }
  }

  // No readable invoice number — fall back to quantities.
  if (candidates.length === 1) {
    const only = candidates[0]
    const recv = recvBySku(upload)
    const overlaps = !recv.size || [...recv.keys()].some(s => only.units.has(s))
    return overlaps ? { kind: 'attach', challanIds: [only.challanId], matchedBy: 'qty_fit' } : { kind: 'unallocated', note: 'ambiguous' }
  }
  const free = candidates.filter(c => !attached.has(c.challanId))
  const one = bestFit(upload, free)
  if (one === 'tie') return { kind: 'unallocated', note: 'ambiguous' }
  if (one) return { kind: 'attach', challanIds: [one.challanId], matchedBy: 'qty_fit' }
  // No single dispatch holds every SKU: a GRN receipting several dispatches at once. Take the unclaimed
  // dispatches sharing a SKU with it, if together they cover everything the GRN names.
  const recv = recvBySku(upload)
  const touching = free.filter(c => [...recv.keys()].some(s => c.units.has(s)))
  const covered = [...recv.keys()].every(s => touching.some(c => c.units.has(s)))
  if (touching.length > 1 && covered) return { kind: 'attach', challanIds: touching.map(c => c.challanId), matchedBy: 'qty_fit' }
  return { kind: 'unallocated', note: 'ambiguous' }
}

// Split one upload's received qty across the challans it receipts, per SKU, in dispatch order: each challan
// takes up to what it shipped; any excess lands on the last challan carrying that SKU. Pure.
export function allocateReceived(
  lines: { clientSku: string; receivedQty: number }[],
  challans: { challanId: string; units: Map<string, number> }[],
): Map<string, Map<string, number>> {
  const out = new Map(challans.map(c => [c.challanId, new Map<string, number>()]))
  const recv = new Map<string, number>()
  for (const l of lines) recv.set(l.clientSku, (recv.get(l.clientSku) ?? 0) + (Number(l.receivedQty) || 0))
  for (const [sku, qty] of recv) {
    const carriers = challans.filter(c => c.units.has(sku))
    if (!carriers.length) continue
    let left = qty
    carriers.forEach((c, i) => {
      const take = i === carriers.length - 1 ? left : Math.min(left, c.units.get(sku) ?? 0)
      if (take) out.get(c.challanId)!.set(sku, take)
      left -= take
    })
  }
  return out
}

// The dispatched challans a PO's GRNs can attribute to, for this client, oldest dispatch first. Reuses
// attributedDispatchLines so legacy untagged challans count exactly as reconciliation counts them.
export async function candidateChallans(orgId: string, poNumber: string, clientGstin: string): Promise<CandidateChallan[]> {
  const lines = await attributedDispatchLines(orgId, poNumber)
  const byChallan = new Map<string, Map<string, number>>()
  for (const l of lines) {
    const m = byChallan.get(l.challanId) ?? new Map<string, number>()
    m.set(l.clientSku, (m.get(l.clientSku) ?? 0) + l.dispatchedUnits)
    byChallan.set(l.challanId, m)
  }
  if (!byChallan.size) return []
  const docs = await Challan.find({ orgId, clientGstin, _id: { $in: [...byChallan.keys()] } })
    .select('externalInvoiceNo dispatchedAt').sort({ dispatchedAt: 1 }).lean() as any[]
  return docs.map(d => ({ challanId: String(d._id), externalInvoiceNo: d.externalInvoiceNo ?? null, units: byChallan.get(String(d._id))! }))
}

// Fill a placeholder invoice number — from a GRN, or typed on the Credit Notes screen. Atomic + conditional on
// the placeholder still being there, and refused when another challan in the org already answers to that
// number (a duplicate would corrupt AR). Compared on normalised keys, so "MS 0750" collides with "MS0750" and
// with a batch field "MS0749 MS0750".
export async function writeBackInvoiceNo(
  orgId: string, challanId: string, from: string | null, to: string, setBy: string,
  source: 'grn' | 'credit_note' = 'grn',
): Promise<'ok' | 'duplicate' | 'stale'> {
  const want = invoiceNoKeys(to)
  const others = await Challan.find({ orgId, _id: { $ne: challanId }, externalInvoiceNo: { $nin: [null, ''] } }).select('externalInvoiceNo').lean() as any[]
  if (others.some(c => !isPlaceholderInvoiceNo(c.externalInvoiceNo) && [...invoiceNoKeys(c.externalInvoiceNo)].some(k => want.has(k)))) return 'duplicate'
  const fromFilter = String(from ?? '').trim() ? from : { $in: [null, ''] }
  const r = await Challan.findOneAndUpdate(
    { _id: challanId, orgId, externalInvoiceNo: fromFilter },
    { $set: { externalInvoiceNo: to, invoiceNoSource: source, invoiceNoFromGrnAt: new Date(), invoiceNoSetBy: setBy } },
  ).select('_id').lean()
  if (!r) return 'stale'
  // A GRN-recorded dispatch that now has its invoice number takes that invoice's date (grnDispatchDate).
  try { await redateGrnDispatch(orgId, challanId) } catch (e) { console.error('[write-back redate]', e) }
  return 'ok'
}

export async function resolveMismatchFlags(orgId: string, fileHash: string, by: string): Promise<void> {
  await SystemFlag.updateMany(
    { orgId, type: FLAG_TYPE, status: 'open', 'payload.grnFileHash': fileHash },
    { $set: { status: 'resolved', resolvedBy: by, resolvedAt: new Date() } },
  )
}

async function raiseMismatch(
  orgId: string, receiptId: string, upload: any, poNumber: string, clientGstin: string,
  cands: CandidateChallan[], reason: 'not_on_po' | 'duplicate',
): Promise<boolean> {
  if (await SystemFlag.exists({ orgId, type: FLAG_TYPE, status: 'open', 'payload.grnFileHash': upload.fileHash })) return false
  const cited = (upload.parsedInvoiceNos ?? []).join(', ')
  const onPo = cands.map(c => c.externalInvoiceNo || 'no invoice no.').join(', ') || 'none'
  const message = reason === 'duplicate'
    ? `GRN for PO ${poNumber} cites invoice ${cited}, but that number is already on another dispatch. Nothing was changed — resolve it on B2B Billing.`
    : `GRN for PO ${poNumber} cites invoice ${cited}, which doesn't match the dispatches on that PO (${onPo}). Nothing was changed — resolve it on B2B Billing.`
  await emitFlag({
    orgId, type: FLAG_TYPE, severity: 'warning', audience: ['plant_manager'], source: 'grn_attribution',
    message, createdBy: SYSTEM_UID,
    payload: { grnReceiptId: receiptId, grnFileHash: upload.fileHash, poNumber, clientGstin, parsedInvoiceNos: upload.parsedInvoiceNos ?? [], reason, candidateChallanIds: cands.map(c => c.challanId) },
  })
  return true
}

export interface AttributionSummary { byInvoiceNo: number; byQty: number; unallocated: number; writtenBack: number; flagged: number; kept: number }

const pinnedValid = (g: any, valid: Set<string>) => (g.challanIds ?? []).length > 0 && (g.challanIds as any[]).every(id => valid.has(String(id)))

// Attribute every not-yet-attributed upload on a (mongoose) GrnReceipt doc. Mutates the doc's `grns`; the
// caller saves. Uploads pinned to still-valid dispatches are kept (a manual pin is never undone here); a pin
// to a challan that no longer ships on this PO is cleared and re-decided.
// dryRun (backfill preview): decide and mutate the in-memory uploads only — no invoice write-back (assumed to
// succeed), no flags raised or resolved. The caller must not save the doc.
export async function attributeReceiptUploads(
  doc: any, orgId: string, poNumber: string, clientGstin: string, opts: { dryRun?: boolean } = {},
): Promise<AttributionSummary> {
  const sum: AttributionSummary = { byInvoiceNo: 0, byQty: 0, unallocated: 0, writtenBack: 0, flagged: 0, kept: 0 }
  const grns = (doc.get ? doc.get('grns') : doc.grns) as any[]
  if (!grns?.length) return sum
  const cands = await candidateChallans(orgId, poNumber, clientGstin)
  const valid = new Set(cands.map(c => c.challanId))
  // The client's other code for a dispatched product reads as that product, or the qty fit rules the dispatch out.
  const shipped = new Set(cands.flatMap(c => [...c.units.keys()]))
  const aliases = await loadSkuAliasIndex(orgId, [clientGstin])
  const attached = new Set<string>()
  for (const g of grns) if (pinnedValid(g, valid)) for (const id of g.challanIds) attached.add(String(id))

  const order = [...grns].sort((a, b) => new Date(a.uploadedAt).getTime() - new Date(b.uploadedAt).getTime())
  for (const g of order) {
    if (pinnedValid(g, valid)) { sum.kept++; continue }
    const upload: UploadLite = {
      parsedInvoiceNos: [...(g.parsedInvoiceNos ?? [])],
      lines: (g.parsedLines ?? []).map((l: any) => ({ clientSku: aliasGrnSku(aliases, clientGstin, l.clientSku, shipped), receivedQty: l.receivedQty })),
    }
    const d = decideAttribution(upload, cands, attached)
    const unallocate = (note: 'invoice_mismatch' | 'ambiguous' | 'no_dispatch') => {
      g.challanIds = []; g.matchedBy = null; g.attributionNote = note; sum.unallocated++
    }
    if (d.kind === 'unallocated') {
      unallocate(d.note)
      if (d.note === 'invoice_mismatch' && (opts.dryRun || await raiseMismatch(orgId, String(doc._id), g, poNumber, clientGstin, cands, 'not_on_po'))) sum.flagged++
      continue
    }
    if (d.writeBack) {
      const r = opts.dryRun ? 'ok' : await writeBackInvoiceNo(orgId, d.writeBack.challanId, d.writeBack.from, d.writeBack.to, SYSTEM_UID)
      if (r !== 'ok') {
        unallocate('invoice_mismatch')
        if (await raiseMismatch(orgId, String(doc._id), g, poNumber, clientGstin, cands, r === 'duplicate' ? 'duplicate' : 'not_on_po')) sum.flagged++
        continue
      }
      const c = cands.find(x => x.challanId === d.writeBack!.challanId)
      if (c) c.externalInvoiceNo = d.writeBack.to   // later uploads on this PO now match it exactly
      sum.writtenBack++
    }
    g.challanIds = d.challanIds.map(id => new mongoose.Types.ObjectId(id))
    g.matchedBy = d.matchedBy
    g.attributionNote = null
    for (const id of d.challanIds) attached.add(id)
    if (d.matchedBy === 'invoice_no') sum.byInvoiceNo++; else sum.byQty++
    if (!opts.dryRun) await resolveMismatchFlags(orgId, g.fileHash, 'system')   // a late-keyed dispatch can settle an earlier mismatch
  }
  return sum
}
