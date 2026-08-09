import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import { notExpiredMatch, isExpired, computeExpiry } from './expiry'
import { lotRemaining } from './rawConsumption'
import { subLotRemainingKg } from './intermediateConsumption'

// Plan-driven milling (Task 6): a siever records a production RUN — grain in, flour + choker out —
// against the manager's daily plan, with no ProductionJob in the loop. This creates a job-less,
// variety-keyed SubLot (Task 1) and debits the grain lot exactly like every other consumption path
// in the codebase, so it shows up in every existing trace/stock view for free.

export interface GrainConditionInput {
  odourOk?: boolean
  visualOk?: boolean
  note?: string
}

export interface RecordProductionRunInput {
  variety: string
  grainLotId: string
  grainUsedKg: number
  flourKg: number
  drumCount?: number
  chokerKg: number
  quality?: 'normal' | 'coarse' | 'fine'
  plannedForDay: string
  grainCondition?: GrainConditionInput
}

// Σ RawMaterialLedger.delta for a grain lot. The real accumulation already lives in rawConsumption.ts
// (`lotRemaining`, module-private there) — re-exported under the name the overdraw guard (and its
// tests) want, so both modules read the ledger the exact same way instead of two copies drifting.
export async function grainRemainingKg(orgId: string, lotId: string): Promise<number> {
  return lotRemaining(orgId, lotId)
}

export interface GrainLotPickerItem {
  _id: string
  lotId: string
  rawMaterialId: string
  receivedAt?: Date
  qtyReceived: number
  status: string
  expiresAt?: Date
  remaining: number
}

// Open, non-expired GrainLots for a variety's grain material, FEFO-ordered (oldest receipt first) —
// same ordering rule drawAdditiveFefo uses internally, mirrored here for a read-only suggestion list
// (that helper performs an actual draw, which a picker/list endpoint must not trigger). Scoped to
// category:'grain' so a same-varietyKey bought-in flour material can never leak into the grain picker
// (the exact leak the milling picker had to be fixed for previously).
//
// Money/vendor-blind by construction: the query projects (.select) only identity + FEFO fields, and
// the return is built as an explicit object literal from that projection — unitCost/vendorId/
// supplierBatchRef/qc never even reach this function, let alone the client, mirroring the ₹-visibility
// precedent in routes/rawMaterials.ts's GET /lots (which strips unitCost for non-manager roles; here
// the caller is siever-only, so it's withheld outright rather than conditionally).
export async function openGrainLotsForVariety(orgId: string, variety: string): Promise<GrainLotPickerItem[]> {
  const rawMaterial = await RawMaterial.findOne({ orgId, varietyKey: variety, category: 'grain', active: true })
    .select('_id').lean()
  if (!rawMaterial) return []
  const lots = await GrainLot.find({ orgId, rawMaterialId: rawMaterial._id, status: 'open', ...notExpiredMatch(new Date()) })
    .sort({ receivedAt: 1, createdAt: 1 })
    .select('_id lotId rawMaterialId receivedAt qtyReceived status expiresAt')
    .lean()
  return Promise.all(lots.map(async l => ({
    _id: String(l._id),
    lotId: l.lotId as string,
    rawMaterialId: String(l.rawMaterialId),
    receivedAt: l.receivedAt as Date | undefined,
    qtyReceived: l.qtyReceived as number,
    status: l.status as string,
    expiresAt: l.expiresAt as Date | undefined,
    remaining: await lotRemaining(orgId, l.lotId as string),
  })))
}

