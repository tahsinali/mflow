import { Router } from 'express'
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import { requireAuth, hasRole } from '../middleware/auth'
import { parsePoPdf } from '../services/poParse'
import { normalizeGstInclusivePrices } from '../services/poPriceGst'
import { pdfHash, dedupAction } from '../services/poDedup'
import { ensureProductConfig, resolveNewSkuFlags } from '../services/skuDetermination'
import { aggregatePoLines, rawLine, runPoNumber, determineLines } from '../services/poRun'
import { parseDispatchTarget, isRush, dueDateFromParsed, targetAfterExtension } from '../services/poDates'
import { propagateDispatchDate } from '../services/poAggregator'
import { fixedPoDate, hasFixedPoDate } from '../services/clientPoDates'
import { promoteBufferedPos, promoteBufferedPosAllOrgs } from '../services/inboundPoPromote'
import { rescheduleJobTasks } from '../services/taskEngine'
import { emitFlag } from '../services/flags'
import { sweepExpiredPos, reopenPo, summarizeLeftBehindBatch, startOfTodayIST } from '../services/poExpiry'
import { buildMonitorRows, recommendForPo } from '../services/poMonitor'
import { buildTracerRows } from '../services/poTracer'
import { shortNameMap } from '../services/clientShortNames'
import { deleteJobsCascade } from '../services/jobCascade'
import { cleanupTaskTimers } from '../services/timerCleanup'
import Task from '../models/Task'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import { memberPosFromDraft } from '../services/poCloseout'
import { savePoFile } from '../services/grnFileStore'
import mongoose from 'mongoose'
import { aggregatorPos, movePoTargets, findPos } from '../services/poAggregator'
import { poLines } from '../services/poLines'
import { setSkip } from '../services/poLineSkip'
import { plannerToday, forgetPlannerOrders } from '../services/plannerBoard'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
// Who may move a Sales Order's expiry date — the dispatch desk, matching challans.ts CHALLAN_ROLES.
// A supervisor who can record a shipment can also say the customer's deadline moved.
const EXTEND_ROLES = ['supervisor', 'ops_manager', 'plant_manager']
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const MODES = ['in_house', 'outsourced', 'repack']
const FORMS = ['pouch', 'jar', 'carton']

// Re-exported for the existing importers (fix-meg20-date.ts, test-dispatch-target-parse.ts). The
// canonical impl now lives in services/poDates.ts so the inbound-email services can reuse it without
// importing this route file (which would create an import cycle).
export { parseDispatchTarget }

