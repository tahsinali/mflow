import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductionJob from '../models/ProductionJob'
import PoDraft from '../models/PoDraft'
import { allocationsForSku } from './poRun'
import { assignShortId } from './shortId'
import { createTasksForJob } from './taskEngine'
import { dispatchDayKey } from './poDates'
import { flagPoPriceMismatches } from './priceDiscrepancies'

// The ONE place a PoDraft becomes production jobs. Extracted from POST /po/:id/create so BOTH the
// manual review path AND the inbound-email auto-promotion go through identical logic — no parallel
// job-spawn path to drift (the same reason inboundGrn reuses commitGrn). The caller owns loading the
// draft and its status guard; this function is state-agnostic and just does the work + flips the draft
// to `created` on success. It NEVER guesses: an unconfirmed (LLM-proposed) SKU or a missing dispatch
// date is returned as a typed refusal, not silently created.

export type CreateJobsOptions = { skipMergeCheck?: boolean }

export type CreateJobsResult =
  | { ok: true; created: number; jobIds: any[] }
  | { ok: false; reason: 'dispatch_date_required' }
  | { ok: false; reason: 'no_lines' }
  | { ok: false; reason: 'unconfirmed_skus'; skus: { clientSku: string; productLabel: string }[] }
  | { ok: false; reason: 'mergeable_sibling'; siblings: { draftId: string; poNumber?: string; status: string }[] }

export async function createJobsFromDraft(
  orgId: string, draft: any, actorUid: string, opts: CreateJobsOptions = {},
): Promise<CreateJobsResult> {
  // The dispatch target date is what the whole job schedule is built backward from — refuse until set.
  if (!draft.get('dispatchTargetDate')) return { ok: false, reason: 'dispatch_date_required' }

  const lines = draft.get('lines') as any[]
  if (!lines.length) return { ok: false, reason: 'no_lines' }   // an empty (e.g. manual) draft has nothing to build

  // GATE: never build a job on an unconfirmed (LLM-proposed) SKU classification. An unknown SKU is
  // auto-classified by Claude at ingestion and parked `status: pending`; without this block the
  // guessed productionMode/grainVariety would flow straight into a live job. Require every line
  // confirmed first (this is how the mis-classified Sharbati SH-32 got built before the gate existed).
  const gstin = draft.get('clientGstin') as string | undefined
  const unconfirmed = await unconfirmedSkusFor(orgId, gstin, lines)
  if (unconfirmed.length) return { ok: false, reason: 'unconfirmed_skus', skus: unconfirmed }

  // GATE: a same-client PO for the same delivery day still open elsewhere would otherwise fragment one
  // order into separate runs — the ingestion-time auto-group (services/inboundPo.ts) only catches this
  // when BOTH POs parse cleanly AND land in `buffering` at the same moment; a PO that failed that fast
  // parse (weak parse / unverified price / no date) skips grouping entirely and lands in `review` alone,
  // and nothing re-checks for a joinable sibling once a human fills in the missing piece and hits Create.
  // Refuse once, as an explicit choice — merge via the existing /:id/merge, or opts.skipMergeCheck to
  // proceed standalone (a human may legitimately want two same-day orders kept separate).
  if (!opts.skipMergeCheck) {
    const day = dispatchDayKey(draft.get('dispatchTargetDate') as Date)
    if (gstin) {
      const candidates = await PoDraft.find({
        orgId, _id: { $ne: draft._id }, clientGstin: gstin, status: { $in: ['review', 'buffering'] },
      }).select('_id poNumber status dispatchTargetDate').lean()
      const siblings = candidates.filter((c: any) => c.dispatchTargetDate && dispatchDayKey(c.dispatchTargetDate) === day)
      if (siblings.length) {
        return {
          ok: false, reason: 'mergeable_sibling',
          siblings: siblings.map((c: any) => ({ draftId: String(c._id), poNumber: c.poNumber, status: c.status })),
        }
      }
    }
  }

  // The run's member POs (plain objects) — used to stamp each job's per-PO sourceAllocations. Legacy
  // single-PO drafts predate sourcePos, so fall back to the draft itself as the one source.
  const sourcePos = (draft.get('sourcePos') as any[] ?? []).map((s: any) => (s.toObject ? s.toObject() : s))
  const jobIds: any[] = []
  for (const line of lines) {
    const job = await createJobForLine(orgId, draft, line, sourcePos, actorUid)
    line.jobId = job._id
    jobIds.push(job._id)
  }
  draft.set({ status: 'created', createdJobIds: jobIds })
  draft.markModified('lines')
  await draft.save()

  // Loud notice when the client's PO quotes a price we don't hold on the SKU master. The PO price is
  // what we invoice and report — it is the contract — but a master left wrong keeps mis-valuing stock,
  // so the disagreement has to be settled by a person on the Price Discrepancies page. Non-fatal: a PO
  // must never fail to go live because a reference table disagrees with it.
  try {
    const members = ((draft.get('sourcePos') as any[]) ?? []).length
      ? (draft.get('sourcePos') as any[])
      : [{ poNumber: draft.get('poNumber'), clientGstin: draft.get('clientGstin'), lines: draft.get('lines') ?? [] }]
    for (const sp of members) {
      await flagPoPriceMismatches(orgId, sp.poNumber, sp.clientGstin ?? draft.get('clientGstin'), sp.lines ?? [], actorUid)
    }
  } catch (e) { console.error('[po price mismatch flag] non-fatal:', e) }

  return { ok: true, created: jobIds.length, jobIds }
}


