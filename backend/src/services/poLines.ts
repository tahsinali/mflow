import PoDraft from '../models/PoDraft'
import PoCloseout from '../models/PoCloseout'
import ClientSkuMapping from '../models/ClientSkuMapping'
import PlannerProduct from '../models/PlannerProduct'
import PlanCell from '../models/PlanCell'
import GrnReceipt from '../models/GrnReceipt'
import { dispatchedByPo, poKey } from './dispatchOps'
import { memberPosFromDraft } from './poCloseout'
import { orderedLinesForPo } from './poDispatchDetail'
import { loadSkips, skipKey } from './poLineSkip'
import { openDemand } from './plannerDemand'
import { ROLL_SUFFIX } from './plannerMath'
import { localDateKey } from './attendance'
import { deliveryPlace, deliveryPin } from './deliveryPlace'

// One PO's lines for the aggregator's pop-up (Tahsin 2026-11-20): per product, needed (ordered), planned (the product's
// dispatch plan from today on, shared out to its open orders earliest-due first — a plan is per product, not per PO),
// dispatched, remaining, and whether it is marked Will not ship. grned (Shobhit 2026-12-08): units the client's GRNs
// accepted for the SKU on this PO, summed over every GRN filed against it; null = no GRN filed yet.
export interface PoLine {
  clientSku: string; ourSku: string | null; name: string; packSizeGrams: number | null
  ordered: number; planned: number; shipped: number; remaining: number; wontShip: boolean; grned: number | null
  mrp: number | null   // the client's MRP for this SKU, from its price master (it differs by client)
}