// Upload + parse a PO PDF (base64), determine each line, and hold a review draft.
router.post('/upload', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const dataBase64 = String(req.body?.dataBase64 ?? '')
  if (!dataBase64) return res.status(400).json({ error: 'pdf_required' })
  const force = req.body?.force === true
  const orgId = res.locals.orgId

  const blocked = (d: any) => res.status(409).json({
    error: 'po_already_created', poNumber: d.get('poNumber'),
    jobCount: (d.get('createdJobIds') as any[])?.length ?? 0,
    createdAt: d.get('updatedAt'), draftId: String(d._id),
  })

  const runId = req.body?.runId ? String(req.body.runId) : null

  try {
    // Add-to-run (#run): attach this PO to an existing in-review run so the floor produces the
    // combined quantity once. Guarded on the same client (clientGstin) only; different dispatch dates
    // are allowed and collapse to the earliest (below).
    if (runId) {
      const run = await PoDraft.findOne({ _id: runId, orgId, status: { $in: ['review', 'buffering'] } })
      if (!run) return res.status(404).json({ error: 'not_found' })
      const parsed = await parsePoPdf(dataBase64)
      if ((parsed.clientGstin || '') !== (run.get('clientGstin') || '')) return res.status(409).json({ error: 'mixed_client' })
      await normalizeGstInclusivePrices(orgId, parsed.clientGstin, parsed.lines ?? [])
      // Guard: this PO is already a MEMBER of a COMPLETED run (produced + dispatched) — re-adding it
      // would duplicate that work. (Same guard on the new-run path below.)
      if (parsed.poNumber) {
        const doneRun = await PoDraft.findOne({ orgId, status: 'completed', 'sourcePos.poNumber': parsed.poNumber }).sort({ createdAt: -1 })
        if (doneRun) return res.status(409).json({ error: 'po_already_completed', poNumber: parsed.poNumber, runLabel: doneRun.get('poNumber') })
      }
      // Member POs may carry DIFFERENT dispatch dates — that's allowed now (no date-match block). Track
      // the EARLIEST *effective* date across all members and default the run's target delivery date to
      // it, so every job the run produces inherits the earliest; the manager can still change it in
      // review. "Effective" = one day before a member's own PO-expiry date when it has one, else its
      // raw parsed dispatch date — see poDates.dueDateFromParsed for why the raw date alone isn't
      // trusted (FirstClub notably prints it the same as the PO release date).
      // A client with a fixed "N days after PO date" rule (services/clientPoDates) keeps the run's date — a joining PO never moves it.
      const fixedRun = await hasFixedPoDate(orgId, run.get('clientGstin') as string)
      const runDate = dueDateFromParsed(run.get('parsedDispatchDate') as Date | null, run.get('parsedExpiryDate') as Date | null)
      const newDate = parsed.dispatchDate ? new Date(parsed.dispatchDate) : null
      const newExpiry = parsed.expiryDate ? new Date(parsed.expiryDate) : null
      const newEffective = dueDateFromParsed(newDate, newExpiry)
      const earliestDate = [runDate, newEffective].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null

      // toObject() — the loaded members are Mongoose subdocs; aggregatePoLines spreads each line, which
      // would drop the schema fields on a subdoc. Plain objects keep clientSku/description/qty intact.
      const sourcePos = (run.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
      if (parsed.poNumber && sourcePos.some(s => s.poNumber === parsed.poNumber)) return res.status(409).json({ error: 'duplicate_po' })
      sourcePos.push({
        poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
        parsedDispatchDate: newDate, parsedExpiryDate: newExpiry, parsedPoDate: parsed.poDate ?? undefined,
        deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
        lines: parsed.lines.map(rawLine),
        fileUrl: await savePoFile(orgId, { filename: String(req.body?.fileName ?? 'po.pdf'), base64: dataBase64 }),
      })
      const aggregated = aggregatePoLines(sourcePos.map(s => ({ lines: s.lines })))
      const lines = await determineLines(orgId, parsed.clientGstin, parsed.clientName, aggregated)
      run.set({
        sourcePos, lines, poNumber: runPoNumber(sourcePos),
        parsedDispatchDate: earliestDate, parsedExpiryDate: newExpiry ?? run.get('parsedExpiryDate'),
        ...(earliestDate && !fixedRun && !run.get('targetMoved') ? { dispatchTargetDate: earliestDate } : {}),   // a date moved by hand stays
      })
      run.markModified('sourcePos'); run.markModified('lines')
      await run.save()
      return res.json(run)
    }

    // Locate any prior draft for this upload — identical file first (pre-parse, avoids a needless
    // Claude call), then the same PO number (post-parse). We resolve `existing` regardless of force
    // because a forced re-ingest OVERWRITES it (#11c) rather than spawning a duplicate.
    const contentHash = pdfHash(dataBase64)
    let existing = await PoDraft.findOne({ orgId, contentHash }).sort({ createdAt: -1 })
    if (existing && !force) {
      const act = dedupAction(existing.get('status'), false)
      if (act === 'block') return blocked(existing)
      if (act === 'use_existing') return res.json(existing)
    }

    const parsed = await parsePoPdf(dataBase64)
    await normalizeGstInclusivePrices(orgId, parsed.clientGstin, parsed.lines ?? [])

    // Guard: refuse to re-create a PO that's already a MEMBER of a COMPLETED run (fully produced +
    // dispatched). The exact-poNumber dedup below misses combined multi-PO drafts (whose poNumber is a
    // joined "A + B + C" string), which is what let a re-uploaded, already-shipped PO spawn duplicate
    // jobs. `force` can still override for a deliberate re-order.
    if (parsed.poNumber && !force) {
      const doneRun = await PoDraft.findOne({ orgId, status: 'completed', 'sourcePos.poNumber': parsed.poNumber }).sort({ createdAt: -1 })
      if (doneRun) return res.status(409).json({ error: 'po_already_completed', poNumber: parsed.poNumber, runLabel: doneRun.get('poNumber'), draftId: String(doneRun._id) })
    }

    // The same PO already in MFlow — as its own Sales Order OR as one PO inside a multi-PO one (whose poNumber is
    // the joined "A + B + C" label, so an exact match missed it: on 2026-10-18 a hand re-upload of Hyperpure
    // 41693910007796 made a second Sales Order while the first, an open three-PO run, still held it).
    if (!existing && parsed.poNumber) {
      existing = await PoDraft.findOne({
        orgId, status: { $ne: 'discarded' },
        $or: [{ poNumber: parsed.poNumber }, { 'sourcePos.poNumber': parsed.poNumber }],
      }).sort({ createdAt: -1 })
      // A forced re-upload replaces the matching Sales Order outright — never one that also holds other POs.
      if (existing && force && ((existing.get('sourcePos') as any[]) ?? []).length > 1) {
        return res.status(409).json({ error: 'in_multi_po_run', poNumber: parsed.poNumber, runLabel: existing.get('poNumber'), draftId: String(existing._id) })
      }
      if (existing && !force) {
        const act = dedupAction(existing.get('status'), false)
        if (act === 'block') return blocked(existing)
        if (act === 'use_existing') return res.json(existing)
      }
    }

    // A new run starts as a run-of-one. Keep the PO's raw lines on sourcePos (for the later dispatch
    // split) and determine the production lines over the aggregated set (identity for one PO).
    const sourcePos = [{
      poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
      parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : null,
      parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : null,
      parsedPoDate: parsed.poDate ?? undefined,
      deliveryAddress: parsed.deliveryAddress, billingAddress: parsed.billingAddress,
      lines: parsed.lines.map(rawLine),
      fileUrl: await savePoFile(orgId, { filename: String(req.body?.fileName ?? 'po.pdf'), base64: dataBase64 }),
    }]
    const lines = await determineLines(orgId, parsed.clientGstin, parsed.clientName, aggregatePoLines(sourcePos.map(s => ({ lines: s.lines }))))

    // Re-ingest overwrite (#11c): a forced re-upload REPLACES the matching PO — erase the jobs it
    // created (their progress is lost) and drop the stale draft, so production is never duplicated.
    if (force && existing) {
      const jobIds = ((existing.get('createdJobIds') as any[]) ?? []).filter(Boolean)
      const { taskIds, millRunIds } = await deleteJobsCascade(orgId, jobIds)
      await existing.deleteOne()
      const nodeIds = [...taskIds, ...millRunIds]
      if (millRunIds.length) nodeIds.push('floor-mill-check')
      if (nodeIds.length) void cleanupTaskTimers(orgId, nodeIds)
    }

    // Dates are no longer parsed — the manager enters PO-expiry + dispatch-target in review.
    // Rush is unknown until then, so it stays false here and is recomputed on the date PATCH.
    // Exception: a client with a fixed "N days after PO date" rule (services/clientPoDates) gets them here.
    const fixedDate = (await fixedPoDate(orgId, parsed.clientGstin, parsed.poDate, new Date()))?.date ?? null
    let draft
    try {
      draft = await PoDraft.create({
        orgId, contentHash, poNumber: runPoNumber(sourcePos), clientName: parsed.clientName, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : undefined,
        parsedExpiryDate: parsed.expiryDate ? new Date(parsed.expiryDate) : undefined,
        parsedPoDate: parsed.poDate ?? undefined,
        sourcePos, rush: fixedDate ? isRush(fixedDate) : false, lines, createdBy: res.locals.uid,
        ...(fixedDate ? { dispatchTargetDate: fixedDate, poExpiryDate: fixedDate } : {}),
      })
    } catch (e: any) {
      // Lost the race to a concurrent upload of the SAME file (unique orgId+contentHash). The read-then-
      // write dedup above can't see an in-flight sibling, so the index is what actually prevents the
      // double-draft. Hand back the winner rather than erroring — both callers wanted the same draft.
      if (e?.code !== 11000) throw e
      const winner = await PoDraft.findOne({ orgId, contentHash }).sort({ createdAt: -1 })
      if (!winner) throw e
      return res.json(winner)
    }

    // Respond FIRST. This flag is a nice-to-have nudge, and awaiting it inside the try meant a failure
    // here answered `po_parse_failed` for an ALREADY-PERSISTED draft — the user was told the upload
    // failed while the PO sat in their review list. Never let post-write bookkeeping fail the write.
    res.json(draft)

    if (fixedDate) return   // dates already set — nothing for a human to enter
    void emitFlag({
      orgId, type: 'untrusted_po_date', severity: 'info', source: 'po_ingestion',
      audience: ['ops_manager', 'plant_manager'],
      message: `Enter dispatch + expiry dates before creating jobs for PO ${parsed.poNumber}`,
      payload: { poDraftId: String(draft._id) },
    }).catch(e => console.error('[po upload] untrusted_po_date flag failed (draft was saved):', e))
  } catch (err) {
    console.error('[po upload]', err)
    if (!res.headersSent) res.status(400).json({ error: 'po_parse_failed' })
  }
})