// Which of `lines` ride a SKU this client has NOT confirmed yet (the gate above, and the same gate a
// revision's newly-added SKU has to clear before a job can be built for it).
// Scoped to THIS client: SKU codes are not unique across clients (Hyperpure and Blinkit share item
// codes; FirstClub's BLR and HYD GSTINs share theirs), and an unscoped lookup let another client's
// `pending` mapping shadow this client's `confirmed` one — holding every Hyperpure PO from 17 Sep.
// A draft with no GSTIN (manual, not yet filled in) keeps the old org-wide lookup.
export async function unconfirmedSkusFor(
  orgId: string, gstin: string | undefined, lines: any[],
): Promise<{ clientSku: string; productLabel: string }[]> {
  const skus = [...new Set(lines.map(l => l.clientSku).filter(Boolean))]
  if (!skus.length) return []
  const maps = await ClientSkuMapping.find({ orgId, clientSku: { $in: skus }, ...(gstin ? { clientGstin: gstin } : {}) })
    .select('clientSku status')
  const statusBySku = new Map(maps.map(m => [m.get('clientSku') as string, m.get('status') as string]))
  return lines
    .filter(l => statusBySku.get(l.clientSku) !== 'confirmed')
    .map(l => ({ clientSku: l.clientSku, productLabel: l.productLabel ?? l.description ?? l.clientSku }))
}

// Build ONE production job (+ its task graph) from a determined draft line. Extracted from the loop
// above so a client REVISION that adds a SKU to an already-created run spawns its job through the
// identical path — same shortId assignment, same field mapping, same task graph — rather than a second
// copy of this that drifts. Does NOT stamp `line.jobId`; the caller owns the draft and does that.
export async function createJobForLine(
  orgId: string, draft: any, line: any, sourcePos: any[], actorUid: string,
): Promise<any> {
  const packG = Number(line.packSizeGrams) || 0
  const qtyKg = (Number(line.qty) * packG) / 1000
  const allocations = sourcePos.length
    ? allocationsForSku(line.clientSku, sourcePos)
    : [{ poNumber: draft.get('poNumber'), clientGstin: draft.get('clientGstin'), units: Number(line.qty) }]
  const shortId = await assignShortId(orgId, line.grainVariety)
  const job = await ProductionJob.create({
    shortId,
    orgId,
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
    createdBy: actorUid,
  })
  await createTasksForJob(job._id.toString(), orgId, 'flour')
  return job
}
