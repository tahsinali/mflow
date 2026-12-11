import { isVoidReason, shippedCheck } from '../services/cancelShipped'
import { skipDates } from '../services/poLineSkip'
import { Router } from 'express'
import Challan from '../models/Challan'
import ProductionJob from '../models/ProductionJob'
import PackTally from '../models/PackTally'
import Organization from '../models/Organization'
import { requireAuth, hasRole, hasWorkflowMoneyAccess } from '../middleware/auth'
import { assignChallanNo } from '../services/challanNumber'
import { gstMode } from '../services/gst'
import { completeDispatchTask } from '../services/taskEngine'
import { recordDispatch } from '../services/finishedGoods'
import { upsertReceivableForChallan, reconcileReceivableCreditForPo } from '../services/accountEntries'
import { dispatchedToPo, orderedForPoBySku, dispatchedTotalByJob, validateDispatchLines, refreshJobDispatchState, closeMemberPo, draftForMemberPo, isPoClosed } from '../services/dispatchOps'
import { maybeCompletePoByNumber } from '../services/poExpiry'
import Invoice from '../models/Invoice'
import ImportedInvoice from '../models/ImportedInvoice'
import { issueInvoice, snapshotOf } from '../services/invoiceIssue'
import { renderInvoicePdf, renderInvoicesPdf } from '../services/invoicePdf'
import { preparePoDispatch, commitPoDispatch, prepareAmend, commitAmend, DispatchError, orgGstinOf, parseDispatchedAt } from '../services/poInvoiceDispatch'
import { buildDispatchHistory } from '../services/dispatchHistory'
import { reReconcilePoGrn, removeGrnDoc, moveGrnDoc } from '../services/grnReceipt'
import { lineValue } from '../services/grnReconcile'
import { resolvePoForClient } from '../services/grnMatch'
import GrnReceipt from '../models/GrnReceipt'
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import { productName } from '../services/productName'
import { PLANNER_EDIT_ROLES } from './planner'
import { shortNameMap } from '../services/clientShortNames'
import { getPoDispatchLines } from '../services/poDispatchDetail'
import { openPoBook, recentlyClosedPos, closePos, reopenMemberPo } from '../services/openPoBook'
import { CLOSE_REASON_LABELS, isPickableReason } from '../services/closeReasons'
import { forgetPlannerOrders } from '../services/plannerBoard'
import { plannerToday } from '../services/plannerBoard'
import { syncChallanStock } from '../services/dispatchBackflush'

const router = Router()
// Who can create/operate a challan — must match the nav (frontend nav/navItems.ts "Create Challan").
const CHALLAN_ROLES = ['supervisor', 'ops_manager', 'plant_manager', 'quality_manager']
const MANAGER_ROLES = ['plant_manager', 'ops_manager', 'quality_manager']
const canOperate = (res: any) => CHALLAN_ROLES.some(r => hasRole(res, r))
const canManage = (res: any) => MANAGER_ROLES.some(r => hasRole(res, r))

// Challan history: date-filtered list of all challans (any status), newest first. Mirrors the PO
// viewer. Registered before /:id so the literal path isn't captured as an :id.
router.get('/list', requireAuth, async (req, res) => {
  const orgId = res.locals.orgId
  const q: Record<string, unknown> = { orgId }
  const range: Record<string, Date> = {}
  const f = req.query.from ? new Date(String(req.query.from)) : null
  const t = req.query.to ? new Date(String(req.query.to)) : null
  if (f && !isNaN(f.getTime())) range.$gte = f
  if (t && !isNaN(t.getTime())) range.$lte = t
  if (Object.keys(range).length) q.createdAt = range
  const challans = await Challan.find(q).sort({ createdAt: -1 }).limit(500)
    .select('challanNo poNumbers clientName status invoiceNo createdAt dispatchedAt lines').lean()
  const rows = challans.map((c: any) => ({
    _id: String(c._id), challanNo: c.challanNo ?? null, poNumbers: c.poNumbers ?? [],
    clientName: c.clientName ?? null, status: c.status, invoiceNo: c.invoiceNo ?? null,
    createdAt: c.createdAt, dispatchedAt: c.dispatchedAt ?? null,
    units: (c.lines ?? []).reduce((s: number, l: any) => s + (l.dispatchedUnits ?? 0), 0),
  }))
  res.json({ rows })
})

// List challans (most recent first).
router.get('/', requireAuth, async (_req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const items = await Challan.find({ orgId: res.locals.orgId }).sort({ updatedAt: -1 }).limit(200)
  res.json(items)
})

// Discrepancy GRN receipts for the ops-manager board. MUST precede GET /:id (route-shadow guard).
router.get('/discrepancies', requireAuth, async (_req, res) => {
  if (!canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const [items, shortNames] = await Promise.all([
    GrnReceipt.find({ orgId, status: 'discrepancy' }).sort({ updatedAt: -1 }).limit(200).lean(),
    shortNameMap(orgId),
  ])
  res.json(items.map(it => ({ ...it, clientShortName: shortNames.get(it.clientGstin as string) ?? null })))
})

// #5: GRN reconciliation list — one row per per-PO GrnReceipt, paginated (25/page) with search by
// PO number / client. Each row carries dispatched (invoiced) value, GRN value, and the variance, so
// reconciliation has a persistent home (not just the ephemeral challan screen). Managers + operators.
router.get('/grn-list', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const PAGE_SIZE = 25
  const page = Math.max(1, Number(req.query.page) || 1)
  const q = String(req.query.q ?? '').trim()
  const filter: Record<string, unknown> = { orgId }
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ poNumber: rx }, { clientName: rx }, { clientGstin: rx }]
  }
  const total = await GrnReceipt.countDocuments(filter)
  const receipts = await GrnReceipt.find(filter).sort({ updatedAt: -1 })
    .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean()
  const rows = (receipts as any[]).map(r => ({
    _id: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName ?? null,
    status: r.status, grnCount: (r.grns as any[])?.length ?? 0,
    grnValue: r.reconciliation ? Number(r.reconciliation.totalReceivedValue) : null,
    dispatchedValue: r.reconciliation ? Number(r.reconciliation.totalInvoiced) : null,
    variance: r.reconciliation ? Number(r.reconciliation.totalValueVariance) : null,
    updatedAt: r.updatedAt,
  }))
  res.json({ rows, page, pageSize: PAGE_SIZE, total, totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)) })
})