// Manual create — an empty editable draft (the catchall for a PO the parser couldn't read at all, or a
// from-scratch entry). Starts in `review` with one empty member PO; lines are added via POST /:id/line
// and confirmed via PATCH /:id/line/:idx, then Create builds jobs through the same gate as every path.
router.post('/manual', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const b = req.body ?? {}
    const clientName = typeof b.clientName === 'string' ? b.clientName.trim() : ''
    const clientGstin = typeof b.clientGstin === 'string' ? b.clientGstin.trim() : ''
    const poNumber = typeof b.poNumber === 'string' && b.poNumber.trim() ? b.poNumber.trim() : undefined
    const fixedDate = (await fixedPoDate(res.locals.orgId, clientGstin, null, new Date()))?.date ?? null   // no PDF → MFlow's created day
    const draft = await PoDraft.create({
      orgId: res.locals.orgId, source: 'manual', status: 'review',
      poNumber, clientName, clientGstin,
      ...(fixedDate ? { dispatchTargetDate: fixedDate, poExpiryDate: fixedDate, rush: isRush(fixedDate) } : {}),
      sourcePos: [{ poNumber, clientGstin, lines: [] }], lines: [],
      createdBy: res.locals.uid,
    })
    res.json(draft)
  } catch (err) {
    console.error('[po manual create]', err)
    res.status(400).json({ error: 'po_manual_create_failed' })
  }
})

router.get('/', requireAuth, async (_req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  // The review queue also surfaces `buffering` auto-ingested runs (grouping window still open) so a
  // manager can see incoming POs and Create-now / edit before the promotion sweep fires.
  const drafts = await PoDraft.find({ orgId: res.locals.orgId, status: { $in: ['review', 'buffering'] } }).sort({ createdAt: -1 }).limit(50)
  res.json(drafts)
})

// Promote buffered inbound-email PO runs whose grouping window has closed: create jobs when every SKU
// is confirmed + a dispatch date is known, else drop the run to `review` and email an actionable
// "why + how to unblock" message. Same two-caller shape as the other email-sending sweeps:
//   1. Cron (Cloud Scheduler sends x-cron-secret) → every org (deliberately NOT on the boot interval;
//      scale-to-zero Cloud Run would re-fire on cold starts — a Cloud Scheduler job runs it ~every 15m).
//   2. A manager with a valid token → their own org, on demand (also the manual test hook).
router.post('/promote-buffered', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers['x-cron-secret'] === cronSecret) {
    res.json({ results: await promoteBufferedPosAllOrgs() })
    return
  }
  requireAuth(req, res, async () => {
    if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
    res.json(await promoteBufferedPos(res.locals.orgId))
  })
})

// Distinct client names for the browse-page filter dropdown.
// Sales Orders page (frontend My Work) — open to VIEW_ROLES; only plant_manager sees ₹ (see /list).
router.get('/clients', requireAuth, async (_req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const names = (await PoDraft.distinct('clientName', { orgId: res.locals.orgId, status: { $ne: 'discarded' } }))
    .filter((n): n is string => !!n && n.trim().length > 0)
    .sort((a, b) => a.localeCompare(b))
  res.json(names)
})