// Creates one job-less flour SubLot and debits the grain lot it was milled from. Validates the grain
// lot belongs to this org, is open and not expired, that its material's variety matches the run's
// declared variety, and that the run does not overdraw the lot — all BEFORE either write, so a
// rejected run never touches the SubLot collection or the ledger.
export async function recordProductionRun(orgId: string, uid: string, input: RecordProductionRunInput) {
  const grainLot = await GrainLot.findOne({ _id: input.grainLotId, orgId })
  if (!grainLot) throw new Error('grain_lot_not_found')
  if (grainLot.status !== 'open') throw new Error('grain_lot_not_open')
  const now = new Date()
  if (isExpired(grainLot.get('expiresAt') as Date | undefined, now)) throw new Error('grain_lot_expired')

  const rawMaterial = await RawMaterial.findOne({ _id: grainLot.get('rawMaterialId'), orgId })
    .select('varietyKey category').lean()
  if (!rawMaterial) throw new Error('raw_material_not_found')
  if (rawMaterial.varietyKey !== input.variety) throw new Error('variety_mismatch')
  if (rawMaterial.category !== 'grain') throw new Error('grain_lot_not_grain')

  if (!(input.grainUsedKg > 0)) throw new Error('invalid_grain_used')
  const lotId = String(grainLot.get('lotId'))
  const remaining = await grainRemainingKg(orgId, lotId)
  if (input.grainUsedKg > remaining) throw new Error('grain_insufficient')

  const cfg = await ProductConfig.findOne({ orgId, productKey: input.variety }).select('shelfLifeDays').lean()
  const expiresAt = computeExpiry({ from: now, shelfLifeDays: (cfg as { shelfLifeDays?: number } | null)?.shelfLifeDays })

  // Job-less lots have no per-job sequence to key `index` off; number them across the org's job-less
  // pool instead (mirrors the count+1 idiom routes/sublots.ts uses per-job) — required by the schema,
  // not otherwise meaningful for these lots.
  const index = (await SubLot.countDocuments({ orgId, jobId: { $exists: false } })) + 1

  // Write order: the flour lot FIRST, the grain debit SECOND. If the SubLot insert throws, nothing
  // else has happened — no ledger row to unwind. If the ledger write throws, the SubLot already exists
  // pending with no grain debited against it — a visible, correctable orphan (flour recorded but not
  // yet burned against a lot), which is far safer than the reverse order ever risking a grain debit
  // with no flour lot behind it (an invisible stock loss). The overdraw check above has already run,
  // so this ordering only ever risks that orphan case, never a stock hole.
  const subLot = await SubLot.create({
    orgId,
    index,
    variety: input.variety,
    grainLotId: grainLot._id,
    grainUsedKg: input.grainUsedKg,
    kg: input.flourKg,
    drumCount: input.drumCount,
    chokerKg: input.chokerKg,
    quality: input.quality ?? 'normal',
    plannedForDay: input.plannedForDay,
    qcPassed: false,
    status: 'pending',
    expiresAt,
    grainCondition: input.grainCondition,
    createdBy: uid,
  })

  await RawMaterialLedger.create({
    orgId,
    rawMaterialId: String(grainLot.get('rawMaterialId')),
    lotId,
    delta: -input.grainUsedKg,
    reason: 'consumption',
    createdBy: uid,
  })

  if (remaining - input.grainUsedKg <= 0) {
    await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
  }

  return subLot
}

export interface CorrectedRunInput {
  grainUsedKg: number
  flourKg: number
  chokerKg: number
}

// Thrown when a correction would retroactively shrink a run's flour below what packing has already
// drawn from it downstream. Carries the numbers the route surfaces back to the caller (409 body);
// message stays the opaque code so the existing `err.message`-keyed status-mapping idiom still works.
export class CorrectionCollisionError extends Error {
  constructor(public drawnKg: number, public requested: number) {
    super('correction_collision')
  }
}