// GRN overview — the full dispatched-PO universe (from buildDispatchHistory) LEFT-JOINed with each PO's
// GrnReceipt, so this one list surfaces BOTH received GRNs and POs still MISSING a GRN. Every dispatched
// member PO appears exactly once, classified as: missing (dispatched, no GRN yet), discrepancy (GRN in,
// values don't tie out), or reconciled (GRN in, ties out). Numbers come from ONE source (dispatch
// history) so dispatched/received/variance never drift; the GrnReceipt only supplies status + id (for the
// parse drill-down) + doc count. Returned unpaginated — the client filters/sorts/paginates for instant
// response (a few hundred POs). Managers + operators. Scoped to the caller's org.
router.get('/grn-overview', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  // from/to are epoch-ms bounds from the frontend's window preset (month/30d/90d/FY/custom); absent for
  // 'All'. Passed straight through to buildDispatchHistory so the page only ever fetches the window shown.
  const parseMs = (v: unknown): Date | undefined => {
    if (typeof v !== 'string' || !v) return undefined
    const ms = Number(v)
    const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined
    return d && !isNaN(d.getTime()) ? d : undefined
  }
  const from = parseMs(req.query.from)
  const to = parseMs(req.query.to)
  // Client narrowing happens IN the query (see buildDispatchHistory's clientName opt), not in the
  // browser — one client (or a few) is the common view and the org's other POs are pure waste on the wire.
  // ?client= may repeat: several clients combined. Capped so a request can't build a huge $in.
  const clientList = (Array.isArray(req.query.client) ? req.query.client : [req.query.client])
    .filter((c): c is string => typeof c === 'string' && !!c.trim()).map(c => c.trim()).slice(0, 50)
  const clientName = clientList.length ? clientList : undefined
  const [history, shortNameByGstin, org, allClients] = await Promise.all([
    buildDispatchHistory(orgId, from, to, { includeUndispatchedInWindow: true, clientName }),
    shortNameMap(orgId),
    Organization.findOne({ slug: orgId }).select('company.gstin').lean() as Promise<any>,
    // The dropdown's options must span every client, not just the one currently selected — otherwise
    // narrowing server-side would strand the user with no way to switch away. Cheap distinct.
    PoDraft.distinct('clientName', { orgId, status: { $ne: 'discarded' } }) as Promise<string[]>,
  ])
  const orgGstin = org?.company?.gstin ?? null
  const key = (po: string, gstin: string) => `${po}|||${gstin}`
  const allPos = [...new Set(history.map(h => h.poNumber))]
  // Every fetch below is scoped to the POs actually in view (the windowed history), not an unbounded
  // org-wide fetch — and the four independent ones fire together instead of one-at-a-time (each extra
  // sequential round trip to Atlas is real added latency; the window filter shrinks allPos but that
  // saving was previously being spent again on a serial query chain).
  const [receipts, drafts, skus, jobPoRows, invoices, imported, challanInv] = allPos.length
    ? await Promise.all([
        GrnReceipt.find({ orgId, poNumber: { $in: allPos } }).select('poNumber clientGstin status grns').lean(),
        PoDraft.find({ orgId, 'sourcePos.poNumber': { $in: allPos }, status: { $ne: 'discarded' } })
          .select('clientGstin sourcePos.poNumber sourcePos.clientGstin sourcePos.fileUrl sourcePos.fileRemovedAt sourcePos.lines.clientSku sourcePos.lines.qty sourcePos.lines.unitPrice sourcePos.lines.gstRate sourcePos.lines.packSizeGrams').lean(),
        ClientSkuMapping.find({ orgId }).select('clientGstin clientSku packSizeGrams').lean(),
        ProductionJob.find({ orgId, poNumber: { $in: allPos } }).select('_id poNumber').lean(),
        // Invoice numbers per PO, so the search box finds a PO by its invoice (Tahsin 2026-11-03): MFlow's own
        // (MS…), the old sheet's imported ones, and any external number keyed on the challan.
        Invoice.find({ orgId, poNumber: { $in: allPos } }).select('invoiceNo poNumber clientGstin').lean(),
        ImportedInvoice.find({ orgId, poNumber: { $in: allPos } }).select('invoiceNo poNumber clientGstin').lean(),
        Challan.find({ orgId, poNumbers: { $in: allPos } }).select('invoiceNo externalInvoiceNo poNumbers clientGstin').lean(),
      ])
    : [[], [], [], [], [], [], []]
  const invoiceNos = new Map<string, Set<string>>()
  const addInv = (po: string | null | undefined, gstin: string | null | undefined, no: string | null | undefined) => {
    if (!po || !no) return
    const k = key(po, String(gstin ?? '')), set = invoiceNos.get(k) ?? new Set<string>()
    set.add(String(no)); invoiceNos.set(k, set)
  }
  for (const i of [...(invoices as any[]), ...(imported as any[])]) addInv(i.poNumber, i.clientGstin, i.invoiceNo)
  for (const c of challanInv as any[]) for (const po of (c.poNumbers as string[] ?? [])) { addInv(po, c.clientGstin, c.invoiceNo); addInv(po, c.clientGstin, c.externalInvoiceNo) }
  const byPo = new Map((receipts as any[]).map(r => [key(r.poNumber, r.clientGstin), r]))
  // The PO's own PDF (kept 30 days), by PO number — what the client sent, to cross-check against.
  const poFile = new Map<string, { url: string | null; removed: boolean }>()
  for (const d of drafts as any[]) for (const sp of (d.sourcePos as any[] ?? [])) {
    if (sp.poNumber && (sp.fileUrl || sp.fileRemovedAt)) poFile.set(sp.poNumber, { url: sp.fileUrl ?? null, removed: !sp.fileUrl && !!sp.fileRemovedAt })
  }
  // Lookups for the quality funnel in three bases (Units / Kg / ₹):
  //  • priceMap  (po|||sku → ₹/unit) + gstRateMap (po|||sku → %): PRIMARY from the PO ORDER — it prices
  //    every SKU regardless of which shipment (or whether) it dispatched in; a GRN can acknowledge a SKU
  //    that shipped on a different load, so pricing off one dispatch would miss it. Dispatch sell
  //    price/rate is a FALLBACK for a shipped-not-ordered SKU.
  //  • gramMap   (gstin|||sku → net grams/unit): from order lines, backfilled from the SKU master (ClientSkuMapping).
  //  • demandByPo(po|||gstin → ordered {units,kg,value}): the funnel's TOP — what the client ORDERED.
  // ₹ is GST-INCLUSIVE throughout (same taxSplit() math as dispatchedValue/receivedValue/MLOT) so every
  // money figure on this page ties to one convention — see grnReconcile.ts's lineValue().
  const skuKey = (po: string, sku: string) => `${po}|||${sku}`
  const gramKey = (gstin: string, sku: string) => `${gstin}|||${sku}`
  const priceMap = new Map<string, number>()
  const gstRateMap = new Map<string, number>()
  const gramMap = new Map<string, number>()
  const demandByPo = new Map<string, { units: number; kg: number; value: number }>()
  const dispatchByPo = new Map<string, { units: number; kg: number }>()   // shipped units/kg per PO (value tile = h.dispatchedValue)
  if (allPos.length) {
    // Ordered qty per (PO, gstin, SKU) — kept so demand KG can be computed AFTER gramMap is fully built
    // (a line's own packSizeGrams is usually blank; the real weight comes from the SKU master below).
    const demandLines: { k: string; gstin: string; sku: string; qty: number }[] = []
    for (const d of drafts as any[]) {
      const draftGstin = d.clientGstin as string
      for (const sp of (d.sourcePos as any[] ?? [])) {
        const g = (sp.clientGstin as string) ?? draftGstin
        const mode = gstMode(g, orgGstin)
        const dm = demandByPo.get(key(sp.poNumber, g)) ?? { units: 0, kg: 0, value: 0 }
        for (const l of (sp.lines as any[] ?? [])) {
          const qty = Number(l.qty) || 0, price = Number(l.unitPrice) || 0, rate = Number(l.gstRate) || 0, grams = Number(l.packSizeGrams) || 0
          dm.units += qty; dm.value += lineValue(qty, price, rate, mode)
          if (price > 0 && !priceMap.has(skuKey(sp.poNumber, l.clientSku))) priceMap.set(skuKey(sp.poNumber, l.clientSku), price)
          if (rate > 0 && !gstRateMap.has(skuKey(sp.poNumber, l.clientSku))) gstRateMap.set(skuKey(sp.poNumber, l.clientSku), rate)
          if (grams > 0 && !gramMap.has(gramKey(g, l.clientSku))) gramMap.set(gramKey(g, l.clientSku), grams)
          demandLines.push({ k: key(sp.poNumber, g), gstin: g, sku: l.clientSku, qty })
        }
        demandByPo.set(key(sp.poNumber, g), dm)
      }
    }
    // SKU master fills a net weight for any SKU not present on an order line (e.g. a GRN SKU never ordered).
    for (const s of skus as any[]) {
      const grams = Number(s.packSizeGrams) || 0
      if (grams > 0 && !gramMap.has(gramKey(s.clientGstin, s.clientSku))) gramMap.set(gramKey(s.clientGstin, s.clientSku), grams)
    }
    // Second pass: demand KG now that gramMap has the SKU-master weights.
    for (const dl of demandLines) {
      const kgPer = (gramMap.get(gramKey(dl.gstin, dl.sku)) ?? 0) / 1000
      if (kgPer) demandByPo.get(dl.k)!.kg += dl.qty * kgPer
    }
    // Dispatched challan lines for ALL POs in view — the DISPATCHED funnel tile (units/kg) plus the price/
    // rate fallback (a SKU shipped but not on the order). Lines are attributed per-line: a single-PO challan
    // credits its own PO; otherwise a line follows its job's single-PO poNumber (jobPo) — recovering legacy
    // multi-PO / untagged challans, matching services/dispatchAttribution.ts.
    const dispatchLines: { k: string; gstin: string; sku: string; units: number }[] = []
    const jobPo = new Map(jobPoRows.map((j: any) => [String(j._id), j.poNumber as string]))
    const allPosSet = new Set(allPos)
    // Depends on jobPoRows (its ids feed the $or), so this one can't join the batch above.
    const priced = await Challan.find({
      orgId, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] },
      $or: [{ poNumbers: { $in: allPos } }, { 'lines.jobId': { $in: jobPoRows.map((j: any) => j._id) } }],
    }).select('poNumbers clientGstin lines.clientSku lines.dispatchedUnits lines.unitSellPrice lines.gstRate lines.jobId').lean()
    for (const c of priced as any[]) {
      const pos = (c.poNumbers as string[] | undefined) ?? []
      const singleTaggedPo = pos.length === 1 ? pos[0] : null
      const gstin = c.clientGstin as string
      for (const l of (c.lines as any[] ?? [])) {
        const po = singleTaggedPo ?? jobPo.get(String(l.jobId))            // attribute this line to a PO
        if (!po || !allPosSet.has(po)) continue                            // unattributable / out-of-view → skip
        const dp = dispatchByPo.get(key(po, gstin)) ?? { units: 0, kg: 0 }
        const u = Number(l.dispatchedUnits) || 0, p = Number(l.unitSellPrice) || 0, rate = Number(l.gstRate) || 0
        dp.units += u
        if (p > 0 && !priceMap.has(skuKey(po, l.clientSku))) priceMap.set(skuKey(po, l.clientSku), p)   // fallback only
        if (rate > 0 && !gstRateMap.has(skuKey(po, l.clientSku))) gstRateMap.set(skuKey(po, l.clientSku), rate)   // fallback only
        dispatchLines.push({ k: key(po, gstin), gstin, sku: l.clientSku, units: u })
        dispatchByPo.set(key(po, gstin), dp)
      }
    }
    for (const dl of dispatchLines) {   // dispatched KG now that gramMap is complete
      const kgPer = (gramMap.get(gramKey(dl.gstin, dl.sku)) ?? 0) / 1000
      if (kgPer) dispatchByPo.get(dl.k)!.kg += dl.units * kgPer
    }
  }
  const round1 = (n: number) => Math.round(n * 10) / 10
  const trip = (o: { units: number; kg: number; value: number }) => ({ units: Math.round(o.units), kg: round1(o.kg), value: Math.round(o.value) })
  const rows = history.map(h => {
    const rec = byPo.get(key(h.poNumber, h.clientGstin))
    // GRN parsed lines → received (accepted+damaged+rejected) / damaged / rejected, each in Units / Kg / ₹.
    // Kg needs a pack weight and ₹ a price; a line missing either contributes 0 to THAT basis only — Units
    // is always complete. `acc` is the GRN-RECD total (the frontend derives ACCEPTED = recd − dmg − rej).
    const acc = { units: 0, kg: 0, value: 0 }, dmg = { units: 0, kg: 0, value: 0 }, rej = { units: 0, kg: 0, value: 0 }
    const mode = gstMode(h.clientGstin, orgGstin)
    if (rec) for (const g of (rec.grns as any[] ?? [])) for (const l of (g.parsedLines as any[] ?? [])) {
      const rq = Number(l.receivedQty) || 0, dq = Number(l.damagedQty) || 0, jq = Number(l.rejectedQty) || 0
      const price = priceMap.get(skuKey(h.poNumber, l.clientSku)) ?? 0
      const rate = gstRateMap.get(skuKey(h.poNumber, l.clientSku)) ?? 0
      const kgPer = (gramMap.get(gramKey(h.clientGstin, l.clientSku)) ?? 0) / 1000
      acc.units += rq; acc.kg += rq * kgPer; acc.value += lineValue(rq, price, rate, mode)
      dmg.units += dq; dmg.kg += dq * kgPer; dmg.value += lineValue(dq, price, rate, mode)
      rej.units += jq; rej.kg += jq * kgPer; rej.value += lineValue(jq, price, rate, mode)
    }
    const dRaw = demandByPo.get(key(h.poNumber, h.clientGstin)) ?? { units: 0, kg: 0, value: 0 }
    const shipRaw = dispatchByPo.get(key(h.poNumber, h.clientGstin)) ?? { units: 0, kg: 0 }
    // Columns use h.dispatchedValue / h.receivedValue (GST-INCLUSIVE, snapshot-aware for closed POs) — the
    // authoritative money figures shared with MLOT / AR / closeout. (Item 7 — making the ex-GST funnel tiles
    // tie out to these incl-GST columns — is a deliberate follow-up: it needs the tiles moved to incl-GST
    // AND the PO-ZERO snapshot path preserved, so it's not folded in here.)
    const variance = Math.round(h.dispatchedValue - (h.receivedValue ?? 0))
    // Status is derived so the badge can NEVER contradict the columns beside it. With NO GrnReceipt we
    // split by whether the PO has actually shipped: a recorded dispatch but no GRN back = awaiting_grn
    // (the chase list); nothing dispatched yet = awaiting_dispatch (not shipped, so no GRN is due). WITH a
    // GRN: its stored recon can read "reconciled" while acknowledging ₹0 (it reconciled before the dispatch
    // existed, tying 0-against-0) — so derive from the numbers: engine flagged a per-SKU gap OR received
    // value materially misses dispatched (>₹1) → discrepancy; else reconciled.
    const dispatched = h.dispatchedAt != null || h.dispatchedValue > 0
    const grnStatus: 'awaiting_dispatch' | 'awaiting_grn' | 'discrepancy' | 'reconciled' =
      !rec ? (dispatched ? 'awaiting_grn' : 'awaiting_dispatch')
        : (rec.status === 'discrepancy' || Math.abs(variance) > 1) ? 'discrepancy'
        : 'reconciled'
    return {
      poNumber: h.poNumber, clientGstin: h.clientGstin, clientName: h.clientName,
      draftId: h.draftId,
      clientShortName: shortNameByGstin.get(h.clientGstin) ?? null,
      poStatus: h.status, closeReason: h.closeReason,
      poState: h.poState, poStateNote: h.poStateNote,
      dispatchedValue: h.dispatchedValue,
      receivedValue: h.receivedValue,                 // null when no GRN
      variance,
      grnStatus,
      grnReceiptId: rec ? String(rec._id) : null,
      grnCount: rec ? (rec.grns as any[] ?? []).length : 0,
      // When the latest GRN reached MFlow (emailed-in or uploaded) — to cross-check against the inbox.
      grnReceivedAt: rec ? ((rec.grns as any[] ?? []).map(g => g.uploadedAt).filter(Boolean).sort((a: Date, b: Date) => +new Date(b) - +new Date(a))[0] ?? null) : null,
      demand: trip(dRaw), dispatched: trip({ ...shipRaw, value: h.dispatchedValue }),
      accepted: trip(acc), damaged: trip(dmg), rejected: trip(rej),
      poReceivedAt: h.poReceivedAt,
      mlotTotal: h.mlotTotal, mlotProvisional: h.mlotProvisional,
      dispatchedAt: h.dispatchedAt, dispatchTargetDate: h.dispatchTargetDate,
      poFileUrl: poFile.get(h.poNumber)?.url ?? null, poFileRemoved: poFile.get(h.poNumber)?.removed ?? false,
      invoiceNos: [...(invoiceNos.get(key(h.poNumber, h.clientGstin)) ?? [])].sort(),
    }
  })
  const counts = {
    all: rows.length,
    awaiting_dispatch: rows.filter(r => r.grnStatus === 'awaiting_dispatch').length,
    awaiting_grn: rows.filter(r => r.grnStatus === 'awaiting_grn').length,
    discrepancy: rows.filter(r => r.grnStatus === 'discrepancy').length,
    reconciled: rows.filter(r => r.grnStatus === 'reconciled').length,
  }
  // Dispatcher is a WORKFLOW screen: the people working it raise the invoices and reconcile the GRNs,
  // so they see what they are shipping and what came back. Analytics ₹ stays restricted separately.
  const money = hasWorkflowMoneyAccess(res)
  const zeroTrip = (t: { units: number; kg: number; value: number }) => ({ ...t, value: 0 })
  const outRows = money ? rows : rows.map(r => ({
    ...r, dispatchedValue: 0, receivedValue: r.receivedValue == null ? null : 0, variance: 0,
    mlotTotal: null, mlotProvisional: false,
    demand: zeroTrip(r.demand), dispatched: zeroTrip(r.dispatched), accepted: zeroTrip(r.accepted),
    damaged: zeroTrip(r.damaged), rejected: zeroTrip(r.rejected),
  }))
  res.json({
    rows: outRows, counts, moneyAccess: money,
    clients: (allClients ?? []).filter(Boolean).sort((a, b) => a.localeCompare(b)),
  })
})