// Browse/consolidate POs for analytics. Filter by client, dispatch-date range (dispatchTargetDate),
// and status group (active = review+created, expired, completed, or all). Returns lines so the
// client can aggregate the two pie charts (units & revenue) by raw clientSku.
const STATUS_GROUPS: Record<string, string[]> = {
  active: ['buffering', 'review', 'created'],
  completed: ['completed'],
  all: ['buffering', 'review', 'created', 'expired', 'completed'],
}
// PO aggregator (Incoming demand): the open POs due in a window, and moving them to other ship days. Seeing them is for
// the planner's roles; moving a target date is a manager's call, as on the PO screen. Past expiry = a warning only.
router.get('/aggregator', requireAuth, async (req, res) => {
  if (![...VIEW_ROLES, 'hr'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const from = String(req.query.from ?? ''), to = String(req.query.to ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return res.status(400).json({ error: 'invalid_value' })
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    // canClose: closing a PO is the Dispatcher's Open POs action (challans CHALLAN_ROLES), offered here too.
    res.json({ pos: await aggregatorPos(res.locals.orgId, tz, from, to), canMove: MANAGER_ROLES.some(r => hasRole(res, r)), canClose: VIEW_ROLES.some(r => hasRole(res, r)) })
  } catch (err) { console.error('[po aggregator] list failed', err); res.status(500).json({ error: 'po_aggregator_failed' }) }
})

// Find a PO by (part of) its number: where it is, so the aggregator can go to its week.
router.get('/aggregator/find', requireAuth, async (req, res) => {
  if (![...VIEW_ROLES, 'hr'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const q = String(req.query.q ?? '').slice(0, 60)
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    res.json(await findPos(res.locals.orgId, tz, q))
  } catch (err) { console.error('[po aggregator] find failed', err); res.status(500).json({ error: 'po_aggregator_failed' }) }
})

// One PO's lines for the aggregator's pop-up: needed, planned, dispatched, remaining, Will not ship (Tahsin 2026-11-20).
const PO_TEXT = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 200
router.get('/aggregator/lines', requireAuth, async (req, res) => {
  if (![...VIEW_ROLES, 'hr'].some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { poNumber, clientGstin } = req.query
  if (!PO_TEXT(poNumber) || !PO_TEXT(clientGstin)) return res.status(400).json({ error: 'invalid_value' })
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    const out = await poLines(res.locals.orgId, tz, new Date(), String(poNumber), String(clientGstin))
    if (!out) return res.status(404).json({ error: 'not_found' })
    res.json({ ...out, canEdit: VIEW_ROLES.some(r => hasRole(res, r)) })
  } catch (err) { console.error('[po aggregator] lines failed', err); res.status(500).json({ error: 'po_aggregator_failed' }) }
})

// Will not ship one line of a PO, or undo it. Same people as closing a PO.
router.post('/aggregator/wont-ship', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { poNumber, clientGstin, clientSku, on } = req.body ?? {}
  if (!PO_TEXT(poNumber) || !PO_TEXT(clientGstin) || !PO_TEXT(clientSku) || typeof on !== 'boolean') return res.status(400).json({ error: 'invalid_value' })
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    const out = await poLines(res.locals.orgId, tz, new Date(), poNumber, clientGstin)
    if (!out || !out.lines.some(l => l.clientSku === clientSku)) return res.status(404).json({ error: 'not_found' })
    await setSkip(res.locals.orgId, res.locals.uid, poNumber, clientGstin, clientSku, on)
    forgetPlannerOrders(res.locals.orgId)
    res.json({ ok: true })
  } catch (err) { console.error('[po aggregator] wont-ship failed', err); res.status(500).json({ error: 'po_aggregator_failed' }) }
})

router.post('/aggregator/move', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const moves = Array.isArray(req.body?.moves) ? req.body.moves : null
  if (!moves || !moves.length || moves.length > 500 || !moves.every((m: any) => mongoose.isValidObjectId(m?.draftId) && /^\d{4}-\d{2}-\d{2}$/.test(String(m?.date))))
    return res.status(400).json({ error: 'invalid_value' })
  try {
    const { tz } = await plannerToday(res.locals.orgId)
    const out = await movePoTargets(res.locals.orgId, res.locals.uid, tz, moves.map((m: any) => ({ draftId: String(m.draftId), date: String(m.date) })))
    forgetPlannerOrders(res.locals.orgId)
    res.json(out)
  } catch (err) { console.error('[po aggregator] move failed', err); res.status(500).json({ error: 'po_aggregator_failed' }) }
})

router.get('/list', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  // ₹ is analytics money here (selling value across the order book) → plant_manager only. Everyone
  // else gets units + weight: unitPrice and totalRevenue go out as null, never computed client-side.
  const showMoney = hasRole(res, 'plant_manager')
  const q: any = { orgId: res.locals.orgId }
  const statusKey = String(req.query.status ?? 'active')
  if (statusKey === 'expired' || statusKey === 'pastdue') {
    // Expired = past its own expiry date and still open. It is DERIVED from the date, not read from a
    // status: expiry doesn't close a PO (services/poExpiry), it only says the date has gone by — the PO
    // stays fully workable and a manager can extend the date or close it by hand. `status: 'expired'` is
    // matched too, for the handful of POs closed by the old destructive sweep.
    // 'pastdue' is the old key for the same filter, still accepted so a bookmarked URL keeps working.
    q.$or = [
      { status: { $in: ['review', 'created'] }, poExpiryDate: { $lt: startOfTodayIST() } },
      { status: 'expired' },
    ]
  } else {
    q.status = { $in: STATUS_GROUPS[statusKey] ?? STATUS_GROUPS.active }
  }
  if (req.query.client) q.clientName = String(req.query.client)
  const from = req.query.from ? new Date(String(req.query.from)) : null
  const to = req.query.to ? new Date(String(req.query.to)) : null
  if (from || to) {
    q.dispatchTargetDate = {}
    if (from && !isNaN(from.getTime())) q.dispatchTargetDate.$gte = from
    if (to && !isNaN(to.getTime())) { to.setHours(23, 59, 59, 999); q.dispatchTargetDate.$lte = to }
  }
  // .lean() + a field projection: this route only ever reads/formats (no draft.get(...) mutation path
  // needed), and the Completed view (status=completed) is the org's whole closed-out PO
  // archive — the heaviest, ever-growing group. Skipping Mongoose document hydration + the unused
  // sourcePos/recommendation/demandSummary fields is what keeps this page fast as that archive grows.
  const drafts = await PoDraft.find(q).sort({ dispatchTargetDate: -1, createdAt: -1 }).limit(200)
    .select('poNumber clientName status dispatchTargetDate poExpiryDate createdAt lines sourcePos.poNumber sourcePos.fileUrl sourcePos.fileRemovedAt').lean()

  // Join the curated floor-facing short labels (ClientSkuMapping.shortLabel) keyed by clientSku.
  const skus = [...new Set(drafts.flatMap((d: any) => (d.lines as any[]).map(l => l.clientSku)))]
  const maps = await ClientSkuMapping.find({ orgId: res.locals.orgId, clientSku: { $in: skus } }).select('clientSku shortLabel').lean()
  const shortBySku = new Map<string, string>()
  for (const m of maps as any[]) { if (m.shortLabel) shortBySku.set(m.clientSku, m.shortLabel) }

  res.json(drafts.map((d: any) => {
    const lines = (d.lines as any[]).map(l => ({
      clientSku: l.clientSku, productLabel: l.productLabel, shortLabel: shortBySku.get(l.clientSku) ?? null,
      grainVariety: l.grainVariety, qty: l.qty, unitPrice: showMoney ? (l.unitPrice ?? null) : null, packSizeGrams: l.packSizeGrams ?? null,
    }))
    const totalUnits = lines.reduce((s, l) => s + (l.qty || 0), 0)
    const totalRevenue = showMoney ? lines.reduce((s, l) => s + (l.qty || 0) * (l.unitPrice || 0), 0) : null
    return {
      _id: String(d._id), poNumber: d.poNumber, clientName: d.clientName,
      status: d.status, dispatchTargetDate: d.dispatchTargetDate, poExpiryDate: d.poExpiryDate,
      createdAt: d.createdAt, lineCount: lines.length, totalUnits, totalRevenue, lines,
      // Each member PO's PDF (kept 30 days). removed = the 30-day sweep deleted it; neither = none was kept. The PDF is
      // the client's own document, open to every role that sees this list (Tahsin 2026-11-18), though it prints prices.
      poFiles: ((d.sourcePos as any[]) ?? []).map(s => ({ poNumber: s.poNumber ?? null, fileUrl: s.fileUrl ?? null, removed: !!s.fileRemovedAt })),
    }
  }))
})