// Correction path (spec §5.5): a siever's earlier run entry was wrong, but the SubLot it produced is
// append-only (Task 1/2 — reversed lots are excluded from all pool math, never mutated in place).
// Correcting means: reverse the original (stamp it, refund the grain it drew) and post a fresh SubLot
// carrying the corrected numbers, linked back via `correctionOf`. Refused outright if packing has
// already drawn more flour from the original than the correction would leave behind — shrinking the
// lot out from under an already-committed downstream draw would retroactively make that draw exceed
// its source, so the whole correction is refused (nothing written) rather than left inconsistent.
export async function correctProductionRun(
  orgId: string, uid: string, subLotId: string, corrected: CorrectedRunInput,
) {
  const original = await SubLot.findOne({ _id: subLotId, orgId })
  if (!original) throw new Error('not_found')
  if (original.get('reversedAt')) throw new Error('already_corrected')

  if (!(corrected.grainUsedKg > 0)) throw new Error('invalid_grain_used')
  if (!(corrected.flourKg > 0)) throw new Error('invalid_flour_kg')
  if (!(corrected.chokerKg >= 0)) throw new Error('invalid_choker_kg')

  const grainLot = await GrainLot.findOne({ _id: original.get('grainLotId'), orgId })
  if (!grainLot) throw new Error('grain_lot_not_found')

  // Collision check FIRST, before any write: drawnKg = what the original produced minus what's still
  // traceably remaining against it (subLotRemainingKg — the same ledger-derived accounting the fill
  // draw itself uses). If the correction's new flourKg can't cover what's already been drawn, refuse.
  const producedKg = Number(original.get('kg')) || 0
  const remainingKg = await subLotRemainingKg(orgId, String(original._id), producedKg)
  const drawnKg = producedKg - remainingKg
  if (corrected.flourKg < drawnKg) throw new CorrectionCollisionError(drawnKg, corrected.flourKg)

  const rawMaterialId = String(grainLot.get('rawMaterialId'))
  const lotId = String(grainLot.get('lotId'))
  const now = new Date()

  // Write order (no cross-collection transaction available in this repo — see recordProductionRun's
  // own note above): (1) atomically CLAIM the original via a conditional update — this is both the
  // idempotency guard against a concurrent second correction (the loser sees claimed===null and bails
  // before touching the ledger or creating a duplicate corrected lot) and the first mutation, matching
  // reverseReceipt's claim-then-unwind pattern. (2) refund its grain draw. (3) create the corrected
  // SubLot. (4) draw the corrected grain. If a later step throws, the original is left reversed with no
  // (or a partial) successor — a visible orphan (a reversed lot with nothing chained to it, or a chained
  // lot missing its grain draw) that's easy to spot and backfill by hand, never a silent stock hole: at
  // every step either both sides of a movement have landed or neither has, save for this reversed-but-
  // unlinked window, which is by construction the state a genuinely failed correction attempt is in.
  const claimed = await SubLot.findOneAndUpdate(
    { _id: original._id, orgId, reversedAt: { $exists: false } },
    { $set: { reversedAt: now, reversedBy: uid } },
    { new: true },
  )
  if (!claimed) throw new Error('already_corrected') // concurrent correction won the race

  await RawMaterialLedger.create({
    orgId, rawMaterialId, lotId,
    delta: Number(claimed.get('grainUsedKg')) || 0,
    reason: 'receipt_reversal',
    createdBy: uid,
  })

  const variety = claimed.get('variety') as string
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('shelfLifeDays').lean()
  const expiresAt = computeExpiry({ from: now, shelfLifeDays: (cfg as { shelfLifeDays?: number } | null)?.shelfLifeDays })
  const index = (await SubLot.countDocuments({ orgId, jobId: { $exists: false } })) + 1

  const correctedLot = await SubLot.create({
    orgId,
    index,
    variety,
    grainLotId: claimed.get('grainLotId'),
    grainUsedKg: corrected.grainUsedKg,
    kg: corrected.flourKg,
    chokerKg: corrected.chokerKg,
    quality: claimed.get('quality'),
    plannedForDay: claimed.get('plannedForDay'),
    qcPassed: claimed.get('qcPassed'),
    status: claimed.get('status'),
    expiresAt,
    correctionOf: claimed._id,
    createdBy: uid,
  })

  await RawMaterialLedger.create({
    orgId, rawMaterialId, lotId,
    delta: -corrected.grainUsedKg,
    reason: 'consumption',
    createdBy: uid,
  })

  // Re-evaluate the lot's status now both sides of the swap have posted: it may newly cross into
  // exhausted (the correction drew more grain than the original did), or newly come back under
  // capacity (the correction drew less) and deserve reopening — either direction is a legitimate
  // outcome of a genuine two-sided reversal+redraw against the same lot, unlike the one-way
  // consumption paths elsewhere that only ever flip open→exhausted.
  const remainingAfter = await grainRemainingKg(orgId, lotId)
  if (remainingAfter <= 0) {
    await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'open' }, { $set: { status: 'exhausted' } })
  } else {
    await GrainLot.findOneAndUpdate({ orgId, lotId, status: 'exhausted' }, { $set: { status: 'open' } })
  }

  return correctedLot
}