// GRN detail — every ingested GRN document on a per-PO receipt, with the lines parsed off each PDF
// (SKU / batch / received / damaged / rejected) plus its source PDF link, so an operator can open the
// original and cross-check that the parse is correct. Two segments (`/grn-list/:id`) so it never shadows
// or is shadowed by the single-segment `GET /:id`. Managers + operators. Scoped to the caller's org.
router.get('/grn-list/:id', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const r = await GrnReceipt.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!r) return res.status(404).json({ error: 'not_found' })
  // Client SKUs are opaque ('SKU253723408'): show the product, with its pack size ('Sharbati Atta 1 kg'). This
  // client's mapping first; the same code under another of the org's GSTINs as a fallback (a new GSTIN of a known client).
  const skus = [...new Set((r.grns as any[] ?? []).flatMap(g => (g.parsedLines as any[] ?? []).map(l => l.clientSku)))]
  const maps = skus.length ? await ClientSkuMapping.find({ orgId: res.locals.orgId, clientSku: { $in: skus } }).select('clientGstin clientSku productLabel packSizeGrams').lean() as any[] : []
  const nameOf = new Map<string, string>()
  for (const m of maps.sort((a, b) => Number(a.clientGstin === r.clientGstin) - Number(b.clientGstin === r.clientGstin))) { const n = productName(m.productLabel, m.packSizeGrams); if (n) nameOf.set(m.clientSku, n) }
  res.json({
    _id: String(r._id), poNumber: r.poNumber, clientGstin: r.clientGstin, clientName: r.clientName ?? null,
    status: r.status,
    grns: (r.grns as any[] ?? []).map(g => ({
      fileHash: g.fileHash, uploadedAt: g.uploadedAt, uploadedByName: g.uploadedByName ?? null,
      fileUrl: g.fileUrl ?? null, fileRemovedAt: g.fileRemovedAt ?? null, parsedPoNumber: g.parsedPoNumber ?? null,
      source: g.source ?? 'upload', sourceEmailFrom: g.sourceEmailFrom ?? null,
      parsedLines: (g.parsedLines as any[] ?? []).map(l => ({
        clientSku: l.clientSku, productName: nameOf.get(l.clientSku) ?? null, batchCode: l.batchCode ?? null, receivedQty: l.receivedQty,
        damagedQty: l.damagedQty ?? null, rejectedQty: l.rejectedQty ?? null,
      })),
    })),
    reconciliation: r.reconciliation ?? null,
  })
})

