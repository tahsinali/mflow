import { Router } from 'express'
import PoDraft from '../models/PoDraft'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import { requireAuth, hasRole } from '../middleware/auth'
import { parsePoPdf } from '../services/poParse'
import { pdfHash, dedupAction } from '../services/poDedup'
import { determineLine, ensureProductConfig } from '../services/skuDetermination'
import { aggregatePoLines, allocationsForSku } from '../services/poRun'
import { assignShortId } from '../services/shortId'
import { createTasksForJob, rescheduleJobTasks } from '../services/taskEngine'
import { emitFlag } from '../services/flags'
import { sweepExpiredPos, reopenPo, summarizeLeftBehind, startOfTodayIST } from '../services/poExpiry'
import { buildMonitorRows, recommendForPo } from '../services/poMonitor'
import { buildTracerRows } from '../services/poTracer'
import { deleteJobsCascade } from '../services/jobCascade'
import { cleanupTaskTimers } from '../services/timerCleanup'
import Task from '../models/Task'
import Challan from '../models/Challan'
import PoCloseout from '../models/PoCloseout'
import { memberPosFromDraft } from '../services/poCloseout'
import { buildDispatchHistory } from '../services/dispatchHistory'

const router = Router()
const MANAGER_ROLES = ['plant_manager', 'ops_manager']
const VIEW_ROLES = ['plant_manager', 'ops_manager', 'supervisor']
const MODES = ['in_house', 'outsourced', 'repack']
const FORMS = ['pouch', 'jar', 'carton']

// One member PO's RAW parsed lines, kept verbatim on sourcePos for the later dispatch split.
function rawLine(l: any) {
  return { clientSku: l.clientSku, description: l.description, qty: l.qty, unitPrice: l.unitPrice ?? null, hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null }
}

// The run's display name: every member PO number joined ("PO-A + PO-B + PO-C"). A run-of-one keeps
// its single number. The per-PO numbers survive on sourcePos/sourceAllocations for the dispatch
// split and GRN match, so this is a label only.
function runPoNumber(sourcePos: { poNumber?: string | null }[]): string | undefined {
  const nums = sourcePos.map(s => s.poNumber).filter(Boolean) as string[]
  return nums.length ? nums.join(' + ') : undefined
}

// Each UNKNOWN sku costs one Claude call inside determineLine. Resolving them one-at-a-time made a
// first PO from a new client (every line unknown) take ~3s x lineCount — an 18-line PO blew past the
// 60s Firebase Hosting rewrite timeout, so the browser saw a failure while the draft was still being
// written server-side. Resolve with bounded concurrency instead: wall-clock is now ~lineCount/6 calls.
// Bounded (not unbounded Promise.all) to stay clear of Anthropic rate limits on a large PO.
const SKU_RESOLVE_CONCURRENCY = 6

// Resolve aggregated raw lines into determined production lines (the run's top-level `lines`).
// Order is preserved — workers write into their own slot, never push.
async function determineLines(orgId: string, clientGstin: string, clientName: string, aggregated: any[]) {
  const lines = new Array(aggregated.length)
  let cursor = 0
  const worker = async () => {
    for (let i = cursor++; i < aggregated.length; i = cursor++) {
      const l = aggregated[i]
      const { mapping, isNew } = await determineLine(orgId, clientGstin, clientName, l.clientSku, l.description)
      lines[i] = {
        clientSku: l.clientSku, description: l.description, qty: l.qty, unitPrice: l.unitPrice ?? null, hsn: l.hsn ?? undefined, gstRate: l.gstRate ?? null,
        grainVariety: mapping.get('grainVariety'),
        productLabel: mapping.get('productLabel'),
        packSizeGrams: mapping.get('packSizeGrams'),
        packForm: mapping.get('packForm'),
        productionMode: mapping.get('productionMode'),
        mappingId: mapping._id,
        isNewSku: isNew,
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SKU_RESOLVE_CONCURRENCY, aggregated.length) }, worker))
  return lines
}

// Delivery today or tomorrow → rush (upstream stages will clamp via backward-scheduling).
function isRush(d: Date | null): boolean {
  if (!d) return false
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const tomorrow = new Date(today); tomorrow.setDate(tomorrow.getDate() + 1)
  const day = new Date(d); day.setHours(0, 0, 0, 0)
  return day.getTime() <= tomorrow.getTime()
}