router.post('/sweep-expired', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { expiredPoIds } = await sweepExpiredPos(res.locals.orgId)
  res.json({ expired: expiredPoIds.length, expiredPoIds })
})

// This board is for chasing recently-expired POs (reopen or write off); nothing purges expired POs, so
// without a cap it grows forever. Newest-first + capped to EXPIRED_LIMIT keeps it to what's actionable.
const EXPIRED_LIMIT = 200

router.get('/expired', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const pos = await PoDraft.find({ orgId: res.locals.orgId, status: 'expired' }).sort({ expiredAt: -1 }).limit(EXPIRED_LIMIT)
  const summaries = await summarizeLeftBehindBatch(res.locals.orgId, pos)
  const out = pos.map(po => ({
    _id: String(po._id), poNumber: po.get('poNumber'), clientName: po.get('clientName'),
    poExpiryDate: po.get('poExpiryDate'), expiredAt: po.get('expiredAt'),
    ...(summaries.get(String(po._id)) ?? { producedKg: 0, strandedPackedUnits: 0, jobs: [] }),
  }))
  res.json(out)
})

router.get('/monitor', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  res.json(await buildMonitorRows(res.locals.orgId))
})

// Tracer: SO → PO → Job → Task drill-down with live per-task progress (see services/poTracer.ts).
router.get('/tracer', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  res.json(await buildTracerRows(res.locals.orgId))
})

router.post('/:id/recommend', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    res.json(await recommendForPo(res.locals.orgId, String(req.params.id)))
  } catch (err) {
    const code = err instanceof Error ? err.message : 'recommend_failed'
    if (code !== 'not_found') console.error('[po recommend]', err)
    res.status(code === 'not_found' ? 404 : 500).json({ error: code })
  }
})

router.get('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId }).lean()
  if (!draft) return res.status(404).json({ error: 'not_found' })
  // Join the curated floor-facing short labels (ClientSkuMapping.shortLabel) keyed by clientSku, so
  // the detail view's SKU donuts read the same names as /po/list (e.g. "NOICE Sharbati 400g").
  // Also join the per-SKU price-master MRP: it pre-fills the QM's batch-code release (tasks.ts) and
  // is printed on the pack, but nothing in this flow sets it — a first PO from a new client leaves
  // every SKU at mrp:null, and the gap only surfaced at the coding station. Read-time join (not a
  // stored line field) so it always reflects the current master.
  const lines = (draft.lines as any[]) ?? []
  const skus = [...new Set(lines.map(l => l.clientSku).filter(Boolean))]
  const [maps, shortNames] = await Promise.all([
    // Scoped to the draft's client (same reason as the create gate in services/poCreate.ts): another
    // client sharing a SKU code must not supply this PO's status, MRP or label.
    ClientSkuMapping.find({
      orgId: res.locals.orgId, clientSku: { $in: skus }, ...(draft.clientGstin ? { clientGstin: draft.clientGstin } : {}),
    }).select('clientSku shortLabel mrp status'),
    shortNameMap(res.locals.orgId),
  ])
  const shortBySku = new Map<string, string>()
  const mrpBySku = new Map<string, number>()
  // LIVE mapping status per SKU (pending = LLM-proposed, unconfirmed). The stored line.isNewSku is a
  // stale snapshot from draft creation; this reflects the current state so the UI clears the "confirm
  // me" banner the moment a manager confirms, and matches the create-time gate below.
  const statusBySku = new Map<string, string>()
  for (const m of maps) {
    const s = m.get('shortLabel'); if (s) shortBySku.set(m.get('clientSku'), s)
    const mr = m.get('mrp'); if (mr != null) mrpBySku.set(m.get('clientSku'), Number(mr))
    statusBySku.set(m.get('clientSku'), m.get('status'))
  }
  res.json({
    ...draft,
    clientShortName: (draft.clientGstin && shortNames.get(draft.clientGstin as string)) ?? null,
    lines: lines.map(l => ({
      ...l,
      shortLabel: shortBySku.get(l.clientSku) ?? null,
      skuMrp: mrpBySku.get(l.clientSku) ?? null,
      mappingStatus: statusBySku.get(l.clientSku) ?? null,
    })),
  })
})

