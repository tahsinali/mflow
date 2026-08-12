import ProductConfig from '../models/ProductConfig'
import { subLotKg } from "./subLotKg"
import ProductionJob from '../models/ProductionJob'
import SubLot from '../models/SubLot'
import SubLotLedger from '../models/SubLotLedger'
import { emitFlag } from './flags'
import { notExpiredMatch } from './expiry'
import { byFefoKey } from './fefo'

// kg produced by a single SubLot = drumCount × kgPerDrum(variety).
async function kgPerDrumFor(orgId: string, variety: string): Promise<number> {
  const cfg = await ProductConfig.findOne({ orgId, productKey: variety }).select('kgPerDrum').lean() as { kgPerDrum?: number } | null
  return Number(cfg?.kgPerDrum) || 0
}

export async function subLotRemainingKg(orgId: string, subLotId: string, producedKg: number): Promise<number> {
  const rows = await SubLotLedger.find({ orgId, subLotId }).select('kg').lean()
  const drawn = rows.reduce((s, r) => s + (Number(r.kg) || 0), 0)
  return producedKg - drawn
}

// FEFO draw of `requiredKg` intermediate flour of `variety` across the variety's SubLots (any producing
// job), oldest createdAt first. Idempotent per (consumingJobId, reason). The ledger is the AUTHORITATIVE
// traceability record, so it never fabricates: each lot contributes at most its real remaining (never
// forced negative). If the traceable remaining can't cover the fill, the coverable part is recorded and
// the untraceable shortfall is raised as a `traceability_gap` flag rather than papered over. No SubLots →
// flag + skip.
export async function drawIntermediateFefo(
  orgId: string, variety: string, requiredKg: number, consumingJobId: string,
  reason: 'fill_consumption' | 'blend_intermediate', userId: string, taskId?: string,
): Promise<{ drawn: number; rows: number; noLots: boolean }> {
  if (requiredKg <= 0) return { drawn: 0, rows: 0, noLots: false }
  const exists = await SubLotLedger.exists({ orgId, consumingJobId, reason })
  if (exists) return { drawn: 0, rows: 0, noLots: false }

  const perDrum = await kgPerDrumFor(orgId, variety)
  const jobs = await ProductionJob.find({ orgId, grainVariety: variety }).select('_id').lean()
  const jobIds = jobs.map(j => j._id)
  // W2: only draw QC-passed intermediate flour. `qcPassed !== false` includes pre-W2 lots (field
  // missing) so existing stock isn't stranded; new lots are excluded until their moisture gate clears.
  // Lot-expiry: expired sub-lots are excluded (hard block). FEFO = first-EXPIRY-out — sort by expiresAt
  // first (null/legacy lots sort ahead, then fall back to createdAt) so soonest-expiry stock is drawn first.
  const lotsRaw = await SubLot.find({ orgId, jobId: { $in: jobIds }, qcPassed: { $ne: false }, ...notExpiredMatch(new Date()) })
    .select('_id jobId drumCount kg createdAt expiresAt').lean()
  // FEFO = first-EXPIRY-out; null best-before drawn last. Shared comparator keeps this in lockstep
  // with the stock page's expired/drawable split (services/lotRemaining.ts).
  const lots = [...lotsRaw].sort(byFefoKey)

  if (!lots.length) {
    await emitFlag({ orgId, type: 'traceability_gap', severity: 'warning', audience: ['inventory_manager', 'supervisor', 'ops_manager', 'plant_manager'],
      message: `Filled ${requiredKg.toFixed(1)} kg of ${variety} but no produced lots exist to trace it to`,
      source: 'intermediate_draw', payload: { variety, consumingJobId, requiredKg }, createdBy: 'system' })
    return { drawn: 0, rows: 0, noLots: true }
  }

  let need = requiredKg
  let rows = 0
  for (let i = 0; i < lots.length; i++) {
    if (need <= 0) break
    const lot = lots[i]
    const produced = subLotKg(lot.kg, lot.drumCount, perDrum)
    const remaining = await subLotRemainingKg(orgId, String(lot._id), produced)
    // Take only what this lot genuinely has left — never forced negative, so per-lot remaining
    // stays physically honest and the ledger is a defensible record, not a balancing fiction.
    const take = Math.min(Math.max(0, remaining), need)
    if (take <= 0) continue
    await SubLotLedger.create({ orgId, subLotId: lot._id, producingJobId: lot.jobId, consumingJobId, taskId, variety, kg: take, reason, createdBy: userId })
    rows++
    need -= take
  }
  // Traceable remaining couldn't cover the fill → surface the untraceable kg instead of fabricating it.
  if (need > 0.0001) {
    await emitFlag({ orgId, type: 'traceability_gap', severity: 'warning', audience: ['inventory_manager', 'supervisor', 'ops_manager', 'plant_manager'],
      message: `Filled ${requiredKg.toFixed(1)} kg of ${variety} but only ${(requiredKg - need).toFixed(1)} kg could be traced to produced lots — ${need.toFixed(1)} kg is untraceable`,
      source: 'intermediate_draw', payload: { variety, consumingJobId, requiredKg, tracedKg: requiredKg - need, untracedKg: need }, createdBy: 'system' })
  }
  return { drawn: requiredKg - need, rows, noLots: false }
}