// draftId: the Sales Order the pill belongs to. Without it, an open one wins over a completed / expired one that also
// lists the PO (an old duplicate made a live PO read as closed, 2026-11-20).
// memo: shared across the POs of one packing list (poLinesBatch), so open demand is worked out once, not once a PO.
export async function poLines(orgId: string, tz: string, now: Date, poNumber: string, clientGstin: string, draftId?: string, memo: { demand?: ReturnType<typeof openDemand> } = {}): Promise<{ lines: PoLine[]; closed: boolean; draftId: string; fileUrl: string | null; fileRemoved: boolean; deliveryAddress: string | null; deliveryPlace: string | null; deliveryPin: string | null } | null> {
  const today = localDateKey(now, tz)
  const drafts = await PoDraft.find({ orgId, status: { $ne: 'discarded' }, $or: [{ poNumber }, { 'sourcePos.poNumber': poNumber }] })
  const holds = drafts.filter(d => memberPosFromDraft(d).some(m => m.poNumber === poNumber && m.clientGstin === clientGstin))
  const rank = (d: any) => (['completed', 'expired'].includes(String(d.get('status'))) ? 1 : 0)
  const draft = (draftId && holds.find(d => String(d._id) === draftId))
    || holds.sort((a, b) => rank(a) - rank(b) || +new Date(b.get('createdAt')) - +new Date(a.get('createdAt')))[0]
  if (!draft) return null
  const members = memberPosFromDraft(draft)
  const runId = String(draft._id)
  const runGstin = String(draft.get('clientGstin') ?? clientGstin)
  const linesOf = new Map(members.map(m => [poKey(m.poNumber, m.clientGstin), orderedLinesForPo(draft, m.poNumber)]))
  const mine = linesOf.get(poKey(poNumber, clientGstin)) ?? new Map()
  const skus = [...new Set([...linesOf.values()].flatMap(l => [...l.keys()]))]
  const [sent, skips, closeouts, maps, receipt] = await Promise.all([
    dispatchedByPo(orgId, members),
    loadSkips(orgId, members),
    PoCloseout.find({ orgId, poNumber: { $in: members.map(m => m.poNumber) } }).select('poNumber clientGstin').lean() as Promise<any[]>,
    ClientSkuMapping.find({ orgId, clientSku: { $in: skus } }).select('clientGstin clientSku ourSku onRolls mrp').lean() as Promise<any[]>,
    GrnReceipt.findOne({ orgId, poNumber, clientGstin }).select('grns.parsedLines').lean() as Promise<any>,
  ])
  const grns = (receipt?.grns as any[]) ?? []
  const grnBySku = new Map<string, number>()
  for (const g of grns) for (const l of g.parsedLines ?? []) grnBySku.set(l.clientSku, (grnBySku.get(l.clientSku) ?? 0) + (Number(l.receivedQty) || 0))
  const closedPo = new Set(closeouts.map(c => poKey(c.poNumber, c.clientGstin)))
  const runDead = ['completed', 'expired'].includes(String(draft.get('status')))
  const ourOf = new Map(maps.filter(m => m.ourSku).map(m => [`${m.clientGstin}|${m.clientSku}`, `${m.ourSku}${m.onRolls ? ROLL_SUFFIX : ''}`]))
  const mrpOf = new Map(maps.filter(m => m.mrp != null).map(m => [`${m.clientGstin}|${m.clientSku}`, Number(m.mrp)]))
  const ourSkuOf = (gstin: string, sku: string) => ourOf.get(`${gstin}|${sku}`) ?? ourOf.get(`${runGstin}|${sku}`) ?? null
  // What each member PO still owes per product (0 when closed, or the line is Will not ship).
  const owed = (m: { poNumber: string; clientGstin: string }, sku: string) => {
    const k = poKey(m.poNumber, m.clientGstin), o = linesOf.get(k)?.get(sku)
    if (!o || runDead || closedPo.has(k) || skips.has(skipKey(m.poNumber, m.clientGstin, sku))) return 0
    return Math.max(0, o.qty - Math.min(sent.get(k)?.get(sku) ?? 0, o.qty))
  }

  // The plan shared out: each product's plan from today on covers its open orders earliest-due first; this run's share
  // then goes to its POs in order.
  const ours = [...new Set([...mine.keys()].map(sku => ourSkuOf(clientGstin, sku)).filter((x): x is string => !!x))]
  const runShare = new Map<string, number>()
  if (ours.length) {
    const [demand, cells] = await Promise.all([
      (memo.demand ??= openDemand(orgId, tz, now)),
      PlanCell.find({ orgId, step: 'dispatch', ourSku: { $in: ours }, date: { $gte: today } }).select('ourSku plannedUnits').lean() as Promise<any[]>,
    ])
    for (const our of ours) {
      let left = cells.filter(c => c.ourSku === our).reduce((a, c) => a + (c.plannedUnits ?? 0), 0)
      const sos = (demand.find(r => r.ourSku === our)?.sos ?? []).sort((a, b) => (a.target ?? '').localeCompare(b.target ?? '') || a.key.localeCompare(b.key))
      for (const so of sos) {
        const take = Math.min(left, so.remainingUnits)
        left -= take
        if (so.key === runId) { runShare.set(our, take); break }
      }
    }
  }
  const plannedFor = (sku: string, our: string | null) => {
    if (!our) return 0
    let left = runShare.get(our) ?? 0
    for (const m of members) {
      if (m.poNumber === poNumber && m.clientGstin === clientGstin) return Math.min(left, owed(m, sku))
      const owes = [...(linesOf.get(poKey(m.poNumber, m.clientGstin))?.keys() ?? [])].filter(s => ourSkuOf(m.clientGstin, s) === our).reduce((a, s) => a + owed(m, s), 0)
      left = Math.max(0, left - owes)
    }
    return 0
  }


  const names = new Map((await PlannerProduct.find({ orgId, ourSku: { $in: ours } }).select('ourSku displayName').lean() as any[]).map(p => [p.ourSku as string, p.displayName as string]))
  const me = { poNumber, clientGstin }
  const lines = [...mine.entries()].map(([sku, o]) => {
    const our = ourSkuOf(clientGstin, sku)
    const shipped = Math.min(sent.get(poKey(poNumber, clientGstin))?.get(sku) ?? 0, o.qty)
    const remaining = owed(me, sku)
    return {
      clientSku: sku, ourSku: our, name: (our && names.get(our)) || o.productLabel || sku, packSizeGrams: o.packSizeGrams ?? null,
      ordered: o.qty, planned: plannedFor(sku, our), shipped, remaining, wontShip: skips.has(skipKey(poNumber, clientGstin, sku)),
      grned: grns.length ? grnBySku.get(sku) ?? 0 : null,
      mrp: mrpOf.get(`${clientGstin}|${sku}`) ?? mrpOf.get(`${runGstin}|${sku}`) ?? null,
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
  // The client's PO PDF (kept 30 days), as the Open POs list links it; else the PO's details page.
  const member = ((draft.get('sourcePos') as any[]) ?? []).find(m => m.poNumber === poNumber)
  return { lines, closed: runDead || closedPo.has(poKey(poNumber, clientGstin)), draftId: runId, fileUrl: member?.fileUrl ?? null, fileRemoved: !!member?.fileRemovedAt,
    // Where it goes (Blinkit / Hyperpure each have several warehouses and dark stores): its short place name; the address
    // as read off the PO, on one line, is kept for the hover.
    deliveryAddress: String(member?.deliveryAddress ?? '').replace(/\s+/g, ' ').trim() || null,
    deliveryPlace: deliveryPlace(member?.deliveryAddress), deliveryPin: deliveryPin(member?.deliveryAddress) }
}

// Many POs' lines in one go, for a packing list that clubs POs across clients and days (Shobhit 2026-12-10): one
// open-demand pass shared by all, each PO in order. A PO that is no longer found comes back with lines: null.
export const BATCH_MAX = 150
export async function poLinesBatch(orgId: string, tz: string, now: Date, pos: { poNumber: string; clientGstin: string; draftId?: string }[]) {
  const memo: { demand?: ReturnType<typeof openDemand> } = {}
  const out: { poNumber: string; clientGstin: string; lines: PoLine[] | null }[] = []
  for (const p of pos) out.push({ poNumber: p.poNumber, clientGstin: p.clientGstin, lines: (await poLines(orgId, tz, now, p.poNumber, p.clientGstin, p.draftId, memo))?.lines ?? null })
  return out
}