// Edit the (untrusted) PO dates. Scheduling + rush key off dispatchTargetDate; poExpiryDate
// independently governs the expiry sweep. Editable in review AND after creation — a data-entry
// mistake in either date must be fixable later. For a CREATED PO the dispatch date is denormalized
// onto every member job (deliveryDeadline) and drives their task schedules, so we propagate: update
// each still-active job's deadline + priority and re-run its backward schedule.
router.patch('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'buffering', 'created'] } })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  const dispatchChanged = !!req.body?.dispatchTargetDate
  if (req.body?.dispatchTargetDate) {
    const next = parseDispatchTarget(String(req.body.dispatchTargetDate))
    const old = draft.get('dispatchTargetDate') as Date | null
    // A person set this date, so nothing automatic may move it later (same mark as the PO aggregator's move).
    if (!old || new Date(old).toISOString().slice(0, 10) !== new Date(next).toISOString().slice(0, 10)) {
      draft.set('targetMoved', { from: draft.get('targetMoved')?.from ?? old ?? undefined, at: new Date(), by: res.locals.uid })
    }
    draft.set('dispatchTargetDate', next)
  }
  if (req.body?.poExpiryDate) draft.set('poExpiryDate', new Date(req.body.poExpiryDate))

  // Header edits — fixable while a draft is still being reviewed (a misread PO number / client), before
  // jobs are denormalized off it. A run-of-one keeps its single sourcePo in sync so the dispatch split +
  // GRN match stay correct; a joined multi-PO run's poNumber is a derived label, so it is not editable.
  const editable = draft.get('status') === 'review' || draft.get('status') === 'buffering'
  if (editable) {
    const b = req.body ?? {}
    const sourcePos = (draft.get('sourcePos') as any[]) ?? []
    if (typeof b.clientName === 'string') draft.set('clientName', b.clientName.trim())
    if (typeof b.clientGstin === 'string') {
      const g = b.clientGstin.trim()
      draft.set('clientGstin', g)
      sourcePos.forEach((s: any) => { s.clientGstin = g })   // keep provenance aligned for GRN match
      draft.markModified('sourcePos')
    }
    if (typeof b.poNumber === 'string' && sourcePos.length <= 1) {
      const pn = b.poNumber.trim()
      draft.set('poNumber', pn || undefined)
      if (sourcePos[0]) { sourcePos[0].poNumber = pn || undefined; draft.markModified('sourcePos') }
    }
  }
  const wasRush = draft.get('rush') === true
  const nowRush = isRush((draft.get('dispatchTargetDate') as Date) ?? null)
  draft.set('rush', nowRush)
  await draft.save()

  // Propagate a corrected dispatch date to the already-created jobs (leave finished/cancelled jobs be).
  if (dispatchChanged && draft.get('status') === 'created') {
    const newDeadline = draft.get('dispatchTargetDate') as Date
    const jobIds = ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)
    for (const jid of jobIds) {
      const job = await ProductionJob.findOne({ _id: jid, orgId: res.locals.orgId })
      if (!job) continue
      if (['dispatched', 'cancelled', 'completed'].includes(job.get('status') as string)) continue
      job.set('deliveryDeadline', newDeadline)
      job.set('priority', nowRush ? 'urgent' : 'normal')
      await job.save()
      try { await rescheduleJobTasks(String(job._id), res.locals.orgId) }
      catch (e) { console.error('[po date reschedule] non-fatal:', e) }
    }
  }

  if (nowRush && !wasRush) {
    await emitFlag({
      orgId: res.locals.orgId, type: 'rush_po', severity: 'critical', source: 'po_ingestion',
      audience: ['ops_manager', 'plant_manager'],
      message: `Rush PO ${draft.get('poNumber')} (${draft.get('clientName')}) — dispatch today/tomorrow`,
      payload: { poDraftId: String(draft._id) },
    })
  }
  res.json(draft)
})

// Edit one line — mapping fields AND (for a run-of-one) the raw clientSku / qty / description — then
// write the mapping back to the catalog as a CONFIRMED mapping so this line clears the create gate and
// future POs auto-map. Works on a `review` or still-`buffering` draft. Structural edits (clientSku /
// qty) require a single-source draft: for a joined multi-PO run the aggregated line doesn't map 1:1 to
// a member PO's raw line, so those are refused (the mapping fields still edit fine).
router.patch('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'buffering'] } })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    const idx = Number(req.params.idx)
    const line = lines[idx]
    if (!line) return res.status(404).json({ error: 'line_not_found' })
    const sourcePos = (draft.get('sourcePos') as any[]) ?? []
    const singleSource = sourcePos.length <= 1

    const b = req.body ?? {}
    // Structural raw fields — only for a run-of-one (index-aligned with sourcePos[0].lines).
    if ((b.clientSku !== undefined || b.qty !== undefined) && !singleSource) {
      return res.status(409).json({ error: 'multi_po_structural_edit' })
    }
    if (typeof b.clientSku === 'string' && b.clientSku.trim()) line.clientSku = b.clientSku.trim()
    if (typeof b.description === 'string') line.description = b.description
    if (b.qty !== undefined) { const n = Number(b.qty); if (Number.isInteger(n) && n > 0) line.qty = n }
    // Mapping / production fields.
    if (typeof b.grainVariety === 'string' || b.grainVariety === null) line.grainVariety = b.grainVariety
    if (typeof b.productLabel === 'string' && b.productLabel.trim()) line.productLabel = b.productLabel.trim()
    if (b.packSizeGrams !== undefined) { const n = Number(b.packSizeGrams); if (Number.isFinite(n) && n > 0) line.packSizeGrams = n }
    if (b.unitPrice !== undefined) { if (b.unitPrice === null) line.unitPrice = null; else { const n = Number(b.unitPrice); if (Number.isFinite(n) && n >= 0) line.unitPrice = n } }
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
    if (FORMS.includes(b.packForm)) line.packForm = b.packForm
    if (MODES.includes(b.productionMode)) line.productionMode = b.productionMode

    // Mirror the raw fields onto the single member PO so allocations / dispatch split stay correct.
    if (singleSource && sourcePos[0]) {
      const raw = (sourcePos[0].lines ?? [])[idx]
      if (raw) { raw.clientSku = line.clientSku; raw.description = line.description; raw.qty = line.qty; raw.unitPrice = line.unitPrice ?? null; raw.hsn = line.hsn ?? undefined; raw.gstRate = line.gstRate ?? null }
      draft.markModified('sourcePos')
    }
    draft.markModified('lines')

    // Confirm/correct the underlying catalog mapping so this line clears the gate + future POs auto-map.
    // Upsert by (orgId, clientGstin, clientSku) so a MANUALLY-typed SKU (no prior mappingId) also gets a
    // confirmed mapping, and a changed clientSku re-targets the right mapping.
    const mapping = await ClientSkuMapping.findOneAndUpdate(
      { orgId: res.locals.orgId, clientGstin: draft.get('clientGstin'), clientSku: line.clientSku },
      { $set: {
          clientName: draft.get('clientName'), grainVariety: line.grainVariety, productLabel: line.productLabel,
          packSizeGrams: line.packSizeGrams, packForm: line.packForm, productionMode: line.productionMode,
          status: 'confirmed', confirmedBy: res.locals.uid, confirmedAt: new Date(),
        } },
      { upsert: true, new: true },
    )
    line.mappingId = mapping!._id
    draft.markModified('lines')
    await draft.save()
    await ensureProductConfig(res.locals.orgId, line.grainVariety, line.productionMode, res.locals.uid)
    await resolveNewSkuFlags(res.locals.orgId, String(draft.get('clientGstin')), String(line.clientSku), res.locals.uid)
    res.json(draft)
  } catch (err) {
    console.error('[po line patch]', err)
    res.status(400).json({ error: 'po_line_update_failed' })
  }
})

