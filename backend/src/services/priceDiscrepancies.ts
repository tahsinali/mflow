import { withoutVoid } from './voidPos'
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import PriceChange from '../models/PriceChange'
import { emitFlag } from './flags'

// A client's PO quotes a price that disagrees with what we have on the SKU master. The PO wins for the
// transaction itself — it is the contract, and that is what the invoice and P&L read — but a master
// left wrong keeps mis-valuing finished-goods stock and quietly misleads whoever looks up "what do we
// charge for this". So every disagreement is surfaced and has to be settled by a person: take the PO's
// price onto the master, or keep the master because the PO price was a one-off.
//
// The list is computed on demand from live POs rather than stored. A stored queue would need seeding,
// would drift as POs close, and would have to be reconciled against itself; the comparison is cheap and
// always current.

const r2 = (n: number) => Math.round(n * 100) / 100
export const PRICE_MATCH_TOLERANCE = 0.01   // a paisa — anything wider is a real disagreement

export interface PriceDiscrepancy {
  clientGstin: string
  clientName: string | null
  clientSku: string
  productLabel: string | null
  masterPrice: number
  poPrice: number            // the most recent PO's price for this SKU
  difference: number         // poPrice - masterPrice
  poNumbers: string[]        // every open PO quoting the latest price, newest first
}

// One row per client+SKU, not per PO line: the same SKU repeats across many POs with the same gap, and
// resolving it is a single decision about the master, not one per order.
export async function listPriceDiscrepancies(orgId: string): Promise<PriceDiscrepancy[]> {
  const [maps, drafts] = await Promise.all([
    ClientSkuMapping.find({ orgId }).select('clientGstin clientSku nlc productLabel').lean(),
    PoDraft.find({ orgId, status: { $in: ['review', 'created'] } })
      .select('poNumber clientName clientGstin sourcePos lines createdAt').sort({ createdAt: -1 }).lean().then(r => withoutVoid(orgId, r)),
  ])
  const masterByKey = new Map((maps as any[]).map(m => [`${m.clientGstin}::${m.clientSku}`, m]))
  // Only the LATEST quote per SKU is compared with the master. Open POs can quote different prices
  // (a price moved between orders); comparing every one of them made the row circular — adopt the new
  // price and an older PO at the old price was flagged, adopt that and the newer one was. Older POs
  // still invoice at their own price; the master only has to agree with the current one.
  const latest = new Map<string, { price: number; d: any; poNumbers: string[] }>()

  for (const d of drafts as any[]) {
    const members = (d.sourcePos ?? []).length
      ? d.sourcePos
      : [{ poNumber: d.poNumber, clientGstin: d.clientGstin, lines: d.lines ?? [] }]
    for (const sp of members) {
      const gstin = sp.clientGstin ?? d.clientGstin
      for (const l of (sp.lines ?? [])) {
        if (l?.unitPrice == null || !l.clientSku) continue
        const key = `${gstin}::${l.clientSku}`
        const poPrice = r2(Number(l.unitPrice))
        const seen = latest.get(key)
        // Drafts are newest-first, so the first price seen is the latest quote; later POs at that same
        // price only add their number to the trail.
        if (!seen) latest.set(key, { price: poPrice, d, poNumbers: [sp.poNumber] })
        else if (Math.abs(seen.price - poPrice) < PRICE_MATCH_TOLERANCE && !seen.poNumbers.includes(sp.poNumber)) {
          seen.poNumbers.push(sp.poNumber)
        }
      }
    }
  }

  const out: PriceDiscrepancy[] = []
  for (const [key, q] of latest) {
    const master: any = masterByKey.get(key)
    // No master price is a different problem (nothing to disagree with) and belongs to SKU setup.
    if (!master || master.nlc == null) continue
    const masterPrice = r2(Number(master.nlc))
    if (Math.abs(q.price - masterPrice) < PRICE_MATCH_TOLERANCE) continue
    const [clientGstin, clientSku] = key.split('::')
    out.push({
      clientGstin, clientName: q.d.clientName ?? null, clientSku,
      productLabel: master.productLabel ?? null,
      masterPrice, poPrice: q.price, difference: r2(q.price - masterPrice), poNumbers: q.poNumbers,
    })
  }
  // Biggest gaps first — that is the order someone wants to work through them in.
  return out.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference))
}

