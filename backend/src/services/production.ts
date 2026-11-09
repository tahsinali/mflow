import GrainLot from '../models/GrainLot'
import RawMaterial from '../models/RawMaterial'
import RawMaterialLedger from '../models/RawMaterialLedger'
import ProductConfig from '../models/ProductConfig'
import SubLot from '../models/SubLot'
import { notExpiredMatch, isExpired, computeExpiry } from './expiry'
import { lotRemaining } from './rawConsumption'
import { subLotRemainingKg } from './intermediateConsumption'
import { resolveRawMaterialId } from './rawIdentity'
import { ensureSeedLot } from './reconcile/rawAdapter'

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
  // When the primary lot alone can't cover grainUsedKg, the miller tops up from other open lots
  // they've already been shown (openGrainLotsForVariety) rather than the run being refused outright —
  // the milling already happened, so the record has to land somewhere real.
  extraGrainLots?: { grainLotId: string; kg: number }[]
}

// Carries the exact shortfall so the caller can show "lot X only has Y left, needs Z" and offer a
// second-lot picker — a bare error code has nothing for the UI to work with.
export class GrainInsufficientError extends Error {
  constructor(public remainingKg: number, public neededKg: number, public coveredKg: number) {
    super('grain_insufficient')
  }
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
  // Resolved via ProductConfig.rawMaterialId (rawIdentity.ts) — NOT RawMaterial.varietyKey. `variety`
  // here is the PRODUCT key (ProductConfig.productKey), which is frequently different from the grain
  // material's own varietyKey (e.g. product 'besan' draws material 'chana-dal'); matching on varietyKey
  // directly is the exact footgun rawIdentity.ts exists to prevent. `null` covers both an unconfigured
  // product AND a multi-grain milledRecipe (no single rawMaterialId) — either way the picker is empty;
  // recordProductionRun is what surfaces the multi-grain case loudly (`variety_not_single_grain`).
  const rawMaterialId = await resolveRawMaterialId(orgId, variety)
  if (!rawMaterialId) return []
  const rawMaterial = await RawMaterial.findOne({ _id: rawMaterialId, orgId, category: 'grain', active: true })
    .select('_id').lean()
  if (!rawMaterial) return []
  const lots = await GrainLot.find({ orgId, rawMaterialId: rawMaterial._id, status: 'open', ...notExpiredMatch(new Date()) })
    .sort({ receivedAt: 1, createdAt: 1 })
    .select('_id lotId rawMaterialId receivedAt qtyReceived status expiresAt')
    .lean()
  const items = await Promise.all(lots.map(async l => ({
    _id: String(l._id),
    lotId: l.lotId as string,
    rawMaterialId: String(l.rawMaterialId),
    receivedAt: l.receivedAt as Date | undefined,
    qtyReceived: l.qtyReceived as number,
    status: l.status as string,
    expiresAt: l.expiresAt as Date | undefined,
    remaining: await lotRemaining(orgId, l.lotId as string),
  })))
  // The seed lot carries dispatch deductions, so it is only grain a miller can pick while a count has left stock on it.
  return items.filter(l => l.qtyReceived > 0 || l.remaining > 0)
}