// Add a line to a review/buffering draft (single-source only — index alignment with sourcePos[0]).
// The new line starts UNCONFIRMED (no mapping yet), so the create gate holds until it's saved/confirmed.
router.post('/:id/line', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'buffering'] } })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const sourcePos = (draft.get('sourcePos') as any[]) ?? []
    if (sourcePos.length > 1) return res.status(409).json({ error: 'multi_po_structural_edit' })
    const b = req.body ?? {}
    const clientSku = String(b.clientSku ?? '').trim()
    if (!clientSku) return res.status(400).json({ error: 'client_sku_required' })
    const qty = Number.isInteger(Number(b.qty)) && Number(b.qty) > 0 ? Number(b.qty) : 1
    const description = typeof b.description === 'string' ? b.description : ''

    const lines = (draft.get('lines') as any[]) ?? []
    lines.push({ clientSku, description, qty, unitPrice: null, gstRate: null, grainVariety: null, packForm: 'pouch', productionMode: 'in_house', isNewSku: true })
    draft.set('lines', lines); draft.markModified('lines')
    // Ensure a single sourcePo exists + mirror the raw line onto it (for allocations at create).
    if (!sourcePos.length) sourcePos.push({ poNumber: draft.get('poNumber'), clientGstin: draft.get('clientGstin'), lines: [] })
    sourcePos[0].lines = [...(sourcePos[0].lines ?? []), rawLine({ clientSku, description, qty })]
    draft.set('sourcePos', sourcePos); draft.markModified('sourcePos')
    await draft.save()
    res.json(draft)
  } catch (err) {
    console.error('[po line add]', err)
    res.status(400).json({ error: 'po_line_add_failed' })
  }
})

// Remove a line from a review/buffering draft (single-source only).
router.delete('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'buffering'] } })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const sourcePos = (draft.get('sourcePos') as any[]) ?? []
    if (sourcePos.length > 1) return res.status(409).json({ error: 'multi_po_structural_edit' })
    const idx = Number(req.params.idx)
    const lines = (draft.get('lines') as any[]) ?? []
    if (!lines[idx]) return res.status(404).json({ error: 'line_not_found' })
    lines.splice(idx, 1)
    draft.set('lines', lines); draft.markModified('lines')
    if (sourcePos[0]?.lines?.[idx]) { sourcePos[0].lines.splice(idx, 1); draft.set('sourcePos', sourcePos); draft.markModified('sourcePos') }
    await draft.save()
    res.json(draft)
  } catch (err) {
    console.error('[po line delete]', err)
    res.status(400).json({ error: 'po_line_delete_failed' })
  }
})

// No POST /:id/create — Sales Orders no longer build production jobs (Tahsin 2026-10-18). A review run IS the live order.

// Merge other OPEN drafts INTO this run — combine same-client POs that ended up as separate drafts (a
// straggler that arrived after the grouping window, a run held in review, two separate uploads) so the
// floor produces the combined quantity ONCE. The absorbed drafts are discarded (they had no jobs, being
// review/buffering). The result becomes `review` — a manual merge is human curation, not auto-flow. Only
// same-client drafts can combine; the per-PO provenance is kept on sourcePos for the dispatch split.
router.post('/:id/merge', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const orgId = res.locals.orgId
    const target = await PoDraft.findOne({ _id: req.params.id, orgId, status: { $in: ['review', 'buffering'] } })
    if (!target) return res.status(404).json({ error: 'not_found' })
    const sourceIds = Array.isArray(req.body?.sourceIds) ? req.body.sourceIds.map(String).filter((x: string) => x && x !== String(target._id)) : []
    if (!sourceIds.length) return res.status(400).json({ error: 'no_sources' })
    const sources = await PoDraft.find({ _id: { $in: sourceIds }, orgId, status: { $in: ['review', 'buffering'] } })
    if (!sources.length) return res.status(404).json({ error: 'not_found' })

    // Every draft in the merge must be the same client — combining across clients is never valid.
    const gstin = (target.get('clientGstin') as string) || ''
    if (sources.some(s => ((s.get('clientGstin') as string) || '') !== gstin)) return res.status(409).json({ error: 'mixed_client' })

    const toObj = (s: any) => (s.toObject ? s.toObject() : s)
    const combined = ((target.get('sourcePos') as any[]) ?? []).map(toObj)
    const seen = new Set(combined.map(s => s.poNumber).filter(Boolean))
    for (const s of sources) {
      for (const sp of ((s.get('sourcePos') as any[]) ?? []).map(toObj)) {
        if (sp.poNumber && seen.has(sp.poNumber)) continue   // dedup member POs across the merged set
        if (sp.poNumber) seen.add(sp.poNumber)
        combined.push(sp)
      }
    }
    // Delivery date: the earliest across all merged drafts (matches the upload add-to-run rule).
    const dates = [target, ...sources].map(d => d.get('dispatchTargetDate') as Date | null).filter((d): d is Date => !!d)
    const earliest = dates.length ? dates.sort((a, b) => a.getTime() - b.getTime())[0] : null

    const aggregated = aggregatePoLines(combined.map(s => ({ lines: s.lines })))
    const lines = await determineLines(orgId, gstin, (target.get('clientName') as string) || '', aggregated)
    target.set({
      sourcePos: combined, lines, poNumber: runPoNumber(combined), status: 'review', bufferUntil: null,
      ...(earliest ? { dispatchTargetDate: earliest, rush: isRush(earliest) } : {}),
    })
    target.markModified('sourcePos'); target.markModified('lines')
    await target.save()
    await PoDraft.deleteMany({ _id: { $in: sources.map(s => s._id) }, orgId })   // absorbed — no jobs existed
    res.json(target)
  } catch (err) {
    console.error('[po merge]', err)
    res.status(400).json({ error: 'po_merge_failed' })
  }
})