// Remove ONE ingested GRN document from a receipt (undo an accidental/duplicate commit), then re-reconcile
// the PO. Body: { fileHash }. If it was the last GRN the receipt is deleted and the PO reverts to
// 'dispatched'. Managers + operators; org-scoped inside removeGrnDoc.
router.post('/grn-list/:id/remove', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const fileHash = String(req.body?.fileHash ?? '').trim()
  if (!fileHash) return res.status(400).json({ error: 'file_hash_required' })
  try {
    const r = await removeGrnDoc(res.locals.orgId, String(req.params.id), fileHash)
    if (!r.ok) return res.status(r.error === 'not_found' || r.error === 'grn_not_found' ? 404 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[grn remove]', err)
    res.status(400).json({ error: 'grn_remove_failed' })
  }
})

// Re-point ONE already-filed GRN document to a different PO (undo a wrong-PO match without losing the
// parsed document/losing history via remove+reupload). Body: { fileHash, poNumber, clientGstin }.
// Managers + operators; org-scoped inside moveGrnDoc.
router.post('/grn-list/:id/move', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const fileHash = String(req.body?.fileHash ?? '').trim()
  const typedPoNumber = String(req.body?.poNumber ?? '').trim()
  const clientGstin = String(req.body?.clientGstin ?? '').trim()
  if (!fileHash || !typedPoNumber || !clientGstin) return res.status(400).json({ error: 'bad_request' })
  try {
    // Canonicalize the typed destination against the org's real POs — same guard as manual commit, so
    // "move" can't create the exact orphan-PO mistake it exists to fix.
    const poNumber = await resolvePoForClient(res.locals.orgId, clientGstin, typedPoNumber)
    if (!poNumber) return res.status(400).json({ error: 'po_not_found' })
    const r = await moveGrnDoc(res.locals.orgId, String(req.params.id), fileHash, poNumber, clientGstin)
    if (!r.ok) return res.status(r.error === 'not_found' || r.error === 'grn_not_found' ? 404 : 400).json({ error: r.error })
    res.json(r)
  } catch (err) {
    console.error('[grn move]', err)
    res.status(400).json({ error: 'grn_move_failed' })
  }
})