// Dispatch target carries a real time-of-day (default 1:00 PM IST) so downstream signals don't treat
// a date-only value as midnight UTC. An offset-aware ISO parses as-is; a bare YYYY-MM-DD → 13:00 IST.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
export function parseDispatchTarget(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d, 13, 0, 0) - IST_OFFSET_MS)
  }
  return new Date(s)
}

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
      const run = await PoDraft.findOne({ _id: runId, orgId, status: 'review' })
      if (!run) return res.status(404).json({ error: 'not_found' })
      const parsed = await parsePoPdf(dataBase64)
      if ((parsed.clientGstin || '') !== (run.get('clientGstin') || '')) return res.status(409).json({ error: 'mixed_client' })
      // Guard: this PO is already a MEMBER of a COMPLETED run (produced + dispatched) — re-adding it
      // would duplicate that work. (Same guard on the new-run path below.)
      if (parsed.poNumber) {
        const doneRun = await PoDraft.findOne({ orgId, status: 'completed', 'sourcePos.poNumber': parsed.poNumber }).sort({ createdAt: -1 })
        if (doneRun) return res.status(409).json({ error: 'po_already_completed', poNumber: parsed.poNumber, runLabel: doneRun.get('poNumber') })
      }
      // Member POs may carry DIFFERENT dispatch dates — that's allowed now (no date-match block). Track
      // the EARLIEST dispatch date across all members and default the run's target delivery date to it,
      // so every job the run produces inherits the earliest; the manager can still change it in review.
      const runDate = run.get('parsedDispatchDate') as Date | null
      const newDate = parsed.dispatchDate ? new Date(parsed.dispatchDate) : null
      const earliestDate = [runDate, newDate].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null

      // toObject() — the loaded members are Mongoose subdocs; aggregatePoLines spreads each line, which
      // would drop the schema fields on a subdoc. Plain objects keep clientSku/description/qty intact.
      const sourcePos = (run.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
      if (parsed.poNumber && sourcePos.some(s => s.poNumber === parsed.poNumber)) return res.status(409).json({ error: 'duplicate_po' })
      sourcePos.push({
        poNumber: parsed.poNumber, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : null,
        lines: parsed.lines.map(rawLine),
      })
      const aggregated = aggregatePoLines(sourcePos.map(s => ({ lines: s.lines })))
      const lines = await determineLines(orgId, parsed.clientGstin, parsed.clientName, aggregated)
      run.set({ sourcePos, lines, poNumber: runPoNumber(sourcePos), parsedDispatchDate: earliestDate, ...(earliestDate ? { dispatchTargetDate: earliestDate } : {}) })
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

    // Guard: refuse to re-create a PO that's already a MEMBER of a COMPLETED run (fully produced +
    // dispatched). The exact-poNumber dedup below misses combined multi-PO drafts (whose poNumber is a
    // joined "A + B + C" string), which is what let a re-uploaded, already-shipped PO spawn duplicate
    // jobs. `force` can still override for a deliberate re-order.
    if (parsed.poNumber && !force) {
      const doneRun = await PoDraft.findOne({ orgId, status: 'completed', 'sourcePos.poNumber': parsed.poNumber }).sort({ createdAt: -1 })
      if (doneRun) return res.status(409).json({ error: 'po_already_completed', poNumber: parsed.poNumber, runLabel: doneRun.get('poNumber'), draftId: String(doneRun._id) })
    }

    if (!existing && parsed.poNumber) {
      existing = await PoDraft.findOne({ orgId, poNumber: parsed.poNumber }).sort({ createdAt: -1 })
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
      lines: parsed.lines.map(rawLine),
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
    let draft
    try {
      draft = await PoDraft.create({
        orgId, contentHash, poNumber: runPoNumber(sourcePos), clientName: parsed.clientName, clientGstin: parsed.clientGstin,
        parsedDispatchDate: parsed.dispatchDate ? new Date(parsed.dispatchDate) : undefined,
        sourcePos, rush: false, lines, createdBy: res.locals.uid,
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

router.get('/', requireAuth, async (_req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const drafts = await PoDraft.find({ orgId: res.locals.orgId, status: 'review' }).sort({ createdAt: -1 }).limit(50)
  res.json(drafts)
})

// Distinct client names for the browse-page filter dropdown.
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
  active: ['review', 'created'],
  expired: ['expired'],
  completed: ['completed'],
  all: ['review', 'created', 'expired', 'completed'],
}
router.get('/list', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const q: any = { orgId: res.locals.orgId }
  const statusKey = String(req.query.status ?? 'active')
  if (statusKey === 'pastdue') {
    // Past due = still open but past its expiry date (expiry no longer closes POs — they stay workable).
    q.status = { $in: ['review', 'created'] }
    q.poExpiryDate = { $lt: startOfTodayIST() }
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
  const drafts = await PoDraft.find(q).sort({ dispatchTargetDate: -1, createdAt: -1 }).limit(200)

  // Join the curated floor-facing short labels (ClientSkuMapping.shortLabel) keyed by clientSku.
  const skus = [...new Set(drafts.flatMap(d => (d.get('lines') as any[]).map(l => l.clientSku)))]
  const maps = await ClientSkuMapping.find({ orgId: res.locals.orgId, clientSku: { $in: skus } }).select('clientSku shortLabel')
  const shortBySku = new Map<string, string>()
  for (const m of maps) { const s = m.get('shortLabel'); if (s) shortBySku.set(m.get('clientSku'), s) }

  res.json(drafts.map(d => {
    const lines = (d.get('lines') as any[]).map(l => ({
      clientSku: l.clientSku, productLabel: l.productLabel, shortLabel: shortBySku.get(l.clientSku) ?? null,
      grainVariety: l.grainVariety, qty: l.qty, unitPrice: l.unitPrice ?? null, packSizeGrams: l.packSizeGrams ?? null,
    }))
    const totalUnits = lines.reduce((s, l) => s + (l.qty || 0), 0)
    const totalRevenue = lines.reduce((s, l) => s + (l.qty || 0) * (l.unitPrice || 0), 0)
    return {
      _id: String(d._id), poNumber: d.get('poNumber'), clientName: d.get('clientName'),
      status: d.get('status'), dispatchTargetDate: d.get('dispatchTargetDate'), poExpiryDate: d.get('poExpiryDate'),
      createdAt: d.get('createdAt'), lineCount: lines.length, totalUnits, totalRevenue, lines,
    }
  }))
})

router.post('/sweep-expired', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const { expiredPoIds } = await sweepExpiredPos(res.locals.orgId)
  res.json({ expired: expiredPoIds.length, expiredPoIds })
})

router.get('/expired', requireAuth, async (req, res) => {
  if (!VIEW_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const pos = await PoDraft.find({ orgId: res.locals.orgId, status: 'expired' }).sort({ expiredAt: -1 })
  const out = await Promise.all(pos.map(async po => ({
    _id: String(po._id), poNumber: po.get('poNumber'), clientName: po.get('clientName'),
    poExpiryDate: po.get('poExpiryDate'), expiredAt: po.get('expiredAt'),
    ...(await summarizeLeftBehind(res.locals.orgId, po)),
  })))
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

// Per-PO dispatch history across the org: closed POs read their frozen PoCloseout snapshot, open POs
// derive live from PoDraft + dispatched challans. Declared before any `/:id`-style route so the literal
// path isn't captured as an id.
router.get('/dispatch-history', requireAuth, async (req, res) => {
  // Plant-manager-only: this view carries ₹ Ordered/Dispatched/GRN/MLOT totals, gated per the money-visibility policy.
  if (!hasRole(res, 'plant_manager')) return res.status(403).json({ error: 'forbidden' })
  const orgId = res.locals.orgId
  const from = req.query.from ? new Date(String(req.query.from)) : undefined
  const to = req.query.to ? new Date(String(req.query.to)) : undefined
  const rows = await buildDispatchHistory(orgId, from, to)
  res.json({ rows })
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
  const maps = await ClientSkuMapping.find({ orgId: res.locals.orgId, clientSku: { $in: skus } }).select('clientSku shortLabel mrp status')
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
  res.json({ ...draft, lines: lines.map(l => ({
    ...l,
    shortLabel: shortBySku.get(l.clientSku) ?? null,
    skuMrp: mrpBySku.get(l.clientSku) ?? null,
    mappingStatus: statusBySku.get(l.clientSku) ?? null,
  })) })
})

// Edit the (untrusted) PO dates. Scheduling + rush key off dispatchTargetDate; poExpiryDate
// independently governs the expiry sweep. Editable in review AND after creation — a data-entry
// mistake in either date must be fixable later. For a CREATED PO the dispatch date is denormalized
// onto every member job (deliveryDeadline) and drives their task schedules, so we propagate: update
// each still-active job's deadline + priority and re-run its backward schedule.
router.patch('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: { $in: ['review', 'created'] } })
  if (!draft) return res.status(404).json({ error: 'not_found' })
  const dispatchChanged = !!req.body?.dispatchTargetDate
  if (req.body?.dispatchTargetDate) draft.set('dispatchTargetDate', parseDispatchTarget(String(req.body.dispatchTargetDate)))
  if (req.body?.poExpiryDate) draft.set('poExpiryDate', new Date(req.body.poExpiryDate))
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

// Edit one line's mapping AND write it back to the catalog as a confirmed mapping (learning).
router.patch('/:id/line/:idx', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    const lines = draft.get('lines') as any[]
    const idx = Number(req.params.idx)
    const line = lines[idx]
    if (!line) return res.status(404).json({ error: 'line_not_found' })

    const b = req.body ?? {}
    if (typeof b.grainVariety === 'string' || b.grainVariety === null) line.grainVariety = b.grainVariety
    if (typeof b.productLabel === 'string' && b.productLabel.trim()) line.productLabel = b.productLabel.trim()
    if (b.packSizeGrams !== undefined) { const n = Number(b.packSizeGrams); if (Number.isFinite(n) && n > 0) line.packSizeGrams = n }
    if (b.unitPrice !== undefined) { if (b.unitPrice === null) line.unitPrice = null; else { const n = Number(b.unitPrice); if (Number.isFinite(n) && n >= 0) line.unitPrice = n } }
    if (typeof b.hsn === 'string') line.hsn = b.hsn.trim()
    if (b.gstRate !== undefined) { if (b.gstRate === null) line.gstRate = null; else { const n = Number(b.gstRate); if (Number.isFinite(n) && n >= 0) line.gstRate = n } }
    if (FORMS.includes(b.packForm)) line.packForm = b.packForm
    if (MODES.includes(b.productionMode)) line.productionMode = b.productionMode
    draft.markModified('lines')
    await draft.save()

    // Confirm/correct the underlying catalog mapping so future POs auto-map.
    if (line.mappingId) {
      await ClientSkuMapping.findOneAndUpdate(
        { _id: line.mappingId, orgId: res.locals.orgId },
        { $set: {
            grainVariety: line.grainVariety, productLabel: line.productLabel, packSizeGrams: line.packSizeGrams,
            packForm: line.packForm, productionMode: line.productionMode,
            status: 'confirmed', confirmedBy: res.locals.uid, confirmedAt: new Date(),
          } },
      )
      await ensureProductConfig(res.locals.orgId, line.grainVariety, line.productionMode, res.locals.uid)
    }
    res.json(draft)
  } catch (err) {
    console.error('[po line patch]', err)
    res.status(400).json({ error: 'po_line_update_failed' })
  }
})

// Create one production job per line via the existing job substrate.
router.post('/:id/create', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId, status: 'review' })
    if (!draft) return res.status(404).json({ error: 'not_found' })
    // The dispatch target date is what the whole job schedule is built backward from — refuse to
    // create jobs until the manager has entered it in review (#11a).
    if (!draft.get('dispatchTargetDate')) return res.status(400).json({ error: 'dispatch_date_required' })

    const lines = draft.get('lines') as any[]

    // GATE: never build a job on an unconfirmed (LLM-proposed) SKU classification. An unknown SKU is
    // auto-classified by Claude at ingestion and parked `status: pending` for human review; without
    // this block the guessed productionMode/grainVariety would flow straight into a live job (this is
    // how the mis-classified Sharbati SH-32 got built). Require every line's mapping confirmed first.
    const skus = [...new Set(lines.map(l => l.clientSku).filter(Boolean))]
    const maps = await ClientSkuMapping.find({ orgId: res.locals.orgId, clientSku: { $in: skus } }).select('clientSku status')
    const statusBySku = new Map(maps.map(m => [m.get('clientSku') as string, m.get('status') as string]))
    const unconfirmed = lines
      .filter(l => statusBySku.get(l.clientSku) !== 'confirmed')
      .map(l => ({ clientSku: l.clientSku, productLabel: l.productLabel ?? l.description ?? l.clientSku }))
    if (unconfirmed.length) return res.status(409).json({ error: 'unconfirmed_skus', skus: unconfirmed })
    // The run's member POs (plain objects) — used to stamp each job's per-PO sourceAllocations. Legacy
    // single-PO drafts predate sourcePos, so fall back to the draft itself as the one source.
    const sourcePos = (draft.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
    const jobIds: any[] = []
    for (const line of lines) {
      const packG = Number(line.packSizeGrams) || 0
      const qtyKg = (Number(line.qty) * packG) / 1000
      const allocations = sourcePos.length
        ? allocationsForSku(line.clientSku, sourcePos)
        : [{ poNumber: draft.get('poNumber'), clientGstin: draft.get('clientGstin'), units: Number(line.qty) }]
      const shortId = await assignShortId(res.locals.orgId, line.grainVariety)
      const job = await ProductionJob.create({
        shortId,
        orgId: res.locals.orgId,
        product: line.productLabel || line.description?.slice(0, 60) || line.clientSku,
        productCategory: 'flour',
        qty: qtyKg, unit: 'kg',
        priority: draft.get('rush') ? 'urgent' : 'normal',
        // Schedule backward from the user-entered dispatch target date.
        deliveryDeadline: draft.get('dispatchTargetDate') as Date,
        clientName: draft.get('clientName'),
        poNumber: draft.get('poNumber'),
        sourceAllocations: allocations,
        clientSku: line.clientSku,
        clientGstin: draft.get('clientGstin'),
        unitSellPrice: line.unitPrice ?? undefined,
        hsn: line.hsn ?? undefined,
        gstRate: line.gstRate ?? undefined,
        coo: 'India',
        grainVariety: line.grainVariety,
        packSizeGrams: packG, targetUnits: Number(line.qty), packForm: line.packForm,
        productionMode: line.productionMode,
        outsourced: line.productionMode === 'outsourced',
        createdBy: res.locals.uid,
      })
      await createTasksForJob(job._id.toString(), res.locals.orgId, 'flour')
      line.jobId = job._id
      jobIds.push(job._id)
    }
    draft.set({ status: 'created', createdJobIds: jobIds })
    draft.markModified('lines')
    await draft.save()
    res.json({ ok: true, created: jobIds.length })
  } catch (err) {
    console.error('[po create]', err)
    res.status(400).json({ error: 'po_create_failed' })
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

// Delete a PO and every job/task it created. Guarded: if any task is already done, require an
// explicit { force: true } so a manager can't silently erase real production progress.
router.delete('/:id', requireAuth, async (req, res) => {
  if (!MANAGER_ROLES.some(r => hasRole(res, r))) return res.status(403).json({ error: 'forbidden' })
  try {
    const draft = await PoDraft.findOne({ _id: req.params.id, orgId: res.locals.orgId })
    if (!draft) return res.status(404).json({ error: 'not_found' })

    // History cannot be erased: refuse if any member PO has a dispatched challan or a close-out snapshot.
    const memberPoNos = memberPosFromDraft(draft).map(m => m.poNumber)
    if (memberPoNos.length) {
      const [hasChallan, hasCloseout] = await Promise.all([
        Challan.exists({ orgId: res.locals.orgId, poNumbers: { $in: memberPoNos }, status: { $in: ['dispatched', 'reconciled', 'discrepancy'] } }),
        PoCloseout.exists({ orgId: res.locals.orgId, poNumber: { $in: memberPoNos } }),
      ])
      if (hasChallan || hasCloseout) return res.status(409).json({ error: 'dispatch_history_exists' })
    }

    const jobIds = ((draft.get('createdJobIds') as any[]) ?? []).filter(Boolean)

    const completed = jobIds.length
      ? await Task.countDocuments({ orgId: res.locals.orgId, jobId: { $in: jobIds }, status: 'done' })
      : 0
    const force = req.body?.force === true || req.query.force === 'true'
    if (completed > 0 && !force) {
      return res.status(409).json({ error: 'tasks_completed', completedCount: completed })
    }

    const { counts, taskIds, millRunIds } = await deleteJobsCascade(res.locals.orgId, jobIds)
    await draft.deleteOne()
    res.json({ ok: true, deleted: counts })

    // Best-effort RTDB timer cleanup after responding (mirrors the purge route).
    const nodeIds = [...taskIds, ...millRunIds]
    if (millRunIds.length) nodeIds.push('floor-mill-check')
    if (nodeIds.length) void cleanupTaskTimers(res.locals.orgId, nodeIds)
  } catch (err) {
    console.error('[po delete]', err)
    res.status(400).json({ error: 'po_delete_failed' })
  }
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