async function offsetOnSeedLot(orgId: string, rawMaterialId: string, kg: number, uid: string): Promise<void> {
  if (kg === 0) return
  await RawMaterialLedger.create({
    orgId, rawMaterialId, lotId: await ensureSeedLot(orgId, rawMaterialId, uid), delta: kg, reason: 'adjustment',
    lotTransfer: true, note: 'milling run: grain comes off stock at dispatch', createdBy: uid,
  })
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

  // Resolve the SINGLE grain material this product variety draws from via ProductConfig.rawMaterialId
  // (rawIdentity.ts) — never RawMaterial.varietyKey (see openGrainLotsForVariety above for why). A
  // product with no rawMaterialId — unconfigured, or a multi-grain milledRecipe grist with no single
  // material — cannot be recorded through this single-grain-per-run flow; reject it loudly rather than
  // silently accepting a lot whose material doesn't actually match the declared product.
  const expectedRawMaterialId = await resolveRawMaterialId(orgId, input.variety)
  if (!expectedRawMaterialId) throw new Error('variety_not_single_grain')

  const rawMaterial = await RawMaterial.findOne({ _id: grainLot.get('rawMaterialId'), orgId })
    .select('category').lean()
  if (!rawMaterial) throw new Error('raw_material_not_found')
  if (String(grainLot.get('rawMaterialId')) !== expectedRawMaterialId) throw new Error('variety_mismatch')
  if (rawMaterial.category !== 'grain') throw new Error('grain_lot_not_grain')

  if (!(input.grainUsedKg > 0)) throw new Error('invalid_grain_used')
  const lotId = String(grainLot.get('lotId'))
  const remaining = await grainRemainingKg(orgId, lotId)

  // Allocation plan: draw the primary lot first, then any extra lots the miller topped up with
  // (already validated open/on-hand by the picker they saw) — never more than each lot actually has.
  const rawMaterialId = String(grainLot.get('rawMaterialId'))
  const allocations: { lotId: string; take: number }[] = []
  let remainingNeed = input.grainUsedKg
  const primaryTake = Math.min(remaining, remainingNeed)
  if (primaryTake > 0) { allocations.push({ lotId, take: primaryTake }); remainingNeed -= primaryTake }

  for (const extra of input.extraGrainLots ?? []) {
    if (remainingNeed <= 0) break
    const extraLot = await GrainLot.findOne({ _id: extra.grainLotId, orgId })
    if (!extraLot) throw new Error('extra_grain_lot_invalid')
    if (extraLot.status !== 'open') throw new Error('extra_grain_lot_invalid')
    if (isExpired(extraLot.get('expiresAt') as Date | undefined, now)) throw new Error('extra_grain_lot_invalid')
    if (String(extraLot.get('rawMaterialId')) !== rawMaterialId) throw new Error('extra_grain_lot_invalid')
    const extraLotId = String(extraLot.get('lotId'))
    const extraRemaining = await grainRemainingKg(orgId, extraLotId)
    const requested = Math.max(0, Number(extra.kg) || 0)
    const take = Math.min(extraRemaining, requested, remainingNeed)
    if (take > 0) { allocations.push({ lotId: extraLotId, take }); remainingNeed -= take }
  }

  if (remainingNeed > 0) {
    throw new GrainInsufficientError(remaining, input.grainUsedKg, input.grainUsedKg - remainingNeed)
  }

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
    // Full per-lot breakdown when more than one lot covered this run — grainLotId/grainUsedKg above
    // stay as the primary lot + total for every existing reader; this is additive traceability.
    grainLotAllocations: allocations.length > 1 ? allocations.map(a => ({ lotId: a.lotId, kg: a.take })) : undefined,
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

  // Grain comes off stock when the flour ships (services/dispatchBackflush.ts), so a run must not take it off again. It
  // still draws down the lot the miller named, for the picker and for trace, and the seed lot takes the other side.
  await RawMaterialLedger.insertMany(allocations.map(a => ({
    orgId, rawMaterialId, lotId: a.lotId, delta: -a.take, reason: 'consumption', lotTransfer: true, createdBy: uid,
  })))
  await offsetOnSeedLot(orgId, rawMaterialId, input.grainUsedKg, uid)

  for (const a of allocations) {
    const left = (await grainRemainingKg(orgId, a.lotId))
    if (left <= 0) await GrainLot.findOneAndUpdate({ orgId, lotId: a.lotId, status: 'open' }, { $set: { status: 'exhausted' } })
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
// Correcting means: post a fresh SubLot carrying the corrected numbers, linked back via
// `correctionOf`, then reverse the original (stamp it, refund the grain it drew). Refused outright if
// packing has already drawn more flour from the original than the correction would leave behind, or if
// the corrected grain draw would overdraw the lot even after the original's draw is refunded back —
// both checks run before any write, so a refused correction leaves everything untouched.
export async function correctProductionRun(
  orgId: string, uid: string, subLotId: string, corrected: CorrectedRunInput,
) {
  const original = await SubLot.findOne({ _id: subLotId, orgId })
  if (!original) throw new Error('not_found')
  if (original.get('reversedAt')) throw new Error('already_corrected')
  // Job-scoped lots aren't produced by this job-less flow (recordProductionRun never sets jobId) — a
  // job-based lot's corrected successor would be created WITHOUT jobId (this function has no job to
  // copy it from), silently moving that flour out of its job and into the job-less variety/day pool.
  if (original.get('jobId')) throw new Error('not_a_production_run')

  if (!(corrected.grainUsedKg > 0)) throw new Error('invalid_grain_used')
  if (!(corrected.flourKg > 0)) throw new Error('invalid_flour_kg')
  if (!(corrected.chokerKg >= 0)) throw new Error('invalid_choker_kg')

  const grainLot = await GrainLot.findOne({ _id: original.get('grainLotId'), orgId })
  if (!grainLot) throw new Error('grain_lot_not_found')
  const rawMaterialId = String(grainLot.get('rawMaterialId'))
  const lotId = String(grainLot.get('lotId'))

  // Collision check: drawnKg = what the original produced minus what's still traceably remaining
  // against it (subLotRemainingKg — the same ledger-derived accounting the fill draw itself uses). If
  // the correction's new flourKg can't cover what's already been drawn, refuse (boundary: flourKg ===
  // drawnKg, leaving 0 remaining, is allowed — only strictly LESS is a collision).
  const producedKg = Number(original.get('kg')) || 0
  const remainingKg = await subLotRemainingKg(orgId, String(original._id), producedKg)
  const drawnKg = producedKg - remainingKg
  if (corrected.flourKg < drawnKg) throw new CorrectionCollisionError(drawnKg, corrected.flourKg)

  // Grain-sufficiency check, mirroring recordProductionRun's own `grain_insufficient` guard: the
  // original's grainUsedKg is about to be refunded back to the lot, so the grain actually available for
  // the corrected draw is what's currently remaining PLUS that refund — not just what's remaining now.
  const originalGrainUsedKg = Number(original.get('grainUsedKg')) || 0
  const lotRemainingBefore = await grainRemainingKg(orgId, lotId)
  const availableAfterRefund = lotRemainingBefore + originalGrainUsedKg
  if (corrected.grainUsedKg > availableAfterRefund) throw new Error('grain_insufficient')

  const now = new Date()
  const variety = original.get('variety') as string
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('shelfLifeDays').lean()
  const expiresAt = computeExpiry({ from: now, shelfLifeDays: (cfg as { shelfLifeDays?: number } | null)?.shelfLifeDays })
  const index = (await SubLot.countDocuments({ orgId, jobId: { $exists: false } })) + 1

  // Write order (no cross-collection transaction available in this repo — see recordProductionRun's
  // own note above): (1) create the corrected SubLot FIRST, still pointing `correctionOf` at the
  // not-yet-reversed original. (2) atomically CLAIM the original via a conditional update — the
  // idempotency guard against a concurrent second correction, matching reverseReceipt's
  // claim-then-unwind pattern. (3) grain: refund the original's draw, post the corrected draw,
  // re-evaluate the lot's status.
  //
  // This order is deliberate: putting the corrected-lot create BEFORE the reversal claim means the
  // only crash window (after the create, before the claim lands) leaves BOTH the original and the
  // corrected lot active in every pool view — an ADDITIVE over-count (extra flour briefly visible
  // twice), visible and recoverable, the same safe failure class recordProductionRun already accepts
  // for its own multi-write sequence. The reverse order (claim/stamp the original reversed first) was
  // tried and rejected: `reversedAt` is what excludes a lot from every pool query (stock.ts, plan.ts),
  // so stamping it before the corrected lot exists would make a crash in that window SUBTRACTIVE —
  // already-produced flour vanishing from every stock view with nothing to trace it to. That is a
  // strictly worse failure mode than an over-count, so this function accepts the over-count window
  // instead.
  const correctedLot = await SubLot.create({
    orgId,
    index,
    variety,
    grainLotId: original.get('grainLotId'),
    grainUsedKg: corrected.grainUsedKg,
    kg: corrected.flourKg,
    chokerKg: corrected.chokerKg,
    quality: original.get('quality'),
    plannedForDay: original.get('plannedForDay'),
    qcPassed: original.get('qcPassed'),
    status: original.get('status'),
    // QC attribution carries forward: a quantity correction doesn't change the flour's quality, so the
    // existing verdict (who released/held it, when, at what moisture reading) legitimately survives onto
    // the successor. Without this, correcting an already-released lot silently drops its release
    // attribution and moisture reading — a drawable qcPassed:true lot with no record of who cleared it,
    // a food-safety trace gap. Fields undefined on the original (e.g. a still-pending run) are simply
    // omitted here too, same as they are on the original.
    releasedBy: original.get('releasedBy'),
    releasedAt: original.get('releasedAt'),
    moisturePct: original.get('moisturePct'),
    heldBy: original.get('heldBy'),
    heldAt: original.get('heldAt'),
    holdReason: original.get('holdReason'),
    expiresAt,
    correctionOf: original._id,
    createdBy: uid,
  })

  const claimed = await SubLot.findOneAndUpdate(
    { _id: original._id, orgId, reversedAt: { $exists: false } },
    { $set: { reversedAt: now, reversedBy: uid } },
    { new: true },
  )
  if (!claimed) {
    // Concurrent correction won the race and already reversed this lot. Compensate: delete the
    // corrected lot just created above (never drawn from, never counted in any completed request's
    // response — a rollback of THIS aborted attempt, not a mutation of append-only history) so no
    // orphan/duplicate successor survives the failed request.
    await SubLot.deleteOne({ _id: correctedLot._id, orgId })
    throw new Error('already_corrected')
  }

  await RawMaterialLedger.create({
    orgId, rawMaterialId, lotId,
    delta: originalGrainUsedKg,
    reason: 'receipt_reversal',
    lotTransfer: true,
    createdBy: uid,
  })

  await RawMaterialLedger.create({
    orgId, rawMaterialId, lotId,
    delta: -corrected.grainUsedKg,
    reason: 'consumption',
    lotTransfer: true,
    createdBy: uid,
  })
  await offsetOnSeedLot(orgId, rawMaterialId, corrected.grainUsedKg - originalGrainUsedKg, uid)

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

// Task 9: QM release/hold of a day-variety flour group. This is the NEW group-keyed QC flip —
// job-less production runs (recordProductionRun) have no per-job qm_flour_moisture_test task to flip
// them, so a QM instead clears (or holds) an entire {variety, plannedForDay} group at once. Distinct
// from the LEGACY job-keyed flip in taskEngine.ts's qm_flour_moisture_test handler
// (`SubLot.updateMany({orgId,jobId},{qcPassed:true})`), which stays untouched for in-flight legacy jobs.
//
// Both filters are identical except for the $set, and both scope to `status:'pending'` +
// `reversedAt:{$exists:false}` so a second QM action (or a stale queue view) can never re-flip a lot
// that's already been released, held, or superseded by a correction — the atomic updateMany only ever
// touches lots still sitting in the queue.

// Phase 3: PSD (particle-size distribution) reading for a day-variety group, written either inline at
// release time (below) or independently via setGroupPsd (any time up to best-before). `fractions` is
// the 6-key PSD_KEYS map; absent for `psdResult:'not_tested'`, where `reason` is the QM's optional note
// on why they proceeded without testing.
export interface PsdWriteInput {
  psdResult: 'pass' | 'fail' | 'not_tested'
  fractions?: Record<string, number>
  totalRecovery?: number
  reason?: string
}

function buildPsdSet(uid: string, psd: PsdWriteInput, now: Date) {
  const set: Record<string, unknown> = { psdResult: psd.psdResult, enteredBy: uid, enteredAt: now }
  if (psd.fractions) set.fractions = psd.fractions
  if (psd.totalRecovery !== undefined) set.totalRecovery = psd.totalRecovery
  if (psd.reason) set.reason = psd.reason
  return set
}

export interface ReleaseFlourGroupInput {
  variety: string
  day: string
  moisturePct?: number
  psd?: PsdWriteInput
}

export async function releaseFlourGroup(orgId: string, uid: string, input: ReleaseFlourGroupInput) {
  const set: Record<string, unknown> = {
    qcPassed: true, status: 'released', releasedBy: uid, releasedAt: new Date(),
  }
  if (input.moisturePct !== undefined) set.moisturePct = input.moisturePct
  if (input.psd) set.psd = buildPsdSet(uid, input.psd, new Date())
  return SubLot.updateMany(
    { orgId, variety: input.variety, plannedForDay: input.day, status: 'pending', reversedAt: { $exists: false } },
    { $set: set },
  )
}

export interface SetGroupPsdInput {
  variety: string
  day: string
  psd: PsdWriteInput
}

// The "any time until best-before" PSD path (Phase 3): unlike releaseFlourGroup/holdFlourGroup, this
// targets a group regardless of status (pending OR released) — only reversed lots are excluded. Blocked
// once the group's representative (earliest) expiresAt has passed, matching the rule that no QC data is
// recorded against flour past its best-before. Throws 'not_found' (no matching lots) or
// 'psd_after_expiry' (past best-before) for the route to translate to HTTP status.
export async function setGroupPsd(orgId: string, uid: string, input: SetGroupPsdInput) {
  const match = { orgId, variety: input.variety, plannedForDay: input.day, reversedAt: { $exists: false } }
  const lots = await SubLot.find(match).select('expiresAt').lean()
  if (lots.length === 0) throw new Error('not_found')
  const now = new Date()
  const representativeExpiry = lots.reduce<Date | undefined>((earliest, l) => {
    const exp = l.expiresAt as Date | undefined
    if (!exp) return earliest
    return !earliest || exp < earliest ? exp : earliest
  }, undefined)
  if (isExpired(representativeExpiry, now)) throw new Error('psd_after_expiry')
  return SubLot.updateMany(match, { $set: { psd: buildPsdSet(uid, input.psd, now) } })
}

export interface HoldFlourGroupInput {
  variety: string
  day: string
  reason?: string
}

export async function holdFlourGroup(orgId: string, uid: string, input: HoldFlourGroupInput) {
  const set: Record<string, unknown> = {
    status: 'held', qcPassed: false, heldBy: uid, heldAt: new Date(),
  }
  if (input.reason !== undefined) set.holdReason = input.reason
  return SubLot.updateMany(
    { orgId, variety: input.variety, plannedForDay: input.day, status: 'pending', reversedAt: { $exists: false } },
    { $set: set },
  )
}

// Task 10: held disposition. A `qc/hold`ed day-variety group (Task 9) must eventually be
// dispositioned one of two ways. Both are group-keyed updateMany's scoped to `status:'held'` +
// `reversedAt:{$exists:false}` — the same idempotency guard releaseFlourGroup/holdFlourGroup use, so a
// repeat/stale disposition call can never re-touch a lot that's already been released or discarded.
//
// holdReason-append: a plain `$set` can't reference each doc's OWN existing field value inside a
// single updateMany — Mongo needs the aggregation-PIPELINE form of update (an array, not an object) for
// that. This repo's stack supports it (Mongoose 9.x + mongodb-memory-server 11.x, server well past the
// 4.2 floor pipeline updates require), so both functions below pass `[{ $set: {...} }]` — an array —
// rather than a plain object (opting in via `{ updatePipeline: true }`, which Mongoose 9.x requires
// explicitly per-call before it will forward an array update), and use `$concat`/`$ifNull` to read
// `$holdReason` off each doc as part of its own update. This keeps the ORIGINAL hold reason and the
// disposition note both on the doc in one atomic multi-document write, with no read-then-write race
// window between them.
//
// Injection guard: `input.note` is user text and MUST be wrapped in `{ $literal: input.note }` inside
// the `$concat`, never spliced in raw. In aggregation expressions, any bare string starting with `$` is
// parsed as a field-path reference, not literal text — an unwrapped note like "$500 batch" would make
// `$concat` treat `$500 batch` as a (nonexistent) field path, evaluate to `null`, and silently null out
// the ENTIRE holdReason (original reason included) on a 200 OK; a note that happened to match a real
// field name (e.g. "$createdBy") would instead leak that field's value into the audit trail. `$literal`
// forces the string to be treated as data, never a path, regardless of its contents.

export interface HeldDispositionInput {
  variety: string
  day: string
  note: string
}

// Release-with-correction: the hold's concern was resolved/overridden. Flips the group back to
// `status:'released', qcPassed:true` — physically back in the drawable pool — and appends the
// disposition note to the existing holdReason so the trace (why it was held, why it was released) stays
// on the record rather than being overwritten.
export async function releaseHeldWithCorrection(orgId: string, uid: string, input: HeldDispositionInput) {
  const now = new Date()
  return SubLot.updateMany(
    { orgId, variety: input.variety, plannedForDay: input.day, status: 'held', reversedAt: { $exists: false } },
    [
      {
        $set: {
          status: 'released',
          qcPassed: true,
          releasedBy: uid,
          releasedAt: now,
          holdReason: { $concat: [{ $ifNull: ['$holdReason', ''] }, ' [released: ', { $literal: input.note }, ']'] },
        },
      },
    ],
    { updatePipeline: true },
  )
}

// Discard-as-waste: the hold's concern stands. Stamps `reversedAt`/`reversedBy` — the same field
// correctProductionRun uses to pull a lot out of EVERY pool computation in stock.ts (produced AND
// drawable, not just drawable like a plain hold) — so the flour is written off entirely. The grain that
// went into it was genuinely consumed (milled), so no grain ledger row is posted here: this is a flour
// write-off, not a grain reversal. `status`/`qcPassed` are left at their held values (`held`/`false`)
// since `reversedAt` alone is what excludes the lot everywhere; they're not what does the excluding.
export async function discardHeldAsWaste(orgId: string, uid: string, input: HeldDispositionInput) {
  const now = new Date()
  return SubLot.updateMany(
    { orgId, variety: input.variety, plannedForDay: input.day, status: 'held', reversedAt: { $exists: false } },
    [
      {
        $set: {
          status: 'held',
          qcPassed: false,
          reversedAt: now,
          reversedBy: uid,
          holdReason: { $concat: [{ $ifNull: ['$holdReason', ''] }, ' [discarded: ', { $literal: input.note }, ']'] },
        },
      },
    ],
    { updatePipeline: true },
  )
}

export interface ProductionRunListItem {
  _id: string
  variety: string
  lotCode?: string
  grainUsedKg: number
  flourKg: number
  chokerKg: number
  quality: string
  status: string
  plannedForDay: string
  createdBy: string
  createdAt: Date
  reversedAt?: Date
  reversedBy?: string
  correctionOf?: string
}

// Every job-less production run recorded for a given day (Task 6's recordProductionRun/
// correctProductionRun), reversed ones included — this feeds the correction UI, which needs to show
// the full append-only history (a corrected entry and the run it replaced), not just what's currently
// live. Ordered newest-first within the day so a just-made mistake is easy to find.
export async function listProductionRuns(orgId: string, day: string): Promise<ProductionRunListItem[]> {
  const lots = await SubLot.find({ orgId, plannedForDay: day, jobId: { $exists: false } })
    .sort({ createdAt: -1 })
    .select('variety grainLotId grainUsedKg kg chokerKg quality status plannedForDay createdBy createdAt reversedAt reversedBy correctionOf')
    .lean()
  const grainLotIds = [...new Set(lots.map(l => String(l.grainLotId)).filter(Boolean))]
  const grainLots = grainLotIds.length
    ? await GrainLot.find({ orgId, _id: { $in: grainLotIds } }).select('_id lotId').lean()
    : []
  const lotCodeById = new Map(grainLots.map(g => [String(g._id), g.lotId as string]))
  return lots.map(l => ({
    _id: String(l._id),
    variety: (l.variety as string) ?? '',
    lotCode: l.grainLotId ? lotCodeById.get(String(l.grainLotId)) : undefined,
    grainUsedKg: (l.grainUsedKg as number) ?? 0,
    flourKg: (l.kg as number) ?? 0,
    chokerKg: (l.chokerKg as number) ?? 0,
    quality: (l.quality as string) ?? 'normal',
    status: (l.status as string) ?? 'pending',
    plannedForDay: (l.plannedForDay as string) ?? day,
    createdBy: (l.createdBy as string) ?? '',
    createdAt: l.createdAt as Date,
    reversedAt: l.reversedAt as Date | undefined,
    reversedBy: l.reversedBy as string | undefined,
    correctionOf: l.correctionOf ? String(l.correctionOf) : undefined,
  }))
}

export interface HeldFlourGroup {
  variety: string
  day: string
  lotCount: number
  totalKg: number
  holdReason?: string
}

// Groups still-held (not yet dispositioned) job-less flour lots by (variety, plannedForDay), mirroring
// pendingFlourGroups above. Discarded lots (`reversedAt` set) naturally drop off this list — they're
// excluded by the same filter releaseHeldWithCorrection/discardHeldAsWaste guard on.
export async function heldFlourGroups(orgId: string, day?: string): Promise<HeldFlourGroup[]> {
  const match: Record<string, unknown> = { orgId, status: 'held', reversedAt: { $exists: false } }
  if (day) match.plannedForDay = day
  const lots = await SubLot.find(match).select('variety plannedForDay kg holdReason').lean()
  const byGroup = new Map<string, HeldFlourGroup>()
  for (const l of lots) {
    const variety = l.variety as string | undefined
    const lotDay = l.plannedForDay as string | undefined
    if (!variety || !lotDay) continue
    const key = `${variety}::${lotDay}`
    const kg = (l.kg as number) ?? 0
    const existing = byGroup.get(key)
    if (existing) { existing.lotCount += 1; existing.totalKg += kg }
    else byGroup.set(key, { variety, day: lotDay, lotCount: 1, totalKg: kg, holdReason: l.holdReason as string | undefined })
  }
  return [...byGroup.values()].sort((a, b) => a.variety.localeCompare(b.variety) || a.day.localeCompare(b.day))
}

export interface FlourQcQueueGroup {
  variety: string
  day: string
  status: 'pending' | 'released'
  lotCount: number
  totalKg: number
  moisturePct?: number
  psd?: PsdWriteInput & { enteredBy?: string; enteredAt?: Date }
  expiresAt?: Date
}

// Groups job-less production lots by (variety, plannedForDay) for the QM queue — every group the QM
// can currently act on: pending (awaiting release/hold) PLUS released-but-not-yet-expired (Phase 3:
// PSD can be back-filled any time up to best-before, even after release). Expired groups are dropped
// entirely regardless of status. `day` narrows to one day when given; omitted, every day is returned.
// Mirrors routes/plan.ts's `progressForLines` in reading `kg` directly off the sub-lot (job-less lots
// always carry it — set by recordProductionRun), not the legacy drumCount×kgPerDrum fallback
// `computeStock` uses for job-attached lots.
export async function flourQcQueueGroups(orgId: string, day?: string): Promise<FlourQcQueueGroup[]> {
  const now = new Date()
  const match: Record<string, unknown> = {
    orgId, status: { $in: ['pending', 'released'] }, reversedAt: { $exists: false }, ...notExpiredMatch(now),
  }
  if (day) match.plannedForDay = day
  const lots = await SubLot.find(match).select('variety plannedForDay kg status moisturePct psd expiresAt').lean()
  const byGroup = new Map<string, FlourQcQueueGroup>()
  for (const l of lots) {
    const variety = l.variety as string | undefined
    const lotDay = l.plannedForDay as string | undefined
    if (!variety || !lotDay) continue
    const key = `${variety}::${lotDay}`
    const kg = (l.kg as number) ?? 0
    let g = byGroup.get(key)
    if (!g) {
      g = { variety, day: lotDay, status: l.status as 'pending' | 'released', lotCount: 0, totalKg: 0 }
      byGroup.set(key, g)
    }
    g.lotCount += 1
    g.totalKg += kg
    if (l.status === 'pending') g.status = 'pending' // any outstanding pending lot puts the whole group there
    if (l.moisturePct != null && g.moisturePct == null) g.moisturePct = l.moisturePct as number
    if (l.psd && !g.psd) g.psd = l.psd as FlourQcQueueGroup['psd']
    const exp = l.expiresAt as Date | undefined
    if (exp && (!g.expiresAt || exp < g.expiresAt)) g.expiresAt = exp
  }
  return [...byGroup.values()].sort((a, b) => a.variety.localeCompare(b.variety) || a.day.localeCompare(b.day))
}