// Batch finalize: validate both caps (per-PO over-ordered, per-SKU over-packed) across a batch of DRAFT
// challans (one per member PO of a run), dispatch each (invoice no, gstMode, FG effects, cumulative job
// flip, task completion), and — if close — close each distinct member PO. Declared BEFORE /:id routes
// so Express doesn't capture "finalize" as an :id.
router.post('/finalize', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const ids = Array.isArray(req.body?.challanIds) ? req.body.challanIds.map(String) : []
  const close = req.body?.close === true
  // Selective per-PO close: close only these member POs after dispatch (the Review page's per-PO
  // "fully shipped" checkboxes). `close: true` still closes the whole batch (kept for compatibility).
  const closeSet = Array.isArray(req.body?.closePoNumbers) ? new Set(req.body.closePoNumbers.map(String)) : null
  // Optional back-dated dispatch: managers entering records late. Accept a date, reject a clearly
  // future one (tolerate today's date regardless of timezone), else default to now.
  let dispatchedAt = new Date()
  if (req.body?.dispatchedAt != null) {
    const d = new Date(req.body.dispatchedAt)
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'bad_dispatch_date' })
    if (d.getTime() > Date.now() + 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'future_dispatch_date' })
    dispatchedAt = d
  }
  if (!ids.length) return res.status(400).json({ error: 'no_challans' })
  // Invoice number is REQUIRED: it's the reference customers/accounts use to match a receivable to a
  // payment on the Cash Flow page. Fail fast before touching any challan.
  const externalInvoiceNo = typeof req.body?.externalInvoiceNo === 'string' ? req.body.externalInvoiceNo.trim() : ''
  if (!externalInvoiceNo) return res.status(400).json({ error: 'invoice_required' })
  const challans = await Challan.find({ _id: { $in: ids }, orgId, status: 'draft' })
  if (challans.length !== ids.length) return res.status(404).json({ error: 'not_found' })

  // Reject if any target member PO is closed. A closed PO takes no manual dispatch — reopen it first (Open POs → Recently closed). A GRN arriving still records its dispatch (grnDispatchRecognition), which doesn't come through here.
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    if (po && await isPoClosed(orgId, po, c.get('clientGstin'))) return res.status(409).json({ error: 'po_closed', poNumber: po })
  }

  // Build validation entries (both caps).
  // filter(Boolean): skip job-less GRN-recognized lines (jobId: null) so "null" never reaches the ObjectId cast.
  const jobIds = [...new Set(challans.flatMap(c => (c.get('lines') as any[]).map(l => l.jobId).filter(Boolean).map(String)))]
  const jobs = await ProductionJob.find({ orgId, _id: { $in: jobIds } }).select('packedUnits').lean()
  // The production cap uses whichever is HIGHER: job.packedUnits (the terminal-task snapshot) or the
  // live PackTally sum. A job dispatched via the per-PO detail page's live suggestion (decision #10)
  // may not have completed its terminal task yet, so packedUnits alone would wrongly cap it at 0/stale
  // — for an already-done job the two numbers are equal (packedUnits IS that sum), so this is a no-op there.
  const liveTallies = jobIds.length
    ? await PackTally.find({ orgId, jobId: { $in: jobIds }, taskType: 'packer_box_and_carton' }).select('jobId count').lean()
    : []
  const liveByJob = new Map<string, number>()
  for (const t of liveTallies) { const k = String(t.jobId); liveByJob.set(k, (liveByJob.get(k) ?? 0) + (Number(t.count) || 0)) }
  const packedByJob = new Map(jobs.map(j => [String(j._id), Math.max(Number(j.packedUnits) || 0, liveByJob.get(String(j._id)) ?? 0)]))
  const alreadyByJob = await dispatchedTotalByJob(orgId, jobIds)
  const entries: any[] = []
  for (const c of challans) {
    const po = ((c.get('poNumbers') as string[]) ?? [])[0]
    const clientGstin = c.get('clientGstin') as string
    const draft = po ? await draftForMemberPo(orgId, po, clientGstin) : null
    const ordered = draft ? orderedForPoBySku(draft, po) : new Map<string, number>()
    const dispToPo = po ? await dispatchedToPo(orgId, po, clientGstin) : new Map<string, number>()
    for (const l of (c.get('lines') as any[])) {
      const entered = Number(l.dispatchedUnits) || 0
      const remainingOrdered = (ordered.get(l.clientSku) ?? Infinity) - (dispToPo.get(l.clientSku) ?? 0)
      // The production cap only means something for a line that names a job. A job-free line — the
      // normal case now — is capped by the ORDER alone. Infinity here, not 0: an absent production
      // record is "unknown", and treating unknown as nothing packed is exactly what blocked dispatch.
      // Each job-free line is keyed separately so they can't be summed against one shared cap.
      const jobKey = l.jobId ? String(l.jobId) : `nojob:${c._id}:${l.clientSku}`
      const remainingPacked = l.jobId
        ? (packedByJob.get(String(l.jobId)) ?? Infinity) - (alreadyByJob.get(String(l.jobId)) ?? 0)
        : Infinity
      entries.push({ jobId: jobKey, poNumber: po, clientSku: l.clientSku, entered, remainingOrdered, remainingPacked })
    }
  }
  const v = validateDispatchLines(entries)
  if (!v.ok) return res.status(409).json({ error: 'validation', violations: v.violations })

  // Pricing gate: check EVERY challan in the batch before mutating ANY of them, so a later challan
  // missing pricing can't 400 after an earlier one has already been dispatched (non-atomic partial
  // dispatch). Reuses the in-memory `challans` array — no extra DB query.
  const missingSkus = new Set<string>()
  for (const c of challans) {
    for (const l of (c.get('lines') as any[])) {
      if (l.unitSellPrice == null || l.gstRate == null || !l.hsn) missingSkus.add(l.clientSku)
    }
  }
  if (missingSkus.size) return res.status(400).json({ error: 'pricing_missing', skus: [...missingSkus] })

  // Dispatch each challan.
  const org = await Organization.findOne({ slug: orgId })
  const orgGstin = org?.get('company')?.gstin
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined
  for (const c of challans) {
    // Dispatch is bookkeeping-only now — no GST invoice is issued, so no invoiceNo is assigned. The
    // required externalInvoiceNo is the customer/accounting reference used to reconcile the receivable.
    c.set({ gstMode: gstMode(c.get('clientGstin'), orgGstin), status: 'dispatched', dispatchedBy: res.locals.uid, dispatchedAt,
            externalInvoiceNo, ...(ewayBillNo ? { ewayBillNo } : {}) })
    await c.save()
    // AR: a dispatched challan becomes an open receivable (due = dispatch date + client terms).
    try { await upsertReceivableForChallan(orgId, c.toObject()) } catch (e) { console.error('[ar gen] non-fatal:', e) }
    try { await syncChallanStock(orgId, c._id) } catch (e) { console.error('[dispatch backflush] non-fatal:', e) }
    for (const l of (c.get('lines') as any[])) {
      // Job-side effects only exist where a job does. A job-free line ships units nobody booked into
      // FG, so there is no lot to debit, no job state to refresh and no floor task to close — the
      // challan itself is the whole record of the shipment.
      if (!l.jobId) continue
      try { await recordDispatch(orgId, l.jobId, Number(l.dispatchedUnits) || 0, c._id, res.locals.uid, dispatchedAt) } catch (e) { console.error('[recordDispatch] non-fatal:', e) }
      await refreshJobDispatchState(orgId, String(l.jobId))
      try { await completeDispatchTask(orgId, String(l.jobId), res.locals.uid) } catch (e) { console.error('[completeDispatchTask] non-fatal:', e) }
    }
  }

  // Re-reconcile any GRN already on a PO we just dispatched — a GRN auto-filed from email before this
  // dispatch was recorded reconciled against nothing; now the dispatch exists, recompute it. BEFORE the
  // close block so closeMemberPo snapshots the corrected received value. No-op for POs with no GRN.
  for (const kv of new Set(challans.map(c => `${((c.get('poNumbers') as string[]) ?? [])[0]}|||${c.get('clientGstin')}`))) {
    const [po, g] = kv.split('|||')
    if (!po) continue
    try { await reReconcilePoGrn(orgId, po, g) } catch (e) { console.error('[grn re-reconcile] non-fatal:', e) }
  }

  // Close the whole batch (close:true) or just the selected member POs (closePoNumbers).
  let closedCount = 0
  if (close || closeSet) {
    const seen = new Set<string>()
    for (const c of challans) {
      const po = ((c.get('poNumbers') as string[]) ?? [])[0]; const g = c.get('clientGstin') as string
      if (!po) continue
      if (!close && closeSet && !closeSet.has(po)) continue
      const key = `${po}|${g}`; if (seen.has(key)) continue; seen.add(key)
      const draft = await draftForMemberPo(orgId, po, g)
      if (draft) { await closeMemberPo(orgId, String(draft._id), po, g, res.locals.uid); closedCount++ }
    }
  }
  // NO makeup spawning here. Dispatch records the state of what was produced; it does not produce.
  // Every quantity-bearing stage already spawns its own balance child eagerly (taskEngine's
  // maybeSpawnStageMakeup), and the terminal packer_box_and_carton stage — which can never be part of
  // a consolidated run — feeds the cumulative core the identical survivedUnits this call used to
  // (targetUnits - shortfallUnits IS packedUnits). So this was a guaranteed no-op on every live path,
  // and worse: voidMakeupChild decrements makeupSpawnedUnits, so re-running it here RESURRECTED a
  // makeup child a manager had deliberately voided. Removed 2026-08-27.

  // Auto-close a PO once every ITEM on it is delivered. Keyed by PO, not by job: a dispatch is recorded
  // against the order and its lines usually carry no job, so the old `for (const jobId of jobIds)` loop
  // ran zero times (jobIds is .filter(Boolean)) and a fully-delivered PO sat open forever.
  // maybeCompletePoByNumber skips a PO that is already closed, so POs just closed above are left alone.
  for (const kv of new Set(challans.map(c => `${((c.get('poNumbers') as string[]) ?? [])[0]}|||${c.get('clientGstin')}`))) {
    const [po, g] = kv.split('|||')
    if (!po) continue
    try { await maybeCompletePoByNumber(orgId, po, g) } catch (e) { console.error('[maybeCompletePo] non-fatal:', e) }
  }
  // AR: after any close (explicit or auto), net each touched PO's receivable down to its GRN value.
  // Self-gates on closed+GRN, so calling it for every PO in the batch is safe (no-op otherwise).
  for (const kv of new Set(challans.map(c => `${((c.get('poNumbers') as string[]) ?? [])[0]}|||${c.get('clientGstin')}`))) {
    const [po, g] = kv.split('|||')
    if (!po) continue
    try { await reconcileReceivableCreditForPo(orgId, po, g) } catch (e) { console.error('[ar credit] non-fatal:', e) }
  }
  res.json({ ok: true, dispatched: challans.length, closed: closedCount })
})