// Take the PO's price onto the master. The SKU keeps its confirmed status for everything else about
// the mapping; only the price moves.
export async function acceptPoPrice(orgId: string, clientGstin: string, clientSku: string, poPrice: number, uid: string, poNumber?: string | null): Promise<boolean> {
  // Read the old value first: once the update lands there is nothing left to record it from, and a
  // price history whose "before" is missing answers none of the questions it exists for.
  const before = await ClientSkuMapping.findOne({ orgId, clientGstin, clientSku }).select('nlc productLabel').lean() as any
  if (!before) return false
  const next = r2(poPrice)
  await ClientSkuMapping.updateOne({ orgId, clientGstin, clientSku }, { $set: { nlc: next, priceReviewedBy: uid, priceReviewedAt: new Date() } })
  // Non-fatal: losing the audit row must never undo a price the operator has already been told landed.
  try {
    await PriceChange.create({
      orgId, clientGstin, clientSku, productLabel: before.productLabel ?? null,
      field: 'nlc', oldPrice: before.nlc ?? null, newPrice: next,
      reason: 'po_discrepancy', poNumber: poNumber ?? null, changedBy: uid,
    })
  } catch (e) { console.error('[price change log] non-fatal:', e) }
  return true
}

// One SKU's price trail, newest first.
export async function listPriceChanges(orgId: string, clientGstin: string, clientSku: string) {
  return PriceChange.find({ orgId, clientGstin, clientSku }).sort({ createdAt: -1 }).limit(50).lean()
}

// Keep the master and record that a person looked. The row disappears from the list only once the POs
// quoting the other price are gone — a standing disagreement stays visible, which is the point.
export async function keepMasterPrice(orgId: string, clientGstin: string, clientSku: string, uid: string): Promise<boolean> {
  const r = await ClientSkuMapping.updateOne({ orgId, clientGstin, clientSku }, { $set: { priceReviewedBy: uid, priceReviewedAt: new Date(), priceReviewKeptMaster: true } })
  return r.matchedCount > 0
}

// The loud bit: raised when a PO goes live quoting a price we don't hold. Non-fatal — a PO must never
// fail to be created because its price disagrees with a reference table.
export async function flagPoPriceMismatches(orgId: string, poNumber: string, clientGstin: string,
  lines: { clientSku?: string; unitPrice?: number | null }[], uid: string): Promise<number> {
  const skus = lines.map(l => l?.clientSku).filter(Boolean) as string[]
  if (!skus.length) return 0
  const maps = await ClientSkuMapping.find({ orgId, clientGstin, clientSku: { $in: skus } }).select('clientSku nlc productLabel').lean()
  const byS = new Map((maps as any[]).map(m => [m.clientSku, m]))
  const off: { sku: string; label: string; po: number; master: number }[] = []
  for (const l of lines) {
    if (!l?.clientSku || l.unitPrice == null) continue
    const m: any = byS.get(l.clientSku)
    if (!m || m.nlc == null) continue
    const po = r2(Number(l.unitPrice)), master = r2(Number(m.nlc))
    if (Math.abs(po - master) >= PRICE_MATCH_TOLERANCE) off.push({ sku: l.clientSku, label: m.productLabel ?? l.clientSku, po, master })
  }
  if (!off.length) return 0
  const worst = off.reduce((a, b) => (Math.abs(b.po - b.master) > Math.abs(a.po - a.master) ? b : a))
  await emitFlag({
    // critical, deliberately: this is the severity the flag->email bridge pages on, and a price we
    // bill at being wrong is worth an email rather than waiting for someone to open a board.
    orgId, type: 'sku_price_mismatch', source: 'po_ingestion', severity: 'critical',
    audience: ['plant_manager', 'ops_manager'],
    message: off.length === 1
      ? `${poNumber}: ${worst.label} is priced ₹${worst.po} on the PO but ₹${worst.master} on the SKU master. Settle it on Price Discrepancies.`
      : `${poNumber}: ${off.length} lines are priced differently from the SKU master (worst: ${worst.label}, ₹${worst.po} vs ₹${worst.master}). Settle them on Price Discrepancies.`,
    payload: { poNumber, clientGstin, count: off.length, lines: off },
    createdBy: uid,
  })
  return off.length
}