// Discard a still-in-review draft (no jobs were ever created) — the explicit alternative to Create.
router.post('/:id/discard', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const draft = await PoDraft.findOneAndUpdate(
    { _id: req.params.id, orgId: res.locals.orgId, status: 'review' },
    { $set: { status: 'discarded' } }, { new: true },
  )
  if (!draft) return res.status(404).json({ error: 'not_found' })
  res.json({ ok: true })
})

// No DELETE /:id (Tahsin 2026-11-13). Deleting erased a client PO with no record of who or why — three
// Blinkit POs vanished that way in Nov. Close (routes/challans close-po / close-pos, with a reason such
// as "Duplicate / entered by mistake" or "Client cancelled") covers every case, is recorded, and can be
// reopened. A review draft that was never a real order can still be Discarded (kept, status 'discarded').

// Extend (or correct) a Sales Order's expiry date. Narrower than PATCH /:id, which can rename the PO while it is in review
// (poNumber is the key GRNs match on). Moving the customer's deadline is a dispatch-desk act, so supervisors may do it. A
// later expiry moves the ship date by as many days (Tahsin 2026-11-06), unless the date was moved by hand. Reachable from
// the dispatch screen itself, so an expired order can be extended and shipped without leaving the page.
//
// Any valid date is accepted, not only a later one — the date is usually an unconfirmed parse of the
// customer's PDF, so correcting it backwards is as legitimate as extending it forwards.
router.post('/:id/extend', requireAuth, async (req, res) => {
  if (!EXTEND_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.poExpiryDate
  const d = raw ? new Date(String(raw)) : new Date(NaN)
  if (isNaN(d.getTime())) return res.status(400).json({ error: 'invalid_expiry_date' })
  const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'buffering', 'created'] } })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  try {
    const members = ((draft.get('sourcePos') as any[]) ?? []).map((m: any) => (m.toObject ? m.toObject() : m))
    // A closed PO keeps its dates and has no say in the ship date, as with an emailed extension.
    const closed = new Set((await PoCloseout.find({ orgId: res.locals.orgId, poNumber: { $in: members.map(m => m.poNumber) } }).select('poNumber').lean() as any[]).map(c => c.poNumber as string))
    const own = members.filter(m => !closed.has(m.poNumber) && m.parsedExpiryDate).map((m: any) => new Date(m.parsedExpiryDate)).sort((a: Date, b: Date) => a.getTime() - b.getTime())
    const before: Date | null = own[0] ?? (draft.get('poExpiryDate') as Date | null) ?? null
    const priorTarget = draft.get('dispatchTargetDate') as Date | null
    const newTarget = draft.get('targetMoved') ? null : targetAfterExtension(priorTarget, before, d)
    // The order's expiry is the one the person set, so every open PO on it takes it: the POs' own dates decide "past expiry".
    if (members.length) { draft.set({ sourcePos: members.map(m => (closed.has(m.poNumber) ? m : { ...m, parsedExpiryDate: d })) }); draft.markModified('sourcePos') }
    draft.set({ poExpiryDate: d, parsedExpiryDate: d })
    if (newTarget) draft.set({ dispatchTargetDate: newTarget, rush: isRush(newTarget, new Date()) })
    // On the order's history: who did it, and what it was before.
    const day = (x: Date | null) => (x ? new Date(x).toISOString().slice(0, 10) : 'unset')
    const revisions = ((draft.get('revisions') as any[]) ?? []).map((r: any) => (r.toObject ? r.toObject() : r))
    revisions.push({ poNumber: draft.get('poNumber'), revisedAt: new Date(), appliedBy: res.locals.uid, draftStatus: draft.get('status'),
      summary: `expiry ${day(before)} → ${day(d)}${newTarget ? `; ship date ${day(priorTarget)} → ${day(newTarget)}` : ''}`, priorDispatchDate: priorTarget ?? undefined, priorExpiryDate: before ?? undefined, priorLines: [] })
    draft.set({ revisions }); draft.markModified('revisions')
    await draft.save()
    if (newTarget) await propagateDispatchDate(res.locals.orgId, draft)
    forgetPlannerOrders(res.locals.orgId)
    res.json({ ok: true, poExpiryDate: draft.get('poExpiryDate'), dispatchTargetDate: draft.get('dispatchTargetDate') })
  } catch (err) { console.error('[po extend] failed', err); res.status(500).json({ error: 'po_extend_failed' }) }
})

router.post('/:id/reopen', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const raw = req.body?.poExpiryDate
  try {
    const po = await reopenPo(res.locals.orgId, String(req.params.id), raw ? new Date(String(raw)) : new Date(NaN), res.locals.uid)
    res.json(po)
  } catch (err) {
    const code = err instanceof Error ? err.message : 'reopen_failed'
    const httpStatus = code === 'not_found' ? 404 : code === 'not_expired' ? 409 : 400
    if (httpStatus === 400 && code !== 'invalid_expiry_date') console.error('[po reopen]', err)
    res.status(httpStatus).json({ error: code })
  }
})

export default router