// Per-PO dispatch detail (spec §2): every SKU line attributed to this PO, with a live-PackTally
// "ship now" suggestion capped at what's actually still owed — reads real-time progress instead of
// waiting for the packing task to be marked done (the thing that made a mostly-packed PO invisible).
router.get('/po-dispatch-lines', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = String(req.query.poNumber ?? '').trim()
  const clientGstin = String(req.query.clientGstin ?? '').trim()
  if (!poNumber || !clientGstin) return res.status(400).json({ error: 'missing_params' })
  try {
    const [detail, skipped] = await Promise.all([getPoDispatchLines(res.locals.orgId, poNumber, clientGstin), skipDates(res.locals.orgId, poNumber, clientGstin)])
    // Lines marked Will not ship on the Incoming demand tab: greyed with a warning, never blocked (Tahsin 2026-11-20).
    res.json({ ...detail, lines: detail.lines.map(l => ({ ...l, wontShipOn: skipped.get(l.clientSku)?.toISOString() ?? null })) })
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'po_not_found') return res.status(404).json({ error: 'po_not_found' })
    console.error('[po-dispatch-lines]', err)
    res.status(400).json({ error: 'po_dispatch_lines_failed' })
  }
})

// Create ONE draft challan for this PO with the operator's own "ship now" quantities (not defaulted
// from job.packedUnits) — the detail page's single consolidated dispatch (decision #9). The caller
// finalizes it immediately after via the existing POST /finalize, unchanged — this only replaces how
// the DRAFT gets its line quantities, everything downstream (validation, AR, FG debit, auto-close,
// makeup) is the same already-correct path every other dispatch surface uses.
router.post('/po-draft', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const inLines = Array.isArray(req.body?.lines) ? req.body.lines : []
  if (!poNumber || !clientGstin || !inLines.length) return res.status(400).json({ error: 'invalid_value' })
  try {
    // A closed PO takes no manual dispatch — reopen it first (Open POs → Recently closed). A GRN arriving still records its dispatch (grnDispatchRecognition), which doesn't come through here.
    if (await isPoClosed(orgId, poNumber, clientGstin)) return res.status(409).json({ error: 'po_closed' })
    const { header, lines } = await getPoDispatchLines(orgId, poNumber, clientGstin)
    const bySku = new Map(lines.map(l => [l.clientSku, l]))
    // One entry per SKU: how many are going out now, and the batch they came from. A part shipment is
    // ordinary — the only ceiling is what the PO still owes.
    const wanted = new Map<string, { units: number; batchCode: string }>()
    for (const l of inLines) {
      const sku = String(l?.clientSku ?? '')
      const units = Number(l?.units) || 0
      if (!sku || units <= 0) continue
      const prev = wanted.get(sku)
      wanted.set(sku, {
        units: (prev?.units ?? 0) + units,
        batchCode: (typeof l?.batchCode === 'string' ? l.batchCode.trim() : '') || prev?.batchCode || '',
      })
    }
    if (!wanted.size) return res.status(400).json({ error: 'nothing_to_dispatch' })
    const challanLines: any[] = []
    for (const [sku, w] of wanted) {
      const line = bySku.get(sku)
      if (!line) return res.status(400).json({ error: 'sku_not_on_po', clientSku: sku })
      // Never ship more than the PO ordered. /finalize re-checks the same cap at commit.
      if (w.units > line.remainingUnits + 1e-6) {
        return res.status(409).json({ error: 'exceeds_remaining', clientSku: sku, remainingUnits: line.remainingUnits, entered: w.units })
      }
      challanLines.push({
        clientSku: sku, productLabel: line.productLabel,
        batchCode: w.batchCode || null,
        packSizeGrams: line.packSizeGrams, dispatchedUnits: w.units,
        dispatchedWeightKg: line.packSizeGrams ? (w.units * line.packSizeGrams) / 1000 : undefined,
        unitSellPrice: line.unitSellPrice, hsn: line.hsn, gstRate: line.gstRate, coo: line.coo,
      })
    }
    const challan = await Challan.create({
      orgId, clientGstin, clientName: header.clientName, poNumbers: [poNumber],
      challanNo: await assignChallanNo(orgId), lines: challanLines, createdBy: res.locals.uid,
    })
    res.json(challan)
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'po_not_found') return res.status(404).json({ error: 'po_not_found' })
    console.error('[po-draft]', err)
    res.status(400).json({ error: 'po_draft_failed' })
  }
})

// Create Invoice -> Dispatch. ONE action: the operator enters what is going out, and the act of
// raising the tax invoice IS the record of the dispatch. Replaces the old "record the dispatch, then
// type in the invoice number you made elsewhere" flow, where the two could disagree and often did.
//
// Order matters, and it lives in services/poInvoiceDispatch.ts: everything that can fail — the caps,
// the pricing gate, writing the challan, booking the receivable — happens BEFORE the invoice number
// is drawn, because a consumed MS number is a gap in a GST-filed series and cannot be quietly reused.
router.post('/po-invoice', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const inLines = Array.isArray(req.body?.lines) ? req.body.lines : []
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : ''
  const notes = notesOf(req.body?.notes)
  const shipTo = shipToOf(req.body?.shipTo)
  if (!poNumber || !clientGstin || !inLines.length) return res.status(400).json({ error: 'invalid_value' })

  try {
    const prepared = await preparePoDispatch(orgId, poNumber, clientGstin, inLines)
    const out = await commitPoDispatch(orgId, prepared, {
      uid: res.locals.uid, orgGstin: await orgGstinOf(orgId),
      dispatchedAt: parseDispatchedAt(req.body?.dispatchedAt),
      ewayBillNo: ewayBillNo || undefined, notes, shipTo,
    })
    res.json({ ok: true, ...out })
  } catch (err) {
    return dispatchErrorResponse(res, err, '[po-invoice]', 'invoice_failed')
  }
})

// The SAME dispatch, for several POs of ONE client at once. N POs in, N tax invoices out — one per
// PO, each with its own number, challan, receivable and GRN reconciliation. Nothing is merged or
// combined: the only thing the batch shares is the moment of dispatch and, downstream, the single
// PDF the operator sends (GET /invoices/pdf below).
//
// Two invariants make this safe to run as a batch:
//  • ONE client. Mixing clients in one dispatch is always a mis-click — the goods go on different
//    lorries to different GSTINs — and it is checked here as well as in the UI, because the UI's
//    check can be bypassed by hand-editing the URL.
//  • ALL-OR-NOTHING ON VALIDATION. Every PO is prepared (read-only) before any is committed, so a
//    batch where PO #3 is missing a price writes nothing at all rather than leaving POs #1 and #2
//    invoiced and the operator unsure what actually shipped. Once validation passes the commits run
//    in sequence; a failure there is reported with the POs that did go out, since an issued invoice
//    number can never be taken back.
router.post('/po-invoice-bulk', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const ewayBillNo = typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : ''
  const notes = notesOf(req.body?.notes)   // one note for the batch, like the e-way bill: same lorry
  const inPos = Array.isArray(req.body?.pos) ? req.body.pos : []
  if (!clientGstin || !inPos.length) return res.status(400).json({ error: 'invalid_value' })

  // Normalise + de-duplicate the PO list, dropping any with nothing entered against them: selecting
  // four POs and filling in three is an ordinary way to work, not an error.
  const byPo = new Map<string, unknown[]>()
  // Ship To is per PO, not per batch: a NOICE batch can hold POs for different warehouses.
  const shipToByPo = new Map<string, string>()
  for (const p of inPos) {
    const poNumber = typeof p?.poNumber === 'string' ? p.poNumber.trim() : ''
    const lines = Array.isArray(p?.lines) ? p.lines : []
    if (!poNumber) continue
    const st = shipToOf(p?.shipTo)
    if (st) shipToByPo.set(poNumber, st)
    const kept = lines.filter((l: any) => (Number(l?.units) || 0) > 0)
    if (!kept.length) continue
    byPo.set(poNumber, [...(byPo.get(poNumber) ?? []), ...kept])
  }
  if (!byPo.size) return res.status(400).json({ error: 'nothing_to_dispatch' })

  // A PO belongs to exactly one client, so "same GSTIN" is checked against what each PO actually
  // resolves to rather than trusting the GSTIN in the payload.
  try {
    const prepared = []
    for (const [poNumber, lines] of byPo) prepared.push(await preparePoDispatch(orgId, poNumber, clientGstin, lines))

    const orgGstin = await orgGstinOf(orgId)
    // One stamp for the whole batch: these invoices left on the same lorry on the same day.
    const dispatchedAt = parseDispatchedAt(req.body?.dispatchedAt)
    const results = []
    for (const p of prepared) {
      try {
        results.push(await commitPoDispatch(orgId, p, { uid: res.locals.uid, orgGstin, dispatchedAt, ewayBillNo: ewayBillNo || undefined, notes, shipTo: shipToByPo.get(p.poNumber) }))
      } catch (err) {
        console.error('[po-invoice-bulk] commit failed after', results.length, 'succeeded:', err)
        return res.status(500).json({ error: 'partial_dispatch', committed: results, failedPo: p.poNumber })
      }
    }
    res.json({
      ok: true, invoices: results,
      invoiceIds: results.map(r => r.invoiceId),
      units: results.reduce((s, r) => s + r.units, 0),
      invoiceTotal: Math.round(results.reduce((s, r) => s + (r.invoiceTotal ?? 0), 0) * 100) / 100,
    })
  } catch (err) {
    return dispatchErrorResponse(res, err, '[po-invoice-bulk]', 'invoice_failed')
  }
})

// Correct a dispatch that was keyed in wrong — the typo case: 120 units where 12 were meant.
// Rewrites the challan lines and the invoice snapshot IN PLACE, keeping the same MS number, and
// lets every downstream figure recompute off the corrected challan.
//
// Permitted only while the invoice provably cannot have been acted on by anyone else: no GRN on the
// PO, the receivable still 'open', and this is the latest dispatch on that PO. Those guards are what
// buy the exception to snapshot immutability — see services/poInvoiceDispatch.ts. Once any of them
// is false the honest fix is a credit note through the CA, and the route says so rather than
// quietly producing a second document under one number.
router.post('/po-dispatch/:challanId/amend', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const inLines = Array.isArray(req.body?.lines) ? req.body.lines : []
  const challanId = String(req.params.challanId ?? '')
  if (!/^[a-f0-9]{24}$/i.test(challanId)) return res.status(400).json({ error: 'invalid_value' })
  if (!inLines.length) return res.status(400).json({ error: 'invalid_value' })
  try {
    const prepared = await prepareAmend(orgId, challanId, inLines)
    const out = await commitAmend(orgId, prepared, {
      uid: res.locals.uid,
      dispatchedAt: req.body?.dispatchedAt != null ? parseDispatchedAt(req.body.dispatchedAt) : undefined,
      ewayBillNo: typeof req.body?.ewayBillNo === 'string' ? req.body.ewayBillNo.trim() : undefined,
      notes: typeof req.body?.notes === 'string' ? (notesOf(req.body.notes) ?? '') : undefined,
      shipTo: typeof req.body?.shipTo === 'string' ? (shipToOf(req.body.shipTo) ?? '') : undefined,
    })
    res.json({ ok: true, ...out })
  } catch (err) {
    return dispatchErrorResponse(res, err, '[po-dispatch-amend]', 'amend_failed')
  }
})

// The invoice's free-text Notes. Capped so a paste accident can't run the PDF onto a second page.
const NOTES_MAX = 500
function notesOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, NOTES_MAX) : undefined
}

// Ship To typed on the dispatch screen. Same cap idea as Notes: an address, not an essay.
const SHIP_TO_MAX = 400
function shipToOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, SHIP_TO_MAX) : undefined
}

// Shared error mapping for both dispatch routes — the frontend reads these codes by name.
function dispatchErrorResponse(res: any, err: unknown, tag: string, fallback: string) {
  if (err instanceof DispatchError) {
    // 404 = it isn't there; 409 = it's there but its current state forbids this; 400 = bad input.
    const NOT_FOUND = ['challan_not_found', 'amend_no_invoice']
    const CONFLICT = ['po_closed', 'exceeds_remaining', 'amend_grn_received', 'amend_ar_settled', 'amend_not_latest', 'amend_not_single_po']
    const status = NOT_FOUND.includes(err.code) ? 404 : CONFLICT.includes(err.code) ? 409 : 400
    return res.status(status).json({ error: err.code, ...err.detail })
  }
  if (err instanceof Error && err.message === 'po_not_found') return res.status(404).json({ error: 'po_not_found' })
  console.error(tag, err)
  return res.status(400).json({ error: fallback })
}

// The issued document, re-rendered from its stored snapshot — never from live masters.
router.get('/invoice/:id/pdf', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const inv = await Invoice.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean() as any
  if (!inv) return res.status(404).json({ error: 'not_found' })
  const orgDoc = await Organization.findOne({ slug: res.locals.orgId }).select('company.logo').lean() as any
  const pdf = await renderInvoicePdf({ ...snapshotOf(inv), logo: orgDoc?.company?.logo ?? null })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="${inv.invoiceNo}.pdf"`)
  res.send(pdf)
})

// Several issued invoices as ONE file, one invoice per page, in the order the ids are given. What a
// multi-PO dispatch hands back: the operator sends a single attachment instead of downloading one
// PDF per PO and stapling them. Each page is still that PO's own invoice, rendered from its own
// stored snapshot — this is a printing convenience, not a combined document.
router.get('/invoices/pdf', requireAuth, async (req, res) => {
  // The accountant (and the auditor) open invoices from B2B Billing, view-only.
  if (!canOperate(res) && !canManage(res) && !hasRole(res, 'accountant')) return res.status(403).json({ error: 'forbidden' })
  const ids = String(req.query.ids ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (!ids.length) return res.status(400).json({ error: 'ids_required' })
  if (ids.length > 50) return res.status(400).json({ error: 'too_many' })
  if (!ids.every(id => /^[a-f0-9]{24}$/i.test(id))) return res.status(400).json({ error: 'invalid_value' })
  const found = await Invoice.find({ _id: { $in: ids }, orgId: res.locals.orgId }).lean() as any[]
  if (found.length !== ids.length) return res.status(404).json({ error: 'not_found' })
  // Keep the caller's order — they pass the POs in the order the operator selected them.
  const byId = new Map(found.map(i => [String(i._id), i]))
  const invs = ids.map(id => byId.get(id)!)
  const orgDoc = await Organization.findOne({ slug: res.locals.orgId }).select('company.logo').lean() as any
  const logo = orgDoc?.company?.logo ?? null
  const pdf = await renderInvoicesPdf(invs.map(i => ({ ...snapshotOf(i), logo })))
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="${invs[0].invoiceNo}-+${invs.length - 1}.pdf"`)
  res.send(pdf)
})

// Every invoice raised against ONE PO, as one file, oldest dispatch first. The way back to an
// invoice after the dispatch screen has been left: the success banner was the only place that
// offered the PDF, so once the operator navigated away (or the PO auto-closed on its last part
// shipment) the document was unreachable. Each page is still rendered from its own stored snapshot.
router.get('/po-invoices/pdf', requireAuth, async (req, res) => {
  if (!canOperate(res) && !canManage(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = String(req.query.poNumber ?? '').trim()
  const clientGstin = String(req.query.clientGstin ?? '').trim()
  if (!poNumber || !clientGstin) return res.status(400).json({ error: 'missing_params' })
  const invs = await Invoice.find({ orgId: res.locals.orgId, poNumber, clientGstin })
    .sort({ invoiceDate: 1, createdAt: 1 }).limit(50).lean() as any[]
  if (!invs.length) return res.status(404).json({ error: 'no_invoices' })
  const orgDoc = await Organization.findOne({ slug: res.locals.orgId }).select('company.logo').lean() as any
  const logo = orgDoc?.company?.logo ?? null
  const pdf = await renderInvoicesPdf(invs.map(i => ({ ...snapshotOf(i), logo })))
  const safePo = poNumber.replace(/[^A-Za-z0-9_-]/g, '_')
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `inline; filename="Invoices-${safePo}.pdf"`)
  res.send(pdf)
})

// Per-PO dispatch events for History expansion.
router.get('/by-po', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = String(req.query.poNumber ?? '')
  const clientGstin = String(req.query.clientGstin ?? '')
  if (!poNumber) return res.status(400).json({ error: 'po_required' })
  const challans = await Challan.find({ orgId, poNumbers: poNumber, ...(clientGstin ? { clientGstin } : {}),
    status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }).sort({ dispatchedAt: -1, createdAt: -1 }).lean()
  // Per-challan received/GRN is retired — reconciliation is PO-level now (on GrnReceipt, shown on the
  // parent PO row). These child rows carry only the per-dispatch shipped value + date.
  const dispatches = challans.map((c: any) => ({
    challanId: String(c._id), challanNo: c.challanNo ?? null, invoiceNo: c.invoiceNo ?? null,
    dispatchedValue: (c.lines ?? []).reduce((s: number, l: any) => s + (Number(l.dispatchedUnits) || 0) * (Number(l.unitSellPrice) || 0), 0),
    dispatchedAt: c.dispatchedAt ?? c.createdAt ?? null,
  }))
  res.json({ dispatches })
})

// Open POs view (Dispatcher): every open client PO, whether the Task Planner counts it, and the recently closed
// ones — closing is a person's call here, never a date rule (services/openPoBook).
router.get('/open-pos', requireAuth, async (_req, res) => {
  // Read-only, no ₹: the Task Planner's "POs in the plan" reads it too, so its roles (incl. hr) may. Closing stays CHALLAN_ROLES.
  if (!canOperate(res) && !PLANNER_EDIT_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    // The PO PDF is the client's own document: every role here may open it (Tahsin 2026-11-18), prices and all.
    res.json({ ...(await openPoBook(res.locals.orgId, tz)), reasons: CLOSE_REASON_LABELS })
  } catch (e) { console.error('[open-pos] load failed', e); res.status(500).json({ error: 'open_pos_failed' }) }
})

router.get('/closed-pos', requireAuth, async (_req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  try { res.json({ rows: await recentlyClosedPos(res.locals.orgId) }) }
  catch (e) { console.error('[closed-pos] load failed', e); res.status(500).json({ error: 'closed_pos_failed' }) }
})

// Close one or many POs with one reason. Each is closed on its own (closeMemberPo); ones already closed are skipped.
router.post('/close-pos', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : ''
  const raw = Array.isArray(req.body?.pos) ? req.body.pos : []
  const pos = raw
    .filter((p: any) => typeof p?.poNumber === 'string' && p.poNumber.trim() && typeof p?.clientGstin === 'string')
    .map((p: any) => ({ poNumber: p.poNumber.trim(), clientGstin: p.clientGstin.trim() }))
    .slice(0, 300)
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  if (!isPickableReason(reason)) return res.status(400).json({ error: 'invalid_reason' })
  if (!pos.length) return res.status(400).json({ error: 'po_required' })
  try {
    // A cancel on a PO that has shipped asks keep / delete (services/cancelShipped): 'keep' | 'delete', or absent.
    const shipped = req.body?.shipped === 'keep' || req.body?.shipped === 'delete' ? req.body.shipped : undefined
    const r = await closePos(res.locals.orgId, res.locals.uid, pos, reason, new Date(), { shipped })
    forgetPlannerOrders(res.locals.orgId)   // the planner shows it closed (grey) on its next load, not after its cache
    res.json(r)
  }
  catch (e) { console.error('[close-pos] failed', e); res.status(500).json({ error: 'close_failed' }) }
})

router.post('/reopen-po', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  if (!poNumber || !clientGstin) return res.status(400).json({ error: 'po_required' })
  try {
    const r = await reopenMemberPo(res.locals.orgId, poNumber, clientGstin)
    if (r === 'not_closed') return res.status(409).json({ error: 'not_closed' })
    if (r === 'not_found') return res.status(404).json({ error: 'not_found' })
    forgetPlannerOrders(res.locals.orgId)
    res.json({ ok: true })
  } catch (e) { console.error('[reopen-po] failed', e); res.status(500).json({ error: 'reopen_failed' }) }
})

// Standalone per-PO close (no dispatch required): the shared primitive the Review page and the
// Dispatch History page call to close a single member PO. Thin wrapper over closeMemberPo — writes
// the PO's PoCloseout snapshot, cancels its leftover single-PO open jobs, and completes the run when
// all member POs are closed. Declared BEFORE /:id so "close-po" isn't parsed as an :id.
router.post('/close-po', requireAuth, async (req, res) => {
  if (!canOperate(res)) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const poNumber = typeof req.body?.poNumber === 'string' ? req.body.poNumber.trim() : ''
  const clientGstin = typeof req.body?.clientGstin === 'string' ? req.body.clientGstin.trim() : ''
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!poNumber) return res.status(400).json({ error: 'po_required' })
  if (!reason) return res.status(400).json({ error: 'reason_required' })
  if (!isPickableReason(reason)) return res.status(400).json({ error: 'invalid_reason' })
  if (await isPoClosed(orgId, poNumber, clientGstin)) return res.status(409).json({ error: 'po_closed', poNumber })
  const draft = await draftForMemberPo(orgId, poNumber, clientGstin)
  if (!draft) return res.status(404).json({ error: 'not_found' })
  // A cancel on a PO that has shipped goes through close-pos, where the person chooses keep / delete.
  if (isVoidReason(reason)) {
    const check = await shippedCheck(orgId, poNumber, clientGstin)
    if (check.shippedUnits > 0) return res.status(409).json({ error: 'has_shipments', poNumber, ...check })
  }
  await closeMemberPo(orgId, String(draft._id), poNumber, clientGstin, res.locals.uid, new Date(), reason)
  try { await reconcileReceivableCreditForPo(orgId, poNumber, clientGstin) } catch (e) { console.error('[ar credit] non-fatal:', e) }
  forgetPlannerOrders(orgId)
  res.json({ ok: true })
})

export default router
